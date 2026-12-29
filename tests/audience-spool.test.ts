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

    // HTTP 302 redirect must NOT trigger network-failure spool fallback (must throw HTTP status error)
    const redirectSpool = mkdtempSync(join(tmpdir(), "halyard-spool-redir-"));
    try {
      const redirectFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.redirect !== "manual") {
          throw new TypeError("fetch failed: unexpected redirect");
        }
        return new Response(null, { status: 302, headers: { location: "https://login.example.test" } });
      }) as unknown as typeof fetch;
      const redirPub = new AudiencePublisher({
        url: "http://localhost:8080/ingest",
        token: SECRET_TOKEN,
        spoolDir: redirectSpool,
        fallbackToSpool: true,
        fetchImpl: redirectFetch,
      });
      await expect(
        redirPub.publish("bluesky", { channel: "bluesky", title: "T", body: "B", surface: "web" }, ref, { releaseId: "r302" }),
      ).rejects.toThrow("audience publish to bluesky failed: 302");
      expect(readdirSync(redirectSpool)).toHaveLength(0);

      // Malformed releaseId with header-breaking newline must fail closed without writing a spool card
      await expect(
        redirPub.publish("bluesky", { channel: "bluesky", title: "T", body: "B", surface: "web" }, ref, {
          releaseId: "bad\nrelease",
        }),
      ).rejects.toThrow("invalid Idempotency-Key format");
      expect(readdirSync(redirectSpool)).toHaveLength(0);
    } finally {
      rmSync(redirectSpool, { recursive: true, force: true });
    }
  });
});
