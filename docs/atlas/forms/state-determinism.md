---
form: state-determinism
owner: alex
status: active
globs: ["src/halyard/coordinator/state-machine.ts", "src/halyard/coordinator/gates.ts", "src/halyard/coordinator/record-store.ts", "src/halyard/coordinator/auto-release.ts", "src/halyard/coordinator/first-launch.ts", "src/halyard/contracts/release.schema.ts"]
level: E1
last-drill: never
---

## Purpose
Enforces release-gate and state-transition determinism (invariants #1, #2, and #3): legal edges only, attempt-qualified dedup keys, pure boolean release/health gates that fail closed on missing data, and manual first-launch prerequisite before auto-release.

## Interface
See map modules `coordinator` and `contracts`.
Entry points: `applyTransition`, `buildGate`, `testGate`, `evaluateHealth`, `runAutoRelease`, `ReleaseSchema`.

## Invariants
I1: `LEGAL_TRANSITIONS.dead` is empty (terminal) and `applyTransition` rejects duplicate current-state writes and illegal edges without mutating the release.
I2: `buildGate`, `testGate`, and `evaluateHealth` are pure deterministic functions with no network or LLM imports, and `evaluateHealth` returns `"unknown"` (hold) whenever `reading === null` or `reading.sessions < health.min_sessions`.
I3: `ReleaseSchema` rejects `live` or `rolled_back` records with `flag === null`, records whose `state` disagrees with the last transition, and records with non-canonical attempt-qualified `dedup_key` values.
I4: `runAutoRelease` skips any release whose app lacks `release_policy.auto_promote`, lacks a `state/first-launch/<app>.json` record, or shares a non-dead flag with another release.

## Hidden decisions
- Re-entry along `rolled_back -> live` uses attempt-qualified dedup keys (`<release_id>:live#2`) so re-flipping remains idempotent while the per-launch publicity ledger suppresses duplicate announcements.
- A failed health gate from `staged` transitions to terminal `dead` (not `rolled_back`) so a failed partial rollout cannot be taken live by a later flag flip. <!-- UNVERIFIED -->

## Hazards
- Adding outgoing edges from `dead` or removing `isTerminal(release.state)` in `runRelease` allows a retried CI job to deploy a build whose record is permanently `dead`.
- Returning `"pass"` on `null` or low-session health readings in `evaluateHealth` auto-promotes broken builds during monitoring outages. <!-- UNVERIFIED -->

## Gates
| ID | Guards | Mode |
|----|--------|------|
| state-determinism.G1 | I1, I2, I3, I4 | shadow |

## Unenforced
None.

## Decisions
- [0003-state-determinism](../decisions/0003-state-determinism.md)
