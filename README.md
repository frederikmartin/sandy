# sandy

sandy starts [OpenCode](https://opencode.ai) V2 in a [microsandbox](https://docs.microsandbox.dev) microVM. Each session gets a new microVM, and sandy deletes the microVM at the end of the session. OpenCode uses the `claude-agent` provider, so the agent works through Claude Code with your Claude subscription.

The microVM limits what the agent can see and do:

- The agent sees only the current project. The project is read-only by default.
- Secret files in the project (`.env`, keys, credential files) are empty in the VM.
- The network blocks all destinations except the hosts that you allow. The default allowlist has only `api.anthropic.com`.
- The VM never gets your Claude token. It gets a placeholder. On the host, microsandbox puts the real token into the requests to `api.anthropic.com`.
- Each session starts empty: no OpenCode sessions, no Claude Code state and no caches from earlier sessions.

> **Early stage:** sandy is new, and it depends on beta software. microsandbox is beta software, and OpenCode V2 with the `claude-agent` provider is new. The commands, the config and the file layout of sandy can change without a migration path. sandy is tested only on macOS on Apple silicon. Run `sandy test` after each update, and do not trust sandy more than the checks of `sandy test` show.

> **Important:** sandy limits the damage that an agent can do. It does not make the agent safe. In read-write mode, the agent can change or delete every file in the project that is not protected. Read the session report and the diff before you build, test or commit on the host. See [What sandy does not protect](#what-sandy-does-not-protect) and [Known limits](#known-limits).

## Contents

- [How sandy works](#how-sandy-works)
- [Requirements](#requirements)
- [Install](#install)
- [First run](#first-run)
- [Commands](#commands)
- [Sessions](#sessions)
- [Secret files](#secret-files)
- [Network](#network)
- [Credentials](#credentials)
- [Configuration](#configuration)
- [Updates](#updates)
- [Troubleshooting](#troubleshooting)
- [What sandy does not protect](#what-sandy-does-not-protect)
- [Known limits](#known-limits)
- [Development](#development)

## How sandy works

```text
HOST (trusted)
│  sandy
│   ├─ loads the config: defaults, global config, approved project config, flags
│   ├─ scans the project: secret files → masks (rw mode: also protected paths, dependency folders)
│   ├─ reads the credentials from the Keychain → environment of msb only
│   ├─ rw mode: backup in a separate Git directory outside the project
│   ├─ writes the run files: Sandboxfile.yaml, commands.sh, managed-config.jsonc
│   └─ runs: msb snap verify → msb create → msb exec opencode → msb rm → session report
│
│  msb (one process for each sandbox, runs as your user)
│   ├─ network: deny by default, allow rules, DNS only for allowed names,
│   │   TLS interception, placeholder → real credential
│   └─ file sharing: project, masks, read-only protected paths, plan directory
│
╞══════════════════════════════ microVM boundary ══════════════════════════════
│
│  GUEST (untrusted), from the verified snapshot sandy-base-…
│   user node, security profile "restricted"
│   /etc/opencode/opencode.jsonc   managed OpenCode config (read-only)
│   <project path>                 the project, at the same path as on the host
│     .env                         empty read-only file (mask)
│     .ssh/                        empty read-only directory (mask)
│     .git/                        read-only (rw mode)
│     node_modules/                empty disk volume, only in the VM (rw mode)
│   /home/node/.opencode/plan      plan directory of this project (writable, noexec)
│   opencode → claude-agent → Claude Code → api.anthropic.com
```

The base snapshot contains Debian 13, Node.js 26, OpenCode V2, Claude Code, Bun and common tools (`git`, `curl`, `ripgrep`, `fd`, `jq`, `zsh`, `python3`). `sandy build` makes it once, with open network and without secrets. Before each session, sandy checks the integrity of the snapshot.

## Requirements

| Item | Note |
|---|---|
| Host | macOS on Apple silicon. sandy is tested only on this host. The design also supports Linux with KVM, but nobody tested it. |
| microsandbox | Version 0.8.5 (beta). sandy runs the `msb` command, so `msb` must work in every directory. |
| Claude | A Claude subscription. Claude Code on the host, only for `claude setup-token`. |
| Git | On the host. sandy uses it for the project root, the backup in rw mode and `sandy test`. |
| Build tools | [mise](https://mise.jdx.dev), which installs the pinned Bun and just. |

## Install

1. Install microsandbox for your user with mise, then check the host:

   ```sh
   mise use -g microsandbox@0.8.5
   msb doctor
   ```

   The global entry makes `msb` work in every directory. The mise config of the sandy repository also pins microsandbox, but only for that directory.

2. In the sandy repository, install the pinned tools and the locked packages:

   ```sh
   mise install    # Bun, just, microsandbox and shellcheck in the pinned versions
   just setup      # the locked npm packages
   ```

   If mise asks you to trust the config of the repository, run `mise trust` first.

3. Install sandy:

   ```sh
   just install
   ```

   The recipe builds the committed state of the repository, copies the binary to `~/.local/share/sandy/versions/<commit>/sandy`, and points the link `~/.local/bin/sandy` to it. The binary contains the files of `base/` and `defaults/`.

   - The recipe stops if a build input (`src/`, `base/`, `defaults/`, `package.json`, `bun.lock` and some more) has uncommitted changes. The installed binary can read your Keychain, so it must come from a commit that you reviewed. `SANDY_ALLOW_DIRTY=1 just install` also installs uncommitted changes, with a `-dirty` suffix in the version name.
   - The link points outside the repository. Thus a session in the sandy repository cannot change the installed command.
   - The recipe does not replace a `~/.local/bin/sandy` that it did not make.
   - `SANDY_BIN_DIR` sets another directory for the link.

Other recipes:

| Recipe | Function |
|---|---|
| `just versions` | List the installed versions. `*` marks the active version. |
| `just use <version>` | Switch the link to another installed version, for example after a problem with a new version |
| `just uninstall` | Remove the link and all installed versions. Your config, state, snapshots and Keychain entries stay. |

`just install` keeps the 3 newest versions (about 130 MB each) and the active version. Each version contains its own build files, so it uses its own base snapshot. After `just use`, run `sandy doctor` to see if that snapshot still exists.

If you do not use mise for microsandbox, install it with the official installer (read the script before you run it), or set `SANDY_MSB` to the full path of `msb`:

```sh
curl -fsSL https://install.microsandbox.dev | sh -s -- --version 0.8.5
```

## First run

1. Build the base snapshot:

   ```sh
   sandy build
   ```

   The build downloads the pinned image and packages. The snapshot name contains the versions and a hash of the files in `base/`, for example `sandy-base-oc2.6.4-cc2.1.353-137a2570`. `sandy build --dry-run` shows the `msb` commands and runs nothing.

2. Make a token for Claude Code on the host, then store it in the Keychain:

   ```sh
   claude setup-token
   sandy token set claude
   ```

   Paste the token, then press Enter on an empty line. You can also use a pipe: `pbpaste | sandy token set claude`. sandy removes the whitespace, checks the token and stores it in the Keychain (service `sandy`, account `CLAUDE_CODE_OAUTH_TOKEN`). The token is not in a file, in a command line or in a log.

3. Check the setup:

   ```sh
   sandy doctor
   ```

4. Run the security checks. This takes some minutes and needs access to `api.anthropic.com`, `example.com` and `cloudflare.com`:

   ```sh
   sandy test
   ```

5. Start a session in a project:

   ```sh
   cd ~/dev/my-project
   sandy
   ```

## Commands

| Command | Function |
|---|---|
| `sandy` | Start OpenCode (`opencode --standalone`) in a read-only session in this project. |
| `sandy --rw` | Start a read-write session. |
| `sandy --allow PATTERN` | Allow one more network destination, for this session only. You can use it more than one time. |
| `sandy --model MODEL --effort EFFORT` | Set the default model and effort for this session only (see [Model and effort](#model-and-effort)). |
| `sandy -- COMMAND...` | Run another command in the VM, for example `sandy -- zsh` or `sandy --rw -- bun test`. |
| `sandy --dry-run` | Write the run files and print them. Start nothing. |
| `sandy build [--force] [--dry-run]` | Build the base snapshot. `--force` builds it again. |
| `sandy approve` | Show the settings in `.sandy.jsonc` that make the rules less strict, and approve them. |
| `sandy token set claude` | Store the Claude token in the Keychain. |
| `sandy token set NAME` | Store the value of another `keychain:` secret. |
| `sandy restore RUN-ID` | Undo an rw session: restore the project to the state before the session. |
| `sandy test` | Run the security checks in real sandboxes, in ro mode and in rw mode. |
| `sandy doctor [--clean]` | Check the setup. `--clean` removes the sandboxes and volumes of sessions that do not run any more. |

## Sessions

The project is the Git top level of the current directory. Outside Git, the project is the current directory. In the VM, the project is at the same absolute path as on the host, and the session starts in the current directory.

Only one session can run for a project at a time. The project ID is `<folder name>-<8 hex characters>`, and the sandbox name is `sandy-<project ID>`.

### Read-only mode (default)

- The agent can read, search and plan. It cannot change a file in the project.
- The plan directory is writable (see [Plan files](#plan-files)).
- The agent cannot install dependencies into the project. The `node_modules` folder of the host can also contain macOS binaries that do not run in the Linux VM. Thus builds and tests can fail. Use `--rw` for builds and tests.

### Read-write mode

`sandy --rw` adds these protections:

1. **Backup.** Before the start, sandy saves the state of the project in a separate Git directory on the host (`~/.local/state/sandy/backups/<project ID>.git`). The Git directory of your project does not change. If the backup fails, the session does not start. The start output shows the command to undo the session.
2. **Protected paths.** Each protected path that exists gets a read-only mount over it. These paths run code or change the behavior of tools on the host later. The default list is:

   `.git`, `.sandy.jsonc`, `opencode.json`, `opencode.jsonc`, `.opencode/`, `.claude/`, `.vscode/`, `.idea/`, `.github/workflows/`, `.gitlab-ci.yml`, `.husky/`, `.pre-commit-config.yaml`

   Because `.git` is read-only, the agent cannot stage, commit or stash. `git status`, `git diff` and `git log` work. Commit on the host after your review.
3. **Dependency folders only in the VM.** Each `node_modules`, `.venv` and `target` folder gets an empty disk volume (8G). The host folders do not change. A root manifest adds its folder before the first install: `package.json` adds `node_modules`, `pyproject.toml` and `requirements.txt` add `.venv`, and `Cargo.toml` adds `target`. The agent must install the dependencies at the start of each rw session. The network must allow the registry for this (see [Presets](#presets)). sandy deletes the volumes after the session.
4. **Session report.** After the session, sandy shows what changed (see below).
5. **Undo.** `sandy restore <run ID>` (see below).

The files that the agent writes keep their file modes on the host. For example, a new executable file is executable on the host too. The session report lists the new executable files.

### Session report

After an rw session, sandy prints a report and saves it in the run directory as `report.txt`. The report shows:

- the changes against the backup (`git diff --stat`);
- the files that run code on the host: `Makefile`, `justfile`, `setup.py`, `build.rs`, `.envrc`, `mise.toml`, `pyproject.toml`, new or changed `scripts` in `package.json`, new executable files, and protected paths that did not exist at the start (they were writable);
- the dependency changes, package by package, in `package.json`, `bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `requirements*.txt`, `pyproject.toml`, `uv.lock`, `poetry.lock`, `Cargo.toml`, `Cargo.lock`, `go.mod`, `go.sum` and `Gemfile.lock`;
- new dependency folders on the host, for example `packages/x/node_modules` in a monorepo;
- new, changed and deleted agent instruction files at any depth: `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`, `.cursorrules`, `.windsurfrules` and `copilot-instructions.md`. An agent on the host reads them later, so a prompt injection can put instructions into them. They stay writable, because you often want the agent to update them. To make them read-only in a project, add them to `extraProtectedPaths`;
- new, changed and deleted plan files;
- the command to undo the session.

sandy compares the code files and the dependency files by their hashes, not with Git. Thus the report also shows a new `.envrc` that `.gitignore` ignores.

Example:

```text
Files that run code on the host (review them before you run anything):
  ! .envrc (new)
  ! Makefile (changed)

Dependencies (a new dependency can run code on the host at the next install):
  bun.lock (new)
    + is-number 7.0.0
  package.json (changed)
    + is-number 7.0.0

Undo this session: sandy restore sandy-app-3f2a9c1e-20261220-184410
Review the diff before you build, test or commit on the host.
```

A read-only session prints a report only if plan files changed.

### Undo an rw session

```sh
sandy restore sandy-app-3f2a9c1e-20261220-184410
```

1. sandy saves the current state in the backup first, so you can also undo the restore.
2. It shows the files that it will restore and the files that it will remove.
3. It asks `[y/N]`.
4. It writes back the changed and deleted files, and it removes the files that the session added.

The restore does not change the files that `.gitignore` ignores, and it does not change the dependency folders.

### Plan files

Every session starts empty, so the plans must stay outside the VM. The OpenCode plan agent writes plans to `~/.opencode/plan` in the VM. On the host, this directory is `~/.opencode/plan/<project ID>/`.

- The directory is writable in both modes. Files in it cannot run (`noexec`).
- Each project has its own directory. The agent cannot change the plans of other projects.
- A plan is an instruction for an agent. A prompt injection can put instructions into a plan. Read a plan before you give it to an agent outside the sandbox.

### OpenCode in the VM

sandy mounts a managed OpenCode config at `/etc/opencode/opencode.jsonc` (from `base/managed-config.jsonc`). The agent cannot change it, and a project config cannot lift its policies.

- All tools run without approval prompts. The VM is the boundary.
- Only the `claude-agent` provider is available.
- The agent cannot run `git clean`, `git reset --hard`, `git checkout --` and `git stash drop`.
- The agent cannot edit OpenCode config files and `.sandy.jsonc`. The plan directory is the exception.

The OpenCode config files in the project (`opencode.json`, `.opencode/`, `AGENTS.md`) are visible, and OpenCode in the VM loads them.

### Model and effort

Set the default model and effort in the global config:

```jsonc
// ~/.config/sandy/config.jsonc
{ "model": "opus", "effort": "high" }
```

The flags `--model` and `--effort` replace these values for one session, for example `sandy --model sonnet --effort max`. Each flag replaces only its own value.

- `model` is a model of the `claude-agent` provider, without the provider name: `opus`, `sonnet`, `fable`, `haiku` or a longer name from `/models`.
- `effort` is `low`, `medium`, `high`, `xhigh` or `max`. It needs a model. Some older models do not have all levels.
- Without `model`, OpenCode selects the model.
- The values apply to the `build` agent and the `plan` agent. A subagent without its own model uses the model and the effort of its parent. Another primary agent without its own model, for example from the project, gets the model, but not the effort.
- The values are only the start values. You can select another model in the session with `/models`.
- sandy writes the values into the managed OpenCode config. Thus they win over a model in the OpenCode config of the project.
- Only the global config and the flags can set the values. A project config cannot.

> **Note:** sandy cannot check if a model exists, because the list comes from Claude Code in the VM. If the model does not exist, OpenCode shows no error and uses another model. The line below the prompt shows the active model and effort.

`sandy --dry-run` and the start line of a session show the model.

### What a session does not have

Every session starts empty. These items of the host are not in the VM:

- your OpenCode sessions on the host. You cannot resume or continue an old session, and a sandy session is gone after the exit;
- the state of Claude Code on the host (`~/.claude/`), for example the session transcripts;
- your global OpenCode config (`~/.config/opencode/`): agents, commands, skills, MCP servers and plugins;
- plans that OpenCode on the host wrote directly into `~/.opencode/plan/`. sandy mounts only the directory of the project, `~/.opencode/plan/<project ID>/`.

This is intentional. Old sessions can contain secrets that an agent read on the host, or text from a prompt injection. To give a session more context:

1. Put the rules of a project into `AGENTS.md` in the repository.
2. At the end of a session, tell the agent to write a summary to `~/.opencode/plan`. The next session reads it. To use an old plan of the host, copy it into `~/.opencode/plan/<project ID>/`. `sandy --dry-run` shows the project ID.
3. Give the VM your global instruction files (see below).

### Global instruction files

Your global instructions, for example `~/.claude/CLAUDE.md`, are not in the VM by default. List them in the global config:

```jsonc
// ~/.config/sandy/config.jsonc
{ "instructions": ["~/.claude/CLAUDE.md", "~/.config/opencode/AGENTS.md"] }
```

- Each file appears read-only at the same place in the home directory of the VM. For example, `~/.claude/CLAUDE.md` becomes `/home/node/.claude/CLAUDE.md`. OpenCode then finds the files as on the host: it reads `~/.config/opencode/AGENTS.md`, or `~/.claude/CLAUDE.md` if there is no global `AGENTS.md`.
- Only Markdown files (`.md`) in your home directory are allowed. sandy mounts only the listed files, never the directory around them.
- sandy follows a symbolic link, for example into a dotfiles repository.
- A missing file gives a warning, and the session starts without it.
- Only the global config can set this list. A project config cannot.
- The agent can read these files. Do not put secrets into them.
- If you change an instruction file on the host during a session, the VM can lose the file or keep the old text. Start a new session after a change.

`sandy doctor` and `sandy --dry-run` show the instruction files.

### Run files and exit codes

sandy writes the files of each session to `~/.local/state/sandy/runs/<run ID>/`:

| File | Content |
|---|---|
| `Sandboxfile.yaml` | The sandbox config: resources, mounts, masks, environment. It contains no secret values. |
| `commands.sh` | The `msb` commands of the session. Use them to start the same sandbox by hand. |
| `managed-config.jsonc` | The managed OpenCode config |
| `sandbox.log` | The system log of the sandbox, with the secret violations |
| `backup.json` | rw mode: the backup commit |
| `report.txt` | The session report |

| Exit code | Meaning |
|---|---|
| Exit code of the command | The command ended normally. |
| 1 | An error in sandy, for example a missing snapshot or a project config without approval |
| 2 | Wrong arguments |
| 3 | A masked or protected path changed on the host, and sandy stopped the sandbox |
| 128 + signal number | A signal stopped the session, for example 130 for Ctrl+C |

## Secret files

Before each session, sandy scans the project for secret files. In the VM, an empty read-only file covers each secret file, and an empty read-only directory covers each secret directory. The `node` user in the VM cannot remove these masks.

The default patterns (gitignore syntax, see `defaults/secret-patterns`) include:

- environment files: `.env`, `.env.*` (but not `.env.example`, `.env.sample`, `.env.template`), `.envrc`, `.dev.vars`;
- keys: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.kdbx`, `id_rsa*`, `id_ecdsa*`, `id_ed25519*`;
- credential files: `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `.docker/config.json`, `credentials.json`, `service-account*.json`, `secrets.*`;
- Terraform: `*.tfvars`, `*.tfstate`, `*.tfstate.backup`;
- directories: `.ssh/`, `.aws/`, `.gnupg/`, `.azure/`, `.config/gcloud/`, `.secrets/`.

Rules:

- **Symbolic links:** if the name of a link or its target matches, sandy masks the target. Reading through the link then shows the empty mask.
- **Hard links:** sandy also masks the other names of a secret file in the project.
- **Skipped folders:** the scan does not enter `.git` and the folders in `workspace.skipScan` (`node_modules`, `.venv`, `dist`, `build`, `target`).
- **Limit:** more than 500 masks is an error. Add large folders to `skipScan`.
- **Warning:** sandy warns if `.git/config` contains credentials in a remote URL.
- **Changes during a session:** a host-side change of a masked file can remove the mask in the VM. sandy checks the masked paths about every 250 ms. On a change, it stops the sandbox at once and exits with code 3. Do not edit secret files on the host during a session. A secret file that you create during a session is not masked.

Add patterns for a project in `.sandy.jsonc`:

```jsonc
{ "workspace": { "extraSecretPatterns": ["config/credentials.yml"] } }
```

Some patterns can match files that are not secret. For example, `secrets.*` matches `src/secrets.ts`. A `!` pattern removes such a mask. It makes the rules less strict, so it needs an approval:

```jsonc
{ "workspace": { "extraSecretPatterns": ["!src/secrets.ts"] } }
```

To use your own pattern file for all projects, set `workspace.secretPatterns` in the global config.

## Network

The network blocks all traffic by default. sandy allows only the destinations in the config, the presets and `--allow`.

- A name that no rule allows does not resolve. DNS queries for it do not leave the host.
- IP addresses, the host, private networks and cloud metadata addresses are blocked.
- microsandbox decrypts HTTPS (TLS interception) to check the host name of each request and to insert credentials. A request with a wrong host name for its IP address is blocked.
- QUIC (HTTP/3) is blocked. Clients use HTTPS over TCP.
- A blocked HTTPS request gets the HTTP status 403 with `network_policy_denied`.

### Patterns

| Pattern | Allows |
|---|---|
| `foo.com` | HTTPS to `foo.com` (port 443) |
| `*.foo.com` | HTTPS to `foo.com` and all its subdomains, at any depth |
| `foo.com:8443` | HTTPS to `foo.com` on port 8443 |
| `https://foo.com` | The same as `foo.com` |
| `http://foo.com` | Plain HTTP to `foo.com` (port 80). Use it only if you must. |
| `http://foo.com:8080` | Plain HTTP on port 8080 |

sandy rejects `*`, a wildcard with one label (`*.com`), IP addresses, CIDR ranges, paths and other schemes.

> **Note:** sandy does not know the public suffixes. It accepts `*.co.uk`, which allows every domain under `co.uk`. Do not use a wildcard on a public suffix.

A pattern in `network.deny` wins over the allow rules. A deny pattern without a port or scheme blocks all traffic to the host.

### Presets

A preset is a named set of patterns for a package ecosystem (`defaults/presets.jsonc`). No preset is on by default.

| Preset | Hosts |
|---|---|
| `npm` | `registry.npmjs.org`, `registry.yarnpkg.com` |
| `pypi` | `pypi.org`, `files.pythonhosted.org` |
| `crates` | `index.crates.io`, `static.crates.io` |
| `go` | `proxy.golang.org`, `sum.golang.org` |
| `rubygems` | `rubygems.org`, `index.rubygems.org` |
| `maven` | `repo.maven.apache.org`, `plugins.gradle.org` |
| `github` | `github.com`, `codeload.github.com`, `objects.githubusercontent.com` |

Turn on a preset for a project in `.sandy.jsonc`, then run `sandy approve`:

```jsonc
{ "network": { "presets": ["npm"] } }
```

Some packages download more files from other hosts during the install, for example browsers for Playwright. Find these hosts with `--allow` for one session, then add them to `.sandy.jsonc`. The global config can add presets or change them (`"presets": { "corp": ["*.corp.example.com"] }`).

## Credentials

A secret is a value that stays on the host. The VM gets the placeholder `$MSB_<NAME>` in the environment variable `<NAME>`. When a request to an allowed host contains the placeholder in an allowed header, microsandbox replaces it with the real value on the host. A request with the placeholder to another host is blocked (HTTP 403, `secret_policy_denied`), and the violation goes into `sandbox.log` in the run directory.

The default config has one secret: the Claude token, for the `authorization` header to `api.anthropic.com`.

Add a secret in the global config:

```jsonc
// ~/.config/sandy/config.jsonc
{
  "network": { "allow": ["api.anthropic.com", "api.github.com"] },
  "secrets": {
    "GITHUB_TOKEN": {
      "source": "command:gh auth token",
      "hosts": ["api.github.com"],
      "headers": ["authorization"]
    }
  }
}
```

Note: `network.allow` replaces the default list, so keep `api.anthropic.com` in it.

Sources:

| Source | Reads the value from |
|---|---|
| `keychain:<service>/<account>` | The macOS Keychain (`security`). On Linux: the Secret Service (`secret-tool`). Store a value with `sandy token set NAME`. |
| `env:<NAME>` | An environment variable of sandy |
| `command:<command>` | The output of a command on the host. Only the global config can use this source. |

Rules:

- sandy reads the values at the start of each session. It puts them only into the environment of `msb create`. It never writes them to a file or a log.
- If a value is missing, sandy shows a warning and starts the session without that secret.
- A project can add a secret in `.sandy.jsonc` (with `keychain:` or `env:` only). This needs an approval. A project cannot change a secret of the global config.
- The agent cannot read a secret, but it can use it. For example, it can use your Claude quota.

## Configuration

sandy merges the config in this order: built-in defaults, global config, approved project config, command-line flags.

### Global config

`~/.config/sandy/config.jsonc` (or `$XDG_CONFIG_HOME/sandy/config.jsonc`) is optional, and every key in it is optional. A value replaces the default value, and a list replaces the default list. sandy rejects unknown keys and invalid values. These are the defaults (`defaults/config.jsonc`):

```jsonc
// ~/.config/sandy/config.jsonc
{
  "base": { "snapshot": "<name of the snapshot>" },       // optional: another base snapshot
  "resources": { "cpus": 4, "memory": "8G", "rootDisk": "16G", "maxDuration": "12h" },
  "workspace": {
    "mode": "ro",                                          // "ro" or "rw"; --ro and --rw win
    "secretPatterns": "~/.config/sandy/secret-patterns",   // optional: your own pattern file
    "protectedPaths": "~/.config/sandy/protected-paths",   // optional: your own list
    "skipScan": ["node_modules", ".venv", "dist", "build", "target"],
    "vmOnlyDirs": ["node_modules", ".venv", "target"],
    "vmOnlySize": "8G"
  },
  "network": { "allow": ["api.anthropic.com"], "deny": [], "presets": [] },
  "presets": {},                                           // add presets or change them by name
  "secrets": {
    "CLAUDE_CODE_OAUTH_TOKEN": {
      "source": "keychain:sandy/CLAUDE_CODE_OAUTH_TOKEN",
      "hosts": ["api.anthropic.com"],
      "headers": ["authorization"]
    }
  },
  "env": { "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "DISABLE_AUTOUPDATER": "1" },
  "plans": { "hostDir": "~/.opencode/plan" },
  "instructions": [],                                      // your global instruction files, read-only in the VM
  "model": "opus",                                         // optional: the default model
  "effort": "high"                                         // optional: the default effort
}
```

- `resources.rootDisk` cannot be smaller than the disk of the snapshot (16G).
- `instructions`: see [Global instruction files](#global-instruction-files).
- `model` and `effort`: see [Model and effort](#model-and-effort). They have no default value.
- `resources.maxDuration`: microsandbox stops the sandbox after this time.
- `env`: environment variables in the VM. Do not put secrets here. Use `secrets`.

### Project config

`.sandy.jsonc` in the project root can only add entries:

```jsonc
{
  "network": { "presets": ["npm"], "allow": ["*.foo.com"], "deny": ["upload.foo.com"] },
  "workspace": {
    "extraSecretPatterns": ["config/credentials.yml"],
    "extraProtectedPaths": ["scripts/deploy.sh"],
    "extraVmOnlyDirs": [".gradle"]
  }
}
```

- `network.deny`, `extraSecretPatterns`, `extraProtectedPaths` and `extraVmOnlyDirs` make the rules stricter. They need no approval.
- `network.allow`, `network.presets`, `secrets` and `!` patterns make the rules less strict. They need an approval.
- A project config cannot set the mode, the resources, the model, the effort, `env` or `command:` sources.

A cloned repository must not open the network for itself. Thus a session stops if `.sandy.jsonc` has settings without an approval. Run `sandy approve`:

1. sandy shows the settings that make the rules less strict, and marks the new and the removed ones.
2. It shows the SHA-256 hash of these settings.
3. If you answer `y`, sandy stores the hash in `~/.local/state/sandy/approvals.json`.

If these settings change, you must approve them again. The order of the entries does not change the hash. In rw mode, `.sandy.jsonc` is a protected path, so the agent cannot change it.

### Host paths

| Path | Content |
|---|---|
| `~/.config/sandy/config.jsonc` | The global config |
| `~/.local/state/sandy/approvals.json` | The approved project settings (mode 0600) |
| `~/.local/state/sandy/runs/<run ID>/` | The run files of each session |
| `~/.local/state/sandy/backups/<project ID>.git` | The rw backups |
| `~/.local/state/sandy/locks/` | One lock file for each running session |
| `~/.local/share/sandy/empty` | The empty file for the masks (mode 0444) |
| `~/.local/share/sandy/versions/<commit>/sandy` | The installed versions of sandy (`just install`) |
| `~/.local/bin/sandy` | The link to the active version |
| `~/.opencode/plan/<project ID>/` | The plan files of each project |
| Keychain, service `sandy` | The credentials |

sandy uses `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_DATA_HOME` if they are set. sandy never writes generated files into the project.

## Updates

The pinned versions of the base snapshot are in `base/versions.conf`: the image digest, OpenCode, Claude Code and Bun.

1. Change the versions in `base/versions.conf`, and commit the change.
2. Install the new version of sandy: `just install`.
3. Build the new snapshot: `sandy build`. A change in `base/` gives a new snapshot name, so sandy uses the new snapshot automatically.
4. Run `sandy test`. If a check fails, go back to the earlier version with `just use <version>` (see `just versions`).
5. Remove old snapshots when you do not need the earlier versions of sandy any more. List them with `msb snap ls`, then remove each old group:

   ```sh
   msb snap rm --all sandy-base-oc2.6.4-cc2.1.353-137a2570
   ```

To update microsandbox:

1. Change the version in `mise.toml` and run `mise lock`.
2. Change the global entry: `mise use -g microsandbox@<version>`.
3. Run `sandy doctor` and `sandy test`.

Run `sandy test` after each update of microsandbox, OpenCode or Claude Code. microsandbox is beta software.

## Troubleshooting

| Message or problem | Cause and fix |
|---|---|
| `` `msb --version` failed `` | sandy cannot run `msb`. Outside the sandy repository, the mise shim of `msb` works only with a global entry: `mise use -g microsandbox@0.8.5`. As an alternative, set `SANDY_MSB` to the full path of `msb`. |
| `sandy` runs an old version | Run `just versions` and `just use <version>`, or `just install` after a commit. `just install` does not install uncommitted changes. |
| `the base snapshot … does not exist` | Run `sandy build`. |
| `the integrity check of the base snapshot … failed` | Run `sandy build --force`. |
| `another sandy session runs for this project` | Only one session can run for a project. Stop the other session first. |
| `.sandy.jsonc makes the rules less strict and is not approved` | Run `sandy approve` in the project. |
| `sandy: STOP: … changed on the host during the session` (exit code 3) | A masked or protected path changed on the host, for example through an editor or `git config`. Start the session again. |
| A host is blocked (HTTP 403 `network_policy_denied`, or the name does not resolve) | Test the host with `sandy --allow HOST`. Then add it to the config. |
| `opencode run` fails with `Model unavailable` | OpenCode finds the `claude-agent` models some seconds after the start. A short command can start before that. The interactive TUI waits for the models. |
| A tool rejects the certificate | microsandbox intercepts TLS. sandy sets `NODE_EXTRA_CA_CERTS` for Node.js and `REQUESTS_CA_BUNDLE` for Python `requests`. Other tools use the system store. Tools that pin certificates do not work. |
| Old sandboxes or volumes after a crash | Run `sandy doctor`, then `sandy doctor --clean`. |
| You want to see what sandy does | Run `sandy --dry-run`. The run directory contains `Sandboxfile.yaml` and `commands.sh`. |

## What sandy does not protect

- **The project in rw mode.** The agent can delete, damage or plant code in every file that is not protected. Review the diff before you run anything on the host.
- **Allowed destinations.** An allowed host receives what the agent sends. Keep the allowlist small.
- **The use of credentials.** The agent cannot read the Claude token, but it can use it through the host, for example to use your quota.
- **Secrets in Git objects.** Secrets in the history, in stashes or in other files under `.git/` are visible to the agent.
- **A guest kernel exploit.** The masked files are still in the shared directory below the masks. A kernel exploit in the VM can remove a mask.
- **An escape from the VM monitor.** On macOS, the VM monitor runs with your user rights. microsandbox has no extra confinement layer on macOS.

## Known limits

1. **The kernel in the VM enforces the masks.** A guest kernel exploit can remove a mask.
2. **sandy computes the masks at the start.** A secret file that you create on the host during a session is not masked. Start a new session after you add secrets.
3. **The scan skips some folders.** sandy does not look for secret files in `.git` and in the `skipScan` folders (`node_modules`, `.venv`, `dist`, `build`, `target`). A secret file in such a folder is visible in the VM. In rw mode, the VM-only volumes hide `node_modules`, `.venv` and `target`.
4. **Git history is not masked.** Secrets that you committed in the past are readable in `.git/objects`.
5. **Some patterns match files that are not secret**, for example `secrets.*` and `*.key`. Remove a mask with a `!` pattern (needs an approval).
6. **On macOS, the file sharing of microsandbox uses `O_NOFOLLOW`.** This is weaker than `openat2` with `RESOLVE_BENEATH` on Linux 5.6 or later. The microsandbox documentation recommends a recent Linux kernel for writable mounts with untrusted workloads.
7. **On macOS, the VM monitor has no jailer.** An escape from the VM gives the attacker your user rights.
8. **rw mode allows changes to unprotected files.** Review the session report and the diff before you build, test or commit on the host.
9. **DNS can carry data to allowed domains.** A rule such as `*.foo.com` lets every name under `foo.com` resolve through the real DNS servers. The DNS servers of `foo.com` can then receive data in the query names.
10. **sandy does not know the public suffixes.** It accepts `*.co.uk`, which allows every domain under `co.uk`.
11. **Every allowed domain is a possible channel for data theft.** Allow storage and paste services only if you must.
12. **Clients that pin certificates fail** because of the TLS interception.
13. **microsandbox is beta software.** Pin the version, and run `sandy test` after each update.
14. **Read-only mode cannot install dependencies into the project.** Builds and tests can fail in read-only mode.
15. **Sessions cannot continue after the exit.** Every session starts empty. Plan files are the only link between sessions.
16. **Each rw session installs the dependencies again.** This takes time and needs the matching preset.
17. **New nested dependency folders go to the host.** The session report lists them. The next rw session covers them with a VM-only volume. They contain files for Linux, so delete them if you build on the host.
18. **Plan files and agent instruction files can carry instructions from a prompt injection to a later session.** In rw mode, `AGENTS.md`, `CLAUDE.md` and similar files are writable. The session report lists each change to them.
19. **A host-side replacement removes a mask or a protected file mount.** Examples are an editor that saves with a rename, and `git config` on the host. sandy finds the change within about 250 ms and stops the sandbox. In this short time, the agent can read or write the path. Do not change secret files or protected files on the host during a session.
20. **In rw mode, the agent cannot stage or commit.** Review the changes and commit on the host.
21. **The files that the agent writes in rw mode get an extended attribute** (`user.msb.override_stat`) on the host. Git ignores it.
22. **The backup follows `.gitignore`.** A restore does not bring back the files that `.gitignore` ignores, for example build output. Untracked files that `.gitignore` does not ignore go into the backup, also a `.env` without a `.gitignore` entry. The backup is in your state directory (mode 0700), and the agent cannot see it.
23. **One session for each project at a time.** Two agents cannot work on one project at the same time.
24. **No ports to the host and no Docker in the VM.** A development server in the VM is not reachable from the host.
25. **Linux hosts are not tested.**

## Development

| Command | Function |
|---|---|
| `just setup` | Install the pinned tools and the locked packages |
| `just check` | Type check, lint, shellcheck and unit tests |
| `just build` | Build `dist/sandy` |
| `just install`, `just versions`, `just use`, `just uninstall` | Install sandy for your user (see [Install](#install)) |
| `just test-integration` | Integration tests with a real microsandbox (needs the base snapshot) |
| `SANDY_IT_CLAUDE=1 just test-integration` | Also run one prompt with the real Claude token. This uses your quota. |

- `src/`: the CLI and its modules (config, scan, network, secrets, session, backup, report, doctor, self test).
- `base/`: the files of the base snapshot (versions, build script, check script, release key of Claude Code, managed OpenCode config).
- `defaults/`: the built-in config, presets, secret patterns and protected paths.
- `scripts/install.sh`: the install, version switch and uninstall for your user.
- `tests/unit/`: unit tests. `tests/integration/`: tests with real sandboxes. `tests/escape.sh`: the security checks of `sandy test`.

The integration tests use the compiled binary, because `bun src/cli.ts -- x` loses the `--`. With a changed `XDG_STATE_HOME`, the mise shim of `msb` does not work, so the tests set `SANDY_MSB`.
