/**
 * Full-lap smoke. The pieces of the release path are unit-tested one by one; this runs the whole
 * path through the real CLI, as an operator would, and checks that one work-item ref survives
 * every hand-off:
 *
 *   launch create --work-item R  →  release run --work-item R --commit S  →  launch link,
 *   flip, reconcile  →  R is in the release record, the launch record, the `status` row and
 *   the FilePublisher record.
 *
 *   npm run smoke:lap
 *
 * Fully offline: a scratch org config, state dir and app (web deploy to `local_dir`), all under
 * one temp folder that is removed afterwards. Before doing anything it refuses to run if any
 * live-mode variable is set (HALYARD_LIVE_*, HALYARD_PUBLISH_ARMED, BLOG_PUBLISH_URL, EMAIL_SEND_URL,
 * HALYARD_APPROVAL_WEBHOOK, ANTHROPIC_API_KEY), so it can never publish, notify or draft live.
 *
 * Every check on a command's output first asserts the output is non-empty (an exit 0 with no
 * output is a failure, not a pass). The lap takes two test seams — `afterStep` (mutate the
 * scratch state after a step) and `stubOutput` (replace a step's stdout) — that
 * tests/smoke-lap.test.ts uses to break one record at a time and prove the lap notices.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(REPO_ROOT, "src", "halyard", "cli.ts");

/** The work item the lap threads through, and the commit it pins. Both are made up. */
export const LAP_WORK_ITEM = "smoke-org/smoke-repo#4242";
export const LAP_COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** Exact names of the variables that arm a live mode; HALYARD_LIVE_* is matched by prefix. */
const LIVE_VARS = [
  "BLOG_PUBLISH_URL",
  "EMAIL_SEND_URL",
  "HALYARD_APPROVAL_WEBHOOK",
  "ANTHROPIC_API_KEY",
  "HALYARD_PUBLISH_ARMED",
  "AUDIENCE_INGEST_URL",
  "AUDIENCE_INGEST_TOKEN",
] as const;

/** The live variables present in `env` (set at all, even empty — an empty one is still a mistake). */
export function liveVarsSet(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((k) => env[k] !== undefined && (k.startsWith("HALYARD_LIVE_") || (LIVE_VARS as readonly string[]).includes(k)))
    .sort();
}

/** Throws, naming each variable, if any live-mode variable is set. Names only, never values. */
export function assertOffline(env: NodeJS.ProcessEnv): void {
  const set = liveVarsSet(env);
  if (set.length > 0) {
    throw new Error(
      `smoke:lap refuses to run: live-mode variable(s) set: ${set.join(", ")}. ` +
        `The lap is offline-only; unset them and run again.`,
    );
  }
}

export interface LapContext {
  /** The scratch folder everything lives in. */
  root: string;
  stateDir: string;
}

export interface LapOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: runs after the named step, may edit files under `ctx.stateDir`. */
  afterStep?: (step: string, ctx: LapContext) => void;
  /** Test seam: replaces the named step's stdout before it is checked. */
  stubOutput?: (step: string, stdout: string) => string;
  log?: (line: string) => void;
}

export interface LapResult {
  /** One line per failed check, each starting with `FAIL <what>:`. Empty means the lap passed. */
  failures: string[];
}

function orgYaml(root: string): string {
  const q = (p: string): string => JSON.stringify(p.replaceAll("\\", "/"));
  return `version: 1
org: { name: Lap }
coordinator:
  backend: git
  state_dir: ${q(join(root, "state"))}
  reconcile_cron: "*/20 * * * *"
  dedup: true
notifications:
  approval_channel_ref: SECRET:HALYARD_APPROVAL_WEBHOOK
drafting:
  provider: anthropic
  model: unused-offline
  api_key_ref: SECRET:ANTHROPIC_API_KEY
  voice_canon: ${q(join(root, "canon"))}
channels:
  blog:
    class: owned
    gate: auto
    publish: { type: http, endpoint_ref: SECRET:BLOG_PUBLISH_URL }
defaults:
  announce_policy: per_surface
`;
}

function appYaml(): string {
  return `version: 1
app: { name: Lap, slug: lap }
version_scheme: { semver: true, tag_pattern: "{surface}-v{version}" }
flags:
  provider: http
  api_key_ref: SECRET:LAP_FLAG_PROVIDER_KEY
  naming: "launch.{slug}.{feature}"
  graduate_after_days: 30
changelog: { source: conventional_commits, since: last_tag }
surfaces:
  web:
    enabled: true
    build: { command: "node build.mjs", output_dir: dist }
    test: { command: "node -e 0" }
    deploy: { target: local_dir, dir: preview }
    prod_url: https://lap.example
    promote_gate: true
triage:
  sentry: { project_ref: SECRET:LAP_SENTRY, org: lap }
  severity_thresholds: { crash_free_users_pct: 99.5 }
  classify: agent
channels:
  enabled: [blog]
  overrides: {}
launch_defaults: { announce_policy: per_surface }
maintenance:
  cert_watch: []
  platform_deadlines: { calendar_ref: SECRET:LAP_CAL }
  dependencies: { tool: renovate, automerge: [patch, minor] }
`;
}

const BUILD_SCRIPT = `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
writeFileSync("dist/index.html", "<!doctype html><title>lap</title>\\n");
`;

interface StepRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the CLI as a user would: a fresh `node` process on the tsx-run entrypoint. */
function runCli(args: string[], env: NodeJS.ProcessEnv): StepRun {
  const res = spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** Parse a step's stdout as JSON, asserting first that it is non-empty. */
function parseOutput(step: string, stdout: string, failures: string[]): unknown {
  if (stdout.trim() === "") {
    failures.push(`FAIL ${step}: the command printed nothing on stdout`);
    return undefined;
  }
  try {
    return JSON.parse(stdout);
  } catch {
    failures.push(`FAIL ${step}: stdout is not JSON: ${stdout.slice(0, 200)}`);
    return undefined;
  }
}

/** Read a record file, asserting first that it exists and is non-empty. */
function readRecord(label: string, path: string, failures: string[]): Record<string, unknown> | undefined {
  if (!existsSync(path)) {
    failures.push(`FAIL ${label}: no file at ${path}`);
    return undefined;
  }
  const text = readFileSync(path, "utf8");
  if (text.trim() === "") {
    failures.push(`FAIL ${label}: the file is empty`);
    return undefined;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function hasRef(list: unknown, ref: string): boolean {
  return Array.isArray(list) && list.includes(ref);
}

export function runLap(options: LapOptions = {}): LapResult {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.error(line));
  // Before anything else — no folder is made and no process is started if this throws.
  assertOffline(env);

  const failures: string[] = [];
  const root = mkdtempSync(join(tmpdir(), "halyard-lap-"));
  try {
    const stateDir = join(root, "state");
    const appDir = join(root, "app");
    const config = join(root, "halyard.config.yml");
    const appConfig = join(appDir, "app.yml");
    const ctx: LapContext = { root, stateDir };
    mkdirSync(appDir, { recursive: true });
    mkdirSync(join(root, "canon"), { recursive: true });
    writeFileSync(config, orgYaml(root), "utf8");
    writeFileSync(appConfig, appYaml(), "utf8");
    writeFileSync(join(appDir, "build.mjs"), BUILD_SCRIPT, "utf8");

    const common = ["--config", config, "--state-dir", stateDir];

    /** Run one CLI step; a non-zero exit or empty/non-JSON output is recorded as a failure. */
    const step = (name: string, args: string[]): unknown => {
      log(`lap: ${name}`);
      const res = runCli(args, env);
      if (res.code !== 0) {
        failures.push(`FAIL ${name}: exited ${res.code}: ${res.stderr.trim().split("\n").slice(-5).join(" | ")}`);
      }
      const stdout = options.stubOutput ? options.stubOutput(name, res.stdout) : res.stdout;
      const parsed = res.code === 0 ? parseOutput(name, stdout, failures) : undefined;
      options.afterStep?.(name, ctx);
      return parsed;
    };

    // 1. launch create
    const created = step("launch create", [
      "launch", "create", "--app", "lap", "--feature", "lap", "--title", "Lap launch",
      "--narrative", "A lap of the whole release path.", "--work-item", LAP_WORK_ITEM,
      "--app-config", appConfig, "--workdir", appDir, ...common,
    ]) as { launch_id?: string; flag?: string } | undefined;
    const launchId = created?.launch_id;
    const flag = created?.flag;
    if (!launchId || !flag) {
      failures.push("FAIL launch create: output has no launch_id/flag; the lap cannot continue");
      return { failures };
    }

    // 2. release run
    const released = step("release run", [
      "release", "run", "--app", "lap", "--surface", "web", "--version", "1.0.0",
      "--commit", LAP_COMMIT, "--work-item", LAP_WORK_ITEM,
      "--app-config", appConfig, "--workdir", appDir, ...common,
    ]) as { release_id?: string } | undefined;
    const releaseId = released?.release_id;
    if (!releaseId) {
      failures.push("FAIL release run: output has no release_id; the lap cannot continue");
      return { failures };
    }

    // 3. link, flip, reconcile
    step("launch link", ["launch", "link", "--launch", launchId, "--release", releaseId, ...common]);
    step("flip", ["flip", "--flag", flag, "--state", "on", "--app", "lap", "--app-config", appConfig, ...common]);
    const reconciled = step("reconcile", ["reconcile", "--app-config", appConfig, ...common]);
    if (reconciled === undefined) return { failures };

    // 4. the ref, in each of the four records
    const statusOut = step("status", ["status", "--release", releaseId, "--state-dir", stateDir, "--config", config]);
    const rows = Array.isArray(statusOut) ? (statusOut as { release_id?: string; work_items?: unknown; state?: string }[]) : [];
    const row = rows.find((r) => r.release_id === releaseId);
    if (!row) failures.push(`FAIL status row: no row for ${releaseId}`);
    else {
      if (!hasRef(row.work_items, LAP_WORK_ITEM)) failures.push(`FAIL status row: work_items lacks ${LAP_WORK_ITEM}`);
      if (row.state !== "live") failures.push(`FAIL status row: expected state live, got ${String(row.state)}`);
    }

    const release = readRecord("release record", join(stateDir, "releases", `${releaseId}.json`), failures);
    if (release) {
      const refs = release.external_refs as { work_items?: unknown; commit_sha?: unknown } | undefined;
      if (!hasRef(refs?.work_items, LAP_WORK_ITEM)) failures.push(`FAIL release record: external_refs.work_items lacks ${LAP_WORK_ITEM}`);
      if (refs?.commit_sha !== LAP_COMMIT) failures.push("FAIL release record: external_refs.commit_sha is not the pinned commit");
    }

    const launch = readRecord("launch record", join(stateDir, "launches", `${launchId}.json`), failures);
    if (launch && !hasRef(launch.work_items, LAP_WORK_ITEM)) failures.push(`FAIL launch record: work_items lacks ${LAP_WORK_ITEM}`);

    const pubDir = join(stateDir, "publicity", "published");
    const pubFiles = existsSync(pubDir) ? readdirSync(pubDir).filter((f) => f.endsWith(".json")) : [];
    if (pubFiles.length === 0) failures.push(`FAIL publisher record: nothing published under ${pubDir}`);
    else {
      const pubs = pubFiles.map((f) => readRecord("publisher record", join(pubDir, f), failures));
      if (!pubs.some((p) => p && hasRef(p.work_items, LAP_WORK_ITEM))) {
        failures.push(`FAIL publisher record: no published record lists ${LAP_WORK_ITEM}`);
      }
    }
    return { failures };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function main(): number {
  try {
    const { failures } = runLap();
    if (failures.length > 0) {
      for (const f of failures) console.error(f);
      console.error(`smoke:lap FAILED (${failures.length} check(s))`);
      return 1;
    }
    console.error("smoke:lap PASS: the work item reached the release, launch, status and publisher records");
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
