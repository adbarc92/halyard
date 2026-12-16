# Project Status

## State summary

<!-- repo-state:summary — rewritten by `repo-state wrap`; delete this line to keep a hand-written summary -->

- **Updated:** 2026-12-15
- **Branch:** `main` (`9043709`)
- **Focus:** Production readiness finish-line + Steam (SteamPipe) deploy integration + Work-Org v2 `exec_class` backfill (`#37`)
- **Next steps:**
  - Owner merges two CI-green gated PRs: PR #32 (`I11` `AudiencePublisher`) and PR #34 (`P-live-flag` `reconcile.yml` opt-in vars).
  - Owner executes live-credential go-live steps in private ops directory: `LRAPP` -> `LRHOOK` (`HALYARD_APPROVAL_WEBHOOK`) -> `G-pub`/`LRWIRE` -> `TPR3` (`halyard preflight` + live smokes + `smoke:tls`) -> `LRSHIP` -> `TPG4` -> `TPR4`.
  - For OpenBarclay Steam releases: set `STEAM_USERNAME` and base64 `STEAM_CONFIG_VDF` Actions secrets and configure `surfaces.desktop.deploy: { target: steam, app_id, depot_id, publisher: OpenBarclay }`.
- **Open questions:**
  - Owner PQC decisions remain open in `docs/PQC.md`: Step C live run, Step E `engines.node >=24`, Step F hybrid license key ceremony + v1 sunset date.

## Session log

### 2026-12-15 — Work-Org v2 `exec_class` backfill (`#37`) & tracked `docs/STATUS.md`
- **Branch:** `main` (`9043709`)
- Merged PR #37 (`9043709`): backfilled explicit `exec_class`, `requires_gate`, and `decision_cards` across open work-graph nodes. Committed previously untracked `docs/STATUS.md` onto `main` via PR.

### 2026-12-14 — Production readiness finish-line + Steam (SteamPipe) integration
- **Branch:** `main` (`398d8fe`)
- Merged PRs #26 (`netlify`), #30 (`R19`), #31 (PQC Step C `probeTlsEndpoint`/`smoke:tls`), #33 (`steam` SteamPipe provider), and #36 (work-graph & `docs/state.md` reconciliation). Opened CI-green owner-gated PRs #32 (`I11`) and #34 (`P-live-flag`). Verified `TPR2` (730 tests), `TPAUTH`, and `TPRB` offline rollback rehearsal.

### 2026-12-09 — Post-quantum cryptography migration for halyard
- **Branch:** `main`
- PR #25 merged (`7e219c4`): `docs/PQC.md` inventory + estimate, `tests/crypto-inventory.test.ts` guard, all workflows on Node 24 (OpenSSL 3.5.9, hybrid `X25519MLKEM768` TLS) with CI runtime assertion.
