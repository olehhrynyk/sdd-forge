import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveRepoStateDir } from "./concurrency.ts";
import { buildFactoryUiSnapshot, type FactoryUiSnapshot } from "./ui-model.ts";

export interface FactoryUiServerOptions {
  workspaceRoot: string;
  port?: number;
  projectFilter?: string;
  initiativeFilter?: string;
  /** Optional deterministic poll interval in ms for SSE mtime/hash fallback (default: 1500ms). */
  ssePollIntervalMs?: number;
  /** Disable fs.watch (useful in tests to exercise polling fallback deterministically). */
  disableFsWatch?: boolean;
  /** Optional custom tokens for deterministic tests. */
  bootstrapToken?: string;
  sessionToken?: string;
}

export interface FactoryUiHandlerContext {
  handler: (req: Request) => Promise<Response> | Response;
  bootstrapToken: string;
  sessionToken: string;
  getRevision: () => number;
}

export interface RunningFactoryUiServer {
  port: number;
  url: string;
  bootstrapUrl: string;
  bootstrapToken: string;
  sessionToken: string;
  stop: () => void;
}

const SESSION_COOKIE_NAME = "sdd_ui_session";
const SAFE_FILTER_RE = /^[a-zA-Z0-9._/-]{1,120}$/;

function resolveAssetsDir(): string {
  return path.resolve(import.meta.dir, "../../assets/factory-ui");
}

function loadAsset(filename: "index.html" | "app.js" | "styles.css"): string {
  const full = path.join(resolveAssetsDir(), filename);
  return fs.readFileSync(full, "utf8");
}

function constantTimeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLoopbackHostHeader(hostHeader: string | null): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  return (
    /^127\.0\.0\.1(?::\d{1,5})?$/.test(trimmed) ||
    /^localhost(?::\d{1,5})?$/.test(trimmed) ||
    /^\[::1\](?::\d{1,5})?$/.test(trimmed)
  );
}

function isLoopbackOriginHeader(originHeader: string | null): boolean {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function validateFilterParam(raw: string | null): { ok: true; value?: string } | { ok: false; error: string } {
  if (!raw || !raw.trim()) return { ok: true };
  const val = raw.trim();
  if (val.includes("..") || val.startsWith("/") || val.includes("\\") || val.includes("\0") || !SAFE_FILTER_RE.test(val)) {
    return { ok: false, error: "Invalid filter parameter" };
  }
  return { ok: true, value: val };
}

function buildSecurityHeaders(extra: Record<string, string> = {}): Headers {
  const h = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    ...extra,
  });
  return h;
}

function escapeJsonForInlineScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function sha256CspHash(content: string): string {
  return `'sha256-${crypto.createHash("sha256").update(content, "utf8").digest("base64")}'`;
}

/**
 * Renders one self-contained, offline-openable HTML snapshot using the exact same frontend assets
 * and sanitized `FactoryUiSnapshot` read model as the live server, secured with SHA-256 hash CSP.
 */
export function renderStaticFactoryUiHtml(snapshot: FactoryUiSnapshot): string {
  const htmlTemplate = loadAsset("index.html");
  const css = loadAsset("styles.css");
  const js = loadAsset("app.js");

  const bootstrapScript = `window.__SDD_STATIC_SNAPSHOT__ = ${escapeJsonForInlineScript(snapshot)};`;
  const styleHash = sha256CspHash(css);
  const bootstrapHash = sha256CspHash(bootstrapScript);
  const appHash = sha256CspHash(js);
  const csp = `default-src 'none'; style-src ${styleHash}; script-src ${bootstrapHash} ${appHash}; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

  return htmlTemplate
    .replace(
      "<!-- SDD_CSP_META -->",
      `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    )
    .replace(
      '<link rel="stylesheet" href="/styles.css">',
      `<style>${css}</style>`,
    )
    .replace(
      '<script src="/app.js"></script>',
      `<script>${bootstrapScript}</script><script>${js}</script>`,
    );
}

/**
 * Exports a deterministic, self-contained offline HTML replay snapshot.
 * Refuses to overwrite an existing file unless `force: true`.
 */
export function exportFactoryUiSnapshot(
  workspaceRoot: string,
  outPath: string,
  opts?: { force?: boolean; projectFilter?: string; initiativeFilter?: string },
): { outPath: string; snapshot: FactoryUiSnapshot; bytes: number } {
  const absOut = path.resolve(workspaceRoot, outPath);
  if (fs.existsSync(absOut) && !opts?.force) {
    throw new Error(`Export target '${absOut}' already exists. Pass --force to overwrite.`);
  }
  const snapshot = buildFactoryUiSnapshot(workspaceRoot, {
    projectFilter: opts?.projectFilter,
    initiativeFilter: opts?.initiativeFilter,
  });
  const html = renderStaticFactoryUiHtml(snapshot);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, html, "utf8");
  return {
    outPath: absOut,
    snapshot,
    bytes: Buffer.byteLength(html, "utf8"),
  };
}

/**
 * Pure, testable read-only HTTP + SSE handler for `bun run factory ui` (IMP-019).
 * Enforces:
 *  - GET/HEAD only (zero mutation endpoints -> 405 on POST/PUT/DELETE/PATCH)
 *  - Loopback-only Host & Origin validation (403 on non-loopback; zero CORS headers)
 *  - One-time bootstrap token -> HttpOnly SameSite=Strict session cookie (401 unauthenticated)
 *  - Strict route allowlist (zero arbitrary filesystem reads or traversal)
 *  - Monotonic SSE revision stream with fs.watch + bounded polling fallback
 */
function isPrefetchOrPreviewRequest(req: Request): boolean {
  const headersToCheck = ["sec-purpose", "purpose", "x-purpose", "x-moz"];
  for (const name of headersToCheck) {
    const val = req.headers.get(name);
    if (val && /prefetch|prerender|preview/i.test(val)) return true;
  }
  return false;
}

function renderUnauthorizedHtml(reason: string, hint: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>SDD Forge UI — Session Required</title>
</head>
<body>
  <main>
    <h1>SDD Forge Live UI — Local Session Required</h1>
    <p><strong>Reason:</strong> ${esc(reason)}</p>
    <p>${esc(hint)}</p>
    <p>Run <code>bun run ui</code> (or <code>bun run ui -- --open</code>) in your terminal and open the full bootstrap URL printed there.</p>
  </main>
</body>
</html>`;
}

export function createFactoryUiHandler(options: FactoryUiServerOptions): FactoryUiHandlerContext {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  // 16 random bytes (32 hex chars = 128 bits entropy) keeps the printed URL <= 65 chars so terminals never line-wrap/truncate it.
  const bootstrapToken = options.bootstrapToken ?? crypto.randomBytes(16).toString("hex");
  const sessionToken = options.sessionToken ?? crypto.randomBytes(32).toString("hex");
  const pollIntervalMs = Math.max(100, options.ssePollIntervalMs ?? 1_500);
  let bootstrapConsumed = false;
  let revision = 1;
  let lastKnownHash = "";

  const computeSnapshot = (projectFilter?: string, initiativeFilter?: string): FactoryUiSnapshot => {
    const snap = buildFactoryUiSnapshot(workspaceRoot, {
      projectFilter: projectFilter ?? options.projectFilter,
      initiativeFilter: initiativeFilter ?? options.initiativeFilter,
    });
    if (lastKnownHash && snap.hash !== lastKnownHash) {
      revision++;
    }
    lastKnownHash = snap.hash;
    return snap;
  };

  const handler = (req: Request): Response => {
    // 1. Strictly read-only HTTP methods
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response(JSON.stringify({ error: "Method Not Allowed (UI is strictly read-only)" }), {
        status: 405,
        headers: buildSecurityHeaders({
          "Content-Type": "application/json; charset=utf-8",
          Allow: "GET, HEAD",
        }),
      });
    }

    // 2. Loopback Host & Origin enforcement (blocks DNS rebinding & cross-origin reads; zero CORS)
    if (!isLoopbackHostHeader(req.headers.get("host"))) {
      return new Response(JSON.stringify({ error: "Forbidden: non-loopback Host header rejected" }), {
        status: 403,
        headers: buildSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      });
    }
    if (!isLoopbackOriginHeader(req.headers.get("origin"))) {
      return new Response(JSON.stringify({ error: "Forbidden: cross-origin request rejected" }), {
        status: 403,
        headers: buildSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      });
    }

    const url = new URL(req.url);
    const rawPathname = url.pathname;
    let decodedPath = rawPathname;
    try {
      decodedPath = decodeURIComponent(rawPathname);
    } catch {
      return new Response("Bad Request", { status: 400, headers: buildSecurityHeaders() });
    }
    if (decodedPath.includes("..") || decodedPath.includes("\0") || decodedPath.includes("\\")) {
      return new Response(JSON.stringify({ error: "Invalid path" }), {
        status: 400,
        headers: buildSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      });
    }

    // 3. One-time bootstrap authentication on `/` -> HttpOnly SameSite=Strict session cookie
    const cookies = parseCookies(req.headers.get("cookie"));
    const hasValidSession =
      typeof cookies[SESSION_COOKIE_NAME] === "string" &&
      constantTimeMatch(cookies[SESSION_COOKIE_NAME], sessionToken);

    if (!hasValidSession) {
      const providedToken = url.searchParams.get("token");
      if (decodedPath === "/" && providedToken) {
        // Never let browser link-previews, omnibox prefetches, or HEAD probes burn the one-time token.
        if (req.method === "HEAD" || isPrefetchOrPreviewRequest(req)) {
          return new Response(null, { status: 204, headers: buildSecurityHeaders() });
        }
        if (!bootstrapConsumed && constantTimeMatch(providedToken, bootstrapToken)) {
          bootstrapConsumed = true;
          const cookieHeader = `${SESSION_COOKIE_NAME}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`;
          // If clicked from another app/origin (Sec-Fetch-Site: cross-site), serve the shell directly on 200
          // so browsers do not withhold the SameSite=Strict cookie across a cross-site 302 redirect hop.
          // app.js strips `?token=` immediately via history.replaceState before making API calls.
          if ((req.headers.get("sec-fetch-site") ?? "").toLowerCase() === "cross-site") {
            const html = loadAsset("index.html").replace("<!-- SDD_CSP_META -->", "");
            return new Response(html, {
              status: 200,
              headers: buildSecurityHeaders({
                "Content-Type": "text/html; charset=utf-8",
                "Set-Cookie": cookieHeader,
              }),
            });
          }
          return new Response(null, {
            status: 302,
            headers: buildSecurityHeaders({
              Location: "/",
              "Set-Cookie": cookieHeader,
            }),
          });
        }
      }

      const reason =
        providedToken && bootstrapConsumed && constantTimeMatch(providedToken, bootstrapToken)
          ? "bootstrap_already_used"
          : providedToken
            ? "invalid_or_truncated_token"
            : "missing_session";
      const message =
        reason === "bootstrap_already_used"
          ? "This one-time bootstrap URL was already used (for example in another tab/browser). Open the root URL in that authenticated tab, or restart `bun run ui` to mint a fresh URL."
          : reason === "invalid_or_truncated_token"
            ? "The bootstrap token did not match the running server (the URL may be from an older `bun run ui` process or truncated by terminal wrapping). Open the latest full URL printed by `bun run ui`."
            : "Unauthorized: open the bootstrap URL printed by `bun run factory ui` to establish a local session.";

      const wantsHtml = decodedPath === "/" && (req.headers.get("accept") ?? "").includes("text/html");
      if (wantsHtml) {
        return new Response(req.method === "HEAD" ? null : renderUnauthorizedHtml(reason, message), {
          status: 401,
          headers: buildSecurityHeaders({ "Content-Type": "text/html; charset=utf-8" }),
        });
      }
      return new Response(JSON.stringify({ error: message, reason }), {
        status: 401,
        headers: buildSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      });
    }

    // If an already-authenticated browser revisits the bootstrap URL, cleanly strip `?token=` from the address bar.
    if (decodedPath === "/" && url.searchParams.has("token")) {
      const cleanParams = new URLSearchParams(url.searchParams);
      cleanParams.delete("token");
      const qs = cleanParams.toString();
      return new Response(null, {
        status: 302,
        headers: buildSecurityHeaders({ Location: qs ? `/?${qs}` : "/" }),
      });
    }

    // 4. Strict allowlisted routes (zero filesystem serving)
    if (decodedPath === "/") {
      const html = loadAsset("index.html").replace("<!-- SDD_CSP_META -->", "");
      return new Response(req.method === "HEAD" ? null : html, {
        status: 200,
        headers: buildSecurityHeaders({ "Content-Type": "text/html; charset=utf-8" }),
      });
    }

    if (decodedPath === "/app.js") {
      const js = loadAsset("app.js");
      return new Response(req.method === "HEAD" ? null : js, {
        status: 200,
        headers: buildSecurityHeaders({ "Content-Type": "application/javascript; charset=utf-8" }),
      });
    }

    if (decodedPath === "/styles.css") {
      const css = loadAsset("styles.css");
      return new Response(req.method === "HEAD" ? null : css, {
        status: 200,
        headers: buildSecurityHeaders({ "Content-Type": "text/css; charset=utf-8" }),
      });
    }

    if (decodedPath === "/api/snapshot") {
      const pf = validateFilterParam(url.searchParams.get("project"));
      const inf = validateFilterParam(url.searchParams.get("initiative"));
      if (!pf.ok || !inf.ok) {
        return new Response(JSON.stringify({ error: "Invalid filter parameter" }), {
          status: 400,
          headers: buildSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" }),
        });
      }
      const snapshot = computeSnapshot(pf.value, inf.value);
      return new Response(req.method === "HEAD" ? null : JSON.stringify(snapshot), {
        status: 200,
        headers: buildSecurityHeaders({
          "Content-Type": "application/json; charset=utf-8",
          ETag: `"${snapshot.hash}"`,
          "X-SDD-Revision": String(revision),
        }),
      });
    }

    if (decodedPath === "/api/events") {
      const pf = validateFilterParam(url.searchParams.get("project"));
      const inf = validateFilterParam(url.searchParams.get("initiative"));
      if (!pf.ok || !inf.ok) {
        return new Response(JSON.stringify({ error: "Invalid filter parameter" }), {
          status: 400,
          headers: buildSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" }),
        });
      }

      const encoder = new TextEncoder();
      let closed = false;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
      let debounceTimer: ReturnType<typeof setTimeout> | undefined;
      const watchers: fs.FSWatcher[] = [];

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (pollTimer) clearInterval(pollTimer);
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        if (debounceTimer) clearTimeout(debounceTimer);
        for (const w of watchers) {
          try {
            w.close();
          } catch {
            // Ignore close errors
          }
        }
        watchers.length = 0;
      };

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const initial = computeSnapshot(pf.value, inf.value);
          let clientHash = initial.hash;
          const sendEvent = (eventName: string, payload: unknown) => {
            if (closed) return;
            try {
              controller.enqueue(
                encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`),
              );
            } catch {
              cleanup();
            }
          };

          sendEvent("revision", { revision, hash: clientHash, generatedAt: initial.generatedAt });

          const checkForChange = () => {
            if (closed) return;
            const next = computeSnapshot(pf.value, inf.value);
            if (next.hash !== clientHash) {
              clientHash = next.hash;
              sendEvent("revision", { revision, hash: clientHash, generatedAt: next.generatedAt });
            }
          };

          const scheduleCheck = () => {
            if (closed) return;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(checkForChange, 120);
          };

          if (!options.disableFsWatch) {
            const watchTargets = [
              path.join(workspaceRoot, ".sdd/audit"),
              path.join(workspaceRoot, "data-products"),
              path.join(resolveRepoStateDir(workspaceRoot), "live"),
            ];
            for (const target of watchTargets) {
              if (!fs.existsSync(target)) continue;
              try {
                const w = fs.watch(target, { persistent: false }, scheduleCheck);
                w.on("error", () => {
                  // Fall back silently to bounded polling
                });
                watchers.push(w);
              } catch {
                // Polling fallback covers platforms where fs.watch is unavailable
              }
            }
          }

          pollTimer = setInterval(checkForChange, pollIntervalMs);
          keepaliveTimer = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              cleanup();
            }
          }, 15_000);
          req.signal.addEventListener("abort", () => {
            cleanup();
            try {
              controller.close();
            } catch {
              // Already closed
            }
          });
        },
        cancel() {
          cleanup();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: buildSecurityHeaders({
          "Content-Type": "text/event-stream; charset=utf-8",
          Connection: "keep-alive",
        }),
      });
    }

    return new Response(JSON.stringify({ error: "Not Found" }), {
      status: 404,
      headers: buildSecurityHeaders({ "Content-Type": "application/json; charset=utf-8" }),
    });
  };

  return {
    handler,
    bootstrapToken,
    sessionToken,
    getRevision: () => revision,
  };
}

/**
 * Starts the strictly loopback-only (`127.0.0.1`) read-only Factory Live UI server.
 */
export function startFactoryUiServer(options: FactoryUiServerOptions): RunningFactoryUiServer {
  const port = options.port ?? 4173;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port '${String(options.port)}'. Expected integer between 0 and 65535.`);
  }
  const ctx = createFactoryUiHandler(options);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    // Disable Bun's 10s default idle timeout so long-lived SSE (/api/events) streams stay connected cleanly.
    idleTimeout: 0,
    fetch: ctx.handler,
  });
  const boundPort = server.port ?? port;
  const url = `http://127.0.0.1:${boundPort}/`;
  const bootstrapUrl = `http://127.0.0.1:${boundPort}/?token=${ctx.bootstrapToken}`;
  return {
    port: boundPort,
    url,
    bootstrapUrl,
    bootstrapToken: ctx.bootstrapToken,
    sessionToken: ctx.sessionToken,
    stop: () => {
      server.stop(true);
    },
  };
}
