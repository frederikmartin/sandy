// Integration tests for the masks with a real microsandbox. They need `msb` and the base
// snapshot (`sandy build`). Run them with `just test-integration`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../../src/project.ts";

const REPO = join(import.meta.dir, "..", "..");
// The compiled binary. `bun src/cli.ts -- x` does not work: Bun removes a `--` directly after
// the script path.
const CLI = join(REPO, "dist", "sandy");
const GUEST = join(REPO, "tests", "guest", "masks.sh");
const SECRET_RE = "SECRET-(ROOT|NESTED|KEY|LINKED)-[0-9]+";

/** The real msb binary. The mise shim does not work with a changed XDG_STATE_HOME. */
function msbPath(): string {
  if (process.env.SANDY_MSB) return process.env.SANDY_MSB;
  const which = Bun.spawnSync(["mise", "which", "msb"]);
  if (which.exitCode !== 0) throw new Error("set SANDY_MSB to the msb binary");
  return which.stdout.toString().trim();
}

let base: string;
let env: Record<string, string | undefined>;
const MSB = msbPath();

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sandy-it-")));
  await mkdir(join(base, "config", "sandy"), { recursive: true });
  await writeFile(
    join(base, "config", "sandy", "config.jsonc"),
    JSON.stringify({ plans: { hostDir: join(base, "plans") } }),
  );
  env = {
    ...process.env,
    SANDY_MSB: MSB,
    XDG_CONFIG_HOME: join(base, "config"),
    XDG_STATE_HOME: join(base, "state"),
    XDG_DATA_HOME: join(base, "data"),
  };
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

async function workspace(name: string, files: Record<string, string>): Promise<string> {
  const ws = join(base, name);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(ws, rel)), { recursive: true });
    await writeFile(join(ws, rel), content);
  }
  expect(Bun.spawnSync(["git", "init", "-q", ws]).exitCode).toBe(0);
  return ws;
}

function sandy(ws: string, args: string[], stdin?: string) {
  return Bun.spawn([CLI, ...args], {
    cwd: ws,
    env,
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
}

const msbList = () => Bun.spawnSync([MSB, "ls"]).stdout.toString();

describe("masks in a real sandbox", () => {
  test(
    "S1 and S2: the secrets are hidden, and the guest cannot remove a mask",
    async () => {
      const ws = await workspace("s1", {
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

      const dry = sandy(ws, ["--rw", "--dry-run"]);
      const dryOut = await new Response(dry.stdout).text();
      expect(await dry.exited).toBe(0);
      const masks = dryOut
        .split("\n")
        .filter((l) => l.startsWith("#   "))
        .map((l) => l.slice(4).split("  ")[0]);
      expect(masks).toEqual([
        ".env",
        ".ssh/",
        "apps/api/.env.local",
        "env/production",
        "notes.txt",
      ]);

      const script = await readFile(GUEST, "utf8");
      const run = sandy(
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
        script,
      );
      const [out, err, code] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
        run.exited,
      ]);
      if (process.env.VERBOSE) console.log(`${err}${out}`);
      const problems = out.split("\n").filter((l) => /^(FAIL|LEAK)/.test(l));
      expect(problems).toEqual([]);
      expect(out).toContain("masks: pass");
      expect(err).toContain("5 masks");
      expect(code).toBe(0);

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
      const ws = await workspace("t18", { ".env": "TOKEN=SECRET-ROOT-555\n", "README.md": "x\n" });
      const name = `sandy-${projectId(ws)}`;
      const run = sandy(ws, ["--", "sleep", "120"]);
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
      const stoppedAfter = performance.now() - changedAt;
      expect(code).toBe(3);
      expect(await stderr).toContain("STOP: .env changed on the host");
      expect(stoppedAfter).toBeLessThan(15_000);
      expect(msbList()).not.toContain(name);
    },
    { timeout: 180_000 },
  );
});
