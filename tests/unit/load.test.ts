import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalRequiredError, approvalItems, approve } from "../../src/approvals.ts";
import { ConfigError } from "../../src/config.ts";
import { loadProjectConfig, loadSession } from "../../src/load.ts";
import { sandyPaths } from "../../src/paths.ts";
import { projectId } from "../../src/project.ts";

let base: string;
let home: string;
let ws: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sandy-load-")));
  home = join(base, "home");
  ws = join(base, "app");
  await mkdir(home, { recursive: true });
  await mkdir(ws, { recursive: true });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const paths = () => sandyPaths({}, home);
const load = (flags = {}) => loadSession({ cwd: ws, paths: paths(), home, flags });

describe("loadSession", () => {
  test("uses the defaults without config files", async () => {
    const s = await load();
    expect(s.project.root).toBe(ws);
    expect(s.project.id).toBe(projectId(ws));
    expect(s.projectConfig.path).toBeUndefined();
    expect(s.approval).toEqual({ state: "not-needed" });
    expect(s.config.workspace.mode).toBe("ro");
    expect(s.config.plans.hostDir).toBe(join(home, ".opencode/plan"));
  });

  test("applies the global config", async () => {
    await mkdir(paths().config, { recursive: true });
    await writeFile(join(paths().config, "config.jsonc"), '{ "workspace": { "mode": "rw" } }');
    expect((await load()).config.workspace.mode).toBe("rw");
  });

  test("an invalid global config names the file", async () => {
    await mkdir(paths().config, { recursive: true });
    await writeFile(join(paths().config, "config.jsonc"), '{ "workspace": { "mode": 1 } }');
    await expect(load()).rejects.toThrow(ConfigError);
    await expect(load()).rejects.toThrow(join(paths().config, "config.jsonc"));
  });

  test("a stricter project config needs no approval", async () => {
    await writeFile(join(ws, ".sandy.jsonc"), '{ "network": { "deny": ["x.example.com"] } }');
    const s = await load();
    expect(s.config.network.deny).toEqual(["x.example.com"]);
    expect(s.approval.state).toBe("not-needed");
  });

  test("a less strict project config needs an approval", async () => {
    await writeFile(join(ws, ".sandy.jsonc"), '{ "network": { "allow": ["*.foo.com"] } }');
    await expect(load()).rejects.toThrow(ApprovalRequiredError);

    const items = approvalItems((await loadProjectConfig(ws)).data);
    await approve(paths().state, projectId(ws), ws, items);
    const s = await load();
    expect(s.approval.state).toBe("approved");
    expect(s.config.network.allow).toEqual(["api.anthropic.com", "*.foo.com"]);

    // A change of the file needs a new approval.
    await writeFile(
      join(ws, ".sandy.jsonc"),
      '{ "network": { "allow": ["*.foo.com", "bar.com"] } }',
    );
    await expect(load()).rejects.toThrow(ApprovalRequiredError);
  });

  test("applies the flags", async () => {
    const s = await load({ mode: "rw", allow: ["extra.example.com"] });
    expect(s.config.workspace.mode).toBe("rw");
    expect(s.config.network.allow).toContain("extra.example.com");
  });
});
