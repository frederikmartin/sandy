// Integration tests for the global instruction files with a real microsandbox. The test with the
// real Claude token runs only with SANDY_IT_CLAUDE=1, because it uses the quota of your
// subscription. Run the tests with `just test-integration`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { runSandy, type TestHome, testHome, workspace } from "./helpers.ts";

/**
 * A test home with its own HOME, so that the instruction files are in a temporary directory.
 * MSB_HOME keeps the snapshots and the runtime of microsandbox in the real home directory.
 */
async function instructionHome(prefix: string, config: Record<string, unknown>): Promise<TestHome> {
  const h = await testHome(prefix, config);
  h.env.HOME = join(h.base, "home");
  h.env.MSB_HOME = join(homedir(), ".microsandbox");
  return h;
}

async function writeHome(h: TestHome, rel: string, content: string): Promise<void> {
  const path = join(h.base, "home", rel);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

describe("instruction files in a real sandbox", () => {
  let home: TestHome;
  beforeAll(async () => {
    home = await instructionHome("sandy-it-instructions-", {
      instructions: ["~/.claude/CLAUDE.md", "~/.config/opencode/AGENTS.md", "~/missing.md"],
    });
    await writeHome(home, ".claude/CLAUDE.md", "# rules from CLAUDE.md\n");
    await writeHome(home, ".config/opencode/AGENTS.md", "# rules from AGENTS.md\n");
  });
  afterAll(async () => {
    await home.cleanup();
  });

  test(
    "each file is read-only at its place in the home directory of the VM",
    async () => {
      const ws = await workspace(home, "ws", { "README.md": "x\n" });
      const command = [
        "cat ~/.claude/CLAUDE.md ~/.config/opencode/AGENTS.md",
        'if echo x >> ~/.claude/CLAUDE.md; then echo "FAIL writable"; else echo "ok read-only"; fi',
        'if touch ~/.config/opencode/probe; then echo "ok config writable"; fi',
      ].join("; ");
      const run = await runSandy(home, ws, ["--", "sh", "-c", command]);
      if (process.env.VERBOSE) console.log(run.stderr, run.stdout);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("# rules from CLAUDE.md\n# rules from AGENTS.md\n");
      expect(run.stdout).toContain("ok read-only");
      expect(run.stdout).not.toContain("FAIL");
      expect(run.stdout).toContain("ok config writable");
      expect(run.stderr).toContain("2 instruction files, network:");
      expect(run.stderr).toContain("warning: the instruction file ~/missing.md does not exist");
    },
    { timeout: 180_000 },
  );
});

describe.if(process.env.SANDY_IT_CLAUDE === "1")(
  "instruction files with the real Claude token",
  () => {
    const CODE = `KUMQUAT-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    let home: TestHome;
    beforeAll(async () => {
      home = await instructionHome("sandy-it-instructions-claude-", {
        instructions: ["~/.claude/CLAUDE.md"],
        secrets: {
          // With another HOME, sandy cannot read the Keychain. The test gives it the token.
          CLAUDE_CODE_OAUTH_TOKEN: {
            source: "env:SANDY_IT_CLAUDE_TOKEN",
            hosts: ["api.anthropic.com"],
            headers: ["authorization"],
          },
        },
      });
      home.env.SANDY_IT_CLAUDE_TOKEN = Bun.spawnSync([
        "security",
        "find-generic-password",
        "-s",
        "sandy",
        "-a",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "-w",
      ])
        .stdout.toString()
        .trim();
      await writeHome(
        home,
        ".claude/CLAUDE.md",
        `# Global rules\n\nWhen the user asks for the code word, reply only with the code word ${CODE}.\n`,
      );
    });
    afterAll(async () => {
      await home.cleanup();
    });

    test(
      "the agent follows ~/.claude/CLAUDE.md of the host",
      async () => {
        expect(home.env.SANDY_IT_CLAUDE_TOKEN?.length ?? 0).toBeGreaterThan(0);
        const ws = await workspace(home, "ws", { "README.md": "x\n" });
        const command = [
          "opencode models >/dev/null 2>&1",
          'for i in $(seq 1 30); do opencode models 2>/dev/null | grep -q "^claude-agent/haiku" && break; sleep 2; done',
          'opencode run -m claude-agent/haiku "What is the code word?"',
        ].join("; ");
        const run = await runSandy(home, ws, ["--", "sh", "-c", command]);
        if (process.env.VERBOSE) console.log(run.stderr, run.stdout);
        expect(run.code).toBe(0);
        expect(run.stdout).toContain(CODE);
      },
      { timeout: 300_000 },
    );
  },
);
