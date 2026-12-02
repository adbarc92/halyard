import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch } from "../src/halyard/cli.js";
import { LaunchSchema } from "../src/halyard/contracts/launch.schema.js";
import { ExternalRefsSchema, ReleaseSchema } from "../src/halyard/contracts/release.schema.js";
import { mergeWorkItems, parseWorkItem, workItemKey } from "../src/halyard/contracts/work-item.js";
import { launchPath, readLaunch } from "../src/halyard/coordinator/launch-store.js";
import { readRelease, releasePath } from "../src/halyard/coordinator/record-store.js";

// Issue #7: a release (and a launch) can say which work item it ships. The id and the commit
// go on the record at `tagged`, a re-run can add a work item but cannot change the commit.

const here = dirname(fileURLToPath(import.meta.url));
const auroraYml = readFileSync(resolve(here, "..", "apps/aurora/app.yml"), "utf8");

const SHA_A = "abc1234";
const SHA_B = "def5678";
const REL = "rel_aurora_web_1.0.0";

let work: string;
let stateDir: string;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "halyard-wi-"));
  stateDir = join(work, "state");
  vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(work, { recursive: true, force: true });
});

/** A real web app in `work`, built/tested by local node scripts; `gate` picks a red step. */
function writeApp(gate: "build" | "test" | "none"): string {
  writeFileSync(
    join(work, "build.mjs"),
    `import { mkdirSync, writeFileSync } from "node:fs";\n` +
      `mkdirSync("dist", { recursive: true });\n` +
      `writeFileSync("dist/index.html", "<h1>aurora</h1>");\n`,
  );
  writeFileSync(join(work, "pass.mjs"), `process.exit(0);\n`);
  writeFileSync(join(work, "fail.mjs"), `process.exit(1);\n`);
  const raw = parseYaml(auroraYml);
  raw.surfaces.web.build = { command: gate === "build" ? "node fail.mjs" : "node build.mjs", output_dir: "dist" };
  raw.surfaces.web.test = { command: gate === "test" ? "node fail.mjs" : "node pass.mjs" };
  raw.surfaces.web.deploy = { target: "local_dir", dir: "preview" };
  const appPath = join(work, "app.yml");
  writeFileSync(appPath, stringifyYaml(raw), "utf8");
  return appPath;
}

const releaseRun = (appPath: string, extra: string[]) =>
  dispatch([
    "release", "run", "--app", "aurora", "--surface", "web", "--version", "1.0.0",
    "--app-config", appPath, "--workdir", work, "--state-dir", stateDir, ...extra,
  ]);

const stderr = () => errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");

describe("work-item refs", () => {
  it("accepts owner/repo#N with an optional alias, normalizing whitespace", () => {
    expect(parseWorkItem("owner/repo#12")).toBe("owner/repo#12");
    expect(parseWorkItem("  owner/repo#12   tt:79543641f61630ca ")).toBe("owner/repo#12 tt:79543641f61630ca");
    expect(parseWorkItem("my-org/my.repo_x#7")).toBe("my-org/my.repo_x#7");
  });

  it.each(["", "true", "#12", "repo#12", "owner/repo", "owner/repo#0", "owner/repo#x", "owner/repo#12 a b"])(
    "rejects %j",
    (raw) => {
      expect(() => parseWorkItem(raw)).toThrow(/--work-item/);
    },
  );

  it("merges by owner/repo#N: no duplicates, first appearance wins and keeps its order", () => {
    expect(workItemKey("Owner/Repo#12 tt:1")).toBe("owner/repo#12");
    expect(mergeWorkItems(["o/r#1"], ["o/r#2", "o/r#1", "o/r#2", "o/r#1 alias"])).toEqual(["o/r#1", "o/r#2"]);
    expect(mergeWorkItems([], ["o/r#3 a", "o/r#3"])).toEqual(["o/r#3 a"]);
  });

  it("the release schema types work_items and rejects a malformed one", () => {
    const base = {
      release_id: REL, launch_id: null, app: "aurora", surface: "web", version: "1.0.0",
      state: "tagged", flag: null, changelog: [], transitions: [],
    };
    expect(ReleaseSchema.parse({ ...base, external_refs: { work_items: ["o/r#1"], commit_sha: SHA_A } }).external_refs)
      .toEqual({ work_items: ["o/r#1"], commit_sha: SHA_A });
    expect(() => ReleaseSchema.parse({ ...base, external_refs: { work_items: ["not a ref"] } })).toThrow();
  });
});

describe("release run --work-item", () => {
  it("a release that fails its test gate still carries work_items and commit_sha", async () => {
    const code = await releaseRun(writeApp("test"), ["--commit", SHA_A, "--work-item", "owner/repo#12 tt:79543641f61630ca"]);

    expect(code).toBe(1);
    const rec = readRelease(stateDir, REL)!;
    expect(rec.state).toBe("dead");
    expect(rec.external_refs.commit_sha).toBe(SHA_A);
    expect(rec.external_refs.work_items).toEqual(["owner/repo#12 tt:79543641f61630ca"]);
    expect(existsSync(join(work, "preview"))).toBe(false);
  });

  it("the first write, at `tagged`, already holds both refs", async () => {
    // A red build gate: the record's history is tagged → dead; the refs were there from the start.
    await releaseRun(writeApp("build"), ["--commit", SHA_A, "--work-item", "owner/repo#12"]);
    const rec = readRelease(stateDir, REL)!;
    expect(rec.transitions.map((t) => t.to)).toEqual(["tagged", "dead"]);
    expect(rec.external_refs).toMatchObject({ commit_sha: SHA_A, work_items: ["owner/repo#12"] });
  });

  it("a re-run with a different --commit exits non-zero, names both SHAs, and leaves the record unchanged", async () => {
    const appPath = writeApp("none");
    expect(await releaseRun(appPath, ["--commit", SHA_A, "--work-item", "owner/repo#12"])).toBe(0);
    const before = readFileSync(releasePath(stateDir, REL), "utf8");

    const code = await releaseRun(appPath, ["--commit", SHA_B, "--work-item", "owner/repo#13"]);

    expect(code).not.toBe(0);
    expect(stderr()).toContain(SHA_A);
    expect(stderr()).toContain(SHA_B);
    expect(readFileSync(releasePath(stateDir, REL), "utf8")).toBe(before);
  });

  it("a re-run with the same commit and a second --work-item yields both ids, once each, in order", async () => {
    const appPath = writeApp("none");
    expect(await releaseRun(appPath, ["--commit", SHA_A, "--work-item", "owner/repo#12"])).toBe(0);
    expect(
      await releaseRun(appPath, ["--commit", SHA_A, "--work-item", "owner/repo#12", "--work-item", "owner/repo#13"]),
    ).toBe(0);

    const rec = readRelease(stateDir, REL)!;
    expect(rec.external_refs.work_items).toEqual(["owner/repo#12", "owner/repo#13"]);
    expect(rec.external_refs.commit_sha).toBe(SHA_A);
  });

  it("a work item can be added to a `dead` release without re-running it", async () => {
    const appPath = writeApp("test");
    await releaseRun(appPath, ["--commit", SHA_A, "--work-item", "owner/repo#12"]);
    await releaseRun(appPath, ["--commit", SHA_A, "--work-item", "owner/repo#13"]);

    const rec = readRelease(stateDir, REL)!;
    expect(rec.state).toBe("dead");
    expect(rec.transitions.map((t) => t.to)).toEqual(["tagged", "built", "dead"]);
    expect(rec.external_refs.work_items).toEqual(["owner/repo#12", "owner/repo#13"]);
  });

  it("a re-run without --commit keeps the recorded commit", async () => {
    const appPath = writeApp("none");
    await releaseRun(appPath, ["--commit", SHA_A]);
    expect(await releaseRun(appPath, [])).toBe(0);
    expect(readRelease(stateDir, REL)!.external_refs.commit_sha).toBe(SHA_A);
  });

  describe("a short recorded SHA", () => {
    const FULL_A1 = `${SHA_A}${"1".repeat(33)}`;
    const FULL_A2 = `${SHA_A}${"2".repeat(33)}`;
    const commitOnRecord = () => readRelease(stateDir, REL)!.external_refs.commit_sha;

    it("agrees with a longer SHA it prefixes, in either direction", async () => {
      const appPath = writeApp("none");
      expect(await releaseRun(appPath, ["--commit", FULL_A1])).toBe(0);
      expect(await releaseRun(appPath, ["--commit", SHA_A])).toBe(0);
      expect(commitOnRecord()).toBe(FULL_A1);
    });

    it("is upgraded to the full SHA it prefixes, which then pins the release exactly", async () => {
      const appPath = writeApp("none");
      expect(await releaseRun(appPath, ["--commit", SHA_A])).toBe(0);
      expect(await releaseRun(appPath, ["--commit", FULL_A1])).toBe(0);
      expect(commitOnRecord()).toBe(FULL_A1);
      const before = readFileSync(releasePath(stateDir, REL), "utf8");

      // A different full SHA with the same short prefix is a different commit.
      expect(await releaseRun(appPath, ["--commit", FULL_A2])).toBe(1);
      expect(stderr()).toContain(FULL_A1);
      expect(stderr()).toContain(FULL_A2);
      expect(readFileSync(releasePath(stateDir, REL), "utf8")).toBe(before);
    });

    it("a recorded `unknown` is upgraded to the first SHA given, which then pins the release", async () => {
      const appPath = writeApp("none");
      expect(await releaseRun(appPath, [])).toBe(0);
      expect(commitOnRecord()).toBe("unknown");
      expect(await releaseRun(appPath, ["--commit", SHA_A])).toBe(0);
      expect(commitOnRecord()).toBe(SHA_A);
      expect(await releaseRun(appPath, ["--commit", FULL_A1])).toBe(0);
      expect(commitOnRecord()).toBe(FULL_A1);
      expect(await releaseRun(appPath, ["--commit", SHA_B])).toBe(1);
      expect(commitOnRecord()).toBe(FULL_A1);
    });
  });

  it("a malformed --work-item is refused before anything is written", async () => {
    await expect(releaseRun(writeApp("none"), ["--commit", SHA_A, "--work-item", "issue-12"])).rejects.toThrow(
      /--work-item/,
    );
    expect(existsSync(stateDir)).toBe(false);
  });
});

describe("launch create --work-item", () => {
  it("stores the ids on the launch, which the launch schema accepts", async () => {
    const code = await dispatch([
      "launch", "create", "--app", "aurora", "--feature", "offline_sync", "--title", "Offline sync",
      "--narrative", "Works on the subway.", "--app-config", writeApp("none"), "--state-dir", stateDir,
      "--work-item", "owner/repo#12 tt:79543641f61630ca", "--work-item", "owner/repo#12", "--work-item", "owner/repo#14",
    ]);

    expect(code).toBe(0);
    const launch = readLaunch(stateDir, "lnch_aurora_offline_sync")!;
    expect(launch.work_items).toEqual(["owner/repo#12 tt:79543641f61630ca", "owner/repo#14"]);
    expect(() => LaunchSchema.parse(JSON.parse(readFileSync(launchPath(stateDir, launch.launch_id), "utf8")))).not.toThrow();
  });

  it("a launch with work_items does not parse under a launch schema without the field, as the CHANGELOG says", async () => {
    await dispatch([
      "launch", "create", "--app", "aurora", "--feature", "offline_sync", "--title", "Offline sync",
      "--narrative", "Works on the subway.", "--app-config", writeApp("none"), "--state-dir", stateDir,
      "--work-item", "owner/repo#12",
    ]);
    const onDisk = JSON.parse(readFileSync(launchPath(stateDir, "lnch_aurora_offline_sync"), "utf8"));
    // An older halyard's launch schema: the same strict object, minus work_items.
    const OlderLaunchSchema = LaunchSchema.omit({ work_items: true });
    expect(() => OlderLaunchSchema.parse(onDisk)).toThrow(/work_items/);
    const { work_items: _dropped, ...withoutWorkItems } = onDisk;
    expect(() => OlderLaunchSchema.parse(withoutWorkItems)).not.toThrow();
    // A release record's external_refs accepts extra fields, so an older halyard still reads it.
    expect(ExternalRefsSchema.parse({ work_items: ["owner/repo#12"], future_ref: "x" })).toMatchObject({
      future_ref: "x",
    });

    const changelog = readFileSync(resolve(here, "..", "CHANGELOG.md"), "utf8").replace(/\s+/g, " ");
    expect(changelog).toContain("A launch file with `work_items` is rejected by an older halyard, because the launch schema is strict");
  });

  it("rerunning launch create replaces the launch, work_items included, as the README says", async () => {
    const appPath = writeApp("none");
    const create = (workItem: string) =>
      dispatch([
        "launch", "create", "--app", "aurora", "--feature", "offline_sync", "--title", "Offline sync",
        "--narrative", "Works on the subway.", "--app-config", appPath, "--state-dir", stateDir,
        "--work-item", workItem,
      ]);
    expect(await create("owner/repo#12")).toBe(0);
    expect(await create("owner/repo#13")).toBe(0);
    expect(readLaunch(stateDir, "lnch_aurora_offline_sync")!.work_items).toEqual(["owner/repo#13"]);

    // The README must not promise launches the release rule ("not added twice" on a re-run).
    const readme = readFileSync(resolve(here, "..", "README.md"), "utf8").replace(/\s+/g, " ");
    expect(readme).toContain("For a release, a ref already on the record is not added twice");
    expect(readme).toContain("Rerunning `launch create` does not add to the launch: it replaces the launch");
  });
});
