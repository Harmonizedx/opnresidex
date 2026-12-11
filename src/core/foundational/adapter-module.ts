// SPDX-License-Identifier: Apache-2.0
import type { ProviderAssuranceMapping } from '../assurance/profile';
import type { FoundationalProvider } from './types';

/**
 * A foundational adapter, as something that can be installed from OUTSIDE the core (ADR-0023).
 *
 * The core ships the adapters that are about no scheme in particular: a REST call, a SOAP
 * call, an imported file, an OpenID Connect sign-in, a mock. An adapter for a particular
 * identity scheme -- a country's national identifier, a named identity platform -- lives
 * outside `src/core` and describes itself with one of these. The core then knows a provider
 * code only as a key it looks up, and names no country and no scheme in its own code.
 *
 * Everything the core used to hold in tables keyed by provider code travels with the adapter:
 * how to build it, whether it authenticates the owner of an identifier, and its ORCS s.8.1
 * assurance mapping. That keeps a statement about a scheme beside the code that implements
 * the scheme, which is where a reviewer of either will look.
 */

export type ProviderFactory = (pepper?: string) => FoundationalProvider;

// Declared here, and re-exported by `owner-authentication.ts`, because a module states it
// and that file reads the catalogue: the type has to sit on the side neither depends on.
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

export interface FoundationalAdapterModule {
  /** The provider code a jurisdiction's configuration names. */
  code: string;
  /** Build the adapter. Must close over NOTHING: see `installAdapterModule`. */
  create: ProviderFactory;
  /**
   * Set only when the adapter's implementation authenticates the OWNER of the identifier at
   * the source, by the two tests in `owner-authentication.ts`. This is a claim about the
   * code beside it and never about a configuration; a jurisdiction's
   * `foundational.authenticatesApplicant` cannot stand in for it (ADR-0019 s.3).
   */
  ownerAuthentication?: OwnerAuthentication;
  /** The ORCS s.8.1 mapping for what a success from this adapter establishes. */
  assuranceMapping?: ProviderAssuranceMapping;
}

const CATALOGUE = new Map<string, FoundationalAdapterModule>();

/**
 * Install an adapter module for this process.
 *
 * Process-wide, which the provider registry deliberately is NOT: a factory registered on a
 * registry may close over one deployment's upstream client and pepper, and a global map
 * would hand it to every other registry in the process. A module is different in kind. It
 * is a constant -- a code, a constructor call, facts about a scheme -- so sharing it shares
 * nothing. Do not install a module whose `create` closes over deployment state; register
 * that on the registry instead.
 *
 * Installing the same module again is a no-op, so every entry point may install what it
 * needs without coordinating. A DIFFERENT module under a code already taken is refused: two
 * adapters answering to one code would make what a configuration means depend on import
 * order.
 */
export function installAdapterModule(module: FoundationalAdapterModule): void {
  const existing = CATALOGUE.get(module.code);
  if (existing === module) return;
  if (existing) {
    throw new Error(
      `a foundational adapter is already installed under the code "${module.code}"; ` +
        'a provider code names exactly one adapter',
    );
  }
  CATALOGUE.set(module.code, module);
}

/** The installed module for a provider code, if any. */
export function adapterModuleFor(code: string): FoundationalAdapterModule | undefined {
  return CATALOGUE.get(code);
}

/** Every installed module, in the order installed. */
export function installedAdapterModules(): FoundationalAdapterModule[] {
  return [...CATALOGUE.values()];
}
