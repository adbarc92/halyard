import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_STATUS_CONTRACT_PATH,
  hashContractFile,
  hashContractText,
} from "../scripts/contract-hash.js";
import { dispatch } from "../src/halyard/cli.js";
import { RELEASE_STATES } from "../src/halyard/contracts/state.js";
import {
  appendTransition,
  newRelease,
  writeRelease,
} from "../src/halyard/coordinator/record-store.js";
import { summarizeRelease } from "../src/halyard/coordinator/status.js";

/**
 * Pinned SHA-256 (LF-normalised) of `tests/contracts/status-row.contract.json`.
 *
 * Consumers that parse `halyard status` JSON pin this exact hash. Any intentional
 * change to the status row shape must update the contract file, bump this pin
 * (run `npm run contract:hash`), and coordinate with consumers.
 */
const PINNED_STATUS_ROW_CONTRACT_SHA256 =
  "27f76beeb9492dde85e5af70915d9ee8b30350685a3d26f8d8fc06f640255a5c";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const tsxCli = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
const hashScript = join(repoRoot, "scripts", "contract-hash.ts");

interface FieldSpec {
  type: "string" | "number" | "boolean" | "enum" | "string[]" | "object";
  nullable: boolean;
  values?: string[];
  fields?: Record<string, FieldSpec>;
}

interface StatusRowContract {
  name: string;
  version: number;
  description: string;
  fields: Record<string, FieldSpec>;
  sample: Record<string, unknown>;
}

function loadContract(): StatusRowContract {
  return JSON.parse(readFileSync(DEFAULT_STATUS_CONTRACT_PATH, "utf8")) as StatusRowContract;
}

function assertMatchesFieldSpec(fieldName: string, value: unknown, spec: FieldSpec): void {
  if (value === null) {
    expect(spec.nullable, `${fieldName} must not be null`).toBe(true);
    return;
  }
  switch (spec.type) {
    case "string":
      expect(typeof value, `${fieldName} must be string`).toBe("string");
      break;
    case "number":
      expect(typeof value, `${fieldName} must be number`).toBe("number");
      break;
    case "boolean":
      expect(typeof value, `${fieldName} must be boolean`).toBe("boolean");
      break;
    case "enum":
      expect(typeof value, `${fieldName} must be string enum`).toBe("string");
      expect(spec.values ?? [], `${fieldName} must be in allowed enum`).toContain(value);
      break;
    case "string[]":
      expect(Array.isArray(value), `${fieldName} must be array`).toBe(true);
      for (const item of value as unknown[]) {
        expect(typeof item, `${fieldName} element must be string`).toBe("string");
      }
      break;
    case "object": {
      expect(typeof value === "object" && value !== null && !Array.isArray(value)).toBe(true);
      const record = value as Record<string, unknown>;
      const nestedFields = spec.fields ?? {};
      expect(Object.keys(record).sort()).toEqual(Object.keys(nestedFields).sort());
      for (const [k, subSpec] of Object.entries(nestedFields)) {
        assertMatchesFieldSpec(`${fieldName}.${k}`, record[k], subSpec);
      }
      break;
    }
  }
}

function assertRowMatchesContract(row: Record<string, unknown>, contract: StatusRowContract): void {
  expect(Object.keys(row).sort()).toEqual(Object.keys(contract.fields).sort());
  for (const [key, spec] of Object.entries(contract.fields)) {
    assertMatchesFieldSpec(key, row[key], spec);
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("status row contract (issue #9)", () => {
  it("matches the pinned SHA-256 hash", () => {
    expect(hashContractFile(DEFAULT_STATUS_CONTRACT_PATH)).toBe(PINNED_STATUS_ROW_CONTRACT_SHA256);
  });

  it("normalises CRLF and LF to the exact same SHA-256 (Windows vs CI parity)", () => {
    const raw = readFileSync(DEFAULT_STATUS_CONTRACT_PATH, "utf8");
    const lf = raw.replace(/\r\n/g, "\n");
    const crlf = lf.replace(/\n/g, "\r\n");

    expect(hashContractText(lf)).toBe(PINNED_STATUS_ROW_CONTRACT_SHA256);
    expect(hashContractText(crlf)).toBe(PINNED_STATUS_ROW_CONTRACT_SHA256);

    const dir = mkdtempSync(join(tmpdir(), "halyard-contract-hash-"));
    tempDirs.push(dir);
    const crlfCopy = join(dir, "status-row.crlf.json");
    writeFileSync(crlfCopy, crlf, "utf8");
    expect(hashContractFile(crlfCopy)).toBe(PINNED_STATUS_ROW_CONTRACT_SHA256);
  });

  it("contract sample and enum values match the declared schema and RELEASE_STATES", () => {
    const contract = loadContract();
    expect(contract.fields.state?.values).toEqual([...RELEASE_STATES]);
    assertRowMatchesContract(contract.sample, contract);
  });

  it("real summarizeRelease rows (minimal and populated) match the contract's exact key set and types", () => {
    const contract = loadContract();
    const now = "2026-06-07T00:00:00.000Z";

    // Minimal unlinked release (nullable fields are null, work_items empty).
    const minimal = newRelease({
      releaseId: "rel_aurora_web_0.0.83",
      app: "aurora",
      surface: "web",
      version: "0.0.83",
    });
    const minimalRow = summarizeRelease(minimal, now) as unknown as Record<string, unknown>;
    assertRowMatchesContract(minimalRow, contract);
    assertRowMatchesContract(JSON.parse(JSON.stringify(minimalRow)), contract);

    // Populated release reproducing the contract sample exactly.
    let populated = newRelease({
      releaseId: "rel_aurora_ios_1.4.0",
      app: "aurora",
      surface: "ios",
      version: "1.4.0",
    });
    for (const to of ["tagged", "built", "tested", "uploaded", "in_review"] as const) {
      populated = appendTransition(populated, to, "ci", () => "2026-06-05T00:00:00.000Z");
    }
    populated = appendTransition(
      populated,
      "shipped_dark",
      "asc-review-poll",
      () => "2026-06-06T00:00:00.000Z",
    );
    populated = {
      ...populated,
      flag: "launch.aurora.offline_sync",
      launch_id: "lnch_aurora_offline_sync",
      external_refs: {
        ...populated.external_refs,
        review_status: "READY_FOR_DISTRIBUTION",
        flag_state: "off",
        commit_sha: "c2ce937",
        work_items: ["owner/repo#12 tt:79543641f61630ca"],
      },
    };
    const populatedRow = summarizeRelease(populated, now) as unknown as Record<string, unknown>;
    assertRowMatchesContract(populatedRow, contract);
    expect(populatedRow).toEqual(contract.sample);
  });

  it("`halyard status` CLI JSON output matches the contract's exact key set", async () => {
    const contract = loadContract();
    const dir = mkdtempSync(join(tmpdir(), "halyard-status-cli-contract-"));
    tempDirs.push(dir);
    const stateDir = join(dir, "state");

    let rel = newRelease({
      releaseId: "rel_aurora_web_1.0.0",
      app: "aurora",
      surface: "web",
      version: "1.0.0",
    });
    rel = appendTransition(rel, "tagged", "ci", () => "2026-06-06T00:00:00.000Z");
    writeRelease(stateDir, rel);

    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      lines.push(String(msg ?? ""));
    });

    const code = await dispatch([
      "status",
      "--config",
      join(repoRoot, "halyard.config.yml"),
      "--state-dir",
      stateDir,
    ]);
    expect(code).toBe(0);

    const parsed = JSON.parse(lines.join("\n")) as Record<string, unknown>[];
    expect(parsed).toHaveLength(1);
    assertRowMatchesContract(parsed[0]!, contract);
  });

  it("scripts/contract-hash.ts prints the pinned SHA-256 on stdout", () => {
    const res = spawnSync(process.execPath, [tsxCli, hashScript], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(res.error).toBeUndefined();
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    expect(res.stdout.trim()).toBe(PINNED_STATUS_ROW_CONTRACT_SHA256);
  });
});
