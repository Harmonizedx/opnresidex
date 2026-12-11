# 24. The core names no vendor

- Status: Accepted — implemented with this record; `npm run smoke:adapter-catalogue` asserts it
- Date: 2026-12-11
- Relates to: [0002](0002-hexagonal-modular-architecture.md), [0022](0022-address-verification-is-a-port-on-every-channel.md), [0023](0023-the-core-names-no-jurisdiction-and-no-identity-scheme.md)

## Context

ADR-0023 moved the adapters for particular identity schemes out of `src/core` and left two
things named there, listing them as not decided:

- `src/core/messaging/providers.ts` held request presets for three SMS aggregators, and the
  configuration schema listed their codes as the only values `messaging.provider` could take
  beside `LOG` and `GENERIC_HTTP`.
- `src/core/credentials/signers/` held signers for two cloud key-management services, beside
  the PKCS#11 signer.

Neither is a jurisdiction or an identity scheme, and neither affects what the core decides.
But the argument of ADR-0023 applies to them unchanged. A government opening the core finds
the names of five companies, three of which are a guess about which region it is in. And
each new vendor meant an edit to the core: a preset in one file and a value in a schema enum.

## Options

**A. Leave them.** They are conveniences, they are reached only by configuration, and
`GENERIC_HTTP` already covers any aggregator with a REST endpoint.

**B. Delete the presets and the cloud signers.** The core would be clean and deployments
would lose working integrations that are tested.

**C. Move them beside the identity adapters, installed the same way.**

## Decision

**Adopt C**, with the mechanism ADR-0023 established.

### 1. Messaging presets are installed, not built in

A preset is data: the request shape for one aggregator. The three move to
`src/adapters/messaging/`, and the core's `providers.ts` keeps a catalogue they are
installed into. `messaging.provider` accepts `LOG`, `GENERIC_HTTP`, or the code of an
installed preset; any other value is refused when the configuration loads, naming the codes
that are known. That is stricter than before for nobody and identical for every existing
configuration, since the application installs the shipped presets before it reads one.

### 2. Cloud key signers live outside the core

The two cloud signers and the request-signing helper one of them uses move to
`src/adapters/signers/`. They were already selected outside the core, in
`src/platform/key-custody.ts`, so nothing in the core referred to them and no catalogue is
needed: this is a move.

The PKCS#11 signer stays. PKCS#11 is an interface standard that many hardware modules
implement, and it names no vendor.

### 3. Every code and every setting keeps its meaning

`AFRICASTALKING`, `TWILIO` and `TERMII` resolve to the same request shapes. The key-custody
settings that select a cloud signer are unchanged.

### 4. The suite enforces it

`npm run smoke:adapter-catalogue` reads `src/core` from the syntax tree, as criterion 9
does for jurisdictions, and fails if its code names one of these vendors, or if the core's
signer directory holds anything but the PKCS#11 signer. It is a test and not a tenth
acceptance check on criterion 9, which is about jurisdictions and stays about them.

## Consequences

**Good.** The core's code names no country, no identity scheme and no company. Adding an
aggregator preset or a key service no longer edits the core.

**Bad.** As with ADR-0023: an embedder that uses the core on its own and names one of the
three preset codes must install the shipped adapters first, or its configuration is refused
at load. Anything importing the cloud signers from their old path must update the import.

## How this is verified

`npm run smoke:adapter-catalogue`, in `npm test`:

- with nothing installed, a configuration naming a preset code is refused at load and the
  message names the codes that are known; `LOG` and `GENERIC_HTTP` load;
- with the shipped adapters installed, each preset code loads and builds a provider with its
  request shape, and a configuration's own fields still win over the preset;
- installing a preset twice is a no-op and a different preset under a taken code is refused;
- no code in `src/core` names one of the vendors, and its signer directory holds only the
  PKCS#11 signer.

The existing key-service suites (`smoke:gcpkms`, `smoke:awskms`, `smoke:hsm`) pass against
the signers at their new location.
