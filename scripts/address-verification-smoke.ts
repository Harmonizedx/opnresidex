// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * Address verification as a port to an outside authority, on every channel (ADR-0022).
 *
 * Most of what is asserted here is what an authority's answer is NOT allowed to do: count
 * for a unit it did not name, count when the authority failed, be typed in by a caller, be
 * asked for before anybody proved who they are, or leave a location behind. That an answer
 * can establish residence is the easy half.
 *
 * The outside service is a stand-in `fetch`, so the configuration-driven adapter is the code
 * under test and no network is involved. No commercial provider is exercised.
 */
import { InMemoryStore } from '../src/core/residency/ports';
import { InMemoryRefusalStore, RefusalRecord } from '../src/core/residency/refusal';
import { isAutomatedDecider } from '../src/core/residency/decision-mode';
import { relationshipOf } from '../src/core/residency/lifecycle';
import { ResidencyService } from '../src/core/residency/residency-service';
import { ProviderRegistry } from '../src/core/foundational/registry';
import { MOCK_ONE_TIME_CODE } from '../src/core/foundational/adapters/mock.adapter';
import { VcIssuer } from '../src/core/credentials/vc-issuer';
import { KeyStore } from '../src/core/credentials/keystore';
import { didKeyFromJwk } from '../src/core/credentials/did';
import { parseCountryConfig, CountryConfig } from '../src/core/config/country-config';
import { buildDefaultAssuranceRegistry } from '../src/core/assurance/profiles';
import { InMemorySelfEnrolmentStore, SelfEnrolmentService } from '../src/core/enrolment/self-enrolment';
import { ApplicationService, InMemoryApplicationStore } from '../src/core/enrolment/application';
import { evaluateResidence, ResidencePolicy } from '../src/core/proofing/residence';
import {
  AddressAuthorityConfig,
  GenericHttpAddressAuthority,
  MockAddressAuthority,
  buildAddressAuthorities,
  evidenceFromVerdict,
} from '../src/core/proofing/address-authority';
import { recordOfProcessing } from '../src/core/privacy/compliance';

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
const ADDRESS = { lines: ['12 Ahmadu Bello Way'], postalCode: '800001' };
// Deliberately distinctive, so finding either anywhere it should not be is unambiguous.
const LAT = 10.523456;
const LON = 7.438765;

/** A stand-in for the outside service: answers what it is told to, and remembers what it was sent. */
function standIn(answer: (url: string, method: string) => { status?: number; body?: unknown; throws?: Error; notJson?: boolean }) {
  const calls: Array<{ url: string; body: Record<string, string> | undefined; headers: Record<string, string> }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const a = answer(String(url), init?.method ?? 'GET');
    if (a.throws) throw a.throws;
    return {
      ok: (a.status ?? 200) >= 200 && (a.status ?? 200) < 300,
      status: a.status ?? 200,
      json: async () => {
        if (a.notJson) throw new SyntaxError('Unexpected token < in JSON');
        return a.body;
      },
    } as Response;
  }) as typeof fetch;
  return { impl, calls };
}

const TODAY = new Date().toISOString();

/** Counts what is written, so "no refusal was recorded" is an assertion and not a hope. */
class CountingRefusalStore extends InMemoryRefusalStore {
  saved = 0;
  async save(record: RefusalRecord): Promise<RefusalRecord> {
    this.saved++;
    return super.save(record);
  }
}

const REGISTER: AddressAuthorityConfig = {
  id: 'population-register',
  provider: 'GENERIC_HTTP',
  attests: 'address_register_match',
  source: 'State Population Register',
  baseUrl: 'https://register.example',
  request: { path: '/residence/check', bodyTemplate: { id: '{identifier:nin}', unit: '{unit}', line1: '{addressLine1}' } },
  response: {
    matchedFlag: { path: 'result.resident' },
    unitPath: 'result.unitCode',
    addressConfirmedFlag: { path: 'result.addressMatches' },
    asOfPath: 'result.checkedAt',
    sincePath: 'result.registeredSince',
    refPath: 'result.transactionId',
  },
};
const PRESENCE: AddressAuthorityConfig = {
  id: 'presence-provider',
  provider: 'GENERIC_HTTP',
  attests: 'observed_presence',
  baseUrl: 'https://presence.example',
  request: { path: '/verifications/{reference}', method: 'GET' },
  response: { matchedFlag: { path: 'status', equals: 'verified' }, unitPath: 'unit', asOfPath: 'verifiedAt' },
};
const BOUNDARY: AddressAuthorityConfig = {
  id: 'boundary-service',
  provider: 'GENERIC_HTTP',
  attests: 'geospatial_match',
  baseUrl: 'https://boundary.example',
  request: { path: '/within', bodyTemplate: { lat: '{latitude}', lon: '{longitude}', unit: '{unit}' } },
  response: { matchedFlag: { path: 'inside' }, asOfPath: 'at' },
};

/** An authority whose agent visits: a check is begun, is pending, and is confirmed later. */
const VISIT: AddressAuthorityConfig = {
  id: 'door-visit',
  provider: 'GENERIC_HTTP',
  attests: 'agent_visit',
  source: 'Field Verification Service',
  baseUrl: 'https://visits.example',
  start: { path: '/visits', bodyTemplate: { id: '{identifier:nin}', unit: '{unit}', address: '{addressLines}' }, referencePath: 'visit.id' },
  request: { method: 'GET', path: '/visits/{reference}' },
  response: {
    pendingFlag: { path: 'status', equals: 'scheduled' },
    matchedFlag: { path: 'status', equals: 'confirmed' },
    unitPath: 'unit',
    asOfPath: 'visitedAt',
  },
};
/** The same authority, asked for its result in a way that also names the person. */
const VISIT_NAMING_PERSON: AddressAuthorityConfig = {
  ...VISIT,
  request: { method: 'GET', path: '/visits/{reference}?id={identifier:nin}' },
};
/** A stand-in visit service: POST begins a check, GET reports `status` for it. */
const visitService = (status: () => string) =>
  standIn((_url, method) =>
    method === 'POST'
      ? { body: { visit: { id: 'VISIT-42' } } }
      : { body: { status: status(), unit: 'KT', visitedAt: TODAY } },
  );

const yes = (over: Record<string, unknown> = {}) => ({
  body: {
    result: {
      resident: true,
      unitCode: 'KT',
      addressMatches: true,
      checkedAt: TODAY,
      registeredSince: '2020-01-15',
      transactionId: 'TX-778',
      ...over,
    },
  },
});

type Over = {
  foundational?: Record<string, unknown>;
  residence?: Record<string, unknown>;
  binding?: Record<string, unknown>;
  authorities?: AddressAuthorityConfig[];
  /** When an authority is asked. The fixtures opt in to `when_short` unless a test says otherwise. */
  ask?: 'on_request' | 'when_short';
  selfService?: Record<string, unknown>;
  applications?: Record<string, unknown>;
};

function raw(issuerDid: string, over: Over = {}): Record<string, unknown> {
  return {
    countryCode: 'NG',
    countryName: 'Example',
    defaultSubnationalUnit: 'KT',
    foundational: {
      provider: 'MOCK',
      inputs: [
        { key: 'nin', label: 'NIN', pattern: '^\\d{11}$' },
        { key: 'otp', label: 'One-time code', required: false, secret: true },
      ],
      assuranceOnSuccess: 'verified',
      ...over.foundational,
    },
    residency: {
      minAssurance: 'verified',
      proofOfResidence: 'attestation',
      applicantBinding: over.binding ?? { required: true, acceptedMethods: ['attended_comparison'] },
      humanReview: { path: 'Residency Review Desk', withinDays: 14 },
      residence: {
        required: true,
        targetLevel: 'RAL2',
        acceptedMethods: ['authority_attestation', 'address_register_match'],
        unitMatchRequired: true,
        ...over.residence,
      },
    },
    credential: {
      issuerDid,
      issuerName: 'Example Residency Authority',
      type: 'StateResidencyCredential',
      validityDays: 365,
      context: ['https://www.w3.org/ns/credentials/v2'],
      appealPath: 'Residency Appeals Office, within 30 days',
    },
    addressVerification: { ask: over.ask ?? 'when_short', authorities: over.authorities ?? [] },
    enrolment: { selfService: over.selfService ?? {}, applications: over.applications ?? {} },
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

function throwsWith(fn: () => unknown, pattern: RegExp): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return pattern.test((e as Error).message);
  }
}

async function main() {
  console.log('\n== address verification: a port to an outside authority ==\n');

  // -------------------------------------------------------------------------------------
  console.log('an adapter that could not give the answer it is declared to give is refused when built:');
  {
    check(
      'a register link whose request names no identifier',
      throwsWith(
        () => new GenericHttpAddressAuthority({ ...REGISTER, request: { path: '/check', bodyTemplate: { unit: '{unit}' } } }),
        /carries no \{identifier/,
      ),
    );
    check(
      'an observed presence asked about nobody and nothing',
      throwsWith(
        () => new GenericHttpAddressAuthority({ ...PRESENCE, request: { path: '/verifications', bodyTemplate: { unit: '{unit}' } } }),
        /neither an \{identifier/,
      ),
    );
    check(
      'a location match with no capture to place',
      throwsWith(
        () => new GenericHttpAddressAuthority({ ...BOUNDARY, request: { path: '/within', bodyTemplate: { unit: '{unit}' } } }),
        /neither \{latitude\}/,
      ),
    );
    check(
      'an authority that neither names the unit nor is asked about it',
      throwsWith(
        () =>
          new GenericHttpAddressAuthority({
            ...REGISTER,
            request: { path: '/check', bodyTemplate: { id: '{identifier:nin}' } },
            response: { matchedFlag: { path: 'ok' } },
          }),
        /could never be reconciled/,
      ),
    );
    check('one with no baseUrl', throwsWith(() => new GenericHttpAddressAuthority({ ...REGISTER, baseUrl: undefined }), /baseUrl/));
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    check('the mock refuses to exist in production', throwsWith(() => new MockAddressAuthority('m', 'address_register_match'), /production/));
    process.env.NODE_ENV = prev;
  }

  // -------------------------------------------------------------------------------------
  console.log('\nwhat leaves the deployment is what the request template names:');
  {
    const svc = standIn(() => yes());
    const authority = new GenericHttpAddressAuthority(REGISTER, svc.impl);
    const verdict = await authority.verify({
      identifiers: { nin: NIN, otp: MOCK_ONE_TIME_CODE, phone: '+2348030000000' },
      claimedUnit: 'KT',
      address: ADDRESS,
      location: { latitude: LAT, longitude: LON },
    });
    const sent = JSON.stringify(svc.calls[0]);
    check('the named identifier is sent', svc.calls[0].body?.id === NIN);
    check('the unit and the named address line are sent', svc.calls[0].body?.unit === 'KT' && svc.calls[0].body?.line1 === ADDRESS.lines[0]);
    // Compared value by value: the code is a substring of the identifier in this fixture.
    const values = Object.values(svc.calls[0].body ?? {});
    check('an identifier the template does not name is not', !values.includes(MOCK_ONE_TIME_CODE) && !sent.includes('2348030000000'));
    check('nor a location the template does not ask for', !sent.includes(String(LAT)) && !sent.includes(String(LON)));
    check('the answer is read from where the configuration says',
      verdict.matched && verdict.reportedUnit === 'KT' && verdict.addressConfirmed === true &&
        verdict.asOf === TODAY && verdict.since === '2020-01-15' && verdict.ref === 'TX-778' &&
        verdict.authority === 'State Population Register',
      JSON.stringify(verdict));
  }

  // -------------------------------------------------------------------------------------
  console.log('\nevery way an authority can fail is a non-match, never a match:');
  {
    const question = { identifiers: { nin: NIN }, claimedUnit: 'KT' };
    const cases: Array<[string, Parameters<typeof standIn>[0], string]> = [
      ['a non-2xx', () => ({ status: 503, body: {} }), 'HTTP_503'],
      ['a network error', () => ({ throws: new Error('ECONNREFUSED') }), 'SERVICE_UNAVAILABLE'],
      ['a timeout', () => ({ throws: Object.assign(new Error('aborted'), { name: 'AbortError' }) }), 'TIMEOUT'],
      ['a body that is not JSON', () => ({ notJson: true }), 'SERVICE_UNAVAILABLE'],
      ['an answer of no', () => yes({ resident: false }), 'NO_MATCH'],
      ['a truthy value that is not the declared one', () => yes({ resident: 'yes' }), 'NO_MATCH'],
      ['a body with no verdict in it', () => ({ body: { unrelated: true } }), 'NO_MATCH'],
    ];
    for (const [name, answer, reason] of cases) {
      const v = await new GenericHttpAddressAuthority(REGISTER, standIn(answer).impl).verify(question);
      check(`${name}: ${reason}`, v.matched === false && v.reason === reason, JSON.stringify(v));
    }
    const svc = standIn(() => yes());
    const v = await new GenericHttpAddressAuthority(REGISTER, svc.impl).verify({ identifiers: {}, claimedUnit: 'KT' });
    check('an input the template needs and the applicant lacks: the question is not sent',
      v.matched === false && v.reason === 'INPUT_MISSING' && svc.calls.length === 0, JSON.stringify(v));
    const undated = await new GenericHttpAddressAuthority(REGISTER, standIn(() => yes({ checkedAt: 'last Tuesday' })).impl).verify(question);
    check('a date that is not a date is no date', undated.matched && undated.asOf === undefined);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nan answer becomes evidence only as far as it reconciles:');
  {
    const units = [{ code: 'KT', name: 'Katsina' }, { code: 'KN', name: 'Kano' }];
    const base = { kind: 'address_register_match' as const, authority: 'R', matched: true };
    check('no match, no evidence', evidenceFromVerdict({ ...base, matched: false }, { units }) === undefined);
    const byName = evidenceFromVerdict({ ...base, reportedUnit: 'Katsina' }, { units, countryCode: 'NG' });
    check('a unit reported by name reconciles to the deployment code', byName?.adminUnit === 'KT' && byName.method === 'address_register_match' && byName.source === 'R');
    check('an unmapped locality reconciles to nothing', evidenceFromVerdict({ ...base, reportedUnit: 'Atlantis' }, { units })?.adminUnit === undefined);
    check('no address without the authority confirming one', evidenceFromVerdict({ ...base, reportedUnit: 'KT' }, { units, claimedAddress: ADDRESS })?.address === undefined);
    check('the claimed address when it does', evidenceFromVerdict({ ...base, reportedUnit: 'KT', addressConfirmed: true }, { units, claimedAddress: ADDRESS })?.address === ADDRESS);
  }

  // -------------------------------------------------------------------------------------
  console.log('\ncorroboration is off unless declared, and narrow when it is:');
  {
    const now = new Date().toISOString();
    const policy: ResidencePolicy = {
      required: true,
      targetLevel: 'RAL2',
      acceptedMethods: ['authority_attestation', 'observed_presence'],
      unitMatchRequired: true,
      acceptFoundationalResidence: false,
    };
    const presence = { method: 'observed_presence' as const, adminUnit: 'KT', asOf: now, source: 'P' };
    const attestation = { method: 'authority_attestation' as const, adminUnit: 'KT', asOf: now };
    const alone = evaluateResidence(policy, [presence], 'KT', now);
    check('observed presence alone reaches RAL1 and no further', alone.level === 'RAL1' && !alone.satisfied, alone.level);
    const undeclared = evaluateResidence({ ...policy, methodCeiling: { authority_attestation: 'RAL1' } }, [presence, attestation], 'KT', now);
    check('two pieces with no rule are worth the stronger of them', undeclared.level === 'RAL1' && undeclared.corroboratedBy === undefined, undeclared.level);

    const rule: ResidencePolicy = {
      ...policy,
      methodCeiling: { authority_attestation: 'RAL1' },
      corroboration: { observed_presence: { with: ['authority_attestation'], ceiling: 'RAL2' } },
    };
    const lifted = evaluateResidence(rule, [presence, attestation], 'KT', now);
    check('with a rule and a second method it reaches the declared ceiling',
      lifted.level === 'RAL2' && lifted.satisfied && lifted.method === 'observed_presence' && lifted.corroboratedBy === 'authority_attestation',
      JSON.stringify(lifted));
    check('a second piece of the same method does not corroborate',
      evaluateResidence(rule, [presence, { ...presence, source: 'Q' }], 'KT', now).level === 'RAL1');
    check('nor one about another unit',
      evaluateResidence(rule, [presence, { ...attestation, adminUnit: 'KN' }], 'KT', now).level === 'RAL1');
    check('nor a method the rule does not name',
      evaluateResidence({ ...rule, acceptedMethods: [...policy.acceptedMethods, 'document'] }, [presence, { method: 'document', adminUnit: 'KT', asOf: now }], 'KT', now).corroboratedBy === undefined);
    check('stale evidence is not lifted by a fresh second piece',
      evaluateResidence({ ...rule, recencyDays: 30 }, [{ ...presence, asOf: undefined }, attestation], 'KT', now).level === 'RAL1');
  }

  // -------------------------------------------------------------------------------------
  const key = await KeyStore.generate('address-verification-key');
  const issuerDid = didKeyFromJwk(key.publicJwk);

  console.log('\nconfigurations that could not mean what they say are refused at load:');
  {
    check('one that declares nothing loads, with no authority', parseCountryConfig(raw(issuerDid)).addressVerification.authorities.length === 0);
    check('a declared authority loads', loads(raw(issuerDid, { authorities: [REGISTER] })) === null, loads(raw(issuerDid, { authorities: [REGISTER] })) ?? '');
    const dup = loads(raw(issuerDid, { authorities: [REGISTER, REGISTER] }));
    check('a duplicate authority id', /duplicate address authority id/.test(dup ?? ''), dup ?? '');
    const unaccepted = loads(raw(issuerDid, { authorities: [PRESENCE] }));
    check('an authority whose method the policy does not accept', /could never count/.test(unaccepted ?? ''), unaccepted ?? '');
    const shape = loads(raw(issuerDid, { authorities: [{ ...REGISTER, request: { path: '/c', bodyTemplate: { unit: '{unit}' } } }] }));
    check('an authority that is never told who it is asked about', /carries no \{identifier/.test(shape ?? ''), shape ?? '');
    const orphan = loads(raw(issuerDid, { selfService: { addressVerification: { accepts: ['address_register_match'] } } }));
    check('a self-service method with no authority behind it', /no address authority is declared/.test(orphan ?? ''), orphan ?? '');
    const high = loads(raw(issuerDid, {
      residence: { acceptedMethods: ['authority_attestation', 'geospatial_match'], methodCeiling: { geospatial_match: 'RAL1' } },
      selfService: { addressVerification: { locationCeiling: 'RAL2' } },
    }));
    check('a self-service location ceiling above the desk’s', /may not count/.test(high ?? ''), high ?? '');
    const selfRule = loads(raw(issuerDid, {
      residence: { acceptedMethods: ['authority_attestation', 'observed_presence'], corroboration: { observed_presence: { with: ['observed_presence'], ceiling: 'RAL2' } } },
    }));
    check('a method corroborating itself', /cannot corroborate itself/.test(selfRule ?? ''), selfRule ?? '');
    const pointless = loads(raw(issuerDid, {
      residence: { acceptedMethods: ['authority_attestation', 'observed_presence'], corroboration: { observed_presence: { with: ['authority_attestation'], ceiling: 'RAL1' } } },
    }));
    check('a corroboration rule that raises nothing', /would do nothing/.test(pointless ?? ''), pointless ?? '');
    const lowered = loads(raw(issuerDid, { residence: { acceptedMethods: ['authority_attestation', 'geospatial_match'], methodCeiling: { geospatial_match: 'RAL0' } } }));
    check('a desk that lowered the location ceiling still loads with self-service undeclared', lowered === null, lowered ?? '');
    const borrowed = loads(raw(issuerDid, {
      residence: { acceptedMethods: ['authority_attestation', 'observed_presence'] },
      authorities: [PRESENCE],
      selfService: { addressVerification: { accepts: ['observed_presence'] } },
    }));
    check('self-service over an authority asked only about a reference the applicant supplies', /somebody else/.test(borrowed ?? ''), borrowed ?? '');
    const partial = loads(raw(issuerDid, { residence: { methodCeiling: { authority_attestation: 'RAL2' } } }));
    check('a ceiling for one method need not name the others', partial === null, partial ?? '');
  }

  // -------------------------------------------------------------------------------------
  const build = (cfg: CountryConfig, fetchImpl?: typeof fetch) => {
    const residents = new InMemoryStore();
    const refusals = new CountingRefusalStore();
    const residency = new ResidencyService(
      new ProviderRegistry('address-verification-pepper'),
      new VcIssuer(key),
      residents,
      () => 'https://example/status/ng.json',
      undefined,
      buildDefaultAssuranceRegistry(),
      refusals,
      undefined,
      undefined,
      fetchImpl ? (c) => buildAddressAuthorities(c.addressVerification.authorities, fetchImpl) : undefined,
    );
    return { residents, residency, refusals };
  };
  const desk = { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN }, binding: { method: 'attended_comparison' as const } };
  const why = (r: { status: string; reason?: string }) => (r.status === 'rejected' ? (r.reason ?? '') : r.status);

  console.log('\nat a desk, through the real service:');
  {
    const none = parseCountryConfig(raw(issuerDid));
    const a = build(none);
    const attested = await a.residency.issue(none, { ...desk, residenceEvidence: [{ method: 'authority_attestation', reportedUnit: 'KT' }] });
    check('with no authority declared an attestation issues as it always did', attested.status === 'issued' && attested.addressChecks === undefined, why(attested));

    const typed = await build(none).residency.issue(none, {
      ...desk,
      residenceEvidence: [{ method: 'address_register_match', reportedUnit: 'KT', asOf: TODAY, source: 'I said so' }],
    });
    check('a register match typed into the request is discarded', typed.status === 'rejected' && /BELOW_RAL2_GOT_RAL0/.test(why(typed)), why(typed));

    const cfg = parseCountryConfig(raw(issuerDid, { authorities: [REGISTER] }));
    const svc = standIn(() => yes());
    const b = build(cfg, svc.impl);
    const unbound = await b.residency.issue(cfg, { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN } });
    check('nobody is asked before ownership is established', unbound.status === 'rejected' && svc.calls.length === 0, why(unbound));

    const optional = parseCountryConfig(raw(issuerDid, { authorities: [REGISTER], binding: { required: false, acceptedMethods: ['attended_comparison'] } }));
    const lookupOnly = standIn(() => yes());
    const unboundOptional = await build(optional, lookupOnly.impl).residency.issue(optional, { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN }, addressVerification: {} });
    check('  nor where binding is optional and none was achieved, even on request',
      lookupOnly.calls.length === 0 && unboundOptional.status === 'rejected', why(unboundOptional));

    console.log('  when an authority is asked is the jurisdiction\'s choice:');
    const defaulted = parseCountryConfig({ ...raw(issuerDid, { authorities: [REGISTER] }), addressVerification: { authorities: [REGISTER] } });
    check('  undeclared, it is on request only', defaulted.addressVerification.ask === 'on_request');
    const onRequest = standIn(() => yes());
    const notAsked = await build(defaulted, onRequest.impl).residency.issue(defaulted, desk);
    check('  on request only: short of the level and not asked for, nobody is asked',
      onRequest.calls.length === 0 && notAsked.status === 'rejected' && notAsked.addressChecks === undefined, why(notAsked));
    const requested = await build(defaulted, onRequest.impl).residency.issue(defaulted, { ...desk, addressVerification: {} });
    check('  on request only: asked for, the authority is asked and its answer issues',
      onRequest.calls.length === 1 && requested.status === 'issued', why(requested));
    const bad = loads({ ...raw(issuerDid), addressVerification: { ask: 'always' } });
    check('  a value that is neither is refused at load', bad !== null);

    const issued = await b.residency.issue(cfg, desk);
    check('where the jurisdiction opts in, short of the level the authority is asked and its answer issues', issued.status === 'issued' && svc.calls.length === 1, why(issued));
    if (issued.status === 'issued') {
      const r = issued.record.residence;
      check('  at the method’s ceiling, as that method', r.assuranceLevel === 'RAL2' && r.method === 'address_register_match');
      check('  the record says who answered and under what reference', r.source === 'State Population Register' && r.ref === 'TX-778', JSON.stringify(r));
      check('  and when the authority says residence began', r.since === '2020-01-15');
      check('  the check is on the result the audit entry is written from',
        issued.addressChecks?.length === 1 && issued.addressChecks[0].matched && issued.addressChecks[0].kind === 'address_register_match');
      const erased = await b.residents.erase(issued.residentId, 'tombstone-av', new Date());
      check('  erasure destroys the reference and keeps who answered', erased?.residence.ref === undefined && erased?.residence.source === 'State Population Register');
    }

    const elsewhere = standIn(() => yes({ unitCode: 'KN' }));
    const other = await build(cfg, elsewhere.impl).residency.issue(cfg, desk);
    check('an answer naming another unit does not count', other.status === 'rejected' && /BELOW_RAL2/.test(why(other)), why(other));
    check('  and the refusal still records that the authority was asked', other.status === 'rejected' && other.addressChecks?.length === 1);

    const down = standIn(() => ({ status: 500 }));
    const failed = await build(cfg, down.impl).residency.issue(cfg, desk);
    check('an authority error yields no evidence, and the policy decides on what remains', failed.status === 'rejected' && /BELOW_RAL2_GOT_RAL0/.test(why(failed)), why(failed));
    const failedButAttested = await build(cfg, down.impl).residency.issue(cfg, {
      ...desk, addressVerification: {}, residenceEvidence: [{ method: 'authority_attestation', reportedUnit: 'KT' }],
    });
    check('  so an applicant with other evidence is not refused by an outage', failedButAttested.status === 'issued', why(failedButAttested));

    const quiet = standIn(() => yes());
    const sufficient = await build(cfg, quiet.impl).residency.issue(cfg, { ...desk, residenceEvidence: [{ method: 'authority_attestation', reportedUnit: 'KT' }] });
    check('an applicant whose evidence already suffices is not disclosed to anybody', sufficient.status === 'issued' && quiet.calls.length === 0);
    const asked = await build(cfg, quiet.impl).residency.issue(cfg, { ...desk, addressVerification: {}, residenceEvidence: [{ method: 'authority_attestation', reportedUnit: 'KT' }] });
    check('  unless the request asks for the check', asked.status === 'issued' && quiet.calls.length === 1);

    const stale = parseCountryConfig(raw(issuerDid, { authorities: [REGISTER], residence: { recencyDays: 30 } }));
    const undated = await build(stale, standIn(() => yes({ checkedAt: undefined })).impl).residency.issue(stale, desk);
    check('an undated answer is stale under a recency rule', undated.status === 'rejected' && /GOT_RAL1/.test(why(undated)), why(undated));

    const modes = parseCountryConfig(raw(issuerDid, { authorities: [REGISTER], residence: { modes: { noFixedAbode: { allowed: true } } } }));
    const nfa = standIn(() => yes());
    await build(modes, nfa.impl).residency.issue(modes, { ...desk, residenceMode: 'no_fixed_abode', addressVerification: {} });
    check('nobody is asked about a person with no fixed abode: only a person can vouch there', nfa.calls.length === 0);

    const anchored = parseCountryConfig(raw(issuerDid, { authorities: [REGISTER], residence: { anchor: 'address' } }));
    const unconfirmed = await build(anchored, standIn(() => yes({ addressMatches: false })).impl).residency.issue(anchored, { ...desk, address: ADDRESS });
    check('under address anchoring, an answer that does not confirm the address does not count', unconfirmed.status === 'rejected', why(unconfirmed));
    const confirmed = await build(anchored, standIn(() => yes()).impl).residency.issue(anchored, { ...desk, address: ADDRESS });
    check('  and one that does anchors the record to the address claimed',
      confirmed.status === 'issued' && confirmed.record.residence.address?.lines[0] === ADDRESS.lines[0], why(confirmed));
  }

  // -------------------------------------------------------------------------------------
  console.log('\na location capture is a sample, and is kept nowhere:');
  {
    const cfg = parseCountryConfig(raw(issuerDid, { authorities: [BOUNDARY], residence: { acceptedMethods: ['authority_attestation', 'geospatial_match'] } }));
    const svc = standIn(() => ({ body: { inside: true, at: TODAY } }));
    const { residents, residency } = build(cfg, svc.impl);
    const issued = await residency.issue(cfg, { ...desk, addressVerification: { location: { latitude: LAT, longitude: LON, accuracyMeters: 12 } } });
    check('the capture reaches the authority', svc.calls[0]?.body?.lat === String(LAT) && svc.calls[0]?.body?.lon === String(LON));
    check('and a yes about the unit asked establishes residence there',
      issued.status === 'issued' && issued.record.residence.method === 'geospatial_match' && issued.record.residence.unit === 'KT', why(issued));
    if (issued.status === 'issued') {
      const stored = JSON.stringify(await residents.findByResidentId(issued.residentId));
      const everything = stored + JSON.stringify(issued.record) + JSON.stringify(issued.addressChecks) + Buffer.from(issued.credentialJwt.split('.')[1], 'base64url').toString();
      check('no coordinate is in the stored record, the credential, or the audited result',
        !everything.includes(String(LAT)) && !everything.includes(String(LON)) && !/latitude|longitude/i.test(everything));
    }
    const missing = standIn(() => ({ body: { inside: true, at: TODAY } }));
    const without = await build(cfg, missing.impl).residency.issue(cfg, desk);
    check('with no capture the question is not sent', missing.calls.length === 0 && without.status === 'rejected', why(without));
  }

  // -------------------------------------------------------------------------------------
  console.log('\non the self-service channel:');
  {
    let clock = Date.now();
    const selfBuild = (cfg: CountryConfig, fetchImpl: typeof fetch) => {
      const { residents, residency } = build(cfg, fetchImpl);
      const self = new SelfEnrolmentService(residency, new InMemorySelfEnrolmentStore(), 'address-verification-pepper', () => new Date(clock));
      return { residents, self };
    };
    const selfRaw = (over: Over) =>
      raw(issuerDid, {
        foundational: { authenticatesApplicant: true },
        binding: { required: true, acceptedMethods: ['authoritative_authentication'] },
        ...over,
        selfService: { enabled: true, ...(over.selfService ?? {}) },
      });
    const run = async (cfg: CountryConfig, fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) => {
      clock += 1000;
      const { self, residents } = selfBuild(cfg, fetchImpl);
      const started = await self.start(cfg, { subnationalUnit: 'KT', identifiers: { nin: NIN } });
      if (started.status !== 'started') throw new Error('self-enrolment did not start');
      const done = await self.complete(cfg, { reference: started.reference, identifiers: { nin: NIN, otp: MOCK_ONE_TIME_CODE }, ...extra });
      return { done, residents };
    };

    const closed = parseCountryConfig(selfRaw({ authorities: [REGISTER] }));
    const svc1 = standIn(() => yes());
    const refused = await run(closed, svc1.impl);
    check('an authority declared for the desk is not asked here by default',
      svc1.calls.length === 0 && refused.done.outcome.status === 'refused' &&
        refused.done.outcome.reason === 'SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE',
      JSON.stringify(refused.done.outcome));

    const open = parseCountryConfig(selfRaw({ authorities: [REGISTER], selfService: { addressVerification: { accepts: ['address_register_match'] } } }));
    const svc2 = standIn(() => yes());
    const ok = await run(open, svc2.impl);
    check('listed for this channel, it is asked and its answer issues', svc2.calls.length === 1 && ok.done.outcome.status === 'issued', JSON.stringify(ok.done.outcome));
    check('  the one-time code is not what it was sent', !Object.values(svc2.calls[0]?.body ?? {}).includes(MOCK_ONE_TIME_CODE));
    const record = ok.done.internal.record;
    check('  the record rests on the authority, at its level', record?.residence.method === 'address_register_match' && record.residence.assuranceLevel === 'RAL2' && record.residence.source === 'State Population Register');
    check('  and the decision is recorded as automated: no person was involved', !!record && isAutomatedDecider(relationshipOf(record).decidedBy));
    check('  the check reaches the audit trail', ok.done.internal.addressChecks?.length === 1);

    const location = { addressVerification: { location: { latitude: LAT, longitude: LON } } };
    const geo = (selfService: Record<string, unknown>) =>
      parseCountryConfig(selfRaw({
        authorities: [BOUNDARY],
        residence: { acceptedMethods: ['authority_attestation', 'geospatial_match'] },
        selfService: { addressVerification: { accepts: ['geospatial_match'], ...selfService } },
      }));
    const inside = () => ({ body: { inside: true, at: TODAY } });
    const capped = await run(geo({}), standIn(inside).impl, location);
    check('a location here is worth RAL1 unless the jurisdiction says otherwise',
      capped.done.outcome.status === 'refused' && capped.done.outcome.reason === 'SELF_SERVICE_NEEDS_ATTENDED_EVIDENCE',
      JSON.stringify(capped.done.outcome));
    const raised = await run(geo({ locationCeiling: 'RAL2' }), standIn(inside).impl, location);
    check('  and what it says when it does', raised.done.outcome.status === 'issued' && raised.done.internal.record?.residence.assuranceLevel === 'RAL2', JSON.stringify(raised.done.outcome));
    const everything = JSON.stringify(raised.done) + JSON.stringify(await raised.residents.findByResidentId(raised.done.outcome.status === 'issued' ? raised.done.outcome.residentId : ''));
    check('  with no coordinate left behind', !everything.includes(String(LAT)) && !everything.includes(String(LON)));
  }

  // -------------------------------------------------------------------------------------
  console.log('\nan officer approving an application may ask, as at any desk:');
  {
    // The default: an authority is asked only on request. An approval is a desk decision, so
    // the officer has to be able to make that request there too.
    const cfg = parseCountryConfig(raw(issuerDid, { authorities: [REGISTER], ask: 'on_request', applications: { enabled: true } }));
    const run = async (officer: Record<string, unknown>) => {
      const svc = standIn(() => yes());
      const { residency } = build(cfg, svc.impl);
      const applications = new ApplicationService(residency, new InMemoryApplicationStore(), new InMemorySelfEnrolmentStore(), 'address-verification-pepper');
      const submitted = await applications.submit(cfg, { subnationalUnit: 'KT', identifiers: { nin: NIN } });
      if (submitted.status !== 'submitted') throw new Error('application was not submitted: ' + submitted.status);
      const result = await applications.approve(cfg, submitted.application.id, {
        identifiers: { nin: NIN },
        binding: { method: 'attended_comparison' },
        decidedBy: 'operator:officer-1',
        ...officer,
      });
      return { svc, result };
    };
    const silent = await run({});
    check('without the officer asking, nobody is asked and the engine refuses for want of evidence',
      silent.svc.calls.length === 0 && silent.result.status === 'rejected', silent.result.status);
    const asked = await run({ addressVerification: {} });
    check('when the officer asks, the authority is asked and its answer approves',
      asked.svc.calls.length === 1 && asked.result.status === 'approved', asked.result.status);
    check('  the record rests on the authority, and the check is there for the audit entry',
      asked.result.status === 'approved' &&
        asked.result.issued.record.residence.method === 'address_register_match' &&
        asked.result.issued.addressChecks?.length === 1);
    const elsewhere = standIn(() => yes({ unitCode: 'KN' }));
    const { residency } = build(cfg, elsewhere.impl);
    const applications = new ApplicationService(residency, new InMemoryApplicationStore(), new InMemorySelfEnrolmentStore(), 'address-verification-pepper');
    const submitted = await applications.submit(cfg, { subnationalUnit: 'KT', identifiers: { nin: NIN } });
    if (submitted.status !== 'submitted') throw new Error('application was not submitted');
    const refused = await applications.approve(cfg, submitted.application.id, {
      identifiers: { nin: NIN }, binding: { method: 'attended_comparison' }, decidedBy: 'operator:officer-1', addressVerification: {},
    });
    check('  and a refusal after asking still carries that the authority was asked',
      refused.status === 'rejected' && refused.addressChecks?.length === 1, refused.status);
  }

  // -------------------------------------------------------------------------------------
  console.log('\na visit is its own kind of answer, and a check may take days (ADR-0025):');
  {
    check('a visit authority whose request names nobody is refused when built',
      throwsWith(() => new GenericHttpAddressAuthority({ ...VISIT, start: undefined, request: { path: '/v', bodyTemplate: { unit: '{unit}' } } }), /carries no \{identifier/));
    check('so is one whose START names nobody',
      throwsWith(() => new GenericHttpAddressAuthority({ ...VISIT, start: { path: '/visits', bodyTemplate: { unit: '{unit}' }, referencePath: 'visit.id' } }), /start request carries no \{identifier/));
    check('and one that begins a check it could never ask about',
      throwsWith(() => new GenericHttpAddressAuthority({ ...VISIT, request: { method: 'GET', path: '/visits' } }), /carries no \{reference\}/));

    const question = { identifiers: { nin: NIN }, claimedUnit: 'KT', address: ADDRESS };
    const svc = visitService(() => 'scheduled');
    const authority = new GenericHttpAddressAuthority(VISIT, svc.impl);
    const begun = await authority.start!(question);
    check('starting begins a check and returns the reference the response names',
      begun.started && begun.reference === 'VISIT-42' && svc.calls[0].body?.id === NIN && svc.calls[0].body?.address === ADDRESS.lines[0], JSON.stringify(begun));
    const failed = await new GenericHttpAddressAuthority(VISIT, standIn(() => ({ status: 502 })).impl).start!(question);
    check('a start that fails starts nothing', !failed.started && failed.reason === 'HTTP_502' && failed.reference === undefined);
    const nameless = await new GenericHttpAddressAuthority(VISIT, standIn(() => ({ body: { visit: {} } })).impl).start!(question);
    check('a start that names no reference starts nothing', !nameless.started && nameless.reason === 'NO_REFERENCE');
    check('an authority with no start block cannot be started', new GenericHttpAddressAuthority(REGISTER, standIn(() => yes()).impl).start === undefined);

    const notYet = await authority.verify({ ...question, reference: 'VISIT-42' });
    check('"not yet" is pending: not a match, and not a non-match', notYet.pending === true && notYet.matched === false && notYet.reason === 'PENDING', JSON.stringify(notYet));
    check('  it was asked for by the reference', svc.calls[1].url.endsWith('/visits/VISIT-42'));
    const done = await new GenericHttpAddressAuthority(VISIT, visitService(() => 'confirmed').impl).verify({ ...question, reference: 'VISIT-42' });
    check('a confirmed visit matches, as a visit', done.matched && done.kind === 'agent_visit' && !done.pending);
    const refusedVisit = await new GenericHttpAddressAuthority(VISIT, visitService(() => 'not_found_at_address').impl).verify({ ...question, reference: 'VISIT-42' });
    check('a visit that did not find them is a non-match, not pending', !refusedVisit.matched && !refusedVisit.pending && refusedVisit.reason === 'NO_MATCH');
    check('pending yields no evidence', evidenceFromVerdict(notYet, { units: [{ code: 'KT', name: 'Katsina' }] }) === undefined);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nat a desk, a pending check decides nothing:');
  {
    const visitRaw = { authorities: [VISIT], ask: 'on_request' as const, residence: { acceptedMethods: ['authority_attestation', 'agent_visit'] } };
    const cfg = parseCountryConfig(raw(issuerDid, visitRaw));
    const typed = await build(cfg).residency.issue(cfg, { ...desk, residenceEvidence: [{ method: 'agent_visit', reportedUnit: 'KT', asOf: TODAY }] });
    check('a visit typed into the request is discarded', typed.status === 'rejected' && /BELOW_RAL2_GOT_RAL0/.test(why(typed)), why(typed));

    const waiting = build(cfg, visitService(() => 'scheduled').impl);
    const pending = await waiting.residency.issue(cfg, { ...desk, addressVerification: { reference: 'VISIT-42' } });
    check('with the policy otherwise unmet the engine returns pending',
      pending.status === 'pending' && pending.reason === 'ADDRESS_CHECK_PENDING' && pending.addressChecks[0]?.pending === true, pending.status);
    check('  and records no refusal: nothing was decided', waiting.refusals.saved === 0);

    const enough = build(cfg, visitService(() => 'scheduled').impl);
    const issuedAnyway = await enough.residency.issue(cfg, { ...desk, addressVerification: { reference: 'VISIT-42' }, residenceEvidence: [{ method: 'authority_attestation', reportedUnit: 'KT' }] });
    check('with the policy met by other evidence a pending check does not hold it up',
      issuedAnyway.status === 'issued' && issuedAnyway.record.residence.method === 'authority_attestation', why(issuedAnyway));

    const no = build(cfg, visitService(() => 'not_found_at_address').impl);
    const refused = await no.residency.issue(cfg, { ...desk, addressVerification: { reference: 'VISIT-42' } });
    check('a visit that says no is still a refusal, and is recorded', refused.status === 'rejected' && no.refusals.saved === 1, why(refused));

    const confirmed = await build(cfg, visitService(() => 'confirmed').impl).residency.issue(cfg, { ...desk, addressVerification: { reference: 'VISIT-42' } });
    check('a confirmed visit issues at its ceiling, as a visit',
      confirmed.status === 'issued' && confirmed.record.residence.method === 'agent_visit' && confirmed.record.residence.assuranceLevel === 'RAL2' &&
        confirmed.record.residence.source === 'Field Verification Service', why(confirmed));

    const perAuthority = visitService(() => 'confirmed');
    const byId = await build(cfg, perAuthority.impl).residency.issue(cfg, { ...desk, addressVerification: { reference: 'WRONG', references: { 'door-visit': 'VISIT-42' } } });
    check('a reference given for one authority wins over one given for all',
      byId.status === 'issued' && perAuthority.calls[0].url.endsWith('/visits/VISIT-42'), perAuthority.calls[0]?.url);

    const borrowed = loads(raw(issuerDid, { ...visitRaw, selfService: { addressVerification: { accepts: ['agent_visit'] } } }));
    check('self-service over a visit asked for by reference alone is refused at load', /somebody else/.test(borrowed ?? ''), borrowed ?? 'loaded');
  }

  // -------------------------------------------------------------------------------------
  console.log('\nan application is where a check waits:');
  {
    const cfg = parseCountryConfig(raw(issuerDid, {
      authorities: [VISIT], ask: 'on_request', applications: { enabled: true },
      residence: { acceptedMethods: ['authority_attestation', 'agent_visit'] },
    }));
    let status = 'scheduled';
    const svc = visitService(() => status);
    const { residency, refusals } = build(cfg, svc.impl);
    const applications = new ApplicationService(residency, new InMemoryApplicationStore(), new InMemorySelfEnrolmentStore(), 'address-verification-pepper');
    const submitted = await applications.submit(cfg, { subnationalUnit: 'KT', identifiers: { nin: NIN }, address: ADDRESS });
    if (submitted.status !== 'submitted') throw new Error('application was not submitted: ' + submitted.status);
    const id = submitted.application.id;
    const officer = { identifiers: { nin: NIN }, binding: { method: 'attended_comparison' as const } };

    const wrong = await applications.startAddressCheck(cfg, id, { identifiers: { nin: '12345678942' }, binding: officer.binding, startedBy: 'operator:officer-1' });
    check('a check for an identifier that is not the application’s is refused before anybody is asked',
      wrong.status === 'conflict' && wrong.reason === 'IDENTIFIER_DOES_NOT_MATCH_APPLICATION' && svc.calls.length === 0, wrong.status);
    const unbound = await applications.startAddressCheck(cfg, id, { identifiers: { nin: NIN }, startedBy: 'operator:officer-1' });
    check('and for an applicant nobody bound to the identity, nothing is started',
      unbound.status === 'not_started' && /APPLICANT_BINDING_REQUIRED/.test(unbound.reason) && svc.calls.length === 0, JSON.stringify(unbound));
    check('  and the application has not moved', (await applications.findById(id))?.status === 'SUBMITTED');

    const started = await applications.startAddressCheck(cfg, id, { ...officer, startedBy: 'operator:officer-1' });
    check('starting a check begins it with the authority', started.status === 'started' && svc.calls.length === 1 && svc.calls[0].body?.id === NIN, started.status);
    const held = await applications.findById(id);
    check('  the application keeps the reference and waits in EVIDENCE_PENDING',
      held?.status === 'EVIDENCE_PENDING' && held.addressChecks?.length === 1 && held.addressChecks[0].reference === 'VISIT-42' && held.addressChecks[0].authorityId === 'door-visit',
      JSON.stringify(held?.addressChecks));
    check('  and its history says why', held?.history.at(-1)?.note === 'ADDRESS_CHECK_STARTED');

    const early = await applications.approve(cfg, id, { ...officer, decidedBy: 'operator:officer-1' });
    check('approving while the visit is pending decides nothing', early.status === 'evidence_pending', early.status);
    check('  the result was asked for by the stored reference, which the officer did not supply', svc.calls.at(-1)?.url.endsWith('/visits/VISIT-42') === true);
    check('  no refusal is recorded and the application still waits', refusals.saved === 0 && (await applications.findById(id))?.status === 'EVIDENCE_PENDING');

    status = 'confirmed';
    const later = await applications.approve(cfg, id, { ...officer, decidedBy: 'operator:officer-1' });
    check('approving once the visit is confirmed issues', later.status === 'approved', later.status);
    check('  resting on the visit', later.status === 'approved' && later.issued.record.residence.method === 'agent_visit');

    const noStart = parseCountryConfig(raw(issuerDid, { authorities: [REGISTER], ask: 'on_request', applications: { enabled: true } }));
    const svc2 = standIn(() => yes());
    const b2 = build(noStart, svc2.impl);
    const apps2 = new ApplicationService(b2.residency, new InMemoryApplicationStore(), new InMemorySelfEnrolmentStore(), 'address-verification-pepper');
    const s2 = await apps2.submit(noStart, { subnationalUnit: 'KT', identifiers: { nin: NIN } });
    if (s2.status !== 'submitted') throw new Error('application was not submitted');
    const none = await apps2.startAddressCheck(noStart, s2.application.id, { ...officer, startedBy: 'operator:officer-1' });
    check('with no authority that can be started, nothing is started and nothing changes',
      none.status === 'not_started' && none.reason === 'NO_AUTHORITY_TO_START' && svc2.calls.length === 0 &&
        (await apps2.findById(s2.application.id))?.status === 'SUBMITTED', JSON.stringify(none));
  }

  // -------------------------------------------------------------------------------------
  console.log('\non the self-service channel a pending check is said as it is:');
  {
    const cfg = parseCountryConfig(raw(issuerDid, {
      foundational: { authenticatesApplicant: true },
      binding: { required: true, acceptedMethods: ['authoritative_authentication'] },
      authorities: [VISIT_NAMING_PERSON], ask: 'on_request',
      residence: { acceptedMethods: ['authority_attestation', 'agent_visit'] },
      selfService: { enabled: true, addressVerification: { accepts: ['agent_visit'] } },
    }));
    const go = async (status: string) => {
      const svc = visitService(() => status);
      const { residency, refusals } = build(cfg, svc.impl);
      const self = new SelfEnrolmentService(residency, new InMemorySelfEnrolmentStore(), 'address-verification-pepper');
      const started = await self.start(cfg, { subnationalUnit: 'KT', identifiers: { nin: NIN } });
      if (started.status !== 'started') throw new Error('self-enrolment did not start');
      const done = await self.complete(cfg, { reference: started.reference, identifiers: { nin: NIN, otp: MOCK_ONE_TIME_CODE }, addressVerification: { reference: 'VISIT-42' } });
      return { done, refusals, svc };
    };
    const waiting = await go('scheduled');
    check('pending is returned as pending', waiting.done.outcome.status === 'pending', JSON.stringify(waiting.done.outcome));
    check('  with no refusal written', waiting.refusals.saved === 0);
    check('  and the authority was told who it was asked about', waiting.svc.calls[0].url.includes(`id=${NIN}`));
    const done = await go('confirmed');
    check('a confirmed visit issues', done.done.outcome.status === 'issued', JSON.stringify(done.done.outcome));
    const record = done.done.internal.record;
    check('  and the decision is recorded as automated: the visitor was not this jurisdiction’s officer',
      !!record && record.residence.method === 'agent_visit' && isAutomatedDecider(relationshipOf(record).decidedBy));
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe record of processing names every authority and what it is sent:');
  {
    const cfg = parseCountryConfig(raw(issuerDid, { authorities: [REGISTER] }));
    const ropa = JSON.stringify(recordOfProcessing(cfg));
    check('the authority is a recipient', ropa.includes('address authority State Population Register (address_register_match)'));
    check('with the identifier its request names', ropa.includes('identifier:nin'));
    check('a deployment with none lists none', !JSON.stringify(recordOfProcessing(parseCountryConfig(raw(issuerDid)))).includes('address authority'));
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
