import { describe, expect, it } from "vitest";
import { netlifyProvider, extractNetlifyUrls } from "../src/halyard/surfaces/deploy/netlify.js";
import { getDeployProvider, validateDeployConfig } from "../src/halyard/surfaces/index.js";
import type {
  BuildResult,
  CommandResult,
  CommandRunner,
  ReleaseContext,
} from "../src/halyard/surfaces/types.js";
import type { AppConfig } from "../src/halyard/config/app-config.schema.js";

/** Records every call so a test can assert WHICH path (shell `run` vs no-shell `runArgv`)
 * was used and with exactly which argv — no real `netlify-cli` is on the test machine. */
interface RunCall {
  via: "run" | "runArgv";
  command?: string;
  file?: string;
  args?: string[];
  cwd: string;
}

class FakeCommandRunner implements CommandRunner {
  readonly calls: RunCall[] = [];
  constructor(private readonly result: Partial<CommandResult> = {}) {}

  async run(command: string, opts: { cwd: string }): Promise<CommandResult> {
    this.calls.push({ via: "run", command, cwd: opts.cwd });
    return this.done(command);
  }

  async runArgv(file: string, args: string[], opts: { cwd: string }): Promise<CommandResult> {
    this.calls.push({ via: "runArgv", file, args, cwd: opts.cwd });
    return this.done([file, ...args].join(" "));
  }

  private done(label: string): CommandResult {
    return {
      command: label,
      exitCode: this.result.exitCode ?? 0,
      stdout: this.result.stdout ?? "",
      stderr: this.result.stderr ?? "",
    };
  }
}

const buildOf = (outputDir: string): BuildResult => ({
  ok: true,
  outputDir,
  command: {} as CommandResult,
});

function ctxFor(runner: CommandRunner, logs: string[] = [], workdir = "/tmp/work"): ReleaseContext {
  return {
    app: {} as AppConfig,
    surface: "web",
    releaseId: "rel_aurora_web_1.0.0",
    version: "1.0.0",
    commit: "abc1234",
    workdir,
    runner,
    log: (line: string) => logs.push(line),
  };
}

const DEPLOY_URL = "https://6789abcd--aurora-web.netlify.app";
const SITE_URL = "https://aurora-web.netlify.app";
const jsonOut = JSON.stringify({
  site_id: "11111111-2222-3333-4444-555555555555",
  site_name: "aurora-web",
  deploy_id: "6789abcd",
  deploy_url: DEPLOY_URL,
  logs: "https://app.netlify.com/sites/aurora-web/deploys/6789abcd",
  function_logs: "https://app.netlify.com/sites/aurora-web/logs/functions",
  edge_function_logs: "https://app.netlify.com/sites/aurora-web/logs/edge-functions",
  url: SITE_URL,
});

describe("netlify deploy provider", () => {
  it("is registered under the `netlify` target", () => {
    expect(getDeployProvider("netlify")).toBe(netlifyProvider);
  });

  it("deploys via runArgv (NO shell) with the exact argv, parses deploy_url, ok:true", async () => {
    const runner = new FakeCommandRunner({ stdout: jsonOut });
    const deploy = await netlifyProvider.deploy(ctxFor(runner), buildOf("/tmp/work/dist"), {
      target: "netlify",
      site: "aurora-web",
    });

    // The deploy path used ONLY runArgv (no shell `run`), exactly once.
    expect(runner.calls).toHaveLength(1);
    const call = runner.calls[0]!;
    expect(call.via).toBe("runArgv");
    expect(call.file).toBe("npx");
    expect(call.cwd).toBe("/tmp/work");
    expect(call.args).toEqual([
      "--yes", "netlify-cli", "deploy",
      "--prod",
      "--no-build",
      "--dir", "/tmp/work/dist",
      "--site", "aurora-web",
      "--message", "abc1234",
      "--json",
    ]);

    expect(deploy.ok).toBe(true);
    expect(deploy.previewUrl).toBe(DEPLOY_URL);
    expect(deploy.details).toMatchObject({
      target: "netlify",
      site: "aurora-web",
      exitCode: 0,
      siteUrl: SITE_URL,
      deployId: "6789abcd",
    });
  });

  it("never passes the token as a flag and never logs it", async () => {
    const prev = process.env.NETLIFY_AUTH_TOKEN;
    process.env.NETLIFY_AUTH_TOKEN = "nfp_super_secret_value";
    try {
      const runner = new FakeCommandRunner({ stdout: jsonOut });
      const logs: string[] = [];
      await netlifyProvider.deploy(ctxFor(runner, logs), buildOf("/tmp/work/dist"), {
        target: "netlify",
        site: "aurora-web",
      });
      const args = runner.calls[0]!.args!;
      expect(args).not.toContain("--auth");
      expect(args.join(" ")).not.toContain("nfp_super_secret_value");
      expect(logs.join("\n")).not.toContain("nfp_super_secret_value");
    } finally {
      if (prev === undefined) delete process.env.NETLIFY_AUTH_TOKEN;
      else process.env.NETLIFY_AUTH_TOKEN = prev;
    }
  });

  it("a shell-metacharacter site/outputDir stays a single literal argv element", async () => {
    const runner = new FakeCommandRunner({ stdout: jsonOut });
    await netlifyProvider.deploy(ctxFor(runner), buildOf("/tmp/work/dist; rm -rf /"), {
      target: "netlify",
      site: "site$(whoami)",
    });
    const args = runner.calls[0]!.args!;
    expect(args[args.indexOf("--dir") + 1]).toBe("/tmp/work/dist; rm -rf /");
    expect(args[args.indexOf("--site") + 1]).toBe("site$(whoami)");
    expect(runner.calls.every((c) => c.via === "runArgv")).toBe(true);
  });

  it("a non-zero exit code yields ok:false", async () => {
    const runner = new FakeCommandRunner({ exitCode: 1, stdout: jsonOut });
    const deploy = await netlifyProvider.deploy(ctxFor(runner), buildOf("/tmp/work/dist"), {
      target: "netlify",
      site: "aurora-web",
    });
    expect(deploy.ok).toBe(false);
  });

  it("no URL in stdout yields ok:false with an empty previewUrl", async () => {
    const runner = new FakeCommandRunner({ exitCode: 0, stdout: "Deploy failed.\n" });
    const deploy = await netlifyProvider.deploy(ctxFor(runner), buildOf("/tmp/work/dist"), {
      target: "netlify",
      site: "aurora-web",
    });
    expect(deploy.ok).toBe(false);
    expect(deploy.previewUrl).toBe("");
  });
});

describe("extractNetlifyUrls helper", () => {
  it("prefers deploy_url and reports url + deploy_id from --json output", () => {
    expect(extractNetlifyUrls(jsonOut)).toEqual({
      deployUrl: DEPLOY_URL,
      siteUrl: SITE_URL,
      deployId: "6789abcd",
    });
  });

  it("tolerates log lines around the JSON object", () => {
    const out = `Deploying to main site URL...\n${jsonOut}\n`;
    expect(extractNetlifyUrls(out).deployUrl).toBe(DEPLOY_URL);
  });

  it("falls back to url when deploy_url is absent", () => {
    expect(extractNetlifyUrls(JSON.stringify({ url: SITE_URL })).deployUrl).toBe(SITE_URL);
  });

  it("falls back to the first *.netlify.app URL in non-JSON text", () => {
    const out = "Website draft URL: https://abc--aurora-web.netlify.app\nDone.";
    expect(extractNetlifyUrls(out).deployUrl).toBe("https://abc--aurora-web.netlify.app");
  });

  it("returns an empty deployUrl when no URL is present", () => {
    expect(extractNetlifyUrls("no url here").deployUrl).toBe("");
    expect(extractNetlifyUrls("{not json").deployUrl).toBe("");
  });
});

describe("netlify deploy config validation (registry surface guard + strict schema)", () => {
  it("validates for the web surface (its only surface)", () => {
    expect(() => validateDeployConfig("web", { target: "netlify", site: "aurora-web" })).not.toThrow();
  });

  it("requires a non-empty site", () => {
    expect(() => validateDeployConfig("web", { target: "netlify" })).toThrow();
    expect(() => validateDeployConfig("web", { target: "netlify", site: "" })).toThrow();
  });

  it("rejects netlify on a non-web surface (web-only guard)", () => {
    expect(() => validateDeployConfig("desktop", { target: "netlify", site: "x" })).toThrow(
      /not valid for the desktop surface/,
    );
  });

  it("rejects an unknown extra field, including a token in config (strict schema)", () => {
    expect(() => validateDeployConfig("web", { target: "netlify", site: "x", extra: 1 })).toThrow();
    expect(() =>
      validateDeployConfig("web", { target: "netlify", site: "x", auth_token: "nfp_x" }),
    ).toThrow();
  });
});
