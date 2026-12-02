import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("every command rejects a flag it does not declare with exit 2", async () => {
    const invocations: string[][] = [
      ["release", "run"],
      ["reconcile"],
      ["triage"],
      ["maintenance"],
      ["status"],
      ["payments", "verify"],
      ["preflight"],
      ["license"],
      ["queue"],
      ["approve"],
      ["launch", "create"],
      ["launch", "link"],
      ["flip"],
      ["app", "init"],
      ["onboard"],
    ];
    for (const cmd of invocations) {
      expect(await dispatch([...cmd, "--state-dir", stateDir, "--nope", "1"]), cmd.join(" ")).toBe(2);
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
