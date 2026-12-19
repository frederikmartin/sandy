import { describe, expect, test } from "bun:test";
import { sandyPaths } from "../../src/paths.ts";

describe("sandyPaths", () => {
  test("uses the default directories", () => {
    expect(sandyPaths({}, "/home/me")).toEqual({
      config: "/home/me/.config/sandy",
      state: "/home/me/.local/state/sandy",
      share: "/home/me/.local/share/sandy",
    });
  });

  test("uses absolute XDG directories", () => {
    const env = {
      XDG_CONFIG_HOME: "/x/config",
      XDG_STATE_HOME: "/x/state",
      XDG_DATA_HOME: "/x/data",
    };
    expect(sandyPaths(env, "/home/me")).toEqual({
      config: "/x/config/sandy",
      state: "/x/state/sandy",
      share: "/x/data/sandy",
    });
  });

  test("ignores relative XDG directories", () => {
    expect(sandyPaths({ XDG_STATE_HOME: "rel/state" }, "/home/me").state).toBe(
      "/home/me/.local/state/sandy",
    );
  });
});
