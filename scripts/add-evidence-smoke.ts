// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * An officer adds residence evidence for somebody already enrolled (ADR-0021 s.6).
 *
 * A person enrolled at the level their evidence reached has no other way to raise it: a
 * repeat enrolment returns the record they already have. What this asserts is the ADR's own
 * sentence and the things that make it safe.
 *
 * **Where the level rises**, a credential is issued that verifies, the previous one is
 * `REPLACED` with a pointer to its successor and its own status bit set, the officer is named,
 * and the person is otherwise who and where they were: same resident id, same identity, same
 * unit.
 *
 * **Where it does not**, nothing changes: the record is byte for byte what it was, no
 * credential is issued, and no refusal is recorded against the person.
 *
 * **It decides residence and nothing else**, under the jurisdiction's own policy: evidence
 * only an authority can give is discarded, old evidence re-read today can never lower
 * anybody, a suspended or ended residency and a disputed identity are left alone, and of two
 * officers acting at once exactly one credential stands.
 */
import { decodeJwt } from 'jose';
import { InMemoryStore, ResidentRecord } from '../src/core/residency/ports';
import { InMemoryRefusalStore } from '../src/core/residency/refusal';
import { ResidencyService } from '../src/core/residency/residency-service';
import { relationshipOf } from '../src/core/residency/lifecycle';
import { ProviderRegistry } from '../src/core/foundational/registry';
import { VcIssuer } from '../src/core/credentials/vc-issuer';
import { VcVerifier, TrustedIssuer } from '../src/core/credentials/vc-verifier';
import { KeyStore } from '../src/core/credentials/keystore';
import { didKeyFromJwk } from '../src/core/credentials/did';
import { parseCountryConfig, CountryConfig } from '../src/core/config/country-config';
import { buildDefaultAssuranceRegistry } from '../src/core/assurance/profiles';
import { IdentityLinkRegistry, InMemoryIdentityLinkStore } from '../src/core/identity/identity-link';
import type { ResidenceEvidence } from '../src/core/proofing/residence';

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

// MOCK matches an identifier whose last digit is even.
const NIN = '12345678940';
const OFFICER = 'operator:Ward-Officer-7';
const today = () => new Date().toISOString();
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

function config(issuerDid: string, over: { residence?: Record<string, unknown>; credential?: Record<string, unknown>; enabled?: boolean } = {}): CountryConfig {
  return parseCountryConfig({
    countryCode: 'NG',
    countryName: 'Nigeria',
    defaultSubnationalUnit: 'KT',
    foundational: {
      provider: 'MOCK',
      inputs: [{ key: 'nin', label: 'NIN', pattern: '^\\d{11}$' }],
      assuranceOnSuccess: 'verified',
    },
    residency: {
      minAssurance: 'verified',
      proofOfResidence: 'attestation',
      residence: {
        // Not required: a person may be enrolled with no residence evidence at all, at RAL0,
        // which is the low-level enrolment section 6 exists to give a way up from.
        required: false,
        targetLevel: 'RAL2',
        acceptedMethods: ['authority_attestation', 'document'],
        unitMatchRequired: true,
        methodCeiling: { authority_attestation: 'RAL1', document: 'RAL2' },
        ...(over.residence ?? {}),
      },
    },
    credential: {
      issuerDid,
      issuerName: 'Katsina State Residency Authority',
      type: 'StateResidencyCredential',
      validityDays: 365,
      context: ['https://www.w3.org/ns/credentials/v2'],
      appealPath: 'Katsina Residency Appeals Office, within 30 days',
      ...(over.credential ?? {}),
    },
    enrolment: { addEvidence: { enabled: over.enabled ?? true } },
    subnationalUnits: [
      { code: 'KT', name: 'Katsina', parent: 'NG', level: 'state' },
      { code: 'KN', name: 'Kano', parent: 'NG', level: 'state' },
    ],
  });
}

const attestation = (over: Partial<ResidenceEvidence> = {}): ResidenceEvidence => ({
  method: 'authority_attestation',
  reportedUnit: 'KT',
  attesterType: 'ward_officer',
  asOf: today(),
  ...over,
});
const tenancy = (over: Partial<ResidenceEvidence> = {}): ResidenceEvidence => ({
  method: 'document',
  reportedUnit: 'KT',
  asOf: today(),
  ref: 'TEN-2026-0042',
  ...over,
});

async function main() {
  console.log('\n== an officer adds residence evidence for somebody already enrolled ==\n');

  const key = await KeyStore.generate('add-evidence-key');
  const issuerDid = didKeyFromJwk(key.publicJwk);
  const cfg = config(issuerDid);
  const trust = new Map<string, TrustedIssuer>();
  trust.set(issuerDid, { did: issuerDid, publicJwks: [key.publicJwk], statusLists: {} });
  const verifier = new VcVerifier(trust);

  const build = () => {
    const store = new InMemoryStore();
    const refusals = new InMemoryRefusalStore();
    const links = new IdentityLinkRegistry(new InMemoryIdentityLinkStore());
    const svc = new ResidencyService(
      new ProviderRegistry('add-evidence-pepper'),
      new VcIssuer(key),
      store,
      () => 'https://id.katsina.gov.ng/status/ng.json',
      undefined,
      buildDefaultAssuranceRegistry(),
      refusals,
      links,
    );
    return { svc, store, refusals, links };
  };
  const enrol = async (svc: ResidencyService, c: CountryConfig = cfg, evidence?: ResidenceEvidence[]) => {
    const r = await svc.issue(c, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN },
      residenceEvidence: evidence,
      decidedBy: 'operator:Desk-1',
    });
    if (r.status !== 'issued') throw new Error(`could not enrol: ${JSON.stringify(r).slice(0, 200)}`);
    return r;
  };
  const revoked = async (store: InMemoryStore, index: number) =>
    (await store.loadStatusList('NG', 'revocation')).isRevoked(index);

  console.log('it is off until a jurisdiction switches it on:');
  {
    const { svc } = build();
    const off = config(issuerDid, { enabled: false });
    const enrolled = await enrol(svc, off);
    const r = await svc.addResidenceEvidence(off, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check('a jurisdiction that has not enabled it is refused by name', r.status === 'refused' && r.reason === 'ADDING_EVIDENCE_NOT_ENABLED');
    check('the default is off', parseCountryConfig({
      countryCode: 'NG', countryName: 'Nigeria',
      foundational: { provider: 'MOCK', inputs: [{ key: 'nin', label: 'NIN' }], assuranceOnSuccess: 'verified' },
      credential: { issuerDid, issuerName: 'x', type: 'StateResidencyCredential', validityDays: 365, context: ['https://www.w3.org/ns/credentials/v2'] },
    }).enrolment.addEvidence.enabled === false);
  }

  console.log('\nwhere the level rises, a credential replaces the old one:');
  {
    const { svc, store, refusals } = build();
    const enrolled = await enrol(svc);
    const before = enrolled.record;
    check('the person is enrolled at RAL0, with no residence evidence', before.residence.assuranceLevel === 'RAL0');

    const r = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check('the level rises', r.status === 'upgraded' && r.from === 'RAL0' && r.to === 'RAL2', JSON.stringify(r).slice(0, 200));
    if (r.status !== 'upgraded') throw new Error('cannot continue');
    const after = (await store.findByResidentId(enrolled.residentId as ResidentRecord['residentId']))!;

    const outcome = await verifier.verify(r.credentialJwt, { offline: true });
    check('the new credential verifies', outcome.valid === true, outcome.valid ? '' : outcome.reason);
    const claims = decodeJwt(r.credentialJwt) as { vc?: { credentialSubject?: Record<string, any> } };
    const subject = claims.vc?.credentialSubject ?? (claims as Record<string, any>).credentialSubject ?? {};
    const text = JSON.stringify(claims);
    check('  it states the new level and method', text.includes('"RAL2"') && text.includes('"document"') && !text.includes('"RAL0"'));
    check('  for the same resident id', subject.residentId === enrolled.residentId || text.includes(enrolled.residentId));
    check('  and carries none of the evidence beyond what a credential states', !text.includes('TEN-2026-0042'));

    check('the record names the new credential', after.credentialId === r.record.credentialId && after.credentialId !== before.credentialId);
    check('  under a fresh status index', after.statusListIndex !== before.statusListIndex);
    check('  whose bit is not set', !(await revoked(store, after.statusListIndex)));
    check('the old credential\'s own bit is set', await revoked(store, before.statusListIndex));
    const prev = after.previousCredentials ?? [];
    check('the old credential is kept on the record', prev.length === 1 && prev[0].credentialId === before.credentialId && prev[0].statusListIndex === before.statusListIndex);
    check('  marked REPLACED', prev[0]?.status.status === 'REPLACED');
    check('  pointing at its successor', prev[0]?.status.supersededBy === after.credentialId && r.replacedCredentialId === before.credentialId);
    check('  with the officer as the authority, the reason and the appeal path', prev[0]?.status.authority === OFFICER && /RAL0 to RAL2/.test(prev[0]?.status.reason ?? '') && /Appeals Office/.test(prev[0]?.status.appealPath ?? ''));
    check('the new credential is ACTIVE', after.credentialStatus?.status === 'ACTIVE');
    check('  and carries nothing of the old one\'s ending', after.credentialStatus?.supersededBy === undefined && after.credentialStatus?.reason === undefined);

    const rel = relationshipOf(after);
    check('the relationship names the officer as the decider', rel.decidedBy === OFFICER && rel.submittedBy === OFFICER);
    check('  and gains a reference to the new evidence, keeping the old', rel.evidenceRefs.includes('residence:document:RAL2') && rel.evidenceRefs.length === relationshipOf(before).evidenceRefs.length + 1);
    check('  and is still ACTIVE, from the day it began', rel.status === 'ACTIVE' && rel.validFrom === relationshipOf(before).validFrom);

    check('identity is untouched: same person, same binding, same reference', after.subjectRef === before.subjectRef && JSON.stringify(after.person) === JSON.stringify(before.person) && JSON.stringify(after.binding) === JSON.stringify(before.binding));
    check('  same resident id, same unit, same row', after.residentId === before.residentId && after.subnationalUnit === before.subnationalUnit && after.id === before.id);
    check('the replaced credential still resolves to the person it was issued to', (await store.findByCredentialId(before.credentialId!))?.residentId === before.residentId);
    check('no refusal was recorded', (await refusals.listBySubjectRef(before.subjectRef)).length === 0);
    check('a repeat enrolment still returns the record, now at the new level', await (async () => {
      const again = await svc.issue(cfg, { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN } });
      return again.status === 'exists' && again.record.residence.assuranceLevel === 'RAL2';
    })());
  }

  console.log('\nwhere it does not, nothing changes:');
  {
    const { svc, store, refusals } = build();
    const enrolled = await enrol(svc, cfg, [attestation()]);
    check('the person is enrolled at RAL1, on an attestation', enrolled.record.residence.assuranceLevel === 'RAL1');
    const snapshot = JSON.stringify(await store.findByResidentId(enrolled.residentId as ResidentRecord['residentId']));

    const same = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [attestation({ ref: 'second' })], decidedBy: OFFICER });
    check('evidence that reaches the level already held changes nothing', same.status === 'unchanged' && same.level === 'RAL1' && same.evaluated === 'RAL1', JSON.stringify(same));
    const elsewhere = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [tenancy({ reportedUnit: 'KN' })], decidedBy: OFFICER });
    check('evidence for another unit does not raise this one, or move the person', elsewhere.status === 'unchanged');
    const unaccepted = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [{ method: 'geospatial_match', reportedUnit: 'KT', asOf: today() }], decidedBy: OFFICER });
    check('a method the jurisdiction does not accept does not raise it', unaccepted.status === 'unchanged');
    check('the record is byte for byte what it was', JSON.stringify(await store.findByResidentId(enrolled.residentId as ResidentRecord['residentId'])) === snapshot);
    check('  the credential it holds is not replaced', !(await revoked(store, enrolled.record.statusListIndex)));
    check('  and no refusal is recorded against the person', (await refusals.listBySubjectRef(enrolled.record.subjectRef)).length === 0);
  }

  console.log('\nthe evidence is held to the policy exactly as at enrolment:');
  {
    const { svc } = build();
    const enrolled = await enrol(svc);
    const typed = await svc.addResidenceEvidence(cfg, enrolled.residentId, {
      residenceEvidence: [{ method: 'address_register_match', reportedUnit: 'KT', asOf: today() }, { method: 'agent_visit', reportedUnit: 'KT', asOf: today() }],
      decidedBy: OFFICER,
    });
    check('an answer only an outside authority can give is discarded when typed in', typed.status === 'refused' && typed.reason === 'NO_RESIDENCE_EVIDENCE');
    const unknownMethod = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [{ method: 'not_a_method' } as unknown as ResidenceEvidence], decidedBy: OFFICER });
    check('so is a method that does not exist', unknownMethod.status === 'refused' && unknownMethod.reason === 'NO_RESIDENCE_EVIDENCE');
    const none = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [], decidedBy: OFFICER });
    check('and no evidence at all is not a request', none.status === 'refused' && none.reason === 'NO_RESIDENCE_EVIDENCE');
    const claimed = await svc.addResidenceEvidence(cfg, enrolled.residentId, {
      residenceEvidence: [tenancy({ source: 'A Register That Never Answered' } as Partial<ResidenceEvidence>)],
      decidedBy: OFFICER,
    });
    check('the field that claims an authority answered is not kept', claimed.status === 'upgraded' && claimed.record.residence.source === undefined);
  }
  {
    // A method is worth what the jurisdiction says, and recency applies to what is added.
    const { svc } = build();
    const recency = config(issuerDid, { residence: { recencyDays: 90 } });
    const enrolled = await enrol(svc, recency);
    const stale = await svc.addResidenceEvidence(recency, enrolled.residentId, { residenceEvidence: [tenancy({ asOf: daysAgo(400) })], decidedBy: OFFICER });
    check('stale evidence is capped by the recency rule', stale.status === 'upgraded' && stale.to === 'RAL1', JSON.stringify(stale).slice(0, 160));
    const fresh = await svc.addResidenceEvidence(recency, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check('and fresh evidence then raises it again, to the method\'s ceiling', fresh.status === 'upgraded' && fresh.from === 'RAL1' && fresh.to === 'RAL2');
    check('each replacement is kept, oldest first', fresh.status === 'upgraded' && fresh.record.previousCredentials?.length === 2 && fresh.record.previousCredentials[0].credentialId === enrolled.record.credentialId && fresh.record.previousCredentials[1].status.supersededBy === fresh.record.credentialId);
  }
  {
    // What the record already holds counts: corroboration needs two different methods.
    const { svc } = build();
    const corroborating = config(issuerDid, {
      residence: {
        methodCeiling: { authority_attestation: 'RAL1', document: 'RAL1' },
        corroboration: { document: { ceiling: 'RAL2', with: ['authority_attestation'] } },
      },
    });
    const enrolled = await enrol(svc, corroborating, [attestation()]);
    const r = await svc.addResidenceEvidence(corroborating, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check('new evidence is evaluated with what the record already holds', r.status === 'upgraded' && r.to === 'RAL2' && r.record.residence.corroboratedBy === 'authority_attestation', JSON.stringify(r).slice(0, 200));
  }
  {
    // Old evidence re-read today may be worth less. That never lowers anybody.
    const { svc, store } = build();
    const recency = config(issuerDid, { residence: { recencyDays: 30 } });
    const enrolled = await enrol(svc, recency, [tenancy()]);
    check('a person enrolled at RAL2 on a fresh document', enrolled.record.residence.assuranceLevel === 'RAL2');
    // The same record a year on: its evidence is now stale.
    await store.save({ ...enrolled.record, residence: { ...enrolled.record.residence, asOf: daysAgo(400) } });
    const r = await svc.addResidenceEvidence(recency, enrolled.residentId, { residenceEvidence: [attestation()], decidedBy: OFFICER });
    check('whose evidence has aged is not lowered by adding weaker evidence', r.status === 'unchanged' && r.level === 'RAL2' && r.evaluated === 'RAL1', JSON.stringify(r));
    check('  and keeps the level the record states', (await store.findByResidentId(enrolled.residentId as ResidentRecord['residentId']))?.residence.assuranceLevel === 'RAL2');
  }

  console.log('\nwho it is not for:');
  {
    const { svc } = build();
    const unknown = await svc.addResidenceEvidence(cfg, 'KT-NOPE-NOPE-0', { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check('a resident id nobody holds', unknown.status === 'unknown');
  }
  for (const to of ['SUSPENDED', 'ENDED'] as const) {
    const { svc, store } = build();
    const enrolled = await enrol(svc);
    await svc.transitionRelationship(enrolled.residentId, { to, by: 'operator:Reviewer', reason: 'under review' });
    const snapshot = JSON.stringify(await store.findByResidentId(enrolled.residentId as ResidentRecord['residentId']));
    const r = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check(`a residency that is ${to}`, r.status === 'refused' && r.reason === 'RELATIONSHIP_NOT_ACTIVE', JSON.stringify(r));
    check('  and the record is untouched', JSON.stringify(await store.findByResidentId(enrolled.residentId as ResidentRecord['residentId'])) === snapshot);
  }
  for (const to of ['SUSPENDED', 'REVOKED'] as const) {
    const { svc } = build();
    const enrolled = await enrol(svc);
    await svc.transitionCredential(cfg, enrolled.residentId, { to, reason: 'reported lost', authority: 'operator:Reviewer', appealPath: 'Appeals Office' });
    const r = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check(`a credential that is ${to} is not handed back at a higher level`, r.status === 'refused' && r.reason === `CREDENTIAL_${to}`, JSON.stringify(r));
  }
  {
    const { svc, links } = build();
    const enrolled = await enrol(svc);
    const [link] = await links.linksFor(enrolled.residentId);
    await links.dispute(link.id, { by: 'operator:audit', reason: 'Identifier claimed by another person' });
    const r = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check('a person whose identity link is disputed', r.status === 'refused' && r.reason === 'IDENTITY_LINK_DISPUTED', JSON.stringify(r));
  }
  {
    const { svc } = build();
    const enrolled = await enrol(svc);
    await svc.erase(cfg, enrolled.residentId);
    const r = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check('a resident whose record was erased', r.status === 'unknown');
  }

  console.log('\nwhere delivery is a step, the replacement waits for it like any credential:');
  {
    const { svc } = build();
    const collected = config(issuerDid, { credential: { activateOn: 'first_delivery' } });
    const enrolled = await enrol(svc, collected);
    check('the first credential is ISSUED until delivered', enrolled.record.credentialStatus?.status === 'ISSUED');
    const r = await svc.addResidenceEvidence(collected, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: OFFICER });
    check('one never collected can still be replaced', r.status === 'upgraded');
    check('  and its replacement is ISSUED, not ACTIVE', r.status === 'upgraded' && r.record.credentialStatus?.status === 'ISSUED');
  }

  console.log('\nof two officers at once, exactly one credential stands:');
  {
    const { svc, store } = build();
    const enrolled = await enrol(svc);
    const [a, b] = await Promise.all([
      svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [tenancy()], decidedBy: 'operator:A' }),
      svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [tenancy({ ref: 'other' })], decidedBy: 'operator:B' }),
    ]);
    const won = [a, b].filter((r) => r.status === 'upgraded');
    const lost = [a, b].filter((r) => r.status === 'refused');
    check('one replacement stands', won.length === 1, `${a.status}/${b.status}`);
    check('the other is told the credential changed under it', lost.length === 1 && lost[0].status === 'refused' && lost[0].reason === 'CREDENTIAL_CHANGED_CONCURRENTLY');
    const after = (await store.findByResidentId(enrolled.residentId as ResidentRecord['residentId']))!;
    check('the record names the one that stands, and replaced one credential once', won[0]?.status === 'upgraded' && after.credentialId === won[0].record.credentialId && after.previousCredentials?.length === 1);
    // Three indices were taken: the enrolment's, the winner's and the loser's. Only the
    // winner's may be live.
    const live: number[] = [];
    for (const index of [0, 1, 2]) if (!(await revoked(store, index))) live.push(index);
    check('and the credential nobody was given is dead before anyone holds it', live.length === 1 && live[0] === after.statusListIndex, `live: ${live.join(',')}`);
  }

  console.log('\na replacement interrupted before it published is finished, not forgotten:');
  {
    // The record is written first and the replaced credential's bit set second. A process
    // that died in between leaves a record that names a previous credential whose bit is
    // still clear. This is that state, made by hand.
    const interrupted = async () => {
      const { svc, store } = build();
      const enrolled = await enrol(svc);
      const up = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [attestation()], decidedBy: OFFICER });
      if (up.status !== 'upgraded') throw new Error('expected an upgrade');
      const list = await store.loadStatusList('NG', 'revocation');
      list.set(enrolled.record.statusListIndex, false);
      await store.saveStatusList('NG', list, 'revocation');
      return { svc, store, enrolled };
    };
    {
      const { svc, store, enrolled } = await interrupted();
      check('(the replaced credential\'s bit is clear)', !(await revoked(store, enrolled.record.statusListIndex)));
      const next = await svc.addResidenceEvidence(cfg, enrolled.residentId, { residenceEvidence: [attestation({ ref: 'again' })], decidedBy: OFFICER });
      check('the next attempt to add evidence sets it, even one that changes nothing', next.status === 'unchanged' && (await revoked(store, enrolled.record.statusListIndex)));
    }
    {
      const { svc, store, enrolled } = await interrupted();
      const out = await svc.transitionCredential(cfg, enrolled.residentId, { to: 'SUSPENDED', reason: 'reported lost', authority: 'operator:Reviewer' });
      check('so does any decision about the current credential', out.ok && (await revoked(store, enrolled.record.statusListIndex)));
    }
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
