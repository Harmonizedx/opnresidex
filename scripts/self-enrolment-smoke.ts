// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * Self-enrolment: a person enrolling themselves, with no operator (ADR-0019).
 *
 * What is asserted here is mostly what the channel REFUSES to do. Issuing a credential to
 * somebody who proved who they are is the easy half. The half that matters is that nothing
 * an applicant writes in a request counts as evidence, that a caller who has proved nothing
 * learns nothing, and that a deployment cannot switch the channel on over a source that only
 * performs a lookup.
 */
import { InMemoryStore } from '../src/core/residency/ports';
import { InMemoryRefusalStore, RefusalRecord } from '../src/core/residency/refusal';
import { APPLICANT_SUBMITTER, isAutomatedDecider } from '../src/core/residency/decision-mode';
import { relationshipOf } from '../src/core/residency/lifecycle';
import { ResidencyService } from '../src/core/residency/residency-service';
import { ProviderRegistry } from '../src/core/foundational/registry';
import { MOCK_ONE_TIME_CODE } from '../src/core/foundational/adapters/mock.adapter';
import { ownerAuthenticationOf } from '../src/core/foundational/owner-authentication';
import { VcIssuer } from '../src/core/credentials/vc-issuer';
import { KeyStore } from '../src/core/credentials/keystore';
import { didKeyFromJwk } from '../src/core/credentials/did';
import { parseCountryConfig, CountryConfig } from '../src/core/config/country-config';
import { buildDefaultAssuranceRegistry } from '../src/core/assurance/profiles';
import {
  InMemorySelfEnrolmentStore,
  SelfEnrolmentCompleteRequest,
  SelfEnrolmentService,
  SelfEnrolmentStartRequest,
  hashReference,
} from '../src/core/enrolment/self-enrolment';
import { decodeJwt } from 'jose';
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

// MOCK matches an identifier whose last digit is even; an odd one is unknown to the source.
const NIN = '12345678940';
const NIN_OTHER = '12345678942';
const NIN_UNKNOWN = '12345678941';

type Over = {
  foundational?: Record<string, unknown>;
  residency?: Record<string, unknown>;
  credential?: Record<string, unknown>;
  selfService?: Record<string, unknown>;
};

function raw(issuerDid: string, over: Over = {}): Record<string, unknown> {
  return {
    countryCode: 'NG',
    countryName: 'Nigeria',
    defaultSubnationalUnit: 'KT',
    foundational: {
      provider: 'MOCK',
      inputs: [
        { key: 'nin', label: 'NIN', pattern: '^\\d{11}$' },
        { key: 'otp', label: 'One-time code', required: false, secret: true },
      ],
      assuranceOnSuccess: 'verified',
      authenticatesApplicant: true,
      ...over.foundational,
    },
    residency: {
      minAssurance: 'verified',
      proofOfResidence: 'attestation',
      applicantBinding: { required: true, acceptedMethods: ['authoritative_authentication'] },
      humanReview: { path: 'Katsina Residency Review Desk', withinDays: 14 },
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
    enrolment: { selfService: { enabled: true, ...over.selfService } },
    subnationalUnits: [
      { code: 'KT', name: 'Katsina', parent: 'NG', level: 'state' },
      { code: 'KN', name: 'Kano', parent: 'NG', level: 'state' },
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
  console.log('\n== self-enrolment ==\n');

  const key = await KeyStore.generate('self-enrolment-key');
  const issuerDid = didKeyFromJwk(key.publicJwk);

  // A movable clock, so expiry and the attempt window are tested without waiting.
  let clock = Date.parse('2026-12-01T09:00:00.000Z');
  const now = () => new Date(clock);

  const build = (cfg: CountryConfig) => {
    const refusals = new CountingRefusalStore();
    const residents = new InMemoryStore();
    const residency = new ResidencyService(
      new ProviderRegistry('self-enrolment-pepper'),
      new VcIssuer(key),
      residents,
      () => 'https://id.katsina.gov.ng/status/ng.json',
      undefined,
      buildDefaultAssuranceRegistry(),
      refusals,
    );
    const store = new InMemorySelfEnrolmentStore();
    const self = new SelfEnrolmentService(residency, store, 'self-enrolment-pepper', now);
    return { refusals, residents, residency, store, self };
  };

  const startFor = (nin: string, unit = 'KT'): SelfEnrolmentStartRequest => ({
    subnationalUnit: unit,
    identifiers: { nin },
  });
  const completeFor = (
    reference: string,
    nin: string,
    otp = MOCK_ONE_TIME_CODE,
  ): SelfEnrolmentCompleteRequest => ({ reference, identifiers: { nin, otp } });

  // -------------------------------------------------------------------------------------
  console.log('the channel is off unless a jurisdiction declares it:');
  {
    const off = parseCountryConfig({ ...raw(issuerDid), enrolment: undefined });
    check('a config that says nothing has it disabled', off.enrolment.selfService.enabled === false);
    check('and the service reports it disabled', !SelfEnrolmentService.enabledFor(off));
    const { self } = build(off);
    let threw = false;
    try {
      await self.start(off, startFor(NIN));
    } catch {
      threw = true;
    }
    check('a start against it is refused outright, not served', threw);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nenabling it is refused at load unless the configuration can carry it:');
  {
    check('the full configuration loads', loads(raw(issuerDid)) === null, loads(raw(issuerDid)) ?? '');

    const optional = loads(
      raw(issuerDid, {
        residency: {
          applicantBinding: { required: false, acceptedMethods: ['authoritative_authentication'] },
        },
      }),
    );
    check('binding optional: refused', /applicantBinding\.required/.test(optional ?? ''), optional ?? '');

    const attendedOnly = loads(
      raw(issuerDid, {
        residency: { applicantBinding: { required: true, acceptedMethods: ['attended_comparison'] } },
      }),
    );
    check(
      'binding that only a desk can give: refused',
      /authoritative_authentication/.test(attendedOnly ?? ''),
      attendedOnly ?? '',
    );

    const lookup = loads(
      raw(issuerDid, {
        foundational: { provider: 'GENERIC_REST', baseUrl: 'https://id.example', authenticatesApplicant: true },
      }),
    );
    check(
      'a lookup adapter declaring authenticatesApplicant: refused',
      /authenticates the owner/.test(lookup ?? ''),
      lookup ?? '',
    );
    const nin = loads(
      raw(issuerDid, {
        foundational: { provider: 'NG_NIN', baseUrl: 'https://id.example', authenticatesApplicant: true },
      }),
    );
    check('the NIN adapter, likewise: refused', /authenticates the owner/.test(nin ?? ''), nin ?? '');
    const aadhaar = loads(
      raw(issuerDid, {
        foundational: { provider: 'IN_AADHAAR', baseUrl: 'https://id.example', authenticatesApplicant: true },
      }),
    );
    check('the illustrative Aadhaar adapter: refused', /authenticates the owner/.test(aadhaar ?? ''));

    const mockLookup = loads(raw(issuerDid, { foundational: { authenticatesApplicant: false } }));
    check('the mock as a bare lookup: refused', /authenticates the owner/.test(mockLookup ?? ''));

    check(
      'the mock is never an owner-authenticating source in production',
      ownerAuthenticationOf('MOCK', { authenticatesApplicant: true, production: true }) === undefined,
    );
    check('MOSIP IDA qualifies', ownerAuthenticationOf('MOSIP_IDA')?.challenge === 'otp');
    check('an OIDC source qualifies', ownerAuthenticationOf('ESIGNET')?.challenge === 'redirect');
    check('an unknown provider code does not', ownerAuthenticationOf('SOMETHING_ELSE') === undefined);

    const noReview = loads(raw(issuerDid, { residency: { humanReview: undefined } }));
    check('no human-review path: refused', /humanReview/.test(noReview ?? ''), noReview ?? '');

    const noAppeal = loads(raw(issuerDid, { credential: { appealPath: undefined } }));
    check('no appeal path: refused', /appealPath/.test(noAppeal ?? ''), noAppeal ?? '');
  }

  // -------------------------------------------------------------------------------------
  console.log('\nan applicant who proves who they are is enrolled:');
  {
    const cfg = parseCountryConfig(raw(issuerDid));
    const { self, refusals, store } = build(cfg);

    const started = await self.start(cfg, startFor(NIN));
    check('a start returns a reference', started.status === 'started');
    if (started.status !== 'started') throw new Error('cannot continue');
    check('it says a code was sent, and nothing about where', JSON.stringify(started.challenge) === '{"type":"otp"}');
    check(
      'the store holds a hash of the reference, never the reference',
      (await store.countPending(now())) === 1 && !JSON.stringify([...(store as any).pending.values()]).includes(started.reference),
    );
    check(
      'and no identifier',
      !JSON.stringify([...(store as any).pending.values()]).includes(NIN),
    );

    const done = await self.complete(cfg, completeFor(started.reference, NIN));
    check('completing with the code issues', done.outcome.status === 'issued', JSON.stringify(done.outcome));
    if (done.outcome.status !== 'issued') throw new Error('cannot continue');
    const record = done.internal.record!;
    check('the binding is the source\'s own authentication', record.binding.method === 'authoritative_authentication');
    const rel = relationshipOf(record);
    check('the decision is recorded as automated', isAutomatedDecider(rel.decidedBy ?? ''), rel.decidedBy);
    check('and as submitted by the applicant, not an operator', rel.submittedBy === APPLICANT_SUBMITTER);
    check('residence is self-declared, RAL0', record.residence.method === 'self_declared' && record.residence.assuranceLevel === 'RAL0');
    check('it is not provisional', record.provisional === false);

    const vc = decodeJwt(done.outcome.credential) as any;
    const subject = vc.vc?.credentialSubject ?? vc.credentialSubject;
    check(
      'the credential does not claim a desk\'s attestation',
      subject?.proofOfResidence === 'selfDeclared',
      JSON.stringify(subject?.proofOfResidence),
    );
    check('nothing was written to the refusal store', refusals.saved.length === 0);
    check('the pending record was consumed', (await store.countPending(now())) === 0);

    const replay = await self.complete(cfg, completeFor(started.reference, NIN));
    check('the same reference cannot be used again', replay.outcome.status === 'not_verified');

    const again = await self.start(cfg, startFor(NIN));
    if (again.status !== 'started') throw new Error('cannot continue');
    const second = await self.complete(cfg, completeFor(again.reference, NIN));
    check(
      'enrolling again, having proved ownership, is told they are already enrolled',
      second.outcome.status === 'exists' && second.outcome.residentId === done.outcome.residentId,
    );
  }

  // -------------------------------------------------------------------------------------
  console.log('\na caller who has proved nothing learns nothing:');
  {
    const cfg = parseCountryConfig(raw(issuerDid));
    const { self, refusals } = build(cfg);

    const known = await self.start(cfg, startFor(NIN));
    const unknown = await self.start(cfg, startFor(NIN_UNKNOWN));
    const shape = (r: unknown) =>
      JSON.stringify(r, (k, v) => (k === 'reference' ? '<ref>' : v));
    check(
      'a start for an identifier the source does not hold looks exactly like a real one',
      shape(known) === shape(unknown),
      `${shape(known)} vs ${shape(unknown)}`,
    );
    if (known.status !== 'started' || unknown.status !== 'started') throw new Error('cannot continue');

    const outcomes: string[] = [];
    const collect = async (label: string, req: SelfEnrolmentCompleteRequest) => {
      const r = await self.complete(cfg, req);
      outcomes.push(JSON.stringify(r.outcome));
      check(`${label}: not verified`, r.outcome.status === 'not_verified', JSON.stringify(r.outcome));
      return r;
    };

    await collect('completing the decoy', completeFor(unknown.reference, NIN_UNKNOWN));
    await collect('a reference that was never issued', completeFor('never-issued', NIN));
    const wrong = await collect('a wrong code', completeFor(known.reference, NIN, '000000'));
    check('  and the reason is kept for the audit trail only', !!wrong.internal.detail);
    await collect('the right code, after the wrong one spent the reference', completeFor(known.reference, NIN));

    const other = await self.start(cfg, startFor(NIN));
    if (other.status !== 'started') throw new Error('cannot continue');
    await collect(
      'a challenge issued for one identifier, presented with another',
      completeFor(other.reference, NIN_OTHER),
    );

    const noProof = await self.start(cfg, startFor(NIN_OTHER));
    if (noProof.status !== 'started') throw new Error('cannot continue');
    await collect('a completion with no code at all', {
      reference: noProof.reference,
      identifiers: { nin: NIN_OTHER },
    });

    check('every one of those answers is byte-identical', new Set(outcomes).size === 1, [...new Set(outcomes)].join(' | '));
    check('and none of them wrote a refusal record', refusals.saved.length === 0, String(refusals.saved.length));
  }

  // -------------------------------------------------------------------------------------
  console.log('\na reference expires, and is single-use under concurrency:');
  {
    const cfg = parseCountryConfig(raw(issuerDid, { selfService: { challengeTtlSeconds: 60 } }));
    const { self } = build(cfg);
    const started = await self.start(cfg, startFor(NIN));
    if (started.status !== 'started') throw new Error('cannot continue');
    clock += 61_000;
    const late = await self.complete(cfg, completeFor(started.reference, NIN));
    check('a completion after expiry is not verified', late.outcome.status === 'not_verified');
    check('  for that reason', late.internal.detail === 'REFERENCE_EXPIRED', late.internal.detail);

    const racing = await self.start(cfg, startFor(NIN));
    if (racing.status !== 'started') throw new Error('cannot continue');
    const both = await Promise.all([
      self.complete(cfg, completeFor(racing.reference, NIN)),
      self.complete(cfg, completeFor(racing.reference, NIN)),
    ]);
    const issued = both.filter((r) => r.outcome.status === 'issued').length;
    check('two concurrent completions: exactly one succeeds', issued === 1, both.map((b) => b.outcome.status).join(','));
  }

  // -------------------------------------------------------------------------------------
  console.log('\nstarts are capped per identifier, whatever came of them:');
  {
    const cfg = parseCountryConfig(raw(issuerDid, { selfService: { attemptsPerIdentifierPerDay: 3 } }));
    const { self } = build(cfg);
    const results: string[] = [];
    for (let i = 0; i < 4; i++) results.push((await self.start(cfg, startFor(NIN))).status);
    check('three starts are served, the fourth is not', results.join(',') === 'started,started,started,throttled', results.join(','));

    const unknownResults: string[] = [];
    for (let i = 0; i < 4; i++) unknownResults.push((await self.start(cfg, startFor(NIN_UNKNOWN))).status);
    check(
      'an identifier the source does not hold is capped identically',
      unknownResults.join(',') === results.join(','),
      unknownResults.join(','),
    );
    check('another identifier is unaffected', (await self.start(cfg, startFor(NIN_OTHER))).status === 'started');

    clock += 24 * 60 * 60 * 1000 + 1000;
    check('the allowance returns after a day', (await self.start(cfg, startFor(NIN))).status === 'started');

    const withDob = parseCountryConfig(
      raw(issuerDid, {
        foundational: {
          inputs: [
            { key: 'nin', label: 'NIN' },
            { key: 'dateOfBirth', label: 'Date of birth' },
            { key: 'otp', label: 'One-time code', required: false, secret: true },
          ],
        },
        selfService: { attemptsPerIdentifierPerDay: 2 },
      }),
    );
    const b = build(withDob);
    const varied: string[] = [];
    for (const dob of ['1990-01-01', '1990-01-02', '1990-01-03']) {
      varied.push(
        (await b.self.start(withDob, { subnationalUnit: 'KT', identifiers: { nin: NIN, dateOfBirth: dob } })).status,
      );
    }
    check(
      'varying a corroborating field does not buy a fresh allowance',
      varied.join(',') === 'started,started,throttled',
      varied.join(','),
    );
  }

  // -------------------------------------------------------------------------------------
  console.log('\noutstanding enrolments are bounded:');
  {
    const cfg = parseCountryConfig(raw(issuerDid, { selfService: { maxPendingChallenges: 2 } }));
    const { self } = build(cfg);
    const a = await self.start(cfg, startFor(NIN));
    const b = await self.start(cfg, startFor(NIN_OTHER));
    const c = await self.start(cfg, startFor('12345678944'));
    check('at the ceiling, a start is refused', a.status === 'started' && b.status === 'started' && c.status === 'throttled');
    check('  and says why', c.status === 'throttled' && c.reason === 'TOO_MANY_PENDING');
    clock += 11 * 60 * 1000;
    check('expired ones stop counting', (await self.start(cfg, startFor('12345678946'))).status === 'started');
    const removed = await self.purge();
    check('and the sweep removes them', removed >= 2, String(removed));
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe claim is checked before the source is asked anything:');
  {
    const cfg = parseCountryConfig(raw(issuerDid));
    const { self, store } = build(cfg);
    const badUnit = await self.start(cfg, startFor(NIN, 'ZZ'));
    check('an undeclared unit is refused openly', badUnit.status === 'invalid', JSON.stringify(badUnit));
    const extra = await self.start(cfg, {
      subnationalUnit: 'KT',
      identifiers: { nin: NIN, residenceUnit: 'KT' },
    });
    check('an undeclared identifier field is refused, not ignored', extra.status === 'invalid' && extra.reason === 'UNEXPECTED_IDENTIFIER');
    const withCode = await self.start(cfg, { subnationalUnit: 'KT', identifiers: { nin: NIN, otp: '1' } });
    check('so is a code sent at start', withCode.status === 'invalid');
    check('none of those created pending state', (await store.countPending(now())) === 0);

    const started = await self.start(cfg, startFor(NIN, 'KT'));
    if (started.status !== 'started') throw new Error('cannot continue');
    const done = await self.complete(cfg, completeFor(started.reference, NIN));
    check(
      'the unit enrolled is the one claimed at start',
      done.outcome.status === 'issued' && done.internal.record?.subnationalUnit === 'KT',
    );
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe jurisdiction\'s residence policy applies unchanged:');
  {
    const inputs = [
      { key: 'nin', label: 'NIN' },
      { key: 'residenceUnit', label: 'Residence held by the source' },
      { key: 'otp', label: 'One-time code', required: false, secret: true },
    ];
    // The mock echoes `residenceUnit` back as the locality its record holds, standing in for
    // a source that returns one.
    const ral1 = parseCountryConfig(
      raw(issuerDid, {
        foundational: { inputs },
        residency: {
          residence: {
            required: true,
            targetLevel: 'RAL1',
            acceptedMethods: ['register_declared_residence', 'authority_attestation'],
            acceptFoundationalResidence: true,
            unitMatchRequired: true,
          },
        },
      }),
    );
    const a = build(ral1);
    const s1 = await a.self.start(ral1, { subnationalUnit: 'KT', identifiers: { nin: NIN, residenceUnit: 'KT' } });
    if (s1.status !== 'started') throw new Error('cannot continue');
    const d1 = await a.self.complete(ral1, {
      reference: s1.reference,
      identifiers: { nin: NIN, residenceUnit: 'KT', otp: MOCK_ONE_TIME_CODE },
    });
    check(
      'a policy the source\'s own record satisfies: issued at RAL1',
      d1.outcome.status === 'issued' &&
        d1.internal.record?.residence.assuranceLevel === 'RAL1' &&
        d1.internal.record?.residence.method === 'register_declared_residence',
      JSON.stringify(d1.outcome.status),
    );

    const ral2 = parseCountryConfig(
      raw(issuerDid, {
        foundational: { inputs },
        residency: {
          residence: {
            required: true,
            targetLevel: 'RAL2',
            acceptedMethods: ['register_declared_residence', 'authority_attestation'],
            acceptFoundationalResidence: true,
            unitMatchRequired: true,
          },
        },
      }),
    );
    const b = build(ral2);
    const s2 = await b.self.start(ral2, { subnationalUnit: 'KT', identifiers: { nin: NIN, residenceUnit: 'KT' } });
    if (s2.status !== 'started') throw new Error('cannot continue');
    const d2 = await b.self.complete(ral2, {
      reference: s2.reference,
      identifiers: { nin: NIN, residenceUnit: 'KT', otp: MOCK_ONE_TIME_CODE },
    });
    check(
      'a policy that needs attended evidence: refused, with a referral',
      d2.outcome.status === 'refused' && d2.outcome.reason === 'SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE',
      JSON.stringify(d2.outcome),
    );
    if (d2.outcome.status === 'refused') {
      check('  the refusal carries a reference to contest it with', /^REF-/.test(d2.outcome.reference ?? ''));
      check('  and the appeal path', /Appeals Office/.test(d2.outcome.appealPath ?? ''));
      check('  and where a person reviews it', d2.outcome.humanReview?.path === 'Katsina Residency Review Desk');
    }
    check('that refusal IS recorded: ownership was proved', b.refusals.saved.length === 1);
    check('  as submitted by the applicant', b.refusals.saved[0]?.submittedBy === APPLICANT_SUBMITTER);
    check('  and decided by the software', isAutomatedDecider(b.refusals.saved[0]?.decidedBy ?? ''));
    check('  with the tokenised subject, never the identifier', !!b.refusals.saved[0]?.subjectRef && !JSON.stringify(b.refusals.saved[0]).includes(NIN));
  }

  // -------------------------------------------------------------------------------------
  console.log('\nnothing an applicant writes counts as evidence:');
  {
    // The request types have no such fields. These assignments are the type-level assertion:
    // if a field is ever added, the directive below stops compiling.
    const complete: SelfEnrolmentCompleteRequest = { reference: 'r', identifiers: {} };
    // @ts-expect-error -- an applicant cannot assert their own binding
    complete.binding = { method: 'attended_comparison' };
    // @ts-expect-error -- nor supply evidence of their own residence
    complete.residenceEvidence = [];
    // @ts-expect-error -- nor name a proof-of-residence label
    complete.proofOfResidence = 'attestation';
    // @ts-expect-error -- nor a residence mode only an attestation can establish
    complete.residenceMode = 'no_fixed_abode';
    // @ts-expect-error -- nor who decided
    complete.decidedBy = 'operator:somebody';
    const start: SelfEnrolmentStartRequest = { subnationalUnit: 'KT', identifiers: {} };
    // @ts-expect-error -- and not at start either
    start.binding = { method: 'attended_comparison' };
    check('the request types carry no binding, evidence, label, mode or decider', true);

    // The second lock, behind the type: the engine ignores them on this channel even if a
    // caller of the core supplies them. Here the source is a bare lookup, so the only binding
    // on offer is the one the request asserts.
    const lookup = parseCountryConfig({
      ...raw(issuerDid, {
        foundational: { authenticatesApplicant: false },
        residency: {
          applicantBinding: {
            required: true,
            acceptedMethods: ['authoritative_authentication', 'attended_comparison'],
          },
          residence: {
            required: true,
            targetLevel: 'RAL2',
            acceptedMethods: ['authority_attestation'],
          },
        },
      }),
      enrolment: undefined,
    });
    const { residency, refusals, residents } = build(lookup);
    const smuggled = await residency.issue(lookup, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN },
      binding: { method: 'attended_comparison', ref: 'operator:nobody' },
      residenceEvidence: [{ method: 'authority_attestation', adminUnit: 'KT', attesterType: 'ward_officer', asOf: now().toISOString() }],
      decidedBy: 'operator:nobody',
      context: { offline: true },
      channel: 'self_service',
    });
    check(
      'a binding supplied in the request does not bind',
      smuggled.status === 'rejected' && smuggled.reason === 'SELF_SERVICE_OWNER_NOT_AUTHENTICATED',
      JSON.stringify(smuggled),
    );
    check('  and that refusal is before ownership', smuggled.status === 'rejected' && smuggled.ownerAuthenticated === false);
    check('  so nothing is recorded', refusals.saved.length === 0);

    const desk = await residency.issue(lookup, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN },
      binding: { method: 'attended_comparison', ref: 'operator:registrar-1' },
      residenceEvidence: [{ method: 'authority_attestation', adminUnit: 'KT', attesterType: 'ward_officer', asOf: now().toISOString() }],
      decidedBy: 'operator:registrar-1',
    });
    check('the same request from a desk is still issued', desk.status === 'issued', JSON.stringify(desk.status));
    check('  with the operator on the decision', desk.status === 'issued' && relationshipOf(desk.record).decidedBy === 'operator:registrar-1');
    void residents;

    // Evidence supplied alongside a real authentication is ignored too.
    const cfg = parseCountryConfig(
      raw(issuerDid, {
        residency: {
          residence: { required: true, targetLevel: 'RAL2', acceptedMethods: ['authority_attestation'] },
        },
      }),
    );
    const c = build(cfg);
    const provider = c.residency.getProvider(cfg);
    const challenge = await provider.initiateChallenge!({ countryCode: 'NG', identifiers: { nin: NIN } });
    const withEvidence = await c.residency.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN, otp: MOCK_ONE_TIME_CODE },
      challengeRef: challenge.challengeRef,
      residenceEvidence: [{ method: 'authority_attestation', adminUnit: 'KT', attesterType: 'ward_officer', asOf: now().toISOString() }],
      residenceMode: 'no_fixed_abode',
      channel: 'self_service',
    });
    check(
      'residence evidence supplied in the request does not count',
      withEvidence.status === 'rejected' && withEvidence.reason === 'SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE',
      JSON.stringify(withEvidence),
    );

    const prov = parseCountryConfig(raw(issuerDid, { residency: { allowProvisional: true } }));
    const p = build(prov);
    const pc = await p.residency.getProvider(prov).initiateChallenge!({ countryCode: 'NG', identifiers: { nin: NIN } });
    const offline = await p.residency.issue(prov, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN, otp: MOCK_ONE_TIME_CODE },
      challengeRef: pc.challengeRef,
      context: { offline: true },
      channel: 'self_service',
    });
    check('an offline flag never makes a self-service enrolment provisional', offline.status === 'issued' && offline.record.provisional === false);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe desk path is unchanged:');
  {
    const cfg = parseCountryConfig({ ...raw(issuerDid), enrolment: undefined });
    const { residency, refusals } = build(cfg);
    const issued = await residency.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN },
      decidedBy: 'operator:registrar-1',
    });
    check(
      'an owner-authenticating mock still binds with no challenge reference',
      issued.status === 'issued' && issued.record.binding.method === 'authoritative_authentication',
    );
    const vc = issued.status === 'issued' ? (decodeJwt(issued.credentialJwt) as any) : {};
    const subject = vc.vc?.credentialSubject ?? vc.credentialSubject;
    check('and asserts the jurisdiction\'s declared proof of residence', subject?.proofOfResidence === 'attestation');
    const refused = await residency.issue(cfg, {
      countryCode: 'NG',
      subnationalUnit: 'KT',
      identifiers: { nin: NIN_UNKNOWN },
      decidedBy: 'operator:registrar-1',
    });
    check('a desk refusal before ownership is still recorded', refused.status === 'rejected' && refusals.saved.length === 1);
    check('  and carries no channel marker', refused.status === 'rejected' && refused.ownerAuthenticated === undefined);
  }

  void hashReference;
  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
