import { describe, expect, test } from "bun:test";
import {
  type BaseFiles,
  buildSteps,
  EMBEDDED_BASE,
  parseKeyValues,
  parseVersions,
  snapshotRef,
} from "../../src/base.ts";

const IMAGE = `node:26.15.1-trixie-slim@sha256:${"a".repeat(64)}`;
const VERSIONS = `# comment
BASE_IMAGE=${IMAGE}

OPENCODE_VERSION=2.6.4
CLAUDE_CODE_VERSION=2.1.353
BUN_VERSION=1.5.0
`;
const FILES: BaseFiles = { versions: VERSIONS, prepare: "p", verify: "v", claudeKey: "k" };

describe("parseKeyValues", () => {
  test("ignores comments and empty lines", () => {
    expect([...parseKeyValues("# x\n\nA=1\n  B=two  \n")]).toEqual([
      ["A", "1"],
      ["B", "two"],
    ]);
  });

  test("rejects a line without KEY=VALUE", () => {
    expect(() => parseKeyValues("A = 1")).toThrow("line 1");
  });

  test("rejects a repeated key", () => {
    expect(() => parseKeyValues("A=1\nA=2")).toThrow("A is repeated");
  });
});

describe("parseVersions", () => {
  test("parses the embedded versions.conf", () => {
    const v = parseVersions(EMBEDDED_BASE.versions);
    expect(v.baseImage).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(v.opencode).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("parses a valid file", () => {
    expect(parseVersions(VERSIONS)).toEqual({
      baseImage: IMAGE,
      opencode: "2.6.4",
      claudeCode: "2.1.353",
      bun: "1.5.0",
    });
  });

  test("rejects an image without a digest", () => {
    expect(() => parseVersions(VERSIONS.replace(IMAGE, "node:26.15.1-trixie-slim"))).toThrow(
      "BASE_IMAGE must be",
    );
  });

  test("rejects a version that is not exact", () => {
    expect(() => parseVersions(VERSIONS.replace("2.6.4", "^2.6.4"))).toThrow(
      "OPENCODE_VERSION must be an exact version",
    );
  });

  test("rejects a missing key", () => {
    expect(() => parseVersions(VERSIONS.replace(/^BUN_VERSION=.*$/m, ""))).toThrow(
      "BUN_VERSION is missing",
    );
  });

  test("rejects an unknown key", () => {
    expect(() => parseVersions(`${VERSIONS}PNPM_VERSION=1.0.0\n`)).toThrow("unknown key");
  });
});

describe("snapshotRef", () => {
  test("contains the versions and a hash", () => {
    expect(snapshotRef(FILES).group).toMatch(/^sandy-base-oc2\.6\.4-cc2\.1\.353-[a-f0-9]{8}$/);
    expect(snapshotRef(FILES).checkpoint).toBe("base");
  });

  test("is the same for the same files", () => {
    expect(snapshotRef({ ...FILES })).toEqual(snapshotRef(FILES));
  });

  test("changes when a script changes", () => {
    const changed = snapshotRef({ ...FILES, prepare: "p2" });
    expect(changed.group).not.toBe(snapshotRef(FILES).group);
    expect(snapshotRef({ ...FILES, verify: "v2" }).group).not.toBe(snapshotRef(FILES).group);
    expect(snapshotRef({ ...FILES, claudeKey: "k2" }).group).not.toBe(snapshotRef(FILES).group);
  });
});

describe("buildSteps", () => {
  const ref = snapshotRef(FILES);
  const steps = buildSteps(FILES, ref, "/state/build/claude-code.asc");
  const [prepare, create, verifySnap, removeBuild, worker, verify, removeWorker] = steps;

  test("has the steps in order", () => {
    expect(steps.map((s) => s.args.slice(0, 2).join(" "))).toEqual([
      "run --name",
      "snap create",
      "snap verify",
      "rm -f",
      "create --from-snapshot",
      "exec sandy-build-check",
      "rm -f",
    ]);
    expect(removeBuild?.args).toEqual(["rm", "-f", "sandy-build"]);
    expect(removeWorker?.args).toEqual(["rm", "-f", "sandy-build-check"]);
  });

  test("prepare gets the versions, the key and the pinned image", () => {
    const args = prepare?.args ?? [];
    expect(args).toContain("OPENCODE_VERSION=2.6.4");
    expect(args).toContain("/state/build/claude-code.asc:/etc/apt/keyrings/claude-code.asc");
    expect(args.slice(args.indexOf("--") - 1)).toEqual([IMAGE, "--", "sh", "-s"]);
    expect(prepare?.input).toEqual({ name: "base/prepare.sh", text: "p" });
  });

  test("the snapshot is created with integrity hashes and verified", () => {
    expect(create?.args).toEqual([
      "snap",
      "create",
      ref.group,
      "--name",
      "base",
      "--sandbox",
      "sandy-build",
      "--integrity",
    ]);
    expect(verifySnap?.args).toEqual(["snap", "verify", ref.group, "--checkpoint", "base"]);
  });

  test("the worker runs as node, restricted, without network", () => {
    const args = worker?.args ?? [];
    expect(args).toContain("--no-net");
    expect(args.join(" ")).toContain("--user node --security restricted");
    expect(worker?.timed).toBe(true);
    expect(verify?.args).toContain("CLAUDE_CODE_VERSION=2.1.353");
    expect(verify?.input?.name).toBe("base/verify.sh");
  });
});
