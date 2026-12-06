// SPDX-License-Identifier: Apache-2.0
/**
 * Which foundational adapters authenticate the OWNER of an identifier at the source.
 *
 * ## Why this is code and not configuration
 *
 * `foundational.authenticatesApplicant` is a declaration a jurisdiction makes in YAML. Set on
 * a source that only performs a lookup, it labels a lookup as owner proof. At an enrolment
 * desk that mistake is partly covered by the operator who is looking at the person. On a
 * route nobody attends, nothing covers it: a register anyone can enrol into with a number
 * they found.
 *
 * So eligibility for an unattended channel is a property the ADAPTER has, stated here, where
 * a change to it is a code change somebody reviews. An adapter is listed only when both of
 * these are true of its implementation, not of what a config says about it:
 *
 *   1. its challenge is issued by the source FOR the identifier being enrolled, or the source
 *      itself releases the identifier of the person it just authenticated; and
 *   2. `verify()` cannot succeed without the source confirming that challenge.
 *
 * The config-driven adapters (GENERIC_REST, GENERIC_XML, DATASET_FILE), the NIN adapter and
 * the illustrative Aadhaar adapter are deliberately absent. A config-driven source with a
 * real two-step challenge becomes eligible when an adapter can describe and verify that step.
 * See ADR-0019 section 3.
 */

/** How the owner proves themselves, which decides what a completion has to carry. */
export type OwnerChallengeKind =
  /** A one-time code the source delivers to the device registered against the identity. */
  | 'otp'
  /** A sign-in at the source, which redirects back with an authorization code. */
  | 'redirect';

export interface OwnerAuthentication {
  challenge: OwnerChallengeKind;
  /**
   * The identifier key that carries the proof on completion: the one-time code, or the
   * authorization code. A completion without it is not an authentication at all, and for
   * some sources `verify()` would then fall back to a weaker check, so the channel requires
   * it before the source is asked anything.
   */
  proofInput: string;
}

const OWNER_AUTHENTICATING: Record<string, OwnerAuthentication> = {
  // The code goes to the contact on the authoritative record, and the auth call is
  // correlated with it by a transaction id MOSIP checks.
  MOSIP_IDA: { challenge: 'otp', proofInput: 'otp' },
  // The provider authenticates the person and releases their authoritative identifier in the
  // same exchange. Nothing is typed, so there is nothing to mistype on somebody else's behalf.
  OIDC: { challenge: 'redirect', proofInput: 'code' },
  ESIGNET: { challenge: 'redirect', proofInput: 'code' },
};

/** The development stand-in. Exercises the whole channel without a live source. */
const MOCK: OwnerAuthentication = { challenge: 'otp', proofInput: 'otp' };

/**
 * What a provider code can do, or `undefined` when it cannot authenticate an owner.
 *
 * `MOCK` qualifies only outside production and only when its config simulates an
 * owner-authenticating source. It is the one case that reads configuration, because the mock
 * has no source to be a property of.
 */
export function ownerAuthenticationOf(
  providerCode: string,
  opts: { authenticatesApplicant?: boolean; production?: boolean } = {},
): OwnerAuthentication | undefined {
  if (providerCode === 'MOCK') {
    const production = opts.production ?? process.env.NODE_ENV === 'production';
    return !production && opts.authenticatesApplicant === true ? MOCK : undefined;
  }
  return OWNER_AUTHENTICATING[providerCode];
}

/** The provider codes that qualify, for an error message that names them. */
export const OWNER_AUTHENTICATING_PROVIDERS: readonly string[] = Object.keys(OWNER_AUTHENTICATING);
