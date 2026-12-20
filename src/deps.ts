// Dependencies in manifests and lockfiles: read the packages and compare two versions of a file.
// A new dependency can run code on the host at the next install, so the session report shows
// each added, removed or changed package.

/** Package name -> version or version range */
export type Packages = Map<string, string>;

/** True for the names of manifests and lockfiles that sandy reads. */
export function isDependencyFile(name: string): boolean {
  return name in PARSERS || /^requirements.*\.txt$/.test(name);
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);

/** Split "name@version" at the last @ that is not the first character (scoped names). */
function splitAt(spec: string): [string, string] {
  const i = spec.lastIndexOf("@");
  return i > 0 ? [spec.slice(0, i), spec.slice(i + 1)] : [spec, ""];
}

function fromRecords(...records: unknown[]): Packages {
  const result: Packages = new Map();
  for (const r of records) for (const [k, v] of Object.entries(record(r))) result.set(k, str(v));
  return result;
}

function packageJson(content: string): Packages {
  const data = record(JSON.parse(content));
  return fromRecords(
    data.dependencies,
    data.devDependencies,
    data.optionalDependencies,
    data.peerDependencies,
  );
}

function bunLock(content: string): Packages {
  const result: Packages = new Map();
  for (const [key, value] of Object.entries(record(record(Bun.JSONC.parse(content)).packages))) {
    const spec = Array.isArray(value) ? value[0] : undefined;
    if (typeof spec === "string") result.set(key, splitAt(spec)[1]);
  }
  return result;
}

function packageLock(content: string): Packages {
  const result: Packages = new Map();
  for (const [key, value] of Object.entries(record(record(JSON.parse(content)).packages))) {
    if (key === "") continue;
    result.set(key.replace(/^node_modules\//, ""), str(record(value).version));
  }
  return result;
}

function pnpmLock(content: string): Packages {
  const result: Packages = new Map();
  for (const key of Object.keys(record(record(Bun.YAML.parse(content)).packages))) {
    const [name, version] = splitAt(key.replace(/^\//, "").replace(/\(.*$/, ""));
    result.set(name, version);
  }
  return result;
}

/** yarn.lock (v1 and Berry): a header line with the specs, then a version line. */
function yarnLock(content: string): Packages {
  const result: Packages = new Map();
  let name: string | undefined;
  for (const line of content.split("\n")) {
    if (/^\S.*:$/.test(line) && !line.startsWith("#") && !line.startsWith("__metadata")) {
      const first = line.slice(0, -1).split(",")[0]?.trim().replace(/^"|"$/g, "") ?? "";
      name = splitAt(first.replace(/@npm:/, "@"))[0];
    } else if (name) {
      const m = /^\s+version:?\s+"?([^"\s]+)"?/.exec(line);
      if (m?.[1]) {
        result.set(name, m[1]);
        name = undefined;
      }
    }
  }
  return result;
}

function requirementsTxt(content: string): Packages {
  const result: Packages = new Map();
  for (const raw of content.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (line === "" || line.startsWith("-")) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*(.*)$/.exec(line);
    if (m?.[1]) result.set(m[1].toLowerCase(), (m[3] ?? "").trim());
  }
  return result;
}

/** A PEP 508 string such as "requests>=2.31". */
function pep508(spec: string): [string, string] {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*(.*)$/.exec(spec);
  return m?.[1] ? [m[1].toLowerCase(), (m[3] ?? "").trim()] : [spec, ""];
}

function pyprojectToml(content: string): Packages {
  const data = record(Bun.TOML.parse(content));
  const project = record(data.project);
  const result: Packages = new Map();
  const addList = (list: unknown) => {
    if (Array.isArray(list))
      for (const s of list) if (typeof s === "string") result.set(...pep508(s));
  };
  addList(project.dependencies);
  for (const list of Object.values(record(project["optional-dependencies"]))) addList(list);
  for (const list of Object.values(record(data["dependency-groups"]))) addList(list);
  const poetry = record(record(data.tool).poetry);
  for (const [k, v] of fromRecords(
    poetry.dependencies,
    record(record(poetry.group).dev).dependencies,
  )) {
    result.set(k.toLowerCase(), v);
  }
  return result;
}

/** Cargo.lock, uv.lock, poetry.lock: [[package]] tables with name and version. */
function tomlPackages(content: string): Packages {
  const result: Packages = new Map();
  const packages = record(Bun.TOML.parse(content)).package;
  if (Array.isArray(packages)) {
    for (const p of packages) {
      const r = record(p);
      if (typeof r.name === "string") result.set(r.name, str(r.version));
    }
  }
  return result;
}

function cargoToml(content: string): Packages {
  const data = record(Bun.TOML.parse(content));
  const result: Packages = new Map();
  for (const section of ["dependencies", "dev-dependencies", "build-dependencies"]) {
    for (const [name, value] of Object.entries(record(data[section]))) {
      result.set(name, typeof value === "string" ? value : str(record(value).version ?? value));
    }
  }
  return result;
}

function goMod(content: string): Packages {
  const result: Packages = new Map();
  let block = false;
  for (const raw of content.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (line === "require (") block = true;
    else if (block && line === ")") block = false;
    else {
      const m = (block ? /^(\S+)\s+(\S+)/ : /^require\s+(\S+)\s+(\S+)/).exec(line);
      if (m?.[1] && m[2]) result.set(m[1], m[2]);
    }
  }
  return result;
}

function goSum(content: string): Packages {
  const result: Packages = new Map();
  for (const line of content.split("\n")) {
    const [module, version] = line.trim().split(/\s+/);
    if (module && version) result.set(module, version.replace(/\/go\.mod$/, ""));
  }
  return result;
}

function gemfileLock(content: string): Packages {
  const result: Packages = new Map();
  for (const line of content.split("\n")) {
    const m = /^ {4}([A-Za-z0-9._-]+) \(([^)]+)\)$/.exec(line);
    if (m?.[1] && m[2]) result.set(m[1], m[2]);
  }
  return result;
}

const PARSERS: Record<string, (content: string) => Packages> = {
  "package.json": packageJson,
  "bun.lock": bunLock,
  "package-lock.json": packageLock,
  "pnpm-lock.yaml": pnpmLock,
  "yarn.lock": yarnLock,
  "pyproject.toml": pyprojectToml,
  "uv.lock": tomlPackages,
  "poetry.lock": tomlPackages,
  "Cargo.toml": cargoToml,
  "Cargo.lock": tomlPackages,
  "go.mod": goMod,
  "go.sum": goSum,
  "Gemfile.lock": gemfileLock,
};

/** Read the packages of a file. Returns undefined if the content cannot be parsed. */
export function parsePackages(name: string, content: string): Packages | undefined {
  const parser =
    PARSERS[name] ?? (/^requirements.*\.txt$/.test(name) ? requirementsTxt : undefined);
  if (!parser) return undefined;
  try {
    return parser(content);
  } catch {
    return undefined;
  }
}

export interface PackageChange {
  name: string;
  kind: "added" | "removed" | "changed";
  before?: string;
  after?: string;
}

export function diffPackages(before: Packages, after: Packages): PackageChange[] {
  const changes: PackageChange[] = [];
  for (const [name, version] of after) {
    const old = before.get(name);
    if (old === undefined) changes.push({ name, kind: "added", after: version });
    else if (old !== version) changes.push({ name, kind: "changed", before: old, after: version });
  }
  for (const [name, version] of before) {
    if (!after.has(name)) changes.push({ name, kind: "removed", before: version });
  }
  return changes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The scripts of a package.json, which npm, Bun and others run on the host. */
export function packageScripts(content: string): Packages {
  try {
    return fromRecords(record(JSON.parse(content)).scripts);
  } catch {
    return new Map();
  }
}
