---
form: crypto-pqc
owner: alex
status: active
globs: ["src/halyard/licensing/license.ts", "src/halyard/tls-probe.ts", "src/halyard/coordinator/sources/asc-client.ts", "src/halyard/coordinator/sources/play-client.ts", "scripts/contract-hash.ts", "web/src/lib/server/auth.ts"]
level: E1
last-drill: never
---

## Purpose
Keeps the post-quantum cryptography inventory (`docs/PQC.md`) exact against shipped source files, enforces fail-closed offline Ed25519 license verification, and preserves Node 24 hybrid `X25519MLKEM768` TLS runtime assertions in CI workflows.

## Interface
See map module `licensing` and `docs/PQC.md`.
Entry points: `verifyLicense`, `loadEntitlement`, `probeTlsEndpoint`.

## Invariants
I1: The set of files importing `node:crypto`, `crypto.subtle`, or third-party crypto libraries under `src/`, `scripts/`, and `web/src/` equals the file table inside `docs/PQC.md` crypto-inventory markers.
I2: `verifyLicense` returns `null` for any malformed, wrong-key, forged, or expired token, and `loadEntitlement` fails closed to `FREE` unless `HALYARD_SELF_HOST` is an explicit affirmative.
I3: Every workflow under `.github/workflows/` that sets up Node pins `node-version: "24"`, and `.github/workflows/ci.yml` asserts OpenSSL `>= 3.5` with `tls.DEFAULT_ECDH_CURVE === "auto"`.

## Hidden decisions
- Offline Ed25519 license verification ships only the public key so air-gapped Pro verification needs no licensing server; hybrid ML-DSA-65 (`v2.`) waits on the owner key ceremony (`docs/PQC.md` Step F).
- `HALYARD_SELF_HOST` is checked only after `verifyLicense` fails and logs a `console.warn` on first resolution so a forged license key never silently verifies as valid. <!-- UNVERIFIED -->

## Hazards
- Importing `node:crypto` in a new file without updating `docs/PQC.md` silently introduces an untracked quantum-vulnerable primitive.
- Downgrading workflow `node-version` below 24 drops OpenSSL below 3.5 and silently falls back from hybrid `X25519MLKEM768` to classical X25519 TLS. <!-- UNVERIFIED -->

## Gates
| ID | Guards | Mode |
|----|--------|------|
| crypto-pqc.G1 | I1, I3 | shadow |
| crypto-pqc.G2 | I2 | shadow |

## Unenforced
None.

## Decisions
- [0002-crypto-pqc](../decisions/0002-crypto-pqc.md)
