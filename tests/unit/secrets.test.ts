import { describe, expect, test } from "bun:test";
import {
  checkValue,
  exportLine,
  msbEnvironment,
  normalizeToken,
  readSource,
  resolveSecrets,
  SecretError,
  secretFlag,
  storeKeychain,
} from "../../src/secrets.ts";
import { fakeKeychain } from "./fake-keychain.ts";

const TOKEN = `sk-ant-oat01-${"a1B2_c3-".repeat(12)}AA`;
const spec = { source: "env:X", hosts: ["api.anthropic.com"], headers: ["authorization"] };

describe("readSource", () => {
  test("env: reads a variable, an empty one has no value", async () => {
    const ctx = fakeKeychain("darwin", { A: "v1", EMPTY: "" });
    expect(await readSource("env:A", ctx)).toBe("v1");
    expect(await readSource("env:EMPTY", ctx)).toBeUndefined();
    expect(await readSource("env:MISSING", ctx)).toBeUndefined();
  });

  test("keychain: on macOS uses security, a missing item has no value", async () => {
    const ctx = fakeKeychain("darwin");
    ctx.items.set("sandy/T", "value");
    expect(await readSource("keychain:sandy/T", ctx)).toBe("value");
    expect(await readSource("keychain:sandy/MISSING", ctx)).toBeUndefined();
    expect(ctx.calls[0]?.argv).toEqual([
      "security",
      "find-generic-password",
      "-s",
      "sandy",
      "-a",
      "T",
      "-w",
    ]);
  });

  test("keychain: on Linux uses secret-tool", async () => {
    const ctx = fakeKeychain("linux");
    ctx.items.set("sandy/T", "value");
    expect(await readSource("keychain:sandy/T", ctx)).toBe("value");
    expect(ctx.calls[0]?.argv).toEqual([
      "secret-tool",
      "lookup",
      "service",
      "sandy",
      "account",
      "T",
    ]);
    await expect(readSource("keychain:sandy/T", fakeKeychain("win32"))).rejects.toThrow(
      "only on macOS and Linux",
    );
  });

  test("command: runs a shell command and does not show its output on an error", async () => {
    const ctx = fakeKeychain();
    expect(await readSource("command:printf 'tok\\n'", ctx)).toBe("tok");
    // The output (partial-secret) differs from the command text (partial%s).
    const error = await readSource("command:printf 'partial%s' -secret; exit 3", ctx).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(SecretError);
    expect(String(error)).toContain("exit code 3");
    expect(String(error)).not.toContain("partial-secret");
  });
});

describe("checkValue", () => {
  test("accepts one line of visible characters only", () => {
    expect(checkValue("A", "abc-123_/+=")).toBe("abc-123_/+=");
    for (const bad of ["a b", "a\nb", "a\r", "", "ä"])
      expect(() => checkValue("A", bad)).toThrow(SecretError);
  });
});

describe("secretFlag", () => {
  test("one header, several headers, several hosts", () => {
    expect(secretFlag("T", spec)).toBe("T:headers=authorization@api.anthropic.com");
    expect(
      secretFlag("T", {
        ...spec,
        hosts: ["a.com", "*.b.com"],
        headers: ["authorization", "x-api-key"],
      }),
    ).toBe("T:headers=[authorization,x-api-key]@a.com,*.b.com");
  });

  test("rejects a host with a scheme, a port or a path", () => {
    for (const host of ["https://a.com", "a.com:8443", "a.com/x", "*"]) {
      expect(() => secretFlag("T", { ...spec, hosts: [host] }), host).toThrow();
    }
  });
});

describe("resolveSecrets", () => {
  test("reads the values and makes the flags", async () => {
    const ctx = fakeKeychain("darwin", { X: "value-1" });
    const r = await resolveSecrets({ T: spec }, ["api.anthropic.com"], ctx);
    expect(r.values).toEqual({ T: "value-1" });
    expect(r.args).toEqual([
      "--secret",
      "T:headers=authorization@api.anthropic.com",
      "--secret-violation-action",
      "block-and-log",
    ]);
    expect(r.warnings).toEqual([]);
  });

  test("a secret without a value is left out with a warning", async () => {
    const r = await resolveSecrets(
      { CLAUDE_CODE_OAUTH_TOKEN: { ...spec, source: "keychain:sandy/CLAUDE_CODE_OAUTH_TOKEN" } },
      ["api.anthropic.com"],
      fakeKeychain(),
    );
    expect(r.args).toEqual([]);
    expect(r.warnings.join("\n")).toContain("sandy token set claude");
  });

  test("warns if the network does not allow a secret host", async () => {
    const ctx = fakeKeychain("darwin", { X: "v" });
    const r = await resolveSecrets(
      { T: { ...spec, hosts: ["api.github.com"] } },
      ["*.anthropic.com"],
      ctx,
    );
    expect(r.warnings.join("\n")).toContain("the network does not allow api.github.com");
    const covered = await resolveSecrets(
      { T: { ...spec, hosts: ["api.github.com"] } },
      ["*.github.com"],
      ctx,
    );
    expect(covered.warnings).toEqual([]);
  });

  test("rejects a value with a line break", async () => {
    const ctx = fakeKeychain("darwin", { X: "a\nb" });
    await expect(resolveSecrets({ T: spec }, [], ctx)).rejects.toThrow(SecretError);
  });
});

describe("msbEnvironment", () => {
  test("removes the secret names from the base environment and adds the values", () => {
    expect(
      msbEnvironment({ PATH: "/bin", T: "from-shell", U: "x" }, ["T", "V"], { V: "resolved" }),
    ).toEqual({
      PATH: "/bin",
      U: "x",
      V: "resolved",
    });
  });
});

describe("normalizeToken", () => {
  test("removes whitespace, also a line break in the middle", () => {
    expect(
      normalizeToken("CLAUDE_CODE_OAUTH_TOKEN", `  ${TOKEN.slice(0, 50)}\n${TOKEN.slice(50)}\n`),
    ).toBe(TOKEN);
  });

  test("rejects a cut-off or wrong Claude token", () => {
    expect(() => normalizeToken("CLAUDE_CODE_OAUTH_TOKEN", TOKEN.slice(0, 91))).toThrow(
      "91 characters",
    );
    expect(() => normalizeToken("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-api03-abc")).toThrow(
      SecretError,
    );
    expect(() => normalizeToken("CLAUDE_CODE_OAUTH_TOKEN", " \n ")).toThrow("no token");
  });

  test("other secrets need only one line of visible characters", () => {
    expect(normalizeToken("GH_TOKEN", "ghp_x\n")).toBe("ghp_x");
  });
});

describe("storeKeychain", () => {
  test("macOS: the value goes to security -i on stdin, not into the arguments", async () => {
    const ctx = fakeKeychain("darwin");
    await storeKeychain("keychain:sandy/T", "secret-1", ctx);
    expect(ctx.items.get("sandy/T")).toBe("secret-1");
    expect(ctx.calls[0]?.argv).toEqual(["security", "-i"]);
    expect(ctx.calls[0]?.argv.join(" ")).not.toContain("secret-1");
    await expect(storeKeychain("keychain:sandy/T", 'a"b', ctx)).rejects.toThrow(SecretError);
  });

  test("Linux: secret-tool reads the value from stdin", async () => {
    const ctx = fakeKeychain("linux");
    await storeKeychain("keychain:sandy/T", "secret-2", ctx);
    expect(ctx.items.get("sandy/T")).toBe("secret-2");
    expect(ctx.calls[0]?.argv.join(" ")).not.toContain("secret-2");
  });
});

describe("exportLine", () => {
  test("reads the value from the source in the shell, without the value", () => {
    expect(exportLine("T", "keychain:sandy/T", "darwin")).toBe(
      'T="$(security find-generic-password -s sandy -a T -w)"; export T',
    );
    expect(exportLine("T", "keychain:sandy/T", "linux")).toBe(
      'T="$(secret-tool lookup service sandy account T)"; export T',
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template
    expect(exportLine("T", "env:OTHER", "darwin")).toBe('T="${OTHER:-}"; export T');
    expect(exportLine("T", "command:gh auth token", "darwin")).toBe(
      "T=\"$(sh -c 'gh auth token')\"; export T",
    );
  });
});
