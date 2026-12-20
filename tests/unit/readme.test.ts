// The config examples in README.md must be valid. A block that starts with the comment
// "// ~/.config/sandy/config.jsonc" is a global config. All other jsonc blocks are project configs.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  applyProject,
  mergeGlobal,
  parseDefaults,
  parseGlobalConfig,
  parseProjectConfig,
} from "../../src/config.ts";

const readme = await Bun.file(join(import.meta.dir, "..", "..", "README.md")).text();
const blocks = [...readme.matchAll(/```jsonc\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
const isGlobal = (block: string) => block.startsWith("// ~/.config/sandy/config.jsonc");

describe("README examples", () => {
  test("the README has global and project examples", () => {
    expect(blocks.filter(isGlobal).length).toBeGreaterThanOrEqual(2);
    expect(blocks.filter((b) => !isGlobal(b)).length).toBeGreaterThanOrEqual(4);
  });

  test.each(blocks.map((b, i) => [i, b] as const))(
    "jsonc block %i is a valid config",
    (_, block) => {
      if (isGlobal(block)) {
        mergeGlobal(parseDefaults(), parseGlobalConfig("README.md", block));
      } else {
        applyProject(parseDefaults(), parseProjectConfig("README.md", block));
      }
    },
  );
});
