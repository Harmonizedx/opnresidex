// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * The persistence contract: every field a store claims to keep, kept.
 *
 * Run by `scripts/run-store-e2e.sh` against a throwaway PostgreSQL with the committed
 * migrations applied. See that script for why this exists at all.
 *
 * ## The technique that makes it worth running
 *
 * Every value written here is chosen to DIFFER FROM THE COLUMN DEFAULT. That is the point.
 *
 * Typing the write objects catches a column that does not exist -- TypeScript rejects the
 * unknown key. It cannot catch a column that is silently OMITTED, because a column with a
 * schema default is legitimately optional in Prisma's create input. An omitted defaulted column
 * takes its default, quietly overriding whatever the service decided, and everything typechecks.
 *
 * That failure has already happened here once: a write path that did not set a status column
 * landed rows as ACTIVE when the service had decided otherwise, recorded as the third of three
 * false greens under G-01. Writing non-default values and reading them back is the only way to
 * see it: if a column is dropped from the write path, the read returns the default and the
 * assertion fails.
 */
import {
  PrismaService,
  PrismaResidencyStore,
  PrismaRefusalStore,
  PrismaCaptureStore,
  PrismaOidcStore,
  PrismaIdentityLinkStore,
  PrismaDeliveryStore,
  PrismaArrivalNoticeStore,
  PrismaAuditStore,
  PrismaSelfEnrolmentStore,
  PrismaApplicationStore,
} from '../src/prisma/prisma.service';
import { EnrolmentApplication, OPEN_APPLICATION_STATUSES } from '../src/core/enrolment/application';
import { AuditLog, hashEvent } from '../src/core/audit/audit-log';
import { ArrivalNotice } from '../src/core/residency/arrival-notice';
import { IdentityLinkRegistry } from '../src/core/identity/identity-link';
import { ResidentRecord } from '../src/core/residency/ports';
import { RefusalRecord } from '../src/core/residency/refusal';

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

const ADDRESS = { lines: ['12 Ahmadu Bello Way'], postalCode: '800001', adminUnit: 'KT' };

/**
 * Deliberately non-default in every field that has a default.
 *
 * `provisional` true (default false), `residenceAssurance` RAL3 (default RAL0),
 * `residenceMethod` document (default self_declared), `bindingMethod` face_match (default
 * none), relationship SUSPENDED (default ACTIVE), credential SUSPENDED (default ACTIVE).
 */
function fullRecord(): ResidentRecord {
  return {
    id: '55555555-5555-5555-5555-555555555555',
    residentId: 'KT-FULL-0001-C' as ResidentRecord['residentId'],
    subjectRef: 'tok_store_e2e',
    countryCode: 'NG',
    subnationalUnit: 'KT',
    providerCode: 'MOCK',
    assuranceLevel: 'high',
    binding: {
      method: 'face_match',
      ref: 'match-abc',
      verifiedAt: '2026-01-02T03:04:05.000Z',
      score: 0.97,
    },
    residence: {
      assuranceLevel: 'RAL3',
      method: 'document',
      unit: 'KT',
      address: ADDRESS,
      asOf: '2026-01-01T00:00:00.000Z',
    },
    provisional: true,
    relationship: {
      type: 'FORMER_RESIDENCY',
      purpose: 'Subnational residency for service delivery',
      status: 'SUSPENDED',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2026-06-01T00:00:00.000Z',
      policyVersion: 'sha256:deadbeefdeadbeef',
      evidenceRefs: ['binding:face_match:match-abc', 'residence:document:RAL3'],
      assuranceProfileId: 'orcs:profile:high',
      issuer: 'did:web:id.katsina.gov.ng',
      decidedBy: 'automated:sha256:deadbeefdeadbeef',
      submittedBy: 'operator:Desk-9',
      decidedAt: '2026-01-01T00:00:00.000Z',
    },
    credentialStatus: {
      status: 'SUSPENDED',
      reason: 'Reported lost',
      authority: 'operator:Registrar',
      at: '2026-02-02T00:00:00.000Z',
      appealPath: 'Appeals office, 30 days',
    },
    credentialId: 'urn:uuid:cred-1',
    statusListIndex: 7,
    createdAt: '2026-01-01T00:00:00.000Z',
    person: {
      fullName: 'Amina Bello',
      givenName: 'Amina',
      familyName: 'Bello',
      dateOfBirth: '1990-04-04',
      gender: 'female',
    },
  };
}

async function main() {
  const prisma = new PrismaService();
  await prisma.$connect();
  const residency = new PrismaResidencyStore(prisma);
  const refusals = new PrismaRefusalStore(prisma);
  const oidc = new PrismaOidcStore(prisma);

  await prisma.resident.deleteMany({});
  await prisma.residencyRefusal.deleteMany({});
  await prisma.oidcStoredItem.deleteMany({});

  console.log('\n== persistence contract, against real PostgreSQL ==\n');

  console.log('a resident record survives a round trip, field for field:');
  const rec = fullRecord();
  await residency.save(rec);
  const r = await residency.findByResidentId(rec.residentId);
  check('the record loads', !!r);

  check('provisional (default false) survives as true', r?.provisional === true);
  check('assuranceLevel survives', r?.assuranceLevel === 'high');
  check('statusListIndex survives', r?.statusListIndex === 7);

  check('binding method (default none) survives', r?.binding.method === 'face_match');
  check('  binding ref survives', r?.binding.ref === 'match-abc');
  check('  binding score survives', r?.binding.score === 0.97);

  check('residence assurance (default RAL0) survives as RAL3', r?.residence.assuranceLevel === 'RAL3');
  check('  residence method (default self_declared) survives', r?.residence.method === 'document');
  check('  residence unit survives', r?.residence.unit === 'KT');
  check('  residence address survives', r?.residence.address?.lines?.[0] === ADDRESS.lines[0]);
  check('  its postcode survives', r?.residence.address?.postalCode === '800001');

  const rel = r?.relationship;
  check('relationship status (default ACTIVE) survives as SUSPENDED', rel?.status === 'SUSPENDED');
  check('  type (default GENERAL_RESIDENCY) survives as FORMER_RESIDENCY', rel?.type === 'FORMER_RESIDENCY');
  check('  purpose survives', rel?.purpose === 'Subnational residency for service delivery');
  check('  validFrom survives', rel?.validFrom === '2026-01-01T00:00:00.000Z');
  check('  validTo survives', rel?.validTo === '2026-06-01T00:00:00.000Z');
  check('  policyVersion survives', rel?.policyVersion === 'sha256:deadbeefdeadbeef');
  check('  evidenceRefs survive as an array', rel?.evidenceRefs.length === 2);
  check('  assuranceProfileId survives', rel?.assuranceProfileId === 'orcs:profile:high');
  check('  issuer survives', rel?.issuer === 'did:web:id.katsina.gov.ng');
  check('  decidedBy survives', rel?.decidedBy === 'automated:sha256:deadbeefdeadbeef');
  check('  submittedBy survives, distinct from decidedBy', rel?.submittedBy === 'operator:Desk-9');

  const cs = r?.credentialStatus;
  check('credential status (default ACTIVE) survives as SUSPENDED', cs?.status === 'SUSPENDED');
  check('  its reason survives', cs?.reason === 'Reported lost');
  check('  its authority survives', cs?.authority === 'operator:Registrar');
  check('  its appeal path survives', cs?.appealPath === 'Appeals office, 30 days');

  console.log('\nsave() updates in place rather than duplicating:');
  await residency.save({ ...r!, assuranceLevel: 'verified' });
  check('the update lands', (await residency.findByResidentId(rec.residentId))?.assuranceLevel === 'verified');
  check('  and there is still one row', (await residency.list({ countryCode: 'NG' })).total === 1);

  console.log('\nerasure destroys identity, including the address:');
  const erased = await residency.erase(rec.residentId, 'tombstone-store-e2e', new Date());
  check('the name is gone', !erased?.person.fullName);
  check('  the date of birth is gone', !erased?.person.dateOfBirth);
  check('  the ADDRESS is gone', !erased?.residence.address);
  check('  the subjectRef is tombstoned', erased?.subjectRef === 'tombstone-store-e2e');
  check('  the status-list index is KEPT, so the credential stays revocable', erased?.statusListIndex === 7);

  console.log('\na replaced credential stays answerable, and only one replacement stands (ADR-0021 s.6):');
  {
  const replaceable: ResidentRecord = {
    ...fullRecord(),
    id: '7b0f4c1e-2a3d-4e5f-8a9b-0c1d2e3f4a5b',
    residentId: 'KT-REPL-0001-1' as ResidentRecord['residentId'],
    subjectRef: 'tok_replacement',
    credentialId: 'urn:uuid:credential-one',
    statusListIndex: 21,
    credentialStatus: { status: 'ACTIVE', at: '2026-03-01T00:00:00.000Z' },
  };
  await residency.save(replaceable);
  const plain = await residency.findByResidentId(replaceable.residentId);
  check('a record whose credential was never replaced has no history', plain?.previousCredentials === undefined);
  const successor = (credentialId: string, statusListIndex: number): ResidentRecord => ({
    ...replaceable,
    credentialId,
    statusListIndex,
    credentialStatus: { status: 'ACTIVE', at: '2026-04-01T00:00:00.000Z' },
    previousCredentials: [
      {
        credentialId: 'urn:uuid:credential-one',
        statusListIndex: 21,
        status: {
          status: 'REPLACED',
          at: '2026-04-01T00:00:00.000Z',
          reason: 'Residence evidence added: RAL1 to RAL2',
          authority: 'operator:Ward-Officer-7',
          appealPath: 'Appeals office',
          supersededBy: credentialId,
        },
      },
    ],
  });
  const stale = await residency.saveIfCredential(successor('urn:uuid:credential-x', 30), 'urn:uuid:not-the-current-one');
  check('a write that expects a credential the record no longer names writes nothing', stale === null && (await residency.findByResidentId(replaceable.residentId))?.credentialId === 'urn:uuid:credential-one');
  const [firstWrite, secondWrite] = await Promise.all([
    residency.saveIfCredential(successor('urn:uuid:credential-two', 22), 'urn:uuid:credential-one'),
    residency.saveIfCredential(successor('urn:uuid:credential-three', 23), 'urn:uuid:credential-one'),
  ]);
  check('two replacements of one credential at once: exactly one is written', [firstWrite, secondWrite].filter(Boolean).length === 1);
  const replaced = await residency.findByResidentId(replaceable.residentId);
  const winner = (firstWrite ?? secondWrite)!;
  check('  and the record names that one', replaced?.credentialId === winner.credentialId && replaced?.statusListIndex === winner.statusListIndex);
  const kept = replaced?.previousCredentials?.[0];
  check('the replaced credential survives the JSON column', replaced?.previousCredentials?.length === 1 && kept?.credentialId === 'urn:uuid:credential-one' && kept.statusListIndex === 21);
  check('  with its status, reason, authority, appeal path and successor', kept?.status.status === 'REPLACED' && kept.status.authority === 'operator:Ward-Officer-7' && kept.status.appealPath === 'Appeals office' && kept.status.supersededBy === winner.credentialId && /RAL1 to RAL2/.test(kept.status.reason ?? ''));
  check('  and the current credential\'s status is its own', replaced?.credentialStatus?.status === 'ACTIVE' && replaced.credentialStatus.supersededBy === undefined && replaced.credentialStatus.reason === undefined);
  check('the current credential resolves to the person', (await residency.findByCredentialId(winner.credentialId!))?.residentId === replaceable.residentId);
  check('  and so does the replaced one', (await residency.findByCredentialId('urn:uuid:credential-one'))?.residentId === replaceable.residentId);
  check('  and one that was never issued resolves to nobody', (await residency.findByCredentialId('urn:uuid:credential-o')) === null);
  }

  console.log('\na refusal survives, and keeps both actors apart:');
  const refusal: RefusalRecord = {
    reference: 'REF-AAAA-BBBB-CCCC-DDDD-EEEE',
    countryCode: 'NG',
    subnationalUnit: 'KT',
    subjectRef: 'tok_refused',
    reason: 'PROOF_OF_RESIDENCE_REQUIRED',
    decidedBy: 'automated:sha256:cafebabe',
    submittedBy: 'operator:Desk-3',
    appealPath: 'Appeals office',
    humanReviewPath: 'Reconsideration at any enrolment centre',
    reviewStatus: 'none',
    refusedAt: '2026-03-03T00:00:00.000Z',
  };
  await refusals.save(refusal);
  const rf = await refusals.findByReference(refusal.reference);
  check('the refusal loads', !!rf);
  check('  the reason survives', rf?.reason === 'PROOF_OF_RESIDENCE_REQUIRED');
  check('  what decided survives', rf?.decidedBy === 'automated:sha256:cafebabe');
  check('  who submitted survives, separately', rf?.submittedBy === 'operator:Desk-3');
  check('  the appeal path survives', rf?.appealPath === 'Appeals office');
  check('  the human-review path survives', rf?.humanReviewPath === 'Reconsideration at any enrolment centre');
  check('  reviewStatus starts at none', rf?.reviewStatus === 'none');

  const reviewed = await refusals.recordReview(refusal.reference, {
    status: 'overturned',
    by: 'operator:Reviewer',
    at: '2026-03-04T00:00:00.000Z',
    note: 'Number mistyped at the desk',
  });
  check('a human review overturns it', reviewed?.reviewStatus === 'overturned');
  check('  the reviewer is named', reviewed?.reviewedBy === 'operator:Reviewer');
  check('  their note survives', reviewed?.reviewNote === 'Number mistyped at the desk');
  check('  and it is found by tokenized subject too', (await refusals.listBySubjectRef('tok_refused')).length === 1);

  console.log('\na referral keeps evidence, is counted, and is completed once (ADR-0016):');
  const referral = (reference: string, unit: string, expires: string): RefusalRecord => ({
    reference,
    countryCode: 'NG',
    subnationalUnit: unit,
    reason: 'NO_FOUNDATIONAL_IDENTITY',
    decidedBy: 'automated:sha256:cafebabe',
    submittedBy: 'operator:Desk-3',
    appealPath: 'Appeals office',
    reviewStatus: 'none',
    refusedAt: '2026-03-05T00:00:00.000Z',
    referral: {
      enrolmentPath: 'Enrolment centre, Katsina',
      evidence: {
        residenceEvidence: [{ method: 'authority_attestation', reportedUnit: unit, attesterType: 'ward_officer' }],
        residenceSince: '2019-04-01',
      },
      evidenceExpiresAt: expires,
    },
  });
  await refusals.save(referral('REF-1111-2222-3333-4444-5555', 'KT', '2026-09-01T00:00:00.000Z'));
  await refusals.save(referral('REF-1111-2222-3333-4444-6666', 'KT', '2026-04-01T00:00:00.000Z'));
  const rr = await refusals.findByReference('REF-1111-2222-3333-4444-5555');
  check('the referral loads with its enrolment path', rr?.referral?.enrolmentPath === 'Enrolment centre, Katsina');
  check('  the kept evidence survives the JSON column', rr?.referral?.evidence?.residenceEvidence?.[0]?.attesterType === 'ward_officer');
  check('  and what the applicant declared', rr?.referral?.evidence?.residenceSince === '2019-04-01');
  check('  the expiry survives', rr?.referral?.evidenceExpiresAt === '2026-09-01T00:00:00.000Z');
  check('an ordinary refusal has no referral half', rf?.referral === undefined);
  const before = (await refusals.referralCounts('ng')).find((c) => c.subnationalUnit === 'KT');
  check('two are counted in the unit, none completed', before?.referred === 2 && before.completed === 0);
  check('a sweep removes only what has lapsed', (await refusals.purgeLapsedEvidence('2026-05-01T00:00:00.000Z')) === 1);
  const lapsed = await refusals.findByReference('REF-1111-2222-3333-4444-6666');
  check('  the lapsed evidence is a database NULL, and the referral remains', !!lapsed && lapsed.referral?.evidence === undefined);
  check('  the other keeps its evidence', !!(await refusals.findByReference('REF-1111-2222-3333-4444-5555'))?.referral?.evidence);
  const done = await refusals.completeReferral('REF-1111-2222-3333-4444-5555', '2026-05-02T00:00:00.000Z');
  check('completing marks it and removes the evidence', done?.referral?.completedAt === '2026-05-02T00:00:00.000Z' && done.referral.evidence === undefined);
  check('  a second completion is refused', (await refusals.completeReferral('REF-1111-2222-3333-4444-5555', '2026-05-03T00:00:00.000Z')) === null);
  check('  an ordinary refusal cannot be completed', (await refusals.completeReferral(refusal.reference, '2026-05-03T00:00:00.000Z')) === null);
  const after = (await refusals.referralCounts()).find((c) => c.subnationalUnit === 'KT');
  check('the count now shows one completed of two', after?.referred === 2 && after.completed === 1);

  console.log('\nan enrolment capture survives, merges, and is removed (ADR-0005):');
  const captures = new PrismaCaptureStore(prisma);
  await prisma.enrolmentCapture.deleteMany({});
  check('a resident with no capture reads as none', (await captures.find('KT-CAP-1')) === null);
  const portrait = {
    mime: 'image/jpeg' as const,
    data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(40_000, 9)]).toString('base64'),
    legalBasisRef: 'KTSG-DPA-2026-014',
    capturedAt: '2026-03-06T00:00:00.000Z',
    capturedBy: 'operator:Desk-3',
  };
  const first = await captures.upsert('KT-CAP-1', { attributes: { ward: 'W1', occupation: 'Farmer' }, portrait }, 'operator:Desk-3', '2026-03-06T00:00:00.000Z');
  check('attributes survive the JSON column', first.attributes.ward === 'W1' && first.attributes.occupation === 'Farmer');
  const loaded = await captures.find('KT-CAP-1');
  check('the photograph survives, byte for byte', loaded?.portrait?.data === portrait.data && loaded.portrait.mime === 'image/jpeg');
  check('  with its legal basis, time and who captured it', loaded?.portrait?.legalBasisRef === 'KTSG-DPA-2026-014' && loaded.portrait.capturedAt === '2026-03-06T00:00:00.000Z' && loaded.portrait.capturedBy === 'operator:Desk-3');
  const merged = await captures.upsert('KT-CAP-1', { attributes: { occupation: 'Trader' } }, 'operator:Desk-4', '2026-03-07T00:00:00.000Z');
  check('a correction merges and leaves the rest', merged.attributes.occupation === 'Trader' && merged.attributes.ward === 'W1' && !!merged.portrait);
  check('  and says who changed it last', merged.updatedBy === 'operator:Desk-4' && merged.updatedAt === '2026-03-07T00:00:00.000Z');
  const [a, b] = await Promise.all([
    captures.upsert('KT-CAP-1', { attributes: { lga: 'DR' } }, 'operator:A', '2026-03-08T00:00:00.000Z'),
    captures.upsert('KT-CAP-1', { attributes: { pollingUnit: 'PU-002' } }, 'operator:B', '2026-03-08T00:00:01.000Z'),
  ]);
  const both = await captures.find('KT-CAP-1');
  check('two corrections at once to different fields both land', !!a && !!b && both?.attributes.lga === 'DR' && both.attributes.pollingUnit === 'PU-002', JSON.stringify(both?.attributes));
  check('one portrait is counted', (await captures.countPortraits()) === 1);
  check('the portrait can be removed alone', (await captures.removePortrait('KT-CAP-1', 'operator:Desk-4', '2026-03-09T00:00:00.000Z')) === true);
  const withoutPortrait = await captures.find('KT-CAP-1');
  check('  leaving the attributes', withoutPortrait?.portrait === undefined && withoutPortrait?.attributes.ward === 'W1' && (await captures.countPortraits()) === 0);
  check('  and removing it twice reports there was none', (await captures.removePortrait('KT-CAP-1', 'operator:Desk-4', '2026-03-09T00:00:00.000Z')) === false);
  check('the whole capture is removed on erasure', (await captures.remove('KT-CAP-1')) === true && (await captures.find('KT-CAP-1')) === null);
  check('  and removing nothing reports nothing', (await captures.remove('KT-CAP-1')) === false);

  console.log('\nOIDC provider state survives, including the consumed marker:');
  const now = new Date();
  await oidc.upsert({
    name: 'AuthorizationCode',
    id: 'code-1',
    payload: { foo: 'bar', grantId: 'g1' },
    grantId: 'g1',
    uid: 'u1',
    userCode: 'ABCD',
    expiresAt: new Date(now.getTime() + 600_000),
  });
  const item = await oidc.find('AuthorizationCode', 'code-1', now);
  check('the item loads', !!item);
  check('  its payload survives', (item?.payload as any)?.foo === 'bar');
  check('  grantId is indexed out of the payload', item?.grantId === 'g1');
  check('  found by uid', (await oidc.findByUid('AuthorizationCode', 'u1', now))?.id === 'code-1');
  check('  found by userCode', (await oidc.findByUserCode('AuthorizationCode', 'ABCD', now))?.id === 'code-1');
  await oidc.consume('AuthorizationCode', 'code-1', now);
  check('consume marks it', !!(await oidc.find('AuthorizationCode', 'code-1', now))?.consumedAt);
  await oidc.upsert({
    name: 'AuthorizationCode',
    id: 'code-1',
    payload: { foo: 'bar2' },
    expiresAt: new Date(now.getTime() + 600_000),
  });
  check('  and a re-upsert does NOT clear it (a spent code stays spent)',
    !!(await oidc.find('AuthorizationCode', 'code-1', now))?.consumedAt);
  const expired = new Date(now.getTime() + 700_000);
  check('an expired item is not returned', (await oidc.find('AuthorizationCode', 'code-1', expired)) === null);
  check('  and the sweep removes it', (await oidc.purgeExpired(expired)) >= 1);

  console.log('\nIdentity links (ORCS §11) round-trip every column, and the registry runs unchanged on Postgres:');
  const linkStore = new PrismaIdentityLinkStore(prisma);
  const links = new IdentityLinkRegistry(linkStore);
  const l1 = await links.link({ personRef: 'KT-STORE-0001-1', identifierType: 'NIN', identifierRef: 'nin:store-a', by: 'operator:desk', evidenceRefs: ['foundational:NIN'], foundational: true, at: '2026-04-01T00:00:00.000Z' });
  check('a link saves and loads', l1.ok && (await linkStore.findLink(l1.ok ? l1.link.id : ''))?.status === 'ACTIVE');
  check('  identifierType is lower-cased and foundational survives', l1.ok && l1.link.identifierType === 'nin' && (await linkStore.findLink(l1.link.id))?.foundational === true);
  check('  evidence survives as an array', l1.ok && (await linkStore.findLink(l1.link.id))?.evidenceRefs.join() === 'foundational:NIN');
  check('  the current link is found by identifier', (await linkStore.findCurrentByIdentifier('nin:store-a'))?.personRef === 'KT-STORE-0001-1');
  const linkId = l1.ok ? l1.link.id : '';
  const d = await links.dispute(linkId, { by: 'operator:audit', reason: 'contested', at: '2026-04-02T00:00:00.000Z' });
  const dl = await linkStore.findLink(linkId);
  check('a dispute round-trips', d.ok && dl?.status === 'DISPUTED' && dl.dispute?.raisedBy === 'operator:audit' && dl.dispute.reason === 'contested');
  check('  a disputed link is still the current one for the identifier', (await linkStore.findCurrentByIdentifier('nin:store-a'))?.id === linkId);
  await links.resolveDispute(linkId, { by: 'operator:supervisor', resolution: 'verified', at: '2026-04-03T00:00:00.000Z' });
  const rl = await linkStore.findLink(linkId);
  check('  resolution fields survive', rl?.status === 'ACTIVE' && rl.dispute?.resolvedBy === 'operator:supervisor' && rl.dispute.resolution === 'verified' && rl.dispute.resolvedAt === '2026-04-03T00:00:00.000Z');
  const relinked = await links.relink(linkId, { toPersonRef: 'KT-STORE-0002-2', by: 'operator:supervisor', reason: 'adjudicated', evidenceRefs: ['case:1'], at: '2026-04-04T00:00:00.000Z' });
  const closed = await linkStore.findLink(linkId);
  check('a relink closes the source with operation RELINK', relinked.ok && closed?.status === 'UNLINKED' && closed.unlinked?.operation === 'RELINK' && closed.unlinked.reason === 'adjudicated');
  check('  supersedes / supersededBy chain both ways', relinked.ok && closed?.supersededBy === relinked.to.id && (await linkStore.findLink(relinked.to.id))?.supersedes === linkId);
  check('  the closed link is no longer current, the new one is', (await linkStore.findCurrentByIdentifier('nin:store-a'))?.id === (relinked.ok ? relinked.to.id : ''));
  check('  listByPerson returns the closed link for the old person', (await linkStore.listByPerson('KT-STORE-0001-1')).some((l) => l.id === linkId));
  const m = await links.merge({ survivorRef: 'KT-STORE-0003-3', duplicateRef: 'KT-STORE-0002-2', by: 'operator:admin', reason: 'duplicate', at: '2026-04-05T00:00:00.000Z' });
  const ml = await linkStore.findMerge(m.ok ? m.merge.id : '');
  check('a merge saves with its moved pairs as JSON', m.ok && ml?.moved.length === 1 && ml.moved[0].from === (relinked.ok ? relinked.to.id : '') && ml.split === undefined);
  check('  mergeId is on the survivor link', m.ok && (await linkStore.findLink(m.merge.moved[0].to))?.mergeId === m.merge.id);
  const sp = await links.split(m.ok ? m.merge.id : '', { by: 'operator:admin', reason: 'not the same', at: '2026-04-06T00:00:00.000Z' });
  const sl = await linkStore.findMerge(m.ok ? m.merge.id : '');
  check('a split saves onto the merge', sp.ok && sl?.split?.by === 'operator:admin' && sl.split.restored.length === 1);
  check('  the identifier is back with the duplicate', (await linkStore.findCurrentByIdentifier('nin:store-a'))?.personRef === 'KT-STORE-0002-2');
  const ev = await linkStore.listEvents({ personRef: 'KT-STORE-0002-2' });
  check('events read back in order with a database-assigned seq', ev.length >= 3 && ev.every((e, i) => i === 0 || e.seq > ev[i - 1].seq) && ev.map((e) => e.operation).includes('SPLIT'));
  check('  from/to person refs survive on a move', ev.some((e) => e.operation === 'RELINK' && e.fromPersonRef === 'KT-STORE-0001-1' && e.toPersonRef === 'KT-STORE-0002-2'));
  const byLink = await links.history(linkId);
  check('  a link\'s history includes the move that closed it', byLink.length === 4 && byLink.map((e) => e.operation).join(',') === 'LINK,DISPUTE,DISPUTE_RESOLVED,RELINK');

  console.log('\nCredential deliveries append, read back in order, and count without identifiers:');
  const deliveries = new PrismaDeliveryStore(prisma);
  const rid = 'KT-STORE-DELIV-1';
  await deliveries.append({ id: 'd-store-1', residentId: rid, countryCode: 'NG', credentialId: 'urn:cred:1', channel: 'sms_link', status: 'pending', at: '2026-05-01T10:00:00.000Z', by: 'operator:desk', evidenceRef: 'msg:1' });
  await deliveries.append({ id: 'd-store-2', residentId: rid, countryCode: 'NG', channel: 'agent_handover', status: 'failed', at: '2026-05-02T10:00:00.000Z', by: 'operator:field', failureReason: 'not at home' });
  await deliveries.append({ id: 'd-store-3', residentId: rid, countryCode: 'NG', credentialId: 'urn:cred:1', channel: 'agent_handover', status: 'delivered', at: '2026-05-03T10:00:00.000Z', by: 'operator:field' });
  const evs = await deliveries.listByResident(rid);
  check('three events read back, oldest first', evs.length === 3 && evs.map((e) => e.status).join(',') === 'pending,failed,delivered');
  check('  every column survives', evs[0].credentialId === 'urn:cred:1' && evs[0].evidenceRef === 'msg:1' && evs[0].by === 'operator:desk' && evs[1].failureReason === 'not at home' && evs[0].at === '2026-05-01T10:00:00.000Z');
  check('  absent optionals read back absent, not null', evs[1].credentialId === undefined && evs[1].evidenceRef === undefined);
  const counts = await deliveries.counts('NG');
  check('counts group by channel then status', counts.agent_handover?.failed === 1 && counts.agent_handover?.delivered === 1 && counts.sms_link?.pending === 1);
  check('  and are empty for a country with none', Object.keys(await deliveries.counts('XX')).length === 0);

  console.log('\nArrival notices: both directions, replaced in place, found by what the sweep needs:');
  const notices = new PrismaArrivalNoticeStore(prisma);
  const inbound: ArrivalNotice = {
    id: 'urn:uuid:notice-in-1', direction: 'inbound', peerDid: 'did:web:id.kano.gov.ng', peerName: 'Kano',
    credentialId: 'urn:uuid:cred-1', presentationHash: 'h'.repeat(43), presentedAt: '2026-10-13T08:30:00.000Z',
    registeredAt: '2026-10-13T08:45:00.000Z', at: '2026-10-13T09:00:00.000Z', residentId: 'KT-STORE-0001-A', countryCode: 'NG',
    rule: 'suspend', graceDays: 3, effectiveAt: '2026-10-16T09:00:00.000Z', status: 'pending', conflict: true, notice: 'a.b.c',
  };
  await notices.save(inbound);
  await notices.save({ ...inbound, id: 'urn:uuid:notice-in-2', rule: 'none', graceDays: 0, effectiveAt: undefined, status: 'noted', conflict: false, at: '2026-10-13T09:05:00.000Z' });
  await notices.save({ id: 'urn:uuid:notice-out-1', direction: 'outbound', peerDid: 'did:web:id.katsina.gov.ng', credentialId: 'urn:uuid:cred-9', presentationHash: 'k'.repeat(43), presentedAt: '2026-10-13T10:00:00.000Z', registeredAt: '2026-10-13T10:10:00.000Z', at: '2026-10-13T10:11:00.000Z', countryCode: 'NG', status: 'failed', conflict: false, attempts: 1, lastAttemptAt: '2026-10-13T10:11:00.000Z', deliveryDetail: 'ECONNREFUSED', notice: 'x.y.z' });
  const back = await notices.findById('urn:uuid:notice-in-1');
  check('an inbound notice reads back whole', !!back && back.rule === 'suspend' && back.graceDays === 3 && back.effectiveAt === '2026-10-16T09:00:00.000Z' && back.conflict === true && back.residentId === 'KT-STORE-0001-A' && back.notice === 'a.b.c' && back.peerName === 'Kano');
  check('  absent optionals read back absent, not null', back?.appliedAt === undefined && back?.resolution === undefined && back?.attempts === 0);
  check('nothing is due before the grace period runs', (await notices.due('2026-10-16T08:59:59.000Z')).length === 0);
  check('  and exactly the pending one is due after it', (await notices.due('2026-10-16T09:00:00.000Z')).map((n) => n.id).join() === 'urn:uuid:notice-in-1');
  await notices.save({ ...inbound, status: 'applied', appliedAt: '2026-10-16T09:00:01.000Z', appliedTransition: 'SUSPENDED' });
  const applied = await notices.findById('urn:uuid:notice-in-1');
  check('saving again replaces the row in place', applied?.status === 'applied' && applied?.appliedTransition === 'SUSPENDED' && (await notices.due('2026-10-20T00:00:00.000Z')).length === 0);
  const failed = await notices.failedOutbound();
  check('failed outbound notices are found for retry, with their attempt count', failed.length === 1 && failed[0].id === 'urn:uuid:notice-out-1' && failed[0].attempts === 1 && failed[0].deliveryDetail === 'ECONNREFUSED');
  const byResident = await notices.list({ residentId: 'KT-STORE-0001-A' });
  check('listing filters by resident and comes oldest first', byResident.total === 2 && byResident.items.map((n) => n.id).join() === 'urn:uuid:notice-in-1,urn:uuid:notice-in-2');
  check('  and by direction and status', (await notices.list({ direction: 'outbound', status: 'failed' })).total === 1 && (await notices.list({ direction: 'inbound', status: 'noted' })).total === 1);
  const credRec = fullRecord();
  credRec.id = '66666666-6666-6666-6666-666666666666';
  credRec.residentId = 'KT-CRED-0001-C' as ResidentRecord['residentId'];
  credRec.subjectRef = 'subject-ref-credential-lookup';
  credRec.credentialId = 'urn:uuid:lookup-cred-1';
  await residency.save(credRec);
  const byCredential = await residency.findByCredentialId('urn:uuid:lookup-cred-1');
  check('a record is found by the credential it carries, which is all a notice names', byCredential?.residentId === 'KT-CRED-0001-C' && (await residency.findByCredentialId('urn:uuid:nobody')) === null);

  console.log('\nThe audit chain verifies after a round trip through jsonb (ADR-0020):');
  const auditStore = new PrismaAuditStore(prisma);
  const audit = new AuditLog(auditStore);
  await audit.record({ action: 'residency.issue', actor: 'operator:store', outcome: 'success' });
  // Longest key first: jsonb returns these in the opposite order to the one written.
  await audit.record({
    action: 'residency.issue',
    actor: 'operator:store',
    target: 'KT-STORE-0001-A',
    countryCode: 'NG',
    outcome: 'failure',
    metadata: { subnationalUnit: 'KT', bindingMethod: 'none', status: 'rejected', reason: 'X', nested: { zz: 1, a: [{ kk: 1, b: 2 }] } },
  });
  const stored = await auditStore.all();
  check(
    'PostgreSQL really does return the keys in another order',
    JSON.stringify(Object.keys(stored[1].metadata ?? {})) !== JSON.stringify(['subnationalUnit', 'bindingMethod', 'status', 'reason', 'nested']),
    JSON.stringify(Object.keys(stored[1].metadata ?? {})),
  );
  check('events are stored under the current hash version, not the column default', stored.every((e) => e.hashVersion === 2));
  const verified = await audit.verifyChain();
  check('and the chain verifies', verified.ok === true && verified.length === 2 && verified.legacy === 0, JSON.stringify(verified));

  // A row as a deployment that predates the fix holds it: hashed over the written order,
  // no version. Written through Prisma WITHOUT hashVersion, so the column default applies.
  const head = stored[1];
  const legacyBase = {
    seq: 2,
    id: 'store-e2e-legacy-event',
    timestamp: '2026-08-01T00:00:00.000Z',
    action: 'admin.read' as const,
    actor: 'operator:legacy',
    outcome: 'success' as const,
    metadata: { status: 'ok', subnationalUnit: 'KT', reason: 'none' },
    prevHash: head.hash,
  };
  await prisma.auditEvent.create({
    data: {
      seq: legacyBase.seq,
      eventId: legacyBase.id,
      timestamp: new Date(legacyBase.timestamp),
      action: legacyBase.action,
      actor: legacyBase.actor,
      outcome: legacyBase.outcome,
      metadata: legacyBase.metadata,
      prevHash: legacyBase.prevHash,
      hash: hashEvent(legacyBase),
    },
  });
  const withLegacy = await auditStore.all();
  check('a row written without a version reads back as version 1', withLegacy[2].hashVersion === 1);
  check('  and no longer re-hashes in the order the database returns', hashEvent({ ...withLegacy[2] }) !== withLegacy[2].hash);
  const legacyVerified = await audit.verifyChain();
  check('a chain holding a pre-fix event verifies', legacyVerified.ok === true && legacyVerified.legacy === 1 && legacyVerified.legacyUnverifiable === 0, JSON.stringify(legacyVerified));
  await audit.record({ action: 'admin.read', actor: 'operator:store', outcome: 'success', metadata: { zz: 1, a: 2 } });
  check('  and a new event chains onto it', (await audit.verifyChain()).ok === true);
  await prisma.auditEvent.update({ where: { seq: 2 }, data: { metadata: { status: 'ok', subnationalUnit: 'KT', reason: 'edited' } } });
  const legacyTampered = await audit.verifyChain();
  check('editing that pre-fix event in the database is detected', legacyTampered.ok === false && legacyTampered.brokenAtSeq === 2, JSON.stringify(legacyTampered));
  await prisma.auditEvent.update({ where: { seq: 2 }, data: { metadata: legacyBase.metadata } });
  await prisma.auditEvent.update({ where: { seq: 1 }, data: { metadata: { subnationalUnit: 'KT', bindingMethod: 'none', status: 'issued', reason: 'X', nested: { zz: 1, a: [{ kk: 1, b: 2 }] } } } });
  const currentTampered = await audit.verifyChain();
  check('  and so is editing a current one', currentTampered.ok === false && currentTampered.brokenAtSeq === 1, JSON.stringify(currentTampered));
  console.log('\nSelf-enrolment (ADR-0019): a pending enrolment is single-use, and attempts outlive it:');
  const selfEnrolment = new PrismaSelfEnrolmentStore(prisma);
  const t0 = new Date('2026-12-01T09:00:00.000Z');
  const pending = {
    referenceHash: 'a'.repeat(64),
    identifierHash: 'b'.repeat(64),
    countryCode: 'NG',
    subnationalUnit: 'KT',
    sourceRef: 'source-txn-1',
    createdAt: t0.toISOString(),
    expiresAt: new Date(t0.getTime() + 600_000).toISOString(),
  };
  await selfEnrolment.put(pending);
  // A decoy: the source issued no challenge. `sourceRef` has to read back as null, not ''.
  await selfEnrolment.put({ ...pending, referenceHash: 'c'.repeat(64), sourceRef: null });
  check('unexpired enrolments are counted', (await selfEnrolment.countPending(t0)) === 2);
  check('  and stop counting once they expire', (await selfEnrolment.countPending(new Date(t0.getTime() + 600_000))) === 0);
  const race = await Promise.all([selfEnrolment.take(pending.referenceHash), selfEnrolment.take(pending.referenceHash)]);
  const winners = race.filter((r) => r !== null);
  check('two concurrent takes of one reference: exactly one finds it', winners.length === 1, String(winners.length));
  check('  and it reads back whole', JSON.stringify(winners[0]) === JSON.stringify(pending), JSON.stringify(winners[0]));
  check('  a third take finds nothing', (await selfEnrolment.take(pending.referenceHash)) === null);
  const decoy = await selfEnrolment.take('c'.repeat(64));
  check('a decoy reads back with a null source reference', decoy !== null && decoy.sourceRef === null, JSON.stringify(decoy));
  check('a reference never issued is a miss, not a fault', (await selfEnrolment.take('d'.repeat(64))) === null);
  await selfEnrolment.recordAttempt(pending.identifierHash, new Date(t0.getTime() - 25 * 3600_000));
  await selfEnrolment.recordAttempt(pending.identifierHash, t0);
  await selfEnrolment.recordAttempt(pending.identifierHash, new Date(t0.getTime() + 1000));
  await selfEnrolment.recordAttempt('e'.repeat(64), t0);
  const dayBefore = new Date(t0.getTime() - 24 * 3600_000);
  check('attempts are counted per identifier, within the window', (await selfEnrolment.countAttempts(pending.identifierHash, dayBefore)) === 2);
  check('  and survive the enrolment they belonged to being used', (await selfEnrolment.countPending(t0)) === 0);
  await selfEnrolment.put({ ...pending, referenceHash: 'f'.repeat(64), expiresAt: t0.toISOString() });
  const purged = await selfEnrolment.purge(new Date(t0.getTime() + 1), dayBefore);
  check('the sweep removes expired enrolments and attempts too old to count', purged === 2, String(purged));
  check('  and leaves the attempts that still count', (await selfEnrolment.countAttempts(pending.identifierHash, dayBefore)) === 2);

  console.log('\nEnrolment applications (ADR-0021): every column, and one officer per decision:');
  const applicationStore = new PrismaApplicationStore(prisma);
  // Compared with keys sorted: `jsonb` returns an object's keys in its own order, and the
  // property under test is what the row says, not the order it says it in.
  const canon = (v: unknown): string =>
    JSON.stringify(v, (_k, x) =>
      x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
        : x,
    );
  const a0 = new Date('2026-12-01T09:00:00.000Z');
  // Non-default and non-empty in every optional column, so a dropped one is seen.
  const application: EnrolmentApplication = {
    id: '77777777-7777-7777-7777-777777777777',
    referenceHash: '1'.repeat(64),
    identifierHash: '2'.repeat(64),
    countryCode: 'NG',
    subnationalUnit: 'KT',
    status: 'SUBMITTED',
    residenceSince: '2024-03-01',
    intentToReside: false,
    residenceMode: 'reference_address',
    address: { lines: ['12 Ahmadu Bello Way', 'Rigasa'], postalCode: '800001', adminUnit: 'KT' },
    contactHash: '3'.repeat(64),
    contactCiphertext: 'v1.iv.tag.ct',
    submittedAt: a0.toISOString(),
    updatedAt: a0.toISOString(),
    expiresAt: new Date(a0.getTime() + 30 * 86_400_000).toISOString(),
    history: [{ status: 'SUBMITTED', by: 'applicant', at: a0.toISOString() }],
  };
  await applicationStore.create(application);
  const readBack = await applicationStore.findById(application.id);
  check('an application reads back whole', canon(readBack) === canon(application), canon(readBack));
  check('  `intentToReside: false` is kept as false, not dropped', readBack?.intentToReside === false);
  check('it is found by the hash of its reference', (await applicationStore.findByReferenceHash('1'.repeat(64)))?.id === application.id);
  check('  and an unknown hash finds nothing', (await applicationStore.findByReferenceHash('9'.repeat(64))) === null);
  const bare: EnrolmentApplication = {
    id: '88888888-8888-8888-8888-888888888888',
    referenceHash: '4'.repeat(64),
    identifierHash: '5'.repeat(64),
    countryCode: 'NG',
    subnationalUnit: 'KD',
    status: 'SUBMITTED',
    submittedAt: new Date(a0.getTime() + 1000).toISOString(),
    updatedAt: new Date(a0.getTime() + 1000).toISOString(),
    expiresAt: new Date(a0.getTime() + 60_000).toISOString(),
    history: [{ status: 'SUBMITTED', by: 'applicant', at: new Date(a0.getTime() + 1000).toISOString() }],
  };
  await applicationStore.create(bare);
  const bareBack = await applicationStore.findById(bare.id);
  check('absent optionals read back absent, not null', canon(bareBack) === canon(bare), canon(bareBack));
  check('open applications are counted until they expire', (await applicationStore.countOpen(a0)) === 2 && (await applicationStore.countOpen(new Date(a0.getTime() + 61_000))) === 1);
  const queue = await applicationStore.list({ countryCode: 'NG', status: 'SUBMITTED' });
  check('the queue comes oldest first', queue.total === 2 && queue.items.map((x) => x.id).join() === `${application.id},${bare.id}`);
  check('  and filters by unit', (await applicationStore.list({ subnationalUnit: 'KD' })).items.map((x) => x.id).join() === bare.id);

  const at1 = new Date(a0.getTime() + 5000).toISOString();
  const taken = await applicationStore.transition(application.id, ['SUBMITTED'], {
    status: 'UNDER_REVIEW',
    event: { status: 'UNDER_REVIEW', by: 'operator:Officer A', at: at1 },
  });
  check('a transition moves the state and appends to the history in one step', taken?.status === 'UNDER_REVIEW' && taken.history.length === 2 && taken.history[1].by === 'operator:Officer A' && taken.updatedAt === at1, JSON.stringify(taken?.history));
  check('  a transition from a state it is not in changes nothing', (await applicationStore.transition(application.id, ['SUBMITTED'], { status: 'REJECTED', event: { status: 'REJECTED', by: 'x', at: at1 } })) === null);
  const at2 = new Date(a0.getTime() + 9000).toISOString();
  const raced = await Promise.all(
    ['operator:Officer A', 'operator:Officer B'].map((by) =>
      applicationStore.transition(application.id, OPEN_APPLICATION_STATUSES, {
        status: 'APPROVED',
        residentId: 'KT-APPL-0001-A',
        event: { status: 'APPROVED', by, at: at2 },
      }),
    ),
  );
  check('two officers deciding at once: exactly one succeeds', raced.filter((r) => r !== null).length === 1, String(raced.filter((r) => r !== null).length));
  const decided = await applicationStore.findById(application.id);
  check('  the decision is recorded once, with the resident', decided?.status === 'APPROVED' && decided.residentId === 'KT-APPL-0001-A' && decided.history.filter((e) => e.status === 'APPROVED').length === 1);
  check('  and the claims are untouched by it', decided?.residenceSince === '2024-03-01' && decided.address?.lines.length === 2 && decided.contactHash === '3'.repeat(64));
  // A claim: what an approval holds while its enrolment runs.
  const held: EnrolmentApplication = { ...bare, id: '99999999-9999-9999-9999-999999999999', referenceHash: '6'.repeat(64), expiresAt: new Date(a0.getTime() + 86_400_000).toISOString() };
  await applicationStore.create(held);
  const c0 = new Date(a0.getTime() + 10_000);
  const claims = await Promise.all(
    ['token-a', 'token-b'].map((token) =>
      applicationStore.claim(held.id, OPEN_APPLICATION_STATUSES, { token, now: c0, until: new Date(c0.getTime() + 120_000) }),
    ),
  );
  check('two officers claiming at once: exactly one holds it', claims.filter(Boolean).length === 1, JSON.stringify(claims));
  const holder = claims[0] ? 'token-a' : 'token-b';
  const other = claims[0] ? 'token-b' : 'token-a';
  const c1 = new Date(c0.getTime() + 1000).toISOString();
  check('while it is held, nobody else can move it', (await applicationStore.transition(held.id, OPEN_APPLICATION_STATUSES, { status: 'REJECTED', event: { status: 'REJECTED', by: 'x', at: c1 } })) === null);
  check('  not with the wrong token either', (await applicationStore.transition(held.id, OPEN_APPLICATION_STATUSES, { status: 'REJECTED', event: { status: 'REJECTED', by: 'x', at: c1 }, lockToken: other })) === null);
  check('  and the expiry sweep leaves it alone', (await applicationStore.expire(new Date(a0.getTime() + 20_000))) === 0);
  await applicationStore.release(held.id, other);
  check('releasing with the wrong token releases nothing', !(await applicationStore.claim(held.id, OPEN_APPLICATION_STATUSES, { token: 'token-c', now: new Date(c0.getTime() + 2000), until: new Date(c0.getTime() + 60_000) })));
  const byHolder = await applicationStore.transition(held.id, OPEN_APPLICATION_STATUSES, { status: 'UNDER_REVIEW', event: { status: 'UNDER_REVIEW', by: 'operator:Holder', at: c1 }, lockToken: holder });
  check('the holder completes its transition, which gives the claim up', byHolder?.status === 'UNDER_REVIEW' && (await applicationStore.claim(held.id, OPEN_APPLICATION_STATUSES, { token: 'token-d', now: new Date(c0.getTime() + 3000), until: new Date(c0.getTime() + 5000) })));
  check('a claim that lapsed no longer holds', await applicationStore.claim(held.id, OPEN_APPLICATION_STATUSES, { token: 'token-e', now: new Date(c0.getTime() + 6000), until: new Date(c0.getTime() + 7000) }));
  await applicationStore.release(held.id, 'token-e');
  check('  and a released one can be claimed at once', await applicationStore.claim(held.id, OPEN_APPLICATION_STATUSES, { token: 'token-f', now: new Date(c0.getTime() + 6500), until: new Date(c0.getTime() + 6600) }));
  check('a decided application cannot be claimed', !(await applicationStore.claim(application.id, OPEN_APPLICATION_STATUSES, { token: 'token-g', now: c0, until: new Date(c0.getTime() + 1000) })));
  const heldBack = await applicationStore.findById(held.id);
  check('none of that shows on the application', heldBack !== null && !('lockToken' in heldBack) && !('lockedUntil' in heldBack));

  const expiredCount = await applicationStore.expire(new Date(a0.getTime() + 61_000));
  const expiredRow = await applicationStore.findById(bare.id);
  check('the expiry sweep marks only what is open and past its time', expiredCount === 1 && expiredRow?.status === 'EXPIRED' && expiredRow.history.at(-1)?.by === 'system', `${expiredCount} ${expiredRow?.status}`);
  check('  and leaves a decided application alone', (await applicationStore.findById(application.id))?.status === 'APPROVED');
  const rejectedWithRef = await applicationStore.transition(bare.id, ['EXPIRED'], {
    status: 'EXPIRED',
    refusalReference: 'REF-AAAA-BBBB-CCCC-DDDD-EEEE',
    event: { status: 'EXPIRED', by: 'system', at: at2, note: 'n' },
  });
  check('a refusal reference is kept when one is set', rejectedWithRef?.refusalReference === 'REF-AAAA-BBBB-CCCC-DDDD-EEEE');

  // Address checks begun for an application (ADR-0025). Appended in the transition's own
  // statement, like the history, and absent until one is begun.
  check('an application nobody began a check for has none', rejectedWithRef !== null && !('addressChecks' in rejectedWithRef));
  const firstCheck = { authorityId: 'door-visit', authority: 'Field Verification Service', kind: 'agent_visit' as const, reference: 'VISIT-1', startedAt: at2 };
  const withCheck = await applicationStore.transition(bare.id, ['EXPIRED'], {
    status: 'EXPIRED',
    addressChecks: [firstCheck],
    event: { status: 'EXPIRED', by: 'system', at: at2, note: 'ADDRESS_CHECK_STARTED' },
  });
  check('a check begun in a transition is kept', withCheck?.addressChecks?.length === 1 && withCheck.addressChecks[0].reference === 'VISIT-1', JSON.stringify(withCheck?.addressChecks));
  const withSecond = await applicationStore.transition(bare.id, ['EXPIRED'], {
    status: 'EXPIRED',
    addressChecks: [{ ...firstCheck, authorityId: 'presence', reference: 'OBS-2' }],
    event: { status: 'EXPIRED', by: 'system', at: at2, note: 'ADDRESS_CHECK_STARTED' },
  });
  check('  a second is appended, not written over the first', withSecond?.addressChecks?.map((c) => c.reference).join() === 'VISIT-1,OBS-2');
  const untouched = await applicationStore.transition(bare.id, ['EXPIRED'], {
    status: 'EXPIRED',
    event: { status: 'EXPIRED', by: 'system', at: at2, note: 'n' },
  });
  check('  and a transition that begins none leaves them as they were', untouched?.addressChecks?.length === 2);
  check('  they read back from the row', (await applicationStore.findById(bare.id))?.addressChecks?.length === 2);

  await prisma.$disconnect();
  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});