# Project Status

## State summary

<!-- repo-state:summary — rewritten by `repo-state wrap`; delete this line to keep a hand-written summary -->

- **Updated:** 2026-12-25
- **Branch:** `feat/w3-l4-hardening` (off `main` `5e56ede`)
- **Focus:** M3 L4 Hardening & Release-Gate Determinism (Neon perf-audit, `docs/SECURITY.md`, Atlas v2 shadow adoption + sabotage fixtures, `verify-halyard` skill)
- **Next steps:**
  - Morning sweep: fresh-context pre-review, Codex Stage-1 review sign-off, unsandboxed `npm ci && npm test && npm run web:test && npm run smoke:bin`, push `feat/w3-l4-hardening`, and open/merge PR.
  - Owner executes live-credential go-live steps in private ops directory: `LRAPP` -> `LRHOOK` (`HALYARD_APPROVAL_WEBHOOK`) -> `G-pub`/`LRWIRE` -> `TPR3` (`halyard preflight` + live smokes + `smoke:tls`) -> `LRSHIP` -> `TPG4` -> `TPR4`.
  - Owner runs `gh api` branch-protection commands in `docs/PR-READY-w3-l4-hardening.md` once the `atlas` workflow is green on PR.
- **Open questions:**
  - Owner PQC decisions remain open in `docs/PQC.md`: Step C live run, Step E `engines.node >=24`, Step F hybrid license key ceremony + v1 sunset date.
  - Unverified hazards/hidden decisions marked `<!-- UNVERIFIED -->` in `docs/atlas/forms/*.md` await owner confirmation before promoting shadow gates to `block`.

## Session log

### 2026-12-25 — M3 L4 Hardening & Release-Gate Determinism (`feat/w3-l4-hardening`)
- **Branch:** `feat/w3-l4-hardening` (off `main` `5e56ede`)
- Neon `perf-audit`: eliminated O(A x N) record scan/clone storm in `triageAllApps` (`src/halyard/orchestration/full-reconcile.ts`) while preserving cross-app `Promise.all` concurrency and first-wins `indexAppsBySlug`, delivering a verified **16.80x speedup** (928.77 ms -> 55.27 ms median at 50 apps x 20 live releases) with frozen ratcheted benchmark `tests/perf/bench-release-gates.ts` and `tests/release-gate-determinism.test.ts` (6 tests).
- Added `<80`-line threat model `docs/SECURITY.md` and verification skill `.agents/skills/verify-halyard/SKILL.md`.
- Adopted Atlas v2 in shadow mode: 12-module `docs/atlas/atlas.json` (0 unmapped), Node 24 `.github/workflows/atlas.yml`, 3 Forms (`publicity-safety`, `crypto-pqc`, `state-determinism`), 4 shadow gates (`scripts/atlas-gates/*.mjs`), 3 decision records, and 4/4 verified sabotage fixtures (`scripts/atlas-sabotage.mjs`).

### 2026-12-20 — Coordinator perf-audit (`#43`) & Wave 5 hardening (`#39`–`#42`)
- **Branch:** `main` (`5e56ede`)
- Merged PRs #39 (Wave 5 live-publish/coordinator fixes), #40 (Audience bridge & CF Pages `production_branch` hardening), #41 (OP-06 example domain fixture), #42 (`LicenseRef-MITNC-1.0`), and #43 (eliminated O(N^2) store scans in `auto-release`, `full-reconcile`, and `renovate` with `scripts/bench-perf-audit.ts`).

### 2026-12-15 — Work-Org v2 `exec_class` backfill (`#37`) & tracked `docs/STATUS.md`
- **Branch:** `main` (`9043709`)
- Merged PR #37 (`9043709`): backfilled explicit `exec_class`, `requires_gate`, and `decision_cards` across open work-graph nodes. Committed `docs/STATUS.md` onto `main`.
