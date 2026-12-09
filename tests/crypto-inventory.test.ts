import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * docs/PQC.md carries the cryptography inventory that the post-quantum migration plan is built
 * on. An inventory that can drift from the code is worse than none, so this test scans the
 * shipped source for cryptography use and asserts the set of files matches the table exactly.
 * Add a file that signs, hashes or encrypts without listing it (or stop using crypto in a listed
 * file) and CI goes red.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const SCAN_DIRS = ["src", "scripts", join("web", "src")];
const EXTENSIONS = /\.(ts|js|mjs|cjs|svelte)$/;

/** Imports of Node's crypto module, Web Crypto, and common third-party crypto libraries. */
const CRYPTO_USE =
  /from\s+["'](node:)?crypto["']|require\(\s*["'](node:)?crypto["']\s*\)|\bcrypto\.subtle\b|from\s+["'](jose|jsonwebtoken|tweetnacl|node-forge|@noble\/[^"']+)["']/;

function walk(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "node_modules" ? [] : walk(full);
    return EXTENSIONS.test(name) ? [full] : [];
  });
}

function filesUsingCrypto(): string[] {
  return SCAN_DIRS.flatMap((d) => walk(join(root, d)))
    .filter((f) => CRYPTO_USE.test(readFileSync(f, "utf8")))
    .map((f) => relative(root, f).split(sep).join("/"))
    .sort();
}

function inventoriedFiles(): string[] {
  const doc = readFileSync(join(root, "docs", "PQC.md"), "utf8");
  const m = /<!-- crypto-inventory:start -->([\s\S]*?)<!-- crypto-inventory:end -->/.exec(doc);
  if (!m) throw new Error("docs/PQC.md has no crypto-inventory markers");
  const paths = [...m[1]!.matchAll(/`([\w./-]+\.(?:ts|js|mjs|cjs|svelte))`/g)].map((x) => x[1]!);
  return [...new Set(paths)].sort();
}

describe("crypto inventory (docs/PQC.md)", () => {
  it("the scanner finds the known crypto users (guards against a regex that matches nothing)", () => {
    expect(filesUsingCrypto()).toContain("src/halyard/licensing/license.ts");
  });

  it("lists exactly the source files that use cryptography", () => {
    expect(inventoriedFiles()).toEqual(filesUsingCrypto());
  });
});
