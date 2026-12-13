// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync } from 'node:fs';
import { ID_DOCUMENT_RECORD_FIELDS } from '../enrolment/id-document';
import { RESIDENT_ID_SOURCE_FIELDS, knownResidentIdSources } from '../residency/resident-id-source';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { z } from 'zod';
import { permitsAutomatedDecisions } from '../residency/decision-mode';
import {
  ownerAuthenticatingProviders,
  ownerAuthenticationOf,
} from '../foundational/owner-authentication';
import {
  ATTESTER_TYPES,
  AttesterType,
  DEFAULT_METHOD_CEILING,
  RESIDENCE_LEVEL_RANK,
} from '../proofing/residence';
import { addressAuthorityAsksAboutPerson, addressAuthorityShapeError } from '../proofing/address-authority';
import { CONSENT_LEGAL_BASIS_ID } from '../consent/legal-basis';
import { knownMessagingProviders } from '../messaging/providers';
import { LEGACY_SUITES } from '../credentials/ld-suites';
import { loadSubdivisionTable, unitCodeWarnings } from './iso3166-2';
import { PRODUCT_NAME } from '../kernel/product';

/**
 * A country configuration is the single source of truth for onboarding a new
 * jurisdiction. It answers four questions declaratively:
 *   1. Which foundational ID API do we verify against, and how? (foundational)
 *   2. What must be true for someone to be issued residency?     (residency)
 *   3. What does the residency Verifiable Credential look like?  (credential)
 *   4. Which subnational units exist?                            (subnationalUnits)
 *
 * No code change is required to add a country whose provider is a normal REST API.
 */

const authSchema = z.object({
  type: z.enum(['none', 'apiKey', 'bearer', 'basic', 'mtls']).default('none'),
  headerName: z.string().optional(),
  secretEnv: z.string().optional(),
  tokenUrl: z.string().optional(),
  clientIdEnv: z.string().optional(),
  clientSecretEnv: z.string().optional(),
});

const inputFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  required: z.boolean().default(true),
  pattern: z.string().optional(),
  secret: z.boolean().default(false), // e.g. OTP - do not log
});

const datasetSchema = z.object({
  path: z.string(),
  format: z.enum(['csv', 'json', 'yaml']).optional(),
  recordsPath: z.string().optional(),
  keyField: z.string(),
  identifierKey: z.string().optional(),
  matchFields: z
    .array(z.object({ identifierKey: z.string(), recordField: z.string() }))
    .optional(),
  caseInsensitive: z.boolean().default(false),
});

const foundationalSchema = z.object({
  // e.g. NG_NIN, IN_AADHAAR, GENERIC_REST (JSON API), GENERIC_XML (XML/SOAP API),
  // DATASET_FILE / IMPORT (register extract), MOCK
  provider: z.string(),
  /**
   * The KIND of authoritative identifier this source returns -- `NIN`, `AADHAAR`, `HUDUMA`.
   *
   * Subject references are namespaced by this rather than by the provider code, so two routes
   * to the SAME identifier reconcile: a resident enrolled at a desk through a NIN gateway and
   * the same resident returning online through an OIDC provider that releases the same NIN are
   * one record, not two. Different identifier types stay separate, which is what the namespace
   * is actually for -- a NIN and an Aadhaar number are both digit strings.
   *
   * Omit it and the namespace falls back to the provider code, which is exactly the previous
   * behaviour: no reference already written changes value. See ADR-0012.
   */
  identifierType: z.string().trim().min(1).optional(),
  baseUrl: z.string().optional(),
  auth: authSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
  /**
   * Retry policy for transient gateway failures.
   *
   * A national ID gateway is another government's server on another government's network,
   * reached from a desk that may be on a poor rural link, so a dropped connection is an
   * ordinary event rather than an exceptional one. Only transport failures, 429 and 5xx are
   * retried; a 4xx refusal and a clean "no match" are answers, not failures, and repeating
   * them spends a paid call to be told the same thing.
   */
  retry: z
    .object({
      attempts: z.number().int().min(1).max(10).optional(),
      baseDelayMs: z.number().int().nonnegative().optional(),
      maxDelayMs: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /** Response wire format; `xml` uses the same mapping dot-paths over parsed elements. */
  responseFormat: z.enum(['json', 'xml']).optional(),
  /** XML-parsing options (XML/SOAP providers). */
  xml: z.object({ stripNamespaces: z.boolean().default(true) }).optional(),
  /** Imported register extract, for the DATASET_FILE / IMPORT provider. */
  dataset: datasetSchema.optional(),
  /** Fields the citizen must submit; also drives auto-generated UIs. */
  inputs: z.array(inputFieldSchema).default([]),
  request: z
    .object({
      method: z.enum(['GET', 'POST']).default('POST'),
      path: z.string().default(''),
      bodyTemplate: z.record(z.string(), z.string()).optional(),
      /** Raw request body (e.g. a SOAP envelope) with {identifiers.x} placeholders. */
      bodyRaw: z.string().optional(),
      /** Content-Type for a raw body; defaults to text/xml for XML providers. */
      contentType: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  responseMapping: z.record(z.string(), z.string()).optional(),
  verifiedFlag: z
    .object({ path: z.string(), equals: z.unknown().optional() })
    .optional(),
  /**
   * The assurance a successful verification by THIS provider establishes.
   *
   * Required, and deliberately so. It was optional, and `mapping.ts` resolved an omitted
   * value to `'verified'` -- the second-highest rung, reached by saying nothing. A
   * deployment that forgot to state what its identity source actually proves was silently
   * credited with having proved a great deal, and the value is released to every relying
   * party over SSO as `assurance_level`.
   *
   * There is no safe default here: only the deployer knows what their register, eID or
   * field-verification process establishes. So the config must say, and a config that does
   * not is rejected at load rather than guessed at during issuance. Every shipped config
   * already declares it.
   */
  assuranceOnSuccess: z.enum(['none', 'basic', 'verified', 'high'], {
    // zod 4 collapsed required_error and invalid_type_error into one `error`, which is used
    // for a MISSING value and an INVALID one alike. The wording has to hold for both: the
    // old text said only "is required", which would now misreport a supplied-but-bogus value
    // as an absent one, sending the deployer looking for a key that is already there.
    error:
      'foundational.assuranceOnSuccess must state what a successful verification by this ' +
      'provider proves (none | basic | verified | high). It is released to relying parties ' +
      'as assurance_level, so it is neither optional nor inferred.',
  }),
  /**
   * True only for providers whose verification authenticates the APPLICANT as the owner
   * (an eID / OIDC redirect, or an OTP to the device registered against the record). Such
   * a provider attests `authoritative_authentication` binding on success. A lookup-only
   * provider (a NIN/registry match) must leave this false: passing the lookup is not
   * proof the applicant owns the identity.
   */
  authenticatesApplicant: z.boolean().default(false),
  extra: z.record(z.string(), z.unknown()).optional(),
});

const bindingMethodEnum = z.enum([
  'authoritative_authentication',
  'face_match',
  'fingerprint_match',
  'attended_comparison',
]);

const residenceMethodEnum = z.enum([
  'register_declared_residence',
  'authority_attestation',
  'document',
  'geospatial_match',
  // Produced only by an address authority (ADR-0022). Not in the default `acceptedMethods`:
  // a jurisdiction opts in by listing them.
  'address_register_match',
  'observed_presence',
  'agent_visit',
]);

/** The kinds of answer an address authority gives; each is the method of the same name. */
const addressVerdictKindEnum = z.enum([
  'address_register_match',
  'observed_presence',
  'geospatial_match',
  'agent_visit',
]);

const residenceLevelEnum = z.enum(['RAL0', 'RAL1', 'RAL2', 'RAL3']);

/**
 * Proof-of-residence policy.
 *
 * Where `applicantBinding` gates "does the applicant own this identity?", this gates "does
 * the applicant actually reside in the claimed unit?". Both are recorded on every
 * credential; setting `required` turns residence into an accept/reject gate at issuance.
 *
 * `acceptFoundationalResidence` opts in to auto-collecting the residence locality the
 * foundational provider returns (never the origin field) as `register_declared_residence`
 * evidence -- capped low by default because such a field is typically self-declared to the
 * source register, undated, and coarser than a ward. `unitMatchRequired` forces that
 * evidence to reconcile to the claimed unit before it counts.
 */
const attesterTypeEnum = z.enum(ATTESTER_TYPES as [AttesterType, ...AttesterType[]]);

const residencePolicySchema = z.object({
  required: z.boolean().default(false),
  targetLevel: residenceLevelEnum.default('RAL1'),
  acceptedMethods: z
    .array(residenceMethodEnum)
    .default(['register_declared_residence', 'authority_attestation', 'document', 'geospatial_match']),
  unitMatchRequired: z.boolean().default(true),
  /**
   * What residency is anchored to in this jurisdiction.
   *
   * `unit` -- membership of an administrative unit. The default, and what residency means in
   * Nigeria and much of the world where addressing is partial or informal.
   *
   * `address` -- registration at a specific address, with the unit still required to agree.
   * What residency means under Germany's Bundesmeldegesetz, Japan's jūminhyō and the Nordic
   * population registers, where "which state do you live in" is not a weaker residency but
   * simply not residency at all.
   *
   * See `src/core/proofing/address.ts`. Defaulted so no existing deployment changes meaning.
   */
  anchor: z.enum(['unit', 'address']).default('unit'),
  recencyDays: z.number().int().positive().optional(),
  methodCeiling: z.partialRecord(residenceMethodEnum, residenceLevelEnum).optional(),
  /**
   * Corroboration, per method (ADR-0022 s.5). Absent, the strongest single piece of evidence
   * decides, as it always has. Declared, the method may reach `ceiling` when a second piece
   * of evidence, of a different method listed in `with`, independently passes the same unit,
   * address and attester checks. Refused at load when it would not raise the method's own
   * ceiling or names the method itself -- see the checks at the end of this file.
   */
  corroboration: z
    .partialRecord(
      residenceMethodEnum,
      z.object({ with: z.array(residenceMethodEnum).min(1), ceiling: residenceLevelEnum }),
    )
    .optional(),
  acceptFoundationalResidence: z.boolean().default(false),
  /**
   * The residence rule where the jurisdiction's law has one: the days a person must have
   * resided before the register may hold them. Kaduna's law says six months, Lagos's three.
   * Read from the law, never invented here; absent means no duration test. Enforced only when
   * `required` is true, and measured from the evidence's `since` or else the declaration.
   */
  minimumDurationDays: z.number().int().positive().optional(),
  /** Whether a declared intention to reside satisfies the duration rule (Kaduna: yes). */
  intentToResideSuffices: z.boolean().default(false),
  /** Which kinds of attester an `authority_attestation` is accepted from. Absent: any kind. */
  attestation: z
    .object({ acceptedAttesterTypes: z.array(attesterTypeEnum).min(1).optional() })
    .optional(),
  /**
   * Residence modes beyond an ordinary dwelling. Each is off unless allowed. A person using a
   * reference address (a shelter, a relative) or with no fixed abode (a camp, a host
   * community, the street) can only be established by an attestation, from the attesters the
   * mode lists (falling back to `attestation.acceptedAttesterTypes`), and `noFixedAbode` may
   * cap the level reachable. See `src/core/proofing/residence.ts` (`ResidenceMode`).
   */
  modes: z
    .object({
      referenceAddress: z
        .object({
          allowed: z.boolean().default(false),
          acceptedAttesterTypes: z.array(attesterTypeEnum).min(1).optional(),
        })
        .optional(),
      noFixedAbode: z
        .object({
          allowed: z.boolean().default(false),
          acceptedAttesterTypes: z.array(attesterTypeEnum).min(1).optional(),
          ceiling: residenceLevelEnum.optional(),
        })
        .optional(),
    })
    .optional(),
});

export type ResidencePolicyConfig = z.infer<typeof residencePolicySchema>;

/**
 * Retention policy for this jurisdiction.
 *
 * Every period defaults to null -- no automatic expiry -- because a retention period is a
 * controller's decision against their own law. A default number here would be this software
 * quietly setting policy for a government, and the wrong direction to be wrong in: too short
 * destroys records a citizen may need for an appeal, too long is itself a breach.
 */
const retentionSchema = z.object({
  /** Days to keep a residency record, measured from creation. Null = keep indefinitely. */
  residencyDays: z.number().int().positive().nullable().default(null),
  /**
   * Suspend all retention deletion. Set during litigation, an open appeal, or a regulator's
   * request; the sweep refuses to run at all rather than guess which records are implicated.
   */
  legalHold: z.boolean().default(false),
});

export type RetentionConfig = z.infer<typeof retentionSchema>;

const residencySchema = z.object({
  /** Retention periods. Defaults to no automatic expiry — see retentionSchema. */
  retention: retentionSchema.prefault({}),
  /** Minimum foundational assurance required to issue residency. */
  minAssurance: z.enum(['basic', 'verified', 'high']).default('verified'),
  /**
   * How residence in a subnational unit is established. `attestation` means a
   * ward-level operator or existing register vouches; `document` means an uploaded
   * proof; `selfDeclared` is lowest assurance (still recorded, flagged as such).
   */
  proofOfResidence: z
    .enum(['attestation', 'document', 'selfDeclared'])
    .default('attestation'),
  /** Allow provisional issuance offline, to be reconciled when connectivity returns. */
  allowProvisional: z.boolean().default(true),
  /**
   * How long a provisionally-issued residency may go unconfirmed before its credential is
   * revoked. Omit to let provisional records stand indefinitely.
   *
   * A provisional record is issued on trust that the live authority will later agree. If
   * nobody ever checks, that trust never expires by itself, and the register fills with
   * credentials asserting a residency no authority has confirmed — which is what would make
   * "provisional" and "verified" mean the same thing in practice.
   */
  provisionalMaxAgeDays: z.number().int().positive().optional(),
  /**
   * Applicant -> identity binding policy.
   *
   * Foundational verification proves the identity RECORD is genuine; on its own it does
   * NOT prove the applicant OWNS it. When `required` is true, issuance is refused unless
   * an accepted binding method was achieved -- either attested by the foundational
   * provider (authoritative_authentication) or supplied by the enrolment channel
   * (attended_comparison, face_match, fingerprint_match). Leaving `required` false keeps
   * the binding recorded on every credential but does not gate issuance on it; that is
   * appropriate for demos and low-assurance tiers, not for a real resident credential.
   */
  applicantBinding: z
    .object({
      required: z.boolean().default(false),
      acceptedMethods: z
        .array(bindingMethodEnum)
        .default([
          'authoritative_authentication',
          'face_match',
          'fingerprint_match',
          'attended_comparison',
        ]),
    })
    .prefault({}),
  /**
   * Proof-of-residence policy. Omit it entirely and residence is recorded as self-declared
   * (RAL0) and never gated -- exactly today's behaviour. Opt in to enforce it.
   */
  residence: residencePolicySchema.prefault({}),
  /**
   * How a person obtains human review of a decision the software took alone.
   *
   * REQUIRED when this jurisdiction's accepted methods permit a fully automated decision --
   * enforced below, at config load, so a deployment cannot begin deciding before it can say
   * where an affected person goes.
   *
   * Not derivable, unlike the decision mode itself: only the jurisdiction knows whether that
   * is an office, a form, a phone line or a statutory tribunal. Free text for the same reason
   * the appeal path is.
   */
  humanReview: z
    .object({
      /** Where and how to request that a person reconsiders. Shown to the applicant. */
      path: z.string().min(1),
      /**
       * How long the jurisdiction undertakes to take. Recorded because an unbounded right to
       * review is not much of a right; omitted where the law sets no period.
       */
      withinDays: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * The applicant with no foundational identifier at all (ADR-0016).
   *
   * Such a person cannot be enrolled: the register is keyed on a verified identifier. What a
   * desk can do is refer them, which records the referral, counts it, and keeps the residence
   * evidence they brought so that it need not be gathered again when they return.
   */
  referral: z
    .object({
      /**
       * Where the foundational identifier is obtained: the nearest enrolment centre, its
       * hours, what to bring. Shown to the applicant. Only the jurisdiction knows it.
       */
      enrolmentPath: z.string().min(1).optional(),
      /**
       * How long the evidence a referred applicant brought is kept. It is held against the
       * referral reference alone, with nothing that names the person, and is removed when
       * used or when this period ends. `0` keeps none: the referral is still recorded and
       * counted, and the applicant brings the evidence again.
       */
      retainEvidenceDays: z.number().int().min(0).max(1825).default(180),
    })
    .default({ retainEvidenceDays: 180 }),
});

const credentialSchema = z.object({
  /** Issuer DID. did:web is recommended for government issuers. */
  issuerDid: z.string(),
  /** Human-readable issuer name shown to verifiers and holders. */
  issuerName: z.string(),
  /** VC type name appended to VerifiableCredential. */
  type: z.string().default('StateResidencyCredential'),
  /** Validity window in days. */
  validityDays: z.number().int().positive().default(1095),
  /** JSON-LD context URLs for the credential. */
  context: z.array(z.string()).default(['https://www.w3.org/ns/credentials/v2']),
  /**
   * Where a holder contests a revocation. ORCS §10 requires an appeal path be preserved with
   * every revocation, and only the jurisdiction knows what its own is -- an office, a form, a
   * statute reference. Left unset, revocations record that none has been published, which is
   * a finding an operator can act on rather than a silent gap.
   */
  appealPath: z.string().optional(),
  /**
   * The reason recorded when a caller revokes without supplying one. A deployment that
   * revokes through the plain endpoint still has to put something truthful in the record.
   */
  defaultRevocationReason: z.string().optional(),
  /**
   * When a freshly issued credential becomes ACTIVE.
   *
   * `issue` (the default, and every deployment's behaviour until now): the desk issues and
   * hands over in one step, so the credential is active the moment it exists.
   *
   * `first_delivery`: the credential is ISSUED until a delivery or collection is recorded
   * against it -- a card collected, a wallet that pulled it, an agent's handover -- and the
   * register can see, and count, the gap between the two. For a programme whose binding
   * constraint is getting the thing into people's hands, that gap is the number that matters.
   * See `src/core/credentials/delivery.ts`.
   */
  activateOn: z.enum(['issue', 'first_delivery']).default('issue'),
});

/**
 * A public Ed25519 JWK belonging to a peer issuer we federate with.
 *
 * Public material only: a `d` component would mean another issuer's PRIVATE key is sitting
 * in this deployment's config, which is never right, so it is rejected at load time. A
 * `kid` is required because the trust list selects a key by the `kid` in a credential's
 * header when one is present.
 */
const NO_PRIVATE_KEY = { error: 'a federated issuer key must be PUBLIC (no "d")' } as const;

const federatedEd25519JwkSchema = z
  .object({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    x: z.string().min(1),
    kid: z.string().min(1),
    d: z.undefined(NO_PRIVATE_KEY).optional(),
  })
  .strict();

/**
 * An RSA public key belonging to a peer issuer.
 *
 * We sign with Ed25519 and will not do otherwise. But an issuer we do not control may sign
 * with RSA -- `RsaSignature2018` is what a good deal of the deployed MOSIP/Inji-era
 * credential estate carries -- and a trust list that cannot express the peer's key cannot
 * verify the peer's credentials. Accepting an RSA key for VERIFICATION says nothing about
 * what this deployment issues.
 *
 * `d` is refused here for the same reason as above, and so are the other private
 * components: an RSA private key is `d` plus `p`/`q`/`dp`/`dq`/`qi`, and a schema that
 * rejected only `d` would still let most of a private key sit in a config file.
 */
const federatedRsaJwkSchema = z
  .object({
    kty: z.literal('RSA'),
    n: z.string().min(1),
    e: z.string().min(1),
    kid: z.string().min(1),
    d: z.undefined(NO_PRIVATE_KEY).optional(),
    p: z.undefined(NO_PRIVATE_KEY).optional(),
    q: z.undefined(NO_PRIVATE_KEY).optional(),
    dp: z.undefined(NO_PRIVATE_KEY).optional(),
    dq: z.undefined(NO_PRIVATE_KEY).optional(),
    qi: z.undefined(NO_PRIVATE_KEY).optional(),
  })
  .strict();

const federatedJwkSchema = z.union([federatedEd25519JwkSchema, federatedRsaJwkSchema]);

/**
 * A peer issuer this deployment trusts. The basis of federation: a residency credential
 * signed by another state's key verifies here because that state's DID and public key(s)
 * are listed, exactly as this deployment trusts its own key.
 */
const federatedIssuerSchema = z.object({
  /** The peer's issuer DID, matched against the `iss`/`kid` of an inbound credential. */
  did: z.string().min(1),
  /** Human-readable label, for trust-registry displays and audit. */
  name: z.string().optional(),
  /** The peer's public signing keys: current first, then retired ones (rotation-safe). */
  publicJwks: z.array(federatedJwkSchema).nonempty(),
  /**
   * Where the peer publishes its Bitstring Status List, if it does. When set, a synced
   * snapshot lets this deployment check revocation of the peer's credentials; when absent,
   * the peer's credentials verify for authenticity but their revocation cannot be
   * confirmed here (the offline verify path says so; the online presentation path fails
   * closed, exactly as it does for our own credentials).
   */
  statusListUrl: z.string().url().optional(),
  /**
   * Accept this peer's status list unsigned. Off by default, and it should stay off.
   *
   * A revocation list cached without a verifiable proof is authenticated only by TLS to
   * whatever host answered, so anyone able to spoof that host can serve a list that silently
   * UN-REVOKES the peer's credentials. This exists for a peer still publishing bare JSON, and
   * turning it on is a deliberate, per-peer, visible decision to trust transport instead of a
   * signature.
   */
  allowUnsignedStatusList: z.boolean().default(false),
  /**
   * Linked-data proof suites accepted from THIS peer, beyond the one we issue.
   *
   * Empty by default, which means a peer's JSON-LD credentials must carry the current
   * suite (`DataIntegrityProof` / `eddsa-rdfc-2022`). The legacy suites are listed per
   * peer rather than switched on globally because each one is an accommodation to a
   * specific issuer's stack: a deployment federating with one MOSIP-era issuer should not
   * thereby start accepting 2018-era proofs from every other peer in its trust list.
   *
   * Verification only. Nothing here changes what this deployment issues.
   */
  acceptedProofSuites: z.array(z.enum(LEGACY_SUITES)).default([]),
  /**
   * The peer's own JSON-LD context documents, pinned.
   *
   * An outside issuer defines its credential terms in a context it hosts. Canonicalizing
   * its credentials requires that document, and the loader refuses to fetch anything at
   * verification time -- for determinism, for offline verifiers, and because whoever
   * serves a context can change what the signature is understood to cover. So the peer's
   * context is pinned here, next to the peer's keys, and reviewed with them.
   */
  contexts: z
    .array(
      z.object({
        url: z.string().url(),
        /** The context document itself, inline: `{ "@context": { ... } }`. */
        document: z.record(z.string(), z.unknown()),
      }),
    )
    .default([]),
  /**
   * Where this peer receives arrival notices about credentials it issued. When a person
   * presents the peer's credential here and is registered here, a signed notice naming the
   * credential -- and nothing about the person -- is posted there. Absent: the peer is not
   * told. See docs/adr/0018-arrival-notices-under-a-declared-exclusivity-rule.md.
   */
  arrivalNoticeUrl: z.string().url().optional(),
  /**
   * This deployment's rule for a notice FROM this peer: what happens to a residency here
   * when its holder registers with the peer. `none` lets the two coexist; `record` opens a
   * conflict for a person; `suspend` and `end` act on the relationship once `graceDays` have
   * run, unless a person reverses the conflict first. Omitted: `record`, three days.
   */
  exclusivity: z
    .object({
      rule: z.enum(['none', 'record', 'suspend', 'end']).default('record'),
      graceDays: z.number().int().min(0).max(365).default(3),
    })
    .default({ rule: 'record', graceDays: 3 }),
});

/**
 * Cross-issuer federation (deployment-wide, read from the default config like `oidc`).
 *
 * A subnational deployment is single-issuer by default: it trusts only credentials it
 * signed itself. In a federation -- several states on the same platform, or a national
 * umbrella recognising state issuers -- a credential from one issuer must verify at
 * another. Listing a peer here adds its keys to the same trust map that holds our own,
 * so the verifier accepts its credentials without any code change. Trust is explicit and
 * allow-listed: an issuer not listed here is `UNTRUSTED_ISSUER`, which is the safe default
 * for a system where accepting a forged issuer means accepting a forged residency.
 */
const federationSchema = z.object({
  trustedIssuers: z.array(federatedIssuerSchema).default([]),
});

export type FederatedIssuerConfig = z.infer<typeof federatedIssuerSchema>;
export type FederationConfig = z.infer<typeof federationSchema>;

/**
 * Wallet interoperability profile (OpenID4VCI).
 *
 * None of this is Inji-specific: the implementation speaks the standards, and works with
 * any compatible wallet. But the *defaults* below are deliberately the widest possible
 * surface -- both credential formats, three proof algorithms, both wire dialects -- so
 * that the hardest real wallet (MOSIP's Inji, still on Draft 13, hardcoding RS256) works
 * out of the box.
 *
 * That width has a cost, and a deployment should be able to decline to pay it. Every knob
 * here narrows the surface. See docs/INTEROP.md for what each one breaks if you change it.
 */
const walletSchema = z.object({
  /**
   * Credential formats to offer.
   *
   * `ldp_vc` (JSON-LD + Data Integrity) is what wallets accept; Inji rejects
   * `jwt_vc_json` outright. `jwt_vc_json` is the compact, canonicalization-free format
   * that fits in a printed QR code and suits offline verification. Most deployments want
   * both, which is why both are the default.
   */
  formats: z.array(z.enum(['ldp_vc', 'jwt_vc_json'])).nonempty().default(['ldp_vc', 'jwt_vc_json']),

  /**
   * Key-proof algorithms accepted from a wallet.
   *
   * RS256 is here ONLY because the Inji wallet hardcodes it. We would not otherwise
   * accept RSA -- EdDSA keeps credentials small, which matters for QR codes. Remove RS256
   * once the wallets you serve have moved on; nothing else depends on it.
   */
  proofAlgs: z.array(z.enum(['EdDSA', 'ES256', 'RS256'])).nonempty().default(['EdDSA', 'ES256', 'RS256']),

  compatibility: z
    .object({
      /**
       * Accept and answer the OpenID4VCI Draft 13 wire format alongside 1.0.
       *
       * Draft 13 and 1.0 are wire-incompatible (`proof` vs `proofs`, `credential` vs
       * `credentials`). Inji is on Draft 13, so this defaults on. Turning it off narrows
       * the accepted request surface, which is a security improvement -- do it as soon as
       * every wallet you serve is on 1.0.
       */
      draft13: z.boolean().default(true),

      /**
       * Duplicate `c_nonce` and `client_id` into the access token's JWT claims.
       *
       * This is in NO version of the specification. Inji does not read c_nonce from the
       * token response body; it parses the access token and reads the claim from inside.
       * Without this, Inji signs its key proof with the literal string "null" and the
       * citizen sees "enrollment failed". If you do not serve Inji, turn it off: you are
       * otherwise emitting a non-standard claim for no reason.
       */
      cNonceInAccessToken: z.boolean().default(true),
    })
    .prefault({}),

  offer: z
    .object({
      /** How long a credential offer QR stays valid. Minutes, not hours: it is scanned at a desk. */
      ttlSeconds: z.number().int().positive().default(900),
      /** Digits in the transaction code read out to the citizen. The second factor. */
      txCodeLength: z.number().int().min(4).max(12).default(6),
      /**
       * Wrong-PIN guesses before the offer locks. A short numeric code is only safe if
       * guesses are bounded; raising this materially weakens the second factor.
       */
      maxTxCodeAttempts: z.number().int().min(1).max(20).default(5),
    })
    .prefault({}),

  /** Access token lifetime. It only has to survive one credential request. */
  accessTokenTtlSeconds: z.number().int().positive().default(600),
  /** c_nonce lifetime. Single-use regardless; this bounds how stale a proof may be. */
  nonceTtlSeconds: z.number().int().positive().default(300),
});

/**
 * A sector relying party for "Sign in with <State>" (OpenID Connect).
 *
 * These used to be a hardcoded list in oidc.provider.ts, which meant adding a sector
 * service to a deployment required a TypeScript edit -- the one place a country was NOT
 * code-free. They are now declared here, alongside everything else about a jurisdiction.
 *
 * The client secret never appears in config. It is read from an environment variable
 * named `<CLIENT_ID>_CLIENT_SECRET` (uppercased), so a secret does not sit in a file that
 * is committed to git.
 */
const relyingPartySchema = z.object({
  /** Stable client_id. Its uppercase form + `_CLIENT_SECRET` names the secret env var. */
  clientId: z.string().min(1),
  /** Shown to the citizen on the consent screen. */
  name: z.string().optional(),
  /**
   * The sector scope this RP is entitled to (e.g. `health`). Added to the standard
   * `openid profile` set. Also registered as a supported scope, so a country can
   * introduce a new sector without a code change.
   */
  sector: z.string().min(1),
  /**
   * Scopes this RP may request, beyond `openid` and its own sector.
   *
   * `residency` is the one that matters and it is NOT granted by default. That scope
   * releases `resident_id`, which is the same value for a given citizen at every service
   * -- so while it was handed to every RP automatically, any two services could join
   * their records on it and reconstruct a cross-government view of a person. Pairwise
   * `sub` values do not fix that on their own; the correlatable claim has to stop being
   * universally available too.
   *
   * Grant it only to relying parties with a lawful basis for holding the residency
   * number itself. A service that merely needs to know someone is a resident of a unit
   * should take `profile` and its sector scope and read the assurance claims instead.
   */
  scopes: z.array(z.enum(['profile', 'residency', 'offline_access'])).default(['profile']),
  /** OAuth redirect URIs. Must be the real callback URLs in production. */
  redirectUris: z.array(z.string()).nonempty(),
  postLogoutRedirectUris: z.array(z.string()).default([]),
  /**
   * The residence level this service needs of a resident (ADR-0019 s.8). Absent, no bar.
   *
   * A clinic may need none; a subsidy programme may need an attested residence. Declaring it
   * is what lets a jurisdiction open self-enrolment without lowering the bar where the bar
   * matters: a resident below it still signs in, and this service's sector scope is withheld
   * from them, with the reason shown. It also makes this the only kind of relying party that
   * is told the resident's `residence_level` and `residence_method` at sign-in.
   */
  minimumResidenceLevel: residenceLevelEnum.optional(),
});

/** OIDC identity-provider profile: the relying parties this deployment serves. */
const oidcSchema = z.object({
  relyingParties: z.array(relyingPartySchema).default([]),
  /**
   * Subject identifier type.
   *
   * `pairwise` derives a different `sub` for each relying party, so the identifier one
   * service knows a citizen by is useless to another. `public` emits the residency id
   * itself at every service, which makes cross-service correlation trivial for anyone who
   * can compare two databases -- exactly what independent MDAs must not be able to do.
   *
   * Defaults to pairwise. Switching to `public` is a deliberate downgrade and should only
   * be done for a legacy RP that cannot be migrated.
   */
  subjectType: z.enum(['pairwise', 'public']).default('pairwise'),
});

export type RelyingPartyConfig = z.infer<typeof relyingPartySchema>;
export type OidcProfile = z.infer<typeof oidcSchema>;

/**
 * An EXTERNAL OpenID Provider residents may sign in with (deployment-wide). OPTIONAL.
 *
 * Where `oidc` above describes this deployment acting AS a provider, this describes it
 * acting as a relying party at somebody else's -- a MOSIP eSignet instance, a national eID,
 * any conformant OP. A jurisdiction whose residents already have a national identity
 * provider should not make them prove themselves twice, and an upstream sign-in binds the
 * applicant to the identity far more strongly than any registry lookup can.
 *
 * Absent means no external provider, which is the default: nothing here is required to run.
 */
const upstreamOidcSchema = z.object({
  issuer: z.string().min(1),
  authorizationEndpoint: z.string().url(),
  tokenEndpoint: z.string().url(),
  userinfoEndpoint: z.string().url().optional(),
  /**
   * The provider's signing keys, PINNED rather than fetched from its `jwks_uri`.
   *
   * Whoever answers for that URL at verification time decides which id_tokens we believe.
   * A deployment tracking a rotating provider refreshes these out of band and restarts --
   * slower than a live fetch, and a far smaller trust surface.
   */
  jwks: z.array(z.record(z.string(), z.unknown())).nonempty(),
  clientId: z.string().min(1),
  redirectUri: z.string().url(),
  scopes: z.array(z.string()).default([]),
  /** Requested acr values, in preference order. */
  acrValues: z.array(z.string()).default([]),
  /**
   * What each acr the provider may return is worth here.
   *
   * Required and non-empty, with no inferred ordering. Only the deployer knows what their
   * provider's "password" or "generated-code" actually establishes about the person, and
   * the value reaches every relying party as `assurance_level`. An acr the provider returns
   * that is not listed here fails the sign-in rather than being credited with something.
   */
  acrMapping: z
    .array(
      z.object({
        acr: z.string().min(1),
        assurance: z.enum(['none', 'basic', 'verified', 'high']),
      }),
    )
    .nonempty(),
  /**
   * Env var names holding the RP's private keys -- never the keys themselves. Config is
   * reviewed, printed and committed; a private key must not be any of those things.
   */
  clientAssertionKeyEnv: z.string().min(1),
  clientAssertionAlg: z.string().default('RS256'),
  /** Needed only if the provider encrypts its userinfo response (eSignet does). */
  userinfoDecryptionKeyEnv: z.string().optional(),
  claimMapping: z.record(z.string(), z.string()).optional(),
  clockToleranceSeconds: z.number().int().nonnegative().default(60),
  timeoutMs: z.number().int().positive().default(8000),
});

export type UpstreamOidcProfile = z.infer<typeof upstreamOidcSchema>;

/**
 * How members of staff authenticate to the privileged endpoints.
 *
 * `oidc` is the mode a real deployment runs: staff identity, password policy, MFA and
 * de-provisioning stay in the ministry's own directory, and this system holds no staff
 * credentials. `local` exists for deployments with no IdP yet -- it is a full
 * implementation (scrypt, TOTP, lockout, per-operator API keys with rotation), but it
 * makes this system a staff credential store, which is a liability an IdP removes.
 *
 * `sharedKey` is the legacy single ADMIN_API_KEY. It carries no identity: every action
 * audits to the same actor, there are no roles, and rotation means restarting with every
 * client cutting over at once. It is retained so existing deployments keep working and
 * warns on every boot.
 *
 * ## `mode` has no default, deliberately (OR-02)
 *
 * It used to default to `sharedKey` — the weakest of the three — so a config that simply
 * omitted the block got the legacy single-key mode without anyone choosing it, and every
 * shipped country config omits it. The boot warning fired either way, which made an
 * inherited default and a deliberate choice indistinguishable in the logs.
 *
 * Now absence is its own state. `OperatorIdentity` refuses to boot a production deployment
 * on an unstated mode, and still runs on `sharedKey` with the warning outside production,
 * so development and the shipped sample configs keep working untouched. An explicit
 * `mode: sharedKey` is honoured everywhere — the point is that it must be written down.
 */
const operatorAuthSchema = z.object({
  mode: z.enum(['oidc', 'local', 'sharedKey']).optional(),
  /** Issuer name shown in operators' authenticator apps. */
  issuerName: z.string().default(PRODUCT_NAME),
  oidc: z
    .object({
      issuer: z.string(),
      audience: z.string(),
      roleClaim: z.string().default('roles'),
      nameClaim: z.string().default('preferred_username'),
      /** Maps the directory's own group names onto OpenResidency roles. */
      roleMap: z.record(z.string(), z.string()).default({}),
      jwksUri: z.string().optional(),
    })
    .optional(),
  local: z
    .object({
      /** Refuse logins from accounts that have not enrolled a second factor. */
      requireMfa: z.boolean().default(true),
      sessionTtlSeconds: z.number().int().positive().default(8 * 3600),
    })
    .prefault({}),
});

export type OperatorAuthConfig = z.infer<typeof operatorAuthSchema>;

/**
 * Outbound messaging: how a one-time code or a status notice reaches a citizen's handset.
 *
 * Omit this block and delivery is disabled -- the sign-in fallback simply does not work,
 * which is the honest failure. It must never quietly degrade to logging the code, which
 * is what the previous default did.
 */
const messagingSchema = z.object({
  /**
   * `LOG`, `GENERIC_HTTP`, or the code of an installed aggregator preset. Checked against
   * what is installed when the configuration loads (ADR-0024), so a misspelt code is a
   * refusal to start and not a provider with no endpoint.
   */
  provider: z.string().default('LOG'),
  /** Sender id / short code / from-number. Some presets use it as an account id in the path. */
  sender: z.string().optional(),
  baseUrl: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  auth: z
    .object({
      type: z.enum(['none', 'apiKey', 'bearer', 'basic']).default('none'),
      headerName: z.string().optional(),
      secretEnv: z.string().optional(),
      usernameEnv: z.string().optional(),
    })
    .optional(),
  /** Request shape. Omit it for a preset provider; supply it for GENERIC_HTTP. */
  request: z
    .object({
      method: z.enum(['GET', 'POST']).default('POST'),
      path: z.string().default(''),
      bodyTemplate: z.record(z.string(), z.string()).optional(),
      form: z.boolean().default(false),
      headers: z.record(z.string(), z.string()).optional(),
      messageIdPath: z.string().optional(),
      successFlag: z.object({ path: z.string(), equals: z.unknown().optional() }).optional(),
    })
    .optional(),
  /** SMS body. {code} and {issuer} are substituted. */
  otpTemplate: z
    .string()
    .default('Your {issuer} sign-in code is {code}. It expires in 5 minutes. Do not share it.'),
  /**
   * Acknowledge that LOG writes live one-time codes to the service log. Required to boot
   * with provider: LOG, so the dev stub cannot be inherited silently by a config copied
   * into production.
   */
  acknowledgeInsecureLogProvider: z.boolean().default(false),
});

export type MessagingConfig = z.infer<typeof messagingSchema>;

/** Where a resident's phone number comes from at send time. See contact-directory.ts. */
const contactDirectorySchema = z.object({
  mode: z.enum(['none', 'encrypted', 'external']).default('none'),
  external: z
    .object({
      baseUrl: z.string(),
      path: z.string().default('/contacts/{residentId}'),
      responsePath: z.string().default('msisdn'),
      secretEnv: z.string().optional(),
      headerName: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
});

export type ContactDirectoryConfig = z.infer<typeof contactDirectorySchema>;

/**
 * Biometric authority (deployment-wide, read from the default config).
 *
 * The attested-match authority used for the AAL3 sign-in step-up. Bring-your-own, exactly
 * like `foundational` and `messaging`: point `GENERIC_HTTP` at whatever attests matches for
 * the jurisdiction (a national ABIS, a MOSIP gateway, a vendor matcher behind an HTTP shim),
 * declare where the yes/no verdict lives in the response, and no code changes. `NONE` (the
 * default) means the deployment offers no biometric step-up; `MOCK` is dev/test only and
 * refuses to run in production.
 *
 * The matcher this configures is FAIL-CLOSED by contract: any error, timeout, or
 * unexpected response is a non-match, never a pass. The live capture is sent only to the
 * authority and is never stored, logged, or audited.
 */
const biometricSchema = z.object({
  provider: z.enum(['NONE', 'MOCK', 'GENERIC_HTTP']).default('NONE'),
  baseUrl: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  /** Attesting-authority name for the audit trail (or read from the response). */
  source: z.string().optional(),
  auth: z
    .object({
      type: z.enum(['none', 'apiKey', 'bearer', 'basic']).default('none'),
      headerName: z.string().optional(),
      secretEnv: z.string().optional(),
      usernameEnv: z.string().optional(),
    })
    .optional(),
  request: z
    .object({
      method: z.enum(['POST', 'GET']).default('POST'),
      path: z.string().default(''),
      bodyTemplate: z.record(z.string(), z.string()).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      /** Where the verdict lives in the response, and the value that means "matched". */
      matchedFlag: z.object({ path: z.string(), equals: z.unknown().optional() }),
      scorePath: z.string().optional(),
      sourcePath: z.string().optional(),
      /** Where the authority states that liveness was checked, and the value meaning it was. */
      livenessFlag: z.object({ path: z.string(), equals: z.unknown().optional() }).optional(),
      /**
       * How to ask about a person by foundational identifier, for somebody not yet on the
       * register (ADR-0019 s.3). Path and body take `{identifier:<name>}`, `{modality}` and
       * `{sample}`.
       */
      identity: z
        .object({
          method: z.enum(['POST', 'GET']).default('POST'),
          path: z.string().default(''),
          bodyTemplate: z.record(z.string(), z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
});

export type BiometricConfig = z.infer<typeof biometricSchema>;

/**
 * Address authorities: outside services that can say whether a person lives where they
 * claim (ADR-0022). None by default, and a jurisdiction that declares none is unchanged.
 *
 * Per jurisdiction, unlike the biometric authority: who can answer for residence in Kaduna
 * is not who can answer for it somewhere else. Bring-your-own, like `foundational` and
 * `messaging`: point `GENERIC_HTTP` at a population register, a utility, a provider that
 * observes a device, and declare where the answer lives in its response.
 *
 * `attests` is the load-bearing field. It says which KIND of answer this authority gives, and
 * so which residence method its answer becomes and which ceiling applies. The software cannot
 * inspect a remote service, so this is the jurisdiction's declaration, made here where it can
 * be read. What a declaration may not do is checked at load: an authority that is never told
 * who it is asked about cannot be declared to attest a link to that person.
 *
 * Whatever a request template names leaves the deployment, to this authority. Each one is
 * therefore listed as a recipient in the generated record of processing.
 */
const addressAuthoritySchema = z.object({
  /** This jurisdiction's name for the authority. Unique within the list. */
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  provider: z.enum(['MOCK', 'GENERIC_HTTP']),
  attests: addressVerdictKindEnum,
  /** The authority's name for the record (or read from the response). Defaults to `id`. */
  source: z.string().optional(),
  baseUrl: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  auth: z
    .object({
      type: z.enum(['none', 'apiKey', 'bearer', 'basic']).default('none'),
      headerName: z.string().optional(),
      secretEnv: z.string().optional(),
      usernameEnv: z.string().optional(),
    })
    .optional(),
  request: z
    .object({
      method: z.enum(['POST', 'GET']).default('POST'),
      path: z.string().default(''),
      bodyTemplate: z.record(z.string(), z.string()).optional(),
      headers: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  /**
   * How a check is begun, where the authority's checks take time (ADR-0025). Optional. With
   * it, `request` is how the result is asked for afterwards, by the `{reference}` this
   * returned, and must carry that placeholder.
   */
  start: z
    .object({
      method: z.enum(['POST', 'GET']).default('POST'),
      path: z.string().default(''),
      bodyTemplate: z.record(z.string(), z.string()).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      referencePath: z.string().min(1),
    })
    .optional(),
  response: z
    .object({
      matchedFlag: z.object({ path: z.string(), equals: z.unknown().optional() }),
      /** Where the authority says "not yet". Read before matchedFlag; never a non-match. */
      pendingFlag: z.object({ path: z.string(), equals: z.unknown().optional() }).optional(),
      unitPath: z.string().optional(),
      addressConfirmedFlag: z.object({ path: z.string(), equals: z.unknown().optional() }).optional(),
      asOfPath: z.string().optional(),
      sincePath: z.string().optional(),
      refPath: z.string().optional(),
      sourcePath: z.string().optional(),
    })
    .optional(),
});

const addressVerificationSchema = z.object({
  /**
   * When an authority is asked (ADR-0022 s.6).
   *
   * `on_request` (the default) -- only when the enrolment request carries an
   * `addressVerification` object. Nothing about an applicant leaves the deployment unless
   * the operator, or the applicant on the self-service channel, asked for the check.
   *
   * `when_short` -- on request, and also by the software alone whenever the evidence
   * otherwise gathered leaves a required residence policy short of its level. Fewer
   * referrals to a desk, at the price of a disclosure and usually a charge nobody at the
   * counter chose. A jurisdiction opts in to that here, where it can be read.
   *
   * Under either, an applicant whose other evidence already meets the policy is not
   * disclosed to anybody unless the request asks.
   */
  ask: z.enum(['on_request', 'when_short']).default('on_request'),
  authorities: z.array(addressAuthoritySchema).default([]),
});

export type AddressVerificationConfig = z.infer<typeof addressVerificationSchema>;

/** Presentation profile (OpenID4VP). Deployment-wide; read from the default country. */
const presentationSchema = z.object({
  /** How long a presentation request stays answerable. */
  requestTtlSeconds: z.number().int().positive().default(300),
  /**
   * Query languages to advertise in the request object.
   *
   * DCQL is OpenID4VP 1.0. Presentation Exchange is what wallets mid-migration still
   * understand. Emitting both means we do not have to guess which a wallet speaks.
   */
  query: z
    .array(z.enum(['dcql', 'presentation_definition']))
    .nonempty()
    .default(['dcql', 'presentation_definition']),
});

/**
 * Resident ID format ruleset.
 *
 * The default reproduces the original `KT-7F3A-9K2P-4` scheme exactly. A state can instead
 * declare its own house style -- e.g. a 12-digit numeric KRID with a Luhn check. There is
 * deliberately NO free-form template: the random body is the only variable part, so the
 * foundational number can never be embedded in a public identifier.
 */
const idAlphabetEnum = z.enum(['crockford32', 'numeric', 'alphanumeric', 'hex']);
const checksumEnum = z.enum(['crockford-sha256', 'luhn', 'mod97-10', 'none']);
const ID_ALPHABET_SIZE: Record<string, number> = {
  crockford32: 32,
  numeric: 10,
  alphanumeric: 36,
  hex: 16,
};
/** Minimum bits of randomness in the body; ~32 admits a 12-digit numeric KRID. */
const MIN_ID_ENTROPY_BITS = 32;

const residentIdSchema = z
  .object({
    alphabet: idAlphabetEnum.default('crockford32'),
    customAlphabet: z.string().min(2).optional(),
    groups: z.array(z.number().int().positive()).nonempty().default([4, 4]),
    separator: z.string().default('-'),
    case: z.enum(['upper', 'lower']).default('upper'),
    prefix: z
      .object({
        mode: z.enum(['unit', 'static', 'country', 'none']).default('unit'),
        value: z.string().optional(),
      })
      .prefault({}),
    checkDigit: z
      .object({
        enabled: z.boolean().default(true),
        algorithm: checksumEnum.default('crockford-sha256'),
      })
      .prefault({}),
  })
  .superRefine((v, ctx) => {
    // Collision safety: too short a random body risks duplicate IDs.
    const size =
      v.customAlphabet && v.customAlphabet.length >= 2
        ? v.customAlphabet.length
        : ID_ALPHABET_SIZE[v.alphabet];
    const bodyLen = v.groups.reduce((a, b) => a + b, 0);
    const bits = bodyLen * Math.log2(size);
    if (bits < MIN_ID_ENTROPY_BITS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['groups'],
        message: `resident id body has ~${bits.toFixed(0)} bits of entropy; lengthen groups to reach >= ${MIN_ID_ENTROPY_BITS} bits`,
      });
    }
    // Numeric checksums operate on digits, so they need a numeric body and no alpha prefix.
    const numericChecksum =
      v.checkDigit.algorithm === 'luhn' || v.checkDigit.algorithm === 'mod97-10';
    if (v.checkDigit.enabled && numericChecksum) {
      if (v.alphabet !== 'numeric' || v.customAlphabet) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['checkDigit', 'algorithm'],
          message: `${v.checkDigit.algorithm} requires alphabet: numeric`,
        });
      }
      const alphaPrefix =
        v.prefix.mode === 'unit' ||
        v.prefix.mode === 'country' ||
        (v.prefix.mode === 'static' && /\D/.test(v.prefix.value ?? ''));
      if (alphaPrefix) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['prefix'],
          message: `${v.checkDigit.algorithm} cannot be computed over a non-numeric prefix; use prefix.mode: none`,
        });
      }
    }
    if (v.prefix.mode === 'static' && !v.prefix.value) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prefix', 'value'],
        message: 'prefix.mode: static requires prefix.value',
      });
    }
  });

export type ResidentIdConfig = z.infer<typeof residentIdSchema>;

const subnationalUnitSchema = z.object({
  code: z.string(), // e.g. KT for Katsina -- the deployment's own key, carried on records
  name: z.string(),
  parent: z.string().optional(), // country code
  level: z.enum(['state', 'province', 'region', 'lga', 'ward', 'county']),
  /**
   * The same unit in ISO 3166-2 (`NG-KD`). Optional, because ISO enumerates states and
   * provinces, not wards. When present it is what external vocabularies receive
   * (`issuing_jurisdiction`, `adminUnitL1`) and what a reported locality in either form -- bare
   * suffix or full code -- reconciles against. Checked against the shipped table for the
   * country at load time; a mismatch is reported, not refused (see `iso3166-2.ts`).
   */
  iso3166_2: z
    .string()
    .regex(/^[A-Za-z]{2}-[A-Za-z0-9]{1,3}$/, 'iso3166_2 must look like CC-XXX, e.g. NG-KD')
    .optional(),
  /**
   * Per-unit Resident ID format. A federation lets each subnational unit run its own
   * numbering scheme -- one state on the Crockford default, another on a statutory 12-digit
   * numeric ID -- so a unit may override the country format wholesale. Omit it and the unit
   * inherits the country-level `residentId`. When present, it is a complete ruleset (each
   * omitted field takes the same default as the country format) and is validated the same
   * way, so a unit cannot configure an unsafe or incoherent format.
   */
  residentId: residentIdSchema.optional(),
});

/**
 * Data-protection posture (ORCS §9).
 *
 * The controller is a deployment fact -- one subnational government runs one instance and is
 * the body accountable for what it processes -- so it is declared once rather than passed on
 * every grant. It is optional here and falls back to `credential.issuerName`, which is a
 * defensible default (the body issuing the credential is processing the data to do it) but
 * not always the right one: where an agency issues on behalf of the state, the state is the
 * controller. A deployment SHOULD name it explicitly.
 *
 * `legalBases` are the non-consent bases this jurisdiction relies on. None ship by default:
 * consent is a lawful basis everywhere this vocabulary comes from, and every other basis is
 * somebody's specific statute. Declaring a "public task" entry on a government's behalf would
 * be a guess about their statute book wearing a version number.
 */
const legalBasisSchema = z.object({
  id: z.string().min(1),
  kind: z.enum([
    'consent',
    'contract',
    'legal_obligation',
    'vital_interests',
    'public_task',
    'legitimate_interests',
  ]),
  name: z.string().min(1),
  instrument: z.string().min(1),
  jurisdiction: z.string().min(1),
  controller: z.string().min(1).optional(),
  version: z.string().min(1).default('1.0'),
  effectiveFrom: z.string().min(1),
  effectiveTo: z.string().min(1).optional(),
});

const dataProtectionSchema = z.object({
  /** The accountable body. Falls back to `credential.issuerName`. */
  controller: z.string().min(1).optional(),
  /** A body processing on the controller's behalf, when one does. */
  processor: z.string().min(1).optional(),
  /** Non-consent lawful bases this deployment relies on. */
  legalBases: z.array(legalBasisSchema).default([]),
  /** Basis for grants that name none. Defaults to consent itself. */
  defaultLegalBasisReference: z.string().min(1).optional(),
  /**
   * The data protection officer. Under Nigeria's Directive a controller of major importance
   * designates one, accredited, who vets the impact assessment and files the semi-annual
   * report; a deployment names theirs here so the generated record of processing carries it.
   */
  dpo: z
    .object({
      name: z.string().min(1).optional(),
      email: z.string().min(3).optional(),
      phone: z.string().min(3).optional(),
    })
    .optional(),
  /**
   * Registration with the supervisory authority. In Nigeria: the Commission, a registration
   * number, and the tier -- ministries, departments and agencies are expressly extra-high;
   * more than five thousand data subjects in six months is ultra-high.
   */
  supervisoryRegistration: z
    .object({
      authority: z.string().min(1).optional(),
      registrationNumber: z.string().min(1).optional(),
      tier: z.enum(['standard', 'extra_high', 'ultra_high']).optional(),
    })
    .optional(),
});

export type LegalBasisConfig = z.infer<typeof legalBasisSchema>;

export /**
 * What a resident can do for themselves, and how they prove who they are to do it.
 *
 * Every factor here costs the agency nothing per use except `otp`, which sends an SMS the
 * agency pays for. A deployment lists the factors it accepts for self-service; the default
 * accepts all three so nothing changes for an existing deployment, and a deployment that will
 * not pay for messages removes `otp` and keeps the two free ones. `presentation` is the
 * resident's own credential presented from their wallet (proof of the key it is bound to);
 * `ussd` is the network's attribution of a session to the SIM registered against the record.
 * Deployment-wide: read from the first config loaded, like the other profiles.
 */
const selfServiceSchema = z.object({
  accessLogFactors: z
    .array(z.enum(['presentation', 'ussd', 'otp']))
    .min(1)
    .default(['presentation', 'ussd', 'otp']),
});

/**
 * Self-enrolment: a resident enrolling themselves, with no operator (ADR-0019).
 *
 * Off by default, and a deployment that does not declare it exposes no self-service route.
 * Turning it on is refused at load unless the rest of the configuration can carry it -- see
 * the checks at the end of this file, which are the reason the block can be this small.
 *
 * Distinct from the top-level `selfService` block, which is what an ALREADY ENROLLED resident
 * may do for themselves. This is how somebody becomes one.
 */
const selfEnrolmentSchema = z.object({
  enabled: z.boolean().default(false),
  /**
   * How many times in a day an enrolment may be started for one identifier.
   *
   * Starting one sends a code to a phone the caller may not own. The request limiter keys on
   * the client address (ADR-0013), which does not stop one person's phone being targeted from
   * many addresses, so this is counted against the identifier itself.
   */
  attemptsPerIdentifierPerDay: z.number().int().min(1).max(50).default(3),
  /** How long a started enrolment may be completed for. */
  challengeTtlSeconds: z.number().int().min(60).max(3600).default(600),
  /**
   * The most enrolments that may be waiting to be completed at once. An anonymous caller
   * creates this state, so it is bounded; at the ceiling a start is refused until some expire.
   */
  maxPendingChallenges: z.number().int().min(1).max(1_000_000).default(10_000),
  /**
   * A face match on top of the source's own authentication (ADR-0019 s.3).
   *
   * A code sent to a phone proves control of the phone, and on this channel nobody is
   * looking at who holds it. `required` adds a live capture matched, by the biometric
   * authority, against the portrait the identity source holds. It is an addition and never an
   * alternative: an applicant who passes one and not the other is refused. A capture that is
   * missing, does not match, or comes back without the authority's statement that liveness
   * was checked refuses with `SELF_SERVICE_FACE_MATCH_UNAVAILABLE` and refers the applicant
   * to a desk. Off by default, because many identity sources offer no portrait match.
   */
  faceMatch: z.enum(['none', 'required']).default('none'),
  /**
   * Relying parties that may send an unenrolled person into this channel from their own
   * sign-in and receive them back signed in (ADR-0019 s.8). Each is a `clientId` under
   * `oidc.relyingParties`. Empty by default: a service not listed can still be reached by
   * somebody who enrolled on their own; it cannot start the journey.
   */
  entryPoints: z.array(z.string().min(1)).default([]),
  /**
   * What an address authority may contribute on this channel (ADR-0019 s.9, ADR-0022 s.6).
   *
   * `accepts` lists the methods an authority's answer may count as for a resident enrolling
   * themselves. Empty by default: a desk using an authority does not open it to a route
   * nobody attends. `locationCeiling` caps a `geospatial_match` here, below the method's
   * general ceiling by default, because a location reported by the applicant's own device
   * can be falsified and nobody stood behind the capture. It may be raised as far as the
   * residence policy's ceiling for the method and no further.
   */
  addressVerification: z
    .object({
      accepts: z.array(addressVerdictKindEnum).default([]),
      // Undeclared, it is RAL1 or the desk's own ceiling for the method, whichever is lower.
      locationCeiling: residenceLevelEnum.optional(),
    })
    .prefault({}),
});

/**
 * Applications: a resident applies, an officer decides (ADR-0021).
 *
 * Off by default. With it on, a person may submit what they would otherwise have told an
 * operator at a desk -- the unit, when residence began, an address -- and an officer
 * approves it later, with the applicant present, through the enrolment path that already
 * exists. It needs nothing from the identity source that a desk enrolment does not: the
 * source is not asked anything until the officer is there.
 */
const applicationsSchema = z.object({
  enabled: z.boolean().default(false),
  /** How long an application waits for an officer before it is marked EXPIRED. */
  expireAfterDays: z.number().int().min(1).max(365).default(30),
  /**
   * How many applications may be submitted for one identifier in a day. Nothing is looked
   * up on submission, so this is not protecting the identity source; it stops one person's
   * identifier being used to fill the queue.
   */
  attemptsPerIdentifierPerDay: z.number().int().min(1).max(50).default(3),
  /** The most applications that may be awaiting a decision at once. */
  maxOpen: z.number().int().min(1).max(10_000_000).default(50_000),
});

/**
 * Enrolment capture: what a jurisdiction's counter records beside the credential (ADR-0005).
 *
 * Every part is off until declared. None of it reaches a credential, the statistics export
 * or a relying party: it is stored apart from the record those are built from.
 */
const captureAttributeSchema = z.object({
  /** The field code. Stored and printed under it, so it is an identifier, not free text. */
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/, 'an attribute key is 1-32 characters of [A-Za-z0-9_], starting with a letter'),
  label: z.string().min(1).max(64),
  /**
   * Where permitted values come from: `unit-list` (a declared subnational unit code),
   * `free-text`, or `dataset:<name>` (a list declared under `enrolment.datasets`).
   */
  source: z.string().regex(/^(unit-list|free-text|dataset:[A-Za-z][A-Za-z0-9_]{0,63})$/, 'source is unit-list, free-text or dataset:<name>'),
  /** Enforced when a person is enrolled at a desk. */
  required: z.boolean().default(false),
  /** For `free-text`. */
  maxLength: z.number().int().positive().max(512).optional(),
  /** For `unit-list`: accept only units of this level. */
  level: z.string().optional(),
});

const portraitSchema = z.object({
  /**
   * `none`: a photograph is refused, and one returned by an identity source is dropped.
   * `transient`: a photograph taken at the desk is used for a face match and discarded.
   * `stored`: it is kept, and can be printed. Needs `legalBasisRef`.
   */
  mode: z.enum(['none', 'transient', 'stored']).default('none'),
  maxBytes: z.number().int().positive().max(2_000_000).default(200_000),
  /** The legal basis a stored photograph is kept under. One of `dataProtection.legalBases`. */
  legalBasisRef: z.string().min(1).optional(),
});

const enrolmentSchema = z.object({
  selfService: selfEnrolmentSchema.prefault({}),
  applications: applicationsSchema.prefault({}),
  /**
   * An officer adding residence evidence for somebody already enrolled (ADR-0021 s.6). Off
   * by default: where it is off, a resident's level is whatever their enrolment reached, as
   * it always was. On, a `registrar` may attest more, and where that raises the level under
   * the jurisdiction's own residence policy a new credential replaces the old one.
   */
  addEvidence: z.object({ enabled: z.boolean().default(false) }).prefault({}),
  /**
   * Where a person is seen by an enrolment officer: the office, its hours, what to bring.
   * Shown to somebody the unattended routes could not serve -- an applicant whose face match
   * failed, a resident whose residence level is below what a service needs. Only the
   * jurisdiction knows it, so it is free text, like the appeal path.
   */
  deskPath: z.string().min(1).optional(),
  attributes: z.array(captureAttributeSchema).max(64).default([]),
  /** Named value lists for `dataset:<name>` attributes. */
  datasets: z.record(z.string(), z.array(z.string().min(1).max(128)).max(50_000)).default({}),
  portrait: portraitSchema.prefault({}),
});

/**
 * The printed ID document (ADR-0005 s.3). Off by default.
 *
 * Everything about how it looks is here. What its QR carries is not configurable: it is the
 * credential, so the paper verifies offline exactly as a wallet does.
 */
const idDocumentSchema = z.object({
  enabled: z.boolean().default(false),
  /**
   * `svg` prints from any browser, in whatever font the printing machine has. `pdf` is a
   * fixed page with its font embedded, which is what a card printer or a print shop takes.
   * The same fields, layout and QR either way.
   */
  format: z.enum(['svg', 'pdf']).default('svg'),
  /**
   * For `pdf`: a TrueType or OpenType font file, relative to the directory the configuration
   * is read from. Absent, the font shipped with the software is embedded, which covers Latin
   * (including the hooked and dotted letters of Hausa, Yoruba and Igbo), Greek and Cyrillic.
   * A jurisdiction whose names are written in another script supplies a font that covers it:
   * a document is refused, never set wrongly, when its font lacks a character.
   */
  font: z.string().regex(/\.(ttf|otf)$/i, 'a font is a .ttf or .otf file').optional(),
  /** For `pdf`: the bold face for the heading and the values. Absent, `font` is used. */
  fontBold: z.string().regex(/\.(ttf|otf)$/i, 'a font is a .ttf or .otf file').optional(),
  /** Width and height in CSS pixels at 96 per inch. */
  size: z.tuple([z.number().positive().max(4000), z.number().positive().max(4000)]).default([350, 500]),
  /** A PNG, JPEG or SVG file, relative to the directory the configuration is read from. */
  logo: z.string().optional(),
  palette: z
    .object({
      primary: z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'a colour is #RRGGBB').default('#1F3A5F'),
      accent: z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'a colour is #RRGGBB').default('#C9A227'),
    })
    .prefault({}),
  /** Record fields and declared attribute keys, in printing order. */
  fields: z.array(z.string()).max(24).default(['residentId', 'fullName', 'dateOfBirth', 'gender', 'subnationalUnit']),
  /** What a field is called on the document, in the jurisdiction's own language. */
  labels: z.record(z.string(), z.string().min(1).max(64)).default({}),
  /** The heading. Absent, the credential issuer's name. */
  title: z.string().min(1).max(96).optional(),
  footer: z.array(z.string().max(160)).max(4).default([]),
  /** Print the stored portrait. Needs `enrolment.portrait.mode: stored`. */
  showPortrait: z.boolean().default(false),
});

/**
 * Where the resident id comes from (ADR-0005 s.4). `generated` mints it here, under the
 * `residentId` format. `external` asks the system that owns the number, and holds the answer
 * to the same format and to uniqueness on this register.
 */
const residentIdSourceSchema = z.object({
  mode: z.enum(['generated', 'external']).default('generated'),
  external: z
    .object({
      /** `MOCK`, `GENERIC_HTTP`, or the code of an installed adapter. */
      adapter: z.string().min(1),
      /** The assigning system's name, for the audit trail and the record of processing. */
      name: z.string().min(1).optional(),
      /**
       * Which fields about the person are sent to it. Empty by default: asking is a
       * disclosure to a third party, and nothing about the person goes unless listed.
       */
      send: z.array(z.enum(RESIDENT_ID_SOURCE_FIELDS)).default([]),
      baseUrl: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
      auth: z
        .object({
          type: z.enum(['none', 'apiKey', 'bearer', 'basic']).default('none'),
          headerName: z.string().optional(),
          secretEnv: z.string().optional(),
          usernameEnv: z.string().optional(),
        })
        .optional(),
      request: z
        .object({
          method: z.enum(['POST', 'GET']).default('POST'),
          path: z.string().default(''),
          bodyTemplate: z.record(z.string(), z.string()).optional(),
          headers: z.record(z.string(), z.string()).optional(),
          /** Dot-path to the assigned id in the response. */
          idPath: z.string().min(1),
        })
        .optional(),
    })
    .optional(),
});

export type EnrolmentCaptureAttribute = z.infer<typeof captureAttributeSchema>;
export type PortraitConfig = z.infer<typeof portraitSchema>;
export type IdDocumentConfig = z.infer<typeof idDocumentSchema>;
export type ResidentIdSourceSettings = z.infer<typeof residentIdSourceSchema>;

export type SelfEnrolmentConfig = z.infer<typeof selfEnrolmentSchema>;
export type ApplicationsConfig = z.infer<typeof applicationsSchema>;

const countryConfigSchema = z
  .object({
  countryCode: z.string().length(2),
  countryName: z.string(),
  defaultSubnationalUnit: z.string().optional(),
  foundational: foundationalSchema,
  residency: residencySchema.prefault({}),
  credential: credentialSchema,
  // Country-default Resident ID format; a subnationalUnit may override it. Omit it for the
  // default KT-XXXX-XXXX-C scheme.
  residentId: residentIdSchema.prefault({}),
  // Both default to today's behaviour, so a config that omits them is unchanged.
  wallet: walletSchema.prefault({}),
  presentation: presentationSchema.prefault({}),
  // Sign-in relying parties. Empty by default: a deployment that does not use SSO simply
  // omits this, and no RPs are registered.
  oidc: oidcSchema.prefault({}),
  // An external provider residents may sign in with (this deployment as the RELYING party).
  // Absent by default: nothing here is required to run.
  upstreamOidc: upstreamOidcSchema.optional(),
  // Deployment-wide profiles. Read from the default (first) country config, the same way
  // the presentation profile is. Omit them and you get: shared-key operator auth with a
  // boot warning, no messaging, and no contact directory.
  operatorAuth: operatorAuthSchema.prefault({}),
  messaging: messagingSchema.optional(),
  contactDirectory: contactDirectorySchema.prefault({}),
  // Biometric authority for the AAL3 step-up. Deployment-wide; default NONE (no step-up).
  biometric: biometricSchema.prefault({}),
  // Outside authorities that can answer for residence. None by default (ADR-0022).
  addressVerification: addressVerificationSchema.prefault({}),
  // Cross-issuer trust. Deployment-wide, read from the default config. Empty by default:
  // a deployment trusts only its own issuer until it names peers here.
  federation: federationSchema.prefault({}),
  // Resident self-service and the factors it accepts. Deployment-wide; see selfServiceSchema.
  selfService: selfServiceSchema.prefault({}),
  // How a person may enrol with no operator. Off by default; see selfEnrolmentSchema.
  enrolment: enrolmentSchema.prefault({}),
  // The printed ID document, and where the resident id comes from. Both default to today's
  // behaviour: nothing is printed, and the id is minted here (ADR-0005).
  idDocument: idDocumentSchema.prefault({}),
  residentIdSource: residentIdSourceSchema.prefault({}),
  // Who is accountable for the personal data, and under what law (ORCS §9).
  dataProtection: dataProtectionSchema.prefault({}),
  subnationalUnits: z.array(subnationalUnitSchema).default([]),
  })
  .superRefine((v, ctx) => {
    // The Legal Basis Registry is a closed vocabulary (ORCS §9), and the default reference is
    // the one every grant that names nothing else will cite. Catching an unknown id here
    // turns "every consent on this deployment is refused at run time" into a refusal to
    // start, which is the cheaper way to find out.
    const declared = new Set([CONSENT_LEGAL_BASIS_ID, ...v.dataProtection.legalBases.map((b) => b.id)]);
    const fallback = v.dataProtection.defaultLegalBasisReference;
    if (fallback && !declared.has(fallback)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dataProtection', 'defaultLegalBasisReference'],
        message:
          `dataProtection.defaultLegalBasisReference "${fallback}" is not declared in ` +
          `dataProtection.legalBases, and is not the built-in "${CONSENT_LEGAL_BASIS_ID}". ` +
          'Every legalBasisReference must resolve through the registry (ORCS §9).',
      });
    }
    const seen = new Set<string>();
    for (const b of v.dataProtection.legalBases) {
      if (seen.has(b.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dataProtection', 'legalBases'],
          message: `duplicate legal basis id "${b.id}"; a replaced basis would silently change the meaning of every consent citing it`,
        });
      }
      seen.add(b.id);
      // Validated here as well as in the registry, so an unreadable date is a config error at
      // load rather than a registry exception thrown out of platform init -- same failure,
      // but one of them names the file and the field.
      for (const field of ['effectiveFrom', 'effectiveTo'] as const) {
        const value = b[field];
        if (value !== undefined && !Number.isFinite(Date.parse(value))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['dataProtection', 'legalBases'],
            message: `legal basis "${b.id}" has an unparseable ${field} ("${value}")`,
          });
        }
      }
      if (b.id === CONSENT_LEGAL_BASIS_ID) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['dataProtection', 'legalBases'],
          message: `"${CONSENT_LEGAL_BASIS_ID}" is registered by the platform and must not be redeclared`,
        });
      }
    }

    // A mode is only meaningful with the block that configures it. Catching this at load
    // time turns a silent fallback to shared-key auth into a refusal to start.
    if (v.operatorAuth.mode === 'oidc' && !v.operatorAuth.oidc) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['operatorAuth', 'oidc'],
        message: 'operatorAuth.mode: oidc requires an operatorAuth.oidc block (issuer, audience)',
      });
    }
    if (v.contactDirectory.mode === 'external' && !v.contactDirectory.external) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['contactDirectory', 'external'],
        message: 'contactDirectory.mode: external requires a contactDirectory.external block',
      });
    }
    if (v.messaging && !knownMessagingProviders().includes(v.messaging.provider)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['messaging', 'provider'],
        message:
          `messaging.provider "${v.messaging.provider}" is not known. Known: ` +
          `${knownMessagingProviders().join(', ')}. An aggregator with no preset is configured ` +
          'as GENERIC_HTTP with its own request block.',
      });
    }
    // The dev sender writes live one-time codes to stdout. Requiring an explicit
    // acknowledgement is what stops a config copied from the demo into a real deployment
    // from silently disabling the fallback factor's confidentiality.
    if (v.messaging?.provider === 'LOG' && !v.messaging.acknowledgeInsecureLogProvider) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['messaging', 'provider'],
        message:
          'messaging.provider: LOG writes one-time codes to the service log. Set ' +
          'messaging.acknowledgeInsecureLogProvider: true to confirm this is a development ' +
          'deployment, or configure a real aggregator.',
      });
    }
    if (v.messaging && v.messaging.provider !== 'LOG' && v.contactDirectory.mode === 'none') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['contactDirectory', 'mode'],
        message:
          'messaging is configured but contactDirectory.mode is none, so no message can ever ' +
          'be addressed. Set a contact directory, or remove the messaging block.',
      });
    }
    // Self-enrolment removes the operator, so everything the operator was covering has to be
    // carried by configuration that is checked here. Each of these is a way the channel would
    // otherwise start and then decide about people without what it owes them (ADR-0019 s.5).
    if (v.enrolment.selfService.enabled) {
      const at = ['enrolment', 'selfService', 'enabled'];
      const binding = v.residency.applicantBinding;
      if (!binding.required || !binding.acceptedMethods.includes('authoritative_authentication')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            'self-enrolment requires residency.applicantBinding.required: true with ' +
            'authoritative_authentication among its acceptedMethods. With binding optional, ' +
            'anyone who knows an identifier could enrol as its owner, and nobody is present ' +
            'to notice.',
        });
      }
      const eligible = ownerAuthenticationOf(v.foundational.provider, {
        authenticatesApplicant: v.foundational.authenticatesApplicant,
      });
      if (!eligible) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            `self-enrolment requires a foundational provider that authenticates the owner of ` +
            `the identifier at the source; "${v.foundational.provider}" does not. ` +
            `foundational.authenticatesApplicant is a declaration and is not enough on a route ` +
            `nobody attends. Providers that qualify: ${ownerAuthenticatingProviders().join(', ')}.`,
        });
      }
      if (!v.residency.humanReview) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            'self-enrolment requires residency.humanReview: every decision on this channel is ' +
            'taken by the software alone, so every applicant is owed a way to reach a person.',
        });
      }
      if (!v.credential.appealPath) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            'self-enrolment requires credential.appealPath: a refusal with nowhere to contest ' +
            'it is not one a person can act on.',
        });
      }
    }
    // The face match (ADR-0019 s.3). Declared without an authority that can give the verdict
    // it depends on, it would refuse every applicant, or worse, be read as satisfied.
    if (v.enrolment.selfService.faceMatch === 'required') {
      const at = ['enrolment', 'selfService', 'faceMatch'];
      const faceIssue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: at, message });
      if (!v.enrolment.selfService.enabled) {
        faceIssue('faceMatch: required has no effect unless enrolment.selfService.enabled is true.');
      }
      if (v.biometric.provider === 'NONE') {
        faceIssue(
          'faceMatch: required needs a biometric authority (biometric.provider). The verdict ' +
            'has to come from an authority that holds the portrait; nothing the applicant\'s ' +
            'device reports is read.',
        );
      }
      if (v.biometric.provider === 'GENERIC_HTTP') {
        if (!v.biometric.request?.identity) {
          faceIssue(
            'faceMatch: required needs biometric.request.identity: an applicant has no ' +
              'residentId yet, so the authority must be asked about the foundational identifier.',
          );
        }
        if (!v.biometric.request?.livenessFlag) {
          faceIssue(
            'faceMatch: required needs biometric.request.livenessFlag: a match without the ' +
              'authority\'s statement that liveness was checked proves a photograph resembles ' +
              'the owner, and is treated as a non-match.',
          );
        }
      }
      const owner = ownerAuthenticationOf(v.foundational.provider, {
        authenticatesApplicant: v.foundational.authenticatesApplicant,
      });
      const typed = v.foundational.inputs.filter(
        (i) => i.required && !i.secret && i.key !== owner?.proofInput,
      );
      if (owner?.challenge === 'redirect' || typed.length === 0) {
        faceIssue(
          'faceMatch: required needs a foundational identifier the applicant types, because ' +
            'that is what the authority is asked about. A source the applicant signs in at ' +
            'releases none to this request, and a face match for it is not built.',
        );
      }
      if (!v.enrolment.deskPath) {
        faceIssue(
          'faceMatch: required needs enrolment.deskPath. Face matching fails unevenly across ' +
            'people, cameras and lighting, and a person without a camera cannot attempt it, so ' +
            'a failed match has to send the applicant somewhere a person will see them.',
        );
      }
    }
    // Entry points (ADR-0019 s.8): each must be a service this jurisdiction declared, and the
    // channel they hand people into must exist and be one the sign-in page can carry.
    v.enrolment.selfService.entryPoints.forEach((clientId, i) => {
      const at = ['enrolment', 'selfService', 'entryPoints', i];
      if (!v.oidc.relyingParties.some((rp) => rp.clientId === clientId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message: `entry point "${clientId}" is not a relying party declared under oidc.relyingParties`,
        });
      }
    });
    if (v.enrolment.selfService.entryPoints.length > 0) {
      const at = ['enrolment', 'selfService', 'entryPoints'];
      if (!v.enrolment.selfService.enabled) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message: 'entryPoints hand people into self-enrolment, which enrolment.selfService.enabled has not switched on.',
        });
      }
      const owner = ownerAuthenticationOf(v.foundational.provider, {
        authenticatesApplicant: v.foundational.authenticatesApplicant,
      });
      if (v.residency.residence.anchor === 'address') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            'entryPoints are not built for a jurisdiction that anchors residency on addresses: ' +
            'the enrolment step on a service\'s sign-in page does not collect one, so every ' +
            'applicant it sent in would be refused.',
        });
      }
      if (owner && owner.challenge !== 'otp') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            'entryPoints are built for a source that challenges the owner with a one-time ' +
            'code. This source is one the applicant signs in at, and enrolling through it from ' +
            'a service\'s sign-in page is not built.',
        });
      }
    }
    // Enrolment capture (ADR-0005). Each of these is a configuration that would otherwise
    // load and then do nothing, or do something the jurisdiction did not declare.
    const attributeKeys = new Set<string>();
    v.enrolment.attributes.forEach((a, i) => {
      const at = ['enrolment', 'attributes', i];
      if (attributeKeys.has(a.key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...at, 'key'], message: `attribute "${a.key}" is declared twice` });
      }
      attributeKeys.add(a.key);
      // A name every object already answers to. Stored under it, a value could not be told
      // from "no value", and the printed document would read a function where a ward goes.
      if (a.key in {}) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...at, 'key'],
          message: `"${a.key}" is a name built into every object and cannot be an attribute key; choose another.`,
        });
      }
      if ((ID_DOCUMENT_RECORD_FIELDS as readonly string[]).includes(a.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...at, 'key'],
          message:
            `"${a.key}" is a field of the resident's record and cannot be declared as a local ` +
            'attribute: a second value under the same name would be printed in place of the verified one.',
        });
      }
      if (a.source.startsWith('dataset:') && !(a.source.slice('dataset:'.length) in v.enrolment.datasets)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...at, 'source'],
          message: `${a.source} names a dataset that enrolment.datasets does not declare, so no value could ever be accepted.`,
        });
      }
      if (a.source === 'unit-list' && v.subnationalUnits.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...at, 'source'],
          message: 'a unit-list attribute needs subnationalUnits to be declared: there is no list to choose from.',
        });
      }
    });
    const portrait = v.enrolment.portrait;
    if (portrait.mode === 'stored') {
      if (!portrait.legalBasisRef) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['enrolment', 'portrait', 'legalBasisRef'],
          message:
            'enrolment.portrait.mode: stored keeps a photograph of every resident, which changes what a ' +
            'breach of this deployment exposes. It requires legalBasisRef, naming the law it is kept under. ' +
            'A jurisdiction that needs a photograph only to match a face uses mode: transient.',
        });
      } else if (!declared.has(portrait.legalBasisRef)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['enrolment', 'portrait', 'legalBasisRef'],
          message:
            `enrolment.portrait.legalBasisRef "${portrait.legalBasisRef}" is not declared in ` +
            'dataProtection.legalBases. Every legalBasisReference must resolve through the registry (ORCS §9).',
        });
      }
    }
    if (portrait.mode === 'transient' && v.biometric.provider === 'NONE') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['enrolment', 'portrait', 'mode'],
        message:
          'enrolment.portrait.mode: transient takes a photograph to match a face and then discards it, ' +
          'and biometric.provider is NONE: with no authority to match against, the photograph would be ' +
          'taken and thrown away. Configure a biometric authority, or leave the mode at none.',
      });
    }
    if (portrait.mode === 'transient' && v.biometric.provider === 'GENERIC_HTTP' && !v.biometric.request?.identity) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['enrolment', 'portrait', 'mode'],
        message:
          'enrolment.portrait.mode: transient needs biometric.request.identity: a person being enrolled ' +
          'has no residentId yet, so the authority must be asked about the foundational identifier.',
      });
    }
    v.idDocument.fields.forEach((f, i) => {
      if (!(ID_DOCUMENT_RECORD_FIELDS as readonly string[]).includes(f) && !attributeKeys.has(f)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['idDocument', 'fields', i],
          message:
            `idDocument.fields names "${f}", which is neither a field of the resident's record ` +
            `(${ID_DOCUMENT_RECORD_FIELDS.join(', ')}) nor an attribute declared under enrolment.attributes.`,
        });
      }
    });
    if (v.idDocument.format === 'pdf' && v.idDocument.logo && /\.svg$/i.test(v.idDocument.logo)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['idDocument', 'logo'],
        message: 'idDocument.format: pdf cannot place an SVG logo; supply a .png or .jpg, or print the SVG document.',
      });
    }
    if (v.idDocument.fontBold && !v.idDocument.font) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['idDocument', 'fontBold'],
        message: 'idDocument.fontBold needs idDocument.font: a bold face beside the shipped regular one would mix two typefaces.',
      });
    }
    if (v.idDocument.showPortrait && portrait.mode !== 'stored') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['idDocument', 'showPortrait'],
        message: 'idDocument.showPortrait needs enrolment.portrait.mode: stored: no photograph is kept to print.',
      });
    }
    const idSource = v.residentIdSource;
    if (idSource.mode === 'external') {
      const at = ['residentIdSource', 'external'];
      const ext = idSource.external;
      if (!ext) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: at, message: 'residentIdSource.mode: external needs an external block naming the adapter.' });
      } else {
        if (!knownResidentIdSources().includes(ext.adapter)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [...at, 'adapter'],
            message:
              `residentIdSource.external.adapter "${ext.adapter}" is not installed. Known: ` +
              `${knownResidentIdSources().join(', ')}. An adapter for a particular system is installed ` +
              'with installResidentIdSource() before configuration is read.',
          });
        }
        if (ext.adapter === 'GENERIC_HTTP' && (!ext.baseUrl || !ext.request)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: at,
            message: 'residentIdSource GENERIC_HTTP needs baseUrl and a request block with idPath.',
          });
        }
        // A template may not send what `send` does not list. The adapter would blank it
        // anyway; refusing here tells the jurisdiction its request is not the one it wrote.
        const templates = [ext.request?.path ?? '', ...Object.values(ext.request?.bodyTemplate ?? {})];
        for (const field of RESIDENT_ID_SOURCE_FIELDS) {
          if (!ext.send.includes(field) && templates.some((t) => t.includes(`{${field}}`))) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...at, 'send'],
              message:
                `the request uses {${field}} and residentIdSource.external.send does not list it. ` +
                'Sending a field about a person to the assigning system is a disclosure the jurisdiction declares.',
            });
          }
        }
      }
    }
    // Address authorities and corroboration (ADR-0022). Each of these is a configuration
    // that would start and then either never count the evidence it was set up to gather, or
    // count it for something it is not.
    const residencePolicy = v.residency.residence;
    const ceilingOf = (m: keyof typeof DEFAULT_METHOD_CEILING) =>
      residencePolicy.methodCeiling?.[m as keyof typeof residencePolicy.methodCeiling] ??
      DEFAULT_METHOD_CEILING[m];
    const authorityIds = new Set<string>();
    v.addressVerification.authorities.forEach((a, i) => {
      const at = ['addressVerification', 'authorities', i];
      if (authorityIds.has(a.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...at, 'id'], message: `duplicate address authority id "${a.id}"` });
      }
      authorityIds.add(a.id);
      if (!residencePolicy.acceptedMethods.includes(a.attests)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...at, 'attests'],
          message:
            `address authority "${a.id}" attests ${a.attests}, which residency.residence.acceptedMethods ` +
            'does not list, so its answer could never count. List the method, or remove the authority.',
        });
      }
      const shape = addressAuthorityShapeError(a);
      if (shape) ctx.addIssue({ code: z.ZodIssueCode.custom, path: at, message: shape });
    });
    const selfAddress = v.enrolment.selfService.addressVerification;
    for (const method of selfAddress.accepts) {
      const at = ['enrolment', 'selfService', 'addressVerification', 'accepts'];
      if (!residencePolicy.acceptedMethods.includes(method)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message: `self-service accepts ${method}, which residency.residence.acceptedMethods does not list`,
        });
      }
      if (!v.addressVerification.authorities.some((a) => a.attests === method)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message: `self-service accepts ${method}, but no address authority is declared that attests it`,
        });
      }
    }
    // On a route nobody attends the applicant supplies the reference, so an answer about a
    // reference alone could be about anybody's observation -- a neighbour's, say. There the
    // authority must also be told who it is being asked about (ADR-0022 s.3).
    // A location match is the exception: it is about a place, and it is capped for this
    // channel by locationCeiling for exactly this reason.
    v.addressVerification.authorities.forEach((a, i) => {
      if (
        a.attests !== 'geospatial_match' &&
        selfAddress.accepts.includes(a.attests) &&
        a.provider === 'GENERIC_HTTP' &&
        !addressAuthorityAsksAboutPerson(a)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['addressVerification', 'authorities', i, 'request'],
          message:
            `self-service accepts ${a.attests}, but address authority "${a.id}" is asked only ` +
            'about a {reference} the applicant supplies. Its request must also carry an ' +
            '{identifier:<name>}, or an applicant could present somebody else\'s check.',
        });
      }
    });
    if (
      selfAddress.locationCeiling != null &&
      RESIDENCE_LEVEL_RANK[selfAddress.locationCeiling] > RESIDENCE_LEVEL_RANK[ceilingOf('geospatial_match')]
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['enrolment', 'selfService', 'addressVerification', 'locationCeiling'],
        message:
          `locationCeiling ${selfAddress.locationCeiling} is above this jurisdiction's ceiling for ` +
          `geospatial_match (${ceilingOf('geospatial_match')}). A route nobody attends may not count ` +
          'a location for more than the desk does.',
      });
    }
    for (const [method, rule] of Object.entries(residencePolicy.corroboration ?? {})) {
      if (!rule) continue;
      const at = ['residency', 'residence', 'corroboration', method];
      const m = method as keyof typeof DEFAULT_METHOD_CEILING;
      if (!residencePolicy.acceptedMethods.includes(m as (typeof residencePolicy.acceptedMethods)[number])) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: at, message: `corroboration is declared for ${method}, which acceptedMethods does not list` });
      }
      if ((rule.with as string[]).includes(method)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...at, 'with'], message: `${method} cannot corroborate itself: a second piece of the same method is the same kind of evidence twice` });
      }
      for (const w of rule.with) {
        if (!residencePolicy.acceptedMethods.includes(w)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...at, 'with'], message: `corroboration for ${method} names ${w}, which acceptedMethods does not list` });
        }
      }
      if (RESIDENCE_LEVEL_RANK[rule.ceiling] <= RESIDENCE_LEVEL_RANK[ceilingOf(m)]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...at, 'ceiling'],
          message: `corroboration ceiling ${rule.ceiling} for ${method} is not above the method's own ceiling (${ceilingOf(m)}), so the rule would do nothing`,
        });
      }
    }
    // An application is decided by an officer through the ordinary enrolment path, so the
    // configuration has to be one under which an officer CAN decide, and under which a
    // refusal has somewhere to go (ADR-0021 s.4).
    if (v.enrolment.applications.enabled) {
      const at = ['enrolment', 'applications', 'enabled'];
      if (!v.credential.appealPath) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            'applications require credential.appealPath: an application an officer rejects ' +
            'becomes a refusal, and a refusal with nowhere to contest it is not one a person ' +
            'can act on.',
        });
      }
      const binding = v.residency.applicantBinding;
      const officerCanBind =
        !binding.required ||
        binding.acceptedMethods.some((m) =>
          ['attended_comparison', 'face_match', 'fingerprint_match'].includes(m),
        ) ||
        v.foundational.authenticatesApplicant === true;
      if (!officerCanBind) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            'applications require a binding an officer can establish: with ' +
            'applicantBinding.required and none of attended_comparison, face_match or ' +
            'fingerprint_match accepted, and a source that does not authenticate the ' +
            'applicant, no application could ever be approved -- a queue with no exit.',
        });
      }
      if (!v.foundational.inputs.some((i) => i.required && !i.secret)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: at,
          message:
            'applications require at least one required, non-secret foundational input: the ' +
            'identifier an application is made for. A source the applicant signs in at has ' +
            'none, and is served by self-enrolment instead.',
        });
      }
    }
    // Pairwise subjects are undone by handing every RP the correlatable claim anyway, so
    // flag the combination rather than letting it look like a privacy control.
    if (v.oidc.subjectType === 'pairwise') {
      const all = v.oidc.relyingParties;
      const withResidency = all.filter((rp) => rp.scopes.includes('residency'));
      if (all.length > 1 && withResidency.length === all.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['oidc', 'relyingParties'],
          message:
            'every relying party is granted the `residency` scope, which releases the same ' +
            'resident_id to all of them -- so pairwise subject identifiers prevent no ' +
            'correlation. Grant `residency` only to RPs with a lawful basis for the number.',
        });
      }
    }
  });

export type WalletProfile = z.infer<typeof walletSchema>;
export type PresentationProfile = z.infer<typeof presentationSchema>;

export type CountryConfig = z.infer<typeof countryConfigSchema>;

export function parseCountryConfig(raw: unknown): CountryConfig {
  return countryConfigSchema.parse(raw);
}

/**
 * Load and validate every YAML file in a directory into a keyed map.
 *
 * The file list is sorted, because insertion order is load-bearing: several
 * deployment-wide profiles (the presentation profile, operator authentication, messaging)
 * are read from the FIRST config loaded. `readdirSync` gives no ordering guarantee across
 * platforms or filesystems, so without this the mode a deployment runs in could differ
 * between two machines holding identical files.
 */
export function loadCountryConfigs(
  dir: string,
  /**
   * Where `<CC>.json` ISO 3166-2 tables live, for the start-up unit-code check. Defaults to
   * `../iso3166-2` beside the countries directory, which is the repository layout; a
   * deployment that lays its config out differently names it. A country with no table there
   * is simply not checked.
   */
  subdivisionTablesDir: string = join(dir, '..', 'iso3166-2'),
): Map<string, CountryConfig> {
  const map = new Map<string, CountryConfig>();
  for (const file of readdirSync(dir).sort()) {
    if (!/\.(ya?ml)$/i.test(file)) continue;
    const raw = loadYaml(readFileSync(join(dir, file), 'utf8'));
    const cfg = parseCountryConfig(raw);
    assertHumanReviewDeclared(cfg, file);
    reportUnknownUnitCodes(cfg, file, loadSubdivisionTable(subdivisionTablesDir, cfg.countryCode));
    map.set(cfg.countryCode.toUpperCase(), cfg);
  }
  return map;
}


/**
 * Say, once at start-up, which declared unit codes the country's ISO 3166-2 table (a data
 * file under `config/iso3166-2/`, when one ships) cannot vouch for. A warning rather than a refusal: wards and LGAs are not in ISO, and a jurisdiction's own
 * scheme is legitimate. What this catches is the state code that was typed wrong, or declared
 * in one form here and another in the register that will be reconciled against it.
 */
function reportUnknownUnitCodes(
  cfg: CountryConfig,
  file: string,
  table: ReturnType<typeof loadSubdivisionTable>,
): void {
  for (const w of unitCodeWarnings(cfg.countryCode, cfg.subnationalUnits, table)) {
    console.warn(`[country-config] ${file}: unit ${w.unitCode}: ${w.message}`);
  }
}


/**
 * A jurisdiction that can decide alone must say where a person goes to be heard.
 *
 * Nigeria's NDPA 2023 §37, GDPR Article 22 and Convention 108+ all give a person subject to a
 * solely-automated decision with legal effect the right to obtain HUMAN INTERVENTION, to put
 * their case, and to have it reconsidered by somebody able to reach a different answer. The
 * statutory exceptions -- contract, authorised by law, consent -- permit such decisions being
 * taken; they do not remove that safeguard.
 *
 * Refused at load rather than warned about. There is no safe degraded mode: a deployment that
 * automates residency decisions with nowhere to appeal leaves somebody refused by software with
 * nobody to ask, and that failure stays invisible until it is a person's problem. Same posture
 * as the secrets that refuse to boot rather than fall back to a guessable default.
 *
 * Checked HERE rather than inside the schema, deliberately. The obligation falls on a
 * DEPLOYMENT, and a deployment is what this function builds -- YAML, read from disk, at boot.
 * A test assembling a config object in memory is not one, and putting the rule in the schema
 * made every fixture in the tree carry a compliance declaration on behalf of a jurisdiction
 * that does not exist. The rule is no weaker for sitting at the boundary; it is aimed at the
 * thing it actually governs.
 */
export function assertHumanReviewDeclared(cfg: CountryConfig, source = 'config'): void {
  const automatable = permitsAutomatedDecisions({
    bindingRequired: cfg.residency.applicantBinding.required,
    acceptedBindingMethods: cfg.residency.applicantBinding.acceptedMethods,
    acceptedResidenceMethods: cfg.residency.residence.acceptedMethods,
  });
  if (automatable && !cfg.residency.humanReview) {
    throw new Error(
      `${source}: this jurisdiction accepts methods that permit a residency decision to be ` +
        'taken with no person involved, so residency.humanReview.path MUST declare where an ' +
        'affected person obtains human review (NDPA 2023 s.37, GDPR Art.22, Convention 108+). ' +
        'Either declare it, or require a human method: applicantBinding.acceptedMethods ' +
        '[attended_comparison] with required true, or residence.acceptedMethods ' +
        '[authority_attestation].',
    );
  }
}
