// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console */
/**
 * The core names no jurisdiction and no identity scheme (ADR-0023).
 *
 * The adapters for particular schemes live outside `src/core` and are installed as modules.
 * This file holds two halves of that. Before anything is installed, the core does not know
 * those schemes at all: no adapter, no owner authentication, no assurance mapping. After the
 * shipped adapters are installed, every provider code means exactly what it meant when the
 * core carried them, which is what lets no configuration file and no stored record change.
 *
 * The order of the sections is the test: the first half must run before the install.
 */
import { ProviderRegistry } from '../src/core/foundational/registry';
import {
  FoundationalAdapterModule,
  adapterModuleFor,
  installAdapterModule,
  installedAdapterModules,
} from '../src/core/foundational/adapter-module';
import {
  ownerAuthenticatingProviders,
  ownerAuthenticationOf,
} from '../src/core/foundational/owner-authentication';
import { buildDefaultAssuranceRegistry } from '../src/core/assurance/profiles';
import { AssuranceRegistry } from '../src/core/assurance/registry';
import { ProviderAssuranceMapping } from '../src/core/assurance/profile';
import { MockAdapter } from '../src/core/foundational/adapters/mock.adapter';
import { GenericRestAdapter } from '../src/core/foundational/adapters/generic-rest.adapter';
import { OidcFoundationalAdapter } from '../src/core/foundational/adapters/oidc.adapter';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { parseCountryConfig } from '../src/core/config/country-config';
import { SHIPPED_ADAPTERS, installShippedAdapters } from '../src/adapters';
import {
  GenericHttpProvider,
  buildMessagingProvider,
  installMessagingPreset,
  knownMessagingProviders,
  messagingPresetFor,
} from '../src/core/messaging/providers';
import { twilioPreset } from '../src/adapters/messaging/presets';
import { namedInCode } from './core-naming-scan';
import { NinAdapter } from '../src/adapters/foundational/nin.adapter';
import { AadhaarAdapter } from '../src/adapters/foundational/aadhaar.adapter';
import { MosipIdaAdapter } from '../src/adapters/foundational/mosip-ida.adapter';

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

const NAMED = ['NG_NIN', 'IN_AADHAAR', 'MOSIP_IDA', 'ESIGNET'];

/** A minimal provider config: enough for an adapter to initialise, never called. */
const providerConfig = (code: string) => ({
  code,
  baseUrl: 'https://source.example',
  inputs: [{ key: 'id', label: 'Identifier' }],
  assuranceOnSuccess: 'verified' as const,
});

/** A self-enrolment configuration over a given source, for the load-time owner check. */
const selfEnrolmentOver = (provider: string) => ({
  countryCode: 'ZZ',
  countryName: 'Example',
  defaultSubnationalUnit: 'DX',
  foundational: {
    provider,
    baseUrl: 'https://source.example',
    inputs: [{ key: 'id', label: 'Identifier' }],
    assuranceOnSuccess: 'high',
    authenticatesApplicant: true,
  },
  residency: {
    applicantBinding: { required: true, acceptedMethods: ['authoritative_authentication'] },
    humanReview: { path: 'Review Desk', withinDays: 14 },
  },
  credential: {
    issuerDid: 'did:web:example.gov',
    issuerName: 'Example Residency Authority',
    type: 'StateResidencyCredential',
    validityDays: 365,
    context: ['https://www.w3.org/ns/credentials/v2'],
    appealPath: 'Appeals Office, within 30 days',
  },
  enrolment: { selfService: { enabled: true } },
  subnationalUnits: [{ code: 'DX', name: 'District X', parent: 'ZZ', level: 'state' }],
});

/** A provider's mapping, whatever value it yields; undefined when the registry holds none. */
function mapping(registry: AssuranceRegistry, code: string): ProviderAssuranceMapping | undefined {
  for (const value of ['none', 'basic', 'verified', 'high']) {
    const found = registry.getMapping(code, value);
    if (found) return found;
  }
  return undefined;
}

/** A configuration that sends messages through a given provider code. */
const messagingOver = (provider: string, extra: Record<string, unknown> = {}) => ({
  ...selfEnrolmentOver('MOCK'),
  enrolment: undefined,
  messaging: { provider, sender: 'EXAMPLE', acknowledgeInsecureLogProvider: true, ...extra },
  contactDirectory: { mode: 'encrypted' },
});

const PRESET_CODES = ['AFRICASTALKING', 'TWILIO', 'TERMII'];

function loads(input: Record<string, unknown>): string | null {
  try {
    parseCountryConfig(input);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

function silently<T>(fn: () => T): { value: T; warned: string[] } {
  const warned: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void warned.push(args.join(' '));
  try {
    return { value: fn(), warned };
  } finally {
    console.warn = original;
  }
}

function main() {
  console.log('\n== the core names no jurisdiction and no identity scheme ==\n');

  // -------------------------------------------------------------------------------------
  console.log('with nothing installed, the core does not know a scheme:');
  {
    check('the catalogue is empty', installedAdapterModules().length === 0);
    for (const code of NAMED) {
      const { value, warned } = silently(() => new ProviderRegistry('p').resolve(providerConfig(code)));
      check(
        `${code} is an unknown code: it falls back to the generic adapter, and says so`,
        value instanceof GenericRestAdapter && value.constructor === GenericRestAdapter && warned.some((w) => w.includes(code)),
        value.constructor.name,
      );
      check(`  it does not authenticate an owner`, ownerAuthenticationOf(code) === undefined);
    }
    const registry = buildDefaultAssuranceRegistry();
    check(
      'no named scheme has an assurance mapping',
      NAMED.every((code) => mapping(registry, code) === undefined),
    );
    check('the core’s own adapters still have theirs', mapping(registry, 'GENERIC_REST') !== undefined && mapping(registry, 'MOCK') !== undefined);
    check('an OpenID Connect sign-in still authenticates the owner', ownerAuthenticationOf('OIDC')?.challenge === 'redirect');
    check('and is the only source the core itself lists', ownerAuthenticatingProviders().join(',') === 'OIDC');
    const refused = loads(selfEnrolmentOver('MOSIP_IDA'));
    check('self-enrolment over a scheme that is not installed is refused at load', /authenticates the owner/.test(refused ?? ''), refused ?? 'loaded');
    check('the mock is still the core’s', new ProviderRegistry('p').resolve(providerConfig('MOCK')) instanceof MockAdapter);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nwith nothing installed, the core does not know a vendor either (ADR-0024):');
  {
    check('the only messaging providers known are the core’s own', knownMessagingProviders().join(',') === 'LOG,GENERIC_HTTP');
    for (const code of PRESET_CODES) {
      const refused = loads(messagingOver(code));
      check(`${code} is refused at load, naming what is known`, /is not known\. Known: LOG, GENERIC_HTTP/.test(refused ?? ''), refused ?? 'loaded');
    }
    check('LOG loads', loads(messagingOver('LOG')) === null, loads(messagingOver('LOG')) ?? '');
    const generic = loads(messagingOver('GENERIC_HTTP', { baseUrl: 'https://sms.example', request: { path: '/send', bodyTemplate: { to: '{to}', text: '{body}' } } }));
    check('GENERIC_HTTP loads with its own request block', generic === null, generic ?? '');
  }

  // -------------------------------------------------------------------------------------
  console.log('\ninstalling the shipped adapters:');
  installShippedAdapters();
  {
    check('four modules are installed', installedAdapterModules().length === 4 && SHIPPED_ADAPTERS.length === 4);
    installShippedAdapters();
    check('installing them again is a no-op', installedAdapterModules().length === 4);
    const impostor: FoundationalAdapterModule = { code: 'NG_NIN', create: (p) => new MockAdapter(p) };
    let refused = false;
    try {
      installAdapterModule(impostor);
    } catch (e) {
      refused = /already installed/.test((e as Error).message);
    }
    check('a different module under a code already taken is refused', refused);
    check('  and the original is still the one installed', adapterModuleFor('NG_NIN') === SHIPPED_ADAPTERS[0]);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe shipped messaging presets (ADR-0024):');
  {
    check('three presets are installed beside the core’s two providers', knownMessagingProviders().join(',') === 'LOG,GENERIC_HTTP,AFRICASTALKING,TWILIO,TERMII', knownMessagingProviders().join(','));
    for (const code of PRESET_CODES) {
      const problem = loads(messagingOver(code));
      check(`${code} now loads`, problem === null, problem ?? '');
      const preset = messagingPresetFor(code);
      check(`  and carries a request shape for that aggregator`, !!preset?.baseUrl && !!preset.request?.bodyTemplate);
      const built = buildMessagingProvider({ provider: code, sender: 'EXAMPLE' });
      check(`  and builds the generic adapter under its own code`, built instanceof GenericHttpProvider && built.code === code);
    }
    const overridden = buildMessagingProvider({ provider: 'TWILIO', sender: 'EXAMPLE', baseUrl: 'https://regional.example' }) as unknown as { cfg: { baseUrl: string; request?: { path?: string } } };
    check('a configuration’s own field wins over the preset', overridden.cfg.baseUrl === 'https://regional.example');
    check('  and the rest of the preset still applies', overridden.cfg.request?.path === twilioPreset.request?.path);
    installMessagingPreset('TWILIO', twilioPreset);
    check('installing a preset again is a no-op', knownMessagingProviders().length === 5);
    const refusedBy = (fn: () => void, pattern: RegExp) => {
      try {
        fn();
        return false;
      } catch (e) {
        return pattern.test((e as Error).message);
      }
    };
    check('a different preset under a taken code is refused', refusedBy(() => installMessagingPreset('TWILIO', { baseUrl: 'https://elsewhere.example' }), /already installed/));
    check('a preset cannot take one of the core’s own codes', refusedBy(() => installMessagingPreset('LOG', {}), /core's own/));
    const unknown = loads(messagingOver('TWILLIO'));
    check('a misspelt code is still refused, now naming the presets too', /Known: .*TWILIO/.test(unknown ?? ''), unknown ?? 'loaded');
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe core’s code names no vendor (ADR-0024):');
  {
    const VENDORS =
      /AFRICASTALKING|TWILIO|TERMII|[Aa]frica'?s ?[Tt]alking|[Tt]wilio|[Tt]ermii|\b(AWS|GCP|Amazon|Google|Azure|Microsoft)\b|[Aa]ws[A-Z_]|[Gg]cp[A-Z_]|amazonaws|googleapis/;
    const named = namedInCode(VENDORS);
    check('no identifier or string in src/core names an SMS aggregator or a cloud provider', named.length === 0, named.join(' '));
    const signers = readdirSync(join(process.cwd(), 'src/core/credentials/signers'));
    check('the core’s signer directory holds only the PKCS#11 signer', signers.join(',') === 'pkcs11-signer.ts', signers.join(','));
    const outside = readdirSync(join(process.cwd(), 'src/adapters/signers')).sort();
    check('the cloud key signers live outside it', outside.join(',') === 'aws-kms-signer.ts,aws-sigv4.ts,gcp-kms-signer.ts', outside.join(','));
    check('the scan does find a vendor where one is named', namedInCode(VENDORS, 'src/adapters').length > 0);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nevery provider code means what it meant:');
  {
    const registry = new ProviderRegistry('p');
    const quiet = <T>(fn: () => T) => silently(fn);
    const nin = quiet(() => registry.resolve(providerConfig('NG_NIN')));
    check('NG_NIN resolves to the NIN adapter, under its own code, with no warning',
      nin.value instanceof NinAdapter && nin.value.code === 'NG_NIN' && nin.warned.length === 0, nin.value.constructor.name);
    const aadhaar = quiet(() => registry.resolve(providerConfig('IN_AADHAAR')));
    check('IN_AADHAAR resolves to the Aadhaar adapter', aadhaar.value instanceof AadhaarAdapter && aadhaar.value.code === 'IN_AADHAAR');
    const esignet = quiet(() => registry.resolve(providerConfig('ESIGNET')));
    check('ESIGNET is still an alias for the OpenID Connect adapter, under the code OIDC',
      esignet.value instanceof OidcFoundationalAdapter && esignet.value.code === 'OIDC', esignet.value.code);
    check('MOSIP_IDA is installed with the MOSIP adapter', adapterModuleFor('MOSIP_IDA')?.create('p') instanceof MosipIdaAdapter);

    check('MOSIP_IDA authenticates the owner by a one-time code', ownerAuthenticationOf('MOSIP_IDA')?.challenge === 'otp' && ownerAuthenticationOf('MOSIP_IDA')?.proofInput === 'otp');
    check('ESIGNET authenticates the owner by a sign-in', ownerAuthenticationOf('ESIGNET')?.challenge === 'redirect' && ownerAuthenticationOf('ESIGNET')?.proofInput === 'code');
    check('NG_NIN does not: a lookup is not owner proof', ownerAuthenticationOf('NG_NIN') === undefined);
    check('IN_AADHAAR does not', ownerAuthenticationOf('IN_AADHAAR') === undefined);
    check('the list an error message names has the installed sources in it',
      ['OIDC', 'MOSIP_IDA', 'ESIGNET'].every((c) => ownerAuthenticatingProviders().includes(c)) && !ownerAuthenticatingProviders().includes('NG_NIN'));

    const assurance = buildDefaultAssuranceRegistry();
    check('NG_NIN maps to verified', mapping(assurance, 'NG_NIN')?.assuranceValue === 'verified');
    check('IN_AADHAAR maps to high', mapping(assurance, 'IN_AADHAAR')?.assuranceValue === 'high');
    check('MOSIP_IDA maps to high', mapping(assurance, 'MOSIP_IDA')?.assuranceValue === 'high');
    check('each mapping still names who publishes it and what it does not establish',
      ['NG_NIN', 'IN_AADHAAR', 'MOSIP_IDA'].every((c) => {
        const m = mapping(assurance, c);
        return !!m && m.issuer.length > 0 && m.limitations.length > 0 && m.providerCode === c;
      }));

    const loaded = loads(selfEnrolmentOver('MOSIP_IDA'));
    check('self-enrolment over MOSIP_IDA now loads', loaded === null, loaded ?? '');
    const lookup = loads(selfEnrolmentOver('NG_NIN'));
    check('and over NG_NIN is still refused, whatever the configuration declares', /authenticates the owner/.test(lookup ?? ''), lookup ?? 'loaded');
  }

  // -------------------------------------------------------------------------------------
  console.log('\na registry’s own registration still wins:');
  {
    const registry = new ProviderRegistry('p');
    registry.register('NG_NIN', (p) => new MockAdapter(p));
    check('a factory registered on one registry is the one it resolves', registry.resolve(providerConfig('NG_NIN')) instanceof MockAdapter);
    check('and no other registry sees it', new ProviderRegistry('p').resolve(providerConfig('NG_NIN')) instanceof NinAdapter);
  }

  // -------------------------------------------------------------------------------------
  console.log('\nthe address-authority templates are configuration the schema accepts:');
  {
    const dir = join(process.cwd(), 'config/examples/address-authorities');
    const templates = readdirSync(dir).filter((f) => f.endsWith('.yaml'));
    check('four templates ship, one for each kind of answer', templates.length === 4, templates.join(', '));
    const kinds: string[] = [];
    for (const file of templates) {
      const template = loadYaml(readFileSync(join(dir, file), 'utf8')) as {
        addressVerification: { authorities: Array<{ attests: string }> };
      };
      const attests = template.addressVerification.authorities.map((a) => a.attests);
      kinds.push(...attests);
      const base = selfEnrolmentOver('MOCK') as Record<string, unknown> & { residency: Record<string, unknown> };
      const problem = loads({
        ...base,
        enrolment: undefined,
        residency: { ...base.residency, residence: { acceptedMethods: ['authority_attestation', ...attests] } },
        addressVerification: template.addressVerification,
      });
      check(`${file} loads as part of a configuration`, problem === null, problem ?? '');
      check(`  and names no provider: its source is a placeholder`, /^<.*>$/.test(String((template.addressVerification.authorities[0] as { source?: string }).source ?? '')));
    }
    check('between them they cover the four kinds',
      ['address_register_match', 'observed_presence', 'geospatial_match', 'agent_visit'].every((k) => kinds.includes(k)), kinds.join(', '));
  }

  console.log(`\n== ${pass} passed, ${fail} failed ==\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
