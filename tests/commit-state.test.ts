import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const scriptPath = join(repoRoot, "scripts", "commit-state.sh").replace(/\\/g, "/");

function findBash(): string {
  if (process.env.HALYARD_BASH) return process.env.HALYARD_BASH;
  if (process.platform === "win32") {
    for (const candidate of [
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
      "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
      "C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe",
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "bash";
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runCommitState(cwd: string, message = "chore(state): test commit") {
  return spawnSync(findBash(), [scriptPath, message], {
    cwd,
    encoding: "utf8",
  });
}

interface RepoFixture {
  root: string;
  bare: string;
  clone: string;
}

function setupTempRepo(): RepoFixture {
  const root = mkdtempSync(join(tmpdir(), "halyard-commit-state-"));
  const bare = join(root, "origin.git");
  const clone = join(root, "work");

  mkdirSync(bare, { recursive: true });
  git(bare, ["init", "--bare", "-b", "main"]);

  git(root, ["clone", bare, clone]);
  git(clone, ["config", "user.name", "test-user"]);
  git(clone, ["config", "user.email", "test-user@example.com"]);
  git(clone, ["checkout", "-B", "main"]);

  mkdirSync(join(clone, "state", "releases"), { recursive: true });
  writeFileSync(join(clone, "state", "releases", ".gitkeep"), "", "utf8");
  git(clone, ["add", "state/releases/.gitkeep"]);
  git(clone, ["commit", "-m", "initial"]);
  git(clone, ["push", "-u", "origin", "main"]);

  return { root, bare, clone };
}

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scripts/commit-state.sh", () => {
  it("commits a file in a brand-new untracked state/ subfolder", () => {
    const fixture = setupTempRepo();
    tempRoots.push(fixture.root);

    const newSubfolder = join(fixture.clone, "state", "rollouts");
    mkdirSync(newSubfolder, { recursive: true });
    const payload = JSON.stringify({ release_id: "rel_aurora_web_1.0.0", pct: 10 }, null, 2);
    writeFileSync(join(newSubfolder, "rel_aurora_web_1.0.0.json"), payload, "utf8");

    const res = runCommitState(fixture.clone, "chore(state): add rollout");
    expect(res.error).toBeUndefined();
    expect(res.status, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    expect(res.stdout).toContain("state committed to main");

    const committed = git(fixture.bare, ["show", "main:state/rollouts/rel_aurora_web_1.0.0.json"]);
    expect(committed).toBe(payload);
  });

  it("commits files in deeply nested new state/ subfolders alongside modified tracked files", () => {
    const fixture = setupTempRepo();
    tempRoots.push(fixture.root);

    const nestedDir = join(fixture.clone, "state", "health", "aurora");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, "rel_1.json"), '{"crash_free_users_pct":99.9}\n', "utf8");
    writeFileSync(join(fixture.clone, "state", "releases", ".gitkeep"), "updated\n", "utf8");

    const res = runCommitState(fixture.clone, "chore(state): nested and modified");
    expect(res.error).toBeUndefined();
    expect(res.status, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);

    expect(git(fixture.bare, ["show", "main:state/health/aurora/rel_1.json"])).toBe(
      '{"crash_free_users_pct":99.9}',
    );
    expect(git(fixture.bare, ["show", "main:state/releases/.gitkeep"])).toBe("updated");
  });

  it("lists individual files so a concurrent writer in the same new state/ subfolder is not clobbered", () => {
    const fixture = setupTempRepo();
    tempRoots.push(fixture.root);

    // Clone A creates state/rollouts/from_a.json before origin/main has state/rollouts/.
    mkdirSync(join(fixture.clone, "state", "rollouts"), { recursive: true });
    writeFileSync(join(fixture.clone, "state", "rollouts", "from_a.json"), '{"from":"a"}', "utf8");

    // Meanwhile, a concurrent run (Clone B) pushes state/rollouts/from_b.json to origin/main.
    const otherClone = join(fixture.root, "other");
    git(fixture.root, ["clone", fixture.bare, otherClone]);
    git(otherClone, ["config", "user.name", "other-bot"]);
    git(otherClone, ["config", "user.email", "other-bot@example.com"]);
    mkdirSync(join(otherClone, "state", "rollouts"), { recursive: true });
    writeFileSync(join(otherClone, "state", "rollouts", "from_b.json"), '{"from":"b"}', "utf8");
    git(otherClone, ["add", "state/rollouts/from_b.json"]);
    git(otherClone, ["commit", "-m", "concurrent write"]);
    git(otherClone, ["push", "origin", "main"]);

    // Clone A now runs commit-state.sh; both files must survive on origin/main.
    const res = runCommitState(fixture.clone, "chore(state): write from a");
    expect(res.error).toBeUndefined();
    expect(res.status, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);

    expect(git(fixture.bare, ["show", "main:state/rollouts/from_a.json"])).toBe('{"from":"a"}');
    expect(git(fixture.bare, ["show", "main:state/rollouts/from_b.json"])).toBe('{"from":"b"}');
  });

  it("commits a new state/ subfolder from detached HEAD and exits cleanly on no-op", () => {
    const fixture = setupTempRepo();
    tempRoots.push(fixture.root);

    // Detach HEAD (simulating release.yml triggered by a tag push).
    const headSha = git(fixture.clone, ["rev-parse", "HEAD"]);
    git(fixture.clone, ["checkout", "--detach", headSha]);

    // No-op when nothing changed under state/.
    const noop = runCommitState(fixture.clone, "chore(state): noop");
    expect(noop.error).toBeUndefined();
    expect(noop.status, `stderr: ${noop.stderr}\nstdout: ${noop.stdout}`).toBe(0);
    expect(noop.stdout).toContain("no state change");

    // Create a file in a new subfolder under detached HEAD and commit it.
    mkdirSync(join(fixture.clone, "state", "first-launch"), { recursive: true });
    writeFileSync(
      join(fixture.clone, "state", "first-launch", "aurora.json"),
      '{"by":"alex"}',
      "utf8",
    );

    const res = runCommitState(fixture.clone, "chore(state): detached new folder");
    expect(res.error).toBeUndefined();
    expect(res.status, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);

    expect(git(fixture.bare, ["show", "main:state/first-launch/aurora.json"])).toBe(
      '{"by":"alex"}',
    );
  });
});
