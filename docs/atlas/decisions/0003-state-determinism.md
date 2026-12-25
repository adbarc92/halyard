# 0003 State and Release-Gate Determinism Form

## Status
Accepted (shadow mode; unverified hazards awaiting owner review)

## Context
Halyard's coordinator relies on deterministic release gates (`buildGate`, `testGate`, `evaluateHealth`), a strict legal transition graph (`LEGAL_TRANSITIONS`), attempt-qualified dedup keys (`ReleaseSchema`), and manual first-launch gating before auto-release (`runAutoRelease`). A subtle relaxation (such as treating unknown health telemetry as pass, or allowing transitions out of `dead`) can promote broken builds.

## Decision
Adopt `docs/atlas/forms/state-determinism.md` covering invariants I1-I4 and register shadow gate `state-determinism.G1` (`scripts/atlas-gates/state-determinism.mjs`) in `docs/atlas/gates.json`, verified by sabotage fixture `scripts/atlas-sabotage.mjs` (`state-determinism.G1` case).

## Alternatives considered
- Keeping invariants only in README prose and broad integration tests: misses fast, targeted commit/CI checks and fails to surface invariants when editing `state-machine.ts`, `gates.ts`, or `auto-release.ts`.
- Enforcing via dependency-cruiser alone: import rules catch LLM/network imports in `gates.ts` (part of I2) but cannot falsify `LEGAL_TRANSITIONS.dead`, `evaluateHealth` fail-closed semantics, or `ReleaseSchema` invariants.

## Consequences
- `state-determinism.G1` validates state-machine purity, terminal `dead` state, fail-closed `evaluateHealth`, `ReleaseSchema` guardrails, and `runAutoRelease` first-launch / shared-flag gates.
- Sabotage fixture lives at `scripts/atlas-sabotage.mjs` (mutates `src/halyard/coordinator/state-machine.ts` to add a `dead -> live` edge in a temp copy and asserts the exact `gates.json` command exits non-zero).
