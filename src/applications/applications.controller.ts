// SPDX-License-Identifier: Apache-2.0
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  OperatorGuard,
  RequestWithOperator,
  RequireRoles,
  requireOperator,
} from '../common/operator.guard';
import { CountryConfig } from '../core/config/country-config';
import {
  ApplicationConflict,
  ApplicationService,
  ApplicationStatus,
  EnrolmentApplication,
} from '../core/enrolment/application';
import { ProviderNotConfiguredError } from '../core/foundational/types';
import { operatorActor } from '../core/operator/operator';
import { observeIssuance } from '../observability/metrics';
import { PlatformService } from '../platform/platform.service';
import {
  ApplicationReferenceDto,
  ApproveApplicationDto,
  StartAddressCheckDto,
  RejectApplicationDto,
  RequestEvidenceDto,
  SubmitApplicationDto,
} from './dto/application.dto';

const STATUSES: readonly ApplicationStatus[] = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'EVIDENCE_PENDING',
  'APPROVED',
  'REJECTED',
  'WITHDRAWN',
  'EXPIRED',
];

/** Per client address, per route, per minute, for the routes that take no credential. */
function applicantRateLimit(): number {
  const raw = Number(process.env.APPLICATION_RATE_LIMIT_PER_MINUTE ?? 10);
  return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 10;
}
const APPLICANT_THROTTLE = { default: { limit: applicantRateLimit(), ttl: 60_000 } };

/**
 * A resident applies; an officer decides (ADR-0021).
 *
 * Two audiences share this controller, and the line between them is the guard.
 *
 * Three routes take no credential, because the caller is the applicant: submit, read a
 * status, withdraw. None of them asks the identity source anything, and none returns
 * anything about a person -- a status, and a reference the applicant already holds.
 *
 * Everything else is an officer's, behind the `registrar` role. Approval runs the same
 * `ResidencyService.issue()` a desk enrolment does, so an application adds a record of what
 * was asked and a queue, never a second way to decide.
 *
 * Off unless a jurisdiction declares `enrolment.applications.enabled`. For one that has not,
 * every route answers 404, exactly as for a country this deployment does not serve.
 */
@Controller('enrolment/applications')
export class ApplicationsController {
  constructor(private platform: PlatformService) {}

  private configFor(countryCode: string): CountryConfig {
    const cfg = this.platform.getConfig(countryCode);
    if (!cfg || !ApplicationService.enabledFor(cfg)) throw new NotFoundException();
    return cfg;
  }

  /** The application and its jurisdiction, or 404. */
  private async load(id: string): Promise<{ application: EnrolmentApplication; cfg: CountryConfig }> {
    const application = await this.platform.getApplications().findById(id);
    if (!application) throw new NotFoundException('Unknown application');
    return { application, cfg: this.configFor(application.countryCode) };
  }

  // ---- the applicant -------------------------------------------------------------------

  /**
   * Submit an application.
   *
   * Nothing is looked up, so the answer does not depend on the identifier: unknown to the
   * source, known, or already enrolled, the caller receives a reference. The reference is
   * returned once and is not kept here in a form that could be given out again.
   */
  @Throttle(APPLICANT_THROTTLE)
  @Post()
  async submit(@Body() body: SubmitApplicationDto) {
    const cfg = this.configFor(body.countryCode);
    const result = await this.platform.getApplications().submit(cfg, {
      subnationalUnit: body.subnationalUnit,
      identifiers: body.identifiers,
      residenceSince: body.residenceSince,
      intentToReside: body.intentToReside,
      residenceMode: body.residenceMode,
      address: body.address,
      contact: this.platform.applicantContact(body.phone),
    });

    await this.platform.getAudit().record({
      action: 'enrolment.application.submit',
      // The applicant is the only actor there is. No identifier, and no person is named:
      // the target is the application, which is all that exists yet.
      actor: 'applicant',
      target: result.status === 'submitted' ? result.application.id : undefined,
      countryCode: cfg.countryCode,
      outcome: result.status === 'submitted' ? 'success' : 'failure',
      metadata: {
        status: result.status,
        reason: result.status === 'submitted' ? undefined : result.reason,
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
    return { reference: result.reference, status: 'SUBMITTED', expiresAt: result.expiresAt };
  }

  /**
   * What the holder of a reference may know: the status, and when it last changed.
   *
   * A POST, so the reference travels in a body and not in a URL that proxies log. A
   * reference that was never issued is answered as an expired one is.
   */
  @Throttle(APPLICANT_THROTTLE)
  @Post('status')
  @HttpCode(HttpStatus.OK)
  async status(@Body() body: ApplicationReferenceDto) {
    const cfg = this.configFor(body.countryCode);
    return this.platform.getApplications().statusByReference(cfg, body.reference);
  }

  /** The applicant withdraws. Answered the same whether or not there was anything to withdraw. */
  @Throttle(APPLICANT_THROTTLE)
  @Post('withdraw')
  @HttpCode(HttpStatus.OK)
  async withdraw(@Body() body: ApplicationReferenceDto) {
    const cfg = this.configFor(body.countryCode);
    const withdrawn = await this.platform.getApplications().withdraw(cfg, body.reference);
    if (withdrawn) {
      await this.platform.getAudit().record({
        action: 'enrolment.application.withdraw',
        actor: 'applicant',
        target: withdrawn.id,
        countryCode: cfg.countryCode,
        outcome: 'success',
      });
    }
    return this.platform.getApplications().statusByReference(cfg, body.reference);
  }

  // ---- the officer ---------------------------------------------------------------------

  /** The queue, oldest first. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Get()
  async list(
    @Query('countryCode') countryCode?: string,
    @Query('status') status?: string,
    @Query('subnationalUnit') subnationalUnit?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    if (status && !STATUSES.includes(status as ApplicationStatus)) {
      throw new BadRequestException(`status must be one of ${STATUSES.join(', ')}`);
    }
    if (countryCode) this.configFor(countryCode);
    const take = Math.min(Math.max(Number(limit ?? 50) || 50, 1), 200);
    const skip = Math.max(Number(offset ?? 0) || 0, 0);
    const page = await this.platform.getApplications().list({
      countryCode: countryCode?.toUpperCase(),
      status: status as ApplicationStatus | undefined,
      subnationalUnit,
      limit: take,
      offset: skip,
    });
    return { total: page.total, items: page.items.map(view) };
  }

  /** Find the application the person in front of the officer is holding the reference to. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post('find')
  @HttpCode(HttpStatus.OK)
  async find(@Req() req: RequestWithOperator, @Body() body: ApplicationReferenceDto) {
    const operator = requireOperator(req);
    const cfg = this.configFor(body.countryCode);
    const application = await this.platform.getApplications().findByReference(cfg, body.reference);
    if (!application) throw new NotFoundException('Unknown application');
    await this.auditRead(operatorActor(operator), application);
    return view(application);
  }

  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Get(':id')
  async get(@Req() req: RequestWithOperator, @Param('id') id: string) {
    const operator = requireOperator(req);
    const { application } = await this.load(id);
    await this.auditRead(operatorActor(operator), application);
    return view(application);
  }

  /** An officer takes the application up. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':id/review')
  @HttpCode(HttpStatus.OK)
  async review(@Req() req: RequestWithOperator, @Param('id') id: string) {
    return this.move(req, id, 'UNDER_REVIEW');
  }

  /** An officer says what is missing. The applicant is told, where they left a number. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':id/request-evidence')
  @HttpCode(HttpStatus.OK)
  async requestEvidence(
    @Req() req: RequestWithOperator,
    @Param('id') id: string,
    @Body() body: RequestEvidenceDto,
  ) {
    return this.move(req, id, 'EVIDENCE_PENDING', body.note);
  }

  private async move(
    req: RequestWithOperator,
    id: string,
    to: 'UNDER_REVIEW' | 'EVIDENCE_PENDING',
    note?: string,
  ) {
    const operator = requireOperator(req);
    const { cfg } = await this.load(id);
    const actor = operatorActor(operator);
    const moved = await this.platform.getApplications().review(id, to, actor, note);
    await this.platform.getAudit().record({
      action: 'enrolment.application.review',
      actor,
      target: id,
      countryCode: cfg.countryCode,
      outcome: typeof moved === 'string' ? 'failure' : 'success',
      metadata: { to, reason: typeof moved === 'string' ? moved : undefined },
    });
    if (typeof moved === 'string') throw conflict(moved);
    if (to === 'EVIDENCE_PENDING') {
      await this.platform.notifyApplicant(
        moved,
        `${cfg.credential.issuerName}: more is needed for your residency application. ${note ?? ''}`.trim(),
      );
    }
    return view(moved);
  }

  /**
   * Approve, with the applicant present.
   *
   * The body is the officer's part of a desk enrolment: the identifier presented again,
   * the binding, the residence evidence. The claims come from the application.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  async approve(
    @Req() req: RequestWithOperator,
    @Param('id') id: string,
    @Body() body: ApproveApplicationDto,
  ) {
    const operator = requireOperator(req);
    const { application, cfg } = await this.load(id);
    const actor = operatorActor(operator);

    let result;
    try {
      result = await this.platform.getApplications().approve(cfg, id, {
        identifiers: body.identifiers,
        challengeRef: body.challengeRef,
        binding: body.binding,
        residenceEvidence: body.residenceEvidence,
        proofOfResidence: body.proofOfResidence,
        holderId: body.holderId,
        offline: body.offline,
        addressVerification: body.addressVerification,
        decidedBy: actor,
      });
    } catch (e) {
      throw e instanceof ProviderNotConfiguredError ? new ServiceUnavailableException(e.message) : e;
    }

    if (result.status !== 'conflict' && result.status !== 'challenge') {
      observeIssuance({
        status:
          result.status === 'approved'
            ? 'issued'
            : result.status === 'already_enrolled'
              ? 'exists'
              : result.status === 'evidence_pending'
                ? 'pending'
                : 'rejected',
        reason: result.status === 'rejected' ? result.reason : undefined,
        unit: application.subnationalUnit,
        unitIsDeclared: cfg.subnationalUnits.some((u) => u.code === application.subnationalUnit),
      });
    }

    await this.platform.getAudit().record({
      action: 'enrolment.application.approve',
      actor,
      target: id,
      countryCode: cfg.countryCode,
      outcome: result.status === 'approved' || result.status === 'already_enrolled' ? 'success' : 'failure',
      metadata: {
        status: result.status,
        subnationalUnit: application.subnationalUnit,
        residentId:
          result.status === 'approved'
            ? result.issued.residentId
            : result.status === 'already_enrolled'
              ? result.residentId
              : undefined,
        bindingMethod: result.status === 'approved' ? result.issued.record.binding.method : undefined,
        reason:
          result.status === 'rejected' || result.status === 'conflict' ? result.reason : undefined,
        refusalReference: result.status === 'rejected' ? result.reference : undefined,
        // Which address authorities were asked, and yes or no. Never a location capture.
        addressChecks:
          result.status === 'approved'
            ? result.issued.addressChecks
            : result.status === 'rejected' || result.status === 'evidence_pending'
              ? result.addressChecks
              : undefined,
      },
    });

    switch (result.status) {
      case 'conflict':
        throw conflict(result.reason);
      case 'challenge':
        return { status: 'challenge', challenge: result.challenge };
      case 'approved': {
        // The number the applicant left becomes the resident's contact, as one given at a
        // desk would. Never fatal.
        if (result.application.contactHash) {
          try {
            await this.platform
              .getStore()
              .setContact(
                result.issued.residentId,
                result.application.contactHash,
                result.application.contactCiphertext ?? null,
              );
          } catch {
            // Never fail an issuance over contact storage.
          }
        }
        await this.platform.notifyApplicant(
          result.application,
          `${cfg.credential.issuerName}: your residency application was approved. Your resident ID is ${result.issued.residentId}.`,
        );
        return {
          status: 'approved',
          application: view(result.application),
          residentId: result.issued.residentId,
          credentialJwt: result.issued.credentialJwt,
        };
      }
      case 'evidence_pending':
        // Nothing was decided and nothing is sent to the applicant: there is no news yet.
        return {
          status: 'evidence_pending',
          application: view(result.application),
          reason: 'ADDRESS_CHECK_PENDING',
        };
      case 'already_enrolled':
        return { status: 'already_enrolled', application: view(result.application), residentId: result.residentId };
      case 'rejected':
        await this.platform.notifyApplicant(
          result.application,
          `${cfg.credential.issuerName}: your residency application was not approved. Reference ${result.reference ?? 'unavailable'}. ${result.appealPath ?? ''}`.trim(),
        );
        return {
          status: 'rejected',
          application: view(result.application),
          reason: result.reason,
          reference: result.reference,
          appealPath: result.appealPath,
        };
    }
  }

  /**
   * Begin an address check that takes time, with the applicant present (ADR-0025).
   *
   * Registrar, like an approval, and for the same reason: it asks an outside authority about
   * a person. The references stay on the application; the response says which authorities
   * began a check and which could not, and never carries a reference or a location.
   */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':id/address-check')
  @HttpCode(HttpStatus.OK)
  async startAddressCheck(
    @Req() req: RequestWithOperator,
    @Param('id') id: string,
    @Body() body: StartAddressCheckDto,
  ) {
    const operator = requireOperator(req);
    const { application, cfg } = await this.load(id);
    const actor = operatorActor(operator);

    let result;
    try {
      result = await this.platform.getApplications().startAddressCheck(cfg, id, {
        identifiers: body.identifiers,
        challengeRef: body.challengeRef,
        binding: body.binding,
        location: body.location,
        startedBy: actor,
      });
    } catch (e) {
      throw e instanceof ProviderNotConfiguredError ? new ServiceUnavailableException(e.message) : e;
    }

    const started = result.status === 'started' ? result.checks.map((c) => ({ authority: c.authority, kind: c.kind })) : [];
    const notStarted = result.status === 'started' || result.status === 'not_started' ? result.notStarted : [];
    await this.platform.getAudit().record({
      action: 'enrolment.application.address-check',
      actor,
      target: id,
      countryCode: cfg.countryCode,
      outcome: result.status === 'started' ? 'success' : 'failure',
      metadata: {
        status: result.status,
        subnationalUnit: application.subnationalUnit,
        // Beginning a check is a disclosure to a third party, so who was asked is on the
        // record. The authority's reference and any location capture are not.
        started,
        notStarted,
        reason: result.status === 'not_started' || result.status === 'conflict' ? result.reason : undefined,
      },
    });

    switch (result.status) {
      case 'conflict':
        throw conflict(result.reason);
      case 'challenge':
        return { status: 'challenge', challenge: result.challenge };
      case 'not_started':
        return { status: 'not_started', reason: result.reason, notStarted };
      case 'started':
        return { status: 'started', application: view(result.application), started, notStarted };
    }
  }

  /** Reject on what the officer found, without an enrolment being attempted. */
  @UseGuards(OperatorGuard)
  @RequireRoles('registrar')
  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  async reject(
    @Req() req: RequestWithOperator,
    @Param('id') id: string,
    @Body() body: RejectApplicationDto,
  ) {
    const operator = requireOperator(req);
    const { application, cfg } = await this.load(id);
    const actor = operatorActor(operator);
    const result = await this.platform.getApplications().reject(cfg, id, {
      reason: body.reason,
      decidedBy: actor,
    });
    if (result.status === 'rejected') {
      observeIssuance({
        status: 'rejected',
        reason: result.reason,
        unit: application.subnationalUnit,
        unitIsDeclared: cfg.subnationalUnits.some((u) => u.code === application.subnationalUnit),
      });
    }
    await this.platform.getAudit().record({
      action: 'enrolment.application.reject',
      actor,
      target: id,
      countryCode: cfg.countryCode,
      outcome: result.status === 'rejected' ? 'success' : 'failure',
      metadata: {
        status: result.status,
        reason: result.reason,
        refusalReference: result.status === 'rejected' ? result.reference : undefined,
      },
    });
    if (result.status === 'conflict') throw conflict(result.reason);
    await this.platform.notifyApplicant(
      result.application,
      `${cfg.credential.issuerName}: your residency application was not approved. Reference ${result.reference ?? 'unavailable'}. ${result.appealPath ?? ''}`.trim(),
    );
    return {
      status: 'rejected',
      application: view(result.application),
      reason: result.reason,
      reference: result.reference,
      appealPath: result.appealPath,
    };
  }

  private async auditRead(actor: string, application: EnrolmentApplication): Promise<void> {
    await this.platform.getAudit().record({
      action: 'enrolment.application.read',
      actor,
      target: application.id,
      countryCode: application.countryCode,
      outcome: 'success',
    });
  }
}

/**
 * What an officer sees.
 *
 * The hashes are not shown: `identifierHash` is not the identifier and is of no use to a
 * person, `referenceHash` likewise, and neither should travel further than the store. The
 * contact number is not shown either, only whether one was left.
 */
function view(a: EnrolmentApplication) {
  return {
    id: a.id,
    countryCode: a.countryCode,
    subnationalUnit: a.subnationalUnit,
    status: a.status,
    residenceSince: a.residenceSince,
    intentToReside: a.intentToReside,
    residenceMode: a.residenceMode,
    address: a.address,
    hasContact: !!a.contactHash,
    submittedAt: a.submittedAt,
    updatedAt: a.updatedAt,
    expiresAt: a.expiresAt,
    residentId: a.residentId,
    refusalReference: a.refusalReference,
    // Which address checks are under way, for the officer. Not the authority's reference:
    // that is its handle for the applicant, and no screen needs it.
    addressChecks: a.addressChecks?.map((c) => ({ authority: c.authority, kind: c.kind, startedAt: c.startedAt })),
    history: a.history,
  };
}

function conflict(reason: ApplicationConflict): HttpException {
  if (reason === 'UNKNOWN_APPLICATION') return new NotFoundException('Unknown application');
  if (reason === 'MISSING_IDENTIFIER') return new BadRequestException(reason);
  return new ConflictException(reason);
}
