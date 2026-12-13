// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * Enrolment capture stays beside the credential and never reaches it (ADR-0005).
 *
 * A jurisdiction may record local fields, keep or use a photograph, print an ID document and
 * take its resident ids from another system. Each is declared, and off until it is. What this
 * asserts is the ADR's own list:
 *
 * - no declared attribute can appear in an issued credential, in either format;
 * - the statistics projection has no field for one, with attributes populated or not;
 * - a stored portrait without a legal basis fails to load;
 * - the printed document's QR is the credential, and verifies offline;
 * - an id from an outside system is held to the configured format and to uniqueness.
 *
 * And the properties that make those safe to switch on: nothing undeclared is accepted, a
 * photograph is kept only under `stored`, erasure removes the capture, and an outside id
 * source is sent nothing about a person that the jurisdiction did not list.
 */
import QRCode from 'qrcode';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { decodeJwt } from 'jose';
import { InMemoryStore } from '../src/core/residency/ports';
import { ResidencyService } from '../src/core/residency/residency-service';
import { ProviderRegistry } from '../src/core/foundational/registry';
import { VcIssuer } from '../src/core/credentials/vc-issuer';
import { LdpIssuer } from '../src/core/credentials/ldp-issuer';
import { VcVerifier, TrustedIssuer } from '../src/core/credentials/vc-verifier';
import { KeyStore } from '../src/core/credentials/keystore';
import { didKeyFromJwk } from '../src/core/credentials/did';
import { parseCountryConfig, CountryConfig } from '../src/core/config/country-config';
import { buildDefaultAssuranceRegistry } from '../src/core/assurance/profiles';
import { project } from '../src/core/statistics/aggregate';
import { encodeCredentialQr, parseQrPayload } from '../src/core/offline/qr';
import { recordOfProcessing } from '../src/core/privacy/compliance';
import {
  AttributeDeclaration,
  CapturePolicy,
  InMemoryCaptureStore,
  matchTransientPortrait,
  prepareCapture,
  readableCapture,
  saveCapture,
} from '../src/core/enrolment/capture';
import { IdDocumentInput, layoutIdDocument, renderIdDocument } from '../src/core/enrolment/id-document';
import { IdDocumentFontError, renderIdDocumentPdf } from '../src/core/enrolment/id-document-pdf';
import type { BiometricMatchResult, BiometricMatcher, IdentityBiometricCapture } from '../src/core/proofing/biometric';
import {
  GenericHttpResidentIdSource,
  MockResidentIdSource,
  ResidentIdSource,
  buildResidentIdSource,
  installResidentIdSource,
} from '../src/core/residency/resident-id-source';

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
const NIN_2 = '12345678942';

// The smallest files that are what they say: a JPEG start-of-image and a PNG signature,
// each followed by padding. The engine checks the type, not that the picture is of anyone.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]).toString('base64');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 1)]).toString('base64');

function config(issuerDid: string, over: Record<string, unknown> = {}): CountryConfig {
  return parseCountryConfig({
    countryCode: 'NG',
    countryName: 'Nigeria',
    defaultSubnationalUnit: 'KT',
    foundational: {
      provider: 'MOCK',
      inputs: [{ key: 'nin', label: 'NIN', pattern: '^\\d{11}$' }],
      assuranceOnSuccess: 'verified',
    },
    residency: { minAssurance: 'verified' },
    credential: {
      issuerDid,
      issuerName: 'Katsina State Residency Authority',
      type: 'StateResidencyCredential',
      validityDays: 365,
      context: ['https://www.w3.org/ns/credentials/v2'],
    },
    subnationalUnits: [
      { code: 'KT', name: 'Katsina', parent: 'NG', level: 'state' },
      { code: 'DR', name: 'Daura', parent: 'NG', level: 'lga' },
      { code: 'MS', name: 'Mashi', parent: 'NG', level: 'lga' },
    ],
    ...over,
  });
}

function loads(issuerDid: string, over: Record<string, unknown>): string | null {
  try {
    config(issuerDid, over);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

const ATTRIBUTES = [
  { key: 'lga', label: 'LGA', source: 'unit-list', level: 'lga', required: true },
  { key: 'pollingUnit', label: 'Polling Unit', source: 'dataset:polling_units' },
  { key: 'occupation', label: 'Occupation', source: 'free-text', maxLength: 16 },
];
const DATASETS = { polling_units: ['PU-001', 'PU-002'] };

function policyOf(cfg: CountryConfig): CapturePolicy {
  return {
    attributes: cfg.enrolment.attributes as AttributeDeclaration[],
    datasets: cfg.enrolment.datasets,
    portrait: cfg.enrolment.portrait,
    units: cfg.subnationalUnits.map((u) => ({ code: u.code, level: u.level })),
  };
}

async function main() {
  console.log('\n== enrolment capture stays beside the credential ==\n');

  const key = await KeyStore.generate('capture-key');
  const issuerDid = didKeyFromJwk(key.publicJwk);
  const legalBases = [
    {
      id: 'KTSG-DPA-2026-014',
      name: 'Residents registration: identity photograph',
      kind: 'legal_obligation',
      instrument: 'Residents Registration Law 2026 s.9',
      jurisdiction: 'NG-KT',
      effectiveFrom: '2026-01-01',
    },
  ];

  console.log('every part is off until declared:');
  {
    const plain = config(issuerDid);
    check('no attributes are declared', plain.enrolment.attributes.length === 0);
    check('the portrait mode is none', plain.enrolment.portrait.mode === 'none');
    check('no ID document is printed', plain.idDocument.enabled === false);
    check('the resident id is minted here', plain.residentIdSource.mode === 'generated');
    const policy = policyOf(plain);
    const attrs = prepareCapture(policy, { attributes: { ward: 'Kofar Sauri' } }, { enrolling: true });
    check('attributes sent to a jurisdiction that declares none are refused', !attrs.ok && attrs.reason === 'ENROLMENT_ATTRIBUTES_NOT_DECLARED');
    const photo = prepareCapture(policy, { portrait: { mime: 'image/jpeg', data: JPEG } }, { enrolling: true });
    check('a photograph sent under mode none is refused', !photo.ok && photo.reason === 'PORTRAIT_NOT_ACCEPTED');
    const nothing = prepareCapture(policy, {}, { enrolling: true });
    check('and a request that sends neither is unaffected', nothing.ok && !nothing.capture.attributes && !nothing.capture.portrait);
  }

  console.log('\nconfigurations that would load and do nothing, or something undeclared, do not load:');
  {
    const stored = loads(issuerDid, { enrolment: { portrait: { mode: 'stored' } } });
    check('portrait.mode: stored without legalBasisRef', !!stored && /legalBasisRef/.test(stored), stored ?? 'loaded');
    const unregistered = loads(issuerDid, { enrolment: { portrait: { mode: 'stored', legalBasisRef: 'NOT-DECLARED' } } });
    check('a legalBasisRef the registry does not hold', !!unregistered && /not declared in/.test(unregistered), unregistered ?? 'loaded');
    const ok = loads(issuerDid, {
      dataProtection: { legalBases },
      enrolment: { portrait: { mode: 'stored', legalBasisRef: 'KTSG-DPA-2026-014' } },
    });
    check('  and it loads once the basis is declared', ok === null, ok ?? '');
    const transient = loads(issuerDid, { enrolment: { portrait: { mode: 'transient' } } });
    check('portrait.mode: transient with no biometric authority to match against', !!transient && /biometric/.test(transient), transient ?? 'loaded');
    const dataset = loads(issuerDid, { enrolment: { attributes: [{ key: 'pu', label: 'PU', source: 'dataset:missing' }] } });
    check('an attribute drawing on an undeclared dataset', !!dataset && /dataset/.test(dataset), dataset ?? 'loaded');
    const shadow = loads(issuerDid, { enrolment: { attributes: [{ key: 'fullName', label: 'Name', source: 'free-text' }] } });
    check('an attribute named for a field of the verified record', !!shadow && /resident's record/.test(shadow), shadow ?? 'loaded');
    const builtIn = loads(issuerDid, { enrolment: { attributes: [{ key: 'constructor', label: 'C', source: 'free-text' }] } });
    check('an attribute named for something every object already has', !!builtIn && /built into every object/.test(builtIn), builtIn ?? 'loaded');
    const twice = loads(issuerDid, { enrolment: { attributes: [ATTRIBUTES[2], ATTRIBUTES[2]] } });
    check('an attribute declared twice', !!twice && /twice/.test(twice), twice ?? 'loaded');
    const field = loads(issuerDid, { idDocument: { enabled: true, fields: ['residentId', 'ward'] } });
    check('an ID document printing a field nobody declared', !!field && /ward/.test(field), field ?? 'loaded');
    const portraitPrint = loads(issuerDid, { idDocument: { enabled: true, showPortrait: true } });
    check('an ID document printing a portrait that is not stored', !!portraitPrint && /showPortrait/.test(portraitPrint), portraitPrint ?? 'loaded');
    const noAdapter = loads(issuerDid, { residentIdSource: { mode: 'external' } });
    check('an external resident id with no adapter named', !!noAdapter && /external block/.test(noAdapter), noAdapter ?? 'loaded');
    const unknown = loads(issuerDid, { residentIdSource: { mode: 'external', external: { adapter: 'NOT_INSTALLED' } } });
    check('an adapter that is not installed', !!unknown && /not installed/.test(unknown), unknown ?? 'loaded');
    const undeclaredSend = loads(issuerDid, {
      residentIdSource: {
        mode: 'external',
        external: {
          adapter: 'GENERIC_HTTP',
          baseUrl: 'https://ids.example',
          request: { path: '/assign', bodyTemplate: { name: '{fullName}' }, idPath: 'id' },
        },
      },
    });
    check('a request template sending a field that `send` does not list', !!undeclaredSend && /does not list/.test(undeclaredSend), undeclaredSend ?? 'loaded');
  }

  const cfg = config(issuerDid, {
    dataProtection: { legalBases },
    enrolment: {
      attributes: ATTRIBUTES,
      datasets: DATASETS,
      portrait: { mode: 'stored', legalBasisRef: 'KTSG-DPA-2026-014', maxBytes: 4000 },
    },
    idDocument: {
      enabled: true,
      fields: ['residentId', 'fullName', 'dateOfBirth', 'subnationalUnit', 'lga', 'occupation'],
      labels: { fullName: 'Suna' },
      footer: ['This card is the property of Katsina State Government'],
      showPortrait: true,
    },
  });
  const policy = policyOf(cfg);

  console.log('\nwhat a request sends is held to the declarations:');
  {
    const good = prepareCapture(policy, { attributes: { lga: 'DR', pollingUnit: 'PU-002', occupation: ' Farmer ' } }, { enrolling: true });
    check('declared values are accepted', good.ok);
    check('  and trimmed', good.ok && good.capture.attributes?.occupation === 'Farmer');
    const undeclared = prepareCapture(policy, { attributes: { lga: 'DR', religion: 'x' } }, { enrolling: true });
    check('an undeclared key is refused by name', !undeclared.ok && undeclared.reason === 'ENROLMENT_ATTRIBUTE_UNDECLARED' && undeclared.field === 'religion');
    const missing = prepareCapture(policy, { attributes: { occupation: 'Farmer' } }, { enrolling: true });
    check('a required attribute is required at enrolment', !missing.ok && missing.reason === 'ENROLMENT_ATTRIBUTE_REQUIRED' && missing.field === 'lga');
    const later = prepareCapture(policy, { attributes: { occupation: 'Trader' } }, { enrolling: false });
    check('  and not when one field is corrected later', later.ok);
    const wrongLevel = prepareCapture(policy, { attributes: { lga: 'KT' } }, { enrolling: true });
    check('a unit of the wrong level is not an LGA', !wrongLevel.ok && wrongLevel.reason === 'ENROLMENT_ATTRIBUTE_INVALID');
    const notUnit = prepareCapture(policy, { attributes: { lga: 'ZZ' } }, { enrolling: true });
    check('a unit the jurisdiction has not declared is refused', !notUnit.ok && notUnit.field === 'lga');
    const notInSet = prepareCapture(policy, { attributes: { lga: 'DR', pollingUnit: 'PU-999' } }, { enrolling: true });
    check('a value outside its dataset is refused', !notInSet.ok && notInSet.field === 'pollingUnit');
    const tooLong = prepareCapture(policy, { attributes: { lga: 'DR', occupation: 'x'.repeat(17) } }, { enrolling: true });
    check('free text past its length is refused', !tooLong.ok && tooLong.field === 'occupation');
    const control = prepareCapture(policy, { attributes: { lga: 'DR', occupation: 'a\u0007b' } }, { enrolling: true });
    check('a control character is refused', !control.ok && control.field === 'occupation');
    // Declared by hand, past the loader: the engine must not read a built-in as a value.
    const odd: CapturePolicy = { ...policy, attributes: [{ key: 'toString', label: 'T', source: 'free-text', required: true }] };
    const oddMissing = prepareCapture(odd, { attributes: {} }, { enrolling: true });
    check('a required attribute is not satisfied by a name every object has', !oddMissing.ok && oddMissing.reason === 'ENROLMENT_ATTRIBUTE_REQUIRED');
    const proto = prepareCapture(policy, { attributes: JSON.parse('{"lga":"DR","__proto__":"x"}') }, { enrolling: true });
    check('`__proto__` as a key is an undeclared attribute, not a prototype', !proto.ok && proto.reason === 'ENROLMENT_ATTRIBUTE_UNDECLARED' && proto.field === '__proto__');
    const notString = prepareCapture(policy, { attributes: { lga: 'DR', occupation: { nested: 1 } } }, { enrolling: true });
    check('a value that is not text is refused', !notString.ok && notString.field === 'occupation');

    const big = prepareCapture(policy, { portrait: { mime: 'image/jpeg', data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(5000)]).toString('base64') } }, { enrolling: false });
    check('a photograph over maxBytes is refused', !big.ok && big.reason === 'PORTRAIT_TOO_LARGE');
    const mislabelled = prepareCapture(policy, { portrait: { mime: 'image/png', data: JPEG } }, { enrolling: false });
    check('a JPEG labelled PNG is refused', !mislabelled.ok && mislabelled.reason === 'PORTRAIT_INVALID');
    const notImage = prepareCapture(policy, { portrait: { mime: 'image/jpeg', data: Buffer.from('<svg onload=alert(1)>').toString('base64') } }, { enrolling: false });
    check('bytes that are not an image are refused', !notImage.ok && notImage.reason === 'PORTRAIT_INVALID');
    const png = prepareCapture(policy, { portrait: { mime: 'image/png', data: PNG } }, { enrolling: false });
    check('a PNG that is one is accepted', png.ok && png.capture.portrait?.mime === 'image/png');
  }

  // One issued resident, used by everything below.
  const store = new InMemoryStore();
  const captures = new InMemoryCaptureStore();
  const svc = new ResidencyService(
    new ProviderRegistry('capture-pepper'),
    new VcIssuer(key),
    store,
    () => 'https://id.katsina.gov.ng/status/ng.json',
    new LdpIssuer(key),
    buildDefaultAssuranceRegistry(),
    undefined,
    undefined,
    undefined,
    undefined,
    { store: captures },
  );
  const issued = await svc.issue(cfg, { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN } });
  if (issued.status !== 'issued') throw new Error(`could not issue: ${JSON.stringify(issued)}`);
  const prepared = prepareCapture(
    policy,
    { attributes: { lga: 'DR', pollingUnit: 'PU-002', occupation: 'Farmer' }, portrait: { mime: 'image/jpeg', data: JPEG } },
    { enrolling: true },
  );
  if (!prepared.ok) throw new Error('capture should prepare');
  await saveCapture(captures, policy, issued.residentId, prepared.capture, 'operator:Desk-1');

  console.log('\nno declared attribute reaches a credential, in either format:');
  {
    const jwtClaims = JSON.stringify(decodeJwt(issued.credentialJwt));
    const ldp = await svc.mintForHolder(cfg, issued.record, 'did:key:z6MkHolder', 'ldp_vc');
    const ldpText = JSON.stringify(ldp.credential);
    for (const [key, value] of [['lga', 'DR'], ['pollingUnit', 'PU-002'], ['occupation', 'Farmer']]) {
      check(`"${key}" is not in the VC-JWT`, !jwtClaims.includes(`"${key}"`) && !jwtClaims.includes(`"${value}"`));
      check(`"${key}" is not in the JSON-LD credential`, !ldpText.includes(`"${key}"`) && !ldpText.includes(`"${value}"`));
    }
    check('nor is the photograph', !jwtClaims.includes(JPEG) && !ldpText.includes(JPEG));
    check('the resident record has no field for a capture', !('attributes' in issued.record) && !('portrait' in issued.record));
  }

  console.log('\nthe statistics projection has no field for one:');
  {
    const withCapture = (await store.list({ limit: 10, offset: 0 })).items[0];
    const projected = project(withCapture);
    const expected = ['assuranceLevel', 'countryCode', 'providerCode', 'provisional', 'subnationalUnit'];
    check('it has exactly the five categorical fields', JSON.stringify(Object.keys(projected).sort()) === JSON.stringify(expected), Object.keys(projected).join(','));
    const bare = new InMemoryStore();
    const plainSvc = new ResidencyService(new ProviderRegistry('p2'), new VcIssuer(key), bare, () => 'u');
    const other = await plainSvc.issue(config(issuerDid), { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN } });
    const without = other.status === 'issued' ? project(other.record) : {};
    check('the same shape as a registry with no capture at all', JSON.stringify(Object.keys(without).sort()) === JSON.stringify(expected));
  }

  console.log('\nthe portrait mode decides what is kept:');
  {
    const kept = await captures.find(issued.residentId);
    check('under stored, the photograph is kept', kept?.portrait?.data === JPEG);
    check('  with the legal basis in force, on the row', kept?.portrait?.legalBasisRef === 'KTSG-DPA-2026-014');
    check('  and who captured it', kept?.portrait?.capturedBy === 'operator:Desk-1');

    const transientPolicy: CapturePolicy = { ...policy, portrait: { mode: 'transient', maxBytes: 4000 } };
    const other = new InMemoryCaptureStore();
    const p = prepareCapture(transientPolicy, { portrait: { mime: 'image/jpeg', data: JPEG } }, { enrolling: false });
    check('under transient, a photograph is accepted for the match', p.ok && !!p.capture.portrait);
    const saved = p.ok ? await saveCapture(other, transientPolicy, 'KT-TEST', p.capture, 'operator:Desk-1') : 'not-run';
    check('  and never written', saved === null && (await other.find('KT-TEST')) === null && (await other.countPortraits()) === 0);

    // The jurisdiction stops storing portraits and drops a field: neither is shown again.
    const narrowed: CapturePolicy = { ...policy, attributes: policy.attributes.filter((a) => a.key !== 'occupation'), portrait: { mode: 'none', maxBytes: 4000 } };
    const readable = readableCapture(narrowed, kept!);
    check('a field no longer declared is no longer returned', readable.attributes.occupation === undefined && readable.attributes.lga === 'DR');
    check('a portrait kept under a mode since left is no longer returned', readable.portrait === undefined);

    const merged = await saveCapture(captures, policy, issued.residentId, { attributes: { occupation: 'Trader' }, portraitMode: 'stored' }, 'operator:Desk-2');
    check('a correction merges, and leaves the other fields', merged?.attributes.occupation === 'Trader' && merged.attributes.lga === 'DR' && !!merged.portrait);
  }

  console.log('\na transient photograph is matched by the authority, and binds only if it matched:');
  {
    const portrait = { mime: 'image/jpeg' as const, data: JPEG };
    const seen: IdentityBiometricCapture[] = [];
    const authority = (verdict: Partial<BiometricMatchResult> & { matched: boolean }): BiometricMatcher => ({
      match: async () => ({ matched: false, source: 'x', modality: 'face' }),
      matchIdentity: async (capture) => {
        seen.push(capture);
        return { source: 'State ABIS', modality: 'face', ...verdict };
      },
    });
    const ask = (m: BiometricMatcher | null) =>
      matchTransientPortrait(m, {
        countryCode: 'NG',
        identifiers: { nin: NIN, otp: '123456' },
        identifierKeys: ['nin'],
        portrait,
      });

    const matched = await ask(authority({ matched: true, score: 0.97, livenessChecked: true }));
    check('a match is the authority\'s verdict, with its name', matched.matched && matched.source === 'State ABIS' && matched.score === 0.97);
    check('  asked about the declared identifier, and not a secret input', JSON.stringify(seen[0].identifiers) === JSON.stringify({ nin: NIN }));
    check('  with the photograph as the sample', seen[0].sample === JPEG && seen[0].modality === 'face');
    check('  and the result carries none of it', !JSON.stringify(matched).includes(JPEG));
    const noLiveness = await ask(authority({ matched: true }));
    check('at an attended desk a match without a liveness statement still counts', noLiveness.matched && noLiveness.livenessChecked === undefined);
    const no = await ask(authority({ matched: false, reason: 'NO_MATCH' }));
    check('a non-match is a non-match, with the reason', !no.matched && no.reason === 'NO_MATCH');
    check('no authority is a non-match', (await ask(null)).reason === 'NO_AUTHORITY');
    check('an authority that cannot be asked about an identity is a non-match', (await ask({ match: async () => ({ matched: true, source: 'x', modality: 'face' }) })).reason === 'NO_AUTHORITY');
    const throwing: BiometricMatcher = { match: async () => ({ matched: false, source: 'x', modality: 'face' }), matchIdentity: async () => { throw new Error('down'); } };
    check('an authority that throws is a non-match', (await ask(throwing)).reason === 'AUTHORITY_ERROR');
    const noId = await matchTransientPortrait(authority({ matched: true }), { countryCode: 'NG', identifiers: { otp: '1' }, identifierKeys: ['nin'], portrait });
    check('with no identifier to ask about, nothing is asked', !noId.matched && noId.reason === 'NO_IDENTIFIER');

    // A match becomes a binding only where the jurisdiction accepts the method.
    const bindingCfg = (acceptedMethods: string[]) =>
      config(issuerDid, { residency: { minAssurance: 'verified', applicantBinding: { required: true, acceptedMethods } } });
    const mk = () => new ResidencyService(new ProviderRegistry('tr-pepper'), new VcIssuer(key), new InMemoryStore(), () => 'u');
    const accepted = await mk().issue(bindingCfg(['face_match']), {
      countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN },
      binding: { method: 'face_match', ref: matched.source, score: matched.score },
    });
    check('a matched photograph binds the applicant where face_match is accepted', accepted.status === 'issued' && accepted.record.binding.method === 'face_match', JSON.stringify(accepted).slice(0, 140));
    const unbound = await mk().issue(bindingCfg(['face_match']), { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN } });
    check('  and without a match, a jurisdiction that requires binding refuses', unbound.status === 'rejected');
    const notAccepted = await mk().issue(bindingCfg(['attended_comparison']), {
      countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN },
      binding: { method: 'face_match', ref: matched.source },
    });
    check('  as does one that does not accept the method', notAccepted.status === 'rejected');

    const httpNoIdentity = loads(issuerDid, {
      biometric: { provider: 'GENERIC_HTTP', baseUrl: 'https://abis.example', request: { path: '/match', matchedFlag: { path: 'matched' } } },
      enrolment: { portrait: { mode: 'transient' } },
    });
    check('transient over an HTTP authority that cannot be asked about an identity does not load', !!httpNoIdentity && /request\.identity/.test(httpNoIdentity), httpNoIdentity ?? 'loaded');
    const mockOk = loads(issuerDid, { biometric: { provider: 'MOCK' }, enrolment: { portrait: { mode: 'transient' } } });
    check('  and loads with an authority that can', mockOk === null, mockOk ?? '');
  }

  console.log('\nthe printed document carries the credential, and verifies offline:');
  {
    const qr = await encodeCredentialQr(issued.credentialJwt, { residentId: issued.residentId, integrity: 'unused' });
    const stored = await captures.find(issued.residentId);
    const rendered = renderIdDocument({
      layout: cfg.idDocument,
      issuerName: cfg.credential.issuerName,
      record: {
        residentId: issued.record.residentId,
        fullName: issued.record.person.fullName,
        dateOfBirth: issued.record.person.dateOfBirth,
        subnationalUnit: 'Katsina',
      },
      attributes: stored?.attributes,
      attributeLabels: Object.fromEntries(policy.attributes.map((a) => [a.key, a.label])),
      qrPayload: qr.payload,
      qrMode: qr.mode,
      portrait: stored?.portrait ? { mime: stored.portrait.mime, data: stored.portrait.data } : undefined,
    });
    check('it is an SVG document of the configured size', rendered.svg.startsWith('<svg') && rendered.svg.includes('width="350" height="500"'));
    check('it prints the configured fields that have a value, in order', rendered.printed.join(',') === 'residentId,fullName,dateOfBirth,subnationalUnit,lga,occupation', rendered.printed.join(','));
    check('  under the jurisdiction\'s own label', rendered.svg.includes('SUNA') && rendered.svg.includes('>LGA<'));
    check('  with a declared attribute beside the record fields', rendered.svg.includes('>DR<') && rendered.svg.includes('>Trader<'));
    check('  the footer and the stored portrait', rendered.svg.includes('property of Katsina') && rendered.svg.includes(`data:image/jpeg;base64,${JPEG}`));

    // The QR, checked without a camera: the payload the renderer says it drew is the
    // credential, and the symbol in the document is the symbol of that payload.
    const parsed = parseQrPayload(rendered.qrPayload);
    check('the QR payload is the credential itself', parsed?.kind === 'vc' && parsed.jwt === issued.credentialJwt);
    const modules = QRCode.create(rendered.qrPayload, { errorCorrectionLevel: 'M' }).modules;
    let expectedPath = '';
    for (let r = 0; r < modules.size; r++) for (let c = 0; c < modules.size; c++) if (modules.get(r, c)) expectedPath += `M${c + 4} ${r + 4}h1v1h-1z`;
    check('the symbol drawn is the symbol of that payload', rendered.svg.includes(`d="${expectedPath}"`));
    const trust = new Map<string, TrustedIssuer>();
    trust.set(issuerDid, { did: issuerDid, publicJwks: [key.publicJwk], statusLists: {} });
    const outcome = parsed?.kind === 'vc' ? await new VcVerifier(trust).verify(parsed.jwt, { offline: true }) : undefined;
    check('and it verifies offline against the issuer key, with no network', outcome?.valid === true, outcome && !outcome.valid ? outcome.reason : '');
    check('the document does not carry the fields as readable data beside a link', !/https?:\/\/[^"]*verify/.test(rendered.svg));

    const hostile = renderIdDocument({
      layout: { ...cfg.idDocument, fields: ['fullName'], footer: ['a & b'], showPortrait: false },
      issuerName: 'Issuer "A" <b>',
      record: { fullName: '</text><script>alert(1)</script>' },
      qrPayload: qr.payload,
      qrMode: qr.mode,
    });
    check('text is escaped: a name cannot close the element it is printed in', !hostile.svg.includes('<script>') && hostile.svg.includes('&lt;script&gt;') && hostile.svg.includes('a &amp; b'));
    check('a portrait is printed only where the layout says so', !hostile.svg.includes('data:image/jpeg'));
  }

  console.log('\nthe same document as PDF, with its font embedded:');
  {
    const fontDir = join(__dirname, '..', '..', 'assets', 'fonts');
    const fonts = { regular: readFileSync(join(fontDir, 'NotoSans-Regular.ttf')), bold: readFileSync(join(fontDir, 'NotoSans-Bold.ttf')) };
    const qr = await encodeCredentialQr(issued.credentialJwt, { residentId: issued.residentId, integrity: 'unused' });
    // Real images this time: a PDF decodes what it embeds, where an SVG only points at it.
    const png = { mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' };
    const input = (fullName: string, over: Partial<IdDocumentInput> = {}): IdDocumentInput => ({
      layout: cfg.idDocument,
      issuerName: cfg.credential.issuerName,
      record: { residentId: issued.record.residentId, fullName, dateOfBirth: '1990-04-12', subnationalUnit: 'Katsina' },
      attributes: { lga: 'DR', occupation: 'Trader' },
      attributeLabels: Object.fromEntries(policy.attributes.map((a) => [a.key, a.label])),
      qrPayload: qr.payload,
      qrMode: qr.mode,
      ...over,
    });
    const at = new Date('2026-01-01T00:00:00.000Z');
    const hausa = 'Ɗanjuma Ƙofar-Sauri Ɓagwai';
    const rendered = await renderIdDocumentPdf(input(hausa, { portrait: png, logo: png }), fonts, { compress: false, createdAt: at });
    const text = rendered.pdf.toString('latin1');
    check('it is a PDF', text.startsWith('%PDF-') && text.trimEnd().endsWith('%%EOF'));
    check('  of the configured size, in points', /\/MediaBox \[0 0 262\.5 375\]/.test(text), (text.match(/\/MediaBox[^\n]*/) ?? [''])[0]);
    check('  with both faces of the font embedded', (text.match(/\/FontFile2/g) ?? []).length === 2);
    check('  and the portrait and the logo', (text.match(/\/Subtype \/Image/g) ?? []).length >= 2);
    const svg = renderIdDocument(input(hausa));
    check('it prints the same fields as the SVG, in the same order', rendered.printed.join() === svg.printed.join() && rendered.printed.length === 6);
    check('  around the same QR payload', rendered.qrPayload === svg.qrPayload && parseQrPayload(rendered.qrPayload)?.kind === 'vc');
    const darkModules = layoutIdDocument(input(hausa)).ops.flatMap((op) => (op.kind === 'qr' ? op.dark.filter(Boolean) : [])).length;
    const squares = (text.match(/ re\n/g) ?? []).length;
    check('  drawn as one square per dark module, so it stays vector', squares >= darkModules && squares <= darkModules + 12, `${squares} squares, ${darkModules} dark modules`);
    const again = await renderIdDocumentPdf(input(hausa, { portrait: png, logo: png }), fonts, { compress: false, createdAt: at });
    check('the same input at the same time gives the same bytes', again.pdf.equals(rendered.pdf));
    const compressed = await renderIdDocumentPdf(input(hausa), fonts, { createdAt: at });
    check('compressed by default', compressed.pdf.length < rendered.pdf.length);

    let refusal: IdDocumentFontError | undefined;
    try {
      await renderIdDocumentPdf(input('محمد Bello'), fonts);
    } catch (e) {
      refusal = e as IdDocumentFontError;
    }
    check('a name the font cannot set is refused, not set wrongly', refusal?.code === 'ID_DOCUMENT_GLYPH_MISSING', String(refusal));
    check('  naming the characters, and not the name', refusal?.missing.join('') === 'محد' || refusal?.missing.length === 3, refusal?.missing.join(','));
    check('  and the message carries neither', !!refusal && !refusal.message.includes('Bello') && !refusal.message.includes('محمد'));
    let notFont: IdDocumentFontError | undefined;
    try {
      await renderIdDocumentPdf(input('Amina'), { regular: Buffer.from('not a font') });
    } catch (e) {
      notFont = e as IdDocumentFontError;
    }
    check('a file that is not a font is refused', notFont?.code === 'ID_DOCUMENT_FONT_INVALID');
    let badImage: IdDocumentFontError | undefined;
    try {
      await renderIdDocumentPdf(input('Amina', { portrait: { mime: 'image/jpeg', data: JPEG } }), fonts);
    } catch (e) {
      badImage = e as IdDocumentFontError;
    }
    check('a photograph that cannot be decoded is refused by name, not printed as a blank', badImage?.code === 'ID_DOCUMENT_IMAGE_INVALID', String(badImage));
    const oneFace = await renderIdDocumentPdf(input('Amina'), { regular: fonts.regular }, { compress: false });
    check('with one face supplied, everything is set in it', (oneFace.pdf.toString('latin1').match(/\/FontFile2/g) ?? []).length >= 1);

    const svgLogo = loads(issuerDid, { idDocument: { enabled: true, format: 'pdf', logo: 'assets/logo.svg' } });
    check('format: pdf with an SVG logo does not load', !!svgLogo && /SVG logo/.test(svgLogo), svgLogo ?? 'loaded');
    const boldOnly = loads(issuerDid, { idDocument: { enabled: true, format: 'pdf', fontBold: 'fonts/Bold.ttf' } });
    check('a bold face without a regular one does not load', !!boldOnly && /fontBold/.test(boldOnly), boldOnly ?? 'loaded');
    const notTtf = loads(issuerDid, { idDocument: { enabled: true, format: 'pdf', font: 'fonts/font.woff2' } });
    check('a font that is not .ttf or .otf does not load', !!notTtf && /\.ttf or \.otf/.test(notTtf), notTtf ?? 'loaded');
    check('the format defaults to svg', config(issuerDid).idDocument.format === 'svg');
  }

  console.log('\nerasing a resident removes what was captured for them:');
  {
    check('before: a capture is held', (await captures.find(issued.residentId)) !== null && (await captures.countPortraits()) === 1);
    const erased = await svc.erase(cfg, issued.residentId);
    check('the resident is erased', erased.status === 'erased');
    check('and the capture, with its photograph, is gone', (await captures.find(issued.residentId)) === null && (await captures.countPortraits()) === 0);
  }

  console.log('\na resident id from an outside system is asked for, checked, and never invented:');
  {
    const externalCfg = (send: string[] = []) =>
      config(issuerDid, {
        residentId: { alphabet: 'numeric', groups: [10], separator: '', prefix: { mode: 'none' }, checkDigit: { enabled: false } },
        residentIdSource: { mode: 'external', external: { adapter: 'MOCK', name: 'Payments Provider', send } },
      });
    const build = (source: ResidentIdSource | null) => {
      const s = new InMemoryStore();
      return {
        store: s,
        svc: new ResidencyService(
          new ProviderRegistry('ext-pepper'), new VcIssuer(key), s, () => 'u',
          undefined, buildDefaultAssuranceRegistry(), undefined, undefined, undefined, undefined,
          { residentIdSourceFor: () => source },
        ),
      };
    };

    const ids = ['2000000019', '2000000019', '12', '2000000027'];
    const source = new MockResidentIdSource('Payments Provider', () => ids.shift() ?? 'none');
    const { svc: ext } = build(source);
    const first = await ext.issue(externalCfg(), { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN } });
    check('the id the outside system assigned is the resident id', first.status === 'issued' && first.residentId === '2000000019', JSON.stringify(first).slice(0, 120));
    check('with nothing about the person sent by default', Object.keys(source.requests[0].person).length === 0);
    check('  only the unit and a request reference', source.requests[0].subnationalUnit === 'KT' && /^[0-9a-f]{32}$/.test(source.requests[0].requestRef));

    const duplicate = await ext.issue(externalCfg(), { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN_2 } });
    check('an id already on the register is refused, not issued twice', duplicate.status === 'rejected' && duplicate.reason === 'RESIDENT_ID_SOURCE_DUPLICATE_ID');
    const malformed = await ext.issue(externalCfg(), { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN_2 } });
    check('an id that fails the configured format is refused', malformed.status === 'rejected' && malformed.reason === 'RESIDENT_ID_SOURCE_INVALID_ID', JSON.stringify(malformed).slice(0, 160));
    check('  and neither is recorded as a refusal of the person', malformed.status === 'rejected' && malformed.reference === undefined);
    const ok = await ext.issue(externalCfg(['fullName', 'dateOfBirth']), { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN_2 } });
    check('the next valid id is accepted', ok.status === 'issued' && ok.residentId === '2000000027');
    const sent = source.requests[source.requests.length - 1].person;
    check('listed fields are sent, and only those', JSON.stringify(Object.keys(sent).sort()) === JSON.stringify(['dateOfBirth', 'fullName']), JSON.stringify(sent));

    const { svc: none, store: noneStore } = build(null);
    const unavailable = await none.issue(externalCfg(), { countryCode: 'NG', subnationalUnit: 'KT', identifiers: { nin: NIN } });
    check('with no source wired, nothing is minted in its place', unavailable.status === 'rejected' && unavailable.reason === 'RESIDENT_ID_SOURCE_UNAVAILABLE');
    check('  and no resident is created', (await noneStore.list({ limit: 1, offset: 0 })).total === 0);

    // The HTTP adapter, against a stand-in for the assigning system.
    const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
    const respond = (status: number, body: unknown) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string> });
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
    const httpCfg = {
      adapter: 'GENERIC_HTTP',
      name: 'Payments Provider',
      baseUrl: 'https://ids.example',
      send: ['fullName' as const],
      request: { path: '/accounts/{subnationalUnit}', bodyTemplate: { ref: '{requestRef}', name: '{fullName}', dob: '{dateOfBirth}' }, idPath: 'data.accountNumber' },
    };
    const request = { countryCode: 'NG', subnationalUnit: 'KT', requestRef: 'abc', person: { fullName: 'Amina Bello' } };
    const http = new GenericHttpResidentIdSource(httpCfg, respond(200, { data: { accountNumber: 2000000035 } }));
    const assigned = await http.assign(request);
    check('GENERIC_HTTP reads the id from the declared path', assigned.ok && assigned.id === '2000000035');
    check('  fills the request from the template', calls[0].url === 'https://ids.example/accounts/KT' && (calls[0].body as any).name === 'Amina Bello');
    check('  and a placeholder for a field not sent becomes empty', (calls[0].body as any).dob === '');
    const down = await new GenericHttpResidentIdSource(httpCfg, respond(503, {})).assign(request);
    check('an error from the assigning system assigns nothing', !down.ok && down.reason === 'HTTP_503');
    const empty = await new GenericHttpResidentIdSource(httpCfg, respond(200, { data: {} })).assign(request);
    check('an answer with no id assigns nothing', !empty.ok && empty.reason === 'NO_ID_IN_RESPONSE');
    const thrown = await new GenericHttpResidentIdSource(httpCfg, (async () => { throw new Error('net'); }) as unknown as typeof fetch).assign(request);
    check('a network failure assigns nothing', !thrown.ok && thrown.reason === 'SERVICE_UNAVAILABLE');

    installResidentIdSource('TEST_ADAPTER', (c) => new MockResidentIdSource(c.name, () => '2000000043'));
    const custom = buildResidentIdSource({ adapter: 'TEST_ADAPTER', name: 'Own Adapter' });
    check('a deployment can install an adapter of its own under a code', (await custom.assign(request)).ok && custom.name === 'Own Adapter');
    check('  which a configuration may then name', loads(issuerDid, { residentIdSource: { mode: 'external', external: { adapter: 'TEST_ADAPTER' } } }) === null);
    let replaced = false;
    try { installResidentIdSource('MOCK', () => custom); } catch { replaced = true; }
    check('  and a built-in cannot be replaced', replaced);

    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    let refusedInProduction = false;
    try { new MockResidentIdSource(); } catch { refusedInProduction = true; }
    process.env.NODE_ENV = previous;
    check('the mock source refuses to run in production', refusedInProduction);
  }

  console.log('\nthe record of processing says what is captured, and for whom:');
  {
    const ropa = recordOfProcessing(cfg);
    const activity = ropa.activities.find((a) => a.id === 'enrolment-capture');
    check('enrolment capture is its own activity', !!activity);
    check('  naming each declared field', !!activity && /LGA \(lga\)/.test(activity.personalData.join(' ')) && /Occupation/.test(activity.personalData.join(' ')));
    check('  and the photograph, under its own legal basis', !!activity && /photograph/.test(activity.personalData.join(' ')) && activity.legalBasisRefs.join() === 'KTSG-DPA-2026-014');
    const enrol = ropa.activities.find((a) => a.id === 'enrolment-and-issuance');
    check('it no longer claims photographs are never persisted', !!enrol && !enrol.notHeld.some((n) => n.startsWith('a photograph')));
    const plain = recordOfProcessing(config(issuerDid));
    check('a deployment that declares none of it has no such activity', !plain.activities.some((a) => a.id === 'enrolment-capture'));
    check('  and still says no photograph is held', plain.activities[0].notHeld.some((n) => n.startsWith('a photograph')));
    const ext = recordOfProcessing(config(issuerDid, { residentIdSource: { mode: 'external', external: { adapter: 'MOCK', name: 'Payments Provider', send: ['fullName'] } } }));
    check('an outside id source is listed as a recipient, with what it is sent', ext.activities[0].recipients.some((r) => /Payments Provider/.test(r) && /fullName/.test(r)));
  }

  console.log('\nthe shipped template is a configuration that loads:');
  {
    const template = loadYaml(readFileSync(join(__dirname, '..', '..', 'config', 'examples', 'enrolment-capture.yaml'), 'utf8')) as Record<string, any>;
    const error = loads(issuerDid, {
      ...template,
      subnationalUnits: [
        { code: 'KT', name: 'Katsina', parent: 'NG', level: 'state' },
        { code: 'DR', name: 'Daura', parent: 'KT', level: 'lga' },
        { code: 'W1', name: 'First Ward', parent: 'DR', level: 'ward' },
      ],
    });
    check('config/examples/enrolment-capture.yaml parses over a jurisdiction with its unit levels', error === null, error ?? '');
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
