# Releases after an app's first launch go out automatically, behind health gates

## Current state
Status: decided 2026-12-06; built on branch `feat/m-release`, waiting for the owner's merge. Off by default: nothing is switched on by this record or by that branch.
**Decision:** the owner launches each app the first time by hand. After that, an app's later releases may go out without him: store submission, dark ship, a staged rollout with health gates, and automatic rollback when a gate fails, with a notification to the owner on each step. Price changes, deleting user data and new apps stay the owner's.

In this repository that means: a per-app first-launch record that must exist before anything is promoted; `release_policy.auto_promote` in the app config, default off; a `staged` release state; `halyard autorelease`; and an `auto_release` notice per step through the approval notifier. The health gates are thresholds, not a model's judgment (invariant #4).

**Open questions:**
- Which health signals gate a staged rollout for a desktop app sold by direct download, where no store offers a staged rollout (raised 2026-12-06 in the owner's portfolio ruling).
- What schedules `halyard autorelease` where operations run (decision 0002 puts operations in a private directory), and when the owner switches it on (raised 2026-12-06 by the building agent).
- The live store drivers (Play staged rollout, App Store phased release, a download split) and a live health source (Sentry or store vitals) are not built; the offline defaults hold every rollout without health data (raised 2026-12-06 by the building agent).

## History

### 2026-12-06 — options: how far releases may go without the owner
- Who: an agent session proposed, in the owner's portfolio planning (recorded outside this repository).
- What: "Releases" was one of eight questions. Options offered: "Auto after 1st launch (Recommended)"; "Auto up to dark ship" (the flag flip stays the owner's); "Keep every release mine".
- Evidence: the question as put in that session; the full record is in the owner's private planning repository.

### 2026-12-06 — decided: auto after the first launch
- Who: Alex Barclay (owner) decided.
- What: he picked the recommended option. The ruling takes effect only once its mechanism exists (health gates, rollback, notification, the first-launch flag); until then the earlier rule holds: the human flag flip is the launch, and every release waits for it.
- Evidence: the owner's selection, quoted: "Auto after 1st launch (Recommended)".

### 2026-12-06 — implemented (pending merge): the mechanism, off by default
- Who: agent (lane M-RELEASE) implemented; the owner merges, because it changes release policy and publishing.
- What: `src/halyard/coordinator/first-launch.ts` (the record; refused for a release that was never live or was taken live by the policy; never overwritten), `src/halyard/coordinator/auto-release.ts` (policy pass, health gate, rollback, notices), the `staged` state (`contracts/state.ts`, `coordinator/state-machine.ts`), `release_policy` in `config/app-config.schema.ts`, CLI `first-launch record` and `autorelease`. Offline tests in `tests/auto-release.test.ts`: a fixture app's second release walks to `live` unattended; a failing gate rolls it back from `staged` (to `dead`) and from `live` (to `rolled_back`); a launch flag shared with another release is left to the human flip; with no first-launch record, or the policy off, nothing moves. No workflow runs `autorelease`.
- Evidence: branch `feat/m-release`; `tests/auto-release.test.ts`.
