<!-- graph:state -->
# State

What survives between sessions. Read at the start of a session, append at the end.

## Current

- Spine runs offline and green: per [TEST-PLAN](TEST-PLAN.md) and [CODEBASE-DIGEST](CODEBASE-DIGEST.md). Live providers are exercised only in CI/production: [README](../README.md) Status.
- 2026-12-04 merges: unknown CLI flags exit 2 before any work (#17), work-item ids carried through release and launch (#18), the `apps_dir` config key and `reconcile --app-config` (#19), and a full-lap smoke of the work-item path in CI (#20).
- 2026-12-05 to 2026-12-13 merges:
  - Work graph added and reconciled (#21, #22): [work-graph](work-graph.md).
  - PR #24 (`8596e23`): opt-in auto-release after first launch (staged rollout, health gates, rollback) and explicit publish arm switch `HALYARD_PUBLISH_ARMED=1` (`P-live-arm` done).
  - PR #25 (`7e219c4`): post-quantum crypto inventory, CI guard, and Node 24 hybrid TLS ([PQC](PQC.md)).
  - PR #27 (`e208323`): `commit-state.sh` untracked subfolder fix (`P-state-commit` done), status-row contract and hash pin (#9, `I9` done), and PQC steps D/G.
- 2026-12-14 merges (`origin/main` @ `43e6d93`):
  - PR #28 (`27daacb`): `npm run web:test` added to `.github/workflows/ci.yml` (`TPCI` done).
  - PR #26 (`0e3cede`): `netlify` web deploy provider + preflight `NETLIFY_AUTH_TOKEN` check + `release.yml` secret pass-through.
  - PR #30 (`addb354`): web console honors `apps_dir`, `reconcile`/`autorelease --app-config` missing-value guard (`R19` done).
  - PR #31 (`43e6d93`): PQC Step C negotiated TLS key-exchange group probe (`npm run smoke:tls`, `tls` field in `smoke:flags`).
- Offline gates and dry runs (`TPR2`, 2026-12-14, off `43e6d93` + Netlify/R19 hardening): exit 0 for `npm run build`, `npm run typecheck`, `npm run lint`, `npm run test:coverage` (103/104 files passed, 1 skipped; 645 passed, 5 skipped; 87.3% statements), `npm run web:test` (13/13 files, 95 passed), `npm run verify:launch` (12/12), `npm run smoke:bin`, `npm run smoke:lap`, and `npm run demo`.
- Work graph reconciled on 2026-12-14 (`built_from: 43e6d93`): `TPCI`, `R19`, and `TPR2` marked `done`; `I11` (`#32`) `doing`; owner queue is `G-live29`, `LRAPP`, `G-pub`, and `TPAUTH`.

## Decisions

- The human flag flip, not store approval, is the launch; no model decides ship, promote, flip or post: [README](../README.md) Status.
- Windows Authenticode is built but ships disabled: [README](../README.md) Status.
- 2026-12-05: issue #11's AudiencePublisher may be built now, gated by the merge rule; the real ingest token and the owned-channel publish secrets (`BLOG_PUBLISH_URL`, `EMAIL_SEND_URL`) stay the owner's: [decision 0001](decisions/0001-audience-publisher-build-may-start.md). Node `G11` is done; `G-pub` stays an owner gate.
- 2026-12-05: first launch runs operations from a private directory, not this repository; owned channels auto-publish only behind `HALYARD_PUBLISH_ARMED=1` (`P-live-arm`, merged in #24); the flag flips once per-launch go/no-go passes: [decision 0002](decisions/0002-first-launch-private-ops-armed-publishing.md).
- 2026-12-05, proposed-applied: build #9 now (done in #27); console honours `apps_dir`; rehearse rollback on file flag client first; keep dead-record limit: [decision 0003](decisions/0003-delegated-rulings-applied-2026-12-05.md).
- 2026-12-06: after each app's first manual launch, later releases may auto-promote behind `release_policy.auto_promote: true` + first-launch record (merged in #24): [decision 0004](decisions/0004-auto-release-after-first-launch.md).

## Dead ends

- Nothing recorded yet.

## Open

- Open PRs: PR #32 (`I11` `AudiencePublisher`, `MERGEABLE`), PR #33 (`steam` desktop deploy provider, `MERGEABLE`, edits `.github/workflows/release.yml`).
- Owner queue: `G-live29` (reconcile cron `HALYARD_LIVE_PUBLISH` / `HALYARD_LIVE_FLAGS` opt-in), `LRAPP` (first launch selection), `G-pub` (owned-channel publish secrets), `TPAUTH` (Rung 1b manual web-auth checks).
- Post-quantum migration: inventory, Node 24 hybrid TLS, Step C probe code, and steps D/G (including `netlify-cli`) done; remaining owner steps tracked in [PQC](PQC.md).
- Rung 3 live smokes (`TPR3`): [TEST-PLAN](TEST-PLAN.md).
