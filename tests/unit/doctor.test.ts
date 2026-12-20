import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor } from "../../src/doctor.ts";
import { sandyPaths } from "../../src/paths.ts";
import { fakeKeychain } from "./fake-keychain.ts";

// A fake msb: it records each call and answers from files in FAKE_MSB_DIR.
const FAKE_MSB = `#!/bin/sh
echo "$*" >> "$FAKE_MSB_DIR/calls"
case "$*" in
  "--version") echo "msb 0.8.5" ;;
  "doctor") exit 0 ;;
  "snap verify "*) exit "$(cat "$FAKE_MSB_DIR/verify-exit" 2>/dev/null || echo 0)" ;;
  "snap head "*) exit 1 ;;
  "ls --format json") cat "$FAKE_MSB_DIR/ls.json" ;;
  "volume ls --format json") cat "$FAKE_MSB_DIR/volumes.json" ;;
  *) exit 0 ;;
esac
`;

let base: string;
let fake: string;
let home: string;
let ws: string;
const saved = { msb: process.env.SANDY_MSB, dir: process.env.FAKE_MSB_DIR };

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sandy-doctor-")));
  fake = join(base, "fake");
  home = join(base, "home");
  ws = join(base, "ws");
  await mkdir(fake, { recursive: true });
  await mkdir(ws, { recursive: true });
  await writeFile(join(fake, "msb"), FAKE_MSB);
  await chmod(join(fake, "msb"), 0o755);
  await writeFile(join(fake, "ls.json"), "[]");
  await writeFile(join(fake, "volumes.json"), "[]");
  process.env.SANDY_MSB = join(fake, "msb");
  process.env.FAKE_MSB_DIR = fake;
});
afterEach(async () => {
  for (const [key, value] of [
    ["SANDY_MSB", saved.msb],
    ["FAKE_MSB_DIR", saved.dir],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(base, { recursive: true, force: true });
});

async function run(clean = false) {
  let text = "";
  const keychain = fakeKeychain("darwin");
  const code = await doctor({
    paths: sandyPaths({}, home),
    cwd: ws,
    home,
    clean,
    secrets: keychain,
    out: (t) => {
      text += t;
    },
  });
  const calls = await readFile(join(fake, "calls"), "utf8").catch(() => "");
  return { code, text, calls: calls.trim().split("\n") };
}

describe("sandy doctor", () => {
  test("a good setup has no problems, a missing token is a warning", async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.text).toContain("ok    msb 0.8.5");
    expect(r.text).toContain("ok    msb doctor");
    expect(r.text).toMatch(/ok {4}base snapshot sandy-base-/);
    expect(r.text).toContain("the defaults apply");
    expect(r.text).toContain("warn  secret CLAUDE_CODE_OAUTH_TOKEN: not found");
    expect(r.text).toContain("sandy token set claude");
    expect(r.text).toContain("sandy doctor: no problems, 1 warnings");
  });

  test("shows the instruction files and warns about a missing one", async () => {
    await mkdir(join(home, ".config/sandy"), { recursive: true });
    await writeFile(
      join(home, ".config/sandy/config.jsonc"),
      JSON.stringify({ instructions: ["~/.claude/CLAUDE.md", "~/.config/opencode/AGENTS.md"] }),
    );
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude/CLAUDE.md"), "# rules\n");
    const r = await run();
    expect(r.text).toContain(
      "ok    instruction file ~/.claude/CLAUDE.md -> /home/node/.claude/CLAUDE.md (read-only)",
    );
    expect(r.text).toContain(
      "warn  the instruction file ~/.config/opencode/AGENTS.md does not exist",
    );
  });

  test("a missing snapshot is a problem", async () => {
    await writeFile(join(fake, "verify-exit"), "1");
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.text).toContain("does not exist. Run `sandy build`.");
  });

  test("a missing msb is a problem", async () => {
    process.env.SANDY_MSB = join(fake, "no-such-msb");
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.text).toContain("FAIL  msb not found");
  });

  test("finds the sandboxes and volumes of old sessions, --clean removes them", async () => {
    const live = "live-11111111";
    await mkdir(join(home, ".local/state/sandy/locks"), { recursive: true });
    await writeFile(
      join(home, ".local/state/sandy/locks", `${live}.lock`),
      JSON.stringify({ pid: process.pid, startedAt: "now", run: "r" }),
    );
    await writeFile(
      join(fake, "ls.json"),
      JSON.stringify([
        { name: "sandy-old-22222222", status: "Stopped" },
        { name: `sandy-${live}`, status: "Running" },
        { name: "sandy-build", status: "Stopped" },
        { name: "other-sandbox", status: "Running" },
      ]),
    );
    await writeFile(
      join(fake, "volumes.json"),
      JSON.stringify([
        { name: "sandy-old-22222222-1" },
        { name: `sandy-${live}-1` },
        { name: "mine" },
      ]),
    );

    const report = await run();
    expect(report.text).toContain(
      "warn  sandbox sandy-old-22222222 (Stopped): no session runs for it",
    );
    expect(report.text).toContain("warn  volume sandy-old-22222222-1: no session runs for it");
    expect(report.text).toContain(`ok    sandbox sandy-${live}: a session runs`);
    expect(report.text).toContain("warn  sandbox sandy-build (Stopped): from `sandy build`");
    expect(report.text).not.toContain("other-sandbox");
    expect(report.text).not.toContain("mine");
    expect(report.text).toContain(
      "Run `sandy doctor --clean` to remove the 2 sandboxes and volumes",
    );
    expect(report.calls.some((c) => c.startsWith("rm ") || c.startsWith("volume rm"))).toBe(false);

    await rm(join(fake, "calls"));
    const clean = await run(true);
    expect(clean.text).toContain("ok    sandbox sandy-old-22222222: removed");
    expect(clean.text).toContain("ok    volume sandy-old-22222222-1: removed");
    const removals = clean.calls.filter((c) => c.startsWith("rm ") || c.startsWith("volume rm"));
    expect(removals).toEqual(["rm -f sandy-old-22222222", "volume rm sandy-old-22222222-1"]);
  });
});
