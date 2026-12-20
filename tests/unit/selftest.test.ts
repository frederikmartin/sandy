import { describe, expect, test } from "bun:test";
import { collect, type Status, summary } from "../../src/selftest.ts";

const ALL = Array.from({ length: 18 }, (_, i) => `T${i + 1}`);
const allOk = () => new Map<string, Status>(ALL.map((id) => [id, "ok"]));

describe("collect", () => {
  test("one FAIL or LEAK line fails the test ID, also after ok lines", () => {
    const results = new Map<string, Status>();
    collect(
      [
        "== escape checks, ro mode, user node",
        "ok    T1 read .env",
        "LEAK  T1 grep -r over the workspace: TOKEN=x",
        "ok    T1 read notes.txt",
        "ok    T4 a host that no rule allows (HTTP 000)",
        "FAIL  T7 the host (HTTP 200)",
        "escape: FAIL (ro)",
      ].join("\n"),
      results,
    );
    expect(Object.fromEntries(results)).toEqual({ T1: "FAIL", T4: "ok", T7: "FAIL" });
  });

  test("a later session cannot change a FAIL back to ok", () => {
    const results = new Map<string, Status>([["T2", "FAIL"]]);
    collect("ok    T2 umount .env\n", results);
    expect(results.get("T2")).toBe("FAIL");
  });
});

describe("summary", () => {
  test("all checks ok and no errors: exit code 0", () => {
    const r = summary(allOk(), []);
    expect(r.code).toBe(0);
    expect(r.text).toContain("ok    T18  a host-side change");
    expect(r.text).toContain("sandy test: all checks pass");
  });

  test("a check that did not run is a failure", () => {
    const results = allOk();
    results.delete("T13");
    const r = summary(results, []);
    expect(r.code).toBe(1);
    expect(r.text).toContain("FAIL  T13  the protected paths are read-only in rw mode (not run)");
    expect(r.text).toContain("sandy test: FAIL: T13");
  });

  test("an error outside the checks is a failure", () => {
    const r = summary(allOk(), ["the rw session did not run the checks (exit code 1)"]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("sandy test: error: the rw session did not run the checks");
    expect(r.text).toContain("sandy test: FAIL\n");
  });
});
