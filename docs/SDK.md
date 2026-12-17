# Interoperability SDK

A typed, dependency-free client lives in `sdk/` and is on npm as
[`@openresidency/sdk`](https://www.npmjs.com/package/@openresidency/sdk). It reaches every
operation in `docs/openapi.yaml`, so sector services and partners integrate without
hand-writing HTTP.

```bash
npm install @openresidency/sdk
```

The package version is the release tag: `@openresidency/sdk@0.4.0` is the client for the
`v0.4.0` release, and the release workflow refuses to publish a version that differs from
the tag. Pin the same version as the server you integrate against. Versions after 0.1.0
are published by the release workflow through npm trusted publishing and carry provenance,
so the registry page names the commit and workflow run that built the tarball; 0.1.0 was
published by hand and has none.

## How it stays in step with the server

The client's types are generated from `docs/openapi.yaml` into `sdk/src/openapi.ts`
(`npm run sdk:generate`) and committed. Three CI checks hold the chain together:

- `npm run lint:openapi` reads every `@Controller` and `@Get`/`@Post` decorator in `src/` and
  fails if a route is missing from the spec, or the spec names a route no controller serves.
- The generated file is regenerated in CI and must match what is committed.
- `npm run lint:doc-examples` compiles every TypeScript example in `sdk/README.md`, this page
  and `FIRST-RESIDENCY.md` against the client, so an example cannot show a call the client
  does not have or leave out a field the server requires.

So a route cannot be added to the server without being documented, cannot be documented
without reaching the SDK, and cannot be shown wrongly in the documentation. Before the first
two checks the spec had drifted to 43 of 80 routes, and the relationship and credential
lifecycle was invisible to anyone integrating through it. Before the third, the SDK's page on
npm showed an issuance the shipped Nigeria profile refuses and a consent grant the server
rejects.

Every named method takes its request and response types from the generated file. A few of
the earliest methods used to carry types written by hand, which fell behind the server; they
are now names for the generated schemas (`IssueRequest`, `IssueResult`, `ConsentGrantRequest`
and the rest), so they cannot.

## Before the client is useful

It needs an instance. A jurisdiction with no KMS and no national ID API stands one up from a
register extract in [`FIRST-RESIDENCY.md`](FIRST-RESIDENCY.md).

## Use

[`sdk/README.md`](../sdk/README.md) is the guide: one section per kind of integrator (a
service checking a credential, a portal where residents apply, a registrar's console, a
wallet), the role each call needs, and the full method table. A short example (the hostname
is a placeholder, not a live deployment):

```ts
import { OpenResidencyClient } from '@openresidency/sdk';

const jurisdiction = new OpenResidencyClient({
  baseUrl: 'https://id.katsina.gov.ng',
  operatorKey: process.env.OPERATOR_KEY,
});

const issued = await jurisdiction.issueResidency({
  countryCode: 'NG',
  subnationalUnit: 'KT',
  identifiers: { nin: '12345678901', dateOfBirth: '1990-01-01' },
  // The Nigeria profile requires both of these; identifiers alone are refused.
  binding: { method: 'attended_comparison', ref: 'desk:KT-01:officer-7' },
  residenceEvidence: [
    { method: 'authority_attestation', adminUnit: 'KT', attesterType: 'ward_officer' },
  ],
});

if (issued.status === 'issued' && issued.credentialJwt && issued.residentId) {
  const check = await jurisdiction.verifyCredential(issued.credentialJwt);
  const relationship = await jurisdiction.relationship(issued.residentId);
  console.log(check.valid, relationship.relationship?.status);
}
```

Anything without a named method is one `request` call, typed from the spec:

<!-- example-given: declare const id: string; -->
```ts
const result = await jurisdiction.request('get', '/openid4vp/result/{id}', { path: { id } });
```

Audit calls need the `auditor` role:

```ts
const integrity = await jurisdiction.verifyAuditChain(); // { ok, length, anchored, ... }
```

## Reference

The guide is [`sdk/README.md`](../sdk/README.md). These two tables are the lookup behind it.
Both are derived from the code: the methods from `sdk/src/index.ts`, and the role each needs
from the `@UseGuards` and `@RequireRoles` decorators on the controller that serves it.

### Roles

| Calls | Role needed |
| --- | --- |
| Verify a credential; read a relationship or a credential's status; submit, check or withdraw an application; self-enrolment; the resident's own access log; assurance profiles and mappings; discovery documents and status lists; the wallet side of OpenID4VCI and OpenID4VP | none |
| Look a person up by Resident ID (`residencyStatus`, `residentAssurance`); your own operator profile and keys | any operator |
| Identity verification, issuance, deciding applications, reconcile, refusal review, enrolment capture and referrals, adding residence evidence, recording a delivery, credential offers, VC-API, linking and disputing identifiers, sending and listing arrival notices | `registrar` |
| Revoke, relationship and credential transitions, unlinking and relinking identifiers, resolving an arrival notice | `revoker` |
| Consents, legal bases, delivery history, resident listing, statistics, presentation requests and their results | `support` |
| Erasure, retention and provisional sweeps, deactivating a legal basis, operator accounts, merging and splitting records, the data-protection reports and breach register | `admin` |
| Audit log and chain verification | `auditor` |

An `admin` may do everything. A call made with a key that lacks the role is refused with a 403,
and one made with no accepted credential with a 401.

### Methods

| Area | Methods |
| --- | --- |
| Health | `live`, `ready` |
| Identity | `identityChallenge`, `verifyIdentity` |
| Residency | `countries`, `issueResidency`, `residencyStatus`, `verifyCredential`, `revokeResidency`, `eraseResidency`, `retentionSweep`, `provisionalSweep`, `reconcile` |
| Enrolment applications ([ADR-0021](adr/0021-a-resident-applies-an-officer-decides.md)) | `submitApplication`, `applicationStatus`, `withdrawApplication`, `applications`, `findApplication`, `application`, `reviewApplication`, `requestApplicationEvidence`, `approveApplication`, `rejectApplication` |
| Self-enrolment ([ADR-0019](adr/0019-self-enrolment-is-a-channel-that-contributes-no-evidence.md)) | `startSelfEnrolment`, `completeSelfEnrolment` |
| Enrolment capture, evidence and referrals | `capture`, `updateCapture`, `removePortrait`, `idDocument`, `addResidenceEvidence`, `referApplicant` |
| Relationship and credential lifecycle ([ADR-0007](adr/0007-residency-status-is-lifecycle.md)) | `relationship`, `transitionRelationship`, `credential`, `transitionCredential`, `recordCredentialDelivery`, `credentialDeliveries`, `refusal`, `reviewRefusal` |
| Identity links ([ADR-0014](adr/0014-identity-links-are-a-record-not-a-column.md)) | `identityLinks`, `linkIdentity`, `identityLink`, `disputeIdentityLink`, `resolveIdentityLinkDispute`, `unlinkIdentity`, `relinkIdentity`, `mergeResidents`, `merge`, `splitMerge` |
| Federation: arrival notices ([ADR-0018](adr/0018-arrival-notices-under-a-declared-exclusivity-rule.md)) | `receiveArrivalNotice`, `sendArrivalNotice`, `arrivalNotices`, `arrivalNotice`, `resolveArrivalNotice`, `sweepArrivalNotices` |
| Assurance ([ADR-0008](adr/0008-assurance-registry-maps-existing-vocabularies.md)) | `assuranceProfiles`, `assuranceMappings`, `resolveAssurance`, `residentAssurance` |
| Consent and legal bases ([ADR-0009](adr/0009-legal-basis-registry-closed-vocabulary.md)) | `listConsents`, `grantConsent`, `revokeConsent`, `legalBases`, `legalBasis`, `deactivateLegalBasis` |
| Operator identity | `operatorLogin`, `me`, `listOperators`, `createOperator`, `disableOperator`, `listKeys`, `createKey`, `rotateKey`, `revokeKey` |
| Audit and admin | `auditLog`, `verifyAuditChain`, `listResidents`, `stats`, `statistics`, `statisticsCsv` |
| Data protection (admin) | `recordOfProcessing`, `dpiaFacts`, `breaches`, `recordBreach` |
| Offline | `qr`, `ussd` |
| Resident self-service | `accessLogFactors`, `accessLogPresentationStart`, `accessLogPresentation`, `accessLogStart`, `accessLog` |
| OpenID4VCI (issuing into a wallet) | `credentialIssuerMetadata`, `oauthAuthorizationServerMetadata`, `createCredentialOffer`, `walletToken`, `walletNonce`, `walletCredential` |
| OpenID4VP (asking a wallet to present) | `createPresentationRequest`, `presentationRequest`, `submitPresentation`, `presentationResult` |
| W3C VC-API | `vcIssue`, `vcVerify`, `vpVerify` |
| Discovery and trust | `didDocument`, `didDocumentFor`, `statusList`, `oidcDiscovery` |

Anything not listed (the browser-driven OIDC login interaction, WebAuthn registration, the
upstream enrolment callback) is reachable through `request`, shown above. `npm run
lint:doc-examples` fails if the client gains a method this table does not name.

Because the SDK is generated from the OpenAPI contract, clients for other languages
(Python, Go, Java) come from running your preferred OpenAPI generator against
`docs/openapi.yaml`, and cover the same surface.
