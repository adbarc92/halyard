/**
 * Frozen scale benchmark oracle for Halyard release-gate verification & reconciliation paths
 * (M3 L4 hardening Neon perf-audit).
 *
 * Exercises 4 pure/in-memory workloads at 10x-100x production load (zero filesystem jitter):
 *   1. `release-gates-sm`:  2,000 releases x 5 transitions (10,000 transitions + buildGate/testGate/evaluateHealth + ReleaseSchema.parse)
 *   2. `preflight-config`:  1,000 multi-surface apps through assessReadiness + validateDeployConfig
 *   3. `crypto-license`:      500 Ed25519 verifyLicense calls + 500 status-contract SHA-256 hashes
 *   4. `triage-multi-app`:     50 apps x 20 live releases (1,000 releases) through triageAllApps
 *
 * Regression ceilings are enforced at the bottom of main().
 */
import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { validateAppConfig, validateOrgConfig } from "../../src/halyard/config/loader.js";
import type { AppConfig } from "../../src/halyard/config/app-config.schema.js";
import type { OrgConfig } from "../../src/halyard/config/org-config.schema.js";
import type { Launch } from "../../src/halyard/contracts/launch.schema.js";
import type { Proposal } from "../../src/halyard/contracts/proposal.schema.js";
import { ReleaseSchema, dedupKey, type Release } from "../../src/halyard/contracts/release.schema.js";
import { evaluateHealth } from "../../src/halyard/coordinator/auto-release.js";
import { buildGate, testGate } from "../../src/halyard/coordinator/gates.js";
import type { Backend } from "../../src/halyard/coordinator/ports.js";
import { assessReadiness } from "../../src/halyard/coordinator/preflight.js";
import { appendTransition, newRelease } from "../../src/halyard/coordinator/record-store.js";
import { applyTransition } from "../../src/halyard/coordinator/state-machine.js";
import { issueLicense, verifyLicense } from "../../src/halyard/licensing/license.js";
import { triageAllApps } from "../../src/halyard/orchestration/full-reconcile.js";
import type { Notifier } from "../../src/halyard/publicity/notify.js";
import { DEFAULT_STATUS_CONTRACT_PATH, hashContractText } from "../../scripts/contract-hash.js";

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

function makeOrg(): OrgConfig {
  return validateOrgConfig({
    version: 1,
    org: { name: "GateBenchOrg" },
    coordinator: { backend: "git", state_dir: "./state", reconcile_cron: "*/20 * * * *", dedup: true },
    notifications: { approval_channel_ref: "SECRET:HALYARD_APPROVAL_WEBHOOK" },
    drafting: {
      provider: "anthropic",
      model: "claude-opus-4-8",
      api_key_ref: "SECRET:ANTHROPIC_API_KEY",
      voice_canon: "./canon/voice/",
    },
    channels: {
      blog: { class: "owned", gate: "auto", publish: { type: "http", endpoint_ref: "SECRET:BLOG_URL" } },
    },
    defaults: { announce_policy: "per_surface" },
  });
}

function makeApp(slug: string): AppConfig {
  return validateAppConfig({
    version: 1,
    app: { name: `App ${slug}`, slug },
    version_scheme: { semver: true, tag_pattern: "{surface}-v{version}" },
    flags: {
      provider: "http",
      api_url: `https://flags.example.com/${slug}`,
      api_key_ref: `SECRET:FLAG_KEY_${slug.toUpperCase()}`,
      naming: "launch.{slug}.{feature}",
      graduate_after_days: 30,
    },
    changelog: { source: "conventional_commits", since: "last_tag" },
    surfaces: {
      web: {
        enabled: true,
        build: { command: "npm run build", output_dir: "dist" },
        test: { command: "npm test" },
        deploy: { target: "cloudflare_pages", project: `${slug}-web` },
        prod_url: `https://${slug}.example.com`,
        promote_gate: true,
      },
      desktop: {
        enabled: true,
        build: { command: "npm run build:desktop", output_dir: "dist" },
        test: { command: "npm test" },
        deploy: { target: "steam", app_id: 123456, depot_id: 123457, publisher: "Example" },
      },
    },
    triage: {
      sentry: { project_ref: `SECRET:SENTRY_${slug.toUpperCase()}`, org: "bench" },
      severity_thresholds: { crash_free_users_pct: 99.5 },
      classify: "agent",
    },
    channels: { enabled: ["blog"], overrides: {} },
    launch_defaults: { announce_policy: "per_surface" },
    maintenance: {
      cert_watch: [],
      platform_deadlines: { calendar_ref: "SECRET:DEADLINES_CAL" },
      dependencies: { tool: "renovate", automerge: ["patch"] },
    },
  });
}

function benchReleaseGatesAndStateMachine(iterations: number) {
  const count = 2_000;
  const now = () => "2026-12-25T00:00:00.000Z";
  const healthCfg = { min_sessions: 100, crash_free_users_pct_min: 99.5 };
  const times: number[] = [];

  for (let iter = 0; iter < iterations + 1; iter++) {
    const t0 = performance.now();
    let liveCount = 0;
    let rolledBackCount = 0;
    for (let i = 0; i < count; i++) {
      let rel = newRelease({ releaseId: `rel_app_web_1.${i}.0`, app: "app", surface: "web", version: `1.${i}.0` });
      rel = { ...rel, flag: `launch.app.f${i}` };
      rel = appendTransition(rel, "tagged", "ci", now);

      const bg = buildGate(true);
      assert.equal(bg.pass, true);
      const r1 = applyTransition(rel, bg.to, "ci", now);
      assert.equal(r1.applied, true);
      rel = r1.release;

      const tg = testGate({ exitCode: 0, command: { command: "npm test", exitCode: 0, stdout: "", stderr: "" } });
      assert.equal(tg.pass, true);
      const r2 = applyTransition(rel, tg.to, "ci", now);
      assert.equal(r2.applied, true);
      rel = r2.release;

      const r3 = applyTransition(rel, "uploaded", "ci", now);
      assert.equal(r3.applied, true);
      rel = r3.release;

      const hv = evaluateHealth(
        i % 10 === 0 ? { crash_free_users_pct: 98.0, sessions: 500 } : { crash_free_users_pct: 99.9, sessions: 500 },
        healthCfg,
      );
      const r4 = applyTransition(rel, "live", "flag-poll", now);
      assert.equal(r4.applied, true);
      rel = r4.release;

      if (hv.verdict === "fail") {
        const r5 = applyTransition(rel, "rolled_back", "auto-release", now);
        assert.equal(r5.applied, true);
        rel = r5.release;
        rolledBackCount++;
      } else {
        liveCount++;
      }
      const parsed = ReleaseSchema.parse(rel);
      assert.equal(parsed.release_id, rel.release_id);
    }
    const dt = performance.now() - t0;
    assert.equal(liveCount, 1_800);
    assert.equal(rolledBackCount, 200);
    if (iter > 0) times.push(dt);
  }
  times.sort((a, b) => a - b);
  return { medianMs: Number(percentile(times, 50).toFixed(2)), p95Ms: Number(percentile(times, 95).toFixed(2)), releases: count };
}

function benchPreflight(iterations: number) {
  const org = makeOrg();
  const apps = Array.from({ length: 1_000 }, (_, i) => makeApp(`pf${String(i).padStart(4, "0")}`));
  const envLookup = (name: string): string | undefined => `val_${name}`;
  const times: number[] = [];

  for (let iter = 0; iter < iterations + 1; iter++) {
    const t0 = performance.now();
    let readyCount = 0;
    for (const app of apps) {
      const report = assessReadiness(app, org, envLookup);
      if (report.ready) readyCount++;
    }
    const dt = performance.now() - t0;
    assert.equal(readyCount, apps.length);
    if (iter > 0) times.push(dt);
  }
  times.sort((a, b) => a - b);
  return { medianMs: Number(percentile(times, 50).toFixed(2)), p95Ms: Number(percentile(times, 95).toFixed(2)), apps: apps.length };
}

function benchCryptoAndContractHash(iterations: number) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const token = issueLicense(
    { licensee: "bench", tier: "pro", features: ["ai-agents", "multi-app"], issued: "2026-01-01T00:00:00.000Z" },
    privPem,
  );
  const contractText = readFileSync(DEFAULT_STATUS_CONTRACT_PATH, "utf8");
  const nowMs = Date.parse("2026-12-25T00:00:00.000Z");
  const count = 500;
  const times: number[] = [];

  for (let iter = 0; iter < iterations + 1; iter++) {
    const t0 = performance.now();
    for (let i = 0; i < count; i++) {
      const verified = verifyLicense(token, pubPem, nowMs);
      assert.equal(verified?.licensee, "bench");
      const digest = hashContractText(contractText);
      assert.equal(digest.length, 64);
    }
    const dt = performance.now() - t0;
    if (iter > 0) times.push(dt);
  }
  times.sort((a, b) => a - b);
  return { medianMs: Number(percentile(times, 50).toFixed(2)), p95Ms: Number(percentile(times, 95).toFixed(2)), ops: count };
}

async function benchTriageMultiApp(iterations: number) {
  const org = makeOrg();
  const appCount = 50;
  const releasesPerApp = 20; // 1,000 live releases
  const apps = Array.from({ length: appCount }, (_, i) => makeApp(`tri${String(i).padStart(2, "0")}`));
  const now = () => "2026-12-25T00:00:00.000Z";
  const noopNotifier: Notifier = { async notify() {} };

  const store = new Map<string, Release>();
  for (const app of apps) {
    for (let r = 0; r < releasesPerApp; r++) {
      const releaseId = `rel_${app.app.slug}_web_1.${r}.0`;
      store.set(releaseId, {
        release_id: releaseId,
        launch_id: null,
        app: app.app.slug,
        surface: "web",
        version: `1.${r}.0`,
        state: "live",
        flag: `launch.${app.app.slug}.f${r}`,
        changelog: ["feat: release"],
        external_refs: { commit_sha: "0123456789abcdef0123456789abcdef01234567", work_items: ["org/repo#1"] },
        transitions: [
          { to: "tagged", at: "2026-12-01T00:00:00.000Z", by: "ci", dedup_key: dedupKey(releaseId, "tagged") },
          { to: "live", at: "2026-12-02T00:00:00.000Z", by: "flag-poll", dedup_key: dedupKey(releaseId, "live") },
        ],
      });
    }
  }
  const ids = [...store.keys()].sort();
  const prevSentry = process.env.SENTRY_AUTH_TOKEN;
  delete process.env.SENTRY_AUTH_TOKEN;

  const times: number[] = [];
  let lastBackendReads = 0;
  let lastBackendScans = 0;

  try {
    for (let iter = 0; iter < iterations + 1; iter++) {
      let backendReads = 0;
      let backendScans = 0;
      const proposals = new Map<string, Proposal>();
      const launches = new Map<string, Launch>();
      const backend: Backend = {
        records: {
          async scanIds() {
            backendScans++;
            return [...ids];
          },
          async read(id) {
            backendReads++;
            const r = store.get(id) ?? null;
            return r ? structuredClone(r) : null;
          },
          async write(r) {
            store.set(r.release_id, structuredClone(r));
          },
        },
        launches: {
          async scanIds() {
            return [...launches.keys()];
          },
          async read(id) {
            return launches.get(id) ?? null;
          },
          async write(l) {
            launches.set(l.launch_id, l);
          },
        },
        proposals: {
          async read(id) {
            return proposals.get(id) ?? null;
          },
          async write(p) {
            proposals.set(p.proposal_id, p);
          },
          async list() {
            return [...proposals.values()];
          },
        },
        ledger: {
          async readAnnounced() {
            return new Set();
          },
          async markAnnounced() {},
        },
        canon: {
          async append() {
            return false;
          },
        },
      };

      const t0 = performance.now();
      const created = await triageAllApps({
        org,
        apps,
        backend,
        notifier: noopNotifier,
        now,
        log: () => {},
      });
      const dt = performance.now() - t0;
      assert.equal(created.length, 0);

      if (iter > 0) {
        times.push(dt);
        lastBackendReads = backendReads;
        lastBackendScans = backendScans;
      }
    }
  } finally {
    if (prevSentry !== undefined) process.env.SENTRY_AUTH_TOKEN = prevSentry;
  }

  times.sort((a, b) => a - b);
  return {
    medianMs: Number(percentile(times, 50).toFixed(2)),
    p95Ms: Number(percentile(times, 95).toFixed(2)),
    apps: appCount,
    releases: ids.length,
    backendReads: lastBackendReads,
    backendScans: lastBackendScans,
  };
}

const CEILINGS = {
  "release-gates-sm": { medianMs: 300 },
  "preflight-config": { medianMs: 100 },
  "crypto-license": { medianMs: 700 },
  "triage-multi-app": { medianMs: 250, maxBackendReads: 1_000, maxBackendScans: 1 },
} as const;

async function main(): Promise<void> {
  const iterations = Number(process.env.HALYARD_BENCH_ITERS ?? "5");
  const sm = benchReleaseGatesAndStateMachine(iterations);
  const pf = benchPreflight(iterations);
  const crypto = benchCryptoAndContractHash(iterations);
  const triage = await benchTriageMultiApp(iterations);
  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

  console.log(
    JSON.stringify(
      {
        iterations,
        rssMb,
        benchmarks: {
          "release-gates-sm": { ...sm, ceilingMs: CEILINGS["release-gates-sm"].medianMs },
          "preflight-config": { ...pf, ceilingMs: CEILINGS["preflight-config"].medianMs },
          "crypto-license": { ...crypto, ceilingMs: CEILINGS["crypto-license"].medianMs },
          "triage-multi-app": { ...triage, ceilingMs: CEILINGS["triage-multi-app"].medianMs },
        },
      },
      null,
      2,
    ),
  );

  const failures: string[] = [];
  if (sm.medianMs > CEILINGS["release-gates-sm"].medianMs) {
    failures.push(`release-gates-sm median ${sm.medianMs}ms > ceiling ${CEILINGS["release-gates-sm"].medianMs}ms`);
  }
  if (pf.medianMs > CEILINGS["preflight-config"].medianMs) {
    failures.push(`preflight-config median ${pf.medianMs}ms > ceiling ${CEILINGS["preflight-config"].medianMs}ms`);
  }
  if (crypto.medianMs > CEILINGS["crypto-license"].medianMs) {
    failures.push(`crypto-license median ${crypto.medianMs}ms > ceiling ${CEILINGS["crypto-license"].medianMs}ms`);
  }
  if (triage.medianMs > CEILINGS["triage-multi-app"].medianMs) {
    failures.push(`triage-multi-app median ${triage.medianMs}ms > ceiling ${CEILINGS["triage-multi-app"].medianMs}ms`);
  }
  if (triage.backendReads > CEILINGS["triage-multi-app"].maxBackendReads) {
    failures.push(
      `triage-multi-app backendReads ${triage.backendReads} > ceiling ${CEILINGS["triage-multi-app"].maxBackendReads}`,
    );
  }
  if (triage.backendScans > CEILINGS["triage-multi-app"].maxBackendScans) {
    failures.push(
      `triage-multi-app backendScans ${triage.backendScans} > ceiling ${CEILINGS["triage-multi-app"].maxBackendScans}`,
    );
  }
  if (failures.length > 0) {
    console.error("RELEASE-GATE BENCHMARK CEILING VIOLATIONS:\n" + failures.map((f) => `  - ${f}`).join("\n"));
    process.exit(1);
  }
}

await main();
