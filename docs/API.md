# API reference

The authoritative, machine-readable spec is `docs/openapi.yaml`. When the server runs
it is served at `/openapi.yaml` and browsable at `/docs` (Swagger UI). This page is a
quick orientation.

## Identity Verification

Both routes require an authenticated operator (`registrar`; `admin` satisfies it).

- `POST /identity/challenge` — start the provider's second step: an OTP for two-step
  providers such as Aadhaar, or the authorization URL for a provider that authenticates by
  redirect.
- `POST /identity/verify` — verify a person against the foundational ID and return
  minimized attributes plus assurance. No residency is issued and nothing is stored.

## Residency

- `GET /residency/countries` — served countries and the inputs each check needs.
- `POST /residency/issue` — verify then issue a residency VC. Returns `issued`,
  `exists`, `challenge`, or `rejected`. A `rejected` result carries a `reference` and
  `appealPath` — the refusal is recorded, and the reference is what the applicant contests it
  with. **Requires an operator** (`registrar`): it accepts operator
  attestations (`binding`, `residenceEvidence`) that a self-serving caller must not be
  able to assert about themselves.
- `GET /residency/{residentId}` — non-sensitive registration details: `residentId`,
  `countryCode`, `subnationalUnit`, `assuranceLevel`, `provisional`, `createdAt`. These are
  registration facts and do not change; this does **not** report credential revocation, so call
  `POST /residency/verify` to check a credential is live. **Requires an operator credential**
  (any role): a 200 against a 404 would otherwise tell any caller whether a person is
  registered, and where.
- `GET /residency/{residentId}/relationship` — what the relationship states about itself:
  `status`, validity, policy version, evidence references, assurance profile,
  issuer and decision provenance. **This is the one that can change** — it is how you tell
  whether the person still holds residency here.
- `POST /residency/{residentId}/relationship/transition` `{ status, reason }` — end, suspend or
  reinstate a residency. A terminal transition requires a reason, and the deciding
  operator is recorded. **Requires an operator** (`revoker`). Deliberately does not revoke the
  credential: see [ADR-0007](adr/0007-residency-status-is-lifecycle.md).
- `POST /residency/verify` — verify a presented VC-JWT (signature, expiry, revocation).
- `POST /residency/revoke/{residentId}` — revoke a credential, recording the jurisdiction's
  configured reason and appeal path. **Requires an operator** (`revoker`).
- `POST /residency/refusals/{reference}/review` `{ status, note }` — record that a person
  reconsidered a refusal the software took. `overturned` is a real outcome, not a courtesy: the
  reviewer must be able to reach a different answer (NDPA 2023 s.37, GDPR Art.22, Convention
  108+). **Requires an operator** (`registrar`).
- `GET /residency/refusals/{reference}` — why an application was refused, by whom, and how to
  appeal. Looked up by the applicant's reference, never by name or number, so refusals cannot
  be enumerated. **Requires an operator** (`registrar`).
- `GET /residency/{residentId}/capture` — what the enrolment counter holds for a resident
  beside the record ([ADR-0005](adr/0005-enrolment-capture-layer.md)): the local fields
  declared under `enrolment.attributes`, and the portrait where `enrolment.portrait.mode` is
  `stored`. Only what the jurisdiction declares today is returned. Recorded as a disclosure,
  so it appears in the resident's access log. **Requires an operator** (`registrar`).
- `PUT /residency/{residentId}/capture` `{ attributes?, portrait? }` — correct or add to it.
  Attributes are merged; a portrait `{ mime, data }` (JPEG or PNG, base64) replaces the one
  held and is accepted only under `stored`. An undeclared key, a value outside its
  declaration or an image that is not what it says is a 400 naming the reason and the field.
  **Requires an operator** (`registrar`).
- `DELETE /residency/{residentId}/capture/portrait` — remove the stored portrait and keep the
  rest. **Requires an operator** (`registrar`).
- `POST /residency/{residentId}/id-document` `{ credential }` — the printed ID document, as
  SVG or PDF (`idDocument.format`), laid out from `idDocument`. A PDF embeds its font, and a
  name the font cannot set is a 422 `ID_DOCUMENT_GLYPH_MISSING`, not a wrongly printed name. The caller supplies the credential because the register
  keeps none; it is verified and must be this resident's. The QR on the document is that
  credential, so the paper verifies offline exactly as a wallet does. 404 where the
  jurisdiction has not enabled the document. **Requires an operator** (`registrar`).

  `POST /residency/issue` accepts the same `attributes` and `portrait` at enrolment. They are
  held to the declarations before anything is verified, a `required` attribute must be
  present, and they are stored only once a credential is issued. Under
  `enrolment.portrait.mode: transient` the photograph is not stored: it is put to the
  biometric authority against the portrait the identity source holds, and a match is offered
  as a `face_match` binding where the request carries none and the jurisdiction accepts that
  method. Where
  `residentIdSource.mode` is `external`, the resident id is asked of the configured system,
  held to the `residentId` format and to uniqueness, and never minted locally in its place:
  `rejected` with `RESIDENT_ID_SOURCE_UNAVAILABLE`, `RESIDENT_ID_SOURCE_INVALID_ID` or
  `RESIDENT_ID_SOURCE_DUPLICATE_ID` means try again, and is not recorded as a refusal.
- `POST /residency/referrals` `{ countryCode, subnationalUnit, residenceEvidence?, address?,
  residenceSince?, intentToReside?, residenceMode? }` — refer an applicant who has **no
  foundational identifier**. They cannot be enrolled, so this records that they came: a
  refusal with reason `NO_FOUNDATIONAL_IDENTITY`, returning `{ status: "referred", reference,
  appealPath, enrolmentPath?, evidenceRetainedUntil? }`. No person record is created. The
  residence evidence they brought is kept against the reference alone, with nothing that names
  them, for `residency.referral.retainEvidenceDays` (default 180; `0` keeps none);
  `residency.referral.enrolmentPath` says where the identifier is obtained. When the person
  returns, send `referralReference` on `POST /residency/issue`: the kept evidence is counted
  under the same policy as any other, and the referral is completed. One referral completes
  one enrolment. Referrals and completions are counted by unit on `GET /admin/statistics`.
  **Requires an operator** (`registrar`). [ADR-0016](adr/0016-applicants-without-a-foundational-identifier.md).
- `GET /residency/{residentId}/credential` — the credential's lifecycle status: why it was
  revoked or suspended, by whom, when, and how the holder appeals.
- `POST /residency/{residentId}/credential/transition` `{ status, reason, appealPath,
  supersededBy }` — suspend, reinstate, revoke or replace a credential. A revocation missing a
  reason, authority or appeal path is **refused**, not recorded blank. **Requires an
  operator** (`revoker`).
- `POST /residency/{residentId}/credential/deliveries` — record that a credential was handed
  over, collected, dispatched or failed to arrive. One event per attempt, appended and never
  edited; `failed` requires a `failureReason`. Where the jurisdiction sets
  `credential.activateOn: first_delivery`, the first `delivered` or `collected` event activates
  the credential. Operator action (`registrar`).
- `GET /residency/{residentId}/credential/deliveries` — every delivery event recorded for a
  resident. Operator action (`support`).
- `POST /residency/{residentId}/reconcile` — re-check a resident against the foundational
  source and record the outcome (`confirmed`, `already-confirmed`, `unconfirmed`, `mismatch`,
  `unknown`). Operator action (`registrar`).
- `POST /residency/provisional/sweep` — expire provisional registrations that were never
  completed. Dry run by default; the report lists what is due. Operator action (`admin`).
- `POST /residency/{residentId}/erase` and `POST /residency/retention/sweep` — erasure on
  request and by retention period; see `PRIVACY.md`. Operator action (`admin`).

## Identity links

Which external identifiers belong to which person, with a history. Only tokenized references
are stored. Enrolment resolves through the links, so a corrected mapping is what the register
acts on. See [ADR-0014](adr/0014-identity-links-are-a-record-not-a-column.md).

- `GET /residency/{residentId}/identity-links` — the person's links, current and closed, their
  events, and whether an open dispute restricts them (`registrar`).
- `POST /residency/{residentId}/identity-links` `{ identifierType, identifier, evidenceRefs }` —
  LINK. The identifier is tokenized on arrival and never stored. Refused without evidence, or
  when somebody else currently holds it (`registrar`).
- `GET /residency/identity-links/{linkId}` — one link and everything that happened to it.
- `POST /residency/identity-links/{linkId}/dispute` `{ reason }` — DISPUTE. Issuance and wallet
  delivery are refused for the person until it is resolved, unlinked or relinked (`registrar`).
- `POST /residency/identity-links/{linkId}/dispute/resolve` `{ resolution }` — the link was
  right; use resumes (`registrar`).
- `POST /residency/{residentId}/identity-links/{linkId}/unlink` `{ reason }` — UNLINK, keeping
  the history. For the foundational identifier the relationship is SUSPENDED first
  and the record stops matching the identifier (`revoker`).
- `POST /residency/identity-links/{linkId}/relink` `{ residentId, reason, evidenceRefs }` —
  RELINK to the right person after adjudication (`revoker`).
- `POST /residency/{residentId}/merge` `{ duplicateResidentId, reason }` — MERGE the duplicate
  into this resident: its identifiers move here, its relationship is ENDED naming this
  resident, its credential is REPLACED by this one's (`admin`).
- `GET /residency/merges/{mergeId}` — a merge and whether it has been split.
- `POST /residency/merges/{mergeId}/split` `{ reason }` — SPLIT: restore the identifiers to the
  duplicate. Its ended relationship stays ended; the person re-enrols (`admin`).

## Federation: arrival notices

What one jurisdiction tells another when a person it registered presents the other's
credential and is registered there, and what the receiving jurisdiction's declared rule does
about it ([ADR-0018](adr/0018-arrival-notices-under-a-declared-exclusivity-rule.md)). A notice names the credential and a hash of it as presented, and
nothing about the person. The rule is per peer, in the federation trust list: `none`, `record`,
`suspend` or `end`, with a grace period in days.

- `POST /federation/arrival-notices` `{ notice }` — a peer delivers a signed notice. Public;
  the signature is the credential. Accepted only from a peer in the trust list, signed by a key
  the list holds, addressed to this deployment, within validity and never seen before (`401`
  otherwise, `409` for a replay, `400` for a notice carrying anything about the person).
  Returns the rule applied and what it did: `noted`, `unmatched`, `open`, `pending` (with
  `effectiveAt`) or `applied` (with `appliedTransition`).
- `POST /federation/arrival-notices/outbound` `{ countryCode, credential, presentedAt?,
  registeredAt? }` — a person presented a peer's credential here and was registered here: tell
  the peer. The credential is verified through the trust list first; a credential this
  deployment issued, or one it would not accept, gets no notice. Returns the stored notice
  with its delivery status (`sent` or `failed`; a failed one is retried by the sweep).
  `registrar`.
- `GET /federation/arrival-notices?direction=&status=&residentId=&countryCode=&limit=&offset=`
  — notices in either direction, oldest first. `registrar`.
- `GET /federation/arrival-notices/{id}` — one notice, as stored, including the signed
  notice itself. `registrar`.
- `POST /federation/arrival-notices/{id}/resolve` `{ resolution, reason }` — a person
  decides: `upheld` applies a pending rule now; `reversed` cancels a pending one or
  reinstates a suspended relationship. An ended relationship is not reversible from here
  (`CANNOT_REVERSE_ENDED`): ENDED is terminal and the person re-enrols. `revoker`.
- `POST /federation/arrival-notices/sweep` — apply inbound notices whose grace period has
  run and retry failed outbound ones. Also runs on a timer (`ARRIVAL_NOTICE_SWEEP_SECONDS`)
  where peers are configured. `registrar`.

## Assurance

- `GET /assurance/profiles` — the assurance profiles this deployment recognises
  ([ADR-0008](adr/0008-assurance-registry-maps-existing-vocabularies.md)).
- `GET /assurance/mappings` — how each foundational source's assurance values map onto them.
- `GET /assurance/resolve/{value}` — resolve one source value to a profile.
- `GET /residency/{residentId}/assurance` — a resident's assurance, as a profile.

## Consent

- `GET /consent/resident/{residentId}` — list a resident's consents, including replaced
  versions and the chain between them.
- `POST /consent/grant` — grant consent and receive a signed receipt (also happens
  automatically during the SSO consent step).
- `POST /consent/{id}/revoke` — withdraw a consent.

A grant must carry the accountability fields
[ADR-0009](adr/0009-legal-basis-registry-closed-vocabulary.md) requires, and is **refused** rather than recorded
blank without them: `dataCategories` (the classes of personal data released, distinct from the
OIDC `scopes` carrying them), `evidenceMethod` and `evidenceReference` (where the agreement
itself is retained — an interaction id, a form, a transaction), and optionally
`legalBasisReference`. The controller and processor come from `dataProtection` in the
jurisdiction config; the controller falls back to `credential.issuerName`.

Re-granting with different scopes or categories **replaces** the previous consent rather than
running alongside it: the new record is `version + 1` with `supersedesId` set, and the old one
becomes `replaced` with `supersededById`. Exactly one consent per relying party is ever live.

The signed receipt carries the controller, processor, data categories, legal basis and
evidence, so the resident's own copy names who is accountable without them having to ask.

## Legal Basis Registry

Every `legalBasisReference` resolves through this registry, which is a **closed vocabulary** —
an unregistered reference is refused, never stored as free text. Bases are declared per
jurisdiction in `dataProtection.legalBases`; `orcs:legal-basis:consent` is registered by the
platform and must not be redeclared.

- `GET /consent/legal-bases` — every registered basis.
- `GET /consent/legal-bases/{id}` — one basis, **whatever its state**, plus an `inForce` flag.
  A consent citing a since-repealed instrument stays followable; deactivating a basis must not
  blank the history that cites it.
- `POST /consent/legal-bases/{id}/deactivate` — withdraw a basis. Requires a `reason` and is
  refused without one; the authority recorded is the authenticated operator, never a body
  value. There is no reactivation: a basis relied on again
  is a new entry with its own version, so the gap during which processing was unauthorised
  stays visible. **Requires an operator** (`admin`).

Withdrawing a basis stops every consent citing it. Consent expiry or withdrawal stops
processing **unless another valid legal basis applies** — a statutory basis survives the
resident's consent lapsing, which is why the two are recorded separately.

## Operator identity

- `POST /operator/login` — local sign-in (password + TOTP) for a short-lived session
  token. Only when `operatorAuth.mode: local`.
- `GET /operator/me` — the calling operator's identity and roles.
- `GET|POST /operator/operators` — list and create operators (`admin`).
- `POST /operator/operators/:id/disable` — disable an account (`admin`).
- `GET|POST /operator/keys` — list and mint per-operator API keys.
- `POST /operator/keys/rotate` — mint a replacement and retire the old key after an
  overlap window, so callers cut over one at a time.
- `POST /operator/keys/revoke` — kill a key immediately.

## Audit and admin (operator-authenticated)

- `GET /audit` — read the audit log (newest first).
- `GET /audit/verify` — confirm the hash chain is intact.
- `GET /admin/residents` — list registry entries.
- `GET /admin/stats` — counts by country.
- `GET /admin/compliance/ropa` — the record of processing activities, generated from the live
  configuration as a skeleton with every unknown listed (`admin`).
- `GET /admin/compliance/dpia` — the facts an impact assessment starts from, and which
  triggers apply (`admin`).
- `GET|POST /admin/compliance/breaches` — read the breach register, and enter a breach in it.
  Append-only; the notification deadline is computed from `detectedAt` and returned (`admin`).

## Non-PII data extraction

Aggregate residency statistics, in non-proprietary formats, for deployers publishing open
data. This is the extraction mechanism DPG Standard indicator 6 asks for; the resident-level
endpoints above are personal data and are not it.

- `GET /admin/statistics` — counts by country, subnational unit, provider, assurance level,
  and provisional status, as JSON.
- `GET /admin/statistics.csv` — the same report as RFC 4180 CSV.

Neither response can contain a name, date of birth, gender, contact detail, `residentId`, or
`subjectRef`: the aggregator consumes a projection whose type has no such field on it
(`src/core/statistics/aggregate.ts`).

Cells counting fewer residents than `STATISTICS_SUPPRESSION_THRESHOLD` (default 5) are
withheld, since a ward with one resident in it is re-identifiable by anyone who knows the
neighbourhood. If exactly one cell would be withheld, the smallest surviving cell is withheld
too — a single gap beside a truthful total is a subtraction away from being no gap at all —
and a grand total below the threshold is withheld for the same reason. Set the threshold to
`0` to disable suppression on deployments that have decided they want raw counts.

This is disclosure control, not a proof. Correlating several releases over time, or starting
with knowledge of most of the population, can still narrow a suppressed cell. Treat a public
release as needing its own disclosure review.

## Offline

- `POST /offline/qr` — render a credential as an SVG QR.
- `POST /offline/ussd` — USSD webhook for feature phones. **Requires
  `USSD_GATEWAY_SECRET`** as `x-ussd-secret`: the handler trusts the caller's word for
  `phoneNumber`, so only the aggregator may call it.

## Enrolment through an external OpenID Provider

For a jurisdiction whose identity source is an OpenID Provider (`upstreamOidc` in the country
config). Both routes answer 503 where no profile is declared.

- `POST /enrolment/upstream/start` — returns the authorization URL to send the applicant to,
  and the `state` that identifies the request. Operator action (`registrar`).
- `GET /enrolment/upstream/callback` — the redirect target registered with the provider.
  Unauthenticated, because the applicant's browser arrives here; `state` is required and
  single-use.

## Self-enrolment

A person enrolling themselves, with no operator. **Off unless the jurisdiction declares
`enrolment.selfService.enabled`**; where it is off, both routes answer 404, exactly as for a
country the deployment does not serve. Neither route takes a credential.

- `POST /enrolment/self/start` — `{ countryCode, subnationalUnit, identifiers }`, where
  `identifiers` holds the jurisdiction's required identifier inputs and nothing else. Asks the
  identity source to challenge the owner and returns `{ reference, expiresAt, challenge }`.
  `challenge` is `{ "type": "otp" }`, which does not say where the code went, or
  `{ "type": "redirect", "authorizationUrl" }` for a source the applicant signs in at.
- `POST /enrolment/self/complete` — `{ countryCode, reference, identifiers }` with the proof
  added to `identifiers` (`otp`, or `code` after a redirect), and optionally `holderId`,
  `residenceSince`, `intentToReside`, `address`, `phone` and, where the jurisdiction requires
  a face match, `faceCapture`. Always answers 200 with a `status`:

  | `status` | Meaning |
  | --- | --- |
  | `issued` | Enrolled. Carries `residentId` and the `credential` (VC-JWT). |
  | `exists` | The applicant proved ownership and is already enrolled. Carries `residentId`. |
  | `refused` | Ownership was proved and the jurisdiction's policy refused. Carries `reason`, a `reference` to contest it with, `appealPath` and `humanReview`. `SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE` means the residence policy needs evidence only a desk can give. `SELF_SERVICE_FACE_MATCH_UNAVAILABLE` means a required face match was not passed, and the answer also carries `desk`, where an officer will see the applicant. |
  | `not_verified` | Anything that failed before ownership was proved. No reason is given, deliberately. |

What to build against:

- **A reference is single-use and is spent by any attempt.** A wrong code means starting
  again, and starts are capped per identifier per day
  (`enrolment.selfService.attemptsPerIdentifierPerDay`, default 3): the fourth is a 429 with
  `IDENTIFIER_ATTEMPTS_EXCEEDED`.
- **`start` answers the same whether or not the source holds the identifier.** A reference
  is not confirmation that a code was sent.
- **A body carrying `binding`, `residenceEvidence`, `proofOfResidence`, `residenceMode`,
  `decidedBy` or `offline` is a 400.** Those belong to the operator route. An applicant
  supplies claims; evidence is what the deployment obtains from the identity source.
- Both routes are limited per client address, separately from the global limit:
  `SELF_ENROLMENT_RATE_LIMIT_PER_MINUTE` (default 10).
- **A face match is a step-up, never a substitute** (`enrolment.selfService.faceMatch:
  required`, off by default). `faceCapture` is a live capture of the applicant's face, at
  most 90,000 characters, so reduce the image first. It is put to the jurisdiction's
  biometric authority (`biometric`) only after the identity source has authenticated the
  owner, against the portrait on the identity record, keyed on the identifier the applicant
  typed. The applicant needs both: a right code with no capture, a capture that does not
  match, or a match the authority does not say it checked for liveness is `refused` with
  `SELF_SERVICE_FACE_MATCH_UNAVAILABLE`. There is no field for a client to assert a match or
  liveness, and one sent anyway is a 400. The capture is never stored, logged or audited;
  the record keeps the authority's name beside the binding. Requires
  `biometric.request.identity` and `biometric.request.livenessFlag` for an HTTP authority,
  and `enrolment.deskPath`. Not built for a source the applicant signs in at.

- **For a sign-in source, the page the provider redirects to finishes the job.** `start`
  returns the `authorizationUrl` to send the applicant to. The provider redirects back to the
  deployment's configured `upstreamOidc.redirectUri` with a `code`; that page posts
  `{ reference, identifiers: { code } }` to `complete`, using the reference it kept from
  `start`. It must be a page of the enrolment front end, not
  `GET /enrolment/upstream/callback`, which consumes the sign-in for the operator flow. The
  applicant types no identifier: the provider releases it for the person it authenticated.

With the SDK: `client.startSelfEnrolment(body)` and `client.completeSelfEnrolment(body)`.

## Residence evidence added after enrolment

**Off unless the jurisdiction declares `enrolment.addEvidence.enabled`**; where it is off the
route answers 404 ([ADR-0021](adr/0021-a-resident-applies-an-officer-decides.md), section 6).

- `POST /residency/{residentId}/residence-evidence` `{ residenceEvidence, residenceSince?,
  holderId? }` — an officer attests more about where an enrolled resident lives. The evidence
  is evaluated under the jurisdiction's residence policy **together with what the record
  already holds**, exactly as at enrolment: ceilings, recency and unit match apply, and
  evidence of a method only an outside authority can give is discarded.

  | `status` | Meaning |
  | --- | --- |
  | `upgraded` | The level rose. Carries `from`, `to`, `method`, `credentialJwt` and `credentialStatus`. The credential it replaces is `REPLACED`, points to its successor, and no longer verifies; every copy of it in a wallet is dead with it, so the resident collects the new one. The relationship records the officer as the decider. |
  | `unchanged` | The level did not rise. Carries `level`, `evaluated` (what the evidence reached today) and the policy's `reason` where it gave one. Nothing was written, no credential was issued, and no refusal is recorded. |

  It adds evidence of residence and decides nothing else. The request has no identifier,
  binding, unit, address or residence mode, and one that carries any is a 400. A level is
  never lowered: evidence already on the record is re-read under today's recency rule, and
  the comparison is against the level the record states. Refused with a 400 naming the
  reason for a residency that is not ACTIVE (`RELATIONSHIP_NOT_ACTIVE`), a credential that
  is suspended or revoked (`CREDENTIAL_SUSPENDED`, `CREDENTIAL_REVOKED`), a disputed identity
  link (`IDENTITY_LINK_DISPUTED`) and a request with no usable evidence
  (`NO_RESIDENCE_EVIDENCE`). Two officers at once: one replacement stands and the other is
  a 409 `CREDENTIAL_CHANGED_CONCURRENTLY`. No address authority is asked on this route.
  **Requires an operator** (`registrar`).
- `GET /residency/{residentId}/credential` lists what was replaced under `previous`: each
  credential's status, when, why, and `supersededBy`.

## Enrolment applications

A resident applies; an officer decides. **Off unless the jurisdiction declares
`enrolment.applications.enabled`**; where it is off, every route below answers 404. The
shipped Nigeria profile enables it.

The applicant enters what they would otherwise have told an operator at a desk, and is given
a reference. An officer holding the `registrar` role then meets them, at a desk or in the
ward, finds the application by that reference, and enrols them exactly as at a desk. The
identity source is not asked anything until the officer approves.

**The applicant's routes take no credential:**

- `POST /enrolment/applications` — `{ countryCode, subnationalUnit, identifiers }`, and
  optionally `residenceSince`, `intentToReside`, `residenceMode`, `address` and `phone`.
  Answers 201 with `{ reference, status: "SUBMITTED", expiresAt }`. The reference
  (`APP-XXXX-XXXX-XXXX-XXXX-XXXX`) is returned once; case and dashes are not significant.
- `POST /enrolment/applications/status` — `{ countryCode, reference }`. Answers
  `{ status, updatedAt }` and nothing else. A reference that was never issued is answered as
  an expired application is.
- `POST /enrolment/applications/withdraw` — `{ countryCode, reference }`.

**The officer's routes need the `registrar` role:**

- `GET /enrolment/applications?countryCode=&status=&subnationalUnit=&limit=&offset=` — the
  queue, oldest first.
- `POST /enrolment/applications/find` — `{ countryCode, reference }`: the application of the
  person in front of the officer.
- `GET /enrolment/applications/{id}`
- `POST /enrolment/applications/{id}/review` — moves it to `UNDER_REVIEW`.
- `POST /enrolment/applications/{id}/request-evidence` — `{ note }`; moves it to
  `EVIDENCE_PENDING` and tells the applicant, where they left a number this deployment holds.
- `POST /enrolment/applications/{id}/approve` — the officer's part of a desk enrolment:
  `{ identifiers, binding, residenceEvidence }` and optionally `challengeRef`,
  `proofOfResidence`, `holderId`, `offline`. The claims come from the application.
- `POST /enrolment/applications/{id}/reject` — `{ reason }`, an `UPPER_SNAKE` code.

What to build against:

- **States:** `SUBMITTED → UNDER_REVIEW → APPROVED | REJECTED`, with `EVIDENCE_PENDING`
  between, and `WITHDRAWN` or `EXPIRED` from any open state. A decided application cannot be
  decided again.
- **The identifier is presented twice.** The application holds only a keyed hash of it. At
  approval the applicant presents it again, and an identifier that is not the one the
  application was made for is a 409 `IDENTIFIER_DOES_NOT_MATCH_APPLICATION`.
- **Approval answers 200 with a `status`:** `approved` (with `residentId` and
  `credentialJwt`), `already_enrolled`, `rejected` (the policy refused: carries `reason`,
  the refusal `reference` and `appealPath`), or `challenge` where the identity source needs
  another factor first.
- **Only one approval of an application runs at a time.** A second, while the first is in
  progress or after it, is a 409 and changes nothing.
- **A submission carrying `binding`, `residenceEvidence`, `proofOfResidence` or `decidedBy`
  is a 400.** Those are the officer's, on the approval route.
- **What an officer is shown** holds the applicant's claims and no identifier, no reference
  and no contact number, only whether one was left.
- The applicant routes are limited per client address, `APPLICATION_RATE_LIMIT_PER_MINUTE`
  (default 10), and submissions per identifier per day
  (`enrolment.applications.attemptsPerIdentifierPerDay`, default 3).

With the SDK: `submitApplication`, `applicationStatus`, `withdrawApplication`,
`applications`, `findApplication`, `application`, `reviewApplication`,
`requestApplicationEvidence`, `approveApplication`, `rejectApplication`.

## Wallet issuance: OpenID4VCI

An enrolment desk creates an offer; the resident's wallet redeems it. Only the offer needs an
operator. The other three are wallet-facing and unauthenticated.

- `POST /openid4vci/offer` — create a Credential Offer for an enrolled resident. Returns an
  `openid-credential-offer://` link to render as a QR and a transaction code to read out.
  Operator action (`registrar`).
- `POST /openid4vci/token` — exchange the pre-authorized code and the transaction code for an
  access token. The code is single-use and wrong transaction codes are counted.
- `POST /openid4vci/nonce` — a fresh, single-use `c_nonce` for the wallet to sign over.
- `POST /openid4vci/credential` — issue the credential, bound to the key the wallet proves
  possession of. A key proof is required; an unbound credential is never issued.

## Resident self-service: the access log

A resident reads who has looked at their record. No operator is involved; the resident proves
themselves with one of the factors the jurisdiction accepts
(`selfService.accessLogFactors`), and a factor that is switched off answers 403.

- `GET /me/access-log/factors` — which factors this deployment accepts: `presentation`,
  `ussd`, `otp`.
- `POST /me/access-log/presentation/start` — begin by presenting the residency credential.
  Returns an OpenID4VP request URI and a QR of it for the resident's wallet.
- `GET /me/access-log/presentation` — reports `status` until the wallet has presented, then
  the entries.
- `POST /me/access-log/start` — send a one-time code to the contact the register holds.
  Answers `{ sent: true }` whether or not the residency id exists.
- `POST /me/access-log` — the entries, given the code: every disclosure of the record, oldest
  first, with staff reduced to a kind and relying parties named by client identifier. Reading
  it is itself recorded.

## Presentation: OpenID4VP

A relying party asks a wallet to present the residency credential. Creating and reading a
request needs the `support` role; the wallet-facing routes are unauthenticated.

- `POST /openid4vp/request` — create a presentation request. Returns the `request_uri` a
  wallet fetches and the `id` to poll.
- `GET /openid4vp/request/{id}` — the signed Request Object
  (`application/oauth-authz-req+jwt`) the wallet fetches.
- `POST /openid4vp/response/{id}` — the wallet's `direct_post` response, form-encoded or JSON.
  Always answers `accepted`; the verification outcome is read from the result.
- `GET /openid4vp/result/{id}` — the outcome and the claims the wallet presented.

## W3C VC-API

The standard issuer and verifier interfaces, used by the W3C conformance suites. Requires the
`registrar` role.

- `POST /credentials/issue` — issue a Data Integrity credential.
- `POST /credentials/verify` — verify a credential (JWT or Data Integrity).
- `POST /presentations/verify` — verify a presentation.

## Trust and discovery

- `GET /.well-known/did.json` — the issuer's `did:web` document.
- `GET /.well-known/did/{countryCode}.json` — the document for one country's issuer key.
- `GET /.well-known/status/{file}` — a signed Bitstring Status List credential (revocation, or
  `-suspension`), for offline revocation checks.
- `GET /.well-known/openid-credential-issuer`, `GET /.well-known/oauth-authorization-server` —
  OpenID4VCI issuer and authorization-server metadata.
- `GET /contexts/residency/v1` — the residency JSON-LD context, published so an external
  verifier can dereference it.
- `GET /openapi.yaml`, `GET /docs` — this API's OpenAPI 3.1 spec and Swagger UI.

## SSO

- OIDC discovery: `GET /oidc/.well-known/openid-configuration`. The provider under `/oidc`
  serves the routes that document names (`auth`, `token`, `me`, `jwks`, revocation,
  introspection, `session/end`, PAR).
- Interaction (login/consent) pages under `/interaction/{uid}/*`: the credential-presentation,
  one-time-code and WebAuthn factors, then `confirm` and `abort`. Browser-driven; the provider
  redirects here when `/oidc/auth` needs a prompt.
- **A service may send an unenrolled person in** where the jurisdiction lists it under
  `enrolment.selfService.entryPoints`. Nothing changes for the service: it makes its ordinary
  authorization request, which names no person and carries no identifier, unit or residence
  claim. Its sign-in page then also offers enrolment
  (`POST /interaction/{uid}/enrol/start`, `POST /interaction/{uid}/enrol/complete`), which
  takes the applicant's own claims, runs the same self-enrolment as above, and on success
  signs them in and returns them to the redirect URI of that request. A service not listed
  gets 404 from both routes and a page with no enrolment on it. Built for a source that
  challenges with a one-time code, and for a jurisdiction that anchors residency on units;
  the page does not collect an address, a holder key or a contact number.
- **A service may be given a bar**: `oidc.relyingParties[].minimumResidenceLevel` (`RAL0` to
  `RAL3`; absent, no bar). A resident below it is still signed in. That service's sector
  scope is withheld from the tokens and from the consent record, every other requested scope
  is granted, and the consent page says what is withheld, what the service requires, what the
  record shows, and where the level is raised (`enrolment.deskPath`). A service with a
  minimum is the only kind that receives the `residence_level` and `residence_method` claims.
  A resident who later reaches the level is asked to consent again and is granted the scope;
  one who falls below it loses it at the next sign-in. A refresh token issued before a
  change keeps its scope until it expires or the consent is withdrawn.
- WebAuthn enrolment for residents: `POST /webauthn/register/start`, `POST /webauthn/register/finish`.

## Health

Unauthenticated and exempt from the rate limiter; what the orchestrator's probes use.

- `GET /health/live` — the process answers HTTP. Nothing else is asserted.
- `GET /health/ready` — the database answers within two seconds. `503` with
  `{ "status": "unavailable", "checks": { "database": "failed" } }` otherwise. The body names
  the check, never the error.

Every response carries an `x-request-id` header. A well-formed inbound `x-request-id`
(`[A-Za-z0-9._-]{1,64}`, as an ingress sets) is echoed so a request can be followed from the
edge; anything else is replaced with a fresh id. Quote it when reporting a problem — it is
the key into the operations log.

## Rate limiting

`RATE_LIMIT_PER_MINUTE` (default 120) is applied **per caller**, where a caller is the
authenticated operator if the request carries a credential, and otherwise the client address.

Behind a proxy the client address can only be read from `X-Forwarded-For`, which is
client-supplied — so the service believes only as many hops as `TRUSTED_PROXY_HOPS` declares
(default 0, meaning direct exposure). **Left at 0 behind a proxy, every anonymous caller
shares one budget**, because each request presents the proxy's address; the service logs a
warning when it detects this. See ADR-0013.

## Auth model

Endpoints that are public by specification (wallet-facing OpenID4VCI/VP routes,
`.well-known` documents, credential verification) are open. Everything privileged
requires an authenticated **operator**: `/identity`, `/admin`, `/audit`, `/consent`, the VC-API,
credential-offer and presentation-request creation, and both residency issuance and
revocation. `POST /offline/ussd` takes a separate gateway secret.

### How an operator authenticates

Set by `operatorAuth.mode` in the country config:

| Mode | Credential | Notes |
|---|---|---|
| `oidc` | `Authorization: Bearer <IdP access token>` | **Recommended.** Validated against the IdP's JWKS. Staff accounts, MFA and de-provisioning stay in the ministry's directory; this system stores no staff credentials. |
| `local` | `Authorization: Bearer <session token>` from `POST /operator/login` | Accounts in Postgres: scrypt passwords, TOTP, lockout. For deployments with no IdP yet. |
| any | `x-operator-key: ork_...` | Per-operator API key for machine callers. Identified, role-scoped, expiring, rotatable. |
| `sharedKey` | `x-admin-key: <ADMIN_API_KEY>` | **Legacy.** No identity, no roles, no rotation. Warns on every boot. |

### Roles

`@RequireRoles` on each route; `admin` satisfies every check.

| Role | Grants |
|---|---|
| `registrar` | identity verification, residency issuance, credential offers, VC-API issuance |
| `revoker` | residency revocation, relationship and credential status transitions, unlinking and relinking identity links, resolving arrival notices |
| `auditor` | the audit log and its chain verification |
| `support` | registry reads, consent administration, presentation requests |
| `admin` | everything, plus operator and key management |

### Correlation

The OIDC `sub` is **pairwise** by default: each relying party sees a different, stable,
unguessable identifier for the same resident, derived as HMAC(pepper, clientId +
residentId). The `residency` scope — which releases the correlatable `resident_id` — is
no longer granted to every RP automatically; it is opt-in per RP via `scopes` in the
config. Both halves are needed: pairwise subjects alone buy nothing while every service
can still read the same `resident_id`.

In production, also put resident-facing consent routes behind the OIDC login and keep
admin behind edge restrictions (see `deploy/k8s/ingress.yaml`).
