# 23. The core names no jurisdiction and no identity scheme

- Status: Accepted — implemented with this record; `npm run acceptance` criterion 9 and
  `npm run smoke:adapter-catalogue` assert it
- Date: 2026-12-11
- Relates to: [0002](0002-hexagonal-modular-architecture.md), [0008](0008-assurance-registry-maps-existing-vocabularies.md), [0019](0019-self-enrolment-is-a-channel-that-contributes-no-evidence.md), [0022](0022-address-verification-is-a-port-on-every-channel.md)

## Context

`src/core` is described as jurisdiction-neutral, and in its control flow it is: nothing
branches on a country. But it named three identity schemes in code. The adapters for
Nigeria's NIN, India's Aadhaar and MOSIP ID Authentication lived in
`src/core/foundational/adapters/`, and four other places in the core named them:

- `foundational/registry.ts` imported each and mapped its code to a factory, with `ESIGNET`
  as an alias for the OpenID Connect adapter.
- `foundational/owner-authentication.ts` listed, by code, which sources authenticate the
  owner of an identifier (ADR-0019 section 3).
- `assurance/profiles.ts` carried the ORCS §8.1 mapping for each, naming its authority.
- `scripts/acceptance-criteria.ts` exempted the NIN adapter and the mapping table by path.

Criterion 9 defended this on purpose: naming `NG_NIN` in the tables that make providers
selectable was called "the mechanism of jurisdiction-neutrality rather than a breach of it".
That holds for control flow. It does not hold for what a reviewer, or a government that is
not Nigeria, sees on opening the core: three schemes it does not use, one of them a
neighbour's national identifier, and a check written to look only for Nigeria.

ADR-0022 took the stricter line for address verification. No provider is named in the code,
and an authority is configuration. The identity side should meet the same line.

## Options

**A. Leave it.** The control flow is neutral and the tests say so. The cost is the one
above, and that each new scheme with unusual semantics adds another name to four core files.

**B. Move the files and keep the tables.** The adapters leave the core; the registry, the
owner-authentication table and the mapping table keep naming them. The core would then name
adapters it no longer contains.

**C. Each adapter carries what is known about it, and the core knows none by name.** An
adapter outside the core declares its code, how it is built, whether it authenticates the
owner, and its assurance mapping. The core holds a catalogue those declarations are
installed into, and looks a code up there.

## Decision

**Adopt C.**

### 1. A named adapter is a module outside the core

`src/adapters/foundational/` holds one file per scheme. Each exports a
`FoundationalAdapterModule` (`src/core/foundational/adapter-module.ts`):

```ts
export const ninAdapterModule: FoundationalAdapterModule = {
  code: 'NG_NIN',
  create: (pepper) => new NinAdapter(pepper),
  assuranceMapping: { providerCode: 'NG_NIN', assuranceValue: 'verified', ... },
};
```

`src/adapters/index.ts` lists the modules this repository ships and installs them. The
application installs them once, before any configuration is read. A deployment that wants a
scheme of its own writes a module and installs it the same way; nothing in `src/core`
changes.

The core keeps the adapters that are not about any scheme: `GENERIC_REST`, `GENERIC_XML`,
`DATASET_FILE` and its `IMPORT` alias, `OIDC`, and `MOCK`.

### 2. Every provider code keeps its meaning

`NG_NIN`, `IN_AADHAAR`, `MOSIP_IDA` and `ESIGNET` resolve to the same adapters as before,
with the same subject-reference namespaces. No configuration file changes and no stored
record is affected.

### 3. What an adapter can do is stated by the adapter

Whether a source authenticates the owner of an identifier remains code and never
configuration, for the reason ADR-0019 gives: on a route nobody attends, a jurisdiction's
declaration is not enough. The statement moves from one table in the core to the module
that implements the source, where a change to it is reviewed alongside the code it
describes. `ownerAuthenticationOf` reads the catalogue.

The ORCS §8.1 assurance mapping moves the same way. `buildDefaultAssuranceRegistry` takes
the mappings for the core's own adapters and adds those of every installed module.

### 4. The catalogue holds declarations, not deployment state

The catalogue is process-wide, which the provider registry deliberately is not: a factory
registered on a registry may close over one deployment's client and pepper, and a global
map would hand it to every other registry in the process. A module is different in kind. It
is a constant: a code, a constructor call, and facts about the scheme. Installing one twice
is a no-op, and installing a different module under a code already taken is refused.

A registry's own `register()` still wins over the catalogue, so the platform's per-deployment
OpenID Connect client is unaffected.

### 5. The suite enforces it

Criterion 9 is widened from "nothing branches on Nigeria" to three checks on `src/core`:

- its adapter directory holds only the scheme-neutral adapters, by an allow-list, so a new
  named adapter there fails the build;
- no code outside comments names a country, a national identifier scheme or an identity
  product from a list the check carries (Nigeria, India and Kenya and their units and
  schemes as shipped, MOSIP and eSignet);
- nothing branches on a jurisdiction, as before.

The path exemptions for the NIN adapter and the mapping table are removed, since neither is
in the core. Comments are still excluded: `// Kaduna: six months` explains a field, and a
check that cannot coexist with its own explanation is not usable. The architecture lint
already forbids the core importing anything outside it.

### 6. Example profiles live outside the source

`config/examples/` already holds configuration a jurisdiction copies from, and is not read
at start-up. `config/examples/address-authorities/` adds a template for each of the three
kinds of address authority (ADR-0022). It holds no profile for a named provider: one is
added when it has been run against that provider's own test environment, and not before.

### Not decided here

- **Messaging aggregators and cloud key services.** `src/core/messaging/providers.ts` names
  three SMS aggregators and `src/core/credentials/signers/` names two cloud key-management
  services. They are vendors, not jurisdictions or identity schemes, and are outside what
  criterion 9 has ever been about. Moving them is the same mechanism and a separate change.
- **Jurisdiction as a registry versus YAML**, which stays in the pending list.

## Consequences

**Good.** The core's code names no country and no identity scheme, and a check fails the
build if one returns. Adding a scheme no longer edits four core files.

**Bad.** A process-wide catalogue is state a test must set up: a script that resolves
`NG_NIN` or validates a self-enrolment configuration over `MOSIP_IDA` has to install the
shipped adapters first, where before the core carried them. An embedder that used the core
alone and relied on those three codes must now install them.

## How this is verified

- `npm run acceptance`, criterion 9: the allow-list, the naming scan and the branching scan.
- `npm run smoke:adapter-catalogue`, in `npm test`:
  - with nothing installed, `NG_NIN`, `IN_AADHAAR`, `MOSIP_IDA` and `ESIGNET` are not known
    to the core, do not authenticate an owner, and have no assurance mapping;
  - with the shipped adapters installed, each resolves to its adapter under its original
    code, the owner-authentication answers are what they were, and every mapping resolves;
  - installing a module twice is a no-op, and a different module under a taken code is
    refused;
  - a registry's own registration wins over the catalogue;
  - a self-enrolment configuration over `MOSIP_IDA` loads with the adapters installed and
    is refused without them.
  - each address-authority template loads as part of a configuration.
- The existing suites pass unchanged in what they assert; those that use a named code
  install the shipped adapters first.
