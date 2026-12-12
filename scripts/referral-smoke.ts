// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * An applicant with no foundational identifier is referred, counted, and not made to start
 * again (ADR-0016).
 *
 * The register is keyed on a verified identifier, so a person without one cannot be enrolled.
 * Three things are asserted about what happens instead.
 *
 * **The referral is a record.** It has a reference, a reason of its own, the appeal path and
 * where the identifier is obtained. No person record exists and no credential is issued.
 *
 * **The evidence is kept, and only the evidence.** What the person brought is held against
 * the reference alone -- no identifier, nothing outside the fields evidence defines -- for the
 * period the jurisdiction set, and is removed when used or when the period ends.
 *
 * **The return visit completes it.** `issue()` with the reference counts the kept evidence as
 * if supplied that day, and is held to the same policy: it can still be refused.
 */
import { InMemoryStore } from '../src/core/residency/ports';
import {
  InMemoryRefusalStore,
  NO_FOUNDATIONAL_IDENTITY,
  RefusalRecord,
  countReferrals,
  publishableReferrals,
  withoutLapsedEvidence,
} from '../src/core/residency/refusal';
import { isAutomatedDecider } from '../src/core/residency/decision-mode';
import { ResidencyService } from '../src/core/residency/residency-service';
import { ProviderRegistry } from '../src/core/foundational/registry';
import { VcIssuer } from '../src/core/credentials/vc-issuer';
import { KeyStore } from '../src/core/credentials/keystore';
import { didKeyFromJwk } from '../src/core/credentials/did';
import { parseCountryConfig, CountryConfig } from '../src/core/config/country-config';
import { buildDefaultAssuranceRegistry } from '../src/core/assurance/profiles';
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
const NIN_MATCHES = '12345678940';
const OTHER_NIN_MATCHES = '12345678942';

function config(issuerDid: string, referral?: Record<string, unknown>): CountryConfig {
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
        required: true,
        targetLevel: 'RAL2',
        acceptedMethods: ['authority_attestation'],
        unitMatchRequired: true,
      },
      ...(referral ? { referral } : {}),
    },
    credential: {
      issuerDid,
      issuerName: 'Katsina State Residency Authority',
      type: 'StateResidencyCredential',
      validityDays: 365,
      context: ['https://www.w3.org/ns/credentials/v2'],
      appealPath: 'Katsina Residency Appeals Office, within 30 days',
    },
    subnationalUnits: [
      { code: 'KT', name: 'Katsina', parent: 'NG', level: 'state' },
      { code: 'DR', name: 'Daura', parent: 'NG', level: 'lga' },
    ],
  });
}

async function main() {
  console.log('\n== an applicant with no foundational identifier is referred ==\n');

  const key = await KeyStore.generate('referral-key');
  const issuerDid = didKeyFromJwk(key.publicJwk);
  const cfg = config(issuerDid, { enrolmentPath: 'NIMC enrolment centre, Katsina; open weekdays' });

  const build = () => {
    const refusals = new InMemoryRefusalStore();
    const store = new InMemoryStore();
    const svc = new ResidencyService(
      new ProviderRegistry('referral-pepper'),
      new VcIssuer(key),
      store,
      () => 'https://id.katsina.gov.ng/status/ng.json',
      undefined,
      buildDefaultAssuranceRegistry(),
      refusals,
    );
    return { svc, refusals, store };
  };
  const attestation: ResidenceEvidence = {
    method: 'authority_attestation',
    reportedUnit: 'KT',
    attesterType: 'ward_officer',
    ref: 'ATT-2026-0007',
  };

  console.log('the default keeps evidence for 180 days and names no enrolment path:');
  {
    const plain = config(issuerDid);
    check('retainEvidenceDays defaults to 180', plain.residency.referral.retainEvidenceDays === 180);
    check('enrolmentPath is absent until the jurisdiction says', plain.residency.referral.enrolmentPath === undefined);
  }

  console.log('\nthe referral is a record, and creates no person:');
  let reference = '';
  {
    const { svc, refusals, store } = build();
    const before = Date.now();
    const r = await svc.refer(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      residenceEvidence: [attestation],
      residenceSince: '2019-04-01',
      decidedBy: 'operator:Desk-1',
    });
    check('the applicant is referred', r.status === 'referred', r.status);
    if (r.status !== 'referred') throw new Error('cannot continue');
    reference = r.reference;
    check('  under the reason NO_FOUNDATIONAL_IDENTITY', r.reason === NO_FOUNDATIONAL_IDENTITY);
    check('  with a reference to bring back', /^REF(-[0-9A-Z]{4}){5}$/.test(r.reference), r.reference);
    check('  the appeal path', /Appeals Office/.test(r.appealPath));
    check('  and where the identifier is obtained', /NIMC enrolment centre/.test(r.enrolmentPath ?? ''));
    const until = r.evidenceRetainedUntil ? Date.parse(r.evidenceRetainedUntil) : 0;
    const days = (until - before) / 86_400_000;
    check('  the evidence is kept for the declared period', days > 179.9 && days < 180.1, String(days));

    const stored = await refusals.findByReference(r.reference);
    check('the referral is persisted', !!stored);
    check('  the rule is recorded as having decided', isAutomatedDecider(stored?.decidedBy ?? ''), stored?.decidedBy);
    check('  and the officer as having taken it', stored?.submittedBy === 'operator:Desk-1');
    check('  it carries NO identifier', stored?.subjectRef === undefined);
    check('  it holds the attestation', stored?.referral?.evidence?.residenceEvidence?.[0]?.ref === 'ATT-2026-0007');
    check('  and what the applicant declared', stored?.referral?.evidence?.residenceSince === '2019-04-01');
    check('no person record was created', (await store.list({ limit: 10, offset: 0 })).total === 0);
  }

  console.log('\nonly evidence is kept, and only what a desk may supply:');
  {
    const { svc, refusals } = build();
    const smuggled = {
      ...attestation,
      source: 'A Register That Never Answered',
      fullName: 'Amina Example',
      nin: '12345678901',
    } as unknown as ResidenceEvidence;
    const r = await svc.refer(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      residenceEvidence: [
        smuggled,
        { method: 'address_register_match', reportedUnit: 'KT' },
        { method: 'not_a_method' } as unknown as ResidenceEvidence,
      ],
    });
    const stored = r.status === 'referred' ? await refusals.findByReference(r.reference) : null;
    const kept = stored?.referral?.evidence?.residenceEvidence ?? [];
    check('an answer only an authority can give is discarded', kept.length === 1 && kept[0].method === 'authority_attestation');
    check('  so is the field that claims an authority answered', kept[0]?.source === undefined);
    const raw = JSON.stringify(stored);
    check('  and anything that is not a field of evidence', !/Amina|12345678901|fullName/.test(raw), raw);
  }

  console.log('\na jurisdiction may keep no evidence, and the referral still counts:');
  {
    const { svc, refusals } = build();
    const none = config(issuerDid, { retainEvidenceDays: 0 });
    const r = await svc.refer(none, { countryCode: 'NG', subnationalUnit: 'KT', residenceEvidence: [attestation] });
    check('the applicant is referred', r.status === 'referred');
    check('  with no retention date', r.status === 'referred' && r.evidenceRetainedUntil === undefined);
    const stored = r.status === 'referred' ? await refusals.findByReference(r.reference) : null;
    check('  and nothing kept', stored?.referral?.evidence === undefined);
    check('  but it is counted', (await refusals.referralCounts())[0]?.referred === 1);
  }

  console.log('\nwhat is not a referral:');
  {
    const { svc, refusals } = build();
    const r = await svc.refer(cfg, { countryCode: 'NG', subnationalUnit: 'ZZ' });
    check('an undeclared unit is rejected', r.status === 'rejected' && r.reason === 'UNKNOWN_SUBNATIONAL_UNIT');
    check('  and nothing is recorded', (await refusals.referralCounts()).length === 0);
    const bare = new ResidencyService(new ProviderRegistry('p'), new VcIssuer(key), new InMemoryStore(), () => 'u');
    const u = await bare.refer(cfg, { countryCode: 'NG', subnationalUnit: 'KT' });
    check('with no refusal store the service says it cannot record one', u.status === 'unavailable');
  }

  console.log('\nthe return visit completes the enrolment from what was kept:');
  {
    const { svc, refusals } = build();
    const referred = await svc.refer(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      residenceEvidence: [attestation],
      decidedBy: 'operator:Desk-1',
    });
    const ref = referred.status === 'referred' ? referred.reference : '';

    // Without the reference the same request has no residence evidence and is refused.
    const without = await svc.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: OTHER_NIN_MATCHES },
      binding: { method: 'attended_comparison' },
    });
    check('the same request without the reference is refused for want of evidence', without.status === 'rejected');

    const issued = await svc.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN_MATCHES },
      binding: { method: 'attended_comparison' },
      referralReference: ref,
      decidedBy: 'operator:Desk-2',
    });
    check('with it, a credential is issued', issued.status === 'issued', issued.status === 'rejected' ? issued.reason : issued.status);
    check(
      '  on the attestation brought the first time',
      issued.status === 'issued' && issued.record.residence?.method === 'authority_attestation',
    );
    const after = await refusals.findByReference(ref);
    check('the referral is marked completed', !!after?.referral?.completedAt);
    check('  and the kept evidence is removed', after?.referral?.evidence === undefined);
    check('  and it still names no person', after?.subjectRef === undefined);

    const again = await svc.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: OTHER_NIN_MATCHES },
      binding: { method: 'attended_comparison' },
      referralReference: ref,
    });
    check(
      'a second enrolment cannot ride on the same referral',
      again.status === 'rejected' && again.reason === 'REFERRAL_ALREADY_COMPLETED',
      again.status === 'rejected' ? again.reason : again.status,
    );
    check('  and that is not recorded as a refusal of a person', again.status === 'rejected' && again.reference === undefined);
    const counts = await refusals.referralCounts('ng');
    check('the count shows one referred and one completed', counts[0]?.referred === 1 && counts[0]?.completed === 1);
  }

  console.log('\nkept evidence is held to the policy like any other:');
  {
    const { svc, refusals } = build();
    // Attested for Daura; the applicant now claims Katsina.
    const referred = await svc.refer(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'DR',
      residenceEvidence: [{ ...attestation, reportedUnit: 'DR' }],
    });
    const ref = referred.status === 'referred' ? referred.reference : '';
    const r = await svc.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN_MATCHES },
      binding: { method: 'attended_comparison' },
      referralReference: ref,
    });
    check('evidence for another unit does not establish this one', r.status === 'rejected');
    const stored = await refusals.findByReference(ref);
    check('  and the referral stays open, with its evidence', !stored?.referral?.completedAt && !!stored?.referral?.evidence);

    const unknown = await svc.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN_MATCHES },
      binding: { method: 'attended_comparison' },
      referralReference: 'REF-0000-0000-0000-0000-0000',
    });
    check('a reference that names no referral is a mistake, not a decision',
      unknown.status === 'rejected' && unknown.reason === 'REFERRAL_NOT_FOUND' && unknown.reference === undefined);
    const ordinary = await svc.issue(cfg, { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: '12345678941' } });
    const ordinaryRef = ordinary.status === 'rejected' ? ordinary.reference! : '';
    const notReferral = await svc.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN_MATCHES },
      binding: { method: 'attended_comparison' },
      referralReference: ordinaryRef,
    });
    check('an ordinary refusal is not a referral', notReferral.status === 'rejected' && notReferral.reason === 'REFERRAL_NOT_FOUND');
    const self = await svc.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN_MATCHES },
      referralReference: ref,
      channel: 'self_service',
    });
    check('the self-service channel takes nothing from a referral', self.status !== 'issued');
  }

  console.log('\nevidence lapses on its date, swept or not:');
  {
    const refusals = new InMemoryRefusalStore();
    const record: RefusalRecord = {
      reference: 'REF-AAAA-BBBB-CCCC-DDDD-EEEE',
      countryCode: 'NG',
      subnationalUnit: 'KT',
      reason: NO_FOUNDATIONAL_IDENTITY,
      decidedBy: 'automated:v1',
      appealPath: 'x',
      reviewStatus: 'none',
      refusedAt: '2026-01-01T00:00:00.000Z',
      referral: { evidence: { residenceEvidence: [attestation] }, evidenceExpiresAt: '2026-06-30T00:00:00.000Z' },
    };
    await refusals.save(record);
    check('before the date it is readable', !!withoutLapsedEvidence(record, '2026-06-29T00:00:00.000Z').referral?.evidence);
    check('after it, it is not, even unswept', withoutLapsedEvidence(record, '2026-07-01T00:00:00.000Z').referral?.evidence === undefined);
    check('a sweep before the date removes nothing', (await refusals.purgeLapsedEvidence('2026-06-29T00:00:00.000Z')) === 0);
    check('a sweep after it removes the evidence', (await refusals.purgeLapsedEvidence('2026-07-01T00:00:00.000Z')) === 1);
    const stored = await refusals.findByReference(record.reference);
    check('  and leaves the referral, which is still counted', !!stored && !stored.referral?.evidence && (await refusals.referralCounts())[0]?.referred === 1);
  }

  console.log('\nthe count is publishable under the small-cell rule:');
  {
    const mk = (unit: string, n: number, completed = 0): RefusalRecord[] =>
      Array.from({ length: n }, (_, i) => ({
        reference: `REF-${unit}-${i}`,
        countryCode: 'NG',
        subnationalUnit: unit,
        reason: NO_FOUNDATIONAL_IDENTITY,
        decidedBy: 'automated:v1',
        appealPath: 'x',
        reviewStatus: 'none' as const,
        refusedAt: '2026-01-01T00:00:00.000Z',
        referral: i < completed ? { completedAt: '2026-02-01T00:00:00.000Z' } : {},
      }));
    const other: RefusalRecord = { ...mk('KT', 1)[0], reference: 'REF-other', reason: 'MOCK_NO_MATCH', referral: undefined };
    const counts = countReferrals([...mk('KT', 12, 4), ...mk('DR', 2), other]);
    check('only referrals are counted, by unit', counts.length === 2 && counts.find((c) => c.subnationalUnit === 'KT')?.referred === 12);
    check('  with how many later enrolled', counts.find((c) => c.subnationalUnit === 'KT')?.completed === 4);
    const published = publishableReferrals(counts, 5);
    const dr = published.units.find((u) => u.subnationalUnit === 'DR');
    check('a unit under the threshold is withheld', dr?.suppressed === true && dr.referred === null && dr.completed === null);
    check('  and so is the total it could be subtracted from', published.total === null);
    const open = publishableReferrals(countReferrals(mk('KT', 12, 4)), 5);
    check('with nothing withheld the total is published', open.total === 12 && open.units[0].referred === 12);
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
