# OpnResidex

Formerly OpenResidency. The repository, and the product name in these documents, changed in
November 2026; some technical names keep the old one, and [`CHANGELOG.md`](CHANGELOG.md) lists
which.

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Harmonizedx/opnresidex/badge)](https://scorecard.dev/viewer/?uri=github.com/Harmonizedx/opnresidex)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18035/badge)](https://www.bestpractices.dev/projects/18035)

**Having a national ID is not the same as being able to prove where you live — and public
services are delivered where you live.**

OpnResidex lets any state, province or county verify residents against their national ID,
issue a W3C credential that verifies offline, and run one secure login across every sector
service — reaching feature phones over USSD and SMS. It is open-source **subnational trust
infrastructure**: governments establish, manage and exchange verified relationships between
residents and their jurisdictions, giving them inclusive, privacy-preserving access to
public services.

**One deployment, one jurisdiction.** Each subnational government runs its own instance, owning
its data, keys and policies. A person holding a family home in one state, employment in another
and study in a third holds **three relationships across three deployments** — no instance ever
holds another jurisdiction's records, because a state asserting authority over its neighbours is
the thing this deliberately does not do. Those relationships reach each other as verifiable
credentials, through the federation trust list, rather than as rows in a shared table.

Packaged to be registered and reused as a **Digital Public Good (DPG)**: a jurisdiction-neutral open
core, built first against Nigeria's states and reusable, unchanged, by any country. Nigeria is a
configuration profile, not the model: six jurisdiction configs and eight foundational adapters ship.
Five adapters are about no identity scheme and live in the core (`src/core/foundational/adapters/`);
the three for particular schemes, NIN among them, live outside it in `src/adapters/` and are
installed as modules. The core's code names no country and no identity scheme, and the acceptance
suite fails the build if one appears ([ADR-0023](docs/adr/0023-the-core-names-no-jurisdiction-and-no-identity-scheme.md)).

It turns this flow into infrastructure any state, province, or county can deploy and own:

```
Resident
   -> verify against ANY national/foundational ID source (NIN, Aadhaar, Huduma, ... — API, XML/SOAP, or an imported register)
   -> issue a verifiable State Residency credential (W3C VC, works offline)
   -> one login across every sector service (Health, Tax, Permits, Subsidy, Education, ...)
```

The foundational identity source is a configuration choice, the residency credential is a W3C
Verifiable Credential, the credential verifies offline, and cross-sector access is delivered
through standards-based OpenID Connect. No jurisdiction's rules are hard-coded in the core —
see [The rules a jurisdiction sets](#the-rules-a-jurisdiction-sets) for exactly which rules
are config and which are invariants nobody can override.

## Why not just use the national ID?

Because it answers a different question. A national ID establishes **who a person is**. A
residency record establishes **which jurisdiction they belong to today**, and that is the question
a state health scheme, a tax authority or a school placement actually decides on. OpnResidex does
not replace the national ID or compete with it: verification against it is the first step, and the
residency credential sits on top of the identity it establishes.

An applicant who has no national ID cannot be enrolled, and is not simply turned away: the desk
refers them, the referral is counted by unit, and the residence evidence they brought is kept
for a bounded period so the enrolment is completed, not restarted, when they return with one
([ADR-0016](docs/adr/0016-applicants-without-a-foundational-identifier.md)).

| | National ID | Residency credential |
|---|---|---|
| **Question answered** | Is this a real, unique person? | Does this jurisdiction hold a residency record for that person? |
| **Who issues and corrects it** | The national authority | The state, province or county, under its own law |
| **How many a person has** | One | One per jurisdiction they have a relationship with |
| **Where they live** | At most, a locality captured when they enrolled | Assessed against evidence, with its strength and age stated |
| **What a service receives** | The identifier itself | A signed credential and a login; never the national ID number |

The differences, and where each one is enforced:

- **Identity is not residency.** A foundational match proves the identity record is genuine. It
  says nothing about whether the person lives in the jurisdiction now, so residence is evidenced
  separately and graded RAL0 to RAL3 (`src/core/proofing/residence.ts`).
- **A national record's address is a snapshot.** It is taken at enrolment and nothing obliges it
  to follow the person when they move. So the residence locality a foundational source returns is
  used as evidence only where a deployment opts in, and is capped at RAL1 by default. A
  jurisdiction can also set `recencyDays` so that old or undated evidence cannot reach the higher
  levels.
- **Identity is singular, residency is plural.** One person can hold a family home in one state,
  employment in another and study in a third: one national ID, three relationships, each held by
  the jurisdiction it is with and verifiable by the others through the federation trust list.
- **The state has no authority over the national record.** It cannot correct it, extend it or
  attach its own eligibility rules to it. A residency record is the state's own: its data, its
  keys, and its residence rule (`minimumDurationDays`) taken from its own law.
- **The national number stays where it belongs.** It never leaves the foundational adapter and is
  never stored, only an HMAC-tokenized `subjectRef`. Sector services get one login and a
  pairwise identifier, so the national ID does not become a key that links a person across every
  service they use.
- **A decision someone can contest.** A refused application is recorded with its reason and a
  reference the applicant appeals with, and a suspended or revoked credential carries its reason,
  authority and appeal path. The appeal route itself is the jurisdiction's to configure and run.

What the credential does not do is listed with the same care under
[Honest caveats](#honest-caveats-this-is-a-foundation-not-a-finished-national-system): it does not
prove identity on its own, and it does not prove ownership or occupancy of an address.

## Where to start

| If you are… | Go to |
|---|---|
| **Deploying** OpnResidex for a jurisdiction | [Quickstart](#quickstart) → [Onboarding a jurisdiction](#onboarding-a-jurisdiction) → [`docs/DEPLOY.md`](docs/DEPLOY.md) |
| **Integrating** an existing service (an MDA, an education/health platform) | [Integrating a service](#integrating-a-service) → [`docs/API.md`](docs/API.md), [`docs/SDK.md`](docs/SDK.md), [`docs/INTEROP.md`](docs/INTEROP.md) |
| **Evaluating** it as a Digital Public Good / funding it | [DPG alignment](#digital-public-good-alignment) → [`docs/DPG.md`](docs/DPG.md) |
| **Running this in a country that already uses MOSIP** | [`docs/MOSIP.md`](docs/MOSIP.md) — eSignet sign-in, IDA authentication, verifying Inji Certify credentials, and how far each is actually verified |
| **Governing a deployment: who operates, which law, who pays, remediation, trust between states** | [`docs/DEPLOYMENT-GOVERNANCE.md`](docs/DEPLOYMENT-GOVERNANCE.md) — the Safeguards questions, answered where the software can and assigned where the jurisdiction must |
| **Setting a jurisdiction's issuance policy** | [The rules a jurisdiction sets](#the-rules-a-jurisdiction-sets) → `config/countries/ng.yaml` |
| **Understanding the design** | [Architecture](#architecture) → [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| **Standing one up with no KMS and no national ID API**, from a register extract | [First residency from a spreadsheet](docs/FIRST-RESIDENCY.md) |
| **Migrating an existing register** without carrying its faults | [`docs/MIGRATION.md`](docs/MIGRATION.md) — provenance on every row, the old residence as evidence not fact, no activation until delivered |
| **What is next, what triggers it, and what is not planned** | [`docs/ROADMAP.md`](docs/ROADMAP.md) |

## Why this is different from a bespoke state ID system

1. **Bring your own foundational ID, from any kind of source.** NIN is just one adapter. A new
   jurisdiction is onboarded with a YAML file, and the source can be a **REST/JSON API**
   (`GENERIC_REST`), an **XML/SOAP service** (`GENERIC_XML`, common in government and X-Road
   deployments), or an **imported register extract** — CSV, JSON, or YAML — for authorities that
   hand over a data dump rather than an endpoint, or for air-gapped pilots (`DATASET_FILE`, alias
   `IMPORT`). All are configured the same declarative way and share one mapping, so no code is
   written at all.
2. **Verifiable Credentials, not a lookup database.** Residency is issued as a signed W3C VC. A
   verifier confirms authenticity cryptographically, without phoning home. Credentials are issued
   over **OpenID4VCI** and presented over **OpenID4VP**, so a resident can hold their credential in
   [Inji](https://github.com/mosip/inji-wallet) or any OpenWallet-compatible wallet, and any
   relying party can verify it without integrating anything OpnResidex-specific. Verification
   runs the other way too: credentials signed by an outside issuer with an older proof suite
   (`Ed25519Signature2020/2018`, `RsaSignature2018`) verify here, per federated peer and
   verify-only. When a person presents a peer's credential here and is registered here, the
   peer is told with a signed **arrival notice** that names the credential and nothing about
   the person; what the peer does with it is its own declared rule for this deployment
   (`none`, `record`, `suspend`, `end`, with a grace period), decided locally
   ([ADR-0018](docs/adr/0018-arrival-notices-under-a-declared-exclusivity-rule.md)). See
   [`docs/INTEROP.md`](docs/INTEROP.md).
3. **Offline-first inclusion.** Credentials fit in a single QR code, verify against a cached
   issuer key with zero connectivity, and revocation is checked against a synced status list.
   Feature phones are served over USSD and SMS.
4. **SSO across sectors.** The residency system is an OpenID Connect Identity Provider. One
   "Sign in with <State>" lets Health, Tax, Permits, Subsidy, Education, and any future service
   trust a single login — and the resident's national ID number is never shared with them.

## Quickstart

This README describes the `main` branch. Anything listed under **Unreleased** in
[`CHANGELOG.md`](CHANGELOG.md) is not in the latest tagged release yet.

You will need:

- **Node.js 22 or later** — enough for the smoke suites below.
- **PostgreSQL 16** for the full service. `docker compose up -d db` starts one, which needs
  Docker; an existing PostgreSQL 16 works too, with `DATABASE_URL` pointed at it.

Run the whole pipeline with no database and no live national ID source:

```bash
npm install
npm run smoke     # end-to-end core pipeline
npm test          # + XML/dataset sources, OpenID4VCI/VP, SSO, W3C conformance
```

`smoke` exercises foundational verification, residency issuance, VC-JWT issuance, offline
verification, tamper detection, offline revocation, QR carriage, and the USSD menu, and prints a
pass/fail summary.

Run the full service (needs Postgres):

```bash
cp .env.example .env
docker compose up -d db
npm run prisma:migrate
npm run start:dev
```

Then open the reference UI at `http://localhost:3000/app/index.html` (enroll, verify, admin
consoles) and the API docs at `http://localhost:3000/docs`.

Or issue a residency in the demo jurisdiction (MOCK provider, even last digit verifies).
Issuance is an operator action unless a jurisdiction enables self-enrolment, which is off by
default (see the caveats below). The shipped demo config runs `operatorAuth.mode: sharedKey`,
so the key from your `.env` works; a real deployment uses operator SSO and per-operator
API keys instead (see `docs/API.md`):

```bash
curl -s localhost:3000/residency/issue -H 'content-type: application/json' \
  -H "x-admin-key: $ADMIN_API_KEY" -d '{
  "countryCode": "ZZ",
  "subnationalUnit": "DX",
  "identifiers": { "nationalId": "12345678902" }
}'
```

You get back a `credentialJwt`. Verify it (server-side, or offline in any verifier):

```bash
curl -s localhost:3000/residency/verify -H 'content-type: application/json' -d '{ "credential": "<paste jwt>" }'
```

## Onboarding a jurisdiction

Add one file to `config/countries/`. Pick the source that matches the authority:

| Source | `provider` | When | Example |
|---|---|---|---|
| REST / JSON API | `GENERIC_REST` | The national ID API is an ordinary REST call | `ke.yaml` (code-free), `ng.yaml` (NIN), `in.yaml` (Aadhaar OTP) |
| XML / SOAP API | `GENERIC_XML` | The service speaks SOAP/XML (common in government and X-Road stacks) | `xm-xml.yaml` |
| Imported extract | `DATASET_FILE` / `IMPORT` | The authority hands over a CSV/JSON/YAML data dump, or the deployment is air-gapped | `xf-import.yaml` (+ `config/datasets/`) |

These three are described declaratively and share one mapping layer, so the response-mapping and
success-flag dot-paths are written the same way regardless of source; XML simply addresses parsed
elements, and a dataset addresses record fields. The config controls: which source, the
endpoint/auth or dataset path, what the resident submits, how the response maps to a normalized
identity, the assurance policy for issuing residency, and the credential profile (issuer DID,
validity, type).

## The rules a jurisdiction sets

Issuance is not "match the ID, mint a credential". `ResidencyService.issue()` runs four gates in
order and every one of them reads from the country YAML — which is what "no jurisdiction's rules
are hard-coded" means concretely. Gate 1 is the claimed subnational unit, which must be declared
in `subnationalUnits`; the other three are this block:

```yaml
residency:
  minAssurance: verified              # 2. foundational assurance floor
  applicantBinding:                   # 3. did the applicant PROVE they own this identity?
    required: true
    acceptedMethods: [attended_comparison]
  residence:                          # 4. do they actually live in the claimed unit?
    required: true
    targetLevel: RAL2
    acceptedMethods: [authority_attestation, document, geospatial_match]
    unitMatchRequired: true
    recencyDays: 365
    acceptFoundationalResidence: true
    methodCeiling: { document: RAL1 } # this jurisdiction trusts utility bills less
    minimumDurationDays: 182          # the residence rule in this state's law (Kaduna: six months)
    intentToResideSuffices: true      # ...or a declared intention to reside, where the law says so
    attestation:
      acceptedAttesterTypes: [ward_officer, traditional_ruler, ward_councillor]
    modes:                            # people without an ordinary dwelling are not turned away
      noFixedAbode: { allowed: true, acceptedAttesterTypes: [camp_manager, ward_officer], ceiling: RAL1 }
```

Same code, different YAML:

| Config | Outcome |
|---|---|
| `applicantBinding.required: false` | `ISSUED` |
| `required: true`, enrolment desk attested nothing | `REJECTED APPLICANT_BINDING_REQUIRED_NONE` |
| `required: true`, operator attested in person | `ISSUED` |
| `minAssurance: high`, provider yields `verified` | `REJECTED ASSURANCE_TOO_LOW_verified` |
| `residence.targetLevel: RAL2`, no evidence supplied | `REJECTED PROOF_OF_RESIDENCE_BELOW_RAL2_GOT_RAL0` |
| the same, plus a ward attestation | `ISSUED` |
| `minimumDurationDays: 182`, evidence says residence began 40 days ago | `REJECTED RESIDENCE_DURATION_BELOW_MINIMUM_182D` |
| the same, applicant declares intent and `intentToResideSuffices: true` | `ISSUED` |
| `residenceMode: no_fixed_abode`, policy does not allow it | `REJECTED RESIDENCE_MODE_NOT_ACCEPTED_no_fixed_abode` |
| the same, policy allows it, camp manager attests | `ISSUED` at the mode's ceiling |
| a unit absent from `subnationalUnits` | `REJECTED UNKNOWN_SUBNATIONAL_UNIT` |

### Two ladders a jurisdiction picks its position on

**Applicant → identity binding** (`src/core/proofing/binding.ts`). A foundational match proves the
identity *record* is genuine. It does not prove the applicant *owns* it — anyone who knows the
number passes a lookup — so owner proof is a separate, configurable act:

| Method | Strength | What actually happened |
|---|---|---|
| `authoritative_authentication` | 3 | The owner authenticated at the source: eID redirect, or an OTP to the device registered against that identity |
| `face_match` / `fingerprint_match` | 2 | A live capture matched against the template held by the **authoritative** source |
| `attended_comparison` | 1 | An enrolment agent compared the applicant to the evidence in person |
| `none` | 0 | Lookup only — recorded on the credential as such, never silently upgraded |

The strongest of what the provider attested and what the enrolment channel performed wins, and the
achieved method is asserted in the credential, so a verifier can see *how* the holder was bound
rather than taking issuance on trust.

**Residence assurance** (`src/core/proofing/residence.ts`). RAL0 self-declared → RAL3 authoritative
register of record. Each evidence method has a default ceiling, which a jurisdiction may override
per method in `methodCeiling`:

| Method | Default ceiling |
|---|---|
| `self_declared` | RAL0 — the floor, and never counts toward a required level above it |
| `register_declared_residence` — the residence locality the foundational source returned | RAL1 |
| `observed_presence` — an outside authority observed a device at the place over a period | RAL1 |
| `document`, `authority_attestation`, `geospatial_match` | RAL2 |
| `address_register_match` — an outside authority holds a link between the person and the address or unit | RAL2 |
| `agent_visit` — an outside authority's agent visited the address and confirmed the person lives there | RAL2 |

The `observed_presence`, `address_register_match` and `agent_visit` rows are produced only by an **address authority**
([ADR-0022](docs/adr/0022-address-verification-is-a-port-on-every-channel.md)): a population or
address register, a utility, a provider that observes a device, reached over HTTP and declared in
configuration. None is declared by default, and neither method is accepted until a jurisdiction
lists it.

```yaml
addressVerification:
  ask: on_request                            # on_request (default) | when_short
  authorities:
    - id: population-register
      provider: GENERIC_HTTP
      attests: address_register_match      # which KIND of answer this authority gives
      source: State Population Register
      baseUrl: https://register.example
      request:
        path: /residence/check
        bodyTemplate: { id: '{identifier:nationalId}', unit: '{unit}' }
      response:
        matchedFlag: { path: result.resident, equals: true }
        unitPath: result.unitCode
        asOfPath: result.checkedAt
        refPath: result.transactionId
residency:
  residence:
    acceptedMethods: [authority_attestation, address_register_match, observed_presence]
    corroboration:                          # off unless declared
      observed_presence: { with: [authority_attestation, address_register_match], ceiling: RAL2 }
```

What the authority attests decides which method its answer becomes, so a phone seen at a place
and a register entry in the person's name are never the same evidence. An authority is asked only
about an applicant who has been bound to the identity. By default (`ask: on_request`) it is asked
only when the enrolment request asks for the check; with `ask: when_short` it is also asked,
unprompted, when the evidence already gathered falls short of a required level. Its answer must name the claimed unit, carry a date and,
under address anchoring, confirm the address; an error or a timeout is never a match and never a
refusal on its own. A location capture is forwarded to the authority and stored nowhere. Evidence
of either authority method typed into a request is discarded. On the self-service channel an
authority counts only for the methods listed under
`enrolment.selfService.addressVerification.accepts`, which is empty by default. No adapter for a
named commercial provider ships, and none has been tested: `GENERIC_HTTP` is exercised against a
local stand-in (`npm run smoke:address-verification`).

Some of these services take days: a visit has to happen, a phone has to be observed. An authority
may therefore declare a `start` block (how a check is begun, and where its reference is in the
response) and a `pendingFlag` (how it says "not yet")
([ADR-0025](docs/adr/0025-an-address-check-may-take-days.md)). A pending answer is neither a match
nor a refusal: if the other evidence meets the policy the enrolment proceeds, and if it does not the
engine returns `pending` and records no refusal. With applications enabled, an officer begins a
check on `POST /enrolment/applications/{id}/address-check`; the application keeps the reference,
waits in `EVIDENCE_PENDING`, and is approved once the result is in. There is no webhook and no
background polling: a result is asked for when an officer approves.

With `recencyDays` set, evidence that is older than that — or carries no date at all — is capped at
RAL1 and cannot reach the higher levels. Separately from how *strong* the proof is, a jurisdiction
whose law has a residence *rule* — Kaduna's six months, Lagos's three — declares it as
`minimumDurationDays`, measured from the date the evidence says residence began (`since`) or, failing
that, the applicant's own declaration; `intentToResideSuffices` lets a declared intention satisfy
it where the law says so. Attestations may be restricted to listed kinds of attester, and two
further residence modes — a reference address, or no fixed abode — can be admitted so that people
without an ordinary dwelling can be registered on an accepted attester's word, at a level the
jurisdiction caps. Neither the mode nor the attester is carried into the credential. Origin/indigeneity is deliberately absent from this table:
it is not an evidence method and cannot be configured into one.

### The Resident ID format

The human-facing ID is a configurable ruleset, set per country and overridable per unit, so a
federation can run one state on the default scheme and another on a statutory numbering scheme:

```yaml
subnationalUnits:
  - { code: KN, name: Kano, level: state }   # inherits the country default: KN-04G6-2W3R-5
  - code: KT
    name: Katsina
    level: state
    residentId:                              # a flat 10-digit statutory scheme
      alphabet: numeric                      # crockford32 | numeric | alphanumeric | hex
      groups: [10]
      separator: ''
      prefix: { mode: none }                 # unit | country | static | none
      checkDigit: { enabled: true, algorithm: luhn }   # crockford-sha256 | luhn | mod97-10
```

Config is rejected at load time if the random body carries under 32 bits of entropy, or if a
numeric checksum is asked to run over a non-numeric prefix. There is deliberately **no** free-form
template that could interpolate a submitted value, so the foundational number can never end up
embedded in a public, shareable identifier.

### What a jurisdiction cannot change

Configurability stops where it would let a deployment configure away the guarantees a relying party
depends on:

| Invariant | Where |
|---|---|
| The raw national ID is never stored — only an HMAC-tokenized `subjectRef` | `src/core/residency/ports.ts` |
| Origin/ancestry is never accepted as proof of residence | no such value exists in `ResidenceEvidenceMethod` |
| A repeat enrolment returns the existing record, never a second ID | `ResidencyService.issue()` |
| Every credential issued to a resident shares one revocation bit, so revoking revokes all of them | `ResidencyService.mintForHolder()` |
| Gate order, and that every gate fails closed | `ResidencyService.issue()` |

Adding a *new* binding or residence method is a code change, not config. Both are closed
vocabularies on purpose: a deployment that could invent its own evidence type would be emitting
credentials no verifier elsewhere has any way to interpret.

## Integrating a service

An existing platform — a ministry service, an education or health portal — taps into ID + auth
**without merging databases**. It keeps its own users and links each one to a `resident_id` at
first authentication. Three integration paths, usable together:

- **Sign in with State (OpenID Connect).** Register the service as a relying party in the country
  YAML (`oidc.relyingParties`: `clientId`, `sector`, `scopes`, `redirectUris`; secret via env). It
  then uses any standard OIDC library to run Authorization Code + PKCE, requesting `openid profile
  <sector>`. It receives residency claims (`subnational_unit`, `assurance_level`, …) and **never**
  the national ID. On first login it maps the `sub` ⇄ its local account. Gate sensitive actions on
  the standard `acr` claim rather than `assurance_level` — see the caveat below.

  The `sub` is **pairwise**: each service sees a different, stable identifier for the same resident,
  so two MDAs cannot join their records on it. The `resident_id` claim — which *is* the same
  everywhere — comes from the `residency` scope and is granted only to relying parties with a
  lawful basis for holding the number itself.
- **Credential presentation (OpenID4VP).** If the resident holds the residency VC in a wallet, the
  service acts as a verifier: request a presentation, verify signature + revocation **offline**
  against the issuer DID. Good for in-person or low-connectivity.
- **Backend verification API.** `POST /residency/verify` (validate a VC), `GET /residency/{id}`
  (status) — via the typed [`@openresidency/sdk`](docs/SDK.md) or plain HTTP.

Residency login proves **who** and **where they reside**, not **entitlement** — the integrating
service still runs its own eligibility rules over the claims it receives. Full walkthrough, with a
worked example and a go-live checklist, in [`docs/INTEGRATION.md`](docs/INTEGRATION.md).

## Architecture

```mermaid
flowchart TD
  C[Resident] -->|enrols through| OP[Registrar  authenticated operator]
  OP -->|POST /residency/issue| R[Residency Service]
  C -. self-enrols, only where the jurisdiction enables it .-> R
  C -. applies, where enabled .-> APP[(Application  claims only)]
  APP -->|registrar approves, applicant present| OP
  R -->|resolve jurisdiction config| CFG[(Country YAML)]
  R -->|verify| F[Foundational Source Layer]
  F --> A1[REST/JSON adapter]
  F --> A2[XML/SOAP adapter]
  F --> A3[Imported dataset  CSV/JSON/YAML]
  F --> A4[NIN / Aadhaar / MOSIP IDA adapters]
  F --> A5[OIDC / eSignet adapter]
  F -->|calls or reads| EXT[(National ID API / register extract)]
  R -->|issue VC-JWT| VC[Credential Issuer  Ed25519]
  VC --> WALLET[Holder wallet / QR / paper]
  WALLET --> V[Verifier  offline-capable]
  V -->|cached key + status list| TRUST[(Trust list + revocation)]
  R --> IDP[OIDC Provider  Sign in with State]
  IDP --> H[Health]
  IDP --> T[Tax]
  IDP --> P[Permits]
  IDP --> E[Subsidy / other MDAs]
  WALLET -. USSD/SMS .-> LOWNET[Feature phones / low connectivity]
```

Clean layers, each swappable:

| Layer | Responsibility | Key files |
|-------|----------------|-----------|
| Foundational | Verify a person against any ID source — REST/JSON, XML/SOAP, or an imported register | `src/core/foundational/*` |
| Residency | Mint the ResidentID, enforce policy, orchestrate issuance | `src/core/residency/*` |
| Credentials | Issue and verify W3C VCs, DIDs, revocation | `src/core/credentials/*` |
| Wallet issuance | OpenID4VCI: offer, token, nonce, credential | `src/core/oid4vci/*` |
| Wallet presentation | OpenID4VP: request, direct_post, verification | `src/core/oid4vp/*` |
| Inclusion | QR carriage, offline verify, USSD/SMS | `src/core/offline/*` |
| SSO | OpenID Connect IdP for cross-sector login | `src/sso/*` |
| Open data | Aggregate non-PII statistics as JSON/CSV, with small-cell suppression | `src/core/statistics/*` |

The `src/core/*` tree is framework-agnostic and has no NestJS dependency, so it can be embedded in
any Node runtime or reused as a library. NestJS is only the delivery mechanism.

## Platform components

This repository is the generic public infrastructure, not a single-country app:

| Component | Where |
|---|---|
| Resident Registry | Prisma `Resident` model + `ResidencyStore` port; admin listing at `/admin/residents` |
| Identity Verification API | `POST /identity/verify`, `POST /identity/challenge` |
| Residency Verification API | `POST /residency/verify`, `GET /residency/{id}` |
| Self-enrolment (off by default) | `POST /enrolment/self/start`, `POST /enrolment/self/complete`; enabled per jurisdiction with `enrolment.selfService` |
| Enrolment applications (off by default; on in the Nigeria profile) | a resident applies at `POST /enrolment/applications`, a registrar decides at `/enrolment/applications/{id}/approve`; enabled with `enrolment.applications` |
| State SSO | OpenID Connect provider at `/oidc`, sector clients configured in YAML |
| Consent Framework | first-class revocable records + signed receipts, `/consent/*` |
| Audit Framework | tamper-evident hash-chained log, `/audit`, `/audit/verify` |
| API Gateway | in-app rate limiting + admin key, plus the ingress edge in `deploy/k8s` |
| Interoperability SDK | typed client in `sdk/` (`@openresidency/sdk`) |
| Reference UI | enrollment, verify, and admin consoles at `/app` |
| Kubernetes deployment | raw manifests in `deploy/k8s` and a Helm chart in `deploy/helm` |
| Operability | `/health/live`, `/health/ready` (asks the database); JSON operations log with identifier redaction; Prometheus metrics on `METRICS_PORT` — see `docs/DEPLOY.md` |
| API specifications | OpenAPI 3.1 in `docs/openapi.yaml`, served at `/openapi.yaml` and `/docs` |
| Developer documentation | Indexed in [`docs/README.md`](docs/README.md): architecture, API, deployment, integration, SDK, privacy, migration, MOSIP, interoperability, deployment governance, the DPG mapping and the decision records |

## Privacy and security posture

- The raw national ID number never leaves the foundational adapter and is never stored. Only an
  HMAC-tokenized `subjectRef` (peppered with a deployment secret) is persisted.
- Credentials are signed with Ed25519 for small, offline-verifiable proofs.
- Revocation uses a Bitstring Status List that verifiers cache, so no per-check callback is needed.
- Every claim release over SSO is consent-gated and recorded in the tamper-evident audit log.
  Consent is revocable and revocation is enforced, not just noted: withdrawing a consent
  destroys the OIDC grant it authorized and revokes every token issued under it, so the
  relying party stops receiving claims immediately rather than at token expiry.

## Honest caveats (this is a foundation, not a finished national system)

- **The audit log's integrity check was wrong on PostgreSQL until ADR-0020.** An event's hash
  followed the order its metadata keys were written in, and `jsonb` returns them in another,
  so `GET /audit/verify` reported an untouched chain as broken. The links between events were
  always checked correctly, so a removed or reordered event was detectable; an edit to one
  event's content was not. New events hash metadata with sorted keys. Events written before
  that are verified by searching their key orderings, and no stored hash is rewritten. An
  older event whose metadata is too large for that search is reported in
  `legacyUnverifiable`, not passed. `npm run test:store-e2e` now verifies the chain on a real
  database, which no test did before.
- **Issuer key management.** Signing goes through a `Signer` port, so the private key can stay
  inside an HSM and never enter the process: set `ISSUER_KEY_BACKEND=pkcs11` and point
  `PKCS11_LIBRARY` / `PKCS11_KEY_LABEL` at your token. `npm run smoke:hsm` exercises the whole path
  against SoftHSM, including that the key cannot be extracted. `ISSUER_KEY_BACKEND=env` (a JWK in
  the environment) remains supported but keeps real key material in process. The dev server still
  generates an ephemeral key, and now **refuses to boot in production** rather than silently
  issuing credentials no verifier trusts.

  For cloud custody, `ISSUER_KEY_BACKEND=gcpkms` signs in Google Cloud KMS (`GCP_KMS_KEY_NAME`,
  algorithm `EC_SIGN_ED25519`, protection level `HSM` for hardware). `npm run smoke:gcpkms`
  covers it against a mock Cloud KMS — that proves the wire protocol and issuance, **not** real
  GCP IAM or endpoints, so run one signature against a real key version before going live.
  `ISSUER_KEY_BACKEND=awskms` signs in AWS KMS (`AWS_KMS_KEY_ID`, key spec
  `ECC_NIST_EDWARDS25519`), covered by `npm run smoke:awskms` against a mock — same caveat, run
  one real signature first. AWS CloudHSM also works via `pkcs11`.

  On **Azure**, use `pkcs11` with Dedicated HSM or Luna Cloud HSM — both are Thales Luna
  appliances exposing a PKCS#11 library, so they should work with the adapter unchanged, though
  **this is untested here**: the interface matches, but nobody has run it against a real
  appliance. **Azure Key Vault and Managed HSM cannot be used at all**, for two independent
  reasons: they offer no Ed25519 curve (only P-256/P-256K/P-384/P-521 with ES256/384/512), and
  their Sign operation is documented as "sign hash" — the caller supplies a digest. PureEdDSA
  signs the *message* and derives its nonce from it, so it cannot accept a pre-hash. Both AWS
  and GCP had to expose an explicit raw-message mode to support Ed25519; Azure Key Vault has no
  equivalent.

  **How far each backend is verified:** `pkcs11` is tested end to end against SoftHSM. `gcpkms`
  and `awskms` are tested against mock services — protocol and issuance, *not* real IAM,
  endpoints, or credential chains. Azure-via-PKCS#11 is untested. Whichever you choose, sign one
  credential against the real key and verify it before opening enrollment.
- **SSO signing key.** `oidc-provider` signs id_tokens internally and accepts only literal private
  JWKs, so the SSO layer cannot use an HSM-held key. It takes its own key via `OIDC_SIGNING_JWK`,
  which is required when the issuer key is in an HSM.
- **Authentication factor for SSO.** Sign-in binds a real factor: a Verifiable Presentation of the
  residency credential (primary), with a one-time code to the registered number as fallback. Naming
  a ResidentID is *not* sufficient — `npm run smoke:sso` asserts that a bare ID, a stolen
  credential, and a revoked credential all fail to sign in. Delivery is configured, not stubbed:
  name an SMS aggregator in the `messaging` block (Africa's Talking, Twilio, Termii, or any REST
  gateway via `GENERIC_HTTP`) and a `contactDirectory`. What a deployment still owns is the
  aggregator contract itself.
- **Cross-service correlation.** The OIDC subject is **pairwise**: each relying party sees a
  different, stable identifier for the same resident, so independent services cannot join records on
  it. The correlatable `resident_id` claim is granted per relying party via `scopes`, not to
  everyone by default — both halves are needed, since a universally readable `resident_id` would
  defeat pairwise subjects entirely.
- **`assurance_level` resolves to a registry, and still is not an authentication signal.** The
  value released over SSO now resolves through the Assurance Registry (`src/core/assurance/`)
  rather than being a bare string: each canonical profile is versioned and attributed to the
  authority that governs it, and each provider publishes a mapping stating which profile its
  verification reaches, at what version, by what method, and what it does not cover
  ([ADR-0008](docs/adr/0008-assurance-registry-maps-existing-vocabularies.md)).
  A provider config must state its level explicitly — `foundational.assuranceOnSuccess` is
  required, and a config omitting it is refused at load rather than defaulting to a high rung.
  What remains true is the separation, and it is deliberate: the registry describes **identity**
  assurance only, and carries no authentication dimension, because folding one into the other is
  the conflation the registry exists to prevent. So **step up on the standard OIDC `acr` claim**
  (`urn:openresidency:aal1`–`aal3`, with `amr` naming the factors used) — it is derived from the
  factors actually presented, always released with the `openid` scope, and is the only one of the
  two that says anything about *this* sign-in. `assurance_level` tells a relying party how well
  the person was identified, never how strongly they just authenticated.
- **Proof of residence.** Establishing that a verified person actually resides in a given ward is a
  policy problem this system evaluates but does not settle on its own: `residency.residence`
  configures which evidence methods are accepted, the level each can reach, whether the evidence
  must match the claimed unit, and how fast it goes stale. What it does *not* yet do is version or
  sign that policy, so a decision cannot be reliably reproduced after the policy changes — record
  the ruleset alongside any decision you need to defend later. Wire it to your attestation or
  register source.
- **Ending a residency is a separate act from revoking a credential.** A record carries a
  lifecycle status, so a jurisdiction can record that somebody left — with the reason, the
  deciding authority and the moment — rather than only killing their credential. The two stay
  separate on purpose: one is a statement about a person's relationship to the jurisdiction, the
  other about a key, and ending a residency does **not** revoke the credential as a side effect.
  A caller doing both makes both calls, and both are audited. Residency is permanent until ended:
  validity dates are recorded, but nothing lapses on its own
  ([ADR-0007](docs/adr/0007-residency-status-is-lifecycle.md)). Revocation, separately, preserves
  reason, authority, timestamp and the appeal path a holder contests it through — and is refused
  rather than recorded blank when any of the four is missing. Suspension
  is published on its own status list, so a verifier can tell a suspended credential from a
  revoked one.
- **Issued is not delivered.** Every card programme in Nigeria has stalled between the two:
  records validated but cards uncollected, slips printed but never picked up. Delivery is
  therefore recorded as its own event stream — which channel (wallet, printed QR, paper, SMS
  link, USSD, agent handover), what happened (pending, delivered, collected, failed), when and
  on whose word — appended by operators through `POST /residency/{id}/credential/deliveries`
  and by the OpenID4VCI path itself when a wallet collects. The counts by channel and status are
  on the statistics report. A deployment that hands over at the desk changes nothing; one with
  a collection step sets `credential.activateOn: first_delivery` and the credential waits in
  `ISSUED` until a delivery is recorded. An `ISSUED` credential still verifies: the gap is the
  register's to see, not the holder's to be punished for.
- **Who decides is a jurisdiction's choice, and it carries an obligation.** Whether an
  enrolment is decided by a person or by the software is not a switch — it follows from which
  binding and residence methods a jurisdiction accepts, and each decision records which it was.
  A deployment whose accepted methods permit a decision with nobody in the loop **must declare
  where an affected person obtains human review, or it refuses to start**: NDPA 2023 s.37, GDPR
  Article 22 and Convention 108+ all require human intervention, the right to be heard, and a
  reviewer able to reach a different answer. Refusals record which of the two decided them.
- **A resident can start their own enrolment; an officer still has to finish it.** With
  `enrolment.applications.enabled` — on in the shipped Nigeria profile — a person submits
  what they would otherwise have told an operator at a desk and is given a reference. The
  identity source is not asked anything at that point: the application holds the
  applicant's claims and the identifier only as a keyed hash. A registrar then meets them,
  opens the application by its reference, and enrols them through the same engine and
  policy as a desk enrolment, as its decider. This shortens enrolment and takes the officer
  to the resident; it does **not** make enrolment remote, and nothing is issued until an
  officer has met the applicant. Officers are not assigned to wards: any registrar may decide
  any application. An applicant is told the outcome by message only under
  `contactDirectory.mode: encrypted` with a messaging provider configured. The Nigeria
  profile's `credential.appealPath` is a **placeholder to be replaced** before go-live.
  `npm run smoke:applications` asserts the rest.
- **A resident can enrol themselves only where a jurisdiction enables it, and only on narrow
  terms.** `enrolment.selfService.enabled` is off by default, and a deployment that leaves it
  off exposes no self-service route. Switching it on is **refused at start-up** unless
  applicant binding is mandatory, a human-review path and an appeal path are declared, and
  the identity source itself authenticates the owner of the identifier. That last condition
  is a property of the adapter, not a line of configuration: MOSIP IDA and an OpenID Provider
  that releases the national identifier qualify, and a lookup does not, whatever
  `authenticatesApplicant` says. **The shipped Nigeria profile therefore cannot enable it**
  — a NIN match is a lookup, and that profile requires a ward attestation.

  The self-service request has no field for a binding or residence evidence, so nothing an
  applicant writes counts as either; the jurisdiction's own residence policy decides, and
  where it needs what only an operator can give, the applicant is refused with a reference
  and referred to a desk. Until the source confirms ownership a caller is told nothing: a
  start answers the same for an identifier the source does not hold, and every earlier
  failure answers `not_verified` with no reason. Starts are capped per identifier per day.
  `npm run smoke:self-enrolment` asserts each of these; the routes are also limited per
  client address, which the HTTP suite run by `npm run test:sso-e2e` exercises.

  A self-enrolled resident raises their residence level at a desk, where the jurisdiction
  enables it (`enrolment.addEvidence.enabled`, off by default): an officer attests more, and
  where that raises the level under the jurisdiction's own policy a new credential replaces
  the old one, which stops verifying (ADR-0021 section 6; `npm run smoke:add-evidence`).

  What it does not do: a resident cannot raise their own level or submit a document for
  somebody to assess without an officer; and response **timing** is not
  equalised, so a patient observer may still tell a held identifier from an unknown one by
  how long a start takes.

  Three things a jurisdiction may add, each off by default. **A face match** on top of the
  source's authentication (`enrolment.selfService.faceMatch: required`): a live capture is
  matched by the jurisdiction's biometric authority against the portrait on the identity
  record, counts only with that authority's own statement that liveness was checked, and is
  never stored; an applicant who cannot pass it is refused with a reference and sent to a
  desk. **Services as entry points** (`enrolment.selfService.entryPoints`): a listed service's
  ordinary sign-in page also offers enrolment and returns the person signed in; the service
  supplies nothing about them. **A bar per service**
  (`oidc.relyingParties[].minimumResidenceLevel`): a resident below it still signs in, is
  told why, and that service's scope is withheld. `npm run smoke:self-enrolment-step-up`
  asserts these. Not built: a face match or an entry point for a source the applicant signs
  in at, and an entry point where residency is anchored on addresses. A face match excludes
  people without a camera and fails more often for some people than others; a jurisdiction
  that requires it is choosing to send them to a desk.
- **Enrolment capture is opt-in, and stays beside the credential.** By default this issues a
  credential and holds nothing else: no local demographic fields, no photograph (one returned
  by a foundational source is dropped, never persisted), no printed document. A jurisdiction
  replacing an enrolment-desk system may declare any of four things
  ([ADR-0005](docs/adr/0005-enrolment-capture-layer.md)): local fields such as ward, polling
  unit and occupation; a portrait that is either matched and discarded or stored under a named
  legal basis; a printed ID document; and a resident id assigned by an outside system. What it
  captures is kept in a table of its own. The `Resident` model still holds only the minimized
  attributes carried into the credential, so nothing captured can reach a credential, a
  sign-in claim or the statistics export; `npm run smoke:enrolment-capture` asserts that
  against issued credentials in both formats. The printed document is SVG or PDF, as
  the jurisdiction chooses, and its QR is the credential itself, which is what verifies offline.
  A PDF embeds a font that covers Latin, Greek and Cyrillic, and is refused, not printed
  wrongly, for a name in a script its font lacks. What it does not do: declared
  fields are not versioned, so a decision cannot be replayed against the field set in force
  when it was made; a stored portrait is an identity-document photograph and is never matched
  against by this software; and no adapter for a named id-assigning system ships. A card, a
  printed QR and a USSD lookup are all carriers of the same record, and a deployment may issue
  any of them or none.
- **What the credential does not prove.** It states that this jurisdiction holds a residency
  record for a person whose identity was verified against a named foundational source, at a
  stated assurance level, by a stated method. It does not prove identity on its own — the
  foundational source does that, and the credential names it. It does not prove or record
  indigeneship, state of origin or ancestry: no origin field exists on the record or in the
  credential, and a foundational source's origin field is never used as evidence of residence.
  It does not prove ownership or occupancy of any address. It does not establish immigration or
  citizenship status, and it confers no entitlement by itself — which services it unlocks is the
  jurisdiction's decision, made in the jurisdiction's law and its relying-party configuration,
  not in this software. It is not an electoral instrument: nothing here reads or writes a voter
  roll, and bulk export of records by any attribute is governed by the operator role and audited.
- **Source contracts vary.** The provided `ng.yaml`, `in.yaml`, `ke.yaml`, `xm-xml.yaml`, and
  `xf-import.yaml` mappings are illustrative shapes. Confirm the exact request/response contract
  (or extract schema) and legal basis (consent, data protection) with the identity authority.
- **A resident can see who has looked at their record.** Every disclosure — an operator read,
  a credential verification, a presentation to a service, a wallet collection — is listed for
  the resident, oldest first, with the actor shown by kind and never as a named member of staff,
  and with each entry's audit id so a complaint can be investigated. The resident proves who
  they are the free way first: by presenting their own credential from a wallet, or over USSD
  on the SIM registered against the record. A one-time code by SMS, which the agency pays for
  per message, is a fallback a deployment can switch off in `selfService.accessLogFactors`.
- **USSD as an inclusion channel.** The USSD webhook is wired to real delivery, not stubbed: a
  status lookup or a login code goes out as SMS to the number registered against the record —
  through the same `messaging` path as web sign-in, never back down the USSD session, so the
  endpoint cannot be used to enumerate residents. What a deployment still supplies is the
  aggregator contract itself.

## Digital Public Good alignment

OpnResidex is built to the DPG Standard: **Apache-2.0**, open standards end to end (W3C
Verifiable Credentials & DIDs, OpenID Connect, OpenID4VCI/VP, W3C Bitstring Status List), and
privacy- and rights-by-design (national-ID tokenization, per-service consent, an enforced
separation of residency from origin/ancestral status). It supports **SDG 16.9** (legal identity for
all), with SDGs 1, 5, 8, 10 and 16 as supporting goals; [`docs/SDG.md`](docs/SDG.md) is the
authoritative list and anchors each one to a capability in the code. Building on open standards keeps it
interoperable with any conformant wallet, verifier, or relying party and avoids the proprietary
lock-in that would disqualify it as a DPG.

See [`docs/DPG.md`](docs/DPG.md) for the mapping to all nine DPG Standard indicators, the honest
gaps, what an adopter completes before production, and the registry submission pack.

## Standards conformance

Claims about conformance should be checkable, so here is exactly what is and is not verified.

**The project's own acceptance criteria** (`npm run acceptance`): two sections, held to one
ratchet. The first is the nine criteria of the project's own specification — concurrent
relationships across a federation, conflict only under an explicit rule, assurance values resolving
to a governed registry, a complete consent lifecycle, credential status and revocation, the
identity-link lifecycle, federated sign-in without surrendering data, versioned events, and no
Nigeria-specific hard-coding in the core. The second is five project criteria drawn from where
registration programmes actually fail: a recorded, appealable decision for an applicant whose
national identifier does not verify; a credential that is not active until delivered where delivery
is a step; a resident able to see who read their record; a home for people with no fixed abode; and
no origin or indigeneity field anywhere. Every criterion prints, beside its verdict, the external
requirement it serves — a data-protection article, a W3C or OpenID specification, a GovStack
requirement, an ID4D principle — because a criterion that existed only because the project's own
specification asked for it would be the project grading its own work. CI holds each verdict at its
recorded baseline and fails on any regression. These are internal criteria; they are not an external
standard and no external conformance is claimed for them. The external standards the software
builds on are the ones below.

Thirteen of the fourteen pass. Criterion 8 (versioned events) fails: there is no event
registry or envelope, and the audit log is an internal integrity record, not a published event
stream. Criterion 10 passes on what it asserts: a refusal is recorded and appealable, and a
person with no foundational identifier is referred, counted, and has their evidence kept for
their return. It does not assert a credential for a person who will never hold an identifier;
none exists ([ADR-0016](docs/adr/0016-applicants-without-a-foundational-identifier.md)). `scripts/acceptance-baseline.json`
records the verdict each criterion holds, and the build fails if one changes without it.

**Checked in CI, on every pull request** (`npm run test:conformance`): the normative requirements
of [VC Data Model 2.0](https://www.w3.org/TR/vc-data-model-2.0/),
[Bitstring Status List 1.0](https://www.w3.org/TR/vc-bitstring-status-list/), and
[VC Data Integrity](https://www.w3.org/TR/vc-di-eddsa/) — asserted against credentials we actually
issue, in both formats, and including that credentials *violating* those requirements are rejected.
CI also drives the full OpenID4VCI and OpenID4VP flows from a wallet's side, and runs the attacks
each is meant to stop.

**Interoperating with systems we do not control** (`npm run smoke:ld-suites`,
`smoke:upstream-oidc`, `smoke:mosip-ida` — all gated on every pull request). Three suites cover
the directions where being subtly wrong means accepting something we should have refused:

- **Credentials signed by other issuers.** We issue one proof type (`eddsa-rdfc-2022`) and always
  will, but we *verify* `Ed25519Signature2020`, `Ed25519Signature2018` and `RsaSignature2018` —
  the suites a MOSIP/Inji Certify-era issuer actually signs with — accepted per peer, never
  globally, and verify-only: no code path here can emit one. The credentials in that suite were
  produced by the **reference implementations**, not by this codebase, so it measures
  interoperability rather than agreement with ourselves.
- **Signing in at an external identity provider.** `private_key_jwt` with the assertion audienced
  at the token endpoint, unconditional PKCE, provider keys pinned rather than fetched, and
  nested-JWT userinfo decrypted *and then* signature-verified. An `acr` a deployment has not
  explicitly mapped fails the sign-in rather than being graded at runtime.
- **MOSIP ID Authentication's encrypted envelope**, driven against a test server that decrypts the
  session key, decrypts the request block, recomputes the digest, checks the certificate
  thumbprint and verifies the detached JWS — so a client that got the GCM IV placement, the
  digest case or the base64 padding wrong fails exactly as it would in production. eKYC
  attribute retrieval is covered too: the response is a JWE wrapping a JWS, and a payload that
  decrypts perfectly but was signed by somebody else is refused.

`npm run conformance:mosip` is the authoritative statement of that state — it re-runs each suite,
adds a check that no control flow in `src/core` branches on a vendor identifier, and **gates the
build**, exiting non-zero on any non-PASS. Quote the suite, not a document.

**What none of it establishes:** nothing here has run against a live MOSIP deployment. These
verify against reference implementations and published behaviour; a credential from a real Inji
Certify instance, a registered eSignet client, and a MISP partner agreement are all things CI
cannot hold. [`docs/MOSIP.md`](docs/MOSIP.md) draws that line explicitly, surface by surface. No
MOSIP certification, compliance or partnership is claimed.

**Not run in CI:** the official
[`w3c/vc-data-model-2.0-test-suite`](https://github.com/w3c/vc-data-model-2.0-test-suite). It needs
a live server and a database, so it cannot gate a commit. We expose the
[VC-API](https://w3c-ccg.github.io/vc-api/) endpoints it drives, and ship the config and a runner
(`npm run test:w3c`), so that anyone can point it at an instance and see the result for themselves.
[`test/w3c/README.md`](test/w3c/README.md) explains how, and records the result of running it
against a local instance: 59 of 59. **No build enforces that number**, so it is what a local run
gave, not a standing claim. If you run it and see anything else, please open an issue with the
output.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.

## Ownership and governance

Owned and stewarded by HarmonizedX Limited. See `GOVERNANCE.md`, `CONTRIBUTING.md`, and
`SECURITY.md`. To publish this as a Digital Public Good, follow `docs/PUBLISHING.md` and submit
using the registry submission pack at the end of [`docs/DPG.md`](docs/DPG.md).

## Releases

[`RELEASING.md`](RELEASING.md) states what a release is and what it promises: Semantic
Versioning with the pre-1.0 rules written down, a signed tag carrying an SBOM, checksums,
keyless Sigstore signatures and build provenance, and the rule that `1.0.0` waits for a
jurisdiction running this in production rather than for a green build. Changes are recorded in
[`CHANGELOG.md`](CHANGELOG.md).
