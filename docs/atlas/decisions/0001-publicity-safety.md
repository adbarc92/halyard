# 0001 Publicity Safety Form

## Status
Accepted (shadow mode; unverified hazards awaiting owner review)

## Context
Halyard's highest-blast-radius runtime seam is outward publishing and credential isolation: `makePublisher`, `channelAction`, `fanOutAnnouncement`, `AudiencePublisher`, `SecretRefSchema`, and the offline `smoke:lap` guard. A regression in `HALYARD_PUBLISH_ARMED` or third-party staging can silently publish from scheduled cron runs or leak bearer tokens into CI logs.

## Decision
Adopt `docs/atlas/forms/publicity-safety.md` covering invariants I1-I4 and register shadow gate `publicity-safety.G1` in `docs/atlas/gates.json`, backed by `scripts/atlas-gates/publicity-safety.mjs` and verified by sabotage fixture `scripts/atlas-sabotage.mjs` (`publicity-safety.G1` case).

## Alternatives considered
- Relying solely on unit tests without an Atlas Form or shadow gate: tests verify behavior when run, but do not inject seam invariants on file read or enforce cross-file arming/offline contracts at commit/CI boundaries.
- Starting `publicity-safety.G1` in `block` mode immediately: rejected because Atlas v2 requires new gates to start in `shadow` mode until ledger evidence supports owner promotion.

## Consequences
- Every read of covered publicity/secret files injects the Form invariants via Atlas hooks.
- Sabotage fixture lives at `scripts/atlas-sabotage.mjs` (mutates `src/halyard/publicity/select.ts` in a temp copy and asserts the exact `gates.json` command exits non-zero).
- Owner promotion to `block` mode follows `references/enforcement.md` once shadow runs accumulate.
