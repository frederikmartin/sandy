// Network policy for msb. Deny by default. Each domain allow rule also allows the DNS queries
// for its own names, so there is no allow@dns rule: that rule would let every name resolve
// through the real DNS servers, which is a channel for data theft.
//
// Patterns:
//   foo.com          HTTPS (TLS, port 443) to foo.com only
//   *.foo.com        HTTPS to foo.com and all its subdomains, at any depth
//   foo.com:8443     HTTPS on port 8443 (sandy also intercepts TLS on this port)
//   http://foo.com   plain HTTP (port 80); http://foo.com:8080 for another port
//   https://foo.com  the same as foo.com
// Rejected: *, a wildcard on one label (*.com), IP addresses and CIDR ranges. With an IP rule,
// microsandbox cannot check the host name of the request.
import type { Presets } from "./config.ts";

export class NetworkPatternError extends Error {
  override name = "NetworkPatternError";
}

export interface NetworkPattern {
  /** The text of the pattern */
  source: string;
  scheme: "https" | "http";
  /** Host name without the wildcard, in lower case */
  host: string;
  /** True for *.host: the host and all its subdomains */
  wildcard: boolean;
  /** The port, or undefined for the default port of the scheme */
  port?: number;
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function fail(pattern: string, reason: string): never {
  throw new NetworkPatternError(`network pattern "${pattern}": ${reason}`);
}

/** Parse and check one pattern. */
export function parsePattern(source: string): NetworkPattern {
  let rest = source.trim().toLowerCase();
  let scheme: NetworkPattern["scheme"] = "https";
  const schemeMatch = /^([a-z]+):\/\//.exec(rest);
  if (schemeMatch) {
    if (schemeMatch[1] !== "http" && schemeMatch[1] !== "https")
      fail(source, "use http:// or https://");
    scheme = schemeMatch[1];
    rest = rest.slice(schemeMatch[0].length);
  }
  if (rest.endsWith("/")) rest = rest.slice(0, -1);
  if (rest.includes("/")) {
    fail(
      source,
      rest.match(/^[\d.]+\/\d+$/) ? "IP ranges are not allowed" : "a path is not allowed",
    );
  }
  if (rest.startsWith("[") || rest.split(":").length > 2)
    fail(source, "IP addresses are not allowed");

  let port: number | undefined;
  const portMatch = /^(.*):(\d+)$/.exec(rest);
  if (portMatch?.[1] !== undefined && portMatch[2] !== undefined) {
    port = Number(portMatch[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      fail(source, "the port must be 1 to 65535");
    rest = portMatch[1];
  }
  if (rest.includes(":")) fail(source, "unexpected :");
  if (rest.endsWith(".")) rest = rest.slice(0, -1);

  let wildcard = false;
  if (rest === "*") fail(source, "* allows every host");
  if (rest.startsWith("*.")) {
    wildcard = true;
    rest = rest.slice(2);
  }
  if (rest.includes("*")) fail(source, "a wildcard is allowed only as *. at the start");
  if (IPV4.test(rest)) fail(source, "IP addresses are not allowed");

  const labels = rest.split(".");
  if (labels.length < 2) {
    fail(
      source,
      wildcard
        ? "a wildcard needs at least two labels, such as *.foo.com"
        : "use a full host name, such as foo.com",
    );
  }
  if (rest.length > 253 || !labels.every((l) => LABEL.test(l)))
    fail(source, "not a valid host name");
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) fail(source, "not a valid host name");

  return { source, scheme, host: rest, wildcard, ...(port === undefined ? {} : { port }) };
}

export interface NetworkConfig {
  allow: readonly string[];
  deny: readonly string[];
  presets: readonly string[];
}

export interface NetworkPolicy {
  /** msb rules: deny rules first, then allow rules (the first match wins) */
  rules: string[];
  /** TLS ports to intercept. Always contains 443. */
  tlsPorts: number[];
  /** The allowed patterns after the preset expansion, for messages */
  allowed: string[];
  denied: string[];
}

const target = (p: NetworkPattern): string => `${p.wildcard ? "*." : ""}${p.host}`;
const portOf = (p: NetworkPattern): number => p.port ?? (p.scheme === "http" ? 80 : 443);

/** Build the policy: expand the presets, check the patterns and make the msb rules. */
export function networkPolicy(network: NetworkConfig, presets: Presets): NetworkPolicy {
  const allowSources: string[] = [];
  for (const name of network.presets) {
    const patterns = presets[name];
    if (!patterns) {
      const known = Object.keys(presets).sort().join(", ");
      throw new NetworkPatternError(`unknown network preset "${name}". Known presets: ${known}`);
    }
    allowSources.push(...patterns);
  }
  allowSources.push(...network.allow);

  const allow = allowSources.map(parsePattern);
  const deny = network.deny.map(parsePattern);

  const httpsPorts = new Set<number>([443]);
  const httpPorts = new Set<number>();
  for (const p of allow) (p.scheme === "https" ? httpsPorts : httpPorts).add(portOf(p));
  for (const port of httpPorts) {
    if (httpsPorts.has(port)) {
      throw new NetworkPatternError(
        `port ${port} is used for HTTP and for HTTPS. sandy intercepts TLS on all HTTPS ports, so a port cannot have both.`,
      );
    }
  }

  // A deny pattern without a port and scheme blocks all traffic to the host.
  const denyRules = deny.map((p) => {
    const explicit = p.port !== undefined || /^[a-z]+:\/\//i.test(p.source.trim());
    return explicit ? `deny@${target(p)}:tcp:${portOf(p)}` : `deny@${target(p)}`;
  });
  const allowRules = allow.map((p) => `allow@${target(p)}:tcp:${portOf(p)}`);

  const display = (p: NetworkPattern) => {
    const port = portOf(p);
    const defaultPort = p.scheme === "http" ? 80 : 443;
    return `${p.scheme === "http" ? "http://" : ""}${target(p)}${port === defaultPort ? "" : `:${port}`}`;
  };
  return {
    rules: [...new Set([...denyRules, ...allowRules])],
    tlsPorts: [...httpsPorts].sort((a, b) => a - b),
    allowed: [...new Set(allow.map(display))],
    denied: [...new Set(deny.map(display))],
  };
}

/** The msb flags for a policy. */
export function networkArgs(policy: NetworkPolicy): string[] {
  const tls =
    policy.tlsPorts.length === 1 && policy.tlsPorts[0] === 443
      ? ["--tls-intercept"]
      : ["--tls-intercept", ...policy.tlsPorts.flatMap((p) => ["--tls-intercept-port", String(p)])];
  return [
    "--net-default",
    "deny",
    ...(policy.rules.length > 0 ? ["--net-rule", policy.rules.join(",")] : []),
    ...tls,
  ];
}
