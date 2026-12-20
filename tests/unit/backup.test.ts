import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  applyRestore,
  BackupError,
  backupGitDir,
  backupWorkspace,
  changesBetween,
  planRestore,
  readBackupRecord,
} from "../../src/backup.ts";

let base: string;
let ws: string;
let state: string;
let runDir: string;

const write = async (rel: string, content: string) => {
  await mkdir(dirname(join(ws, rel)), { recursive: true });
  await writeFile(join(ws, rel), content);
};
const read = (rel: string) => readFile(join(ws, rel), "utf8").catch(() => undefined);
const git = (...args: string[]) => Bun.spawnSync(["git", "-C", ws, ...args]).stdout.toString();

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sandy-backup-")));
  ws = join(base, "ws");
  state = join(base, "state");
  runDir = join(state, "runs", "run-1");
  await mkdir(runDir, { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q", ws]).exitCode).toBe(0);
  await write(".gitignore", "dist/\n");
  await write("src/a.ts", "a\n");
  await write("src/b.ts", "b\n");
  await write("dist/out.js", "built\n");
  await write("node_modules/x/index.js", "dep\n");
  await write("notes.txt", "untracked\n");
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const backup = () =>
  backupWorkspace({
    stateDir: state,
    projectId: "p-1",
    workspace: ws,
    runId: "run-1",
    runDir,
    excludeDirs: ["node_modules"],
  });

describe("backupWorkspace", () => {
  test("commits to a Git directory outside the workspace and writes backup.json", async () => {
    const record = await backup();
    expect(record.gitDir).toBe(backupGitDir(state, "p-1"));
    expect(record.gitDir.startsWith(ws)).toBe(false);
    expect(await readBackupRecord(runDir)).toEqual(record);
    const files = Bun.spawnSync([
      "git",
      `--git-dir=${record.gitDir}`,
      "ls-tree",
      "-r",
      "--name-only",
      record.pre,
    ])
      .stdout.toString()
      .trim()
      .split("\n");
    // .gitignore applies, the dependency folder is left out, untracked files are in it.
    expect(files.sort()).toEqual([".gitignore", "notes.txt", "src/a.ts", "src/b.ts"]);
  });

  test("never changes the Git directory of the workspace", async () => {
    await backup();
    expect(git("status", "--porcelain")).toContain("?? src/");
    expect(Bun.spawnSync(["git", "-C", ws, "rev-parse", "HEAD"]).exitCode).not.toBe(0); // still no commit
  });

  test("ignores GIT_DIR and similar variables of the shell", async () => {
    process.env.GIT_DIR = join(base, "elsewhere");
    try {
      const record = await backup();
      expect(record.pre).toMatch(/^[a-f0-9]{40}/);
    } finally {
      delete process.env.GIT_DIR;
    }
  });

  test("a second backup without changes works", async () => {
    const first = await backup();
    await mkdir(join(state, "runs", "run-2"), { recursive: true });
    const second = await backupWorkspace({
      stateDir: state,
      projectId: "p-1",
      workspace: ws,
      runId: "run-2",
      runDir: join(state, "runs", "run-2"),
      excludeDirs: ["node_modules"],
    });
    expect(second.pre).not.toBe(first.pre);
    expect(await changesBetween(second, first.pre, second.pre)).toEqual({
      modified: [],
      deleted: [],
      added: [],
    });
  });
});

describe("restore", () => {
  test("brings back changed and deleted files and removes added files", async () => {
    const record = await backup();
    await write("src/a.ts", "changed by the agent\n");
    await rm(join(ws, "src/b.ts"));
    await write("src/new.ts", "new\n");
    await write("dist/out.js", "rebuilt\n");
    await write("node_modules/x/index.js", "dep 2\n");

    const plan = await planRestore(record);
    expect(plan.changes).toEqual({
      modified: ["src/a.ts"],
      deleted: ["src/b.ts"],
      added: ["src/new.ts"],
    });
    await applyRestore(plan);

    expect(await read("src/a.ts")).toBe("a\n");
    expect(await read("src/b.ts")).toBe("b\n");
    expect(await read("src/new.ts")).toBeUndefined();
    // Ignored files and dependency folders stay as they are.
    expect(await read("dist/out.js")).toBe("rebuilt\n");
    expect(await read("node_modules/x/index.js")).toBe("dep 2\n");
  });

  test("the state before the restore is saved, so a restore can be undone", async () => {
    const record = await backup();
    await write("src/a.ts", "agent\n");
    const plan = await planRestore(record);
    await applyRestore(plan);
    const show = Bun.spawnSync([
      "git",
      `--git-dir=${record.gitDir}`,
      "show",
      `${plan.current}:src/a.ts`,
    ]);
    expect(show.stdout.toString()).toBe("agent\n");
  });

  test("a run without a backup is an error", async () => {
    await expect(readBackupRecord(join(state, "runs", "missing"))).rejects.toThrow(BackupError);
  });
});
