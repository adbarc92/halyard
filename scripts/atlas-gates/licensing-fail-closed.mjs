#!/usr/bin/env node
// Atlas gate: crypto-pqc.G2 (guards I2)
// Verifies fail-closed offline Ed25519 license verification and explicit HALYARD_SELF_HOST gating.
import { readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const failures = [];

function assert(cond, msg) {
  if (!cond) failures.push(msg);
}

const src = readFileSync(path.join(root, "src/halyard/licensing/license.ts"), "utf8");

// verifyLicense fail-closed checks
const verifyBlock = /export function verifyLicense[\s\S]*?^}/m.exec(src)?.[0] ?? "";
assert(verifyBlock.length > 0, "I2: verifyLicense function missing");
assert(
  /if\s*\(\s*!verify\(\s*null\s*,\s*body\s*,\s*publicKeyPem\s*,\s*signature\s*\)\s*\)\s*return\s+null/.test(verifyBlock),
  "I2: verifyLicense must return null when Ed25519 signature verification fails",
);
assert(
  /payload\.tier\s*!==\s*["']pro["']/.test(verifyBlock) && /!Array\.isArray\(payload\.features\)/.test(verifyBlock),
  "I2: verifyLicense must validate payload.tier === 'pro' and Array.isArray(payload.features)",
);
assert(
  /payload\.expires\s*&&\s*Date\.parse\(payload\.expires\)\s*<=\s*nowMs/.test(verifyBlock),
  "I2: verifyLicense must reject expired tokens (<= nowMs)",
);
assert(
  /catch\s*\{\s*return\s+null;\s*\}/.test(verifyBlock),
  "I2: verifyLicense must catch parse/crypto errors and return null",
);

// isSelfHostEnabled strict affirmative check
const selfHostBlock = /export function isSelfHostEnabled[\s\S]*?^}/m.exec(src)?.[0] ?? "";
assert(selfHostBlock.length > 0, "I2: isSelfHostEnabled function missing");
assert(
  /v\s*===\s*["']1["']\s*\|\|\s*v\s*===\s*["']true["']\s*\|\|\s*v\s*===\s*["']yes["']\s*\|\|\s*v\s*===\s*["']on["']/.test(
    selfHostBlock,
  ),
  "I2: isSelfHostEnabled must only accept explicit affirmatives (1|true|yes|on)",
);

// loadEntitlement precedence & FREE fallback
const loadBlock = /export function loadEntitlement\([\s\S]*?\n\}(?=\r?\n|$)/.exec(src)?.[0] ?? "";
assert(loadBlock.length > 0, "I2: loadEntitlement function missing");
const verifyIdx = loadBlock.indexOf("verifyLicense(");
const selfHostIdx = loadBlock.indexOf("isSelfHostEnabled(");
assert(
  verifyIdx !== -1 && selfHostIdx !== -1 && verifyIdx < selfHostIdx,
  "I2: loadEntitlement must run verifyLicense before checking HALYARD_SELF_HOST",
);
assert(/return\s+FREE;/.test(loadBlock), "I2: loadEntitlement must fail closed to FREE");

// getEntitlement audible self-host warning
assert(
  /active\.grant\s*===\s*["']self-host["'][\s\S]*?console\.warn/.test(src),
  "I2: getEntitlement must emit console.warn when granting self-host entitlement",
);

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL [crypto-pqc.G2]: ${f}`);
  process.exit(1);
}
console.log("PASS [crypto-pqc.G2]: I2 fail-closed license verification & self-host gating verified");
