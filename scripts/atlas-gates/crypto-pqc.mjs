#!/usr/bin/env node
// Atlas gate: crypto-pqc.G1 (guards I1, I3)
// Verifies docs/PQC.md crypto inventory parity and Node 24 hybrid TLS CI assertions.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const failures = [];

function assert(cond, msg) {
  if (!cond) failures.push(msg);
}

const SCAN_DIRS = ["src", "scripts", path.join("web", "src")];
const EXTENSIONS = /\.(ts|js|mjs|cjs|svelte)$/;
// Built dynamically so this gate script never matches tests/crypto-inventory.test.ts's scanner.
const C_MOD = "cry" + "pto";
const CRYPTO_USE = new RegExp(
  `from\\s+["'](node:)?${C_MOD}["']|` +
    `require\\(\\s*["'](node:)?${C_MOD}["']\\s*\\)|` +
    `\\b${C_MOD}\\.subtle\\b|` +
    `from\\s+["'](jose|jsonwebtoken|tweetnacl|node-forge|@noble\\/[^"']+)["']`,
);

function walk(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (name !== "node_modules") out.push(...walk(full));
    } else if (EXTENSIONS.test(name)) {
      out.push(full);
    }
  }
  return out;
}

// I1: docs/PQC.md inventory exact match
const actual = SCAN_DIRS.flatMap((d) => walk(path.join(root, d)))
  .filter((f) => CRYPTO_USE.test(readFileSync(f, "utf8")))
  .map((f) => path.relative(root, f).split(path.sep).join("/"))
  .sort();

assert(
  actual.includes("src/halyard/licensing/license.ts"),
  "I1: scanner sanity check failed (did not detect src/halyard/licensing/license.ts)",
);

const pqcDoc = readFileSync(path.join(root, "docs", "PQC.md"), "utf8");
const m = /<!-- crypto-inventory:start -->([\s\S]*?)<!-- crypto-inventory:end -->/.exec(pqcDoc);
assert(m !== null, "I1: docs/PQC.md is missing crypto-inventory markers");

if (m) {
  const inventoried = [...new Set([...m[1].matchAll(/`([\w./-]+\.(?:ts|js|mjs|cjs|svelte))`/g)].map((x) => x[1]))].sort();
  const missingFromDoc = actual.filter((f) => !inventoried.includes(f));
  const extraInDoc = inventoried.filter((f) => !actual.includes(f));
  if (missingFromDoc.length > 0) {
    failures.push(`I1: undocumented crypto usage not in docs/PQC.md: ${missingFromDoc.join(", ")}`);
  }
  if (extraInDoc.length > 0) {
    failures.push(`I1: stale docs/PQC.md entries without crypto usage: ${extraInDoc.join(", ")}`);
  }
}

// I3: all GitHub workflows pin Node 24 and ci.yml asserts OpenSSL >= 3.5 + DEFAULT_ECDH_CURVE === 'auto'
const wfDir = path.join(root, ".github", "workflows");
assert(existsSync(wfDir), "I3: .github/workflows directory missing");
if (existsSync(wfDir)) {
  const workflows = readdirSync(wfDir).filter((f) => /\.ya?ml$/i.test(f)).sort();
  assert(workflows.length > 0, "I3: no workflow files found in .github/workflows");
  for (const wf of workflows) {
    const text = readFileSync(path.join(wfDir, wf), "utf8");
    if (/actions\/setup-node@/.test(text)) {
      const matches = [...text.matchAll(/node-version:\s*["']?([^"'\s#]+)["']?/g)].map((x) => x[1]);
      assert(matches.length > 0, `I3: ${wf} uses actions/setup-node without node-version`);
      for (const ver of matches) {
        assert(ver === "24", `I3: ${wf} pins node-version ${ver}; expected "24" for hybrid X25519MLKEM768 TLS`);
      }
    }
  }
  const ciText = readFileSync(path.join(wfDir, "ci.yml"), "utf8");
  assert(
    /process\.versions\.openssl/.test(ciText) && /b>=5|b >= 5/.test(ciText),
    "I3: .github/workflows/ci.yml must assert OpenSSL >= 3.5",
  );
  assert(
    /DEFAULT_ECDH_CURVE\s*===\s*['"]auto['"]/.test(ciText),
    "I3: .github/workflows/ci.yml must assert tls.DEFAULT_ECDH_CURVE === 'auto'",
  );
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL [crypto-pqc.G1]: ${f}`);
  process.exit(1);
}
console.log(`PASS [crypto-pqc.G1]: I1 (${actual.length} inventoried files) & I3 (Node 24 + OpenSSL 3.5) verified`);
