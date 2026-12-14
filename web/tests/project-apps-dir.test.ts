import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function writeApp(dir: string, slug: string, name: string): void {
  const sample = readFileSync(join(process.cwd(), "..", "apps", "aurora", "app.yml"), "utf8");
  mkdirSync(join(dir, slug), { recursive: true });
  writeFileSync(
    join(dir, slug, "app.yml"),
    sample.replace("{ name: Aurora, slug: aurora }", `{ name: ${name}, slug: ${slug} }`),
    "utf8",
  );
}

describe("loadProject honors org.apps_dir (R19)", () => {
  it("resolves a relative apps_dir against the project root instead of reading ./apps", () => {
    const { root } = seedProject();
    cleanup.push(root);

    const customApps = join(root, "ops", "catalogue");
    writeApp(customApps, "borealis", "Borealis");

    const cfgPath = join(root, "halyard.config.yml");
    const baseCfg = readFileSync(cfgPath, "utf8");
    writeFileSync(cfgPath, `${baseCfg}\napps_dir: ops/catalogue\n`, "utf8");

    const loaded = loadProject(root);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.apps.map((a) => a.app.slug)).toEqual(["borealis"]);
  });

  it("resolves an absolute apps_dir path", () => {
    const { root } = seedProject();
    const { root: outside } = seedProject();
    cleanup.push(root, outside);

    const absApps = join(outside, "external-apps");
    writeApp(absApps, "cassiopeia", "Cassiopeia");

    const cfgPath = join(root, "halyard.config.yml");
    const baseCfg = readFileSync(cfgPath, "utf8");
    writeFileSync(cfgPath, `${baseCfg}\napps_dir: ${JSON.stringify(absApps)}\n`, "utf8");

    const loaded = loadProject(root);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.apps.map((a) => a.app.slug)).toEqual(["cassiopeia"]);
  });

  it("falls back to <root>/apps when apps_dir is omitted", () => {
    const { root } = seedProject();
    cleanup.push(root);

    const loaded = loadProject(root);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.apps.map((a) => a.app.slug)).toEqual(["demo"]);
  });
});
