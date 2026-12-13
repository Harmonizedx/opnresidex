// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * The two parts of self-enrolment a jurisdiction adds on top of the channel itself
 * (ADR-0019 sections 3 and 8).
 *
 * **A face match is a step-up, never a substitute.** Where a jurisdiction requires one, an
 * applicant the identity source authenticated is still refused unless the biometric
 * authority says the capture matches the portrait on the identity record AND says it checked
 * that the capture was of a live person. The verdict is the authority's; nothing the
 * applicant's device says is read, because there is nowhere to say it. A capture is a sample:
 * it reaches the authority and nothing else.
 *
 * **A service sets its own bar and never enrols.** A relying party may be listed as an entry
 * point, and may be given a minimum residence level. Below the minimum a resident still signs
 * in, the service's sector scope is withheld, and only a service that declared a minimum is
 * told the resident's residence level.
 *
 * `smoke:sso-oidc` drives the second through the real OpenID provider, and the full-stack
 * suite drives both through the real application.
 */
import { InMemoryStore } from '../src/core/residency/ports';
import { InMemoryRefusalStore } from '../src/core/residency/refusal';
import { ResidencyService, SELF_SERVICE_FACE_MATCH_UNAVAILABLE } from '../src/core/residency/residency-service';
import { ProviderRegistry } from '../src/core/foundational/registry';
import { MOCK_ONE_TIME_CODE } from '../src/core/foundational/adapters/mock.adapter';
import { VcIssuer } from '../src/core/credentials/vc-issuer';
import { KeyStore } from '../src/core/credentials/keystore';
import { didKeyFromJwk } from '../src/core/credentials/did';
import { parseCountryConfig, CountryConfig } from '../src/core/config/country-config';
import { buildDefaultAssuranceRegistry } from '../src/core/assurance/profiles';
import { InMemorySelfEnrolmentStore, SelfEnrolmentService } from '../src/core/enrolment/self-enrolment';
import {
  BiometricMatcher,
  BiometricMatchResult,
  GenericHttpBiometricMatcher,
  IdentityBiometricCapture,
  MockBiometricMatcher,
  isLiveMatch,
} from '../src/core/proofing/biometric';
import {
  findRelyingParty,
  isEntryPoint,
  residenceClaimsFor,
  scopesUnderMinimum,
  serviceAccessFor,
} from '../src/core/sso/service-access';
import { grantAgreesWithAccess, writeScopes, ScopedGrant } from '../src/sso/service-grant';
import { consentPage, loginPage } from '../src/sso/interaction.views';
import { recordOfProcessing } from '../src/core/privacy/compliance';
import { decodeJwt } from 'jose';
import { installShippedAdapters } from '../src/adapters';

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

// MOCK matches an identifier whose last digit is even.
const NIN = '12345678940';
const NIN_OTHER = '12345678942';

type Over = {
  foundational?: Record<string, unknown>;
  residency?: Record<string, unknown>;
  selfService?: Record<string, unknown>;
  enrolment?: Record<string, unknown>;
  biometric?: Record<string, unknown>;
  oidc?: Record<string, unknown>;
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
    },
    enrolment: {
      selfService: { enabled: true, ...over.selfService },
      deskPath: 'Any Katsina enrolment office, weekdays 8 to 4',
      ...over.enrolment,
    },
    ...(over.biometric ? { biometric: over.biometric } : {}),
    ...(over.oidc ? { oidc: over.oidc } : {}),
    subnationalUnits: [{ code: 'KT', name: 'Katsina', parent: 'NG', level: 'state' }],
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

const RPS = [
  { clientId: 'clinic', name: 'Clinic', sector: 'health', redirectUris: ['https://clinic.example/cb'] },
  {
    clientId: 'subsidy',
    name: 'Subsidy Programme',
    sector: 'subsidy',
    redirectUris: ['https://subsidy.example/cb'],
    minimumResidenceLevel: 'RAL2',
  },
];

/** A matcher that records what it was asked, and answers what the test tells it to. */
class RecordingMatcher implements BiometricMatcher {
  asked: IdentityBiometricCapture[] = [];
  constructor(private answer: (c: IdentityBiometricCapture) => BiometricMatchResult | Promise<BiometricMatchResult>) {}
  async match(): Promise<BiometricMatchResult> {
    throw new Error('the resident-keyed match is not used at enrolment');
  }
  async matchIdentity(capture: IdentityBiometricCapture): Promise<BiometricMatchResult> {
    this.asked.push(capture);
    return this.answer(capture);
  }
}

async function main() {
  console.log('\n== self-enrolment: the face match and the service bar ==\n');

  const key = await KeyStore.generate('step-up-key');
  const issuerDid = didKeyFromJwk(key.publicJwk);
  const FACE = { selfService: { faceMatch: 'required' }, biometric: { provider: 'MOCK' } };

  const build = (cfg: CountryConfig, matcher: BiometricMatcher | null) => {
    const refusals = new InMemoryRefusalStore();
    const residents = new InMemoryStore();
    const residency = new ResidencyService(
      new ProviderRegistry('step-up-pepper'),
      new VcIssuer(key),
      residents,
      () => 'https://id.katsina.gov.ng/status/ng.json',
      undefined,
      buildDefaultAssuranceRegistry(),
      refusals,
    );
    const self = new SelfEnrolmentService(
      residency,
      new InMemorySelfEnrolmentStore(),
      'step-up-pepper',
      undefined,
      () => matcher,
    );
    return { refusals, residents, self };
  };
  const enrol = async (
    self: SelfEnrolmentService,
    cfg: CountryConfig,
    nin: string,
    faceCapture?: string,
  ) => {
    const started = await self.start(cfg, { subnationalUnit: 'KT', identifiers: { nin } });
    if (started.status !== 'started') throw new Error(`start: ${started.status}`);
    return self.complete(cfg, {
      reference: started.reference,
      identifiers: { nin, otp: MOCK_ONE_TIME_CODE },
      ...(faceCapture !== undefined ? { faceCapture } : {}),
    });
  };

  // -------------------------------------------------------------------------------------
  console.log('the port can be asked about an identity, and says whether liveness was checked:');
  {
    const mock = new MockBiometricMatcher();
    const ids = { countryCode: 'NG', identifiers: { nin: NIN }, modality: 'face' as const };
    const live = await mock.matchIdentity({ ...ids, sample: `live-match:${NIN}` });
    const still = await mock.matchIdentity({ ...ids, sample: `match:${NIN}` });
    const other = await mock.matchIdentity({ ...ids, sample: `live-match:${NIN_OTHER}` });
    check('a live match is a match with liveness attested', live.matched && live.livenessChecked === true && isLiveMatch(live));
    check('a match with no liveness statement is not one to rely on', still.matched && !still.livenessChecked && !isLiveMatch(still));
    check('a capture of somebody else does not match', !other.matched && !isLiveMatch(other));

    const seen: { url: string; body: string }[] = [];
    const http = (respond: unknown, status = 200) =>
      new GenericHttpBiometricMatcher(
        {
          provider: 'GENERIC_HTTP',
          baseUrl: 'https://abis.example',
          source: 'national-abis',
          request: {
            matchedFlag: { path: 'result.match' },
            livenessFlag: { path: 'result.liveness', equals: 'PASSED' },
            identity: { path: '/identity/{identifier:nin}/face', bodyTemplate: { probe: '{sample}', id: '{identifier:nin}' } },
          },
        },
        (async (url: string, init: { body?: string }) => {
          seen.push({ url: String(url), body: String(init.body ?? '') });
          return { ok: status === 200, status, json: async () => respond } as Response;
        }) as unknown as typeof fetch,
      );
    const yes = await http({ result: { match: true, liveness: 'PASSED' } }).matchIdentity({ ...ids, sample: 'PROBE' });
    check('over HTTP the authority is asked about the identifier', seen[0]?.url === `https://abis.example/identity/${NIN}/face`, seen[0]?.url);
    check('  with the capture in the body', JSON.parse(seen[0]?.body ?? '{}').probe === 'PROBE');
    check('  and its liveness statement is read from where the config says', yes.matched && yes.livenessChecked === true);
    const noLive = await http({ result: { match: true, liveness: 'NOT_RUN' } }).matchIdentity({ ...ids, sample: 'PROBE' });
    check('a match the authority did not check for liveness says so', noLive.matched && !noLive.livenessChecked);
    const claimed = await http({ result: { match: true }, livenessChecked: true }).matchIdentity({ ...ids, sample: 'PROBE' });
    check('  and a liveness flag anywhere else in the response is not it', !claimed.livenessChecked);
    const down = await http({}, 503).matchIdentity({ ...ids, sample: 'PROBE' });
    check('an authority that fails is a non-match with a reason', !down.matched && down.reason === 'HTTP_503');
    const unconfigured = await new GenericHttpBiometricMatcher({
      provider: 'GENERIC_HTTP',
      baseUrl: 'https://abis.example',
      request: { matchedFlag: { path: 'm' } },
    }).matchIdentity({ ...ids, sample: 'PROBE' });
    check('one that cannot be asked about an identity says so, and does not match', !unconfigured.matched && unconfigured.reason === 'IDENTITY_MATCH_NOT_CONFIGURED');
  }

  // -------------------------------------------------------------------------------------
  console.log('\nrequiring a face match is refused at load unless the configuration can carry it:');
  {
    const plain = parseCountryConfig(raw(issuerDid));
    check('it is off unless declared', plain.enrolment.selfService.faceMatch === 'none');
    check('a jurisdiction that declares it with an authority loads', loads(raw(issuerDid, FACE)) === null, loads(raw(issuerDid, FACE)) ?? '');
    check('without a biometric authority it does not', /biometric authority/.test(loads(raw(issuerDid, { selfService: { faceMatch: 'required' } })) ?? ''));
    check(
      'nor with the channel itself switched off',
      /no effect unless/.test(loads(raw(issuerDid, { ...FACE, selfService: { enabled: false, faceMatch: 'required' } })) ?? ''),
    );
    check(
      'nor without a desk to send a failed match to',
      /deskPath/.test(loads(raw(issuerDid, { ...FACE, enrolment: { deskPath: undefined } })) ?? ''),
    );
    const httpBio = (request: Record<string, unknown>) =>
      loads(raw(issuerDid, { ...FACE, biometric: { provider: 'GENERIC_HTTP', baseUrl: 'https://abis.example', request } }));
    check(
      'an HTTP authority must say how it is asked about an identity',
      /request\.identity/.test(httpBio({ matchedFlag: { path: 'm' }, livenessFlag: { path: 'l' } }) ?? ''),
    );
    check(
      '  and where it states liveness',
      /livenessFlag/.test(httpBio({ matchedFlag: { path: 'm' }, identity: { path: '/x' } }) ?? ''),
    );
    check(
      '  and loads when it says both',
      httpBio({ matchedFlag: { path: 'm' }, livenessFlag: { path: 'l' }, identity: { path: '/x/{identifier:nin}' } }) === null,
    );
    check(
      'a source the applicant signs in at has no identifier to ask about',
      /identifier the applicant types/.test(
        loads(raw(issuerDid, { ...FACE, foundational: { provider: 'OIDC', inputs: [], oidc: { issuer: 'https://op.example', clientId: 'c', redirectUri: 'https://x.example/cb' } } })) ?? '',
      ),
    );
    const prod = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    let refusedInProduction = false;
    try {
      new MockBiometricMatcher();
    } catch {
      refusedInProduction = true;
    }
    process.env.NODE_ENV = prod;
    check('the development matcher cannot be built in production', refusedInProduction);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nwith a face match required, the source alone is not enough:');
  const faceCfg = parseCountryConfig(raw(issuerDid, FACE));
  {
    const matcher = new RecordingMatcher((c) => new MockBiometricMatcher().matchIdentity(c));
    const { self, refusals, residents } = build(faceCfg, matcher);

    const ok = await enrol(self, faceCfg, NIN, `live-match:${NIN}`);
    check('a live match on top of the code enrols', ok.outcome.status === 'issued', JSON.stringify(ok.outcome));
    check('  the authority was asked once, about the identifier typed', matcher.asked.length === 1 && matcher.asked[0].identifiers.nin === NIN);
    check('  and was not shown the one-time code', !('otp' in matcher.asked[0].identifiers));
    const record = ok.internal.record;
    check('  the binding stays the source\'s authentication', record?.binding.method === 'authoritative_authentication');
    check(
      '  with the match recorded beside it, naming the authority',
      (record?.relationship?.evidenceRefs ?? []).includes('binding:face_match:mock-biometric-authority:liveness'),
      JSON.stringify(record?.relationship?.evidenceRefs),
    );
    check('  the audit detail carries the verdict', ok.internal.faceMatch?.matched === true && ok.internal.faceMatch.source === 'mock-biometric-authority');
    const everything = JSON.stringify({ record, internal: ok.internal, outcome: ok.outcome, refusals: await refusals.referralCounts() });
    check('  the capture is in none of what is kept or returned', !everything.includes('live-match:'));
    const vc = ok.outcome.status === 'issued' ? (decodeJwt(ok.outcome.credential) as any) : {};
    check('  nor in the credential', !JSON.stringify(vc).includes('live-match:') && !JSON.stringify(vc).includes('face_match'));
    check('  one person is on the register', (await residents.list({ limit: 5, offset: 0 })).total === 1);
  }
  const refusedWith = async (matcher: BiometricMatcher | null, capture: string | undefined, nin = NIN) => {
    const { self, refusals, residents } = build(faceCfg, matcher);
    const done = await enrol(self, faceCfg, nin, capture);
    const reference = done.outcome.status === 'refused' ? done.outcome.reference : undefined;
    const stored = reference ? await refusals.findByReference(reference) : null;
    return { done, stored, enrolled: (await residents.list({ limit: 5, offset: 0 })).total };
  };
  {
    const mock = () => new RecordingMatcher((c) => new MockBiometricMatcher().matchIdentity(c));
    const none = await refusedWith(mock(), undefined);
    check(
      'no capture is refused, though the code was right',
      none.done.outcome.status === 'refused' && none.done.outcome.reason === SELF_SERVICE_FACE_MATCH_UNAVAILABLE,
      JSON.stringify(none.done.outcome),
    );
    check('  the refusal is recorded, because the source did authenticate somebody', !!none.stored && none.stored.reason === SELF_SERVICE_FACE_MATCH_UNAVAILABLE);
    check('  it names the desk an officer will see them at', none.done.outcome.status === 'refused' && /enrolment office/.test(none.done.outcome.desk ?? ''));
    check('  and the appeal and review paths, as any refusal does', none.done.outcome.status === 'refused' && !!none.done.outcome.appealPath && !!none.done.outcome.humanReview?.path);
    check('  nobody was enrolled', none.enrolled === 0);
    check('  and the reason is kept for the audit trail only', none.done.internal.faceMatch?.reason === 'NO_CAPTURE');

    const wrong = await refusedWith(mock(), `live-match:${NIN_OTHER}`);
    check('a capture that does not match is refused', wrong.done.outcome.status === 'refused' && wrong.done.internal.faceMatch?.reason === 'NO_MATCH');
    const still = await refusedWith(mock(), `match:${NIN}`);
    check(
      'a match with no liveness statement is refused as a non-match',
      still.done.outcome.status === 'refused' &&
        still.done.outcome.reason === SELF_SERVICE_FACE_MATCH_UNAVAILABLE &&
        still.done.internal.faceMatch?.reason === 'LIVENESS_NOT_ATTESTED',
      JSON.stringify(still.done.internal.faceMatch),
    );
    const throwing = await refusedWith(new RecordingMatcher(() => { throw new Error('boom'); }), `live-match:${NIN}`);
    check('an authority that throws is a non-match, never a pass', throwing.done.outcome.status === 'refused' && throwing.done.internal.faceMatch?.reason === 'AUTHORITY_ERROR');
    const noAuthority = await refusedWith(null, `live-match:${NIN}`);
    check('with no authority to ask, nobody is waved through', noAuthority.done.outcome.status === 'refused' && noAuthority.done.internal.faceMatch?.reason === 'NO_AUTHORITY');
    const residentOnly = await refusedWith({ match: async () => ({ matched: true, source: 's', modality: 'face' }) }, `live-match:${NIN}`);
    check('  nor by a matcher that cannot be asked about an identity', residentOnly.done.outcome.status === 'refused' && residentOnly.enrolled === 0);
  }
  {
    // The face is an addition. A caller with a matching face and no proof from the source
    // gets what any unverified caller gets, and the authority is never asked.
    const matcher = new RecordingMatcher((c) => new MockBiometricMatcher().matchIdentity(c));
    const { self, refusals } = build(faceCfg, matcher);
    const started = await self.start(faceCfg, { subnationalUnit: 'KT', identifiers: { nin: NIN } });
    const done = await self.complete(faceCfg, {
      reference: started.status === 'started' ? started.reference : '',
      identifiers: { nin: NIN, otp: '000000' },
      faceCapture: `live-match:${NIN}`,
    });
    check('a matching face with a wrong code is not verified', done.outcome.status === 'not_verified');
    check('  the authority was never asked', matcher.asked.length === 0);
    check('  and nothing was recorded', (await refusals.referralCounts()).length === 0 && done.internal.faceMatch === undefined);
  }
  {
    // Where no match is required a capture is ignored, and the authority is not asked.
    const plain = parseCountryConfig(raw(issuerDid, { biometric: { provider: 'MOCK' } }));
    const matcher = new RecordingMatcher((c) => new MockBiometricMatcher().matchIdentity(c));
    const { self } = build(plain, matcher);
    const done = await enrol(self, plain, NIN, 'anything');
    check('where none is required, a capture is ignored and nobody is asked', done.outcome.status === 'issued' && matcher.asked.length === 0);
    check('  and the record says nothing of a match', !(done.internal.record?.relationship?.evidenceRefs ?? []).some((r) => r.includes('face_match')));
  }

  // -------------------------------------------------------------------------------------
  console.log('\na service is given a bar, and a resident is measured against it:');
  const svcCfg = parseCountryConfig(
    raw(issuerDid, { selfService: { entryPoints: ['clinic'] }, oidc: { relyingParties: RPS } }),
  );
  const clinic = svcCfg.oidc.relyingParties[0];
  const subsidy = svcCfg.oidc.relyingParties[1];
  const at = (level: string, method = 'register_declared_residence') =>
    ({ residence: { assuranceLevel: level, method } }) as never;
  {
    check('a service with no declared minimum has no bar', serviceAccessFor(clinic, at('RAL0')).meetsMinimum && serviceAccessFor(clinic, at('RAL0')).minimum === undefined);
    check('a resident below the minimum does not meet it', !serviceAccessFor(subsidy, at('RAL1')).meetsMinimum);
    check('  one at it does', serviceAccessFor(subsidy, at('RAL2')).meetsMinimum);
    check('  one above it does', serviceAccessFor(subsidy, at('RAL3')).meetsMinimum);
    check('  a record with no residence is RAL0', serviceAccessFor(subsidy, {}).level === 'RAL0' && !serviceAccessFor(subsidy, {}).meetsMinimum);

    const requested = ['openid', 'profile', 'subsidy'];
    const below = scopesUnderMinimum(requested, subsidy, serviceAccessFor(subsidy, at('RAL1')));
    check('below it, only the sector scope is withheld', below.withheld.join() === 'subsidy' && below.granted.join() === 'openid,profile');
    const meets = scopesUnderMinimum(requested, subsidy, serviceAccessFor(subsidy, at('RAL2')));
    check('at it, nothing is', meets.withheld.length === 0 && meets.granted.join() === requested.join());
    const noBar = scopesUnderMinimum(['openid', 'health'], clinic, serviceAccessFor(clinic, at('RAL0')));
    check('a service with no bar withholds nothing from anybody', noBar.withheld.length === 0);

    const told = residenceClaimsFor(subsidy, at('RAL1'));
    check('the service that declared a minimum is told the level and the method', told.residence_level === 'RAL1' && told.residence_method === 'register_declared_residence');
    check('  a service that declared none is told neither', Object.keys(residenceClaimsFor(clinic, at('RAL2'))).length === 0);
    check('  and an unknown client is told neither', Object.keys(residenceClaimsFor(undefined, at('RAL2'))).length === 0);
  }
  {
    const grant = (): ScopedGrant & { granted: string; rejected: string } => ({
      granted: '',
      rejected: '',
      addOIDCScope(s) { this.granted = [this.granted, s].filter(Boolean).join(' '); },
      rejectOIDCScope(s) { this.rejected = [this.rejected, s].filter(Boolean).join(' '); },
      getOIDCScope() { return this.granted; },
      getRejectedOIDCScope() { return this.rejected; },
    });
    const low = serviceAccessFor(subsidy, at('RAL1'));
    const high = serviceAccessFor(subsidy, at('RAL2'));
    const g = grant();
    writeScopes(g, 'openid profile subsidy', subsidy, low);
    check('the grant records the sector scope as rejected, not merely absent', g.granted === 'openid profile' && g.rejected === 'subsidy');
    check('  and agrees with a resident still below the bar', grantAgreesWithAccess(g, subsidy, low));
    check('  but not once they reach it, so they are not kept out', !grantAgreesWithAccess(g, subsidy, high));
    const full = grant();
    writeScopes(full, 'openid profile subsidy', subsidy, high);
    check('a grant that carries the sector scope stops agreeing if the resident falls below', full.granted.includes('subsidy') && !grantAgreesWithAccess(full, subsidy, low));
    check('  and agrees while they meet it', grantAgreesWithAccess(full, subsidy, high));
  }

  // -------------------------------------------------------------------------------------
  console.log('\na service may send people in only where the jurisdiction listed it:');
  {
    check('the listed service is an entry point', isEntryPoint(svcCfg, 'clinic'));
    check('  one not listed is not', !isEntryPoint(svcCfg, 'subsidy'));
    check('  nor is a client nobody declared', !isEntryPoint(svcCfg, 'stranger'));
    check('the service is found with the jurisdiction that declared it', findRelyingParty([svcCfg], 'subsidy')?.rp.minimumResidenceLevel === 'RAL2');
    const off = parseCountryConfig(raw(issuerDid, { oidc: { relyingParties: RPS } }));
    check('no service is one by default', off.enrolment.selfService.entryPoints.length === 0 && !isEntryPoint(off, 'clinic'));

    const entry = (over: Over) => loads(raw(issuerDid, { selfService: { entryPoints: ['clinic'] }, oidc: { relyingParties: RPS }, ...over }));
    check('an entry point that is not a declared relying party fails to load', /not a relying party declared/.test(entry({ selfService: { entryPoints: ['stranger'] } }) ?? ''));
    check('  so does one for a channel that is off', /has not switched on/.test(entry({ selfService: { enabled: false, entryPoints: ['clinic'] } }) ?? ''));
    check(
      '  and one where residency is anchored on addresses, which the page does not collect',
      /anchors residency on addresses/.test(
        entry({ residency: { residence: { required: true, anchor: 'address', acceptedMethods: ['authority_attestation'], targetLevel: 'RAL2' } } }) ?? '',
      ),
    );
    check('an undeclared minimum level is refused by the schema', loads(raw(issuerDid, { oidc: { relyingParties: [{ ...RPS[0], minimumResidenceLevel: 'RAL9' }] } })) !== null);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe pages say what the server decided, and nothing a service sent:');
  {
    const base = { uid: 'u1', brand: 'Katsina', nonce: 'n0nce' };
    const plainLogin = loginPage({ ...base, clientName: 'Subsidy Programme' });
    check('a sign-in page for a service that is not an entry point has no enrolment in it', !/enrol/i.test(plainLogin));
    const entryLogin = loginPage({
      ...base,
      clientName: 'Clinic',
      enrol: {
        units: [{ code: 'KT', name: 'Katsina <b>' }],
        inputs: [{ key: 'nin', label: 'NIN "quoted"', pattern: '^\\d{11}$' }],
        proofInput: 'otp',
        faceMatch: true,
      },
    });
    check('an entry point\'s page offers it', /id="pane-enrol"/.test(entryLogin) && /id="enrol-face"/.test(entryLogin));
    check('  with the jurisdiction\'s text escaped', entryLogin.includes('Katsina &lt;b&gt;') && entryLogin.includes('NIN &quot;quoted&quot;') && !entryLogin.includes('Katsina <b>'));
    check('  no inline handler, so the page still runs under its CSP', !/\son[a-z]+=/.test(entryLogin));
    check('  and no field in which a device could assert a match or liveness', !/(?:name|id|data-key)="[^"]*(?:liveness|match)/i.test(entryLogin));
    const noFace = loginPage({ ...base, enrol: { units: [], inputs: [], proofInput: 'otp', faceMatch: false } });
    check('  without a photo field where no match is required', !/id="enrol-face"/.test(noFace));

    const consent = consentPage({
      ...base,
      clientName: 'Subsidy Programme',
      scope: 'openid profile subsidy',
      withheld: { sector: 'subsidy', minimum: 'RAL2', level: 'RAL1', desk: 'Any Katsina enrolment office <weekdays>' },
    });
    check('the consent page says the service\'s access is withheld', /will not be given access to Subsidy services/.test(consent));
    check('  why: what is required and what the record shows', consent.includes('(RAL2)') && consent.includes('(RAL1)'));
    check('  where to raise it, escaped', consent.includes('Any Katsina enrolment office &lt;weekdays&gt;'));
    check('  and does not list the withheld access among what is shared', !/<li>[^<]*<svg[\s\S]*?<span>Access to Subsidy services<\/span><\/li>/.test(consent));
    check('  it can still be allowed: the sign-in goes ahead', /action="\/interaction\/u1\/confirm"/.test(consent));
    const ordinary = consentPage({ ...base, clientName: 'Clinic', scope: 'openid health' });
    check('an ordinary consent page has no such notice', !/will not be given/.test(ordinary) && /Access to Health services/.test(ordinary));
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe record of processing names who is told what:');
  {
    const faceRopa = JSON.stringify(recordOfProcessing(faceCfg));
    check('the biometric authority is listed as a recipient where a match is required', /biometric authority .* live face capture \(not retained here\)/.test(faceRopa));
    check('  and is not where none is', !/live face capture/.test(JSON.stringify(recordOfProcessing(parseCountryConfig(raw(issuerDid))))));
    const svcRopa = JSON.stringify(recordOfProcessing(svcCfg));
    check('the service with a minimum is recorded as told the residence level', /Subsidy Programme \(subsidy; client subsidy; also told the residence level and method\)/.test(svcRopa));
    check('  and the service without one is not', /Clinic \(health; client clinic\)/.test(svcRopa));
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
