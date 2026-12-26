# 0002 Crypto and PQC Inventory Form

## Status
Accepted (shadow mode; unverified hazards awaiting owner review)

## Context
Halyard maintains a strict post-quantum cryptography migration inventory (`docs/PQC.md`), Node 24 hybrid `X25519MLKEM768` TLS workflow pinning, and offline Ed25519 Pro license verification (`src/halyard/licensing/license.ts`). Drift in crypto imports, workflow Node versions, or fail-closed license verification is easy to miss in code review.

## Decision
Adopt `docs/atlas/forms/crypto-pqc.md` covering invariants I1-I3 and register shadow gates `crypto-pqc.G1` (`scripts/atlas-gates/crypto-pqc.mjs`) and `crypto-pqc.G2` (`scripts/atlas-gates/licensing-fail-closed.mjs`) in `docs/atlas/gates.json`, verified by sabotage fixtures in `scripts/atlas-sabotage.mjs`.

## Alternatives considered
- Relying only on `tests/crypto-inventory.test.ts`: covers I1 inside Vitest, but does not guard workflow Node 24 / OpenSSL 3.5 assertions (I3) or run as a fast zero-dependency Atlas gate at commit and session-stop hooks.
- Putting all PQC migration steps into prose: rejected because Atlas Forms encode falsifiable invariants and leave migration scheduling to `docs/PQC.md`.

## Consequences
- Adding or removing crypto imports without updating `docs/PQC.md`, downgrading workflow Node below 24, or relaxing fail-closed license verification trips the corresponding shadow gate.
- Sabotage fixtures live at `scripts/atlas-sabotage.mjs` (`crypto-pqc.G1` injects an undocumented `node:crypto` import; `crypto-pqc.G2` weakens `verifyLicense` fail-closed handling in a temp copy).
