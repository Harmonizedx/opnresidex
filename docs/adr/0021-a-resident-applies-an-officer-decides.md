# 21. A resident applies; an officer decides

- Status: Accepted (2026-12-13) — sections 1 to 6 are built. `npm run smoke:applications`
  asserts sections 1 to 5, which the shipped Nigeria profile enables, and
  `npm run smoke:add-evidence` asserts section 6, which is off unless a jurisdiction enables
  it; see "As built". Section 7 lists what is deliberately left out and stays left out.
  "What the code does today" describes the code before any of it landed
- Date: 2026-12-06
- Relates to: [0006](0006-additive-migration-resident-facade.md), [0007](0007-residency-status-is-lifecycle.md), [0016](0016-applicants-without-a-foundational-identifier.md), [0019](0019-self-enrolment-is-a-channel-that-contributes-no-evidence.md)

## Context

Enrolment begins when a resident reaches an operator. The operator types the identifier, the
unit and what the resident says about their residence, compares the person to the record,
attests where they live, and issues. Everything happens in one sitting, at wherever the
operator is.

ADR-0019 removes the operator, and can only do so where the identity source authenticates the
owner of an identifier remotely. For a register whose source is a lookup, that is not
available: the shipped Nigeria profile cannot enable it, and its remote route, NINAuth,
needs partner access this project does not have and a smartphone many residents do not.

The cost that self-enrolment was meant to remove is not the operator's judgement. It is the
resident's journey to a desk and the time spent there on things the resident could have
entered themselves. In a jurisdiction where residence is established by somebody who knows
the ward, the operator's judgement is the part that cannot be removed, and the part worth
bringing to the resident.

ORCS §6.2 already describes the shape: `DRAFT -> SUBMITTED -> EVIDENCE_PENDING ->
UNDER_REVIEW -> ACTIVE`, or `REJECTED`. `src/core/residency/lifecycle.ts` implements only
the states from `ACTIVE` onward, because until now nothing existed before a decision.

## What the code does today

- `POST /residency/issue` takes the whole enrolment in one request from an operator holding
  the `registrar` role, decides, and writes a record or a refusal.
- There is no record of anything before that decision. An enrolment an operator did not
  finish leaves nothing.
- A refusal is recorded with a reference, a reason, an appeal path and, for a decision the
  software took alone, where to obtain human review. A reviewer can uphold or overturn it.
- Operators have roles and no territory: any registrar may enrol into any unit the
  jurisdiction declares.
- A message can be sent to a resident through the configured messaging provider, addressed by
  resident id. There is no way to address somebody who is not yet a resident.

## Options

**A. Pre-active states on the relationship.** Add `SUBMITTED` and the rest to the existing
relationship, on the existing record. It mirrors ORCS §6.2 most literally. It also means a
row in the register for every person who has merely asked, keyed on a `subjectRef` that can
only be derived by asking the identity source about them, which makes every anonymous
submission a lookup. And `subjectRef` is unique: a person with an open application could not
be enrolled at a desk without first resolving it.

**B. An application is its own record, and becomes a relationship when an officer approves
it.** The pre-active states live on the application. The register holds only people the
jurisdiction has decided about. Nothing existing changes.

**C. The resident fills in a form and prints it.** No record, no state. It is what a paper
process already is, and it gives the jurisdiction no queue and the resident no status.

## Proposed decision

**Adopt B, off by default.**

### 1. An application holds claims, and nothing about a person the source has not confirmed

An application carries what the applicant says: the unit, when residence began, whether they
intend to reside, the address where the jurisdiction anchors on one, how they reside, and a
contact number if they give one. It carries the identifier only as a keyed hash.

**The identity source is not asked anything when an application is submitted.** The route is
anonymous, and a lookup behind it would let anybody test whether an identifier exists, at the
jurisdiction's expense per call. It would also mean holding attributes of people who have
proved nothing. The lookup happens once, when an officer is with the applicant.

The applicant is given a reference they can read aloud or show: the same construction as a
refusal reference. Whoever holds it can read the application's status and nothing else.

### 2. Its states are the pre-active states of ORCS §6.2

```
SUBMITTED -> UNDER_REVIEW -> APPROVED | REJECTED
          -> EVIDENCE_PENDING -> UNDER_REVIEW
          -> WITHDRAWN | EXPIRED
```

`APPROVED` is the moment a relationship is created, `ACTIVE`, by the existing enrolment
path. `EVIDENCE_PENDING` is an officer saying what is missing. `EXPIRED` is an application
nobody acted on within the period the jurisdiction declares. `DRAFT` is not stored: an
application nobody submitted is not the register's business.

Every transition names who made it and when, and is audited. An application is never
deleted on decision: it is the record that the person applied, which is what ADR-0016 asks
for an applicant the register could not serve.

### 3. The officer decides through the enrolment path that already exists

An officer holding the `registrar` role opens an application by its reference, with the
applicant present. The applicant presents their identifier again. The engine checks it
against the hash the application holds, then runs `ResidencyService.issue()` exactly as for
a desk enrolment: the officer's binding, the officer's attestation of residence, the
officer named as the decider.

An approval takes the application before the enrolment runs, and holds it until the
enrolment has decided. An enrolment is not one statement and is not transactional with the
application: without the claim, a second officer could start a second enrolment for the same
person while the first was running, and which of them finished first would settle what the
application said about the other. The claim lapses after two minutes, so a process that
died mid-decision does not hold an application forever.

So an application does not add a second way to decide. It adds a record of what the
applicant asked for, and a queue. The decision is attended, the credential is at whatever
level the jurisdiction's policy requires, and a refusal is recorded and appealable as any
other.

Where the officer is, is not the engine's concern. A registrar with a phone in the ward is
a desk. That is the point: the application is entered once by the person it is about, and
the officer's time is spent on the two things only an officer can do.

### 4. It is declared, bounded, and defended as an anonymous route

```yaml
enrolment:
  applications:
    enabled: false                 # default: no application route exists
    expireAfterDays: 30            # an application nobody acted on
    attemptsPerIdentifierPerDay: 3
    maxOpen: 50000                 # ceiling on applications awaiting a decision
```

Refused at configuration load unless `credential.appealPath` is declared and the
jurisdiction's binding policy accepts a method an officer can perform, since an application
no officer could approve is a queue with no exit.

The submission route takes the controls of ADR-0019 section 6: a cap per identifier as well
as per client address, a ceiling on what is outstanding, and an answer that does not depend
on whether the identifier is known or already enrolled. That last one costs nothing here,
because nothing is looked up.

### 5. The applicant is told, where they gave a number

A contact number on an application is held as the contact directory is configured to hold
one. When an application is decided, or an officer asks for more, a message is sent to it
where a messaging provider is configured and this deployment holds the number. The message
states what was decided and what the applicant needs next: on approval the resident id, on
rejection the refusal's reference and where to appeal, and the officer's note where more is
asked for. It cannot quote the application's own reference, which is not held in a form that
could be given out again.

### 6. An officer may add residence evidence to somebody already enrolled

A resident enrolled at a level their evidence reached, under ADR-0019, has no way to raise
it: a repeat enrolment returns the existing record. The same is true of anybody whose
circumstances a desk later confirms.

An officer may add residence evidence to an existing, active record. The evidence is
evaluated under the jurisdiction's policy with what the record already holds. Where the
level rises, the relationship records the change with the officer as its decider, and a new
credential is issued that replaces the old one, which is marked `REPLACED` and points to its
successor (ORCS §10). Where it does not, nothing changes and the attempt is audited.

This is the route by which a service's minimum residence level (ADR-0019 section 8) is
something a resident can act on.

### 7. What it deliberately leaves out

- **Territory.** Any registrar may decide any application. Assigning officers to wards is a
  change to the operator model and deserves its own record.
- **Documents.** An applicant does not upload anything. Evidence is what the officer
  attests, as it is at a desk.
- **Self-service with an officer for residence only.** Where ADR-0019 authenticates the
  owner online and the policy still needs attended evidence, the refusal could open an
  application carrying the proven binding, so that the officer attests residence and nothing
  else. That needs both records built, and follows them.
- **Submission by USSD.** The states and the record do not depend on the channel, and a USSD
  front end can be added on them.

## Why

**The officer is the evidence.** In the jurisdictions this is first for, no database says
where a person lives and no remote check says who they are. A design that removes the
officer removes the only source of both. This one removes the travel and the typing.

**The register holds decisions, not requests.** Keeping applications apart from
relationships means the uniqueness rule of ADR-0004 keeps meaning one person, one residency,
and that an abandoned application is not a person on the register.

**One decision path.** Every credential is still issued by `issue()`, under one policy, with
one audit shape. An application that decided for itself would be a second engine to keep in
step with the first.

## Consequences if adopted

**Good.** A resident with any phone, or with somebody else's, can start their own enrolment.
The shipped Nigeria profile can enable it without a new identity integration. A jurisdiction
gains a count of who has asked and how long they have waited, which it has never had. A
low-level enrolment gains a way up.

**Bad.** The deployment gains an anonymous route that creates state. An application is a
record about a person who has proved nothing, held until it is decided or expires: it
carries no identifier and no attribute from the source, and it does carry a claimed unit, an
address where one was given, and a contact number.

**Limits.** An officer still has to meet every applicant. This shortens enrolment; it does
not make it remote. Nothing here helps an applicant with no foundational identifier beyond
recording that they applied (ADR-0016).

## As built: section 6

On 2026-12-13. The sections above are kept as written; this is what exists.

`POST /residency/{residentId}/residence-evidence`, for a `registrar`, where the jurisdiction
sets `enrolment.addEvidence.enabled`. It is off by default and the route then answers 404:
section 6 changes what a credential in somebody's hands is worth, and a jurisdiction opts in
to that as it does to applications.

- **Evaluated with what the record already holds.** The record's own residence is offered to
  the policy as the evidence it was, beside what the officer adds, so a corroboration rule
  that needs two methods is met by one held and one added. The officer's evidence is filtered
  exactly as a desk's is at enrolment: a method only an outside authority can give is
  discarded, and so is the field that claims one answered.
- **Where the level rises.** A credential is issued under a fresh status index. The
  relationship keeps its start date and status, gains a reference to the new evidence, and
  names the officer as decider and submitter. The record's `residence` is the newly evaluated
  one.
- **The replaced credential.** Marked `REPLACED` through the credential lifecycle, with the
  officer as authority, the levels as the reason, the jurisdiction's appeal path, and
  `supersededBy` naming its successor. Its own bit is set, so every copy of it stops
  verifying, wallet copies included. A record names one credential and one index, so the
  replaced one is kept in a new list on the record, `previousCredentials`, each entry with its
  own index and the status it ended in; `GET /residency/{residentId}/credential` shows the
  list without the officer's identity, because that route is open. A lookup by a replaced
  credential's id still finds the person it was issued to.
- **Where it does not rise.** Nothing is written, no credential is issued, and no refusal is
  recorded: the person was refused nothing. The attempt is audited with what the evidence
  reached.

Decisions this section did not state:

1. **A level is never lowered.** Evidence already on the record is re-read under today's
   recency rule and may be worth less than it was. The comparison is against the level the
   record states, so adding weak evidence to an old record changes nothing.
2. **It decides residence and nothing else.** The request has no identifier, binding, unit,
   address or mode. Moving somebody to another unit, or changing how they reside, is not
   adding evidence. `residenceSince` is used only where the record states no start.
3. **Who it is refused for.** A residency that is not `ACTIVE`; a credential that is
   `SUSPENDED` or `REVOKED`, because replacing one would hand back at a higher level what
   somebody took away; and a person whose identity link is disputed, as at enrolment. None
   of these is recorded as a refusal against the person.
4. **Two officers at once.** The record is written only if it still names the credential the
   officer read. One replacement stands; the other is answered 409 and the credential it
   minted has its bit set before anyone holds it.
5. **The record is written before the bit is published**, the reverse of every other
   credential transition. That write is what decides between two officers, so nothing can be
   published before it. A process that died between the two steps would leave the old
   credential verifying at the lower level for a person entitled to the higher one; the bit
   is set the next time anything acts on that record's credential.
6. **A provisional record stays provisional**, and a credential never collected under
   `activateOn: first_delivery` can be replaced; its successor waits for delivery too.

Not built for this section:

- **Asking an address authority** (ADR-0022, ADR-0025). That needs the person's identifier,
  which the register does not hold and this route does not take.
- **Telling the resident.** No message is sent when a credential is replaced. The officer is
  with them, and the deployment guide says to tell residents to collect the new one.
- **Reaching it from an application.** An officer adds evidence by resident id. An
  application for somebody already enrolled is still answered as `exists`.

## How this would be verified

- A deployment that does not declare `enrolment.applications` exposes no application route,
  and the acceptance baseline is unchanged.
- Submitting an application makes no call to the foundational provider, asserted against a
  provider that records its calls.
- A stored application contains no identifier, and none of the attributes the source would
  return.
- The answer to a submission is byte-identical for an unknown identifier, a known one and an
  enrolled one.
- Submissions beyond the per-identifier cap are refused from a different client address, and
  beyond the ceiling on open applications from any.
- An officer approving with an identifier that does not match the application's hash is
  refused, and the application is unchanged.
- An approved application yields a record whose decider is the officer and whose decision
  mode is attended; the application reads `APPROVED` and names the resident.
- A rejected application yields a refusal record with the appeal path, and reads `REJECTED`
  with the refusal's reference.
- Every transition not in section 2 is refused, and a decided application cannot be decided
  again, including by two officers at once: on a real database one approval stands and the
  other is refused without a second enrolment having been attempted. While an approval holds
  an application nothing else can move it, and a claim that lapsed no longer holds.
- An application past `expireAfterDays` reads `EXPIRED` and cannot be approved.
- The status route returns the status and nothing else, and an unknown reference is answered
  as an expired one is.
- Adding evidence that raises the level issues a credential that verifies, marks the previous
  one `REPLACED` with a pointer to it, and names the officer; evidence that does not raise it
  changes nothing.
- The shipped Nigeria profile loads with `enrolment.applications.enabled: true`.
