// A fake Keychain for tests: a runner that answers the security and secret-tool commands.
import type { Runner, RunResult, SecretContext } from "../../src/secrets.ts";

export interface FakeKeychain extends SecretContext {
  items: Map<string, string>;
  calls: { argv: string[]; input?: string }[];
}

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

export function fakeKeychain(
  platform: NodeJS.Platform = "darwin",
  env: Record<string, string | undefined> = {},
): FakeKeychain {
  const items = new Map<string, string>();
  const calls: FakeKeychain["calls"] = [];
  const run: Runner = async (argv, input) => {
    calls.push({ argv, ...(input === undefined ? {} : { input }) });
    const [cmd, ...args] = argv;
    if (cmd === "security" && args[0] === "find-generic-password") {
      const value = items.get(`${args[2]}/${args[4]}`);
      return value === undefined ? { code: 44, stdout: "", stderr: "not found" } : ok(`${value}\n`);
    }
    if (cmd === "security" && args[0] === "-i") {
      const m = /^add-generic-password -U -s (\S+) -a (\S+) -w "(.*)"\n$/.exec(input ?? "");
      if (!m) return { code: 1, stdout: "", stderr: "bad command" };
      items.set(`${m[1]}/${m[2]}`, m[3] ?? "");
      return ok();
    }
    if (cmd === "secret-tool" && args[0] === "lookup") {
      const value = items.get(`${args[2]}/${args[4]}`);
      return value === undefined ? { code: 1, stdout: "", stderr: "" } : ok(value);
    }
    if (cmd === "secret-tool" && args[0] === "store") {
      items.set(`${args[3]}/${args[5]}`, input ?? "");
      return ok();
    }
    if (cmd === "sh" && args[0] === "-c") {
      const proc = Bun.spawnSync(["sh", "-c", args[1] ?? ""]);
      return {
        code: proc.exitCode ?? 1,
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
      };
    }
    return { code: 127, stdout: "", stderr: `unknown command ${cmd}` };
  };
  return { items, calls, run, env, platform };
}
