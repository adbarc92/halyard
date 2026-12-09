<!-- graph:pqc -->
# Post-quantum cryptography: inventory, threat and migration estimate

A large quantum computer breaks the public-key algorithms Halyard uses (RSA, ECDSA P-256, Ed25519, X25519) and only weakens the symmetric ones (SHA-256 and AES-256 keep about 128-bit security).
Two threats drive the order of work:

- **Harvest now, decrypt later (urgent).** Traffic recorded today can be decrypted once such a computer exists. This hits **key exchange**: every TLS connection that carries a credential or release data.
- **Forgery (not urgent until such a computer exists).** A signature key can be recovered from its public key. This hits **signatures**, but only from that day on, so the fix must be in place before then, not now.

Updated 2026-12-08. The CI guard `tests/crypto-inventory.test.ts` fails if a source file starts or stops using cryptography without this table changing.

## Inventory

<!-- crypto-inventory:start -->
| # | What | Algorithm today | Threat | Who controls it | Code |
|---|---|---|---|---|---|
| 1 | Offline Pro license signatures | Ed25519 | Forgery | Halyard (vendor key) | `src/halyard/licensing/license.ts` |
| 2 | App Store Connect API token | ES256 JWT (ECDSA P-256) | Forgery | Apple | `src/halyard/coordinator/sources/asc-client.ts` |
| 3 | Google Play service-account assertion | RS256 JWT (RSA-2048) | Forgery | Google | `src/halyard/coordinator/sources/play-client.ts` |
| 4 | Console token compare, session IDs | SHA-256, 256-bit random | None (symmetric) | Halyard | `web/src/lib/server/auth.ts` |
<!-- crypto-inventory:end -->

Not in source but in scope:

| # | What | Algorithm today | Threat | Who controls it |
|---|---|---|---|---|
| 5 | Outbound TLS from Halyard's Node process (ASC, Play, flag providers, Sentry, payments, Anthropic) | X25519 on Node 22 (OpenSSL 3.0) | Harvest now | Halyard runtime + each server |
| 6 | Deploy and toolchain CLIs (wrangler, vercel, eas, gh, flyctl, terraform, butler) | Each CLI's own TLS stack | Harvest now | Each vendor; Node-based CLIs follow the runner's Node |
| 7 | Web console inbound TLS | Whatever the operator's reverse proxy negotiates (the console binds loopback) | Harvest now | The operator |
| 8 | Code signing: macOS Developer ID notarization, Windows Authenticode | RSA / ECDSA certificates | Forgery | Apple, the certificate authority |
| 9 | fastlane match certificate repo | AES-256 with a password | None (symmetric) | Halyard operator |
| 10 | GitHub Actions secrets and transport | GitHub's | Harvest now | GitHub |

## Plan and estimate

Hours are focused engineering time. "Owner" marks a decision or key only the owner can supply.

| Step | Covers | Work | Estimate | Status |
|---|---|---|---|---|
| A. This inventory plus the CI guard | all | Doc, `tests/crypto-inventory.test.ts` | 2 h | **Done** |
| B. Run every workflow on Node 24 | 5, part of 6 | `node-version: "24"` in all workflows; CI asserts OpenSSL >= 3.5 and default TLS groups, so the client offers hybrid X25519MLKEM768 | 1 h | **Done** |
| C. Confirm each live provider negotiates the hybrid group | 5 | Add the negotiated group to the live smoke output ([SMOKE](SMOKE.md)); run with real credentials | 2 h + live run (owner) | Open |
| D. Document the console's proxy requirement | 7 | Recommend a proxy that negotiates X25519MLKEM768 (OpenSSL 3.5+ nginx/HAProxy, Caddy on Go 1.24+) in [LAUNCH-READINESS](LAUNCH-READINESS.md) | 0.5 h | Open |
| E. Raise `engines.node` to `>=24` | 5 for embedders | Breaking for library users on Node 20/22; Node 22 support ends April 2027 | 1 h + owner decision | Open (owner) |
| F. Hybrid license signatures | 1 | `v2.` token: Ed25519 **and** ML-DSA-65 over the same payload, both must verify; ML-DSA via Node 24.6+ or `@noble/post-quantum` while Node 20/22 are supported; new key ceremony; issuer script; tests; [LICENSING](LICENSING.md); a sunset date for Ed25519-only (`v1`) tokens, which matters because perpetual licenses never expire. Token grows to about 4.5 KB (ML-DSA-65 signature is 3,309 bytes), still fine as an env var | 1.5–2 days + owner key ceremony | Open (owner merges: security-sensitive) |
| G. Audit deploy CLI versions | 6 | Record which CLIs offer hybrid TLS at the versions CI installs (Go-based ones do from Go 1.24) | 1 h | Open |
| H. Vendor watch | 2, 3, 8, 10 | No change possible until Apple, Google, the CA and GitHub offer post-quantum options; recheck yearly | 0 | Watching |

Totals: about 3 h done (A, B); about 3 days of Halyard-owned work left (C–G), gated on three owner decisions (live run, Node floor, license key ceremony); the rest is gated on vendors.

Divided by 30, the remaining work is about 2.5 hours. What stands in the way: the license key ceremony and the live-credential run are real constraints (owner time); the assumption that licenses need no change until a quantum computer exists is the one to drop, because perpetual tokens issued today outlive it; the check that should come first is step C's negotiated-group output, so step B's effect is measured, not assumed.
