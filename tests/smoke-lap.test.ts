import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LAP_WORK_ITEM, assertOffline, liveVarsSet, runLap, type LapContext } from "../scripts/smoke/lap.js";
import { FilePublisher } from "../src/halyard/publicity/publishers.js";

// The lap spawns the real CLI six times, so each lap gets a generous timeout.
const LAP_TIMEOUT = 180_000;

/** Rewrite every JSON file in `dir` (or the one named) through `edit`. */
function editJson(dir: string, edit: (doc: Record<string, unknown>) => void, only?: string): void {
  expect(existsSync(dir)).toBe(true);
  const files = readdirSync(dir).filter((f) => f.endsWith(".json") && (only === undefined || f.startsWith(only)));
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) {
    const text = readFileSync(join(dir, f), "utf8");
    expect(text.trim()).not.toBe("");
    const doc = JSON.parse(text) as Record<string, unknown>;
    edit(doc);
    writeFileSync(join(dir, f), JSON.stringify(doc, null, 2), "utf8");
  }
}

const stripRelease = (_step: string, ctx: LapContext): void =>
  editJson(join(ctx.stateDir, "releases"), (d) => {
    const refs = d.external_refs as Record<string, unknown>;
    delete refs.work_items;
  });
const stripLaunch = (ctx: LapContext): void =>
  editJson(join(ctx.stateDir, "launches"), (d) => {
    delete d.work_items;
  });
const stripPublisher = (ctx: LapContext): void =>
  editJson(join(ctx.stateDir, "publicity", "published"), (d) => {
    delete d.work_items;
  });

describe("smoke lap (scripts/smoke/lap.ts)", () => {
  it("passes when the work item survives every hand-off", () => {
    const { failures } = runLap({ log: () => {} });
    expect(failures).toEqual([]);
  }, LAP_TIMEOUT);

  // Each case breaks exactly one of the four records and expects the lap to name it.
  it("fails when the release record loses the ref", () => {
    const { failures } = runLap({
      log: () => {},
      afterStep: (step, ctx) => {
        if (step === "release run") stripRelease(step, ctx);
      },
    });
    expect(failures.some((f) => f.startsWith("FAIL release record:"))).toBe(true);
  }, LAP_TIMEOUT);

  it("fails when the launch record loses the ref", () => {
    const { failures } = runLap({
      log: () => {},
      afterStep: (step, ctx) => {
        if (step === "launch create") stripLaunch(ctx);
      },
    });
    expect(failures.filter((f) => f.startsWith("FAIL launch record:"))).toHaveLength(1);
    expect(failures.some((f) => f.startsWith("FAIL release record:"))).toBe(false);
  }, LAP_TIMEOUT);

  it("fails when the status row loses the ref (stubbed status output)", () => {
    const { failures } = runLap({
      log: () => {},
      stubOutput: (step, stdout) => {
        if (step !== "status") return stdout;
        expect(stdout.trim()).not.toBe("");
        const rows = JSON.parse(stdout) as { work_items: string[] }[];
        return JSON.stringify(rows.map((r) => ({ ...r, work_items: [] })));
      },
    });
    expect(failures.filter((f) => f.startsWith("FAIL status row:"))).toHaveLength(1);
    expect(failures.filter((f) => f.startsWith("FAIL release record:"))).toHaveLength(0);
  }, LAP_TIMEOUT);

  it("fails when the FilePublisher record loses the ref", () => {
    const { failures } = runLap({
      log: () => {},
      afterStep: (step, ctx) => {
        if (step === "reconcile") stripPublisher(ctx);
      },
    });
    expect(failures.filter((f) => f.startsWith("FAIL publisher record:"))).toHaveLength(1);
    expect(failures).toHaveLength(1);
  }, LAP_TIMEOUT);

  it("fails, rather than passes, when a command prints nothing", () => {
    const { failures } = runLap({
      log: () => {},
      stubOutput: (step, stdout) => (step === "status" ? "" : stdout),
    });
    expect(failures.some((f) => f.includes("FAIL status") && f.includes("printed nothing"))).toBe(true);
  }, LAP_TIMEOUT);
});

describe("smoke lap refuses to run live", () => {
  const live = [
    "HALYARD_LIVE_PUBLISH",
    "HALYARD_LIVE_MERGE",
    "BLOG_PUBLISH_URL",
    "EMAIL_SEND_URL",
    "HALYARD_APPROVAL_WEBHOOK",
    "ANTHROPIC_API_KEY",
    "HALYARD_PUBLISH_ARMED",
    "AUDIENCE_INGEST_URL",
    "AUDIENCE_INGEST_TOKEN",
  ];

  it.each(live)("refuses when %s is set, naming it but not its value", (name) => {
    const env = { PATH: "p", [name]: "not-a-real-value" };
    expect(liveVarsSet(env)).toEqual([name]);
    expect(() => assertOffline(env)).toThrow(name);
    expect(() => assertOffline(env)).not.toThrow(/not-a-real-value/);
  });

  it("treats an empty live variable as set, and a clean environment as fine", () => {
    expect(() => assertOffline({ ANTHROPIC_API_KEY: "" })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => assertOffline({ PATH: "p" })).not.toThrow();
  });

  it("runLap stops before making a scratch folder or starting a command", () => {
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith("halyard-lap-")).length;
    expect(() => runLap({ env: { HALYARD_LIVE_MERGE: "1" }, log: () => {} })).toThrow(/HALYARD_LIVE_MERGE/);
    const after = readdirSync(tmpdir()).filter((f) => f.startsWith("halyard-lap-")).length;
    expect(after).toBe(before);
  });

  it("the npm entrypoint exits non-zero with the refusal on stderr", () => {
    const run = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/smoke/lap.ts")], {
      encoding: "utf8",
      env: { ...process.env, HALYARD_LIVE_MERGE: "1" },
    });
    expect(run.status).toBe(1);
    expect(run.stderr.trim()).not.toBe("");
    expect(run.stderr).toContain("refuses to run");
    expect(run.stderr).not.toContain("lap: launch create");
  });
});

describe("FilePublisher record", () => {
  it("carries the launch id and work items, and omits work_items when there are none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halyard-pub-"));
    try {
      const pub = new FilePublisher(dir, () => "2026-01-01T00:00:00.000Z");
      const ref = { kind: "env", name: "X" } as never;
      await pub.publish("blog", { channel: "blog", title: "With", body: "b" }, ref, {
        launchId: "launch_1",
        workItems: [LAP_WORK_ITEM],
      });
      await pub.publish("blog", { channel: "blog", title: "Without", body: "b" }, ref, {
        launchId: "launch_2",
        workItems: [],
      });
      const read = (id: string): Record<string, unknown> =>
        JSON.parse(readFileSync(join(dir, "publicity", "published", `${id}.json`), "utf8"));
      const withItems = read("pub_blog_all_launch_1-with");
      expect(withItems.work_items).toEqual([LAP_WORK_ITEM]);
      expect(withItems.launch_id).toBe("launch_1");
      expect(read("pub_blog_all_launch_2-without")).not.toHaveProperty("work_items");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
