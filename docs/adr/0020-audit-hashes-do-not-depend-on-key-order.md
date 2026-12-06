# 20. An audit event's hash does not depend on the order a store returns its keys in

- Status: Accepted
- Date: 2026-12-06
- Relates to: [0006](0006-additive-migration-resident-facade.md)

## Context

The audit log is hash-chained. Each event carries the hash of the one before it and a hash of
its own content, and `GET /audit/verify` recomputes both. A change to any event, or the
removal of one, breaks the chain at that point.

On PostgreSQL it reported a chain nobody had touched as broken.

An event's hash was computed over `JSON.stringify(metadata)`, which follows the order the
keys were written in. The `metadata` column is `jsonb`, and `jsonb` does not keep that order:
it returns keys by length and then bytewise. An event written with `{ status, reason }` was
read back as `{ reason, status }`, re-hashed to a different value, and failed. Three events
written through the real store show it exactly:

| Event's metadata | Verification |
| --- | --- |
| none | passes |
| keys already in the order `jsonb` returns | passes |
| the same keys in another order | **broken at that event** |

Every test of the chain used the in-memory store, which hands back the same object it was
given. No test verified the chain on a database. A deployment's audit log has therefore been
unverifiable from the first event whose metadata had two keys in the wrong order, and the
README has described the log as tamper-evident throughout.

Nothing was tampered with, and less was lost than the report suggests. The link from each
event to the one before it compares stored hashes and never recomputed anything, so removal,
insertion and reordering of events have been detectable all along. What could not be
detected is an edit to one event's own content, because a failed recomputation meant nothing.

## Options

**A. Store the metadata as text.** Hash the exact bytes written and keep them in a `text`
column the database cannot reorder. Robust, and it gives up querying metadata in SQL, which
the `target` and `action` indexes do not replace. It also does nothing for events already
written.

**B. Hash a canonical form.** Sort every object's keys, at every depth, before hashing. The
hash then depends on what the metadata says and not on the order anything returned it in. The
column stays `jsonb`.

**C. Re-hash the existing events.** Recompute every stored hash under the new scheme and
rewrite the chain. This is the one option that makes the existing log verify cleanly, and it
is the edit the chain exists to detect: after it, no stored hash commits to anything that was
ever true before the rewrite, and nobody holding an earlier copy of the log could reconcile
it with the new one.

## Decision

**B for every event written from now on. Existing events are verified as what they are, and
no stored hash is changed.**

### 1. Two hash versions, recorded on the event

`hashVersion` is 1 for the original scheme and 2 for sorted keys. The column defaults to 1,
because that is what every row written before it existed is; the application always writes
it explicitly, so a new event can never be verified under a scheme it was not hashed with.
The migration adds the column and touches nothing else.

`hashVersion` is not itself part of the hash. Relabelling an event buys nothing: a version 2
event relabelled as 1 has to match under some key ordering of the content it now holds, and a
version 1 event relabelled as 2 has to match under sorted keys. Where the two schemes give the
same hash, the keys were already sorted and the content is the same either way.

### 2. A version 1 event is verified by searching its key orderings

The order a version 1 event's keys were written in is gone. The hash was nonetheless computed
over *some* ordering of the keys it holds, so if any ordering reproduces the stored hash, the
content is what was hashed. That is as sound as recomputing in the original order: a different
content matching under any ordering would be a SHA-256 collision. It accepts nothing an
untampered event would not.

So for a version 1 event the verifier tries the order the store returned, then every other,
at every depth. A match verifies the event. **No match is a real finding** and breaks the
chain at that event, exactly as it does for a current one. An edited legacy event is not
excused for being legacy.

### 3. What the search cannot reach is reported, never passed

The search stops at 40,320 orderings for one event, which is every ordering of eight keys.
Audit metadata here is small and flat, and an event past that limit is one that nests
objects inside arrays. Such an event is counted as `legacyUnverifiable` and named in
`legacyUnverifiableSeqs`. Its place in the chain is still verified; what it says is not.

`ok` stays true for such a log, because nothing was found wrong. The count is in the answer
for the same reason `redacted` is: an auditor is entitled to know how much of the log the
check did not reach.

### 4. The chain is verified on a real database, in CI

`scripts/store-e2e.ts` writes events through the PostgreSQL store with keys in an order
`jsonb` will change, and verifies the chain. It also writes a row the way a deployment that
predates this holds one, with no version, and verifies that too, then edits it in the
database and checks the edit is found. That test would have failed on the first day.

## Why

**A canonical form is what "hash of the content" should have meant.** Version 1 hashed an
accident of how an object was built. Two events saying the same thing could have different
hashes, and one event could have a different hash after a round trip.

**Rewriting is not available to a log whose purpose is to show nothing was rewritten.** A
deployment that has run for months holds hashes it may have exported, checkpointed and
signed. Those commitments are worth more than a clean report.

**An unverifiable event has to be visible.** The failure this record corrects went unnoticed
because a check reported a result nobody was in a position to doubt. Passing the events the
new check cannot reach would repeat it in miniature.

## Consequences

**Good.** The chain verifies on PostgreSQL, for new events and for existing ones. An edit to
any event the search can reach is detected, which on a deployment that predates this was not
true of any event. Signed checkpoints are unaffected: they commit to stored hashes, and no
stored hash changes.

**Bad.** Verifying a long legacy log costs more, up to the limit per event, though an event
whose keys were already in the store's order is matched at the first try. A legacy event
past the limit can have its content edited without detection; the deployment is told which
events those are, and they can be checked against a backup.

**Stated plainly.** Until a deployment takes this change, `GET /audit/verify` on PostgreSQL
is not a meaningful check of event content. Its link checks were always sound.

## How this is verified

- `npm run smoke:audit-chain`: a store that returns keys in `jsonb` order. Current events
  verify; an edited value is found, including a nested one; the hash is the same for any key
  order and different for a different array order. Legacy events verify; an edited one and
  one with a key added are found; relabelling an event in either direction does not help. An
  event past the limit is reported and named, the chain is not reported broken for it, and
  removing it still breaks the chain.
- `npm run test:store-e2e`: the same on a real PostgreSQL, including a row written with no
  version and an edit made directly in the database.
