// SPDX-License-Identifier: Apache-2.0
/**
 * What a service requires of a resident, and what follows when the resident falls short
 * (ADR-0019 s.8).
 *
 * The register exists so that services can be delivered, and services do not all need the
 * same thing. A clinic may need to know only that somebody is on the register; a subsidy
 * programme may need a residence an officer or a ward attested. A jurisdiction says which,
 * per relying party, as `minimumResidenceLevel`. That declaration is what lets it open an
 * unattended enrolment channel without lowering the bar for the services where the bar
 * matters: somebody enrolled at a low level reaches the first kind and is told what the
 * second needs.
 *
 * Three rules, all here so that the page a resident sees, the grant that is written and the
 * claims that are released cannot disagree about them:
 *
 *   1. Below the minimum, sign-in still succeeds. Lacking a sufficient residence does not
 *      lock a person out of their account, or out of the page that tells them why.
 *   2. What is withheld is that service's SECTOR scope, and nothing else. The sector scope
 *      is the service's entitlement to act for the resident in its own domain; identity and
 *      consented profile are not what the minimum is about.
 *   3. `residence_level` and `residence_method` go to a relying party that declared a
 *      minimum, and to no other. A service with no bar has no use for them, and claims stay
 *      specific to the audience that needs them.
 *
 * A service is never the judge of residence. Nothing here reads anything a relying party
 * sent: the minimum is the jurisdiction's declaration and the level is the register's record.
 */
import type { CountryConfig, RelyingPartyConfig } from '../config/country-config';
import {
  RESIDENCE_LEVEL_RANK,
  ResidenceAssuranceLevel,
  ResidenceEvidenceMethod,
} from '../proofing/residence';

/** The part of a resident's record this decision reads. */
export interface ResidenceOnRecord {
  residence?: { assuranceLevel?: ResidenceAssuranceLevel; method?: ResidenceEvidenceMethod };
}

/** The part of a relying party's declaration this decision reads. */
export type ServiceDeclaration = Pick<RelyingPartyConfig, 'clientId' | 'sector' | 'minimumResidenceLevel'>;

export interface ServiceAccess {
  /** The level the service requires, when the jurisdiction declared one. */
  minimum?: ResidenceAssuranceLevel;
  /** The level on the resident's record. A record with none is RAL0. */
  level: ResidenceAssuranceLevel;
  method?: ResidenceEvidenceMethod;
  /** True where no minimum is declared, and where the record reaches it. */
  meetsMinimum: boolean;
}

/** Where a resident stands against what one service requires. */
export function serviceAccessFor(
  rp: ServiceDeclaration | undefined,
  record: ResidenceOnRecord | undefined | null,
): ServiceAccess {
  const level = record?.residence?.assuranceLevel ?? 'RAL0';
  const method = record?.residence?.method;
  const minimum = rp?.minimumResidenceLevel;
  const meetsMinimum = !minimum || RESIDENCE_LEVEL_RANK[level] >= RESIDENCE_LEVEL_RANK[minimum];
  return { ...(minimum ? { minimum } : {}), level, ...(method ? { method } : {}), meetsMinimum };
}

/**
 * Split the scopes a sign-in asked for into what may be granted and what is withheld.
 *
 * Only the service's own sector scope can be withheld, and only when the resident is below
 * its minimum. Order is preserved, so the consent page lists what the request listed.
 */
export function scopesUnderMinimum(
  requested: string[],
  rp: ServiceDeclaration | undefined,
  access: ServiceAccess,
): { granted: string[]; withheld: string[] } {
  if (!rp || access.meetsMinimum) return { granted: [...requested], withheld: [] };
  return {
    granted: requested.filter((s) => s !== rp.sector),
    withheld: requested.filter((s) => s === rp.sector),
  };
}

/**
 * The residence claims a relying party is told at sign-in: both for one that declared a
 * minimum, none for one that did not.
 */
export function residenceClaimsFor(
  rp: ServiceDeclaration | undefined,
  record: ResidenceOnRecord | undefined | null,
): { residence_level?: ResidenceAssuranceLevel; residence_method?: ResidenceEvidenceMethod } {
  if (!rp?.minimumResidenceLevel) return {};
  const access = serviceAccessFor(rp, record);
  return { residence_level: access.level, ...(access.method ? { residence_method: access.method } : {}) };
}

/**
 * Whether a relying party may send an unenrolled person into self-enrolment from its own
 * sign-in. True only where the jurisdiction enabled the channel and listed this service.
 */
export function isEntryPoint(cfg: CountryConfig, clientId: string): boolean {
  const self = cfg.enrolment.selfService;
  return (
    self.enabled &&
    self.entryPoints.includes(clientId) &&
    cfg.oidc.relyingParties.some((rp) => rp.clientId === clientId)
  );
}

/** The jurisdiction that declared a relying party, and the declaration. */
export function findRelyingParty(
  configs: CountryConfig[],
  clientId: string,
): { cfg: CountryConfig; rp: RelyingPartyConfig } | undefined {
  for (const cfg of configs) {
    const rp = cfg.oidc.relyingParties.find((r) => r.clientId === clientId);
    if (rp) return { cfg, rp };
  }
  return undefined;
}
