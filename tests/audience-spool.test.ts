// tests/audience-spool.test.ts — frozen Wave 3 oracle for zero-daemon local spool mode on AudiencePublisher.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudiencePublisher } from "../src/halyard/index.js";

const SECRET_TOKEN = "test_fake_audience_token_spool_7788";

let spoolDir: string;

beforeEach(() => {
  spoolDir = mkdtempSync(join(tmpdir(), "halyard-spool-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(spoolDir, { recursive: true, force: true });
});

describe("AudiencePublisher zero-daemon local spool mode (Wave 3 unified outbound spine)", () => {
  it("writes an idempotent, review-only audience.outbound_spool.v1 card without network calls or token leaks", async () => {
    const neverFetch = vi.fn(async () => {
      throw new Error("should not call fetch in pure spool mode");
    }) as unknown as typeof fetch;

    const pub = new AudiencePublisher({
      spoolDir,
      fetchImpl: neverFetch,
      channelMap: { social_x: "x", social_linkedin: "linkedin" },
    });
    const ref = { kind: "env", name: "UNUSED" } as never;

    const res1 = await pub.publish(
      "social_x",
      { channel: "social_x", title: "OwnGround 0.4.0", body: "Shipped CYB-10 readiness pack.", surface: "web" },
      ref,
      { releaseId: "rel_og_0.4.0", workItems: ["adbarc92/ownground#15"] },
    );
    expect(res1.target).toBe("audience");
    expect(neverFetch).not.toHaveBeenCalled();

    // Replay of identical release + channel overwrites/dedupes deterministically to 1 spool card
    await pub.publish(
      "social_x",
      { channel: "social_x", title: "OwnGround 0.4.0", body: "Shipped CYB-10 readiness pack.", surface: "web" },
      ref,
      { releaseId: "rel_og_0.4.0", workItems: ["adbarc92/ownground#15"] },
    );

    const files = readdirSync(spoolDir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const raw = readFileSync(join(spoolDir, files[0]!), "utf8");
    expect(raw).not.toContain(SECRET_TOKEN);

    const card = JSON.parse(raw) as Record<string, unknown>;
    expect(card.schema).toBe("audience.outbound_spool.v1");
    expect(card.publishMode).toBe("review");
    expect(card.generate).toBe(false);
    expect(card.platforms).toEqual(["x"]);
    expect(card.idempotencyKey).toBe("halyard:rel_og_0.4.0:social_x");
    expect(card.externalRef).toEqual({
      source: "halyard",
      workItemId: "adbarc92/ownground#15",
      releaseId: "rel_og_0.4.0",
    });
    expect(typeof card.contentSha256).toBe("string");
    expect((card.contentSha256 as string).length).toBe(64);
  });

  it("falls back to local spoolDir when fallbackToSpool is enabled and local Audience HTTP daemon is stopped", async () => {
    const downFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED 127.0.0.1:8080");
    }) as unknown as typeof fetch;

    const pub = new AudiencePublisher({
      url: "http://localhost:8080/ingest",
      token: SECRET_TOKEN,
      spoolDir,
      fallbackToSpool: true,
      fetchImpl: downFetch,
    });
    const ref = { kind: "env", name: "UNUSED" } as never;

    const res = await pub.publish(
      "bluesky",
      { channel: "bluesky", title: "FlipScan 1.1", body: "Added eBay fee breakdown.", surface: "web" },
      ref,
      { releaseId: "rel_fs_1.1", workItems: ["adbarc92/flipscan#9"] },
    );
    expect(res.target).toBe("audience");
    expect(downFetch).toHaveBeenCalledTimes(1);

    const files = readdirSync(spoolDir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const raw = readFileSync(join(spoolDir, files[0]!), "utf8");
    expect(raw).not.toContain(SECRET_TOKEN);
  });
});
