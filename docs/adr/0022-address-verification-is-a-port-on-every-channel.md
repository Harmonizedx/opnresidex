# 22. Address verification is a port to an outside authority, on every channel

- Status: Accepted — implemented with this record; `npm run smoke:address-verification` asserts it
- Date: 2026-12-08
- Relates to: [0002](0002-hexagonal-modular-architecture.md), [0008](0008-assurance-registry-maps-existing-vocabularies.md), [0011](0011-residency-anchor-is-a-jurisdiction-choice.md), [0019](0019-self-enrolment-is-a-channel-that-contributes-no-evidence.md)

## Context

Residence is established by evidence of a declared method, held to the jurisdiction's policy
(`src/core/proofing/residence.ts`). Four methods can count: a locality the identity source
holds, a person vouching, a document, and a location matched to the unit's boundary.

Three of the four reach the register only as something an operator typed. Nothing in the code
asks anybody outside the deployment whether a person lives where they say. ADR-0019 observed
this of `geospatial_match` ("a name with nothing behind it") and, in its section 9, decided
that an address authority may establish residence for a resident enrolling themselves. That
section is not built, and it places the authority inside the self-service block, so a desk
could not use it.

Governments establish residence from outside sources in several distinct ways, and they are
not the same evidence:

- **A register that links the person to the address or unit.** A population or address
  register, a utility or tenancy account in the person's name, a code posted to the address
  and returned. Where residency *is* address registration (ADR-0011), this is the record of
  record.
- **A device observed at a place over time.** A provider collects location from the
  applicant's phone across days and attests that the phone dwells at the place. Commercial
  services of this kind operate in several countries. It is evidence about a device, tied to
  a person only as far as the provider tied the device to them, and it is unavailable to
  anybody without a smartphone.
- **One location capture inside the unit's boundary.** What `geospatial_match` already names.
  It says where somebody was at one moment.

A deployment that wants any of these today has to have an operator type the outcome in, which
records a machine's answer as if a person supplied it and leaves no trace of who answered.

The question for this record is how any of them is asked, by whom, and what the answer is
worth. It is not a question about one country. The first adopter's context is Nigerian, where
addressing is partial and a commercial device-location provider and a postal operator's
digital postcode both exist; a jurisdiction with a statutory address register needs the same
port for a different authority.

## What the code does today

- **The method vocabulary is closed and enforced.** `ResidenceEvidenceMethod` lists five
  values, `residenceMethodEnum` in the configuration schema lists the four a policy may
  accept, and `DEFAULT_METHOD_CEILING` gives each a ceiling a jurisdiction may override per
  method.
- **One piece of evidence decides.** `evaluateResidence` takes the strongest single accepted,
  unit-matched, sufficiently recent evidence. Two independent pieces are worth no more than
  the stronger of them.
- **Outside a dwelling only an attestation counts.** A reference address or no fixed abode
  admits `authority_attestation` and nothing else.
- **An outside authority is already a pattern.** `src/core/proofing/biometric.ts` is a port:
  a mock, a configuration-driven HTTP adapter, fail-closed, and a sample that is sent to the
  authority and kept nowhere. The foundational adapters and the messaging providers are the
  same shape.
- **The record does not say who answered.** `ResidentRecord.residence` keeps the method, the
  level, the unit, the dates and the attester type. `ResidenceEvidence.ref` exists and is
  dropped before the record is written.
- **A decision's mode is derived from its methods** (`decision-mode.ts`): only
  `authority_attestation` makes the residence limb attended.

## Options

**A. Leave it to operators.** An operator consults whatever the jurisdiction uses and types
the result as `document` or `geospatial_match`. Nothing changes. The register then describes
an automated answer as an operator's evidence, cannot say which authority answered, and
offers nothing to the self-service channel.

**B. Integrate one provider.** Add an adapter for a named commercial service. It is the
shortest path for the first adopter and the wrong shape for everybody else: the core would
carry one country's vendor, a closed commercial dependency would sit on the enrolment path,
and a jurisdiction with a statutory register would gain nothing.

**C. Build ADR-0019 section 9 as written.** The authority lives under
`enrolment.selfService`. It serves a resident with no operator and nobody else, and it has
one location kind, so an observed pattern over days and a single fix are the same method
with the same ceiling.

**D. One port, declared once, usable on every channel; the kinds of answer kept apart.** The
authority is declared at the top level of the jurisdiction's configuration. What it attests
decides which evidence method its answer becomes. Each channel uses it under that channel's
own rule.

## Decision

**Adopt D.** Section 9 of ADR-0019 stands as the rule for the self-service channel; this
record supplies the port it describes, moves the authority's declaration out of the
self-service block so a desk may use it, and separates an observed pattern from a single
capture.

### 1. An address authority is a port, declared by the jurisdiction

```yaml
addressVerification:
  authorities:                       # default: none
    - id: population-register
      provider: GENERIC_HTTP         # GENERIC_HTTP | MOCK
      attests: address_register_match
      source: State Population Register
      baseUrl: https://register.example
      auth: { type: bearer, secretEnv: ADDRESS_REGISTER_TOKEN }
      request:
        path: /residence/check
        bodyTemplate:
          id: '{identifier:nationalId}'
          unit: '{unit}'
          line1: '{addressLine1}'
      response:
        matchedFlag: { path: result.resident, equals: true }
        unitPath: result.unitCode
        addressConfirmedFlag: { path: result.addressMatches, equals: true }
        asOfPath: result.checkedAt
        sincePath: result.registeredSince
        refPath: result.transactionId
```

A deployment that declares no authority is exactly the deployment that ships today.

The port is `AddressAuthority` in `src/core/proofing/address-authority.ts`: a question in,
an attestation out. Two implementations ship, as they do for every other outside
integration: `GENERIC_HTTP`, whose request and response shapes are configuration, and
`MOCK`, which refuses to construct in production. No adapter for a named commercial service
ships. One is reached through `GENERIC_HTTP`, and a named adapter may be added later without
touching the core.

The deployment does not geocode, resolve a location code, hold a gazetteer or decide whether
two address strings name one place. `address.ts` declines those problems and this does not
reopen them.

### 2. Three kinds of answer, three methods

| What the authority attests | Method | Default ceiling |
| --- | --- | --- |
| It holds a link between this person and this address or unit | `address_register_match` | `RAL2` |
| It observed a device at the place repeatedly over a period | `observed_presence` | `RAL1` |
| One location capture falls inside the claimed unit's boundary | `geospatial_match` | `RAL2`, as today |

`address_register_match` is the method ADR-0019 section 9 named. `observed_presence` is new
here. Both join the closed vocabulary; neither is in the default `acceptedMethods`, so a
jurisdiction opts in by listing it.

`observed_presence` is its own method and not a `geospatial_match` with a higher ceiling,
for three reasons. It is different evidence: duration is what a single fix lacks. A
jurisdiction may want one and not the other. And the method is on every credential, so a
relying party can tell which it is looking at.

Its default ceiling is `RAL1` because what was observed is a phone. A jurisdiction with
grounds to count it for more raises `methodCeiling.observed_presence`, in configuration
where it can be read.

An authority attests one kind, and for `GENERIC_HTTP` the jurisdiction declares which. The
software cannot inspect a remote service, so the declaration is the jurisdiction's and it is
visible. A named adapter fixes its kind in code.

**These methods cannot be typed in.** `address_register_match` and `observed_presence` mean
an authority answered. Evidence of either method supplied in an enrolment request is
discarded on every channel; only the port produces them. `geospatial_match` may still be
supplied by an operator, as it can be today.

### 3. The person asked about is the person authenticated

An authority is asked only about an applicant who has been bound to the identity, and about
the identifiers the identity source verified. Where a jurisdiction leaves binding optional
and none was achieved, nobody is asked, whatever the request says: a lookup anyone could
pass is not grounds to disclose an identifier to a third party.

What a question must carry is enforced when the adapter is built, not left to configuration
review:

- `address_register_match`: the request must carry at least one verified identifier. An
  authority asked nothing about a person cannot return a link to one.
- `observed_presence`: a verified identifier, or the authority's own reference for the
  observation.
- `geospatial_match`: a location capture, or the authority's reference for one.

A question whose inputs are missing for a given applicant is not sent, and is not a match.

On the self-service channel the applicant supplies the reference, so a reference alone could
be somebody else's observation. A configuration that lists `observed_presence` for
self-service over an authority whose request carries no identifier is refused at load.

### 4. The answer is held to the residence policy like any evidence

- The answer must place the person in the claimed unit. The authority names the unit, or the
  question carried the unit and the authority answered that question; an adapter that does
  neither is refused when it is built.
- Under `anchor: address` it counts only when the authority confirms the address asked
  about.
- It carries the authority's date. Undated, it is stale under the recency rule.
- It states when residence began only where the authority says so.
- It serves an ordinary dwelling. A reference address or no fixed abode still needs a person
  to vouch.
- **A failed or unavailable check is not a refusal and is never a match.** The evidence does
  not count and the policy decides on what remains.

### 5. Corroboration is the jurisdiction's rule, and off unless declared

```yaml
residency:
  residence:
    corroboration:
      observed_presence:
        with: [authority_attestation, document, address_register_match]
        ceiling: RAL2
```

A method listed here may reach `ceiling` when at least one other piece of evidence, of a
method in `with`, independently satisfies the same unit and address checks. The second piece
must be of a different method. Without the block, evaluation is unchanged: the strongest
single piece decides.

This exists because the honest worth of a weak signal is "not enough alone". A phone
observed at a place and a ward officer's word are two different facts about the same claim.
A configuration in which the corroborated ceiling is not above the method's own, or in which
a method corroborates itself, is refused at load.

### 6. Which channel may ask

- **A desk.** Any declared authority whose method the residence policy accepts. That is an
  officer issuing directly and an officer approving an application (ADR-0021) alike: the
  request to ask is the officer's on both routes, and an application carries none.
- **Self-service.** Only the methods listed under
  `enrolment.selfService.addressVerification.accepts`, which is empty by default.
  `locationCeiling` there caps a `geospatial_match` on that channel and may not exceed the
  policy's ceiling for the method. Undeclared, it is `RAL1` or the policy's ceiling, whichever
  is lower. This is ADR-0019 section 9, with that last clause added so a jurisdiction that
  lowered the method for its desk is not refused at load.

**When an authority is asked is the jurisdiction's declaration**, `addressVerification.ask`:

- `on_request`, the default. Only when the enrolment request carries an
  `addressVerification` object. Nothing about an applicant leaves the deployment unless the
  operator, or the applicant on the self-service channel, asked for the check.
- `when_short`. On request, and also by the software alone when the evidence already
  gathered leaves a required policy short of its level. Fewer people are sent to a desk, and
  the price is a disclosure nobody at the counter chose.

The default is the cautious one because a check is a disclosure to a third party and often a
charge. Under either value an applicant whose other evidence already suffices is not
disclosed to anybody unless the request asks.

### 7. What is sent, and what is kept

What leaves the deployment is what the request template names, and nothing else. Naming an
identifier there is a decision to disclose it to that authority, so every declared authority
appears as a recipient in the generated record of processing.

A location capture is a sample, as a biometric capture is. It is forwarded to the authority
and kept nowhere: the port's attestation type has no coordinate field, so there is nothing
for a store, a log or a credential to carry.

The record keeps the method, the level, the unit, the dates, the authority's name, its
reference, and the method that corroborated when one did. The authority's name and reference
are what ORCS §4.5 asks of evidence ("source and verification method"). Erasure destroys the
reference, which is what the authority could find the person by, as it destroys the address;
the authority's name and the method stay, because they describe the decision and not the
person.

Asking is a disclosure, so it is audited whether or not the answer counted: the issuance
result carries, for each authority asked, its name, the kind and yes or no, and the audit
entry for the enrolment records that list.

### 8. What stays in code

These hold whatever a jurisdiction configures:

- A route that needs no smartphone always exists: these methods are additional, and
  attestation is unaffected by them.
- An address answer never binds the applicant to the identity. Binding is decided before any
  authority is asked.
- Self-declared residence stays at `RAL0`.
- An authority's error, timeout or malformed answer is a non-match.
- Coordinates are not stored.
- A decision resting on any of these methods is recorded as automated unless a person bound
  the applicant, so the human-review path is owed (`decision-mode.ts`, unchanged).

### Not decided here

- **Postal-code validation.** A check of a code's structure against the claimed unit yields
  no evidence of residence and is not a method. The roadmap row for a postcode adapter
  stands, with its own trigger.
- **A named adapter for any commercial provider.**
- **Sign-in claims.** What a relying party learns about how residence was established is
  ADR-0019 section 8.

## Why

**The same port has to serve a jurisdiction with a statutory register and one with none.**
Declaring what the authority attests, and not who it is, is what makes that true: the core
learns three kinds of answer and no vendor.

**Keeping the kinds apart keeps the credential honest.** A relying party reads a level and a
method. If a phone seen at a place and a register entry in the person's name carried one
method, the method would say nothing.

**Low defaults, raised in the open.** Every ceiling a jurisdiction might reasonably move is
configuration with a cautious default. What would make the evidence untrue if it moved is in
code.

**Addressing is jurisdictional.** ISO 19160-1 describes a conceptual model that national
address specifications map onto; it does not give one address format. That is the reason the
port takes the address as the jurisdiction records it and asks the authority, and does not
normalise.

## Consequences

**Good.** A desk and a self-service applicant can both reach evidence stronger than a
self-declared locality without an operator typing a machine's answer. The record says who
answered. A second jurisdiction uses the same port with a different authority.

**Bad.** The enrolment path gains an outbound call to a third party carrying a verified
identifier. Its availability and its price become the deployment's concern. A jurisdiction
can declare a weak authority as a strong kind, and only its own configuration review catches
that.

**Limits to state wherever this is described.**

- `observed_presence` excludes people without a smartphone and is evidence about a device.
- An authority's answer is as good as the authority. The level on a credential rests on the
  jurisdiction's declaration of what its authority attests.
- No commercial provider has been integrated or tested. `GENERIC_HTTP` is exercised against a
  local stand-in.

## How this is verified

`npm run smoke:address-verification`, which is part of `npm test`, asserts:

- A deployment that declares no authority issues on an attestation as before and asks
  nobody. The acceptance baseline is unchanged (`npm run acceptance`).
- Evidence of `address_register_match` or `observed_presence` supplied in a request is
  discarded on the operator route and the self-service route.
- An authority is not asked before ownership is established, nor where binding is optional
  and none was achieved, even when the request asks.
- An answer naming another unit does not count; under address anchoring an answer that does
  not confirm the address does not count; an undated answer is stale under a recency rule.
- An authority error, a timeout, a non-2xx and a malformed body each yield no evidence, and
  the policy decides on what remains.
- An adapter attesting `address_register_match` whose request carries no identifier is
  refused when built; so is one that neither names the unit nor is asked about it. An
  identifier the request template does not name is not sent.
- `observed_presence` alone yields at most `RAL1` by default; with a declared corroboration
  rule and a second accepted method it reaches the declared ceiling; a second piece of the
  same method does not corroborate.
- A corroboration rule that does not raise the ceiling, or names the method itself, fails
  configuration load. So does an authority whose method the policy does not accept, a
  duplicate authority id, a self-service `accepts` entry with no authority behind it, and a
  `locationCeiling` above the policy's ceiling for `geospatial_match`, and a self-service
  `observed_presence` over an authority asked only about a reference.
- On self-service, with `accepts` empty no authority is asked; with a method listed its
  answer counts; a `geospatial_match` there yields at most `locationCeiling`.
- With `ask` undeclared it is `on_request`: an applicant short of the level is not disclosed
  to an authority unless the request asks. With `when_short` the authority is asked without
  a request. Under either, it is not asked when the gathered evidence already meets the
  policy and the request did not ask. Any other value fails configuration load.
- After an enrolment that used a location capture, no coordinate is present in the stored
  record, the issued credential or the result the audit entry is written from.
- The record carries the authority's name and reference, erasure destroys the reference,
  and a decision resting on an authority's answer with no attended binding is recorded as
  automated.
- Every declared authority appears as a recipient in the record of processing, with what its
  request names.
- An officer approving an application may ask as on the direct route: without the request
  nobody is asked under `on_request`, with it the answer counts, and a refusal after asking
  carries the checks.

Not asserted over HTTP: the request validation for `addressVerification` and the audit
entry's `addressChecks` field are exercised by no automated test.
