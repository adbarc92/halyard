// tests/apps-dir.test.ts — where the CLI finds app configs: --apps-dir > config apps_dir > ./apps,
// and reconcile --app-config for one app.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMAND_FLAGS, dispatch } from "../src/halyard/cli.js";
import { loadOrgConfig } from "../src/halyard/config/loader.js";

const AURORA_YML = readFileSync("apps/aurora/app.yml", "utf8");
const ORG_YML = readFileSync("halyard.config.yml", "utf8");

let tmp: string;
let stateDir: string;
let lines: string[];
let errLines: string[];

/** A copy of the example app under a new name and slug. */
function appYml(name: string, slug: string): string {
  return AURORA_YML.replace("{ name: Aurora, slug: aurora }", `{ name: ${name}, slug: ${slug} }`);
}

/** <dir>/<slug>/app.yml for each slug; returns dir. */
function catalogue(dir: string, ...slugs: string[]): string {
  for (const slug of slugs) {
    mkdirSync(join(dir, slug), { recursive: true });
    writeFileSync(join(dir, slug, "app.yml"), appYml(slug[0]!.toUpperCase() + slug.slice(1), slug), "utf8");
  }
  return dir;
}

/** The example org config plus a top-level `apps_dir` key; returns its path. */
function configWithAppsDir(appsDir: string): string {
  const path = join(tmp, "halyard.config.yml");
  writeFileSync(path, `${ORG_YML}\napps_dir: ${JSON.stringify(appsDir)}\n`, "utf8");
  return path;
}

/** Run reconcile and return the `apps` it reports. */
async function reconciledApps(args: string[]): Promise<string[]> {
  lines.length = 0;
  const code = await dispatch(["reconcile", "--state-dir", stateDir, ...args]);
  expect(code).toBe(0);
  return JSON.parse(lines.join("\n")).apps;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "halyard-appsdir-"));
  stateDir = join(tmp, "state");
  lines = [];
  errLines = [];
  vi.spyOn(console, "log").mockImplementation((m?: unknown) => { lines.push(String(m)); });
  vi.spyOn(console, "error").mockImplementation((m?: unknown) => { errLines.push(String(m)); });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

describe("reconcile --apps-dir", () => {
  it("scans the apps in the given directory, not ./apps", async () => {
    const dir = catalogue(join(tmp, "private"), "borealis");
    expect(await reconciledApps(["--apps-dir", dir])).toEqual(["borealis"]);
  });

  it("with neither --apps-dir nor --app-config, scans ./apps as before", async () => {
    expect(await reconciledApps([])).toEqual(["aurora"]);
  });
});

describe("reconcile --app-config", () => {
  it("reconciles exactly the one app in that file", async () => {
    const file = join(tmp, "elsewhere.yml");
    writeFileSync(file, appYml("Borealis", "borealis"), "utf8");
    expect(await reconciledApps(["--app-config", file])).toEqual(["borealis"]);
  });

  it("is a declared reconcile flag", () => {
    expect(COMMAND_FLAGS.reconcile).toContain("app-config");
    expect(COMMAND_FLAGS.reconcile).toContain("apps-dir");
  });

  it.each([
    ["--apps", "aurora"],
    ["--apps-dir", "apps"],
  ])("combined with %s exits 2 and writes nothing", async (flag, value) => {
    const file = join(tmp, "one.yml");
    writeFileSync(file, appYml("Borealis", "borealis"), "utf8");
    mkdirSync(stateDir);
    const code = await dispatch(["reconcile", "--state-dir", stateDir, "--app-config", file, flag, value]);
    expect(code).toBe(2);
    expect(readdirSync(stateDir)).toEqual([]);
    expect(errLines.join("\n")).toMatch(/--app-config names one app/);
  });
});

describe("apps directory precedence: --apps-dir > config apps_dir > ./apps", () => {
  it("the flag wins over the config key, the key wins over ./apps", async () => {
    const fromKey = catalogue(join(tmp, "from-key"), "borealis");
    const fromFlag = catalogue(join(tmp, "from-flag"), "cassiopeia");
    const config = configWithAppsDir(fromKey);

    expect(await reconciledApps(["--config", config, "--apps-dir", fromFlag])).toEqual(["cassiopeia"]);
    expect(await reconciledApps(["--config", config])).toEqual(["borealis"]);
    expect(await reconciledApps([])).toEqual(["aurora"]);
  });

  it("--apps <slug> resolves inside the config key's directory", async () => {
    const config = configWithAppsDir(catalogue(join(tmp, "from-key"), "borealis", "cassiopeia"));
    expect(await reconciledApps(["--config", config, "--apps", "cassiopeia"])).toEqual(["cassiopeia"]);
  });

  it("the key also locates the single app for flip --app", async () => {
    const config = configWithAppsDir(catalogue(join(tmp, "from-key"), "borealis"));
    const code = await dispatch([
      "flip", "--flag", "launch.borealis.x", "--state", "on", "--app", "borealis",
      "--config", config, "--state-dir", stateDir,
    ]);
    expect(code).toBe(0);
    // Without the key, the same --app looks in ./apps, where borealis does not exist.
    await expect(
      dispatch(["flip", "--flag", "launch.borealis.x", "--state", "on", "--app", "borealis", "--state-dir", stateDir]),
    ).rejects.toThrow();
  });
});

describe("apps_dir config key", () => {
  it("is optional, and parsed when present", () => {
    expect(loadOrgConfig("halyard.config.yml").apps_dir).toBeUndefined();
    expect(loadOrgConfig(configWithAppsDir("ops/apps")).apps_dir).toBe("ops/apps");
  });

  it("rejects an empty value", () => {
    const path = join(tmp, "empty.yml");
    writeFileSync(path, `${ORG_YML}\napps_dir: ""\n`, "utf8");
    expect(() => loadOrgConfig(path)).toThrow(/apps_dir/);
  });
});
