// SPDX-License-Identifier: Apache-2.0
/**
 * Writing and reading the consent grant under a service's minimum residence level
 * (ADR-0019 s.8).
 *
 * The decision is `core/sso/service-access.ts`. This is the small part that touches the
 * OpenID provider's grant, kept out of the controller so that the sign-in end-to-end test
 * drives the same code a real consent does.
 */
import type { ServiceAccess, ServiceDeclaration } from '../core/sso/service-access';
import { scopesUnderMinimum } from '../core/sso/service-access';

/** The part of the provider's Grant this reads and writes. */
export interface ScopedGrant {
  addOIDCScope(scope: string): void;
  rejectOIDCScope(scope: string): void;
  getOIDCScope(): string;
  getRejectedOIDCScope(): string;
}

const split = (scope: string): string[] => scope.split(' ').filter(Boolean);

/**
 * Put the requested scopes on a grant: granted, or -- for the service's sector scope where
 * the resident is below its minimum -- rejected.
 *
 * Rejected and not merely left off. The provider asks for consent again whenever a requested
 * scope is neither granted nor rejected, so a scope left off would send the resident round
 * the consent page for ever. Rejecting it records that the question was put and answered.
 */
export function writeScopes(
  grant: ScopedGrant,
  requested: string,
  rp: ServiceDeclaration | undefined,
  access: ServiceAccess,
): { granted: string[]; withheld: string[] } {
  const { granted, withheld } = scopesUnderMinimum(split(requested), rp, access);
  if (granted.length) grant.addOIDCScope(granted.join(' '));
  if (withheld.length) grant.rejectOIDCScope(withheld.join(' '));
  return { granted, withheld };
}

/**
 * Whether an existing grant still says what the service's minimum says today.
 *
 * False when it grants the sector scope to a resident now below the minimum, and when it
 * withholds the sector scope from a resident who now reaches it. Such a grant is not reused:
 * the first would let a stale consent outlive the bar, the second would keep a resident out
 * after they had done what was asked of them.
 */
export function grantAgreesWithAccess(
  grant: Pick<ScopedGrant, 'getOIDCScope' | 'getRejectedOIDCScope'>,
  rp: ServiceDeclaration,
  access: ServiceAccess,
): boolean {
  const sectorGranted = split(grant.getOIDCScope()).includes(rp.sector);
  const sectorWithheld = split(grant.getRejectedOIDCScope()).includes(rp.sector);
  if (!access.meetsMinimum && sectorGranted) return false;
  if (access.meetsMinimum && sectorWithheld) return false;
  return true;
}
