// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from 'node:crypto';
import { IdentityLink, IdentityLinkRegistry, LinkOutcome, MergeRecord } from '../identity/identity-link';
import { CountryConfig } from '../config/country-config';
import { ProviderRegistry } from '../foundational/registry';
import {
  AssuranceLevel,
  FoundationalProvider,
  FoundationalVerificationInput,
  FoundationalVerificationResult,
} from '../foundational/types';
import {
  VcIssuer,
  ResidencyClaims,
  IssueOptions,
  buildCredentialBody,
} from '../credentials/vc-issuer';
import { LdpIssuer, LdpCredential, RESIDENCY_LDP_CONTEXT } from '../credentials/ldp-issuer';
import { ResidencyStore, ResidentRecord } from './ports';
import { ResidentId, asResidentId } from '../kernel/branded';
import {
  RelationshipAttributes,
  RelationshipStatus,
  TransitionRequest,
  applyTransition,
  isTerminal,
  newRelationship,
  relationshipOf,
} from './lifecycle';
import {
  CredentialStatus,
  CredentialStatusRecord,
  CredentialTransitionRequest,
  applyCredentialTransition,
  backfilledCredentialStatus,
  newCredentialStatus,
  isTerminalCredentialStatus,
} from '../credentials/credential-lifecycle';
import {
  NO_FOUNDATIONAL_IDENTITY,
  RefusalRecord,
  RefusalStore,
  RetainedEvidence,
  generateRefusalReference,
  withoutLapsedEvidence,
} from './refusal';
import { APPLICANT_SUBMITTER, automatedDecider, decisionModeFor } from './decision-mode';
import { AssuranceRegistry } from '../assurance/registry';
import { buildDefaultAssuranceRegistry } from '../assurance/profiles';
import { generateResidentId, isValidResidentId, residentIdPattern } from './resident-id';
import { ResidentIdSource, ResidentIdSourceField, disclosablePerson } from './resident-id-source';
import type { CaptureStore } from '../enrolment/capture';
import { erasureTombstone } from '../privacy/erasure';
import {
  RetentionPolicy,
  RetentionSelection,
  selectResidencyDue,
} from '../privacy/retention';
import {
  BindingAttestation,
  OwnerStepUpOutcome,
  ApplicantBinding,
  NO_BINDING,
  isBound,
  bindingSatisfies,
  strongestBinding,
} from '../proofing/binding';
import { ResidenceAddress } from '../proofing/address';
import {
  CredentialDeliveryEvent,
  DeliveryChannel,
  DeliveryStatus,
  DeliveryStore,
  isDeliveredStatus,
} from '../credentials/delivery';
import {
  DEFAULT_RESIDENCE_POLICY,
  ResidenceEvidence,
  ResidencePolicy,
  evaluateResidence,
  ResidenceOutcome,
  reconcileUnit,
  AttesterType,
  ResidenceMode,
  ResidenceAssuranceLevel,
  ResidenceEvidenceMethod,
  AUTHORITY_ONLY_METHODS,
  DEFAULT_METHOD_CEILING,
  RESIDENCE_LEVEL_RANK,
} from '../proofing/residence';
import {
  AddressAuthority,
  AddressCheckInput,
  AddressVerdictKind,
  evidenceFromVerdict,
} from '../proofing/address-authority';

/**
 * What a deployment that has declared no appeal path publishes.
 *
 * Deliberately not an empty string: ORCS §10 requires an appeal path, and a blank one would
 * satisfy the check while telling a citizen nothing. This says plainly that the jurisdiction
 * has not published one, which is a finding an operator can act on rather than a silent gap.
 */
export const APPEAL_PATH_UNDECLARED =
  'No appeal path published by this deployment. Set credential.appealPath in the country config.';

/** The credential formats this issuer can produce. */
export type CredentialFormat = 'jwt_vc_json' | 'ldp_vc';

export interface MintedCredential {
  format: CredentialFormat;
  /** A compact JWT string for jwt_vc_json; a JSON-LD object for ldp_vc. */
  credential: string | LdpCredential;
  credentialId: string;
  expiresAt: string;
}

const ASSURANCE_RANK: Record<AssuranceLevel, number> = {
  none: 0,
  basic: 1,
  verified: 2,
  high: 3,
};

/** Unit codes are short identifiers (KT, NG-NI), never free text. */
const UNIT_CODE_PATTERN = /^[A-Za-z0-9-]{1,32}$/;

/**
 * Check a requested subnational unit, returning a rejection reason or `undefined`.
 *
 * Two independent checks, deliberately not collapsed into one. Membership is the real
 * rule: a jurisdiction declares its units, and you cannot be issued residency of a unit
 * that does not exist. The character-class check is the backstop for a config that
 * declares no units at all (`subnationalUnits` defaults to an empty array), where there is
 * no list to match against but still no reason to accept markup or control characters.
 */
export function validateSubnationalUnit(cfg: CountryConfig, unitCode: string): string | undefined {
  if (typeof unitCode !== 'string' || !UNIT_CODE_PATTERN.test(unitCode)) {
    return 'INVALID_SUBNATIONAL_UNIT';
  }
  if (cfg.subnationalUnits.length > 0 && !cfg.subnationalUnits.some((u) => u.code === unitCode)) {
    return 'UNKNOWN_SUBNATIONAL_UNIT';
  }
  return undefined;
}

/**
 * Outcome of confirming a provisional record against the live foundational authority.
 *
 * `unconfirmed` and `mismatch` are kept apart because they mean opposite things about the
 * citizen: the first is "we could not reach agreement" (often the gateway's fault, and the
 * record stays pending), the second is "the authority says this is a different person",
 * which is a data-quality incident somebody has to look at.
 */
export type ReconcileResult =
  | { status: 'confirmed'; record: ResidentRecord }
  | { status: 'already-confirmed'; record: ResidentRecord }
  | { status: 'unknown' }
  | { status: 'unconfirmed'; reason: string }
  | { status: 'mismatch'; reason: string; record: ResidentRecord };

export interface IssueResidencyRequest {
  countryCode: string;
  subnationalUnit: string; // unit code, e.g. KT
  identifiers: Record<string, string>;
  challengeRef?: string;
  /** did:key the holder controls; falls back to a urn if omitted (custodial wallet). */
  holderId?: string;
  proofOfResidence?: string; // overrides config default when an operator attests
  /**
   * Residence evidence the enrolment channel gathered: a ward attestation, an uploaded
   * document, a geospatial match. Combined with any residence locality the foundational
   * provider returned (when the policy opts in), reconciled to the claimed unit, and held
   * to this jurisdiction's proof-of-residence policy. Must originate from a trusted
   * enrolment context -- a caller cannot self-assert that they reside somewhere.
   */
  residenceEvidence?: ResidenceEvidence[];
  /**
   * The address the applicant claims to reside at.
   *
   * Required where the jurisdiction anchors residency on addresses, ignored where it anchors
   * on administrative units -- which is the default and covers every deployment that existed
   * before this. See `core/proofing/address.ts`.
   */
  address?: ResidenceAddress;
  /**
   * What the applicant declared about their residence, as distinct from evidence: when it
   * began (`residenceSince`, used only when no evidence states a start), whether they intend
   * to reside (counts only where the policy says it does), and how they reside
   * (`residenceMode`: an ordinary dwelling, a reference address, or no fixed abode -- the last
   * two only where the policy admits them). See `core/proofing/residence.ts`.
   */
  residenceSince?: string;
  intentToReside?: boolean;
  residenceMode?: ResidenceMode;
  /**
   * Ask the jurisdiction's address authorities about this applicant (ADR-0022).
   *
   * Present, it asks: the object may be empty, or carry the authority's own `reference` for an
   * observation it already holds, or a `location` capture. These are samples and references,
   * never evidence -- the evidence is whatever the authority answers -- which is why this
   * field, unlike `residenceEvidence`, is accepted on the self-service channel too. A
   * location is forwarded to the authority and kept nowhere.
   *
   * Absent, an authority is still asked when the evidence otherwise gathered leaves a
   * required policy short of its level, and not otherwise: a check is a disclosure to a
   * third party and often a charge.
   */
  addressVerification?: AddressCheckInput;
  /**
   * Who took the enrolment decision, for ORCS §4.3 decision provenance. An operator id from
   * the authenticated enrolment context; defaults to a generic marker rather than inventing
   * an actor, so a record never names somebody who did not decide it.
   */
  decidedBy?: string;
  /**
   * Binding the enrolment channel performed itself: an agent's in-person comparison, a
   * face/fingerprint match, or an external eID authentication. Combined with any binding
   * the foundational provider attested; the strongest wins. Must originate from a trusted
   * enrolment context, not from an unauthenticated caller asserting its own binding.
   */
  binding?: ApplicantBinding;
  context?: Record<string, unknown>;
  /**
   * The reference of an earlier referral (ADR-0016): this person came before with no
   * foundational identifier, was referred, and has returned with one. The residence evidence
   * kept from that visit is counted as if supplied now, beside anything in this request, and
   * the referral is marked completed when a credential is issued.
   *
   * It contributes evidence of residence and nothing about identity: who the person is rests
   * on this request's verification and binding, exactly as for anyone else. Ignored on the
   * self-service channel, which carries no residence evidence at all.
   */
  referralReference?: string;
  /**
   * Set only by `SelfEnrolmentService`: this request comes from an applicant, with no
   * operator (ADR-0019).
   *
   * It changes what `issue()` will take from the request, never what the jurisdiction's
   * policy requires. On this channel `binding`, `residenceEvidence`, `proofOfResidence`,
   * `residenceMode`, `decidedBy` and an `offline` context are ignored even if present -- the
   * self-service request type has no such fields, and this is the second lock behind that
   * one. Ownership must be authenticated by the identity source itself, and a refusal before
   * it is proved is returned without being recorded.
   */
  channel?: 'self_service';
  /**
   * Set only by `SelfEnrolmentService`, and read only on the self-service channel: a further
   * check the jurisdiction demands of an applicant nobody is looking at (ADR-0019 s.3).
   *
   * Called once, after the identity source has authenticated the owner and never before, so
   * that nothing about an identifier is put to a second authority on the word of a caller
   * who has proved nothing. It is an addition: failing it refuses an applicant the source
   * accepted, and passing it cannot stand in for the source. A function and not a field,
   * because what it would otherwise carry is a live capture, and this request is logged.
   */
  ownerStepUp?: () => Promise<OwnerStepUpOutcome>;
}

/**
 * One question put to an address authority while deciding, for the audit trail. Asking is a
 * disclosure to a third party, so it is recorded whether or not the answer counted. Carries
 * no location and nothing the authority said beyond yes or no.
 */
export interface AddressCheckRecord {
  authority: string;
  kind: AddressVerdictKind;
  matched: boolean;
  reason?: string;
  /** The authority has not finished. Not a non-match (ADR-0025). */
  pending?: boolean;
}

/** A check begun with an authority whose answer takes time (ADR-0025). */
export interface StartedAddressCheck {
  /** The jurisdiction's own `id` for the authority, which a later request names it by. */
  authorityId: string;
  /** The authority's name, for the record. */
  authority: string;
  kind: AddressVerdictKind;
  /** The authority's reference for the check. */
  reference: string;
}

export type StartAddressChecksResult =
  /** At least one check began. `notStarted` says which authorities could not be asked to. */
  | { status: 'started'; checks: StartedAddressCheck[]; notStarted: AddressCheckRecord[] }
  /** None began: no eligible authority can be started, or each one failed. */
  | { status: 'not_started'; reason: string; notStarted: AddressCheckRecord[] }
  /** The identity source wants another factor before it will verify. */
  | { status: 'challenge'; challenge: { type: string; channel: string; challengeRef: string } };

/** A referred applicant brings a handful of documents, not a file. */
const MAX_RETAINED_EVIDENCE = 10;

/**
 * One piece of evidence as a referral may keep it: the fields `ResidenceEvidence` defines and
 * no others, each bounded.
 *
 * The request body is not shape-checked for evidence -- the engine judges evidence, the
 * delivery layer only passes it on -- which is right for evidence that is evaluated and then
 * dropped, and wrong for evidence that is stored about a person the register cannot name.
 * Whatever else was sent with it is not kept, and neither is `source`, the field that says an
 * outside authority answered.
 */
function retainableEvidence(ev: ResidenceEvidence): ResidenceEvidence {
  const text = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v.slice(0, 256) : undefined);
  const out: ResidenceEvidence = { method: ev.method };
  for (const key of ['adminUnit', 'reportedUnit', 'asOf', 'ref', 'since'] as const) {
    const v = text(ev[key]);
    if (v) out[key] = v;
  }
  if (text(ev.attesterType)) out.attesterType = ev.attesterType;
  if (ev.address && Array.isArray(ev.address.lines)) {
    out.address = {
      ...ev.address,
      lines: ev.address.lines.filter((l) => typeof l === 'string').slice(0, 8).map((l) => l.slice(0, 256)),
    };
  }
  return out;
}

/**
 * The refusal for a demanded face match that was not passed: no capture, no match, no
 * liveness statement, or an authority that could not be asked. One reason for all of them,
 * because the applicant's next step is the same: a desk.
 */
export const SELF_SERVICE_FACE_MATCH_UNAVAILABLE = 'SELF_SERVICE_FACE_MATCH_UNAVAILABLE';

/** An officer brings a few attestations to a desk, not a file. */
const MAX_ADDED_EVIDENCE = 10;

/** What an officer supplies to add residence evidence to an enrolled resident (ADR-0021 s.6). */
export interface AddResidenceEvidenceRequest {
  /** What the officer attests. Filtered and evaluated exactly as a desk's is at enrolment. */
  residenceEvidence?: ResidenceEvidence[];
  /**
   * When the resident says their residence began. Used only where the record states no
   * start: what was established at enrolment is not overwritten by a later declaration.
   */
  residenceSince?: string;
  /** A did:key the holder controls, for the replacement credential. */
  holderId?: string;
  /** The officer, from the authenticated context. Recorded as the decider. */
  decidedBy?: string;
}

export type AddResidenceEvidenceResult =
  | {
      /** The level rose: the record is updated and a credential replaces the old one. */
      status: 'upgraded';
      residentId: string;
      from: ResidenceAssuranceLevel;
      to: ResidenceAssuranceLevel;
      method: ResidenceEvidenceMethod;
      credentialJwt: string;
      /** The credential that is now `REPLACED`. */
      replacedCredentialId: string;
      record: ResidentRecord;
    }
  | {
      /**
       * The level did not rise, so nothing changed: no credential was issued and none
       * replaced. Not a refusal, and none is recorded. `evaluated` is what the evidence
       * reached today and `reason` is the policy's, where it gave one.
       */
      status: 'unchanged';
      level: ResidenceAssuranceLevel;
      evaluated: ResidenceAssuranceLevel;
      reason?: string;
    }
  /** The request could not be acted on at all. Nothing changed and no refusal is recorded. */
  | { status: 'refused'; reason: string }
  /** No such resident in this jurisdiction, or one whose record was erased. */
  | { status: 'unknown' };

/** What a desk records for an applicant who has no foundational identifier (ADR-0016). */
export type ReferralRequest = Pick<
  IssueResidencyRequest,
  | 'countryCode'
  | 'subnationalUnit'
  | 'residenceEvidence'
  | 'address'
  | 'residenceSince'
  | 'intentToReside'
  | 'residenceMode'
  | 'decidedBy'
>;

export type ReferralResult =
  | {
      /**
       * Recorded and counted. No person record exists and no credential was issued: the
       * register cannot enrol this person until the identifier exists.
       */
      status: 'referred';
      reason: typeof NO_FOUNDATIONAL_IDENTITY;
      /** What the applicant brings back, with the identifier, to complete the enrolment. */
      reference: string;
      appealPath: string;
      /** Where the identifier is obtained, when the jurisdiction has said. */
      enrolmentPath?: string;
      /** Until when the evidence brought today is kept. Absent when none is. */
      evidenceRetainedUntil?: string;
    }
  /** The request named a unit this jurisdiction has not declared. Nothing is recorded. */
  | { status: 'rejected'; reason: string }
  /** The deployment wired no refusal store, so there is nowhere to record a referral. */
  | { status: 'unavailable'; reason: 'REFERRALS_NOT_RECORDED' };

export type IssueResidencyResult =
  | {
      status: 'issued';
      residentId: string;
      credentialJwt: string;
      record: ResidentRecord;
      /** The address authorities asked, when any were. */
      addressChecks?: AddressCheckRecord[];
      /** The step-up the jurisdiction demanded, when it did and the applicant passed it. */
      stepUp?: BindingAttestation;
    }
  | { status: 'exists'; residentId: string; record: ResidentRecord }
  | { status: 'challenge'; challenge: { type: string; channel: string; challengeRef: string } }
  | {
      status: 'rejected';
      reason: string;
      /**
       * The reference the applicant contests this refusal with, and where. Absent only when
       * the deployment wired no refusal store -- see the constructor.
       */
      reference?: string;
      appealPath?: string;
      /**
       * Set on the self-service channel only: whether the applicant had been authenticated
       * as the owner of the identity when the refusal was reached. Before that point the
       * caller is told nothing that distinguishes one refusal from another.
       */
      ownerAuthenticated?: boolean;
      /** The address authorities asked before this refusal, when any were. */
      addressChecks?: AddressCheckRecord[];
      /** Why a demanded step-up was not passed, and which authority was asked, for the audit. */
      stepUpFailure?: { reason: string; source?: string };
    }
  | {
      /**
       * Nothing was decided: the evidence gathered does not meet the policy, and an address
       * authority that was asked has not finished. NOT a refusal, and none is recorded --
       * a refusal is a decision a person can appeal, and "not yet" is not one (ADR-0025).
       */
      status: 'pending';
      reason: 'ADDRESS_CHECK_PENDING';
      addressChecks: AddressCheckRecord[];
      /** Self-service only, as on a rejection: ownership was authenticated by this point. */
      ownerAuthenticated?: boolean;
    };

/**
 * The orchestration that ties the four layers together. It is deliberately free of
 * any web framework so it can be unit-tested and embedded anywhere.
 */
export class ResidencyService {
  constructor(
    private registry: ProviderRegistry,
    private issuer: VcIssuer,
    private store: ResidencyStore,
    private statusListUrlFor: (cfg: CountryConfig) => string,
    /** Present when the deployment also issues JSON-LD credentials (OpenID4VCI / wallets). */
    private ldpIssuer?: LdpIssuer,
    /**
     * The ORCS §8 registry the recorded assurance value resolves against, so §4.3's
     * `assuranceProfileId` names a governed record rather than repeating the bare word.
     * Defaults to the shipped registry, which is what a deployment that has not customised
     * one is using anyway.
     */
    private assurance: AssuranceRegistry = buildDefaultAssuranceRegistry(),
    /**
     * Where refused applications are recorded. Optional so an embedder that has not wired one
     * still works, but a deployment serving real applicants MUST set it: without it a refusal
     * leaves no record and the applicant has nothing to appeal with.
     */
    private refusals?: RefusalStore,
    /**
     * ORCS §11: which identifiers belong to which person, and the record of every correction.
     * Optional for the same additive reason as the rest: a deployment without it behaves
     * exactly as before, with `subjectRef` as the only mapping and no way to correct one.
     */
    private identityLinks?: IdentityLinkRegistry,
    /**
     * Where delivery events are recorded. Optional for the same additive reason: a deployment
     * without one issues and activates in one step and records nothing about hand-over, which
     * is what every deployment did before this existed. With one, the wallet path records its
     * own collection and operators record the rest; with `credential.activateOn:
     * first_delivery`, those records are what move a credential from ISSUED to ACTIVE.
     */
    private deliveries?: DeliveryStore,
    /**
     * The address authorities a jurisdiction declared (ADR-0022). Optional for the same
     * additive reason: without it no authority is ever asked, which is what every deployment
     * did before this existed. A function of the config because who can answer for residence
     * is a jurisdiction's own, unlike the deployment-wide biometric authority.
     */
    private addressAuthoritiesFor?: (cfg: CountryConfig) => AddressAuthority[],
    /**
     * The enrolment-capture layer (ADR-0005). Optional for the same additive reason: with
     * neither, every id is minted here and nothing is captured beside the record, which is
     * what every deployment did before these existed.
     */
    private capture: {
      /** Where captured attributes and portraits are kept, so that erasure removes them. */
      store?: CaptureStore;
      /** The system that assigns resident ids, where a jurisdiction's come from outside. */
      residentIdSourceFor?: (cfg: CountryConfig) => ResidentIdSource | null;
    } = {},
  ) {}

  /**
   * Record a refusal and return the rejection result carrying its reference.
   *
   * Every rejection path in `issue()` goes through here, so none can quietly return without
   * leaving a record -- the failure this exists to prevent.
   */
  private async refuse(
    cfg: CountryConfig,
    req: IssueResidencyRequest,
    reason: string,
    subjectRef?: string,
    mode: 'attended' | 'automated' = 'automated',
  ): Promise<IssueResidencyResult> {
    // Every self-service refusal that reaches here is after ownership was proved; the ones
    // before it go through `refuseBeforeOwnership` and are never recorded.
    const stage = req.channel === 'self_service' ? { ownerAuthenticated: true } : {};
    if (!this.refusals) return { status: 'rejected', reason, ...stage };
    const appealPath = cfg.credential.appealPath ?? APPEAL_PATH_UNDECLARED;
    const record: RefusalRecord = {
      reference: generateRefusalReference((n) => randomBytes(n)),
      countryCode: cfg.countryCode,
      subnationalUnit: req.subnationalUnit,
      reason,
      decidedBy:
        mode === 'automated'
          ? automatedDecider(this.policyVersionFor(cfg))
          : (req.decidedBy ?? 'enrolment'),
      submittedBy: req.channel === 'self_service' ? APPLICANT_SUBMITTER : req.decidedBy,
      appealPath,
      // Where a person obtains HUMAN review, when software refused them. Carried on the record
      // rather than looked up later, so it survives a config change and says what was offered
      // at the time (NDPA §37, GDPR Art.22, Convention 108+).
      humanReviewPath: mode === 'automated' ? cfg.residency.humanReview?.path : undefined,
      reviewStatus: 'none',
      refusedAt: new Date().toISOString(),
    };
    // Identity only when verification produced a tokenized reference. See refusal.ts.
    if (subjectRef) record.subjectRef = subjectRef;
    await this.refusals.save(record);
    return { status: 'rejected', reason, reference: record.reference, appealPath, ...stage };
  }

  /**
   * Refer an applicant who has no foundational identifier (ADR-0016).
   *
   * Nothing is verified, because there is nothing to verify, and so no person record is
   * created and no credential issued. What is written is a refusal of its own class: the
   * reason, the unit, who took it, how it is contested, where the identifier is obtained, and
   * the residence evidence the person brought -- held against the reference alone, for the
   * period the jurisdiction set, so that `issue()` can count it when they return.
   *
   * The evidence is filtered exactly as `issue()` filters a desk's: an answer only an outside
   * authority can give is discarded, and so is the `source` field that would claim one.
   */
  async refer(cfg: CountryConfig, req: ReferralRequest): Promise<ReferralResult> {
    const unitRejection = validateSubnationalUnit(cfg, req.subnationalUnit);
    if (unitRejection) return { status: 'rejected', reason: unitRejection };
    if (!this.refusals) return { status: 'unavailable', reason: 'REFERRALS_NOT_RECORDED' };

    const now = new Date();
    const retainDays = cfg.residency.referral.retainEvidenceDays;
    const evidence: RetainedEvidence = {};
    const supplied = (req.residenceEvidence ?? [])
      .filter((ev) => ev && ev.method in DEFAULT_METHOD_CEILING && !AUTHORITY_ONLY_METHODS.includes(ev.method))
      .slice(0, MAX_RETAINED_EVIDENCE)
      .map(retainableEvidence);
    if (supplied.length > 0) evidence.residenceEvidence = supplied;
    if (req.address) evidence.address = req.address;
    if (req.residenceSince) evidence.residenceSince = req.residenceSince;
    if (req.intentToReside != null) evidence.intentToReside = req.intentToReside;
    if (req.residenceMode) evidence.residenceMode = req.residenceMode;
    const retain = retainDays > 0 && Object.keys(evidence).length > 0;
    const evidenceExpiresAt = retain
      ? new Date(now.getTime() + retainDays * 86_400_000).toISOString()
      : undefined;

    const appealPath = cfg.credential.appealPath ?? APPEAL_PATH_UNDECLARED;
    const enrolmentPath = cfg.residency.referral.enrolmentPath;
    const record: RefusalRecord = {
      reference: generateRefusalReference((n) => randomBytes(n)),
      countryCode: cfg.countryCode,
      subnationalUnit: req.subnationalUnit,
      reason: NO_FOUNDATIONAL_IDENTITY,
      // The rule decided: no identifier, no record. The officer recorded that the person has
      // none and exercised no judgement about them, so the officer is the submitter.
      decidedBy: automatedDecider(this.policyVersionFor(cfg)),
      submittedBy: req.decidedBy,
      appealPath,
      humanReviewPath: cfg.residency.humanReview?.path,
      reviewStatus: 'none',
      refusedAt: now.toISOString(),
      referral: {
        ...(enrolmentPath ? { enrolmentPath } : {}),
        ...(retain ? { evidence, evidenceExpiresAt } : {}),
      },
    };
    await this.refusals.save(record);
    return {
      status: 'referred',
      reason: NO_FOUNDATIONAL_IDENTITY,
      reference: record.reference,
      appealPath,
      ...(enrolmentPath ? { enrolmentPath } : {}),
      ...(evidenceExpiresAt ? { evidenceRetainedUntil: evidenceExpiresAt } : {}),
    };
  }

  /**
   * What an earlier referral contributes to this enrolment, or why it contributes nothing.
   *
   * A reference that names no referral, or one already used, is a mistake in the request and
   * not a decision about the person, so it is returned as a reason and not recorded as a
   * refusal. A referral whose evidence has lapsed is still a valid referral: the enrolment
   * goes ahead on what this request carries, and completes it.
   */
  private async referralFor(
    reference: string,
  ): Promise<{ ok: true; evidence?: RetainedEvidence } | { ok: false; reason: string }> {
    const found = await this.refusals?.findByReference(reference);
    if (!found || found.reason !== NO_FOUNDATIONAL_IDENTITY || !found.referral) {
      return { ok: false, reason: 'REFERRAL_NOT_FOUND' };
    }
    if (found.referral.completedAt) return { ok: false, reason: 'REFERRAL_ALREADY_COMPLETED' };
    return { ok: true, evidence: withoutLapsedEvidence(found, new Date().toISOString()).referral?.evidence };
  }

  /**
   * Record a refusal an officer decided, without an enrolment having been attempted.
   *
   * `issue()` refuses on what the engine finds. An officer reviewing an application
   * (ADR-0021) may refuse on what they find -- the person is not who the application says,
   * does not live there, did not attend. That is still a decision about a person, so it is
   * recorded exactly as an engine refusal is: with a reference, the appeal path, and the
   * officer as the decider.
   */
  async refuseAttended(
    cfg: CountryConfig,
    input: { subnationalUnit: string; reason: string; decidedBy: string },
  ): Promise<{ reason: string; reference?: string; appealPath?: string }> {
    const result = await this.refuse(
      cfg,
      {
        countryCode: cfg.countryCode,
        subnationalUnit: input.subnationalUnit,
        identifiers: {},
        decidedBy: input.decidedBy,
      },
      input.reason,
      undefined,
      'attended',
    );
    if (result.status !== 'rejected') throw new Error('refuse() must return a rejection');
    return { reason: result.reason, reference: result.reference, appealPath: result.appealPath };
  }

  /**
   * A refusal reached before the applicant was shown to own the identity.
   *
   * At a desk this is recorded like any other: an operator submitted it, and the applicant
   * in front of them is owed a reference. On the self-service channel there is no proven
   * applicant to give a reference to, and an anonymous caller must not be able to fill the
   * refusal store, so it is returned and not written (ADR-0019 s.6).
   */
  private async refuseBeforeOwnership(
    cfg: CountryConfig,
    req: IssueResidencyRequest,
    reason: string,
    subjectRef?: string,
  ): Promise<IssueResidencyResult> {
    if (req.channel === 'self_service') {
      return { status: 'rejected', reason, ownerAuthenticated: false };
    }
    return this.refuse(cfg, req, reason, subjectRef);
  }

  /** The issuance parameters for a country, given an already-reserved status index. */
  private issueOptionsFor(
    cfg: CountryConfig,
    statusListIndex: number,
    context: string[] = cfg.credential.context,
  ): IssueOptions {
    return {
      issuerDid: cfg.credential.issuerDid,
      issuerName: cfg.credential.issuerName,
      type: cfg.credential.type,
      context,
      validityDays: cfg.credential.validityDays,
      statusListIndex,
      statusListUrl: this.statusListUrlFor(cfg),
    };
  }

  /** Rebuild the credential claims for a resident already in the register. */
  claimsForRecord(cfg: CountryConfig, record: ResidentRecord, holderId: string): ResidencyClaims {
    const unit = cfg.subnationalUnits.find((u) => u.code === record.subnationalUnit);
    return {
      holderId,
      residentId: record.residentId,
      subnationalUnit: {
        country: record.countryCode,
        code: record.subnationalUnit,
        name: unit?.name ?? record.subnationalUnit,
        level: unit?.level ?? 'state',
      },
      foundational: {
        provider: record.providerCode,
        assuranceLevel: record.assuranceLevel,
        subjectRef: record.subjectRef,
      },
      applicantBinding: record.binding,
      person: record.person,
      // Matches what `issue()` asserted for a self-enrolled resident: no desk vouched.
      proofOfResidence:
        relationshipOf(record).submittedBy === APPLICANT_SUBMITTER
          ? 'selfDeclared'
          : cfg.residency.proofOfResidence,
      residence: this.credentialResidence(record.residence),
      provisional: record.provisional,
    };
  }

  /**
   * The residence claim a credential carries: the level, the method, the unit, the date, and
   * -- where the jurisdiction anchors on addresses -- the address the residence was
   * established at. Picked field by field on purpose. The record also holds the inputs to the
   * residence RULE (when residence began, how the person resides, who vouched, whether intent
   * was declared), and none of that belongs in a holder's wallet: whether somebody has a fixed
   * address, or needed a camp manager to vouch for them, is a fact about their circumstances
   * that a service counter has no business reading. Passing the record's residence through
   * whole would carry it, silently, into every credential.
   */
  private credentialResidence(r: ResidentRecord['residence']): {
    assuranceLevel: ResidenceAssuranceLevel;
    method: ResidenceEvidenceMethod;
    unit?: string;
    asOf?: string;
    address?: ResidenceAddress;
  } {
    const out: ReturnType<ResidencyService['credentialResidence']> = {
      assuranceLevel: r.assuranceLevel,
      method: r.method,
    };
    if (r.unit) out.unit = r.unit;
    if (r.asOf) out.asOf = r.asOf;
    if (r.address) out.address = r.address;
    return out;
  }

  /**
   * What a record keeps of an evaluated residence: the level and method, and the inputs to
   * the rule that were actually established. One builder for enrolment and for evidence
   * added later, so the two cannot come to describe the same outcome differently.
   */
  private residenceClaimOf(residence: ResidenceOutcome): ResidentRecord['residence'] {
    const claim: ResidentRecord['residence'] = { assuranceLevel: residence.level, method: residence.method };
    if (residence.unit) claim.unit = residence.unit;
    if (residence.address) claim.address = residence.address;
    if (residence.asOf) claim.asOf = residence.asOf;
    if (residence.since) claim.since = residence.since;
    if (residence.mode && residence.mode !== 'dwelling') claim.mode = residence.mode;
    if (residence.attesterType) claim.attesterType = residence.attesterType;
    // Who answered, kept only when an outside authority did: `source` on evidence is the
    // port's field, so its presence is the record that the residence rests on an authority.
    if (residence.source) {
      claim.source = residence.source;
      if (residence.ref) claim.ref = residence.ref;
    }
    if (residence.corroboratedBy) claim.corroboratedBy = residence.corroboratedBy;
    if (residence.intentDeclared != null) claim.intentDeclared = residence.intentDeclared;
    return claim;
  }

  /** The proof-of-residence policy for a country, defaulted when the config omits one. */
  private residencePolicyFor(cfg: CountryConfig): ResidencePolicy {
    const p = cfg.residency.residence;
    if (!p) return DEFAULT_RESIDENCE_POLICY;
    return {
      required: p.required,
      targetLevel: p.targetLevel,
      acceptedMethods: p.acceptedMethods,
      unitMatchRequired: p.unitMatchRequired,
      anchor: p.anchor,
      recencyDays: p.recencyDays,
      methodCeiling: p.methodCeiling,
      corroboration: p.corroboration,
      acceptFoundationalResidence: p.acceptFoundationalResidence,
      minimumDurationDays: p.minimumDurationDays,
      intentToResideSuffices: p.intentToResideSuffices,
      attestation: p.attestation,
      modes: p.modes,
    };
  }

  /**
   * Issue a credential for an existing resident, bound to a key the holder controls.
   *
   * This is the OpenID4VCI path. Enrollment (the foundational ID check) already happened
   * and produced a ResidentRecord; here the citizen's wallet has proved possession of a
   * key, and we mint a credential whose `credentialSubject.id` is that wallet's DID.
   *
   * The record's existing `statusListIndex` is reused rather than a fresh one reserved.
   * That matters: it means every credential ever issued to a resident -- in either
   * format, to any number of wallets -- shares one revocation bit. Revoking the resident
   * revokes all of them at once. Allocating a new index here would silently leave older
   * credentials live after a revocation.
   */
  async mintForHolder(
    cfg: CountryConfig,
    record: ResidentRecord,
    holderId: string,
    format: CredentialFormat,
  ): Promise<MintedCredential> {
    const minted = await this.mintForHolderUnrecorded(cfg, record, holderId, format);
    // The wallet just proved possession of a key and took the credential: that IS collection,
    // and the protocol is the only witness, so it records it. `by` names the channel, not the
    // holder -- a wallet key is the holder's and does not belong in an operational log.
    await this.recordDelivery(cfg, record.residentId, {
      channel: 'wallet_oid4vci',
      status: 'collected',
      by: 'wallet',
      credentialId: minted.credentialId,
    });
    return minted;
  }

  private async mintForHolderUnrecorded(
    cfg: CountryConfig,
    record: ResidentRecord,
    holderId: string,
    format: CredentialFormat,
  ): Promise<MintedCredential> {
    const claims = this.claimsForRecord(cfg, record, holderId);

    if (format === 'jwt_vc_json') {
      const issued = await this.issuer.issue(
        claims,
        this.issueOptionsFor(cfg, record.statusListIndex),
      );
      return {
        format,
        credential: issued.jwt,
        credentialId: issued.credentialId,
        expiresAt: issued.expiresAt,
      };
    }

    if (!this.ldpIssuer) {
      throw new Error('this deployment is not configured to issue ldp_vc credentials');
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + cfg.credential.validityDays * 86400_000);
    const credentialId = `urn:uuid:${crypto.randomUUID()}`;

    // JSON-LD credentials must declare the residency context, or canonicalization would
    // drop our custom claims from the signed form. The document loader is pinned and
    // offline, so this is a local lookup, not a fetch.
    const body = buildCredentialBody(
      claims,
      this.issueOptionsFor(cfg, record.statusListIndex, RESIDENCY_LDP_CONTEXT),
      { credentialId, issuedAt: now, expiresAt },
    );
    const signed = await this.ldpIssuer.sign(body, cfg.credential.issuerDid);

    return {
      format,
      credential: signed,
      credentialId,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /** Resolve the foundational provider for a country from its config. */
  getProvider(cfg: CountryConfig): FoundationalProvider {
    return this.registry.resolve({
      code: cfg.foundational.provider,
      // Namespaces the subject reference when declared, so two routes to the same national
      // identifier reconcile rather than producing two records. See ADR-0012.
      identifierType: cfg.foundational.identifierType,
      baseUrl: cfg.foundational.baseUrl,
      auth: cfg.foundational.auth,
      timeoutMs: cfg.foundational.timeoutMs,
      retry: cfg.foundational.retry,
      responseFormat: cfg.foundational.responseFormat,
      xml: cfg.foundational.xml,
      dataset: cfg.foundational.dataset,
      request: cfg.foundational.request,
      responseMapping: cfg.foundational.responseMapping as any,
      verifiedFlag: cfg.foundational.verifiedFlag,
      assuranceOnSuccess: cfg.foundational.assuranceOnSuccess,
      authenticatesApplicant: cfg.foundational.authenticatesApplicant,
      extra: cfg.foundational.extra,
    });
  }

  async issue(cfg: CountryConfig, req: IssueResidencyRequest): Promise<IssueResidencyResult> {
    // 0. Validate the claimed subnational unit before anything else consumes it.
    //
    // This value arrives from the request body and is persisted on the record, asserted
    // into the credential, and rendered in the admin console. Enrolling into a unit the
    // jurisdiction has not declared is meaningless on its own terms, and accepting an
    // arbitrary string here is what turns an unvalidated field into a stored-injection
    // vector for anything downstream that renders it.
    const unitRejection = validateSubnationalUnit(cfg, req.subnationalUnit);
    if (unitRejection) return this.refuseBeforeOwnership(cfg, req, unitRejection);

    const selfService = req.channel === 'self_service';

    // 0b. A person returning from a referral (ADR-0016) brings back the evidence they left.
    //
    // It is merged into the request here, ahead of everything, so that from this point it is
    // treated exactly as evidence the desk supplied today: reconciled to the claimed unit,
    // held to the same ceilings and recency rule, and able to fail them. What the request
    // itself states takes precedence where the two say different things.
    const referralReference = selfService ? undefined : req.referralReference;
    if (referralReference) {
      const referral = await this.referralFor(referralReference);
      if (!referral.ok) return { status: 'rejected', reason: referral.reason };
      const kept = referral.evidence;
      if (kept) {
        req = {
          ...req,
          residenceEvidence: [...(kept.residenceEvidence ?? []), ...(req.residenceEvidence ?? [])],
          address: req.address ?? kept.address,
          residenceSince: req.residenceSince ?? kept.residenceSince,
          intentToReside: req.intentToReside ?? kept.intentToReside,
          residenceMode: req.residenceMode ?? kept.residenceMode,
        };
      }
    }

    // 1-3. Verify against the identity source, hold the result to the assurance floor, and
    //      establish that the applicant owns the identity. See `verifyAndBind`.
    const established = await this.verifyAndBind(cfg, req, selfService);
    if (established.status === 'challenge') {
      return { status: 'challenge', challenge: established.challenge };
    }
    if (established.status === 'refused') {
      return this.refuseBeforeOwnership(cfg, req, established.reason, established.subjectRef);
    }
    const { result, binding } = established;

    const identity = result.identity!;

    // 3b. The step-up a jurisdiction demands of an unattended applicant (ADR-0019 s.3).
    //
    // After ownership and before anything else, including `exists`: where a face match is
    // required, a caller holding only the owner's phone has not yet proved they are the
    // owner, and is told nothing an owner would be told. A refusal here is recorded, because
    // the source did authenticate somebody and that person is owed a reference and a desk.
    let stepUp: BindingAttestation | undefined;
    if (selfService && req.ownerStepUp) {
      const outcome = await req.ownerStepUp();
      if (!outcome.ok) {
        const refused = await this.refuse(cfg, req, SELF_SERVICE_FACE_MATCH_UNAVAILABLE, identity.subjectRef);
        return refused.status === 'rejected'
          ? { ...refused, stepUpFailure: { reason: outcome.reason, source: outcome.source } }
          : refused;
      }
      stepUp = outcome.attestation;
    }

    // 4. One person per (provider subject) per deployment: idempotent issuance.
    //
    // Idempotency is now conditional on the relationship still holding. Returning `exists`
    // for a relationship that was ENDED would hand back a stale record -- original unit,
    // original evidence, original assurance -- to someone re-enrolling precisely because
    // their circumstances changed. A person who left and came back gets a re-evaluation.
    //
    // A SUSPENDED relationship also returns `exists`: it is under adjudication (ORCS §7), and
    // re-enrolling is not the way to resolve that.
    //
    // The link registry answers first, when there is one (ORCS §11). An identifier that was
    // relinked or merged onto another record finds THAT record here, which is the whole
    // point of being able to correct a mapping: the correction has to be what the register
    // acts on, not a note beside a lookup that still goes to the wrong row.
    const existing = await this.findPersonFor(identity.subjectRef);
    const priorRelationship = existing ? relationshipOf(existing) : null;

    // A disputed link restricts high-risk use pending review (§11 DISPUTE), and issuing a
    // credential is the highest-risk use there is. Refused, and recorded as a refusal, rather
    // than returned as `exists`: handing back the record would be the use being restricted.
    if (existing && (await this.restrictions(existing.residentId)).restricted) {
      return this.refuse(cfg, req, 'IDENTITY_LINK_DISPUTED', identity.subjectRef);
    }

    if (existing && priorRelationship && !isTerminal(priorRelationship.status)) {
      return { status: 'exists', residentId: existing.residentId, record: existing };
    }

    // 4b. Establish proof of residence.
    //
    // A genuine, owner-bound identity still does not establish that the person RESIDES in
    // the unit they are claiming. Gather residence evidence -- the locality the provider
    // returned (never the origin field), plus anything the trusted enrolment channel
    // supplied -- reconcile each to the claimed unit, and hold the result to policy. The
    // provider's residence field is capped low because it is usually self-declared and
    // stale; origin is never eligible.
    const residencePolicy = this.residencePolicyFor(cfg);
    const residenceEvidence: ResidenceEvidence[] = [];
    if (residencePolicy.acceptFoundationalResidence && identity.residenceAdminUnit) {
      residenceEvidence.push({
        method: 'register_declared_residence',
        reportedUnit: identity.residenceAdminUnit,
        adminUnit: reconcileUnit(cfg.subnationalUnits, identity.residenceAdminUnit, cfg.countryCode),
        // Foundational records rarely carry an as-of date; leaving it undated keeps the
        // evidence capped by the recency rule rather than silently trusted as fresh.
      });
    }
    // An applicant cannot supply evidence of their own residence. See `channel`.
    for (const ev of selfService ? [] : (req.residenceEvidence ?? [])) {
      // Some methods mean "an outside authority answered". Typed into a request, one would be
      // an answer nobody gave, so it is discarded here whoever sent it; only the port below
      // produces them. `source` is the port's field for the same reason (ADR-0022 s.2).
      if (AUTHORITY_ONLY_METHODS.includes(ev.method)) continue;
      const { source: _suppliedSource, ...supplied } = ev;
      residenceEvidence.push({
        ...supplied,
        adminUnit: ev.adminUnit ?? reconcileUnit(cfg.subnationalUnits, ev.reportedUnit, cfg.countryCode),
      });
    }
    // Address anchoring needs an address to anchor to. Refusing here, before evaluation,
    // gives the applicant a reason naming what is missing -- rather than a generic
    // proof-of-residence failure they cannot act on, which is what evaluation would return
    // once every piece of evidence failed to match an address that was never supplied.
    if (residencePolicy.anchor === 'address' && !req.address) {
      return this.refuse(cfg, req, 'RESIDENCE_ADDRESS_REQUIRED', identity.subjectRef);
    }
    // On the self-service channel a location is worth what the jurisdiction says it is worth
    // THERE, which starts below what a desk may count it for: nobody stood behind the capture
    // (ADR-0019 s.9). Config load has already refused a declared value above the desk's own
    // ceiling; undeclared, it is RAL1 or the desk's ceiling, whichever is lower, so a
    // jurisdiction that lowered the method for its desk never sees it raised here.
    const deskLocationCeiling =
      residencePolicy.methodCeiling?.geospatial_match ?? DEFAULT_METHOD_CEILING.geospatial_match;
    const selfLocationCeiling =
      cfg.enrolment.selfService.addressVerification.locationCeiling ??
      (RESIDENCE_LEVEL_RANK[deskLocationCeiling] < RESIDENCE_LEVEL_RANK.RAL1 ? deskLocationCeiling : 'RAL1');
    const effectivePolicy: ResidencePolicy = selfService
      ? {
          ...residencePolicy,
          methodCeiling: { ...(residencePolicy.methodCeiling ?? {}), geospatial_match: selfLocationCeiling },
        }
      : residencePolicy;
    const declaredResidence = {
      since: req.residenceSince,
      intentToReside: req.intentToReside,
      // A reference address or no fixed abode can only be established by an attestation,
      // which this channel cannot carry, so a self-service applicant is always a dwelling.
      mode: selfService ? undefined : req.residenceMode,
    };
    const evaluate = () =>
      evaluateResidence(
        effectivePolicy,
        residenceEvidence,
        req.subnationalUnit,
        new Date().toISOString(),
        req.address,
        declaredResidence,
      );
    let residence = evaluate();

    // 4c. Ask an address authority, where the jurisdiction declared one (ADR-0022).
    //
    // Only here, and only for an applicant who has been bound to the identity: the person is
    // not already on the register, and the question is about somebody shown to own the
    // identifiers being sent. Where binding is optional and none was achieved, nobody is
    // asked -- a lookup anyone could pass is not grounds to disclose that identifier to a
    // third party, or to attach that authority's answer to whoever typed it. WHEN is the
    // jurisdiction's choice (`addressVerification.ask`): by default only when the request
    // asks; where it opts in, also when the evidence falls short. Read below as: asked when the
    // request says to, or when what was gathered leaves a required policy short of its level;
    // an applicant whose other evidence already suffices is not disclosed to a third party
    // for nothing. An ordinary dwelling only -- a reference address or no fixed abode needs a
    // person to vouch, and evaluation would discard the answer anyway.
    let addressChecks: AddressCheckRecord[] | undefined;
    const authorities = this.eligibleAddressAuthorities(cfg, selfService, binding);
    const shortOfLevel =
      residencePolicy.required &&
      RESIDENCE_LEVEL_RANK[residence.level] < RESIDENCE_LEVEL_RANK[residencePolicy.targetLevel];
    if (
      authorities.length > 0 &&
      (declaredResidence.mode ?? 'dwelling') === 'dwelling' &&
      (req.addressVerification != null || (cfg.addressVerification.ask === 'when_short' && shortOfLevel))
    ) {
      addressChecks = [];
      for (const authority of authorities) {
        const answered = await this.askAddressAuthority(cfg, authority, req);
        addressChecks.push(answered.check);
        if (answered.evidence) residenceEvidence.push(answered.evidence);
      }
      residence = evaluate();
    }

    if (residencePolicy.required && !residence.satisfied) {
      const reason = residence.reason ?? 'PROOF_OF_RESIDENCE_REQUIRED';
      // "Not yet" is not "no". If what is missing is level, and an authority that was asked
      // has not finished, nothing has been decided: return that, and write no refusal. A
      // duration or address reason is different -- no pending answer would change it.
      if (
        addressChecks?.some((c) => c.pending) &&
        (reason === 'PROOF_OF_RESIDENCE_REQUIRED' || reason.startsWith('PROOF_OF_RESIDENCE_BELOW_'))
      ) {
        return {
          status: 'pending',
          reason: 'ADDRESS_CHECK_PENDING',
          addressChecks,
          ...(selfService ? { ownerAuthenticated: true } : {}),
        };
      }
      // The policy asks for a level this channel's evidence cannot reach. Say what would
      // reach it -- a desk -- rather than quoting a level the applicant cannot act on. A
      // duration or address reason is left as it is: those the applicant can act on.
      const levelShortfall =
        reason === 'PROOF_OF_RESIDENCE_REQUIRED' || reason.startsWith('PROOF_OF_RESIDENCE_BELOW_');
      const refused = await this.refuse(
        cfg,
        req,
        selfService && levelShortfall ? 'SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE' : reason,
        identity.subjectRef,
      );
      if (addressChecks && refused.status === 'rejected') refused.addressChecks = addressChecks;
      return refused;
    }
    const residenceClaim = this.residenceClaimOf(residence);

    // 5. Mint residency id + assign a revocation status index.
    //
    // A returning person keeps their resident id -- they are the same person, and the register
    // holds one record for them -- but takes a FRESH status-list index. The index of the
    // credential issued under the ended relationship keeps its bit, so that credential stays
    // revoked; reusing the index would resurrect a dead credential the moment the new one was
    // issued. Indices are only ever handed out by `nextStatusIndex`, so none is reused.
    let residentId = existing?.residentId;
    if (!residentId) {
      const minted = await this.mintResidentId(cfg, req.subnationalUnit, identity);
      // Not recorded as a refusal: the person met every rule, and what failed is the system
      // that assigns the number. They are told to come back, not that they were refused.
      if (!minted.ok) {
        return { status: 'rejected', reason: minted.reason, ...(selfService ? { ownerAuthenticated: true } : {}) };
      }
      residentId = minted.id;
    }
    const statusListIndex = await this.store.nextStatusIndex(cfg.countryCode);
    const unit = cfg.subnationalUnits.find((u) => u.code === req.subnationalUnit);

    const holderId = req.holderId ?? `urn:resident:${residentId}`;
    // Never provisional on the self-service channel: `offline` there would be an anonymous
    // caller's word that the authority could not be reached.
    const provisional =
      !selfService && cfg.residency.allowProvisional && req.context?.offline === true ? true : false;

    // 5b. Assemble the credential claims, including the achieved binding.
    const claims: ResidencyClaims = {
      holderId,
      residentId,
      subnationalUnit: {
        country: cfg.countryCode,
        code: req.subnationalUnit,
        name: unit?.name ?? req.subnationalUnit,
        level: unit?.level ?? 'state',
      },
      foundational: {
        provider: result.providerCode,
        assuranceLevel: result.assuranceLevel,
        subjectRef: identity.subjectRef,
      },
      applicantBinding: binding,
      person: {
        fullName: identity.fullName,
        givenName: identity.givenName,
        familyName: identity.familyName,
        dateOfBirth: identity.dateOfBirth,
        gender: identity.gender,
      },
      // The config default names what a DESK does ("attestation"). Asserting it for somebody
      // no desk saw would put an operator's vouching into a credential nobody vouched for.
      proofOfResidence: selfService
        ? 'selfDeclared'
        : (req.proofOfResidence ?? cfg.residency.proofOfResidence),
      residence: this.credentialResidence(residenceClaim),
      provisional,
    };

    // 6. Issue the Verifiable Credential.
    const issued = await this.issuer.issue(claims, this.issueOptionsFor(cfg, statusListIndex));

    // 6b. State what this relationship says about itself (ORCS §4.3).
    //
    // Evidence is referenced, not copied: §4.3 asks for references, and duplicating the
    // residence and binding detail here would create a second copy to disagree with the first.
    const evidenceRefs = [
      `binding:${binding.method}${binding.ref ? `:${binding.ref}` : ''}`,
      `residence:${residence.method}:${residence.level}`,
      // The step-up is a second attestation beside the binding, with the authority that gave
      // it. The binding above keeps the one method it holds (ADR-0019 s.7).
      ...(stepUp ? [`binding:${stepUp.method}:${stepUp.source}:liveness`] : []),
    ];
    const relationship = newRelationship({
      // Purpose is recorded because §4.3 requires it and never read by anything. A deployment
      // holds one kind of relationship, so this states what the register is FOR rather than
      // sorting people into categories that could gate what they reach.
      purpose: cfg.residency.proofOfResidence
        ? 'Subnational residency for service delivery and planning'
        : 'Subnational residency',
      policyVersion: this.policyVersionFor(cfg),
      evidenceRefs,
      assuranceProfileId:
        this.assurance.resolve(result.assuranceLevel, result.providerCode)?.id ?? undefined,
      issuer: cfg.credential.issuerDid,
      // ORCS §4.3 decision provenance, and the NDPA §37 / GDPR Art.22 record. A decision no
      // person took says so, and names the ruleset that took it -- an operator id would be a
      // lie and a bare "system" would lose the only thing that makes it auditable.
      decidedBy:
        decisionModeFor({ binding, residence: residenceClaim }) === 'automated'
          ? automatedDecider(this.policyVersionFor(cfg))
          : (req.decidedBy ?? 'enrolment'),
      submittedBy: selfService ? APPLICANT_SUBMITTER : req.decidedBy,
      at: issued.issuedAt,
    });

    const record: ResidentRecord = {
      // A returning person keeps their row: `subjectRef` is unique, so this is an update of
      // the same record with a new relationship on it, not a second residency.
      id: existing?.id ?? crypto.randomUUID(),
      residentId,
      subjectRef: identity.subjectRef,
      countryCode: cfg.countryCode,
      subnationalUnit: req.subnationalUnit,
      providerCode: result.providerCode,
      assuranceLevel: result.assuranceLevel,
      binding,
      residence: residenceClaim,
      provisional,
      relationship,
      credentialId: issued.credentialId,
      statusListIndex,
      createdAt: issued.issuedAt,
      person: claims.person,
      // The lifecycle has always had an ISSUED state and this implementation never used it:
      // issuing and handing over were one act, so nothing was recorded and the status read
      // back as ACTIVE. A deployment with a collection step says so, and the credential now
      // waits in ISSUED until a delivery is recorded -- see `recordDelivery`. The default
      // leaves the field unset, exactly as before.
      ...(cfg.credential.activateOn === 'first_delivery'
        ? { credentialStatus: { status: 'ISSUED' as const, at: issued.issuedAt } }
        : {}),
    };
    await this.store.save(record);

    // The referral this enrolment came from is closed, and the evidence kept for it removed:
    // it is on the person's record now and has no reason to exist twice.
    if (referralReference) {
      await this.refusals?.completeReferral(referralReference, new Date().toISOString());
    }

    // The foundational identifier is the person's first link. Recorded with the verification
    // as its evidence, and by whoever (or whatever ruleset) decided the issuance, so the
    // registry's history begins where the person's record does.
    await this.identityLinks?.link({
      personRef: residentId,
      identifierType: namespaceOf(identity.subjectRef),
      identifierRef: identity.subjectRef,
      foundational: true,
      by: relationship.decidedBy,
      evidenceRefs: [`foundational:${result.providerCode}`],
      at: issued.issuedAt,
    });

    return {
      status: 'issued',
      residentId,
      credentialJwt: issued.jwt,
      record,
      ...(addressChecks ? { addressChecks } : {}),
      ...(stepUp ? { stepUp } : {}),
    };
  }

  /**
   * Steps 1 to 3 of every enrolment decision, and the precondition for asking anybody
   * outside this deployment about the applicant: the identity source verified the
   * identifiers, the result meets the jurisdiction's assurance floor, and the applicant has
   * been bound to the identity as far as the jurisdiction requires.
   *
   * Shared by `issue()` and `startAddressChecks()` so that the two cannot come to differ on
   * what "established" means. It decides nothing and records nothing: the caller turns a
   * refusal into whatever a refusal is on its path.
   */
  private async verifyAndBind(
    cfg: CountryConfig,
    req: Pick<IssueResidencyRequest, 'identifiers' | 'challengeRef' | 'context' | 'binding'>,
    selfService: boolean,
  ): Promise<
    | { status: 'established'; result: FoundationalVerificationResult; binding: ApplicantBinding }
    | { status: 'challenge'; challenge: { type: string; channel: string; challengeRef: string } }
    | { status: 'refused'; reason: string; subjectRef?: string }
  > {
    // 1. Resolve the foundational provider from country config and verify.
    const provider = this.getProvider(cfg);

    const input: FoundationalVerificationInput = {
      countryCode: cfg.countryCode,
      identifiers: req.identifiers,
      challengeRef: req.challengeRef,
      context: req.context,
    };

    const result = await provider.verify(input);

    if (!result.verified) {
      if (result.pendingChallenge) return { status: 'challenge', challenge: result.pendingChallenge };
      return { status: 'refused', reason: result.reason ?? 'FOUNDATIONAL_REJECTED' };
    }

    // 2. Enforce assurance policy.
    const required = cfg.residency.minAssurance;
    if (ASSURANCE_RANK[result.assuranceLevel] < ASSURANCE_RANK[required]) {
      return {
        status: 'refused',
        reason: `ASSURANCE_TOO_LOW_${result.assuranceLevel}`,
        subjectRef: result.identity?.subjectRef,
      };
    }

    // 3. Establish applicant -> identity binding.
    //
    // A passed foundational check means the identity RECORD is genuine. It does NOT, on
    // its own, mean the applicant OWNS it -- a lookup anyone with the number could pass is
    // not owner proof. Combine any binding the provider attested (an OTP to the registered
    // device, an eID redirect) with any the enrolment channel performed (an agent's
    // in-person comparison, a face/fingerprint match), take the strongest, and hold it to
    // this jurisdiction's policy before issuing anything.
    //
    // On the self-service channel only the provider's own attestation counts. Nothing in the
    // request can bind the applicant, because the applicant wrote the request.
    const binding = selfService
      ? (result.applicantBinding ?? NO_BINDING)
      : strongestBinding(result.applicantBinding, req.binding);
    if (selfService && binding.method !== 'authoritative_authentication') {
      return {
        status: 'refused',
        reason: 'SELF_SERVICE_OWNER_NOT_AUTHENTICATED',
        subjectRef: result.identity?.subjectRef,
      };
    }
    const bindingPolicy = cfg.residency.applicantBinding;
    if (bindingPolicy.required && !bindingSatisfies(binding, bindingPolicy.acceptedMethods)) {
      return {
        status: 'refused',
        reason: `APPLICANT_BINDING_REQUIRED_${binding.method.toUpperCase()}`,
        subjectRef: result.identity?.subjectRef,
      };
    }
    return { status: 'established', result, binding };
  }

  /**
   * The address authorities this channel may ask, under this jurisdiction's configuration.
   *
   * A desk may use any declared authority whose method the residence policy accepts. The
   * self-service channel may use only the methods the jurisdiction listed for it, which is
   * none by default: a desk using an authority does not open it to a route nobody attends
   * (ADR-0019 s.9, ADR-0022 s.6).
   *
   * Nobody may be asked about an applicant who was not bound to the identity (ADR-0022 s.3).
   * That rule lives here, with the rest of who-may-be-asked, so there is one place that
   * answers the question and no caller can ask an authority having forgotten it.
   */
  private eligibleAddressAuthorities(
    cfg: CountryConfig,
    selfService: boolean,
    binding: ApplicantBinding,
  ): AddressAuthority[] {
    if (!isBound(binding)) return [];
    const all = this.addressAuthoritiesFor?.(cfg) ?? [];
    if (all.length === 0) return [];
    const accepted = this.residencePolicyFor(cfg).acceptedMethods;
    const channel = selfService ? cfg.enrolment.selfService.addressVerification.accepts : undefined;
    return all.filter((a) => accepted.includes(a.attests) && (channel ? channel.includes(a.attests) : true));
  }

  /**
   * Begin a check with every eligible authority that can be asked to begin one (ADR-0025).
   *
   * Starting is asking, so everything that must be true before an authority is asked must
   * be true here: the identity source verifies the identifiers and the applicant is bound to
   * the identity, by the same code `issue()` runs. Nothing is decided and nothing is
   * recorded by this: no residency, no refusal. A caller that needs the references kept
   * keeps them -- an application does.
   *
   * Operator channel only. A person with no fixed abode or a reference address is not asked
   * about, as in `issue()`: only somebody vouching can establish residence there.
   */
  async startAddressChecks(
    cfg: CountryConfig,
    req: Pick<
      IssueResidencyRequest,
      'identifiers' | 'challengeRef' | 'context' | 'binding' | 'subnationalUnit' | 'address' | 'residenceMode' | 'addressVerification'
    >,
  ): Promise<StartAddressChecksResult> {
    const unitRejection = validateSubnationalUnit(cfg, req.subnationalUnit);
    if (unitRejection) return { status: 'not_started', reason: unitRejection, notStarted: [] };
    if ((req.residenceMode ?? 'dwelling') !== 'dwelling') {
      return { status: 'not_started', reason: 'ADDRESS_CHECK_NOT_FOR_THIS_RESIDENCE_MODE', notStarted: [] };
    }
    const established = await this.verifyAndBind(cfg, req, false);
    if (established.status === 'challenge') return established;
    if (established.status === 'refused') {
      return { status: 'not_started', reason: established.reason, notStarted: [] };
    }

    const startable = this.eligibleAddressAuthorities(cfg, false, established.binding).filter((a) => a.start);
    if (startable.length === 0) {
      return { status: 'not_started', reason: 'NO_AUTHORITY_TO_START', notStarted: [] };
    }
    const unit = cfg.subnationalUnits.find((u) => u.code === req.subnationalUnit);
    const checks: StartedAddressCheck[] = [];
    const notStarted: AddressCheckRecord[] = [];
    for (const authority of startable) {
      let started: Awaited<ReturnType<NonNullable<AddressAuthority['start']>>>;
      try {
        started = await authority.start!({
          identifiers: req.identifiers,
          claimedUnit: req.subnationalUnit,
          claimedUnitName: unit?.name,
          address: req.address,
          location: req.addressVerification?.location,
        });
      } catch {
        started = { started: false, authority: authority.id, reason: 'SERVICE_UNAVAILABLE' };
      }
      if (started.started && started.reference) {
        checks.push({
          authorityId: authority.id,
          authority: started.authority,
          kind: authority.attests,
          reference: started.reference,
        });
      } else {
        notStarted.push({
          authority: started.authority,
          kind: authority.attests,
          matched: false,
          reason: started.reason ?? 'NOT_STARTED',
        });
      }
    }
    if (checks.length === 0) return { status: 'not_started', reason: 'ADDRESS_CHECK_NOT_STARTED', notStarted };
    return { status: 'started', checks, notStarted };
  }

  /**
   * Put the question to one authority and turn its answer into evidence, or into nothing.
   *
   * The port's implementations fail closed, and this does not rely on it: an authority that
   * throws is one that did not confirm. Nothing the authority says can refuse the applicant
   * here -- the evidence either counts or does not, and the residence policy decides.
   */
  private async askAddressAuthority(
    cfg: CountryConfig,
    authority: AddressAuthority,
    req: IssueResidencyRequest,
  ): Promise<{ check: AddressCheckRecord; evidence?: ResidenceEvidence }> {
    const unit = cfg.subnationalUnits.find((u) => u.code === req.subnationalUnit);
    try {
      const verdict = await authority.verify({
        identifiers: req.identifiers,
        claimedUnit: req.subnationalUnit,
        claimedUnitName: unit?.name,
        address: req.address,
        // A reference for THIS authority wins over one given for all of them.
        reference:
          req.addressVerification?.references?.[authority.id] ?? req.addressVerification?.reference,
        location: req.addressVerification?.location,
      });
      const check: AddressCheckRecord = {
        authority: verdict.authority,
        kind: authority.attests,
        matched: verdict.matched,
      };
      if (verdict.reason) check.reason = verdict.reason;
      if (verdict.pending && !verdict.matched) check.pending = true;
      // The kind is the authority's declared one, whatever an implementation returns: what an
      // answer is worth is decided by what the jurisdiction said this authority attests.
      const evidence = evidenceFromVerdict(
        { ...verdict, kind: authority.attests },
        { units: cfg.subnationalUnits, countryCode: cfg.countryCode, claimedAddress: req.address },
      );
      return { check, evidence };
    } catch {
      return {
        check: { authority: authority.id, kind: authority.attests, matched: false, reason: 'SERVICE_UNAVAILABLE' },
      };
    }
  }

  /**
   * Mint a resident id in the jurisdiction's configured format, retrying on the (rare)
   * chance of a collision. The store's `residentId` is unique, so this closes the gap a
   * low-entropy custom format could otherwise open.
   */
  /**
   * Mint a resident id, and be the one place a plain string becomes a ResidentId.
   *
   * Returning the branded type here rather than casting at the record literal keeps the
   * conversion at the point where the value is actually created and checked for
   * uniqueness. A cast further down would brand whatever happened to be in scope.
   */
  private async mintResidentId(
    cfg: CountryConfig,
    unitCode: string,
    identity: Partial<Record<ResidentIdSourceField, string | undefined>>,
  ): Promise<{ ok: true; id: ResidentId } | { ok: false; reason: string }> {
    if (cfg.residentIdSource.mode !== 'external') {
      return { ok: true, id: await this.generateUniqueResidentId(cfg, unitCode) };
    }
    // The id belongs to another system (ADR-0005 s.4). It is asked for, checked against the
    // jurisdiction's own format and this register, and never replaced by one minted here.
    const source = this.capture.residentIdSourceFor?.(cfg);
    if (!source) return { ok: false, reason: 'RESIDENT_ID_SOURCE_UNAVAILABLE' };
    const assigned = await source.assign({
      countryCode: cfg.countryCode,
      subnationalUnit: unitCode,
      requestRef: randomBytes(16).toString('hex'),
      person: disclosablePerson(cfg.residentIdSource.external?.send, identity),
    });
    if (!assigned.ok) return { ok: false, reason: 'RESIDENT_ID_SOURCE_UNAVAILABLE' };
    const unit = cfg.subnationalUnits.find((u) => u.code === unitCode);
    // Held to the shape as well as the check digit: with no checksum configured, the
    // validator alone accepts any non-empty string, and this id was not minted here.
    const format = unit?.residentId ?? cfg.residentId;
    if (!new RegExp(residentIdPattern(format)).test(assigned.id) || !isValidResidentId(assigned.id, format)) {
      return { ok: false, reason: 'RESIDENT_ID_SOURCE_INVALID_ID' };
    }
    if (await this.store.findByResidentId(asResidentId(assigned.id))) {
      return { ok: false, reason: 'RESIDENT_ID_SOURCE_DUPLICATE_ID' };
    }
    return { ok: true, id: asResidentId(assigned.id) };
  }

  private async generateUniqueResidentId(
    cfg: CountryConfig,
    unitCode: string,
  ): Promise<ResidentId> {
    // The unit's own format wins; absent one, it inherits the country default.
    const unit = cfg.subnationalUnits.find((u) => u.code === unitCode);
    const format = unit?.residentId ?? cfg.residentId;
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = generateResidentId(unitCode, format, cfg.countryCode);
      if (!(await this.store.findByResidentId(asResidentId(id)))) return asResidentId(id);
    }
    throw new Error(
      'exhausted attempts generating a unique resident id; increase residentId entropy in config',
    );
  }

  /**
   * A reproducible identifier for the ruleset a decision was taken under (ORCS §4.3).
   *
   * Derived by hashing the rules that actually decide an issuance -- the residency policy, the
   * residence policy and the assurance the foundational check confers. A content hash is
   * honest about what it is: it changes exactly when the rules change, and two deployments on
   * the same rules produce the same value. It is NOT a signed policy version; ORCS §4.6 wants
   * policies signed, versioned and effective-dated, which is finding G-13 and not built. When
   * that lands, this becomes a lookup rather than a hash.
   */
  private policyVersionFor(cfg: CountryConfig): string {
    const material = JSON.stringify({
      residency: cfg.residency,
      assuranceOnSuccess: cfg.foundational.assuranceOnSuccess,
    });
    return `sha256:${createHash('sha256').update(material).digest('hex').slice(0, 16)}`;
  }

  /**
   * Move a residency relationship to another state (ORCS §6.2).
   *
   * This is how a jurisdiction records that somebody left, which revoking a credential has
   * never been able to say. The two acts stay separate: this states something about a
   * person's relationship to the jurisdiction, `revoke()` states something about a key. A
   * caller ending a residency will usually want both, and doing both is the caller's decision
   * rather than a side effect hidden in here -- collapsing them is exactly the conflation
   * ADR-0007 exists to undo.
   *
   * Returns a reason string on refusal rather than throwing, matching `issue()`.
   */
  async transitionRelationship(
    residentId: string,
    req: TransitionRequest,
  ): Promise<
    | { ok: true; record: ResidentRecord; from: RelationshipStatus; to: RelationshipStatus }
    | { ok: false; reason: string }
  > {
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record) return { ok: false, reason: 'UNKNOWN_RESIDENT' };

    const current = relationshipOf(record);
    const outcome = applyTransition(current, req);
    if (!outcome.ok) return outcome;

    const updated: ResidentRecord = { ...record, relationship: outcome.attributes };
    await this.store.save(updated);
    return { ok: true, record: updated, from: current.status, to: outcome.attributes.status };
  }

  /** The relationship attributes for a resident, with the pre-lifecycle backfill applied. */
  async relationshipFor(residentId: string): Promise<RelationshipAttributes | null> {
    const record = await this.store.findByResidentId(asResidentId(residentId));
    return record ? relationshipOf(record) : null;
  }

  /** Revoke a residency credential by flipping its status-list bit. */
  async revoke(cfg: CountryConfig, residentId: string): Promise<boolean> {
    const out = await this.transitionCredential(cfg, residentId, {
      to: 'REVOKED',
      // ORCS §10 requires all four. The legacy two-argument call has none of them, so it is
      // served by the deployment's declared defaults rather than by silently writing blanks:
      // a revocation with no recorded authority is precisely what this change exists to stop.
      reason: cfg.credential.defaultRevocationReason ?? 'Revoked by the issuing authority',
      authority: cfg.credential.issuerName,
      appealPath: cfg.credential.appealPath ?? APPEAL_PATH_UNDECLARED,
    });
    return out.ok;
  }

  /**
   * Confirm a provisionally-issued residency against the live foundational authority.
   *
   * A provisional record is one issued when the live authority could not be consulted --
   * typically verified against an imported register extract at a desk with no connectivity.
   * It is a promise to check later. Until this exists, "later" never arrives: the flag is
   * written at issuance, read when assembling claims, and nothing in the system can ever
   * clear it, so a record entered offline in a rural LGA stays provisional permanently.
   *
   * The identifiers are supplied again by the caller rather than replayed from storage,
   * because the raw national id is deliberately never stored -- only the tokenized
   * `subjectRef`. That constraint turns out to make this stronger, not weaker: the live
   * lookup derives a subjectRef under the same provider code and pepper, so comparing it to
   * the stored one proves the live authority agrees this is the SAME person. A provisional
   * record created against a stale extract for someone who has since been merged, corrected,
   * or was keyed in wrongly does not silently pass.
   *
   * Note on the outstanding credential: clearing the flag here does not reissue what the
   * holder already carries, which still asserts `provisional`. That is deliberate and safe
   * in the conservative direction -- the credential understates their standing rather than
   * overstating it -- but a deployment that wants the assertion to match must reissue.
   */
  async reconcile(
    cfg: CountryConfig,
    residentId: string,
    identifiers: Record<string, string>,
  ): Promise<ReconcileResult> {
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record || record.erasedAt) return { status: 'unknown' };
    // Idempotent: re-running a sweep, or two operators confirming at once, must not fail.
    if (!record.provisional) return { status: 'already-confirmed', record };

    const result = await this.getProvider(cfg).verify({
      countryCode: cfg.countryCode,
      identifiers,
      // No `offline` context: reaching the live authority is the entire point of this call.
    });

    if (!result.verified || !result.identity) {
      // The record stays provisional. A gateway that is down must not be read as a
      // negative verdict on the citizen -- it is an absence of one.
      return { status: 'unconfirmed', reason: result.reason ?? 'FOUNDATIONAL_REJECTED' };
    }

    if (result.identity.subjectRef !== record.subjectRef) {
      // Verified, but as somebody else. Left provisional and reported rather than corrected
      // here: reassigning a residency to a different person is an identity-link decision,
      // not a reconciliation one.
      return { status: 'mismatch', reason: 'SUBJECT_MISMATCH', record };
    }

    const required = cfg.residency.minAssurance;
    if (ASSURANCE_RANK[result.assuranceLevel] < ASSURANCE_RANK[required]) {
      return { status: 'unconfirmed', reason: `ASSURANCE_TOO_LOW_${result.assuranceLevel}` };
    }

    const confirmed = await this.store.save({
      ...record,
      provisional: false,
      assuranceLevel: result.assuranceLevel,
    });
    return { status: 'confirmed', record: confirmed };
  }

  /**
   * Revoke provisional records that were never confirmed within the policy window.
   *
   * The counterpart to `reconcile`, and the half that does not depend on anyone remembering.
   * A provisional credential is issued on trust that the live authority will later agree; if
   * nobody ever asks, that trust never expires on its own, and the register accumulates
   * credentials asserting a residency no authority has confirmed. Bounding it is what keeps
   * "provisional" meaningfully different from "verified".
   *
   * Revocation rather than deletion: the person may well be a genuine resident whose
   * reconciliation simply never happened, so the record and its status index survive and
   * they can re-enrol. What stops is the outstanding credential.
   */
  async expireProvisional(
    cfg: CountryConfig,
    opts: { maxAgeDays?: number; now?: Date; limit?: number } = {},
  ): Promise<{ checked: number; expired: string[] }> {
    const maxAgeDays = opts.maxAgeDays ?? cfg.residency.provisionalMaxAgeDays;
    // No policy declared means no expiry. Inventing a default here would silently revoke
    // credentials in a deployment that never asked for it.
    if (!maxAgeDays) return { checked: 0, expired: [] };

    const now = opts.now ?? new Date();
    const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString();
    const { items } = await this.store.list({
      countryCode: cfg.countryCode,
      provisional: true,
      limit: opts.limit ?? 500,
    });

    const expired: string[] = [];
    for (const record of items) {
      if (record.erasedAt || record.createdAt >= cutoff) continue;
      const out = await this.transitionCredential(cfg, record.residentId, {
        to: 'REVOKED',
        reason: `Provisional issuance not confirmed against the foundational authority within ${maxAgeDays} days`,
        authority: cfg.credential.issuerName,
        appealPath: cfg.credential.appealPath ?? APPEAL_PATH_UNDECLARED,
      });
      if (out.ok) expired.push(record.residentId);
    }
    return { checked: items.length, expired };
  }

  /**
   * Add residence evidence to somebody already enrolled (ADR-0021 s.6).
   *
   * A person enrolled at the level their evidence reached has no other way to raise it: a
   * repeat enrolment returns the record they already have. Here an officer attests more, the
   * evidence is evaluated under the jurisdiction's policy TOGETHER WITH what the record
   * already holds, and one of two things happens.
   *
   * Where the level rises, the record takes the new residence, the relationship records the
   * change with the officer as its decider, and a new credential is issued under a fresh
   * status index. The credential it replaces is marked `REPLACED`, pointing at its successor,
   * its own bit is set, and it is kept on the record's history.
   *
   * Where it does not, nothing changes. No credential, no refusal: the person was not
   * refused anything, they hold exactly what they held. The caller audits the attempt.
   *
   * What this does not do: it does not re-decide who the person is, move them to another
   * unit, change their address or how they reside, or lower a level. And it asks no address
   * authority: that needs the person's identifier, which the register does not hold and this
   * route does not take.
   */
  async addResidenceEvidence(
    cfg: CountryConfig,
    residentId: string,
    req: AddResidenceEvidenceRequest,
  ): Promise<AddResidenceEvidenceResult> {
    if (!cfg.enrolment.addEvidence.enabled) return { status: 'refused', reason: 'ADDING_EVIDENCE_NOT_ENABLED' };
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record || record.erasedAt || record.countryCode !== cfg.countryCode) return { status: 'unknown' };

    const relationship = relationshipOf(record);
    if (relationship.status !== 'ACTIVE') return { status: 'refused', reason: 'RELATIONSHIP_NOT_ACTIVE' };
    // A disputed link restricts high-risk use pending review, and issuing a credential is
    // the highest-risk use there is: the same rule `issue()` applies.
    if ((await this.restrictions(record.residentId)).restricted) {
      return { status: 'refused', reason: 'IDENTITY_LINK_DISPUTED' };
    }
    const replacedCredentialId = record.credentialId;
    if (!replacedCredentialId) return { status: 'refused', reason: 'RECORD_HAS_NO_CREDENTIAL' };
    // An earlier replacement that was interrupted before it published is finished here.
    await this.revokeSuperseded(cfg, record);
    const revocationList = await this.store.loadStatusList(cfg.countryCode, 'revocation');
    const current =
      record.credentialStatus ??
      backfilledCredentialStatus(revocationList.isRevoked(record.statusListIndex), record.createdAt);
    // A suspended credential is under adjudication and a revoked one was revoked for a
    // reason. Replacing either would hand back, at a higher level, what somebody took away.
    if (current.status !== 'ACTIVE' && current.status !== 'ISSUED') {
      return { status: 'refused', reason: `CREDENTIAL_${current.status}` };
    }

    // The officer's evidence, filtered exactly as a desk's is at enrolment: an answer only an
    // outside authority can give is discarded, and so is the field that would claim one.
    const added: ResidenceEvidence[] = [];
    for (const ev of (req.residenceEvidence ?? []).slice(0, MAX_ADDED_EVIDENCE)) {
      if (!ev || !(ev.method in DEFAULT_METHOD_CEILING) || AUTHORITY_ONLY_METHODS.includes(ev.method)) continue;
      const { source: _suppliedSource, ...supplied } = ev;
      added.push({
        ...supplied,
        adminUnit: ev.adminUnit ?? reconcileUnit(cfg.subnationalUnits, ev.reportedUnit, cfg.countryCode),
      });
    }
    if (added.length === 0) return { status: 'refused', reason: 'NO_RESIDENCE_EVIDENCE' };

    // What the record already holds, as the evidence it was. Evaluated again today, so it is
    // subject to the recency rule like anything else; the comparison below is against the
    // level the record states, so re-reading old evidence can never lower anybody.
    const held = record.residence;
    const onRecord: ResidenceEvidence = { method: held.method };
    if (held.unit) onRecord.adminUnit = held.unit;
    if (held.asOf) onRecord.asOf = held.asOf;
    if (held.since) onRecord.since = held.since;
    if (held.attesterType) onRecord.attesterType = held.attesterType;
    if (held.address) onRecord.address = held.address;
    if (held.source) onRecord.source = held.source;
    if (held.ref) onRecord.ref = held.ref;

    const policy = this.residencePolicyFor(cfg);
    const evaluated = evaluateResidence(
      policy,
      [onRecord, ...added],
      record.subnationalUnit,
      new Date().toISOString(),
      held.address,
      {
        since: held.since ?? req.residenceSince,
        intentToReside: held.intentDeclared,
        mode: held.mode,
      },
    );
    const from = held.assuranceLevel;
    const rises =
      (!policy.required || evaluated.satisfied) &&
      RESIDENCE_LEVEL_RANK[evaluated.level] > RESIDENCE_LEVEL_RANK[from];
    if (!rises) {
      return {
        status: 'unchanged',
        level: from,
        evaluated: evaluated.level,
        ...(evaluated.reason ? { reason: evaluated.reason } : {}),
      };
    }

    // The record as it will stand, then the credential that says so.
    const decidedBy = req.decidedBy ?? 'enrolment';
    const residence = this.residenceClaimOf(evaluated);
    const draft: ResidentRecord = {
      ...record,
      residence,
      relationship: {
        ...relationship,
        policyVersion: this.policyVersionFor(cfg),
        evidenceRefs: [...relationship.evidenceRefs, `residence:${evaluated.method}:${evaluated.level}`],
        // An officer attested this and decided it. Whatever the enrolment was -- including
        // one nobody attended -- the level the record now states is a person's decision.
        decidedBy,
        submittedBy: decidedBy,
        decidedAt: new Date().toISOString(),
      },
    };
    // A FRESH index, never the old one: the replaced credential keeps its own bit, set, so
    // it stays dead however many copies of it exist.
    const statusListIndex = await this.store.nextStatusIndex(cfg.countryCode);
    const issued = await this.issuer.issue(
      this.claimsForRecord(cfg, draft, req.holderId ?? `urn:resident:${record.residentId}`),
      this.issueOptionsFor(cfg, statusListIndex),
    );

    const replaced = applyCredentialTransition(current, {
      to: 'REPLACED',
      reason: `Residence evidence added: ${from} to ${evaluated.level}`,
      authority: decidedBy,
      appealPath: cfg.credential.appealPath ?? APPEAL_PATH_UNDECLARED,
      supersededBy: issued.credentialId,
      at: issued.issuedAt,
    });
    if (!replaced.ok) {
      await this.setRevoked(cfg, statusListIndex);
      return { status: 'refused', reason: replaced.reason };
    }
    const updated: ResidentRecord = {
      ...draft,
      credentialId: issued.credentialId,
      statusListIndex,
      // Stated, never left unset: the columns behind it still hold the replaced credential's.
      credentialStatus:
        cfg.credential.activateOn === 'first_delivery'
          ? { status: 'ISSUED', at: issued.issuedAt }
          : newCredentialStatus(issued.issuedAt),
      previousCredentials: [
        ...(record.previousCredentials ?? []),
        { credentialId: replacedCredentialId, statusListIndex: record.statusListIndex, status: replaced.record },
      ],
    };
    const saved = await this.store.saveIfCredential(updated, replacedCredentialId);
    if (!saved) {
      // Another officer replaced the same credential while this ran, and theirs stands. The
      // credential minted here is named by no record, so its bit is set before anyone holds it.
      await this.setRevoked(cfg, statusListIndex);
      return { status: 'refused', reason: 'CREDENTIAL_CHANGED_CONCURRENTLY' };
    }
    // Persist, THEN publish: the reverse of every other credential transition, on purpose.
    // The write above is what decides which of two officers' replacements stands, so nothing
    // may be published before it: the one that lost would otherwise have set the bit of a
    // credential it did not replace. And the two failures are not alike here. A process that
    // dies between these two steps leaves the old credential verifying, at the LOWER level,
    // for a person entitled to the higher one, and `revokeSuperseded` sets the bit the next
    // time anything touches this record's credential. Publishing first and dying would leave
    // the person holding a dead credential beside a record that still names it.
    await this.revokeSuperseded(cfg, saved);
    return {
      status: 'upgraded',
      residentId: saved.residentId,
      from,
      to: evaluated.level,
      method: evaluated.method,
      credentialJwt: issued.jwt,
      replacedCredentialId,
      record: saved,
    };
  }

  /**
   * Make sure every credential a record has moved on from has its bit set, and its
   * suspension bit clear. Idempotent, and cheap when there is nothing to do. Called when a
   * credential is replaced, and again whenever this record's credential is next acted on, so
   * a replacement interrupted before it published is completed and never silently forgotten.
   */
  private async revokeSuperseded(cfg: CountryConfig, record: ResidentRecord): Promise<void> {
    const previous = record.previousCredentials ?? [];
    if (previous.length === 0) return;
    const revocation = await this.store.loadStatusList(cfg.countryCode, 'revocation');
    const unset = previous.filter((p) => !revocation.isRevoked(p.statusListIndex));
    if (unset.length > 0) {
      for (const p of unset) revocation.set(p.statusListIndex, true);
      await this.store.saveStatusList(cfg.countryCode, revocation, 'revocation');
    }
    const suspension = await this.store.loadStatusList(cfg.countryCode, 'suspension');
    const suspended = previous.filter((p) => suspension.isRevoked(p.statusListIndex));
    if (suspended.length > 0) {
      for (const p of suspended) suspension.set(p.statusListIndex, false);
      await this.store.saveStatusList(cfg.countryCode, suspension, 'suspension');
    }
  }

  /** Set one index's revocation bit. For a credential that was minted and must not stand. */
  private async setRevoked(cfg: CountryConfig, statusListIndex: number): Promise<void> {
    const list = await this.store.loadStatusList(cfg.countryCode, 'revocation');
    list.set(statusListIndex, true);
    await this.store.saveStatusList(cfg.countryCode, list, 'revocation');
  }

  /**
   * Move a credential through its ORCS §10 lifecycle, recording what §10 requires and
   * publishing the status bits that make the decision visible to a verifier.
   *
   * The record and the bitstring are updated together, from one place. Splitting them is how
   * a register ends up believing a credential is suspended while every verifier still accepts
   * it -- the state that is worse than either being true on its own.
   */
  async transitionCredential(
    cfg: CountryConfig,
    residentId: string,
    req: CredentialTransitionRequest,
  ): Promise<
    | { ok: true; record: ResidentRecord; from: CredentialStatus; to: CredentialStatus }
    | { ok: false; reason: string }
  > {
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record) return { ok: false, reason: 'UNKNOWN_RESIDENT' };

    // Whatever is being decided about the current credential, the ones before it are dead.
    await this.revokeSuperseded(cfg, record);
    const revocationList = await this.store.loadStatusList(cfg.countryCode, 'revocation');
    const current =
      record.credentialStatus ??
      backfilledCredentialStatus(revocationList.isRevoked(record.statusListIndex), record.createdAt);

    const outcome = applyCredentialTransition(current, req);
    if (!outcome.ok) return outcome;

    // Publish first, then persist. A verifier reading a stale bit is a security problem; a
    // record that says REVOKED while the bit is already set is merely out of date.
    for (const change of outcome.publish) {
      const list = await this.store.loadStatusList(cfg.countryCode, change.purpose);
      list.set(record.statusListIndex, change.set);
      await this.store.saveStatusList(cfg.countryCode, list, change.purpose);
    }

    const updated: ResidentRecord = { ...record, credentialStatus: outcome.record };
    await this.store.save(updated);
    return { ok: true, record: updated, from: current.status, to: outcome.record.status };
  }

  /**
   * Record that a credential was handed over, collected, dispatched or failed to arrive.
   *
   * Appends an event and, where the jurisdiction activates on first delivery and the
   * credential is still ISSUED, moves it to ACTIVE through the ordinary transition -- so the
   * status-list bits and the status record are published the same way as for any other
   * change, and the record says the delivery was what activated it. Without a delivery store
   * this is a no-op that reports so, rather than pretending to have recorded anything.
   */
  async recordDelivery(
    cfg: CountryConfig,
    residentId: string,
    input: {
      channel: DeliveryChannel;
      status: DeliveryStatus;
      by?: string;
      credentialId?: string;
      failureReason?: string;
      evidenceRef?: string;
      at?: string;
    },
  ): Promise<
    | { ok: true; event: CredentialDeliveryEvent; activated: boolean; credentialStatus: CredentialStatusRecord | null }
    | { ok: false; reason: string }
  > {
    if (!this.deliveries) return { ok: false, reason: 'DELIVERY_STORE_NOT_CONFIGURED' };
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record) return { ok: false, reason: 'UNKNOWN_RESIDENT' };
    if (input.status === 'failed' && !input.failureReason?.trim()) {
      return { ok: false, reason: 'FAILURE_REASON_REQUIRED_FOR_FAILED' };
    }
    const event: CredentialDeliveryEvent = {
      id: crypto.randomUUID(),
      residentId: record.residentId,
      countryCode: record.countryCode,
      channel: input.channel,
      status: input.status,
      at: input.at ?? new Date().toISOString(),
    };
    const credentialId = input.credentialId ?? record.credentialId;
    if (credentialId) event.credentialId = credentialId;
    if (input.by?.trim()) event.by = input.by.trim();
    if (input.failureReason?.trim()) event.failureReason = input.failureReason.trim();
    if (input.evidenceRef?.trim()) event.evidenceRef = input.evidenceRef.trim();
    await this.deliveries.append(event);

    let activated = false;
    let credentialStatus = await this.credentialStatusFor(cfg, residentId);
    if (
      cfg.credential.activateOn === 'first_delivery' &&
      isDeliveredStatus(input.status) &&
      credentialStatus?.status === 'ISSUED'
    ) {
      const moved = await this.transitionCredential(cfg, residentId, {
        to: 'ACTIVE',
        reason: `DELIVERED_${input.channel}`,
        authority: event.by ?? `delivery:${input.channel}`,
      });
      if (moved.ok) {
        activated = true;
        credentialStatus = moved.record.credentialStatus ?? credentialStatus;
      }
    }
    return { ok: true, event, activated, credentialStatus };
  }

  /** Every delivery event recorded for a resident, oldest first. Empty without a store. */
  async deliveriesFor(residentId: string): Promise<CredentialDeliveryEvent[]> {
    if (!this.deliveries) return [];
    return this.deliveries.listByResident(residentId);
  }

  /** The credential's ORCS §10 status, with the pre-lifecycle reading applied. */
  async credentialStatusFor(
    cfg: CountryConfig,
    residentId: string,
  ): Promise<CredentialStatusRecord | null> {
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record) return null;
    if (record.credentialStatus) return record.credentialStatus;
    const list = await this.store.loadStatusList(cfg.countryCode, 'revocation');
    return backfilledCredentialStatus(list.isRevoked(record.statusListIndex), record.createdAt);
  }

  // ---- identity links (ORCS §11) ----------------------------------------------------------

  /**
   * The record an identifier currently belongs to: through the link registry when it has an
   * answer, otherwise by the register's own `subjectRef`, which is how every row written
   * before the registry existed is found.
   */
  private async findPersonFor(subjectRef: string): Promise<ResidentRecord | null> {
    const linked = await this.identityLinks?.resolvePerson(subjectRef);
    if (linked) {
      const record = await this.store.findByResidentId(asResidentId(linked));
      if (record) return record;
    }
    return this.store.findBySubjectRef(subjectRef);
  }

  /** Whether ORCS §11 restricts high-risk use for this person. Never restricted without a registry. */
  async restrictions(residentId: string): Promise<{ restricted: boolean; disputedLinkIds: string[] }> {
    if (!this.identityLinks) return { restricted: false, disputedLinkIds: [] };
    return this.identityLinks.restrictions(residentId);
  }

  /**
   * Make sure a record written before the registry existed has its foundational link, so
   * every operation below has something to act on. Idempotent; a record whose identifier has
   * been unlinked (its `subjectRef` is a tombstone) gets nothing, which is correct.
   */
  private async ensureFoundationalLink(record: ResidentRecord): Promise<void> {
    if (!this.identityLinks || record.erasedAt || isDetachedSubjectRef(record.subjectRef)) return;
    const current = await this.identityLinks.resolvePerson(record.subjectRef);
    if (current) return;
    await this.identityLinks.link({
      personRef: record.residentId,
      identifierType: namespaceOf(record.subjectRef),
      identifierRef: record.subjectRef,
      foundational: true,
      by: 'migration:pre-registry-record',
      evidenceRefs: [`foundational:${record.providerCode}`],
      at: record.createdAt,
    });
  }

  private requireLinks(): IdentityLinkRegistry {
    if (!this.identityLinks) throw new Error('identity link registry not configured');
    return this.identityLinks;
  }

  /**
   * A person's identity links, current and closed, with the pre-registry backfill applied
   * so the foundational link is always present for a record that still has its identifier.
   */
  async identityLinksFor(residentId: string): Promise<IdentityLink[] | null> {
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record) return null;
    await this.ensureFoundationalLink(record);
    return this.requireLinks().linksFor(residentId);
  }

  /** LINK an identifier (already tokenized) to a person. */
  async linkIdentity(
    residentId: string,
    req: { identifierType: string; identifierRef: string; by: string; evidenceRefs: string[]; reason?: string },
  ): Promise<LinkOutcome<{ link: IdentityLink; created: boolean }>> {
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record) return { ok: false, reason: 'UNKNOWN_RESIDENT' };
    await this.ensureFoundationalLink(record);
    return this.requireLinks().link({ personRef: residentId, ...req });
  }

  async disputeIdentityLink(
    linkId: string,
    req: { by: string; reason: string },
  ): Promise<LinkOutcome<{ link: IdentityLink }>> {
    return this.requireLinks().dispute(linkId, req);
  }

  async resolveIdentityLinkDispute(
    linkId: string,
    req: { by: string; resolution: string },
  ): Promise<LinkOutcome<{ link: IdentityLink }>> {
    return this.requireLinks().resolveDispute(linkId, req);
  }

  /**
   * UNLINK. For the foundational identifier this is ORCS §7's remedy for a relationship built
   * on an identity-link error, and the order there is the order here: suspend the
   * relationship, then unlink. The record's `subjectRef` becomes a tombstone so the register
   * stops matching an identity it has disowned; the reference itself lives on in the closed
   * link, so nothing is lost and RELINK can restore it after adjudication.
   */
  async unlinkIdentity(
    residentId: string,
    linkId: string,
    req: { by: string; reason: string },
  ): Promise<LinkOutcome<{ link: IdentityLink; suspended: boolean }>> {
    const links = this.requireLinks();
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record) return { ok: false, reason: 'UNKNOWN_RESIDENT' };
    await this.ensureFoundationalLink(record);
    const link = await links.find(linkId);
    if (!link || link.personRef !== residentId) return { ok: false, reason: 'LINK_NOT_FOR_PERSON' };

    let suspended = false;
    if (link.foundational && link.identifierRef === record.subjectRef && link.status !== 'UNLINKED') {
      // A new object, not an edit in place: the in-memory store hands out its own instance,
      // and rekeying it by mutation would leave it findable under the old reference.
      let updated: ResidentRecord = { ...record, subjectRef: detachedSubjectRef(link.id) };
      const current = relationshipOf(record);
      if (current.status === 'ACTIVE') {
        const t = applyTransition(current, { to: 'SUSPENDED', by: req.by, reason: `IDENTITY_LINK_UNLINKED: ${req.reason}` });
        if (!t.ok) return t;
        updated = { ...updated, relationship: t.attributes };
        suspended = true;
      }
      await this.store.save(updated);
    }
    const out = await links.unlink(linkId, req);
    if (!out.ok) return out;
    return { ok: true, link: out.link, suspended };
  }

  /**
   * RELINK to another person. When the identifier is foundational and the target record
   * had it unlinked earlier (its `subjectRef` is a tombstone), the reference is restored to
   * the record, provided no other record now holds it.
   */
  async relinkIdentity(
    linkId: string,
    req: { toResidentId: string; by: string; reason: string; evidenceRefs: string[] },
  ): Promise<LinkOutcome<{ from: IdentityLink; to: IdentityLink }>> {
    const links = this.requireLinks();
    const target = await this.store.findByResidentId(asResidentId(req.toResidentId));
    if (!target) return { ok: false, reason: 'UNKNOWN_RESIDENT' };
    await this.ensureFoundationalLink(target);
    const out = await links.relink(linkId, { toPersonRef: req.toResidentId, by: req.by, reason: req.reason, evidenceRefs: req.evidenceRefs });
    if (!out.ok) return out;
    if (out.to.foundational && isDetachedSubjectRef(target.subjectRef)) {
      const holder = await this.store.findBySubjectRef(out.to.identifierRef);
      if (!holder) await this.store.save({ ...target, subjectRef: out.to.identifierRef });
    }
    return out;
  }

  /**
   * MERGE a duplicate record into the survivor (ORCS §11), under governed review.
   *
   * The registry moves the identifiers; this method settles what the duplicate row was
   * claiming. Its relationship is ENDED with a reason naming the survivor, so the register
   * says the person's standing continues elsewhere rather than that it stopped; its
   * credential is REPLACED by the survivor's, so what the person holds from the duplicate
   * verifies as superseded rather than as a second valid credential for one person. The row
   * itself stays: SPLIT needs it, and so does anyone asking what happened.
   */
  async mergeResidents(
    cfg: CountryConfig,
    req: { survivorId: string; duplicateId: string; by: string; reason: string },
  ): Promise<LinkOutcome<{ merge: MergeRecord }>> {
    const links = this.requireLinks();
    const survivor = await this.store.findByResidentId(asResidentId(req.survivorId));
    if (!survivor) return { ok: false, reason: 'UNKNOWN_SURVIVOR' };
    const duplicate = await this.store.findByResidentId(asResidentId(req.duplicateId));
    if (!duplicate) return { ok: false, reason: 'UNKNOWN_DUPLICATE' };
    await this.ensureFoundationalLink(survivor);
    await this.ensureFoundationalLink(duplicate);

    const merged = await links.merge({ survivorRef: req.survivorId, duplicateRef: req.duplicateId, by: req.by, reason: req.reason });
    if (!merged.ok) return merged;

    const rel = relationshipOf(duplicate);
    if (!isTerminal(rel.status)) {
      const ended = await this.transitionRelationship(req.duplicateId, {
        to: 'ENDED',
        by: req.by,
        reason: `MERGED_INTO_${req.survivorId}: ${req.reason}`,
      });
      if (!ended.ok) return ended;
    }
    const credential = await this.credentialStatusFor(cfg, req.duplicateId);
    if (credential && !isTerminalCredentialStatus(credential.status) && survivor.credentialId) {
      const replaced = await this.transitionCredential(cfg, req.duplicateId, {
        to: 'REPLACED',
        authority: req.by,
        reason: `MERGED_INTO_${req.survivorId}: ${req.reason}`,
        supersededBy: survivor.credentialId,
      });
      if (!replaced.ok) return replaced;
    }
    return merged;
  }

  /**
   * SPLIT a merge: the identifiers go back to the duplicate. Its relationship stays ENDED --
   * a terminal state is terminal, and the state machine is right not to resurrect one -- so
   * the restored person is re-evaluated by enrolling again, which finds their row and opens
   * a fresh relationship on it. That is ORCS §7's "re-evaluate", done as a decision rather
   * than as a side effect of reversing a different one.
   */
  async splitMerge(mergeId: string, req: { by: string; reason: string }): Promise<LinkOutcome<{ merge: MergeRecord }>> {
    return this.requireLinks().split(mergeId, req);
  }

  /**
   * Erase a resident's personal data (DPG indicator 7, ORCS §14).
   *
   * Revocation happens FIRST and the order is load-bearing. Erasing the record before
   * revoking would leave a credential in the citizen's wallet that still verifies, against a
   * register that no longer knows who it belongs to -- a credential nobody can revoke because
   * nobody can identify it. Revoke, then erase, and the outstanding credential is dead before
   * its subject becomes unidentifiable.
   *
   * Idempotent: erasing an already-erased resident is a no-op that reports success, so a
   * retried request or a re-run sweep cannot fail halfway and leave a caller unsure.
   */
  async erase(
    cfg: CountryConfig,
    residentId: string,
    at: Date = new Date(),
  ): Promise<{ status: 'erased' | 'already-erased' | 'unknown'; record?: ResidentRecord }> {
    const record = await this.store.findByResidentId(asResidentId(residentId));
    if (!record) return { status: 'unknown' };
    if (record.erasedAt) return { status: 'already-erased', record };

    await this.revoke(cfg, residentId);
    const erased = await this.store.erase(asResidentId(residentId), erasureTombstone(), at);
    // What the counter captured beside the record goes with it: a photograph and a ward are
    // as identifying as the name that has just been destroyed (ADR-0005).
    await this.capture.store?.remove(residentId);
    return { status: 'erased', record: erased ?? undefined };
  }

  /**
   * Find every residency record past its retention period.
   *
   * Selection only — nothing is destroyed here. The caller decides whether to act, which is
   * what makes a dry run possible: an operator can see exactly which records a sweep would
   * erase before any of them are gone, and a bulk irreversible operation should never be
   * something you discover the scope of afterwards.
   */
  async selectDueForRetention(
    cfg: CountryConfig,
    now: Date = new Date(),
  ): Promise<RetentionSelection<ResidentRecord>> {
    const policy: RetentionPolicy = {
      residencyDays: cfg.residency.retention.residencyDays,
      legalHold: cfg.residency.retention.legalHold,
    };
    // Cheap exits before paging the register: a held or unset policy selects nothing, and
    // reading every row to discover that would be wasteful on a large deployment.
    if (policy.legalHold) return { due: [], skipped: 'legal-hold' };
    if (policy.residencyDays === null) return { due: [], skipped: 'no-policy' };

    const all: ResidentRecord[] = [];
    let offset = 0;
    for (;;) {
      const page = await this.store.list({ countryCode: cfg.countryCode, limit: 500, offset });
      all.push(...page.items);
      offset += page.items.length;
      if (page.items.length === 0 || offset >= page.total) break;
    }
    return selectResidencyDue(all, policy, now);
  }
}

/** The namespace a tokenized reference lives in: `nin:...` -> `nin` (see tokenizeSubject). */
function namespaceOf(subjectRef: string): string {
  const i = subjectRef.indexOf(':');
  return i > 0 ? subjectRef.slice(0, i) : 'unknown';
}

/**
 * The `subjectRef` a record carries once its foundational identifier has been unlinked.
 * Unique per link, matches no foundational lookup, and names the link that holds the real
 * reference, so nothing about the person is lost -- only the register's belief that this
 * row is them.
 */
function detachedSubjectRef(linkId: string): string {
  return `unlinked:${linkId}`;
}
function isDetachedSubjectRef(subjectRef: string): boolean {
  return subjectRef.startsWith('unlinked:');
}
