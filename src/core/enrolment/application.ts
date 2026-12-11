// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CountryConfig } from '../config/country-config';
import { ApplicantBinding } from '../proofing/binding';
import { ResidenceAddress } from '../proofing/address';
import { AddressCheckInput, AddressVerdictKind, LocationSample } from '../proofing/address-authority';
import { ResidenceEvidence, ResidenceMode } from '../proofing/residence';
import { generateTranscribableReference } from '../residency/refusal';
import {
  AddressCheckRecord,
  StartedAddressCheck,
  IssueResidencyResult,
  ResidencyService,
  validateSubnationalUnit,
} from '../residency/residency-service';
import {
  checkIdentifierBundle,
  declaredIdentifierKeys,
  identifierClaimHash,
} from './identifier-claims';

/**
 * A resident applies; an officer decides (ADR-0021).
 *
 * ## What an application is
 *
 * A record of what somebody ASKED for, kept apart from the register of what the jurisdiction
 * DECIDED. It holds the applicant's claims -- the unit, when residence began, the address
 * where one is claimed -- and it holds the identifier only as a keyed hash. Nothing in it
 * came from the identity source, because the identity source is not asked anything until an
 * officer is with the applicant.
 *
 * That last point is the design. The submission route is anonymous. A lookup behind it would
 * let anybody test whether an identifier exists, at the jurisdiction's cost per call, and
 * would leave this deployment holding attributes of people who have proved nothing.
 *
 * ## What it is not
 *
 * A second way to decide. Approval runs `ResidencyService.issue()` exactly as a desk
 * enrolment does: the officer's binding, the officer's attestation of residence, the officer
 * as the decider. The application contributes the claims a desk operator would otherwise
 * have typed, and a queue.
 *
 * ## States (ORCS section 6.2, the part before a decision)
 *
 *   SUBMITTED -> UNDER_REVIEW -> APPROVED | REJECTED
 *             -> EVIDENCE_PENDING -> UNDER_REVIEW
 *             -> WITHDRAWN | EXPIRED
 *
 * `DRAFT` is not stored: an application nobody submitted is not the register's business.
 * A decided application is never deleted. It is the record that the person applied.
 */

export type ApplicationStatus =
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'EVIDENCE_PENDING'
  | 'APPROVED'
  | 'REJECTED'
  | 'WITHDRAWN'
  | 'EXPIRED';

/** States an officer or the applicant can still act on. */
export const OPEN_APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'EVIDENCE_PENDING',
];

const TRANSITIONS: Record<ApplicationStatus, ApplicationStatus[]> = {
  SUBMITTED: ['UNDER_REVIEW', 'EVIDENCE_PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'EXPIRED'],
  UNDER_REVIEW: ['EVIDENCE_PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'EXPIRED'],
  EVIDENCE_PENDING: ['UNDER_REVIEW', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'EXPIRED'],
  APPROVED: [],
  REJECTED: [],
  WITHDRAWN: [],
  EXPIRED: [],
};

export function canTransitionApplication(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isOpenApplication(status: ApplicationStatus): boolean {
  return OPEN_APPLICATION_STATUSES.includes(status);
}

/** One step in an application's life: who moved it, when, and what they said. */
export interface ApplicationEvent {
  status: ApplicationStatus;
  /** `applicant`, an operator actor, or `system` for expiry. */
  by: string;
  at: string;
  note?: string;
}

export interface EnrolmentApplication {
  id: string;
  /**
   * SHA-256 of the reference the applicant holds. The reference is how the applicant reads
   * their status and how an officer finds the application when they meet, so the store keeps
   * only what cannot be replayed from a copy of it.
   */
  referenceHash: string;
  /** Keyed hash of the identifier the application is for. Never the identifier. */
  identifierHash: string;
  countryCode: string;
  subnationalUnit: string;
  status: ApplicationStatus;
  /** What the applicant declared. Claims, not evidence: the officer supplies the evidence. */
  residenceSince?: string;
  intentToReside?: boolean;
  residenceMode?: ResidenceMode;
  address?: ResidenceAddress;
  /**
   * Where to tell the applicant what happened, as the contact directory is configured to
   * hold one: always a hash, and the number itself (encrypted) only where this deployment is
   * the one that has to send the message.
   */
  contactHash?: string;
  contactCiphertext?: string;
  submittedAt: string;
  updatedAt: string;
  expiresAt: string;
  /** Set on approval: the resident the application became. */
  residentId?: string;
  /** Set on rejection: the refusal record the applicant contests it with. */
  refusalReference?: string;
  /**
   * The address checks begun for this application and still to be asked about (ADR-0025).
   * Kept so an officer does not carry references between systems: on approval they are
   * supplied to the engine. Nothing an authority SAID is kept here, only that it was asked.
   */
  addressChecks?: ApplicationAddressCheck[];
  history: ApplicationEvent[];
}

/** One address check begun for an application. */
export interface ApplicationAddressCheck {
  /** The jurisdiction's `id` for the authority. */
  authorityId: string;
  /** The authority's name. */
  authority: string;
  kind: AddressVerdictKind;
  /** The authority's reference for the check: its handle for the applicant. */
  reference: string;
  startedAt: string;
}

export interface ApplicationListQuery {
  countryCode?: string;
  status?: ApplicationStatus;
  subnationalUnit?: string;
  limit?: number;
  offset?: number;
}

export interface ApplicationStore {
  create(application: EnrolmentApplication): Promise<void>;
  findById(id: string): Promise<EnrolmentApplication | null>;
  findByReferenceHash(referenceHash: string): Promise<EnrolmentApplication | null>;
  /** Oldest first: a queue is worked from the front. */
  list(query: ApplicationListQuery): Promise<{ items: EnrolmentApplication[]; total: number }>;
  /** Applications still awaiting a decision and not yet past their expiry. */
  countOpen(now: Date): Promise<number>;
  /**
   * Move an application, ONLY if it is still in one of `from`.
   *
   * Returns the updated application, or null when it was not in an allowed state -- which is
   * what a second officer deciding the same application finds. Implementations backed by a
   * database do this as one conditional update, never a read followed by a write: two
   * officers must not both decide.
   */
  transition(
    id: string,
    from: readonly ApplicationStatus[],
    patch: ApplicationTransition,
  ): Promise<EnrolmentApplication | null>;
  /**
   * Take an application for a decision that cannot be made in one statement.
   *
   * Approval runs an enrolment, which takes time and is not transactional with this store.
   * Without a claim, a second officer could start a second enrolment for the same person
   * while the first was still running, and whichever finished first would decide what the
   * application said about the other's result. So approval claims first: one conditional
   * update that succeeds only if the application is open and nobody else holds it. While it
   * is held, every other transition is refused. The claim lapses at `until`, so a process
   * that died mid-decision does not hold an application forever.
   */
  claim(
    id: string,
    from: readonly ApplicationStatus[],
    lock: { token: string; now: Date; until: Date },
  ): Promise<boolean>;
  /** Give a claim back without deciding. A no-op unless `token` still holds it. */
  release(id: string, token: string): Promise<void>;
  /** Mark every open application past its expiry as EXPIRED. Returns how many. */
  expire(now: Date): Promise<number>;
}

export interface ApplicationTransition {
  status: ApplicationStatus;
  event: ApplicationEvent;
  residentId?: string;
  refusalReference?: string;
  /** Address checks begun in this step, appended to those the application already holds. */
  addressChecks?: ApplicationAddressCheck[];
  /** The claim this transition completes. Without it, a held application cannot be moved. */
  lockToken?: string;
}

export class InMemoryApplicationStore implements ApplicationStore {
  private byId = new Map<string, EnrolmentApplication>();
  private locks = new Map<string, { token: string; until: number }>();

  /** Whether somebody other than `token` holds the application at `at`. */
  private heldByAnother(id: string, at: number, token?: string): boolean {
    const lock = this.locks.get(id);
    return !!lock && lock.until > at && lock.token !== token;
  }

  async create(application: EnrolmentApplication): Promise<void> {
    this.byId.set(application.id, clone(application));
  }
  async findById(id: string): Promise<EnrolmentApplication | null> {
    const found = this.byId.get(id);
    return found ? clone(found) : null;
  }
  async findByReferenceHash(referenceHash: string): Promise<EnrolmentApplication | null> {
    for (const a of this.byId.values()) if (a.referenceHash === referenceHash) return clone(a);
    return null;
  }
  async list(query: ApplicationListQuery): Promise<{ items: EnrolmentApplication[]; total: number }> {
    const all = [...this.byId.values()]
      .filter(
        (a) =>
          (!query.countryCode || a.countryCode === query.countryCode) &&
          (!query.status || a.status === query.status) &&
          (!query.subnationalUnit || a.subnationalUnit === query.subnationalUnit),
      )
      .sort((a, b) => (a.submittedAt < b.submittedAt ? -1 : a.submittedAt > b.submittedAt ? 1 : 0));
    const offset = query.offset ?? 0;
    return { items: all.slice(offset, offset + (query.limit ?? 50)).map(clone), total: all.length };
  }
  async countOpen(now: Date): Promise<number> {
    let n = 0;
    for (const a of this.byId.values()) {
      if (isOpenApplication(a.status) && Date.parse(a.expiresAt) > now.getTime()) n++;
    }
    return n;
  }
  async transition(
    id: string,
    from: readonly ApplicationStatus[],
    patch: ApplicationTransition,
  ): Promise<EnrolmentApplication | null> {
    const current = this.byId.get(id);
    if (!current || !from.includes(current.status)) return null;
    if (this.heldByAnother(id, Date.parse(patch.event.at), patch.lockToken)) return null;
    this.locks.delete(id);
    const next: EnrolmentApplication = {
      ...current,
      status: patch.status,
      updatedAt: patch.event.at,
      history: [...current.history, patch.event],
    };
    if (patch.residentId) next.residentId = patch.residentId;
    if (patch.refusalReference) next.refusalReference = patch.refusalReference;
    if (patch.addressChecks?.length) {
      next.addressChecks = [...(current.addressChecks ?? []), ...patch.addressChecks];
    }
    this.byId.set(id, next);
    return clone(next);
  }
  async claim(
    id: string,
    from: readonly ApplicationStatus[],
    lock: { token: string; now: Date; until: Date },
  ): Promise<boolean> {
    const current = this.byId.get(id);
    if (!current || !from.includes(current.status)) return false;
    if (this.heldByAnother(id, lock.now.getTime())) return false;
    this.locks.set(id, { token: lock.token, until: lock.until.getTime() });
    return true;
  }
  async release(id: string, token: string): Promise<void> {
    if (this.locks.get(id)?.token === token) this.locks.delete(id);
  }
  async expire(now: Date): Promise<number> {
    let n = 0;
    for (const a of [...this.byId.values()]) {
      if (isOpenApplication(a.status) && Date.parse(a.expiresAt) <= now.getTime()) {
        const moved = await this.transition(a.id, OPEN_APPLICATION_STATUSES, {
          status: 'EXPIRED',
          event: { status: 'EXPIRED', by: 'system', at: now.toISOString() },
        });
        if (moved) n++;
      }
    }
    return n;
  }
}

function clone(a: EnrolmentApplication): EnrolmentApplication {
  const copy: EnrolmentApplication = { ...a, address: a.address ? { ...a.address, lines: [...a.address.lines] } : undefined, history: a.history.map((e) => ({ ...e })) };
  if (a.addressChecks) copy.addressChecks = a.addressChecks.map((c) => ({ ...c }));
  return copy;
}

/** The per-identifier attempt count, shared with self-enrolment's store. */
export interface AttemptCounter {
  recordAttempt(identifierHash: string, at: Date): Promise<void>;
  countAttempts(identifierHash: string, since: Date): Promise<number>;
}

/** What an applicant may say. Claims only: there is no field for evidence or a binding. */
export interface SubmitApplicationRequest {
  subnationalUnit: string;
  /** The required, non-secret inputs the jurisdiction declared, and nothing else. */
  identifiers: Record<string, string>;
  residenceSince?: string;
  intentToReside?: boolean;
  residenceMode?: ResidenceMode;
  address?: ResidenceAddress;
  /** Already reduced to what the contact directory keeps. See `EnrolmentApplication`. */
  contact?: { hash: string; ciphertext?: string };
}

export type SubmitApplicationResult =
  | { status: 'submitted'; reference: string; expiresAt: string; application: EnrolmentApplication }
  /** The claim itself is malformed. Says nothing about any identifier. */
  | { status: 'invalid'; reason: string }
  | { status: 'throttled'; reason: 'IDENTIFIER_ATTEMPTS_EXCEEDED' | 'TOO_MANY_OPEN' };

/** What the officer brings: everything a desk enrolment's operator supplies. */
export interface ApproveApplicationRequest {
  /** The identifier, presented again by the applicant, plus any proof the source needs. */
  identifiers: Record<string, string>;
  challengeRef?: string;
  binding?: ApplicantBinding;
  residenceEvidence?: ResidenceEvidence[];
  proofOfResidence?: string;
  holderId?: string;
  offline?: boolean;
  /**
   * Ask the jurisdiction's address authorities about the applicant while deciding
   * (ADR-0022), exactly as an officer may on `POST /residency/issue`. A reference and a
   * sample, never evidence. It is the officer's to supply and not the applicant's: an
   * application holds claims, and what an authority is asked is decided at the desk.
   */
  addressVerification?: AddressCheckInput;
  /** The officer, as an operator actor. Recorded as the decider. */
  decidedBy: string;
}

export type ApproveApplicationResult =
  | { status: 'approved'; application: EnrolmentApplication; issued: Extract<IssueResidencyResult, { status: 'issued' }> }
  /** The person is already on the register. The application is closed, not approved twice. */
  | { status: 'already_enrolled'; application: EnrolmentApplication; residentId: string }
  /** The engine refused. The application is REJECTED and carries the refusal's reference. */
  | {
      status: 'rejected';
      application: EnrolmentApplication;
      reason: string;
      reference?: string;
      appealPath?: string;
      /** The address authorities asked before the refusal, for the audit entry. */
      addressChecks?: AddressCheckRecord[];
    }
  /** The identity source wants another factor first. Nothing has changed. */
  | { status: 'challenge'; challenge: { type: string; channel: string; challengeRef: string } }
  /**
   * Nothing was decided: an address check that was asked about has not finished and the
   * evidence does not otherwise meet the policy. The application waits in EVIDENCE_PENDING.
   * No refusal is recorded (ADR-0025).
   */
  | { status: 'evidence_pending'; application: EnrolmentApplication; addressChecks: AddressCheckRecord[] }
  /** The officer's request could not be acted on. Nothing has changed. */
  | { status: 'conflict'; reason: ApplicationConflict };

/** What an officer brings to starting an address check: the same proof an approval needs. */
export interface StartAddressCheckRequest {
  /** The identifier, presented again by the applicant, plus any proof the source needs. */
  identifiers: Record<string, string>;
  challengeRef?: string;
  binding?: ApplicantBinding;
  /** A location capture, for an authority whose check begins from one. Kept nowhere. */
  location?: LocationSample;
  /** The officer, as an operator actor. */
  startedBy: string;
}

export type StartAddressCheckResult =
  | {
      status: 'started';
      application: EnrolmentApplication;
      checks: StartedAddressCheck[];
      notStarted: AddressCheckRecord[];
    }
  /** No check began. The application is unchanged. */
  | { status: 'not_started'; reason: string; notStarted: AddressCheckRecord[] }
  | { status: 'challenge'; challenge: { type: string; channel: string; challengeRef: string } }
  | { status: 'conflict'; reason: ApplicationConflict };

export type ApplicationConflict =
  | 'UNKNOWN_APPLICATION'
  | 'APPLICATION_NOT_OPEN'
  | 'APPLICATION_EXPIRED'
  | 'IDENTIFIER_DOES_NOT_MATCH_APPLICATION'
  | 'MISSING_IDENTIFIER'
  | 'DECIDED_BY_ANOTHER_OFFICER';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long an approval may hold an application while the enrolment runs. Long enough for a
 * slow identity source and its retries; short enough that a process that died mid-decision
 * frees the application within a couple of minutes.
 */
const DECISION_CLAIM_MS = 2 * 60 * 1000;

/**
 * The hash a reference is stored and found by.
 *
 * Normalised first, because a reference is read aloud and copied by hand: case and the
 * dashes carry no information, and an officer who types it without them has still typed it.
 */
export function hashApplicationReference(reference: string): string {
  const normalised = reference.toUpperCase().replace(/[^0-9A-Z]/g, '');
  return createHash('sha256').update(normalised).digest('hex');
}

export class ApplicationService {
  constructor(
    private residency: ResidencyService,
    private store: ApplicationStore,
    private attempts: AttemptCounter,
    /** The deployment pepper. Keys the identifier hash so the store cannot be reversed. */
    private pepper: string,
    private now: () => Date = () => new Date(),
  ) {}

  static enabledFor(cfg: CountryConfig): boolean {
    return cfg.enrolment.applications.enabled;
  }

  private assertEnabled(cfg: CountryConfig): void {
    if (!ApplicationService.enabledFor(cfg)) {
      throw new Error('applications are not enabled for this jurisdiction');
    }
  }

  private identifierHash(cfg: CountryConfig, identifiers: Record<string, string>): string | undefined {
    return identifierClaimHash(this.pepper, 'application', cfg, identifiers, declaredIdentifierKeys(cfg));
  }

  /** An application as it stands NOW: one past its expiry reads EXPIRED before the sweep runs. */
  private effective(a: EnrolmentApplication): EnrolmentApplication {
    if (isOpenApplication(a.status) && Date.parse(a.expiresAt) <= this.now().getTime()) {
      return { ...a, status: 'EXPIRED' };
    }
    return a;
  }

  /**
   * Record what an applicant asks for.
   *
   * Makes no call to the identity source, and the answer is the same whatever the
   * identifier is: unknown, known, or already enrolled. Nothing is looked up, so there is
   * nothing for the answer to depend on.
   */
  async submit(cfg: CountryConfig, req: SubmitApplicationRequest): Promise<SubmitApplicationResult> {
    this.assertEnabled(cfg);
    const settings = cfg.enrolment.applications;

    const unitRejection = validateSubnationalUnit(cfg, req.subnationalUnit);
    if (unitRejection) return { status: 'invalid', reason: unitRejection };
    const keys = declaredIdentifierKeys(cfg);
    if (!keys.length) return { status: 'invalid', reason: 'NO_IDENTIFIER_DECLARED' };
    const malformed = checkIdentifierBundle(req.identifiers, keys);
    if (malformed) return { status: 'invalid', reason: malformed };
    if (cfg.residency.residence.anchor === 'address' && !req.address) {
      return { status: 'invalid', reason: 'RESIDENCE_ADDRESS_REQUIRED' };
    }

    const now = this.now();
    const identifierHash = this.identifierHash(cfg, req.identifiers) as string;

    // Counted before the check, so concurrent submissions for one identifier cannot each see
    // room for themselves.
    await this.attempts.recordAttempt(identifierHash, now);
    const attempts = await this.attempts.countAttempts(identifierHash, new Date(now.getTime() - DAY_MS));
    if (attempts > settings.attemptsPerIdentifierPerDay) {
      return { status: 'throttled', reason: 'IDENTIFIER_ATTEMPTS_EXCEEDED' };
    }
    if ((await this.store.countOpen(now)) >= settings.maxOpen) {
      return { status: 'throttled', reason: 'TOO_MANY_OPEN' };
    }

    const reference = generateTranscribableReference('APP', (n) => randomBytes(n));
    const at = now.toISOString();
    const application: EnrolmentApplication = {
      id: randomUUID(),
      referenceHash: hashApplicationReference(reference),
      identifierHash,
      countryCode: cfg.countryCode,
      subnationalUnit: req.subnationalUnit,
      status: 'SUBMITTED',
      submittedAt: at,
      updatedAt: at,
      expiresAt: new Date(now.getTime() + settings.expireAfterDays * DAY_MS).toISOString(),
      history: [{ status: 'SUBMITTED', by: 'applicant', at }],
    };
    if (req.residenceSince) application.residenceSince = req.residenceSince;
    if (req.intentToReside != null) application.intentToReside = req.intentToReside;
    if (req.residenceMode) application.residenceMode = req.residenceMode;
    if (req.address) application.address = req.address;
    if (req.contact) {
      application.contactHash = req.contact.hash;
      if (req.contact.ciphertext) application.contactCiphertext = req.contact.ciphertext;
    }
    await this.store.create(application);
    return { status: 'submitted', reference, expiresAt: application.expiresAt, application };
  }

  /**
   * What the holder of a reference may know: the status, and when it last changed.
   *
   * A reference that was never issued is answered exactly as an expired one is, so the
   * route cannot be used to find out which references exist.
   */
  async statusByReference(
    cfg: CountryConfig,
    reference: string,
  ): Promise<{ status: ApplicationStatus; updatedAt?: string }> {
    this.assertEnabled(cfg);
    const found = await this.store.findByReferenceHash(hashApplicationReference(reference));
    if (!found || found.countryCode !== cfg.countryCode) return { status: 'EXPIRED' };
    const a = this.effective(found);
    return a.status === 'EXPIRED' ? { status: 'EXPIRED' } : { status: a.status, updatedAt: a.updatedAt };
  }

  /** The applicant changes their mind. Only the holder of the reference can. */
  async withdraw(cfg: CountryConfig, reference: string): Promise<EnrolmentApplication | null> {
    this.assertEnabled(cfg);
    const found = await this.store.findByReferenceHash(hashApplicationReference(reference));
    if (!found || found.countryCode !== cfg.countryCode) return null;
    if (!isOpenApplication(this.effective(found).status)) return null;
    return this.store.transition(found.id, OPEN_APPLICATION_STATUSES, {
      status: 'WITHDRAWN',
      event: { status: 'WITHDRAWN', by: 'applicant', at: this.now().toISOString() },
    });
  }

  /** An officer finds the application the person in front of them is holding. */
  async findByReference(cfg: CountryConfig, reference: string): Promise<EnrolmentApplication | null> {
    this.assertEnabled(cfg);
    const found = await this.store.findByReferenceHash(hashApplicationReference(reference));
    return found && found.countryCode === cfg.countryCode ? this.effective(found) : null;
  }

  async findById(id: string): Promise<EnrolmentApplication | null> {
    const found = await this.store.findById(id);
    return found ? this.effective(found) : null;
  }

  async list(query: ApplicationListQuery): Promise<{ items: EnrolmentApplication[]; total: number }> {
    const page = await this.store.list(query);
    return { items: page.items.map((a) => this.effective(a)), total: page.total };
  }

  /** An officer takes the application up, or says what is missing. */
  async review(
    id: string,
    to: 'UNDER_REVIEW' | 'EVIDENCE_PENDING',
    by: string,
    note?: string,
  ): Promise<EnrolmentApplication | ApplicationConflict> {
    const found = await this.findById(id);
    if (!found) return 'UNKNOWN_APPLICATION';
    if (found.status === 'EXPIRED') return 'APPLICATION_EXPIRED';
    if (!canTransitionApplication(found.status, to)) return 'APPLICATION_NOT_OPEN';
    const moved = await this.store.transition(
      id,
      OPEN_APPLICATION_STATUSES.filter((s) => canTransitionApplication(s, to) && s !== to),
      { status: to, event: { status: to, by, at: this.now().toISOString(), note } },
    );
    return moved ?? 'DECIDED_BY_ANOTHER_OFFICER';
  }

  /** The checks every decision starts with. Returns the application, or why not. */
  private async openForDecision(id: string): Promise<EnrolmentApplication | ApplicationConflict> {
    const found = await this.findById(id);
    if (!found) return 'UNKNOWN_APPLICATION';
    if (found.status === 'EXPIRED') return 'APPLICATION_EXPIRED';
    if (!isOpenApplication(found.status)) return 'APPLICATION_NOT_OPEN';
    return found;
  }

  /**
   * An officer begins an address check that takes time, with the applicant present (ADR-0025).
   *
   * The same proof an approval needs: the identifier presented again, which must be the one
   * the application was made for, and whatever binds the applicant to it. The engine then
   * verifies and binds exactly as it would to decide, and asks each eligible authority that
   * can be started to begin. The references are kept on the application, which moves to
   * EVIDENCE_PENDING. Nothing is decided.
   */
  async startAddressCheck(
    cfg: CountryConfig,
    id: string,
    req: StartAddressCheckRequest,
  ): Promise<StartAddressCheckResult> {
    this.assertEnabled(cfg);
    const open = await this.openForDecision(id);
    if (typeof open === 'string') return { status: 'conflict', reason: open };
    if (open.countryCode !== cfg.countryCode) return { status: 'conflict', reason: 'UNKNOWN_APPLICATION' };

    const keys = declaredIdentifierKeys(cfg);
    if (keys.some((k) => typeof req.identifiers[k] !== 'string' || !req.identifiers[k].trim())) {
      return { status: 'conflict', reason: 'MISSING_IDENTIFIER' };
    }
    if (this.identifierHash(cfg, req.identifiers) !== open.identifierHash) {
      return { status: 'conflict', reason: 'IDENTIFIER_DOES_NOT_MATCH_APPLICATION' };
    }

    // Claimed for the same reason an approval is: two officers must not both begin a check,
    // and an approval must not run while one is being begun.
    const lockToken = randomUUID();
    const claimedAt = this.now();
    const claimed = await this.store.claim(open.id, OPEN_APPLICATION_STATUSES, {
      token: lockToken,
      now: claimedAt,
      until: new Date(claimedAt.getTime() + DECISION_CLAIM_MS),
    });
    if (!claimed) return { status: 'conflict', reason: 'DECIDED_BY_ANOTHER_OFFICER' };

    let result;
    try {
      result = await this.residency.startAddressChecks(cfg, {
        subnationalUnit: open.subnationalUnit,
        residenceMode: open.residenceMode,
        address: open.address,
        identifiers: req.identifiers,
        challengeRef: req.challengeRef,
        binding: req.binding,
        addressVerification: req.location ? { location: req.location } : undefined,
        context: { applicationId: open.id },
      });
    } catch (e) {
      await this.store.release(open.id, lockToken);
      throw e;
    }
    if (result.status !== 'started') {
      await this.store.release(open.id, lockToken);
      return result;
    }

    const at = this.now().toISOString();
    const moved = await this.store.transition(open.id, OPEN_APPLICATION_STATUSES, {
      status: 'EVIDENCE_PENDING',
      event: { status: 'EVIDENCE_PENDING', by: req.startedBy, at, note: 'ADDRESS_CHECK_STARTED' },
      addressChecks: result.checks.map((c) => ({ ...c, startedAt: at })),
      lockToken,
    });
    if (!moved) return { status: 'conflict', reason: 'DECIDED_BY_ANOTHER_OFFICER' };
    return { status: 'started', application: moved, checks: result.checks, notStarted: result.notStarted };
  }

  /**
   * An officer approves, with the applicant present.
   *
   * The identifier is presented again and must be the one the application was made for:
   * the application holds its hash, and an officer cannot approve one person's application
   * with another person's identifier. Then the existing enrolment path decides. What the
   * application supplies is the claims; what the officer supplies is everything that
   * counts as evidence.
   */
  async approve(
    cfg: CountryConfig,
    id: string,
    req: ApproveApplicationRequest,
  ): Promise<ApproveApplicationResult> {
    this.assertEnabled(cfg);
    const open = await this.openForDecision(id);
    if (typeof open === 'string') return { status: 'conflict', reason: open };
    if (open.countryCode !== cfg.countryCode) return { status: 'conflict', reason: 'UNKNOWN_APPLICATION' };

    const keys = declaredIdentifierKeys(cfg);
    if (keys.some((k) => typeof req.identifiers[k] !== 'string' || !req.identifiers[k].trim())) {
      return { status: 'conflict', reason: 'MISSING_IDENTIFIER' };
    }
    if (this.identifierHash(cfg, req.identifiers) !== open.identifierHash) {
      return { status: 'conflict', reason: 'IDENTIFIER_DOES_NOT_MATCH_APPLICATION' };
    }

    // Claimed BEFORE the enrolment runs, so only one officer's enrolment ever does. See
    // `ApplicationStore.claim` for what happens without this: two enrolments for one person,
    // and an application whose final state depends on which of them finished first.
    const lockToken = randomUUID();
    const claimedAt = this.now();
    const claimed = await this.store.claim(open.id, OPEN_APPLICATION_STATUSES, {
      token: lockToken,
      now: claimedAt,
      until: new Date(claimedAt.getTime() + DECISION_CLAIM_MS),
    });
    if (!claimed) return { status: 'conflict', reason: 'DECIDED_BY_ANOTHER_OFFICER' };

    // The references of the checks this application began are handed to the engine, so the
    // officer does not carry them between systems. Holding any is itself a request to ask:
    // a check was started in order to be asked about. One the officer supplies wins.
    const started = Object.fromEntries((open.addressChecks ?? []).map((c) => [c.authorityId, c.reference]));
    const addressVerification: AddressCheckInput | undefined =
      req.addressVerification || open.addressChecks?.length
        ? { ...req.addressVerification, references: { ...started, ...req.addressVerification?.references } }
        : undefined;

    let result: IssueResidencyResult;
    try {
      result = await this.residency.issue(cfg, {
        countryCode: cfg.countryCode,
        // The applicant's claims, as they made them.
        subnationalUnit: open.subnationalUnit,
        residenceSince: open.residenceSince,
        intentToReside: open.intentToReside,
        residenceMode: open.residenceMode,
        address: open.address,
        // The officer's part.
        identifiers: req.identifiers,
        challengeRef: req.challengeRef,
        binding: req.binding,
        residenceEvidence: req.residenceEvidence,
        proofOfResidence: req.proofOfResidence,
        addressVerification,
        holderId: req.holderId,
        decidedBy: req.decidedBy,
        context: { offline: req.offline === true, applicationId: open.id },
      });
    } catch (e) {
      // Nothing was decided. Give the application back so it can be tried again.
      await this.store.release(open.id, lockToken);
      throw e;
    }

    const at = this.now().toISOString();
    switch (result.status) {
      case 'challenge':
        // The source wants another factor. Not a decision: the officer will come back.
        await this.store.release(open.id, lockToken);
        return { status: 'challenge', challenge: result.challenge };
      case 'issued': {
        const moved = await this.store.transition(open.id, OPEN_APPLICATION_STATUSES, {
          status: 'APPROVED',
          residentId: result.residentId,
          event: { status: 'APPROVED', by: req.decidedBy, at },
          lockToken,
        });
        // Only reachable if the claim lapsed mid-enrolment and somebody else then moved it.
        if (!moved) return { status: 'conflict', reason: 'DECIDED_BY_ANOTHER_OFFICER' };
        return { status: 'approved', application: moved, issued: result };
      }
      case 'pending': {
        // Not a decision. The application waits where an application waits for evidence,
        // and the officer approves again when the authority has finished.
        const moved = await this.store.transition(open.id, OPEN_APPLICATION_STATUSES, {
          status: 'EVIDENCE_PENDING',
          event: { status: 'EVIDENCE_PENDING', by: req.decidedBy, at, note: result.reason },
          lockToken,
        });
        if (!moved) return { status: 'conflict', reason: 'DECIDED_BY_ANOTHER_OFFICER' };
        return { status: 'evidence_pending', application: moved, addressChecks: result.addressChecks };
      }
      case 'exists': {
        const moved = await this.store.transition(open.id, OPEN_APPLICATION_STATUSES, {
          status: 'WITHDRAWN',
          residentId: result.residentId,
          event: { status: 'WITHDRAWN', by: req.decidedBy, at, note: 'ALREADY_ENROLLED' },
          lockToken,
        });
        if (!moved) return { status: 'conflict', reason: 'DECIDED_BY_ANOTHER_OFFICER' };
        return { status: 'already_enrolled', application: moved, residentId: result.residentId };
      }
      case 'rejected': {
        const moved = await this.store.transition(open.id, OPEN_APPLICATION_STATUSES, {
          status: 'REJECTED',
          refusalReference: result.reference,
          event: { status: 'REJECTED', by: req.decidedBy, at, note: result.reason },
          lockToken,
        });
        if (!moved) return { status: 'conflict', reason: 'DECIDED_BY_ANOTHER_OFFICER' };
        return {
          status: 'rejected',
          application: moved,
          reason: result.reason,
          reference: result.reference,
          appealPath: result.appealPath,
          ...(result.addressChecks ? { addressChecks: result.addressChecks } : {}),
        };
      }
    }
  }

  /**
   * An officer rejects on what they found, without an enrolment being attempted.
   *
   * Recorded as a refusal like any other, so the applicant has a reference and an appeal.
   */
  async reject(
    cfg: CountryConfig,
    id: string,
    input: { reason: string; decidedBy: string },
  ): Promise<
    | { status: 'rejected'; application: EnrolmentApplication; reason: string; reference?: string; appealPath?: string }
    | { status: 'conflict'; reason: ApplicationConflict }
  > {
    this.assertEnabled(cfg);
    const open = await this.openForDecision(id);
    if (typeof open === 'string') return { status: 'conflict', reason: open };
    if (open.countryCode !== cfg.countryCode) return { status: 'conflict', reason: 'UNKNOWN_APPLICATION' };

    // Claimed first, recorded second: a refusal record written for an application another
    // officer has just decided would be a refusal of nothing.
    const at = this.now().toISOString();
    const claimed = await this.store.transition(open.id, OPEN_APPLICATION_STATUSES, {
      status: 'REJECTED',
      event: { status: 'REJECTED', by: input.decidedBy, at, note: input.reason },
    });
    if (!claimed) return { status: 'conflict', reason: 'DECIDED_BY_ANOTHER_OFFICER' };
    const refusal = await this.residency.refuseAttended(cfg, {
      subnationalUnit: open.subnationalUnit,
      reason: input.reason,
      decidedBy: input.decidedBy,
    });
    const withReference = refusal.reference
      ? ((await this.store.transition(open.id, ['REJECTED'], {
          status: 'REJECTED',
          refusalReference: refusal.reference,
          event: { status: 'REJECTED', by: 'system', at, note: 'REFUSAL_RECORDED' },
        })) ?? claimed)
      : claimed;
    return {
      status: 'rejected',
      application: withReference,
      reason: refusal.reason,
      reference: refusal.reference,
      appealPath: refusal.appealPath,
    };
  }

  /** Housekeeping: mark applications nobody acted on in time. */
  async expire(): Promise<number> {
    return this.store.expire(this.now());
  }
}
