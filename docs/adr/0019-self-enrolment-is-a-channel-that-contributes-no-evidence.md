# 19. Self-enrolment is a declared channel that contributes no evidence of its own

- Status: Accepted (2026-12-12) — sections 1 to 9 are built, within the limits "As built"
  states. Section 9 is built by
  [ADR-0022](0022-address-verification-is-a-port-on-every-channel.md), which declares the
  authority at the top level so a desk may use it too. Not built: a face match or a service
  entry point for a source the applicant signs in at; an entry point where residency is
  anchored on addresses; and the NINAuth adapter of section 10, which waits on partner
  access. "What the code does today" describes the code before any of it landed
- Date: 2026-11-30
- Relates to: [0004](0004-one-deployment-one-jurisdiction.md), [0005](0005-enrolment-capture-layer.md), [0008](0008-assurance-registry-maps-existing-vocabularies.md), [0010](0010-authentication-refs-are-not-residency-identities.md), [0011](0011-residency-anchor-is-a-jurisdiction-choice.md), [0013](0013-rate-limiting-identifies-the-caller.md), [0016](0016-applicants-without-a-foundational-identifier.md)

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
- **Matching a location is a name with nothing behind it.** `geospatial_match` is one of the
  residence methods, with a default ceiling of `RAL2`, the same as an officer's attestation.
  Nothing in the code performs one. It can only arrive as evidence an operator supplies.
  `src/core/proofing/address.ts` is explicit that the core does not parse, geocode or
  canonicalise an address, and compares address lines through a deliberately naive
  normalisation.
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

**E. Verify the address in place of authenticating the owner.** Considered because a
one-time code depends on the identity source offering one, and addressing services exist
where it does not. Rejected as a substitute: where a person is says nothing about who they
are. An applicant standing at their own door can type anybody's identifier, and the register
would record that person as living there. Adopted instead as residence evidence, in section 9.

## Proposed decision

**Adopt C, off by default. D is adopted separately, as
[ADR-0021](0021-a-resident-applies-an-officer-decides.md), and is built first: section 10
says why.**

### 1. Every part of it is the jurisdiction's policy; every default is off

```yaml
enrolment:
  selfService:
    enabled: false                 # default: no self-service route exists
    faceMatch: none                # none | required   (section 3)
    entryPoints: []                # relying parties that may hand a resident in (section 8)
    addressVerification:           # section 9
      provider: NONE               # NONE | GENERIC_HTTP
      accepts: []                  # address_register_match, geospatial_match
      locationCeiling: RAL1        # what a location capture may reach on this channel
    attemptsPerIdentifierPerDay: 3

oidc:
  relyingParties:
    - clientId: subsidy
      minimumResidenceLevel: RAL2  # optional; absent means no bar (section 8)
```

Whether residents may enrol themselves, whether a face match is demanded of them, which
services may send people into the channel, what each service requires of a resident and
whether an address authority may be asked about them are five separate declarations. None is implied by another, and none is decided by a service or by
this software. A deployment that declares nothing is exactly the deployment that ships today.
`POST /residency/issue` keeps its guard and its request shape. Nothing about the desk path
changes.

### 2. The channel contributes claims, never evidence

The self-service request carries what only the applicant can say: the identifier, the unit
they claim, the address they claim where the jurisdiction asks for one, when they say
residence began, whether they intend to reside, a holder key and a contact number. It has **no** `binding`, `residenceEvidence`, `proofOfResidence` or
`decidedBy` field. That is a property of the type, so "can an applicant assert their own
binding?" is answered by the compiler rather than by review.

What counts toward the decision is only what the server obtained itself:

- **Binding** from the identity source: a challenge this deployment issued for the
  identifier being enrolled and the source confirmed. Where the jurisdiction demands it, also
  the verdict of the authoritative biometric matcher.
- **Residence** from the identity source's own record, as `register_declared_residence`, under
  the ceiling and recency rules the jurisdiction already set; and, where the jurisdiction
  declares one, from an address authority this deployment asked itself (section 9).

A live face capture and a location capture are neither claims nor evidence. They are samples:
passed to an authority, discarded, and worth nothing until the authority returns a verdict.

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
| Required, satisfiable by an address authority's verdict (section 9) | Issued at the level achieved |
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
- every `entryPoints` entry names a declared relying party;
- with `addressVerification.accepts` non-empty, an address authority is configured, it is
  not a development one, and every method listed is also in
  `residency.residence.acceptedMethods`.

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

### 9. An address authority may establish residence; it never establishes identity

The channel as far as section 8 leaves one of the desk's jobs half done. Ownership moves to
the identity source. Residence rests on whatever locality that source happens to hold, which
is usually self-declared to it, undated and coarse, and is capped at `RAL1` for those
reasons. A jurisdiction whose policy asks for more gets a referral. An address authority is
the way a self-enrolling resident can reach the level an officer's attestation reaches,
without the officer.

**It answers where, never who.** Section 3 is unchanged and is not optional when this is
enabled. An address verdict is requested only after ownership is proved, for the person the
source just authenticated. A verdict with no proven owner is not evidence of anything.

**It is a port to an outside authority, like the biometric matcher.** This deployment sends
the question and reads an attestation. It does not geocode, resolve a plus code, hold a
gazetteer or decide whether two address strings are the same place: `address.ts` declines
those problems on purpose, and a self-service route is the worst place to start pretending
to have solved them.

**What the authority attests decides what the evidence is worth.** Two kinds, deliberately
unequal:

| Verdict | Recorded as | Ceiling on this channel |
| --- | --- | --- |
| The authority holds a link between this person and this address or unit: an address register, a utility or tenancy account in their name, a digital address registered to them, a code posted to the address and returned | `address_register_match` | The jurisdiction's `methodCeiling`, default `RAL2` |
| A location capture falls inside the claimed unit's boundary | `geospatial_match` | The jurisdiction's `locationCeiling`, default `RAL1` |

**What a location is worth here is the jurisdiction's to set, and it starts low.**
`locationCeiling` is a declaration of its own. It defaults to `RAL1`, below the method's
general default, and it does not inherit `methodCeiling`: a ceiling a jurisdiction set with
its desk in mind does not silently become the ceiling for a route nobody attends. It may be
raised as far as that jurisdiction's `methodCeiling` for `geospatial_match` and no further,
so the self-service route never counts a location for more than the desk does.

The default is low for two reasons that only apply when nobody is present. A location
reported by the applicant's own device can be falsified. And a true location says where a
person was at one moment, which is not where they live: the code already says so when it
refuses a geospatial fix for anybody without an ordinary dwelling. At a desk an operator who
supplies a geospatial match has taken the capture or stood behind it. Here nobody has.

A jurisdiction may have grounds to raise it: an authority that takes the location from the
network and not from the handset, or one that requires repeated captures over time. That
judgement is the jurisdiction's, it is made in configuration where it can be read, and the
level and method on every credential show a relying party what it rested on.

`address_register_match` is a new residence method. It is added to the closed vocabulary and
mapped in the Assurance Registry (ADR-0008) rather than filed under an existing name. It is
not `authority_attestation`: that method means a person vouched, it requires an attester
type, and it makes a decision `attended`. A database answering a query is none of those, and
recording it as one would describe an automated decision as a human one.

**The person asked about is the person authenticated.** The authority is asked about the
identity the source returned, not about anything the applicant typed. Where the authority
cannot be asked about a person, only about a place, its answer is a `geospatial_match` at
best.

**The rest of the residence policy applies as written.**

- The verdict must reconcile to the claimed unit, and under `anchor: address` to the claimed
  address, exactly as any evidence must (ADR-0011).
- It carries the authority's own date. An undated verdict is stale under the recency rule.
- It states when residence began only where the authority says so. A minimum-duration rule
  otherwise falls back to the declaration, as it does today.
- It serves an ordinary dwelling only. A reference address or no fixed abode still needs an
  attestation, and still goes to a desk.

**A failed or unavailable check is not a refusal.** The evidence does not count, and the
policy decides on what remains. Where that is not enough, the applicant is referred to a desk
with `SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE`, as in section 4.

**A home location is not kept.** The capture is transient. The record keeps the method, the
unit, the authority, its reference and its date. Coordinates appear in no store, log, audit
entry or credential. Under address anchoring the claimed address is stored as it is today,
and nothing more precise than what the applicant claimed.

**The decision stays automated.** Neither method involves a person, so the human-review
safeguard of section 5 is owed on every decision that relies on them.

### 10. What is built first, and what Nigeria can use

This record describes a channel in which nobody is present. Whether a jurisdiction can use
it depends on one thing it does not control: whether its identity source can authenticate
the owner of an identifier remotely. The order of work follows from who can use what.

**Nigeria's remote route is NINAuth, and it is not built.** NIMC offers no service a relying
party can call to send a code to the holder of a NIN. Its holder-facing channel is NINAuth:
a consent application in which the holder approves each request, offering sign-in over
OAuth 2.0 and OpenID Connect, reached through registered verification partners. That is the
same mechanism as section 3's sign-in at the source, so it needs no new kind of route. It
does need three things this project does not have: partner access, the technical
documentation that comes with it, and confirmation that the sign-in releases the NIN or a
stable identifier for the person, without which ADR-0010 forbids treating it as the register.
Until those exist, no adapter for it is written, and no configuration key names it. The
virtual NIN is not a route: this record treats it as withdrawn in favour of NINAuth.

**NINAuth needs a smartphone.** A resident with a feature phone cannot use it, and a
channel that only the better-equipped can reach is not the one to build first for a register
whose purpose is service delivery.

**So the order is:**

1. The channel of sections 1 to 7, for a source that authenticates the owner today: MOSIP ID
   Authentication, or an OpenID Provider that releases the identifier. Off by default.
2. ADR-0021: a resident applies, an officer decides. It needs nothing from the identity
   source beyond the lookup every profile already has, it serves a resident with any phone
   or none, and it issues at the level the jurisdiction's policy asks for. This is what the
   shipped Nigeria profile enables.
3. NINAuth, as a foundational adapter under section 3, when a deployment holds partner
   access and its documentation. Ownership then comes from NIMC; residence still comes from
   an officer through ADR-0021, or from the source's own record at the level that reaches.
4. The face match of section 3, the service entry points and minimums of section 8, and the
   address authority of section 9, each when a jurisdiction has an authority to connect and
   its documentation to build against.

Every one of these is a declaration a jurisdiction makes, and none is implied by another.
What a jurisdiction may declare is limited to what has been built and verified against the
authority it names: a key that validates and does nothing is worse than an unsupported
feature, because it looks supported (ADR-0005).

## As built

Sections 1 to 7 landed first, then section 9 through ADR-0022. The face match of section 3
and the services of section 8 landed on 2026-12-12. The sections above are kept as written;
this is what exists, and where it differs.

**The setting is `faceMatch: none | required`**, as section 1 writes it.

**The face match (section 3).** Each condition is met as follows.

- *The verdict comes from the authority.* `SelfEnrolmentService` hands the capture to the
  jurisdiction's `biometric` authority and reads only its answer. The request has a
  `faceCapture` field and no field for a match or for liveness; one sent anyway is a 400.
- *Liveness is part of the verdict.* The port's result gained `livenessChecked`, set only
  from what the authority attested. For an HTTP authority it is read from
  `biometric.request.livenessFlag`; undeclared, no verdict carries it. A match without it is
  refused exactly as a non-match is.
- *The match is against the identity record.* The port gained `matchIdentity`, keyed on the
  foundational identifiers the applicant typed (`biometric.request.identity` for an HTTP
  authority). The one-time code is not shown to the matcher.
- *The capture is transient.* It is passed to the matcher and dropped. It is not on the
  record, not in the credential, not in the audit entry and is redacted from logs. What is
  kept is the authority's name, as an evidence reference beside the binding:
  `binding:face_match:<authority>:liveness`. The binding itself stays
  `authoritative_authentication` (section 7).
- *Failing it is a referral.* Every failure -- no capture, no match, no liveness statement,
  an authority that cannot be reached or cannot be asked about an identity -- refuses with
  `SELF_SERVICE_FACE_MATCH_UNAVAILABLE`, is recorded as a refusal with its reference, appeal
  path and human-review path, and returns `desk`.

It runs after the source has authenticated the owner and before anything else, including
`exists`, so a caller holding only the owner's phone is told nothing an owner would be told,
and the matcher is never asked about an identifier on the word of somebody who has proved
nothing.

Three things go beyond the text above:

1. `enrolment.deskPath` is new, and required with `faceMatch: required`. The record said a
   failed match "refers the applicant to a desk" and named no place to refer them to.
2. With `GENERIC_HTTP`, `biometric.request.identity` and `biometric.request.livenessFlag`
   are required at load. Section 5 asked only that an authority be configured; one that
   cannot be asked about an identity, or cannot say it checked liveness, would refuse every
   applicant.
3. A face match is refused at load for a source the applicant signs in at. Such a source
   releases the identifier to the identity check and not to this request, so there is nothing
   to ask the matcher about. That case is not built.

"It is not the development matcher" (section 5) is enforced where the matcher is built, not
at configuration load: the development matcher refuses to be constructed in production, and
the matcher for every jurisdiction requiring a match is constructed at start-up.

**Services (section 8).**

- *Entry points.* The hand-in is the service's ordinary authorization request. For a service
  listed in `entryPoints`, its sign-in page also offers enrolment, through
  `POST /interaction/{uid}/enrol/start` and `/enrol/complete`, which call the same
  `SelfEnrolmentService` as the self-service routes. On `issued` or `exists` the applicant is
  signed in and the authorization request resumes, so the return address is the request's
  `redirect_uri`, which the provider accepted only because that service registered it. The
  service and the return address are read from the interaction; the request body has no
  field for either.
- *A service never supplies the decision.* Nothing in the authorization request is read as a
  claim about the applicant.
- *`minimumResidenceLevel`* is declared per relying party. `residence_level` and
  `residence_method` are released to a relying party that declares one and to no other.
- *Below the minimum* the sign-in completes; the sector scope is recorded on the grant as
  rejected and left out of the consent record; and the consent page says what is withheld,
  what the service requires, what the record shows, and where the level is raised
  (`enrolment.deskPath`, or "an enrolment desk" when undeclared). A grant written when the
  answer was different is not reused: a resident who reaches the level is asked to consent
  again and granted the scope, and one who falls below loses it at the next sign-in.

Limits:

- Entry points are built for a source that challenges with a one-time code. For a source the
  applicant signs in at, and where residency is anchored on addresses, declaring one fails
  to load.
- The enrolment step on a sign-in page collects the unit, the identifiers, when residence
  began and the face capture. It does not collect an address, an address-authority
  reference, a holder key or a contact number, and it does not return the credential: the
  resident collects that into a wallet afterwards.
- The minimum governs sign-ins. A refresh token issued before a change keeps its scope until
  it expires or the consent is withdrawn.
- The sign-in after an enrolment is recorded as a one-time code (`amr: otp`, AAL1), with
  `bio` beside it where a face match was passed. That is what authenticated the person; the
  record did not say how the session should be described.
- The consequence stated below still holds: a resident below a service's minimum is told
  where to go, and no route yet adds evidence to an existing record.

Verified by `npm run smoke:self-enrolment-step-up`, by the service-minimum section of
`npm run smoke:sso-oidc`, which drives the real OpenID provider, and by
`scripts/service-entry-nest-e2e.cjs` under `npm run test:sso-e2e`, which drives the real
application.

## Why

**The registrar's three jobs are each replaced or declined, not skipped.** Ownership moves to
the identity source, which is the stronger check by the project's own ranking. Residence is
held to the policy the jurisdiction already wrote, on evidence from the identity source and,
where one is declared, an address authority. Where that policy needs a person, the channel
says so and sends the applicant to one. Accountability moves from a named operator to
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

- The shipped Nigeria profile cannot enable this channel. A NIN match is a lookup, so the
  adapter is not eligible, and that profile requires `RAL2`, which needs a ward attestation.
  A Nigerian state gains it only through NINAuth, which is not built (section 10). What it
  can enable is ADR-0021.

- An address authority helps only where one exists that can be asked about a person. Much
  housing has no formal address, and a jurisdiction without such an authority gains a
  location check, worth `RAL1` unless it chooses to count it for more. It does not change the limit above: a Nigerian
  state is stopped at ownership, before residence is asked about at all.
- An address authority is a second organisation that learns a person is applying. A
  jurisdiction enabling it needs a legal basis for that disclosure.
- A self-enrolled resident cannot raise their residence level later. A repeat enrolment
  returns the existing record, and no route adds evidence to one. Until that exists, a
  jurisdiction requiring attended evidence gains a referral from this channel and nothing
  else, and a resident below a service's `minimumResidenceLevel` is told what is needed
  without being given a way to supply it. Per-service minimums make this the follow-on that
  matters most.
- A face match excludes people without a camera phone and fails more often for some people
  than others. A jurisdiction that requires it is choosing to send those applicants to a desk.
- Applicants without a foundational identifier are not served by it (ADR-0016).
- A resident cannot submit a document for assessment on this channel. That is ADR-0021.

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
- With an address authority configured: a verdict is never requested before ownership is
  proved; a verdict about a different person, unit or address does not count; an undated one
  is treated as stale; an authority error issues or refuses on the remaining evidence and
  never counts as a match.
- With `locationCeiling` undeclared, a `geospatial_match` on this channel yields at most
  `RAL1` under a policy whose `methodCeiling` sets it higher, and still reaches its
  configured ceiling on the operator route. Declared at `RAL2`, it yields `RAL2` here.
- A `locationCeiling` above the policy's `methodCeiling` for `geospatial_match` fails
  configuration load.
- A decision resting on `address_register_match` is recorded as automated, and the method
  resolves to a governed Assurance Registry record.
- After an enrolment that used a location capture, no coordinate is present in any store,
  log, audit entry or issued credential.
- A configuration listing a method under `addressVerification.accepts` that the residence
  policy does not accept fails to load.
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
