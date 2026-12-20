// Network rules for msb. Deny by default. Each domain allow rule also allows the DNS queries
// for its own names, so there is no allow@dns rule: that rule would let every name resolve
// through the real DNS servers, which is a channel for data theft.

/** An exact host name with at least two labels, such as api.anthropic.com. */
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export class NetworkPatternError extends Error {
  override name = "NetworkPatternError";
}

export interface NetworkConfig {
  allow: readonly string[];
  deny: readonly string[];
  presets: readonly string[];
}

/** Check one pattern. This version accepts exact host names only. */
export function parseHost(pattern: string): string {
  const host = pattern.trim().toLowerCase();
  if (!HOST.test(host)) {
    throw new NetworkPatternError(
      `network pattern "${pattern}": only exact host names such as api.example.com are supported`,
    );
  }
  return host;
}

/** The msb rules: deny rules first, then allow rules. The first match wins. */
export function networkRules(network: NetworkConfig): string[] {
  if (network.presets.length > 0) {
    throw new NetworkPatternError(
      `network presets are not supported yet: ${network.presets.join(", ")}`,
    );
  }
  const deny = network.deny.map((p) => `deny@${parseHost(p)}:tcp:443`);
  const allow = network.allow.map((p) => `allow@${parseHost(p)}:tcp:443`);
  return [...new Set([...deny, ...allow])];
}
