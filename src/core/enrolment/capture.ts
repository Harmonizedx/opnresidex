// SPDX-License-Identifier: Apache-2.0

/**
 * Enrolment capture: what a jurisdiction's counter records beside the credential (ADR-0005).
 *
 * The register holds what the credential asserts -- a name, a date of birth, a gender, a
 * unit -- and nothing else. A jurisdiction replacing an existing system has a counter that
 * also records a ward, a polling unit, an occupation, and takes a photograph. This is where
 * those go, and the shape of it is the point:
 *
 * - **It is its own storage.** A capture is a row of its own, keyed by resident id. The
 *   record that issuance, verification, sign-in and the statistics export read has no field
 *   for any of it, so nothing captured here can reach a credential, a relying party or an
 *   aggregate by being spread into one. That is checked by the compiler, not by review.
 * - **Every part is declared, and off until it is.** A jurisdiction that declares no
 *   attributes and no portrait mode is refused if it sends either. Nothing is kept because a
 *   caller happened to supply it.
 * - **A stored portrait names its legal basis.** It is the one part that changes what a
 *   breach of this deployment exposes, so it cannot be switched on without saying under what
 *   law, and the reference is kept on the row beside the photograph.
 *
 * What this is not: a biometric matcher. A stored portrait is an identity-document
 * photograph for printing. The reference template stays with the identity source, and
 * `core/proofing/biometric.ts` stays a port to an outside authority.
 */
import type { BiometricMatcher } from '../proofing/biometric';

/** Where a declared attribute's permitted values come from. */
export type AttributeSource = 'unit-list' | 'free-text' | `dataset:${string}`;

export interface AttributeDeclaration {
  /** The field code the value is stored and printed under. */
  key: string;
  /** What the counter and the printed document call it. */
  label: string;
  source: AttributeSource;
  /** Enforced when a person is enrolled. A later correction may still omit it. */
  required?: boolean;
  /** For `free-text`. Defaults to 128. */
  maxLength?: number;
  /** For `unit-list`: only units of this level are accepted. Any level when absent. */
  level?: string;
}

export type PortraitMode = 'none' | 'transient' | 'stored';

export interface PortraitPolicy {
  mode: PortraitMode;
  maxBytes: number;
  /** Required for `stored`: the legal basis a photograph is kept under. */
  legalBasisRef?: string;
}

/** The part of a jurisdiction's configuration this module reads. */
export interface CapturePolicy {
  attributes: AttributeDeclaration[];
  /** Named value lists a `dataset:<name>` attribute draws from. */
  datasets: Record<string, string[]>;
  portrait: PortraitPolicy;
  /** The jurisdiction's declared units, for `unit-list`. */
  units: { code: string; level?: string }[];
}

export const PORTRAIT_MIME_TYPES = ['image/jpeg', 'image/png'] as const;
export type PortraitMime = (typeof PORTRAIT_MIME_TYPES)[number];

/** A photograph as a request carries it. */
export interface PortraitInput {
  mime: PortraitMime;
  /** Base64, standard alphabet. */
  data: string;
}

export interface StoredPortrait {
  mime: PortraitMime;
  /** Base64. Held as text so the in-memory and database stores return the same thing. */
  data: string;
  /** The legal basis in force when it was stored. Kept on the row, not looked up later. */
  legalBasisRef: string;
  capturedAt: string;
  capturedBy: string;
}

export interface CaptureRecord {
  residentId: string;
  attributes: Record<string, string>;
  portrait?: StoredPortrait;
  updatedAt: string;
  updatedBy: string;
}

/** What a request may supply. Either part may be absent. */
export interface CaptureInput {
  attributes?: Record<string, unknown>;
  portrait?: PortraitInput;
}

/** A capture that has been held to the jurisdiction's declarations and may be stored. */
export interface PreparedCapture {
  attributes?: Record<string, string>;
  /**
   * The photograph, when one was supplied and the jurisdiction accepts one. Under
   * `transient` it is here to be used for a match and then dropped; `save` never writes it.
   */
  portrait?: PortraitInput;
  portraitMode: PortraitMode;
}

export type PrepareResult =
  | { ok: true; capture: PreparedCapture }
  | { ok: false; reason: CaptureRefusal; field?: string };

export type CaptureRefusal =
  /** Attributes were sent and the jurisdiction declares none. */
  | 'ENROLMENT_ATTRIBUTES_NOT_DECLARED'
  /** A key the jurisdiction has not declared. */
  | 'ENROLMENT_ATTRIBUTE_UNDECLARED'
  /** A declared, required attribute was not supplied at enrolment. */
  | 'ENROLMENT_ATTRIBUTE_REQUIRED'
  /** A value outside what the declaration permits. */
  | 'ENROLMENT_ATTRIBUTE_INVALID'
  /** A photograph was sent and the jurisdiction's portrait mode is `none`. */
  | 'PORTRAIT_NOT_ACCEPTED'
  /** Larger than `portrait.maxBytes`. */
  | 'PORTRAIT_TOO_LARGE'
  /** Not base64, or not the image type it says it is. */
  | 'PORTRAIT_INVALID';

const DEFAULT_FREE_TEXT_LENGTH = 128;

/** Printable text only: a stored value is rendered in a console and printed on a document. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function datasetName(source: AttributeSource): string | undefined {
  return source.startsWith('dataset:') ? source.slice('dataset:'.length) : undefined;
}

/**
 * Hold one value to its declaration. Returns the value to store, or undefined when it is
 * not permitted.
 */
function acceptValue(decl: AttributeDeclaration, raw: unknown, policy: CapturePolicy): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value || CONTROL_CHARACTERS.test(value)) return undefined;

  if (decl.source === 'unit-list') {
    const unit = policy.units.find((u) => u.code === value);
    if (!unit) return undefined;
    return decl.level && unit.level !== decl.level ? undefined : value;
  }
  const dataset = datasetName(decl.source);
  if (dataset !== undefined) {
    return (policy.datasets[dataset] ?? []).includes(value) ? value : undefined;
  }
  return value.length <= (decl.maxLength ?? DEFAULT_FREE_TEXT_LENGTH) ? value : undefined;
}

/**
 * Whether the bytes are the image type the request says they are. Checked because the
 * photograph is later written into a printed document under that type: a file that is not
 * what it claims is refused here, not discovered by whatever opens the document.
 */
function isImageOfType(bytes: Buffer, mime: PortraitMime): boolean {
  if (mime === 'image/jpeg') return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return bytes.length > png.length && png.every((b, i) => bytes[i] === b);
}

/**
 * Hold what a request supplied to what the jurisdiction declared.
 *
 * `enrolling` is true when a person is being enrolled, which is the one moment a required
 * attribute is required. A later correction of one field is not refused for the others.
 */
export function prepareCapture(
  policy: CapturePolicy,
  input: CaptureInput,
  opts: { enrolling: boolean },
): PrepareResult {
  const out: PreparedCapture = { portraitMode: policy.portrait.mode };
  const supplied = input.attributes ?? {};
  const suppliedKeys = Object.keys(supplied);

  if (suppliedKeys.length > 0 && policy.attributes.length === 0) {
    return { ok: false, reason: 'ENROLMENT_ATTRIBUTES_NOT_DECLARED' };
  }
  const declared = new Map(policy.attributes.map((a) => [a.key, a]));
  // A Map, and written under the DECLARATION's key, never the request's: the name a value is
  // stored under comes from the jurisdiction's configuration, and a plain object would also
  // answer for names nobody supplied (`constructor`, `toString`), which is how a required
  // attribute of such a name would read as present.
  const accepted = new Map<string, string>();
  for (const key of suppliedKeys) {
    const decl = declared.get(key);
    if (!decl) return { ok: false, reason: 'ENROLMENT_ATTRIBUTE_UNDECLARED', field: key };
    const value = acceptValue(decl, supplied[key], policy);
    if (value === undefined) return { ok: false, reason: 'ENROLMENT_ATTRIBUTE_INVALID', field: key };
    accepted.set(decl.key, value);
  }
  if (opts.enrolling) {
    const missing = policy.attributes.find((a) => a.required && !accepted.has(a.key));
    if (missing) return { ok: false, reason: 'ENROLMENT_ATTRIBUTE_REQUIRED', field: missing.key };
  }
  if (accepted.size > 0) out.attributes = Object.fromEntries(accepted);

  if (input.portrait) {
    if (policy.portrait.mode === 'none') return { ok: false, reason: 'PORTRAIT_NOT_ACCEPTED' };
    const { mime, data } = input.portrait;
    if (!PORTRAIT_MIME_TYPES.includes(mime) || typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      return { ok: false, reason: 'PORTRAIT_INVALID' };
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > policy.portrait.maxBytes) return { ok: false, reason: 'PORTRAIT_TOO_LARGE' };
    if (!isImageOfType(bytes, mime)) return { ok: false, reason: 'PORTRAIT_INVALID' };
    // Re-encoded from the decoded bytes, so what is kept is canonical base64 of the image
    // and nothing that rode along in the padding.
    out.portrait = { mime, data: bytes.toString('base64') };
  }
  return { ok: true, capture: out };
}

/** Persistence port, mirroring the other stores in this tree. */
export interface CaptureStore {
  find(residentId: string): Promise<CaptureRecord | null>;
  /**
   * Merge attributes into a resident's capture, and replace the portrait when one is given.
   * Creates the row when there is none.
   */
  upsert(
    residentId: string,
    change: { attributes?: Record<string, string>; portrait?: StoredPortrait },
    by: string,
    at: string,
  ): Promise<CaptureRecord>;
  /** Remove the portrait and keep the rest. Returns false when there was none. */
  removePortrait(residentId: string, by: string, at: string): Promise<boolean>;
  /** Remove everything captured for a resident. Returns false when there was nothing. */
  remove(residentId: string): Promise<boolean>;
  /** How many residents have a stored portrait. A count, for the record of processing. */
  countPortraits(): Promise<number>;
}

/** In-memory implementation, for the smoke tests and single-node pilots. */
export class InMemoryCaptureStore implements CaptureStore {
  private rows = new Map<string, CaptureRecord>();

  async find(residentId: string): Promise<CaptureRecord | null> {
    return this.rows.get(residentId) ?? null;
  }
  async upsert(
    residentId: string,
    change: { attributes?: Record<string, string>; portrait?: StoredPortrait },
    by: string,
    at: string,
  ): Promise<CaptureRecord> {
    const existing = this.rows.get(residentId);
    const next: CaptureRecord = {
      residentId,
      attributes: { ...(existing?.attributes ?? {}), ...(change.attributes ?? {}) },
      portrait: change.portrait ?? existing?.portrait,
      updatedAt: at,
      updatedBy: by,
    };
    if (!next.portrait) delete next.portrait;
    this.rows.set(residentId, next);
    return next;
  }
  async removePortrait(residentId: string, by: string, at: string): Promise<boolean> {
    const existing = this.rows.get(residentId);
    if (!existing?.portrait) return false;
    const { portrait: _removed, ...rest } = existing;
    this.rows.set(residentId, { ...rest, updatedAt: at, updatedBy: by });
    return true;
  }
  async remove(residentId: string): Promise<boolean> {
    return this.rows.delete(residentId);
  }
  async countPortraits(): Promise<number> {
    return [...this.rows.values()].filter((r) => r.portrait).length;
  }
}

/**
 * Store a prepared capture for a resident.
 *
 * The one place the portrait mode decides what is written: under `stored` the photograph is
 * kept with the legal basis in force; under `transient` and `none` it is not written at all,
 * whatever the prepared capture holds. Returns null when there was nothing to write, so a
 * deployment that declares nothing never creates a row.
 */
export async function saveCapture(
  store: CaptureStore,
  policy: CapturePolicy,
  residentId: string,
  capture: PreparedCapture,
  by: string,
  at: string = new Date().toISOString(),
): Promise<CaptureRecord | null> {
  const keepPortrait =
    capture.portrait && policy.portrait.mode === 'stored' && policy.portrait.legalBasisRef
      ? {
          ...capture.portrait,
          legalBasisRef: policy.portrait.legalBasisRef,
          capturedAt: at,
          capturedBy: by,
        }
      : undefined;
  if (!capture.attributes && !keepPortrait) return null;
  return store.upsert(residentId, { attributes: capture.attributes, portrait: keepPortrait }, by, at);
}

/**
 * A capture as it may be read under the jurisdiction's CURRENT declarations.
 *
 * Declarations are not versioned, so a row may hold a key the jurisdiction has since stopped
 * declaring, or a portrait kept under a mode it has since left. Neither is returned: what a
 * jurisdiction no longer declares, its counter no longer sees. The stored row is untouched,
 * which is for the jurisdiction's retention process to deal with, not a read.
 */
export function readableCapture(policy: CapturePolicy, record: CaptureRecord): CaptureRecord {
  const attributes = Object.fromEntries(
    policy.attributes
      .filter((a) => Object.prototype.hasOwnProperty.call(record.attributes, a.key))
      .map((a) => [a.key, record.attributes[a.key]]),
  );
  const out: CaptureRecord = { ...record, attributes };
  if (policy.portrait.mode !== 'stored') delete out.portrait;
  return out;
}

/** What the biometric authority said about a photograph taken at the desk. Never the photograph. */
export interface PortraitMatch {
  matched: boolean;
  /** The authority that gave the verdict. */
  source?: string;
  score?: number;
  /** Whether the authority states it checked liveness. Recorded, not required: see below. */
  livenessChecked?: boolean;
  /** Why not, when it did not match. */
  reason?: string;
}

/**
 * Put a photograph taken at the desk to the biometric authority (`portrait.mode: transient`).
 *
 * The authority is asked about the person by their foundational identifier, against the
 * portrait the identity source holds, which is the question the port's `matchIdentity`
 * exists for (ADR-0019 s.3). Only the identifiers named in `identifierKeys` are sent: the
 * jurisdiction's declared, non-secret inputs. The photograph goes to the authority and
 * nowhere else; nothing here keeps it, and the result carries none of it.
 *
 * Fails closed: no authority, one that cannot be asked about an identity, or one that
 * throws, is a non-match with a reason.
 *
 * Liveness is recorded and not demanded. That rule belongs to a channel nobody attends,
 * where a photograph of a photograph is the attack; here an officer took the picture and is
 * looking at the person. A jurisdiction that wants it anyway reads `livenessChecked`.
 */
export async function matchTransientPortrait(
  matcher: BiometricMatcher | null,
  input: { countryCode: string; identifiers: Record<string, string>; identifierKeys: string[]; portrait: PortraitInput },
): Promise<PortraitMatch> {
  if (!matcher?.matchIdentity) return { matched: false, reason: 'NO_AUTHORITY' };
  const asked: Record<string, string> = {};
  for (const key of input.identifierKeys) {
    if (typeof input.identifiers[key] === 'string') asked[key] = input.identifiers[key];
  }
  if (Object.keys(asked).length === 0) return { matched: false, reason: 'NO_IDENTIFIER' };
  try {
    const verdict = await matcher.matchIdentity({
      countryCode: input.countryCode,
      identifiers: asked,
      modality: 'face',
      sample: input.portrait.data,
    });
    return {
      matched: verdict.matched === true,
      source: verdict.source,
      ...(verdict.score != null ? { score: verdict.score } : {}),
      ...(verdict.livenessChecked ? { livenessChecked: true } : {}),
      ...(verdict.matched ? {} : { reason: verdict.reason ?? 'NO_MATCH' }),
    };
  } catch {
    return { matched: false, reason: 'AUTHORITY_ERROR' };
  }
}
