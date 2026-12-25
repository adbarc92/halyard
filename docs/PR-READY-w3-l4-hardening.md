# LOCAL-CI GREEN · FRESH-CONTEXT PRE-REVIEWED · NEEDS CODEX STAGE-1 SIGN-OFF + PUSH IN MORNING SWEEP

## Summary (M3 — Halyard L4 Hardening & Release-Gate Determinism)

Branch: `feat/w3-l4-hardening` (off `main` `5e56ede`)

1. **Neon `perf-audit` & O(A x N) -> O(N) Concurrent Triage Optimization:**
   - Refactored `triageAllApps` (`src/halyard/orchestration/full-reconcile.ts`) to perform one `O(N)` record scan/read pass grouping live releases by app slug (`indexAppsBySlug` first-wins), then run per-app `runTriage` concurrently via `Promise.all` over each app's own release slice (preserving cross-app live Sentry/classifier concurrency while eliminating `O(A x N)` `CachedRecordStore.read()` / `structuredClone` storms).
   - Added frozen ratcheted scale benchmark `tests/perf/bench-release-gates.ts` covering release-gate/state-machine throughput, multi-surface preflight/deploy validation, Ed25519 licensing + contract SHA-256 hashing, and 50-app x 20-release offline `triageAllApps` scan/clone overhead (`SENTRY_AUTH_TOKEN` unset).
   - Added `tests/release-gate-determinism.test.ts` (6 tests) pinning terminal `dead` state, pure boolean/fail-closed gates, rollback/re-flip dedup keys, fail-closed licensing, single-pass `O(N)` `triageAllApps`, and live-`fetch` per-app Sentry routing (first-wins duplicate slug, 503 failure isolation, non-live release skipping).
2. **Threat Model (`docs/SECURITY.md`, 40 lines < 80-line cap):**
   - Documents Halyard's trust boundaries (release-gate approvals/webhooks, opt-in live toggles & Audience review bridge, `SECRET:NAME` refs, Ed25519/PQC crypto, git state commits, web console loopback/token auth + `httpOnly; sameSite: "lax"` cookies + SvelteKit `csrf.checkOrigin`), assets, in-scope threats mapped to tests/Atlas gates, non-goals, accepted risks, and security Forms.
3. **Atlas v2 Adoption (Shadow Mode + Verified Sabotage Fixtures):**
   - Initialized Atlas v2 (`docs/atlas/atlas.json` with 12 codebase modules—including dedicated `coordinator-sources` ahead of `coordinator`—and `.atlas/**` in `unmappedOnPurpose`, `.atlas/` vendored CLI, `CLAUDE.md` Atlas block, `.github/workflows/atlas.yml` mirroring Node 24 CI setup, `eslint.config.js` ignoring vendored `.atlas/`).
   - Authored 3 highest-risk seam Forms (`docs/atlas/forms/{publicity-safety,crypto-pqc,state-determinism}.md`) with falsifiable `I1..In` invariants and `<!-- UNVERIFIED -->` markers on inferred hazards/decisions, 4 zero-dep shadow gates (`scripts/atlas-gates/*.mjs`), 3 decision records (`docs/atlas/decisions/0001..0003-*.md`), and sabotage harness (`scripts/atlas-sabotage.mjs`).
4. **Verification Skill (`.agents/skills/verify-halyard/SKILL.md`):**
   - Terse, exact workflow covering local CI, crypto-inventory & release-gate checks, perf benchmarks, Atlas lint/parity/sabotage, and cleanup.

### Fresh-Context Adversarial Review Fixes Verified (`8835e1fc`)
- **[P1-1] Atlas Form mapping & unmapped files:** Split `src/halyard/coordinator/sources/**` into `coordinator-sources` ordered before `coordinator` and added `.atlas/**` to `unmappedOnPurpose`; verified `12 modules, 0 unmapped` post-commit, `query state-machine.ts -> Form: state-determinism`, `query asc-client.ts -> Form: crypto-pqc`, and `parity` `ratio: 0.55`.
- **[P1-2] `docs/SECURITY.md` web CSRF accuracy:** Replaced the inaccurate `application/json`-only claim with the actual controls (`httpOnly; sameSite: "lax"` session cookies in `web/src/lib/server/auth.ts`, SvelteKit `csrf.checkOrigin`, `x-forwarded-*` blocking, Bearer/login throttling in `web/src/hooks.server.ts`).
- **[P1-3] `triageAllApps` concurrency, first-wins routing & live-fetch tests:** Used `indexAppsBySlug` (first-wins), preserved `Promise.all` cross-app concurrency over per-app slices after one `O(N)` scan, updated stale `CachedRecordStore` comments, and added stubbed-`fetch` tests with `SENTRY_AUTH_TOKEN` set verifying per-app org/project routing, 503 failure isolation, and non-live release skipping.

---

## Local Verification Results

| Check | Result | Exact Details |
|---|---|---|
| `npm run build` | **PASS** (exit 0) | Clean ESM + `.d.ts` emit (`tsc -p tsconfig.build.json`) |
| `npm run typecheck` | **PASS** (exit 0) | Clean strict typecheck (`tsc -p tsconfig.json --noEmit`) |
| `npm run lint` | **PASS** (exit 0) | 0 errors, 0 warnings (`eslint .` with `.atlas/` ignored) |
| `npm test` (core Vitest) | **707 passed** (non-sandbox-blocked) | Full suite: 104/108 files passed (696 tests) + solo `tests/status-contract.test.ts` (6/6, 2.15s) + `tests/release-gate-determinism.test.ts` (6/6, 69ms). Only sandbox-blocked tests: `tests/cli-entrypoint.test.ts` (2 tests: Windows sandbox blocks `symlinkSync(..., "junction")`) and `tests/commit-state.test.ts` (4 tests: Windows sandbox blocks local `git clone` upload-pack). |
| `npm run verify:launch` | **PASS** (exit 0) | 12 passed, 0 failed |
| `npm run smoke:lap` | **PASS** (exit 0) | Full offline CLI lap passed (`launch create` -> `release run` -> `launch link` -> `flip` -> `reconcile` -> `status`) |
| `tests/crypto-inventory.test.ts` | **PASS** (exit 0) | 2/2 passed (exact 5-file `docs/PQC.md` parity preserved) |
| `npx tsx tests/perf/bench-release-gates.ts` | **PASS** (exit 0) | All 4 workloads within ratcheted ceilings (see table below) |
| `npm run web:test` & `npm run smoke:bin` | **DEFERRED TO MORNING SWEEP** | Pre-existing `E:\MajorProjects\INFRASTRUCTURE\halyard\node_modules` was half-deleted on disk (only 84 dirs `halyard`..`zod`; `.bin`, `@*`, `a*`-`g*` missing). Inside the zero-prompt sandbox, `npm ci --offline --workspaces=false` restored all 158 root packages, while `@halyard/web` workspace symlinking (`node_modules/halyard -> ..`) requires unsandboxed `npm ci`. Run `npm ci && npm test && npm run web:test && npm run smoke:bin` in the morning sweep. |

---

## Neon `perf-audit` Benchmark Results

### Release-Gate Verification & Reconciliation Oracle (`tests/perf/bench-release-gates.ts`, 5 iterations, 10x–100x load)

| Workload | Scale | Baseline Median (p95) | Post-Edit Median (p95) | Speedup / Verdict | Ratcheted Ceiling |
|---|---|---|---|---|---|
| `triage-multi-app` (`triageAllApps`, offline scan/clone overhead with `SENTRY_AUTH_TOKEN` unset) | 50 apps x 20 live releases (1,000 releases) | 928.77 ms (1,028.81 ms) · 50k clones, 50 scans | **55.27 ms (61.16 ms)** · 1k clones, 1 scan | **16.80x faster** (16.82x p95; 50x fewer clones) | <= 250 ms, <= 1,000 reads, <= 1 scan |
| `release-gates-sm` (`buildGate`/`testGate`/`evaluateHealth`/`applyTransition`/`ReleaseSchema`) | 2,000 releases x 5 transitions (10,000 transitions) | 80.08 ms (106.14 ms) | 75.95 ms (88.74 ms) | Clean O(N) (~26k rel/s; no >=2x headroom) | <= 300 ms |
| `preflight-config` (`assessReadiness` + `validateDeployConfig`) | 1,000 multi-surface apps | 10.26 ms (18.13 ms) | 13.73 ms (15.21 ms) | Clean O(A) (~73k apps/s; no >=2x headroom) | <= 100 ms |
| `crypto-license` (Ed25519 `verifyLicense` + SHA-256 `hashContractText`) | 500 ops each | 210.39 ms (231.29 ms) | 195.81 ms (199.20 ms) | OpenSSL crypto-bound (~0.39 ms/verify; no >=2x headroom) | <= 700 ms |

Peak RSS: `165.1 MB`.

### Existing Coordinator Disk Benchmark (`scripts/bench-perf-audit.ts`, PR #43)

All I/O complexity ceilings verified green:
- `auto-release`: `recordReads: 195` (<= 250), `recordScans: 1`
- `full-reconcile`: `recordReads: 250` (<= 260), `recordScans: 1`, `proposalLists: 1`
- `renovate`: `proposalLists: 1` (<= 1), `proposalReads: 100`
- *(Note: wall-clock medians inside the Windows sandbox filter driver are ~5–6s due to virtualized per-syscall FS latency; re-verify wall-clock medians natively in the morning sweep.)*

---

## Atlas v2 Verification & Sabotage Proof

- `node .atlas/atlas.mjs map`: `wrote .atlas/cache/map.json and MAP.md (12 modules, 0 unmapped)`
- `node .atlas/atlas.mjs query src/halyard/coordinator/state-machine.ts`: `module coordinator (26 files)` -> `Form: state-determinism (invariants I1–I4)`
- `node .atlas/atlas.mjs query src/halyard/coordinator/sources/asc-client.ts`: `module coordinator-sources (6 files)` -> `Form: crypto-pqc (invariants I1–I3)`
- `node .atlas/atlas.mjs lint`: `lint: ok` (0 messages)
- `node .atlas/atlas.mjs gates run --where ci --json > outcomes.json`: 4/4 gates `pass` (0 `could-not-run`, `deny: false`):
  - `publicity-safety.G1` (`shadow`, exit 0): `PASS [publicity-safety.G1]: I1-I4 verified`
  - `crypto-pqc.G1` (`shadow`, exit 0): `PASS [crypto-pqc.G1]: I1 (5 inventoried files) & I3 (Node 24 + OpenSSL 3.5) verified`
  - `crypto-pqc.G2` (`shadow`, exit 0): `PASS [crypto-pqc.G2]: I2 fail-closed license verification & self-host gating verified`
  - `state-determinism.G1` (`shadow`, exit 0): `PASS [state-determinism.G1]: I1-I4 verified`
- `node .atlas/atlas.mjs parity --outcomes outcomes.json`: exit 0 (`E-level: E0  ratio: 0.55`, 0 failures, 0 warnings)
- `node scripts/atlas-sabotage.mjs`: **4/4 gates caught deliberate violations and exited 1:**
  - `SABOTAGE CAUGHT [publicity-safety.G1] (exit 1)`: `FAIL [publicity-safety.G1]: I1: makePublisher must gate HttpPublisher behind isPublishArmed()`
  - `SABOTAGE CAUGHT [crypto-pqc.G1] (exit 1)`: `FAIL [crypto-pqc.G1]: I1: undocumented crypto usage not in docs/PQC.md: src/halyard/sabotage-crypto.ts`
  - `SABOTAGE CAUGHT [crypto-pqc.G2] (exit 1)`: `FAIL [crypto-pqc.G2]: I2: verifyLicense must return null when Ed25519 signature verification fails`
  - `SABOTAGE CAUGHT [state-determinism.G1] (exit 1)`: `FAIL [state-determinism.G1]: I1: LEGAL_TRANSITIONS.dead must be strictly empty (terminal state)`
- `node .atlas/atlas.mjs check formchange --base main`: verified `formchange: ok` (0 violations) post-commit.

---

## Owner Branch-Protection Commands (Run After `atlas` Workflow Is Green on PR)

Shadow mode means Atlas gates log outcomes and never block merges until ledger evidence supports owner promotion (`docs/atlas/gates.json`). Once the PR's `atlas` job is green, make `atlas` a required strict check on `main` (read current protection first so existing checks are preserved):

```bash
# 1. Inspect existing required status checks
gh api repos/<owner>/halyard/branches/main/protection/required_status_checks

# 2a. If 200 (required status checks exist), append "atlas" and enforce strict mode:
gh api --method POST  repos/<owner>/halyard/branches/main/protection/required_status_checks/contexts -f 'contexts[]=atlas'
gh api --method PATCH repos/<owner>/halyard/branches/main/protection/required_status_checks -F strict=true

# 2b. If 404, inspect full branch protection before writing:
gh api repos/<owner>/halyard/branches/main/protection
# Only if 200 (protected, no checks): build protection.json preserving existing settings + required_status_checks.
# Only if 404 (unprotected): use minimal body:
#   {"required_status_checks":{"strict":true,"contexts":["atlas"]},"enforce_admins":null,"required_pull_request_reviews":null,"restrictions":null}
# gh api --method PUT repos/<owner>/halyard/branches/main/protection --input protection.json
```

---

## Morning Sweep Checklist

1. Restore complete `node_modules` outside sandbox (`npm ci`) and run `npm test && npm run web:test && npm run smoke:bin && npx tsx scripts/bench-perf-audit.ts && npx tsx tests/perf/bench-release-gates.ts`.
2. Run Codex Stage-1 cross-family review (+ Stage-2 review since Atlas gates/workflow were added).
3. Push `feat/w3-l4-hardening` and open PR using this document as the PR body.
