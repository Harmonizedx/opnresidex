// SPDX-License-Identifier: Apache-2.0
import { FoundationalAdapterModule } from '../../core/foundational/adapter-module';
import { OidcFoundationalAdapter } from '../../core/foundational/adapters/oidc.adapter';
import { OIDC_OWNER_AUTHENTICATION } from '../../core/foundational/owner-authentication';

/**
 * `ESIGNET` as a provider code: an alias for the core's OpenID Connect adapter (ADR-0023).
 *
 * A true alias. It builds the same adapter under the SAME code, `OIDC`, so the subjectRef
 * namespace does not depend on which spelling a deployment used. It lives here and not in
 * the core because it is a product's name; the adapter it names is the core's.
 *
 * Built with no client, like the core's own `OIDC` entry: the platform registers both codes
 * on its registry with a live client once it has one, and until then the adapter refuses
 * rather than falling through to a generic REST call.
 */
export const esignetAdapterModule: FoundationalAdapterModule = {
  code: 'ESIGNET',
  create: (pepper) => new OidcFoundationalAdapter('OIDC', undefined, pepper),
  ownerAuthentication: OIDC_OWNER_AUTHENTICATION,
};
