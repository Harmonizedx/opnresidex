// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * The audit chain verifies on a store that does not preserve key order (ADR-0020).
 *
 * PostgreSQL's `jsonb` returns an object's keys by length and then bytewise, not in the order
 * they were written. The original hash followed the written order, so an untouched event
 * re-hashed to a different value and the chain was reported broken. Every existing test used
 * the in-memory store, which hands back the same object, and passed.
 *
 * `JsonbLikeStore` below is the in-memory store with that one behaviour added, so the
 * failure is reproducible here without a database. `scripts/store-e2e.ts` asserts the same
 * against a real PostgreSQL.
 */
import {
  AuditEvent,
  AuditLog,
  InMemoryAuditStore,
  LEGACY_ORDERINGS_LIMIT,
  hashEvent,
  verifyLegacyHash,
} from '../src/core/audit/audit-log';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

/** `jsonb` key order: shorter keys first, then bytewise. Applied at every depth. */
function jsonbOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonbOrder);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const keys = Object.keys(source).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = jsonbOrder(source[k]);
    return out;
  }
  return value;
}

/** An in-memory store that returns metadata the way PostgreSQL would. */
class JsonbLikeStore extends InMemoryAuditStore {
  private reorder = (e: AuditEvent): AuditEvent =>
    e.metadata ? { ...e, metadata: jsonbOrder(e.metadata) as AuditEvent['metadata'] } : { ...e };
  async all(): Promise<AuditEvent[]> {
    return (await super.all()).map(this.reorder);
  }
}

/** Append an event hashed the ORIGINAL way, as every event before ADR-0020 was. */
async function appendLegacy(
  store: InMemoryAuditStore,
  metadata: Record<string, unknown> | undefined,
): Promise<AuditEvent> {
  const tail = await store.tail();
  const base = {
    action: 'admin.read' as const,
    actor: 'operator:legacy',
    outcome: 'success' as const,
    metadata,
    seq: (tail?.seq ?? -1) + 1,
    id: `legacy-${(tail?.seq ?? -1) + 1}`,
    timestamp: '2026-08-01T00:00:00.000Z',
    prevHash: tail?.hash ?? '0'.repeat(64),
  };
  // No hashVersion: that is what a row written before the column existed looks like.
  const event: AuditEvent = { ...base, hash: hashEvent(base) };
  await store.append(event);
  return event;
}

async function main() {
  console.log('\n== the audit chain on a store that reorders keys ==\n');

  console.log('events written now:');
  {
    const store = new JsonbLikeStore();
    const log = new AuditLog(store);
    await log.record({ action: 'residency.issue', actor: 'operator:a', outcome: 'success' });
    // Written longest key first, so `jsonb` order is the reverse of insertion order.
    await log.record({
      action: 'residency.issue',
      actor: 'operator:a',
      target: 'KT-0001',
      outcome: 'failure',
      metadata: { subnationalUnit: 'KT', bindingMethod: 'none', status: 'rejected', reason: 'X' },
    });
    await log.record({
      action: 'admin.read',
      actor: 'operator:a',
      outcome: 'success',
      metadata: { nested: { zeta: 1, a: { yy: 2, b: 3 } }, list: [{ second: 2, a: 1 }, 'text', 4], a: null },
    });
    const events = await store.all();
    check(
      'the store really does hand metadata back in another order',
      JSON.stringify(Object.keys(events[1].metadata!)) !== JSON.stringify(['subnationalUnit', 'bindingMethod', 'status', 'reason']),
    );
    check('they are written under the current hash version', events.every((e) => e.hashVersion === 2));
    const v = await log.verifyChain();
    check('the chain verifies', v.ok === true, JSON.stringify(v));
    check('  none of them is counted as legacy', v.legacy === 0 && v.legacyUnverifiable === 0);

    const edited = events.map((e) => ({ ...e }));
    edited[1] = { ...edited[1], metadata: { ...edited[1].metadata, status: 'issued' } };
    const tampered = new InMemoryAuditStore();
    for (const e of edited) await tampered.append(e);
    const tv = await new AuditLog(tampered).verifyChain();
    check('an edited value is still detected', tv.ok === false && tv.brokenAtSeq === 1, JSON.stringify(tv));

    const nestedEdit = events.map((e) => ({ ...e }));
    nestedEdit[2] = { ...nestedEdit[2], metadata: { ...nestedEdit[2].metadata, nested: { zeta: 1, a: { yy: 2, b: 4 } } } };
    const tampered2 = new InMemoryAuditStore();
    for (const e of nestedEdit) await tampered2.append(e);
    const tv2 = await new AuditLog(tampered2).verifyChain();
    check('  including one nested inside an object', tv2.ok === false && tv2.brokenAtSeq === 2, JSON.stringify(tv2));

    const a = { seq: 0, id: 'x', timestamp: 't', action: 'admin.read' as const, actor: 'a', outcome: 'success' as const, prevHash: 'p', hashVersion: 2 as const };
    check(
      'the hash does not depend on key order, at any depth',
      hashEvent({ ...a, metadata: { b: { d: 1, c: 2 }, a: 1 } }) === hashEvent({ ...a, metadata: { a: 1, b: { c: 2, d: 1 } } }),
    );
    check(
      '  and does depend on array order, which a store preserves',
      hashEvent({ ...a, metadata: { l: [1, 2] } }) !== hashEvent({ ...a, metadata: { l: [2, 1] } }),
    );
    check(
      '  an absent metadata and an empty one are different statements',
      hashEvent({ ...a }) !== hashEvent({ ...a, metadata: {} }),
    );
  }

  console.log('\nevents written before the fix:');
  {
    const store = new JsonbLikeStore();
    await appendLegacy(store, undefined);
    await appendLegacy(store, { status: 'issued' });
    // The shape that broke real logs: `jsonb` returns `reason` before `status`.
    await appendLegacy(store, { status: 'rejected', subnationalUnit: 'KT', reason: 'X' });
    await appendLegacy(store, { outer: { zz: 1, a: 2 }, items: [{ kk: 1, a: 2 }] });
    const log = new AuditLog(store);
    const events = await store.all();
    check('recomputing in the order the store returns no longer matches', hashEvent({ ...events[2] }) !== events[2].hash);
    const v = await log.verifyChain();
    check('the chain verifies all the same', v.ok === true, JSON.stringify(v));
    check('  and says how much of it is legacy', v.legacy === 4 && v.legacyUnverifiable === 0, JSON.stringify(v));

    // A new event chains onto a legacy head, and both schemes verify in one log.
    await log.record({ action: 'admin.read', actor: 'operator:a', outcome: 'success', metadata: { zz: 1, a: 2 } });
    const mixed = await log.verifyChain();
    check('a log holding both schemes verifies', mixed.ok === true && mixed.length === 5 && mixed.legacy === 4, JSON.stringify(mixed));

    const edited = (await store.all()).map((e) => ({ ...e }));
    edited[2] = { ...edited[2], metadata: { ...edited[2].metadata, reason: 'Y' } };
    const tampered = new InMemoryAuditStore();
    for (const e of edited) await tampered.append(e);
    const tv = await new AuditLog(tampered).verifyChain();
    check('an edited legacy event is detected, not excused as legacy', tv.ok === false && tv.brokenAtSeq === 2, JSON.stringify(tv));

    const added = (await store.all()).map((e) => ({ ...e }));
    added[1] = { ...added[1], metadata: { ...added[1].metadata, extra: true } };
    const tampered2 = new InMemoryAuditStore();
    for (const e of added) await tampered2.append(e);
    const tv2 = await new AuditLog(tampered2).verifyChain();
    check('  so is a key added to one', tv2.ok === false && tv2.brokenAtSeq === 1, JSON.stringify(tv2));

    // Relabelling an event must not buy it a more lenient check.
    const relabelled = (await store.all()).map((e) => ({ ...e }));
    relabelled[4] = { ...relabelled[4], hashVersion: undefined, metadata: { zz: 1, a: 3 } };
    const tampered3 = new InMemoryAuditStore();
    for (const e of relabelled) await tampered3.append(e);
    const tv3 = await new AuditLog(tampered3).verifyChain();
    check('a current event edited and relabelled as legacy is detected', tv3.ok === false && tv3.brokenAtSeq === 4, JSON.stringify(tv3));
    const relabelOnly = (await store.all()).map((e) => ({ ...e }));
    // Event 2 was hashed over keys that were not in sorted order, so the two schemes give
    // different hashes for it. (Where the keys were already sorted the schemes agree, and a
    // relabel changes nothing because the content is the same either way.)
    relabelOnly[2] = { ...relabelOnly[2], hashVersion: 2 };
    const tampered4 = new InMemoryAuditStore();
    for (const e of relabelOnly) await tampered4.append(e);
    const tv4 = await new AuditLog(tampered4).verifyChain();
    check('  and a legacy event relabelled as current does not verify', tv4.ok === false && tv4.brokenAtSeq === 2, JSON.stringify(tv4));
  }

  console.log('\nwhat the legacy check cannot reach is reported, not passed:');
  {
    const store = new JsonbLikeStore();
    const wide: Record<string, unknown> = {};
    // Nine keys, written longest first: 362,880 orderings, and the right one is the last.
    for (const k of ['iiiiiiiii', 'hhhhhhhh', 'ggggggg', 'ffffff', 'eeeee', 'dddd', 'ccc', 'bb', 'a']) wide[k] = 1;
    await appendLegacy(store, { status: 'ok' });
    const wideEvent = await appendLegacy(store, wide);
    await appendLegacy(store, { status: 'after' });
    const log = new AuditLog(store);
    const reordered = (await store.all())[1];
    check('an event with more orderings than the limit is unverifiable', verifyLegacyHash(reordered) === 'unverifiable');
    check('  the same event in its original order verifies at once', verifyLegacyHash(wideEvent) === 'verified');
    check('  and a small limit is honoured', verifyLegacyHash((await store.all())[0], 0) === 'unverifiable' && LEGACY_ORDERINGS_LIMIT === 40320);
    const v = await log.verifyChain();
    check('the chain is not reported broken for it', v.ok === true, JSON.stringify(v));
    check('  it is counted, and named', v.legacyUnverifiable === 1 && JSON.stringify(v.legacyUnverifiableSeqs) === '[1]', JSON.stringify(v));
    check('  and the events either side of it are still verified', v.legacy === 3);

    // Its place in the chain is still held: removing it breaks the link after it.
    const removed = (await store.all()).filter((e) => e.seq !== 1);
    const gap = new InMemoryAuditStore();
    for (const e of removed) await gap.append(e);
    const gv = await new AuditLog(gap).verifyChain();
    check('removing an unverifiable event still breaks the chain', gv.ok === false && gv.brokenAtSeq === 2, JSON.stringify(gv));
  }

  console.log('\nredaction is unchanged:');
  {
    const store = new JsonbLikeStore();
    const log = new AuditLog(store);
    await log.record({ action: 'residency.issue', actor: 'operator:a', target: 'KT-1', outcome: 'success', metadata: { status: 'issued', a: 1 } });
    await log.record({ action: 'admin.read', actor: 'operator:a', target: 'KT-1', outcome: 'success' });
    await log.redactSubject('KT-1', { actor: 'operator:dpo', reason: 'erasure request' });
    const v = await log.verifyChain();
    check('a redacted log still verifies, and counts what was redacted', v.ok === true && v.redacted === 2, JSON.stringify(v));
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
