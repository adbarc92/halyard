#!/usr/bin/env node
// Atlas v2 sabotage fixture harness.
// For every gate in docs/atlas/gates.json, copies the minimal repo tree to a temp dir,
// applies a deliberate violation of that gate's invariant, runs the EXACT `check` command
// from docs/atlas/gates.json, and asserts it exits non-zero.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = process.cwd();
const registry = JSON.parse(readFileSync(path.join(root, "docs", "atlas", "gates.json"), "utf8"));

const COPY_DIRS = ["src", "scripts", "docs", ".github", path.join("web", "src")];

function cloneMinimalRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "halyard-atlas-sabotage-"));
  for (const rel of COPY_DIRS) {
    cpSync(path.join(root, rel), path.join(dir, rel), { recursive: true });
  }
  return dir;
}

function mutateFile(dir, rel, fn) {
  const full = path.join(dir, rel);
  const before = readFileSync(full, "utf8");
  const after = fn(before);
  if (after === before) {
    throw new Error(`sabotage mutation was a no-op on ${rel}`);
  }
  writeFileSync(full, after, "utf8");
}

// One deliberate violation per registered gate ID.
const SABOTAGE = {
  "publicity-safety.G1": {
    description: "Remove HALYARD_PUBLISH_ARMED check in makePublisher so secrets alone arm HttpPublisher",
    expectedOutput: "FAIL [publicity-safety.G1]: I1:",
    apply(dir) {
      mutateFile(dir, "src/halyard/publicity/select.ts", (s) =>
        s.replace("if (isPublishArmed()) return new HttpPublisher();", "return new HttpPublisher();"),
      );
    },
  },
  "crypto-pqc.G1": {
    description: "Add an undocumented crypto import under src/ without updating docs/PQC.md",
    expectedOutput: "FAIL [crypto-pqc.G1]: I1:",
    apply(dir) {
      const mod = "node:" + "cry" + "pto";
      writeFileSync(
        path.join(dir, "src/halyard/sabotage-crypto.ts"),
        `import { randomBytes } from "${mod}";\nexport const b = randomBytes(16);\n`,
        "utf8",
      );
    },
  },
  "crypto-pqc.G2": {
    description: "Bypass Ed25519 signature check in verifyLicense so forged tokens pass",
    expectedOutput: "FAIL [crypto-pqc.G2]: I2:",
    apply(dir) {
      mutateFile(dir, "src/halyard/licensing/license.ts", (s) =>
        s.replace("if (!verify(null, body, publicKeyPem, signature)) return null;", "// sabotaged: signature unchecked"),
      );
    },
  },
  "state-determinism.G1": {
    description: "Add dead -> live edge in LEGAL_TRANSITIONS, breaking terminal dead invariant",
    expectedOutput: "FAIL [state-determinism.G1]: I1:",
    apply(dir) {
      mutateFile(dir, "src/halyard/coordinator/state-machine.ts", (s) =>
        s.replace("dead: [], // terminal", 'dead: ["live"], // sabotaged'),
      );
    },
  },
};

let allPassed = true;

for (const gate of registry.gates) {
  const fixture = SABOTAGE[gate.id];
  if (!fixture) {
    console.error(`ERROR: no sabotage fixture defined for registered gate ${gate.id}`);
    allPassed = false;
    continue;
  }

  const tempDir = cloneMinimalRepo();
  try {
    // 1. Control check: unmutated copy must pass.
    const control = spawnSync(gate.check, { cwd: tempDir, shell: true, encoding: "utf8" });
    if (control.error || control.signal || control.status !== 0) {
      console.error(
        `ERROR [${gate.id}]: control run failed (exit ${control.status}, signal ${control.signal ?? "none"}): ${control.error?.message || control.stderr || control.stdout}`,
      );
      allPassed = false;
      continue;
    }

    // 2. Sabotage check: mutated copy must exit with code 1 (no spawn error/signal) and report expected invariant failure.
    fixture.apply(tempDir);
    const sabotaged = spawnSync(gate.check, { cwd: tempDir, shell: true, encoding: "utf8" });
    const combinedOutput = `${sabotaged.stderr ?? ""}\n${sabotaged.stdout ?? ""}`;
    if (sabotaged.error || sabotaged.signal || sabotaged.status !== 1 || !combinedOutput.includes(fixture.expectedOutput)) {
      console.error(
        `FAIL [${gate.id}]: sabotage did not trigger expected exit 1 + diagnostic "${fixture.expectedOutput}" (exit ${sabotaged.status}, signal ${sabotaged.signal ?? "none"}, error ${sabotaged.error?.message ?? "none"})`,
      );
      console.error(`  output: ${combinedOutput.trim()}`);
      allPassed = false;
    } else {
      const msg = (sabotaged.stderr || sabotaged.stdout).trim().split(/\r?\n/)[0] ?? "";
      console.log(`SABOTAGE CAUGHT [${gate.id}] (exit ${sabotaged.status}): ${fixture.description}`);
      console.log(`  output: ${msg}`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

if (!allPassed) {
  console.error("Atlas sabotage verification FAILED");
  process.exit(1);
}
console.log(`Atlas sabotage verification PASSED (${registry.gates.length}/${registry.gates.length} gates caught violations)`);
