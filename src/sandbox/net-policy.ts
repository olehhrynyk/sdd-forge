import dns from "node:dns/promises";
import net from "node:net";

export interface SandboxNetworkPolicy {
  /** Allowlisted domain names (exact match or `.suffix` subdomain match). With `:<port>` also for a port that is not the usual one. */
  allowDomains: string[];
  /** Explicit host loopback ports allowed for local Black-Box QA targets (e.g. `[3000, 8000]`). */
  allowLoopbackPorts?: number[];
  /** Optional custom DNS resolver for deterministic unit testing. */
  lookupAll?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export interface ValidatedEgressTarget {
  ok: true;
  hostname: string;
  dialIp: string;
  port: number;
  isLoopbackQa: boolean;
}

export interface DeniedEgressTarget {
  ok: false;
  reason: string;
}

export const DEFAULT_LLM_ALLOW_DOMAINS: readonly string[] = [
  "api.anthropic.com",
  "api.openai.com",
  "generativelanguage.googleapis.com",
];

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function normalizeIpv4Mapped(rawIp: string): string {
  const lower = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (lower.startsWith("::ffff:")) {
    const tail = lower.slice("::ffff:".length);
    if (net.isIP(tail) === 4) return tail;
  }
  return lower;
}

/**
 * Returns a denial reason if `rawIp` falls into any cloud-metadata, private RFC1918,
 * link-local, CGNAT, multicast, unspecified, or loopback range (unless `allowLoopback` is true).
 */
export function classifyBlockedEgressIp(rawIp: string, opts?: { allowLoopback?: boolean }): string | null {
  const ip = normalizeIpv4Mapped(rawIp);
  const ipVer = net.isIP(ip);
  if (ipVer === 0) return `Unparseable IP '${rawIp}'`;

  if (ipVer === 4) {
    const oct = parseIpv4Octets(ip);
    if (!oct) return `Invalid IPv4 '${ip}'`;
    const [a, b] = oct;
    if (a === 169 && b === 254) return `Blocked cloud metadata / link-local IPv4 (${ip})`;
    if (a === 127) {
      return opts?.allowLoopback ? null : `Blocked loopback IPv4 (${ip})`;
    }
    if (a === 0) return `Blocked unspecified IPv4 (${ip})`;
    if (a === 10) return `Blocked RFC1918 private IPv4 (${ip})`;
    if (a === 172 && b >= 16 && b <= 31) return `Blocked RFC1918 private IPv4 (${ip})`;
    if (a === 192 && b === 168) return `Blocked RFC1918 private IPv4 (${ip})`;
    if (a === 100 && b >= 64 && b <= 127) return `Blocked CGNAT shared IPv4 (${ip})`;
    if (a >= 224) return `Blocked multicast/reserved IPv4 (${ip})`;
    return null;
  }

  // IPv6 checks
  const stripped = ip.split("%")[0]!;
  if (stripped === "::1" || stripped === "0:0:0:0:0:0:0:1") {
    return opts?.allowLoopback ? null : `Blocked loopback IPv6 (${ip})`;
  }
  if (stripped === "::" || stripped === "0:0:0:0:0:0:0:0") {
    return `Blocked unspecified IPv6 (${ip})`;
  }
  if (stripped === "fd00:ec2::254") {
    return `Blocked AWS IPv6 metadata endpoint (${ip})`;
  }
  const firstHextet = stripped.split(":")[0] ?? "";
  if (/^fe[89ab]/i.test(firstHextet)) return `Blocked link-local IPv6 (${ip})`;
  if (/^f[cd]/i.test(firstHextet)) return `Blocked unique-local private IPv6 (${ip})`;
  if (/^ff/i.test(firstHextet)) return `Blocked multicast IPv6 (${ip})`;
  return null;
}

/** `example.com:8443` is a domain with a port. An IPv6 address has more than one colon, and is no such thing. */
function readRule(raw: string): { domain: string; port: number | null } {
  const [, domain, port] = /^([^:]+):(\d{1,5})$/.exec(raw.trim()) ?? [];
  return { domain: (domain ?? raw).trim().toLowerCase().replace(/\.$/, ""), port: port ? Number(port) : null };
}

/** Whether a host may be reached on a port: on `usualPort`, or on the one that its rule names. */
export const isEgressPortAllowed = (hostname: string, port: number, allowDomains: readonly string[], usualPort: number): boolean =>
  port === usualPort || allowDomains.some((rule) => readRule(rule).port === port && isDomainAllowed(hostname, [rule]));

export function isDomainAllowed(hostname: string, allowDomains: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.includes("/") || host.includes("\\") || host.includes("@") || host.includes(" ")) {
    return false;
  }
  for (const rawRule of allowDomains) {
    const { domain: rule } = readRule(rawRule);
    if (!rule) continue;
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(1); // `.example.com`
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (rule.startsWith(".")) {
      if (host.endsWith(rule) && host.length > rule.length) return true;
    } else if (host === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves `hostname` ONCE and validates every returned IP against blocked metadata/private/loopback ranges.
 * Returning `dialIp` lets the egress proxy connect directly to the validated IP, defeating DNS rebinding.
 */
export async function resolveAndValidateEgressTarget(
  rawHost: string,
  port: number,
  policy: SandboxNetworkPolicy,
): Promise<ValidatedEgressTarget | DeniedEgressTarget> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: `Invalid target port '${port}'` };
  }

  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return { ok: false, reason: "Empty target hostname" };

  const allowedLoopbackPorts = new Set((policy.allowLoopbackPorts ?? []).filter((p) => Number.isInteger(p) && p > 0));
  const isLoopbackAlias =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "host.docker.internal" ||
    host === "host.containers.internal";

  if (isLoopbackAlias) {
    if (allowedLoopbackPorts.has(port)) {
      return { ok: true, hostname: host, dialIp: "127.0.0.1", port, isLoopbackQa: true };
    }
    return {
      ok: false,
      reason: `Loopback target ${host}:${port} is not in allowLoopbackPorts [${[...allowedLoopbackPorts].join(", ")}]`,
    };
  }

  // Raw IP literals are blocked unless explicitly non-private AND explicitly listed in allowDomains
  if (net.isIP(host) !== 0) {
    const ipBlock = classifyBlockedEgressIp(host, { allowLoopback: false });
    if (ipBlock) return { ok: false, reason: ipBlock };
    if (!isDomainAllowed(host, policy.allowDomains)) {
      return { ok: false, reason: `Raw IP target '${host}' is not in allowDomains` };
    }
    return { ok: true, hostname: host, dialIp: host, port, isLoopbackQa: false };
  }

  if (!isDomainAllowed(host, policy.allowDomains)) {
    return { ok: false, reason: `Domain '${host}' is not in allowDomains` };
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = policy.lookupAll
      ? await policy.lookupAll(host)
      : await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    return { ok: false, reason: `DNS resolution failed for '${host}': ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!resolved || resolved.length === 0) {
    return { ok: false, reason: `DNS returned no addresses for '${host}'` };
  }

  // Fail closed if ANY resolved record points to a blocked metadata/private/loopback IP
  for (const rec of resolved) {
    const blockReason = classifyBlockedEgressIp(rec.address, { allowLoopback: false });
    if (blockReason) {
      return { ok: false, reason: `${blockReason} (resolved from '${host}')` };
    }
  }

  return {
    ok: true,
    hostname: host,
    dialIp: resolved[0]!.address,
    port,
    isLoopbackQa: false,
  };
}
