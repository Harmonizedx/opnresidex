// SPDX-License-Identifier: Apache-2.0
import {
  FoundationalProvider,
  FoundationalVerificationInput,
  FoundationalVerificationResult,
  ProviderConfig,
} from '../types';
import { identifierNamespace, tokenizeSubject } from '../util';
import { requireSubjectPepper } from '../subject-pepper';
import { randomBytes } from 'node:crypto';

/**
 * The code the mock "delivers". Fixed and published, which is the point: it lets a test or a
 * demo complete a challenge, and it is why the mock is never an owner-authenticating source
 * in production (see `ownerAuthenticationOf`).
 */
export const MOCK_ONE_TIME_CODE = '123456';

/**
 * Deterministic mock foundational provider.
 *
 * Purpose: let a state pilot, a hackathon, or a CI pipeline run the ENTIRE
 * residency + credential + SSO stack end to end with zero dependency on a live,
 * paid national ID API. Any identifier whose primary value ends in an even digit
 * "verifies"; odd fails. This is only ever wired up when config sets
 * `foundational.provider: MOCK`.
 *
 * With `authenticatesApplicant: true` it also simulates a source that authenticates the
 * owner: `initiateChallenge()` issues a reference for an identifier it would verify, and a
 * `verify()` naming one of those references succeeds only with `MOCK_ONE_TIME_CODE`. A
 * `verify()` naming no issued reference behaves exactly as it always has, so an operator
 * route that never asked for a challenge is unchanged.
 */
export class MockAdapter implements FoundationalProvider {
  readonly code = 'MOCK';
  private pepper: string;
  private authenticatesApplicant = false;
  constructor(pepper = requireSubjectPepper()) {
    this.pepper = pepper;
  }

  private identifierType?: string;
  /** Challenges this instance issued, by reference, with the identifier each was issued for. */
  private issued = new Map<string, string>();

  /**
   * Present only when the mock simulates an owner-authenticating source. Assigned in
   * `init()` rather than declared as a method, because callers decide whether a provider is
   * two-step by whether this exists, and a lookup-only mock must not look like one.
   */
  initiateChallenge?: FoundationalProvider['initiateChallenge'];

  init(config: ProviderConfig): void {
    this.authenticatesApplicant = config.authenticatesApplicant === true;
    this.identifierType = config.identifierType;
    this.initiateChallenge = this.authenticatesApplicant
      ? async (input) => {
          const primary = MockAdapter.primaryOf(input);
          // A source cannot send a code to somebody it does not hold.
          if (!MockAdapter.matches(primary)) throw new Error('MOCK_NO_MATCH');
          const challengeRef = `mock_${randomBytes(12).toString('hex')}`;
          this.issued.set(challengeRef, primary);
          return { type: 'otp' as const, channel: 'sms', challengeRef };
        }
      : undefined;
  }

  private static primaryOf(input: FoundationalVerificationInput): string {
    // The one-time code is proof, not an identifier, wherever it sits in the bundle.
    const entry = Object.entries(input.identifiers).find(([key]) => key !== 'otp');
    return entry?.[1] ?? '';
  }

  private static matches(primary: string): boolean {
    return Number(primary.replace(/\D/g, '').slice(-1) || '1') % 2 === 0;
  }

  async verify(
    input: FoundationalVerificationInput,
  ): Promise<FoundationalVerificationResult> {
    const primary = MockAdapter.primaryOf(input);
    const ok = MockAdapter.matches(primary);

    if (!ok) {
      return {
        verified: false,
        providerCode: this.code,
        assuranceLevel: 'none',
        reason: 'MOCK_NO_MATCH',
      };
    }

    // A reference this instance issued is a real challenge: single-use, tied to the
    // identifier it was issued for, and redeemed only by the code.
    const issuedFor = input.challengeRef ? this.issued.get(input.challengeRef) : undefined;
    if (input.challengeRef && issuedFor !== undefined) {
      this.issued.delete(input.challengeRef);
      if (issuedFor !== primary || input.identifiers.otp !== MOCK_ONE_TIME_CODE) {
        return {
          verified: false,
          providerCode: this.code,
          assuranceLevel: 'none',
          reason: 'MOCK_CHALLENGE_NOT_REDEEMED',
        };
      }
    }

    return {
      verified: true,
      providerCode: this.code,
      assuranceLevel: 'verified',
      // Honour the same binding contract as real adapters: a mock "authenticatesApplicant"
      // config simulates an owner-authenticating source; otherwise the mock is a bare
      // lookup and attests no binding.
      applicantBinding: this.authenticatesApplicant
        ? {
            method: 'authoritative_authentication',
            ref: input.challengeRef,
            verifiedAt: new Date().toISOString(),
          }
        : undefined,
      identity: {
        subjectRef: tokenizeSubject(identifierNamespace({ code: this.code, identifierType: this.identifierType }), primary, this.pepper),
        fullName: (input.identifiers.fullName as string) ?? 'Amina Test Citizen',
        givenName: (input.identifiers.givenName as string) ?? 'Amina',
        familyName: (input.identifiers.familyName as string) ?? 'Test',
        dateOfBirth: (input.identifiers.dateOfBirth as string) ?? '1990-01-01',
        gender: 'F',
        phone: (input.identifiers.phone as string) ?? '+2348000000000',
        // Simulate a record that carries residence AND origin, so the demo can prove the
        // engine uses only residence and never origin as proof-of-residence evidence.
        residenceAdminUnit: (input.identifiers.residenceUnit as string) ?? undefined,
        originAdminUnit: (input.identifiers.originUnit as string) ?? undefined,
      },
    };
  }
}
