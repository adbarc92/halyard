// tests/audience-publisher.test.ts — frozen oracle for Issue #11 (AudiencePublisher).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AudiencePublisher,
  FileNotifier,
  FilePublisher,
  HttpPublisher,
  TemplateDrafter,
  appendTransition,
  envSecretStore,
  firePublicity,
  makeGitBackend,
  makePublisher,
  newLaunch,
  newRelease,
  setSecretStore,
  type OrgConfig,
} from "../src/halyard/index.js";
import { assertOffline, liveVarsSet } from "../scripts/smoke/lap.js";

const SECRET_TOKEN = "aud_live_super_secret_token_99118822";
const INGEST_URL = "https://audience.example.test/api/v1/ingest";

function makeOrg(): OrgConfig {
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
      blog: {
        class: "owned",
        gate: "auto",
        publish: { type: "http", endpoint_ref: "SECRET:BLOG_PUBLISH_URL" as never },
      },
    },
    defaults: { announce_policy: "per_surface" },
  };
}

let stateDir: string;
const now = () => "2026-12-14T12:00:00.000Z";

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "halyard-aud-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  setSecretStore(envSecretStore);
  delete process.env.AUDIENCE_INGEST_URL;
  delete process.env.AUDIENCE_INGEST_TOKEN;
  delete process.env.HALYARD_LIVE_PUBLISH;
  delete process.env.HALYARD_PUBLISH_ARMED;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("AudiencePublisher (issue #11)", () => {
  it("POSTs exact body, URL, Authorization header, and release+channel Idempotency-Key", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ id: "post_123", url: "https://audience.example.test/posts/post_123" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const pub = new AudiencePublisher({ url: INGEST_URL, token: SECRET_TOKEN, fetchImpl: fakeFetch });
    const ref = { kind: "env", name: "BLOG_PUBLISH_URL" } as never;

    const res = await pub.publish(
      "blog",
      { channel: "blog", title: "Release 1.2.0", body: "Shipped faster search.", surface: "web" },
      ref,
      {
        launchId: "launch_aurora_search",
        releaseId: "rel_aurora_web_1.2.0",
        workItems: ["org/repo#42"],
      },
    );

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(INGEST_URL);
    expect(call.init.method).toBe("POST");

    const headers = new Headers(call.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${SECRET_TOKEN}`);
    expect(headers.get("content-type")).toBe("application/json");
    const idem1 = headers.get("idempotency-key");
    expect(idem1).toBeTruthy();
    expect(idem1).toContain("rel_aurora_web_1.2.0");
    expect(idem1).toContain("blog");
    expect(idem1).not.toContain("release_1_2_0");

    const body = JSON.parse(String(call.init.body));
    expect(body).toEqual({
      text: expect.stringContaining("Shipped faster search."),
      platforms: ["blog"],
      publishMode: "review",
      generate: false,
      externalRef: {
        source: "halyard",
        workItemId: "org/repo#42",
        releaseId: "rel_aurora_web_1.2.0",
      },
    });
    expect(JSON.stringify(res)).not.toContain(SECRET_TOKEN);
    expect(res.target).toBe("audience");

    // Changing only the title must keep the exact same Idempotency-Key (built from releaseId + channel).
    await pub.publish(
      "blog",
      { channel: "blog", title: "Completely Different Title", body: "Shipped faster search.", surface: "web" },
      ref,
      {
        launchId: "launch_aurora_search",
        releaseId: "rel_aurora_web_1.2.0",
        workItems: ["org/repo#42"],
      },
    );
    const idem2 = new Headers(calls[1]!.init.headers).get("idempotency-key");
    expect(idem2).toBe(idem1);
  });

  it("sends one post listing all work items when a release has more than one", async () => {
    const calls: Array<{ body: Record<string, unknown> }> = [];
    const fakeFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push({ body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: "post_multi" }), { status: 200 });
    }) as unknown as typeof fetch;

    const pub = new AudiencePublisher({ url: INGEST_URL, token: SECRET_TOKEN, fetchImpl: fakeFetch });
    await pub.publish(
      "blog",
      { channel: "blog", title: "v2.0", body: "Big release.", surface: "web" },
      { kind: "env", name: "BLOG_PUBLISH_URL" } as never,
      {
        launchId: "launch_aurora_v2",
        releaseId: "rel_aurora_web_2.0.0",
        workItems: ["org/repo#10", "org/repo#20", "org/repo#30"],
      },
    );

    expect(calls).toHaveLength(1);
    const body = calls[0]!.body;
    expect(body.text).toContain("org/repo#10");
    expect(body.text).toContain("org/repo#20");
    expect(body.text).toContain("org/repo#30");
    expect(body.externalRef).toEqual({
      source: "halyard",
      workItemId: "org/repo#10",
      releaseId: "rel_aurora_web_2.0.0",
    });
  });

  it("throws an error containing the status code on non-2xx and never leaks the token", async () => {
    const fakeFetch = vi.fn(async () => {
      return new Response(`unauthorized for ${SECRET_TOKEN}`, { status: 401 });
    }) as unknown as typeof fetch;

    const pub = new AudiencePublisher({ url: INGEST_URL, token: SECRET_TOKEN, fetchImpl: fakeFetch });
    let caught: Error | undefined;
    try {
      await pub.publish(
        "blog",
        { channel: "blog", title: "v1", body: "hello", surface: "web" },
        { kind: "env", name: "BLOG_PUBLISH_URL" } as never,
        { launchId: "launch_1", releaseId: "rel_1", workItems: ["org/repo#1"] },
      );
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toContain("401");
    expect(caught?.message).not.toContain(SECRET_TOKEN);
  });

  it("firePublicity passes the release id and release work items, and does not mark published on non-2xx", async () => {
    const backend = makeGitBackend({ stateDir, canonDir: join(stateDir, "canon") });
    const launch = newLaunch({
      app: "aurora",
      feature: "search",
      title: "Search",
      narrativeSeed: "Instant search",
      announcePolicy: "per_surface",
      tier: "standard",
      flag: "launch.aurora.search",
      createdBy: "test",
      createdAt: now(),
      workItems: ["org/repo#999"],
    });
    let rel = newRelease({
      releaseId: "rel_aurora_web_1.5.0",
      app: "aurora",
      surface: "web",
      version: "1.5.0",
    });
    rel = {
      ...rel,
      launch_id: launch.launch_id,
      flag: launch.flag ?? null,
      external_refs: { ...rel.external_refs, work_items: ["org/repo#101", "org/repo#102"] },
    };
    rel = appendTransition(rel, "built", "test", now);
    rel = appendTransition(rel, "tested", "test", now);
    rel = appendTransition(rel, "uploaded", "test", now);
    rel = appendTransition(rel, "live", "test", now);

    await backend.launches.write({ ...launch, releases: [rel.release_id] });
    await backend.records.write(rel);

    const org = makeOrg();
    const apps = [{ app: { slug: "aurora", name: "Aurora" }, channels: { enabled: ["blog"], overrides: {} } }] as never;
    const logs: string[] = [];

    // 1. Failing 503: must NOT mark announced, must NOT leak token.
    const failFetch = vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const failPub = new AudiencePublisher({ url: INGEST_URL, token: SECRET_TOKEN, fetchImpl: failFetch });
    const failRes = await firePublicity({
      org,
      apps,
      drafter: new TemplateDrafter(),
      publisher: failPub,
      notifier: new FileNotifier(stateDir, now),
      voiceCanon: [],
      backend,
      now,
      log: (m) => logs.push(m),
    });

    expect(failRes).toHaveLength(1);
    expect(failRes[0]!.complete).toBe(false);
    expect(failRes[0]!.outcomes[0]!.action).toBe("skipped");
    expect(failRes[0]!.outcomes[0]!.retryable).toBe(true);
    expect(failRes[0]!.outcomes[0]!.detail).toContain("503");
    expect(JSON.stringify(failRes)).not.toContain(SECRET_TOKEN);
    expect(logs.join("\n")).not.toContain(SECRET_TOKEN);
    expect((await backend.ledger.readAnnounced(launch.launch_id)).size).toBe(0);

    // 2. Succeeding 201: receives releaseId + release work_items and marks announced.
    const sentBodies: Array<Record<string, unknown>> = [];
    const okFetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ id: "p1" }), { status: 201 });
    }) as unknown as typeof fetch;
    const okPub = new AudiencePublisher({ url: INGEST_URL, token: SECRET_TOKEN, fetchImpl: okFetch });
    const okRes = await firePublicity({
      org,
      apps,
      drafter: new TemplateDrafter(),
      publisher: okPub,
      notifier: new FileNotifier(stateDir, now),
      voiceCanon: [],
      backend,
      now,
    });

    expect(okRes[0]!.complete).toBe(true);
    expect(okRes[0]!.outcomes[0]!.action).toBe("published");
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]!.externalRef).toEqual({
      source: "halyard",
      workItemId: "org/repo#101",
      releaseId: "rel_aurora_web_1.5.0",
    });
    expect(String(sentBodies[0]!.text)).toContain("org/repo#101");
    expect(String(sentBodies[0]!.text)).toContain("org/repo#102");
  });
});

describe("makePublisher selection with AUDIENCE_INGEST_*", () => {
  it("selects AudiencePublisher only when BOTH AUDIENCE_INGEST_URL and AUDIENCE_INGEST_TOKEN are set", () => {
    setSecretStore({
      get: (n) =>
        n === "AUDIENCE_INGEST_URL"
          ? INGEST_URL
          : n === "AUDIENCE_INGEST_TOKEN"
            ? SECRET_TOKEN
            : undefined,
    });
    expect(makePublisher(makeOrg(), stateDir, now)).toBeInstanceOf(AudiencePublisher);
  });

  it("does NOT select AudiencePublisher when only AUDIENCE_INGEST_URL is set", () => {
    setSecretStore({ get: (n) => (n === "AUDIENCE_INGEST_URL" ? INGEST_URL : undefined) });
    expect(makePublisher(makeOrg(), stateDir, now)).toBeInstanceOf(FilePublisher);
  });

  it("does NOT select AudiencePublisher when only AUDIENCE_INGEST_TOKEN is set", () => {
    setSecretStore({ get: (n) => (n === "AUDIENCE_INGEST_TOKEN" ? SECRET_TOKEN : undefined) });
    expect(makePublisher(makeOrg(), stateDir, now)).toBeInstanceOf(FilePublisher);
  });

  it("leaves HttpPublisher selection unchanged when AUDIENCE_INGEST_* are incomplete and publishing is armed", () => {
    process.env.HALYARD_PUBLISH_ARMED = "1";
    setSecretStore({
      get: (n) =>
        n === "AUDIENCE_INGEST_URL"
          ? INGEST_URL
          : n === "BLOG_PUBLISH_URL"
            ? "https://cms.example.test/publish"
            : undefined,
    });
    expect(makePublisher(makeOrg(), stateDir, now)).toBeInstanceOf(HttpPublisher);
  });
});

describe("smoke:lap refuses when AUDIENCE_INGEST_* are set", () => {
  it.each(["AUDIENCE_INGEST_URL", "AUDIENCE_INGEST_TOKEN"])(
    "refuses when %s is set, naming the variable but not its value",
    (name) => {
      const env = { PATH: "p", [name]: SECRET_TOKEN };
      expect(liveVarsSet(env)).toEqual([name]);
      expect(() => assertOffline(env)).toThrow(name);
      expect(() => assertOffline(env)).not.toThrow(SECRET_TOKEN);
    },
  );
});
