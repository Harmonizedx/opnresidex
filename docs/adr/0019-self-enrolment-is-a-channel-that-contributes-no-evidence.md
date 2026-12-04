# 19. Self-enrolment is a declared channel that contributes no evidence of its own

- Status: Proposed — a decision for the maintainers; no code implements it. The code today does
  what section "What the code does today" says
- Date: 2026-11-30
- Relates to: [0004](0004-one-deployment-one-jurisdiction.md), [0005](0005-enrolment-capture-layer.md), [0010](0010-authentication-refs-are-not-residency-identities.md), [0013](0013-rate-limiting-identifies-the-caller.md), [0016](0016-applicants-without-a-foundational-identifier.md)

## Context

A person who lives in a jurisdiction cannot enrol themselves. `POST /residency/issue` requires
an authenticated operator holding the `registrar` role, and so do the two steps that precede
it, `POST /identity/challenge` and `POST /enrolment/upstream/start`. Every residency on a
register was created by a request a member of staff made.

That is a reasonable default and an expensive one. It ties enrolment capacity to desk
capacity, and it excludes people who cannot reach a desk in office hours: shift workers, people
with limited mobility, people in a unit whose desk is a day's travel away. A jurisdiction whose
identity source can already prove the owner is present — an OTP to the registered device, an
eID sign-in — is being asked to staff a counter for a check the source has performed.

The desk exists for three reasons, and a self-service channel has to answer each of them
rather than route around them:

1. **Ownership.** A lookup proves an identity record is genuine, not that the applicant owns
   it. Anyone who knows the number passes a lookup. The desk is where somebody compares the
   person to the record.
2. **Residence.** The claim being issued is that the person lives here. A person attesting
   their own residence is not evidence of it.
3. **Accountability.** The audit entry names the operator who vouched.

### What the specifications say

ORCS-001 does not restrict who may submit an enrolment. It contains no requirement that an
operator be present. What it requires of every relationship is unchanged by the channel:

- ORCS §2, *Identity is consumed*: bind to a trusted external identity source.
- ORCS §4.3: the relationship records issuer and **decision provenance**.
- ORCS §4.5: evidence identifies its **source and verification method**.
- ORCS §8: every assurance value resolves to a governed registry record.
- ORCS §14: every access records actor and outcome.

ORRA-001 anticipates the channel without prescribing it. ORRA §4.1 describes residency
determination as "application submitted → identity binding verified → … → **automated or
human decision**". ORRA §2 lists a resident portal among the components, and ORRA §13's
resident-registration journey names no operator.

So self-enrolment is neither required nor forbidden. It is not a deviation from either
document, and it needs no specification change. One limit follows from the code rather than
the text: ORCS §6.2 defines pre-active states (`DRAFT`, `SUBMITTED`, `EVIDENCE_PENDING`,
`UNDER_REVIEW`), and `src/core/residency/lifecycle.ts` implements only `ACTIVE`, `SUSPENDED`,
`ENDED`, `REVOKED` and `EXPIRED`. There is nowhere to hold an application that is waiting for
somebody. Whatever is decided here has to decide at once, or wait for those states.

## What the code does today

More of the groundwork exists than the operator guard suggests.

- **Binding is already separated from lookup.** `src/core/proofing/binding.ts` ranks
  `authoritative_authentication` — the owner authenticating at the source — as the strongest
  binding, above an operator's in-person comparison. The MOSIP IDA and OIDC/eSignet adapters
  attest it themselves; the config-driven adapters attest it when the jurisdiction declares
  `foundational.authenticatesApplicant`.
- **A fully automated decision is already a recognised outcome.**
  `src/core/residency/decision-mode.ts` derives `attended` or `automated` from the methods a
  decision actually used, and an automated decision is recorded as decided by
  `automated:<policyVersion>` rather than by a person.
- **The safeguard for automated decisions is already enforced.** A deployment whose accepted
  methods permit a decision with nobody in the loop must declare `residency.humanReview`, or
  the configuration fails to load. Refusals carry a reference and a review path.
- **Residence evidence from the source is already capped.** A residence locality returned by
  the identity source counts as `register_declared_residence`, with a default ceiling of
  `RAL1`, and only when the jurisdiction opts in. Origin is never eligible (ADR-0015).
- **A challenge is not something this deployment remembers.** `POST /identity/challenge`
  returns the source's reference to the caller, who sends it back with the code. Nothing here
  records that a challenge was issued, for which identifier, or that it was used. The
  operator is the continuity between the two calls.
- **Not every adapter that reports an owner-authenticated binding has a source behind it.**
  The MOSIP IDA adapter runs a real one-time-code transaction against the source for the
  identifier supplied, and the OIDC adapter takes the identifier from the provider that just
  authenticated the person. The config-driven adapters report the binding whenever
  `authenticatesApplicant` is declared, whatever reference the caller sent. The Aadhaar
  adapter is illustrative and makes its challenge reference up locally.
- **An upstream sign-in proves presence and not identity.** `POST /enrolment/upstream/start`
  yields a binding, and ADR-0010 is explicit that it does not yield the identity: its subject
  is pairwise and cannot be tied to a national identifier. At a desk the operator ties the
  person who signed in to the identifier being enrolled.
- **A biometric match is already a port to an outside authority.**
  `src/core/proofing/biometric.ts` asks an authoritative matcher for a verdict and holds no
  template. It serves sign-in step-up for people already on the register: a capture is keyed
  on a `residentId`, and the result carries a match verdict and nothing about liveness.
- **A service cannot see how residence was established when a resident signs in.** The
  credential states the residence level and method. The claims released through sign-in do
  not: the `residency` scope carries the foundational assurance level and the provisional
  flag, and nothing about residence.

What stops a resident enrolling themselves is therefore narrow. `IssueResidencyRequest`
accepts a `binding` and `residenceEvidence` from its caller and trusts them, because its
caller is an authenticated operator. The guard is what makes those two fields safe.

## Options

**A. Keep enrolment operator-only.** Nothing changes. The cost is the one in the context: the
register's reach is the desk's reach. This remains the right answer for a jurisdiction whose
identity source cannot authenticate the owner, and it stays the default under every option
below.

**B. Open `POST /residency/issue` to the public when policy permits.** The smallest change,
and the wrong one. The endpoint's own inputs include a binding and residence evidence that
are only meaningful from a trusted caller. Making the same route safe for an anonymous caller
means deciding, field by field and forever, which inputs to ignore depending on who is
asking. A later field added for the desk becomes a hole in the public path by default.

**C. A separate self-service channel that can supply claims and never evidence.** A new route
with its own request shape, which has no field for a binding or for residence evidence.
Everything that counts toward the decision is something the server obtained from an
authority itself. The same `ResidencyService.issue()` decides, under the same policy.

**D. A resident submits an application; a registrar decides it later.** The model most
population registers use, and the only one that lets a resident submit a document for
somebody to assess. It needs the ORCS §6.2 pre-active states, a queue, and a reviewer
workflow — none of which exist.

## Proposed decision

**Adopt C, off by default. Record D as the follow-on that depends on ORCS §6.2.**

### 1. Every part of it is the jurisdiction's policy; every default is off

```yaml
enrolment:
  selfService:
    enabled: false                 # default: no self-service route exists
    faceMatch: none                # none | required   (section 3)
    entryPoints: []                # relying parties that may hand a resident in (section 8)
    attemptsPerIdentifierPerDay: 3

oidc:
  relyingParties:
    - clientId: subsidy
      minimumResidenceLevel: RAL2  # optional; absent means no bar (section 8)
```

Whether residents may enrol themselves, whether a face match is demanded of them, which
services may send people into the channel and what each service requires of a resident are
four separate declarations. None is implied by another, and none is decided by a service or by
this software. A deployment that declares nothing is exactly the deployment that ships today.
`POST /residency/issue` keeps its guard and its request shape. Nothing about the desk path
changes.

### 2. The channel contributes claims, never evidence

The self-service request carries what only the applicant can say: the identifier, the unit
they claim, when they say residence began, whether they intend to reside, a holder key and a
contact number. It has **no** `binding`, `residenceEvidence`, `proofOfResidence` or
`decidedBy` field. That is a property of the type, so "can an applicant assert their own
binding?" is answered by the compiler rather than by review.

What counts toward the decision is only what the server obtained itself:

- **Binding** from the identity source: a challenge this deployment issued for the
  identifier being enrolled and the source confirmed. Where the jurisdiction demands it, also
  the verdict of the authoritative biometric matcher.
- **Residence** from the identity source's own record, as `register_declared_residence`, under
  the ceiling and recency rules the jurisdiction already set.

### 3. Ownership and identity come from one act at the source, which this deployment tracks

The channel refuses unless three things hold.

**The source authenticated the owner of the identifier being enrolled, in the same act that
returned the identity.** A sign-in that proves somebody was present, beside a lookup of an
identifier that somebody typed, proves nothing about whether they are the same person:
anyone can sign in as themselves and type a neighbour's number. So the upstream sign-in of
`POST /enrolment/upstream/start` does not qualify on this channel, and ADR-0010 is the
reason. Only a foundational adapter whose challenge is bound to the identifier qualifies.

**The adapter says so in code, not the jurisdiction in configuration.** For the
config-driven adapters `authenticatesApplicant` is a declaration: set on a source that only
performs a lookup, it labels a lookup as owner proof. At a desk that mistake is partly
covered by the operator looking at the person. Here nothing covers it. Eligibility is
therefore a capability an adapter declares about itself. MOSIP IDA and the OIDC adapter
have it. The generic REST, XML and dataset adapters, the NIN adapter and the illustrative
Aadhaar adapter do not, and a configuration enabling the channel over one of them fails to
load. A config-driven source with a real two-step challenge becomes eligible when an adapter
can describe and verify that step, which is separate work.

**This deployment issued the challenge and saw it used once.** Because nothing remembers a
challenge today, the channel keeps its own pending record: created when the challenge is
issued, bound to the tokenised identifier and the claimed unit, expiring, and consumed by a
single atomic delete. A completion that names no pending record, an expired one, or one for
a different identifier is refused. The reference returned to the applicant is this
deployment's, never the source's.

**A face match is a step-up the jurisdiction may require, never a substitute.** A code sent
to a phone proves control of the phone. A stolen handset or a swapped SIM enrols its owner's
identity, and on this channel nobody is looking. `faceMatch: required` adds a live capture
matched against the portrait the identity source holds, on top of the authentication above.

It is an addition and not an alternative because the two fail differently: the challenge
ties the request to the owner's registered device, the match ties it to the owner's face.
Accepting either alone would let an applicant choose the weaker one.

The conditions, each of which the implementation has to meet before the setting may be
accepted:

- **The verdict comes from the authority.** The capture goes to the configured matcher and
  the result is what the matcher attested. Nothing the applicant's device reports about a
  match or about liveness is read.
- **Liveness is part of the verdict.** A match without presentation-attack detection proves a
  photograph resembles the owner. The matcher's attestation must state that liveness was
  checked, and a verdict that does not say so is a non-match. The port's result has no such
  field today, so it gains one.
- **The match is against the identity record, not a register entry.** The port is keyed on a
  `residentId`, which an applicant does not yet have. Enrolment needs the match keyed on the
  foundational identifier, which is an extension of the port and not a second matcher.
- **The capture is transient.** It is passed to the matcher and discarded, in the sense
  ADR-0005 gives `portrait.mode: transient`. Nothing persists but the binding result.
- **Failing it is a referral, not a dead end.** Face matching fails unevenly across people,
  cameras and lighting, and a person without a camera phone cannot attempt it. A failed or
  impossible match refuses with `SELF_SERVICE_FACE_MATCH_UNAVAILABLE` and refers the
  applicant to a desk, where `attended_comparison` remains open to them.

`fingerprint_match` stays excluded from this channel: there is no unsupervised capture of a
fingerprint on a resident's own device that an authority will attest.

The setting is off by default and is not made mandatory, because many identity sources offer
no portrait match at all, and requiring one would close the channel to every jurisdiction
whose source is one of them.

### 4. No second, weaker credential: the same residence policy applies

The channel does not lower the bar. `evaluateResidence` runs against the jurisdiction's
existing policy. Three outcomes follow:

| Jurisdiction's residence policy | Self-service outcome |
| --- | --- |
| Not required | Issued, residence recorded as `self_declared` (`RAL0`), as a desk enrolment with no evidence is today |
| Required, satisfiable by the source's record (`RAL1`, unit matches) | Issued at the level achieved |
| Required at a level only attended evidence reaches | Refused with `SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE`, a refusal reference, and a referral to a desk |

The credential already states the residence level and method, so a relying party can tell a
`RAL1` register-declared residence from a `RAL2` attested one without a new field.

A person using a reference address or with no fixed abode is referred to a desk: those modes
can only be established by an attestation.

### 5. Start conditions are refused at configuration load

`enrolment.selfService.enabled: true` fails to load unless:

- `residency.applicantBinding.required` is true and accepts `authoritative_authentication`;
- the foundational adapter declares that it authenticates the owner of the identifier at the
  source (section 3) — `authenticatesApplicant` alone is not enough;
- `residency.humanReview` and `credential.appealPath` are declared — every decision on this
  channel is automated, so the safeguard is owed on all of them;
- `residency.allowProvisional` does not apply: the channel never issues provisionally, and an
  `offline` flag from an anonymous caller is ignored;
- with `faceMatch: required`, a biometric authority is configured and it is not the
  development matcher;
- every `entryPoints` entry names a declared relying party.

### 6. An anonymous route is defended as one

- **No oracle before ownership is proved.** Until the challenge is redeemed, the response is
  the same whether the identifier exists at the source, is already enrolled, or is neither.
  `exists` is returned only to somebody who has proved they own the identity.
- **A cap per identifier, not only per address.** Starting an enrolment sends a code to a
  phone the caller may not own. ADR-0013's limiter keys on the client address, which does not
  stop one person's phone being targeted from many addresses. Attempts are counted against
  the tokenised identifier.
- **Pending state is bounded.** `POST /identity/challenge` is operator-guarded today
  precisely because an anonymous caller could drive challenges and authorization requests at
  the jurisdiction's source and accumulate pending state doing it. A deployment that enables
  this channel accepts that exposure for the self-service start, bounded by the rate limit,
  the per-identifier cap and a ceiling on outstanding pending records. This reverses, for
  opted-in deployments only, the position recorded in the code that no residency is created
  by a request no operator made.
- **A refusal is recorded once there is a person to record it for.** A failure before
  ownership is proved is counted and not stored: there is no proven applicant to give a
  reference to, and an anonymous caller must not be able to fill the refusal store. A refusal
  after ownership is proved is written, with its reference and review path, as any other.

### 7. Provenance says what happened

The relationship records `automated:<policyVersion>` as its decider, as any automated
decision does. The audit entry's actor is the applicant, never an operator, and names the
channel. Nothing is attributed to staff who were not present.

Where a face match was required, the recorded binding stays `authoritative_authentication`,
the stronger of the two by the existing ranking, and the match is recorded beside it as a
second attestation with the authority that gave it. A binding holds one method, so the
step-up is an addition to the record and not a new method.

### 8. Services send residents in and set their own bar; they do not enrol

The register exists so that services can be delivered. A resident who meets it for the first
time at a clinic counter or a permits page should not be sent away to find an enrolment desk.
What a service may do is bounded on both sides.

**A service may be an entry point, where the jurisdiction lists it.** A relying party named
in `entryPoints` may send an unenrolled person into the self-service channel and receive them
back signed in. The return address is one of that relying party's registered redirect URIs
and nothing else, so the hand-in cannot be used to send a resident somewhere unregistered. A
service not listed can still be reached by somebody who enrolled on their own; it simply
cannot start the journey.

**A service never supplies the decision or its evidence.** The hand-in carries no
identifier, binding, unit or residence claim on the applicant's behalf. A service that
vouched for a person's residence would be deciding residency, and sector systems are
authoritative for their own records and not for this one (ORCS §2, *Sectoral autonomy*). A
service whose staff hold the `registrar` role enrol people through the operator route, as
operators, with their name on the decision.

**What a service requires of a resident is declared by the jurisdiction, per service.**
`minimumResidenceLevel` on a relying party states the residence level that service needs. A
clinic may need none; a subsidy programme may need an attested residence. This is what lets
a jurisdiction open self-enrolment without lowering the bar for the services where the bar
matters: a self-enrolled resident reaches the first and is told what the second needs.

Two things have to be added for that declaration to mean anything:

- Sign-in releases `residence_level` and `residence_method` to a relying party that declares
  a minimum, and to no other. Claims stay audience-specific and minimal (ORCS §12).
- Where the resident's level is below the service's minimum, sign-in still succeeds and the
  service's sector scope is withheld, with the reason and the place to raise the level shown
  to the resident. Losing or lacking a sufficient relationship does not delete an account or
  lock a person out of appeal (ORRA §5.1).

A service presented with a credential directly needs neither: the credential already states
the level and the method, and the service applies its own rule.

## Why

**The registrar's three jobs are each replaced or declined, not skipped.** Ownership moves to
the identity source, which is the stronger check by the project's own ranking. Residence is
held to the policy the jurisdiction already wrote, and where that policy needs a person, the
channel says so and sends the applicant to one. Accountability moves from a named operator to
a named policy version plus an enforced right to human review.

**A separate request type is the only version of this that stays safe.** Option B's safety
depends on every future change to the desk path remembering the public one.

**Under-claiming is the point.** A jurisdiction that wants every resident attested by a ward
officer keeps exactly that, and self-service becomes a referral with a reason. A register
that issued a weaker credential to make the channel feel useful would be trading its
assurance claim for throughput.

## Consequences if adopted

**Good.** Enrolment reach is no longer bounded by desk hours where the identity source can
authenticate the owner. The desk path, its guard and its semantics are untouched. Every
self-service decision is reproducible from the policy version on it.

**Bad.** The deployment gains an anonymous, state-creating route, and with it an abuse surface
that operator authentication previously removed. The identity source becomes the single
control on ownership: a compromised registered phone enrols its holder's identity.

**Limits that should be stated wherever the channel is described.**

- The shipped Nigeria profile cannot enable it. A NIN match is a lookup, so the adapter is
  not eligible, and that profile requires `RAL2`, which needs a ward attestation. A Nigerian
  state gains this channel only when its identity source offers an owner-authenticating flow
  bound to the NIN and an adapter implements it. Until then, option D is the form of online
  enrolment open to it.

- A self-enrolled resident cannot raise their residence level later. A repeat enrolment
  returns the existing record, and no route adds evidence to one. Until that exists, a
  jurisdiction requiring attended evidence gains a referral from this channel and nothing
  else, and a resident below a service's `minimumResidenceLevel` is told what is needed
  without being given a way to supply it. Per-service minimums make this the follow-on that
  matters most.
- A face match excludes people without a camera phone and fails more often for some people
  than others. A jurisdiction that requires it is choosing to send those applicants to a desk.
- Applicants without a foundational identifier are not served by it (ADR-0016).
- A resident cannot submit a document for assessment. That is option D.

## How this would be verified

- A deployment that does not declare the channel exposes no self-service route, and the
  acceptance baseline is unchanged.
- The self-service request type has no `binding`, `residenceEvidence`, `proofOfResidence` or
  `decidedBy` field, asserted by a type-level test; a request body carrying them is rejected,
  not ignored.
- A configuration enabling the channel over a lookup-only adapter with
  `authenticatesApplicant: true` fails to load.
- A completion naming no pending record, an expired one, one already used, or one issued for
  a different identifier is refused, and a pending record cannot be used twice concurrently.
- An upstream sign-in binding cannot be presented to the channel by any route.
- A failure before ownership is proved writes no refusal record; one after it does.
- Each start condition in section 5, removed one at a time, fails configuration load.
- Before the challenge is redeemed, the responses for an unknown identifier, a known
  unenrolled one and an enrolled one are byte-identical.
- Attempts beyond the per-identifier cap are refused from a different client address.
- A policy requiring `RAL2` refuses with `SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE` and writes a
  refusal record carrying the human-review path.
- An issued record's decider is `automated:<policyVersion>`, and its audit entry names the
  applicant and the channel.
- `POST /residency/issue` without an operator credential is still refused with the channel
  enabled.
- With `faceMatch: required`: a redeemed challenge with no match is refused; a match with no
  redeemed challenge is refused; a matcher verdict that does not attest liveness is treated as
  a non-match; a matcher error refuses and never issues; the capture appears in no store, log
  or audit entry afterwards.
- A hand-in from a relying party not listed in `entryPoints` is refused, and one from a listed
  party returns only to a registered redirect URI.
- A hand-in carrying an identifier, binding or residence claim is rejected.
- A relying party with no `minimumResidenceLevel` receives no residence claim. One that
  declares `RAL2` and is visited by a `RAL1` resident sees a successful sign-in without its
  sector scope.
