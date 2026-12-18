import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scanContentForSecrets } from "./secret-scanner.ts";

export interface InboxItemSummary {
  id: string;
  filename: string;
  relPath: string;
  status: "pending" | "archived" | "processed";
  title: string;
  sourceUrl?: string;
  canonicalUrl?: string;
  contentSha256?: string;
  tags: string[];
  capturedAt?: string;
}

export interface AddInboxItemOptions {
  title: string;
  url?: string;
  text?: string;
  filePath?: string;
  stdinText?: string;
  tags?: string[];
}

export interface AddInboxItemResult {
  created: boolean;
  item: InboxItemSummary;
  duplicateOf?: InboxItemSummary;
  warning?: string;
}

const TRACKING_PARAMS = new Set([
  "s",
  "t",
  "ref",
  "ref_src",
  "ref_url",
  "fbclid",
  "igshid",
  "si",
  "mc_cid",
  "mc_eid",
]);

const X_HOST_ALIASES = new Set(["twitter.com", "www.twitter.com", "mobile.twitter.com", "mobile.x.com", "www.x.com"]);

function slugifyTitle(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 56) || "note"
  );
}

/**
 * Validates and canonicalizes an http(s) URL for inbox deduplication (IMP-009).
 * Normalizes twitter.com/mobile.x.com -> x.com, strips tracking query params & trailing slashes.
 */
export function canonicalizeInboxUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme '${parsed.protocol}' (only http: and https: are allowed).`);
  }

  let host = parsed.hostname.toLowerCase();
  if (X_HOST_ALIASES.has(host)) {
    host = "x.com";
  }

  const keptParams: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lk = k.toLowerCase();
    if (lk.startsWith("utm_") || TRACKING_PARAMS.has(lk)) continue;
    keptParams.push([k, v]);
  }
  keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

  const cleanPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
  const query = keptParams.length > 0 ? `?${new URLSearchParams(keptParams).toString()}` : "";
  const portPart = parsed.port ? `:${parsed.port}` : "";
  return `${parsed.protocol}//${host}${portPart}${cleanPath}${query}`;
}

export function computeNormalizedContentHash(body: string): string {
  const norm = body.replace(/\r\n/g, "\n").trim();
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 24);
}

function parseFrontmatter(raw: string): Record<string, unknown> {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  try {
    return (Bun.YAML.parse(m[1]) as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

function readInboxFileSummary(frameworkRoot: string, fullPath: string, inArchiveDir: boolean): InboxItemSummary {
  const raw = fs.readFileSync(fullPath, "utf8");
  const fm = parseFrontmatter(raw);
  const filename = path.basename(fullPath);
  const idMatch = filename.match(/^(\d{3})-/);
  const id = String(fm.id ?? idMatch?.[1] ?? filename.replace(/\.md$/i, ""));
  const rawStatus = String(fm.status ?? (inArchiveDir ? "archived" : "pending")).toLowerCase();
  const status: InboxItemSummary["status"] =
    inArchiveDir || rawStatus === "archived"
      ? "archived"
      : rawStatus === "processed"
        ? "processed"
        : "pending";
  const headingMatch = raw.match(/^#\s+(.+)$/m);
  const title = String(fm.title ?? headingMatch?.[1] ?? filename.replace(/\.md$/i, ""));
  const tags = Array.isArray(fm.tags) ? fm.tags.map(String) : [];

  return {
    id,
    filename,
    relPath: path.relative(frameworkRoot, fullPath).replaceAll(path.sep, "/"),
    status,
    title,
    sourceUrl: typeof fm.source_url === "string" ? fm.source_url : undefined,
    canonicalUrl: typeof fm.canonical_url === "string" ? fm.canonical_url : undefined,
    contentSha256: typeof fm.content_sha256 === "string" ? fm.content_sha256 : undefined,
    tags,
    capturedAt: typeof fm.captured_at === "string" ? fm.captured_at : undefined,
  };
}

/**
 * Lists pending (and optionally archived) items in `improvements/inbox/`.
 */
export function listInboxItems(
  frameworkRoot: string,
  opts?: { includeArchived?: boolean },
): InboxItemSummary[] {
  const inboxDir = path.join(frameworkRoot, "improvements/inbox");
  const out: InboxItemSummary[] = [];

  if (fs.existsSync(inboxDir)) {
    for (const ent of fs.readdirSync(inboxDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isFile() || !ent.name.endsWith(".md") || ent.name.startsWith(".")) continue;
      const summary = readInboxFileSummary(frameworkRoot, path.join(inboxDir, ent.name), false);
      if (summary.status === "pending" || opts?.includeArchived) {
        out.push(summary);
      }
    }
  }

  if (opts?.includeArchived) {
    const archiveDir = path.join(inboxDir, "archive");
    if (fs.existsSync(archiveDir)) {
      for (const ent of fs.readdirSync(archiveDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!ent.isFile() || !ent.name.endsWith(".md") || ent.name.startsWith(".")) continue;
        out.push(readInboxFileSummary(frameworkRoot, path.join(archiveDir, ent.name), true));
      }
    }
  }

  return out;
}

/**
 * Adds a structured, secret-scanned, deduplicated note/thread to `improvements/inbox/` (IMP-009).
 */
export function addInboxItem(frameworkRoot: string, opts: AddInboxItemOptions): AddInboxItemResult {
  const title = opts.title?.trim();
  if (!title) {
    throw new Error("evolve inbox add requires --title \"<title>\".");
  }

  const inputSourcesCount = [
    opts.text !== undefined,
    opts.filePath !== undefined,
    opts.stdinText !== undefined,
  ].filter(Boolean).length;
  if (inputSourcesCount > 1) {
    throw new Error("Specify at most one content source: --text, --file, or --stdin (mutually exclusive).");
  }

  let body = "";
  if (opts.text !== undefined) {
    body = opts.text;
  } else if (opts.filePath !== undefined) {
    const fullSrc = path.resolve(frameworkRoot, opts.filePath);
    if (!fs.existsSync(fullSrc)) {
      throw new Error(`Inbox source file not found: ${fullSrc}`);
    }
    body = fs.readFileSync(fullSrc, "utf8");
  } else if (opts.stdinText !== undefined) {
    body = opts.stdinText;
  }

  const canonicalUrl = opts.url ? canonicalizeInboxUrl(opts.url) : undefined;
  if (!body.trim() && !canonicalUrl) {
    throw new Error("Provide content via --text, --file, or --stdin (or at least --url).");
  }

  let warning: string | undefined;
  if (!body.trim() && canonicalUrl) {
    warning = "URL-only capture has limited Arena evidence; paste key thread/article excerpts for higher Arena scores.";
    body = `Source link captured for review: ${canonicalUrl}\n\n*(Add key takeaways or thread excerpts here before running \`bun run evolve scout\`.)*`;
  }

  // Secret scan BEFORE writing (blocks leaked API keys, tokens, private keys, or inline DB passwords)
  const combinedToScan = `${title}\n${opts.url ?? ""}\n${body}`;
  const secretFindings = scanContentForSecrets("improvements/inbox/(pending)", combinedToScan);
  if (secretFindings.length > 0) {
    const summary = secretFindings.map((f) => `[${f.rule}] ${f.message}`).join("; ");
    throw new Error(`Refused inbox capture — secret scanner blocked paste: ${summary}`);
  }

  const contentSha = computeNormalizedContentHash(body);

  // Deduplicate across both pending inbox/ and inbox/archive/
  const existing = listInboxItems(frameworkRoot, { includeArchived: true });
  for (const item of existing) {
    if (canonicalUrl && item.canonicalUrl && item.canonicalUrl === canonicalUrl) {
      return { created: false, item, duplicateOf: item };
    }
    if (item.contentSha256 && item.contentSha256 === contentSha) {
      return { created: false, item, duplicateOf: item };
    }
  }

  const inboxDir = path.join(frameworkRoot, "improvements/inbox");
  fs.mkdirSync(inboxDir, { recursive: true });

  // Compute next numeric sequence across inbox/ + archive/ and allocate atomically via wx
  let maxSeq = 0;
  for (const item of existing) {
    const m = item.filename.match(/^(\d+)-/);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }

  const slug = slugifyTitle(title);
  const tags = (opts.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const capturedAt = new Date().toISOString();

  let chosenSeq = maxSeq + 1;
  let fullDest = "";
  let idStr = "";
  let filename = "";

  for (let attempt = 0; attempt < 50; attempt++) {
    idStr = String(chosenSeq).padStart(3, "0");
    filename = `${idStr}-${slug}.md`;
    fullDest = path.join(inboxDir, filename);

    const fmLines = [
      "---",
      `id: ${JSON.stringify(idStr)}`,
      `title: ${JSON.stringify(title)}`,
      ...(opts.url ? [`source_url: ${JSON.stringify(opts.url.trim())}`] : []),
      ...(canonicalUrl ? [`canonical_url: ${JSON.stringify(canonicalUrl)}`] : []),
      `content_sha256: ${JSON.stringify(contentSha)}`,
      `tags: [${tags.map((t) => JSON.stringify(t)).join(", ")}]`,
      `captured_at: ${JSON.stringify(capturedAt)}`,
      `status: "pending"`,
      "---",
      "",
      `# ${title}`,
      ...(canonicalUrl ? ["", `> **Source:** ${canonicalUrl}`] : []),
      "",
      body.trim(),
      "",
    ];

    try {
      fs.writeFileSync(fullDest, fmLines.join("\n"), { encoding: "utf8", flag: "wx" });
      break;
    } catch (err: any) {
      if (err?.code === "EEXIST") {
        chosenSeq++;
        continue;
      }
      throw err;
    }
  }

  const summary = readInboxFileSummary(frameworkRoot, fullDest, false);
  return { created: true, item: summary, warning };
}

/**
 * Archives a pending inbox item by moving it into `improvements/inbox/archive/`
 * (automatically excluding it from future `gatherExternalEvidence()` runs).
 */
export function archiveInboxItem(frameworkRoot: string, idOrSlug: string): InboxItemSummary {
  const needle = idOrSlug.trim().toLowerCase();
  const pending = listInboxItems(frameworkRoot, { includeArchived: false });
  const matched =
    pending.find((i) => i.id.toLowerCase() === needle) ??
    pending.find((i) => i.filename.toLowerCase() === needle) ??
    pending.find((i) => i.filename.replace(/\.md$/i, "").toLowerCase() === needle) ??
    pending.find((i) => i.filename.replace(/^\d+-/, "").replace(/\.md$/i, "").toLowerCase() === needle);

  if (!matched) {
    throw new Error(`Pending inbox item '${idOrSlug}' not found in improvements/inbox/.`);
  }

  const srcFull = path.join(frameworkRoot, matched.relPath);
  const archiveDir = path.join(frameworkRoot, "improvements/inbox/archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  const destFull = path.join(archiveDir, matched.filename);
  fs.renameSync(srcFull, destFull);

  return readInboxFileSummary(frameworkRoot, destFull, true);
}
