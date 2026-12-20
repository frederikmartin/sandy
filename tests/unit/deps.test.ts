import { describe, expect, test } from "bun:test";
import { diffPackages, isDependencyFile, packageScripts, parsePackages } from "../../src/deps.ts";

const parse = (name: string, content: string) =>
  Object.fromEntries(parsePackages(name, content) ?? []);

describe("parsePackages", () => {
  test("package.json: all dependency keys", () => {
    const content = JSON.stringify({
      dependencies: { a: "^1.0.0" },
      devDependencies: { "@s/b": "2.0.0" },
      optionalDependencies: { c: "*" },
      scripts: { build: "tsc" },
    });
    expect(parse("package.json", content)).toEqual({ a: "^1.0.0", "@s/b": "2.0.0", c: "*" });
  });

  test("bun.lock", () => {
    const content = `{
      "lockfileVersion": 1,
      "workspaces": { "": { "name": "x" } },
      "packages": {
        "is-number": ["is-number@7.0.0", "", {}, "sha512-x"],
        "@s/b": ["@s/b@2.0.0", "", {}, "sha512-y"],
      },
    }`;
    expect(parse("bun.lock", content)).toEqual({ "is-number": "7.0.0", "@s/b": "2.0.0" });
  });

  test("package-lock.json", () => {
    const content = JSON.stringify({
      packages: {
        "": { name: "x" },
        "node_modules/is-number": { version: "7.0.0" },
        "node_modules/a/node_modules/b": { version: "1.0.0" },
      },
    });
    expect(parse("package-lock.json", content)).toEqual({
      "is-number": "7.0.0",
      "a/node_modules/b": "1.0.0",
    });
  });

  test("pnpm-lock.yaml", () => {
    const content = [
      "lockfileVersion: '9.0'",
      "packages:",
      "  is-number@7.0.0:",
      "    resolution: {integrity: sha512-x}",
      "  '@s/b@2.0.0':",
      "    resolution: {integrity: sha512-y}",
      "",
    ].join("\n");
    expect(parse("pnpm-lock.yaml", content)).toEqual({ "is-number": "7.0.0", "@s/b": "2.0.0" });
  });

  test("yarn.lock v1 and Berry", () => {
    const v1 = [
      "# yarn lockfile v1",
      "",
      "is-number@^7.0.0:",
      '  version "7.0.0"',
      '  resolved "https://registry.yarnpkg.com/x"',
      "",
      '"@s/b@^2.0.0", "@s/b@^2.0.1":',
      '  version "2.0.1"',
      "",
    ].join("\n");
    expect(parse("yarn.lock", v1)).toEqual({ "is-number": "7.0.0", "@s/b": "2.0.1" });
    const berry = [
      "__metadata:",
      "  version: 6",
      "",
      '"is-number@npm:^7.0.0":',
      "  version: 7.0.0",
      "",
    ].join("\n");
    expect(parse("yarn.lock", berry)).toEqual({ "is-number": "7.0.0" });
  });

  test("requirements*.txt", () => {
    const content =
      "requests==2.31.0\n# comment\n-r other.txt\nFlask>=3\nuvicorn[standard] ~= 0.30\n";
    expect(parse("requirements-dev.txt", content)).toEqual({
      requests: "==2.31.0",
      flask: ">=3",
      uvicorn: "~= 0.30",
    });
  });

  test("pyproject.toml: PEP 621 and Poetry", () => {
    const content = [
      "[project]",
      'dependencies = ["requests>=2.31", "Rich[jupyter]==13.0"]',
      "[project.optional-dependencies]",
      'dev = ["pytest"]',
      "[tool.poetry.dependencies]",
      'httpx = "^0.27"',
      "",
    ].join("\n");
    expect(parse("pyproject.toml", content)).toEqual({
      requests: ">=2.31",
      rich: "==13.0",
      pytest: "",
      httpx: "^0.27",
    });
  });

  test("Cargo.lock, uv.lock and poetry.lock", () => {
    const content =
      'version = 3\n\n[[package]]\nname = "serde"\nversion = "1.0.200"\n\n[[package]]\nname = "tokio"\nversion = "1.37.0"\n';
    for (const name of ["Cargo.lock", "uv.lock", "poetry.lock"]) {
      expect(parse(name, content)).toEqual({ serde: "1.0.200", tokio: "1.37.0" });
    }
  });

  test("Cargo.toml", () => {
    const content =
      '[dependencies]\nserde = "1.0"\ntokio = { version = "1", features = ["full"] }\n[dev-dependencies]\nx = { path = "../x" }\n';
    expect(parse("Cargo.toml", content)).toEqual({
      serde: "1.0",
      tokio: "1",
      x: '{"path":"../x"}',
    });
  });

  test("go.mod and go.sum", () => {
    const mod =
      "module x\n\ngo 1.22\n\nrequire github.com/a/b v1.2.3\n\nrequire (\n\tgolang.org/x/text v0.14.0 // indirect\n)\n";
    expect(parse("go.mod", mod)).toEqual({
      "github.com/a/b": "v1.2.3",
      "golang.org/x/text": "v0.14.0",
    });
    const sum = "github.com/a/b v1.2.3 h1:abc=\ngithub.com/a/b v1.2.3/go.mod h1:def=\n";
    expect(parse("go.sum", sum)).toEqual({ "github.com/a/b": "v1.2.3" });
  });

  test("Gemfile.lock", () => {
    const content =
      "GEM\n  remote: https://rubygems.org/\n  specs:\n    rack (3.0.8)\n      something (>= 1)\n    rake (13.2.1)\n";
    expect(parse("Gemfile.lock", content)).toEqual({ rack: "3.0.8", rake: "13.2.1" });
  });

  test("an unknown file or invalid content gives undefined", () => {
    expect(parsePackages("README.md", "x")).toBeUndefined();
    expect(parsePackages("package.json", "{ not json")).toBeUndefined();
  });
});

describe("helpers", () => {
  test("isDependencyFile", () => {
    for (const n of [
      "package.json",
      "bun.lock",
      "requirements.txt",
      "requirements-dev.txt",
      "go.sum",
    ]) {
      expect(isDependencyFile(n), n).toBe(true);
    }
    for (const n of ["README.md", "requirements.md", "Makefile"])
      expect(isDependencyFile(n), n).toBe(false);
  });

  test("diffPackages finds added, removed and changed packages", () => {
    const before = new Map([
      ["a", "1"],
      ["b", "1"],
    ]);
    const after = new Map([
      ["a", "2"],
      ["c", "1"],
    ]);
    expect(diffPackages(before, after)).toEqual([
      { name: "a", kind: "changed", before: "1", after: "2" },
      { name: "b", kind: "removed", before: "1" },
      { name: "c", kind: "added", after: "1" },
    ]);
  });

  test("packageScripts", () => {
    expect(
      Object.fromEntries(packageScripts('{ "scripts": { "postinstall": "node x.js" } }')),
    ).toEqual({
      postinstall: "node x.js",
    });
    expect(packageScripts("not json").size).toBe(0);
  });
});
