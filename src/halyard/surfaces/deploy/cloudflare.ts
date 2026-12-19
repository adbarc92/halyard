import { z } from "zod";
import type { DeployProvider } from "./provider.js";
import type { BuildResult, DeployResult, ReleaseContext } from "../types.js";

const cloudflarePagesConfigSchema = z
  .object({
    target: z.literal("cloudflare_pages"),
    project: z.string().min(1),
    /** Deploy to this Pages branch (e.g. the project's production branch, `main`). When
     *  omitted, the deploy goes to a preview branch named after the commit (the default). */
    production_branch: z.string().min(1).optional(),
  })
  .strict();

type CloudflarePagesConfig = z.infer<typeof cloudflarePagesConfigSchema>;

/**
 * `cloudflare_pages` (web) — `npx wrangler pages deploy`. wrangler reads
 * CLOUDFLARE_API_TOKEN / _ACCOUNT_ID from env at runtime (injected by the workflow from
 * secrets); they are never written to config. Run with an explicit argv and NO shell —
 * outputDir/project/commit are runtime values and must not be interpretable as shell
 * metacharacters (invariant: runtime values go through runArgv).
 *
 * `--branch` is `production_branch` when configured, else `ctx.commit` (a preview deploy).
 *
 * Declared with `satisfies` so direct callers see the concrete config schema and the narrower
 * `deploy` signature: it reads only `build.outputDir`, so it doesn't demand the build's
 * `command` result. It still fits the `DeployProvider` registry type unchanged.
 */
export const cloudflarePagesProvider = {
  target: "cloudflare_pages",
  surfaces: ["web"],
  configSchema: cloudflarePagesConfigSchema,

  async deploy(
    ctx: ReleaseContext,
    build: Pick<BuildResult, "ok" | "outputDir">,
    cfg: unknown,
  ): Promise<DeployResult> {
    const { project, production_branch } = cfg as CloudflarePagesConfig;
    const args = [
      "--yes", "wrangler", "pages", "deploy", build.outputDir,
      "--project-name", project,
      "--branch", production_branch ?? ctx.commit,
      "--commit-hash", ctx.commit,
    ];
    ctx.log(`[web] deploy: npx ${args.join(" ")}`);
    const command = await ctx.runner.runArgv("npx", args, { cwd: ctx.workdir });
    const previewUrl = extractPagesUrl(command.stdout) ?? "";
    return {
      ok: command.exitCode === 0 && previewUrl !== "",
      previewUrl,
      details: { target: "cloudflare_pages", project, exitCode: command.exitCode },
    };
  },
} satisfies DeployProvider;

/** Pull the deployment URL wrangler prints, e.g. https://abc123.aurora-web.pages.dev */
function extractPagesUrl(stdout: string): string | undefined {
  const match = stdout.match(/https?:\/\/[^\s]+\.pages\.dev[^\s]*/);
  return match?.[0];
}
