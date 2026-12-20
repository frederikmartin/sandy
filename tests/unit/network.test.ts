import { describe, expect, test } from "bun:test";
import { NetworkPatternError, networkRules, parseHost } from "../../src/network.ts";

describe("parseHost", () => {
  test("accepts exact host names", () => {
    expect(parseHost("api.anthropic.com")).toBe("api.anthropic.com");
    expect(parseHost("Registry.NPMJS.org")).toBe("registry.npmjs.org");
  });

  test("rejects other forms", () => {
    for (const p of [
      "*",
      "*.com",
      "localhost",
      "1.1.1.1",
      "10.0.0.0/8",
      "a..b",
      "-a.com",
      "a.com/x",
    ]) {
      expect(() => parseHost(p)).toThrow(NetworkPatternError);
    }
  });
});

describe("networkRules", () => {
  test("deny rules come first, and there is no allow@dns", () => {
    expect(networkRules({ allow: ["a.com", "b.com"], deny: ["c.com"], presets: [] })).toEqual([
      "deny@c.com:tcp:443",
      "allow@a.com:tcp:443",
      "allow@b.com:tcp:443",
    ]);
  });

  test("removes duplicates", () => {
    expect(networkRules({ allow: ["a.com", "A.com"], deny: [], presets: [] })).toEqual([
      "allow@a.com:tcp:443",
    ]);
  });

  test("presets are not supported yet", () => {
    expect(() => networkRules({ allow: [], deny: [], presets: ["npm"] })).toThrow("presets");
  });
});
