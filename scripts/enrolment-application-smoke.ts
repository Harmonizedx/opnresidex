// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * A resident applies; an officer decides (ADR-0021).
 *
 * The application is a record of what somebody asked for, and a queue. Two things about it
 * are asserted hardest here, because they are what make it safe to take from an anonymous
 * caller: submitting one asks the identity source NOTHING and stores no identifier, and
 * approving one is the ordinary enrolment path with the officer as its decider -- never a
 * second way to decide.
 */
import { join } from 'node:path';
import { InMemoryStore } from '../src/core/residency/ports';
import { InMemoryRefusalStore, RefusalRecord } from '../src/core/residency/refusal';
import { isAutomatedDecider } from '../src/core/residency/decision-mode';
import { relationshipOf } from '../src/core/residency/lifecycle';
import { ResidencyService } from '../src/core/residency/residency-service';
import { ProviderRegistry } from '../src/core/foundational/registry';
import { MockAdapter } from '../src/core/foundational/adapters/mock.adapter';
import { FoundationalProvider } from '../src/core/foundational/types';
import { VcIssuer } from '../src/core/credentials/vc-issuer';
import { KeyStore } from '../src/core/credentials/keystore';
import { didKeyFromJwk } from '../src/core/credentials/did';
import { CountryConfig, loadCountryConfigs, parseCountryConfig } from '../src/core/config/country-config';
import { buildDefaultAssuranceRegistry } from '../src/core/assurance/profiles';
import { InMemorySelfEnrolmentStore } from '../src/core/enrolment/self-enrolment';
import {
  ApplicationService,
  InMemoryApplicationStore,
  SubmitApplicationRequest,
  canTransitionApplication,
  hashApplicationReference,
} from '../src/core/enrolment/application';
import { installShippedAdapters } from '../src/adapters';

// The adapters for particular identity schemes live outside the core (ADR-0023). Installed
// before anything here reads a configuration or resolves a provider code.
installShippedAdapters();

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

// MOCK holds an identifier whose last digit is even.
const NIN = '12345678940';
const NIN_OTHER = '12345678942';
const NIN_UNKNOWN = '12345678941';
const DOB = '1990-01-01';
const OFFICER = 'operator:Ward Officer Bello';

type Over = {
  foundational?: Record<string, unknown>;
  residency?: Record<string, unknown>;
  credential?: Record<string, unknown>;
  applications?: Record<string, unknown>;
};

/** The shape of the shipped Nigeria profile: a lookup source, a desk binding, RAL2 by attestation. */
function raw(issuerDid: string, over: Over = {}): Record<string, unknown> {
  return {
    countryCode: 'NG',
    countryName: 'Nigeria',
    defaultSubnationalUnit: 'KT',
    foundational: {
      provider: 'MOCK',
      inputs: [
        { key: 'nin', label: 'NIN', pattern: '^\\d{11}$' },
        { key: 'dateOfBirth', label: 'Date of birth' },
      ],
      assuranceOnSuccess: 'verified',
      ...over.foundational,
    },
    residency: {
      minAssurance: 'verified',
      proofOfResidence: 'attestation',
      applicantBinding: { required: true, acceptedMethods: ['attended_comparison'] },
      residence: {
        required: true,
        targetLevel: 'RAL2',
        acceptedMethods: ['register_declared_residence', 'authority_attestation', 'document'],
        unitMatchRequired: true,
      },
      ...over.residency,
    },
    credential: {
      issuerDid,
      issuerName: 'Katsina State Residency Authority',
      type: 'StateResidencyCredential',
      validityDays: 365,
      context: ['https://www.w3.org/ns/credentials/v2'],
      appealPath: 'Katsina Residency Appeals Office, within 30 days',
      ...over.credential,
    },
    enrolment: { applications: { enabled: true, ...over.applications } },
    subnationalUnits: [
      { code: 'KT', name: 'Katsina', parent: 'NG', level: 'state' },
      { code: 'KD', name: 'Kaduna', parent: 'NG', level: 'state' },
    ],
  };
}

function loads(input: Record<string, unknown>): string | null {
  try {
    parseCountryConfig(input);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

class CountingRefusalStore extends InMemoryRefusalStore {
  saved: RefusalRecord[] = [];
  async save(record: RefusalRecord): Promise<RefusalRecord> {
    this.saved.push(record);
    return super.save(record);
  }
}

async function main() {
  console.log('\n== a resident applies; an officer decides ==\n');

  const key = await KeyStore.generate('application-key');
  const issuerDid = didKeyFromJwk(key.publicJwk);

  let clock = Date.parse('2026-12-01T09:00:00.000Z');
  const now = () => new Date(clock);

  const build = (cfg: CountryConfig) => {
    // A source that records every call made to it, so "nothing is asked" is an assertion
    // and not a reading of the code.
    const calls: string[] = [];
    const registry = new ProviderRegistry('application-pepper');
    registry.register('MOCK', (pepper) => {
      const real = new MockAdapter(pepper);
      const recording: FoundationalProvider = {
        code: real.code,
        init: (c) => real.init(c),
        verify: async (input) => {
          calls.push('verify');
          return real.verify(input);
        },
      };
      return recording;
    });
    const refusals = new CountingRefusalStore();
    const residents = new InMemoryStore();
    const residency = new ResidencyService(
      registry,
      new VcIssuer(key),
      residents,
      () => 'https://id.katsina.gov.ng/status/ng.json',
      undefined,
      buildDefaultAssuranceRegistry(),
      refusals,
    );
    const store = new InMemoryApplicationStore();
    const applications = new ApplicationService(
      residency,
      store,
      new InMemorySelfEnrolmentStore(),
      'application-pepper',
      now,
    );
    void cfg;
    return { calls, refusals, residents, residency, store, applications };
  };

  const claim = (nin: string, over: Partial<SubmitApplicationRequest> = {}): SubmitApplicationRequest => ({
    subnationalUnit: 'KT',
    identifiers: { nin, dateOfBirth: DOB },
    residenceSince: '2024-03-01',
    ...over,
  });
  /** What an officer brings to an approval: the comparison and the ward's attestation. */
  const officerPart = (nin: string) => ({
    identifiers: { nin, dateOfBirth: DOB },
    binding: { method: 'attended_comparison' as const, ref: OFFICER, verifiedAt: now().toISOString() },
    residenceEvidence: [
      {
        method: 'authority_attestation' as const,
        adminUnit: 'KT',
        attesterType: 'ward_officer' as const,
        asOf: now().toISOString(),
      },
    ],
    decidedBy: OFFICER,
  });

  // -------------------------------------------------------------------------------------
  console.log('applications are off unless a jurisdiction declares them:');
  {
    const off = parseCountryConfig({ ...raw(issuerDid), enrolment: undefined });
    check('a config that says nothing has them disabled', off.enrolment.applications.enabled === false);
    const { applications } = build(off);
    let threw = false;
    try {
      await applications.submit(off, claim(NIN));
    } catch {
      threw = true;
    }
    check('a submission against it is refused outright', threw);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nenabling them is refused at load where no officer could decide, or no refusal could be contested:');
  {
    check('the Nigeria-shaped configuration loads', loads(raw(issuerDid)) === null, loads(raw(issuerDid)) ?? '');
    const noAppeal = loads(raw(issuerDid, { credential: { appealPath: undefined } }));
    check('no appeal path: refused', /appealPath/.test(noAppeal ?? ''), noAppeal ?? '');
    const noOfficerBinding = loads(
      raw(issuerDid, {
        residency: { applicantBinding: { required: true, acceptedMethods: ['authoritative_authentication'] } },
      }),
    );
    check(
      'a binding only the source can give, from a source that gives none: refused',
      /queue with no exit/.test(noOfficerBinding ?? ''),
      noOfficerBinding ?? '',
    );
    const noIdentifier = loads(
      raw(issuerDid, { foundational: { inputs: [{ key: 'otp', label: 'Code', required: false, secret: true }] } }),
    );
    check('no identifier input to apply with: refused', /identifier an application is made for/.test(noIdentifier ?? ''));

    const shipped = loadCountryConfigs(join(process.cwd(), 'config/countries')).get('NG');
    check('the shipped Nigeria profile loads with applications enabled', shipped?.enrolment.applications.enabled === true);
    check('  and without unattended self-enrolment, which a NIN lookup cannot support', shipped?.enrolment.selfService.enabled === false);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nsubmitting asks the identity source nothing, and keeps no identifier:');
  const cfg = parseCountryConfig(raw(issuerDid));
  {
    const { applications, calls, store } = build(cfg);
    const submitted = await applications.submit(
      cfg,
      claim(NIN, { contact: { hash: 'h'.repeat(64), ciphertext: 'v1.iv.tag.ct' }, intentToReside: true }),
    );
    check('a submission returns a reference', submitted.status === 'submitted');
    if (submitted.status !== 'submitted') throw new Error('cannot continue');
    check('the reference can be read aloud', /^APP(-[0-9A-Z]{4}){5}$/.test(submitted.reference), submitted.reference);
    check('the identity source was not called', calls.length === 0, calls.join(','));
    const stored = JSON.stringify(await store.findById(submitted.application.id));
    check('the stored application holds no identifier', !stored.includes(NIN) && !stored.includes(DOB));
    check('  nor the reference, only its hash', !stored.includes(submitted.reference) && stored.includes(hashApplicationReference(submitted.reference)));
    check('  nor anything the source would return', !/Amina|fullName|givenName|subjectRef/.test(stored));
    check('it holds the claims the applicant made', submitted.application.subnationalUnit === 'KT' && submitted.application.residenceSince === '2024-03-01' && submitted.application.intentToReside === true);
    check('it starts as SUBMITTED, by the applicant', submitted.application.status === 'SUBMITTED' && submitted.application.history[0].by === 'applicant');

    const shape = (r: unknown) =>
      JSON.stringify(r, (k, v) => (['reference', 'application', 'expiresAt'].includes(k) ? '<x>' : v));
    const unknown = await applications.submit(cfg, claim(NIN_UNKNOWN));
    check('an identifier the source does not hold is answered identically', shape(unknown) === shape(submitted), `${shape(unknown)} vs ${shape(submitted)}`);
    check('  still without asking the source', calls.length === 0);

    // The request type has no field for evidence. These are the type-level assertion.
    const req: SubmitApplicationRequest = claim(NIN);
    // @ts-expect-error -- an applicant cannot assert their own binding
    req.binding = { method: 'attended_comparison' };
    // @ts-expect-error -- nor supply evidence of their own residence
    req.residenceEvidence = [];
    // @ts-expect-error -- nor name who decided
    req.decidedBy = 'operator:somebody';
    check('the request type carries no binding, evidence or decider', true);

    const badUnit = await applications.submit(cfg, claim(NIN_OTHER, { subnationalUnit: 'ZZ' }));
    check('an undeclared unit is refused openly', badUnit.status === 'invalid');
    const extra = await applications.submit(cfg, { subnationalUnit: 'KT', identifiers: { nin: NIN_OTHER, dateOfBirth: DOB, fullName: 'x' } });
    check('an undeclared identifier field is refused, not ignored', extra.status === 'invalid' && extra.reason === 'UNEXPECTED_IDENTIFIER');
    const missing = await applications.submit(cfg, { subnationalUnit: 'KT', identifiers: { nin: NIN_OTHER } });
    check('a missing required input is refused', missing.status === 'invalid' && missing.reason === 'MISSING_IDENTIFIER');
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe holder of a reference can read a status, and nothing else:');
  {
    const { applications } = build(cfg);
    const submitted = await applications.submit(cfg, claim(NIN));
    if (submitted.status !== 'submitted') throw new Error('cannot continue');
    const status = await applications.statusByReference(cfg, submitted.reference);
    check('the status is returned', status.status === 'SUBMITTED');
    check('  with when it changed, and nothing about the person', JSON.stringify(Object.keys(status).sort()) === '["status","updatedAt"]');
    const sloppy = await applications.statusByReference(cfg, submitted.reference.toLowerCase().replace(/-/g, ' '));
    check('a reference typed without dashes or capitals still finds it', sloppy.status === 'SUBMITTED');
    const never = await applications.statusByReference(cfg, 'APP-0000-0000-0000-0000-0000');
    clock += 31 * 24 * 3600 * 1000;
    const expired = await applications.statusByReference(cfg, submitted.reference);
    check('an application nobody acted on reads EXPIRED', expired.status === 'EXPIRED');
    check('  and a reference never issued is answered exactly as an expired one', JSON.stringify(never) === JSON.stringify(expired), `${JSON.stringify(never)} vs ${JSON.stringify(expired)}`);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nan officer approves through the ordinary enrolment path:');
  {
    const { applications, calls, residents, refusals } = build(cfg);
    const submitted = await applications.submit(cfg, claim(NIN));
    if (submitted.status !== 'submitted') throw new Error('cannot continue');
    const id = submitted.application.id;

    const found = await applications.findByReference(cfg, submitted.reference);
    check('the officer finds the application by the reference the applicant holds', found?.id === id);
    const taken = await applications.review(id, 'UNDER_REVIEW', OFFICER);
    check('taking it up moves it to UNDER_REVIEW, in the officer\'s name', typeof taken !== 'string' && taken.status === 'UNDER_REVIEW' && taken.history[1].by === OFFICER);

    const wrong = await applications.approve(cfg, id, officerPart(NIN_OTHER));
    check(
      'approving with another person\'s identifier is refused',
      wrong.status === 'conflict' && wrong.reason === 'IDENTIFIER_DOES_NOT_MATCH_APPLICATION',
      JSON.stringify(wrong.status),
    );
    check('  before the identity source is asked', calls.length === 0);
    check('  and the application is unchanged', (await applications.findById(id))?.status === 'UNDER_REVIEW');
    const incomplete = await applications.approve(cfg, id, { ...officerPart(NIN), identifiers: { nin: NIN } });
    check('an approval missing a required input is refused', incomplete.status === 'conflict' && incomplete.reason === 'MISSING_IDENTIFIER');

    const approved = await applications.approve(cfg, id, officerPart(NIN));
    check('with the right identifier and the officer\'s evidence, it is approved', approved.status === 'approved', JSON.stringify(approved.status));
    if (approved.status !== 'approved') throw new Error('cannot continue');
    check('the identity source was asked once, now', calls.length === 1);
    const record = approved.issued.record;
    const rel = relationshipOf(record);
    check('the decider on the record is the officer', rel.decidedBy === OFFICER, rel.decidedBy);
    check('  not the software', !isAutomatedDecider(rel.decidedBy ?? ''));
    check('the binding is the officer\'s comparison', record.binding.method === 'attended_comparison');
    check('residence is the ward\'s attestation, at RAL2', record.residence.method === 'authority_attestation' && record.residence.assuranceLevel === 'RAL2');
    check('the unit and the date are the ones the applicant claimed', record.subnationalUnit === 'KT' && record.residence.since === '2024-03-01', JSON.stringify(record.residence));
    check('the application reads APPROVED and names the resident', approved.application.status === 'APPROVED' && approved.application.residentId === approved.issued.residentId);
    check('the resident is on the register', (await residents.findByResidentId(approved.issued.residentId)) !== null);
    check('no refusal was written', refusals.saved.length === 0);

    const again = await applications.approve(cfg, id, officerPart(NIN));
    check('a decided application cannot be decided again', again.status === 'conflict' && again.reason === 'APPLICATION_NOT_OPEN');
    const rejectAfter = await applications.reject(cfg, id, { reason: 'APPLICANT_DID_NOT_ATTEND', decidedBy: OFFICER });
    check('  nor rejected', rejectAfter.status === 'conflict');
    const reviewAfter = await applications.review(id, 'UNDER_REVIEW', OFFICER);
    check('  nor taken up', reviewAfter === 'APPLICATION_NOT_OPEN');

    // Somebody already enrolled applies again.
    const second = await applications.submit(cfg, claim(NIN));
    if (second.status !== 'submitted') throw new Error('cannot continue');
    const dup = await applications.approve(cfg, second.application.id, officerPart(NIN));
    check('an application for somebody already enrolled is closed, not approved twice', dup.status === 'already_enrolled' && dup.application.status === 'WITHDRAWN', JSON.stringify(dup.status));
    check('  with the reason on its history', dup.status === 'already_enrolled' && dup.application.history.at(-1)?.note === 'ALREADY_ENROLLED');
  }

  // -------------------------------------------------------------------------------------
  console.log('\ntwo officers cannot both decide:');
  {
    const { applications, residents } = build(cfg);
    const submitted = await applications.submit(cfg, claim(NIN));
    if (submitted.status !== 'submitted') throw new Error('cannot continue');
    const both = await Promise.all([
      applications.approve(cfg, submitted.application.id, officerPart(NIN)),
      applications.approve(cfg, submitted.application.id, { ...officerPart(NIN), decidedBy: 'operator:Second Officer' }),
    ]);
    const outcomes = both.map((b) => b.status).sort().join(',');
    check('one approval stands and the other is told so', outcomes === 'approved,conflict', outcomes);
    const final = await applications.findById(submitted.application.id);
    check('the application was moved once', final?.history.filter((e) => e.status === 'APPROVED').length === 1);
    const winner = both.find((b) => b.status === 'approved');
    check('and there is one resident', winner?.status === 'approved' && (await residents.findByResidentId(winner.issued.residentId)) !== null);
  }

  // -------------------------------------------------------------------------------------
  console.log('\na refusal is recorded and appealable, whoever reached it:');
  {
    const { applications, refusals } = build(cfg);
    const a = await applications.submit(cfg, claim(NIN));
    if (a.status !== 'submitted') throw new Error('cannot continue');
    // The officer compares the person but attests no residence: the policy refuses.
    const engine = await applications.approve(cfg, a.application.id, { ...officerPart(NIN), residenceEvidence: [] });
    check('the engine refusing an approval rejects the application', engine.status === 'rejected' && engine.application.status === 'REJECTED', JSON.stringify(engine.status));
    if (engine.status === 'rejected') {
      check('  with the engine\'s reason', /^PROOF_OF_RESIDENCE_BELOW_RAL2/.test(engine.reason), engine.reason);
      check('  a reference to contest it with', /^REF-/.test(engine.reference ?? '') && engine.application.refusalReference === engine.reference);
      check('  and the appeal path', /Appeals Office/.test(engine.appealPath ?? ''));
    }
    check('the refusal record names the officer, since an officer submitted it', refusals.saved.length === 1 && refusals.saved[0].submittedBy === OFFICER);

    const b = await applications.submit(cfg, claim(NIN_OTHER));
    if (b.status !== 'submitted') throw new Error('cannot continue');
    const officer = await applications.reject(cfg, b.application.id, { reason: 'APPLICANT_DID_NOT_ATTEND', decidedBy: OFFICER });
    check('an officer may reject on what they found', officer.status === 'rejected' && officer.application.status === 'REJECTED');
    const record = refusals.saved[1];
    check('  that is a refusal record too', !!record && record.reason === 'APPLICANT_DID_NOT_ATTEND');
    check('  decided by the officer, not the software', record?.decidedBy === OFFICER, record?.decidedBy);
    check('  carrying the appeal path', /Appeals Office/.test(record?.appealPath ?? ''));
    check('  and the application carries its reference', officer.status === 'rejected' && officer.application.refusalReference === record?.reference);
    check('  with no identifier on either', !JSON.stringify(record).includes(NIN_OTHER));

    const unknown = await applications.submit(cfg, claim(NIN_UNKNOWN));
    if (unknown.status !== 'submitted') throw new Error('cannot continue');
    const noMatch = await applications.approve(cfg, unknown.application.id, officerPart(NIN_UNKNOWN));
    check('an identifier the source does not hold is found out at approval, and refused', noMatch.status === 'rejected' && noMatch.reason === 'MOCK_NO_MATCH', JSON.stringify(noMatch));
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe states are the ones before a decision, and no others:');
  {
    const { applications } = build(cfg);
    const a = await applications.submit(cfg, claim(NIN));
    if (a.status !== 'submitted') throw new Error('cannot continue');
    const id = a.application.id;
    const pending = await applications.review(id, 'EVIDENCE_PENDING', OFFICER, 'Bring a tenancy agreement');
    check('an officer can say what is missing', typeof pending !== 'string' && pending.status === 'EVIDENCE_PENDING' && pending.history.at(-1)?.note === 'Bring a tenancy agreement');
    const back = await applications.review(id, 'UNDER_REVIEW', OFFICER);
    check('and take it up again', typeof back !== 'string' && back.status === 'UNDER_REVIEW');
    const same = await applications.review(id, 'UNDER_REVIEW', OFFICER);
    check('taking up what is already under review is not a transition', same === 'APPLICATION_NOT_OPEN');
    check('nothing leaves a decided state', !canTransitionApplication('APPROVED', 'UNDER_REVIEW') && !canTransitionApplication('REJECTED', 'APPROVED') && !canTransitionApplication('EXPIRED', 'SUBMITTED') && !canTransitionApplication('WITHDRAWN', 'UNDER_REVIEW'));
    check('nothing returns to SUBMITTED', !canTransitionApplication('UNDER_REVIEW', 'SUBMITTED') && !canTransitionApplication('EVIDENCE_PENDING', 'SUBMITTED'));
    check('an unknown application is reported as one', (await applications.review('no-such-id', 'UNDER_REVIEW', OFFICER)) === 'UNKNOWN_APPLICATION');

    const withdrawn = await applications.withdraw(cfg, a.reference);
    check('the applicant can withdraw with their reference', withdrawn?.status === 'WITHDRAWN' && withdrawn.history.at(-1)?.by === 'applicant');
    check('  once', (await applications.withdraw(cfg, a.reference)) === null);
    const afterWithdraw = await applications.approve(cfg, id, officerPart(NIN));
    check('a withdrawn application cannot be approved', afterWithdraw.status === 'conflict' && afterWithdraw.reason === 'APPLICATION_NOT_OPEN');
  }

  // -------------------------------------------------------------------------------------
  console.log('\nan application expires, and submissions are bounded:');
  {
    const short = parseCountryConfig(raw(issuerDid, { applications: { expireAfterDays: 7 } }));
    const { applications, store } = build(short);
    const a = await applications.submit(short, claim(NIN));
    if (a.status !== 'submitted') throw new Error('cannot continue');
    clock += 7 * 24 * 3600 * 1000 + 1000;
    const late = await applications.approve(short, a.application.id, officerPart(NIN));
    check('past its period it cannot be approved', late.status === 'conflict' && late.reason === 'APPLICATION_EXPIRED', JSON.stringify(late));
    check('  even before the sweep has run', (await store.findById(a.application.id))?.status === 'SUBMITTED');
    check('the sweep marks it', (await applications.expire()) === 1 && (await store.findById(a.application.id))?.status === 'EXPIRED');
    check('  in the system\'s name', (await store.findById(a.application.id))?.history.at(-1)?.by === 'system');
    check('  once', (await applications.expire()) === 0);

    const capped = parseCountryConfig(raw(issuerDid, { applications: { attemptsPerIdentifierPerDay: 2 } }));
    const c = build(capped);
    const results: string[] = [];
    for (const dob of ['1990-01-01', '1990-01-02', '1990-01-03']) {
      results.push((await c.applications.submit(capped, { subnationalUnit: 'KT', identifiers: { nin: NIN, dateOfBirth: dob } })).status);
    }
    check('submissions are capped per identifier, whatever accompanies it', results.join(',') === 'submitted,submitted,throttled', results.join(','));
    check('another identifier is unaffected', (await c.applications.submit(capped, claim(NIN_OTHER))).status === 'submitted');

    const ceiling = parseCountryConfig(raw(issuerDid, { applications: { maxOpen: 2 } }));
    const m = build(ceiling);
    const s1 = await m.applications.submit(ceiling, claim(NIN));
    await m.applications.submit(ceiling, claim(NIN_OTHER));
    const third = await m.applications.submit(ceiling, claim('12345678944'));
    check('at the ceiling on open applications, a submission is refused', third.status === 'throttled' && third.reason === 'TOO_MANY_OPEN');
    if (s1.status === 'submitted') await m.applications.withdraw(ceiling, s1.reference);
    check('a decided or withdrawn one stops counting', (await m.applications.submit(ceiling, claim('12345678946'))).status === 'submitted');
  }

  // -------------------------------------------------------------------------------------
  console.log('\nan address-anchored jurisdiction needs the address claimed:');
  {
    const anchored = parseCountryConfig(
      raw(issuerDid, {
        residency: {
          applicantBinding: { required: true, acceptedMethods: ['attended_comparison'] },
          residence: {
            required: true,
            targetLevel: 'RAL2',
            anchor: 'address',
            acceptedMethods: ['authority_attestation'],
          },
        },
      }),
    );
    const { applications } = build(anchored);
    const none = await applications.submit(anchored, claim(NIN));
    check('without one, the submission is refused, naming what is missing', none.status === 'invalid' && none.reason === 'RESIDENCE_ADDRESS_REQUIRED');
    const address = { lines: ['12 Ahmadu Bello Way'], adminUnit: 'KT' };
    const withAddress = await applications.submit(anchored, claim(NIN, { address }));
    if (withAddress.status !== 'submitted') throw new Error('cannot continue');
    const approved = await applications.approve(anchored, withAddress.application.id, {
      ...officerPart(NIN),
      residenceEvidence: [{ method: 'authority_attestation', adminUnit: 'KT', attesterType: 'ward_officer', asOf: now().toISOString(), address }],
    });
    check('with one, the officer attests that address and it is approved', approved.status === 'approved', JSON.stringify(approved.status));
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
