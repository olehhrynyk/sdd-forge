import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { resolveAndValidateEgressTarget, type SandboxNetworkPolicy } from "./net-policy.ts";

export interface EgressProxyOptions {
  policy: SandboxNetworkPolicy;
  /** Listen host (default: 127.0.0.1; pass 0.0.0.0 only on a dedicated isolated container bridge). */
  listenHost?: string;
  /** Listen port (default: 0 for ephemeral OS-assigned port). */
  listenPort?: number;
  /** Optional path to append structured JSONL egress audit logs (e.g. `.sdd/audit/egress.jsonl`). */
  auditLogPath?: string;
  /** Upstream TCP connect timeout in ms (default: 10000ms). */
  connectTimeoutMs?: number;
}

export interface EgressProxyStats {
  allowed: number;
  denied: number;
  lastDeniedReason?: string;
}

export interface RunningEgressProxy {
  host: string;
  port: number;
  proxyUrl: string;
  stats: EgressProxyStats;
  stop: () => Promise<void>;
}

const MAX_HEADER_BYTES = 16 * 1024;

function writeAudit(auditLogPath: string | undefined, record: Record<string, unknown>): void {
  if (!auditLogPath) return;
  try {
    fs.mkdirSync(path.dirname(auditLogPath), { recursive: true });
    fs.appendFileSync(auditLogPath, JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + "\n", "utf8");
  } catch {
    // Non-fatal
  }
}

function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) return { host, port: defaultPort };
    if (!rest.startsWith(":")) return null;
    const port = Number(rest.slice(1));
    return Number.isInteger(port) ? { host, port } : null;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx === -1) return { host: trimmed, port: defaultPort };
  const host = trimmed.slice(0, colonIdx);
  const port = Number(trimmed.slice(colonIdx + 1));
  return host && Number.isInteger(port) ? { host, port } : null;
}

function sendHttpError(socket: net.Socket, status: number, label: string, message: string): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: message });
  const resp =
    `HTTP/1.1 ${status} ${label}\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n` +
    `Connection: close\r\n\r\n${body}`;
  try {
    socket.end(resp);
  } catch {
    socket.destroy();
  }
}

/**
 * Starts a zero-dependency host-side HTTP CONNECT & HTTP forwarding egress filter proxy.
 * Every connection passes through single-resolution `resolveAndValidateEgressTarget()` and
 * dials the validated IP directly (blocking cloud metadata, RFC1918, unlisted domains & DNS rebinding).
 */
export async function startEgressProxy(options: EgressProxyOptions): Promise<RunningEgressProxy> {
  const listenHost = options.listenHost ?? "127.0.0.1";
  const listenPort = options.listenPort ?? 0;
  const connectTimeoutMs = Math.max(500, options.connectTimeoutMs ?? 10_000);
  const stats: EgressProxyStats = { allowed: 0, denied: 0 };
  const activeSockets = new Set<net.Socket>();

  const server = net.createServer((client) => {
    activeSockets.add(client);
    client.on("close", () => activeSockets.delete(client));
    client.on("error", () => client.destroy());

    let headBuf = Buffer.alloc(0);
    let handled = false;

    const onData = (chunk: Buffer) => {
      if (handled) return;
      headBuf = Buffer.concat([headBuf, chunk]);
      if (headBuf.byteLength > MAX_HEADER_BYTES) {
        handled = true;
        client.off("data", onData);
        stats.denied++;
        stats.lastDeniedReason = "Proxy request header exceeded 16 KB limit";
        sendHttpError(client, 431, "Request Header Fields Too Large", stats.lastDeniedReason);
        return;
      }

      const sepIdx = headBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) return;

      handled = true;
      client.off("data", onData);
      const headerText = headBuf.subarray(0, sepIdx).toString("utf8");
      const remainder = headBuf.subarray(sepIdx + 4);
      const lines = headerText.split("\r\n");
      const reqLine = lines[0] ?? "";
      const parts = reqLine.split(" ");
      if (parts.length < 3) {
        stats.denied++;
        stats.lastDeniedReason = "Malformed HTTP proxy request line";
        sendHttpError(client, 400, "Bad Request", stats.lastDeniedReason);
        return;
      }

      const [method, target, version] = parts as [string, string, string];
      void (async () => {
        if (method.toUpperCase() === "CONNECT") {
          const auth = parseAuthority(target, 443);
          if (!auth) {
            stats.denied++;
            stats.lastDeniedReason = `Malformed CONNECT authority '${target}'`;
            sendHttpError(client, 400, "Bad Request", stats.lastDeniedReason);
            return;
          }
          const verdict = await resolveAndValidateEgressTarget(auth.host, auth.port, options.policy);
          if (!verdict.ok) {
            stats.denied++;
            stats.lastDeniedReason = verdict.reason;
            writeAudit(options.auditLogPath, {
              decision: "DENY",
              method: "CONNECT",
              host: auth.host,
              port: auth.port,
              reason: verdict.reason,
            });
            sendHttpError(client, 403, "Forbidden", verdict.reason);
            return;
          }

          stats.allowed++;
          writeAudit(options.auditLogPath, {
            decision: "ALLOW",
            method: "CONNECT",
            host: verdict.hostname,
            dialIp: verdict.dialIp,
            port: verdict.port,
          });

          const upstream = net.connect({ host: verdict.dialIp, port: verdict.port });
          upstream.setTimeout(connectTimeoutMs, () => {
            upstream.destroy();
            sendHttpError(client, 504, "Gateway Timeout", "Upstream connect timed out");
          });
          upstream.once("connect", () => {
            upstream.setTimeout(0);
            if (client.destroyed) {
              upstream.destroy();
              return;
            }
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (remainder.byteLength > 0) upstream.write(remainder);
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on("error", (err) => {
            sendHttpError(client, 502, "Bad Gateway", err.message);
            client.destroy();
          });
          client.on("close", () => upstream.destroy());
          return;
        }

        // Plain HTTP proxy forwarding (used for local HTTP QA targets or non-TLS allowlisted hosts)
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(target);
        } catch {
          stats.denied++;
          stats.lastDeniedReason = `Expected absolute URL in proxy request, got '${target}'`;
          sendHttpError(client, 400, "Bad Request", stats.lastDeniedReason);
          return;
        }
        if (parsedUrl.protocol !== "http:") {
          stats.denied++;
          stats.lastDeniedReason = `Unsupported proxy scheme '${parsedUrl.protocol}' (use CONNECT for HTTPS)`;
          sendHttpError(client, 403, "Forbidden", stats.lastDeniedReason);
          return;
        }
        const port = parsedUrl.port ? Number(parsedUrl.port) : 80;
        const verdict = await resolveAndValidateEgressTarget(parsedUrl.hostname, port, options.policy);
        if (!verdict.ok) {
          stats.denied++;
          stats.lastDeniedReason = verdict.reason;
          writeAudit(options.auditLogPath, {
            decision: "DENY",
            method: method.toUpperCase(),
            host: parsedUrl.hostname,
            port,
            reason: verdict.reason,
          });
          sendHttpError(client, 403, "Forbidden", verdict.reason);
          return;
        }

        stats.allowed++;
        writeAudit(options.auditLogPath, {
          decision: "ALLOW",
          method: method.toUpperCase(),
          host: verdict.hostname,
          dialIp: verdict.dialIp,
          port: verdict.port,
        });

        const pathAndQuery = `${parsedUrl.pathname || "/"}${parsedUrl.search || ""}`;
        const filteredHeaders = lines
          .slice(1)
          .filter((l) => !/^proxy-connection:/i.test(l) && !/^proxy-authorization:/i.test(l));
        const forwardHead = `${method} ${pathAndQuery} ${version}\r\n${filteredHeaders.join("\r\n")}\r\n\r\n`;

        const upstream = net.connect({ host: verdict.dialIp, port: verdict.port });
        upstream.setTimeout(connectTimeoutMs, () => {
          upstream.destroy();
          sendHttpError(client, 504, "Gateway Timeout", "Upstream connect timed out");
        });
        upstream.once("connect", () => {
          upstream.setTimeout(0);
          if (client.destroyed) {
            upstream.destroy();
            return;
          }
          upstream.write(forwardHead);
          if (remainder.byteLength > 0) upstream.write(remainder);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", (err) => {
          sendHttpError(client, 502, "Bad Gateway", err.message);
          client.destroy();
        });
        client.on("close", () => upstream.destroy());
      })();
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
      for (const s of activeSockets) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
