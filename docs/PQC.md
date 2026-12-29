<!-- graph:pqc -->
# Post-quantum cryptography: inventory, threat and migration estimate

A large quantum computer breaks the public-key algorithms Halyard uses (RSA, ECDSA P-256, Ed25519, X25519) and only weakens the symmetric ones (SHA-256 and AES-256 keep about 128-bit security).
Two threats drive the order of work:

- **Harvest now, decrypt later (urgent).** Traffic recorded today can be decrypted once such a computer exists. This hits **key exchange**: every TLS connection that carries a credential or release data.
- **Forgery (not urgent until such a computer exists).** A signature key can be recovered from its public key. This hits **signatures**, but only from that day on, so the fix must be in place before then, not now.

Updated 2026-12-13. The CI guard `tests/crypto-inventory.test.ts` fails if a source file starts or stops using cryptography without this table changing.

## Inventory

<!-- crypto-inventory:start -->
| # | What | Algorithm today | Threat | Who controls it | Code |
|---|---|---|---|---|---|
| 1 | Offline Pro license signatures | Ed25519 | Forgery | Halyard (vendor key) | `src/halyard/licensing/license.ts` |
| 2 | App Store Connect API token | ES256 JWT (ECDSA P-256) | Forgery | Apple | `src/halyard/coordinator/sources/asc-client.ts` |
| 3 | Google Play service-account assertion | RS256 JWT (RSA-2048) | Forgery | Google | `src/halyard/coordinator/sources/play-client.ts` |
| 4 | Console token compare, session IDs | SHA-256, 256-bit random | None (symmetric) | Halyard | `web/src/lib/server/auth.ts` |
| 5 | Status contract fingerprint | SHA-256 | None (symmetric) | Halyard | `scripts/contract-hash.ts` |
| 6 | Outbound review spool card digest & file slug | SHA-256 | None (symmetric) | Halyard | `src/halyard/publicity/audience.ts` |
<!-- crypto-inventory:end -->

Not in source but in scope:

| # | What | Algorithm today | Threat | Who controls it |
|---|---|---|---|---|
| 6 | Outbound TLS from Halyard's Node process (ASC, Play, flag providers, Sentry, payments, Anthropic) | Hybrid `X25519MLKEM768` on Node 24 in CI (OpenSSL 3.5+); classical X25519 on Node 20/22 | Harvest now | Halyard runtime + each server |
| 7 | Deploy and toolchain CLIs (`wrangler`, `vercel`, `netlify-cli`, `eas`, `gh`, `flyctl`, `terraform`, `butler`, `fastlane`, `notarytool`) | Each CLI's own TLS stack (see [Deploy CLI TLS audit](#deploy-cli-tls-audit-step-g)) | Harvest now | Each vendor; Node-based CLIs follow the runner's Node 24 |
| 8 | Web console inbound TLS | Whatever the operator's reverse proxy negotiates (the console binds loopback); `X25519MLKEM768` proxy documented in [LAUNCH-READINESS](LAUNCH-READINESS.md) | Harvest now | The operator |
| 9 | Code signing: macOS Developer ID notarization, Windows Authenticode | RSA / ECDSA certificates | Forgery | Apple, the certificate authority |
| 10 | fastlane match certificate repo | AES-256 with a password | None (symmetric) | Halyard operator |
| 11 | GitHub Actions secrets and transport | GitHub's | Harvest now | GitHub |

## Plan and estimate

Hours are focused engineering time. "Owner" marks a decision or key only the owner can supply.

| Step | Covers | Work | Estimate | Status |
|---|---|---|---|---|
| A. This inventory plus the CI guard | all | Doc, `tests/crypto-inventory.test.ts` | 2 h | **Done** |
| B. Run every workflow on Node 24 | 6, part of 7 | `node-version: "24"` in all workflows; CI asserts OpenSSL >= 3.5 and default TLS groups, so the client offers hybrid X25519MLKEM768 | 1 h | **Done** |
| C. Confirm each live provider negotiates the hybrid group | 6 | Add the negotiated group to the live smoke output ([SMOKE](SMOKE.md)); run with real credentials | 2 h + live run (owner) | Code done (`npm run smoke:tls`, `tls` field in `smoke:flags`); live run open (owner) |
| D. Document the console's proxy requirement | 8 | Recommend a proxy that negotiates X25519MLKEM768 (OpenSSL 3.5+ nginx/HAProxy, Caddy on Go 1.24+) in [LAUNCH-READINESS](LAUNCH-READINESS.md) | 0.5 h | **Done** |
| E. Raise `engines.node` to `>=24` | 6 for embedders | Breaking for library users on Node 20/22; Node 22 support ends April 2027 | 1 h + owner decision | Open (owner) |
| F. Hybrid license signatures | 1 | `v2.` token: Ed25519 **and** ML-DSA-65 over the same payload, both must verify; ML-DSA via Node 24.6+ or `@noble/post-quantum` while Node 20/22 are supported; new key ceremony; issuer script; tests; [LICENSING](LICENSING.md); a sunset date for Ed25519-only (`v1`) tokens, which matters because perpetual licenses never expire. Token grows to about 4.5 KB (ML-DSA-65 signature is 3,309 bytes), still fine as an env var | 1.5–2 days + owner key ceremony | Open (owner merges: security-sensitive) |
| G. Audit deploy CLI versions | 7 | Record which CLIs offer hybrid TLS at the versions CI installs (Go-based ones do from Go 1.24) | 1 h | **Done** |
| H. Vendor watch | 2, 3, 9, 11 | No change possible until Apple, Google, the CA and GitHub offer post-quantum options; recheck yearly | 0 | Watching |

## Deploy CLI TLS audit (Step G)

Checked against `.github/workflows/release.yml` (which pins `node-version: "24"`, `ruby-version: "3.3"` with `Gemfile` `gem "fastlane"`, and `java-version: "17"`) and `src/halyard/surfaces/` on 2026-12-13.

| CLI | Halyard target / toolchain | Installed by `release.yml` today? | TLS stack | Hybrid `X25519MLKEM768` status & check |
|---|---|---|---|---|
| `wrangler` | `cloudflare_pages` | Fetched on demand via `npx --yes wrangler` | Runner's Node (`node-version: "24"`, OpenSSL 3.5+) | **Offers hybrid TLS** in CI via Node 24 (`tls.DEFAULT_ECDH_CURVE === "auto"`). |
| `vercel` | `vercel` | Not installed by `release.yml` (operator installs) | Runner's Node | **Offers hybrid TLS** when run under Node 24+ (OpenSSL 3.5+). |
| `netlify-cli` | `netlify` | Fetched on demand via `npx --yes netlify-cli` | Runner's Node (`node-version: "24"`, OpenSSL 3.5+) | **Offers hybrid TLS** in CI via Node 24 (`tls.DEFAULT_ECDH_CURVE === "auto"`). |
| `eas` (`eas-cli`) | `eas` (mobile) | Not installed by `release.yml` (operator installs) | Runner's Node | **Offers hybrid TLS** when run under Node 24+ (OpenSSL 3.5+). |
| `gh` | `github_pages`, `github_releases` | Pre-installed on GitHub-hosted runners | Go `crypto/tls` | **Offers hybrid TLS** when built with Go 1.24+ (enabled by default in Go 1.24). Verify on a runner with `gh --version` and `go version -m "$(command -v gh)" \| grep '^go'`. |
| `flyctl` | `fly` | Not installed by `release.yml` (operator installs) | Go `crypto/tls` | **Offers hybrid TLS** on builds compiled with Go 1.24+ (verify with `flyctl version` / `go version -m`). |
| `terraform` | `aws` | Not installed by `release.yml` (operator installs) | Go `crypto/tls` | **Offers hybrid TLS** from Terraform 1.12+ (Go 1.24+); older releases (Go <= 1.23) use classical X25519 unless `GODEBUG=tlskyber=1`. |
| `butler` | `itch` | Not installed by `release.yml` (operator installs) | Go `crypto/tls` | **Likely classical only** on standard itch.io releases built with Go < 1.24; verify with `go version -m "$(command -v butler)"` before relying on it for hybrid TLS. |
| `steamcmd` | `steam` | Not installed by `release.yml` (operator installs) | Valve proprietary binary: Steam CM protocol + bundled OpenSSL | **Vendor-controlled** (Valve); the TLS/key-exchange stack is not configurable from Halyard. Tracked under Step H (vendor watch). |
| `fastlane` | `match` (iOS/Android) | Installed via `ruby/setup-ruby@v1` (`ruby-version: "3.3"`) | Ruby OpenSSL binding -> runner system/bundled OpenSSL | **Classical only on Ubuntu 24.04** (`ubuntu-latest` ships OpenSSL 3.0); check `ruby -ropenssl -e 'puts OpenSSL::OPENSSL_LIBRARY_VERSION'` on `macos-14` (`>= 3.5` needed for hybrid). |
| `xcrun notarytool` | `desktop` macOS signing | Pre-installed on `macos-14` (Xcode) | Apple `URLSession` / BoringSSL-Darwin | **Vendor-controlled** (Apple); tracked under Step H (vendor watch). |

Totals: about 4.5 h done (A, B, D, G); about 2.5 days of Halyard-owned work left (C, E, F), gated on three owner decisions (live run, Node floor, license key ceremony); the rest is gated on vendors.

Divided by 30, the remaining work is about 2 hours. What stands in the way: the license key ceremony and the live-credential run are real constraints (owner time); the assumption that licenses need no change until a quantum computer exists is the one to drop, because perpetual tokens issued today outlive it; the check that should come first is step C's negotiated-group output, so step B's effect is measured, not assumed.
