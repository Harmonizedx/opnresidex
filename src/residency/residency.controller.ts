// SPDX-License-Identifier: Apache-2.0
import {
  BadRequestException,
  ConflictException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  Res,
  ServiceUnavailableException,
  StreamableFile,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import {
  OperatorGuard,
  RequireRoles,
  RequestWithOperator,
  requireOperator,
} from '../common/operator.guard';
import { operatorActor } from '../core/operator/operator';
import { PlatformService } from '../platform/platform.service';
import { residentIdPattern } from '../core/residency/resident-id';
import {
  AddResidenceEvidenceDto,
  CaptureDto,
  CredentialTransitionDto,
  IdDocumentDto,
  IssueDto,
  LinkIdentityDto,
  LinkReasonDto,
  MergeResidentsDto,
  ReconcileDto,
  RecordReviewDto,
  ReferDto,
  RelinkIdentityDto,
  ResolveDisputeDto,
  TransitionRelationshipDto,
  VerifyDto,
  CredentialDeliveryDto,
} from './dto/residency.dto';
import { LinkOutcome } from '../core/identity/identity-link';
import { DEFAULT_METHOD_CEILING } from '../core/proofing/residence';
import {
  CapturePolicy,
  PortraitMatch,
  matchTransientPortrait,
  prepareCapture,
  readableCapture,
  saveCapture,
} from '../core/enrolment/capture';
import { IdDocumentInput, renderIdDocument } from '../core/enrolment/id-document';
import { IdDocumentFontError, renderIdDocumentPdf } from '../core/enrolment/id-document-pdf';
import type { Response } from 'express';
import { encodeCredentialQr } from '../core/offline/qr';
import { shortHash } from '../core/foundational/util';
import { withoutLapsedEvidence } from '../core/residency/refusal';
import { AuditAction } from '../core/audit/audit-log';
import { observeIssuance } from '../observability/metrics';

// Request DTOs (validated by the global ValidationPipe) live in ./dto/residency.dto.ts.
// The trust requirements the old inline docs described still hold: `binding` and
// `residenceEvidence` are only meaningful from an authenticated operator context (this
// endpoint sits behind OperatorGuard), and `phone` handling is governed by
// contactDirectory.mode and never written to the credential, audit log, or any response.

/**
 * Public residency API. Note there is no country-specific code here: the controller
 * only resolves a CountryConfig and delegates to the generic ResidencyService.
 */
/**
 * Attributes as they are printed. A `unit-list` attribute is stored as the unit's code, which
 * is what stays stable when a unit is renamed, and printed as its name, which is what a
 * person reading the document recognises.
 */
function printableAttributes(
  policy: CapturePolicy,
  attributes: Record<string, string>,
  units: { code: string; name: string }[],
): Record<string, string> {
  const out: Record<string, string> = { ...attributes };
  for (const decl of policy.attributes) {
    if (decl.source !== 'unit-list' || out[decl.key] === undefined) continue;
    out[decl.key] = units.find((u) => u.code === out[decl.key])?.name ?? out[decl.key];
  }
  return out;
}

/** The distinct evidence methods a request offered, from the known vocabulary only. */
function offeredMethods(evidence: unknown): string[] {
  if (!Array.isArray(evidence)) return [];
  const known = new Set<string>(Object.keys(DEFAULT_METHOD_CEILING));
  const seen = new Set<string>();
  for (const ev of evidence) {
    const method = ev && typeof ev === 'object' ? (ev as { method?: unknown }).method : undefined;
    if (typeof method === 'string' && known.has(method)) seen.add(method);
  }
  return [...seen].sort();
}

@Controller('residency')
export class ResidencyController {
  constructor(private platform: PlatformService) {}

  /** Which countries this deployment serves, and what inputs each foundational check needs. */
  @Get('countries')
  countries() {
    return this.platform.listConfigs().map((c) => ({
      countryCode: c.countryCode,
      countryName: c.countryName,
      provider: c.foundational.provider,
      inputs: c.foundational.inputs,
      subnationalUnits: c.subnationalUnits,
      // Applicant->identity binding policy, so an enrolment UI knows whether an operator
      // must attest binding and which methods this jurisdiction accepts.
      applicantBinding: c.residency.applicantBinding,
      // True when the foundational provider authenticates the owner itself (OTP / eID),
      // so the desk does not need to bind the applicant manually.
      authenticatesApplicant: c.foundational.authenticatesApplicant,
      // The resident id format this jurisdiction issues, plus a validation regex an MDA
      // system or capture UI can use without reimplementing the rules.
      residentIdFormat: c.residentId,
      residentIdPattern: residentIdPattern(c.residentId),
    }));
  }

  /**
   * Issue a residency credential for an applicant.
   *
   * Admin-guarded, for the same reason `revoke` is: minting a credential in someone's
   * name is at least as privileged as cancelling one. Two of this endpoint's own inputs
   * say so directly -- `binding` and `residenceEvidence` are documented above as only
   * meaningful from an authenticated operator context, because a caller who can post
   * their own `authority_attestation` is attesting their own residence, and one who can
   * self-assert `binding` clears the proofing bar a jurisdiction set at RAL2 without an
   * operator ever having looked at them.
   *
   * The audit entry names the operator who performed the enrolment, which is what makes
   * an attested binding meaningful after the fact: "an operator vouched for this person"
   * is only useful if you can say which one.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post('issue')
  async issue(@Req() req: RequestWithOperator, @Body() body: IssueDto) {
    const operator = requireOperator(req);
    const cfg = this.platform.getConfig(body.countryCode);
    if (!cfg) throw new NotFoundException(`No config for country ${body.countryCode}`);

    // What the counter captures beside the record (ADR-0005) is held to the jurisdiction's
    // declarations BEFORE anything is verified or issued: a missing required field or an
    // undeclared one is a mistake in the request, and finding it after a credential exists
    // would leave a resident enrolled without the fields the jurisdiction requires.
    const capturePolicy = this.platform.capturePolicyFor(cfg);
    const prepared = prepareCapture(
      capturePolicy,
      { attributes: body.attributes, portrait: body.portrait },
      { enrolling: true },
    );
    if (!prepared.ok) throw new BadRequestException({ error: prepared.reason, field: prepared.field });

    // Under `portrait.mode: transient` the photograph is put to the biometric authority
    // against the portrait the identity source holds, and then dropped: nothing below this
    // block keeps it. A match is offered to the engine as a `face_match` binding where the
    // officer attested none of their own, and counts only if the jurisdiction accepts that
    // method. A non-match binds nobody and is not itself a refusal: whether the enrolment
    // can proceed without a binding is the jurisdiction's binding policy, applied as ever.
    let faceMatch: PortraitMatch | undefined;
    let binding = body.binding;
    if (prepared.capture.portrait && capturePolicy.portrait.mode === 'transient') {
      faceMatch = await matchTransientPortrait(this.platform.getBiometricMatcher(), {
        countryCode: cfg.countryCode,
        identifiers: body.identifiers,
        identifierKeys: cfg.foundational.inputs.filter((i) => !i.secret).map((i) => i.key),
        portrait: prepared.capture.portrait,
      });
      if (faceMatch.matched && !binding) {
        binding = {
          method: 'face_match',
          ref: faceMatch.source,
          verifiedAt: new Date().toISOString(),
          ...(faceMatch.score != null ? { score: faceMatch.score } : {}),
        };
      }
    }

    const result = await this.platform.getResidency().issue(cfg, {
      countryCode: body.countryCode,
      subnationalUnit: body.subnationalUnit,
      identifiers: body.identifiers,
      holderId: body.holderId,
      challengeRef: body.challengeRef,
      proofOfResidence: body.proofOfResidence,
      binding,
      residenceEvidence: body.residenceEvidence,
      residenceSince: body.residenceSince,
      intentToReside: body.intentToReside,
      residenceMode: body.residenceMode,
      address: body.address,
      addressVerification: body.addressVerification,
      referralReference: body.referralReference,
      // ORCS §4.3 decision provenance: the record names the operator who actually decided,
      // not a generic marker. The audit entry below names the same actor.
      decidedBy: operatorActor(operator),
      context: { offline: body.offline === true },
    });

    // Outcome by class, for the dashboard. The unit is a label only when the jurisdiction
    // declares it: the service refuses an undeclared one, but a caller-chosen string must not
    // become a metric series either way.
    observeIssuance({
      status: result.status,
      reason: result.status === 'rejected' ? result.reason : undefined,
      unit: body.subnationalUnit,
      unitIsDeclared: cfg.subnationalUnits.some((u) => u.code === body.subnationalUnit),
    });

    // The capture is written once there is a resident to write it for, and only on a fresh
    // issuance: `exists` returns somebody already enrolled, whose captured fields are
    // corrected through the capture route, with its own audit entry, and not overwritten here.
    let captured: string[] | undefined;
    if (result.status === 'issued') {
      const saved = await saveCapture(
        this.platform.getCaptureStore(),
        capturePolicy,
        result.residentId,
        prepared.capture,
        operatorActor(operator),
      );
      if (saved) captured = [...Object.keys(saved.attributes), ...(saved.portrait ? ['portrait'] : [])];
    }

    // Contact capture, once we know which resident this is. Deliberately after issuance
    // and non-fatal: a phone number that cannot be stored must not cost the applicant
    // their credential.
    if (body.phone && 'residentId' in result && result.residentId) {
      await this.recordContact(result.residentId, body.phone);
    }

    await this.platform.getAudit().record({
      action: 'residency.issue',
      actor: operatorActor(operator),
      target: 'residentId' in result ? result.residentId : undefined,
      countryCode: cfg.countryCode,
      outcome: result.status === 'issued' || result.status === 'exists' ? 'success' : 'failure',
      metadata: {
        status: result.status,
        subnationalUnit: body.subnationalUnit,
        // Record which binding method was achieved (or why issuance was refused) so the
        // proofing decision is auditable, not just the pass/fail outcome.
        bindingMethod: result.status === 'issued' ? result.record.binding.method : undefined,
        reason: result.status === 'rejected' ? result.reason : undefined,
        // Asking an address authority is a disclosure to a third party, so it is on the
        // record whether or not the answer counted. Authority, kind and yes/no only: a
        // location capture is never written here (ADR-0022 s.7).
        addressChecks: 'addressChecks' in result ? result.addressChecks : undefined,
        // Which local fields were captured, by key. Never a value, never the photograph.
        captured,
        // What the biometric authority said about a photograph taken at the desk: the
        // verdict, the authority and its reason. Never the photograph.
        faceMatch,
      },
    });
    return result;
  }

  /**
   * What the counter holds for a resident beside the record (ADR-0005): the local fields the
   * jurisdiction declared, and a portrait where it stores one.
   *
   * Only what the jurisdiction declares TODAY is returned. A read is recorded as a
   * disclosure, so it appears in the resident's own access log.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Get(':residentId/capture')
  async readCapture(@Req() req: RequestWithOperator, @Param('residentId') residentId: string) {
    const operator = requireOperator(req);
    const { cfg } = await this.residentAndConfig(residentId);
    const policy = this.platform.capturePolicyFor(cfg);
    const stored = await this.platform.getCaptureStore().find(residentId);
    const capture = stored ? readableCapture(policy, stored) : null;
    await this.platform.getAudit().record({
      action: 'enrolment.capture.read',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: 'success',
      metadata: { portrait: !!capture?.portrait },
    });
    return {
      residentId,
      attributes: capture?.attributes ?? {},
      portrait: capture?.portrait ?? null,
      updatedAt: capture?.updatedAt ?? null,
    };
  }

  /**
   * Correct or add to a resident's capture. Attributes are merged: a field not named is left
   * as it was. A portrait replaces the one held, and is kept only where the jurisdiction's
   * mode is `stored`; under `transient` it is refused here, because there is no enrolment for
   * it to be matched in.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Put(':residentId/capture')
  async writeCapture(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: CaptureDto,
  ) {
    const operator = requireOperator(req);
    const { cfg } = await this.residentAndConfig(residentId);
    const policy = this.platform.capturePolicyFor(cfg);
    const prepared = prepareCapture(
      policy,
      { attributes: body.attributes, portrait: body.portrait },
      { enrolling: false },
    );
    if (!prepared.ok) throw new BadRequestException({ error: prepared.reason, field: prepared.field });
    if (prepared.capture.portrait && policy.portrait.mode !== 'stored') {
      throw new BadRequestException({ error: 'PORTRAIT_NOT_STORED' });
    }
    const saved = await saveCapture(
      this.platform.getCaptureStore(),
      policy,
      residentId,
      prepared.capture,
      operatorActor(operator),
    );
    await this.platform.getAudit().record({
      action: 'enrolment.capture.write',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: 'success',
      metadata: {
        fields: Object.keys(prepared.capture.attributes ?? {}),
        portrait: !!prepared.capture.portrait,
      },
    });
    const capture = saved ? readableCapture(policy, saved) : null;
    return {
      residentId,
      attributes: capture?.attributes ?? {},
      portrait: capture?.portrait ? { mime: capture.portrait.mime, capturedAt: capture.portrait.capturedAt } : null,
      updatedAt: capture?.updatedAt ?? null,
    };
  }

  /** Remove a resident's stored portrait and keep the rest of the capture. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Delete(':residentId/capture/portrait')
  async removePortrait(@Req() req: RequestWithOperator, @Param('residentId') residentId: string) {
    const operator = requireOperator(req);
    const { cfg } = await this.residentAndConfig(residentId);
    const removed = await this.platform
      .getCaptureStore()
      .removePortrait(residentId, operatorActor(operator), new Date().toISOString());
    await this.platform.getAudit().record({
      action: 'enrolment.capture.portrait.remove',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: removed ? 'success' : 'failure',
    });
    if (!removed) throw new NotFoundException('No portrait is stored for this resident');
    return { residentId, removed: true };
  }

  /**
   * The printed ID document for a resident (ADR-0005 s.3), as SVG.
   *
   * The caller supplies the credential, because the register does not keep one: it is
   * returned once, at issuance. It is verified, and must be this resident's current
   * credential, before anything is drawn. The QR on the document is that credential, so the
   * paper verifies offline by the same mechanism a wallet does.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':residentId/id-document')
  @HttpCode(200)
  async idDocument(
    @Req() req: RequestWithOperator,
    @Res({ passthrough: true }) res: Response,
    @Param('residentId') residentId: string,
    @Body() body: IdDocumentDto,
  ): Promise<string | StreamableFile> {
    const operator = requireOperator(req);
    const { record, cfg } = await this.residentAndConfig(residentId);
    if (!cfg.idDocument.enabled) throw new NotFoundException('No ID document is configured for this jurisdiction');

    await this.platform.syncStatusList(cfg);
    const outcome = await this.platform.getVerifier().verify(body.credential, { offline: false });
    const subjectId = outcome.subject?.residentId;
    if (!outcome.valid || subjectId !== residentId) {
      await this.platform.getAudit().record({
        action: 'residency.id-document.render',
        actor: operatorActor(operator),
        target: residentId,
        countryCode: cfg.countryCode,
        outcome: 'failure',
        metadata: { reason: outcome.valid ? 'CREDENTIAL_NOT_THIS_RESIDENT' : outcome.reason },
      });
      throw new BadRequestException({
        error: outcome.valid ? 'CREDENTIAL_NOT_THIS_RESIDENT' : 'CREDENTIAL_NOT_VALID',
        reason: outcome.valid ? undefined : outcome.reason,
      });
    }

    const policy = this.platform.capturePolicyFor(cfg);
    const stored = await this.platform.getCaptureStore().find(residentId);
    const capture = stored ? readableCapture(policy, stored) : null;
    const qr = await encodeCredentialQr(body.credential, {
      residentId,
      integrity: shortHash(body.credential),
    });
    const unit = cfg.subnationalUnits.find((u) => u.code === record.subnationalUnit);
    const input: IdDocumentInput = {
      layout: cfg.idDocument,
      issuerName: cfg.credential.issuerName,
      record: {
        residentId: record.residentId,
        fullName: record.person.fullName,
        givenName: record.person.givenName,
        familyName: record.person.familyName,
        dateOfBirth: record.person.dateOfBirth,
        gender: record.person.gender,
        subnationalUnit: unit?.name ?? record.subnationalUnit,
      },
      attributes: capture ? printableAttributes(policy, capture.attributes, cfg.subnationalUnits) : undefined,
      attributeLabels: Object.fromEntries(policy.attributes.map((a) => [a.key, a.label])),
      qrPayload: qr.payload,
      qrMode: qr.mode,
      portrait: capture?.portrait ? { mime: capture.portrait.mime, data: capture.portrait.data } : undefined,
      logo: this.platform.idDocumentLogoFor(cfg) ?? undefined,
    };
    // The jurisdiction's format decides what is written; the layout is the same either way.
    const fonts = this.platform.idDocumentFontsFor(cfg);
    let printed: string[];
    let document: string | StreamableFile;
    if (cfg.idDocument.format === 'pdf' && fonts) {
      try {
        const pdf = await renderIdDocumentPdf(input, fonts);
        printed = pdf.printed;
        document = new StreamableFile(pdf.pdf, {
          type: 'application/pdf',
          disposition: `inline; filename="id-document-${residentId}.pdf"`,
        });
      } catch (e) {
        if (!(e instanceof IdDocumentFontError)) throw e;
        // A font that cannot print this resident's name. Refused, and said why, so the
        // officer is not handed a document with the name set wrongly.
        await this.platform.getAudit().record({
          action: 'residency.id-document.render',
          actor: operatorActor(operator),
          target: residentId,
          countryCode: cfg.countryCode,
          outcome: 'failure',
          metadata: { reason: e.code, format: 'pdf', missingCharacters: e.missing.length },
        });
        throw new UnprocessableEntityException({ error: e.code, message: e.message });
      }
    } else {
      const svg = renderIdDocument(input);
      printed = svg.printed;
      document = svg.svg;
      res.type('image/svg+xml; charset=utf-8');
    }
    await this.platform.getAudit().record({
      action: 'residency.id-document.render',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: 'success',
      metadata: {
        fields: printed,
        format: cfg.idDocument.format,
        qr: qr.mode,
        portrait: !!capture?.portrait && cfg.idDocument.showPortrait,
      },
    });
    return document;
  }

  /**
   * Add residence evidence to somebody already enrolled (ADR-0021 s.6).
   *
   * The officer attests more about where the person lives. It is evaluated under the
   * jurisdiction's residence policy together with what the record already holds. Where the
   * level rises, the answer carries a new credential and the old one is `REPLACED`; where it
   * does not, nothing changes and the answer says what the evidence reached. Either way the
   * attempt is audited: the levels and the methods offered, never the evidence.
   *
   * 404 where the jurisdiction has not enabled it, so a deployment that has not is exactly
   * as it was.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':residentId/residence-evidence')
  @HttpCode(200)
  async addResidenceEvidence(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: AddResidenceEvidenceDto,
  ) {
    const operator = requireOperator(req);
    const { cfg } = await this.residentAndConfig(residentId);
    if (!cfg.enrolment.addEvidence.enabled) {
      throw new NotFoundException('Adding residence evidence is not enabled for this jurisdiction');
    }
    if (!Array.isArray(body.residenceEvidence)) {
      throw new BadRequestException({ error: 'NO_RESIDENCE_EVIDENCE' });
    }

    const result = await this.platform.getResidency().addResidenceEvidence(cfg, residentId, {
      residenceEvidence: body.residenceEvidence,
      residenceSince: body.residenceSince,
      holderId: body.holderId,
      decidedBy: operatorActor(operator),
    });
    // The replaced credential's bit was set by the engine; this publishes the list it is on.
    if (result.status === 'upgraded') await this.platform.syncStatusList(cfg);

    await this.platform.getAudit().record({
      action: 'residency.evidence.add',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: result.status === 'upgraded' || result.status === 'unchanged' ? 'success' : 'failure',
      metadata: {
        status: result.status,
        // Which kinds of evidence were offered, as a closed vocabulary. Never a reference,
        // a unit or a date from them.
        methodsOffered: offeredMethods(body.residenceEvidence),
        ...(result.status === 'upgraded'
          ? { from: result.from, to: result.to, method: result.method, credentialReplaced: true }
          : {}),
        ...(result.status === 'unchanged'
          ? { level: result.level, evaluated: result.evaluated, reason: result.reason }
          : {}),
        ...(result.status === 'refused' ? { reason: result.reason } : {}),
      },
    });

    if (result.status === 'unknown') throw new NotFoundException('Unknown residentId');
    if (result.status === 'refused') {
      const conflict = result.reason === 'CREDENTIAL_CHANGED_CONCURRENTLY';
      if (conflict) throw new ConflictException({ error: result.reason });
      throw new BadRequestException({ error: result.reason });
    }
    if (result.status === 'unchanged') return result;
    return {
      status: result.status,
      residentId: result.residentId,
      from: result.from,
      to: result.to,
      method: result.method,
      credentialJwt: result.credentialJwt,
      credentialStatus: result.record.credentialStatus,
    };
  }

  /** The resident's record and their jurisdiction's config, or a 404. */
  private async residentAndConfig(residentId: string) {
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record || record.erasedAt) throw new NotFoundException('Unknown residentId');
    const cfg = this.platform.getConfig(record.countryCode);
    if (!cfg) throw new NotFoundException(`No config for country ${record.countryCode}`);
    return { record, cfg };
  }

  /**
   * Store what this deployment is configured to keep of a contact number.
   *
   * The hash is always kept: it is what USSD matching and duplicate detection use, and it
   * cannot be dialled or reversed. The ciphertext is kept only under
   * `contactDirectory.mode: encrypted`, because that is the only mode where this system is
   * the one that has to place the call.
   */
  private async recordContact(residentId: string, phone: string): Promise<void> {
    await this.platform.recordResidentContact(residentId, phone);
  }

  /**
   * Look up one resident's residency status.
   *
   * ## Why this is operator-guarded (OR-03)
   *
   * It was open. A residency ID is semi-public by design — printed on cards, carried in QR
   * codes, the same reasoning the `revoke` route below states — so an unauthenticated
   * caller holding or guessing one learned, from a 200 against a 404, that the person is
   * registered, and then read their `subnationalUnit`, `assuranceLevel`, `provisional`
   * flag and enrolment date. "Non-sensitive residency status only" was true field by field
   * and wrong in aggregate: for a resident of a minority community, where they are
   * registered is the attribute that matters, and existence alone is enough to confirm
   * someone is in the register at all.
   *
   * No `@RequireRoles`: any authenticated operator may read a status. The guard is here to
   * establish that a caller is staff, not to rank them.
   */
  @UseGuards(OperatorGuard)
  @Get(':residentId')
  async lookup(@Param('residentId') residentId: string) {
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');
    // Return non-sensitive residency status only.
    return {
      residentId: record.residentId,
      countryCode: record.countryCode,
      subnationalUnit: record.subnationalUnit,
      assuranceLevel: record.assuranceLevel,
      provisional: record.provisional,
      createdAt: record.createdAt,
    };
  }

  /**
   * Revoke a residency credential.
   *
   * Admin-guarded: revocation is a privileged, destructive act on someone else's identity,
   * and residency IDs are semi-public by design (printed on cards, carried in QR codes), so
   * an unguarded route would let anyone who can read an ID cancel that person's credential.
   * The audit entry names the operator who did it.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('revoker')
  @Post('revoke/:residentId')
  async revoke(@Req() req: RequestWithOperator, @Param('residentId') residentId: string) {
    const operator = requireOperator(req);
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');
    const cfg = this.platform.getConfig(record.countryCode)!;
    const ok = await this.platform.getResidency().revoke(cfg, residentId);
    await this.platform.syncStatusList(cfg);
    await this.platform.getAudit().record({
      action: 'residency.revoke',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: ok ? 'success' : 'failure',
    });
    return { revoked: ok };
  }

  /**
   * Move a residency relationship to another state: end it, suspend it, reinstate it.
   *
   * This is the act revoking a credential could never express. Revocation says a key is dead;
   * this says the person's relationship to this jurisdiction changed, and records who decided,
   * when, and why. ORCS §10 asks the same four things of revocation and does not get them yet
   * (finding G-07), which is exactly why the two must not share one lever.
   *
   * Deliberately does NOT revoke the credential as a side effect. A jurisdiction ending a
   * residency will usually want to revoke too, but making that automatic would re-collapse the
   * two acts and leave the audit trail unable to say which one was intended -- the conflation
   * ADR-0007 exists to undo. The caller makes both calls, and both are audited.
   *
   * `revoker`-guarded, matching revocation: this is a privileged act on somebody else's
   * identity, and resident ids are semi-public by design.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('revoker')
  @Post(':residentId/relationship/transition')
  async transitionRelationship(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: TransitionRelationshipDto,
  ) {
    const operator = requireOperator(req);
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');

    const result = await this.platform.getResidency().transitionRelationship(residentId, {
      to: body.status,
      by: operatorActor(operator),
      reason: body.reason,
    });

    await this.platform.getAudit().record({
      action: 'residency.relationship.transition',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: record.countryCode,
      outcome: result.ok ? 'success' : 'failure',
    });

    if (!result.ok) throw new BadRequestException(result.reason);
    return {
      residentId,
      from: result.from,
      to: result.to,
      relationship: result.record.relationship,
    };
  }

  /**
   * What this relationship states about itself (ORCS §4.3).
   *
   * Separate from `GET /residency/{residentId}`, which reports registration details that
   * cannot change. This is the one that can.
   */
  @Get(':residentId/relationship')
  async relationship(@Param('residentId') residentId: string) {
    const attrs = await this.platform.getResidency().relationshipFor(residentId);
    if (!attrs) throw new NotFoundException('Unknown residentId');
    return { residentId, relationship: attrs };
  }

  /**
   * Move a credential through its ORCS §10 lifecycle: suspend it, reinstate it, revoke it,
   * or record that it was replaced.
   *
   * This is what `POST /residency/revoke/{residentId}` could not do. That endpoint flipped a
   * bit and returned true; a cleared bit was indistinguishable from one never set, and nothing
   * recorded who decided, why, or where a citizen contests it. §10 requires all four, and the
   * engine refuses a terminal transition that is missing any of them rather than writing a
   * blank into the record.
   *
   * Distinct from `/relationship/transition`: that says whether the person still resides here,
   * this says whether this key still works.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('revoker')
  @Post(':residentId/credential/transition')
  async transitionCredential(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: CredentialTransitionDto,
  ) {
    const operator = requireOperator(req);
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');
    const cfg = this.platform.getConfig(record.countryCode)!;

    const result = await this.platform.getResidency().transitionCredential(cfg, residentId, {
      to: body.status,
      reason: body.reason,
      // The authority is the authenticated operator, never something the caller asserts.
      authority: operatorActor(operator),
      appealPath: body.appealPath ?? cfg.credential.appealPath,
      supersededBy: body.supersededBy,
    });

    await this.platform.getAudit().record({
      action: 'residency.credential.transition',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: result.ok ? 'success' : 'failure',
    });

    if (!result.ok) throw new BadRequestException(result.reason);
    await this.platform.syncStatusList(cfg);
    return {
      residentId,
      from: result.from,
      to: result.to,
      credentialStatus: result.record.credentialStatus,
    };
  }

  /**
   * Refer an applicant who has no foundational identifier (ADR-0016).
   *
   * The register is keyed on a verified identifier, so this person cannot be enrolled today.
   * The referral is what they are given instead of nothing: a reference, where the identifier
   * is obtained, how the decision is contested, and the assurance that the residence evidence
   * they brought is kept until the stated date. When they return, `POST /residency/issue`
   * with `referralReference` completes the enrolment from it.
   *
   * No person record is created and nothing identifying is stored, which is why the audit
   * entry has no target and the reference is not written to it.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post('referrals')
  async refer(@Req() req: RequestWithOperator, @Body() body: ReferDto) {
    const operator = requireOperator(req);
    const cfg = this.platform.getConfig(body.countryCode);
    if (!cfg) throw new NotFoundException(`No config for country ${body.countryCode}`);

    const result = await this.platform.getResidency().refer(cfg, {
      countryCode: body.countryCode,
      subnationalUnit: body.subnationalUnit,
      residenceEvidence: body.residenceEvidence,
      address: body.address,
      residenceSince: body.residenceSince,
      intentToReside: body.intentToReside,
      residenceMode: body.residenceMode,
      decidedBy: operatorActor(operator),
    });
    if (result.status === 'rejected') throw new BadRequestException({ error: result.reason });
    if (result.status === 'unavailable') throw new ServiceUnavailableException({ error: result.reason });

    // Counted beside refusals on the dashboard, under its own reason: no credential issued.
    observeIssuance({
      status: 'rejected',
      reason: result.reason,
      unit: body.subnationalUnit,
      unitIsDeclared: cfg.subnationalUnits.some((u) => u.code === body.subnationalUnit),
    });

    await this.platform.getAudit().record({
      action: 'residency.refer',
      actor: operatorActor(operator),
      countryCode: cfg.countryCode,
      outcome: 'success',
      metadata: {
        subnationalUnit: body.subnationalUnit,
        reason: result.reason,
        evidenceRetained: result.evidenceRetainedUntil != null,
      },
    });
    return result;
  }

  /**
   * Look up a refused application by the reference the applicant was given.
   *
   * Operator-guarded, and the reference is the lookup key rather than a person's name or
   * number: an operator can answer "why was I refused" for somebody standing at the desk with
   * their slip, without anyone being able to enumerate who a jurisdiction has turned away.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Get('refusals/:reference')
  async refusal(@Param('reference') reference: string) {
    const record = await this.platform.getRefusalStore().findByReference(reference);
    if (!record) throw new NotFoundException('Unknown refusal reference');
    // Evidence kept for a referral is not shown past its date, swept or not.
    return withoutLapsedEvidence(record, new Date().toISOString());
  }

  /**
   * Record that a person reconsidered a refusal, and what they concluded.
   *
   * This is the human intervention NDPA 2023 s.37 (and GDPR Art.22, and Convention 108+)
   * requires when software refused somebody on its own. The reviewer is named, and
   * `overturned` is a genuine outcome -- a review that could only ever uphold would not be one.
   *
   * Overturning does not itself enrol the applicant. It records that the refusal no longer
   * stands, and the operator then issues normally; nothing blocks a fresh application. Making
   * it automatic would hide a second decision inside the first.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post('refusals/:reference/review')
  async reviewRefusal(
    @Req() req: RequestWithOperator,
    @Param('reference') reference: string,
    @Body() body: RecordReviewDto,
  ) {
    const operator = requireOperator(req);
    const updated = await this.platform.getRefusalStore().recordReview(reference, {
      status: body.status,
      by: operatorActor(operator),
      at: new Date().toISOString(),
      note: body.note,
    });
    if (!updated) throw new NotFoundException('Unknown refusal reference');

    await this.platform.getAudit().record({
      action: 'residency.refusal.review',
      actor: operatorActor(operator),
      target: reference,
      countryCode: updated.countryCode,
      outcome: 'success',
      metadata: { status: body.status },
    });
    return updated;
  }

  // ---- identity links (ORCS §11) ----------------------------------------------------------
  //
  // Route shapes: the person-scoped ones live under `:residentId/identity-links`; the
  // link-scoped ones under the literal `identity-links/:linkId`, which Express matches
  // ahead of `:residentId/...` only where the trailing segments differ, and they do.
  //
  // Roles follow the weight of the act. LINK and DISPUTE are registrar work at the desk.
  // UNLINK and RELINK change whose identity a record is, the same authority as ending a
  // relationship, so they need `revoker`. MERGE and SPLIT rewrite which people exist in the
  // register and need `admin`. Every refusal the registry returns is a 400 carrying its
  // reason; an unknown resident, link or merge is a 404.

  /** A person's identity links, current and closed, with their history. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Get(':residentId/identity-links')
  async identityLinks(@Param('residentId') residentId: string) {
    const links = await this.platform.getResidency().identityLinksFor(residentId);
    if (!links) throw new NotFoundException('Unknown residentId');
    const history = await this.platform.getIdentityLinks().historyFor(residentId);
    const restrictions = await this.platform.getResidency().restrictions(residentId);
    return { residentId, links, history, restrictions };
  }

  /** LINK an identifier to a person. The identifier is tokenized here and stored only as a reference. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':residentId/identity-links')
  async linkIdentity(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: LinkIdentityDto,
  ) {
    const operator = requireOperator(req);
    const identifierRef = this.platform.tokenizeIdentifier(body.identifierType, body.identifier);
    const out = await this.platform.getResidency().linkIdentity(residentId, {
      identifierType: body.identifierType,
      identifierRef,
      by: operatorActor(operator),
      evidenceRefs: body.evidenceRefs,
      reason: body.reason,
    });
    await this.auditLink('identity.link', operator, residentId, out, { identifierType: body.identifierType });
    return this.linkOutcome(out);
  }

  /** One link and everything that ever happened to it. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Get('identity-links/:linkId')
  async identityLink(@Param('linkId') linkId: string) {
    const link = await this.platform.getIdentityLinks().find(linkId);
    if (!link) throw new NotFoundException('Unknown link');
    return { link, history: await this.platform.getIdentityLinks().history(linkId) };
  }

  /** DISPUTE: mark a link as contested. Issuing or delivering a credential is refused until it is resolved. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post('identity-links/:linkId/dispute')
  async disputeIdentityLink(
    @Req() req: RequestWithOperator,
    @Param('linkId') linkId: string,
    @Body() body: LinkReasonDto,
  ) {
    const operator = requireOperator(req);
    const out = await this.platform.getResidency().disputeIdentityLink(linkId, { by: operatorActor(operator), reason: body.reason });
    await this.auditLink('identity.link.dispute', operator, linkId, out);
    return this.linkOutcome(out);
  }

  /** The other outcome of a review: the link was correct, and use may resume. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post('identity-links/:linkId/dispute/resolve')
  async resolveIdentityLinkDispute(
    @Req() req: RequestWithOperator,
    @Param('linkId') linkId: string,
    @Body() body: ResolveDisputeDto,
  ) {
    const operator = requireOperator(req);
    const out = await this.platform.getResidency().resolveIdentityLinkDispute(linkId, { by: operatorActor(operator), resolution: body.resolution });
    await this.auditLink('identity.link.dispute.resolve', operator, linkId, out);
    return this.linkOutcome(out);
  }

  /**
   * UNLINK. For the foundational identifier the relationship is suspended first (ORCS §7)
   * and the record stops matching the identifier; the reference lives on in the closed link.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('revoker')
  @Post(':residentId/identity-links/:linkId/unlink')
  async unlinkIdentity(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Param('linkId') linkId: string,
    @Body() body: LinkReasonDto,
  ) {
    const operator = requireOperator(req);
    const out = await this.platform.getResidency().unlinkIdentity(residentId, linkId, { by: operatorActor(operator), reason: body.reason });
    await this.auditLink('identity.link.unlink', operator, linkId, out, { residentId });
    return this.linkOutcome(out);
  }

  /** RELINK the identifier to the right person, after adjudication. */
  @UseGuards(OperatorGuard)
  @RequireRoles('revoker')
  @Post('identity-links/:linkId/relink')
  async relinkIdentity(
    @Req() req: RequestWithOperator,
    @Param('linkId') linkId: string,
    @Body() body: RelinkIdentityDto,
  ) {
    const operator = requireOperator(req);
    const out = await this.platform.getResidency().relinkIdentity(linkId, {
      toResidentId: body.residentId,
      by: operatorActor(operator),
      reason: body.reason,
      evidenceRefs: body.evidenceRefs,
    });
    await this.auditLink('identity.link.relink', operator, linkId, out, { toResidentId: body.residentId });
    return this.linkOutcome(out);
  }

  /**
   * MERGE a duplicate into this resident. The duplicate's identifiers move here, its
   * relationship is ENDED naming this resident, and its credential is REPLACED by this one's.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('admin')
  @Post(':residentId/merge')
  async mergeResidents(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: MergeResidentsDto,
  ) {
    const operator = requireOperator(req);
    const survivor = await this.platform.getStore().findByResidentId(residentId);
    if (!survivor) throw new NotFoundException('Unknown residentId');
    const cfg = this.platform.getConfig(survivor.countryCode)!;
    const out = await this.platform.getResidency().mergeResidents(cfg, {
      survivorId: residentId,
      duplicateId: body.duplicateResidentId,
      by: operatorActor(operator),
      reason: body.reason,
    });
    await this.auditLink('identity.merge', operator, residentId, out, { duplicateResidentId: body.duplicateResidentId });
    return this.linkOutcome(out);
  }

  /** A merge, and whether it has been split. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Get('merges/:mergeId')
  async merge(@Param('mergeId') mergeId: string) {
    const merge = await this.platform.getIdentityLinks().merged(mergeId);
    if (!merge) throw new NotFoundException('Unknown merge');
    return merge;
  }

  /** SPLIT: reverse a merge. The restored person re-enrols to open a fresh relationship. */
  @UseGuards(OperatorGuard)
  @RequireRoles('admin')
  @Post('merges/:mergeId/split')
  async splitMerge(
    @Req() req: RequestWithOperator,
    @Param('mergeId') mergeId: string,
    @Body() body: LinkReasonDto,
  ) {
    const operator = requireOperator(req);
    const out = await this.platform.getResidency().splitMerge(mergeId, { by: operatorActor(operator), reason: body.reason });
    await this.auditLink('identity.split', operator, mergeId, out);
    return this.linkOutcome(out);
  }

  private async auditLink(
    action: AuditAction,
    operator: Parameters<typeof operatorActor>[0],
    target: string,
    out: LinkOutcome<object>,
    metadata: Record<string, unknown> = {},
  ) {
    await this.platform.getAudit().record({
      action,
      actor: operatorActor(operator),
      target,
      outcome: out.ok ? 'success' : 'failure',
      metadata: out.ok ? metadata : { ...metadata, reason: out.reason },
    });
  }

  /** A registry refusal is a 400 with its reason; an unknown thing is a 404; success is the outcome. */
  private linkOutcome<T extends object>(out: LinkOutcome<T>): T {
    if (out.ok) {
      const { ok: _ok, ...rest } = out;
      return rest as T;
    }
    if (/^UNKNOWN_/.test(out.reason)) throw new NotFoundException(out.reason);
    throw new BadRequestException(out.reason);
  }

  /**
   * Record that a credential was handed over, collected, dispatched, or failed to arrive.
   *
   * The step between issuance and possession, which nothing else records, and the one every
   * card programme in this project's first country has stalled on. Under
   * `credential.activateOn: first_delivery` the first delivered or collected event is also
   * what moves the credential from ISSUED to ACTIVE, through the ordinary transition so the
   * status lists are published the same way as for any other change. Wallet collection over
   * OpenID4VCI is recorded by the protocol itself; this endpoint is for the channels where a
   * person is the witness, which is why it needs one.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':residentId/credential/deliveries')
  async recordDelivery(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: CredentialDeliveryDto,
  ) {
    const operator = requireOperator(req);
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');
    const cfg = this.platform.getConfig(record.countryCode)!;

    const result = await this.platform.getResidency().recordDelivery(cfg, residentId, {
      channel: body.channel,
      status: body.status,
      by: operatorActor(operator),
      failureReason: body.failureReason,
      evidenceRef: body.evidenceRef,
      at: body.at,
    });

    await this.platform.getAudit().record({
      action: 'residency.credential.delivery',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: result.ok ? 'success' : 'failure',
      metadata: { channel: body.channel, status: body.status },
    });

    if (!result.ok) throw new BadRequestException(result.reason);
    if (result.activated) await this.platform.syncStatusList(cfg);
    return {
      residentId,
      event: result.event,
      activated: result.activated,
      credentialStatus: result.credentialStatus,
    };
  }

  /** Every delivery event recorded for a resident, oldest first. */
  @UseGuards(OperatorGuard)
  @RequireRoles('support')
  @Get(':residentId/credential/deliveries')
  async deliveries(@Param('residentId') residentId: string) {
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');
    const events = await this.platform.getResidency().deliveriesFor(residentId);
    return { residentId, events };
  }

  /** The credential's ORCS §10 status: why, by whom, when, and how to appeal. */
  @Get(':residentId/credential')
  async credentialStatus(@Param('residentId') residentId: string) {
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');
    const cfg = this.platform.getConfig(record.countryCode)!;
    const status = await this.platform.getResidency().credentialStatusFor(cfg, residentId);
    // Credentials this record held before, and how each ended (ADR-0021 s.6). What happened
    // and when, and which credential took its place. Not who decided: that is on the record
    // and in the audit log, for an operator, and this route is read by anybody.
    const previous = (record.previousCredentials ?? []).map((p) => ({
      status: p.status.status,
      at: p.status.at,
      reason: p.status.reason,
      supersededBy: p.status.supersededBy,
    }));
    return { residentId, credentialStatus: status, ...(previous.length ? { previous } : {}) };
  }

  /**
   * Erase a resident's personal data, on request or under retention policy.
   *
   * The mechanism DPG Standard indicator 7 and ORCS §14 require. Three things happen, in this
   * order, and the order is the design:
   *
   *   1. The credential is revoked, so what the citizen holds is dead before its subject
   *      becomes unidentifiable. Erasing first would leave a credential that still verifies
   *      against a register no longer able to say whose it is.
   *   2. Every identifying field on the record is destroyed -- names, date of birth, gender,
   *      contact details, and the tokenized reference linking it to a foundational identity.
   *   3. Audit events naming the subject are REDACTED, not deleted. The rows and their hashes
   *      stay, so the tamper-evident chain still verifies; the plaintext goes; and each
   *      redaction is itself appended as a chained event naming who did it and under what
   *      authority. Erasure cannot be performed invisibly.
   *
   * `admin`-guarded rather than `revoker`: this is more destructive than revocation, and a
   * caller who can erase can also destroy the evidence of their own earlier actions --
   * which is exactly why the redaction record exists and why the actor is named in it.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('admin')
  @Post(':residentId/erase')
  async erase(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: { reason?: string; legalBasis?: string },
  ) {
    const operator = requireOperator(req);
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');
    const cfg = this.platform.getConfig(record.countryCode)!;

    const result = await this.platform.getResidency().erase(cfg, residentId);
    await this.platform.syncStatusList(cfg);

    // Recorded BEFORE redaction, so the erasure itself is in the chain that gets verified.
    await this.platform.getAudit().record({
      action: 'resident.erase',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      outcome: result.status === 'unknown' ? 'failure' : 'success',
      metadata: {
        status: result.status,
        reason: body?.reason ?? null,
        legalBasis: body?.legalBasis ?? null,
      },
    });

    const redactedSeqs = await this.platform.getAudit().redactSubject(residentId, {
      actor: operatorActor(operator),
      reason: body?.reason ?? 'erasure request',
      legalBasis: body?.legalBasis,
    });

    const chain = await this.platform.getAudit().verifyChain();
    return {
      status: result.status,
      residentId,
      erasedAt: result.record?.erasedAt,
      auditEventsRedacted: redactedSeqs.length,
      // Returned so the caller can see, in the same response, that erasing did not damage
      // the integrity guarantee. A DPO signing off on a deletion should not have to take
      // that on trust.
      auditChainIntact: chain.ok,
    };
  }

  /**
   * Confirm a provisionally-issued residency against the live foundational authority.
   *
   * `registrar`-guarded, like issuance, because it is the same act finished late: an
   * enrolment that could not reach the authority at the desk being completed once it can.
   *
   * The identifiers are submitted again rather than replayed from the record, because the
   * raw national id is never stored. The outcome is deliberately four-valued — a gateway
   * that is down (`unconfirmed`) is not the same as the authority naming a different person
   * (`mismatch`), and collapsing them would hide a data-quality incident behind a retry.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':residentId/reconcile')
  async reconcile(
    @Req() req: RequestWithOperator,
    @Param('residentId') residentId: string,
    @Body() body: ReconcileDto,
  ) {
    const operator = requireOperator(req);
    const record = await this.platform.getStore().findByResidentId(residentId);
    if (!record) throw new NotFoundException('Unknown residentId');
    const cfg = this.platform.getConfig(record.countryCode);
    if (!cfg) throw new NotFoundException('No config for this record');

    const outcome = await this.platform
      .getResidency()
      .reconcile(cfg, residentId, body.identifiers);

    await this.platform.getAudit().record({
      action: 'residency.reconcile',
      actor: operatorActor(operator),
      target: residentId,
      countryCode: cfg.countryCode,
      // A mismatch is a failure of the check, not of the request: it is the outcome an
      // investigator most needs to find later, so it is recorded as one.
      outcome: outcome.status === 'confirmed' || outcome.status === 'already-confirmed' ? 'success' : 'failure',
      metadata: {
        result: outcome.status,
        reason: 'reason' in outcome ? outcome.reason : undefined,
      },
    });

    return {
      status: outcome.status,
      reason: 'reason' in outcome ? outcome.reason : undefined,
      provisional: 'record' in outcome ? outcome.record.provisional : undefined,
    };
  }

  /**
   * Revoke provisional records never confirmed within the policy window.
   *
   * **Dry run unless `confirm: true`**, for the same reason as the retention sweep: it acts
   * in bulk on other people's credentials, and an operator should see the list before it
   * happens rather than afterwards.
   *
   * Does nothing when no window is configured, reported as `skipped` rather than as an empty
   * success — "nothing was due" and "the policy is switched off" look identical otherwise.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('admin')
  @Post('provisional/sweep')
  async provisionalSweep(
    @Req() req: RequestWithOperator,
    @Body() body: { countryCode?: string; confirm?: boolean },
  ) {
    const operator = requireOperator(req);
    const configs = body?.countryCode
      ? [this.platform.getConfig(body.countryCode)].filter(Boolean)
      : this.platform.listConfigs();
    if (!configs.length) throw new NotFoundException('No matching country config');

    const report: Array<Record<string, unknown>> = [];
    for (const cfg of configs as NonNullable<(typeof configs)[number]>[]) {
      const window = cfg.residency.provisionalMaxAgeDays;
      if (!window) {
        report.push({ countryCode: cfg.countryCode, skipped: 'no provisionalMaxAgeDays configured', expired: 0 });
        continue;
      }
      const cutoff = new Date(Date.now() - window * 86_400_000).toISOString();
      const { items } = await this.platform
        .getStore()
        .list({ countryCode: cfg.countryCode, provisional: true, limit: 500 });
      const due = items.filter((r) => !r.erasedAt && r.createdAt < cutoff).map((r) => r.residentId);

      if (body?.confirm !== true) {
        report.push({ countryCode: cfg.countryCode, dueCount: due.length, due, expired: 0, dryRun: true });
        continue;
      }

      const swept = await this.platform.getResidency().expireProvisional(cfg);
      await this.platform.syncStatusList(cfg);
      await this.platform.getAudit().record({
        action: 'residency.provisional.expire',
        actor: operatorActor(operator),
        countryCode: cfg.countryCode,
        outcome: 'success',
        metadata: { expired: swept.expired.length, windowDays: window },
      });
      report.push({ countryCode: cfg.countryCode, dueCount: due.length, expired: swept.expired.length, residents: swept.expired });
    }
    return { report };
  }

  /**
   * Run the retention sweep: erase every residency record past its retention period.
   *
   * **Dry run unless `confirm: true`.** This is a bulk, irreversible operation on other
   * people's records, and the scope of it should never be something an operator discovers
   * afterwards. A dry run returns exactly which residents would be erased, so the decision is
   * made with the list in hand.
   *
   * `admin`-guarded, like single-record erasure and for the same reason: it destroys data and
   * redacts the audit entries that name it.
   *
   * The sweep refuses to run under a legal hold, and does nothing when no period is set —
   * both reported as `skipped` rather than as an empty success, because "nothing was due" and
   * "the policy is switched off" look identical otherwise, and an operator who believes a
   * sweep ran when it was held is badly misled.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('admin')
  @Post('retention/sweep')
  async retentionSweep(
    @Req() req: RequestWithOperator,
    @Body() body: { countryCode?: string; confirm?: boolean; reason?: string },
  ) {
    const operator = requireOperator(req);
    const configs = body?.countryCode
      ? [this.platform.getConfig(body.countryCode)].filter(Boolean)
      : this.platform.listConfigs();
    if (!configs.length) throw new NotFoundException('No matching country config');

    const confirmed = body?.confirm === true;
    const report: Array<Record<string, unknown>> = [];

    for (const cfg of configs as NonNullable<(typeof configs)[number]>[]) {
      const selection = await this.platform.getResidency().selectDueForRetention(cfg);
      const due = selection.due.map((r) => r.residentId);

      if (!confirmed || selection.skipped) {
        report.push({
          countryCode: cfg.countryCode,
          dueCount: due.length,
          due,
          skipped: selection.skipped,
          erased: 0,
        });
        continue;
      }

      let erased = 0;
      for (const residentId of due) {
        const result = await this.platform.getResidency().erase(cfg, residentId);
        if (result.status !== 'erased') continue;
        erased++;
        await this.platform.getAudit().record({
          action: 'resident.erase',
          actor: operatorActor(operator),
          target: residentId,
          countryCode: cfg.countryCode,
          outcome: 'success',
          metadata: { via: 'retention-sweep', reason: body?.reason ?? 'retention period elapsed' },
        });
        await this.platform.getAudit().redactSubject(residentId, {
          actor: operatorActor(operator),
          reason: body?.reason ?? 'retention period elapsed',
        });
      }
      await this.platform.syncStatusList(cfg);
      report.push({ countryCode: cfg.countryCode, dueCount: due.length, due, erased });
    }

    // The sweep itself is audited whether or not it erased anything. "A sweep ran and found
    // nothing due" is a fact a controller needs to be able to evidence.
    await this.platform.getAudit().record({
      action: 'admin.read',
      actor: operatorActor(operator),
      outcome: 'success',
      metadata: {
        view: 'retention-sweep',
        dryRun: !confirmed,
        countries: report.map((r) => r.countryCode),
        totalErased: report.reduce((n, r) => n + (r.erased as number), 0),
      },
    });

    const chain = await this.platform.getAudit().verifyChain();
    return { dryRun: !confirmed, results: report, auditChainIntact: chain.ok };
  }

  /** Verify a presented residency credential (server-side; verifiers can also do this offline). */
  @Post('verify')
  async verify(@Body() body: VerifyDto) {
    // Make sure the verifier has the latest revocation snapshot for all configs.
    for (const cfg of this.platform.listConfigs()) {
      await this.platform.syncStatusList(cfg);
    }
    const outcome = await this.platform
      .getVerifier()
      .verify(body.credential, { offline: body.offline ?? false });
    await this.platform.getAudit().record({
      action: 'credential.verify',
      actor: 'verifier',
      target:
        typeof outcome.subject?.residentId === 'string'
          ? (outcome.subject.residentId as string)
          : undefined,
      outcome: outcome.valid ? 'success' : 'failure',
      metadata: { reason: outcome.valid ? undefined : outcome.reason },
    });
    return outcome;
  }
}
