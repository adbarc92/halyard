import { z } from "zod";
import type { DeployProvider } from "./provider.js";
import type { BuildResult, DeployResult, ReleaseContext } from "../types.js";

/**
 * `netlify` (web) — `npx --yes netlify-cli deploy --prod --no-build --json`. netlify-cli
 * reads `NETLIFY_AUTH_TOKEN` from the environment at runtime (injected by the workflow from
 * secrets); it is never written to config, never passed as a flag (`--auth`), and never
 * logged. `--no-build` because halyard's build step has already produced `outputDir` (the
 * CLI otherwise runs the site's build command first). Run with an explicit argv and NO
 * shell — outputDir/site/commit are runtime values and must not be interpretable as shell
 * metacharacters (invariant: runtime values go through runArgv).
 */
export const netlifyProvider: DeployProvider = {
  target: "netlify",
  surfaces: ["web"],
  configSchema: z
    .object({
      target: z.literal("netlify"),
      // Netlify site (project) ID or name — passed to `--site`.
      site: z.string().min(1),
    })
    .strict(),

  async deploy(ctx: ReleaseContext, build: BuildResult, cfg: unknown): Promise<DeployResult> {
    const { site } = cfg as { site: string };
    const args = [
      "--yes", "netlify-cli", "deploy",
      "--prod",
      "--no-build",
      "--dir", build.outputDir,
      "--site", site,
      "--message", ctx.commit,
      "--json",
    ];
    ctx.log(`[web] deploy: npx ${args.join(" ")}`);
    const command = await ctx.runner.runArgv("npx", args, { cwd: ctx.workdir });
    const urls = extractNetlifyUrls(command.stdout);
    const previewUrl = urls.deployUrl;
    return {
      ok: command.exitCode === 0 && previewUrl !== "",
      previewUrl,
      details: {
        target: "netlify",
        site,
        exitCode: command.exitCode,
        ...(urls.siteUrl ? { siteUrl: urls.siteUrl } : {}),
        ...(urls.deployId ? { deployId: urls.deployId } : {}),
      },
    };
  },
};

export interface NetlifyUrls {
  /** The per-deploy URL (`https://<deploy-id>--<site>.netlify.app`), or "" when absent. */
  deployUrl: string;
  /** The production site URL (`url`, present with `--prod`), when reported. */
  siteUrl?: string;
  deployId?: string;
}

/**
 * Pull the URLs from `netlify deploy --json` output. The JSON object carries `deploy_url`
 * (unique to this deploy, so it pins exactly the artifact just uploaded — the analogue of
 * wrangler's per-deployment `*.pages.dev` URL) and, with `--prod`, `url` (the live site).
 * `previewUrl` prefers `deploy_url`, then `url`. If the output is not parseable JSON (e.g.
 * an older CLI ignoring `--json`), fall back to the first `*.netlify.app` URL in the text.
 */
export function extractNetlifyUrls(stdout: string): NetlifyUrls {
  const json = parseJsonObject(stdout);
  if (json) {
    const deployUrl = str(json.deploy_url);
    const siteUrl = str(json.url);
    const deployId = str(json.deploy_id);
    return {
      deployUrl: deployUrl ?? siteUrl ?? "",
      ...(siteUrl ? { siteUrl } : {}),
      ...(deployId ? { deployId } : {}),
    };
  }
  const match = stdout.match(/https?:\/\/[^\s"']+\.netlify\.app[^\s"']*/);
  return { deployUrl: match?.[0] ?? "" };
}

/** Parse the JSON object in stdout; tolerates log lines printed before/after the object. */
function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(stdout.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}
