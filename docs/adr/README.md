# Architecture Decision Records

Material deviations and technology choices, one record each. The project requires a record for
every one of them; these are the tracked, citable copies.

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](0001-record-architecture-decisions.md) | Architecture decisions are recorded as numbered Markdown files in this folder, immutable once accepted and superseded rather than edited | Accepted |
| [0002](0002-hexagonal-modular-architecture.md) | Hexagonal, modular architecture: bounded contexts in a framework-agnostic core, with ports and adapters around it | Accepted |
| [0003](0003-orcs-normative-orra-advisory.md) | ORCS is normative, ORRA is advisory — disposition of the v7 consolidated spec | Accepted |
| [0004](0004-one-deployment-one-jurisdiction.md) | One deployment, one jurisdiction: multiplicity lives in the ecosystem, `subjectRef @unique` stays | Accepted |
| [0005](0005-enrolment-capture-layer.md) | Enrolment capture is a bounded, jurisdiction-declared layer; the credential stays minimal. Built: declared local fields, the three portrait modes, a printed ID document whose QR is the credential (SVG or PDF), and a resident id from an outside system | Accepted |
| [0006](0006-additive-migration-resident-facade.md) | Additive migration: `Resident` stays the write-through facade while ORCS entities are extracted | Accepted |
| [0007](0007-residency-status-is-lifecycle.md) | Residency status is lifecycle, not multiplicity: a record carries `status` and validity, records type and purpose, and never reads either. Permanent until ended | Accepted |
| [0008](0008-assurance-registry-maps-existing-vocabularies.md) | The Assurance Registry is a closed vocabulary; ORCS §8 dimensions derive from the existing `RAL*` and `BindingMethod` rather than replacing them | Accepted |
| [0009](0009-legal-basis-registry-closed-vocabulary.md) | The Legal Basis Registry is a closed vocabulary; a consent that cannot name its controller, categories, evidence and basis is refused rather than written blank | Accepted |
| [0010](0010-authentication-refs-are-not-residency-identities.md) | An upstream authentication reference is not a residency identity: `subjectRef` is always the foundational provider's, and a pairwise OP subject cannot substitute | Accepted |
| [0011](0011-residency-anchor-is-a-jurisdiction-choice.md) | What residency is anchored to — an administrative unit or an address — is a jurisdiction's declaration, not a global assumption | Accepted |
| [0012](0012-subject-references-key-on-the-identifier.md) | A subject reference keys on the identifier type, not the provider code, so two routes to the same national identifier reconcile | Accepted |
| [0013](0013-rate-limiting-identifies-the-caller.md) | Rate limiting keys on the client address, read from a declared number of trusted proxy hops and never from anything the caller controls; a proxy it was not told about is reported rather than absorbed. Per-operator budgets after authentication are deferred | Accepted |
| [0014](0014-identity-links-are-a-record-not-a-column.md) | Which identifiers belong to which person is an append-only registry beside the record (LINK, DISPUTE, UNLINK, RELINK, MERGE, SPLIT), consulted by enrolment before `subjectRef`; a disputed link refuses issuance; unlinking the foundational identifier suspends first (ORCS §7); split restores identifiers, not relationships | Accepted |
| [0015](0015-indigeneity-is-not-residency.md) | Indigeneity is not residency: the register holds no origin field in any form, a foundational origin never proves residence, and the credential states residence and nothing about belonging. Asserted by project criterion 14 | Accepted |
| [0016](0016-applicants-without-a-foundational-identifier.md) | Applicants without a foundational identifier: a counted referral that keeps the applicant's evidence for a bounded period and completes the enrolment when they return (built); a jurisdiction-declared attested path for named classes later (not built); rejects an attested-only credential by default | Accepted |
| [0017](0017-the-specification-is-a-working-document.md) | The specification is a working document, not a published standard: the suite that asserts its criteria is the project's acceptance suite (`npm run acceptance`), public material cites decision records rather than its sections, and "conformance" is reserved for standards other people wrote | Accepted |
| [0018](0018-arrival-notices-under-a-declared-exclusivity-rule.md) | Arrival notices under a declared exclusivity rule: the jurisdiction that registers a mover tells the one that issued the presented credential, with a signed notice naming the credential and nothing about the person; the receiving deployment's per-peer rule (`none`, `record`, `suspend`, `end`, with a grace period) decides locally; no register writes to another. Criterion 2 PASS | Accepted |
| [0019](0019-self-enrolment-is-a-channel-that-contributes-no-evidence.md) | Self-enrolment is a declared channel that contributes no evidence of its own: proposes an off-by-default route whose request has no binding or residence-evidence field, decided under the jurisdiction's existing policy from what the server obtained from the identity source; refers to a desk where the policy needs a person; a face match with liveness is a step-up the jurisdiction may require; services may be listed as entry points and are given a per-service minimum residence level, and never enrol; a declared address authority may establish residence after ownership is proved, and never identity; built after ADR-0021, with NINAuth as Nigeria's remote route once partner access exists; rejects opening the operator route. Sections 1 to 9 are built; not built for a source the applicant signs in at: the face match and the entry points | Accepted |
| [0020](0020-audit-hashes-do-not-depend-on-key-order.md) | An audit event's hash does not depend on the order a store returns its keys in: new events hash metadata with sorted keys; existing events are verified by searching their key orderings and no stored hash is rewritten; what the search cannot reach is reported, not passed. The chain is verified on PostgreSQL in CI | Accepted |
| [0021](0021-a-resident-applies-an-officer-decides.md) | A resident applies; an officer decides: proposes an off-by-default application record holding the ORCS §6.2 pre-active states and the applicant's claims, with the identifier kept only as a keyed hash and the identity source not asked until an officer is present; approval runs the existing enrolment path with the officer as decider; an officer may also add residence evidence to somebody already enrolled, replacing their credential, where the jurisdiction enables it. All six sections are built | Accepted |
| [0022](0022-address-verification-is-a-port-on-every-channel.md) | Address verification is a port to an outside authority, on every channel: an authority is declared once per jurisdiction and attests one kind of answer, which becomes the residence method of that name (`address_register_match`, `observed_presence`, `geospatial_match`); it is asked only after ownership is established, its failure is never a match, a location capture is kept nowhere, and corroboration between methods is a declared rule that is off by default | Accepted |
| [0023](0023-the-core-names-no-jurisdiction-and-no-identity-scheme.md) | The core names no jurisdiction and no identity scheme: the NIN, Aadhaar and MOSIP adapters move outside `src/core` and are installed as modules that carry their own provider code, owner-authentication statement and assurance mapping; every provider code keeps its meaning; criterion 9 fails on a named adapter or a named country or scheme in core code | Accepted |
| [0024](0024-the-core-names-no-vendor.md) | The core names no vendor: the request presets for three SMS aggregators become installable presets outside `src/core`, checked against what is installed when a configuration loads, and the two cloud key signers move beside them; the PKCS#11 signer stays; a test reads the core's syntax tree and fails if a vendor is named | Accepted |
| [0025](0025-an-address-check-may-take-days.md) | An address check may take days, and a visit is its own kind of answer: an authority may declare how a check is begun and how it says "not yet"; a pending answer is neither a match nor a refusal and none is recorded; an application keeps the references and waits in `EVIDENCE_PENDING`; `agent_visit` joins the authority-only methods | Accepted |

## Pending

Recorded here so the queue survives independently of any working note:

| Decision | Blocking |
| --- | --- |
| Jurisdiction as a registry versus the current YAML configuration model | Phase 1 |
| Event architecture kept separate from the audit hash chain | Phase 4 |

## Conventions

- Filename `NNNN-kebab-title.md`; heading `# N. Title`.
- Metadata as a bullet list: `Status`, `Date`, and `Relates to` when it builds on another.
- `Status` is `Proposed` until the change it describes lands, then `Accepted`. A reversal is a
  new superseding ADR, never an edit to the original — see 0004 reversing the centralised model.
- Every ADR states **how it is verified**, so the decision is checkable rather than asserted.
