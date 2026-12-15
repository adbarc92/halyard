import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadProject } from "../src/lib/server/project.js";
import { seedProject } from "./helpers/seed.js";

const cleanup: string[] = [];

afterEach(() => {
  for (const dir of cleanup.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("B1: loadProject fails closed when configured org.apps_dir is missing", () => {
  it("returns ok:false naming the missing path when apps_dir does not exist", () => {
    const { root } = seedProject();
    cleanup.push(root);

    const cfgPath = join(root, "halyard.config.yml");
    const baseCfg = readFileSync(cfgPath, "utf8");
    writeFileSync(cfgPath, `${baseCfg}\napps_dir: nope-catalogue\n`, "utf8");

    const loaded = loadProject(root);
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.error).toContain("nope-catalogue");
  });
});
