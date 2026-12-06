import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMAND_FLAGS, dispatch } from "../src/halyard/cli.js";

// The commands print JSON to stdout / logs to stderr; silence them for clean test output.
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let stateDir: string;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  stateDir = mkdtempSync(join(tmpdir(), "halyard-cli-"));
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  rmSync(stateDir, { recursive: true, force: true });
});

describe("CLI dispatch (exit-code contract)", () => {
  it("an unknown command prints usage and returns 2", async () => {
    expect(await dispatch(["wat"])).toBe(2);
    expect(await dispatch([])).toBe(2);
  });

  it("status and queue succeed (exit 0) against an empty state dir", async () => {
    expect(await dispatch(["status", "--state-dir", stateDir])).toBe(0);
    expect(await dispatch(["queue", "--state-dir", stateDir])).toBe(0);
  });

  it("reconcile over an empty state dir is a clean no-op (exit 0)", async () => {
    // Scoped to a single app: acting over the whole onboarded portfolio (>1 app) is gated
    // behind the Pro/self-host entitlement, which this exit-code contract test doesn't assert.
    expect(await dispatch(["reconcile", "--apps", "aurora", "--state-dir", stateDir])).toBe(0);
  });

  it("flip rejects a --state other than on|off", async () => {
    await expect(
      dispatch(["flip", "--flag", "launch.aurora.x", "--state", "maybe", "--state-dir", stateDir]),
    ).rejects.toThrow(/--state must be/);
  });

  it("release run fails loudly when a required flag is missing", async () => {
    await expect(dispatch(["release", "run", "--app", "aurora", "--version", "1.0.0"])).rejects.toThrow(/surface/);
  });

  it("release run --bogus x exits 2, names the flag and the accepted set, and writes nothing", async () => {
    const code = await dispatch([
      "release", "run", "--app", "aurora", "--surface", "web", "--version", "1.0.0",
      "--state-dir", stateDir, "--bogus", "x",
    ]);
    expect(code).toBe(2);
    expect(readdirSync(stateDir)).toEqual([]);
    const stderr = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(stderr).toMatch(/unknown flag --bogus/);
    for (const f of COMMAND_FLAGS["release run"]) expect(stderr).toContain(`--${f}`);
  });

  it("every command rejects a flag it does not declare with exit 2, naming that flag alone", async () => {
    // [argv prefix, the COMMAND_FLAGS entry it is checked against]. --state-dir goes only to the
    // commands that declare it, so the exit 2 can only come from --nope.
    const invocations: Array<[string[], keyof typeof COMMAND_FLAGS]> = [
      [["release", "run"], "release run"],
      [["reconcile"], "reconcile"],
      [["triage"], "triage"],
      [["maintenance"], "maintenance"],
      [["status"], "status"],
      [["payments", "verify"], "payments verify"],
      [["preflight"], "preflight"],
      [["license"], "license"],
      [["queue"], "queue"],
      [["approve"], "approve"],
      [["launch", "create"], "launch create"],
      [["launch", "link"], "launch link"],
      [["flip"], "flip"],
      [["app", "init"], "app init"],
      [["onboard"], "app init"],
      [["first-launch", "record"], "first-launch record"],
      [["autorelease"], "autorelease"],
    ];
    expect(new Set(invocations.map(([, command]) => command))).toEqual(new Set(Object.keys(COMMAND_FLAGS)));
    for (const [argv, command] of invocations) {
      const accepted: readonly string[] = COMMAND_FLAGS[command];
      const stateFlag = accepted.includes("state-dir") ? ["--state-dir", stateDir] : [];
      errSpy.mockClear();
      expect(await dispatch([...argv, ...stateFlag, "--nope", "1"]), argv.join(" ")).toBe(2);
      const stderr = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
      expect(stderr, argv.join(" ")).toContain(`halyard ${command}: unknown flag --nope\n`);
    }
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("an unquoted --work-item alias exits 2, names the stray token, and writes nothing", async () => {
    const code = await dispatch([
      "release", "run", "--app", "aurora", "--surface", "web", "--version", "1.0.0",
      "--state-dir", stateDir, "--work-item", "owner/repo#12", "tt:abc",
    ]);
    expect(code).toBe(2);
    expect(readdirSync(stateDir)).toEqual([]);
    const stderr = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(stderr).toMatch(/halyard release run: unexpected argument "tt:abc"/);
  });

  it("a stray positional after the subcommand exits 2 and names the token", async () => {
    expect(await dispatch(["status", "stuck", "--state-dir", stateDir])).toBe(2);
    expect(await dispatch(["queue", "all", "--state-dir", stateDir])).toBe(2);
    expect(await dispatch(["launch", "link", "lnch_x", "--state-dir", stateDir])).toBe(2);
    const stderr = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(stderr).toContain('halyard status: unexpected argument "stuck"');
    expect(stderr).toContain('halyard queue: unexpected argument "all"');
    expect(stderr).toContain('halyard launch link: unexpected argument "lnch_x"');
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("--help is not a flag: it exits 2 with the accepted set, as the CHANGELOG says", async () => {
    expect(await dispatch(["status", "--state-dir", stateDir, "--help"])).toBe(2);
    const stderr = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(stderr).toContain("halyard status: unknown flag --help\naccepted: --config, --release, --state-dir, --stuck");

    const changelog = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "CHANGELOG.md"), "utf8");
    expect(changelog.replace(/\s+/g, " ")).toContain("`--help` is not a flag either: `halyard <command> --help` now exits 2");
  });

  it("a flag one command accepts is still unknown to another", async () => {
    // --stuck belongs to status, not queue.
    expect(await dispatch(["queue", "--state-dir", stateDir, "--stuck"])).toBe(2);
    expect(await dispatch(["status", "--state-dir", stateDir, "--stuck"])).toBe(0);
  });

  it("release run rejects an unsupported --surface", async () => {
    await expect(
      dispatch(["release", "run", "--app", "aurora", "--surface", "smartfridge", "--version", "1.0.0"]),
    ).rejects.toThrow(/surface/);
  });
});
