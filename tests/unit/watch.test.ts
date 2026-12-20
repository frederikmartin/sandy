import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedPaths, recordInodes, watchInodes, watchPaths } from "../../src/watch.ts";

let ws: string;

beforeEach(async () => {
  ws = await realpath(await mkdtemp(join(tmpdir(), "sandy-watch-")));
  await mkdir(join(ws, "apps", "api"), { recursive: true });
  await writeFile(join(ws, "apps", "api", ".env"), "A=1\n");
  await writeFile(join(ws, ".env"), "B=2\n");
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

describe("watchPaths", () => {
  test("has each path and its parents, without the root", () => {
    expect(
      watchPaths(ws, [join(ws, "apps/api/.env"), join(ws, ".env"), join(ws, "apps/x")]),
    ).toEqual(
      [
        join(ws, ".env"),
        join(ws, "apps"),
        join(ws, "apps/api"),
        join(ws, "apps/api/.env"),
        join(ws, "apps/x"),
      ].sort(),
    );
  });
});

describe("changedPaths", () => {
  test("an edit in place is not a change", async () => {
    const records = await recordInodes([join(ws, ".env")]);
    await appendFile(join(ws, ".env"), "C=3\n");
    expect(await changedPaths(records)).toEqual([]);
  });

  test("an atomic replace, a delete and a new file are changes", async () => {
    const paths = [join(ws, ".env"), join(ws, "apps/api/.env"), join(ws, "new.key")];
    const records = await recordInodes(paths);
    await writeFile(join(ws, "tmp"), "B=new\n");
    await rename(join(ws, "tmp"), join(ws, ".env"));
    await rm(join(ws, "apps/api/.env"));
    await writeFile(join(ws, "new.key"), "x");
    expect((await changedPaths(records)).sort()).toEqual(paths.sort());
  });

  test("a replaced parent directory is a change", async () => {
    const records = await recordInodes(watchPaths(ws, [join(ws, "apps/api/.env")]));
    await rename(join(ws, "apps/api"), join(ws, "apps/old"));
    await mkdir(join(ws, "apps/api"));
    expect(await changedPaths(records)).toContain(join(ws, "apps/api"));
  });
});

describe("watchInodes", () => {
  test("reports the first change once and stops", async () => {
    const records = await recordInodes([join(ws, ".env")]);
    const calls: string[][] = [];
    const stop = watchInodes(records, 10, (paths) => calls.push(paths));
    await Bun.sleep(40);
    expect(calls).toEqual([]);
    await rm(join(ws, ".env"));
    await Bun.sleep(60);
    await writeFile(join(ws, ".env"), "again");
    await Bun.sleep(60);
    stop();
    expect(calls).toEqual([[join(ws, ".env")]]);
  });

  test("does nothing without paths", async () => {
    let called = false;
    const stop = watchInodes([], 5, () => {
      called = true;
    });
    await Bun.sleep(20);
    stop();
    expect(called).toBe(false);
  });
});
