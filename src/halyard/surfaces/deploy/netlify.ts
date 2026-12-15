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
 * metacharacters (invariant: runtime values go through runArgv) — and with an isolated
 * environment (see buildNetlifyEnv), since npx fetches the CLI on demand.
 */
export const netlifyProvider: DeployProvider = {
  target: "netlify",
  surfaces: ["web"],
  configSchema: z
    .object({
      target: z.literal("netlify"),
      // Netlify site (project) name or ID (UUID) — passed to `--site`. The pattern also keeps a
      // value from reading as a flag (`--auth=…`) or carrying whitespace / a newline into logs.
      site: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/, "Netlify site must be a valid site slug or UUID"),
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
    ctx.log(`[web] deploy: npx ${printable(args.join(" "))}`);
    const command = await ctx.runner.runArgv("npx", args, {
      cwd: ctx.workdir,
      env: buildNetlifyEnv(),
      replaceEnv: true,
    });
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

/**
 * Non-secret variables npx and netlify-cli need to run: executable lookup, home/config/temp
 * dirs, the Windows system dirs, TLS trust roots, proxies, and CI detection.
 */
const RUNTIME_ENV: ReadonlySet<string> = new Set([
  "PATH", "Path", "PATHEXT",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "TMP", "TEMP", "TMPDIR",
  "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "CI",
]);

/**
 * The environment netlify-cli runs with: the RUNTIME_ENV keys and npm's own `npm_config_*`
 * settings (registry, cache, proxy for npx) that are set, plus NETLIFY_AUTH_TOKEN when it has a
 * value. Built up from nothing and passed with `replaceEnv`, never a copy of process.env, so a
 * third-party CLI fetched on demand never sees a sibling vendor's secret (CLOUDFLARE_*, MATCH_*,
 * APP_STORE_CONNECT_*, SUPPLY_*, SENTRY_*, ANTHROPIC_*, ...).
 */
const SECRET_NPM_KEY = /auth|token|password|secret/i;

function buildNetlifyEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const isNpmConfig = (key.startsWith("NPM_CONFIG_") || key.startsWith("npm_config_")) && !SECRET_NPM_KEY.test(key);
    if (RUNTIME_ENV.has(key) || isNpmConfig) env[key] = value;
  }
  const token = process.env.NETLIFY_AUTH_TOKEN;
  if (token !== undefined && token.trim() !== "") env.NETLIFY_AUTH_TOKEN = token;
  return env;
}

export interface NetlifyUrls {
  /** The per-deploy URL (`https://<deploy-id>--<site>.netlify.app`), or "" when absent. */
  deployUrl: string;
  /** The production site URL (`url`, present with `--prod`), when reported. */
  siteUrl?: string;
  deployId?: string;
}

/* eslint-disable no-control-regex -- these patterns exist to find control characters */
/** An ASCII control character: in a recorded or logged value, a newline could forge a CI
 *  workflow command (`::error::…`) or a log line, and an escape could drive the terminal. */
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;
/** An ANSI escape sequence, e.g. the colour codes a CLI wraps a URL in on a TTY. */
const ANSI_ESCAPES = /\x1b\[[0-9;]*[A-Za-z]/g;
/* eslint-enable no-control-regex */

const NETLIFY_HOST_SUFFIX = ".netlify.app";
/** Keys of the `netlify deploy --json` result object. */
const DEPLOY_KEYS = ["deploy_url", "url", "deploy_id"] as const;

/** `text` with each control character written as an escape (`\x0a`), for logging. */
function printable(text: string): string {
  return text.replace(CONTROL_CHARS, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/**
 * Pull the URLs from `netlify deploy --json` output. The JSON object carries `deploy_url`
 * (unique to this deploy, so it pins exactly the artifact just uploaded — the analogue of
 * wrangler's per-deployment `*.pages.dev` URL) and, with `--prod`, `url` (the live site).
 * `previewUrl` prefers `deploy_url`, then `url`. If the output is not parseable JSON (e.g.
 * an older CLI ignoring `--json`), fall back to the first `https://*.netlify.app` URL in the
 * text. Every URL is validated (see safeUrl) before it is recorded or echoed.
 */
export function extractNetlifyUrls(stdout: string): NetlifyUrls {
  const json = parseJsonObject(stdout);
  if (json) {
    const deployUrl = safeUrl(json.deploy_url, true) ?? safeUrl(json.url, false) ?? "";
    const siteUrl = safeUrl(json.url, false);
    const deployId = safeText(json.deploy_id);
    return {
      deployUrl,
      ...(siteUrl ? { siteUrl } : {}),
      ...(deployId ? { deployId } : {}),
    };
  }
  const text = stdout.replace(ANSI_ESCAPES, "");
  for (const [candidate] of text.matchAll(/https:\/\/[^\s"'<>()]+/g)) {
    const url = safeUrl(candidate.replace(/[.,;:!?)}\]>'"]+$/, ""), true);
    if (url) return { deployUrl: url };
  }
  return { deployUrl: "" };
}

/**
 * Parse the deploy result JSON object in stdout, tolerating log lines printed before/after it —
 * even ones that contain braces or unrelated JSON objects. Tries bounded `{…}` spans, latest `{`
 * first (the result is printed last) and longest first; returns the first object carrying a deploy
 * key so unrelated JSON log lines fall through cleanly to the plain-text URL fallback.
 */
function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  const opens: number[] = [];
  const closes: number[] = [];
  for (let i = 0; i < stdout.length; i++) {
    if (stdout[i] === "{") opens.push(i);
    else if (stdout[i] === "}") closes.push(i);
  }
  const maxBraces = 64;
  const openSlice = opens.slice(-maxBraces).reverse();
  const closeSlice = closes.slice(-maxBraces).reverse();
  for (const start of openSlice) {
    for (const end of closeSlice) {
      if (end <= start) break;
      const parsed = parseObject(stdout.slice(start, end + 1));
      if (parsed && DEPLOY_KEYS.some((key) => key in parsed)) return parsed;
    }
  }
  return undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `value` if it is an https URL safe to record and echo into CI logs, else undefined: a string
 * with no control characters or inner whitespace that parses as an `https:` URL — on a
 * `<name>.netlify.app` host when `requireNetlifyHost` (a per-deploy URL always is one; the site
 * `url` may be a custom domain).
 */
function safeUrl(value: unknown, requireNetlifyHost: boolean): string | undefined {
  if (typeof value !== "string" || CONTROL_CHAR.test(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (requireNetlifyHost) {
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith(NETLIFY_HOST_SUFFIX) || host.length <= NETLIFY_HOST_SUFFIX.length) return undefined;
  }
  return trimmed;
}

/** A non-empty string with no control characters, else undefined. */
function safeText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" && !CONTROL_CHAR.test(value) ? value : undefined;
}
