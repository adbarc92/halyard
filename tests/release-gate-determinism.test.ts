import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateAppConfig, validateOrgConfig } from "../src/halyard/config/loader.js";
import type { Launch } from "../src/halyard/contracts/launch.schema.js";
import type { Proposal } from "../src/halyard/contracts/proposal.schema.js";
import { ReleaseSchema, dedupKey, type Release } from "../src/halyard/contracts/release.schema.js";
import { evaluateHealth } from "../src/halyard/coordinator/auto-release.js";
import { buildGate, testGate } from "../src/halyard/coordinator/gates.js";
import type { Backend } from "../src/halyard/coordinator/ports.js";
import { appendTransition, newRelease } from "../src/halyard/coordinator/record-store.js";
import { LEGAL_TRANSITIONS, applyTransition, isTerminal } from "../src/halyard/coordinator/state-machine.js";
import { issueLicense, loadEntitlement, verifyLicense } from "../src/halyard/licensing/license.js";
import { triageAllApps } from "../src/halyard/orchestration/full-reconcile.js";

describe("M3 L4 release-gate determinism & hardening", () => {
  const now = () => "2026-12-25T00:00:00.000Z";

  it("dead is strictly terminal and applyTransition never mutates on duplicate or illegal edges", () => {
    expect(LEGAL_TRANSITIONS.dead).toEqual([]);
    expect(isTerminal("dead")).toBe(true);

    let rel = newRelease({ releaseId: "rel_det_web_1.0.0", app: "det", surface: "web", version: "1.0.0" });
    rel = appendTransition(rel, "tagged", "ci", now);
    const deadOutcome = applyTransition(rel, "dead", "ci", now);
    expect(deadOutcome.applied).toBe(true);
    const deadRel = deadOutcome.release;

    const dup = applyTransition(deadRel, "dead", "ci", now);
    expect(dup.applied).toBe(false);
    if (!dup.applied) expect(dup.reason).toBe("duplicate");
    expect(dup.release).toBe(deadRel);

    const ill = applyTransition(deadRel, "live", "flag-poll", now);
    expect(ill.applied).toBe(false);
    if (!ill.applied) expect(ill.reason).toBe("illegal");
    expect(ill.release).toBe(deadRel);
  });

  it("buildGate, testGate, and evaluateHealth are deterministic and fail closed on missing telemetry", () => {
    expect(buildGate(true)).toEqual({ pass: true, to: "built" });
    expect(buildGate(false).to).toBe("dead");
    expect(testGate({ exitCode: 0, command: { command: "npm test", exitCode: 0, stdout: "", stderr: "" } })).toEqual({
      pass: true,
      to: "tested",
    });
    expect(testGate({ exitCode: 1, command: { command: "npm test", exitCode: 1, stdout: "", stderr: "fail" } }).to).toBe(
      "dead",
    );

    const cfg = { min_sessions: 100, crash_free_users_pct_min: 99.5 };
    expect(evaluateHealth(null, cfg).verdict).toBe("unknown");
    expect(evaluateHealth({ crash_free_users_pct: 100, sessions: 99 }, cfg).verdict).toBe("unknown");
    expect(evaluateHealth({ crash_free_users_pct: 99.49, sessions: 100 }, cfg).verdict).toBe("fail");
    expect(evaluateHealth({ crash_free_users_pct: 99.5, sessions: 100 }, cfg).verdict).toBe("pass");
  });

  it("ReleaseSchema enforces rollback/re-flip attempt-qualified dedup keys and non-null live flags", () => {
    let rel = newRelease({ releaseId: "rel_det_web_2.0.0", app: "det", surface: "web", version: "2.0.0" });
    rel = { ...rel, flag: "launch.det.v2" };
    for (const to of ["tagged", "built", "tested", "uploaded", "live", "rolled_back", "live"] as const) {
      rel = appendTransition(rel, to, "ci", now);
    }
    const parsed = ReleaseSchema.parse(rel);
    expect(parsed.transitions.at(-1)?.dedup_key).toBe("rel_det_web_2.0.0:live#2");

    expect(() => ReleaseSchema.parse({ ...parsed, flag: null })).toThrow(/non-null flag/i);
    expect(() => ReleaseSchema.parse({ ...parsed, state: "uploaded" })).toThrow(/does not match last transition/i);
  });

  it("verifyLicense and loadEntitlement fail closed on tampered/expired tokens", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const expired = issueLicense(
      {
        licensee: "det",
        tier: "pro",
        features: ["multi-app"],
        issued: "2026-01-01T00:00:00.000Z",
        expires: "2026-06-01T00:00:00.000Z",
      },
      privPem,
    );
    expect(verifyLicense(expired, pubPem, Date.parse("2026-06-01T00:00:00.000Z"))).toBeNull();
    expect(verifyLicense(`${expired}tamper`, pubPem, Date.parse("2026-02-01T00:00:00.000Z"))).toBeNull();

    const ent = loadEntitlement({
      get: (k) => (k === "HALYARD_LICENSE_KEY" ? expired : undefined),
      nowMs: Date.parse("2026-12-25T00:00:00.000Z"),
      publicKeyPem: pubPem,
    });
    expect(ent.tier).toBe("free");
  });

  it("triageAllApps scans and reads release records in a single O(N) pass across all apps", async () => {
    const org = validateOrgConfig({
      version: 1,
      org: { name: "DetOrg" },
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

    const apps = ["alpha", "beta", "gamma", "delta", "epsilon"].map((slug) =>
      validateAppConfig({
        version: 1,
        app: { name: slug, slug },
        version_scheme: { semver: true, tag_pattern: "{surface}-v{version}" },
        flags: {
          provider: "http",
          api_key_ref: `SECRET:FLAG_${slug.toUpperCase()}`,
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
          sentry: { project_ref: `SECRET:SENTRY_${slug.toUpperCase()}`, org: "det" },
          severity_thresholds: { crash_free_users_pct: 99.5 },
          classify: "agent",
        },
        channels: { enabled: ["blog"], overrides: {} },
        launch_defaults: { announce_policy: "per_surface" },
        maintenance: {
          cert_watch: [],
          platform_deadlines: { calendar_ref: "SECRET:CAL" },
          dependencies: { tool: "renovate", automerge: ["patch"] },
        },
      }),
    );

    const store = new Map<string, Release>();
    for (const app of apps) {
      const releaseId = `rel_${app.app.slug}_web_1.0.0`;
      store.set(releaseId, {
        release_id: releaseId,
        launch_id: null,
        app: app.app.slug,
        surface: "web",
        version: "1.0.0",
        state: "live",
        flag: `launch.${app.app.slug}.f1`,
        changelog: [],
        external_refs: {},
        transitions: [
          { to: "tagged", at: "2026-12-01T00:00:00.000Z", by: "ci", dedup_key: dedupKey(releaseId, "tagged") },
          { to: "live", at: "2026-12-02T00:00:00.000Z", by: "flag-poll", dedup_key: dedupKey(releaseId, "live") },
        ],
      });
    }

    let scanCalls = 0;
    let readCalls = 0;
    const proposals = new Map<string, Proposal>();
    const launches = new Map<string, Launch>();
    const backend: Backend = {
      records: {
        async scanIds() {
          scanCalls++;
          return [...store.keys()].sort();
        },
        async read(id) {
          readCalls++;
          return store.get(id) ?? null;
        },
        async write(r) {
          store.set(r.release_id, r);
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

    const prevSentry = process.env.SENTRY_AUTH_TOKEN;
    delete process.env.SENTRY_AUTH_TOKEN;
    try {
      const result = await triageAllApps({
        org,
        apps,
        backend,
        notifier: { async notify() {} },
        now,
        log: () => {},
      });
      expect(result).toEqual([]);
      expect(scanCalls).toBe(1);
      expect(readCalls).toBe(store.size);
    } finally {
      if (prevSentry !== undefined) process.env.SENTRY_AUTH_TOKEN = prevSentry;
    }
  });
});
