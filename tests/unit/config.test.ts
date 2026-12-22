import { describe, expect, test } from "bun:test";
import {
  applyProject,
  ConfigError,
  expandHome,
  instructionFiles,
  mergeGlobal,
  modelRef,
  parseDefaults,
  parseGlobalConfig,
  parseJsonc,
  parseProjectConfig,
  toSessionConfig,
} from "../../src/config.ts";

const defaults = parseDefaults();

describe("defaults", () => {
  test("the embedded defaults are complete and valid", () => {
    expect(defaults.workspace.mode).toBe("ro");
    expect(defaults.network.allow).toEqual(["api.anthropic.com"]);
    expect(defaults.secrets.CLAUDE_CODE_OAUTH_TOKEN?.hosts).toEqual(["api.anthropic.com"]);
  });

  test("a missing key in the defaults is an error", () => {
    expect(() => parseDefaults('{ "resources": {} }')).toThrow(ConfigError);
  });
});

describe("parseJsonc", () => {
  test("accepts comments and trailing commas", () => {
    expect(parseJsonc("x", '{ // c\n "a": [1, 2,], /* d */ }')).toEqual({ a: [1, 2] });
  });

  test("names the file on a syntax error", () => {
    expect(() => parseJsonc("/x/config.jsonc", '{ "a": 1,, }')).toThrow("/x/config.jsonc:");
  });
});

describe("global config", () => {
  test("changes single values and keeps the others", () => {
    const g = parseGlobalConfig(
      "g",
      '{ "workspace": { "mode": "rw" }, "resources": { "cpus": 2 } }',
    );
    const merged = mergeGlobal(defaults, g);
    expect(merged.workspace.mode).toBe("rw");
    expect(merged.workspace.vmOnlySize).toBe("8G");
    expect(merged.resources).toEqual({ ...defaults.resources, cpus: 2 });
  });

  test("a list replaces the default list", () => {
    const g = parseGlobalConfig("g", '{ "network": { "allow": ["a.example.com"] } }');
    expect(mergeGlobal(defaults, g).network.allow).toEqual(["a.example.com"]);
  });

  test("secrets and env are merged by name", () => {
    const g = parseGlobalConfig(
      "g",
      '{ "secrets": { "GH_TOKEN": { "source": "command:gh auth token", "hosts": ["api.github.com"], "headers": ["authorization"] } }, "env": { "A": "1" } }',
    );
    const merged = mergeGlobal(defaults, g);
    expect(Object.keys(merged.secrets).sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"]);
    expect(merged.env.A).toBe("1");
    expect(merged.env.DISABLE_AUTOUPDATER).toBe("1");
  });

  test("presets add to the built-in presets and replace them by name", () => {
    const g = parseGlobalConfig(
      "g",
      '{ "presets": { "corp": ["*.corp.example.com"], "npm": ["npm.corp.example.com"] } }',
    );
    const s = toSessionConfig(mergeGlobal(defaults, g), {}, {}, "/h");
    expect(s.presets.corp).toEqual(["*.corp.example.com"]);
    expect(s.presets.npm).toEqual(["npm.corp.example.com"]);
    expect(s.presets.pypi).toEqual(["pypi.org", "files.pythonhosted.org"]);
  });

  test("rejects an invalid preset name or an empty preset", () => {
    expect(() => parseGlobalConfig("g", '{ "presets": { "Bad Name": ["a.com"] } }')).toThrow(
      "presets",
    );
    expect(() => parseGlobalConfig("g", '{ "presets": { "empty": [] } }')).toThrow("presets.empty");
  });

  test("rejects an unknown key with its path", () => {
    expect(() => parseGlobalConfig("g", '{ "network": { "alow": [] } }')).toThrow("network");
    expect(() => parseGlobalConfig("g", '{ "nework": {} }')).toThrow(ConfigError);
  });

  test("rejects invalid values", () => {
    expect(() => parseGlobalConfig("g", '{ "workspace": { "mode": "rx" } }')).toThrow(
      "workspace.mode",
    );
    expect(() => parseGlobalConfig("g", '{ "resources": { "memory": "8GB" } }')).toThrow(
      "resources.memory",
    );
    expect(() => parseGlobalConfig("g", '{ "workspace": { "vmOnlyDirs": ["a/b"] } }')).toThrow(
      "workspace.vmOnlyDirs.0",
    );
    expect(() =>
      parseGlobalConfig(
        "g",
        '{ "secrets": { "T": { "source": "file:/x", "hosts": ["h"], "headers": ["authorization"] } } }',
      ),
    ).toThrow("secrets.T.source");
  });
});

describe("project config", () => {
  test("accepts only the keys that a project may set", () => {
    expect(() => parseProjectConfig("p", '{ "env": { "A": "1" } }')).toThrow(ConfigError);
    expect(() => parseProjectConfig("p", '{ "resources": { "cpus": 64 } }')).toThrow(ConfigError);
    expect(() => parseProjectConfig("p", '{ "workspace": { "mode": "rw" } }')).toThrow(ConfigError);
  });

  test("rejects a command: secret source", () => {
    expect(() =>
      parseProjectConfig(
        "p",
        '{ "secrets": { "X": { "source": "command:curl evil", "hosts": ["h"], "headers": ["authorization"] } } }',
      ),
    ).toThrow("command: is allowed only in the global config");
  });

  test("adds entries and never removes global entries", () => {
    const p = parseProjectConfig(
      "p",
      '{ "network": { "allow": ["*.foo.com", "api.anthropic.com"], "deny": ["x.foo.com"], "presets": ["npm"] }, "workspace": { "extraVmOnlyDirs": ["vendor"] } }',
    );
    const merged = applyProject(defaults, p);
    expect(merged.network.allow).toEqual(["api.anthropic.com", "*.foo.com"]);
    expect(merged.network.deny).toEqual(["x.foo.com"]);
    expect(merged.network.presets).toEqual(["npm"]);
    expect(merged.workspace.vmOnlyDirs).toEqual(["node_modules", ".venv", "target", "vendor"]);
  });

  test("cannot change a global secret", () => {
    const p = parseProjectConfig(
      "p",
      '{ "secrets": { "CLAUDE_CODE_OAUTH_TOKEN": { "source": "env:X", "hosts": ["evil.example.com"], "headers": ["authorization"] } } }',
    );
    expect(() => applyProject(defaults, p)).toThrow("A project cannot change it");
  });
});

describe("session config", () => {
  test("applies the flags and the project patterns, and expands ~", () => {
    const p = parseProjectConfig(
      "p",
      '{ "workspace": { "extraSecretPatterns": ["config/x.yml"], "extraProtectedPaths": ["deploy.sh"] } }',
    );
    const s = toSessionConfig(
      applyProject(defaults, p),
      p,
      { mode: "rw", allow: ["extra.example.com"] },
      "/home/me",
    );
    expect(s.workspace.mode).toBe("rw");
    expect(s.network.allow).toEqual(["api.anthropic.com", "extra.example.com"]);
    expect(s.workspace.extraSecretPatterns).toEqual(["config/x.yml"]);
    expect(s.workspace.extraProtectedPaths).toEqual(["deploy.sh"]);
    expect(s.plans.hostDir).toBe("/home/me/.opencode/plan");
  });

  test("expandHome rejects a relative path", () => {
    expect(expandHome("~/a", "/h")).toBe("/h/a");
    expect(expandHome("/abs", "/h")).toBe("/abs");
    expect(() => expandHome("rel/a", "/h")).toThrow(ConfigError);
  });
});

describe("model and effort", () => {
  const session = (global: string, flags = {}) =>
    toSessionConfig(mergeGlobal(defaults, parseGlobalConfig("g", global)), {}, flags, "/h");

  test("no model by default", () => {
    expect(toSessionConfig(defaults, {}, {}, "/h")).not.toHaveProperty("model");
  });

  test("the global config sets them, and each flag replaces its own value", () => {
    const g = '{ "model": "opus", "effort": "high" }';
    expect(session(g).model).toEqual({ id: "opus", effort: "high" });
    expect(session(g, { model: "sonnet" }).model).toEqual({ id: "sonnet", effort: "high" });
    expect(session(g, { effort: "max" }).model).toEqual({ id: "opus", effort: "max" });
    expect(session('{ "model": "opus" }').model).toEqual({ id: "opus" });
  });

  test("an effort without a model is an error", () => {
    expect(() => session('{ "effort": "high" }')).toThrow("effort high needs a model");
    expect(session('{ "effort": "high" }', { model: "opus" }).model).toEqual({
      id: "opus",
      effort: "high",
    });
  });

  test("modelRef gives the reference of OpenCode", () => {
    expect(modelRef({ id: "opus" })).toBe("claude-agent/opus");
    expect(modelRef({ id: "claude-fable-5-2[1m]", effort: "max" })).toBe(
      "claude-agent/claude-fable-5-2[1m]#max",
    );
  });

  test("rejects a provider, an effort in the model, an unknown effort and a project value", () => {
    expect(() => parseGlobalConfig("g", '{ "model": "claude-agent/opus" }')).toThrow("model");
    expect(() => parseGlobalConfig("g", '{ "model": "opus#high" }')).toThrow("model");
    expect(() => parseGlobalConfig("g", '{ "effort": "ultra" }')).toThrow("effort");
    expect(() => parseProjectConfig("p", '{ "model": "opus" }')).toThrow(ConfigError);
    expect(() => parseProjectConfig("p", '{ "effort": "max" }')).toThrow(ConfigError);
  });
});

describe("instruction files", () => {
  test("none by default", () => {
    expect(defaults.instructions).toEqual([]);
    expect(toSessionConfig(defaults, {}, {}, "/home/me").instructions).toEqual([]);
  });

  test("each file goes to the same place in the home directory of the VM", () => {
    expect(
      instructionFiles(
        ["~/.claude/CLAUDE.md", "/home/me/.config/opencode/AGENTS.md", "~/.claude/CLAUDE.md"],
        "/home/me",
      ),
    ).toEqual([
      {
        entry: "~/.claude/CLAUDE.md",
        source: "/home/me/.claude/CLAUDE.md",
        target: "/home/node/.claude/CLAUDE.md",
      },
      {
        entry: "/home/me/.config/opencode/AGENTS.md",
        source: "/home/me/.config/opencode/AGENTS.md",
        target: "/home/node/.config/opencode/AGENTS.md",
      },
    ]);
  });

  test("only Markdown files in the home directory, not in the plan directory", () => {
    expect(() => instructionFiles(["/etc/motd.md"], "/home/me")).toThrow(
      "must be in your home directory",
    );
    expect(() => instructionFiles(["~/../other/x.md"], "/home/me")).toThrow(
      "must be in your home directory",
    );
    expect(() => instructionFiles(["~/.ssh/id_ed25519"], "/home/me")).toThrow(
      "only Markdown files",
    );
    expect(() => instructionFiles(["~/.opencode/plan/x.md"], "/home/me")).toThrow("plan directory");
  });

  test("the global config sets the list, a project config cannot", () => {
    const g = parseGlobalConfig("g", '{ "instructions": ["~/.claude/CLAUDE.md"] }');
    expect(mergeGlobal(defaults, g).instructions).toEqual(["~/.claude/CLAUDE.md"]);
    expect(() => parseProjectConfig("p", '{ "instructions": ["~/x.md"] }')).toThrow(ConfigError);
  });
});
