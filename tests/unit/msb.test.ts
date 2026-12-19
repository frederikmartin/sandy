import { describe, expect, test } from "bun:test";
import { formatMsb, shellQuote } from "../../src/msb.ts";

describe("shellQuote", () => {
  test("keeps safe arguments", () => {
    expect(shellQuote("run")).toBe("run");
    expect(shellQuote("/a/b:/c/d:ro,nodev")).toBe("/a/b:/c/d:ro,nodev");
    expect(shellQuote("KEY=value@host")).toBe("KEY=value@host");
  });

  test("quotes other arguments", () => {
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("*.foo.com")).toBe("'*.foo.com'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

describe("formatMsb", () => {
  test("shows one shell line", () => {
    expect(formatMsb(["rm", "-f", "my box"])).toBe("msb rm -f 'my box'");
  });
});
