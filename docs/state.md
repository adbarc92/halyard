<!-- graph:state -->
# State

What survives between sessions. Read at the start of a session, append at the end.

## Current

- Spine runs offline and green: per [TEST-PLAN](TEST-PLAN.md) and [CODEBASE-DIGEST](CODEBASE-DIGEST.md). Live providers are exercised only in CI/production: [README](../README.md) Status.
- 2026-12-04 merges: unknown CLI flags exit 2 before any work (#17), work-item ids carried through release and launch (#18), the `apps_dir` config key and `reconcile --app-config` (#19), and a full-lap smoke of the work-item path in CI (#20).
- 2026-12-05 to 2026-12-13 merges:
  - Work graph added and reconciled (#21, #22, #29): [work-graph](work-graph.md).
  - PR #24 (`8596e23`): opt-in auto-release after first launch (staged rollout, health gates, rollback) and explicit publish arm switch `HALYARD_PUBLISH_ARMED=1` (`P-live-arm` done).
  - PR #25 (`7e219c4`): post-quantum crypto inventory, CI guard, and Node 24 hybrid TLS ([PQC](PQC.md)).
  - PR #27 (`e208323`): `commit-state.sh` untracked subfolder fix (`P-state-commit` done), status-row contract and hash pin (#9, `I9` done), and PQC steps D/G.
- 2026-12-14 merges (`origin/main` @ `d3ceb64`):
  - PR #28 (`27daacb`): `npm run web:test` added to `.github/workflows/ci.yml` (`TPCI` done).
  - PR #26 (`0e3cede`): `netlify` web deploy provider + preflight `NETLIFY_AUTH_TOKEN` check + `release.yml` secret pass-through.
  - PR #30 (`addb354`): web console honors `apps_dir`, `reconcile`/`autorelease --app-config` missing-value guard (`R19` done).
  - PR #31 (`43e6d93`): PQC Step C negotiated TLS key-exchange group probe (`npm run smoke:tls`, `tls` field in `smoke:flags`).
  - PR #33 (`aeb3f2c`): `steam` desktop deploy provider (SteamPipe / `steamcmd`, sanitized VDF with `.git`/`.env` exclusion, dark-release `default`-branch rejection, `STEAM_USERNAME` + `STEAM_CONFIG_VDF` preflight & `release.yml`, demo, docs).
  - PR #35 (`d3ceb64`): Netlify provider env/URL hardening, fail-closed `apps_dir` resolution parity, universal CLI value-flag validation, and `netlify-cli` PQC Step G entry.
- **Offline gates, live web-auth checks, and rollback rehearsal verified (2026-12-14):**
  - `TPR2` (exit 0 across every check on `aeb3f2c` and `d3ceb64`): `npm run build`, `npm run typecheck`, `npm run lint`, `npm run test:coverage` (**104 files, 636 passed** on `aeb3f2c` / **645 passed** on `d3ceb64` hardening; 87.3–87.5% statements), `npm run web:test` (94–95 passed), `npm run verify:launch` (12/12), `npm run smoke:bin`, `npm run smoke:lap`, and `npm run demo` (including netlify + steam).
  - `TPAUTH` (all 7 live checks green against built `web/server.js` @ `aeb3f2c`): (1) no-token loopback `200`, (2) no-token `HOST=0.0.0.0` exits `1` with warning, (3) no-token `x-forwarded-for` returns `403`, (4) token browser `/login` -> `hal_session` cookie (non-`Secure` on http loopback, no raw token) -> `/` `200` -> `/logout` invalidates session, (5) Bearer `/api/reconcile` `200` / missing or wrong `401`, (6) CSRF login OK and cross-site form POST rejected `403`, (7) `HALYARD_BASE_PATH=/halyard` serves `/halyard/` & `/halyard/queue` `200` and `/` `404`.
  - `TPRB` (offline half): real CLI walk against `FlagFileClient` @ `aeb3f2c` verified `live` -> flip OFF -> `rolled_back` -> flip ON -> `live#2` (`rel_reh_web_1.0.0:live#2`) with 1 published record and `0` fan-outs on re-flip.
- Work graph reconciled on 2026-12-14 (`built_from: d3ceb64`, `workgraph check` green, 0 conflicts): `TPCI`, `R19`, `TPR2`, and `TPAUTH` marked `done`; `I11` (#32) and `P-live-flag` (#34) `doing`; 0 agent-ready tasks remaining.

## Decisions

- The human flag flip, not store approval, is the launch; no model decides ship, promote, flip or post: [README](../README.md) Status.
- Windows Authenticode is built but ships disabled: [README](../README.md) Status.
- 2026-12-05: issue #11's AudiencePublisher may be built now, gated by the merge rule; the real ingest token and the owned-channel publish secrets (`BLOG_PUBLISH_URL`, `EMAIL_SEND_URL`) stay the owner's: [decision 0001](decisions/0001-audience-publisher-build-may-start.md). Node `G11` is done; `G-pub` stays an owner gate.
- 2026-12-05: first launch runs operations from a private directory, not this repository; owned channels auto-publish only behind `HALYARD_PUBLISH_ARMED=1` (`P-live-arm`, merged in #24); the flag flips once per-launch go/no-go passes: [decision 0002](decisions/0002-first-launch-private-ops-armed-publishing.md).
- 2026-12-05, proposed-applied: build #9 now (done in #27); console honours `apps_dir` (done in #30); rehearse rollback on file flag client first (done 2026-12-14); keep dead-record limit: [decision 0003](decisions/0003-delegated-rulings-applied-2026-12-05.md).
- 2026-12-06: after each app's first manual launch, later releases may auto-promote behind `release_policy.auto_promote: true` + first-launch record (merged in #24): [decision 0004](decisions/0004-auto-release-after-first-launch.md).

## Dead ends

- Nothing recorded yet.

## Open

- Owner-gated PR merges (CI-green): PR #32 (`I11` `AudiencePublisher`, waits on owner merge per Decision 0001) and PR #34 (`P-live-flag` / `G-live29` `reconcile.yml` opt-in vars).
- Owner go-live queue: `LRAPP` (first launch app/surface/integrations), `LRHOOK` (`HALYARD_APPROVAL_WEBHOOK` phone test), `G-pub` + `LRWIRE` (private ops secrets & app config), `TPR3` (Rung 3 live smokes + live `halyard preflight`), `TPRB` live repeat, `LRSHIP`, `TPG4`, `TPR4`.
- Post-quantum migration: A, B, C (code half), D, and G (including `netlify-cli` and `steamcmd`) done; remaining owner steps (C live-credential run, E `engines.node >=24`, F hybrid license key ceremony) tracked in [PQC](PQC.md).
