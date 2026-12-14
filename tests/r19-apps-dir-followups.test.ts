// tests/r19-apps-dir-followups.test.ts — frozen oracle for R19 follow-ups:
// - release run and launch create take default app path from org.apps_dir
// - app init still scaffolds into ./apps (even when halyard.config.yml sets apps_dir)
// - reconcile --app-config with no value exits 2 and writes nothing
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch } from "../src/halyard/cli.js";

const ORG_YML = readFileSync("halyard.config.yml", "utf8");
const DEMO_APP_YML = readFileSync("scripts/demo-app.yml", "utf8");

let tmp: string;
let stateDir: string;
let lines: string[];
let errLines: string[];
let origCwd: string;

function makeLocalWebAppYml(name: string, slug: string): string {
  return DEMO_APP_YML
    .replace(/name:\s*Demo/g, `name: ${name}`)
    .replace(/slug:\s*demo/g, `slug: ${slug}`)
    .replace(/build:\s*\{[^}]+\}/, 'build: { command: "node build.mjs", output_dir: dist }')
    .replace(/test:\s*\{[^}]+\}/, 'test: { command: "node -e 0" }');
}

function writeOrgWithAppsDir(dir: string, appsDir: string): string {
  const path = join(dir, "halyard.config.yml");
  writeFileSync(path, `${ORG_YML}\napps_dir: ${JSON.stringify(appsDir)}\n`, "utf8");
  return path;
}

beforeEach(() => {
  origCwd = process.cwd();
  tmp = mkdtempSync(join(tmpdir(), "halyard-r19-"));
  stateDir = join(tmp, "state");
  lines = [];
  errLines = [];
  vi.spyOn(console, "log").mockImplementation((m?: unknown) => { lines.push(String(m)); });
  vi.spyOn(console, "error").mockImplementation((m?: unknown) => { errLines.push(String(m)); });
});

afterEach(() => {
  process.chdir(origCwd);
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

describe("R19 follow-ups: apps_dir default path and CLI validation", () => {
  it("launch create resolves the default app config from org.apps_dir", async () => {
    const appsDir = join(tmp, "private-apps");
    mkdirSync(join(appsDir, "borealis"), { recursive: true });
    writeFileSync(join(appsDir, "borealis", "app.yml"), makeLocalWebAppYml("Borealis", "borealis"), "utf8");
    const config = writeOrgWithAppsDir(tmp, appsDir);

    const code = await dispatch([
      "launch", "create",
      "--app", "borealis",
      "--feature", "alpha",
      "--title", "Borealis Alpha",
      "--narrative", "First launch from custom apps_dir",
      "--config", config,
      "--state-dir", stateDir,
    ]);
    expect(code).toBe(0);
    const out = JSON.parse(lines.join("\n")) as { launch_id: string; flag: string };
    expect(out.launch_id).toContain("borealis");
    expect(out.flag).toBe("launch.borealis.alpha");
  });

  it("release run resolves the default app config from org.apps_dir", async () => {
    const appsDir = join(tmp, "private-apps");
    mkdirSync(join(appsDir, "borealis"), { recursive: true });
    writeFileSync(join(appsDir, "borealis", "app.yml"), makeLocalWebAppYml("Borealis", "borealis"), "utf8");
    const config = writeOrgWithAppsDir(tmp, appsDir);

    const workdir = join(tmp, "repo");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(
      join(workdir, "build.mjs"),
      'import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync("dist", { recursive: true }); writeFileSync("dist/index.html", "ok");\n',
      "utf8",
    );

    const code = await dispatch([
      "release", "run",
      "--app", "borealis",
      "--surface", "web",
      "--version", "1.0.0",
      "--commit", "0123456789abcdef0123456789abcdef01234567",
      "--workdir", workdir,
      "--config", config,
      "--state-dir", stateDir,
    ]);
    expect(code).toBe(0);
    const out = JSON.parse(lines.join("\n")) as { release_id: string; state: string };
    expect(out.release_id).toBe("rel_borealis_web_1.0.0");
    expect(out.state).toBe("uploaded");
  });

  it("app init still scaffolds into ./apps even when halyard.config.yml configures apps_dir", async () => {
    const workspace = join(tmp, "ws");
    mkdirSync(workspace, { recursive: true });
    const otherAppsDir = join(workspace, "private-apps");
    mkdirSync(otherAppsDir, { recursive: true });
    writeOrgWithAppsDir(workspace, otherAppsDir);

    process.chdir(workspace);
    const code = await dispatch([
      "app", "init",
      "--name", "Solstice",
      "--slug", "solstice",
      "--surfaces", "web",
    ]);
    expect(code).toBe(0);
    expect(existsSync(join(workspace, "apps", "solstice", "app.yml"))).toBe(true);
    expect(existsSync(join(otherAppsDir, "solstice", "app.yml"))).toBe(false);
  });

  it("reconcile --app-config with no value (at end of argv) exits 2 and writes nothing", async () => {
    mkdirSync(stateDir, { recursive: true });
    const code = await dispatch(["reconcile", "--state-dir", stateDir, "--app-config"]);
    expect(code).toBe(2);
    expect(readdirSync(stateDir)).toEqual([]);
    expect(errLines.join("\n")).toMatch(/--app-config/);
  });

  it("reconcile --app-config with no value (followed by another flag) exits 2 and writes nothing", async () => {
    mkdirSync(stateDir, { recursive: true });
    const code = await dispatch(["reconcile", "--app-config", "--state-dir", stateDir]);
    expect(code).toBe(2);
    expect(readdirSync(stateDir)).toEqual([]);
    expect(errLines.join("\n")).toMatch(/--app-config/);
  });
});
