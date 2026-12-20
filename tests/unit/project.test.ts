import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findProjectRoot, projectId, resolveProject, slug } from "../../src/project.ts";

describe("slug", () => {
  test("makes a safe name", () => {
    expect(slug("My App")).toBe("my-app");
    expect(slug("a__b..c")).toBe("a__b..c");
    expect(slug("--x--")).toBe("x");
    expect(slug("Ünïcode Ränge")).toBe("n-code-r-nge");
    expect(slug("...")).toBe("project");
    expect(slug("x".repeat(60))).toHaveLength(40);
  });
});

describe("projectId", () => {
  test("has the name and 8 hex characters of the path hash", () => {
    expect(projectId("/Users/me/dev/app")).toMatch(/^app-[a-f0-9]{8}$/);
    expect(projectId("/a/app")).not.toBe(projectId("/b/app"));
    expect(projectId("/a/app")).toBe(projectId("/a/app"));
  });
});

describe("findProjectRoot", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "sandy-project-")));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("uses the start directory outside Git", async () => {
    expect(await findProjectRoot(dir)).toBe(dir);
  });

  test("uses the Git top level inside a work tree", async () => {
    const repo = join(dir, "repo");
    await mkdir(join(repo, "src", "deep"), { recursive: true });
    const init = Bun.spawnSync(["git", "init", "-q", repo]);
    expect(init.exitCode).toBe(0);
    expect(await findProjectRoot(join(repo, "src", "deep"))).toBe(repo);
    const p = await resolveProject(join(repo, "src"));
    expect(p.root).toBe(repo);
    expect(p.sandboxName).toBe(`sandy-${p.id}`);
    expect(p.id).toMatch(/^repo-[a-f0-9]{8}$/);
  });
});
