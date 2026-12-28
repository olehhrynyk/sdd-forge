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
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Parses any valid IPv6 literal (compressed `::`, leading zeros, hex IPv4-mapped `::ffff:7f00:1`,
 * dotted IPv4-mapped `::ffff:127.0.0.1`, optional `%zone`) into its canonical 16-byte representation.
 */
function parseIpv6Bytes(rawIp: string): Uint8Array | null {
  const stripped = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!;
  if (net.isIP(stripped) !== 6) return null;
  const doubleColon = stripped.indexOf("::");
  if (doubleColon !== -1 && stripped.indexOf("::", doubleColon + 2) !== -1) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const oct = parseIpv4Octets(tok);
        if (!oct) return null;
        words.push((oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        words.push(Number.parseInt(tok, 16));
      }
    }
    return words;
  };

  let words: number[];
  if (doubleColon === -1) {
    const parsed = parseGroups(stripped);
    if (!parsed || parsed.length !== 8) return null;
    words = parsed;
  } else {
    const left = parseGroups(stripped.slice(0, doubleColon));
    const right = parseGroups(stripped.slice(doubleColon + 2));
    if (!left || !right || left.length + right.length >= 8) return null;
    const fill = new Array<number>(8 - left.length - right.length).fill(0);
    words = [...left, ...fill, ...right];
  }

  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    out[i * 2] = (words[i]! >> 8) & 0xff;
    out[i * 2 + 1] = words[i]! & 0xff;
  }
  return out;
}

function classifyIpv4Octets(oct: [number, number, number, number], displayIp: string, opts?: { allowLoopback?: boolean }): string | null {
  const [a, b] = oct;
  if (a === 169 && b === 254) return `Blocked cloud metadata / link-local IPv4 (${displayIp})`;
  if (a === 127) {
    return opts?.allowLoopback ? null : `Blocked loopback IPv4 (${displayIp})`;
  }
  if (a === 0) return `Blocked unspecified IPv4 (${displayIp})`;
  if (a === 10) return `Blocked RFC1918 private IPv4 (${displayIp})`;
  if (a === 172 && b >= 16 && b <= 31) return `Blocked RFC1918 private IPv4 (${displayIp})`;
  if (a === 192 && b === 168) return `Blocked RFC1918 private IPv4 (${displayIp})`;
  if (a === 100 && b >= 64 && b <= 127) return `Blocked CGNAT shared IPv4 (${displayIp})`;
  if (a >= 224) return `Blocked multicast/reserved IPv4 (${displayIp})`;
  return null;
}

/** True when a literal IP (IPv4 or any IPv6 / IPv4-mapped IPv6 form such as `0::1` or `::ffff:7f00:1`) is a loopback address. */
function isCanonicalLoopbackIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!;
  const ver = net.isIP(ip);
  if (ver === 4) {
    const oct = parseIpv4Octets(ip);
    return oct !== null && oct[0] === 127;
  }
  if (ver === 6) {
    const bytes = parseIpv6Bytes(ip);
    if (!bytes) return false;
    const zeroFirst10 = bytes.subarray(0, 10).every((b) => b === 0);
    // Exact ::1 (0:0:...:1)
    if (zeroFirst10 && bytes[10] === 0 && bytes[11] === 0 && bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 1) return true;
    // IPv4-mapped ::ffff:127.0.0.0/104 (including hex ::ffff:7f00:1) or deprecated ::127.0.0.0/104
    if (zeroFirst10 && ((bytes[10] === 0xff && bytes[11] === 0xff) || (bytes[10] === 0 && bytes[11] === 0)) && bytes[12] === 127) return true;
  }
  return false;
}

/**
 * Returns a denial reason if `rawIp` falls into any cloud-metadata, private RFC1918,
 * link-local, CGNAT, multicast, unspecified, or loopback range (unless `allowLoopback` is true).
 * Always classifies canonical binary addresses (including hex IPv4-mapped IPv6, NAT64, 6to4, and `0::1`).
 */
export function classifyBlockedEgressIp(rawIp: string, opts?: { allowLoopback?: boolean }): string | null {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const stripped = ip.split("%")[0]!;
  const ipVer = net.isIP(stripped);
  if (ipVer === 0) return `Unparseable IP '${rawIp}'`;

  if (ipVer === 4) {
    const oct = parseIpv4Octets(stripped);
    if (!oct) return `Invalid IPv4 '${ip}'`;
    return classifyIpv4Octets(oct, stripped, opts);
  }

  const bytes = parseIpv6Bytes(stripped);
  if (!bytes) return `Invalid IPv6 '${rawIp}'`;

  const zeroFirst10 = bytes.subarray(0, 10).every((b) => b === 0);
  // Exact :: (all zeros)
  if (bytes.every((b) => b === 0)) {
    return `Blocked unspecified IPv6 (${ip})`;
  }
  // Exact ::1 (loopback in any spelling: ::1, 0::1, 0:0:0:0:0:0:0:1)
  if (zeroFirst10 && bytes[10] === 0 && bytes[11] === 0 && bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 1) {
    return opts?.allowLoopback ? null : `Blocked loopback IPv6 (${ip})`;
  }
  // IPv4-mapped IPv6 (::ffff:0:0/96, both dotted and hex like ::ffff:7f00:1)
  if (zeroFirst10 && bytes[10] === 0xff && bytes[11] === 0xff) {
    const embedded: [number, number, number, number] = [bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!];
    return classifyIpv4Octets(embedded, `${embedded.join(".")} via ${ip}`, opts);
  }
  // Deprecated IPv4-compatible IPv6 (::/96, e.g. ::7f00:1 / ::127.0.0.1)
  if (zeroFirst10 && bytes[10] === 0 && bytes[11] === 0) {
    const embedded: [number, number, number, number] = [bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!];
    return classifyIpv4Octets(embedded, `${embedded.join(".")} via ${ip}`, opts) ?? `Blocked deprecated IPv4-compatible IPv6 (${ip})`;
  }
  // NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48)
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    const embedded: [number, number, number, number] = [bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!];
    const blocked = classifyIpv4Octets(embedded, `${embedded.join(".")} via NAT64 ${ip}`, opts);
    if (blocked) return blocked;
  }
  // 6to4 (2002::/16) embedding IPv4 in bytes[2..5]
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    const embedded: [number, number, number, number] = [bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!];
    const blocked = classifyIpv4Octets(embedded, `${embedded.join(".")} via 6to4 ${ip}`, opts);
    if (blocked) return blocked;
  }
  // AWS IPv6 metadata endpoint (fd00:ec2::254)
  if (
    bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2 &&
    bytes.subarray(4, 14).every((b) => b === 0) && bytes[14] === 0x02 && bytes[15] === 0x54
  ) {
    return `Blocked AWS IPv6 metadata endpoint (${ip})`;
  }
  // Link-local fe80::/10
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return `Blocked link-local IPv6 (${ip})`;
  // Unique-local fc00::/7
  if ((bytes[0]! & 0xfe) === 0xfc) return `Blocked unique-local private IPv6 (${ip})`;
  // Multicast ff00::/8
  if (bytes[0] === 0xff) return `Blocked multicast IPv6 (${ip})`;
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
  const hostNoZone = host.split("%")[0]!;
  const isLoopbackAlias =
    hostNoZone === "localhost" ||
    hostNoZone === "host.docker.internal" ||
    hostNoZone === "host.containers.internal" ||
    isCanonicalLoopbackIp(hostNoZone);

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
  if (net.isIP(hostNoZone) !== 0) {
    const ipBlock = classifyBlockedEgressIp(host, { allowLoopback: false });
    if (ipBlock) return { ok: false, reason: ipBlock };
    if (!isDomainAllowed(host, policy.allowDomains)) {
      return { ok: false, reason: `Raw IP target '${host}' is not in allowDomains` };
    }
    return { ok: true, hostname: host, dialIp: hostNoZone, port, isLoopbackQa: false };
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

const PRIVATE_ADDRESS = /^Blocked (?:RFC1918 private|CGNAT shared|unique-local private)/;

/**
 * The same for a target that the operator of this computer allows to be a private one (`allow_private_ips` of a resolver):
 * RFC1918, CGNAT, unique-local and loopback addresses count then. Those of cloud metadata, link-local, multicast and
 * unspecified ones never do. The name is resolved once, and `dialIp` is what has to be connected to.
 */
export async function resolvePrivateEgressTarget(rawHost: string, port: number, lookupAll?: SandboxNetworkPolicy["lookupAll"]): Promise<ValidatedEgressTarget | DeniedEgressTarget> {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  let found: Array<{ address: string }>;
  try {
    found = net.isIP(host) !== 0 ? [{ address: host }] : lookupAll ? await lookupAll(host) : await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    return { ok: false, reason: `DNS resolution failed for '${host}': ${err instanceof Error ? err.message : String(err)}` };
  }
  if (found.length === 0) return { ok: false, reason: `DNS returned no addresses for '${host}'` };
  for (const { address } of found) {
    const blocked = classifyBlockedEgressIp(address, { allowLoopback: true });
    if (blocked && !PRIVATE_ADDRESS.test(blocked)) return { ok: false, reason: `${blocked} (resolved from '${host}')` };
  }
  return { ok: true, hostname: host, dialIp: found[0].address, port, isLoopbackQa: false };
}
