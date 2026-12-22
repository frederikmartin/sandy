// Config of sandy: embedded defaults, the global config (trusted) and the project config
// (.sandy.jsonc, untrusted). The project config can make the rules stricter. Settings that make
// the rules less strict need an approval by hash (see approvals.ts).
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import defaultsText from "../defaults/config.jsonc" with { type: "text" };
import presetsText from "../defaults/presets.jsonc" with { type: "text" };

export const GLOBAL_CONFIG_FILE = "config.jsonc";
export const PROJECT_CONFIG_FILE = ".sandy.jsonc";

const text = z.string().min(1);
/** A size for msb, such as 512M or 8G. */
const size = z.string().regex(/^[1-9][0-9]*[MG]$/, "expected a size such as 512M or 8G");
/** A duration for msb, such as 30m or 12h. */
const duration = z.string().regex(/^[1-9][0-9]*[smh]$/, "expected a duration such as 30m or 12h");
/** A folder name, not a path. */
const folderName = z
  .string()
  .regex(/^[^/\0]+$/, "expected a folder name without /")
  .refine((v) => v !== "." && v !== "..", "expected a folder name");
const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "expected an environment variable name");
const secretName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "expected a name such as GITHUB_TOKEN");
const headerName = z.string().regex(/^[a-z0-9-]+$/, "expected a lower-case header name");

const KEYCHAIN_SOURCE = /^keychain:[^/\s]+\/\S+$/;
const ENV_SOURCE = /^env:[A-Za-z_][A-Za-z0-9_]*$/;
const COMMAND_SOURCE = /^command:\S.*$/;

const secretSpec = (sources: RegExp[], hint: string) =>
  z.strictObject({
    source: z.string().refine((v) => sources.some((re) => re.test(v)), hint),
    hosts: z.array(text).min(1),
    headers: z.array(headerName).min(1),
  });

/** Global secrets can read a value from the Keychain, the environment or a command. */
const GlobalSecret = secretSpec(
  [KEYCHAIN_SOURCE, ENV_SOURCE, COMMAND_SOURCE],
  "expected keychain:<service>/<account>, env:<NAME> or command:<command>",
);
/** A project config must not run commands on the host, so it has no command: source. */
const ProjectSecret = secretSpec(
  [KEYCHAIN_SOURCE, ENV_SOURCE],
  "expected keychain:<service>/<account> or env:<NAME> (command: is allowed only in the global config)",
);

const Resources = z.strictObject({
  cpus: z.int().min(1).max(64),
  memory: size,
  rootDisk: size,
  maxDuration: duration,
});
const Workspace = z.strictObject({
  mode: z.enum(["ro", "rw"]),
  /** File with secret patterns (gitignore syntax). Without it: the built-in patterns. */
  secretPatterns: text.optional(),
  /** File with protected paths (gitignore syntax). Without it: the built-in paths. */
  protectedPaths: text.optional(),
  skipScan: z.array(folderName),
  vmOnlyDirs: z.array(folderName),
  vmOnlySize: size,
});
const Network = z.strictObject({
  allow: z.array(text),
  deny: z.array(text),
  presets: z.array(text),
});
/** Named sets of network patterns. */
const PresetsSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9-]*$/, "expected a preset name such as npm"),
  z.array(text).min(1),
);
export type Presets = z.infer<typeof PresetsSchema>;

const Base = z.strictObject({ snapshot: text.optional(), checkpoint: text.optional() });
const Plans = z.strictObject({ hostDir: text });

/** Instruction files of the host (Markdown) that the VM gets read-only. */
const Instructions = z.array(text);

/** The effort levels of Claude Code. OpenCode offers them as variants of a model. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/** A model of the claude-agent provider, such as opus or claude-fable-5-2[1m]. */
const ModelId = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._[\]-]*$/,
    "expected a claude-agent model such as opus, without the provider and without the effort",
  );
const Effort = z.enum(EFFORTS);
export type Effort = z.infer<typeof Effort>;

/** The complete config. The embedded defaults must match it. */
const FullConfig = z.strictObject({
  base: Base.optional(),
  resources: Resources,
  workspace: Workspace,
  network: Network,
  /** Presets from the global config. They add to the built-in presets or replace them by name. */
  presets: PresetsSchema.optional(),
  secrets: z.record(secretName, GlobalSecret),
  env: z.record(envName, z.string()),
  plans: Plans,
  instructions: Instructions,
  /** The default model. Without it, OpenCode selects the model. */
  model: ModelId.optional(),
  /** The default effort. It needs a model. */
  effort: Effort.optional(),
});

/** The global config: the same structure, every key optional. */
const GlobalConfig = z.strictObject({
  base: Base.optional(),
  resources: Resources.partial().optional(),
  workspace: Workspace.partial().optional(),
  network: Network.partial().optional(),
  presets: PresetsSchema.optional(),
  secrets: z.record(secretName, GlobalSecret).optional(),
  env: z.record(envName, z.string()).optional(),
  plans: Plans.partial().optional(),
  instructions: Instructions.optional(),
  model: ModelId.optional(),
  effort: Effort.optional(),
});

/** The built-in presets (defaults/presets.jsonc). */
export function builtinPresets(content: string = presetsText): Presets {
  return validate(
    PresetsSchema,
    "defaults/presets.jsonc",
    parseJsonc("defaults/presets.jsonc", content),
  );
}

/** The project config: only the keys that a project may set. */
const ProjectConfig = z.strictObject({
  network: z
    .strictObject({ allow: z.array(text), deny: z.array(text), presets: z.array(text) })
    .partial()
    .optional(),
  workspace: z
    .strictObject({
      extraSecretPatterns: z.array(text),
      extraProtectedPaths: z.array(text),
      extraVmOnlyDirs: z.array(folderName),
    })
    .partial()
    .optional(),
  secrets: z.record(secretName, ProjectSecret).optional(),
});

export type Mode = "ro" | "rw";
export type SecretSpec = z.infer<typeof GlobalSecret>;
export type FullConfigData = z.infer<typeof FullConfig>;
export type GlobalConfigData = z.infer<typeof GlobalConfig>;
export type ProjectConfigData = z.infer<typeof ProjectConfig>;

/** The config for one session, after the merge of all levels. */
export interface SessionConfig {
  base: { snapshot?: string; checkpoint?: string };
  resources: z.infer<typeof Resources>;
  workspace: {
    mode: Mode;
    secretPatterns?: string;
    protectedPaths?: string;
    skipScan: string[];
    vmOnlyDirs: string[];
    vmOnlySize: string;
    extraSecretPatterns: string[];
    extraProtectedPaths: string[];
  };
  network: { allow: string[]; deny: string[]; presets: string[] };
  /** All preset definitions: built-in, then the global config */
  presets: Presets;
  secrets: Record<string, SecretSpec>;
  env: Record<string, string>;
  plans: { hostDir: string };
  /** Host instruction files and their read-only place in the home directory of the VM */
  instructions: InstructionFile[];
  /** The default model and its effort. Without it, OpenCode selects the model. */
  model?: ModelChoice;
}

export interface ModelChoice {
  id: string;
  effort?: Effort;
}

/** The model reference of OpenCode, such as claude-agent/opus#high. */
export const modelRef = (model: ModelChoice): string =>
  `claude-agent/${model.id}${model.effort ? `#${model.effort}` : ""}`;

/** The home directory of the sandbox user in the VM */
export const GUEST_HOME = "/home/node";

export interface InstructionFile {
  /** The entry in the config, for messages */
  entry: string;
  /** The host path (after ~ expansion) */
  source: string;
  /** The same path, relative to the home directory, in the VM */
  target: string;
}

/**
 * Map the instruction files of the host to the same place in the home directory of the VM, so
 * that OpenCode and Claude Code find them as on the host (for example ~/.claude/CLAUDE.md).
 * Only Markdown files in the home directory are allowed: the list must not expose other files.
 */
export function instructionFiles(entries: readonly string[], home: string): InstructionFile[] {
  const result: InstructionFile[] = [];
  for (const entry of entries) {
    const fail = (reason: string): never => {
      throw new ConfigError(`instructions: ${entry}: ${reason}`);
    };
    const source = expandHome(entry, home);
    const rel = relative(home, source);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
      fail("the file must be in your home directory");
    if (!rel.endsWith(".md")) fail("only Markdown files (.md) are allowed");
    if (rel === ".opencode/plan" || rel.startsWith(".opencode/plan/")) {
      fail("the plan directory has its own mount");
    }
    const target = `${GUEST_HOME}/${rel.split(sep).join("/")}`;
    if (result.some((f) => f.target === target)) continue;
    result.push({ entry, source, target });
  }
  return result;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

function formatIssues(source: string, error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(top level)";
    return `  ${path}: ${issue.message}`;
  });
  return `${source}: invalid config\n${lines.join("\n")}`;
}

/** Parse JSONC text (comments and trailing commas allowed). */
export function parseJsonc(source: string, content: string): unknown {
  try {
    return Bun.JSONC.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`${source}: ${message}`);
  }
}

function validate<T>(schema: z.ZodType<T>, source: string, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new ConfigError(formatIssues(source, result.error));
  return result.data;
}

export function parseDefaults(content: string = defaultsText): FullConfigData {
  return validate(
    FullConfig,
    "defaults/config.jsonc",
    parseJsonc("defaults/config.jsonc", content),
  );
}

export function parseGlobalConfig(source: string, content: string): GlobalConfigData {
  return validate(GlobalConfig, source, parseJsonc(source, content));
}

export function parseProjectConfig(source: string, content: string): ProjectConfigData {
  return validate(ProjectConfig, source, parseJsonc(source, content));
}

/** Read a file, or return undefined if it does not exist. */
export async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Bytes of a size such as 512M or 8G (binary units, as msb uses). */
export function sizeBytes(size: string): number {
  const match = /^([1-9][0-9]*)([MG])$/.exec(size);
  if (!match?.[1] || !match[2])
    throw new ConfigError(`expected a size such as 512M or 8G, got: ${size}`);
  return Number(match[1]) * (match[2] === "G" ? 1024 ** 3 : 1024 ** 2);
}

/** Replace a leading ~ with the home directory. The result must be absolute. */
export function expandHome(path: string, home: string = homedir()): string {
  const expanded = path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
  if (!isAbsolute(expanded))
    throw new ConfigError(`expected an absolute path or ~/..., got: ${path}`);
  return expanded;
}

const unique = (values: readonly string[]): string[] => [...new Set(values)];

/** Apply the global config to the defaults. Values replace values. Lists replace lists. */
export function mergeGlobal(defaults: FullConfigData, global: GlobalConfigData): FullConfigData {
  return {
    base: { ...defaults.base, ...global.base },
    resources: { ...defaults.resources, ...stripUndefined(global.resources) },
    workspace: { ...defaults.workspace, ...stripUndefined(global.workspace) },
    network: { ...defaults.network, ...stripUndefined(global.network) },
    presets: { ...defaults.presets, ...global.presets },
    secrets: { ...defaults.secrets, ...global.secrets },
    env: { ...defaults.env, ...global.env },
    plans: { ...defaults.plans, ...stripUndefined(global.plans) },
    instructions: global.instructions ?? defaults.instructions,
    model: global.model ?? defaults.model,
    effort: global.effort ?? defaults.effort,
  };
}

/** Optional fields without the value undefined. */
type Defined<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

/** Remove the fields with the value undefined, so that a spread does not hide a default. */
function stripUndefined<T extends object>(value: T | undefined): Defined<T> {
  if (!value) return {};
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Defined<T>;
}

/**
 * Add the project config to the merged global config. The project can only add entries.
 * It cannot remove or replace a global entry.
 */
export function applyProject(config: FullConfigData, project: ProjectConfigData): FullConfigData {
  for (const name of Object.keys(project.secrets ?? {})) {
    if (name in config.secrets) {
      throw new ConfigError(
        `${PROJECT_CONFIG_FILE}: secrets.${name}: the global config already defines this secret. A project cannot change it.`,
      );
    }
  }
  return {
    ...config,
    workspace: {
      ...config.workspace,
      vmOnlyDirs: unique([
        ...config.workspace.vmOnlyDirs,
        ...(project.workspace?.extraVmOnlyDirs ?? []),
      ]),
    },
    network: {
      allow: unique([...config.network.allow, ...(project.network?.allow ?? [])]),
      deny: unique([...config.network.deny, ...(project.network?.deny ?? [])]),
      presets: unique([...config.network.presets, ...(project.network?.presets ?? [])]),
    },
    secrets: { ...config.secrets, ...project.secrets },
  };
}

export interface SessionFlags {
  mode?: Mode;
  /** --allow: patterns for this session only */
  allow?: readonly string[];
  /** --model and --effort: each one replaces its value from the global config */
  model?: string;
  effort?: Effort;
}

function parseFlag<T>(schema: z.ZodType<T>, flag: string, value: string): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ConfigError(`${flag} ${value}: ${result.error.issues[0]?.message ?? "wrong value"}`);
  return result.data;
}

/** Check the value of --model. */
export const parseModelFlag = (value: string): string => parseFlag(ModelId, "--model", value);

/** Check the value of --effort. */
export const parseEffortFlag = (value: string): Effort => parseFlag(Effort, "--effort", value);

/** The model and the effort of the session. The effort is a variant of a model, so it needs one. */
function modelChoice(id: string | undefined, effort: Effort | undefined): ModelChoice | undefined {
  if (id === undefined) {
    if (effort === undefined) return undefined;
    throw new ConfigError(
      `effort ${effort} needs a model. Set "model" in the global config, or use --model.`,
    );
  }
  return { id, ...(effort ? { effort } : {}) };
}

/** Build the session config: expand paths, add the project patterns and the flags. */
export function toSessionConfig(
  config: FullConfigData,
  project: ProjectConfigData,
  flags: SessionFlags,
  home: string = homedir(),
): SessionConfig {
  const ws = config.workspace;
  const model = modelChoice(flags.model ?? config.model, flags.effort ?? config.effort);
  return {
    base: stripUndefined(config.base),
    resources: { ...config.resources },
    workspace: {
      mode: flags.mode ?? ws.mode,
      ...(ws.secretPatterns ? { secretPatterns: expandHome(ws.secretPatterns, home) } : {}),
      ...(ws.protectedPaths ? { protectedPaths: expandHome(ws.protectedPaths, home) } : {}),
      skipScan: [...ws.skipScan],
      vmOnlyDirs: [...ws.vmOnlyDirs],
      vmOnlySize: ws.vmOnlySize,
      extraSecretPatterns: unique(project.workspace?.extraSecretPatterns ?? []),
      extraProtectedPaths: unique(project.workspace?.extraProtectedPaths ?? []),
    },
    network: {
      allow: unique([...config.network.allow, ...(flags.allow ?? [])]),
      deny: [...config.network.deny],
      presets: [...config.network.presets],
    },
    presets: { ...builtinPresets(), ...config.presets },
    secrets: structuredClone(config.secrets),
    env: { ...config.env },
    plans: { hostDir: expandHome(config.plans.hostDir, home) },
    instructions: instructionFiles(config.instructions, home),
    ...(model ? { model } : {}),
  };
}
