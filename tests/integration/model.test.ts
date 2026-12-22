// Integration test for the default model and effort with a real microsandbox. It uses a fake token,
// so the prompt fails with 401 and uses no quota. OpenCode still records the model of the reply.
// Run the tests with `just test-integration`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runSandy, type TestHome, testHome, workspace } from "./helpers.ts";

/** Wait for the model discovery, send one prompt, and print the model of the reply. */
const PROMPT = [
  "opencode models >/dev/null 2>&1",
  'for i in $(seq 1 30); do opencode models 2>/dev/null | grep -q "^claude-agent/opus" && break; sleep 2; done',
  'timeout 60 opencode run "hi" >/dev/null 2>&1',
  "id=$(opencode session list --format json | jq -r '.[0].id')",
  `opencode session export "$id" | jq -r '.messages[] | select(.type == "assistant") | "reply: \\(.model.providerID)/\\(.model.id)#\\(.model.variant)"'`,
].join("\n");

describe("the default model in a real sandbox", () => {
  let home: TestHome;
  let ws: string;
  beforeAll(async () => {
    home = await testHome("sandy-it-model-", {
      model: "opus",
      effort: "high",
      secrets: {
        CLAUDE_CODE_OAUTH_TOKEN: {
          source: "env:SANDY_IT_FAKE_TOKEN",
          hosts: ["api.anthropic.com"],
          headers: ["authorization"],
        },
      },
    });
    home.env.SANDY_IT_FAKE_TOKEN = `sk-ant-oat01-${"x".repeat(95)}`;
    ws = await workspace(home, "ws", { "README.md": "x\n" });
  });
  afterAll(async () => {
    await home.cleanup();
  });

  test.each([
    ["the global config", [], "claude-agent/opus#high"],
    ["the flags", ["--model", "sonnet", "--effort", "low"], "claude-agent/sonnet#low"],
  ])(
    "a new session uses the model and the effort of %s",
    async (_, flags, expected) => {
      const run = await runSandy(home, ws, [...flags, "--", "sh", "-c", PROMPT]);
      if (process.env.VERBOSE) console.log(run.stderr, run.stdout);
      expect(run.stderr).toContain(`model ${expected}, `);
      expect(run.stdout).toContain(`reply: ${expected}\n`);
    },
    { timeout: 300_000 },
  );
});
