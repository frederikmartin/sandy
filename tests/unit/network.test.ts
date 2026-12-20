import { describe, expect, test } from "bun:test";
import { builtinPresets } from "../../src/config.ts";
import {
  NetworkPatternError,
  networkArgs,
  networkPolicy,
  parsePattern,
} from "../../src/network.ts";

const presets = builtinPresets();
const policy = (allow: string[], deny: string[] = [], p: string[] = []) =>
  networkPolicy({ allow, deny, presets: p }, presets);

describe("parsePattern", () => {
  test("reads the pattern forms", () => {
    expect(parsePattern("Foo.COM")).toEqual({
      source: "Foo.COM",
      scheme: "https",
      host: "foo.com",
      wildcard: false,
    });
    expect(parsePattern("*.foo.com")).toMatchObject({ host: "foo.com", wildcard: true });
    expect(parsePattern("foo.com:8443")).toMatchObject({
      host: "foo.com",
      port: 8443,
      scheme: "https",
    });
    expect(parsePattern("http://foo.com")).toMatchObject({ host: "foo.com", scheme: "http" });
    expect(parsePattern("http://foo.com:8080/")).toMatchObject({ scheme: "http", port: 8080 });
    expect(parsePattern("https://foo.com")).toMatchObject({ scheme: "https", host: "foo.com" });
    expect(parsePattern("foo.com.")).toMatchObject({ host: "foo.com" });
  });

  test("rejects broad wildcards, IP addresses and other forms", () => {
    const bad = {
      "*": "every host",
      "*.com": "two labels",
      localhost: "full host name",
      "foo.*.com": "only as *.",
      "1.1.1.1": "IP addresses",
      "10.0.0.0/8": "IP ranges",
      "[2001:db8::1]": "IP addresses",
      "fe80::1": "IP addresses",
      "foo.com/path": "path",
      "ftp://foo.com": "http:// or https://",
      "foo.com:0": "1 to 65535",
      "foo.com:70000": "1 to 65535",
      "-foo.com": "not a valid host name",
      "foo..com": "not a valid host name",
      "foo.123": "not a valid host name",
    };
    for (const [pattern, reason] of Object.entries(bad)) {
      expect(() => parsePattern(pattern), pattern).toThrow(reason);
    }
  });
});

describe("networkPolicy", () => {
  test("makes the msb rules from the pattern table", () => {
    expect(policy(["foo.com", "*.bar.com", "baz.com:8443", "http://qux.com"]).rules).toEqual([
      "allow@foo.com:tcp:443",
      "allow@*.bar.com:tcp:443",
      "allow@baz.com:tcp:8443",
      "allow@qux.com:tcp:80",
    ]);
  });

  test("deny rules come first. A deny without a port blocks the whole host", () => {
    expect(policy(["*.foo.com"], ["x.foo.com", "y.foo.com:8443"]).rules).toEqual([
      "deny@x.foo.com",
      "deny@y.foo.com:tcp:8443",
      "allow@*.foo.com:tcp:443",
    ]);
  });

  test("there is never an allow@dns rule", () => {
    const p = policy(["foo.com"], [], ["npm", "github"]);
    expect(p.rules.some((r) => r.includes("dns"))).toBe(false);
  });

  test("expands presets before the allow patterns", () => {
    const p = policy(["foo.com"], [], ["npm"]);
    expect(p.rules).toEqual([
      "allow@registry.npmjs.org:tcp:443",
      "allow@registry.yarnpkg.com:tcp:443",
      "allow@foo.com:tcp:443",
    ]);
    expect(p.allowed).toEqual(["registry.npmjs.org", "registry.yarnpkg.com", "foo.com"]);
  });

  test("an unknown preset is an error with the known names", () => {
    expect(() => policy([], [], ["nope"])).toThrow(NetworkPatternError);
    expect(() => policy([], [], ["nope"])).toThrow(
      "Known presets: crates, github, go, maven, npm, pypi, rubygems",
    );
  });

  test("a preset from the global config replaces a built-in one", () => {
    const p = networkPolicy(
      { allow: [], deny: [], presets: ["npm", "corp"] },
      { ...presets, npm: ["npm.corp.example.com"], corp: ["*.corp.example.com"] },
    );
    expect(p.rules).toEqual([
      "allow@npm.corp.example.com:tcp:443",
      "allow@*.corp.example.com:tcp:443",
    ]);
  });

  test("an invalid pattern in a preset is an error", () => {
    expect(() => networkPolicy({ allow: [], deny: [], presets: ["x"] }, { x: ["*"] })).toThrow(
      NetworkPatternError,
    );
  });

  test("removes duplicates", () => {
    expect(policy(["a.com", "A.com", "https://a.com"]).rules).toEqual(["allow@a.com:tcp:443"]);
  });
});

describe("TLS ports", () => {
  test("only 443 by default", () => {
    const p = policy(["foo.com", "http://bar.com"]);
    expect(p.tlsPorts).toEqual([443]);
    expect(networkArgs(p)).toEqual([
      "--net-default",
      "deny",
      "--net-rule",
      "allow@foo.com:tcp:443,allow@bar.com:tcp:80",
      "--tls-intercept",
    ]);
  });

  test("a non-standard HTTPS port is intercepted together with 443", () => {
    const p = policy(["foo.com:8443"]);
    expect(p.tlsPorts).toEqual([443, 8443]);
    expect(networkArgs(p).slice(-5)).toEqual([
      "--tls-intercept",
      "--tls-intercept-port",
      "443",
      "--tls-intercept-port",
      "8443",
    ]);
  });

  test("a port cannot be used for HTTP and HTTPS", () => {
    expect(() => policy(["foo.com:8080", "http://bar.com:8080"])).toThrow("HTTP and for HTTPS");
    expect(() => policy(["http://foo.com:443"])).toThrow("HTTP and for HTTPS");
  });

  test("no allow pattern means no --net-rule", () => {
    expect(networkArgs(policy([]))).toEqual(["--net-default", "deny", "--tls-intercept"]);
  });
});

describe("built-in presets", () => {
  test("all patterns are valid", () => {
    for (const [name, patterns] of Object.entries(presets)) {
      for (const p of patterns) expect(() => parsePattern(p), `${name}: ${p}`).not.toThrow();
    }
  });
});
