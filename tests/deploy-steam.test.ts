// tests/deploy-steam.test.ts — frozen oracle for Steam (SteamPipe / steamcmd) desktop deploy provider.
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assessReadiness,
  deployTargets,
  envSecretStore,
  getDeployProvider,
  setSecretStore,
  validateDeployConfig,
  type AppConfig,
  type CommandRunner,
  type OrgConfig,
  type ReleaseContext,
} from "../src/halyard/index.js";
import { buildAppBuildVdf, extractSteamBuildId } from "../src/halyard/surfaces/deploy/steam.js";

const FAKE_USER = "example_buildbot";
const FAKE_VDF_SECRET = "test_fake_steam_guard_vdf_998877";

afterEach(() => {
  setSecretStore(envSecretStore);
  vi.restoreAllMocks();
});

function makeContext(runner: CommandRunner, logs: string[]): ReleaseContext {
  return {
    releaseId: "rel_aurora_desktop_1.2.3",
    app: { app: { name: "Aurora", slug: "aurora" } } as AppConfig,
    surface: "desktop",
    version: "1.2.3",
    commit: "abcdef1234567890",
    workdir: process.cwd(),
    runner,
    log: (m) => logs.push(m),
  };
}

describe("steam deploy provider: registry & config validation", () => {
  it("is registered for the desktop surface only", () => {
    expect(deployTargets()).toContain("steam");
    expect(getDeployProvider("steam").surfaces).toEqual(["desktop"]);
    expect(() =>
      validateDeployConfig("web", { target: "steam", app_id: 480, depot_id: 481 }),
    ).toThrow(/not valid for the web surface/i);
  });

  it("accepts minimal and full desktop configs", () => {
    expect(
      validateDeployConfig("desktop", { target: "steam", app_id: 480, depot_id: 481 }),
    ).toEqual({ target: "steam", app_id: 480, depot_id: 481 });

    expect(
      validateDeployConfig("desktop", {
        target: "steam",
        app_id: 480,
        depot_id: 481,
        branch: "beta",
        publisher: "OpenBarclay",
        preview: true,
      }),
    ).toEqual({
      target: "steam",
      app_id: 480,
      depot_id: 481,
      branch: "beta",
      publisher: "OpenBarclay",
      preview: true,
    });
  });

  it("rejects setting the live default branch via SteamPipe (dark-release invariant)", () => {
    expect(() =>
      validateDeployConfig("desktop", { target: "steam", app_id: 480, depot_id: 481, branch: "default" }),
    ).toThrow(/default/i);
    expect(() =>
      validateDeployConfig("desktop", { target: "steam", app_id: 480, depot_id: 481, branch: "DEFAULT" }),
    ).toThrow(/default/i);
  });

  it("rejects credentials or unknown keys in config (strict schema, invariant #4)", () => {
    expect(() =>
      validateDeployConfig("desktop", {
        target: "steam",
        app_id: 480,
        depot_id: 481,
        username: "nope",
      }),
    ).toThrow();
    expect(() =>
      validateDeployConfig("desktop", {
        target: "steam",
        app_id: 480,
        depot_id: 481,
        password: "nope",
      }),
    ).toThrow();
    expect(() =>
      validateDeployConfig("desktop", {
        target: "steam",
        app_id: 0,
        depot_id: 481,
      }),
    ).toThrow();
    expect(() =>
      validateDeployConfig("desktop", {
        target: "steam",
        app_id: 480,
        depot_id: 481,
        branch: 'bad"branch',
      }),
    ).toThrow();
  });
});

describe("buildAppBuildVdf & extractSteamBuildId", () => {
  it("generates a SteamPipe AppBuild VDF with empty SetLive by default and sanitizes injection characters", () => {
    const vdf = buildAppBuildVdf({
      appId: 480,
      depotId: 481,
      contentRoot: "/tmp/build/out",
      buildOutput: "/tmp/steam-out",
      desc: 'OpenBarclay v1.2.3 "injected"\n"SetLive" "default"',
    });

    expect(vdf).toContain('"AppID" "480"');
    expect(vdf).toContain('"481"');
    expect(vdf).toContain('"SetLive" ""');
    expect(vdf).toContain('"Preview" "0"');
    expect(vdf).toContain('"LocalPath" "*"');
    expect(vdf).toContain('"FileExclusion" ".git"');
    // Injected newline + SetLive directive must be stripped/neutralized, never a separate VDF line.
    expect(vdf).not.toMatch(/^\s*"SetLive"\s+"default"/m);
  });

  it("extracts BuildID from steamcmd output", () => {
    expect(
      extractSteamBuildId("Uploading content...\nSuccessfully finished appID 480 (BuildID 14285714)\n"),
    ).toBe("14285714");
    expect(extractSteamBuildId("BuildID: 999001")).toBe("999001");
    expect(extractSteamBuildId("no build id here")).toBeUndefined();
  });
});

describe("steamProvider.deploy", () => {
  it("invokes steamcmd via runArgv only, writes and cleans up a temp VDF, never logs credentials, and parses BuildID", async () => {
    setSecretStore({
      get: (n) =>
        n === "STEAM_USERNAME"
          ? FAKE_USER
          : n === "STEAM_CONFIG_VDF"
            ? FAKE_VDF_SECRET
            : undefined,
    });

    let capturedCmd = "";
    let capturedArgs: string[] = [];
    let vdfDuringRun = "";
    let vdfPath = "";

    const runner: CommandRunner = {
      run: vi.fn(async () => {
        throw new Error("steamProvider must never call shell runner.run()");
      }),
      runArgv: vi.fn(async (cmd, args) => {
        capturedCmd = cmd;
        capturedArgs = [...args];
        const idx = args.indexOf("+run_app_build");
        vdfPath = idx >= 0 ? args[idx + 1]! : "";
        vdfDuringRun = readFileSync(vdfPath, "utf8");
        return {
          command: `${cmd} ${args.join(" ")}`,
          exitCode: 0,
          stdout: "Uploading...\nSuccessfully finished appID 480 (BuildID 77665544)\n",
          stderr: "",
        };
      }),
    };

    const logs: string[] = [];
    const provider = getDeployProvider("steam");
    const result = await provider.deploy(
      makeContext(runner, logs),
      { ok: true, outputDir: "dist/desktop", command: { command: "build", exitCode: 0, stdout: "", stderr: "" } },
      { target: "steam", app_id: 480, depot_id: 481, branch: "beta", publisher: "OpenBarclay" },
    );

    expect(runner.run).not.toHaveBeenCalled();
    expect(capturedCmd).toBe("steamcmd");
    expect(capturedArgs.slice(0, 6)).toEqual([
      "+@ShutdownOnFailedCommand", "1",
      "+@NoPromptForPassword", "1",
      "+login", FAKE_USER,
    ]);
    expect(capturedArgs[6]).toBe("+run_app_build");
    expect(capturedArgs[8]).toBe("+quit");
    // No password or VDF secret ever passed in argv or logs.
    expect(capturedArgs.join(" ")).not.toContain(FAKE_VDF_SECRET);
    expect(logs.join("\n")).not.toContain(FAKE_USER);
    expect(logs.join("\n")).not.toContain(FAKE_VDF_SECRET);

    // VDF existed during run with expected fields, and was cleaned up after run.
    expect(vdfDuringRun).toContain('"AppID" "480"');
    expect(vdfDuringRun).toContain('"SetLive" "beta"');
    expect(vdfDuringRun).toContain("OpenBarclay");
    expect(existsSync(vdfPath)).toBe(false);

    expect(result.ok).toBe(true);
    expect(result.previewUrl).toBe("https://partner.steamgames.com/apps/builds/480");
    expect(result.externalRefs).toEqual({
      steam_app_id: "480",
      steam_build_id: "77665544",
    });
    expect(result.details.buildId).toBe("77665544");
    expect(result.details.publisher).toBe("OpenBarclay");
  });

  it("fails closed without invoking steamcmd when STEAM_USERNAME is missing", async () => {
    setSecretStore({ get: () => undefined });
    const runner: CommandRunner = {
      run: vi.fn(),
      runArgv: vi.fn(),
    };
    const logs: string[] = [];
    const result = await getDeployProvider("steam").deploy(
      makeContext(runner, logs),
      { ok: true, outputDir: "dist/desktop", command: { command: "build", exitCode: 0, stdout: "", stderr: "" } },
      { target: "steam", app_id: 480, depot_id: 481 },
    );
    expect(result.ok).toBe(false);
    expect(runner.runArgv).not.toHaveBeenCalled();
  });

  it("returns ok: false and cleans up VDF on non-zero steamcmd exit", async () => {
    setSecretStore({ get: (n) => (n === "STEAM_USERNAME" ? FAKE_USER : undefined) });
    let vdfPath = "";
    const runner: CommandRunner = {
      run: vi.fn(),
      runArgv: vi.fn(async (_cmd, args) => {
        vdfPath = args[args.indexOf("+run_app_build") + 1]!;
        return { command: "steamcmd", exitCode: 8, stdout: "ERROR! Failed to commit build", stderr: "" };
      }),
    };
    const result = await getDeployProvider("steam").deploy(
      makeContext(runner, []),
      { ok: true, outputDir: "dist/desktop", command: { command: "build", exitCode: 0, stdout: "", stderr: "" } },
      { target: "steam", app_id: 480, depot_id: 481 },
    );
    expect(result.ok).toBe(false);
    expect(result.externalRefs).toEqual({});
    expect(existsSync(vdfPath)).toBe(false);
  });
});

describe("preflight for desktop steam target", () => {
  const org = {
    version: 1,
    org: { name: "TestOrg" },
    coordinator: { backend: "git", state_dir: "./state", reconcile_cron: "*/20 * * * *", dedup: true },
    notifications: { approval_channel_ref: "SECRET:HALYARD_APPROVAL_WEBHOOK" },
    drafting: { provider: "anthropic", model: "m", api_key_ref: "SECRET:ANTHROPIC_API_KEY", voice_canon: "./canon" },
    channels: {},
    defaults: { announce_policy: "per_surface" },
  } as unknown as OrgConfig;

  const steamApp = {
    version: 1,
    app: { name: "Aurora", slug: "aurora" },
    version_scheme: { semver: true, tag_pattern: "{surface}-v{version}" },
    flags: { provider: "http", api_url: "https://flags.example", api_key_ref: "SECRET:FKEY", naming: "launch.{slug}.{feature}", graduate_after_days: 30 },
    changelog: { source: "conventional_commits", since: "last_tag" },
    surfaces: {
      desktop: {
        enabled: true,
        build: { command: "echo build", output_dir: "dist" },
        test: { command: "echo test" },
        deploy: { target: "steam", app_id: 480, depot_id: 481, publisher: "OpenBarclay" },
      },
    },
    triage: { sentry: { project_ref: "SECRET:SPROJ", org: "o" }, severity_thresholds: { crash_free_users_pct: 99 }, classify: "rule" },
    channels: { enabled: [], overrides: {} },
    launch_defaults: { announce_policy: "per_surface" },
    maintenance: { cert_watch: [], platform_deadlines: { calendar_ref: "SECRET:CAL" }, dependencies: { tool: "renovate", automerge: ["patch"] } },
  } as unknown as AppConfig;

  it("requires STEAM_USERNAME and STEAM_CONFIG_VDF when desktop uses steam", () => {
    const baseSecrets: Record<string, string> = {
      HALYARD_APPROVAL_WEBHOOK: "https://hook.example",
      FKEY: "k",
      SENTRY_AUTH_TOKEN: "s",
      SPROJ: "p",
    };

    const missing = assessReadiness(steamApp, org, (n) => baseSecrets[n]);
    const rowMissing = missing.items.find((i) => i.integration === "desktop-deploy");
    expect(rowMissing).toBeDefined();
    expect(rowMissing?.required).toBe(true);
    expect(rowMissing?.configured).toBe(false);
    expect(missing.ready).toBe(false);

    const complete = assessReadiness(steamApp, org, (n) => ({
      ...baseSecrets,
      STEAM_USERNAME: FAKE_USER,
      STEAM_CONFIG_VDF: FAKE_VDF_SECRET,
    })[n]);
    const rowOk = complete.items.find((i) => i.integration === "desktop-deploy");
    expect(rowOk?.configured).toBe(true);
    expect(complete.ready).toBe(true);
  });
});
