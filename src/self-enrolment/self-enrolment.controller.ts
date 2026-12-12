// SPDX-License-Identifier: Apache-2.0
import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CountryConfig } from '../core/config/country-config';
import { SelfEnrolmentService } from '../core/enrolment/self-enrolment';
import { ProviderNotConfiguredError } from '../core/foundational/types';
import { observeIssuance } from '../observability/metrics';
import { PlatformService } from '../platform/platform.service';
import { SelfEnrolmentCompleteDto, SelfEnrolmentStartDto } from './dto/self-enrolment.dto';

/**
 * A person enrolling themselves, with no operator (ADR-0019).
 *
 * These are the only two routes that create a residency without an operator credential, and
 * they are deliberately not `POST /residency/issue` with its guard removed. That route's
 * request carries a binding and residence evidence, which mean something only from somebody
 * authenticated. These accept neither -- see the DTOs -- so nothing an applicant writes can
 * stand in for what an operator would have vouched for.
 *
 * Off unless a jurisdiction declares `enrolment.selfService.enabled`. For one that has not,
 * both routes answer 404, exactly as for a country this deployment does not serve.
 *
 * ## What the answers give away
 *
 * Until the identity source confirms the applicant owns the identity, nothing. `start`
 * answers the same for an identifier the source holds and one it does not. `complete` answers
 * `not_verified`, with no reason, for every failure before ownership. The reason is written to
 * the audit trail and never returned. Do not add it to a response to make debugging easier:
 * the difference between those reasons is which identifiers exist and which are enrolled.
 */
// A tighter budget than the global one. A start can make the identity source send a
// message, and a completion is a guess at a code, so neither should be cheap to repeat. This
// counts the client address (ADR-0013); the per-identifier cap is the engine's.
// `SELF_ENROLMENT_RATE_LIMIT_PER_MINUTE` moves it, the way `RATE_LIMIT_PER_MINUTE` moves the
// global one -- a deployment behind a shared address (a kiosk, a campus) may need more.
@Throttle({ default: { limit: selfEnrolmentRateLimit(), ttl: 60_000 } })
@Controller('enrolment/self')
export class SelfEnrolmentController {
  constructor(private platform: PlatformService) {}

  /** The config, or 404. An unknown country and a disabled channel are told apart by nobody. */
  private configFor(countryCode: string): CountryConfig {
    const cfg = this.platform.getConfig(countryCode);
    if (!cfg || !SelfEnrolmentService.enabledFor(cfg)) throw new NotFoundException();
    return cfg;
  }

  /**
   * Begin an enrolment: ask the identity source to challenge the owner of an identifier.
   *
   * Returns a reference of this deployment's own, never the source's. For a one-time-code
   * source the answer does not say where the code went.
   */
  @Post('start')
  @HttpCode(HttpStatus.OK)
  async start(@Body() body: SelfEnrolmentStartDto) {
    const cfg = this.configFor(body.countryCode);
    let result;
    try {
      result = await this.platform.getSelfEnrolment().start(cfg, {
        subnationalUnit: body.subnationalUnit,
        identifiers: body.identifiers,
      });
    } catch (e) {
      throw asServiceUnavailable(e);
    }

    await this.platform.getAudit().record({
      action: 'enrolment.self.start',
      // Nobody is authenticated yet, and no operator is involved: the applicant is the only
      // actor there is. No target and no identifier -- there is no proven person to name.
      actor: 'applicant',
      countryCode: cfg.countryCode,
      outcome: result.status === 'started' ? 'success' : 'failure',
      metadata: {
        channel: 'self_service',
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
    return { reference: result.reference, expiresAt: result.expiresAt, challenge: result.challenge };
  }

  /**
   * Complete an enrolment: present the reference with the proof.
   *
   * Always 200 with a `status`. `not_verified` is not an error the caller can do anything
   * with other than start again, and a distinct HTTP status per cause would be the oracle
   * the body is careful not to be.
   */
  @Post('complete')
  @HttpCode(HttpStatus.OK)
  async complete(@Body() body: SelfEnrolmentCompleteDto) {
    const cfg = this.configFor(body.countryCode);
    let completion;
    try {
      completion = await this.platform.getSelfEnrolment().complete(cfg, {
        reference: body.reference,
        identifiers: body.identifiers,
        holderId: body.holderId,
        residenceSince: body.residenceSince,
        intentToReside: body.intentToReside,
        address: body.address,
        addressVerification: body.addressVerification,
        // Handed on to the biometric authority and to nothing else. It is not in the audit
        // entry below and must not be added to it.
        faceCapture: body.faceCapture,
      });
    } catch (e) {
      throw asServiceUnavailable(e);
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

    // Contact capture, only once this is a resident who proved who they are. Non-fatal, as
    // at a desk: a number that cannot be stored must not cost the applicant their credential.
    if (body.phone && outcome.status === 'issued') {
      await this.platform.recordResidentContact(outcome.residentId, body.phone);
    }

    await this.platform.getAudit().record({
      action: 'enrolment.self.complete',
      actor: 'applicant',
      // A target only once ownership is proved. Before that the event is about nobody.
      target: 'residentId' in outcome ? outcome.residentId : undefined,
      countryCode: cfg.countryCode,
      outcome: outcome.status === 'issued' || outcome.status === 'exists' ? 'success' : 'failure',
      metadata: {
        channel: 'self_service',
        status: outcome.status,
        subnationalUnit: unit,
        ownerAuthenticated: internal.ownerAuthenticated,
        bindingMethod: outcome.status === 'issued' ? internal.record?.binding.method : undefined,
        // Kept here and nowhere else: this is the distinction the response withholds.
        reason: internal.detail,
        refusalReference: outcome.status === 'refused' ? outcome.reference : undefined,
        // Which address authorities were asked, and yes or no. Never the location capture.
        addressChecks: internal.addressChecks,
        // The face match, where one was demanded: the verdict and the authority that gave
        // it. Never the capture.
        faceMatch: internal.faceMatch,
      },
    });

    return outcome;
  }
}

/** Per client address, per route, per minute. Falls back to 10 on anything unusable. */
function selfEnrolmentRateLimit(): number {
  const raw = Number(process.env.SELF_ENROLMENT_RATE_LIMIT_PER_MINUTE ?? 10);
  return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 10;
}

/**
 * A provider that cannot be reached because the deployment did not configure it is a 503,
 * not a 500: nothing about the applicant is wrong and no retry by them will help.
 */
function asServiceUnavailable(e: unknown): unknown {
  return e instanceof ProviderNotConfiguredError ? new ServiceUnavailableException(e.message) : e;
}
