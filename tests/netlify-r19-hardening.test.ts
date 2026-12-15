// tests/netlify-r19-hardening.test.ts — frozen Red→Green regression oracle for
// audit findings on the Netlify deploy provider (#26) and R19 apps_dir (#30).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch } from "../src/halyard/cli.js";
import { loadOrgConfig, validateAppConfig, validateOrgConfig } from "../src/halyard/config/loader.js";
import type { AppConfig } from "../src/halyard/config/app-config.schema.js";
import { assessReadiness } from "../src/halyard/coordinator/preflight.js";
import { ShellCommandRunner } from "../src/halyard/surfaces/command-runner.js";
import { extractNetlifyUrls, netlifyProvider } from "../src/halyard/surfaces/deploy/netlify.js";
import { validateDeployConfig } from "../src/halyard/surfaces/index.js";
import type {
  BuildResult,
  CommandResult,
  CommandRunner,
  ReleaseContext,
} from "../src/halyard/surfaces/types.js";

const ORG_YML = readFileSync("halyard.config.yml", "utf8");
const AURORA_YML = readFileSync("apps/aurora/app.yml", "utf8");
const DEMO_APP_YML = readFileSync("scripts/demo-app.yml", "utf8");
const BASE_ORG = validateOrgConfig(parseYaml(ORG_YML));
const BASE_APP = validateAppConfig(parseYaml(AURORA_YML));

const DEPLOY_URL = "https://6789abcd--aurora-web.netlify.app";
const SITE_URL = "https://aurora-web.netlify.app";
const JSON_OUT = JSON.stringify({
  site_name: "aurora-web",
  deploy_id: "6789abcd",
  deploy_url: DEPLOY_URL,
  url: SITE_URL,
});

function appYml(name: string, slug: string): string {
  return AURORA_YML.replace("{ name: Aurora, slug: aurora }", `{ name: ${name}, slug: ${slug} }`);
}

function demoWebAppYml(name: string, slug: string): string {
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

describe("B1: missing explicit --apps-dir / org.apps_dir and empty preflight fail loud", () => {
  let tmp: string;
  let stateDir: string;
  let lines: string[];
  let errLines: string[];
  let origCwd: string;

  beforeEach(() => {
    origCwd = process.cwd();
    tmp = mkdtempSync(join(tmpdir(), "halyard-b1-"));
    stateDir = join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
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

  it("preflight --apps-dir <missing> --probe off exits 2 naming the missing path", async () => {
    const missing = join(tmp, "does-not-exist");
    const code = await dispatch(["preflight", "--apps-dir", missing, "--probe", "off"]);
    expect(code).toBe(2);
    expect(errLines.join("\n")).toContain("does-not-exist");
  });

  it("preflight with configured missing apps_dir exits 2", async () => {
    const config = writeOrgWithAppsDir(tmp, "nope-apps");
    const code = await dispatch(["preflight", "--config", config, "--probe", "off"]);
    expect(code).toBe(2);
    expect(errLines.join("\n")).toContain("nope-apps");
  });

  it("reconcile with configured missing apps_dir exits 2 and writes nothing to state", async () => {
    const config = writeOrgWithAppsDir(tmp, "nope-apps");
    const code = await dispatch(["reconcile", "--config", config, "--state-dir", stateDir]);
    expect(code).toBe(2);
    expect(readdirSync(stateDir)).toEqual([]);
    expect(errLines.join("\n")).toContain("nope-apps");
  });

  it("preflight with an existing but empty apps directory exits non-zero", async () => {
    const emptyApps = join(tmp, "empty-apps");
    mkdirSync(emptyApps, { recursive: true });
    const code = await dispatch(["preflight", "--apps-dir", emptyApps, "--probe", "off"]);
    expect(code).not.toBe(0);
    expect(errLines.join("\n")).toMatch(/no apps/i);
  });
});

describe("B2 & L6: flip --app-config without --app, and --app / --app-config slug mismatch", () => {
  let tmp: string;
  let stateDir: string;
  let lines: string[];
  let errLines: string[];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "halyard-b2-"));
    stateDir = join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
    lines = [];
    errLines = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => { lines.push(String(m)); });
    vi.spyOn(console, "error").mockImplementation((m?: unknown) => { errLines.push(String(m)); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("flip --app-config <invalid.yml> without --app fails instead of silently falling back", async () => {
    const badFile = join(tmp, "invalid.yml");
    writeFileSync(badFile, "not: valid: app: config\n", "utf8");
    await expect(
      dispatch(["flip", "--flag", "launch.aurora.x", "--state", "off", "--app-config", badFile, "--state-dir", stateDir]),
    ).rejects.toThrow();
  });

  it("flip --app-config <missing.yml> without --app fails", async () => {
    await expect(
      dispatch([
        "flip",
        "--flag", "launch.aurora.x",
        "--state", "off",
        "--app-config", join(tmp, "missing.yml"),
        "--state-dir", stateDir,
      ]),
    ).rejects.toThrow();
  });

  it("flip rejects mismatched --app and --app-config slugs", async () => {
    const file = join(tmp, "borealis.yml");
    writeFileSync(file, appYml("Borealis", "borealis"), "utf8");
    const code = await dispatch([
      "flip",
      "--flag", "launch.aurora.x",
      "--state", "off",
      "--app", "aurora",
      "--app-config", file,
      "--state-dir", stateDir,
    ]);
    expect(code).toBe(2);
    expect(errLines.join("\n")).toMatch(/borealis/);
    expect(errLines.join("\n")).toMatch(/aurora/);
  });

  it("release run rejects mismatched --app and --app-config slugs before running build", async () => {
    const file = join(tmp, "borealis.yml");
    writeFileSync(file, demoWebAppYml("Borealis", "borealis"), "utf8");
    const code = await dispatch([
      "release", "run",
      "--app", "aurora",
      "--app-config", file,
      "--surface", "web",
      "--version", "1.0.0",
      "--commit", "0123456789abcdef",
      "--state-dir", stateDir,
    ]);
    expect(code).toBe(2);
    expect(readdirSync(stateDir)).toEqual([]);
  });
});

describe("H1 & L9: value flags missing a value or empty exit 2 and write nothing", () => {
  let tmp: string;
  let stateDir: string;
  let origCwd: string;
  let errLines: string[];

  beforeEach(() => {
    origCwd = process.cwd();
    tmp = mkdtempSync(join(tmpdir(), "halyard-h1-"));
    stateDir = join(tmp, "state");
    mkdirSync(stateDir, { recursive: true });
    errLines = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((m?: unknown) => { errLines.push(String(m)); });
  });

  afterEach(() => {
    process.chdir(origCwd);
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each([
    ["preflight --apps-dir at end", ["preflight", "--apps-dir"]],
    ["preflight --apps-dir before flag", ["preflight", "--apps-dir", "--probe", "off"]],
    ["preflight --apps-dir empty", ["preflight", "--apps-dir", "", "--probe", "off"]],
    ["reconcile --apps-dir at end", ["reconcile", "--state-dir", "STATE", "--apps-dir"]],
    ["reconcile --app-config empty", ["reconcile", "--state-dir", "STATE", "--app-config", ""]],
    ["autorelease --app-config at end", ["autorelease", "--state-dir", "STATE", "--app-config"]],
    ["autorelease --app-config empty", ["autorelease", "--state-dir", "STATE", "--app-config", ""]],
    ["flip --app-config at end", ["flip", "--flag", "launch.a.x", "--state", "off", "--app-config"]],
    ["flip --app-config empty", ["flip", "--flag", "launch.a.x", "--state", "off", "--app-config", ""]],
    ["release run --state-dir at end", ["release", "run", "--app", "aurora", "--surface", "web", "--version", "1.0.0", "--state-dir"]],
    ["launch create --app-config empty", ["launch", "create", "--app", "aurora", "--feature", "x", "--title", "X", "--app-config", ""]],
  ])("%s exits 2 and writes nothing", async (_label, rawArgs) => {
    const args = rawArgs.map((a) => (a === "STATE" ? stateDir : a));
    const code = await dispatch(args);
    expect(code).toBe(2);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("app init --apps-dir with no value exits 2 and does not create ./true", async () => {
    const ws = join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    process.chdir(ws);
    const code = await dispatch(["app", "init", "--name", "Solstice", "--slug", "solstice", "--surfaces", "web", "--apps-dir"]);
    expect(code).toBe(2);
    expect(existsSync(join(ws, "true"))).toBe(false);
    expect(existsSync(join(ws, "apps"))).toBe(false);
  });
});

describe("M1 & L2: consistent relative apps_dir resolution and whitespace rejection", () => {
  let tmp: string;
  let origCwd: string;
  let lines: string[];

  beforeEach(() => {
    origCwd = process.cwd();
    tmp = mkdtempSync(join(tmpdir(), "halyard-m1-"));
    lines = [];
    vi.spyOn(console, "log").mockImplementation((m?: unknown) => { lines.push(String(m)); });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(origCwd);
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("rejects whitespace-only apps_dir in org config (L2)", () => {
    const path = writeOrgWithAppsDir(tmp, "   ");
    expect(() => loadOrgConfig(path)).toThrow(/apps_dir/);
  });

  it("resolves a relative org.apps_dir against the config file directory even from another cwd (M1)", async () => {
    const opsDir = join(tmp, "ops");
    const otherCwd = join(tmp, "elsewhere");
    const stateDir = join(tmp, "state");
    mkdirSync(join(opsDir, "catalogue", "borealis"), { recursive: true });
    mkdirSync(otherCwd, { recursive: true });
    writeFileSync(join(opsDir, "catalogue", "borealis", "app.yml"), appYml("Borealis", "borealis"), "utf8");
    const config = writeOrgWithAppsDir(opsDir, "catalogue");

    process.chdir(otherCwd);
    const code = await dispatch(["reconcile", "--config", config, "--state-dir", stateDir]);
    expect(code).toBe(0);
    const parsed = JSON.parse(lines.join("\n")) as { apps: string[] };
    expect(parsed.apps).toEqual(["borealis"]);
  });
});

describe("M6: app init without halyard.config.yml succeeds without crashing", () => {
  let tmp: string;
  let origCwd: string;

  beforeEach(() => {
    origCwd = process.cwd();
    tmp = mkdtempSync(join(tmpdir(), "halyard-m6-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(origCwd);
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("scaffolds ./apps/<slug>/app.yml and exits 0 when no halyard.config.yml exists", async () => {
    process.chdir(tmp);
    const code = await dispatch(["app", "init", "--name", "Solstice", "--slug", "solstice", "--surfaces", "web"]);
    expect(code).toBe(0);
    expect(existsSync(join(tmp, "apps", "solstice", "app.yml"))).toBe(true);
  });
});

describe("H2, M2, M3, M4, L1: Netlify deploy provider & preflight hardening", () => {
  it("L1: preflight rejects whitespace-only NETLIFY_AUTH_TOKEN", () => {
    const netlifyApp = JSON.parse(JSON.stringify(BASE_APP)) as AppConfig;
    (netlifyApp.surfaces.web as { deploy: unknown }).deploy = { target: "netlify", site: "aurora-web" };
    const report = assessReadiness(netlifyApp, BASE_ORG, (name) =>
      name === "NETLIFY_AUTH_TOKEN" ? "   \t  " : "x",
    );
    const item = report.items.find((i) => i.integration === "web-deploy")!;
    expect(item.configured).toBe(false);
    expect(report.ready).toBe(false);
  });

  it.each([
    "   ",
    " aurora-web",
    "aurora-web ",
    "--auth=secret",
    "-a",
    "aurora\n::error::forged",
    "site$(whoami)",
  ])("M2: configSchema rejects unsafe netlify site %j", (badSite) => {
    expect(() => validateDeployConfig("web", { target: "netlify", site: badSite })).toThrow();
  });

  it("M2: configSchema accepts standard Netlify site slugs and UUIDs", () => {
    expect(() => validateDeployConfig("web", { target: "netlify", site: "aurora-web" })).not.toThrow();
    expect(() =>
      validateDeployConfig("web", { target: "netlify", site: "11111111-2222-3333-4444-555555555555" }),
    ).not.toThrow();
  });

  it("M3: extractNetlifyUrls handles braces in leading or trailing log lines", () => {
    const withLeading = `Previous: https://old--aurora-web.netlify.app {meta: 1}\n${JSON_OUT}\n`;
    expect(extractNetlifyUrls(withLeading)).toEqual({
      deployUrl: DEPLOY_URL,
      siteUrl: SITE_URL,
      deployId: "6789abcd",
    });

    const withTrailing = `${JSON_OUT}\nDone {elapsed: 2s}\n`;
    expect(extractNetlifyUrls(withTrailing)).toEqual({
      deployUrl: DEPLOY_URL,
      siteUrl: SITE_URL,
      deployId: "6789abcd",
    });
  });

  it("M4: extractNetlifyUrls validates JSON URLs (https only, no control chars, netlify host for deploy_url)", () => {
    expect(extractNetlifyUrls(JSON.stringify({ deploy_url: "   ", url: SITE_URL })).deployUrl).toBe(SITE_URL);
    expect(extractNetlifyUrls(JSON.stringify({ deploy_url: "javascript:alert(1)" })).deployUrl).toBe("");
    expect(extractNetlifyUrls(JSON.stringify({ deploy_url: "http://abc--site.netlify.app" })).deployUrl).toBe("");
    expect(
      extractNetlifyUrls(JSON.stringify({ deploy_url: "https://abc--site.netlify.app\n::error::x" })).deployUrl,
    ).toBe("");
    expect(extractNetlifyUrls(JSON.stringify({ deploy_url: "https://evil.example/x.netlify.app" })).deployUrl).toBe("");
    // Custom HTTPS domain is allowed for site `url`
    expect(extractNetlifyUrls(JSON.stringify({ url: "https://ownground.ai" }))).toEqual({
      deployUrl: "https://ownground.ai",
      siteUrl: "https://ownground.ai",
    });
  });

  it("M4: non-JSON fallback rejects spoofed/http URLs and strips ANSI + trailing punctuation", () => {
    expect(extractNetlifyUrls("See https://evil.example/x.netlify.app").deployUrl).toBe("");
    expect(extractNetlifyUrls("See https://a.netlify.app.evil.example/path").deployUrl).toBe("");
    expect(extractNetlifyUrls("See http://abc--aurora-web.netlify.app").deployUrl).toBe("");
    expect(
      extractNetlifyUrls("Live: (\x1b[32mhttps://abc--aurora-web.netlify.app\x1b[0m).").deployUrl,
    ).toBe("https://abc--aurora-web.netlify.app");
    expect(
      extractNetlifyUrls('{"level":"info","msg":"deploying"}\nLive: https://abc--aurora-web.netlify.app').deployUrl,
    ).toBe("https://abc--aurora-web.netlify.app");
  });

  it("H2: netlifyProvider passes isolated env (replaceEnv: true) without sibling vendor or npm auth secrets", async () => {
    const saved: Record<string, string | undefined> = {};
    const testEnv: Record<string, string> = {
      NETLIFY_AUTH_TOKEN: "nfp_real_token",
      CLOUDFLARE_API_TOKEN: "cf_secret",
      CLOUDFLARE_ACCOUNT_ID: "cf_acct",
      MATCH_PASSWORD: "match_secret",
      APP_STORE_CONNECT_API_KEY_KEY: "asc_secret",
      SUPPLY_JSON_KEY_DATA: "play_secret",
      SENTRY_AUTH_TOKEN: "sentry_secret",
      NPM_CONFIG__AUTHTOKEN: "npm_secret_token",
      npm_config_auth: "npm_basic_auth",
    };
    for (const [k, v] of Object.entries(testEnv)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }

    let capturedOpts: { cwd: string; env?: Record<string, string>; replaceEnv?: boolean } | undefined;
    const runner: CommandRunner = {
      async run(): Promise<CommandResult> {
        throw new Error("should not call run");
      },
      async runArgv(_file, _args, opts): Promise<CommandResult> {
        capturedOpts = opts;
        return { command: "npx", exitCode: 0, stdout: JSON_OUT, stderr: "" };
      },
    };
    const ctx: ReleaseContext = {
      app: BASE_APP,
      surface: "web",
      releaseId: "rel_aurora_web_1.0.0",
      version: "1.0.0",
      commit: "abc1234",
      workdir: "/tmp/work",
      runner,
      log: () => {},
    };
    const build: BuildResult = { ok: true, outputDir: "/tmp/work/dist", command: {} as CommandResult };

    try {
      const res = await netlifyProvider.deploy(ctx, build, { target: "netlify", site: "aurora-web" });
      expect(res.ok).toBe(true);
      expect(capturedOpts?.replaceEnv).toBe(true);
      expect(capturedOpts?.env?.NETLIFY_AUTH_TOKEN).toBe("nfp_real_token");
      expect(capturedOpts?.env?.CLOUDFLARE_API_TOKEN).toBeUndefined();
      expect(capturedOpts?.env?.CLOUDFLARE_ACCOUNT_ID).toBeUndefined();
      expect(capturedOpts?.env?.MATCH_PASSWORD).toBeUndefined();
      expect(capturedOpts?.env?.APP_STORE_CONNECT_API_KEY_KEY).toBeUndefined();
      expect(capturedOpts?.env?.SUPPLY_JSON_KEY_DATA).toBeUndefined();
      expect(capturedOpts?.env?.SENTRY_AUTH_TOKEN).toBeUndefined();
      expect(capturedOpts?.env?.NPM_CONFIG__AUTHTOKEN).toBeUndefined();
      expect(capturedOpts?.env?.npm_config_auth).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("H2: ShellCommandRunner.runArgv honors replaceEnv: true and does not leak parent env vars", async () => {
    const prev = process.env.HALYARD_LEAK_TEST_SECRET;
    process.env.HALYARD_LEAK_TEST_SECRET = "must_not_leak";
    try {
      const runner = new ShellCommandRunner();
      const res = await runner.runArgv(
        process.execPath,
        ["-e", "process.stdout.write(process.env.HALYARD_LEAK_TEST_SECRET ?? 'CLEAN')"],
        { cwd: process.cwd(), env: { PATH: process.env.PATH ?? "" }, replaceEnv: true },
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("CLEAN");
    } finally {
      if (prev === undefined) delete process.env.HALYARD_LEAK_TEST_SECRET;
      else process.env.HALYARD_LEAK_TEST_SECRET = prev;
    }
  });
});
