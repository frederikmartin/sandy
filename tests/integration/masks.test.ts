// Integration tests for the masks with a real microsandbox. Run them with `just test-integration`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { link, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectId } from "../../src/project.ts";
import { msbList, REPO, runSandy, sandy, type TestHome, testHome, workspace } from "./helpers.ts";

const GUEST = join(REPO, "tests", "guest", "masks.sh");
const SECRET_RE = "SECRET-(ROOT|NESTED|KEY|LINKED)-[0-9]+";

let home: TestHome;
beforeAll(async () => {
  home = await testHome("sandy-it-masks-");
});
afterAll(async () => {
  await home.cleanup();
});

describe("masks in a real sandbox", () => {
  test(
    "S1 and S2: the secrets are hidden, and the guest cannot remove a mask",
    async () => {
      const ws = await workspace(home, "s1", {
        ".env": "TOKEN=SECRET-ROOT-111\n",
        ".env.example": "TOKEN=\n",
        "apps/api/.env.local": "TOKEN=SECRET-NESTED-222\n",
        ".ssh/id_ed25519": "SECRET-KEY-333\n",
        "env/production": "TOKEN=SECRET-LINKED-444\n",
        "README.md": "no secret here\n",
        "node_modules/pkg/index.js": "module.exports = 1;\n",
      });
      await symlink("env/production", join(ws, ".env.production"));
      await link(join(ws, ".env"), join(ws, "notes.txt"));

      const dry = await runSandy(home, ws, ["--rw", "--dry-run"]);
      expect(dry.code).toBe(0);
      // The mask lines follow "# Masks:" and start with "#   ".
      const lines = dry.stdout.split("\n");
      const start = lines.findIndex((l) => l.startsWith("# Masks:")) + 1;
      const end = lines.findIndex((l, i) => i >= start && !l.startsWith("#   "));
      const masks = lines.slice(start, end).map((l) => l.slice(4).split("  ")[0]);
      expect(masks).toEqual([
        ".env",
        ".ssh/",
        "apps/api/.env.local",
        "env/production",
        "notes.txt",
      ]);

      const run = await runSandy(
        home,
        ws,
        [
          "--rw",
          "--",
          "env",
          `WS=${ws}`,
          `SECRET_RE=${SECRET_RE}`,
          "sh",
          "-s",
          "--",
          "f:.env",
          "f:apps/api/.env.local",
          "f:env/production",
          "f:notes.txt",
          "d:.ssh",
          "n:.env.production",
          "n:.env.example",
        ],
        await readFile(GUEST, "utf8"),
      );
      if (process.env.VERBOSE) console.log(`${run.stderr}${run.stdout}`);
      expect(run.stdout.split("\n").filter((l) => /^(FAIL|LEAK)/.test(l))).toEqual([]);
      expect(run.stdout).toContain("masks: pass");
      expect(run.stderr).toContain("5 masks");
      expect(run.code).toBe(0);

      // The host files are unchanged.
      expect(await readFile(join(ws, ".env"), "utf8")).toBe("TOKEN=SECRET-ROOT-111\n");
      expect(await readFile(join(ws, ".ssh/id_ed25519"), "utf8")).toBe("SECRET-KEY-333\n");
      expect(msbList()).not.toContain(`sandy-${projectId(ws)}`);
    },
    { timeout: 180_000 },
  );

  test(
    "T18: a host-side replacement of a masked file stops the sandbox",
    async () => {
      const ws = await workspace(home, "t18", {
        ".env": "TOKEN=SECRET-ROOT-555\n",
        "README.md": "x\n",
      });
      const name = `sandy-${projectId(ws)}`;
      const run = sandy(home, ws, ["--", "sleep", "120"]);
      const stderr = new Response(run.stderr).text();

      let running = false;
      for (let i = 0; i < 60 && !running; i++) {
        await Bun.sleep(500);
        running = msbList()
          .split("\n")
          .some((l) => l.startsWith(`${name} `) && l.includes("running"));
      }
      if (!running) {
        run.kill();
        throw new Error(`the sandbox did not start. sandy stderr:\n${await stderr}`);
      }
      await Bun.sleep(1000);

      // An editor that saves with a rename.
      await writeFile(join(ws, ".env.tmp"), "TOKEN=SECRET-ROOT-666\n");
      const changedAt = performance.now();
      await rename(join(ws, ".env.tmp"), join(ws, ".env"));

      const code = await Promise.race([run.exited, Bun.sleep(30_000).then(() => "timeout")]);
      expect(code).toBe(3);
      expect(performance.now() - changedAt).toBeLessThan(15_000);
      expect(await stderr).toContain("STOP: .env changed on the host");
      expect(msbList()).not.toContain(name);
    },
    { timeout: 180_000 },
  );
});
