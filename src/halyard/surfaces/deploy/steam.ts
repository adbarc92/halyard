import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { SecretRefSchema } from "../../config/secret-ref.js";
import { tryResolveSecret } from "../../secrets/resolve.js";
import type { DeployProvider } from "./provider.js";
import type { BuildResult, DeployResult, ReleaseContext } from "../types.js";

/**
 * Make a value safe to interpolate inside a quoted VDF string. VDF has no robust escaping
 * across steamcmd versions, so we neutralize rather than escape: drop double quotes, turn
 * every control character (CR, LF, tab, NUL, DEL, …) into a space, and normalize backslashes
 * to forward slashes (steamcmd accepts `/` on every platform, and a `\` could otherwise start
 * an escape sequence). The result can never close the string or start a new VDF line.
 */
function vdfSafe(value: string): string {
  return value
    .replace(/\\/g, "/")
    .replace(/"/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ");
}

/**
 * Build a SteamPipe `app_build_<appId>.vdf` for a single depot that maps the whole content
 * root. `SetLive` is empty unless a (non-default) beta branch is given: releases ship dark
 * and are promoted in Steamworks by a human.
 */
export function buildAppBuildVdf(opts: {
  appId: number;
  depotId: number;
  contentRoot: string;
  buildOutput: string;
  desc: string;
  branch?: string;
  preview?: boolean;
}): string {
  const appId = String(Math.trunc(opts.appId));
  const depotId = String(Math.trunc(opts.depotId));
  return [
    `"AppBuild"`,
    `{`,
    `\t"AppID" "${vdfSafe(appId)}"`,
    `\t"Desc" "${vdfSafe(opts.desc)}"`,
    `\t"BuildOutput" "${vdfSafe(opts.buildOutput)}"`,
    `\t"ContentRoot" "${vdfSafe(opts.contentRoot)}"`,
    `\t"SetLive" "${vdfSafe(opts.branch ?? "")}"`,
    `\t"Preview" "${opts.preview ? "1" : "0"}"`,
    `\t"Depots"`,
    `\t{`,
    `\t\t"${vdfSafe(depotId)}"`,
    `\t\t{`,
    `\t\t\t"FileMapping"`,
    `\t\t\t{`,
    `\t\t\t\t"LocalPath" "*"`,
    `\t\t\t\t"DepotPath" "."`,
    `\t\t\t\t"recursive" "1"`,
    `\t\t\t}`,
    `\t\t\t"FileExclusion" ".git"`,
    `\t\t\t"FileExclusion" ".git/*"`,
    `\t\t\t"FileExclusion" ".env"`,
    `\t\t}`,
    `\t}`,
    `}`,
    ``,
  ].join("\n");
}

/** Pull the numeric BuildID out of steamcmd output (`BuildID 123` or `BuildID: 123`). */
export function extractSteamBuildId(stdout: string): string | undefined {
  return /BuildID:?\s*(\d+)/i.exec(stdout)?.[1];
}

interface SteamConfig {
  app_id: number;
  depot_id: number;
  branch?: string;
  publisher?: string;
  preview?: boolean;
}

/**
 * `steam` (desktop) — upload the build output to a Steam depot via SteamPipe (`steamcmd
 * +run_app_build`). Auth: the Steam build account name comes from `STEAM_USERNAME` and the
 * Steam Guard session from a pre-seeded `config.vdf` (`STEAM_CONFIG_VDF`, restored by the
 * workflow before this runs). The provider never reads a password and never writes or logs a
 * credential (invariant #4). The default branch is never set live (dark-release invariant):
 * the schema rejects `branch: default`, and an omitted branch leaves `SetLive` empty.
 */
export const steamProvider: DeployProvider = {
  target: "steam",
  surfaces: ["desktop"],
  configSchema: z
    .object({
      target: z.literal("steam"),
      app_id: z.number().int().positive(),
      depot_id: z.number().int().positive(),
      branch: z
        .string()
        .regex(/^[A-Za-z0-9_.-]+$/, "branch must contain only letters, digits, ., _, or -")
        .refine((b) => b.toLowerCase() !== "default", {
          message:
            'SteamPipe SetLive cannot target the live "default" branch (releases ship dark and promote in Steamworks)',
        })
        .optional(),
      publisher: z.string().min(1).optional(),
      preview: z.boolean().optional(),
    })
    .strict(),

  async deploy(ctx: ReleaseContext, build: BuildResult, cfg: unknown): Promise<DeployResult> {
    const { app_id, depot_id, branch, publisher, preview } = steamProvider.configSchema.parse(cfg) as SteamConfig;

    const username = tryResolveSecret(SecretRefSchema.parse("SECRET:STEAM_USERNAME"));
    if (!username) {
      ctx.log("[desktop] deploy: STEAM_USERNAME is not set; skipping steamcmd (configure the Steam build account)");
      return {
        ok: false,
        previewUrl: "",
        details: { target: "steam", appId: app_id, depotId: depot_id, error: "STEAM_USERNAME not set" },
        externalRefs: {},
      };
    }

    const desc = `${publisher ? `[${publisher}] ` : ""}${ctx.app.app.name} v${ctx.version} (${ctx.commit.slice(0, 12)})`;
    const tmp = mkdtempSync(join(tmpdir(), "halyard-steam-"));
    try {
      const buildOutput = join(tmp, "output");
      mkdirSync(buildOutput, { recursive: true });
      const vdfPath = join(tmp, `app_build_${app_id}.vdf`);
      writeFileSync(
        vdfPath,
        buildAppBuildVdf({
          appId: app_id,
          depotId: depot_id,
          contentRoot: resolve(ctx.workdir, build.outputDir),
          buildOutput,
          desc,
          ...(branch ? { branch } : {}),
          ...(preview ? { preview } : {}),
        }),
      );

      ctx.log(
        `[desktop] deploy: steamcmd +@ShutdownOnFailedCommand 1 +@NoPromptForPassword 1 +login <STEAM_USERNAME> +run_app_build ${vdfPath} +quit`,
      );
      const command = await ctx.runner.runArgv(
        "steamcmd",
        [
          "+@ShutdownOnFailedCommand", "1",
          "+@NoPromptForPassword", "1",
          "+login", username,
          "+run_app_build", vdfPath,
          "+quit",
        ],
        { cwd: ctx.workdir },
      );
      const buildId = extractSteamBuildId(command.stdout);
      const ok = command.exitCode === 0;
      return {
        ok,
        previewUrl: `https://partner.steamgames.com/apps/builds/${app_id}`,
        details: {
          target: "steam",
          appId: app_id,
          depotId: depot_id,
          ...(branch ? { branch } : {}),
          ...(publisher ? { publisher } : {}),
          ...(buildId ? { buildId } : {}),
          exitCode: command.exitCode,
        },
        externalRefs: ok
          ? { steam_app_id: String(app_id), ...(buildId ? { steam_build_id: buildId } : {}) }
          : {},
      };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
};
