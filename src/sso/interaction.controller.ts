// SPDX-License-Identifier: Apache-2.0
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import type Provider from 'oidc-provider' with { 'resolution-mode': 'import' };
import QRCode from 'qrcode';
import { PlatformService } from '../platform/platform.service';
import { AuthStartDto, EntryEnrolCompleteDto, EntryEnrolStartDto, OtpVerifyDto } from './dto/interaction.dto';
import { loginPage, consentPage, cspHeader, EnrolEntryView, WithheldView } from './interaction.views';
import { CountryConfig } from '../core/config/country-config';
import { SelfEnrolmentService } from '../core/enrolment/self-enrolment';
import { declaredIdentifierKeys } from '../core/enrolment/identifier-claims';
import { ownerAuthenticationOf } from '../core/foundational/owner-authentication';
import { ProviderNotConfiguredError } from '../core/foundational/types';
import { findRelyingParty, isEntryPoint, serviceAccessFor } from '../core/sso/service-access';
import { grantAgreesWithAccess, writeScopes } from './service-grant';
import { observeIssuance } from '../observability/metrics';
import { assess, AuthFactor } from '../core/sso/assurance';
import { BiometricModality } from '../core/proofing/biometric';

/**
 * The human-facing steps of the OIDC flow: sign-in and consent.
 *
 * Sign-in offers two real factors, replacing what used to be an existence check on the
 * residency ID (which was not authentication at all -- residency IDs are semi-public):
 *
 *   PRIMARY   a Verifiable Presentation. The citizen scans a QR with their wallet and
 *             presents their residency credential over OpenID4VP. The verifier proves
 *             holder binding, freshness, and audience, so the residency ID that comes
 *             back is authenticated, not merely asserted.
 *
 *   FALLBACK  a one-time code, for a citizen whose wallet is not to hand.
 *
 * All the authentication logic lives in the framework-agnostic SsoAuthService; this
 * controller is the thin HTTP/HTML layer over it.
 */
@Controller('interaction')
export class InteractionController {
  constructor(
    @Inject('OIDC_PROVIDER') private provider: Provider,
    private platform: PlatformService,
  ) {}

  @Get(':uid')
  async prompt(@Req() req: Request, @Res() res: Response) {
    const details = await this.provider.interactionDetails(req, res);
    const { prompt, params, uid } = details;

    const clientId = String(params.client_id ?? '');
    const chrome = this.chromeFor(clientId);
    if (prompt.name === 'login') {
      const enrol = this.enrolEntryFor(clientId);
      this.renderHtml(res, (nonce) => loginPage({ uid, nonce, ...chrome, enrol }));
      return;
    }
    if (prompt.name === 'consent') {
      const accountId = (details as any).session?.accountId as string | undefined;
      const withheld = await this.withheldFor(clientId, accountId);
      this.renderHtml(res, (nonce) =>
        consentPage({ uid, nonce, scope: String(params.scope ?? ''), ...chrome, withheld }),
      );
      return;
    }
    res.status(400).end('Unknown prompt');
  }

  // ---- Primary factor: Verifiable Presentation ---------------------------

  /** Begin a presentation sign-in. Returns the request URI and a QR to render. */
  @Get(':uid/vp/start')
  async vpStart() {
    const { requestId, requestUri } = await this.platform.getSsoAuth().beginVpLogin();
    const qrSvg = await QRCode.toString(requestUri, { type: 'svg', margin: 1 });
    return { requestId, requestUri, qrSvg };
  }

  /** Poll a presentation sign-in. The wallet posts its response out of band. */
  @Get(':uid/vp/poll')
  async vpPoll(@Query('requestId') requestId: string) {
    const result = await this.platform.getSsoAuth().pollVpLogin(requestId);
    // Never leak the authenticated residentId to the poller; the browser does not need it,
    // and completion happens server-side against the interaction cookie.
    return { status: result.status };
  }

  /**
   * Complete a presentation sign-in. Called by the browser once polling reports success.
   *
   * Re-verifies server-side that the presentation for `requestId` actually authenticated,
   * so the request id -- which is the capability -- is what finishes the interaction, not
   * any client claim.
   */
  @Get(':uid/vp/complete')
  async vpComplete(@Query('requestId') requestId: string, @Req() req: Request, @Res() res: Response) {
    const result = await this.platform.getSsoAuth().pollVpLogin(requestId);
    if (result.status !== 'authenticated' || !result.residentId) {
      await this.renderLoginError(req, res, 'Sign-in not completed. Please try again.');
      return;
    }
    await this.finishLogin(req, res, result.residentId, 'vp');
  }

  // ---- Fallback factor: one-time code ------------------------------------

  /**
   * Request a one-time code. Responds identically whether or not the residency ID exists,
   * so it cannot be used to enumerate valid residency IDs.
   *
   * The catch is load-bearing, not defensive tidiness. Delivery now really happens, and it
   * fails for reasons that correlate with the resident EXISTING -- no contact number on
   * file, an aggregator rejection for that number -- while an unknown residency ID fails
   * silently and early. Letting those raise would answer 500 for a real resident and 200
   * for an invented one, which is a cleaner enumeration oracle than the one this endpoint
   * was written to avoid. The failure is recorded in the audit log instead, where an
   * operator can see it and the caller cannot.
   */
  @Post(':uid/otp/start')
  async otpStart(@Body() body: AuthStartDto) {
    // Called with whatever was supplied. The service takes its silent path for an empty or
    // unknown id, so no caller-supplied value decides whether a message is attempted.
    const residentId = String(body?.residentId ?? '');
    try {
      await this.platform.getSsoAuth().beginOtpLogin(residentId);
    } catch (e) {
      await this.platform.getAudit().record({
        action: 'sso.login',
        actor: residentId || 'unknown',
        outcome: 'failure',
        metadata: { factor: 'otp', stage: 'delivery', reason: (e as Error).message },
      });
    }
    return { sent: true };
  }

  /** Verify a one-time code and, on success, complete the interaction. */
  @Post(':uid/otp/verify')
  async otpVerify(@Body() body: OtpVerifyDto, @Req() req: Request, @Res() res: Response) {
    const { residentId, code } = body;
    // A missing id or code is a code that does not verify: the service is asked either way,
    // and only its answer decides whether the sign-in proceeds.
    const result = await this.platform
      .getSsoAuth()
      .verifyOtpLogin(String(residentId ?? ''), String(code ?? ''));

    if (!result.authenticated || !result.residentId) {
      await this.platform.getAudit().record({
        action: 'sso.login',
        actor: residentId ?? 'unknown',
        outcome: 'failure',
        metadata: { factor: 'otp', reason: result.reason },
      });
      await this.renderLoginError(req, res, 'Incorrect or expired code. Please try again.');
      return;
    }
    await this.finishLogin(req, res, result.residentId, 'otp');
  }

  // ---- Step-up factor: WebAuthn passkey ----------------------------------

  /**
   * Begin a passkey sign-in. The resident names their residentId (as with the code), and
   * we return the credentials they may use and a challenge to sign. Returns 204 when the
   * resident has no passkey enrolled, so the page can fall back to another factor without
   * revealing whether the residentId exists.
   */
  @Post(':uid/webauthn/authenticate/start')
  async webauthnAuthStart(@Body() body: AuthStartDto, @Res() res: Response) {
    // An empty id has no passkey enrolled, which is the 204 below.
    const started = await this.platform
      .getWebAuthn()
      .startAuthentication(String(body?.residentId ?? ''));
    if (!started) {
      res.status(204).end();
      return;
    }
    res.json(started);
  }

  /**
   * Complete a passkey sign-in. On success the resident is authenticated at AAL2 (a
   * phishing-resistant possession factor) and the OIDC interaction is finished.
   *
   * The request MAY also carry a biometric capture (`biometricSample` + `biometricModality`).
   * When it does, and the deployment has a biometric authority configured, the passkey
   * possession is combined with an attested authoritative match to reach AAL3. The capture
   * is sent to the authority and nowhere else -- it is never persisted, logged, or written
   * to the audit trail; only the verdict and the attesting source are.
   */
  @Post(':uid/webauthn/authenticate/finish')
  async webauthnAuthFinish(@Req() req: Request, @Res() res: Response) {
    const { challengeId, credentialId, authenticatorData, clientDataJSON, signature } = (req.body ??
      {}) as Record<string, string>;
    // A missing field is an assertion that does not verify: an empty credential id is an
    // unknown credential. The service is asked either way.
    const result = await this.platform.getWebAuthn().finishAuthentication(String(challengeId ?? ''), {
      credentialId: String(credentialId ?? ''),
      authenticatorData: String(authenticatorData ?? ''),
      clientDataJSON: String(clientDataJSON ?? ''),
      signature: String(signature ?? ''),
    });

    if (!result.ok) {
      await this.platform.getAudit().record({
        action: 'sso.login',
        actor: 'unknown',
        outcome: 'failure',
        metadata: { factor: 'webauthn', reason: result.reason },
      });
      await this.renderLoginError(req, res, 'Passkey sign-in failed. Please try again.');
      return;
    }

    // Optional biometric step-up to AAL3. Only attempted if the citizen supplied a capture
    // AND the deployment configured an authority. A supplied-but-failing capture is a hard
    // failure -- the citizen asked to step up, so silently downgrading to AAL2 would hand
    // them a weaker session than they requested without telling anyone.
    const factors: AuthFactor[] = ['webauthn'];
    const sample = (req.body as Record<string, string>)?.biometricSample;
    const matcher = this.platform.getBiometricMatcher();
    if (sample && matcher) {
      const modality = ((req.body as Record<string, string>)?.biometricModality as BiometricModality) ?? 'face';
      const match = await matcher.match({ residentId: result.residentId, modality, sample });
      // NB: the audit records the verdict and source, NEVER the sample.
      await this.platform.getAudit().record({
        action: 'sso.login',
        actor: result.residentId,
        target: result.residentId,
        outcome: match.matched ? 'success' : 'failure',
        metadata: { factor: 'biometric', matched: match.matched, source: match.source, reason: match.reason },
      });
      if (!match.matched) {
        await this.renderLoginError(req, res, 'Biometric verification failed. Please try again.');
        return;
      }
      factors.push('biometric');
    }

    await this.finishLogin(req, res, result.residentId, ...factors);
  }

  /** Shared completion: record the login and hand control back to the OIDC provider. */
  private async finishLogin(req: Request, res: Response, residentId: string, ...factors: AuthFactor[]) {
    // Assurance step-up: tell the relying party HOW strongly the citizen authenticated,
    // via the standard OIDC acr/amr. A Verifiable Presentation is a bound-key possession
    // factor (AAL2); a one-time code is single-factor (AAL1). An RP authorising a sensitive
    // action reads `acr` and can refuse or step the citizen up; without this every sign-in
    // looked identical regardless of factor strength.
    const assurance = assess(factors);
    await this.platform.getAudit().record({
      action: 'sso.login',
      actor: residentId,
      target: residentId,
      outcome: 'success',
      metadata: { factors, acr: assurance.acr, amr: assurance.amr },
    });
    await this.provider.interactionFinished(
      req,
      res,
      { login: { accountId: residentId, acr: assurance.acr, amr: assurance.amr } },
      { mergeWithLastSubmission: false },
    );
  }

  // ---- Enrolment from a service's sign-in (ADR-0019 s.8) -------------------

  /**
   * Begin a self-enrolment from the sign-in page of a service the jurisdiction listed as an
   * entry point.
   *
   * What the service sent is an ordinary authorization request. It names no person and
   * carries no identifier, unit, binding or residence claim, and nothing on this route reads
   * one from it: everything about the applicant is typed by the applicant, here, and goes
   * to the same `SelfEnrolmentService.start` as `POST /enrolment/self/start`, with the same
   * caps and the same silence about which identifiers exist. A service that is not listed
   * gets 404, as does a jurisdiction that has not enabled the channel.
   */
  @Throttle({ default: { limit: entryEnrolRateLimit(), ttl: 60_000 } })
  @Post(':uid/enrol/start')
  @HttpCode(HttpStatus.OK)
  async enrolStart(@Body() body: EntryEnrolStartDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { cfg, clientId } = await this.entryPointOf(req, res);
    let result;
    try {
      result = await this.platform.getSelfEnrolment().start(cfg, {
        subnationalUnit: String(body.subnationalUnit ?? ''),
        identifiers: body.identifiers ?? {},
      });
    } catch (e) {
      throw e instanceof ProviderNotConfiguredError ? new ServiceUnavailableException(e.message) : e;
    }
    await this.platform.getAudit().record({
      action: 'enrolment.self.start',
      actor: 'applicant',
      countryCode: cfg.countryCode,
      outcome: result.status === 'started' ? 'success' : 'failure',
      metadata: {
        channel: 'self_service',
        entryPoint: clientId,
        status: result.status,
        reason: result.status === 'started' ? undefined : result.reason,
        subnationalUnit: result.status === 'invalid' ? undefined : body.subnationalUnit,
      },
    });
    if (result.status === 'invalid') throw new BadRequestException(result.reason);
    if (result.status === 'throttled') {
      throw new HttpException(
        { statusCode: HttpStatus.TOO_MANY_REQUESTS, message: result.reason },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return { reference: result.reference, expiresAt: result.expiresAt };
  }

  /**
   * Complete it. An applicant who is enrolled, or who proves they already were, is signed in
   * to the service that sent them and returned to the redirect URI of the authorization
   * request -- which the provider accepted only because it is one that service registered.
   *
   * The sign-in is recorded as a one-time code, because that is what authenticated them: the
   * identity source's code to the owner's registered device. Where a face match was
   * demanded and passed it is recorded beside it. Every other outcome is returned exactly as
   * `POST /enrolment/self/complete` returns it, and signs nobody in.
   */
  @Throttle({ default: { limit: entryEnrolRateLimit(), ttl: 60_000 } })
  @Post(':uid/enrol/complete')
  @HttpCode(HttpStatus.OK)
  async enrolComplete(@Body() body: EntryEnrolCompleteDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { cfg, clientId } = await this.entryPointOf(req, res);
    let completion;
    try {
      completion = await this.platform.getSelfEnrolment().complete(cfg, {
        reference: String(body.reference ?? ''),
        identifiers: body.identifiers ?? {},
        residenceSince: body.residenceSince,
        intentToReside: body.intentToReside,
        // To the biometric authority and nowhere else. Not in the audit entry below.
        faceCapture: body.faceCapture,
      });
    } catch (e) {
      throw e instanceof ProviderNotConfiguredError ? new ServiceUnavailableException(e.message) : e;
    }
    const { outcome, internal } = completion;
    const unit = internal.subnationalUnit;
    observeIssuance({
      status:
        outcome.status === 'issued' || outcome.status === 'exists' || outcome.status === 'pending'
          ? outcome.status
          : 'rejected',
      reason:
        outcome.status === 'refused'
          ? outcome.reason
          : outcome.status === 'not_verified'
            ? 'SELF_SERVICE_NOT_VERIFIED'
            : undefined,
      unit: unit ?? '',
      unitIsDeclared: !!unit && cfg.subnationalUnits.some((u) => u.code === unit),
    });
    await this.platform.getAudit().record({
      action: 'enrolment.self.complete',
      actor: 'applicant',
      target: 'residentId' in outcome ? outcome.residentId : undefined,
      countryCode: cfg.countryCode,
      outcome: outcome.status === 'issued' || outcome.status === 'exists' ? 'success' : 'failure',
      metadata: {
        channel: 'self_service',
        entryPoint: clientId,
        status: outcome.status,
        subnationalUnit: unit,
        ownerAuthenticated: internal.ownerAuthenticated,
        bindingMethod: outcome.status === 'issued' ? internal.record?.binding.method : undefined,
        reason: internal.detail,
        refusalReference: outcome.status === 'refused' ? outcome.reference : undefined,
        faceMatch: internal.faceMatch,
      },
    });

    if (outcome.status !== 'issued' && outcome.status !== 'exists') return outcome;

    const factors: AuthFactor[] = internal.faceMatch?.matched ? ['otp', 'biometric'] : ['otp'];
    const assurance = assess(factors);
    await this.platform.getAudit().record({
      action: 'sso.login',
      actor: outcome.residentId,
      target: outcome.residentId,
      outcome: 'success',
      metadata: { factors, acr: assurance.acr, amr: assurance.amr, via: 'self_enrolment', entryPoint: clientId },
    });
    const returnTo = await this.provider.interactionResult(
      req,
      res,
      { login: { accountId: outcome.residentId, acr: assurance.acr, amr: assurance.amr } },
      { mergeWithLastSubmission: false },
    );
    // The credential is not returned here: this page is a service's sign-in, and the
    // resident collects their credential into a wallet through the issuance routes.
    return { status: 'signed_in', enrolment: outcome.status, returnTo };
  }

  /** The jurisdiction and service of this interaction, or 404 when it is not an entry point. */
  private async entryPointOf(req: Request, res: Response): Promise<{ cfg: CountryConfig; clientId: string }> {
    let clientId = '';
    try {
      const details = await this.provider.interactionDetails(req, res);
      if (details.prompt.name === 'login') clientId = String(details.params.client_id ?? '');
    } catch {
      /* no interaction: answered below, the same as a service that is not listed */
    }
    const found = clientId ? findRelyingParty(this.platform.listConfigs(), clientId) : undefined;
    if (!found || !isEntryPoint(found.cfg, clientId) || !SelfEnrolmentService.enabledFor(found.cfg)) {
      throw new NotFoundException();
    }
    return { cfg: found.cfg, clientId };
  }

  /**
   * What the sign-in page needs to offer enrolment, for a service listed as an entry point.
   * Undefined for every other service, and then the page has no trace of it.
   */
  private enrolEntryFor(clientId: string): EnrolEntryView | undefined {
    const found = clientId ? findRelyingParty(this.platform.listConfigs(), clientId) : undefined;
    if (!found || !isEntryPoint(found.cfg, clientId)) return undefined;
    const { cfg } = found;
    const auth = ownerAuthenticationOf(cfg.foundational.provider, {
      authenticatesApplicant: cfg.foundational.authenticatesApplicant,
    });
    if (!auth || auth.challenge !== 'otp') return undefined;
    const keys = declaredIdentifierKeys(cfg, auth.proofInput);
    return {
      units: cfg.subnationalUnits.map((u) => ({ code: u.code, name: u.name })),
      inputs: cfg.foundational.inputs
        .filter((i) => keys.includes(i.key))
        .map((i) => ({ key: i.key, label: i.label, pattern: i.pattern })),
      proofInput: auth.proofInput,
      faceMatch: cfg.enrolment.selfService.faceMatch === 'required',
    };
  }

  /**
   * What to tell a resident whose residence level is below what this service requires:
   * what is withheld, why, and where the level is raised. Undefined when nothing is withheld.
   */
  private async withheldFor(clientId: string, accountId: string | undefined): Promise<WithheldView | undefined> {
    const found = clientId ? findRelyingParty(this.platform.listConfigs(), clientId) : undefined;
    if (!found?.rp.minimumResidenceLevel || !accountId) return undefined;
    const resident = await this.platform.getStore().findByResidentId(accountId);
    const access = serviceAccessFor(found.rp, resident);
    if (access.meetsMinimum) return undefined;
    return {
      sector: found.rp.sector,
      minimum: found.rp.minimumResidenceLevel,
      level: access.level,
      desk: found.cfg.enrolment.deskPath,
    };
  }

  private uidFromReq(req: Request): string {
    return String((req.params as { uid?: string }).uid ?? '');
  }

  // ---- Consent (unchanged) -----------------------------------------------

  @Post(':uid/confirm')
  async confirm(@Req() req: Request, @Res() res: Response) {
    const details = await this.provider.interactionDetails(req, res);
    const { params, session } = details as any;

    const accountId = session?.accountId as string;
    const clientId = String(params.client_id);
    const requested = String(params.scope ?? 'openid');

    // Reuse the grant this resident's active consent already authorizes, rather than
    // minting a fresh one on every sign-in. A new grant per login would leave the earlier
    // ones live and untracked, so withdrawing consent would revoke only the most recent
    // session. One consent record, one grant, revoked together.
    const resident = await this.platform.getStore().findByResidentId(accountId);
    const priorConsent = resident
      ? await this.platform.getConsent().findActive(resident.residentId, clientId)
      : null;
    const priorGrant = priorConsent?.grantId
      ? await this.provider.Grant.find(priorConsent.grantId)
      : undefined;
    // What this service requires of a resident, against what the register holds for this
    // one (ADR-0019 s.8). Below the minimum the sign-in goes ahead and the service's sector
    // scope is withheld; the consent page has already said so.
    const rp = findRelyingParty(this.platform.listConfigs(), clientId)?.rp;
    const access = serviceAccessFor(rp, resident);
    // A grant written when the answer was different is not built on: it would either carry
    // the sector scope past a bar the resident no longer clears, or keep it from one who now
    // does. It is destroyed, with its tokens, and a grant that agrees with today is written.
    let reusedGrant = priorGrant;
    if (priorGrant && rp && !grantAgreesWithAccess(priorGrant, rp, access)) {
      await priorGrant.destroy();
      reusedGrant = undefined;
    }
    const grant = reusedGrant ?? new this.provider.Grant({ accountId, clientId });
    const written = writeScopes(grant, requested, rp, access);
    const grantId = await grant.save();

    if (resident) {
      // The consent record states what was released, which is not what was asked for when a
      // scope was withheld.
      const requestedScopes = written.granted;
      const scopes = requestedScopes.filter((s) => s !== 'openid');
      // The consent screen IS the evidence of agreement (ORCS §9), and the interaction uid is
      // where it is retained: it identifies the session the resident approved in, so a
      // disputed grant can be checked against the interaction rather than against the
      // assertion that one happened.
      //
      // `openid` is a data category, not an absence of one. It releases the pairwise subject
      // identifier -- which is personal data, and for an authentication-only sign-in it is the
      // ONLY category released. Deriving the categories from the non-openid scopes alone left
      // them empty for `scope=openid`, and an empty category list is refused, so a plain
      // sign-in could not complete at all. The e2e suite requests four scopes and never caught it.
      const dataCategories = [
        ...(requestedScopes.includes('openid') ? ['subject_identifier'] : []),
        ...scopes,
        // A service that declared a minimum is told the resident's residence level and
        // method at sign-in. That is a release of personal data, so it is on the record.
        ...(rp?.minimumResidenceLevel ? ['residence_level'] : []),
      ];
      const outcome = await this.platform.getConsent().grant({
        residentId: resident.residentId,
        subjectRef: resident.subjectRef,
        relyingParty: clientId,
        purpose: `Cross-sector access requested by ${clientId}`,
        scopes,
        dataCategories,
        evidence: {
          method: 'sso_consent_screen',
          at: new Date().toISOString(),
          reference: `interaction:${this.uidFromReq(req) || String((details as any).jti ?? '')}`,
        },
        grantId,
      });
      await this.platform.getAudit().record({
        action: 'consent.grant',
        actor: resident.residentId,
        target: clientId,
        outcome: outcome.ok ? 'success' : 'failure',
        metadata: outcome.ok
          ? { scopes, consentId: outcome.record.id, via: 'sso', ...(written.withheld.length ? { withheld: written.withheld, minimumResidenceLevel: access.minimum, residenceLevel: access.level } : {}) }
          : { scopes, via: 'sso', reason: outcome.reason },
      });
      // A refused grant must not finish the interaction as though consent were recorded.
      // Releasing claims on a consent the register declined to write is the exact gap §9
      // closes: the relying party would read the resident with nothing accountable behind it.
      if (!outcome.ok) {
        // Destroy the grant this request minted. Leaving it saved would strand an authorization
        // nothing points at -- and, worse, a later sign-in could find and reuse it, so the
        // refusal would be silently undone. A REUSED grant is left alone: it belongs to an
        // earlier consent that is still valid, and destroying it would revoke that one's session.
        if (!reusedGrant) {
          const minted = await this.provider.Grant.find(grantId);
          if (minted) await minted.destroy();
        }
        throw new BadRequestException(`Consent could not be recorded: ${outcome.reason}`);
      }
    }

    await this.provider.interactionFinished(
      req,
      res,
      { consent: { grantId } },
      { mergeWithLastSubmission: true },
    );
  }

  @Get(':uid/abort')
  async abort(@Req() req: Request, @Res() res: Response) {
    await this.provider.interactionFinished(
      req,
      res,
      { error: 'access_denied', error_description: 'The resident cancelled the sign-in' },
      { mergeWithLastSubmission: false },
    );
  }

  // ---- View helpers -------------------------------------------------------

  /**
   * Send an HTML page under a per-response CSP that permits no inline script or style
   * except this response's nonce.
   *
   * This is the sign-in page for the whole platform, so it is the single most valuable
   * injection target in it. Escaping in the view layer is the primary defence; this header
   * is the one that still holds if an escape is ever missed. `default-src 'none'` means
   * anything not named below -- an injected <img>, a beacon, an iframe -- is simply not
   * fetched, and the absence of `unsafe-inline` is what makes the nonce meaningful at all.
   */
  private renderHtml(res: Response, render: (nonce: string) => string) {
    const nonce = randomBytes(16).toString('base64');
    res.set('content-type', 'text/html; charset=utf-8');
    res.set('content-security-policy', cspHeader(nonce));
    res.set('referrer-policy', 'no-referrer');
    res.set('x-content-type-options', 'nosniff');
    res.end(render(nonce));
  }

  /**
   * Re-render the sign-in page with an error, keeping the jurisdiction branding.
   *
   * The failing paths have no client_id to hand, so it is recovered from the interaction
   * session. If that lookup fails the interaction is already gone and the citizen will be
   * bounced anyway, so falling back to the default chrome is enough -- it must not throw
   * over cosmetics on an error page.
   */
  private async renderLoginError(req: Request, res: Response, error: string) {
    let uid = this.uidFromReq(req);
    let clientId = '';
    try {
      const details = await this.provider.interactionDetails(req, res);
      uid = String(details.uid);
      clientId = String(details.params.client_id ?? '');
    } catch {
      /* interaction expired or absent; default chrome is fine */
    }
    this.renderHtml(res, (nonce) =>
      loginPage({ uid, nonce, error, ...this.chromeFor(clientId) }),
    );
  }

  /**
   * Resolve the branding for a page from the relying party that initiated the flow.
   *
   * The jurisdiction is derived from the client, not assumed: this deployment can serve
   * several subnational units at once, and taking `listConfigs()[0]` would show every
   * citizen the first configured unit's name no matter which one they are signing in to.
   * The config that registers the relying party is the one whose citizen is at the keyboard.
   *
   * An unknown client yields no name at all rather than its raw client_id -- see the
   * consent view for why a bare identifier must not be presented as a service's name.
   */
  private chromeFor(clientId: string): { brand: string; clientName?: string } {
    const configs = this.platform.listConfigs();
    let tenant = configs[0];
    let clientName: string | undefined;
    if (clientId) {
      for (const c of configs) {
        const rp = c.oidc.relyingParties.find((r) => r.clientId === clientId);
        if (rp) {
          tenant = c;
          clientName = rp.name ?? rp.clientId;
          break;
        }
      }
    }
    return {
      brand: tenant?.credential.issuerName ?? 'Residency Single Sign-On',
      clientName,
    };
  }
}

/** Per client address, per route, per minute: the self-enrolment budget, for the same routes. */
function entryEnrolRateLimit(): number {
  const raw = Number(process.env.SELF_ENROLMENT_RATE_LIMIT_PER_MINUTE ?? 10);
  return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 10;
}
