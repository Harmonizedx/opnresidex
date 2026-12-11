// SPDX-License-Identifier: Apache-2.0
import {
  FoundationalAdapterModule,
  installAdapterModule,
} from '../core/foundational/adapter-module';
import { ninAdapterModule } from './foundational/nin.adapter';
import { aadhaarAdapterModule } from './foundational/aadhaar.adapter';
import { mosipIdaAdapterModule } from './foundational/mosip-ida.adapter';
import { esignetAdapterModule } from './foundational/esignet.alias';
import { installMessagingPreset } from '../core/messaging/providers';
import { SHIPPED_MESSAGING_PRESETS } from './messaging/presets';

/**
 * The adapters this repository ships for particular identity schemes (ADR-0023).
 *
 * They live outside `src/core`, which names no country and no scheme. An entry point that
 * needs them -- the application, a script that resolves one of these codes -- calls
 * `installShippedAdapters()` once, before it reads any configuration: whether a source
 * authenticates the owner of an identifier is checked when a configuration loads, and that
 * answer comes from what is installed.
 *
 * A deployment with a scheme of its own writes a module and calls `installAdapterModule`
 * with it. Nothing here or in the core changes.
 */
export const SHIPPED_ADAPTERS: readonly FoundationalAdapterModule[] = [
  ninAdapterModule,
  aadhaarAdapterModule,
  mosipIdaAdapterModule,
  esignetAdapterModule,
];

/** Install every shipped adapter. Safe to call more than once. */
export function installShippedAdapters(): void {
  for (const module of SHIPPED_ADAPTERS) installAdapterModule(module);
  // The request presets for particular SMS aggregators (ADR-0024).
  for (const [code, preset] of SHIPPED_MESSAGING_PRESETS) installMessagingPreset(code, preset);
}
