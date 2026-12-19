import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { parseFlags } from "../src/halyard/cli-args.js";
import { resolveAppsDir } from "../src/halyard/config/discover.js";
import { ConfigError, loadAppConfig, loadOrgConfig } from "../src/halyard/config/loader.js";
import { SecretRefSchema } from "../src/halyard/config/secret-ref.js";
import { makeGitBackend } from "../src/halyard/coordinator/git-backend.js";
import {
  bindReleaseToLaunch,
  linkRelease,
  newLaunch,
} from "../src/halyard/coordinator/launch-store.js";
import { reconcile } from "../src/halyard/coordinator/reconcile.js";
import {
  appendTransition,
  newRelease,
  readRelease,
  releasePath,
  writeRelease,
} from "../src/halyard/coordinator/record-store.js";
import { isCronDue } from "../src/halyard/coordinator/schedule.js";
import { flagPollSource } from "../src/halyard/coordinator/sources/flag-poll.js";
import { FlagFileClient } from "../src/halyard/flags/file-client.js";
import { runFullReconcile } from "../src/halyard/orchestration/full-reconcile.js";
import {
  FilePublisher,
  HttpPublisher,
  readPublished,
} from "../src/halyard/publicity/publishers.js";
import { makePublisher } from "../src/halyard/publicity/select.js";
import { envSecretStore, setSecretStore } from "../src/halyard/secrets/resolve.js";

const now = () => "2024-02-29T00:00:00.000Z";
const org = loadOrgConfig(resolve("halyard.config.yml"));
const app = loadAppConfig(resolve("apps/aurora/app.yml"));

function uploaded(version = "1.0.0") {
  const releaseId = `rel_aurora_web_${version}`;
  let release = newRelease({ releaseId, version, app: "aurora", surface: "web" });
  for (const to of ["tagged", "built", "tested", "uploaded"] as const) {
    release = appendTransition(release, to, "ci", now);
  }
  return { ...release, flag: `launch.aurora.v${version}` };
}

let stateDir: string;
let backend: ReturnType<typeof makeGitBackend>;
let flags: FlagFileClient;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "halyard #雪-"));
  backend = makeGitBackend({ stateDir });
  flags = new FlagFileClient(stateDir, now);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setSecretStore(envSecretStore);
  rmSync(stateDir, { recursive: true, force: true });
});

describe("reconcile against file-backed truth", () => {
  it("writes exactly once per flag edge for every four-poll history, even with duplicate IDs", async () => {
    const release = uploaded();
    const id = release.release_id;
    const write = vi.spyOn(backend.records, "write");
    const sweep = () =>
      reconcile({
        backend,
        now,
        sources: [flagPollSource(flags)],
        loadReleaseIds: () => [id, "rel_missing", id],
      });

    for (let mask = 0; mask < 16; mask++) {
      const history = mask.toString(2).padStart(4, "0");
      writeRelease(stateDir, release);
      write.mockClear();
      let previous = "0";
      const expected: string[] = [];
      for (const bit of history) {
        await flags.setState(release.flag, bit === "1");
        const changes = bit === previous ? [] : [bit === "1" ? "live" : "rolled_back"];
        expected.push(...changes);
        previous = bit;
        expect(
          (await sweep()).applied.map((t) => t.to),
          history,
        ).toEqual(changes);
        expect((await sweep()).applied, history).toEqual([]);
        expect(write, history).toHaveBeenCalledTimes(expected.length);
      }
      const stored = readRelease(stateDir, id)!;
      expect(
        stored.transitions.slice(release.transitions.length).map((t) => t.to),
        history,
      ).toEqual(expected);
      expect(new Set(stored.transitions.map((t) => t.dedup_key)).size).toBe(
        stored.transitions.length,
      );
    }
  });

  it("isolates a truncated flag, projects its sibling, then recovers without replaying it", async () => {
    const a = uploaded();
    const b = uploaded("1.0.1");
    for (const release of [a, b]) {
      writeRelease(stateDir, release);
      await flags.setState(release.flag, true);
    }
    const path = join(stateDir, "flags", `${a.flag}.json`);
    const intact = readFileSync(path);
    writeFileSync(path, '{"on":');
    const sweep = () => reconcile({ backend, now, sources: [flagPollSource(flags)] });
    expect(await sweep()).toMatchObject({
      errors: [{ release_id: a.release_id, source: "flag-poll" }],
      applied: [{ release_id: b.release_id, to: "live" }],
    });
    expect(readRelease(stateDir, a.release_id)).toEqual(a);
    writeFileSync(path, intact);
    expect(await sweep()).toMatchObject({
      errors: [],
      applied: [{ release_id: a.release_id, to: "live" }],
    });
    expect(await sweep()).toMatchObject({ applied: [], errors: [] });
  });

  it("isolates a source that throws while deciding whether to poll", async () => {
    const release = uploaded();
    writeRelease(stateDir, release);
    await flags.setState(release.flag, true);
    const broken = {
      name: "broken",
      appliesTo() {
        throw new Error("unavailable");
      },
      poll: async () => [],
    };
    await expect(
      reconcile({ backend, now, sources: [broken, flagPollSource(flags)] }),
    ).resolves.toMatchObject({
      errors: [{ source: "broken", message: "unavailable" }],
      applied: [{ release_id: release.release_id, to: "live" }],
    });
  });

  it('a corrupt flag with on: "false" cannot promote a release', async () => {
    const release = uploaded();
    writeRelease(stateDir, release);
    mkdirSync(join(stateDir, "flags"));
    writeFileSync(
      join(stateDir, "flags", `${release.flag}.json`),
      JSON.stringify({ key: release.flag, on: "false", created_at: now(), updated_at: now() }),
    );
    const report = await reconcile({ backend, now, sources: [flagPollSource(flags)] });
    expect(report.applied).toEqual([]);
  });
});

describe("owned-channel dry runs", () => {
  const invalidOverrides = [" ", "0", "false", "invalid", " 1 "];
  const endpoint = SecretRefSchema.parse("SECRET:BLOG_PUBLISH_URL");

  beforeEach(() => {
    setSecretStore({ get: () => undefined });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("HALYARD_PUBLISH_ARMED", undefined);
    vi.stubEnv("HALYARD_LIVE_PUBLISH", undefined);
  });

  it("keeps the override and the independent arm switch separate", () => {
    const off = [undefined, "", ...invalidOverrides];
    for (const arm of off) {
      vi.stubEnv("HALYARD_PUBLISH_ARMED", arm);
      for (const value of [...off, "1"]) {
        vi.stubEnv("HALYARD_LIVE_PUBLISH", value);
        expect(makePublisher(org, stateDir, now), JSON.stringify({ arm, value })).toBeInstanceOf(
          FilePublisher,
        );
      }
    }
    vi.stubEnv("HALYARD_PUBLISH_ARMED", "1");
    for (const value of [undefined, ""]) {
      vi.stubEnv("HALYARD_LIVE_PUBLISH", value);
      expect(makePublisher(org, stateDir, now)).toBeInstanceOf(FilePublisher);
    }
    vi.stubEnv("HALYARD_LIVE_PUBLISH", "1");
    expect(makePublisher(org, stateDir, now)).toBeInstanceOf(HttpPublisher);
  });

  it.each(invalidOverrides)(
    "invalid override %j cannot request HTTP when armed without endpoints",
    (value) => {
      vi.stubEnv("HALYARD_PUBLISH_ARMED", "1");
      vi.stubEnv("HALYARD_LIVE_PUBLISH", value);
      expect(makePublisher(org, stateDir, now)).toBeInstanceOf(FilePublisher);
    },
  );

  it("publishes locally once across a rollback and re-flip with an endpoint but no arm", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("unexpected network call"));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("SENTRY_AUTH_TOKEN", undefined);
    vi.stubEnv("HALYARD_LIVE_FLAGS", undefined);
    vi.stubEnv("HALYARD_LIVE_PUBLISH", "false");
    setSecretStore({
      get: (name) => (name === "BLOG_PUBLISH_URL" ? "https://offline.invalid" : undefined),
    });
    const release = uploaded();
    const launch = newLaunch({
      app: "aurora",
      feature: "snow",
      title: "雪 / café & 🎉 #1",
      narrativeSeed: "Offline",
      announcePolicy: "per_surface",
      tier: "standard",
      flag: release.flag,
      createdBy: "ci",
      createdAt: now(),
    });
    await backend.launches.write(linkRelease(launch, release.release_id));
    await backend.records.write(bindReleaseToLaunch(release, launch));
    const sweep = () =>
      runFullReconcile({
        backend,
        now,
        stateDir,
        canonDir: join(stateDir, "canon"),
        org,
        apps: [{ ...app, channels: { ...app.channels, enabled: ["blog"] } }],
      });
    const publish = vi.spyOn(FilePublisher.prototype, "publish");
    expect((await sweep()).publicityFanouts).toBe(0);
    for (const [on, count] of [
      [true, 1],
      [true, 0],
      [false, 0],
      [true, 0],
    ] as const) {
      await flags.setState(release.flag, on);
      expect((await sweep()).publicityFanouts).toBe(count);
      expect(readRelease(stateDir, release.release_id)?.state).toBe(on ? "live" : "rolled_back");
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
    const ids = readPublished(stateDir);
    expect(ids).toHaveLength(1);
    const path = join(stateDir, "publicity", "published", `${ids[0]}.json`);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      launch_id: launch.launch_id,
      title: `${launch.title} (web)`,
      published_at: now(),
    });
    expect(await backend.ledger.readAnnounced(launch.launch_id)).toEqual(
      new Set(["surface:web", "surface:web::blog"]),
    );
  });

  it(
    "preserves distinct Unicode-only titles from different launches",
    async () => {
      const publisher = new FilePublisher(stateDir, now);
      for (const [launchId, title] of [
        ["lnch_one", "雪"],
        ["lnch_two", "雨"],
      ] as const) {
        await publisher.publish("blog", { channel: "blog", title, body: title }, endpoint, {
          launchId,
          workItems: [],
        });
      }
      expect(readPublished(stateDir)).toHaveLength(2);
    },
  );
});

describe("UTC poll windows", () => {
  it("includes exactly one midnight in (now - span, now] across leap day", () => {
    const midnight = Date.parse(now());
    for (const span of [60_000, 90_001, 1_200_000, 3_600_000]) {
      for (const elapsed of [-1, 0, 1, span - 1, span, span + 1]) {
        const end = new Date(midnight + elapsed);
        expect(isCronDue("0 0 29 2 *", end, span), JSON.stringify({ span, elapsed })).toBe(
          elapsed >= 0 && elapsed < span,
        );
      }
    }
  });

  it.each([
    ["2024-03-10T01:59:59-07:00", "0 9 * * *", false],
    ["2024-03-10T03:00:00-06:00", "0 9 * * *", true],
    ["2024-11-03T01:30:00-06:00", "30 7 * * *", true],
    ["2024-11-03T01:30:00-07:00", "30 7 * * *", false],
  ] as const)("matches the UTC instant through the DST change at %s", (time, cron, due) => {
    expect(isCronDue(cron, new Date(time), 60_000)).toBe(due);
  });
});

describe("state and config readers", () => {
  it("rejects naive timestamps and duplicate transition keys before overwriting a UTC record", () => {
    const release = uploaded();
    writeRelease(stateDir, release);
    const last = release.transitions.at(-1)!;
    const naive = { ...last, at: last.at.slice(0, -1) };
    for (const transitions of [
      [...release.transitions.slice(0, -1), naive],
      [...release.transitions, last],
    ]) {
      expect(() => writeRelease(stateDir, { ...release, transitions })).toThrow(ZodError);
      expect(readRelease(stateDir, release.release_id)).toEqual(release);
    }
  });

  it("rejects a duplicate release stored under a different ID", () => {
    const release = uploaded();
    writeRelease(stateDir, release);
    writeFileSync(releasePath(stateDir, "rel_other"), JSON.stringify(release));
    expect(() => readRelease(stateDir, "rel_other")).toThrow();
  });

  it.each(["", "   \r\n", '{"release_id":'])(
    "distinguishes missing state from %j",
    async (text) => {
      const id = "rel_missing";
      expect(readRelease(stateDir, id)).toBeNull();
      expect(await reconcile({ backend, now, sources: [] })).toEqual({
        scanned: 0,
        applied: [],
        skipped: [],
        errors: [],
      });
      mkdirSync(join(stateDir, "releases"));
      writeFileSync(releasePath(stateDir, id), text);
      await expect(reconcile({ backend, now, sources: [] })).rejects.toThrow(SyntaxError);
      expect(readFileSync(releasePath(stateDir, id), "utf8")).toBe(text);
    },
  );

  it.each(["app: [", "app: one\napp: two", '{"app":', ""])(
    "reports the source path for invalid YAML or schema input %j",
    (text) => {
      const path = join(stateDir, "app #1.yml");
      writeFileSync(path, text);
      expect(() => loadAppConfig(path)).toThrow(
        expect.objectContaining({
          name: "ConfigError",
          source: path,
          message: expect.stringContaining(text ? "Could not parse YAML" : "Invalid config"),
        }),
      );
    },
  );

  it("names a bad nested cron field in a JSON config", () => {
    const path = join(stateDir, "org.json");
    writeFileSync(
      path,
      JSON.stringify({ ...org, coordinator: { ...org.coordinator, reconcile_cron: "* * * *" } }),
    );
    expect(() => loadOrgConfig(path)).toThrow(ConfigError);
    expect(() => loadOrgConfig(path)).toThrow(/coordinator\.reconcile_cron/);
  });

  it.each([String.raw`C:\App Data\雪 #1\apps`, "/srv/App Data/雪 #1/apps"])(
    "keeps %s intact through flag parsing and resolves it with native path rules",
    (path) => {
      const config = join(stateDir, "config", "org.yml");
      const { "apps-dir": override } = parseFlags(["--apps-dir", path]);
      expect(override).toBe(path);
      expect(resolveAppsDir(config, { apps_dir: "fallback" }, override)).toEqual({
        dir: resolve(path),
        explicit: true,
      });
      expect(resolveAppsDir(config, { apps_dir: "apps" }).dir).toBe(
        join(stateDir, "config", "apps"),
      );
    },
  );
});

// Exercise the entrypoint's exception-to-exit-code mapping as well as dispatch.
function status(...args: string[]) {
  const run = spawnSync(
    process.execPath,
    ["--import", "tsx", resolve("src/halyard/cli.ts"), "status", "--state-dir", stateDir, ...args],
    { encoding: "utf8" },
  );
  if (run.error) throw run.error;
  return run;
}

describe("status CLI", () => {
  it("exits 2 for invalid flags before reading a missing config, and 1 for the file alone", () => {
    const path = join(stateDir, "missing.yml");
    const invalid = status("--config", path, "--zzz", "--aaa", "--release");
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain("unknown flags --aaa, --zzz");
    expect(invalid.stderr).toContain("--release requires a value");
    expect(invalid.stderr).not.toContain(path);
    const missing = status("--config", path);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(path);
    expect(missing.stdout).toBe("");
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("orders tied records by ID, ignores .jsonl sidecars and rejects JSONL in a .json file", () => {
    const a = uploaded("1.0.2");
    const b = uploaded("1.0.10");
    writeRelease(stateDir, a);
    writeRelease(stateDir, b);
    writeFileSync(join(stateDir, "releases", "broken.jsonl"), '{"incomplete":');
    const ok = status();
    expect(ok.status, ok.stderr).toBe(0);
    const rows: { release_id: string; last_transition: { to: string } }[] = JSON.parse(ok.stdout);
    expect(rows.map((r) => [r.release_id, r.last_transition.to])).toEqual([
      [b.release_id, "uploaded"],
      [a.release_id, "uploaded"],
    ]);

    const path = releasePath(stateDir, a.release_id);
    const jsonl = [a, b].map((r) => JSON.stringify(r)).join("\n");
    writeFileSync(path, jsonl);
    const bad = status();
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/JSON/i);
    expect(bad.stdout).toBe("");
    expect(readFileSync(path, "utf8")).toBe(jsonl);
  });
});
