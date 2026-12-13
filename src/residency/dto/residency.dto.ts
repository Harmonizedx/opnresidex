// SPDX-License-Identifier: Apache-2.0
import { Allow, IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { AddressCheckDto, ResidenceAddressDto } from '../../common/dto/address-check.dto';
import { IsStringRecord } from '../../common/dto/is-string-record.validator';
import { ApplicantBinding } from '../../core/proofing/binding';
import { RESIDENCE_MODES, ResidenceEvidence, ResidenceMode } from '../../core/proofing/residence';
import { PORTRAIT_MIME_TYPES, PortraitMime } from '../../core/enrolment/capture';
import {
  DELIVERY_CHANNELS,
  DELIVERY_STATUSES,
  DeliveryChannel,
  DeliveryStatus,
} from '../../core/credentials/delivery';

/** A photograph as a request carries it. The engine checks the bytes are what `mime` says. */
export class PortraitDto {
  @IsIn(PORTRAIT_MIME_TYPES as readonly string[])
  mime!: PortraitMime;

  // Base64. The length cap is the largest `portrait.maxBytes` a configuration may declare,
  // encoded; the jurisdiction's own limit is applied by the engine.
  @IsString()
  @MaxLength(2_800_000)
  @Matches(/^[A-Za-z0-9+/]+={0,2}$/, { message: 'portrait.data must be base64' })
  data!: string;
}

/** Request body for `PUT /residency/{residentId}/capture`. Either part may be absent. */
export class CaptureDto {
  @IsOptional()
  @IsStringRecord({ maxKeys: 64 })
  attributes?: Record<string, string>;

  @IsOptional()
  @ValidateNested()
  @Type(() => PortraitDto)
  portrait?: PortraitDto;
}

/** Request body for `POST /residency/{residentId}/id-document`. */
export class IdDocumentDto {
  /** The resident's credential, as issued. It is what the document's QR carries. */
  @IsString()
  @MaxLength(16384)
  credential!: string;
}

/**
 * Request body for `POST /residency/issue`.
 *
 * Every field the controller reads is declared here: with the global ValidationPipe running
 * `forbidNonWhitelisted`, an undeclared property is rejected rather than silently passed on.
 * The scalars an attacker controls are constrained tightly -- `subnationalUnit` above all,
 * since it is persisted, asserted into the credential, and rendered in the admin console
 * (engine-side validation is the second line of defence, this is the first).
 *
 * `binding` and `residenceEvidence` are only whitelisted here (`@Allow`) and validated
 * semantically by the core engine (`ResidencyService`), so the DTO layer does not have to
 * import the core's validation rules -- keeping the core/delivery boundary intact.
 */
export class IssueDto {
  @IsString()
  @Matches(/^[A-Za-z]{2}$/, { message: 'countryCode must be a 2-letter code' })
  countryCode!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,32}$/, { message: 'subnationalUnit must be 1-32 chars of [A-Za-z0-9_-]' })
  subnationalUnit!: string;

  @IsStringRecord()
  identifiers!: Record<string, string>;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  holderId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  challengeRef?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  proofOfResidence?: string;

  @IsOptional()
  @Allow()
  binding?: ApplicantBinding;

  @IsOptional()
  @Allow()
  residenceEvidence?: ResidenceEvidence[];

  // What the applicant declared about their residence. Shape-checked here; whether it counts
  // is the engine's decision under the jurisdiction's policy (duration rule, intent, modes).
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'residenceSince must be an ISO date (YYYY-MM-DD)' })
  residenceSince?: string;

  @IsOptional()
  @IsBoolean()
  intentToReside?: boolean;

  @IsOptional()
  @IsIn(RESIDENCE_MODES as readonly string[])
  residenceMode?: ResidenceMode;

  /**
   * The address claimed. Required by the engine where the jurisdiction anchors residency on
   * addresses (ADR-0011), ignored where it anchors on units.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => ResidenceAddressDto)
  address?: ResidenceAddressDto;

  /**
   * Ask the jurisdiction's address authorities about this applicant (ADR-0022). May be empty.
   * A reference and a sample only: the answer is the authority's, never the caller's.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => AddressCheckDto)
  addressVerification?: AddressCheckDto;

  /**
   * Local fields the jurisdiction declared under `enrolment.attributes` (ADR-0005). Shape
   * only here; the engine holds each value to its declaration and refuses an undeclared key.
   * Stored beside the record, never on it, and never in the credential.
   */
  @IsOptional()
  @IsStringRecord({ maxKeys: 64 })
  attributes?: Record<string, string>;

  /** A photograph taken at the desk, where `enrolment.portrait.mode` accepts one. */
  @IsOptional()
  @ValidateNested()
  @Type(() => PortraitDto)
  portrait?: PortraitDto;

  /**
   * The reference of an earlier referral for this person (ADR-0016). The residence evidence
   * kept from that visit is counted beside whatever this request carries.
   */
  @IsOptional()
  @IsString()
  @Matches(/^REF(-[0-9A-HJKMNP-TV-Z]{4}){5}$/, { message: 'referralReference must be a refusal reference' })
  referralReference?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9]{6,20}$/, { message: 'phone must be digits, optionally +-prefixed' })
  phone?: string;

  @IsOptional()
  @IsBoolean()
  offline?: boolean;
}

/**
 * Request body for `POST /residency/{residentId}/residence-evidence`: an officer attests more
 * about where an enrolled resident lives (ADR-0021 s.6).
 *
 * No identifier, binding, unit, address or mode: this adds evidence of residence to a person
 * the register already holds and decides nothing else about them.
 */
export class AddResidenceEvidenceDto {
  // Whitelisted here and judged by the engine, as at enrolment.
  @Allow()
  residenceEvidence!: ResidenceEvidence[];

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'residenceSince must be an ISO date (YYYY-MM-DD)' })
  residenceSince?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  holderId?: string;
}

/**
 * Request body for `POST /residency/referrals`: an applicant with no foundational identifier.
 *
 * Deliberately has no `identifiers`, no name and no contact field. The register cannot verify
 * this person, so it keeps nothing that says who they are: the unit, and the residence
 * evidence they brought, held against the reference they are handed.
 */
export class ReferDto {
  @IsString()
  @Matches(/^[A-Za-z]{2}$/, { message: 'countryCode must be a 2-letter code' })
  countryCode!: string;

  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,32}$/, { message: 'subnationalUnit must be 1-32 chars of [A-Za-z0-9_-]' })
  subnationalUnit!: string;

  // Whitelisted here and narrowed by the engine to the fields evidence defines, each bounded.
  @IsOptional()
  @Allow()
  residenceEvidence?: ResidenceEvidence[];

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'residenceSince must be an ISO date (YYYY-MM-DD)' })
  residenceSince?: string;

  @IsOptional()
  @IsBoolean()
  intentToReside?: boolean;

  @IsOptional()
  @IsIn(RESIDENCE_MODES as readonly string[])
  residenceMode?: ResidenceMode;

  @IsOptional()
  @ValidateNested()
  @Type(() => ResidenceAddressDto)
  address?: ResidenceAddressDto;
}

/** Request body for `POST /residency/verify` (public credential check). */
export class VerifyDto {
  @IsString()
  @MaxLength(16384)
  credential!: string;

  @IsOptional()
  @IsBoolean()
  offline?: boolean;
}

/**
 * Request body for `POST /residency/{residentId}/relationship/transition`.
 *
 * `status` is a closed set rather than a free string: ORCS §6.2 defines the vocabulary, and a
 * typo landing an unrecognised state on a record would be indistinguishable from a real one.
 * The states omitted here (DRAFT, SUBMITTED, EVIDENCE_PENDING, UNDER_REVIEW, REJECTED)
 * describe a submission workflow a single-jurisdiction deployment does not have.
 *
 * `reason` is required by the engine for any terminal transition, not by this DTO -- the rule
 * belongs with the transition logic, which is also what an internal caller goes through.
 */
export class TransitionRelationshipDto {
  @IsIn(['ACTIVE', 'SUSPENDED', 'ENDED', 'REVOKED', 'EXPIRED'])
  status!: 'ACTIVE' | 'SUSPENDED' | 'ENDED' | 'REVOKED' | 'EXPIRED';

  @IsOptional()
  @IsString()
  @MaxLength(512)
  reason?: string;
}

/**
 * Request body for `POST /residency/{residentId}/credential/transition`.
 *
 * ORCS §10 requires a revocation to preserve reason, authority, timestamp and appeal path.
 * Authority and timestamp come from the authenticated operator context and the clock, so what
 * a caller supplies is the reason and — for a revocation — the appeal path. The engine refuses
 * a terminal transition missing either, rather than writing a blank.
 */
export class CredentialTransitionDto {
  @IsIn(['ACTIVE', 'SUSPENDED', 'REVOKED', 'EXPIRED', 'REPLACED'])
  status!: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'EXPIRED' | 'REPLACED';

  @IsOptional()
  @IsString()
  @MaxLength(512)
  reason?: string;

  /** Overrides the jurisdiction's configured appeal path for this decision. */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  appealPath?: string;

  /** The credential that replaces this one. Required for REPLACED (ORCS §10). */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  supersededBy?: string;
}

/**
 * Request body for `POST /residency/:residentId/reconcile`.
 *
 * Only the identifiers: everything else about the record is already held, and re-accepting
 * it here would let a caller quietly amend a residency under cover of confirming one. The
 * identifiers must be resubmitted because the raw national id is never stored -- the
 * register keeps only the tokenized subjectRef the live lookup is checked against.
 */
export class ReconcileDto {
  @IsStringRecord()
  identifiers!: Record<string, string>;
}

/**
 * Request body for `POST /residency/refusals/{reference}/review`.
 *
 * `overturned` is a real option, not a courtesy. NDPA 2023 s.37, GDPR Art.22 and Convention
 * 108+ all require the reviewer to hold genuine authority to reach a different outcome, so an
 * endpoint that could only ever record "a human looked" would satisfy the letter and miss the
 * point entirely.
 */
export class RecordReviewDto {
  @IsIn(['requested', 'upheld', 'overturned'])
  status!: 'requested' | 'upheld' | 'overturned';

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  note?: string;
}

// ---- identity links (ORCS §11) ----------------------------------------------------------

/**
 * `POST /residency/:residentId/identity-links`: LINK an identifier to a person.
 *
 * `identifier` is the raw value and is tokenized server-side with the deployment pepper, the
 * same construction as `subjectRef`; it never reaches storage, the audit log or a response.
 */
export class LinkIdentityDto {
  @IsString() @Matches(/^[A-Za-z0-9_.:-]{1,64}$/) identifierType!: string;
  @IsString() @MaxLength(256) identifier!: string;
  @IsString({ each: true }) @MaxLength(256, { each: true }) evidenceRefs!: string[];
  @IsOptional() @IsString() @MaxLength(512) reason?: string;
}

/** Bodies that carry only a reason: dispute, unlink, split, and the merge's reason. */
export class LinkReasonDto {
  @IsString() @MaxLength(512) reason!: string;
}

/** `POST /residency/identity-links/:linkId/dispute/resolve`: review found the link correct. */
export class ResolveDisputeDto {
  @IsString() @MaxLength(512) resolution!: string;
}

/** `POST /residency/identity-links/:linkId/relink`: move the identifier to the right person. */
export class RelinkIdentityDto {
  @IsString() @MaxLength(128) residentId!: string;
  @IsString() @MaxLength(512) reason!: string;
  @IsString({ each: true }) @MaxLength(256, { each: true }) evidenceRefs!: string[];
}

/** `POST /residency/:residentId/merge`: fold `duplicateResidentId` into the path's resident. */
export class MergeResidentsDto {
  @IsString() @MaxLength(128) duplicateResidentId!: string;
  @IsString() @MaxLength(512) reason!: string;
}

/** Request body for `POST /residency/{residentId}/credential/deliveries`. */
export class CredentialDeliveryDto {
  @IsIn(DELIVERY_CHANNELS as readonly string[])
  channel!: DeliveryChannel;

  @IsIn(DELIVERY_STATUSES as readonly string[])
  status!: DeliveryStatus;

  /** Required when `status` is `failed`; refused blank by the engine. */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  failureReason?: string;

  /** A batch id, courier receipt, message id or collection slip. Opaque. */
  @IsOptional()
  @IsString()
  @MaxLength(256)
  evidenceRef?: string;

  /** When it happened, if not now. ISO 8601. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}(T[0-9:.]+Z?)?$/, { message: 'at must be an ISO 8601 date or instant' })
  at?: string;
}
