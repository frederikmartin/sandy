// Host paths that sandy uses.
// The XDG variables move the directories. Without them, sandy uses ~/.config/sandy,
// ~/.local/state/sandy and ~/.local/share/sandy.
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface SandyPaths {
  /** ~/.config/sandy: global config (trusted) */
  config: string;
  /** ~/.local/state/sandy: approvals, runs, backups, build files */
  state: string;
  /** ~/.local/share/sandy: the empty file for masks */
  share: string;
}

export function sandyPaths(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): SandyPaths {
  const base = (name: string, fallback: string): string => {
    const value = env[name];
    return value && isAbsolute(value) ? value : join(home, fallback);
  };
  return {
    config: join(base("XDG_CONFIG_HOME", ".config"), "sandy"),
    state: join(base("XDG_STATE_HOME", ".local/state"), "sandy"),
    share: join(base("XDG_DATA_HOME", ".local/share"), "sandy"),
  };
}
