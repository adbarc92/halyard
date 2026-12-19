/**
 * Frozen oracle for Wave 1 Slice 2 — Halyard distribution bridge hardening (G2/G3/G4/G6).
 *
 * Verifies:
 *  - G2: AudiencePublisher fills defaultWorkItem when release/launch workItems is empty
 *  - G4: AudiencePublisher maps Halyard channel names via channelMap & rejects unmapped channels cleanly
 *  - G3: fanOutAnnouncement supports optional reviewBridge for third_party channels while
 *        STILL staging the Halyard Proposal (preserving Invariant #5)
 *  - G6: cloudflarePagesProvider supports optional production_branch while preserving
 *        --branch <ctx.commit> preview default
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AudiencePublisher,
  FileNotifier,
  FilePublisher,
  TemplateDrafter,
  fanOutAnnouncement,
  makeGitBackend,
  newLaunch,
  type OrgConfig,
} from "../src/halyard/index.js";
import { cloudflarePagesProvider } from "../src/halyard/surfaces/deploy/cloudflare.js";
import type { ReleaseContext } from "../src/halyard/surfaces/types.js";

const SECRET_TOKEN = "test_fake_bridge_token_88442211";
const INGEST_URL = "https://audience.example.test/ingest";

function makeOrgWithSocial(): OrgConfig {
  return {
    version: 1,
    org: { name: "TestOrg" },
    coordinator: {
      backend: "git",
      state_dir: "./state",
      reconcile_cron: "*/20 * * * *",
      dedup: true,
    },
    notifications: {
      approval_channel_ref: "SECRET:HALYARD_APPROVAL_WEBHOOK" as OrgConfig["notifications"]["approval_channel_ref"],
    },
    drafting: {
      provider: "anthropic",
      model: "claude-opus-4-8",
      api_key_ref: "SECRET:ANTHROPIC_API_KEY" as OrgConfig["drafting"]["api_key_ref"],
      voice_canon: "./canon/voice/",
    },
    channels: {
      bluesky: {
        class: "third_party",
        gate: "human",
        publish: { type: "manual" },
      },
      reddit: {
        class: "third_party",
        gate: "human",
        publish: { type: "manual" },
      },
    },
    defaults: { announce_policy: "per_surface" },
  };
}

let stateDir: string;
const now = () => "2026-12-19T12:00:00.000Z";

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "halyard-bridge-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(stateDir, { recursive: true, force: true });
});

describe("AudiencePublisher hardening (G2 + G4)", () => {
  it("uses defaultWorkItem when context.workItems is empty", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ id: "p_1" }), { status: 202 });
    }) as unknown as typeof fetch;

    const pub = new AudiencePublisher({
      url: INGEST_URL,
      token: SECRET_TOKEN,
      fetchImpl: fakeFetch,
      defaultWorkItem: "adbarc92/certsprint#1",
    });

    await pub.publish(
      "bluesky",
      { channel: "bluesky", title: "Launch", body: "Live now.", surface: "web" },
      { kind: "env", name: "AUDIENCE_INGEST_URL" } as never,
      { launchId: "launch_cs", releaseId: "rel_certsprint_web_1.0.0", workItems: [] },
    );

    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.externalRef).toEqual({
      source: "halyard",
      workItemId: "adbarc92/certsprint#1",
      releaseId: "rel_certsprint_web_1.0.0",
    });
  });

  it("maps Halyard channel names via channelMap and rejects unmapped channels", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ id: "p_2" }), { status: 202 });
    }) as unknown as typeof fetch;

    const pub = new AudiencePublisher({
      url: INGEST_URL,
      token: SECRET_TOKEN,
      fetchImpl: fakeFetch,
      channelMap: { social_bsky: "bluesky" },
    });

    await pub.publish(
      "social_bsky",
      { channel: "social_bsky", title: "Launch", body: "Hello!", surface: "web" },
      { kind: "env", name: "AUDIENCE_INGEST_URL" } as never,
      { launchId: "launch_cs", releaseId: "rel_cs_1", workItems: ["adbarc92/certsprint#1"] },
    );
    expect(bodies[0]!.platforms).toEqual(["bluesky"]);

    await expect(
      pub.publish(
        "reddit",
        { channel: "reddit", title: "Launch", body: "Hello!", surface: "web" },
        { kind: "env", name: "AUDIENCE_INGEST_URL" } as never,
        { launchId: "launch_cs", releaseId: "rel_cs_1", workItems: ["adbarc92/certsprint#1"] },
      ),
    ).rejects.toThrow(/unmapped|unsupported/i);
    expect(bodies).toHaveLength(1);
  });
});

describe("fanOutAnnouncement reviewBridge for third_party channels (G3)", () => {
  it("stages local Halyard proposal AND forwards supported third_party channels to reviewBridge", async () => {
    const backend = makeGitBackend({ stateDir, canonDir: join(stateDir, "canon") });
    const launch = newLaunch({
      app: "certsprint",
      feature: "v1",
      title: "CertSprint v1.0",
      narrativeSeed: "Spaced repetition for high-stakes exams.",
      announcePolicy: "per_surface",
      tier: "standard",
      flag: "launch.certsprint.v1",
      createdBy: "test",
      createdAt: now(),
      workItems: ["adbarc92/certsprint#1"],
    });

    const forwarded: Array<{ channel: string; releaseId?: string | undefined }> = [];
    const reviewBridge = {
      supportsChannel: (ch: string) => ch === "bluesky",
      publish: vi.fn(async (channel: string, _draft: unknown, _ref: unknown, ctx?: { releaseId?: string | undefined }) => {
        forwarded.push({ channel, releaseId: ctx?.releaseId });
        return { target: "audience", url: "https://audience.example.test/posts/p_9" };
      }),
    };

    const res = await fanOutAnnouncement(
      { scope: "surface", surface: "web", reason: "surface live", releaseId: "rel_certsprint_web_1.0.0", workItems: ["adbarc92/certsprint#1"] },
      launch,
      {
        org: makeOrgWithSocial(),
        enabledChannels: ["bluesky", "reddit"],
        drafter: new TemplateDrafter(),
        publisher: new FilePublisher(stateDir, now),
        reviewBridge,
        notifier: new FileNotifier(stateDir, now),
        voiceCanon: [],
        backend,
        now,
        alreadyAnnounced: new Set(),
      },
    );

    expect(res.complete).toBe(true);
    expect(res.outcomes.map((o) => [o.channel, o.action])).toEqual([
      ["bluesky", "staged"],
      ["reddit", "staged"],
    ]);
    // Both still created local Halyard proposals (Invariant #5 preserved)
    const proposals = await backend.proposals.list();
    expect(proposals.map((p) => p.channel).sort()).toEqual(["bluesky", "reddit"]);
    // Only bluesky was forwarded to Audience reviewBridge
    expect(forwarded).toEqual([{ channel: "bluesky", releaseId: "rel_certsprint_web_1.0.0" }]);
  });
});

describe("cloudflarePagesProvider production_branch (G6)", () => {
  it("defaults to --branch <commit> and uses --branch <production_branch> when configured", async () => {
    const argvCalls: string[][] = [];
    const ctx = {
      commit: "abc1234",
      workdir: stateDir,
      log: () => {},
      runner: {
        run: vi.fn(),
        runArgv: vi.fn(async (_cmd: string, args: string[]) => {
          argvCalls.push(args);
          return { exitCode: 0, stdout: "Deployed https://demo.certsprint.pages.dev\n", stderr: "" };
        }),
      },
    } as unknown as ReleaseContext;

    const previewCfg = cloudflarePagesProvider.configSchema.parse({
      target: "cloudflare_pages",
      project: "certsprint",
    });
    const r1 = await cloudflarePagesProvider.deploy(ctx, { ok: true, outputDir: "dist" }, previewCfg);
    expect(r1.ok).toBe(true);
    expect(argvCalls[0]).toContain("--branch");
    expect(argvCalls[0]![argvCalls[0]!.indexOf("--branch") + 1]).toBe("abc1234");

    const prodCfg = cloudflarePagesProvider.configSchema.parse({
      target: "cloudflare_pages",
      project: "certsprint",
      production_branch: "main",
    });
    const r2 = await cloudflarePagesProvider.deploy(ctx, { ok: true, outputDir: "dist" }, prodCfg);
    expect(r2.ok).toBe(true);
    expect(argvCalls[1]![argvCalls[1]!.indexOf("--branch") + 1]).toBe("main");
  });
});
