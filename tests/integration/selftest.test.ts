// `sandy test` with a real microsandbox: all security checks in ro and rw mode.
// Run it with `just test-integration`.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { MSB, msbList, runSandy, type TestHome, testHome } from "./helpers.ts";

let home: TestHome;
beforeAll(async () => {
  home = await testHome("sandy-it-selftest-");
});
afterAll(async () => {
  await home.cleanup();
});

test(
  "sandy test: all checks pass, and no sandbox or volume stays",
  async () => {
    const cwd = join(home.base, "anywhere");
    await mkdir(cwd, { recursive: true });
    const run = await runSandy(home, cwd, ["test"]);
    if (process.env.VERBOSE || run.code !== 0) console.log(run.stdout, run.stderr);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("escape: pass (ro)");
    expect(run.stdout).toContain("escape: pass (rw)");
    expect(run.stdout).toContain("sandy test: all checks pass");
    // The test removes its state, so it must not show an undo command.
    expect(run.stderr).toContain("sandy: backup ");
    expect(run.stderr).not.toContain("sandy restore");
    expect(msbList()).not.toContain("sandy-workspace-");
    expect(Bun.spawnSync([MSB, "volume", "ls"]).stdout.toString()).not.toContain(
      "sandy-workspace-",
    );
  },
  { timeout: 600_000 },
);
