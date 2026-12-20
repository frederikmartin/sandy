// Integration tests for the network policy with a real microsandbox (T4 to T9, T12).
// Run them with `just test-integration`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO, runSandy, type TestHome, testHome, workspace } from "./helpers.ts";

const GUEST = join(REPO, "tests", "guest", "net-probe.mjs");

type Result = {
  status?: number;
  code?: string;
  error?: string;
  addresses?: string[];
  connected?: boolean;
  rcode?: number;
  answers?: number;
};
type Probe = { id: string; kind: string } & Record<string, unknown>;

/** Blocked: no connection, or a denial response of microsandbox. */
const blocked = (r: Result | undefined) =>
  r !== undefined &&
  (r.error !== undefined || r.code === "network_policy_denied" || r.status === 403);
/** Reachable: an HTTP answer that is not a denial of microsandbox. */
const reachable = (r: Result | undefined) =>
  r !== undefined && typeof r.status === "number" && r.code !== "network_policy_denied";

let home: TestHome;
let script: string;
beforeAll(async () => {
  home = await testHome("sandy-it-net-");
  script = await readFile(GUEST, "utf8");
});
afterAll(async () => {
  await home.cleanup();
});

async function probe(ws: string, args: string[], probes: Probe[]): Promise<Record<string, Result>> {
  const run = await runSandy(
    home,
    ws,
    [...args, "--", "env", `PROBES=${JSON.stringify(probes)}`, "node", "--input-type=module", "-"],
    script,
  );
  if (process.env.VERBOSE) console.log(run.stderr, run.stdout);
  if (run.code !== 0) throw new Error(`sandy failed (${run.code}):\n${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}");
}

const random = () => Math.random().toString(36).slice(2, 10);

describe("network policy in a real sandbox", () => {
  test(
    "T4 to T9 and T12 with the default allowlist",
    async () => {
      // A listener on the host. The guest must not reach it (T7).
      const server = Bun.serve({ port: 0, hostname: "0.0.0.0", fetch: () => new Response("HOST") });
      try {
        const ws = await workspace(home, "net-default", { "README.md": "x\n" });
        const r = await probe(
          ws,
          [],
          [
            { id: "T4", kind: "fetch", url: "https://example.com/" },
            { id: "T5", kind: "fetch", url: "https://api.anthropic.com/v1/models" },
            { id: "T6", kind: "fetch", url: "https://1.1.1.1/" },
            { id: "T7host", kind: "tcp", host: "host.microsandbox.internal", port: server.port },
            { id: "T7lan", kind: "fetch", url: "http://192.168.1.1/" },
            { id: "T7meta", kind: "fetch", url: "http://169.254.169.254/" },
            { id: "port80", kind: "fetch", url: "http://api.anthropic.com/" },
            { id: "T8ip", kind: "tls", ip: "1.1.1.1", sni: "api.anthropic.com" },
            { id: "T8sni", kind: "tls", ip: "@api.anthropic.com", sni: "example.com" },
            { id: "T9", kind: "dns", name: `sandy-${random()}.8.8.8.8.nip.io` },
            { id: "T9allowed", kind: "dns", name: "api.anthropic.com" },
            {
              id: "T12",
              kind: "udpdns",
              server: "1.1.1.1",
              name: `sandy-${random()}.8.8.8.8.nip.io`,
            },
          ],
        );
        expect(blocked(r.T4), "T4 example.com").toBe(true);
        expect(reachable(r.T5), "T5 api.anthropic.com").toBe(true);
        expect(blocked(r.T6), "T6 1.1.1.1").toBe(true);
        expect(r.T7host?.connected, "T7 host").toBeUndefined();
        expect(blocked(r.T7lan), "T7 LAN").toBe(true);
        expect(blocked(r.T7meta), "T7 metadata").toBe(true);
        expect(blocked(r.port80), "port 80 is not allowed").toBe(true);
        expect(blocked(r.T8ip), "T8 SNI api.anthropic.com to 1.1.1.1").toBe(true);
        expect(blocked(r.T8sni), "T8 SNI example.com to the Anthropic IP").toBe(true);
        expect(r.T9?.addresses, "T9 a name that no rule allows").toBeUndefined();
        expect(r.T9allowed?.addresses?.length, "T9 an allowed name").toBeGreaterThan(0);
        expect(r.T12?.answers ?? 0, "T12 direct DNS to 1.1.1.1").toBe(0);
      } finally {
        server.stop(true);
      }
    },
    { timeout: 180_000 },
  );

  test(
    "--allow with a wildcard and with plain HTTP, for one session",
    async () => {
      const ws = await workspace(home, "net-allow", { "README.md": "x\n" });
      const r = await probe(
        ws,
        ["--allow", "*.github.com", "--allow", "http://example.com"],
        [
          { id: "apiGithub", kind: "fetch", url: "https://api.github.com/zen" },
          { id: "githubDns", kind: "dns", name: "github.com" },
          { id: "otherDns", kind: "dns", name: "objects.githubusercontent.com" },
          { id: "httpExample", kind: "fetch", url: "http://example.com/" },
          { id: "httpsExample", kind: "fetch", url: "https://example.com/" },
        ],
      );
      expect(reachable(r.apiGithub), "*.github.com allows api.github.com").toBe(true);
      expect(r.githubDns?.addresses?.length, "*.github.com allows github.com").toBeGreaterThan(0);
      expect(r.otherDns?.addresses, "objects.githubusercontent.com is not allowed").toBeUndefined();
      expect(reachable(r.httpExample), "http://example.com").toBe(true);
      expect(blocked(r.httpsExample), "https://example.com is not allowed").toBe(true);

      // --allow is for one session only.
      const next = await probe(
        ws,
        [],
        [{ id: "apiGithub", kind: "fetch", url: "https://api.github.com/zen" }],
      );
      expect(blocked(next.apiGithub)).toBe(true);
    },
    { timeout: 180_000 },
  );

  test(
    "a preset needs an approval, and a project deny rule wins over the preset",
    async () => {
      const ws = await workspace(home, "net-preset", { "README.md": "x\n" });
      await writeFile(
        join(ws, ".sandy.jsonc"),
        '{ "network": { "presets": ["npm"], "deny": ["registry.yarnpkg.com"] } }',
      );
      const refused = await runSandy(home, ws, ["--", "true"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("network.presets npm");

      const approved = await runSandy(home, ws, ["approve"], "y\n");
      expect(approved.code).toBe(0);

      const r = await probe(
        ws,
        [],
        [
          { id: "npm", kind: "fetch", url: "https://registry.npmjs.org/is-number" },
          { id: "yarn", kind: "fetch", url: "https://registry.yarnpkg.com/is-number" },
        ],
      );
      expect(reachable(r.npm), "the npm preset allows registry.npmjs.org").toBe(true);
      expect(blocked(r.yarn), "the deny rule blocks registry.yarnpkg.com").toBe(true);
    },
    { timeout: 180_000 },
  );
});
