// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from 'node:crypto';
import { CountryConfig } from '../config/country-config';
import { ProviderNotConfiguredError } from '../foundational/types';
import { OwnerAuthentication, ownerAuthenticationOf } from '../foundational/owner-authentication';
import { ResidenceAddress } from '../proofing/address';
import { BindingAttestation, OwnerStepUpOutcome } from '../proofing/binding';
import { BiometricMatcher, isLiveMatch } from '../proofing/biometric';
import { AddressCheckInput } from '../proofing/address-authority';
import type { AddressCheckRecord } from '../residency/residency-service';
import {
  IssueResidencyResult,
  ResidencyService,
  SELF_SERVICE_FACE_MATCH_UNAVAILABLE,
  validateSubnationalUnit,
} from '../residency/residency-service';
import { ResidentRecord } from '../residency/ports';
import {
  checkIdentifierBundle,
  declaredIdentifierKeys,
  identifierClaimHash,
} from './identifier-claims';

/**
 * Self-enrolment: a person enrolling themselves, with no operator (ADR-0019).
 *
 * ## What this is, and what it is deliberately not
 *
 * It is a second way to REACH `ResidencyService.issue()`, not a second way to decide. The
 * same service applies the same jurisdiction's policy. What differs is what the request is
 * allowed to carry, and that difference is the whole design:
 *
 *   - The request types below have no field for a binding, residence evidence, a proof-of-
 *     residence label, a residence mode or a decider. An applicant supplies CLAIMS -- which
 *     identifier, which unit, since when. Everything that counts as EVIDENCE is something
 *     this deployment obtained from the identity source itself.
 *   - Ownership and identity come from one act at the source. A challenge is issued for the
 *     identifier being enrolled, remembered here, and consumed exactly once.
 *
 * ## The two steps
 *
 * `start` asks the source to challenge the owner of an identifier and hands the caller a
 * reference of OUR OWN. `complete` presents that reference with the proof, and only then is
 * the source asked to verify.
 *
 * Until the source confirms the owner, a caller learns nothing: a start for an identifier the
 * source has never heard of returns exactly what a start for a real one returns, and every
 * completion that fails before ownership is proved returns the same thing. `exists` -- "this
 * person is already on the register" -- is told only to somebody who has proved they are
 * that person.
 */

/** What an applicant may say when starting. Claims only: see the header. */
export interface SelfEnrolmentStartRequest {
  subnationalUnit: string;
  /**
   * The required, non-secret inputs the jurisdiction declared in `foundational.inputs`, and
   * nothing else. Empty for a source the applicant signs in at, which releases the
   * identifier itself.
   */
  identifiers: Record<string, string>;
}

/** What an applicant may say when completing. Still claims only. */
export interface SelfEnrolmentCompleteRequest {
  reference: string;
  /** The same identifiers as at start, plus the proof: the one-time code or auth code. */
  identifiers: Record<string, string>;
  /** did:key the holder controls; a urn is used when omitted, as at a desk. */
  holderId?: string;
  /** When the applicant says residence began. A declaration, never evidence. */
  residenceSince?: string;
  intentToReside?: boolean;
  /** The address claimed, where the jurisdiction anchors residency on addresses. */
  address?: ResidenceAddress;
  /**
   * A reference and a location capture for the jurisdiction's address authority. Samples,
   * not evidence: the authority's answer is the evidence, and it counts only for the methods
   * the jurisdiction listed for this channel (ADR-0022 s.6).
   */
  addressVerification?: AddressCheckInput;
  /**
   * A live capture of the applicant's face, where the jurisdiction requires a match
   * (ADR-0019 s.3). A sample, like the location capture above: handed to the biometric
   * authority and discarded. It is never stored, logged or audited, and nothing here reads
   * what the capturing device says about a match or about liveness -- there is no field for
   * either. Ignored where the jurisdiction does not require a match.
   */
  faceCapture?: string;
}

export type SelfEnrolmentChallenge =
  | { type: 'otp' }
  | { type: 'redirect'; authorizationUrl: string };

export type SelfEnrolmentStartResult =
  | { status: 'started'; reference: string; expiresAt: string; challenge: SelfEnrolmentChallenge }
  /** The claim itself is malformed. Says nothing about any identifier. */
  | { status: 'invalid'; reason: string }
  /** Too many starts for this identifier today, or too many enrolments already waiting. */
  | { status: 'throttled'; reason: 'IDENTIFIER_ATTEMPTS_EXCEEDED' | 'TOO_MANY_PENDING' };

/**
 * What a completion may tell the caller.
 *
 * `not_verified` is every failure before ownership was proved, with no reason: an unknown
 * reference, an expired one, a wrong code, an identifier the source rejected, a source that
 * could not be reached. Distinguishing them would tell a caller who has proved nothing which
 * identifiers exist and which are enrolled.
 */
export type SelfEnrolmentOutcome =
  | { status: 'issued'; residentId: string; credential: string }
  | { status: 'exists'; residentId: string }
  | {
      status: 'refused';
      reason: string;
      /** The reference the applicant contests this refusal with. */
      reference?: string;
      appealPath?: string;
      /** Where a person reviews what the software decided (NDPA s.37, GDPR Art.22). */
      humanReview?: { path: string; withinDays?: number };
      /**
       * Where an enrolment officer will see the applicant. Set when the refusal is one a
       * desk can resolve and this channel cannot: a face match that was not passed.
       */
      desk?: string;
    }
  /**
   * Nothing was decided: an address authority that was asked has not finished (ADR-0025).
   * Not a refusal, and none is recorded. The applicant enrols again once it has.
   */
  | { status: 'pending'; reason: 'ADDRESS_CHECK_PENDING' }
  | { status: 'not_verified' };

export interface SelfEnrolmentCompletion {
  /** Safe to return to the caller as it stands. */
  outcome: SelfEnrolmentOutcome;
  /**
   * For the audit trail and metrics ONLY. Never serialised to the caller: `detail` is the
   * very distinction `not_verified` exists to withhold.
   */
  internal: {
    countryCode: string;
    subnationalUnit?: string;
    detail?: string;
    ownerAuthenticated: boolean;
    record?: ResidentRecord;
    /** The address authorities asked while deciding, for the audit entry. */
    addressChecks?: AddressCheckRecord[];
    /**
     * The face match, where one was demanded and the source had authenticated the owner:
     * the verdict, the authority and its reason. Never the capture.
     */
    faceMatch?: { matched: boolean; source?: string; livenessChecked?: boolean; reason?: string };
  };
}

/** A started enrolment waiting to be completed. */
export interface PendingSelfEnrolment {
  /**
   * SHA-256 of the reference handed to the applicant. The reference is a bearer secret for
   * the life of the challenge, so the store holds only what cannot be replayed from a copy
   * of it.
   */
  referenceHash: string;
  /** Keyed hash of the identifier the challenge was issued for. Never the identifier. */
  identifierHash: string;
  countryCode: string;
  subnationalUnit: string;
  /**
   * The source's own reference for the challenge, or null when the source issued none.
   *
   * Null is a decoy: the source did not recognise the identifier, or could not be reached.
   * The row exists so the caller is answered exactly as for a real challenge, and it can
   * never complete.
   */
  sourceRef: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface SelfEnrolmentStore {
  put(pending: PendingSelfEnrolment): Promise<void>;
  /**
   * Fetch and DELETE in one step.
   *
   * Single use is the property that makes the reference worth anything: two concurrent
   * completions must not both find it. Implementations backed by a database do this as one
   * atomic delete-returning, never a read followed by a write.
   */
  take(referenceHash: string): Promise<PendingSelfEnrolment | null>;
  /** How many started enrolments have not yet expired. */
  countPending(now: Date): Promise<number>;
  recordAttempt(identifierHash: string, at: Date): Promise<void>;
  countAttempts(identifierHash: string, since: Date): Promise<number>;
  /** Drop expired challenges and attempts too old to count. Returns rows removed. */
  purge(now: Date, attemptsBefore: Date): Promise<number>;
}

export class InMemorySelfEnrolmentStore implements SelfEnrolmentStore {
  private pending = new Map<string, PendingSelfEnrolment>();
  private attempts: { identifierHash: string; at: number }[] = [];

  async put(pending: PendingSelfEnrolment): Promise<void> {
    this.pending.set(pending.referenceHash, pending);
  }
  async take(referenceHash: string): Promise<PendingSelfEnrolment | null> {
    const found = this.pending.get(referenceHash);
    this.pending.delete(referenceHash);
    return found ?? null;
  }
  async countPending(now: Date): Promise<number> {
    let n = 0;
    for (const p of this.pending.values()) if (Date.parse(p.expiresAt) > now.getTime()) n++;
    return n;
  }
  async recordAttempt(identifierHash: string, at: Date): Promise<void> {
    this.attempts.push({ identifierHash, at: at.getTime() });
  }
  async countAttempts(identifierHash: string, since: Date): Promise<number> {
    return this.attempts.filter((a) => a.identifierHash === identifierHash && a.at >= since.getTime())
      .length;
  }
  async purge(now: Date, attemptsBefore: Date): Promise<number> {
    let removed = 0;
    for (const [key, p] of this.pending) {
      if (Date.parse(p.expiresAt) <= now.getTime()) {
        this.pending.delete(key);
        removed++;
      }
    }
    const kept = this.attempts.filter((a) => a.at >= attemptsBefore.getTime());
    removed += this.attempts.length - kept.length;
    this.attempts = kept;
    return removed;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The identifier hash of a sign-in source, where the applicant types no identifier. */
const NO_TYPED_IDENTIFIER = 'redirect';

export function hashReference(reference: string): string {
  return createHash('sha256').update(reference).digest('hex');
}

export class SelfEnrolmentService {
  constructor(
    private residency: ResidencyService,
    private store: SelfEnrolmentStore,
    /** The deployment pepper. Keys the identifier hash so the store cannot be reversed. */
    private pepper: string,
    private now: () => Date = () => new Date(),
    /**
     * The biometric authority for a jurisdiction, or null when it has none. Optional for
     * the additive reason everything else here is: without it no jurisdiction can require a
     * face match, and one that does is refused rather than waved through.
     */
    private matcherFor: (cfg: CountryConfig) => BiometricMatcher | null = () => null,
  ) {}

  /**
   * The face match a jurisdiction demands, as the step-up `issue()` runs once the source
   * has authenticated the owner (ADR-0019 s.3).
   *
   * The authority is asked about the identifier the applicant typed, and only the declared,
   * non-secret inputs: the one-time code is proof for the source and is not shown to a
   * matcher. The verdict is the authority's. A match it does not say it checked for liveness
   * is a non-match, and so is a missing capture, a matcher that cannot be asked about an
   * identity, and any failure to reach it -- each with a reason for the audit trail.
   */
  private faceMatchStepUp(
    cfg: CountryConfig,
    identifiers: Record<string, string>,
    keys: string[],
    faceCapture: string | undefined,
  ): () => Promise<OwnerStepUpOutcome> {
    return async () => {
      const matcher = this.matcherFor(cfg);
      if (!matcher?.matchIdentity) return { ok: false, reason: 'NO_AUTHORITY' };
      if (typeof faceCapture !== 'string' || faceCapture.length === 0) {
        return { ok: false, reason: 'NO_CAPTURE' };
      }
      const asked: Record<string, string> = {};
      for (const key of keys) asked[key] = identifiers[key];
      let verdict;
      try {
        verdict = await matcher.matchIdentity({
          countryCode: cfg.countryCode,
          identifiers: asked,
          modality: 'face',
          sample: faceCapture,
        });
      } catch {
        // The port's contract is to fail closed. One that throws anyway is still a non-match.
        return { ok: false, reason: 'AUTHORITY_ERROR' };
      }
      if (!verdict.matched) return { ok: false, reason: verdict.reason ?? 'NO_MATCH', source: verdict.source };
      if (!isLiveMatch(verdict)) return { ok: false, reason: 'LIVENESS_NOT_ATTESTED', source: verdict.source };
      const attestation: BindingAttestation = {
        method: 'face_match',
        source: verdict.source,
        livenessChecked: true,
        ...(verdict.score != null ? { score: verdict.score } : {}),
        verifiedAt: this.now().toISOString(),
      };
      return { ok: true, attestation };
    };
  }

  /** Whether this jurisdiction has switched the channel on. */
  static enabledFor(cfg: CountryConfig): boolean {
    return cfg.enrolment.selfService.enabled;
  }

  /**
   * How this jurisdiction's source authenticates an owner.
   *
   * Config load already refuses to enable the channel over a source that cannot, so this
   * returning undefined for an enabled config means the two have drifted. It is checked again
   * here because the consequence of being wrong is a register anyone can enrol into.
   */
  private authenticationFor(cfg: CountryConfig): OwnerAuthentication | undefined {
    return ownerAuthenticationOf(cfg.foundational.provider, {
      authenticatesApplicant: cfg.foundational.authenticatesApplicant,
    });
  }

  /** The inputs an applicant may send at start. None for a source they sign in at. */
  private identifierKeys(cfg: CountryConfig, auth: OwnerAuthentication): string[] {
    if (auth.challenge === 'redirect') return [];
    return declaredIdentifierKeys(cfg, auth.proofInput);
  }

  private checkIdentifiers(
    identifiers: Record<string, string>,
    expected: string[],
  ): string | undefined {
    return checkIdentifierBundle(identifiers, expected);
  }

  /** See `identifierClaimHash`. A sign-in source has no typed identifier to hash. */
  private identifierHash(cfg: CountryConfig, identifiers: Record<string, string>, keys: string[]): string {
    return (
      identifierClaimHash(this.pepper, 'self-enrolment', cfg, identifiers, keys) ?? NO_TYPED_IDENTIFIER
    );
  }

  async start(cfg: CountryConfig, req: SelfEnrolmentStartRequest): Promise<SelfEnrolmentStartResult> {
    const auth = this.authenticationFor(cfg);
    if (!SelfEnrolmentService.enabledFor(cfg) || !auth) {
      throw new Error('self-enrolment is not enabled for this jurisdiction');
    }
    const settings = cfg.enrolment.selfService;

    // The claim is checked before anything is asked of the source. Neither answer depends
    // on which identifier was sent, so neither says anything about one.
    const unitRejection = validateSubnationalUnit(cfg, req.subnationalUnit);
    if (unitRejection) return { status: 'invalid', reason: unitRejection };
    const keys = this.identifierKeys(cfg, auth);
    const malformed = this.checkIdentifiers(req.identifiers, keys);
    if (malformed) return { status: 'invalid', reason: malformed };

    const now = this.now();
    const identifierHash = this.identifierHash(cfg, req.identifiers, keys);

    // Counted BEFORE the check, so concurrent starts for one identifier cannot each see room
    // for themselves. The cap is on attempts, whatever came of them: a start for an identifier
    // the source does not hold counts exactly like a real one, or the cap would be an oracle.
    if (auth.challenge === 'otp') {
      await this.store.recordAttempt(identifierHash, now);
      const attempts = await this.store.countAttempts(identifierHash, new Date(now.getTime() - DAY_MS));
      if (attempts > settings.attemptsPerIdentifierPerDay) {
        return { status: 'throttled', reason: 'IDENTIFIER_ATTEMPTS_EXCEEDED' };
      }
    }
    if ((await this.store.countPending(now)) >= settings.maxPendingChallenges) {
      return { status: 'throttled', reason: 'TOO_MANY_PENDING' };
    }

    const provider = this.residency.getProvider(cfg);
    let sourceRef: string | null = null;
    let authorizationUrl: string | undefined;
    try {
      if (!provider.initiateChallenge) {
        throw new Error('provider issues no challenge');
      }
      const challenge = await provider.initiateChallenge({
        countryCode: cfg.countryCode,
        identifiers: req.identifiers,
      });
      sourceRef = challenge.challengeRef;
      if (auth.challenge === 'redirect') authorizationUrl = challenge.channel;
    } catch (e) {
      // A deployment that has not configured its source is not a fact about any applicant,
      // and no applicant can act on it. Everything else -- an identifier the source does not
      // hold, a source that is down -- becomes a decoy, answered exactly like a success.
      if (e instanceof ProviderNotConfiguredError) throw e;
      sourceRef = null;
    }

    // A sign-in that could not be started has no URL to hand over and no identifier to
    // protect: there is nothing a decoy would be hiding.
    if (auth.challenge === 'redirect' && !authorizationUrl) {
      throw new ProviderNotConfiguredError(
        cfg.foundational.provider,
        'the identity provider could not start a sign-in',
      );
    }

    const reference = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + settings.challengeTtlSeconds * 1000).toISOString();
    await this.store.put({
      referenceHash: hashReference(reference),
      identifierHash,
      countryCode: cfg.countryCode,
      subnationalUnit: req.subnationalUnit,
      sourceRef,
      createdAt: now.toISOString(),
      expiresAt,
    });

    return {
      status: 'started',
      reference,
      expiresAt,
      challenge:
        auth.challenge === 'redirect'
          ? { type: 'redirect', authorizationUrl: authorizationUrl as string }
          : { type: 'otp' },
    };
  }

  async complete(
    cfg: CountryConfig,
    req: SelfEnrolmentCompleteRequest,
  ): Promise<SelfEnrolmentCompletion> {
    const auth = this.authenticationFor(cfg);
    if (!SelfEnrolmentService.enabledFor(cfg) || !auth) {
      throw new Error('self-enrolment is not enabled for this jurisdiction');
    }
    const notVerified = (detail: string, subnationalUnit?: string): SelfEnrolmentCompletion => ({
      outcome: { status: 'not_verified' },
      internal: { countryCode: cfg.countryCode, subnationalUnit, detail, ownerAuthenticated: false },
    });

    // Consumed first, and consumed whatever follows. A reference is good for one attempt: a
    // wrong code spends it, so guessing a code means starting again, and starting again is
    // what the per-identifier cap counts.
    const pending = await this.store.take(hashReference(req.reference));
    if (!pending) return notVerified('UNKNOWN_REFERENCE');
    const unit = pending.subnationalUnit;
    if (pending.countryCode !== cfg.countryCode) return notVerified('REFERENCE_FOR_ANOTHER_JURISDICTION', unit);
    if (Date.parse(pending.expiresAt) <= this.now().getTime()) return notVerified('REFERENCE_EXPIRED', unit);
    if (pending.sourceRef === null) return notVerified('NO_CHALLENGE_AT_SOURCE', unit);

    const keys = this.identifierKeys(cfg, auth);
    const malformed = this.checkIdentifiers(req.identifiers, [...keys, auth.proofInput]);
    if (malformed) return notVerified(malformed, unit);
    // The challenge was issued for one identifier. Presenting it with another is somebody
    // trying to spend a code sent to their own phone on a different person's number.
    if (this.identifierHash(cfg, req.identifiers, keys) !== pending.identifierHash) {
      return notVerified('REFERENCE_FOR_ANOTHER_IDENTIFIER', unit);
    }

    let result: IssueResidencyResult;
    try {
      result = await this.residency.issue(cfg, {
        countryCode: cfg.countryCode,
        // The unit claimed at start, not one named now: the pending record is what was
        // challenged, and a completion cannot quietly move it.
        subnationalUnit: unit,
        identifiers: req.identifiers,
        challengeRef: pending.sourceRef,
        holderId: req.holderId,
        residenceSince: req.residenceSince,
        intentToReside: req.intentToReside,
        address: req.address,
        addressVerification: req.addressVerification,
        channel: 'self_service',
        ...(cfg.enrolment.selfService.faceMatch === 'required'
          ? { ownerStepUp: this.faceMatchStepUp(cfg, req.identifiers, keys, req.faceCapture) }
          : {}),
      });
    } catch (e) {
      if (e instanceof ProviderNotConfiguredError) throw e;
      return notVerified(`SOURCE_ERROR: ${(e as Error).message}`, unit);
    }

    const base = { countryCode: cfg.countryCode, subnationalUnit: unit };
    switch (result.status) {
      case 'issued':
        return {
          outcome: { status: 'issued', residentId: result.residentId, credential: result.credentialJwt },
          internal: {
            ...base,
            ownerAuthenticated: true,
            record: result.record,
            ...(result.addressChecks ? { addressChecks: result.addressChecks } : {}),
            ...(result.stepUp
              ? { faceMatch: { matched: true, source: result.stepUp.source, livenessChecked: true } }
              : {}),
          },
        };
      case 'exists':
        return {
          outcome: { status: 'exists', residentId: result.residentId },
          internal: { ...base, ownerAuthenticated: true, record: result.record },
        };
      case 'challenge':
        // The source wants another factor. Nothing has been proved.
        return notVerified('SOURCE_REQUIRES_ANOTHER_CHALLENGE', unit);
      case 'pending':
        // Ownership was proved and nothing was decided. Said as it is, so the applicant is
        // not told they were refused for an authority being slow.
        return {
          outcome: { status: 'pending', reason: result.reason },
          internal: { ...base, detail: result.reason, ownerAuthenticated: true, addressChecks: result.addressChecks },
        };
      case 'rejected':
        if (!result.ownerAuthenticated) return notVerified(result.reason, unit);
        return {
          outcome: {
            status: 'refused',
            reason: result.reason,
            reference: result.reference,
            appealPath: result.appealPath,
            humanReview: cfg.residency.humanReview,
            // A face match that was not passed is the one refusal here a desk resolves, where
            // an officer compares the person to the record instead.
            ...(result.reason === SELF_SERVICE_FACE_MATCH_UNAVAILABLE && cfg.enrolment.deskPath
              ? { desk: cfg.enrolment.deskPath }
              : {}),
          },
          internal: {
            ...base,
            detail: result.reason,
            ownerAuthenticated: true,
            ...(result.addressChecks ? { addressChecks: result.addressChecks } : {}),
            ...(result.stepUpFailure
              ? { faceMatch: { matched: false, source: result.stepUpFailure.source, reason: result.stepUpFailure.reason } }
              : {}),
          },
        };
    }
  }

  /** Housekeeping: expired challenges, and attempts older than the window that counts them. */
  async purge(): Promise<number> {
    const now = this.now();
    return this.store.purge(now, new Date(now.getTime() - DAY_MS));
  }
}
