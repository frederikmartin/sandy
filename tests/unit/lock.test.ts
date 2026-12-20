import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, LockError, processRuns } from "../../src/lock.ts";

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sandy-lock-"));
  path = join(dir, "locks", "p.lock");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("acquireLock", () => {
  test("creates the file with the PID and removes it at release", async () => {
    const lock = await acquireLock(path, "run-1");
    const content = JSON.parse(await readFile(path, "utf8"));
    expect(content).toMatchObject({ pid: process.pid, run: "run-1" });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await lock.release();
    await await expect(stat(path)).rejects.toThrow();
  });

  test("a second session for the same project fails", async () => {
    const lock = await acquireLock(path, "run-1");
    await expect(acquireLock(path, "run-2")).rejects.toThrow(LockError);
    await lock.release();
    const again = await acquireLock(path, "run-3");
    await again.release();
  });

  test("replaces a stale lock of a process that does not run", async () => {
    // A PID that does not exist: start a process and wait for its end.
    const dead = Bun.spawnSync(["true"]).pid;
    expect(processRuns(dead)).toBe(false);
    await acquireLock(path, "old", dead);
    const lock = await acquireLock(path, "new");
    expect(JSON.parse(await readFile(path, "utf8")).run).toBe("new");
    await lock.release();
  });

  test("a damaged lock file counts as stale", async () => {
    await acquireLock(path, "x").then((l) => l.release());
    await writeFile(path, "not json");
    const lock = await acquireLock(path, "new");
    await lock.release();
  });

  test("release does not remove the lock of another process", async () => {
    const lock = await acquireLock(path, "mine");
    await writeFile(path, JSON.stringify({ pid: 1, startedAt: "x", run: "other" }));
    await lock.release();
    expect(JSON.parse(await readFile(path, "utf8")).run).toBe("other");
  });
});
