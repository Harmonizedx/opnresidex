# @openresidency/sdk

The typed client for an [OpnResidex](https://github.com/Harmonizedx/opnresidex) instance: the
residency register a state, province or county runs. It is dependency-free, uses the global
`fetch` (Node 18+ or any browser), and its types are generated from the server's OpenAPI
description, so what it lets you call is what the server serves.

```bash
npm install @openresidency/sdk
```

Checking a credential somebody has presented needs no key:

<!-- example-given: declare const presentedJwt: string; -->
```ts
import { OpenResidencyClient } from '@openresidency/sdk';

const jurisdiction = new OpenResidencyClient({ baseUrl: 'https://id.katsina.gov.ng' });

const check = await jurisdiction.verifyCredential(presentedJwt);
console.log(check.valid ? 'A resident here' : `Not accepted: ${check.reason}`);
```

`id.katsina.gov.ng` in these examples is a placeholder, not a live deployment.

**On the name.** The project was OpenResidency until November 2026 and is now OpnResidex. The
package name and the `OpenResidencyClient` and `OpenResidencyError` classes keep the old name
on purpose: renaming them would break every service that already imports them.

**On this page:** [Try it in five minutes](#try-it-in-five-minutes) ·
[Which one are you?](#which-one-are-you) ·
[Outcomes and errors](#outcomes-are-results-not-exceptions) ·
[Credentials and roles](#credentials-and-roles) ·
[Every operation](#every-operation)

## Try it in five minutes

You need Node.js 22 and Docker. This runs a real instance on your machine, with the fictional
jurisdiction the repository ships (Demoland, `ZZ`), whose identity source is a mock: any
national ID ending in an even digit verifies.

```bash
git clone https://github.com/Harmonizedx/opnresidex.git && cd opnresidex
cp .env.example .env
docker compose up -d db
npm install && npm run prisma:migrate && npm run start:dev
```

Then, in a project of your own with the SDK installed:

```ts
import { OpenResidencyClient } from '@openresidency/sdk';

// A registrar's client. Outside production the shared key from .env is enough.
const registrar = new OpenResidencyClient({
  baseUrl: 'http://localhost:3000',
  adminKey: process.env.ADMIN_API_KEY ?? 'dev-admin-key-change-me',
});

const issued = await registrar.issueResidency({
  countryCode: 'ZZ',
  subnationalUnit: 'DX',
  identifiers: { nationalId: '12345678902' },
  residenceEvidence: [
    { method: 'authority_attestation', adminUnit: 'DX', attesterType: 'ward_officer' },
  ],
});
console.log(issued.status, issued.residentId); // issued DX-XXXX-XXXX-X

if (issued.status !== 'issued' || !issued.credentialJwt) {
  // Not an error: the answer came back as a status. Run it twice and the second answer is
  // `exists`, because that person is already registered.
  throw new Error(`Nothing was issued: ${issued.status} ${issued.reason ?? ''}`);
}

// Anyone can check the credential. This client has no key at all.
const anyone = new OpenResidencyClient({ baseUrl: 'http://localhost:3000' });
const check = await anyone.verifyCredential(issued.credentialJwt);
console.log(check.valid, check.subject?.residentId); // true DX-XXXX-XXXX-X
```

Three things to try next, each of which answers with a status and not an exception: run it
again and get `exists`; change the ID to one ending in an odd digit and get `rejected` with
`MOCK_NO_MATCH`; remove `residenceEvidence` and see what the jurisdiction's policy makes of
it. Then pick your section below.

## What OpnResidex is

Having a national ID is not the same as being able to prove where you live, and public services
are delivered where you live. OpnResidex is open-source trust infrastructure a jurisdiction
runs so that its residents can: it verifies a person against the national ID, gives them a W3C
Verifiable Credential that proves their relationship with the jurisdiction, and lets every
service (health, education, tax, social protection) rely on that proof, online, offline, or
over USSD. Each jurisdiction runs its own instance and holds only its own relationships; a
credential from one is recognised by any other that trusts it. The national ID number never
leaves the jurisdiction's server; what a service receives is the credential and a tokenized
reference.

- API reference: [`docs/API.md`](https://github.com/Harmonizedx/opnresidex/blob/main/docs/API.md)
  and the OpenAPI 3.1 description every instance serves at `/openapi.yaml` and `/docs`.
- Integrating a service: [`docs/INTEGRATION.md`](https://github.com/Harmonizedx/opnresidex/blob/main/docs/INTEGRATION.md).
- Wallets and standards: [`docs/INTEROP.md`](https://github.com/Harmonizedx/opnresidex/blob/main/docs/INTEROP.md).
- Design decisions behind each surface are recorded as ADRs in
  [`docs/adr/`](https://github.com/Harmonizedx/opnresidex/tree/main/docs/adr); the table
  below links the relevant one per area.

The package version is the server release: `@openresidency/sdk@x.y.z` is the client for
`vx.y.z`. Pin the version of the instance you integrate against. A newer client against an
older server will find some paths missing.

## What has to be running first

This package talks to an instance; it does not create one. An instance needs a database, a
source of identity truth, an issuer signing key, and an operator credential. None of those
has to be a national system to start:

- **No national ID API?** The `DATASET_FILE` source verifies against the extract the identity
  authority hands over, as CSV, JSON or YAML. A file match proves a record exists, not that the
  applicant owns it, so the operator binds the person at the desk and the credential says
  `basic`.
- **No HSM or KMS?** `npm run keys:issuer` in the repository generates the signing key for the
  `env` backend, held in an environment variable. The application warns at every start that
  the key is resident in the process, which is the reminder to move it later.
- **No operator directory?** Outside production the shared admin key from `.env` issues, and
  audits to one anonymous actor. Per-operator keys come from `POST /operator/keys` when you
  are ready, and production refuses to start until the operator sign-in mode is stated.

Every step, run as written against a real database:
[docs/FIRST-RESIDENCY.md](https://github.com/Harmonizedx/opnresidex/blob/main/docs/FIRST-RESIDENCY.md).
Operating it beyond a pilot: [docs/DEPLOY.md](https://github.com/Harmonizedx/opnresidex/blob/main/docs/DEPLOY.md).

## Which one are you?

### A service checking whether someone is a resident

A clinic, a school, a bank, a subsidy desk. The person presents their credential (a QR code,
a wallet, a pasted token) and you ask the jurisdiction's instance whether it holds. No
credential of your own is needed.

<!-- example-given: declare const presentedJwt: string; -->
```ts
import { OpenResidencyClient } from '@openresidency/sdk';

const jurisdiction = new OpenResidencyClient({ baseUrl: 'https://id.katsina.gov.ng' });

const check = await jurisdiction.verifyCredential(presentedJwt);
if (!check.valid) {
  // check.reason says why: revoked, an issuer this instance does not trust, a bad or
  // expired signature, or a malformed token.
  throw new Error(`Credential not accepted: ${check.reason}`);
}

// A valid credential is not yet a decision. It says how the person was established, and
// your service decides what it will accept for what it is about to do.
type ResidencyClaims = {
  residentId: string;
  subnationalUnit: { country: string; code: string; name: string; level: string };
  foundationalAssurance: { provider: string; assuranceLevel: 'none' | 'basic' | 'verified' | 'high' };
  applicantBinding: { method: string };
  residence?: { assuranceLevel: string; method: string; unit: string };
  provisional: boolean;
};
const claims = check.subject as ResidencyClaims;

const identityIsStrong = ['verified', 'high'].includes(claims.foundationalAssurance.assuranceLevel);
const someoneCheckedThePerson = claims.applicantBinding.method !== 'none';
const livesInThisUnit = claims.subnationalUnit.code === 'KT';

if (!identityIsStrong || !someoneCheckedThePerson || !livesInThisUnit || claims.provisional) {
  // Serve what a lower assurance allows, or send the person to the registrar.
}

// The credential and the residency are separate records. A suspended or ended residency
// does not by itself revoke the credential, so ask for the relationship as well when the
// decision depends on the person still being a resident today.
const { relationship } = await jurisdiction.relationship(claims.residentId);
const stillResident = relationship?.status === 'ACTIVE';
```

`check.subject` carries the residency claims, and the ones a decision rests on are nested:

| Claim | What it tells you |
| --- | --- |
| `foundationalAssurance.assuranceLevel` | How strongly the identity was verified: `basic`, `verified` or `high` |
| `applicantBinding.method` | How the person was tied to that identity. `none` means nobody checked that the applicant owns it |
| `residence.assuranceLevel`, `residence.method` | How residence was established, for example `RAL2` by `authority_attestation` |
| `subnationalUnit.code` | The unit they are resident in |
| `provisional` | `true` for a credential issued offline and not yet reconciled |

Decide on those, not on `valid` alone.

A credential issued by another jurisdiction verifies here too, if that jurisdiction is on this
instance's trust list. You do not need to know where a credential came from before checking it.

For verifiers without connectivity, `didDocument()` and `statusList(file)` fetch the issuer
keys and revocation lists an offline verifier caches while it has a connection, and
`qr(...)` renders a credential for paper carriage.

Looking a person up by their Resident ID (`residencyStatus`, `residentAssurance`) is not open
to a verifier: it needs an operator credential, because a hit against a miss would tell any
caller whether someone is registered and where. Verify the credential the person presents.

### A portal where residents apply or enrol

A state's citizen portal, a mobile app, a kiosk. These calls carry no credential at all. Both
are off unless the jurisdiction enables them, and answer `404` where it has not.

**An application an officer decides** ([ADR-0021](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0021-a-resident-applies-an-officer-decides.md)).
The resident says who they are and where they live, and gets a reference. Nothing is asked of
the identity source yet, and nothing is issued: an officer does that.

```ts
const submitted = await jurisdiction.submitApplication({
  countryCode: 'NG',
  subnationalUnit: 'KT',
  identifiers: { nin: '12345678901', dateOfBirth: '1990-01-01' },
  residenceSince: '2021-03-01',
  phone: '+2348012345678',
});

// Give the reference to the applicant. It is the only handle they have.
const { reference } = submitted;

// Later, with only the reference:
const { status } = await jurisdiction.applicationStatus('NG', reference);
// SUBMITTED, UNDER_REVIEW, EVIDENCE_PENDING, APPROVED, REJECTED, WITHDRAWN or EXPIRED
```

**Self-enrolment** ([ADR-0019](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0019-self-enrolment-is-a-channel-that-contributes-no-evidence.md)),
where the identity source can authenticate the owner of the identifier itself. It is two
steps: start, which makes the source challenge the person, and complete, which carries the
proof back.

```ts
const started = await jurisdiction.startSelfEnrolment({
  countryCode: 'XO',
  subnationalUnit: 'KT',
  identifiers: { nationalId: '12345678901' },
});

if (started.challenge.type === 'redirect') {
  // Send the browser to started.challenge.authorizationUrl. The source brings it back.
}

const outcome = await jurisdiction.completeSelfEnrolment({
  countryCode: 'XO',
  reference: started.reference,
  identifiers: { nationalId: '12345678901', otp: '482913' },
});

switch (outcome.status) {
  case 'issued': // outcome.residentId and outcome.credential
    break;
  case 'exists': // already registered; outcome.residentId
    break;
  case 'pending': // an address check is still running; nothing to do but wait
    break;
  case 'refused': // outcome.reason, outcome.appealPath, and outcome.desk when a desk can help
    break;
  case 'not_verified': // the proof did not check out; no reason is given, by design
    break;
}
```

A refusal with `SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE` is not a dead end: the jurisdiction's
policy needs something only a desk can give, and the application route above is the way in.

### A registrar, or a console for one

These are operator actions. The client needs an operator key, minted at `POST /operator/keys`
by an operator who holds the role in question.

<!-- example-given: declare const reference: string; -->
```ts
import { OpenResidencyClient } from '@openresidency/sdk';

const jurisdiction = new OpenResidencyClient({
  baseUrl: 'https://id.katsina.gov.ng',
  operatorKey: process.env.OPERATOR_KEY, // ork_..., carries this operator's roles
});

// Deciding an application. The applicant quotes their reference at the desk.
const application = await jurisdiction.findApplication('NG', reference);

const decided = await jurisdiction.approveApplication(application.id, {
  identifiers: { nin: '12345678901', dateOfBirth: '1990-01-01' },
  // What the officer did to tie this person to that identity record.
  binding: { method: 'attended_comparison', ref: 'desk:KT-01:officer-7' },
  // What establishes that they live in the unit.
  residenceEvidence: [
    {
      method: 'authority_attestation',
      adminUnit: 'KT',
      attesterType: 'ward_officer',
      ref: 'attestation:KT-01:2026-0412',
    },
  ],
});

switch (decided.status) {
  case 'approved': // decided.residentId and decided.credentialJwt
    break;
  case 'already_enrolled': // decided.residentId
    break;
  case 'evidence_pending': // an address check is running; approve again when it answers
    break;
  case 'challenge': // the ID source wants a second step; decided.challenge.channel
    break;
  case 'rejected': // decided.reason, and decided.reference for the appeal
    break;
}
```

Approval runs the same enrolment engine as issuing directly, with the officer's evidence and
the officer as the decider. `rejectApplication(id, reason)` refuses one, and
`requestApplicationEvidence` asks the applicant for more.

**Issuing at the desk, with no application.** The same evidence goes on the request. What a
jurisdiction requires is its own policy: the shipped Nigeria profile requires both an
applicant binding and proof of residence, and a request carrying only identifiers is refused
there (`APPLICANT_BINDING_REQUIRED_…`, `PROOF_OF_RESIDENCE_…`).

```ts
const issued = await jurisdiction.issueResidency({
  countryCode: 'NG',
  subnationalUnit: 'KT',
  identifiers: { nin: '12345678901', dateOfBirth: '1990-01-01' },
  binding: { method: 'attended_comparison', ref: 'desk:KT-01:officer-7' },
  residenceEvidence: [
    { method: 'authority_attestation', adminUnit: 'KT', attesterType: 'ward_officer' },
  ],
});

switch (issued.status) {
  case 'issued': // issued.residentId, issued.credentialJwt
    break;
  case 'exists': // already registered; issued.residentId
    break;
  case 'challenge': // the ID source wants a second step: send it, then call again with
    // challengeRef: issued.challenge.challengeRef and the answer in identifiers
    break;
  case 'pending': // an address check may take days; issued.addressChecks says which
    break;
  case 'rejected': // issued.reason, issued.reference and issued.appealPath for the appeal
    break;
}
```

**After enrolment.** The relationship has a lifecycle ([ADR-0007](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0007-residency-status-is-lifecycle.md)),
and a sector reads a record only under a consent or another legal basis
([ADR-0009](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0009-legal-basis-registry-closed-vocabulary.md)).

<!-- example-given: declare const residentId: string; -->
```ts
// Needs the `revoker` role. A transition without a reason is refused, not recorded blank.
await jurisdiction.transitionRelationship(residentId, {
  status: 'SUSPENDED',
  reason: 'Address under review',
});

// Needs the `support` role. A consent records what was agreed to AND how the agreement
// was captured; one without evidence is refused.
const { consent, receipt } = await jurisdiction.grantConsent({
  residentId,
  relyingParty: 'health',
  purpose: 'Enrol in state health scheme',
  scopes: ['residency', 'health'],
  dataCategories: ['residency_status', 'subnational_unit'],
  evidenceMethod: 'operator_recorded',
  evidenceReference: 'form:HLT-2026-00412',
});
// `receipt` is a signed JWT the resident keeps; `consent.id` is what revokeConsent takes.
```

### A wallet, or a service that talks to wallets

The instance is an OpenID for Verifiable Credential Issuance (OpenID4VCI) issuer and an
OpenID for Verifiable Presentations (OpenID4VP) verifier. The methods are named after the
protocol steps: `credentialIssuerMetadata`, `createCredentialOffer`, `walletToken`,
`walletCredential`; `createPresentationRequest`, `submitPresentation`, `presentationResult`.
The W3C VC-API issuer and verifier interfaces are `vcIssue`, `vcVerify` and `vpVerify`.
Which dialects and proof types are accepted is in
[`docs/INTEROP.md`](https://github.com/Harmonizedx/opnresidex/blob/main/docs/INTEROP.md).

## Outcomes are results, not exceptions

A refused application, an invalid credential or a pending address check comes back as a
normal return value with a `status` and a reason. `issueResidency` returns
`status: 'rejected'` with a `reference` and, where the jurisdiction records one, an
`appealPath`; `verifyCredential` returns `valid: false` with a `reason`. Handle these in your
success path, and handle every `status` the type lists: the compiler will tell you when a
release adds one.

`OpenResidencyError` is thrown only for transport and authorisation failures: a non-2xx
response, carrying `status` and the parsed `body`.

<!-- example-given: declare const residentId: string; -->
```ts
import { OpenResidencyError } from '@openresidency/sdk';

try {
  await jurisdiction.transitionRelationship(residentId, { status: 'ENDED', reason: 'Moved away' });
} catch (e) {
  if (!(e instanceof OpenResidencyError)) throw e;
  // 401: no credential was accepted.  403: the operator lacks the role.
  // 400: the body was malformed, or the lifecycle does not permit this move.
  // 404: no such resident, or the feature is not enabled on this instance.
  console.error(e.status, e.body);
}
```

## Credentials and roles

| Calls | Role needed |
| --- | --- |
| Verify a credential; read a relationship or a credential's status; submit, check or withdraw an application; self-enrolment; the resident's own access log; assurance profiles and mappings; discovery documents and status lists; the wallet side of OpenID4VCI and OpenID4VP | none |
| Look a person up by Resident ID (`residencyStatus`, `residentAssurance`); your own operator profile and keys | any operator |
| Identity verification, issuance, deciding applications, reconcile, refusal review, enrolment capture and referrals, adding residence evidence, recording a delivery, credential offers, VC-API, linking and disputing identifiers, sending and listing arrival notices | `registrar` |
| Revoke, relationship and credential transitions, unlinking and relinking identifiers, resolving an arrival notice | `revoker` |
| Consents, legal bases, delivery history, resident listing, statistics, presentation requests and their results | `support` |
| Erasure, retention and provisional sweeps, deactivating a legal basis, operator accounts, merging and splitting records, the data-protection reports and breach register | `admin` |
| Audit log and chain verification | `auditor` |

An `admin` may do everything. Pass `operatorKey` for a machine caller, or `operatorToken`
(the bearer token from an operator sign-in) for a person in a console. `adminKey` is the
deprecated shared key and works only on deployments still configured for it. The named
methods choose the right credential; on `request`, `auth` is `'auto'` (send the configured
credential), `'operator'` (require one), `'none'`, `{ bearer }` for a one-off token such as
the OpenID4VCI access token, or `{ headers }` for a one-off header such as `x-ussd-secret`.

## Every operation

The named methods cover the integrator-facing surface:

| Area | Methods |
| --- | --- |
| Health | `live`, `ready` |
| Identity | `identityChallenge`, `verifyIdentity` |
| Residency | `countries`, `issueResidency`, `residencyStatus`, `verifyCredential`, `revokeResidency`, `eraseResidency`, `retentionSweep`, `provisionalSweep`, `reconcile` |
| Enrolment applications ([ADR-0021](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0021-a-resident-applies-an-officer-decides.md)) | `submitApplication`, `applicationStatus`, `withdrawApplication`, `applications`, `findApplication`, `application`, `reviewApplication`, `requestApplicationEvidence`, `approveApplication`, `rejectApplication` |
| Self-enrolment ([ADR-0019](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0019-self-enrolment-is-a-channel-that-contributes-no-evidence.md)) | `startSelfEnrolment`, `completeSelfEnrolment` |
| Enrolment capture, evidence and referrals | `capture`, `updateCapture`, `removePortrait`, `idDocument`, `addResidenceEvidence`, `referApplicant` |
| Relationship and credential lifecycle ([ADR-0007](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0007-residency-status-is-lifecycle.md)) | `relationship`, `transitionRelationship`, `credential`, `transitionCredential`, `recordCredentialDelivery`, `credentialDeliveries`, `refusal`, `reviewRefusal` |
| Identity links ([ADR-0014](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0014-identity-links-are-a-record-not-a-column.md)) | `identityLinks`, `linkIdentity`, `identityLink`, `disputeIdentityLink`, `resolveIdentityLinkDispute`, `unlinkIdentity`, `relinkIdentity`, `mergeResidents`, `merge`, `splitMerge` |
| Federation: arrival notices ([ADR-0018](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0018-arrival-notices-under-a-declared-exclusivity-rule.md)) | `receiveArrivalNotice`, `sendArrivalNotice`, `arrivalNotices`, `arrivalNotice`, `resolveArrivalNotice`, `sweepArrivalNotices` |
| Assurance ([ADR-0008](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0008-assurance-registry-maps-existing-vocabularies.md)) | `assuranceProfiles`, `assuranceMappings`, `resolveAssurance`, `residentAssurance` |
| Consent and legal bases ([ADR-0009](https://github.com/Harmonizedx/opnresidex/blob/main/docs/adr/0009-legal-basis-registry-closed-vocabulary.md)) | `listConsents`, `grantConsent`, `revokeConsent`, `legalBases`, `legalBasis`, `deactivateLegalBasis` |
| Operator identity | `operatorLogin`, `me`, `listOperators`, `createOperator`, `disableOperator`, `listKeys`, `createKey`, `rotateKey`, `revokeKey` |
| Audit and admin | `auditLog`, `verifyAuditChain`, `listResidents`, `stats`, `statistics`, `statisticsCsv` |
| Data protection (admin) | `recordOfProcessing`, `dpiaFacts`, `breaches`, `recordBreach` |
| Offline | `qr`, `ussd` |
| Resident self-service | `accessLogFactors`, `accessLogPresentationStart`, `accessLogPresentation`, `accessLogStart`, `accessLog` |
| OpenID4VCI (issuing into a wallet) | `credentialIssuerMetadata`, `oauthAuthorizationServerMetadata`, `createCredentialOffer`, `walletToken`, `walletNonce`, `walletCredential` |
| OpenID4VP (asking a wallet to present) | `createPresentationRequest`, `presentationRequest`, `submitPresentation`, `presentationResult` |
| W3C VC-API | `vcIssue`, `vcVerify`, `vpVerify` |
| Discovery and trust | `didDocument`, `didDocumentFor`, `statusList`, `oidcDiscovery` |

`request` reaches every operation in the server's OpenAPI description, including the ones
with no named method (the browser-driven OIDC login interaction, WebAuthn registration, the
upstream enrolment callback). The path is a string literal from the description; its
parameters, body and response are typed:

```ts
const credential = await jurisdiction.request('get', '/residency/{residentId}/credential', {
  path: { residentId: 'KT-GT1F-75WJ-6' },
});

const page = await jurisdiction.request('get', '/admin/residents', {
  query: { countryCode: 'NG', limit: 50 },
  auth: 'operator',
});
```

`paths` and `components` are exported, so any request or response type can be named:

```ts
import type { components, IssueRequest, IssueResult } from '@openresidency/sdk';

type Relationship = components['schemas']['RelationshipStatus'];
type Evidence = NonNullable<IssueRequest['residenceEvidence']>[number];
type Outcome = IssueResult['status'];
```

## Trust the package

Every version after 0.1.0 is built and published by the repository's release workflow through
npm trusted publishing. The registry page names the commit and workflow run that produced the
tarball, and `npm audit signatures` verifies the attestation locally.

The client's types are generated from the server's OpenAPI description, and the repository's
CI fails if that description misses a route the server declares or if the generated types are
stale. Every TypeScript example on this page is compiled against the client in the same CI
run, so an example cannot show a call the client does not have.

## Project

- Licence: Apache-2.0.
- Security reports: privately, per [`SECURITY.md`](https://github.com/Harmonizedx/opnresidex/blob/main/SECURITY.md). Please do not open a public issue for a vulnerability.
- Contributing and code of conduct: [`CONTRIBUTING.md`](https://github.com/Harmonizedx/opnresidex/blob/main/CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](https://github.com/Harmonizedx/opnresidex/blob/main/CODE_OF_CONDUCT.md).
- Governance: [`GOVERNANCE.md`](https://github.com/Harmonizedx/opnresidex/blob/main/GOVERNANCE.md).
