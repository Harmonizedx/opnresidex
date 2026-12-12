// SPDX-License-Identifier: Apache-2.0

/**
 * Refused applications, and the reference the applicant contests them with.
 *
 * Until this existed, a refusal persisted nothing. `issue()` returned
 * `{ status: 'rejected', reason }` and every rejection path returned before the only write, so
 * there was no record that the person had applied, no reason retained, and nowhere to appeal
 * to. The same defect ORCS §10 forbids for revocation -- a decision nobody can be held to --
 * one step earlier in the journey, and affecting people at the point of *entry* rather than
 * exit.
 *
 * It lands hardest on exactly the population a residency register exists to include. The
 * applicant whose evidence does not reach the required level is, by definition, the applicant
 * without documents.
 *
 * ## What is deliberately NOT stored
 *
 * A refusal record is not a database of people who failed verification. Building one would
 * mean retaining data about people this deployment could not verify, which is the opposite of
 * minimisation and would make the refusal log more sensitive than the register itself.
 *
 * So identity is recorded ONLY when the foundational check succeeded and produced a tokenized
 * `subjectRef`. When it did not -- an unknown number, a mistyped unit -- the record carries no
 * identifier at all: just the reference, the reason, the unit and who decided.
 *
 * The applicant is given the `reference`. Knowing it is what proves they were the one refused,
 * which is why it must be unguessable.
 *
 * ## A referral: the applicant with no foundational identifier (ADR-0016)
 *
 * One refusal is of a different kind. A person with no foundational identifier at all cannot
 * be verified, so nothing was checked and nothing failed: the register simply cannot enrol
 * them yet. That is recorded under `NO_FOUNDATIONAL_IDENTITY`, with where the identifier is
 * obtained, and it KEEPS the residence evidence the person brought, so that when they return
 * with an identifier the enrolment is completed and not started again.
 *
 * The rule above still holds. The retained evidence is held against the reference alone, with
 * no name, number or other identifier beside it; it lapses on a date the jurisdiction sets;
 * and it is removed once it has been used. A referral is counted, by unit, so the programme
 * can see how many people it is not yet reaching.
 */
import type { ResidenceAddress } from '../proofing/address';
import type { ResidenceEvidence, ResidenceMode } from '../proofing/residence';

/** The reason a referral is recorded under. */
export const NO_FOUNDATIONAL_IDENTITY = 'NO_FOUNDATIONAL_IDENTITY';

/**
 * What a referred applicant brought, kept so it need not be brought twice.
 *
 * Exactly the residence inputs an enrolment desk may supply to `issue()`, and nothing that
 * says who the person is. Evidence only an outside authority can give is never here: the
 * desk cannot supply it at enrolment either.
 */
export interface RetainedEvidence {
  residenceEvidence?: ResidenceEvidence[];
  address?: ResidenceAddress;
  residenceSince?: string;
  intentToReside?: boolean;
  residenceMode?: ResidenceMode;
}

/** The referral half of a `NO_FOUNDATIONAL_IDENTITY` record. */
export interface ReferralDetail {
  /** Where the foundational identifier is obtained. The jurisdiction's own words. */
  enrolmentPath?: string;
  /** Absent when the jurisdiction retains none, once it has lapsed, and once it is used. */
  evidence?: RetainedEvidence;
  /** After this the evidence is not used and is removed. */
  evidenceExpiresAt?: string;
  /** Set when an enrolment was completed from this referral. */
  completedAt?: string;
}

/** Referrals in one unit. `completed` is how many of them later became an enrolment. */
export interface ReferralCount {
  countryCode: string;
  subnationalUnit: string;
  referred: number;
  completed: number;
}

export interface RefusalRecord {
  /** Opaque, unguessable. Handed to the applicant; the key they appeal with. */
  reference: string;
  countryCode: string;
  subnationalUnit: string;
  /**
   * The tokenized foundational reference, when verification got far enough to produce one.
   * Absent for refusals raised before an identity was established -- see the file header.
   */
  subjectRef?: string;
  /** The machine-readable reason `issue()` returned, e.g. PROOF_OF_RESIDENCE_REQUIRED. */
  reason: string;
  /**
   * What took the decision to refuse: an operator identity, or `automated:<policyVersion>`.
   *
   * In practice this is almost always automated. No path lets a person exercise judgement in
   * refusing -- the engine applies the jurisdiction's thresholds and the answer falls out --
   * so recording an operator here would misdescribe who is answerable for the outcome.
   */
  decidedBy: string;
  /**
   * The operator who took the application, kept separately.
   *
   * Distinct from `decidedBy` on purpose. The software decided, but a person was at the desk,
   * and losing that would leave nobody able to say where or by whom the application was
   * handled. Two facts, two fields, rather than one field meaning whichever the reader assumes.
   */
  submittedBy?: string;
  /** How the applicant contests it. Never blank -- see APPEAL_PATH_UNDECLARED. */
  appealPath: string;
  /**
   * Where the applicant obtains human review, set when the refusal was taken by software
   * alone. Absent when a person refused them -- they have already had the human.
   */
  humanReviewPath?: string;
  /** Whether a human has been asked to look again, and what they concluded. */
  reviewStatus: ReviewStatus;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewNote?: string;
  refusedAt: string;
  /** Present only on a `NO_FOUNDATIONAL_IDENTITY` record. See the file header. */
  referral?: ReferralDetail;
}

/**
 * A record as it may be read at `now`: retained evidence past its date is not returned,
 * whether or not the sweep has removed it yet. Correctness must not depend on a timer.
 */
export function withoutLapsedEvidence(record: RefusalRecord, now: string): RefusalRecord {
  const r = record.referral;
  if (!r?.evidence || !r.evidenceExpiresAt || r.evidenceExpiresAt > now) return record;
  const { evidence: _lapsed, ...rest } = r;
  return { ...record, referral: rest };
}

/**
 * The state of a request for human review.
 *
 * `overturned` exists because a review that cannot change the outcome is not a review. All
 * three regimes require the reviewer to hold genuine authority to reach a different answer,
 * so recording only "a human looked" would satisfy the letter and miss the point.
 */
export type ReviewStatus = 'none' | 'requested' | 'upheld' | 'overturned';

/** Persistence port, mirroring the other stores in this tree. */
export interface RefusalStore {
  save(record: RefusalRecord): Promise<RefusalRecord>;
  findByReference(reference: string): Promise<RefusalRecord | null>;
  /**
   * Refusals for one tokenized subject, most recent first.
   *
   * Only meaningful for refusals that got far enough to establish an identity. An operator
   * uses this to answer "has this person been refused before, and why" at the desk.
   */
  listBySubjectRef(subjectRef: string): Promise<RefusalRecord[]>;
  /** Record a review outcome against a refusal. Returns null if the reference is unknown. */
  recordReview(
    reference: string,
    review: { status: ReviewStatus; by: string; at: string; note?: string },
  ): Promise<RefusalRecord | null>;
  /**
   * Mark a referral as completed and remove its retained evidence. Returns null when the
   * reference is unknown, is not a referral, or was already completed, so that of two
   * enrolments quoting one referral only the first is recorded against it.
   */
  completeReferral(reference: string, at: string): Promise<RefusalRecord | null>;
  /** Remove retained evidence whose date has passed. Returns how many records it left. */
  purgeLapsedEvidence(now: string): Promise<number>;
  /**
   * How many applicants were referred for want of a foundational identifier, by unit.
   * Counts only: this is the one place refusals are read in bulk, and it returns no record.
   */
  referralCounts(countryCode?: string): Promise<ReferralCount[]>;
}

/** Fold referral records into counts by unit. Shared by the in-memory store and its tests. */
export function countReferrals(records: Iterable<RefusalRecord>): ReferralCount[] {
  const byUnit = new Map<string, ReferralCount>();
  for (const r of records) {
    if (r.reason !== NO_FOUNDATIONAL_IDENTITY) continue;
    const key = `${r.countryCode}\0${r.subnationalUnit}`;
    const cell =
      byUnit.get(key) ??
      { countryCode: r.countryCode, subnationalUnit: r.subnationalUnit, referred: 0, completed: 0 };
    cell.referred++;
    if (r.referral?.completedAt) cell.completed++;
    byUnit.set(key, cell);
  }
  return [...byUnit.values()].sort(
    (a, b) => a.countryCode.localeCompare(b.countryCode) || a.subnationalUnit.localeCompare(b.subnationalUnit),
  );
}

/** One published cell. Both counts are null exactly when `suppressed` is true. */
export interface ReferralCell {
  countryCode: string;
  subnationalUnit: string;
  referred: number | null;
  completed: number | null;
  suppressed: boolean;
}

export interface ReferralStatistics {
  /**
   * Every referral, across all units. Null when any unit is withheld: with one cell hidden
   * the total gives it back by subtraction, and a total of only the shown cells would
   * misstate the number the figure exists to report.
   */
  total: number | null;
  units: ReferralCell[];
}

/**
 * Referral counts shaped to be published, under the same small-cell rule as the residency
 * statistics: a unit where fewer than `threshold` people were referred is withheld, because
 * "one person in this ward has no identifier" describes somebody their neighbours can name.
 */
export function publishableReferrals(counts: ReferralCount[], threshold: number): ReferralStatistics {
  const units: ReferralCell[] = counts.map((c) => {
    const suppressed = c.referred < threshold;
    return {
      countryCode: c.countryCode,
      subnationalUnit: c.subnationalUnit,
      referred: suppressed ? null : c.referred,
      completed: suppressed ? null : c.completed,
      suppressed,
    };
  });
  const anySuppressed = units.some((u) => u.suppressed);
  return { total: anySuppressed ? null : counts.reduce((n, c) => n + c.referred, 0), units };
}

/** In-memory implementation, for the smoke tests and single-node pilots. */
export class InMemoryRefusalStore implements RefusalStore {
  private byReference = new Map<string, RefusalRecord>();

  async save(record: RefusalRecord): Promise<RefusalRecord> {
    this.byReference.set(record.reference, record);
    return record;
  }
  async findByReference(reference: string): Promise<RefusalRecord | null> {
    return this.byReference.get(reference) ?? null;
  }
  async listBySubjectRef(subjectRef: string): Promise<RefusalRecord[]> {
    return [...this.byReference.values()]
      .filter((r) => r.subjectRef === subjectRef)
      .sort((a, b) => (a.refusedAt < b.refusedAt ? 1 : -1));
  }
  async recordReview(
    reference: string,
    review: { status: ReviewStatus; by: string; at: string; note?: string },
  ): Promise<RefusalRecord | null> {
    const existing = this.byReference.get(reference);
    if (!existing) return null;
    const updated: RefusalRecord = {
      ...existing,
      reviewStatus: review.status,
      reviewedBy: review.by,
      reviewedAt: review.at,
      reviewNote: review.note,
    };
    this.byReference.set(reference, updated);
    return updated;
  }
  async completeReferral(reference: string, at: string): Promise<RefusalRecord | null> {
    const existing = this.byReference.get(reference);
    if (!existing?.referral || existing.reason !== NO_FOUNDATIONAL_IDENTITY) return null;
    if (existing.referral.completedAt) return null;
    const { evidence: _used, evidenceExpiresAt: _lapse, ...rest } = existing.referral;
    const updated: RefusalRecord = { ...existing, referral: { ...rest, completedAt: at } };
    this.byReference.set(reference, updated);
    return updated;
  }
  async purgeLapsedEvidence(now: string): Promise<number> {
    let purged = 0;
    for (const [reference, record] of this.byReference) {
      const stripped = withoutLapsedEvidence(record, now);
      if (stripped === record) continue;
      this.byReference.set(reference, stripped);
      purged++;
    }
    return purged;
  }
  async referralCounts(countryCode?: string): Promise<ReferralCount[]> {
    const cc = countryCode?.toUpperCase();
    const all = [...this.byReference.values()];
    return countReferrals(cc ? all.filter((r) => r.countryCode.toUpperCase() === cc) : all);
  }
}

/**
 * Human-transcribable, unguessable.
 *
 * An applicant is handed this at a desk, often on paper, and may read it back over a phone.
 * Crockford's alphabet drops I, L, O and U, so it cannot be confused with 1/0 or read as a
 * word. 20 characters from a 32-symbol alphabet is 100 bits, which is far past guessing --
 * necessary because the reference is the only thing standing between a refusal record and
 * anyone who fancies reading somebody else's.
 */
const REFERENCE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateRefusalReference(randomBytes: (n: number) => Uint8Array): string {
  return generateTranscribableReference('REF', randomBytes);
}

/**
 * The same construction under another prefix, for anything else a person has to carry and
 * read back: an application reference is shown to an officer in a ward, on paper or aloud.
 */
export function generateTranscribableReference(
  prefix: string,
  randomBytes: (n: number) => Uint8Array,
): string {
  const bytes = randomBytes(20);
  let out = '';
  for (const b of bytes) out += REFERENCE_ALPHABET[b % REFERENCE_ALPHABET.length];
  return `${prefix}-${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}`;
}