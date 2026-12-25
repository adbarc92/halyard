#!/usr/bin/env node
// Atlas gate: publicity-safety.G1 (guards I1, I2, I3, I4)
// Zero-dependency check over the outward-publish & credential-isolation seam.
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

// I1: makePublisher requires explicit HALYARD_PUBLISH_ARMED === "1" for HttpPublisher
const selectSrc = read("src/halyard/publicity/select.ts");
assert(
  /PUBLISH_ARM_ENV\s*=\s*["']HALYARD_PUBLISH_ARMED["']/.test(selectSrc),
  "I1: select.ts must define PUBLISH_ARM_ENV = 'HALYARD_PUBLISH_ARMED'",
);
assert(
  /process\.env\[PUBLISH_ARM_ENV\]\s*===\s*["']1["']/.test(selectSrc),
  "I1: isPublishArmed() must require exact value '1'",
);
assert(
  /if\s*\(\s*isPublishArmed\(\)\s*\)\s*return\s+new\s+HttpPublisher\(\)/.test(selectSrc),
  "I1: makePublisher must gate HttpPublisher behind isPublishArmed()",
);
assert(
  /if\s*\(\s*audienceUrl\s*&&\s*audienceToken\s*\)\s*return\s+new\s+AudiencePublisher/.test(selectSrc),
  "I1: makePublisher must require both AUDIENCE_INGEST_URL and AUDIENCE_INGEST_TOKEN for AudiencePublisher",
);

const reconcileYml = read(".github/workflows/reconcile.yml");
for (const v of ["HALYARD_PUBLISH_ARMED", "HALYARD_LIVE_PUBLISH", "HALYARD_LIVE_FLAGS"]) {
  const line = reconcileYml.split(/\r?\n/).find((l) => new RegExp(`^\\s*${v}:`).test(l));
  assert(
    line !== undefined && /\$\{\{\s*vars\.[A-Z0-9_]+\s*\}\}/.test(line),
    `I1: .github/workflows/reconcile.yml must bind ${v} from vars.* (never hard-coded)`,
  );
}

// I2: channelAction restricts auto_publish to owned + auto + http
const channelsSrc = read("src/halyard/publicity/channels.ts");
assert(
  /channel\.class\s*===\s*["']owned["']\s*&&\s*channel\.gate\s*===\s*["']auto["']\s*&&\s*channel\.publish\.type\s*===\s*["']http["']/.test(
    channelsSrc,
  ),
  "I2: channelAction must require class==='owned' && gate==='auto' && publish.type==='http'",
);
assert(
  /if\s*\(\s*isOwnedAuto\s*&&\s*channel\.class\s*===\s*["']owned["']\s*\)\s*\{\s*return\s*\{\s*kind:\s*["']auto_publish["']\s*\}/.test(
    channelsSrc,
  ),
  "I2: channelAction must guard auto_publish with explicit class==='owned'",
);
assert(
  /return\s*\{\s*kind:\s*["']stage["']\s*\}/.test(channelsSrc),
  "I2: channelAction must default to { kind: 'stage' } for non-owned/non-auto channels",
);

// I3: AudiencePublisher review-only mode, HTTPS/loopback, redirect: error, no credential echo
const audienceSrc = read("src/halyard/publicity/audience.ts");
assert(/publishMode:\s*["']review["']/.test(audienceSrc), "I3: AudiencePublisher must send publishMode: 'review'");
assert(/generate:\s*false/.test(audienceSrc), "I3: AudiencePublisher must send generate: false");
assert(/redirect:\s*["']error["']/.test(audienceSrc), "I3: AudiencePublisher must set redirect: 'error'");
assert(
  /parsed\.protocol\s*!==\s*["']https:["']/.test(audienceSrc),
  "I3: AudiencePublisher must enforce https:// (with explicit loopback exception)",
);
assert(/SAFE_TOKEN_RE/.test(audienceSrc), "I3: AudiencePublisher must validate Bearer token characters");
assert(
  /catch\s*\{\s*(?:\/\/[^\n]*\n\s*)*throw new Error\(`audience publish to \$\{channel\} failed: network error`\)/.test(
    audienceSrc,
  ),
  "I3: AudiencePublisher must catch fetch errors without echoing raw URL/token",
);

// I4: smoke:lap refuses to run when any live variable is set
const lapSrc = read("scripts/smoke/lap.ts");
for (const reqVar of [
  "BLOG_PUBLISH_URL",
  "EMAIL_SEND_URL",
  "HALYARD_APPROVAL_WEBHOOK",
  "ANTHROPIC_API_KEY",
  "HALYARD_PUBLISH_ARMED",
  "AUDIENCE_INGEST_URL",
  "AUDIENCE_INGEST_TOKEN",
]) {
  assert(lapSrc.includes(`"${reqVar}"`), `I4: scripts/smoke/lap.ts LIVE_VARS must include ${reqVar}`);
}
assert(
  /startsWith\(["']HALYARD_LIVE_["']\)/.test(lapSrc),
  "I4: scripts/smoke/lap.ts must block all HALYARD_LIVE_* variables",
);
assert(
  /export function runLap[\s\S]*?assertOffline\(env\)/.test(lapSrc),
  "I4: scripts/smoke/lap.ts runLap() must call assertOffline(env)",
);

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL [publicity-safety.G1]: ${f}`);
  process.exit(1);
}
console.log("PASS [publicity-safety.G1]: I1-I4 verified");
