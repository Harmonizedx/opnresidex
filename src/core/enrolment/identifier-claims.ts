// SPDX-License-Identifier: Apache-2.0
import { createHmac } from 'node:crypto';
import { CountryConfig } from '../config/country-config';

/**
 * What an applicant may say about which identifier they are enrolling, and how that claim is
 * remembered without the identifier itself being kept.
 *
 * Shared by the two routes a person reaches with no operator credential: self-enrolment
 * (ADR-0019) and applications (ADR-0021). Both take an identifier from an anonymous caller,
 * both must not store it, and both cap how often one identifier may be named.
 */

/**
 * The inputs an applicant may send: declared by the jurisdiction, required, and not a secret.
 *
 * Optional inputs are excluded on purpose. The attempt cap is keyed on the identifier, and
 * an optional field the source ignores would be a free parameter for stepping round it.
 * `exclude` names an input that carries proof rather than identity (a one-time code).
 */
export function declaredIdentifierKeys(cfg: CountryConfig, exclude?: string): string[] {
  return cfg.foundational.inputs
    .filter((i) => i.required && !i.secret && i.key !== exclude)
    .map((i) => i.key);
}

/** A reason when the bundle is not exactly the expected keys, each a non-empty string. */
export function checkIdentifierBundle(
  identifiers: Record<string, string>,
  expected: string[],
): 'UNEXPECTED_IDENTIFIER' | 'MISSING_IDENTIFIER' | undefined {
  const unexpected = Object.keys(identifiers).filter((k) => !expected.includes(k));
  if (unexpected.length) return 'UNEXPECTED_IDENTIFIER';
  for (const key of expected) {
    const value = identifiers[key];
    if (typeof value !== 'string' || !value.trim()) return 'MISSING_IDENTIFIER';
  }
  return undefined;
}

/**
 * Keyed hash of the identifier a request is about.
 *
 * Only the FIRST declared identifier: that is the number the request is made on behalf of,
 * and a corroborating field beside it (a date of birth) must not be a way to obtain a fresh
 * allowance for the same person, nor a way for the same person to look like two.
 *
 * `scope` separates the routes, so a hash held by one is not a lookup key into the other.
 * Keyed with the deployment pepper: foundational identifiers are low-entropy, and an unkeyed
 * hash of one is the identifier to anybody willing to enumerate.
 */
export function identifierClaimHash(
  pepper: string,
  scope: string,
  cfg: CountryConfig,
  identifiers: Record<string, string>,
  keys: string[],
): string | undefined {
  if (!keys.length) return undefined;
  const primary = (identifiers[keys[0]] ?? '').trim();
  return createHmac('sha256', pepper)
    .update(`${scope}:${cfg.countryCode}:${cfg.foundational.provider}:${primary}`)
    .digest('hex');
}
