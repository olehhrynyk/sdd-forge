import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { isEgressPortAllowed, resolveAndValidateEgressTarget, type SandboxNetworkPolicy } from "./net-policy.ts";

export interface EgressProxyOptions {
  policy: SandboxNetworkPolicy;
  /** Listen host (default: 127.0.0.1; on Linux the address of the engine's bridge, which containers can reach). */
  listenHost?: string;
  /** Listen port (default: 0 for ephemeral OS-assigned port). */
  listenPort?: number;
  /** Optional path to append structured JSONL egress audit logs. It must be outside of everything that a container can write to. */
  auditLogPath?: string;
  /** Upstream TCP connect timeout in ms (default: 10000ms). */
  connectTimeoutMs?: number;
  /** How long a client may take to send its request head (default: 5000ms). */
  headerTimeoutMs?: number;
  /** Connections at the same time (default: 64). One more gets a 503. */
  maxConnections?: number;
  /** Only who sends this password (`Proxy-Authorization: Basic`, user `sdd`) is served. Of one run, never kept. */
  authSecret?: string;
}

export interface EgressProxyStats {
  allowed: number;
  denied: number;
  lastDeniedReason?: string;
}

export interface RunningEgressProxy {
  host: string;
  port: number;
  /** Without the password, so it may be shown. */
  proxyUrl: string;
  stats: EgressProxyStats;
  stop: () => Promise<void>;
}

const MAX_HEADER_BYTES = 16 * 1024;
const DEFAULT_HEADER_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_CONNECTIONS = 64;
export const PROXY_USER = "sdd";

/** Never through a symlink, neither of the file nor of its folder. A log that cannot be written does not stop the run. */
function writeAudit(auditLogPath: string | undefined, record: Record<string, unknown>): void {
  if (!auditLogPath) return;
  try {
    const dir = path.dirname(auditLogPath);
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory()) return;
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW = 0 } = fs.constants;
    const fd = fs.openSync(auditLogPath, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    try {
      if (fs.fstatSync(fd).isFile()) fs.writeSync(fd, `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Non-fatal
  }
}

function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } | null {
  const [, ipv6, name, port] = /^(?:\[([0-9a-f:.]+)\]|([^\s:/@\\[\]]+))(?::(\d{1,5}))?$/i.exec(authority) ?? [];
  const host = ipv6 ?? name;
  return host ? { host: host.toLowerCase(), port: port ? Number(port) : defaultPort } : null;
}
const sameAuthority = (a: ReturnType<typeof parseAuthority>, b: ReturnType<typeof parseAuthority>): boolean => a !== null && b !== null && a.host === b.host && a.port === b.port;

function sendHttpError(socket: net.Socket, status: number, label: string, message: string, headers = ""): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: message });
  try {
    // Drain unread request data so half-open sockets do not linger on Linux, and force-destroy if the peer does not close promptly.
    socket.resume();
    const closeTimer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 500);
    closeTimer.unref?.();
    socket.once("close", () => clearTimeout(closeTimer));
    socket.end(`HTTP/1.1 ${status} ${label}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body, "utf8")}\r\n${headers}Connection: close\r\n\r\n${body}`);
  } catch {
    socket.destroy();
  }
}

interface RequestHead {
  method: string;
  target: string;
  version: string;
  headers: Array<{ name: string; value: string }>;
}

/** Strict on purpose: whatever two programs could read in two ways is refused, so nobody can hide a second request in the first. */
function parseHead(text: string): RequestHead | string {
  if (/[\0\r]/.test(text.replaceAll("\r\n", "\n")) || /(?<!\r)\n/.test(text)) return "Request head with a bare line break or a zero byte";
  const [requestLine = "", ...lines] = text.split("\r\n");
  const [, method, target, version] = /^([A-Z][A-Z-]{0,31}) (\S+) (HTTP\/1\.[01])$/.exec(requestLine) ?? [];
  if (!method) return "Malformed HTTP proxy request line";
  const headers: RequestHead["headers"] = [];
  for (const line of lines) {
    const [, name, value] = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(line) ?? [];
    if (!name) return "Malformed header line";
    headers.push({ name: name.toLowerCase(), value });
  }
  return { method, target, version, headers };
}

const valuesOf = ({ headers }: RequestHead, name: string): string[] => headers.filter((h) => h.name === name).map((h) => h.value);

function isAuthorized(head: RequestHead, secret: string): boolean {
  const given = valuesOf(head, "proxy-authorization");
  const digest = (text: string) => crypto.createHash("sha256").update(text).digest();
  return given.length === 1 && crypto.timingSafeEqual(digest(given[0]), digest(`Basic ${Buffer.from(`${PROXY_USER}:${secret}`).toString("base64")}`));
}

/** Of one connection only, or about the way to this proxy. */
const NOT_FORWARDED = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive", "upgrade", "te", "trailer"]);

/**
 * Starts a zero-dependency host-side HTTP CONNECT & HTTP forwarding egress filter proxy.
 * Every connection passes through single-resolution `resolveAndValidateEgressTarget()` and
 * dials the validated IP directly (blocking cloud metadata, RFC1918, unlisted domains & DNS rebinding).
 * One connection is one request: a second one on it is never forwarded.
 *
 * It only filters what is sent to it. A container with a network can also go around it, see `networkEnforcement` in `runner.ts`.
 */
export async function startEgressProxy(options: EgressProxyOptions): Promise<RunningEgressProxy> {
  const { policy, authSecret } = options;
  const listenHost = options.listenHost ?? "127.0.0.1";
  const listenPort = options.listenPort ?? 0;
  const connectTimeoutMs = Math.max(500, options.connectTimeoutMs ?? 10_000);
  const headerTimeoutMs = Math.max(50, options.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS);
  const maxConnections = Math.max(1, options.maxConnections ?? DEFAULT_MAX_CONNECTIONS);
  const stats: EgressProxyStats = { allowed: 0, denied: 0 };
  const allSockets = new Set<net.Socket>();
  const activeSockets = new Set<net.Socket>();

  const serve = async (client: net.Socket, head: RequestHead, rest: Buffer): Promise<void> => {
    const { method, target } = head;
    const refuse = (status: number, label: string, reason: string, at?: { host: string; port: number }): void => {
      stats.denied++;
      stats.lastDeniedReason = reason;
      if (at) writeAudit(options.auditLogPath, { decision: "DENY", method, host: at.host, port: at.port, reason });
      sendHttpError(client, status, label, reason);
    };

    if (authSecret !== undefined && !isAuthorized(head, authSecret)) {
      stats.denied++;
      stats.lastDeniedReason = "Missing or wrong Proxy-Authorization";
      return sendHttpError(client, 407, "Proxy Authentication Required", stats.lastDeniedReason, 'Proxy-Authenticate: Basic realm="sdd"\r\n');
    }
    const isConnect = method === "CONNECT";
    const usualPort = isConnect ? 443 : 80;
    let at: { host: string; port: number } | null;
    let pathAndQuery = "";
    if (isConnect) {
      at = parseAuthority(target, usualPort);
      if (!at) return refuse(400, "Bad Request", `Malformed CONNECT authority '${target}'`);
    } else {
      const url = URL.canParse(target) ? new URL(target) : null;
      if (!url) return refuse(400, "Bad Request", `Expected absolute URL in proxy request, got '${target}'`);
      if (url.protocol !== "http:") return refuse(403, "Forbidden", `Unsupported proxy scheme '${url.protocol}' (use CONNECT for HTTPS)`);
      if (url.username || url.password) return refuse(400, "Bad Request", "The URL has a user name in it");
      at = parseAuthority(url.host, usualPort);
      if (!at) return refuse(400, "Bad Request", `Malformed host in '${target}'`);
      pathAndQuery = `${url.pathname || "/"}${url.search}`;
    }

    // A server that looks at `Host` would answer for another site than the one that was checked
    const hosts = valuesOf(head, "host");
    if (hosts.length > 1 || (hosts.length === 0 && (!isConnect || head.version === "HTTP/1.1")) || (hosts.length === 1 && !sameAuthority(parseAuthority(hosts[0], usualPort), at))) {
      return refuse(400, "Bad Request", `The Host header does not match the target ${at.host}:${at.port}`, at);
    }
    // How long the body is must be clear before anything is sent on
    const lengths = valuesOf(head, "content-length");
    if (valuesOf(head, "transfer-encoding").length > 0 || lengths.length > 1 || (lengths.length === 1 && !/^\d{1,15}$/.test(lengths[0]))) {
      return refuse(400, "Bad Request", "Only a body with one Content-Length is forwarded", at);
    }
    const bodyBytes = Number(lengths[0] ?? 0);
    if (rest.byteLength > (isConnect ? 0 : bodyBytes) || (isConnect && bodyBytes > 0)) return refuse(400, "Bad Request", "More data than one request", at);

    const verdict = await resolveAndValidateEgressTarget(at.host, at.port, policy);
    const problem = !verdict.ok
      ? verdict.reason
      : !verdict.isLoopbackQa && !isEgressPortAllowed(at.host, at.port, policy.allowDomains, usualPort)
        ? `Port ${at.port} of '${at.host}' is not allowed: only ${usualPort}, or a port that allow_domains names`
        : null;
    if (problem !== null || !verdict.ok) return refuse(403, "Forbidden", problem ?? "Refused", at);
    stats.allowed++;
    writeAudit(options.auditLogPath, { decision: "ALLOW", method, host: verdict.hostname, dialIp: verdict.dialIp, port: verdict.port });
    if (client.destroyed) return;

    const upstream = net.connect({ host: verdict.dialIp, port: verdict.port });
    let isConnected = false;
    upstream.setTimeout(connectTimeoutMs, () => {
      upstream.destroy();
      sendHttpError(client, 504, "Gateway Timeout", "Upstream connect timed out");
    });
    upstream.on("error", (err) => {
      if (!isConnected) sendHttpError(client, 502, "Bad Gateway", err.message);
      else client.destroy();
    });
    client.on("close", () => upstream.destroy());
    upstream.once("connect", () => {
      isConnected = true;
      upstream.setTimeout(0);
      if (client.destroyed) return void upstream.destroy();
      if (isConnect) {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        client.pipe(upstream);
      } else {
        const headers = head.headers.filter(({ name }) => !NOT_FORWARDED.has(name)).map(({ name, value }) => `${name}: ${value}`);
        upstream.write(`${method} ${pathAndQuery} HTTP/1.1\r\n${[...headers, "connection: close"].join("\r\n")}\r\n\r\n`);
        // Exactly the body, and nothing that comes after it
        let left = bodyBytes;
        const forward = (chunk: Buffer) => {
          const part = chunk.subarray(0, left);
          left -= part.byteLength;
          if (part.byteLength > 0) upstream.write(part);
          if (chunk.byteLength > part.byteLength) client.destroy();
        };
        forward(rest);
        client.on("data", forward);
        client.resume();
      }
      upstream.pipe(client);
    });
  };

  const server = net.createServer({ pauseOnConnect: false }, (client) => {
    allSockets.add(client);
    client.on("close", () => allSockets.delete(client));
    client.on("error", () => client.destroy());
    if (activeSockets.size >= maxConnections) {
      stats.denied++;
      stats.lastDeniedReason = `More than ${maxConnections} connections at the same time`;
      return sendHttpError(client, 503, "Service Unavailable", stats.lastDeniedReason);
    }
    activeSockets.add(client);
    client.on("close", () => activeSockets.delete(client));

    let received = Buffer.alloc(0);
    const stopReading = () => {
      clearTimeout(slow);
      client.off("data", onData);
    };
    const refuse = (status: number, label: string, reason: string) => {
      stopReading();
      stats.denied++;
      stats.lastDeniedReason = reason;
      sendHttpError(client, status, label, reason);
    };
    const slow = setTimeout(() => refuse(408, "Request Timeout", `No complete request head after ${headerTimeoutMs} ms`), headerTimeoutMs);
    client.on("close", () => clearTimeout(slow));
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf("\r\n\r\n");
      if (end > MAX_HEADER_BYTES || (end === -1 && received.byteLength > MAX_HEADER_BYTES)) return refuse(431, "Request Header Fields Too Large", "Proxy request header exceeded 16 KB limit");
      if (end === -1) return;
      const head = parseHead(received.subarray(0, end).toString("latin1"));
      if (typeof head === "string") return refuse(400, "Bad Request", head);
      stopReading();
      client.pause(); // What comes while the target is looked up waits in the socket
      serve(client, head, received.subarray(end + 4)).catch((err: unknown) => sendHttpError(client, 502, "Bad Gateway", err instanceof Error ? err.message : String(err)));
    };
    client.on("data", onData);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, listenHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : listenPort;
  const boundHost = typeof addr === "object" && addr ? addr.address : listenHost;

  return {
    host: boundHost,
    port: boundPort,
    proxyUrl: `http://${boundHost}:${boundPort}`,
    stats,
    stop: async () => {
      for (const s of allSockets) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      allSockets.clear();
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
