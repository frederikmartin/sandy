import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseDefaults, toSessionConfig } from "../../src/config.ts";
import {
  createMatcher,
  gitConfigWarning,
  loadSecretPatterns,
  MAX_MASKS,
  ScanError,
  scanSecrets,
  scanWorkspace,
} from "../../src/scan.ts";

let base: string;
let ws: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sandy-scan-")));
  ws = join(base, "ws");
  await mkdir(ws);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function files(paths: string[]): Promise<void> {
  for (const p of paths) {
    const full = join(ws, p);
    if (p.endsWith("/")) await mkdir(full, { recursive: true });
    else {
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, `content of ${p}\n`);
    }
  }
}

const config = (extra: string[] = [], secretPatterns?: string) => {
  const defaults = parseDefaults();
  const c = toSessionConfig(defaults, {}, {}, "/home/me");
  c.workspace.extraSecretPatterns = extra;
  if (secretPatterns) c.workspace.secretPatterns = secretPatterns;
  return c;
};

const masked = async (extra: string[] = []) =>
  (await scanSecrets(ws, config(extra))).masks.map((m) => (m.kind === "dir" ? `${m.rel}/` : m.rel));

describe("default patterns", () => {
  test("mask environment files, keys and credential files at any depth", async () => {
    await files([
      ".env",
      ".env.local",
      ".env.example",
      "apps/api/.env.production",
      "certs/server.pem",
      "deploy/id_ed25519",
      "credentials.json",
      "infra/prod.tfvars",
      "src/index.ts",
      "README.md",
    ]);
    expect(await masked()).toEqual([
      ".env",
      ".env.local",
      "apps/api/.env.production",
      "certs/server.pem",
      "credentials.json",
      "deploy/id_ed25519",
      "infra/prod.tfvars",
    ]);
  });

  test("mask secret directories as a whole and do not enter them", async () => {
    await files([
      ".ssh/id_rsa",
      ".ssh/known_hosts",
      "home/.aws/credentials",
      ".config/gcloud/x.json",
      ".config/other.json",
    ]);
    expect(await masked()).toEqual([".config/gcloud/", ".ssh/", "home/.aws/"]);
  });

  test("do not enter skipped folders and .git", async () => {
    await files(["node_modules/pkg/.env", "dist/.env", ".git/secrets.txt", "src/.env"]);
    expect(await masked()).toEqual(["src/.env"]);
  });
});

describe("project patterns", () => {
  test("add patterns", async () => {
    await files(["config/credentials.yml", "config/app.yml"]);
    expect(await masked(["config/credentials.yml"])).toEqual(["config/credentials.yml"]);
  });

  test("a negation removes a default pattern", async () => {
    await files([".env", ".env.local"]);
    expect(await masked(["!.env.local"])).toEqual([".env"]);
  });

  test("a configured pattern file replaces the built-in list", async () => {
    await files([".env", "my.secret"]);
    const path = join(base, "patterns");
    await writeFile(path, "*.secret\n");
    const result = await scanSecrets(ws, config([], path));
    expect(result.masks.map((m) => m.rel)).toEqual(["my.secret"]);
  });

  test("a missing pattern file is an error", async () => {
    await expect(loadSecretPatterns(config([], join(base, "missing")))).rejects.toThrow(
      "does not exist",
    );
  });
});

describe("symbolic links", () => {
  test("a link with a secret name masks its target in the workspace", async () => {
    await files(["env/production"]);
    await symlink("env/production", join(ws, ".env"));
    const result = await scanSecrets(ws, config());
    expect(result.masks.map((m) => [m.rel, m.reason])).toEqual([
      ["env/production", "target of the symbolic link .env"],
    ]);
  });

  test("a link to a secret in a skipped folder masks the target", async () => {
    await files(["node_modules/x/.env"]);
    await symlink("node_modules/x/.env", join(ws, "local-config"));
    expect(await masked()).toEqual(["node_modules/x/.env"]);
  });

  test("a link to a secret directory masks the directory", async () => {
    await files(["keys/.ssh/id_rsa"]);
    await symlink("keys/.ssh", join(ws, "ssh-link"));
    expect(await masked()).toEqual(["keys/.ssh/"]);
  });

  test("links outside the workspace, dangling links and loops are ignored", async () => {
    await mkdir(join(base, "outside"));
    await writeFile(join(base, "outside", ".env"), "x");
    await symlink(join(base, "outside", ".env"), join(ws, ".env"));
    await symlink("missing", join(ws, "secrets.dangling"));
    await symlink("loop-b", join(ws, "loop-a"));
    await symlink("loop-a", join(ws, "loop-b"));
    expect(await masked()).toEqual([]);
  });
});

describe("hard links", () => {
  test("mask every name of a secret file in the workspace", async () => {
    await files([".env"]);
    await link(join(ws, ".env"), join(ws, "notes.txt"));
    const result = await scanSecrets(ws, config());
    expect(result.masks.map((m) => [m.rel, m.reason])).toEqual([
      [".env", "pattern"],
      ["notes.txt", "hard link of .env"],
    ]);
    expect(result.warnings).toEqual([]);
  });

  test("warn if a name is not in the scanned part", async () => {
    await files([".env"]);
    await mkdir(join(ws, "node_modules"));
    await link(join(ws, ".env"), join(ws, "node_modules", "copy"));
    const result = await scanSecrets(ws, config());
    expect(result.masks.map((m) => m.rel)).toEqual([".env"]);
    expect(result.warnings.join("\n")).toContain(".env has 2 hard links, but only 1");
  });
});

describe("limits and warnings", () => {
  test("too many masks is an error", async () => {
    await files(Array.from({ length: MAX_MASKS + 1 }, (_, i) => `k/${i}.key`));
    await expect(scanWorkspace(ws, createMatcher("*.key"), [])).rejects.toThrow(ScanError);
  });

  test("a mask inside a masked directory is dropped", async () => {
    await files(["secret-dir/.env"]);
    await symlink("secret-dir/.env", join(ws, "x.key"));
    expect(
      (await scanWorkspace(ws, createMatcher("secret-dir/\n*.key"), [])).masks.map((m) => m.rel),
    ).toEqual(["secret-dir"]);
  });

  test("warn about credentials in a Git remote URL", async () => {
    await files([".git/"]);
    await writeFile(
      join(ws, ".git", "config"),
      '[remote "origin"]\n\turl = https://me:ghp_abc@github.com/me/x.git\n',
    );
    expect(await gitConfigWarning(ws)).toContain("credentials in a remote URL");
    await writeFile(
      join(ws, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/me/x.git\n',
    );
    expect(await gitConfigWarning(ws)).toBeUndefined();
  });
});
