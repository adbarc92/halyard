---
name: verify-halyard
description: Run Halyard's full local CI, crypto-inventory, release-gate determinism, perf-audit benchmark, and Atlas v2 parity/sabotage verification. Trigger before claiming a Halyard change is green, before merge, or after touching coordinator/publicity/licensing/Atlas seams.
---

# Verify Halyard

Run every step in order from the repo (or worktree) root. Stop on the first red check and fix before re-running.

## 1. Core Typecheck, Lint, Build & Coverage
```bash
npm run build
npm run typecheck
npm run lint
npm run test:coverage
npm run web:test
```
Done when every command exits 0 and coverage stays above `vitest.config.ts` thresholds (85% lines, 84% statements, 74% branches, 87% functions).

## 2. Offline End-to-End & Crypto-Inventory Smokes
```bash
npm test -- tests/crypto-inventory.test.ts tests/status-contract.test.ts tests/gate-fail-closed.test.ts tests/publicity-boundary.test.ts tests/publicity-select.test.ts tests/licensing.test.ts
npm run smoke:bin
npm run smoke:lap
npm run verify:launch
```
Done when all exit 0. `smoke:lap` must run with zero live env vars set (`HALYARD_LIVE_*`, `HALYARD_PUBLISH_ARMED`, `BLOG_PUBLISH_URL`, `EMAIL_SEND_URL`, `HALYARD_APPROVAL_WEBHOOK`, `ANTHROPIC_API_KEY`, `AUDIENCE_INGEST_*`).

## 3. Perf-Audit Benchmark Oracles
```bash
npx tsx tests/perf/bench-release-gates.ts
npx tsx scripts/bench-perf-audit.ts
```
Done when both exit 0 and every workload stays within `CEILINGS` (wall-time median and backend I/O counters).

## 4. Atlas v2 Lint, Gates, Parity & Sabotage
```bash
node .atlas/atlas.mjs map
node .atlas/atlas.mjs lint
node .atlas/atlas.mjs gates run --where ci --json > outcomes.json
node .atlas/atlas.mjs parity --outcomes outcomes.json
node scripts/atlas-sabotage.mjs
```
Done when `lint` prints `lint: ok`, `outcomes.json` has zero `could-not-run` or failing gates, `parity` exits 0, and every registered gate catches its sabotage fixture.

## 5. Form-Change & Cleanup
```bash
rm -f outcomes.json
node .atlas/atlas.mjs check formchange --base main
git status --short
```
Done when `outcomes.json` is deleted, `check formchange` prints `formchange: ok` (after committing), and no untracked artifacts remain.
