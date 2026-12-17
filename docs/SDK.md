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

Because the SDK is generated from the OpenAPI contract, clients for other languages
(Python, Go, Java) come from running your preferred OpenAPI generator against
`docs/openapi.yaml`, and cover the same surface.
