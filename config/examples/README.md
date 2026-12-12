# Example jurisdiction configs

Configs here are **not loaded**. `COUNTRY_CONFIG_DIR` defaults to `config/countries`, and a
deployment copies what it needs from here into that directory.

They live apart for one reason: a config in the loaded directory is a config the application
boots with. `xo-oidc.yaml` declares an `upstreamOidc` profile whose client assertion key comes
from `XO_CLIENT_ASSERTION_KEY`, and building that client fails closed when the key is unset --
correctly, because an OIDC front door that silently does not work is worse than one that refuses
to start.

That combination is right for a deployment and wrong for a checkout. Shipped in
`config/countries`, it made `npm run start:dev` fail on a fresh clone: the platform reads the
upstream profile from whichever config declares one, found XO, and refused to start over a
secret nobody had set for an example jurisdiction that does not exist.

So: examples that need secrets live here. Copy one in, set its secrets, and the fail-closed
behaviour then protects you rather than blocking you.

## Enrolment capture template

`enrolment-capture.yaml` shows every block of the enrolment-capture layer (ADR-0005): local
fields a counter records, the three portrait modes, the printed ID document, and a resident
id assigned by an outside system. Each block is independent and off by default; copy the ones
you need. It is not a complete jurisdiction file and is not loadable on its own.

## Address authority templates

`address-authorities/` holds one template for each kind of answer an address authority can
give (ADR-0022, ADR-0025): a register or account lookup, a device observed at a place over
time, a location checked against a unit's boundary, and an agent's visit to the address. The
visit template also shows how a check that takes days is begun and asked about later. Copy the `addressVerification` block from one into
your file under `config/countries/`.

They are templates, not profiles for named services. Every URL, field name and response path
in them is a placeholder to fill in from the authority's own documentation, and none has been
run against a live service. A profile for a named provider is added here only once it has been
run against that provider's own test environment.

`npm run smoke:adapter-catalogue` loads each template as part of a configuration, so a
template that the configuration schema would refuse fails the build.

