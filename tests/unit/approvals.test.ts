import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvalHash,
  approvalItems,
  approvalStatus,
  approve,
  readApprovals,
} from "../../src/approvals.ts";
import { ConfigError, parseProjectConfig } from "../../src/config.ts";

const project = (json: string) => parseProjectConfig("p", json);

describe("approvalItems", () => {
  test("lists only settings that make the rules less strict", () => {
    const items = approvalItems(
      project(`{
        "network": { "allow": ["*.foo.com"], "deny": ["x.foo.com"], "presets": ["npm"] },
        "workspace": {
          "extraSecretPatterns": ["config/x.yml", "!.env.local"],
          "extraProtectedPaths": ["deploy.sh", "!.vscode/"],
          "extraVmOnlyDirs": ["vendor"]
        },
        "secrets": { "GH": { "source": "env:GH", "hosts": ["api.github.com"], "headers": ["authorization"] } }
      }`),
    );
    expect(items).toEqual([
      "network.allow *.foo.com",
      "network.presets npm",
      "secrets.GH source=env:GH hosts=api.github.com headers=authorization",
      "workspace.extraProtectedPaths !.vscode/",
      "workspace.extraSecretPatterns !.env.local",
    ]);
  });

  test("is empty for a config that only makes the rules stricter", () => {
    expect(
      approvalItems(
        project(
          '{ "network": { "deny": ["a.com"] }, "workspace": { "extraSecretPatterns": ["x"] } }',
        ),
      ),
    ).toEqual([]);
  });
});

describe("approvalHash", () => {
  test("does not depend on the order in the file", () => {
    const a = approvalItems(project('{ "network": { "allow": ["a.com", "b.com"] } }'));
    const b = approvalItems(project('{ "network": { "allow": ["b.com", "a.com"] } }'));
    expect(approvalHash(a)).toBe(approvalHash(b));
    expect(approvalHash(a)).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("approvals file", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sandy-approvals-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a missing file means no approvals", async () => {
    expect(await readApprovals(dir)).toEqual({ version: 1, projects: {} });
  });

  test("a damaged file is an error", async () => {
    await writeFile(join(dir, "approvals.json"), "{ nope");
    await expect(readApprovals(dir)).rejects.toThrow(ConfigError);
  });

  test("approve, then a change needs a new approval", async () => {
    const v1 = ["network.allow a.com"];
    expect(approvalStatus(await readApprovals(dir), "p-1", v1)).toMatchObject({
      state: "needs-approval",
      added: v1,
      removed: [],
    });

    await approve(dir, "p-1", "/x/p", v1, new Date("2026-12-20T10:00:00Z"));
    expect(approvalStatus(await readApprovals(dir), "p-1", v1)).toEqual({
      state: "approved",
      hash: approvalHash(v1),
    });
    const file = JSON.parse(await readFile(join(dir, "approvals.json"), "utf8"));
    expect(file.projects["p-1"]).toEqual({
      root: "/x/p",
      hash: approvalHash(v1),
      items: v1,
      approvedAt: "2026-12-20T10:00:00.000Z",
    });
    expect((await stat(join(dir, "approvals.json"))).mode & 0o777).toBe(0o600);

    const v2 = ["network.allow b.com"];
    expect(approvalStatus(await readApprovals(dir), "p-1", v2)).toMatchObject({
      state: "needs-approval",
      added: ["network.allow b.com"],
      removed: ["network.allow a.com"],
    });
    // Another project is independent.
    expect(approvalStatus(await readApprovals(dir), "p-2", v1).state).toBe("needs-approval");
  });

  test("no items need no approval", async () => {
    expect(approvalStatus(await readApprovals(dir), "p-1", [])).toEqual({ state: "not-needed" });
  });
});
