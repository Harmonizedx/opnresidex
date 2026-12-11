// SPDX-License-Identifier: Apache-2.0
import { ResidenceAddress } from './address';
import { ResidenceEvidence, reconcileUnit } from './residence';

/**
 * Address verification, as a port to an outside authority (ADR-0022).
 *
 * Whether a person lives where they say is a question somebody outside this deployment can
 * sometimes answer: a population or address register, a utility that bills them there, a
 * provider that watched their phone dwell at the place. This module asks, and reads an
 * attestation. It is the same shape as the biometric matcher next door and the foundational
 * adapters: an interface, a mock, and a configuration-driven HTTP adapter, so onboarding an
 * authority is configuration and never code.
 *
 * What it deliberately is NOT:
 *
 *  - It does not geocode, resolve a location code, hold a gazetteer, or decide whether two
 *    address strings name one place. `address.ts` declines those problems on purpose.
 *  - It does not bind the applicant to an identity. It answers WHERE, never WHO, and it is
 *    asked only after ownership is established.
 *  - It does not keep a location. A capture is forwarded to the authority and exists nowhere
 *    else; the attestation type below has no coordinate field, so there is nothing for a
 *    store, a log or a credential to carry.
 *
 * FAIL-CLOSED, as the biometric matcher is: an error, a timeout, a non-2xx or a malformed
 * answer is a non-match with a reason. "We could not confirm" must be impossible to confuse
 * with "confirmed". It is also never a refusal on its own: the evidence simply does not
 * count, and the residence policy decides on what remains.
 */

/**
 * What an authority attests. Each kind becomes the residence evidence method of the same
 * name, so what the answer is worth is decided by the kind and the jurisdiction's ceiling
 * for it, never by who the authority is.
 *
 * `address_register_match` -- it holds a link between this PERSON and the address or unit.
 * `observed_presence` -- it observed a DEVICE at the place repeatedly over a period.
 * `geospatial_match` -- one location capture falls inside the claimed unit's boundary.
 */
export type AddressVerdictKind = 'address_register_match' | 'observed_presence' | 'geospatial_match';

export const ADDRESS_VERDICT_KINDS: readonly AddressVerdictKind[] = [
  'address_register_match',
  'observed_presence',
  'geospatial_match',
];

/**
 * A location capture. A SAMPLE, like a biometric probe: sent to the authority, never stored,
 * logged, audited or returned.
 */
export interface LocationSample {
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
  /** ISO instant the capture was taken, by the capturing device's account. */
  capturedAt?: string;
}

/** What the enrolment channel may hand the port: samples and references, never evidence. */
export interface AddressCheckInput {
  /** The authority's own reference for an observation or capture it already holds. */
  reference?: string;
  location?: LocationSample;
}

export interface AddressQuestion extends AddressCheckInput {
  /**
   * The identifiers the identity source verified for this applicant. Only the ones a
   * request template names leave the deployment.
   */
  identifiers: Record<string, string>;
  /** The unit residence is claimed in: the deployment's own unit code. */
  claimedUnit: string;
  /** That unit's display name, for an authority that knows names and not codes. */
  claimedUnitName?: string;
  /** The address claimed, where one was. */
  address?: ResidenceAddress;
}

/** The authority's answer. Note what is absent: no coordinates, no address of its own. */
export interface AddressVerdict {
  kind: AddressVerdictKind;
  matched: boolean;
  /** The authority's name, for the record. */
  authority: string;
  /** The unit the authority places the person or location in, as it reported it. */
  reportedUnit?: string;
  /** The authority confirmed the address it was asked about. Only then does it count as one. */
  addressConfirmed?: boolean;
  /** The authority's own date for the answer. Absent means undated, which is stale. */
  asOf?: string;
  /** When residence began, only where the authority says so. */
  since?: string;
  /** The authority's reference for this answer. */
  ref?: string;
  /** Set when `matched` is false: no match, input missing, or the service failed. */
  reason?: string;
}

export interface AddressAuthority {
  /** The jurisdiction's name for this authority in its configuration. */
  readonly id: string;
  /** The one kind of answer this authority gives. */
  readonly attests: AddressVerdictKind;
  /** Implementations must fail closed: every failure resolves to `matched: false`. */
  verify(question: AddressQuestion): Promise<AddressVerdict>;
}

/**
 * Turn an authority's answer into residence evidence, or nothing.
 *
 * Nothing when it did not match. The unit is reconciled to the deployment's own taxonomy
 * exactly as an operator's evidence is, and left undefined when it cannot be -- an unmapped
 * locality must not pass a unit check. The address is attached only when the authority
 * confirmed the one it was asked about, and it is the CLAIMED address that is attached: the
 * register never stores anything more precise than what the applicant claimed.
 */
export function evidenceFromVerdict(
  verdict: AddressVerdict,
  ctx: {
    units: Array<{ code: string; name: string; iso3166_2?: string }>;
    countryCode?: string;
    claimedAddress?: ResidenceAddress;
  },
): ResidenceEvidence | undefined {
  if (!verdict.matched) return undefined;
  const evidence: ResidenceEvidence = {
    method: verdict.kind,
    source: verdict.authority,
    adminUnit: reconcileUnit(ctx.units, verdict.reportedUnit, ctx.countryCode),
  };
  if (verdict.reportedUnit) evidence.reportedUnit = verdict.reportedUnit;
  if (verdict.asOf) evidence.asOf = verdict.asOf;
  if (verdict.since) evidence.since = verdict.since;
  if (verdict.ref) evidence.ref = verdict.ref;
  if (verdict.addressConfirmed === true && ctx.claimedAddress) evidence.address = ctx.claimedAddress;
  return evidence;
}

// ---------------------------------------------------------------------------
// Development / test authority.
// ---------------------------------------------------------------------------

/**
 * Deterministic stand-in. It matches only when the request's `reference` is the agreed marker
 * `resident-of:<unit>` for the unit being claimed, so both paths can be exercised without an
 * outside service. The marker stands for "the authority said yes"; it is not verification.
 * Refuses to construct when NODE_ENV=production.
 */
export class MockAddressAuthority implements AddressAuthority {
  constructor(
    readonly id: string,
    readonly attests: AddressVerdictKind,
    private readonly source = 'mock-address-authority',
    private readonly now: () => Date = () => new Date(),
  ) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('MockAddressAuthority must not be used in production: configure a real address authority.');
    }
  }

  async verify(question: AddressQuestion): Promise<AddressVerdict> {
    const matched = question.reference === `resident-of:${question.claimedUnit}`;
    if (!matched) return { kind: this.attests, matched: false, authority: this.source, reason: 'NO_MATCH' };
    return {
      kind: this.attests,
      matched: true,
      authority: this.source,
      reportedUnit: question.claimedUnit,
      addressConfirmed: question.address != null,
      asOf: this.now().toISOString(),
      ref: `mock-${this.id}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Bring-your-own authority over HTTP.
// ---------------------------------------------------------------------------

export type AddressAuthorityProviderCode = 'MOCK' | 'GENERIC_HTTP';

export interface AddressAuthorityConfig {
  id: string;
  provider: AddressAuthorityProviderCode;
  attests: AddressVerdictKind;
  /** The authority's name for the record (or read from the response). Defaults to `id`. */
  source?: string;
  baseUrl?: string;
  timeoutMs?: number;
  auth?: {
    type: 'none' | 'apiKey' | 'bearer' | 'basic';
    headerName?: string;
    secretEnv?: string;
    usernameEnv?: string;
  };
  request?: {
    method?: 'POST' | 'GET';
    /** Path with placeholders (URL-encoded when filled). */
    path?: string;
    /** Flat JSON body with placeholders. */
    bodyTemplate?: Record<string, string>;
    headers?: Record<string, string>;
  };
  response?: {
    /** Where the yes/no lives, and the value that means yes (default `true`). */
    matchedFlag: { path: string; equals?: unknown };
    /** Dot-path to the unit the authority places the person in. */
    unitPath?: string;
    /** Where the authority says it confirmed the address asked about. */
    addressConfirmedFlag?: { path: string; equals?: unknown };
    asOfPath?: string;
    sincePath?: string;
    refPath?: string;
    /** Dot-path to the authority's own name, overriding `source`. */
    sourcePath?: string;
  };
}

/**
 * The placeholders a request template may carry.
 *
 * `{identifier:<name>}` -- an identifier the identity source verified, by its name.
 * `{unit}` `{unitName}` -- the claimed unit.
 * `{addressLines}` `{addressLine1}`..`{addressLine4}` `{postalCode}` -- the claimed address.
 * `{reference}` -- the authority's own reference, from the channel.
 * `{latitude}` `{longitude}` `{accuracyMeters}` `{capturedAt}` -- a location capture.
 */
const PLACEHOLDER = /\{(identifier:[A-Za-z0-9_.-]+|unit|unitName|addressLines|addressLine[1-4]|postalCode|reference|latitude|longitude|accuracyMeters|capturedAt)\}/g;

/** Placeholders whose absence means the question cannot be asked. The rest fill as empty. */
function isRequired(name: string): boolean {
  return (
    name.startsWith('identifier:') ||
    name === 'unit' ||
    name === 'reference' ||
    name === 'latitude' ||
    name === 'longitude'
  );
}

function valueFor(name: string, q: AddressQuestion): string | undefined {
  if (name.startsWith('identifier:')) return q.identifiers[name.slice('identifier:'.length)] || undefined;
  switch (name) {
    case 'unit':
      return q.claimedUnit || undefined;
    case 'unitName':
      return q.claimedUnitName;
    case 'addressLines':
      return q.address?.lines.join(', ');
    case 'postalCode':
      return q.address?.postalCode;
    case 'reference':
      return q.reference || undefined;
    case 'latitude':
      return q.location && Number.isFinite(q.location.latitude) ? String(q.location.latitude) : undefined;
    case 'longitude':
      return q.location && Number.isFinite(q.location.longitude) ? String(q.location.longitude) : undefined;
    case 'accuracyMeters':
      return q.location?.accuracyMeters != null ? String(q.location.accuracyMeters) : undefined;
    case 'capturedAt':
      return q.location?.capturedAt;
    default: {
      const line = /^addressLine([1-4])$/.exec(name);
      return line ? q.address?.lines[Number(line[1]) - 1] : undefined;
    }
  }
}

/** Every placeholder name used anywhere in a request template. */
function placeholdersOf(cfg: AddressAuthorityConfig): Set<string> {
  const used = new Set<string>();
  const scan = (s: string | undefined) => {
    for (const m of (s ?? '').matchAll(PLACEHOLDER)) used.add(m[1]);
  };
  scan(cfg.request?.path);
  for (const v of Object.values(cfg.request?.bodyTemplate ?? {})) scan(v);
  for (const v of Object.values(cfg.request?.headers ?? {})) scan(v);
  return used;
}

/**
 * What a declared authority is sent, by placeholder name, for the record of processing.
 * Naming an identifier in a request template is a decision to disclose it to that authority,
 * and the generated record says so in the jurisdiction's own configuration's words.
 */
export function addressAuthorityDisclosures(cfg: AddressAuthorityConfig): string[] {
  return [...placeholdersOf(cfg)].sort();
}

/**
 * Whether a declared authority is told who it is being asked about: its request names at
 * least one verified identifier. A MOCK is not asked about anybody.
 */
export function addressAuthorityAsksAboutPerson(cfg: AddressAuthorityConfig): boolean {
  return [...placeholdersOf(cfg)].some((p) => p.startsWith('identifier:'));
}

class InputMissing extends Error {}

function fill(template: string, q: AddressQuestion, encode: boolean): string {
  return template.replace(PLACEHOLDER, (_all, name: string) => {
    const v = valueFor(name, q);
    if (v == null || v === '') {
      if (isRequired(name)) throw new InputMissing(name);
      return '';
    }
    return encode ? encodeURIComponent(v) : v;
  });
}

function readAt(obj: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined),
      obj,
    );
}

/** A value the authority gave as a date, only when it really is one. Otherwise undated. */
function dateAt(body: unknown, path: string | undefined): string | undefined {
  if (!path) return undefined;
  const v = readAt(body, path);
  if (typeof v !== 'string' || !v || Number.isNaN(Date.parse(v))) return undefined;
  return v;
}

function stringAt(body: unknown, path: string | undefined): string | undefined {
  if (!path) return undefined;
  const v = readAt(body, path);
  if (typeof v === 'string' && v) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

function authHeaders(cfg: AddressAuthorityConfig): Record<string, string> {
  const auth = cfg.auth;
  if (!auth || auth.type === 'none') return {};
  const secret = auth.secretEnv ? process.env[auth.secretEnv] : undefined;
  if (!secret) throw new Error(`address authority secret ${auth.secretEnv ?? '<unset>'} is not set in the environment`);
  switch (auth.type) {
    case 'apiKey':
      return { [auth.headerName ?? 'x-api-key']: secret };
    case 'bearer':
      return { authorization: `Bearer ${secret}` };
    case 'basic': {
      const user = auth.usernameEnv ? process.env[auth.usernameEnv] : undefined;
      if (!user) throw new Error(`address authority username ${auth.usernameEnv ?? '<unset>'} is not set`);
      return { authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` };
    }
  }
}

/**
 * Why a configured authority could not give the kind of answer it is declared to give, or
 * `undefined` when it can. Shared by the adapter's constructor and by configuration load, so
 * a mis-declared authority is a refusal to start and not a surprise at the first enrolment.
 *
 * These are the checks that stay in code (ADR-0022 s.3, s.4): a jurisdiction chooses its
 * authority and what it attests, but it cannot declare an authority that is never told who
 * it is being asked about to be attesting a link to that person.
 */
export function addressAuthorityShapeError(cfg: AddressAuthorityConfig): string | undefined {
  if (cfg.provider !== 'GENERIC_HTTP') return undefined;
  const at = `address authority "${cfg.id}"`;
  if (!cfg.baseUrl) return `${at}: GENERIC_HTTP needs a baseUrl`;
  if (!cfg.response?.matchedFlag?.path) return `${at}: GENERIC_HTTP needs response.matchedFlag`;
  const used = placeholdersOf(cfg);
  const asksPerson = [...used].some((p) => p.startsWith('identifier:'));
  const hasReference = used.has('reference');
  const hasLocation = used.has('latitude') && used.has('longitude');
  if (cfg.attests === 'address_register_match' && !asksPerson) {
    return (
      `${at} attests address_register_match but its request carries no {identifier:<name>}. ` +
      'An authority that is not told who it is being asked about cannot attest a link to that person.'
    );
  }
  if (cfg.attests === 'observed_presence' && !asksPerson && !hasReference) {
    return (
      `${at} attests observed_presence but its request carries neither an {identifier:<name>} ` +
      'nor a {reference}, so its answer would not be about this applicant.'
    );
  }
  if (cfg.attests === 'geospatial_match' && !hasLocation && !hasReference) {
    return (
      `${at} attests geospatial_match but its request carries neither {latitude} and {longitude} ` +
      'nor a {reference}, so there is no capture for it to place.'
    );
  }
  if (!cfg.response.unitPath && !used.has('unit')) {
    return (
      `${at} neither reads a unit from the response (response.unitPath) nor is asked about one ` +
      '({unit} in the request), so its answer could never be reconciled to the claimed unit.'
    );
  }
  return undefined;
}

/**
 * Configuration-driven address authority over HTTP.
 *
 * What leaves the deployment is exactly what the request template names. A location capture
 * is substituted into the outbound request and exists nowhere else afterwards.
 */
export class GenericHttpAddressAuthority implements AddressAuthority {
  readonly id: string;
  readonly attests: AddressVerdictKind;

  constructor(
    private cfg: AddressAuthorityConfig,
    private fetchImpl: typeof fetch = fetch,
  ) {
    const problem = addressAuthorityShapeError(cfg);
    if (problem) throw new Error(problem);
    this.id = cfg.id;
    this.attests = cfg.attests;
  }

  async verify(question: AddressQuestion): Promise<AddressVerdict> {
    const req = this.cfg.request ?? {};
    const res = this.cfg.response!;
    const source = this.cfg.source ?? this.cfg.id;
    const fail = (reason: string): AddressVerdict => ({
      kind: this.attests,
      matched: false,
      authority: source,
      reason,
    });

    let body: unknown;
    try {
      const method = req.method ?? 'POST';
      const url = new URL(fill(req.path ?? '', question, true), this.cfg.baseUrl).toString();
      const jsonBody: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.bodyTemplate ?? {})) jsonBody[k] = fill(v, question, false);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers ?? {})) headers[k] = fill(v, question, false);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs ?? 8000);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: { 'content-type': 'application/json', ...authHeaders(this.cfg), ...headers },
          body: method === 'GET' ? undefined : JSON.stringify(jsonBody),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) return fail(`HTTP_${response.status}`);
      body = await response.json();
    } catch (e) {
      // An input the template needs was not supplied for this applicant: the question is not
      // asked at all. Everything else -- network, timeout, a body that is not JSON, a secret
      // that is not set -- is the service being unavailable. Neither is ever a match.
      if (e instanceof InputMissing) return fail('INPUT_MISSING');
      return fail((e as Error).name === 'AbortError' ? 'TIMEOUT' : 'SERVICE_UNAVAILABLE');
    }

    const matched = readAt(body, res.matchedFlag.path) === (res.matchedFlag.equals ?? true);
    const authority = stringAt(body, res.sourcePath) ?? source;
    if (!matched) return { kind: this.attests, matched: false, authority, reason: 'NO_MATCH' };

    const verdict: AddressVerdict = { kind: this.attests, matched: true, authority };
    // With no unit in the response, a yes answers the question that was asked, and the
    // constructor has already established that the question carried the unit.
    verdict.reportedUnit = res.unitPath ? stringAt(body, res.unitPath) : question.claimedUnit;
    if (res.addressConfirmedFlag) {
      verdict.addressConfirmed =
        readAt(body, res.addressConfirmedFlag.path) === (res.addressConfirmedFlag.equals ?? true);
    }
    const asOf = dateAt(body, res.asOfPath);
    if (asOf) verdict.asOf = asOf;
    const since = dateAt(body, res.sincePath);
    if (since) verdict.since = since;
    const ref = stringAt(body, res.refPath);
    if (ref) verdict.ref = ref;
    return verdict;
  }
}

/** Build a jurisdiction's authorities from its configuration. None declared yields none. */
export function buildAddressAuthorities(
  configs: AddressAuthorityConfig[] | undefined,
  fetchImpl: typeof fetch = fetch,
): AddressAuthority[] {
  return (configs ?? []).map((cfg) => {
    if (cfg.provider === 'MOCK') return new MockAddressAuthority(cfg.id, cfg.attests, cfg.source);
    if (cfg.provider === 'GENERIC_HTTP') return new GenericHttpAddressAuthority(cfg, fetchImpl);
    throw new Error(`unknown address authority provider "${(cfg as { provider: string }).provider}"`);
  });
}
