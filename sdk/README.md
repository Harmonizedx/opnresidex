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
[What you need](#what-you-are-integrating-with) ·
[Which one are you?](#which-one-are-you) ·
[Issuing a residency credential](#issuing-a-residency-credential) ·
[Outcomes and errors](#outcomes-are-results-not-exceptions) ·
[Credentials and roles](#credentials-and-roles) ·
[Every operation](#every-operation) ·
[Method and roles reference](https://github.com/Harmonizedx/opnresidex/blob/main/docs/SDK.md#reference)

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

## What you are integrating with

An OpnResidex instance is the residency register one state, province or county runs. It
verifies a person against the national ID, issues them a W3C Verifiable Credential proving
they are resident there, and lets services rely on that proof. Each jurisdiction runs its own
instance, so you integrate with one instance per jurisdiction, at the base URL it gives you.

To integrate you need two things from the jurisdiction:

- **Its base URL**, for example `https://id.katsina.gov.ng`.
- **An operator key** (`ork_…`), only if you will do operator work such as issuing or deciding
  applications. Checking credentials and submitting applications need none.

The package version is the server release: `@openresidency/sdk@x.y.z` is the client for
`vx.y.z`. Install the version of the instance you integrate against; a newer client against
an older server will find some paths missing. `GET /health/ready` and the OpenAPI description
the instance serves at `/openapi.yaml` tell you what it runs.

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

**An application an officer decides.**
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

**Self-enrolment**, where the identity source can authenticate the owner of the identifier itself. It is two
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

```ts
import { OpenResidencyClient } from '@openresidency/sdk';

const jurisdiction = new OpenResidencyClient({
  baseUrl: 'https://id.katsina.gov.ng',
  operatorKey: process.env.OPERATOR_KEY, // ork_..., carries this operator's roles
});
```

#### Issuing a residency credential

One call verifies the person against the national ID, records the residency and returns the
signed credential. It needs the `registrar` role.

The request carries the identifiers, plus the evidence the officer gathered: how the person
was tied to that identity (`binding`) and what shows they live in the unit
(`residenceEvidence`). What is required is the jurisdiction's own policy. The shipped Nigeria
profile requires both, and a request carrying only identifiers is refused there
(`APPLICANT_BINDING_REQUIRED_…`, `PROOF_OF_RESIDENCE_…`).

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

`issued.credentialJwt` is the credential, a VC-JWT. Hand it to the person as a QR code
(`qr`), offer it to their wallet (below), or print it; `issued.residentId` is their Resident
ID. Nothing is issued on any status but `issued`.


#### Deciding an application

Where a resident applied first (see the portal section above), the officer finds the
application by its reference and approves or rejects it.

<!-- example-given: declare const reference: string; -->
```ts
// The applicant quotes their reference at the desk.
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

Approval issues the credential: it runs the same enrolment as the call above, with the
officer's evidence and the officer as the decider. `rejectApplication(id, reason)` refuses one, and
`requestApplicationEvidence` asks the applicant for more.


#### After enrolment

The residency has a lifecycle (active, suspended, ended), and a sector
service reads a person's record only under a recorded consent.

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

### A service that asks a wallet to prove residency

Use this when the person holds their credential in a wallet app and you want them to present
it, on a web page or at a counter. Your service creates a request, shows it as a QR code or a
link, and polls for the answer. Creating a request needs the `support` role.

```ts
const request = await jurisdiction.createPresentationRequest({
  purpose: 'Confirm residency for clinic registration',
  reference: 'visit-48213', // your own correlation id, returned with the result
});

// Show request.requestUri (an openid4vp:// link) to the person as a QR code or a deep
// link. Their wallet opens it, asks them to agree, and sends the presentation to the instance.

let result = await jurisdiction.presentationResult(request.requestId ?? '');
while (result.status === 'pending') {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  result = await jurisdiction.presentationResult(request.requestId ?? '');
}

if (result.status === 'fulfilled' && result.outcome?.valid) {
  // The wallet proved it holds the key the credential is bound to.
  const { residentId, subnationalUnit, provisional } = result.outcome.claims ?? {};
} else {
  // 'failed', or presented but not valid: result.outcome?.reason says why.
}
```

A request expires (`request.expiresAt`); stop polling then and create a new one.

### Putting a credential into a wallet

After a residency is issued, a registrar's console can offer the credential to the person's
wallet. The offer is a QR code or link the wallet redeems once. Needs the `registrar` role.

<!-- example-given: declare const residentId: string; -->
```ts
const offer = await jurisdiction.createCredentialOffer({ residentId });

// Show offer.offerUri to the person as a QR code. Their wallet scans it and collects the
// credential. If offer.txCode is set, give that code to the person separately: the wallet
// asks for it before it redeems the offer.
console.log(offer.offerUri, offer.txCode, offer.expiresAt);
```

The wallet side of both protocols (OpenID4VCI and OpenID4VP) is implemented by the wallet,
not by your service. Which wallets and protocol versions are accepted is in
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

Three kinds of call, by what they need:

- **No credential:** verifying a credential, reading a relationship, submitting or checking an
  application, self-enrolment, discovery documents and the wallet protocols.
- **Any operator credential:** looking a person up by their Resident ID.
- **A role:** everything a registrar, revoker, support officer, administrator or auditor does.
  The methods fail with a 403 when the operator's key does not carry the role.

Which role each call needs is in the
[roles table](https://github.com/Harmonizedx/opnresidex/blob/main/docs/SDK.md#roles).

An `admin` may do everything. Pass `operatorKey` for a machine caller, or `operatorToken`
(the bearer token from an operator sign-in) for a person in a console. `adminKey` is the
deprecated shared key and works only on deployments still configured for it. The named
methods choose the right credential; on `request`, `auth` is `'auto'` (send the configured
credential), `'operator'` (require one), `'none'`, `{ bearer }` for a one-off token such as
the OpenID4VCI access token, or `{ headers }` for a one-off header such as `x-ussd-secret`.

## Every operation

The client has a named method for each integrator-facing operation. They are listed by area
in the [method reference](https://github.com/Harmonizedx/opnresidex/blob/main/docs/SDK.md#methods).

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

## More documentation

- [Integration guide](https://github.com/Harmonizedx/opnresidex/blob/main/docs/INTEGRATION.md):
  "Sign in with the State" over OpenID Connect, credential presentation, and server-to-server
  checks, end to end.
- [API reference](https://github.com/Harmonizedx/opnresidex/blob/main/docs/API.md), and the
  OpenAPI 3.1 description every instance serves at `/openapi.yaml` and `/docs`.
- [Method and roles reference](https://github.com/Harmonizedx/opnresidex/blob/main/docs/SDK.md#reference).
- [Wallets and protocol versions](https://github.com/Harmonizedx/opnresidex/blob/main/docs/INTEROP.md).
- [Running an instance yourself](https://github.com/Harmonizedx/opnresidex/blob/main/docs/FIRST-RESIDENCY.md),
  from a register extract, with no national ID API.

## Package integrity

Every version after 0.1.0 is built and published by the repository's release workflow through
npm trusted publishing. `npm audit signatures` verifies the provenance attestation locally.
The client's types are generated from the server's OpenAPI description, and every TypeScript
example on this page is compiled against the client in CI.

## Support

- Questions and bugs: [GitHub issues](https://github.com/Harmonizedx/opnresidex/issues).
- Security reports: privately, per [`SECURITY.md`](https://github.com/Harmonizedx/opnresidex/blob/main/SECURITY.md). Please do not open a public issue for a vulnerability.
- Licence: Apache-2.0.
