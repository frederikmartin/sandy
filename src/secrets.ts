// Credentials. The real values stay on the host: sandy reads them at the start and puts them
// only into the environment of `msb create`. The guest gets a placeholder, and the host adds the
// real value to requests to the allowed hosts, in the allowed headers.
import type { SecretSpec } from "./config.ts";
import { shellQuote } from "./msb.ts";
import { type NetworkPattern, parsePattern } from "./network.ts";

export class SecretError extends Error {
  override name = "SecretError";
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Run a command. Tests replace it. */
export type Runner = (argv: string[], input?: string) => Promise<RunResult>;

export const defaultRunner: Runner = async (argv, input) => {
  const proc = Bun.spawn(argv, {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

export interface SecretContext {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  run: Runner;
}

export const processSecretContext = (): SecretContext => ({
  env: process.env,
  platform: process.platform,
  run: defaultRunner,
});

/** keychain:<service>/<account> */
export function parseKeychainSource(source: string): { service: string; account: string } {
  const match = /^keychain:([^/\s]+)\/(\S+)$/.exec(source);
  if (!match?.[1] || !match[2]) throw new SecretError(`not a keychain source: ${source}`);
  return { service: match[1], account: match[2] };
}

/** Read the value of a source. Returns undefined if the source has no value. */
export async function readSource(source: string, ctx: SecretContext): Promise<string | undefined> {
  if (source.startsWith("env:")) {
    const value = ctx.env[source.slice(4)];
    return value === "" ? undefined : value;
  }
  if (source.startsWith("keychain:")) {
    const { service, account } = parseKeychainSource(source);
    if (ctx.platform === "darwin") {
      const r = await ctx.run([
        "security",
        "find-generic-password",
        "-s",
        service,
        "-a",
        account,
        "-w",
      ]);
      if (r.code === 44) return undefined; // the item does not exist
      if (r.code !== 0)
        throw new SecretError(`${source}: the Keychain returned exit code ${r.code}`);
      return r.stdout.replace(/\n$/, "");
    }
    if (ctx.platform === "linux") {
      const r = await ctx.run(["secret-tool", "lookup", "service", service, "account", account]);
      if (r.code !== 0) return undefined;
      return r.stdout.replace(/\n$/, "");
    }
    throw new SecretError(`${source}: keychain sources work only on macOS and Linux`);
  }
  if (source.startsWith("command:")) {
    const r = await ctx.run(["sh", "-c", source.slice(8)]);
    if (r.code !== 0) {
      // Do not show stdout: it can contain a part of the secret.
      throw new SecretError(`${source}: the command returned exit code ${r.code}`);
    }
    const value = r.stdout.replace(/\n$/, "");
    return value === "" ? undefined : value;
  }
  throw new SecretError(`unknown secret source: ${source}`);
}

/** A shell line that exports the value of a source, for commands.sh. It holds no value. */
export function exportLine(name: string, source: string, platform: NodeJS.Platform): string {
  let expr: string;
  if (source.startsWith("env:")) expr = `"\${${source.slice(4)}:-}"`;
  else if (source.startsWith("command:")) expr = `"$(sh -c ${shellQuote(source.slice(8))})"`;
  else {
    const { service, account } = parseKeychainSource(source);
    expr =
      platform === "linux"
        ? `"$(secret-tool lookup service ${shellQuote(service)} account ${shellQuote(account)})"`
        : `"$(security find-generic-password -s ${shellQuote(service)} -a ${shellQuote(account)} -w)"`;
  }
  return `${name}=${expr}; export ${name}`;
}

/** A value goes into an HTTP header, so it must be one line of visible characters. */
export function checkValue(name: string, value: string): string {
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new SecretError(
      `the value of ${name} has spaces, line breaks or other special characters (${value.length} characters). Store it again.`,
    );
  }
  return value;
}

/** A secret host: a host name or *.host, without a scheme, port or path. */
export function parseSecretHost(host: string): NetworkPattern {
  const p = parsePattern(host);
  if (p.port !== undefined || /^[a-z]+:\/\//i.test(host.trim())) {
    throw new SecretError(`secret host "${host}": use a host name without a scheme or port`);
  }
  return p;
}

function covered(host: NetworkPattern, allowed: readonly NetworkPattern[]): boolean {
  return allowed.some((a) =>
    a.wildcard
      ? host.host === a.host || host.host.endsWith(`.${a.host}`)
      : !host.wildcard && host.host === a.host,
  );
}

export interface ResolvedSecrets {
  /** Values for the environment of msb create */
  values: Record<string, string>;
  /** msb flags: --secret ... and --secret-violation-action */
  args: string[];
  warnings: string[];
}

/** The --secret flag of one secret. The value comes from the variable with the same name. */
export function secretFlag(name: string, spec: SecretSpec): string {
  for (const h of spec.hosts) parseSecretHost(h);
  const headers = spec.headers.length === 1 ? spec.headers[0] : `[${spec.headers.join(",")}]`;
  return `${name}:headers=${headers}@${spec.hosts.map((h) => h.trim().toLowerCase()).join(",")}`;
}

/** Read all secrets. A secret without a value is left out with a warning. */
export async function resolveSecrets(
  secrets: Record<string, SecretSpec>,
  allowedPatterns: readonly string[],
  ctx: SecretContext,
): Promise<ResolvedSecrets> {
  const allowed = allowedPatterns.map(parsePattern).filter((p) => p.scheme === "https");
  const values: Record<string, string> = {};
  const flags: string[] = [];
  const warnings: string[] = [];
  for (const [name, spec] of Object.entries(secrets).sort(([a], [b]) => a.localeCompare(b))) {
    const flag = secretFlag(name, spec);
    const value = await readSource(spec.source, ctx);
    if (value === undefined) {
      const hint = name === "CLAUDE_CODE_OAUTH_TOKEN" ? " Run `sandy token set claude`." : "";
      warnings.push(
        `secret ${name} has no value (${spec.source}). The session starts without it.${hint}`,
      );
      continue;
    }
    values[name] = checkValue(name, value);
    flags.push("--secret", flag);
    for (const host of spec.hosts) {
      if (!covered(parseSecretHost(host), allowed)) {
        warnings.push(
          `secret ${name}: the network does not allow ${host}, so the secret cannot reach it`,
        );
      }
    }
  }
  const args = flags.length > 0 ? [...flags, "--secret-violation-action", "block-and-log"] : [];
  return { values, args, warnings };
}

/**
 * The environment of msb create: the environment of sandy without the names of the secrets,
 * plus the resolved values. So a value from the shell of the user never reaches msb by mistake.
 */
export function msbEnvironment(
  base: Record<string, string | undefined>,
  secretNames: readonly string[],
  values: Record<string, string>,
): Record<string, string | undefined> {
  const env = { ...base };
  for (const name of secretNames) delete env[name];
  return { ...env, ...values };
}

/** The Claude token from `claude setup-token`. */
const CLAUDE_TOKEN = /^sk-ant-oat01-[A-Za-z0-9_-]{80,}$/;

/** Clean and check a token that the user pasted. Whitespace (also line breaks) is removed. */
export function normalizeToken(name: string, input: string): string {
  const token = input.replace(/\s+/g, "");
  if (token === "") throw new SecretError("no token in the input");
  if (name === "CLAUDE_CODE_OAUTH_TOKEN" && !CLAUDE_TOKEN.test(token)) {
    throw new SecretError(
      `this is not a token from \`claude setup-token\` (expected sk-ant-oat01- and at least 93 characters, got ${token.length} characters). A copy from the terminal can lose the end of the token at a line break.`,
    );
  }
  return checkValue(name, token);
}

/** Store a value in the Keychain (macOS) or the Secret Service (Linux), not as an argument. */
export async function storeKeychain(
  source: string,
  value: string,
  ctx: SecretContext,
): Promise<void> {
  const { service, account } = parseKeychainSource(source);
  if (ctx.platform === "darwin") {
    // security -i reads the command from stdin, so the value is not in the process arguments.
    if (/["\\]/.test(value)) throw new SecretError('the value must not contain " or \\');
    const r = await ctx.run(
      ["security", "-i"],
      `add-generic-password -U -s ${service} -a ${account} -w "${value}"\n`,
    );
    if (r.code !== 0) throw new SecretError(`the Keychain returned exit code ${r.code}`);
    return;
  }
  if (ctx.platform === "linux") {
    const r = await ctx.run(
      ["secret-tool", "store", `--label=sandy ${account}`, "service", service, "account", account],
      value,
    );
    if (r.code !== 0)
      throw new SecretError(`secret-tool returned exit code ${r.code}: ${r.stderr.trim()}`);
    return;
  }
  throw new SecretError("keychain sources work only on macOS and Linux");
}
