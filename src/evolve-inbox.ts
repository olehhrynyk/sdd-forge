import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveConfinedNoSymlink } from "./goal/spec.ts";
import { INBOX, isPrivateInboxPath, PRIVATE_INBOX } from "./private-inbox.ts";
import { detectPrivateNoteLeaks, rememberPrivateNote } from "./private-notes.ts";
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
  /** In `improvements/inbox/private/`, which Git ignores. */
  isPrivate?: boolean;
}

export interface AddInboxItemOptions {
  title: string;
  url?: string;
  text?: string;
  filePath?: string;
  stdinText?: string;
  tags?: string[];
  /** For a note about a team: it stays on this computer, and `evolve` never quotes it. */
  private?: boolean;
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

/** The text of a file in the inbox. Throws for a symlink: it could bring a private note, or any other file, among the public ones. */
export function readInboxFile(fullPath: string): string {
  const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${fullPath}`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** The files of one folder of the inbox, by name, without symlinks. Throws when the folder is one itself, or is in one. */
export function listInboxFolder(frameworkRoot: string, folder: string): string[] {
  if (!fs.existsSync(frameworkRoot)) return [];
  const dir = resolveConfinedNoSymlink(frameworkRoot, folder, "inbox");
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((ent) => ent.isFile() && !ent.name.startsWith(".")).map((ent) => ent.name).sort((a, b) => a.localeCompare(b));
}

function readInboxFileSummary(frameworkRoot: string, fullPath: string, inArchiveDir: boolean): InboxItemSummary {
  const raw = readInboxFile(fullPath);
  const fm = parseFrontmatter(raw);
  const filename = path.basename(fullPath);
  const idMatch = filename.match(/^(\d{3}|[0-9a-f]{7})-/);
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

  const relPath = path.relative(fs.realpathSync(frameworkRoot), fs.realpathSync(fullPath)).replaceAll(path.sep, "/");
  return {
    id,
    filename,
    relPath,
    isPrivate: isPrivateInboxPath(relPath),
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
 * Lists pending (and optionally archived) items in `improvements/inbox/` and its private folder.
 */
export function listInboxItems(
  frameworkRoot: string,
  opts?: { includeArchived?: boolean },
): InboxItemSummary[] {
  const read = (folder: string, isArchive: boolean) =>
    listInboxFolder(frameworkRoot, folder)
      .filter((name) => name.endsWith(".md"))
      .map((name) => readInboxFileSummary(frameworkRoot, path.join(frameworkRoot, folder, name), isArchive));
  const folders = [INBOX, PRIVATE_INBOX];
  return [
    ...folders.flatMap((folder) => read(folder, false)).filter((item) => item.status === "pending" || opts?.includeArchived),
    ...(opts?.includeArchived ? folders.flatMap((folder) => read(`${folder}/archive`, true)) : []),
  ];
}

/** System-level macOS root aliases that appear in os.tmpdir() paths and are not user symlinks. */
const SYSTEM_ROOT_ALIASES = new Set(["/var", "/tmp", "/etc"]);

/** Reads a `--file` source without following symlinks and refuses private sources when adding a public item. */
function readValidatedInboxSource(frameworkRoot: string, rawPath: string, allowPrivate: boolean): string {
  const abs = path.resolve(frameworkRoot, rawPath);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) throw new Error(`Inbox source file not found: ${abs}`);

  const isTargetPrivate = (candidate: string): boolean => {
    const privDir = path.join(frameworkRoot, PRIVATE_INBOX);
    const inPriv = fs.existsSync(privDir) && candidate.startsWith(fs.realpathSync.native(privDir) + path.sep);
    return inPriv || isPrivateInboxPath(candidate) || isPrivateInboxPath(abs);
  };

  if (st.isSymbolicLink()) {
    let realTarget: string | null = null;
    try {
      realTarget = fs.realpathSync.native(abs);
    } catch {
      realTarget = null;
    }
    if (!allowPrivate && realTarget && isTargetPrivate(realTarget)) {
      throw new Error(`Refused symlink inbox source: that file is in ${PRIVATE_INBOX}/, and this would make it public. Describe the problem in your own words, or add --private.`);
    }
    throw new Error(`Refused symlink inbox source file: ${abs}`);
  }

  // Reject any symlink directory component along the path (ignoring macOS /var, /tmp, /etc system aliases)
  const parsed = path.parse(abs);
  const segments = abs.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    if (i < segments.length - 1 && process.platform === "darwin" && SYSTEM_ROOT_ALIASES.has(cur)) continue;
    const segStat = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (segStat?.isSymbolicLink()) {
      let realTarget: string | null = null;
      try {
        realTarget = fs.realpathSync.native(abs);
      } catch {
        realTarget = null;
      }
      if (!allowPrivate && realTarget && isTargetPrivate(realTarget)) {
        throw new Error(`Refused symlink inbox source: that file is in ${PRIVATE_INBOX}/, and this would make it public. Describe the problem in your own words, or add --private.`);
      }
      throw new Error(`Refused symlink path component in inbox source: ${cur}`);
    }
  }

  const realParent = fs.realpathSync.native(path.dirname(abs));
  const canonicalTarget = path.join(realParent, path.basename(abs));
  if (!allowPrivate && isTargetPrivate(canonicalTarget)) {
    throw new Error(`Refused: that file is in ${PRIVATE_INBOX}/, and this would make it public. Describe the problem in your own words, or add --private.`);
  }

  // Open the validated canonical path with O_NOFOLLOW so a concurrent swap to a symlink cannot slip through
  const fd = fs.openSync(canonicalTarget, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) throw new Error(`Inbox source is not a regular file: ${abs}`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Adds a structured, secret-scanned, deduplicated note/thread to `improvements/inbox/` (IMP-009), or to its private folder.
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
    body = readValidatedInboxSource(frameworkRoot, opts.filePath, Boolean(opts.private));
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
  if (!opts.private) {
    const notes = existing.filter((item) => item.isPrivate).map((item) => rememberPrivateNote(item.filename, readInboxFile(path.join(frameworkRoot, item.relPath))));
    if (detectPrivateNoteLeaks(`${title}\n${body}`, notes, ["folder", "quote"]).length > 0) {
      throw new Error("Refused: this repeats a private note, and it would become public. Describe the problem in your own words, or add --private.");
    }
  }
  // That there is a private note about the same link says nothing against a public one
  for (const item of existing.filter((other) => opts.private || !other.isPrivate)) {
    if (canonicalUrl && item.canonicalUrl && item.canonicalUrl === canonicalUrl) {
      return { created: false, item, duplicateOf: item };
    }
    if (item.contentSha256 && item.contentSha256 === contentSha) {
      return { created: false, item, duplicateOf: item };
    }
  }

  const folder = opts.private ? PRIVATE_INBOX : INBOX;
  const inboxDir = resolveConfinedNoSymlink(frameworkRoot, folder, "inbox");
  fs.mkdirSync(inboxDir, { recursive: true });

  // From the content, so two branches never give different briefs the same id, and the same brief gets the same one
  const id = contentSha.slice(0, 7);
  const fullDest = resolveConfinedNoSymlink(frameworkRoot, `${folder}/${id}-${slugifyTitle(title)}.md`, "inbox");
  const tags = (opts.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const text = [
    "---",
    `id: ${JSON.stringify(id)}`,
    `title: ${JSON.stringify(title)}`,
    ...(opts.url ? [`source_url: ${JSON.stringify(opts.url.trim())}`] : []),
    ...(canonicalUrl ? [`canonical_url: ${JSON.stringify(canonicalUrl)}`] : []),
    `content_sha256: ${JSON.stringify(contentSha)}`,
    `tags: [${tags.map((t) => JSON.stringify(t)).join(", ")}]`,
    `captured_at: ${JSON.stringify(new Date().toISOString())}`,
    `status: "pending"`,
    "---",
    "",
    `# ${title}`,
    ...(canonicalUrl ? ["", `> **Source:** ${canonicalUrl}`] : []),
    "",
    body.trim(),
    "",
  ].join("\n");
  try {
    fs.writeFileSync(fullDest, text, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    const item = readInboxFileSummary(frameworkRoot, fullDest, false); // Added by someone else a moment ago
    return { created: false, item, duplicateOf: item };
  }

  const summary = readInboxFileSummary(frameworkRoot, fullDest, false);
  return { created: true, item: summary, warning };
}

/**
 * Archives a pending inbox item by moving it into `improvements/inbox/archive/`, a private one into the archive of the private folder
 * (automatically excluding it from future `gatherExternalEvidence()` runs).
 */
export function archiveInboxItem(frameworkRoot: string, idOrSlug: string): InboxItemSummary {
  const needle = idOrSlug.trim().toLowerCase();
  const pending = listInboxItems(frameworkRoot, { includeArchived: false });
  const matched =
    pending.find((i) => i.id.toLowerCase() === needle) ??
    pending.find((i) => i.filename.toLowerCase() === needle) ??
    pending.find((i) => i.filename.replace(/\.md$/i, "").toLowerCase() === needle) ??
    pending.find((i) => i.filename.replace(/^(?:\d+|[0-9a-f]{7})-/, "").replace(/\.md$/i, "").toLowerCase() === needle);

  if (!matched) {
    throw new Error(`Pending inbox item '${idOrSlug}' not found in improvements/inbox/.`);
  }

  return moveToArchive(frameworkRoot, matched.filename, Boolean(matched.isPrivate));
}

function moveToArchive(frameworkRoot: string, fileName: string, isPrivate: boolean): InboxItemSummary {
  const folder = isPrivate ? PRIVATE_INBOX : INBOX;
  const source = resolveConfinedNoSymlink(frameworkRoot, `${folder}/${fileName}`, "inbox");
  const target = resolveConfinedNoSymlink(frameworkRoot, `${folder}/archive/${fileName}`, "inbox archive");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(source, target);
  return readInboxFileSummary(frameworkRoot, target, true);
}

/** Puts a private note that has been used away. Never on a branch: there it would be public. */
export const archivePrivateNote = (frameworkRoot: string, fileName: string): InboxItemSummary => moveToArchive(frameworkRoot, fileName, true);
