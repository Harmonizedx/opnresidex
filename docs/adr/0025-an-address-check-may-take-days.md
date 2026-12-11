# 25. An address check may take days, and a visit is its own kind of answer

- Status: Accepted — implemented with this record; `npm run smoke:address-verification` asserts it
- Date: 2026-12-11
- Relates to: [0021](0021-a-resident-applies-an-officer-decides.md), [0022](0022-address-verification-is-a-port-on-every-channel.md)

## Context

ADR-0022 made address verification a port: a question in, an attestation out, in one
exchange. Two things about the services a jurisdiction can actually point it at do not fit.

**They do not answer in one exchange.** A provider that observes a phone at a place needs
days of observation. A provider that sends an agent to the door needs the visit to happen.
Both work the same way: a check is started and a reference comes back; the result is asked
for later, by that reference, and until it is ready the answer is "not yet". ADR-0022 could
ask for a result when somebody already held a reference. It could not start a check, and it
read "not yet" as "no", which refuses an applicant for the provider being slow.

**One kind of answer has no name.** ADR-0022 named three kinds: a register holds a link to
the person, a device was observed at the place, a location falls inside the unit. An agent
visiting the address and confirming who lives there is none of these. It is not a register
entry and it is not a device. Declared as `address_register_match` it would put a method on
the credential that misdescribes what happened.

Both are optional. A jurisdiction that uses neither is unchanged.

## Decision

### 1. A fourth kind of answer: `agent_visit`

An authority may attest that its agent visited the address and confirmed the person lives
there. It becomes the residence method `agent_visit`, with a default ceiling of `RAL2`.

Everything ADR-0022 says of the other authority methods holds for it. It is not in the
default `acceptedMethods`. It cannot be typed into a request. Its request must carry a
verified identifier, since a visit confirms a person. A decision resting on it is recorded
as automated unless a person bound the applicant: the visitor was the authority's agent and
not this jurisdiction's officer, and the human-review path is owed.

It is not `authority_attestation`. That method means a person this jurisdiction accepts as
an attester vouched, it names the kind of attester, and it makes the decision attended.

### 2. An authority may be started, where it declares how

```yaml
addressVerification:
  authorities:
    - id: door-visit
      provider: GENERIC_HTTP
      attests: agent_visit
      baseUrl: https://authority.example
      start:                              # optional: how a check is begun
        path: /visits
        bodyTemplate: { id: '{identifier:nationalId}', unit: '{unit}', address: '{addressLines}' }
        referencePath: visit.id
      request:                            # how its result is asked for
        method: GET
        path: /visits/{reference}?id={identifier:nationalId}
      response:
        pendingFlag: { path: status, equals: scheduled }   # optional: "not yet"
        matchedFlag: { path: status, equals: confirmed }
        unitPath: unit
        asOfPath: visitedAt
```

`start` is optional. An authority without it is asked for a result directly, as before, and
a check with it is begun elsewhere when at all (a provider's own app, say) and its reference
supplied on the request.

Starting is asking. The rules of ADR-0022 section 3 apply to it unchanged: the identity
source has verified the identifiers, the applicant has been bound to the identity, and for
the kinds that are about a person the start request carries a verified identifier. A
configuration that declares otherwise is refused at load.

### 3. "Not yet" is not "no"

Where an authority declares `pendingFlag` and its answer matches it, the answer is pending.
A pending answer is not evidence and is not a non-match.

If the evidence otherwise gathered meets the residence policy, the enrolment proceeds; a
pending check is simply not needed. If it does not, and a check is pending, the engine
returns `pending` with the reason `ADDRESS_CHECK_PENDING`. **No refusal is recorded**: nothing
has been decided, and a refusal is a decision a person can appeal. An authority that fails,
or says no, is still what ADR-0022 says it is.

### 4. An application is where a check waits

A resident who has applied (ADR-0021) is the case this is for: the application already
separates applying from deciding, and already has the state `EVIDENCE_PENDING`.

- `POST /enrolment/applications/{id}/address-check`, for an officer, starts a check with
  each eligible authority that declares `start`. The references are kept on the application
  and it moves to `EVIDENCE_PENDING`.
- On approval the stored references are supplied to the engine, so the officer does not
  carry them. If the result is still pending and the policy is otherwise unmet, the
  application stays in `EVIDENCE_PENDING` and nothing is refused. The officer approves again
  when the result is in.

On the direct route an officer supplies a reference in the request, as ADR-0022 allows, and
receives `pending` where it applies. On the self-service channel an applicant whose check is
pending is told so and no refusal is written.

### 5. What is kept

The application keeps, for each started check, the authority's name, its reference and when
it was started. The reference is the authority's handle for the applicant and is treated as
the application's other identifying fields are. Nothing an authority said beyond yes, no or
not yet is kept.

### Not decided here

- **Receiving a result as it happens.** There is no webhook endpoint and no background
  polling. A result is asked for when an officer approves. A jurisdiction that wants
  applications to move by themselves needs one of those, and each is an inbound route or a
  scheduler with its own questions.
- **Starting a check from the self-service channel.**
- **Cancelling a started check** when an application is withdrawn or expires.

## Consequences

**Good.** The two kinds of service that take days can be used without an officer copying
references between systems, and without a slow provider turning into a refusal. A visit is
recorded as a visit.

**Bad.** Starting a check asks the identity source to verify the applicant, and approval
asks again; where that call is charged for, a check that is started costs one more. An
application can sit in `EVIDENCE_PENDING` until it expires if nobody approves it again.

## How this is verified

`npm run smoke:address-verification`, in `npm test`, asserts:

- `agent_visit` supplied in a request is discarded; an authority attesting it whose request
  carries no identifier is refused when built; its answer issues at its ceiling and the
  decision is recorded as automated where no person bound the applicant.
- An authority with `start` begins a check and returns the reference the response names; a
  start that fails, or names no reference, starts nothing; a `start` for a person kind that
  carries no identifier is refused when built.
- A pending answer is not evidence and not a non-match. With the policy otherwise unmet the
  engine returns `pending` and writes no refusal; with it met, the enrolment issues.
- On an application: starting a check stores the reference and moves it to
  `EVIDENCE_PENDING`; approving while the result is pending leaves it there with no refusal;
  approving once the result is in issues, without the officer supplying the reference; a
  start for an identifier that is not the application's is refused before any authority is
  asked; with no authority declaring `start`, nothing is started and nothing changes.
- On the self-service channel a pending check yields `pending` and no refusal.
