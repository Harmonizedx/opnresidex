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
 * The config-driven adapters (GENERIC_REST, GENERIC_XML, DATASET_FILE) are deliberately
 * absent. A config-driven source with a real two-step challenge becomes eligible when an
 * adapter can describe and verify that step. See ADR-0019 section 3.
 *
 * An adapter for a particular identity scheme lives outside the core and makes this statement
 * itself, in its module (`adapter-module.ts`, ADR-0023). It is the same statement held to
 * the same two tests, kept beside the implementation it is about; what is listed HERE is
 * only what the core's own adapters can do.
 */
import {
  OwnerAuthentication,
  adapterModuleFor,
  installedAdapterModules,
} from './adapter-module';

export type { OwnerAuthentication, OwnerChallengeKind } from './adapter-module';

/**
 * A sign-in at an OpenID Provider: it authenticates the person and releases their
 * authoritative identifier in the same exchange. Nothing is typed, so there is nothing to
 * mistype on somebody else's behalf. Exported so a module that is an alias for the OpenID
 * Connect adapter states the same thing rather than a copy of it.
 */
export const OIDC_OWNER_AUTHENTICATION: OwnerAuthentication = { challenge: 'redirect', proofInput: 'code' };

/** What the core's own adapters can do. */
const OWNER_AUTHENTICATING: Record<string, OwnerAuthentication> = {
  OIDC: OIDC_OWNER_AUTHENTICATION,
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
  return OWNER_AUTHENTICATING[providerCode] ?? adapterModuleFor(providerCode)?.ownerAuthentication;
}

/**
 * The provider codes that qualify, for an error message that names them. A function, not a
 * constant: which adapters are installed is known when it is asked, not when this loads.
 */
export function ownerAuthenticatingProviders(): string[] {
  return [
    ...Object.keys(OWNER_AUTHENTICATING),
    ...installedAdapterModules()
      .filter((m) => m.ownerAuthentication)
      .map((m) => m.code),
  ];
}
