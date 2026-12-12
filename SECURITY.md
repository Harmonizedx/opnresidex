# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security vulnerabilities.

Report privately by email to the lead maintainer named in [`GOVERNANCE.md`](GOVERNANCE.md),
or by opening a GitHub security advisory on this repository (Security, then "Report a
vulnerability"). Include a description, steps to reproduce, and the impact you observed. We
acknowledge reports within 5 business days.

## Scope and sensitive areas

OpnResidex handles identity and residency data. Please pay particular attention to,
and report responsibly, issues in:

- The foundational adapter layer (any path where a raw national ID could leak or be
  logged, persisted, or returned).
- Credential issuance and verification (signature, expiry, revocation bypass).
- The SSO authentication factor and consent flows.
- The audit log (any way to append, edit, or delete without breaking the hash chain).
- The admin and audit endpoints and their authentication.

## Supported versions

| Version | Supported |
| --- | --- |
| Latest `0.MINOR.x` | ✅ Security fixes |
| Any earlier `0.MINOR.x` | ❌ Upgrade to the latest minor |

**While the project is `0.x`, only the latest minor receives security fixes.** Backporting to
branches nobody runs costs more than it protects, and saying so plainly is more useful to a
deploying government than an implied promise nobody intends to keep. A jurisdiction pinning an
older `0.x` should plan to move forward, not expect patches.

This changes at `1.0.0`, when a stated support window becomes something an adopter can build
procurement around. `1.0.0` is cut when a jurisdiction is running this in production — see
[`RELEASING.md`](RELEASING.md).

## Handling and disclosure

We follow coordinated disclosure. Once a fix is available we will publish a release and
credit the reporter unless anonymity is requested. Deployers should watch releases and
apply security updates promptly, especially any affecting credential verification or the
issuer key.

A security release is a patch bump, cut as soon as the fix exists rather than waiting for
unrelated work. Its changelog entry states **what was possible before the fix** — an entry
reading only "hardening" tells a deploying government nothing about whether to schedule the
upgrade tonight or next month.

## Deployer responsibilities

This is infrastructure you self-host. You are responsible for KMS custody of the issuer
key, the message delivery that carries the one-time-code sign-in fallback, TLS, network
controls, database security, and a data protection impact assessment for your jurisdiction.
See `README.md` caveats and
`docs/DEPLOY.md`.

## Verifying what you downloaded

Every tagged release carries a CycloneDX SBOM, a source archive, `SHA256SUMS`, and a
Sigstore signature for each.

Signing is **keyless**. There is no long-lived private key to store, rotate, or leak: the
signature is bound to the release workflow's OIDC identity, so what you verify is *"this was
produced by this repository's release workflow"* — a stronger and more checkable claim than
"signed by whoever held a secret in repository settings".

**The repository was renamed** from `Harmonizedx/open-residency` to `Harmonizedx/opnresidex`
in November 2026. A signature names the repository as it was called when the release was
built, and that does not change afterwards:

| Release | Signed as | Image |
| --- | --- | --- |
| v0.3.0 and earlier | `Harmonizedx/open-residency` | `ghcr.io/harmonizedx/open-residency` |
| After v0.3.0 | `Harmonizedx/opnresidex` | `ghcr.io/harmonizedx/opnresidex` |

Each command below names the repository its release was signed as. `gh attestation verify`
takes one name too, so pass the one from the row that matches the release; a v0.3.0 file
checked against the new name is refused.

Releases after v0.3.0 attach one Sigstore bundle per file, `<file>.sigstore.json`, holding the
signature, the certificate and the transparency-log entry. Verify with cosign 3 or later:

```bash
cosign verify-blob sbom.cyclonedx.json \
  --bundle sbom.cyclonedx.json.sigstore.json \
  --certificate-identity-regexp '^https://github.com/Harmonizedx/opnresidex/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

v0.3.0 and earlier attach a separate signature and certificate, `<file>.sig` and `<file>.pem`:

```bash
cosign verify-blob sbom.cyclonedx.json \
  --signature sbom.cyclonedx.json.sig \
  --certificate sbom.cyclonedx.json.pem \
  --certificate-identity-regexp '^https://github.com/Harmonizedx/open-residency/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Build provenance is attested separately and can be checked with
`gh attestation verify <file> --repo Harmonizedx/<name>`. A signature says *who*;
provenance says *how*. Releases after v0.3.0 also attach the provenance bundle as
`provenance.intoto.jsonl`, so it can be checked from the downloaded files alone:
`gh attestation verify <file> --bundle provenance.intoto.jsonl --repo Harmonizedx/opnresidex`.

**The container image is published and signed by digest.** Every tagged release pushes
`ghcr.io/harmonizedx/<name>:vX.Y.Z` — version tags only, never `latest` — signed with
the same keyless identity and carrying a build-provenance attestation and an SBOM attestation
in the registry. The release page names the exact digest. Verify the digest, not the tag: a
tag can be moved, a digest is the bytes.

```bash
cosign verify ghcr.io/harmonizedx/<name>@sha256:<digest> \
  --certificate-identity-regexp '^https://github.com/Harmonizedx/(open-residency|opnresidex)/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify oci://ghcr.io/harmonizedx/<name>@sha256:<digest> --repo Harmonizedx/<name>
```

The image is scanned with Grype before it is pushed, at the same gate CI applies to every
merge, so an advisory published between the merge and the tag is caught rather than shipped.

### Vulnerability scanning

Dependencies are gated with `npm audit` at moderate, and the built container image is scanned
with Grype at High. Anything waived is recorded in `.grype.yaml` with a reason and a review
date, rather than by raising the threshold until the job passes.

**Dependency overrides.** A transitive advisory with no upstream fix is resolved with an
`overrides` entry in `package.json`, never by loosening the audit threshold. Each one is
recorded here with what it pins, why, and the condition for removing it — an override nobody
can explain is one nobody dares delete.

| Override | Why | Remove when |
| --- | --- | --- |
| `deepmerge-ts: ^8.0.1` | [GHSA-ggr8-5vv4-36mx](https://github.com/advisories/GHSA-ggr8-5vv4-36mx) (high, stack exhaustion). `@prisma/config` pins `deepmerge-ts` to exactly `7.1.5`, and 7.9.1 was the latest Prisma when this landed, so there was no release to upgrade to. `npm audit fix --force` proposed `prisma@6.12.0` — a major downgrade. Reached only through the Prisma **CLI** config loader (`migrate`/`generate`/`validate`), never by the running app. | `@prisma/config` depends on `deepmerge-ts@>=8`. Check on a Prisma minor bump; drop the entry and confirm `npm audit --omit=dev` stays clean. |
| `mysql2: ^3.24.4` | [GHSA-3f6p-5ww8-9rcr](https://github.com/advisories/GHSA-3f6p-5ww8-9rcr) (high, auth-plugin downgrade to `mysql_clear_password` leaking credentials; `< 3.22.0`) and [GHSA-rgwj-5xj2-c3m3](https://github.com/advisories/GHSA-rgwj-5xj2-c3m3) (moderate, decompression-bomb DoS; `<= 3.23.0`). The Prisma **CLI** pins `mysql2@3.15.3` exactly, in every 7.x through 7.10.0; 8.x is a release candidate. `npm audit fix --force` proposed `prisma@6.19.3` — a major downgrade. `mysql2` is the MySQL driver the CLI bundles for its own dev features; this deployment is PostgreSQL through `@prisma/adapter-pg`, and nothing here opens a MySQL connection. The override is exercised by the store and SSO e2e suites, which run `prisma generate` and `migrate deploy` from the overridden tree. | `prisma` depends on `mysql2 >= 3.24`. Check on a Prisma minor bump; drop the entry and confirm `npm audit --omit=dev` stays clean. |
| `@nestjs/cli` → `minimatch: ^11.0.10` | [GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w) (low, a crafted pattern key skews the shared matcher cache; `11.0.6` to `11.0.9`). `@nestjs/cli` pins `minimatch` to exactly `11.0.9` in 12.0.14 and 12.0.15, the latest when this landed, so there was no CLI release to upgrade to; `npm audit fix --force` proposed going back to 12.0.13. Development-only: the CLI builds and serves the project and is not in the runtime image. The override is scoped to the CLI so it cannot move another package's `minimatch`. `nest build` runs from the overridden tree in CI. | `@nestjs/cli` depends on `minimatch >= 11.0.10`. Check on a CLI bump; drop the entry and confirm `npm audit` stays clean. |
