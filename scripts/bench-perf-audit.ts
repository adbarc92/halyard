import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { validateAppConfig, validateOrgConfig } from "../src/halyard/config/loader.js";
import type { AppConfig } from "../src/halyard/config/app-config.schema.js";
import type { OrgConfig } from "../src/halyard/config/org-config.schema.js";
import type { Proposal } from "../src/halyard/contracts/proposal.schema.js";
import { dedupKey, type Release } from "../src/halyard/contracts/release.schema.js";
import {
  FileHealthSource,
  RecordOnlyRolloutDriver,
  readRollout,
  runAutoRelease,
} from "../src/halyard/coordinator/auto-release.js";
import { recordFirstLaunch } from "../src/halyard/coordinator/first-launch.js";
import { makeGitBackend } from "../src/halyard/coordinator/git-backend.js";
import { bindReleaseToLaunch, linkRelease, newLaunch } from "../src/halyard/coordinator/launch-store.js";
import type { Backend } from "../src/halyard/coordinator/ports.js";
import { FlagFileClient } from "../src/halyard/flags/file-client.js";
import { runRenovate } from "../src/halyard/maintenance/renovate.js";
import type { DependencyUpdate, DependencyUpdateProvider, MergeClient } from "../src/halyard/maintenance/types.js";
import { runFullReconcile } from "../src/halyard/orchestration/full-reconcile.js";
import type { Notifier } from "../src/halyard/publicity/notify.js";

/**
 * Frozen stress benchmark oracle for Halyard whole-pipeline perf-audit (Wave 2).
 *
 * Exercises three production-scale (10x-100x) multi-app coordinator workloads against the real
 * git-backed store (`makeGitBackend`) with full Zod schema validation and strict correctness
 * assertions:
 *   1. `auto-release`:    15 apps x 10 releases (150 releases, incl. shared-flag skips)
 *   2. `full-reconcile`:  25 apps x 10 releases (250 releases), 50 launches, 25 proposals
 *   3. `renovate`:        25 apps x 10 updates  (250 updates), 250 proposals on disk
 *
 * Ratchet ceilings below are enforced on every run so future regressions fail red.
 */

interface BenchCeilings {
  medianMs: number;
  maxRecordReads?: number;
  maxProposalLists?: number;
}

// Ratchet ceilings (~3x above verified post-optimization floor + strict I/O ceilings).
const CEILINGS: Record<"auto-release" | "full-reconcile" | "renovate", BenchCeilings> = {
  "auto-release": { medianMs: 1_500, maxRecordReads: 250 },
  "full-reconcile": { medianMs: 2_700, maxRecordReads: 260 },
  renovate: { medianMs: 1_200, maxProposalLists: 1 },
};

interface IoCounters {
  recordReads: number;
  recordScans: number;
  launchReads: number;
  proposalReads: number;
  proposalLists: number;
}

function wrapCountingBackend(inner: Backend): { backend: Backend; counters: IoCounters } {
  const counters: IoCounters = {
    recordReads: 0,
    recordScans: 0,
    launchReads: 0,
    proposalReads: 0,
    proposalLists: 0,
  };
  const backend: Backend = {
    records: {
      read: async (id) => {
        counters.recordReads++;
        return inner.records.read(id);
      },
      write: (rel) => inner.records.write(rel),
      scanIds: async () => {
        counters.recordScans++;
        return inner.records.scanIds();
      },
    },
    launches: {
      read: async (id) => {
        counters.launchReads++;
        return inner.launches.read(id);
      },
      write: (l) => inner.launches.write(l),
      scanIds: () => inner.launches.scanIds(),
    },
    proposals: {
      read: async (id) => {
        counters.proposalReads++;
        return inner.proposals.read(id);
      },
      write: (p) => inner.proposals.write(p),
      list: async () => {
        counters.proposalLists++;
        return inner.proposals.list();
      },
    },
    ledger: inner.ledger,
    canon: inner.canon,
  };
  return { backend, counters };
}

function makeOrg(): OrgConfig {
  return validateOrgConfig({
    version: 1,
    org: { name: "BenchOrg" },
    coordinator: {
      backend: "git",
      state_dir: "./state",
      reconcile_cron: "*/20 * * * *",
      dedup: true,
    },
    notifications: { approval_channel_ref: "SECRET:HALYARD_APPROVAL_WEBHOOK" },
    drafting: {
      provider: "anthropic",
      model: "claude-opus-4-8",
      api_key_ref: "SECRET:ANTHROPIC_API_KEY",
      voice_canon: "./canon/voice/",
    },
    channels: {
      blog: { class: "owned", gate: "auto", publish: { type: "http", endpoint_ref: "SECRET:BLOG_URL" } },
      x: { class: "third_party", gate: "human", publish: { type: "manual" } },
    },
    defaults: { announce_policy: "per_surface" },
  });
}

function makeApp(slug: string, opts: { autoPromote?: boolean } = {}): AppConfig {
  return validateAppConfig({
    version: 1,
    app: { name: `App ${slug}`, slug },
    version_scheme: { semver: true, tag_pattern: "{surface}-v{version}" },
    flags: {
      provider: "http",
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
        deploy: { target: "local_dir", dir: "./out" },
        prod_url: `https://${slug}.example.com`,
        promote_gate: true,
      },
    },
    triage: {
      sentry: { project_ref: `SECRET:SENTRY_${slug.toUpperCase()}`, org: "bench" },
      severity_thresholds: { crash_free_users_pct: 99.5 },
      classify: "agent",
    },
    channels: { enabled: ["blog", "x"], overrides: {} },
    launch_defaults: { announce_policy: "per_surface" },
    ...(opts.autoPromote
      ? {
          release_policy: {
            auto_promote: true,
            stages: [10, 50, 100],
            soak_minutes: 60,
            live_watch_minutes: 60,
            health: { min_sessions: 100, crash_free_users_pct_min: 99.0 },
          },
        }
      : {}),
    maintenance: {
      cert_watch: [],
      platform_deadlines: { calendar_ref: "SECRET:DEADLINES_CAL" },
      dependencies: { tool: "renovate", automerge: ["patch"], repo: `bench/${slug}` },
    },
  });
}

const noopNotifier: Notifier = {
  async notify() {},
};

function makeRelease(args: {
  slug: string;
  version: string;
  state: Release["state"];
  flag: string | null;
  taggedAt: string;
  liveAt?: string;
}): Release {
  const releaseId = `rel_${args.slug}_web_${args.version}`;
  const transitions: Release["transitions"] = [
    { to: "tagged", at: args.taggedAt, by: "ci", dedup_key: dedupKey(releaseId, "tagged") },
  ];
  if (args.state !== "tagged") {
    transitions.push({
      to: args.state,
      at: args.liveAt ?? args.taggedAt,
      by: args.state === "live" ? "flag-poll" : "ci",
      dedup_key: dedupKey(releaseId, args.state),
    });
  }
  return {
    release_id: releaseId,
    launch_id: null,
    app: args.slug,
    surface: "web",
    version: args.version,
    state: args.state,
    flag: args.flag,
    changelog: [],
    external_refs: {},
    transitions,
  };
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

async function benchAutoRelease(iterations: number): Promise<{
  medianMs: number;
  p95Ms: number;
  counters: IoCounters;
  rssMb: number;
}> {
  const appCount = 15;
  const releasesPerApp = 10; // 150 total releases
  const apps = Array.from({ length: appCount }, (_, i) => makeApp(`app${String(i).padStart(2, "0")}`, { autoPromote: true }));
  const now = () => "2026-06-10T12:00:00.000Z";

  const times: number[] = [];
  let lastCounters: IoCounters = { recordReads: 0, recordScans: 0, launchReads: 0, proposalReads: 0, proposalLists: 0 };

  for (let iter = 0; iter < iterations + 1; iter++) {
    const dir = mkdtempSync(join(tmpdir(), "halyard-bench-ar-"));
    try {
      const stateDir = join(dir, "state");
      const rawBackend = makeGitBackend({ stateDir });
      const flagClient = new FlagFileClient(stateDir, now);
      mkdirSync(join(stateDir, "health"), { recursive: true });
      mkdirSync(join(stateDir, "rollouts"), { recursive: true });

      let expectedStaged = 0;
      let expectedAdvanced = 0;
      let expectedComplete = 0;
      let expectedSharedSkipped = 0;

      for (const app of apps) {
        const slug = app.app.slug;
        // Release 0: first launch (done by hand)
        const firstRel = makeRelease({
          slug,
          version: "1.0.0",
          state: "live",
          flag: `launch.${slug}.first`,
          taggedAt: "2026-06-01T00:00:00.000Z",
          liveAt: "2026-06-01T01:00:00.000Z",
        });
        await rawBackend.records.write(firstRel);
        recordFirstLaunch({
          stateDir,
          app: slug,
          release: firstRel,
          by: "owner",
          now: () => "2026-06-01T02:00:00.000Z",
        });

        for (let r = 1; r < releasesPerApp; r++) {
          const version = `1.${r}.0`;
          const shared = r === 8 || r === 9;
          const flag = shared ? `launch.${slug}.shared` : `launch.${slug}.feat${r}`;
          await flagClient.ensureFlag(flag);

          if (shared) {
            const rel = makeRelease({
              slug,
              version,
              state: "uploaded",
              flag,
              taggedAt: "2026-06-05T00:00:00.000Z",
            });
            await rawBackend.records.write(rel);
            expectedSharedSkipped++;
          } else if (r % 3 === 1) {
            // Dark at rest → should stage at 10%
            const rel = makeRelease({
              slug,
              version,
              state: "uploaded",
              flag,
              taggedAt: "2026-06-05T00:00:00.000Z",
            });
            await rawBackend.records.write(rel);
            expectedStaged++;
          } else if (r % 3 === 2) {
            // Staged at 10%, soaked + healthy → should advance to 50%
            const rel = makeRelease({
              slug,
              version,
              state: "staged",
              flag,
              taggedAt: "2026-06-05T00:00:00.000Z",
            });
            await rawBackend.records.write(rel);
            writeFileSync(
              join(stateDir, "rollouts", `${rel.release_id}.json`),
              JSON.stringify({
                release_id: rel.release_id,
                app: slug,
                status: "active",
                stage_index: 0,
                percent: 10,
                stage_started_at: "2026-06-10T09:00:00.000Z",
                events: [{ at: "2026-06-10T09:00:00.000Z", event: "staged", detail: "10%" }],
              }),
            );
            writeFileSync(
              join(stateDir, "health", `${rel.release_id}.json`),
              JSON.stringify({ crash_free_users_pct: 99.8, sessions: 500 }),
            );
            expectedAdvanced++;
          } else {
            // Live at 100%, watched > 60m → should complete
            const rel = makeRelease({
              slug,
              version,
              state: "live",
              flag,
              taggedAt: "2026-06-05T00:00:00.000Z",
              liveAt: "2026-06-10T09:00:00.000Z",
            });
            await rawBackend.records.write(rel);
            writeFileSync(
              join(stateDir, "rollouts", `${rel.release_id}.json`),
              JSON.stringify({
                release_id: rel.release_id,
                app: slug,
                status: "active",
                stage_index: 2,
                percent: 100,
                stage_started_at: "2026-06-10T08:00:00.000Z",
                live_at: "2026-06-10T09:00:00.000Z",
                events: [{ at: "2026-06-10T09:00:00.000Z", event: "live", detail: "100%" }],
              }),
            );
            writeFileSync(
              join(stateDir, "health", `${rel.release_id}.json`),
              JSON.stringify({ crash_free_users_pct: 99.9, sessions: 1000 }),
            );
            expectedComplete++;
          }
        }
      }

      const { backend, counters } = wrapCountingBackend(rawBackend);
      const t0 = performance.now();
      const report = await runAutoRelease({
        backend,
        stateDir,
        apps,
        flagClient,
        rollout: new RecordOnlyRolloutDriver(),
        health: new FileHealthSource(stateDir),
        notifier: noopNotifier,
        now,
      });
      const dt = performance.now() - t0;

      // Strict correctness assertions
      assert.equal(report.errors.length, 0, "auto-release must have 0 errors");
      const stagedCount = report.actions.filter((a) => a.action === "staged").length;
      const advancedCount = report.actions.filter((a) => a.action === "advanced").length;
      const completeCount = report.actions.filter((a) => a.action === "complete").length;
      const sharedSkippedCount = report.skipped.filter((s) => s.reason.includes("flag shared")).length;

      assert.equal(stagedCount, expectedStaged, "staged action count mismatch");
      assert.equal(advancedCount, expectedAdvanced, "advanced action count mismatch");
      assert.equal(completeCount, expectedComplete, "complete action count mismatch");
      assert.equal(sharedSkippedCount, expectedSharedSkipped, "shared-flag skip count mismatch");

      // Spot-check state persistence
      const sampleStaged = await rawBackend.records.read("rel_app00_web_1.1.0");
      assert.equal(sampleStaged?.state, "staged");
      assert.equal(readRollout(stateDir, "rel_app00_web_1.1.0")?.percent, 10);
      assert.equal(readRollout(stateDir, "rel_app00_web_1.2.0")?.percent, 50);
      assert.equal(readRollout(stateDir, "rel_app00_web_1.3.0")?.status, "complete");
      const sampleShared = await rawBackend.records.read("rel_app00_web_1.8.0");
      assert.equal(sampleShared?.state, "uploaded");

      if (iter > 0) {
        times.push(dt);
        lastCounters = counters;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  times.sort((a, b) => a - b);
  return {
    medianMs: percentile(times, 50),
    p95Ms: percentile(times, 95),
    counters: lastCounters,
    rssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
  };
}

async function benchFullReconcile(iterations: number): Promise<{
  medianMs: number;
  p95Ms: number;
  counters: IoCounters;
  rssMb: number;
}> {
  const org = makeOrg();
  const appCount = 25;
  const releasesPerApp = 10; // 250 releases
  const apps = Array.from({ length: appCount }, (_, i) => makeApp(`svc${String(i).padStart(2, "0")}`));
  const now = () => "2026-07-15T12:00:00.000Z";

  const prevSelfHost = process.env.HALYARD_SELF_HOST;
  const prevSentry = process.env.SENTRY_AUTH_TOKEN;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.HALYARD_SELF_HOST = "1";
  delete process.env.SENTRY_AUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;

  const times: number[] = [];
  let lastCounters: IoCounters = { recordReads: 0, recordScans: 0, launchReads: 0, proposalReads: 0, proposalLists: 0 };

  try {
    for (let iter = 0; iter < iterations + 1; iter++) {
      const dir = mkdtempSync(join(tmpdir(), "halyard-bench-fr-"));
      try {
        const stateDir = join(dir, "state");
        const canonDir = join(dir, "canon");
        mkdirSync(canonDir, { recursive: true });
        const rawBackend = makeGitBackend({ stateDir, canonDir });
        const flagClient = new FlagFileClient(stateDir, now);

        let expectedPromoted = 0;
        let expectedGraduations = 0;
        let expectedFanouts = 0;
        let expectedRejections = 0;

        for (const app of apps) {
          const slug = app.app.slug;
          for (let r = 0; r < releasesPerApp; r++) {
            const version = `2.${r}.0`;
            const flag = `launch.${slug}.f${r}`;
            if (r < 4) {
              // Live for 45 days → triggers graduation proposal
              await flagClient.setState(flag, true);
              const rel = makeRelease({
                slug,
                version,
                state: "live",
                flag,
                taggedAt: "2026-05-01T00:00:00.000Z",
                liveAt: "2026-05-01T01:00:00.000Z",
              });
              await rawBackend.records.write(rel);
              expectedGraduations++;
            } else if (r < 6) {
              // Uploaded with flag ON + launch → reconciles to live + triggers publicity fanout!
              await flagClient.setState(flag, true);
              const baseRel = makeRelease({
                slug,
                version,
                state: "uploaded",
                flag,
                taggedAt: "2026-07-14T00:00:00.000Z",
              });
              let launch = newLaunch({
                app: slug,
                feature: `f${r}`,
                title: `Feature ${r}`,
                narrativeSeed: `Narrative for ${slug} f${r}`,
                announcePolicy: "per_surface",
                tier: "standard",
                flag,
                createdBy: "bench",
                createdAt: "2026-07-14T00:00:00.000Z",
              });
              launch = linkRelease(launch, baseRel.release_id);
              const bound = bindReleaseToLaunch(baseRel, launch);
              await rawBackend.launches.write(launch);
              await rawBackend.records.write(bound);
              expectedPromoted++;
              expectedFanouts++;
            } else if (r === 6) {
              // Rejected → triggers rejection response proposal
              const rel = makeRelease({
                slug,
                version,
                state: "rejected",
                flag: null,
                taggedAt: "2026-07-10T00:00:00.000Z",
              });
              await rawBackend.records.write(rel);
              expectedRejections++;
            } else {
              // Stable live (< 30 days) → steady-state no-op
              await flagClient.setState(flag, true);
              const rel = makeRelease({
                slug,
                version,
                state: "live",
                flag,
                taggedAt: "2026-07-10T00:00:00.000Z",
                liveAt: "2026-07-10T01:00:00.000Z",
              });
              await rawBackend.records.write(rel);
            }
          }
        }

        const { backend, counters } = wrapCountingBackend(rawBackend);
        const t0 = performance.now();
        const report = await runFullReconcile({
          org,
          apps,
          backend,
          stateDir,
          canonDir,
          now,
        });
        const dt = performance.now() - t0;

        // Strict correctness assertions
        assert.equal(report.reconcile.scanned, appCount * releasesPerApp, "scanned count mismatch");
        assert.equal(report.reconcile.applied.length, expectedPromoted, "applied transition count mismatch");
        assert.equal(report.reconcile.errors.length, 0, "reconcile errors must be 0");
        assert.equal(report.graduationProposals, expectedGraduations, "graduation proposals count mismatch");
        assert.equal(report.publicityFanouts, expectedFanouts, "publicity fanouts count mismatch");
        assert.equal(report.rejectionProposals, expectedRejections, "rejection proposals count mismatch");

        if (iter > 0) {
          times.push(dt);
          lastCounters = counters;
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevSelfHost === undefined) delete process.env.HALYARD_SELF_HOST;
    else process.env.HALYARD_SELF_HOST = prevSelfHost;
    if (prevSentry !== undefined) process.env.SENTRY_AUTH_TOKEN = prevSentry;
    if (prevAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropic;
  }

  times.sort((a, b) => a - b);
  return {
    medianMs: percentile(times, 50),
    p95Ms: percentile(times, 95),
    counters: lastCounters,
    rssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
  };
}

async function benchRenovate(iterations: number): Promise<{
  medianMs: number;
  p95Ms: number;
  counters: IoCounters;
  rssMb: number;
}> {
  const appCount = 25;
  const apps = Array.from({ length: appCount }, (_, i) => makeApp(`dep${String(i).padStart(2, "0")}`));
  const now = () => "2026-07-15T12:00:00.000Z";

  const times: number[] = [];
  let lastCounters: IoCounters = { recordReads: 0, recordScans: 0, launchReads: 0, proposalReads: 0, proposalLists: 0 };

  for (let iter = 0; iter < iterations + 1; iter++) {
    const dir = mkdtempSync(join(tmpdir(), "halyard-bench-ren-"));
    try {
      const stateDir = join(dir, "state");
      const rawBackend = makeGitBackend({ stateDir });

      // Seed 250 existing proposals on disk (10 per app: 4 stale dependency_update, 3 active, 3 other)
      for (const app of apps) {
        const slug = app.app.slug;
        for (let k = 0; k < 4; k++) {
          const p: Proposal = {
            proposal_id: `prop_dep_${slug}_stale${k}`,
            kind: "dependency_update",
            app: slug,
            severity: "high",
            title: `Stale dep ${k}`,
            body: "No longer open",
            status: "open",
            created_at: "2026-07-01T00:00:00.000Z",
          };
          await rawBackend.proposals.write(p);
        }
        for (let k = 0; k < 3; k++) {
          const p: Proposal = {
            proposal_id: `prop_dep_${slug}_active${k}`,
            kind: "dependency_update",
            app: slug,
            severity: "high",
            title: `Active dep ${k}`,
            body: "Still open",
            status: "open",
            created_at: "2026-07-01T00:00:00.000Z",
          };
          await rawBackend.proposals.write(p);
        }
        for (let k = 0; k < 3; k++) {
          const p: Proposal = {
            proposal_id: `prop_other_${slug}_${k}`,
            kind: "flag_removal",
            app: slug,
            title: `Other ${k}`,
            body: "Unrelated proposal",
            status: "open",
            created_at: "2026-07-01T00:00:00.000Z",
          };
          await rawBackend.proposals.write(p);
        }
      }

      const provider: DependencyUpdateProvider = {
        async listUpdates(slug): Promise<DependencyUpdate[]> {
          return [
            { id: "patch1", name: "pkg-a", from: "1.0.0", to: "1.0.1", updateType: "patch", pr: 101 },
            { id: "patch2", name: "pkg-b", from: "2.0.0", to: "2.0.1", updateType: "patch", pr: 102 },
            { id: "active0", name: "pkg-c", from: "1.0.0", to: "2.0.0", updateType: "major", pr: 103 },
            { id: "active1", name: "pkg-d", from: "1.0.0", to: "2.0.0", updateType: "major", pr: 104 },
            { id: "active2", name: "pkg-e", from: "1.0.0", to: "2.0.0", updateType: "major", pr: 105 },
            { id: `new_${slug}`, name: "pkg-f", from: "3.0.0", to: "4.0.0", updateType: "major", pr: 106 },
          ];
        },
      };
      const mergedCalls: string[] = [];
      const mergeClient: MergeClient = {
        async merge(repo, pr) {
          mergedCalls.push(`${repo}#${pr}`);
        },
      };

      const { backend, counters } = wrapCountingBackend(rawBackend);
      const t0 = performance.now();
      const result = await runRenovate({
        backend,
        apps,
        provider,
        mergeClient,
        notifier: noopNotifier,
        now,
      });
      const dt = performance.now() - t0;

      // Strict correctness assertions
      assert.equal(result.errors.length, 0, "renovate errors must be 0");
      assert.equal(result.skipped.length, 0, "renovate skipped must be 0");
      assert.equal(result.merged.length, appCount * 2, "merged count mismatch");
      assert.equal(result.proposed.length, appCount, "newly proposed count mismatch");
      assert.equal(mergedCalls.length, appCount * 2, "mergeClient call count mismatch");

      const allAfter = await rawBackend.proposals.list();
      const resolvedStale = allAfter.filter((p) => p.proposal_id.includes("_stale") && p.status === "resolved").length;
      const openActive = allAfter.filter((p) => p.proposal_id.includes("_active") && p.status === "open").length;
      const openOther = allAfter.filter((p) => p.kind === "flag_removal" && p.status === "open").length;
      assert.equal(resolvedStale, appCount * 4, "stale dependency proposals must be resolved");
      assert.equal(openActive, appCount * 3, "active dependency proposals must stay open");
      assert.equal(openOther, appCount * 3, "unrelated proposals must stay open");

      if (iter > 0) {
        times.push(dt);
        lastCounters = counters;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  times.sort((a, b) => a - b);
  return {
    medianMs: percentile(times, 50),
    p95Ms: percentile(times, 95),
    counters: lastCounters,
    rssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
  };
}

async function main(): Promise<void> {
  const iterations = Number(process.env.HALYARD_BENCH_ITERS ?? "3");

  const ar = await benchAutoRelease(iterations);
  const fr = await benchFullReconcile(iterations);
  const ren = await benchRenovate(iterations);

  const summary = {
    iterations,
    benchmarks: {
      "auto-release": {
        medianMs: Number(ar.medianMs.toFixed(2)),
        p95Ms: Number(ar.p95Ms.toFixed(2)),
        recordReads: ar.counters.recordReads,
        recordScans: ar.counters.recordScans,
        rssMb: ar.rssMb,
        ceilingMs: CEILINGS["auto-release"].medianMs,
      },
      "full-reconcile": {
        medianMs: Number(fr.medianMs.toFixed(2)),
        p95Ms: Number(fr.p95Ms.toFixed(2)),
        recordReads: fr.counters.recordReads,
        recordScans: fr.counters.recordScans,
        proposalLists: fr.counters.proposalLists,
        rssMb: fr.rssMb,
        ceilingMs: CEILINGS["full-reconcile"].medianMs,
      },
      renovate: {
        medianMs: Number(ren.medianMs.toFixed(2)),
        p95Ms: Number(ren.p95Ms.toFixed(2)),
        proposalLists: ren.counters.proposalLists,
        proposalReads: ren.counters.proposalReads,
        rssMb: ren.rssMb,
        ceilingMs: CEILINGS.renovate.medianMs,
      },
    },
  };

  console.log(JSON.stringify(summary, null, 2));

  // Enforce regression ceilings
  const failures: string[] = [];
  if (ar.medianMs > CEILINGS["auto-release"].medianMs) {
    failures.push(`auto-release median ${ar.medianMs.toFixed(2)}ms > ceiling ${CEILINGS["auto-release"].medianMs}ms`);
  }
  if (
    CEILINGS["auto-release"].maxRecordReads !== undefined &&
    ar.counters.recordReads > CEILINGS["auto-release"].maxRecordReads
  ) {
    failures.push(
      `auto-release recordReads ${ar.counters.recordReads} > ceiling ${CEILINGS["auto-release"].maxRecordReads}`,
    );
  }
  if (fr.medianMs > CEILINGS["full-reconcile"].medianMs) {
    failures.push(`full-reconcile median ${fr.medianMs.toFixed(2)}ms > ceiling ${CEILINGS["full-reconcile"].medianMs}ms`);
  }
  if (
    CEILINGS["full-reconcile"].maxRecordReads !== undefined &&
    fr.counters.recordReads > CEILINGS["full-reconcile"].maxRecordReads
  ) {
    failures.push(
      `full-reconcile recordReads ${fr.counters.recordReads} > ceiling ${CEILINGS["full-reconcile"].maxRecordReads}`,
    );
  }
  if (ren.medianMs > CEILINGS.renovate.medianMs) {
    failures.push(`renovate median ${ren.medianMs.toFixed(2)}ms > ceiling ${CEILINGS.renovate.medianMs}ms`);
  }
  if (
    CEILINGS.renovate.maxProposalLists !== undefined &&
    ren.counters.proposalLists > CEILINGS.renovate.maxProposalLists
  ) {
    failures.push(`renovate proposalLists ${ren.counters.proposalLists} > ceiling ${CEILINGS.renovate.maxProposalLists}`);
  }

  if (failures.length > 0) {
    console.error("BENCHMARK CEILING VIOLATIONS:\n" + failures.map((f) => `  - ${f}`).join("\n"));
    process.exit(1);
  }
}

await main();
