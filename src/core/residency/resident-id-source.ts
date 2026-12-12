// SPDX-License-Identifier: Apache-2.0

/**
 * Where a resident id comes from when this deployment does not mint it (ADR-0005 s.4).
 *
 * Some jurisdictions' resident id is a number another system owns: an account number from a
 * payment provider, a reference from a population register. That number has to be asked
 * for, so it is a port, like the identity source and the address authorities: the
 * jurisdiction points `GENERIC_HTTP` at whatever assigns it and describes the request and
 * where the id is in the answer, or installs an adapter of its own under a code.
 *
 * There is deliberately no "sequential" way to mint one locally. A zero-padded counter tells
 * anyone holding one id how many residents exist and what the neighbouring ids are. A
 * jurisdiction that reaches for one wants an externally meaningful number, and the system
 * that owns the number is where to get it.
 *
 * Three properties hold whatever the adapter:
 *
 * - **Asking is a disclosure.** The assigning system is a third party. It is sent the unit, a
 *   reference for the request, and only those fields about the person the jurisdiction has
 *   listed. The default is none.
 * - **The answer is checked, not trusted.** An id is accepted only if it passes the
 *   jurisdiction's configured id format and is not already on the register.
 * - **It fails closed.** No answer, an error or a malformed answer assigns nothing, and
 *   nothing is minted locally in its place: a resident holding an id the owning system does
 *   not know is worse than an enrolment that has to be tried again.
 */

/** The fields about a person a jurisdiction may choose to send. All are optional to send. */
export const RESIDENT_ID_SOURCE_FIELDS = [
  'fullName',
  'givenName',
  'familyName',
  'dateOfBirth',
  'gender',
] as const;
export type ResidentIdSourceField = (typeof RESIDENT_ID_SOURCE_FIELDS)[number];

export interface ResidentIdRequest {
  countryCode: string;
  subnationalUnit: string;
  /**
   * This deployment's own reference for the request, random and single-use. It lets the
   * assigning system recognise a repeat of the same request without being sent anything that
   * identifies the person.
   */
  requestRef: string;
  /** Only the fields the jurisdiction listed under `send`, and only where a value exists. */
  person: Partial<Record<ResidentIdSourceField, string>>;
}

export type ResidentIdAssignment =
  | { ok: true; id: string; source: string }
  | { ok: false; reason: string; source: string };

export interface ResidentIdSource {
  /** The assigning system's name, for the audit trail and the record of processing. */
  readonly name: string;
  assign(request: ResidentIdRequest): Promise<ResidentIdAssignment>;
}

export interface ResidentIdSourceConfig {
  /** `MOCK`, `GENERIC_HTTP`, or the code of an installed adapter. */
  adapter: string;
  /** The assigning system's name. */
  name?: string;
  /** Which fields about the person are sent. Empty by default. */
  send?: ResidentIdSourceField[];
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
    /** Path with `{countryCode}`, `{subnationalUnit}` and `{requestRef}` placeholders. */
    path?: string;
    /** JSON body. Values may use the placeholders above and one per sendable field. */
    bodyTemplate?: Record<string, string>;
    headers?: Record<string, string>;
    /** Dot-path to the assigned id in the response. */
    idPath?: string;
  };
}

function readAt(obj: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined),
      obj,
    );
}

const PLACEHOLDER = /\{([A-Za-z]+)\}/g;

/**
 * Fill a template. A placeholder for a field the jurisdiction did not list, or that the
 * person has no value for, becomes the empty string: a template cannot be used to send what
 * `send` did not allow.
 */
function fill(template: string, request: ResidentIdRequest, encode: boolean): string {
  const values: Record<string, string | undefined> = {
    countryCode: request.countryCode,
    subnationalUnit: request.subnationalUnit,
    requestRef: request.requestRef,
    ...request.person,
  };
  return template.replace(PLACEHOLDER, (_whole, key: string) => {
    const value = values[key] ?? '';
    return encode ? encodeURIComponent(value) : value;
  });
}

function authHeaders(cfg: ResidentIdSourceConfig): Record<string, string> {
  const auth = cfg.auth;
  if (!auth || auth.type === 'none') return {};
  const secret = auth.secretEnv ? process.env[auth.secretEnv] : undefined;
  if (!secret) throw new Error(`resident id source secret ${auth.secretEnv ?? '<unset>'} is not set in the environment`);
  switch (auth.type) {
    case 'apiKey':
      return { [auth.headerName ?? 'x-api-key']: secret };
    case 'bearer':
      return { authorization: `Bearer ${secret}` };
    case 'basic': {
      const user = auth.usernameEnv ? process.env[auth.usernameEnv] : undefined;
      if (!user) throw new Error(`resident id source username ${auth.usernameEnv ?? '<unset>'} is not set`);
      return { authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` };
    }
  }
}

/** Config-driven source over HTTP. Fails closed: every failure assigns nothing. */
export class GenericHttpResidentIdSource implements ResidentIdSource {
  readonly name: string;

  constructor(
    private cfg: ResidentIdSourceConfig,
    private fetchImpl: typeof fetch = fetch,
  ) {
    if (!cfg.baseUrl) throw new Error('residentIdSource GENERIC_HTTP needs external.baseUrl');
    if (!cfg.request?.idPath) throw new Error('residentIdSource GENERIC_HTTP needs external.request.idPath');
    this.name = cfg.name ?? 'resident-id-source';
  }

  async assign(request: ResidentIdRequest): Promise<ResidentIdAssignment> {
    const req = this.cfg.request!;
    const fail = (reason: string): ResidentIdAssignment => ({ ok: false, reason, source: this.name });
    let body: unknown;
    try {
      const url = new URL(fill(req.path ?? '', request, true), this.cfg.baseUrl).toString();
      const jsonBody: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.bodyTemplate ?? {})) jsonBody[k] = fill(v, request, false);
      const method = req.method ?? 'POST';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs ?? 8000);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: { 'content-type': 'application/json', ...authHeaders(this.cfg), ...(req.headers ?? {}) },
          body: method === 'GET' ? undefined : JSON.stringify(jsonBody),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) return fail(`HTTP_${res.status}`);
      body = await res.json();
    } catch (e) {
      return fail((e as Error).name === 'AbortError' ? 'TIMEOUT' : 'SERVICE_UNAVAILABLE');
    }
    const id = readAt(body, req.idPath!);
    if (typeof id !== 'string' && typeof id !== 'number') return fail('NO_ID_IN_RESPONSE');
    const text = String(id).trim();
    return text ? { ok: true, id: text, source: this.name } : fail('NO_ID_IN_RESPONSE');
  }
}

/**
 * A source that makes ids up. Development and tests only: an id nobody owns is exactly what
 * this port exists to prevent.
 */
export class MockResidentIdSource implements ResidentIdSource {
  readonly name: string;
  /** Every request this source was sent, so a test can assert what was disclosed. */
  readonly requests: ResidentIdRequest[] = [];
  private next: () => string;

  constructor(name = 'mock-resident-id-source', next?: () => string) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('MockResidentIdSource must not be used in production: configure a real resident id source.');
    }
    this.name = name;
    let counter = 0;
    // Ten digits, not sequential across restarts: the start is random, the step is not 1.
    const start = 1_000_000_000 + Math.floor(Math.random() * 8_000_000_000);
    this.next = next ?? (() => String(start + 7919 * counter++).slice(0, 10));
  }

  async assign(request: ResidentIdRequest): Promise<ResidentIdAssignment> {
    this.requests.push(request);
    return { ok: true, id: this.next(), source: this.name };
  }
}

type SourceFactory = (cfg: ResidentIdSourceConfig, fetchImpl: typeof fetch) => ResidentIdSource;

const BUILT_IN: Record<string, SourceFactory> = {
  MOCK: (cfg) => new MockResidentIdSource(cfg.name),
  GENERIC_HTTP: (cfg, fetchImpl) => new GenericHttpResidentIdSource(cfg, fetchImpl),
};
const installed = new Map<string, SourceFactory>();

/**
 * Install an adapter for a particular assigning system under a code. The core names none:
 * a deployment whose id comes from a system `GENERIC_HTTP` cannot describe writes an adapter
 * and installs it before its configuration is read.
 */
export function installResidentIdSource(code: string, factory: SourceFactory): void {
  if (code in BUILT_IN) throw new Error(`"${code}" is a built-in resident id source and cannot be replaced`);
  installed.set(code, factory);
}

/** Every adapter code a configuration may name. */
export function knownResidentIdSources(): string[] {
  return [...Object.keys(BUILT_IN), ...installed.keys()];
}

export function buildResidentIdSource(
  cfg: ResidentIdSourceConfig,
  fetchImpl: typeof fetch = fetch,
): ResidentIdSource {
  const factory = BUILT_IN[cfg.adapter] ?? installed.get(cfg.adapter);
  if (!factory) {
    throw new Error(
      `unknown resident id source "${cfg.adapter}". Known: ${knownResidentIdSources().join(', ')}.`,
    );
  }
  return factory(cfg, fetchImpl);
}

/** Narrow a verified identity to the fields the jurisdiction listed. The only way in. */
export function disclosablePerson(
  send: readonly ResidentIdSourceField[] | undefined,
  person: Partial<Record<ResidentIdSourceField, string | undefined>>,
): Partial<Record<ResidentIdSourceField, string>> {
  const out: Partial<Record<ResidentIdSourceField, string>> = {};
  for (const field of send ?? []) {
    const value = person[field];
    if (typeof value === 'string' && value) out[field] = value;
  }
  return out;
}
