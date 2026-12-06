# First launch: operations run privately, owned-channel publishing needs an explicit arm switch, the flag flips after go/no-go

## Current state
Status: decided 2026-12-05. Item 2 (the arm switch) built on branch `feat/m-release`, waiting for the owner's merge; items 1 and 3 not yet implemented. Every outward step stays ready for the owner's go.
**Decision:** for the first launch:
1. Operations (app configs, `state/`, secrets) run from a private operations directory, not from this public repository. The workflows here stay as the reference; nothing of a real launch is committed here.
2. No owned channel auto-publishes until an explicit arm switch is on: `HALYARD_PUBLISH_ARMED=1`. Neither a resolvable endpoint secret (`BLOG_PUBLISH_URL`, `EMAIL_SEND_URL`) nor `HALYARD_LIVE_PUBLISH` arms `HttpPublisher` by itself. Nothing in this repository sets the switch, so once merged the reconcile cron cannot publish to an owned channel.
3. The production flag is flipped once the per-launch go/no-go passes (graph gate TPG4).

Approving these is not doing them. Adding the publish secrets, arming publishing, and flipping the flag each wait for the owner's go.
**Open questions:**
- Which app, surface and integrations launch first (graph node LRAPP; raised 2026-12-04).

## History
### 2026-12-04 — raised: where operations run, what arms publishing, and the go-ahead to flip
- Who: agent (work-graph build) raised the questions on nodes LRAPP, G-pub and TPG4.
- What: the workflows discover `apps/` in this checkout and commit `state/` to this public repository (LRAPP). Once the owned-channel endpoint secrets resolve, the 20-minute reconcile cron auto-publishes on the next live transition, with or without `HALYARD_LIVE_PUBLISH`, and nothing is armed today (G-pub). The first real flip is user-visible and hard to undo (TPG4).
- Evidence: `.github/workflows/reconcile.yml`; `src/halyard/publicity/select.ts:36-42`; `docs/work-graph.json` nodes LRAPP, G-pub, TPG4, TPR4 (undo: hard).

### 2026-12-05 — options: one question with three options
- Who: agent proposed.
- What: "Halyard first launch: run operations from a private ops directory, not this public repo; require an explicit arm switch before any owned channel auto-publishes; flip the production flag once the per-launch go/no-go passes?" Options offered: "Accept all three" (as listed; recommended); "Use the public repo" (state and apps stay public); "Hold all publishing" (no arming yet).
- Evidence: the owner's rulings sheet, 2026-12-05 (not in this repository).

### 2026-12-05 — decided: accept all three, under a blanket instruction
- Who: Alex Barclay (owner) gave a blanket instruction; the orchestrating agent session read it as covering this question.
- What: after a summary listing the remaining questions, each with a recommended option, the owner wrote: "Go with your recommendations. I'm stepping away for the evening. Work to completion". The session read this as taking the recommended option, "Accept all three", for this question. The quote is the owner's; that it covers this specific question is the session's reading. The owner did not see this question on its own in that session; it was on the rulings sheet. Recorded only: no secret was added, no publishing armed, no flag flipped.
- Evidence: the owner's quote above. `docs/work-graph.json` nodes LRAPP, G-pub, P-live-arm and TPG4, updated the same day.

### 2026-12-06 — implemented (pending merge): the arm switch
- Who: agent (lane M-RELEASE) implemented, as part of the auto-release work (decision 0004); the owner merges.
- What: `makePublisher` returns `HttpPublisher` only when `HALYARD_PUBLISH_ARMED` is exactly `1` and either `HALYARD_LIVE_PUBLISH` is set or an owned channel's endpoint secret resolves; otherwise `FilePublisher`, with a stderr line saying publishing is not armed. The reconcile workflow is not changed: `HALYARD_LIVE_PUBLISH` stays hard-coded there, and without the arm switch it no longer arms anything. Wiring the switch to a repository variable is the owner's step (graph node P-live-flag, gate G-live29). The switch is an environment variable, like the other `HALYARD_LIVE_*` toggles; that choice is the agent's, proposed.
- Evidence: `src/halyard/publicity/select.ts`; `tests/publicity-select.test.ts` (arm switch cases); `tests/auto-release.test.ts` (an auto-released launch with secrets resolvable and `HALYARD_LIVE_PUBLISH` set makes no outbound call).
