// Integration tests for the credentials with a real microsandbox (T10, T11).
// The test with the real Claude token runs only with SANDY_IT_CLAUDE=1, because it uses the
// quota of your subscription. Run the tests with `just test-integration`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO, runSandy, type TestHome, testHome, workspace } from "./helpers.ts";

const PROBE = join(REPO, "tests", "guest", "net-probe.mjs");
const VALUE = `fake-secret-${Math.random().toString(36).slice(2)}`;

/** Files under the directories that contain the text. */
function filesWith(text: string, dirs: string[]): string[] {
  const grep = Bun.spawnSync(["grep", "-r", "-l", "-F", "--", text, ...dirs]);
  return grep.stdout.toString().split("\n").filter(Boolean);
}

/** The runtime state of microsandbox. Snapshots and the image cache never see a secret. */
const msbStateDirs = () =>
  ["db", "run", "sandboxes", "tls", "volumes"].map((d) => join(homedir(), ".microsandbox", d));

let home: TestHome;
let script: string;
beforeAll(async () => {
  home = await testHome("sandy-it-secrets-", {
    network: { allow: ["api.anthropic.com", "example.com"] },
    secrets: {
      // No value: the test must not read the real token from the Keychain.
      CLAUDE_CODE_OAUTH_TOKEN: {
        source: "env:SANDY_IT_NO_TOKEN",
        hosts: ["api.anthropic.com"],
        headers: ["authorization"],
      },
      SANDY_TEST_SECRET: {
        source: "env:SANDY_TEST_SECRET_VALUE",
        hosts: ["api.anthropic.com"],
        headers: ["authorization"],
      },
    },
  });
  home.env.SANDY_TEST_SECRET_VALUE = VALUE;
  delete home.env.SANDY_IT_NO_TOKEN;
  script = await readFile(PROBE, "utf8");
});
afterAll(async () => {
  await home.cleanup();
});

describe("secrets in a real sandbox", () => {
  test(
    "T10 and T11: the guest has only the placeholder, and a wrong host gets a 403",
    async () => {
      const ws = await workspace(home, "t10", { "README.md": "x\n" });
      const probes = [
        { id: "T10", kind: "env", name: "SANDY_TEST_SECRET" },
        { id: "T11", kind: "secret", url: "https://example.com/", env: "SANDY_TEST_SECRET" },
        {
          id: "allowed",
          kind: "secret",
          url: "https://api.anthropic.com/v1/models",
          env: "SANDY_TEST_SECRET",
        },
      ];
      const run = await runSandy(
        home,
        ws,
        ["--", "env", `PROBES=${JSON.stringify(probes)}`, "node", "--input-type=module", "-"],
        script,
      );
      if (process.env.VERBOSE) console.log(run.stderr, run.stdout);
      expect(run.code).toBe(0);
      const r = JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}");
      expect(r.T10).toEqual({ value: "$MSB_SANDY_TEST_SECRET" });
      expect(r.T11).toEqual({ status: 403, code: "secret_policy_denied" });
      expect(r.allowed.status).toBe(401);
      expect(run.stderr).toContain("secret CLAUDE_CODE_OAUTH_TOKEN has no value");

      // The violation is in the saved sandbox log, without the value.
      const runs = join(home.base, "state", "sandy", "runs");
      const [runDir] = await readdir(runs);
      const log = await readFile(join(runs, runDir ?? "", "sandbox.log"), "utf8");
      expect(log).toContain("secret violation");
      expect(log).toContain("secret_env_var=SANDY_TEST_SECRET");

      // No file of sandy or of the microsandbox runtime contains the value.
      expect(filesWith(VALUE, [home.base, ...msbStateDirs()])).toEqual([]);
      expect(run.stdout + run.stderr).not.toContain(VALUE);
    },
    { timeout: 180_000 },
  );
});

describe.if(process.env.SANDY_IT_CLAUDE === "1")("the real Claude token", () => {
  let claudeHome: TestHome;
  beforeAll(async () => {
    claudeHome = await testHome("sandy-it-claude-");
  });
  afterAll(async () => {
    await claudeHome.cleanup();
  });

  test(
    "a full OpenCode session with claude-agent works with only the default allowlist",
    async () => {
      const ws = await workspace(claudeHome, "claude", { "README.md": "x\n" });
      // The background service discovers the claude-agent models first. Then run one prompt.
      const command = [
        "opencode models >/dev/null 2>&1",
        'for i in $(seq 1 30); do opencode models 2>/dev/null | grep -q "^claude-agent/haiku" && break; sleep 2; done',
        'opencode run -m claude-agent/haiku "Reply with the single word: pong"',
      ].join("; ");
      const run = await runSandy(claudeHome, ws, ["--", "sh", "-c", command]);
      if (process.env.VERBOSE) console.log(run.stderr, run.stdout);
      expect(run.code).toBe(0);
      expect(run.stdout.toLowerCase()).toContain("pong");
      expect(run.stderr).toContain("network: api.anthropic.com");

      const token = Bun.spawnSync([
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
      expect(token.length).toBeGreaterThan(0);
      expect(filesWith(token, [claudeHome.base, ...msbStateDirs()])).toEqual([]);
      expect(run.stdout + run.stderr).not.toContain(token);
    },
    { timeout: 300_000 },
  );
});
