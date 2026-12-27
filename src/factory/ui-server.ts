import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { commandHint } from "../framework.ts";
import { fingerprintGoalState, stateDirsOf } from "../goal/ui-view.ts";
import { locateRepoStateDir } from "./concurrency.ts";
import { resolveEvidenceArtifactById } from "./evidence-index.ts";
import {
  buildInspectorPayload,
  handleGateDecisionAction,
  handleRunLifecycleAction,
  parseBoundedJsonBody,
} from "./ui-actions.ts";
import { buildFactoryUiSnapshot, type FactoryUiSnapshot } from "./ui-model.ts";

export interface FactoryUiServerOptions {
  workspaceRoot: string;
  port?: number;
  /** Bound port enforced strictly on Host/Origin headers when set (auto-populated by `startFactoryUiServer`). */
  boundPort?: number;
  projectFilter?: string;
  initiativeFilter?: string;
  /** Opt-in operator CLI flag (`--control` / `--allow-actions`) enabling mutating POST control-plane endpoints. Default: false (strictly read-only). */
  controlEnabled?: boolean;
  /** Optional deterministic poll interval in ms for SSE mtime/hash fallback (default: 1500ms). */
  ssePollIntervalMs?: number;
  /** Disable fs.watch (useful in tests to exercise polling fallback deterministically). */
  disableFsWatch?: boolean;
  /** Optional custom tokens for deterministic tests. */
  bootstrapToken?: string;
  sessionToken?: string;
  controlToken?: string;
  /** Optional test hook for supervised run spawning (never exposed over HTTP). */
  spawnRunOverride?: (args: string[], cwd: string) => { pid: number; exited: Promise<number> };
}

export interface FactoryUiHandlerContext {
  handler: (req: Request) => Promise<Response> | Response;
  bootstrapToken: string;
  sessionToken: string;
  controlToken?: string;
  controlEnabled: boolean;
  setBoundPort: (port: number) => void;
  getRevision: () => number;
}

export interface RunningFactoryUiServer {
  port: number;
  url: string;
  bootstrapUrl: string;
  bootstrapToken: string;
  sessionToken: string;
  controlToken?: string;
  controlEnabled: boolean;
  stop: () => void;
}

const SESSION_COOKIE_NAME = "sdd_ui_session";
const SAFE_FILTER_RE = /^[a-zA-Z0-9._/-]{1,120}$/;
const ALLOWED_UI_MODULES = ["dag.js", "inspector.js", "qa-replay.js", "control.js", "spend.js", "problems.js", "goals.js"] as const;

function resolveAssetsDir(): string {
  return path.resolve(import.meta.dir, "../../assets/factory-ui");
}

function loadAsset(filename: "index.html" | "app.js" | "styles.css"): string {
  const full = path.join(resolveAssetsDir(), filename);
  return fs.readFileSync(full, "utf8");
}

function loadModuleAsset(name: (typeof ALLOWED_UI_MODULES)[number]): string | null {
  const full = path.join(resolveAssetsDir(), "modules", name);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full, "utf8");
}

function constantTimeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLoopbackHostHeader(hostHeader: string | null, expectedPort?: number): boolean {
  if (!hostHeader) return expectedPort === undefined;
  const trimmed = hostHeader.trim().toLowerCase();
  if (expectedPort !== undefined) {
    return (
      trimmed === `127.0.0.1:${expectedPort}` ||
      trimmed === `localhost:${expectedPort}` ||
      trimmed === `[::1]:${expectedPort}`
    );
  }
  return (
    /^127\.0\.0\.1(?::\d{1,5})?$/.test(trimmed) ||
    /^localhost(?::\d{1,5})?$/.test(trimmed) ||
    /^\[::1\](?::\d{1,5})?$/.test(trimmed)
  );
}

function isLoopbackOriginHeader(
  originHeader: string | null,
  expectedPort?: number,
  requirePresent = false,
): boolean {
  if (!originHeader) return !requirePresent;
  try {
    const u = new URL(originHeader);
    const isLoopbackHost =
      u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
    if (!isLoopbackHost || (u.protocol !== "http:" && u.protocol !== "https:")) return false;
    if (expectedPort !== undefined) {
      const effectivePort = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
      return effectivePort === expectedPort;
    }
    return true;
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

function buildSecurityHeaders(extra: Record<string, string> = {}, inlineScriptHash?: string): Headers {
  const scriptSrc = inlineScriptHash ? `'self' ${inlineScriptHash}` : "'self'";
  const h = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; script-src ${scriptSrc}; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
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
  const moduleSources = ALLOWED_UI_MODULES.map((m) => loadModuleAsset(m)).filter(
    (s): s is string => typeof s === "string",
  );

  const bootstrapScript = `window.__SDD_STATIC_SNAPSHOT__ = ${escapeJsonForInlineScript(snapshot)};`;
  const styleHash = sha256CspHash(css);
  const scriptHashes = [bootstrapScript, ...moduleSources, js].map((s) => sha256CspHash(s)).join(" ");
  const csp = `default-src 'none'; style-src ${styleHash}; script-src ${scriptHashes}; img-src data:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

  const inlinedScripts = [`<script>${bootstrapScript}</script>`, ...moduleSources.map((s) => `<script>${s}</script>`), `<script>${js}</script>`].join("");

  let rendered = htmlTemplate
    .replace("<!-- SDD_CSP_META -->", `<meta http-equiv="Content-Security-Policy" content="${csp}">`)
    .replace("<!-- SDD_CONTROL_BOOTSTRAP -->", "")
    .replace('<link rel="stylesheet" href="/styles.css">', `<style>${css}</style>`);
  for (const mod of ALLOWED_UI_MODULES) {
    rendered = rendered.replace(`<script src="/modules/${mod}"></script>`, "");
  }
  // As a function, because a text with "$&" in it would be read as a pattern
  return rendered.replace('<script src="/app.js"></script>', () => inlinedScripts);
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
    forOthers: true,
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
    <p>Run <code>${esc(commandHint("bun run ui"))}</code> (or <code>${esc(commandHint("bun run ui -- --open"))}</code>) in your terminal and open the full bootstrap URL printed there.</p>
  </main>
</body>
</html>`;
}

export function createFactoryUiHandler(options: FactoryUiServerOptions): FactoryUiHandlerContext {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const controlEnabled = Boolean(options.controlEnabled);
  // 16 random bytes (32 hex chars = 128 bits entropy) keeps the printed URL <= 65 chars so terminals never line-wrap/truncate it.
  const bootstrapToken = options.bootstrapToken ?? crypto.randomBytes(16).toString("hex");
  const sessionToken = options.sessionToken ?? crypto.randomBytes(32).toString("hex");
  // Independent 256-bit write capability held strictly in JS memory (never stored in cookies or re-served via GET)
  const controlToken = controlEnabled ? (options.controlToken ?? crypto.randomBytes(32).toString("hex")) : undefined;
  const pollIntervalMs = Math.max(100, options.ssePollIntervalMs ?? 1_500);
  let boundPort: number | undefined = options.boundPort;
  let bootstrapConsumed = false;
  let revision = 1;
  let lastKnownState = "";

  const renderLiveIndexHtml = (injectControlToken: boolean): { html: string; inlineHash?: string } => {
    const raw = loadAsset("index.html").replace("<!-- SDD_CSP_META -->", "");
    if (injectControlToken && controlToken) {
      const script = `window.__SDD_CONTROL_TOKEN__ = ${escapeJsonForInlineScript(controlToken)};`;
      const hash = sha256CspHash(script);
      const html = raw.includes("<!-- SDD_CONTROL_BOOTSTRAP -->")
        ? raw.replace("<!-- SDD_CONTROL_BOOTSTRAP -->", `<script>${script}</script>`)
        : raw.replace("</body>", `<script>${script}</script></body>`);
      return { html, inlineHash: hash };
    }
    return { html: raw.replace("<!-- SDD_CONTROL_BOOTSTRAP -->", "") };
  };

  // Where they are does not change while the server runs, and it takes a git command for each product
  let stateDirs: string[] | undefined;
  /** Of the snapshot, and of the files of goals and test runs, which can change without anything in the snapshot changing. */
  const computeSnapshot = (projectFilter?: string, initiativeFilter?: string): { snap: FactoryUiSnapshot; state: string } => {
    stateDirs ??= stateDirsOf(workspaceRoot);
    const files = fingerprintGoalState(stateDirs); // First, so that a change while the snapshot is made is noticed next time
    const snap = buildFactoryUiSnapshot(workspaceRoot, {
      projectFilter: projectFilter ?? options.projectFilter,
      initiativeFilter: initiativeFilter ?? options.initiativeFilter,
      controlEnabled,
    });
    const state = `${snap.hash}\n${files}`;
    if (lastKnownState && state !== lastKnownState) {
      revision++;
    }
    lastKnownState = state;
    return { snap, state };
  };

  const jsonResp = (status: number, body: unknown, extraHeaders?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status,
      headers: buildSecurityHeaders({ "Content-Type": "application/json; charset=utf-8", ...(extraHeaders ?? {}) }),
    });

  const handler = async (req: Request): Promise<Response> => {
    const isReadMethod = req.method === "GET" || req.method === "HEAD";
    const isWriteMethod = req.method === "POST";

    // 1. Strict HTTP method enforcement (read-only by default; POST allowed ONLY when operator passed --control)
    if (!isReadMethod && !(controlEnabled && isWriteMethod)) {
      return jsonResp(
        405,
        { error: controlEnabled ? "Method Not Allowed" : "Method Not Allowed (UI is strictly read-only)" },
        { Allow: controlEnabled ? "GET, HEAD, POST" : "GET, HEAD" },
      );
    }

    // 2. Loopback Host & Origin enforcement (blocks DNS rebinding & cross-origin CSRF; zero CORS)
    if (!isLoopbackHostHeader(req.headers.get("host"), boundPort)) {
      return jsonResp(403, { error: "Forbidden: non-loopback or mismatched Host header rejected" });
    }
    if (!isLoopbackOriginHeader(req.headers.get("origin"), boundPort, isWriteMethod)) {
      return jsonResp(403, { error: "Forbidden: cross-origin or missing Origin header rejected" });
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
      return jsonResp(400, { error: "Invalid path" });
    }

    // 3. One-time bootstrap authentication on `/` -> HttpOnly SameSite=Strict session cookie (+ one-time memory-only control token when --control is active)
    const cookies = parseCookies(req.headers.get("cookie"));
    const hasValidSession =
      typeof cookies[SESSION_COOKIE_NAME] === "string" &&
      constantTimeMatch(cookies[SESSION_COOKIE_NAME], sessionToken);

    if (!hasValidSession) {
      const providedToken = url.searchParams.get("token");
      if (decodedPath === "/" && providedToken) {
        if (req.method === "HEAD" || isPrefetchOrPreviewRequest(req)) {
          return new Response(null, { status: 204, headers: buildSecurityHeaders() });
        }
        if (!bootstrapConsumed && constantTimeMatch(providedToken, bootstrapToken)) {
          bootstrapConsumed = true;
          const cookieHeader = `${SESSION_COOKIE_NAME}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`;
          // In --control mode OR cross-site clicks, serve the shell directly on 200 so the one-time
          // memory-only control capability is injected strictly once and never re-served on subsequent GETs.
          if (controlEnabled || (req.headers.get("sec-fetch-site") ?? "").toLowerCase() === "cross-site") {
            const { html, inlineHash } = renderLiveIndexHtml(controlEnabled);
            return new Response(html, {
              status: 200,
              headers: buildSecurityHeaders(
                {
                  "Content-Type": "text/html; charset=utf-8",
                  "Set-Cookie": cookieHeader,
                },
                inlineHash,
              ),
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
          ? commandHint("This one-time bootstrap URL was already used (for example in another tab/browser). Open the root URL in that authenticated tab, or restart `bun run ui` to mint a fresh URL.")
          : reason === "invalid_or_truncated_token"
            ? commandHint("The bootstrap token did not match the running server (the URL may be from an older `bun run ui` process or truncated by terminal wrapping). Open the latest full URL printed by `bun run ui`.")
            : commandHint("Unauthorized: open the bootstrap URL printed by `bun run factory ui` to establish a local session.");

      const wantsHtml = decodedPath === "/" && (req.headers.get("accept") ?? "").includes("text/html");
      if (wantsHtml) {
        return new Response(req.method === "HEAD" ? null : renderUnauthorizedHtml(reason, message), {
          status: 401,
          headers: buildSecurityHeaders({ "Content-Type": "text/html; charset=utf-8" }),
        });
      }
      return jsonResp(401, { error: message, reason });
    }

    // 4. Control Plane POST endpoints (requires --control, exact loopback Origin, JSON body <= 16 KB, AND memory-only X-SDD-CSRF capability token)
    if (isWriteMethod) {
      const providedCsrf = req.headers.get("x-sdd-csrf") ?? "";
      if (!controlToken || !providedCsrf || !constantTimeMatch(providedCsrf, controlToken)) {
        return jsonResp(403, { error: "Forbidden: missing or invalid X-SDD-CSRF control capability token" });
      }
      const parsed = await parseBoundedJsonBody(req);
      if (!parsed.ok) {
        return jsonResp(parsed.status, { error: parsed.error });
      }

      const gateMatch = decodedPath.match(/^\/api\/gates\/([a-z0-9_]+)\/decision$/);
      if (gateMatch) {
        const res = await handleGateDecisionAction(workspaceRoot, gateMatch[1]!, parsed.data);
        if (res.status < 400) revision++;
        return jsonResp(res.status, res.body);
      }

      if (decodedPath === "/api/runs/start") {
        const res = await handleRunLifecycleAction(workspaceRoot, "start", parsed.data, {
          spawnOverride: options.spawnRunOverride,
        });
        if (res.status < 400) revision++;
        return jsonResp(res.status, res.body);
      }
      if (decodedPath === "/api/runs/resume") {
        const res = await handleRunLifecycleAction(workspaceRoot, "resume", parsed.data, {
          spawnOverride: options.spawnRunOverride,
        });
        if (res.status < 400) revision++;
        return jsonResp(res.status, res.body);
      }
      if (decodedPath === "/api/runs/pause") {
        const res = await handleRunLifecycleAction(workspaceRoot, "pause", parsed.data);
        if (res.status < 400) revision++;
        return jsonResp(res.status, res.body);
      }
      const cancelMatch = decodedPath.match(/^\/api\/runs\/([a-zA-Z0-9._-]+)\/cancel$/);
      if (cancelMatch) {
        const res = await handleRunLifecycleAction(workspaceRoot, "cancel", parsed.data, {
          runId: cancelMatch[1]!,
        });
        if (res.status < 400) revision++;
        return jsonResp(res.status, res.body);
      }

      return jsonResp(404, { error: "Not Found" });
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

    // 5. Strict allowlisted GET/HEAD routes (zero arbitrary filesystem serving)
    if (decodedPath === "/") {
      const { html } = renderLiveIndexHtml(false);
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

    if (decodedPath.startsWith("/modules/")) {
      const modName = decodedPath.slice("/modules/".length) as (typeof ALLOWED_UI_MODULES)[number];
      if ((ALLOWED_UI_MODULES as readonly string[]).includes(modName)) {
        const modJs = loadModuleAsset(modName);
        if (modJs !== null) {
          return new Response(req.method === "HEAD" ? null : modJs, {
            status: 200,
            headers: buildSecurityHeaders({ "Content-Type": "application/javascript; charset=utf-8" }),
          });
        }
      }
      return jsonResp(404, { error: "Not Found" });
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
        return jsonResp(400, { error: "Invalid filter parameter" });
      }
      const { snap: snapshot } = computeSnapshot(pf.value, inf.value);
      return new Response(req.method === "HEAD" ? null : JSON.stringify(snapshot), {
        status: 200,
        headers: buildSecurityHeaders({
          "Content-Type": "application/json; charset=utf-8",
          ETag: `"${snapshot.hash}"`,
          "X-SDD-Revision": String(revision),
        }),
      });
    }

    // Inspector read endpoints: /api/dag, /api/gates, /api/runs, /api/inspect/{spec,diff,pr}
    const inspectMap: Record<string, "dag" | "gates" | "runs" | "spec" | "diff" | "pr"> = {
      "/api/dag": "dag",
      "/api/gates": "gates",
      "/api/runs": "runs",
      "/api/inspect/spec": "spec",
      "/api/inspect/diff": "diff",
      "/api/inspect/pr": "pr",
    };
    const inspectKind = inspectMap[decodedPath];
    if (inspectKind) {
      const pf = validateFilterParam(url.searchParams.get("project"));
      const inf = validateFilterParam(url.searchParams.get("initiative"));
      if (!pf.ok || !inf.ok) {
        return jsonResp(400, { error: "Invalid filter parameter" });
      }
      const res = buildInspectorPayload(workspaceRoot, inspectKind, {
        projectId: pf.value ?? options.projectFilter,
        initiativeId: inf.value ?? options.initiativeFilter,
      });
      return jsonResp(res.status, res.body);
    }

    // Safe opaque-ID evidence endpoint (/api/evidence/:id) — never serves raw replay.html or trace.zip inline
    const evMatch = decodedPath.match(/^\/api\/evidence\/([a-f0-9]{16,32})$/);
    if (evMatch) {
      const resolved = resolveEvidenceArtifactById(workspaceRoot, evMatch[1]!);
      if (!resolved) {
        return jsonResp(404, { error: "Evidence artifact not found" });
      }
      if (resolved.entry.kind === "cast") {
        return jsonResp(200, {
          entry: resolved.entry,
          header: resolved.castHeader,
          events: resolved.castEvents ?? [],
        });
      }
      if (resolved.entry.kind === "playwright-trace") {
        return jsonResp(200, {
          entry: resolved.entry,
          inlineSupported: false,
          cliHint: resolved.entry.cliHint,
        });
      }
      if (resolved.entry.kind === "playwright-video") {
        const bytes = fs.readFileSync(resolved.absPath);
        return new Response(req.method === "HEAD" ? null : bytes, {
          status: 200,
          headers: buildSecurityHeaders({
            "Content-Type": "video/webm",
            "Content-Disposition": "inline",
            "Content-Length": String(bytes.byteLength),
          }),
        });
      }
      return jsonResp(404, { error: "Unsupported evidence kind" });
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
          const { snap: initial, state } = computeSnapshot(pf.value, inf.value);
          let clientState = state;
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

          sendEvent("revision", { revision, hash: initial.hash, generatedAt: initial.generatedAt });

          const checkForChange = () => {
            if (closed) return;
            const { snap: next, state } = computeSnapshot(pf.value, inf.value);
            if (state !== clientState) {
              clientState = state;
              sendEvent("revision", { revision, hash: next.hash, generatedAt: next.generatedAt });
            }
          };

          const scheduleCheck = () => {
            if (closed) return;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(checkForChange, 120);
          };

          if (!options.disableFsWatch) {
            const watchTargets: Array<{ target: string; recursive?: boolean; only?: RegExp }> = [
              { target: path.join(workspaceRoot, ".sdd/audit") },
              { target: path.join(workspaceRoot, "data-products") },
              { target: path.join(locateRepoStateDir(workspaceRoot), "live") },
              ...(stateDirs ?? []).flatMap((dir) => [
                { target: path.join(dir, "goals"), recursive: true, only: /state\.sqlite(-wal)?$/ },
                { target: dir, only: /^(tool-runs\.jsonl|goals)$/ },
              ]),
            ];
            for (const { target, recursive = false, only } of watchTargets) {
              if (!fs.existsSync(target)) continue; // Nothing is made here. The polling notices it once it is there
              try {
                const w = fs.watch(target, { persistent: false, recursive }, (_event, name) => {
                  if (!only || !name || only.test(name)) scheduleCheck();
                });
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
    controlToken,
    controlEnabled,
    setBoundPort: (p: number) => {
      boundPort = p;
    },
    getRevision: () => revision,
  };
}

/**
 * Starts the strictly loopback-only (`127.0.0.1`) Factory Live UI server
 * (read-only by default; pass `controlEnabled: true` via CLI `--control` for interactive actions).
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
  ctx.setBoundPort(boundPort);
  const url = `http://127.0.0.1:${boundPort}/`;
  const bootstrapUrl = `http://127.0.0.1:${boundPort}/?token=${ctx.bootstrapToken}`;
  return {
    port: boundPort,
    url,
    bootstrapUrl,
    bootstrapToken: ctx.bootstrapToken,
    sessionToken: ctx.sessionToken,
    controlToken: ctx.controlToken,
    controlEnabled: ctx.controlEnabled,
    stop: () => {
      server.stop(true);
    },
  };
}
