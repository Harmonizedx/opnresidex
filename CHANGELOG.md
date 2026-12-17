# Changelog

All notable changes to this project are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versioning
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html) under the pre-1.0 rules
stated in [`RELEASING.md`](RELEASING.md): while the version is `0.x`, a **minor** bump may
change behaviour an adopter depends on, and a **patch** never does.

The acceptance position belongs to the suite, not to this file. `npm run acceptance` prints the
current verdict for every criterion; where the two disagree, the suite is right.

## [Unreleased]

## 0.5.0 — 2026-12-17

Three faults in 0.4.0 are fixed, one in the server and two in the SDK, and five things are
added, each off unless a jurisdiction turns it on: what an enrolment desk captures beside the
credential, a referral for a person with no identifier yet, a face match and service entry
points for self-enrolment, and an officer adding residence evidence after enrolment.

A minor bump because of the additions, and because the SDK's corrected types can stop a
TypeScript build that relied on the wrong ones.

### Upgrading from 0.4.0

- **Upgrade if you run 0.4.0.** In that release wallet offers, credential deliveries and the
  JSON statistics report answer 500. See **Fixed**.
- **Apply the migrations** (`npx prisma migrate deploy`). Three are added, all additive:
  `referral_without_foundational_identity`, `enrolment_capture` and `previous_credentials`.
- **TypeScript users of the SDK: expect compile errors where the old types were wrong.**
  `issueResidency` and `grantConsent` now require and accept what the server does, and several
  results gain fields. The requests the SDK sends are unchanged. See **Fixed**.
- **Pull `ghcr.io/harmonizedx/opnresidex:v0.5.0`.** The image runs Node 22.24.0.
- **Nothing else changes unless you configure it.** Every addition below is off by default.
  One has a consequence worth knowing before turning it on: where an officer's added evidence
  raises a resident's level, the old credential stops verifying, in wallets too, and the
  resident has to collect the new one.
- **If you turn on a stored portrait or the printed ID document,** allow a larger request body
  at your reverse proxy on the two routes that carry a photograph; `docs/DEPLOY.md` says how.

### Added

**Enrolment capture: local fields, a portrait, a printed ID document and an outside resident
id (ADR-0005).** Four things a jurisdiction replacing an enrolment-desk system may declare.
Each is off by default, and a deployment that declares none is unchanged. Nothing captured
reaches a credential, a sign-in claim or the statistics export: it is stored in a table of
its own, `EnrolmentCapture` (additive migration `enrolment_capture`).

- **Local fields.** `enrolment.attributes` declares fields such as ward, polling unit and
  occupation, each drawing its values from the declared units, a named list under
  `enrolment.datasets`, or free text. `POST /residency/issue` accepts `attributes`;
  `GET` and `PUT /residency/{residentId}/capture` read and correct them. An undeclared key is
  refused.
- **Portrait.** `enrolment.portrait.mode` is `none` (the default), `transient` (a photograph
  taken at the desk is matched by the biometric authority and discarded) or `stored` (kept,
  and printable). `stored` does not load without `legalBasisRef` naming a declared legal
  basis. `DELETE /residency/{residentId}/capture/portrait` removes one.
- **Printed ID document.** `idDocument` sets the size, palette, logo, fields, labels, title
  and footer; `POST /residency/{residentId}/id-document` returns it as SVG, or as PDF where
  `idDocument.format` is `pdf`. Its QR is the credential itself, so the paper verifies
  offline as a wallet does. A PDF embeds its font: Noto Sans ships with the software
  (`assets/fonts/`, SIL Open Font License 1.1) and covers Latin, including the hooked and
  dotted letters of Hausa, Yoruba and Igbo, Greek and Cyrillic; `idDocument.font` names
  another. A PDF whose font cannot set a character of the resident's name is refused
  (422 `ID_DOCUMENT_GLYPH_MISSING`), never printed wrongly.
- **Resident id from an outside system.** `residentIdSource.mode: external` asks a configured
  system for the id (`GENERIC_HTTP`, or an adapter installed with
  `installResidentIdSource()`), sends it only the fields about the person listed under
  `send`, and holds the answer to the `residentId` format and to uniqueness.

Erasing a resident deletes their capture. Reading a capture and printing a document are
recorded as disclosures and appear in the resident's access log. Adds four audit actions
(`enrolment.capture.read`, `.write`, `.portrait.remove`, `residency.id-document.render`), the
SDK methods `capture`, `updateCapture`, `removePortrait` and `idDocument`,
`config/examples/enrolment-capture.yaml`, and `npm run smoke:enrolment-capture`. A reverse
proxy must allow a larger request body on the two routes that carry a photograph; see
`docs/DEPLOY.md`. Adds the dependencies `pdfkit` and `fontkit`, and the SDK's `idDocument`
returns the bytes of a PDF where one is served. Not built: capture from the self-service
channel or an application.

**A referral for an applicant with no foundational identifier (ADR-0016).** Such a person
cannot be enrolled, and until now left with nothing. `POST /residency/referrals` (registrar)
records that they came, as a refusal with reason `NO_FOUNDATIONAL_IDENTITY`, and returns a
reference, the appeal path and, where the jurisdiction declares
`residency.referral.enrolmentPath`, where the identifier is obtained. No person record is
created and no credential is issued. The request has no identifier, name or contact field.

The residence evidence the applicant brought is kept against the reference alone for
`residency.referral.retainEvidenceDays` (default 180; `0` keeps none). Only the fields
evidence defines are kept. When the person returns with an identifier,
`POST /residency/issue` accepts `referralReference`: the kept evidence is counted under the
same policy as evidence supplied that day, the referral is marked completed on issuance, and
the kept copy is removed. One referral completes one enrolment.

`GET /admin/statistics` gains `referrals`: referred and completed by unit, under the
small-cell rule. Adds four nullable columns to `ResidencyRefusal` (additive migration
`referral_without_foundational_identity`), a sweep that removes lapsed evidence
(`REFERRAL_EVIDENCE_PURGE_INTERVAL_SECONDS`, default 3600), the audit action
`residency.refer`, the SDK method `referApplicant`, and `npm run smoke:referral`. Acceptance
criterion 10 passes. A credential for a person who will never hold an identifier is not
built; ADR-0016 leaves it to a jurisdiction's declaration.

**A face match at self-enrolment, as a step-up (ADR-0019).** Off by default.
`enrolment.selfService.faceMatch: required` adds a live capture of the applicant's face,
matched by the jurisdiction's biometric authority against the portrait on the identity
record, on top of the identity source's own authentication. It is never a substitute: a
right code with no capture, a capture that does not match, or a match the authority does not
say it checked for liveness is refused with `SELF_SERVICE_FACE_MATCH_UNAVAILABLE`, a
reference, and `desk`, where an officer will see the applicant.
`POST /enrolment/self/complete` accepts `faceCapture` (at most 90,000 characters). The
capture is sent to the authority and is never stored, logged or audited; the record keeps the
authority's name beside the binding. The biometric port gains `matchIdentity`, keyed on the
foundational identifier, and `livenessChecked` on its result; an HTTP authority declares
`biometric.request.identity` and `biometric.request.livenessFlag`. New config:
`enrolment.deskPath`, required with a face match. Not built for a source the applicant signs
in at.

**Services as entry points, and a bar per service (ADR-0019).** Both off by default.
A relying party listed under `enrolment.selfService.entryPoints` may send an unenrolled
person in: its ordinary sign-in page also offers enrolment
(`POST /interaction/{uid}/enrol/start`, `POST /interaction/{uid}/enrol/complete`), and the
person is returned signed in at the redirect URI of the service's own authorization request.
The service supplies nothing about them. Built for a source that challenges with a one-time
code and a jurisdiction that anchors residency on units.

`oidc.relyingParties[].minimumResidenceLevel` states the residence level a service needs. A
resident below it is still signed in; that service's sector scope is withheld from the tokens
and the consent record, and the consent page says what is withheld, why, and where the level
is raised. A relying party with a minimum, and no other, receives the `residence_level` and
`residence_method` claims. A resident who later reaches the level is asked to consent again.
A refresh token issued before a change keeps its scope until it expires. Adds
`npm run smoke:self-enrolment-step-up`.

**An officer can add residence evidence for somebody already enrolled (ADR-0021).** Off by
default. A person enrolled at the level their evidence reached had no way to raise it: a
repeat enrolment returns the record they already have. With `enrolment.addEvidence.enabled`,
`POST /residency/{residentId}/residence-evidence` (registrar) takes what an officer attests
and evaluates it under the jurisdiction's residence policy together with what the record
already holds, exactly as evidence is evaluated at enrolment.

Where the level rises, the answer is `upgraded` with a new credential under a fresh status
index, and the relationship records the officer as the decider. The credential it replaces is
marked `REPLACED`, points to its successor and **stops verifying**, including every copy
issued to a wallet, so the resident has to collect the new one.
`GET /residency/{residentId}/credential` gains `previous`, listing each replaced credential.
Where the level does not rise, the answer is `unchanged`: nothing is written, no credential is
issued and no refusal is recorded.

The request has no identifier, binding, unit, address or mode, and a level is never lowered.
It is refused for a residency that is not ACTIVE, a credential that is suspended or revoked,
and a person whose identity link is disputed. Of two officers acting at once, one replacement
stands and the other is answered 409. No address authority is asked on this route.

Adds one nullable column, `Resident.previousCredentials` (additive migration
`previous_credentials`), the audit action `residency.evidence.add`, the SDK method
`addResidenceEvidence`, and `npm run smoke:add-evidence`. This completes ADR-0021.

**Documentation examples are compiled.** `npm run lint:doc-examples` type-checks every
TypeScript example in `sdk/README.md`, `docs/SDK.md` and `docs/FIRST-RESIDENCY.md` against the
client, in CI. An example can no longer show a method the client lacks or leave out a field
the server requires. The same check fails if the client gains a method that the method
reference in `docs/SDK.md` does not list.

### Fixed

**Wallet offers, credential deliveries and the statistics report failed in 0.4.0.** Three
things answered 500 on a running deployment: `POST /openid4vci/offer` and the rest of the
wallet issuance flow, `POST` and `GET /residency/{residentId}/credential/deliveries`, and
`GET /admin/statistics` (the JSON report; the CSV was unaffected). A credential set to
`activateOn: first_delivery` could therefore not be activated, because no delivery could be
recorded. Enrolment, verification, sign-in and revocation were not affected, and no data was
lost or written wrongly: the requests failed before reaching the database.

The two database stores behind those routes had lost the marker that tells the application
to hand them their database connection, when other stores were added above them in the same
file in October. 0.3.0 does not have the fault. The end-to-end suite that runs on every pull
request now asks the application container about every store it builds and drives one route
through each of the two, so a store built without its connection fails the build.

**The SDK's oldest methods take their types from the server's contract, like the rest.**
Thirteen named methods, the ones that shipped in 0.1.0, carried request and response types
written by hand, and those had fallen behind the server:

- `issueResidency` accepted no `binding`, `residenceEvidence`, `address` or
  `referralReference`, so a typed caller could not send what the shipped Nigeria profile
  requires, and its result had no `pending` status, `reference` or `appealPath`.
- `grantConsent` accepted no `dataCategories`, `evidenceMethod` or `evidenceReference`, all
  of which the server requires, so every typed call was refused with a 400.
- `verifyCredential`, `verifyIdentity`, `residencyStatus`, `listConsents`, `revokeConsent`,
  `listResidents`, `auditLog`, `verifyAuditChain`, `identityChallenge`, `countries` and
  `revokeResidency` returned shapes that missed fields the server sends.

The requests these methods make are unchanged. Their types are now the generated ones, and the
exported names (`IssueRequest`, `IssueResult`, `IdentityVerifyRequest`,
`IdentityVerifyResponse`, `ResidencyStatus`, `CredentialVerifyOutcome`, `ConsentRecord`,
`AuditEvent`) are kept as names for the generated schemas; `ConsentGrantRequest` is new.
TypeScript code that relied on a field the server never sent, or omitted one it requires, will
now fail to compile where it used to fail at run time. The names are type aliases, no longer
interfaces, so they cannot be extended by declaration merging.

**The SDK's page on npm showed calls that do not work.** `sdk/README.md` issued a residency
with identifiers only, which the Nigeria profile refuses; granted a consent without the
evidence the server requires; listed a guarded lookup as open; handled four of the five
issuance results; and did not mention enrolment applications, self-enrolment or eighteen of
the client's methods. It is rewritten around who is integrating (a service checking a
credential, a portal where residents apply, a registrar's console, a wallet), its roles table
is derived from the server's guards, and `docs/SDK.md` is corrected with it. It opens with a
five-minute quickstart against the Demoland config the repository ships, and its quickstart,
verification, consent, lifecycle, presentation-request and credential-offer examples were run
against a live instance. It is an integration guide and nothing else: the method and roles
tables are in `docs/SDK.md`, and it does not cite decision records. The npm page changes with
this release.

### Security

**The runtime image moves to Node 22.24.0.** The image scan reported fourteen advisories
against the Node binary in the pinned base image (22.23.5), four of them rated high:
CVE-2026-143941, CVE-2026-143942, CVE-2026-143943 and CVE-2026-143948. Node's security
release of 7 December 2026 fixes them, and the scan of the new image reports nothing. The
application's own dependencies were not involved; `npm audit` reports nothing.

## 0.4.0 — 2026-12-12

What a jurisdiction needs to run a register under its own law, beyond issuing a credential: a
residence rule, the step between issuing a credential and handing it over, a resident's view
of who has read their record, the data-protection filings, applications an officer decides,
self-enrolment, and notices between jurisdictions when a person moves. The project is renamed OpnResidex in this release.

A minor bump, because several changes alter behaviour an adopter depends on. Those are listed
first.

### Upgrading from 0.3.0

- **Apply the migrations** (`npx prisma migrate deploy`). Nine are added, all additive:
  `residence_rule_inputs`, `credential_delivery`, `data_breach_register`, `arrival_notices`,
  `self_enrolment`, `audit_hash_version`, `enrolment_applications`,
  `address_authority_evidence` and `application_address_checks`. Rows written before them
  read as "not recorded".
- **If you deploy from the shipped Nigeria profile, enrolment applications are on.**
  `config/countries/ng.yaml` now enables `enrolment.applications` and carries a
  `credential.appealPath` that is a placeholder. Replace the appeal path with the office and
  period your law provides, or switch applications off, before go-live.
- **State the operator sign-in mode.** In production the service refuses to start unless
  `operatorAuth.mode` is written in the config. It used to fall back to `sharedKey` silently.
  To keep that behaviour, write `operatorAuth: { mode: sharedKey }`.
- **Two reads now need an operator credential:** `GET /residency/{residentId}` and
  `GET /residency/{residentId}/assurance`. They were open, and a 200 against a 404 told any
  caller whether a person is registered and where. A service checking a credential uses
  `POST /residency/verify`, which is unchanged. The OpenAPI description, `docs/API.md` and the
  integration guide did not say so until this release; they do now.
- **Pull the image from its new name.** `ghcr.io/harmonizedx/opnresidex:v0.4.0`. Releases up to
  v0.3.0 stay at `ghcr.io/harmonizedx/open-residency`. Signatures and provenance for this
  release name `Harmonizedx/opnresidex`; `SECURITY.md` has verification commands for both.
- **Release files are signed as Sigstore bundles.** Each asset has one `<file>.sigstore.json`
  in place of the `.sig` and `.pem` pair, verified with `cosign verify-blob --bundle` (cosign 3
  or later). A script that fetched the `.sig` and `.pem` of a release must change; `SECURITY.md`
  has the command for each format.
- **Responses carry security headers**, including a Content-Security-Policy. A reverse proxy
  that adds its own should not duplicate them.
- **If you embed the core without the application, call `installShippedAdapters()`** (from
  `src/adapters`) before reading configuration. The adapters for particular identity schemes,
  the SMS aggregator presets and the cloud key signers now live outside `src/core`; the
  application installs them itself, so a deployment of the shipped service changes nothing.
- **`messaging.provider` is checked at load.** A code that is neither `LOG`, `GENERIC_HTTP`
  nor an installed preset is refused at start-up, where a misspelt one used to start and fail
  at the first send.
- **The runtime is NestJS 12, on a current Node 22 image.** This matters only to a deployment that extends
  the NestJS layer or builds its own image.
- **The SDK adds methods and removes none.** `@openresidency/sdk@0.4.0` keeps its package name
  and class names.

### Added

**A residence rule a jurisdiction can declare.** Policy in the country config, enforced only
where proof of residence is required: `minimumDurationDays`, measured from when the evidence
says residence began; `intentToResideSuffices`, where the law accepts a declared intention;
`attestation.acceptedAttesterTypes`, which restricts attestations to listed kinds; and
`modes.referenceAddress` and `modes.noFixedAbode`, for people with no ordinary dwelling, off
unless admitted. A refusal names what was wrong. The record holds the rule's inputs; none of
them is carried in the credential. Nothing changes for a policy that declares none of this.
`npm run smoke:residence-rules`.

**Credential delivery, as its own record.** Which channel carried a credential (wallet,
printed QR, paper, SMS link, USSD collection, agent handover), what happened and on whose
word: `POST` and `GET /residency/{residentId}/credential/deliveries`. Events are appended,
never edited. A deployment with a collection step sets `credential.activateOn:
first_delivery`: the credential is `ISSUED` at issue and becomes `ACTIVE` on the first
delivered or collected event. The default is unchanged: active on issue. Counts by channel
and status are on the statistics report. `npm run smoke:delivery`.

**A resident can see who has looked at their record.** `/me/access-log` lists every
disclosure of the record, oldest first, with the actor reduced to a kind (an operator, a
verifier, a relying party, a wallet) and the audit event id to quote in a complaint. Staff
are never named. The resident proves the record is theirs by presenting the credential from a
wallet, by a USSD session from the registered SIM, or by a one-time code;
`selfService.accessLogFactors` chooses which are accepted, and the default accepts all three.
`npm run smoke:access-log`.

**The data-protection kit.** `GET /admin/compliance/ropa` generates the record of processing
activities from the live configuration, and `GET /admin/compliance/dpia` the facts an impact
assessment starts from. Both are labelled skeletons, not filings, and list what the software
cannot know. `/admin/compliance/breaches` is an append-only breach register whose
notification clock runs from when the controller became aware. The regulator's name, trigger
grounds and clock are data (`config/privacy/NG.json`); a country with no profile gets neutral
wording and a 72-hour clock. New config: `dataProtection.dpo` and
`dataProtection.supervisoryRegistration`.

**Enrolment applications: a resident applies, an officer decides (ADR-0021).** Off by
default, and on in the shipped Nigeria profile. `enrolment.applications.enabled` adds
`POST /enrolment/applications`, on which a person with no credential submits the unit and
what they say about their residence and is given a reference, and a set of routes behind the
`registrar` role on which an officer finds the application by that reference and approves or
rejects it. Approval runs the existing enrolment engine with the officer's binding and
residence evidence and the officer as decider, so the credential is at whatever level the
jurisdiction's policy requires. `POST /residency/issue` is unchanged.

Nothing is asked of the identity source when an application is submitted. The application
holds the applicant's claims, the identifier only as a keyed hash and the reference only as a
hash. An approval claims the application before the enrolment runs, so two officers cannot
both decide. An application nobody acts on expires
(`enrolment.applications.expireAfterDays`, default 30).

Adds the `EnrolmentApplication` table (additive migration), a background expiry sweep
(`APPLICATION_EXPIRY_INTERVAL_SECONDS`), six audit actions under `enrolment.application.`,
ten SDK methods, and `credential.appealPath` plus `enrolment.applications` to
`config/countries/ng.yaml`. **That `appealPath` is a placeholder**: replace it with the
office and period your law provides before go-live. The part of ADR-0021 that lets an officer
add residence evidence to somebody already enrolled is not implemented.

**Address verification through an outside authority, on every channel (ADR-0022).** None is
declared by default, and a deployment that declares none is unchanged.
`addressVerification.authorities` names services that can answer whether a person lives where
they claim, each reached through `GENERIC_HTTP` (request and response shapes in configuration)
or `MOCK` (refuses to run in production). `attests` says which kind of answer the authority
gives, and so which residence method its answer becomes: `address_register_match` (it holds a
link between the person and the address or unit, default ceiling `RAL2`), `observed_presence`
(it observed a device at the place over a period, default ceiling `RAL1`), or the existing
`geospatial_match`. The two new methods are not in the default `acceptedMethods`, and evidence
of either supplied in a request is discarded.

An authority is asked only about an applicant who has been bound to the identity. When is
the jurisdiction's choice, `addressVerification.ask`: `on_request` (the default) asks only
when the request carries `addressVerification`; `when_short` also asks, unprompted, when the
gathered evidence leaves a required policy short of its level. Its answer is held to the residence policy like any evidence, and a failure is
never a match. `residency.residence.corroboration` lets a jurisdiction declare that a method
reaches a higher ceiling when a second, different method also qualifies; without it,
evaluation is unchanged. On the self-service channel an authority counts only for the methods
under `enrolment.selfService.addressVerification.accepts` (empty by default), and
`locationCeiling` there caps a location match at `RAL1` unless raised.

`POST /residency/issue`, `POST /enrolment/applications/{id}/approve` and
`POST /enrolment/self/complete` accept `addressVerification` (a `reference` and a `location`
capture). On an application it is the approving officer's to supply, not the applicant's. A location is forwarded to the authority and stored
nowhere. The record gains `residence.source`, `residence.ref` and `residence.corroboratedBy`
(three nullable columns, additive migration); the audit entry gains `addressChecks`; each
declared authority is listed as a recipient in the record of processing. No adapter for a named
commercial provider ships, and none has been tested.

**Self-enrolment: a resident can enrol themselves, where a jurisdiction enables it
(ADR-0019).** Off by default. `enrolment.selfService.enabled` adds
`POST /enrolment/self/start` and `POST /enrolment/self/complete`, the only routes that create
a residency with no operator credential; a deployment that does not enable it exposes
neither. `POST /residency/issue` is unchanged and still requires the `registrar` role.

The configuration is refused at start-up unless applicant binding is mandatory, a
human-review path and an appeal path are declared, and the foundational adapter authenticates
the owner of the identifier at the source. MOSIP IDA and an OpenID Provider qualify; a lookup
adapter does not, whatever `authenticatesApplicant` says, so the shipped Nigeria profile
cannot enable it.

The self-service request carries no binding and no residence evidence. The jurisdiction's
existing residence policy decides, and refuses with `SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE`
where it needs what only a desk can give. Before the source confirms ownership a caller is
told nothing that distinguishes one identifier from another. Starts are capped per identifier
per day and per client address (`SELF_ENROLMENT_RATE_LIMIT_PER_MINUTE`).

Adds two tables, `SelfEnrolmentChallenge` and `SelfEnrolmentAttempt` (additive migration), a
background sweep (`SELF_ENROLMENT_PURGE_INTERVAL_SECONDS`), two audit actions
(`enrolment.self.start`, `enrolment.self.complete`) and the SDK methods `startSelfEnrolment`
and `completeSelfEnrolment`. The face-match step-up, service entry points and per-service
minimum residence levels that ADR-0019 also describes are not implemented.

**Address checks that take days, and a visit as its own kind of answer (ADR-0025).** Both
are optional, and a jurisdiction that uses neither is unchanged.

An address authority may attest `agent_visit`: its agent visited the address and confirmed
the person lives there (default ceiling `RAL2`). Like the other authority methods it is not
accepted until a jurisdiction lists it, cannot be typed into a request, and leaves the
decision recorded as automated unless a person bound the applicant.

An authority may declare `start`, how a check is begun and where its reference is in the
response, and `response.pendingFlag`, how it says "not yet". A pending answer is neither a
match nor a refusal. Where the evidence otherwise gathered does not meet the policy,
`POST /residency/issue` and `POST /enrolment/self/complete` return `pending` with
`ADDRESS_CHECK_PENDING`, and **no refusal is recorded**.

`POST /enrolment/applications/{id}/address-check` (registrar) begins a check with each
eligible authority that declares `start`. The application keeps the references (one nullable
column, additive migration) and moves to `EVIDENCE_PENDING`; approval supplies them to the
engine and returns `evidence_pending` while a result is outstanding. Adds the audit action
`enrolment.application.address-check` and `addressVerification.references`, keyed by
authority id.

The self-service channel now refuses, at load, any authority method other than a location
match whose result request does not name the person: the applicant supplies the reference
there, so a reference alone could be somebody else's check. There is no webhook and no
background polling; a result is asked for when an officer approves. A check that was begun
is not cancelled when its application is withdrawn or expires.

**Arrival notices between federated jurisdictions, under a declared exclusivity rule.** When a
person presents a peer's residency credential here and is registered here, the peer is told
with a signed notice (`POST /federation/arrival-notices/outbound`) that names the credential
and a hash of it as presented, and nothing about the person. A notice received from a peer
(`POST /federation/arrival-notices`, public, the signature is the credential) is acted on by
this deployment's declared rule for that peer: `none` notes it, `record` opens a conflict for a
person, `suspend` and `end` act on the relationship once a grace period has run, through the
ordinary lifecycle and attributed to the rule and the peer. A person resolves a conflict
(`POST /federation/arrival-notices/{id}/resolve`): a pending one can be cancelled, a suspension
reinstated; an ended relationship is terminal. Notices in both directions are listed and kept
as evidence; undeliverable ones are retried by a sweep (`POST /federation/arrival-notices/sweep`,
and on a timer, `ARRIVAL_NOTICE_SWEEP_SECONDS`). Two per-peer trust-list fields:
`arrivalNoticeUrl` and `exclusivity` (default `record`, three days). Acceptance criterion 2
passes; `npm run smoke:arrival-notice` and the store and end-to-end suites cover it. SDK:
`receiveArrivalNotice`, `sendArrivalNotice`, `arrivalNotices`, `arrivalNotice`,
`resolveArrivalNotice`, `sweepArrivalNotices`. Migration `20261013090000_arrival_notices`
(additive). [ADR-0018](docs/adr/0018-arrival-notices-under-a-declared-exclusivity-rule.md).

**Unit codes in ISO 3166-2.** A unit may declare `iso3166_2` beside its own `code`, and
reconciling a reported locality tolerates this country's prefix: a register that says `NI`
and a config that says `NG-NI` agree. The Nigeria config gains Kaduna and an ISO code on
every unit. `npm run smoke:unit-codes`.

**Five project acceptance criteria, and what each criterion serves.** Beside the nine from the
project's specification, `npm run acceptance` now asserts five drawn from where registration
programmes fail: a recorded, appealable decision for an applicant whose identifier does not
verify; a credential not active until delivered where delivery is a step; a resident able to
see who read their record; registration for a person with no fixed abode; and no origin field
anywhere. Every criterion prints the external requirement it serves. At this release twelve
of the fourteen pass, one is partial and one fails; the README says which and why.

**Property-based tests for the code that reads input it did not write.** `npm run
smoke:properties` generates inputs for the XML and CSV readers, resident IDs in every format a
jurisdiction can configure, and the QR payload, and searches for one that breaks a stated
property; a failure prints a seed that replays it. Part of `npm test` and of CI.

**Guides.** [`docs/MIGRATION.md`](docs/MIGRATION.md) for carrying over an existing register,
[`docs/DEPLOYMENT-GOVERNANCE.md`](docs/DEPLOYMENT-GOVERNANCE.md), a dated
[`docs/ROADMAP.md`](docs/ROADMAP.md), a section in `docs/DEPLOY.md` on hosting in the
jurisdiction's country, an index at [`docs/README.md`](docs/README.md), and issue and pull
request templates.

**SDK.** `recordCredentialDelivery`, `credentialDeliveries`, `accessLogFactors`,
`accessLogStart`, `accessLog`, `accessLogPresentationStart`, `accessLogPresentation`,
`recordOfProcessing`, `dpiaFacts`, `breaches`, `recordBreach`, and the enrolment-application,
self-enrolment and arrival-notice methods named above.

### Changed

**The SMS aggregator presets and the cloud key signers moved out of the core (ADR-0024).**
The request presets for `AFRICASTALKING`, `TWILIO` and `TERMII` now live in
`src/adapters/messaging/` and are installed with the other shipped adapters; the two cloud
key-management signers live in `src/adapters/signers/`. The PKCS#11 signer stays in the core.
Every preset code and every key-custody setting means what it meant.

`messaging.provider` is now checked when a configuration loads: a code that is neither
`LOG`, `GENERIC_HTTP` nor an installed preset is refused, where a misspelt one used to start
and fail at the first send. **An embedder that uses the core on its own and names a preset
code must call `installShippedAdapters()` first.** `MESSAGING_PRESETS` is replaced by
`installMessagingPreset`, `messagingPresetFor` and `knownMessagingProviders`. An import of a
cloud signer from `src/core/credentials/signers/` must move to `src/adapters/signers/`.

**The adapters for particular identity schemes moved out of the core (ADR-0023).** The NIN,
Aadhaar and MOSIP ID Authentication adapters now live in `src/adapters/foundational/`, and
`ESIGNET` is an alias declared there. Each is a module carrying its provider code, how it is
built, whether it authenticates the owner of an identifier, and its assurance mapping; the
core holds a catalogue they are installed into and names none of them. `NG_NIN`,
`IN_AADHAAR`, `MOSIP_IDA` and `ESIGNET` mean what they meant: no configuration file changes
and no stored record is affected.

The application installs the shipped adapters at start-up. **An embedder that uses the core
on its own and relies on one of those codes must now call `installShippedAdapters()`** (from
`src/adapters`) before reading configuration; without it the code falls back to the generic
REST adapter with a warning, has no assurance mapping, and does not qualify for
self-enrolment. `OWNER_AUTHENTICATING_PROVIDERS` is replaced by the function
`ownerAuthenticatingProviders()`.

Acceptance criterion 9 now fails if `src/core` holds an adapter that is not scheme-neutral,
or if its code names a country, a national identifier or an identity platform.
`config/examples/address-authorities/` adds a template for each kind of address authority;
none is a profile for a named provider.

**The project is now OpnResidex, and the repository is `Harmonizedx/opnresidex`.** It was
OpenResidency, at `Harmonizedx/open-residency`. Old links redirect. Earlier entries in this file
keep the name they were written under.

What follows the repository's name moves with it, from this release: the
container image is published to `ghcr.io/harmonizedx/opnresidex`, and release signatures and
provenance name `Harmonizedx/opnresidex`. Releases up to v0.3.0 stay under
`ghcr.io/harmonizedx/open-residency` and verify only against the old name; `SECURITY.md` gives
commands that cover both.

What does not change, because other systems depend on the exact value: the npm package
`@openresidency/sdk` and its `OpenResidencyClient` and `OpenResidencyError` classes; the
credential context `https://openresidency.org/contexts/residency/v1` and its vocabulary, which
are signed into every credential; the `urn:openresidency:aal1` to `aal3` sign-in values; the
`openres:` QR prefixes; the `openresidency_*` metric names; and the Helm chart, Kubernetes
resource names and source archive name.

**The fallback name is OpnResidex too.** Where a deployment supplies no name of its own, the
software used to call itself "OpenResidency": in the entry an operator's authenticator app
shows (`operatorAuth.issuerName`), in a one-time-code message and the USSD menu header when no
jurisdiction config is loaded, in the passkey prompt, and in the title of the API documentation
page. Those now say "OpnResidex". A deployment that sets `credential.issuerName` and
`operatorAuth.issuerName` sees no change. An operator who enrols an authenticator after
upgrading gets an entry under the new name; existing entries keep working and keep their old
label. Passkeys are bound to the hostname, not to this name, and are unaffected. The SDK's
`OpenResidencyError` message reads "OpnResidex API error <status>"; code that matches on
`status` is unaffected. A cancelled sign-in returns `error_description: "The resident
cancelled the sign-in"` in place of "Citizen aborted the flow"; the `error` code is still
`access_denied`.

**The acceptance suite is named for what it is.** `npm run acceptance` runs the project's own
acceptance criteria (`scripts/acceptance-criteria.ts`, ratchet baseline
`scripts/acceptance-baseline.json`, `ACCEPTANCE_UPDATE_BASELINE=1` to record an improvement).
Its output no longer cites section numbers of the project's own specification, which is a
working document and is not published; each criterion still prints the external requirement
it serves, and the two tallies are unchanged. The signed release asset is now
`ACCEPTANCE-CRITERIA.txt`, and the release-notes section is headed "Acceptance criteria".
`docs/API.md` cites decision records instead of specification sections.
[ADR-0017](docs/adr/0017-the-specification-is-a-working-document.md) records the decision
and the trigger for revisiting it.

**The documents agree with each other and with the code.** A review ahead of the Digital
Public Good submission found the documents contradicting one another on fifteen points and
out of date on more; those are corrected. Prose says "resident" where it said "citizen". The
integration guide links accounts on the pairwise `sub`, not on `resident_id`.

**NestJS 12, and a Node 22 image that keeps up.** The three NestJS runtime packages move to 12
together. The runtime image moves to a Node 22 build carrying the October and November
security releases, and Dependabot now tracks its digest within the Node 22 line.

### Deprecated

- `npm run conformance:orcs` is an alias for `npm run acceptance` and will be removed in the
  next minor release.

### Fixed

**`POST /residency/issue` dropped four inputs it documents.** `residenceSince`,
`intentToReside` and `residenceMode` were validated and then not passed to the engine, and
`address` was not accepted at all. Over HTTP a minimum-duration rule could be met only by
evidence carrying its own start date, a reference address or no fixed abode could not be
declared, and a jurisdiction anchoring on addresses refused every desk enrolment with
`RESIDENCE_ADDRESS_REQUIRED`. The engine and its tests were correct; the route did not reach
them. All four are now passed through.


**`residency.residence.methodCeiling` had to name every method.** The schema required a
ceiling for all of them, so overriding one was refused at load. It now accepts any subset, as
documented.


**`GET /audit/verify` reported an untouched audit chain as broken on PostgreSQL (ADR-0020).**
An event's hash followed the order its metadata keys were written in, and `jsonb` returns
them in a different order, so the first event with two keys out of that order failed. No test
verified the chain on a database. The links between events were always checked correctly;
what could not be detected was an edit to one event's content.

New events are hashed over metadata with sorted keys. Existing events are verified by
searching their key orderings, and no stored hash is rewritten. The response gains `legacy`,
`legacyUnverifiable` and `legacyUnverifiableSeqs`; an older event whose metadata has more
orderings than the search tries is reported there and is not treated as verified. Adds the
`AuditEvent.hashVersion` column (additive migration, default 1).

**The XML reader no longer crashes on a stray closing tag.** A response from a foundational
source with an unbalanced `</x>` removed the document root, and the next piece of text raised
a `TypeError`. The adapter caught it and the verification failed closed, so nothing was
issued on bad input, but the failure was a crash and not a parse result. The reader now
ignores the stray tag, as its own comment always said it did. Found by the property-based
tests added in this release.

**Findings from code scanning.**

- Resident IDs are drawn uniformly. Each character was a random byte reduced modulo the
  alphabet's length, which favours the first characters of any alphabet whose length does not
  divide 256: the numeric and base-36 formats, and a jurisdiction's own alphabet. The default
  32-character format was not affected. IDs already issued are unchanged and still validate.
- The XML reader for foundational sources removes comments until none is left. A single pass
  over `<!-<!-- a -->- … -->` deleted the inner comment and left a new one, whose contents were
  then read as elements. A foundational source would have had to send such a response.
- The sign-in endpoints for one-time codes and passkeys call their verifier with whatever was
  supplied. They used to skip it when a field was missing; the outcome was the same refusal,
  but a check the caller can switch off is the shape that goes wrong later. A sign-in with a
  missing field is now recorded with the verifier's own reason, not `MISSING_FIELDS`.
- The warning logged when a resident has no contact number strips line breaks from the id
  before it is written.
- The operator guard asks each verifier with whatever was presented, an absent credential
  being an empty one, and the credential-issuance endpoint makes one authorization decision
  against the access token. Who is let in is unchanged: a refused operator key still ends the
  request, and the error codes are the same. A request without an operator key now costs one
  extra indexed lookup.
- A delivered one-time code is no longer logged with the masked phone number and the
  provider's message id. The log line says only that a code was handed to the provider.

### Security

**Four findings from a security review.**

- A foundational adapter built without a subject pepper refuses. Seven places each fell back
  to a published constant, which would have made every tokenised identifier enumerable
  offline. Nothing reached those fallbacks, since the registry always passes a pepper; they
  are removed so nothing can.
- The operator sign-in mode must be stated in production, as described under **Upgrading**.
- `GET /residency/{residentId}` and its assurance route sit behind the operator guard, as
  described under **Upgrading**.
- The service sends security headers: HSTS, `nosniff`, a referrer policy and a written-out
  Content-Security-Policy with `frame-ancestors 'none'`. `/docs` loaded Swagger UI from a CDN
  at a floating version with no integrity check; it is pinned to an exact version with
  subresource integrity.

**Dependency advisories cleared.** Advisories published since 0.3.0 against `zod`, `multer`,
`body-parser`, `qs`, `undici`, `follow-redirects`, `fast-uri`, `proxy-addr`, `effect` and
`cross-spawn` are resolved by moving to the patched versions. `npm audit` reports nothing,
with and without development dependencies. Overrides are recorded in `SECURITY.md` with the
condition for removing each.

**The build and release pipeline is tightened.** No behaviour of the software changes.

- Every GitHub Action the workflows use is pinned to a commit hash, not a tag that can be
  moved. Dependabot keeps the hashes current.
- Workflow tokens start read-only. The three release jobs each ask for exactly what they
  write; CI and the code scan write nothing.
- A release attaches its provenance as `provenance.intoto.jsonl`, beside the signatures, so it
  can be checked from the downloaded files alone. `SECURITY.md` has the command.
- `minimatch` is held at 11.0.10 under `@nestjs/cli` for GHSA-3924-r96c-gp9w (low severity,
  development only). `SECURITY.md` records the override and when to remove it.

## 0.3.0 — 2026-10-02

Identity links, and a path to a first credential with nothing but a register extract. A
minor bump because the identity-link routes are new capability; nothing an adopter already
depends on changes shape, and the one behavioural change (`.env` is now loaded by the start
scripts) is listed under **Changed**.

### Added

**A first residency from a spreadsheet.** `docs/FIRST-RESIDENCY.md` takes a jurisdiction with
no HSM, no KMS and no national ID API from a register extract to a signed, verifiable
credential, every command run as written against a real database with `NODE_ENV=production`.
`npm run keys:issuer` generates the issuer signing key for the `env` backend, which nothing
documented how to produce. The npm package page now says what has to be running before the
client is useful.

**Identity links (ORCS §11).** Which external identifiers belong to which person is now a
record with a history rather than a column. Every identifier is linked with evidence, can be
disputed (which blocks issuing or delivering a credential until somebody has reviewed it),
unlinked with a reason, and relinked to the right person after adjudication; a duplicate
record can be merged into the survivor and a merge reversed. Nothing is deleted: a closed
link keeps its dates and reasons and points at the link that continues it, and every
operation appends an event naming who did it and why. Enrolment resolves through the links,
so a corrected mapping is what the register acts on. Unlinking the foundational identifier
suspends the relationship first, as ORCS §7 asks. Ten operator routes under `/residency`,
the same operations in the SDK, and ORCS §15 criterion 6 now passes. (ADR-0014)

### Fixed

- With `ISSUER_KEY_BACKEND=env` and no separate `OIDC_SIGNING_JWK`, the application refused
  to start: the SSO layer publishes its signing key as a JWK and the imported issuer key was
  not exportable. The key arrives as a JWK in the environment, so it is now imported
  extractable, which reveals nothing that was not already there. Every no-KMS deployment hit
  this.

### Changed

- `npm start` and `npm run start:dev` load `.env`. The quick start has said to copy
  `.env.example` to `.env` since the first release, and nothing read it.

### Security

- axios 1.19.0 to 1.20.0 for ten advisories (GHSA-vh66-26gq-q6x8, GHSA-9fr6-4gfg-3,
  GHSA-c29m-xwm3-cm6r, GHSA-mghh-pgcx-3jjj, GHSA-x97p-jq2g-jp4f, GHSA-3pq3-5fj3-cg6v,
  GHSA-542g-h47m-68v8, GHSA-j8rh-479h-cp32, GHSA-4hqw-qxg8-jxx2, GHSA-m8m8-qj5v-23w3). Not
  transitive: axios is how the foundational REST, XML and MOSIP adapters and the messaging
  providers reach outside systems. What was possible before the fix: a hostile or compromised
  identity source could stall the event loop with a crafted redirect, or steer a request past
  the configured proxy. (#179)

## 0.2.1 — 2026-09-30

A security patch, cut as soon as the fix was available, as RELEASING.md asks. It also
carries the rewritten `@openresidency/sdk` package page, which reaches npm with this publish.

### Security

**Rate limiting counted the proxy, not the caller.** The in-app limit (120 requests a minute
by default) keyed on the socket address, and nothing told Express to trust a proxy, so behind
the ingress the shipped Kubernetes and Helm manifests put in front, every request presented
the ingress's address and the whole deployment shared one bucket. One client could exhaust
it and hold every registrar at 429. The key now comes from a declared number of trusted proxy
hops (`TRUSTED_PROXY_HOPS`, default `0`), and nothing the caller controls reaches it. When a
request carries `X-Forwarded-For` while no hop is declared, the application logs once that it
is behind a proxy it was not told about. The manifests set one hop to match their ingress.
Per-operator budgets, which would stop a busy office behind one address sharing a bucket,
are a separate change and are recorded as deferred in ADR-0013. (#147)

### Changed

- The npm page for `@openresidency/sdk` now opens with what OpenResidency is and which
  reader you are (a service checking a credential, a registrar, a wallet), says that
  refusals and invalid credentials are results rather than exceptions, and tables which
  role each call needs. The client itself is unchanged. (#175)

## 0.2.0 — 2026-09-30

The SDK now reaches the whole API, and the API description it is generated from is held to
the server by CI. Under the pre-1.0 rules a minor bump may change behaviour; the one
behavioural change is listed under **Changed**.

### Added

**The SDK covers every operation.** `@openresidency/sdk` 0.1.0 had 14 methods against 80
routes; the relationship and credential lifecycle, assurance, OpenID4VP, VC-API and the
offline surface were unreachable through it. It now has named methods for the
integrator-facing surface (lifecycle transitions, refusals, reconcile, assurance, legal bases,
operator identity, statistics, offline, OpenID4VCI, OpenID4VP, VC-API, trust material) and a
`request(method, path, opts)` that reaches every operation, typed from the OpenAPI contract.
The 0.1.0 methods and their return types are unchanged. Per-call credentials cover the
wallet access token and the USSD secret. (#169)

**`docs/openapi.yaml` documents every route** (80, from 43), and two CI checks keep it that
way: a controller route missing from the spec fails the build, and so does a stale generated
SDK contract. (#169)

**The SDK is published by the release workflow** through npm trusted publishing, with
provenance naming the commit and run that built it. 0.1.0 was published by hand and has
none. (#165)

### Changed

**`POST /operator/operators/{id}/disable` acts on the operator in its path.** It previously
read `operatorId` from the body and ignored the path, so a request could name one operator
in the URL and disable another. A body `operatorId` is still accepted but must equal the
path id; a different value is now a 400. (#171)

**The OpenAPI description was corrected against the controllers in 59 places.** Every POST
without an explicit status answers 201, not the 200 the spec claimed; each guarded operation
states its required role; the 400/401/403/404/503 responses the code returns are listed;
request constraints and `required` lists match the DTOs; response schemas carry the fields
the code returns (the resident record on issue, `offline` on verification, `subjectRef` on
consents, the audit chain's anchoring fields); `POST /offline/qr` is documented as the JSON
it returns rather than SVG. Server behaviour is unchanged; a client generated from the old
spec would have mis-parsed some of it. (#169)

### Deprecated

- `operatorId` in the body of `POST /operator/operators/{id}/disable`; the path names the
  operator. (#171)
- `authority` in the body of `POST /consent/legal-bases/{id}/deactivate`. It was required
  and ignored; it is now optional and ignored. The authenticated operator is recorded. (#172)

### Fixed

- The SDK did not build under TypeScript 6 and `npm pack` shipped a stale `dist/` from July
  alongside the sources. The root package is marked private so the server cannot be
  published by accident. (#164)

### Security

- undici 6.28.0 to 6.29.0 for GHSA-3wwx-pv8p-q78v, GHSA-r53p-7pc4-xj5r and
  GHSA-rfgv-xxqx-mfg5, and js-yaml 5.3.0 to 5.4.2 for GHSA-r3ph-w7gj-g6xm. Both are
  transitive: undici reaches this tree only through jsonld's HTTP client, which uses neither
  WebSockets nor the retry interceptor the advisories concern, and js-yaml is read on
  configuration files the deployer controls. No exposure is known; the bump keeps the
  dependency audit clean. (#170)

## 0.1.0 — 2026-09-24

The first release. Everything is new, so this section describes what the release *contains*
rather than what changed in it.

### Added

**Foundational identity.** Verification against any national ID source, selected by
configuration rather than code: REST/JSON (`GENERIC_REST`), XML/SOAP (`GENERIC_XML`), an
imported CSV/JSON/YAML register (`DATASET_FILE`), Nigeria's NIN, India's Aadhaar, MOSIP ID
Authentication with eKYC retrieval, and an external OpenID Provider acting as the register.
Eight adapters behind one registry, sharing a single declarative mapping layer.

**Residency issuance.** Four policy gates read from the jurisdiction's YAML — declared
subnational unit, foundational assurance floor, applicant-to-identity binding, and proof of
residence — each failing closed. Configurable Resident ID formats with entropy and checksum
validation. Refused applications are recorded with a reason and an appeal path.

**Residency lifecycle.** A relationship states the ORCS §4.3 attributes about itself and can be
suspended, reinstated or ended, so a residency that has stopped holding is recorded as such
rather than only having its credential revoked ([ADR-0007](docs/adr/0007-residency-status-is-lifecycle.md)).

**Credentials.** W3C Verifiable Credentials 2.0 in both `jwt_vc_json` and `ldp_vc`, signed
Ed25519. Bitstring Status List revocation carrying reason, authority and appeal path. Issuance
over OpenID4VCI and presentation over OpenID4VP. Offline verification against a cached issuer
key, single-QR carriage, and verification of `Ed25519Signature2020/2018` and `RsaSignature2018`
from other issuers, per federated peer and verify-only.

**Issuer key custody.** A `Signer` port with PKCS#11 (HSM), Google Cloud KMS, AWS KMS and
environment-JWK backends. The private key never enters the process under the first three. The
server refuses to boot in production with no key configured.

**SSO.** An OpenID Connect provider with Authorization Code + PKCE, pairwise subject
identifiers, per-relying-party scopes, and `acr`/`amr` derived from the factors actually
presented. Sign-in binds a real factor — a Verifiable Presentation, a WebAuthn passkey, or a
one-time code to the registered number. The national ID is never released.

**Consent and legal basis.** Revocable consent records with signed, portable receipts, stating
the ORCS §9 attributes. `legalBasisReference` resolves through the Legal Basis Registry; an
unregistered reference is refused rather than stored. Withdrawal destroys the OIDC grant and
revokes every token issued under it.

**Assurance.** A governed registry of canonical profiles, each versioned and attributed to the
authority that governs it, with per-provider ORCS §8.1 mappings. Identity assurance is kept
separate from authentication assurance by design.

**Privacy.** National IDs are never stored — only an HMAC-tokenised `subjectRef` peppered with a
deployment secret. Phone numbers are encrypted at rest. Erasure destroys identifying fields and
redacts the subject from the audit log while the hash chain still verifies. Per-jurisdiction
retention with dry-run sweeps and legal hold.

**Inclusion.** USSD and SMS reach feature phones for status checks and login codes, delivered to
the number bound to the record rather than back down the USSD session.

**Operations.** Role-scoped operator identity with per-operator API keys and rotation, a
tamper-evident hash-chained audit log with anchoring, non-PII statistics export with small-cell
suppression, Kubernetes manifests and a Helm chart, OpenAPI 3.1, and a typed SDK.
- **Health endpoints.** `GET /health/live` and `GET /health/ready`; readiness asks the
  database and answers 503 when it does not. Unauthenticated, exempt from rate limiting.
  The Helm chart and raw manifests probe these instead of `/residency/countries`, which
  read from memory and reported a pod healthy with its database gone.
- **Operations log.** JSON lines to stdout through one logger (`LOG_LEVEL`), Nest's own
  messages included. Every response carries an `x-request-id`; each request is logged as
  method, route pattern, status, duration and that id — never the URL, body or a header.
  Sensitive keys (`identifiers`, `nin`, `sample`, `authorization`, …) are redacted wherever
  they appear in a logged object. `npm run smoke:observability` asserts that a submitted
  identifier reaches neither the log nor a metric label. Startup is one JSON line in the same
  stream; a boot refusal is a `fatal` line there too.
- **Prometheus metrics** on a separate `METRICS_PORT` (unset = off), so the ingress never
  routes to it: HTTP duration by route pattern and status; issuance outcomes by status,
  refusal-reason class and declared unit; foundational verification outcome and duration
  by provider; last-success timestamps for the three background jobs. Every label value is
  drawn from a bounded set.
- `SIGTERM` now runs the module shutdown hooks (timers stop, the HSM session is released)
  rather than ending the process mid-request.
- **The container image is published.** A tag push builds
  `ghcr.io/harmonizedx/open-residency:vX.Y.Z` from the tag, scans it, pushes it, signs it by
  digest (keyless) and attests provenance and an SBOM in the registry; the release notes name
  the digest. Version tags only — no `latest`. The Helm chart defaults to the chart's
  `appVersion` and accepts `image.digest` to pin the bytes; the raw manifests pin `v0.1.0`.
  Previously every manifest pointed at `ghcr.io/your-org/openresidency:latest`, which did not
  exist.

### Security

- The server refuses to start in production without `SUBJECT_PEPPER`. The fallback pepper is
  published in this source, so a deployment using it would have enumerable subject references
  and linkable pairwise OIDC subjects (#124).
- Operator authorisation required on the `/identity` endpoints (#139).
- One-time code attempts bounded per resident, closing an unbounded-guess path (#94).
- A federated peer's status list is authenticated before it is believed (#90).
- The audit chain is anchored, so truncation is detectable rather than merely unlikely (#119).
- The runtime dependency audit is clean again at the CI gate (`npm audit --omit=dev
  --audit-level=moderate`). `@nestjs/common`, `@nestjs/core` and `@nestjs/platform-express`
  move to 11.2.6, taking `multer` to 2.4.0 past three denial-of-service advisories
  (GHSA-wc9g-mqfw-jrwm, GHSA-qfvm-cv95-jqjf, GHSA-535w-7cp7-47q4); `qs` (GHSA-x5fp-wj9c-mxmx,
  GHSA-4mjr-xmp4-gh2g) and `fast-uri` (four SSRF/host-confusion advisories, fixed in 3.1.6) are
  updated in place. `mysql2`,
  which the Prisma CLI pins at a version with a credential-leaking auth-plugin downgrade, is
  overridden to `^3.24.4` — the reasoning and the removal condition are in `SECURITY.md`'s
  override table. Nothing in this deployment opens a MySQL connection.

### Notes

- `npm run conformance:orcs` does not yet report all nine ORCS §15 criteria as PASS. The
  remaining failures are capabilities not yet built — conflict detection, identity-link
  lifecycle, and the event layer — and are tracked, not hidden.
- No MOSIP certification, compliance or partnership is claimed. The MOSIP suites verify against
  reference implementations and published behaviour, never a live deployment.
