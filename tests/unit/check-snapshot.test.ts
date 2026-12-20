import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSnapshot } from "../../src/session.ts";

// A fake msb: FAKE_MSB_MODE selects the answers.
const FAKE_MSB = `#!/bin/sh
case "$FAKE_MSB_MODE:$1" in
  broken:*) echo "mise ERROR No version is set for shim: msb" >&2; exit 1 ;;
  good:snap) exit 0 ;;
  *:--version) echo "msb 0.8.5" ;;
  missing:snap) exit 1 ;;
  corrupt:snap) [ "$2" = head ] && exit 0; echo "checksum mismatch" >&2; exit 1 ;;
esac
`;

let dir: string;
const saved = { msb: process.env.SANDY_MSB, mode: process.env.FAKE_MSB_MODE };
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "sandy-check-snapshot-")));
  await writeFile(join(dir, "msb"), FAKE_MSB);
  await chmod(join(dir, "msb"), 0o755);
  process.env.SANDY_MSB = join(dir, "msb");
});
afterAll(async () => {
  for (const [key, value] of [
    ["SANDY_MSB", saved.msb],
    ["FAKE_MSB_MODE", saved.mode],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(dir, { recursive: true, force: true });
});

const ref = { group: "sandy-base-test", checkpoint: "base" };
const check = (mode: string) => {
  process.env.FAKE_MSB_MODE = mode;
  return checkSnapshot(ref);
};

describe("checkSnapshot", () => {
  test("a good snapshot passes", async () => {
    await check("good");
  });

  test("a broken msb is not reported as a missing snapshot", async () => {
    await expect(check("broken")).rejects.toThrow(/--version` failed: mise ERROR .*Set SANDY_MSB/);
  });

  test("a missing snapshot asks for sandy build", async () => {
    await expect(check("missing")).rejects.toThrow("does not exist. Run `sandy build`.");
  });

  test("a failed integrity check asks for sandy build --force", async () => {
    await expect(check("corrupt")).rejects.toThrow(
      /integrity check .* failed\. Run `sandy build --force`/,
    );
  });
});
