import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { OrgConfig } from "./org-config.schema.js";

/**
 * Discover app slugs from the `apps/` tree — any `apps/<slug>/app.yml`. Used when the
 * CLI is invoked without `--apps`, so the scheduled loops scan every configured app
 * instead of silently scanning none (a `--app` typo previously reconciled nothing and
 * still exited 0).
 */
export function discoverAppSlugs(appsDir: string): string[] {
  if (!existsSync(appsDir)) return [];
  return readdirSync(appsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(appsDir, d.name, "app.yml")))
    .map((d) => d.name)
    .sort();
}

/** True when `dir` exists and is a directory; false for a missing path, a file, or an unreadable one. */
export function isExistingDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where the app catalogue lives, and whether the operator chose it (`explicit`):
 *   1. `flagAppsDir` (`--apps-dir`), resolved against the working directory;
 *   2. else the config's `apps_dir`, resolved against the directory of `configPath` — the rule
 *      the web console uses too — so the catalogue is found from any working directory;
 *   3. else `apps` under `defaultBase` (the working directory when omitted).
 * A chosen catalogue that is missing is a mistake the caller should report; the default `apps`
 * is not explicit, because a fresh project may simply have none yet.
 */
export function resolveAppsDir(
  configPath: string,
  org: Pick<OrgConfig, "apps_dir">,
  flagAppsDir?: string,
  defaultBase?: string,
): { dir: string; explicit: boolean } {
  if (flagAppsDir) return { dir: resolve(flagAppsDir), explicit: true };
  if (org.apps_dir) return { dir: resolve(dirname(resolve(configPath)), org.apps_dir), explicit: true };
  return { dir: defaultBase ? resolve(defaultBase, "apps") : resolve("apps"), explicit: false };
}
