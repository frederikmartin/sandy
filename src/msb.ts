// Run the microsandbox CLI (`msb`).

export interface MsbOptions {
  /**
   * Text for the standard input of msb. Without it, msb gets the standard input of sandy, or
   * nothing if the output is captured: a helper call must not read the input of the session.
   */
  input?: string;
  /** Capture stdout and stderr. Without it, msb writes to the terminal. */
  capture?: boolean;
  /** Environment of the msb process. Default: the environment of sandy. */
  env?: Record<string, string | undefined>;
}

export interface MsbResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class MsbError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly result: MsbResult,
  ) {
    const detail = result.stderr.trim().split("\n").slice(-3).join("\n");
    super(
      `msb ${args[0] ?? ""} failed with exit code ${result.code}${detail ? `:\n${detail}` : ""}`,
    );
    this.name = "MsbError";
  }
}

/** The msb command. SANDY_MSB can point to another binary, for example in tests. */
export function msbCommand(env: Record<string, string | undefined> = process.env): string {
  return env.SANDY_MSB ?? "msb";
}

/** Run msb and return the result. The exit code is not checked. */
export async function msbRun(
  args: readonly string[],
  options: MsbOptions = {},
): Promise<MsbResult> {
  const capture = options.capture ?? false;
  const proc = Bun.spawn([msbCommand(options.env), ...args], {
    stdin: options.input !== undefined ? new Blob([options.input]) : capture ? "ignore" : "inherit",
    stdout: capture ? "pipe" : "inherit",
    stderr: capture ? "pipe" : "inherit",
    env: options.env ?? process.env,
  });
  const read = async (stream: unknown): Promise<string> =>
    stream instanceof ReadableStream ? await new Response(stream).text() : "";
  const [stdout, stderr, code] = await Promise.all([
    read(proc.stdout),
    read(proc.stderr),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** Run msb and throw an MsbError if the exit code is not 0. */
export async function msb(args: readonly string[], options: MsbOptions = {}): Promise<MsbResult> {
  const result = await msbRun(args, options);
  if (result.code !== 0) throw new MsbError(args, result);
  return result;
}

const SAFE = /^[A-Za-z0-9_/.:=@,+%-]+$/;

/** Quote one argument for a POSIX shell. */
export function shellQuote(arg: string): string {
  if (arg !== "" && SAFE.test(arg)) return arg;
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** Show an msb command as one shell line, for --dry-run and for errors. */
export function formatMsb(args: readonly string[]): string {
  return [msbCommand(), ...args].map(shellQuote).join(" ");
}
