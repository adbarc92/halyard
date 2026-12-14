/**
 * Live smoke test — negotiated TLS group (PQC Step C, docs/PQC.md). Opens one TLS handshake per
 * HTTPS endpoint and reports the protocol, cipher and key-exchange group the server picked, with
 * `hybridPqc: true` when it is a hybrid ML-KEM group such as X25519MLKEM768. No credentials needed.
 *
 *   npm run smoke:tls -- --url https://api.example.com [--url https://...]
 *   npm run smoke:tls -- --app aurora [--apps-dir apps]
 *
 * `--app` probes the app's configured HTTPS endpoints (`flags.api_url`, `surfaces.web.prod_url`).
 * Prints a JSON array of results. Exit 0 = every handshake succeeded, 1 = any failed,
 * 2 = no URLs to probe. A classical group is reported, not failed.
 */
import { resolve } from "node:path";
import { flagValues, parseFlags } from "../../src/halyard/cli-args.js";
import { loadAppConfig } from "../../src/halyard/config/loader.js";
import { probeTlsEndpoint } from "../../src/halyard/tls-probe.js";

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const flags = parseFlags(argv);
  const urls = flagValues(argv, "url").filter((u) => u !== "true");

  const slug = flags["app"];
  if (slug) {
    const appsDir = flags["apps-dir"] ?? "apps";
    const app = loadAppConfig(resolve(appsDir, slug, "app.yml"));
    for (const u of [app.flags.api_url, app.surfaces.web?.prod_url]) {
      if (u?.startsWith("https://")) urls.push(u);
    }
  }

  const unique = [...new Set(urls)];
  if (unique.length === 0) {
    console.error("no HTTPS URLs to probe (pass --url https://... or --app <slug> with HTTPS endpoints configured)");
    return 2;
  }

  const results = await Promise.all(unique.map((u) => probeTlsEndpoint(u)));
  console.log(JSON.stringify(results, null, 2));

  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    console.error(`FAIL: ${failed.length} of ${results.length} TLS handshake(s) failed`);
    return 1;
  }
  const hybrid = results.filter((r) => r.hybridPqc).length;
  console.error(`PASS: ${results.length} handshake(s); ${hybrid} negotiated a hybrid post-quantum group`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
