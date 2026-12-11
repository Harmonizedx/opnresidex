// SPDX-License-Identifier: Apache-2.0
import { FoundationalAdapterModule } from '../../core/foundational/adapter-module';
import { DEFAULT_MAPPING_VERSION } from '../../core/assurance/profiles';
import { GenericRestAdapter } from '../../core/foundational/adapters/generic-rest.adapter';
import {
  FoundationalVerificationInput,
  FoundationalVerificationResult,
  ProviderConfig,
} from '../../core/foundational/types';

/**
 * Nigeria NIN adapter.
 *
 * NIMC-style verification typically takes a NIN plus a demographic corroborator
 * (date of birth or last name) and returns a verification match with attributes.
 * In practice deployments call a licensed verification gateway rather than NIMC
 * directly, and many of those are ordinary REST endpoints, so this adapter mostly
 * inherits GenericRestAdapter and adds two NIN-specific behaviours:
 *
 *   1. It enforces the NIN format (11 digits) before spending a paid API call.
 *   2. It never lets the raw NIN leave the adapter: only the tokenized subjectRef
 *      and mapped demographic attributes are returned upstream.
 *
 * Set the real gateway endpoint, auth, and response mapping in config/countries/ng.yaml.
 */
export class NinAdapter extends GenericRestAdapter {
  constructor(pepper?: string) {
    super('NG_NIN', pepper);
  }

  init(config: ProviderConfig): void {
    super.init(config);
  }

  async verify(
    input: FoundationalVerificationInput,
  ): Promise<FoundationalVerificationResult> {
    const nin = (input.identifiers.nin ?? '').trim();
    if (!/^\d{11}$/.test(nin)) {
      return {
        verified: false,
        providerCode: this.code,
        assuranceLevel: 'none',
        reason: 'INVALID_NIN_FORMAT',
      };
    }
    return super.verify(input);
  }
}

/**
 * The NIN adapter, as the core sees it (ADR-0023): its code, how to build it, and its ORCS
 * s.8.1 mapping. No `ownerAuthentication`: a NIN match is a lookup anyone holding the number
 * passes, so this source is not eligible for a route nobody attends.
 */
export const ninAdapterModule: FoundationalAdapterModule = {
  code: 'NG_NIN',
  create: (pepper) => new NinAdapter(pepper),
  assuranceMapping: {
    providerCode: 'NG_NIN',
    assuranceValue: 'verified',
    profileId: 'orcs:profile:verified',
    version: DEFAULT_MAPPING_VERSION,
    issuer: 'National Identity Management Commission (NIMC), Nigeria — mapping published by the deployment pending NIMC’s own',
    verificationMethod:
      'Demographic lookup against the National Identity Database via a licensed verification gateway, with attended comparison at the enrolment desk.',
    limitations: [
      'A NIN match alone does not prove the applicant owns the identity: anyone holding the number passes it. Owner binding comes from the enrolment desk, not from NIMC.',
      'Residence carried in the NIN record is self-declared to NIMC and resolves only to state level, so it cannot establish ward residence.',
    ],
  },
};
