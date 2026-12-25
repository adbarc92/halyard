#!/usr/bin/env node
// Atlas gate: state-determinism.G1 (guards I1, I2, I3, I4)
// Verifies release state-machine legality, pure boolean gates, ReleaseSchema invariants, and auto-release gates.
import { readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const failures = [];

function read(rel) {
  return readFileSync(path.join(root, rel), "utf8");
}

function assert(cond, msg) {
  if (!cond) failures.push(msg);
}

// I1: LEGAL_TRANSITIONS.dead is strictly empty and applyTransition guards duplicate then illegal
const smSrc = read("src/halyard/coordinator/state-machine.ts");
assert(
  /\bdead:\s*\[\s*\]/.test(smSrc),
  "I1: LEGAL_TRANSITIONS.dead must be strictly empty (terminal state)",
);
const applyBlock = /export function applyTransition[\s\S]*?^}/m.exec(smSrc)?.[0] ?? "";
assert(applyBlock.length > 0, "I1: applyTransition function missing");
const dupIdx = applyBlock.indexOf('reason: "duplicate"');
const illIdx = applyBlock.indexOf('reason: "illegal"');
assert(
  dupIdx !== -1 && illIdx !== -1 && dupIdx < illIdx,
  "I1: applyTransition must guard duplicate current-state before illegal transition",
);
assert(
  /isCurrentState\(release,\s*to\)/.test(applyBlock) && /!isLegalTransition\(release\.state,\s*to\)/.test(applyBlock),
  "I1: applyTransition must check isCurrentState and isLegalTransition",
);

// I2: gates.ts is pure/dependency-free and evaluateHealth fails closed on missing/low-session readings
const gatesSrc = read("src/halyard/coordinator/gates.ts");
const nonTypeImports = gatesSrc
  .split(/\r?\n/)
  .filter((l) => /^\s*import\s+/.test(l) && !/^\s*import\s+type\s+/.test(l));
assert(
  nonTypeImports.length === 0,
  `I2: gates.ts must be pure with type-only imports (found: ${nonTypeImports.join("; ")})`,
);
assert(
  /test\.exitCode\s*===\s*0[\s\S]*?pass:\s*true,\s*to:\s*["']tested["']/.test(gatesSrc) &&
    /pass:\s*false,\s*\n\s*to:\s*["']dead["']/.test(gatesSrc),
  "I2: testGate must pass iff exitCode === 0 and otherwise transition to dead",
);
assert(
  /buildOk\s*\?\s*\{\s*pass:\s*true,\s*to:\s*["']built["']\s*\}\s*:\s*\{\s*pass:\s*false,\s*to:\s*["']dead["']/.test(
    gatesSrc,
  ),
  "I2: buildGate must pass iff buildOk and otherwise transition to dead",
);

const autoSrc = read("src/halyard/coordinator/auto-release.ts");
const healthBlock = /export function evaluateHealth[\s\S]*?^}/m.exec(autoSrc)?.[0] ?? "";
assert(healthBlock.length > 0, "I2: evaluateHealth function missing");
assert(
  /if\s*\(\s*!reading\s*\)\s*return\s*\{\s*verdict:\s*["']unknown["']/.test(healthBlock),
  "I2: evaluateHealth must return verdict 'unknown' when reading is null",
);
assert(
  /reading\.sessions\s*<\s*health\.min_sessions[\s\S]*?verdict:\s*["']unknown["']/.test(healthBlock),
  "I2: evaluateHealth must return verdict 'unknown' when sessions < min_sessions",
);
assert(
  /reading\.crash_free_users_pct\s*<\s*health\.crash_free_users_pct_min[\s\S]*?verdict:\s*["']fail["']/.test(
    healthBlock,
  ),
  "I2: evaluateHealth must return verdict 'fail' when crash_free_users_pct < threshold",
);

// I3: ReleaseSchema enforces non-null flag on live/rolled_back, canonical dedup_key, and state/last-transition match
const schemaSrc = read("src/halyard/contracts/release.schema.ts");
assert(
  /\(rel\.state\s*===\s*["']live["']\s*\|\|\s*rel\.state\s*===\s*["']rolled_back["']\)\s*&&\s*rel\.flag\s*===\s*null/.test(
    schemaSrc,
  ),
  "I3: ReleaseSchema must reject live/rolled_back releases with flag === null",
);
assert(
  /const expected = dedupKey\(rel\.release_id,\s*t\.to,\s*n\)/.test(schemaSrc) &&
    /t\.dedup_key\s*!==\s*expected/.test(schemaSrc),
  "I3: ReleaseSchema must enforce attempt-qualified dedup_key per transition",
);
assert(
  /last\s*&&\s*last\.to\s*!==\s*rel\.state/.test(schemaSrc),
  "I3: ReleaseSchema must require rel.state to match the last transition",
);

// I4: runAutoRelease requires auto_promote, first-launch record, and unshared flag
assert(
  /if\s*\(\s*!policy\?\.auto_promote\s*\)\s*return\s*\{\s*skip:/.test(autoSrc),
  "I4: stepRelease must skip when release_policy.auto_promote is off",
);
assert(
  /const first = firstLaunchOf\(release\.app,\s*deps,\s*pass\);\s*\n\s*if\s*\(\s*!first\s*\)\s*return\s*\{\s*skip:/.test(
    autoSrc,
  ),
  "I4: stepRelease must skip when no first-launch record exists for the app",
);
assert(
  /if\s*\(\s*await\s+flagIsShared\(release\.release_id,\s*release\.flag,\s*deps,\s*pass\)\s*\)\s*\{\s*\n\s*return\s*\{\s*skip:/.test(
    autoSrc,
  ),
  "I4: stepRelease must skip when the release shares a non-dead flag with another release",
);

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL [state-determinism.G1]: ${f}`);
  process.exit(1);
}
console.log("PASS [state-determinism.G1]: I1-I4 verified");
