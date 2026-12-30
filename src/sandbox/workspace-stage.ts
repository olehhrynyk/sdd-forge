import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorktreesDir } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";
import { foldProtectedPath } from "../factory/scope-guard.ts";
import { isProcessAliveWithIdentity } from "../process-identity.ts";
import { findTrackedPrivateReconcilePaths, isPrivateReconcileFile, isPrivateReconcilePath } from "../reconcile/privacy.ts";
import { runCommand } from "../run-command.ts";
import { SAFE_GIT_CONFIG_FLAGS } from "./host-guard.ts";
import { enclosingRepository } from "./operator-registry.ts";

/**
 * A copy of a folder for a container to work in, and the careful way back. A checkout itself is never mounted: its `.git` leads
 * to the person's repository. What is in the copy before the container starts is written down here, in this program, and only
 * that is believed afterwards. The container can write whatever it likes into the copy, its `.git` included.
 */

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const CHUNK_BYTES = 1024 * 1024;
export const STAGE_LIMITS = { entries: 300_000, changedFileBytes: 64 * 1024 * 1024, changedBytes: 512 * 1024 * 1024 } as const;

const refuse = (message: string): never => {
  throw new RunError("check-failed", message);
};

// --- Reading what a container left --------------------------------------------------------------------------------------------

/** Opens an ordinary file and nothing else. Without `O_NONBLOCK` a named pipe would hold this program up for ever. */
function openRegular(file: string): { fd: number; stat: fs.Stats } {
  let fd: number;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return refuse(code === "ENOENT" ? `'${path.basename(file)}' does not exist.` : `'${path.basename(file)}' is not a regular file that can be read (${code ?? String(err)}).`);
  }
  const stat = fs.fstatSync(fd);
  if (stat.isFile()) return { fd, stat };
  fs.closeSync(fd);
  return refuse(`'${path.basename(file)}' is not a regular file.`);
}

/** For everything that comes out of a container: no symlink, no special file, and never more than `maxBytes`, whatever `stat` says. */
export function readRegularFileBounded(filePath: string, maxBytes: number): Buffer {
  const { fd, stat } = openRegular(filePath);
  try {
    const tooLarge = (): never => refuse(`'${path.basename(filePath)}' has more than the ${maxBytes} bytes that are allowed.`);
    if (stat.size > maxBytes) tooLarge();
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const part = Buffer.alloc(Math.min(CHUNK_BYTES, maxBytes + 1 - total));
      const read = fs.readSync(fd, part);
      if (read === 0) return Buffer.concat(parts);
      total += read;
      if (total > maxBytes) tooLarge();
      parts.push(part.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** The digest of an ordinary file, which is also written to `copyTo` when that is given. */
export function digestOf(file: string, copyTo?: string): { sha256: string; mode: number; size: number } {
  const { fd, stat } = openRegular(file);
  let out: number | undefined;
  try {
    if (copyTo !== undefined) out = fs.openSync(copyTo, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    const hash = new Bun.CryptoHasher("sha256");
    const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, Math.max(1, stat.size)));
    for (let read = fs.readSync(fd, chunk); read > 0; read = fs.readSync(fd, chunk)) {
      const part = chunk.subarray(0, read);
      hash.update(part);
      if (out !== undefined) for (let at = 0; at < read; ) at += fs.writeSync(out, part, at);
    }
    if (out !== undefined) fs.fchmodSync(out, stat.mode & 0o777);
    return { sha256: hash.digest("hex"), mode: stat.mode & 0o777, size: stat.size };
  } finally {
    if (out !== undefined) fs.closeSync(out);
    fs.closeSync(fd);
  }
}

// --- What is in a folder ----------------------------------------------------------------------------------------------------

export type ManifestEntry = { kind: "file"; mode: number; sha256: string } | { kind: "symlink"; target: string } | { kind: "dir" };
/** By the path from the top of the folder, with `/`. */
export type WorkspaceManifest = Map<string, ManifestEntry>;

export const isGitName = (name: string): boolean => foldProtectedPath(name) === ".git";

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|schema)$/i;
const LOCAL_SECRET_FILE_RE = /^(?:\.env(?:\..+)?|\.npmrc|\.netrc|\.pypirc|\.dockercfg|\.htpasswd|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|credentials(?:\.[^/]+)?\.json|.*service[-_]?account.*\.json|.*\.(?:pem|key|p12|pfx|jks))$/i;
const LOCAL_SECRET_DIR_NAMES = new Set([".aws", ".ssh", ".gnupg", ".kube", ".docker"]);

/** True for local credential/secret files that must NEVER enter a container unless explicitly tracked (non-.env). */
export function isLocalSecretPath(relPath: string): boolean {
  const parts = foldProtectedPath(relPath).split("/").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (LOCAL_SECRET_DIR_NAMES.has(part)) return true;
    if (i === parts.length - 1 && LOCAL_SECRET_FILE_RE.test(part) && !SAFE_ENV_TEMPLATE_RE.test(part)) return true;
  }
  return false;
}

/** Discovers git-ignored paths in `hostDir` (excluding `.sdd/initiatives/` needed by managed tasks) plus tracked paths. `isComplete`: git has answered both questions. */
export function inspectRepoVisibility(hostDir: string): { isRepo: boolean; isComplete: boolean; ignored: Set<string>; tracked: Set<string> } {
  const ignored = new Set<string>();
  const tracked = new Set<string>();
  const runGitRaw = (args: string[]): string | null => {
    const res = runCommand(["git", ...SAFE_GIT_CONFIG_FLAGS, ...args], { cwd: hostDir });
    return res.exitCode === 0 ? res.stdout.toString("utf8") : null;
  };
  const trackedOut = runGitRaw(["ls-files", "-z"]);
  if (trackedOut === null) return { isRepo: false, isComplete: false, ignored, tracked };
  for (const p of trackedOut.split("\0")) if (p) tracked.add(p.replace(/\/+$/, ""));
  const ignoredOut = runGitRaw(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
  if (ignoredOut !== null) {
    for (const raw of ignoredOut.split("\0")) {
      const p = raw.replace(/\/+$/, "");
      if (!p) continue;
      // `.sdd/initiatives/<id>/...` is locally excluded for managed direct-fix worktrees and required by agents
      if (p === ".sdd/initiatives" || p.startsWith(".sdd/initiatives/")) continue;
      ignored.add(p);
    }
  }
  return { isRepo: true, isComplete: ignoredOut !== null, ignored, tracked };
}

export function isExcludedPath(rel: string, ignored: ReadonlySet<string>, tracked: ReadonlySet<string>, fullPath?: string): boolean {
  // Values of reconciled data are for people, whether or not a `.gitignore` says so, and also when somebody has committed them or used --out
  if (isPrivateReconcileFile(rel, fullPath)) return true;
  if (ignored.has(rel)) return true;
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    if (ignored.has(parts.slice(0, i).join("/"))) return true;
  }
  // Never copy untracked local secret files (e.g. `.env`, `.npmrc`, `*.key`) into a container even if missing from `.gitignore`
  if (!tracked.has(rel) && isLocalSecretPath(rel)) return true;
  return false;
}

export type Found = { rel: string; abs: string; kind: "file" | "dir" | "symlink" | "special"; name: string };
/** Everything in a folder, a folder before what is in it. `into` says which folders to look at. */
export function* walk(top: string, into: (dir: Found) => boolean, rel = "", count = { entries: 0 }): Generator<Found> {
  for (const name of fs.readdirSync(path.join(top, rel)).sort()) {
    if (++count.entries > STAGE_LIMITS.entries) refuse(`${top} has more than ${STAGE_LIMITS.entries} files and folders.`);
    const abs = path.join(top, rel, name);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) continue; // Gone meanwhile
    const kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "special";
    const found: Found = { rel: rel ? `${rel}/${name}` : name, abs, kind, name };
    yield found;
    if (kind === "dir" && into(found)) yield* walk(top, into, found.rel, count);
  }
}
const isOutsideGit = ({ name }: Found): boolean => !isGitName(name);

/** What is in a folder now, without anything named `.git`. For a folder that a container is given as it is. */
export function captureManifest(top: string): WorkspaceManifest {
  const manifest: WorkspaceManifest = new Map();
  for (const found of walk(top, isOutsideGit)) {
    if (!isOutsideGit(found)) continue;
    if (found.kind === "dir") manifest.set(found.rel, { kind: "dir" });
    else if (found.kind === "symlink") manifest.set(found.rel, { kind: "symlink", target: fs.readlinkSync(found.abs) });
    else if (found.kind === "file") {
      const { sha256, mode } = digestOf(found.abs);
      manifest.set(found.rel, { kind: "file", mode, sha256 });
    }
  }
  return manifest;
}

const isSame = (a: ManifestEntry | undefined, b: ManifestEntry | undefined): boolean =>
  a !== undefined && b !== undefined && a.kind === b.kind &&
  (a.kind === "file" ? a.sha256 === (b as typeof a).sha256 && a.mode === (b as typeof a).mode : a.kind === "symlink" ? a.target === (b as typeof a).target : true);

/**
 * What of a folder is not as it was. Ordinary new files do not count (e.g. test caches),
 * EXCEPT newly created special files (FIFOs, sockets, devices) or newly created/changed symlinks,
 * which are ALWAYS reported so post-setup host reads can never deadlock or follow symlinks.
 */
export function changedSince(before: WorkspaceManifest, top: string): string[] {
  const now = captureManifest(top);
  const violations = new Set<string>(
    [...before].filter(([rel, entry]) => !isSame(entry, now.get(rel))).map(([rel]) => rel),
  );
  for (const found of walk(top, isOutsideGit)) {
    if (!isOutsideGit(found)) continue;
    if (found.kind === "special") {
      violations.add(found.rel);
    } else if (found.kind === "symlink") {
      const entry: ManifestEntry = { kind: "symlink", target: fs.readlinkSync(found.abs) };
      if (!isSame(before.get(found.rel), entry)) violations.add(found.rel);
    }
  }
  return [...violations];
}

// --- The copy ---------------------------------------------------------------------------------------------------------------

/** Some tools make their folders read-only, and then nothing in them can be deleted. */
export function removeTree(root: string): void {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    runCommand(["chmod", "-R", "u+rwX", root]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function copyTree(from: string, to: string, excluded: (rel: string, abs?: string) => boolean): WorkspaceManifest {
  const manifest: WorkspaceManifest = new Map();
  const enter = (found: Found): boolean => isOutsideGit(found) && !excluded(found.rel, found.abs);
  for (const found of walk(from, enter)) {
    if (!isOutsideGit(found) || excluded(found.rel, found.abs)) continue;
    const dest = path.join(to, found.rel);
    if (found.kind === "dir") {
      fs.mkdirSync(dest, { mode: 0o755 });
      manifest.set(found.rel, { kind: "dir" });
    } else if (found.kind === "symlink") {
      const target = fs.readlinkSync(found.abs);
      const leadsTo = path.relative(from, path.resolve(path.dirname(found.abs), target));
      if (path.isAbsolute(target) || leadsTo === ".." || leadsTo.startsWith(`..${path.sep}`)) {
        throw new RunError("settings", `The symlink '${found.rel}' leads out of ${from} (to '${target}'), so no container can have this folder. Replace it by what it leads to, or remove it.`);
      }
      fs.symlinkSync(target, dest);
      manifest.set(found.rel, { kind: "symlink", target });
    } else if (found.kind === "file") {
      const { sha256, mode } = digestOf(found.abs, dest);
      manifest.set(found.rel, { kind: "file", mode, sha256 });
    } // Sockets and pipes belong to a program that runs here
  }
  return manifest;
}

/** Without the settings of the person (signing, hooks, filters) and without variables that name another repository. */
export function ownGitEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));
  const who = { GIT_AUTHOR_NAME: "sdd", GIT_AUTHOR_EMAIL: "sdd@local", GIT_COMMITTER_NAME: "sdd", GIT_COMMITTER_EMAIL: "sdd@local" };
  return { ...own, ...who, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", ...extra };
}

/**
 * Gives the copy a repository of its own, so that `git diff` works in the container. Its only commit is what the work began
 * from, with its real id when the copy is of a whole repository. The objects are packed into it; nothing in it names the
 * repository they came from. Null: there is no such commit, and the copy as it is was committed.
 */
function initOwnGit(hostDir: string, work: string, root: string, baseRef: string, isReadOnly: boolean): string | null {
  const host = (args: string[], stdin?: string): string | null => {
    const res = runCommand(["git", ...SAFE_GIT_CONFIG_FLAGS, ...args], { cwd: hostDir, ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }) });
    return res.exitCode === 0 ? res.stdout.toString() : null;
  };
  const own = (args: string[], env?: Record<string, string>): string => {
    const res = runCommand(["git", ...SAFE_GIT_CONFIG_FLAGS, ...args], { cwd: work, env: ownGitEnv(env) });
    if (res.exitCode !== 0) throw new RunError("environment", `git ${args[0]} failed in the copy for the container: ${res.stderr.toString().trim()}`);
    return res.stdout.toString().trim();
  };
  const baseSha = host(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`])?.trim();
  const format = host(["rev-parse", "--show-object-format"])?.trim() || "sha1";
  own(["init", "-q", "--template=", "-b", "work", `--object-format=${format}`, "."]);
  for (const [key, value] of [["user.name", "sdd"], ["user.email", "sdd@local"], ["maintenance.auto", "false"], ["gc.auto", "0"]]) own(["config", key, value]);

  const imported = ((): string | null => {
    const prefix = host(["rev-parse", "--show-prefix"])?.trim().replace(/\/$/, "");
    if (!baseSha || prefix === undefined) return null;
    const tree = host(["rev-parse", "--verify", "--quiet", `${baseSha}:${prefix}`])?.trim();
    if (!tree) return null; // The folder is newer than the commit
    // Never pack host Git objects into the container if the committed tree contains tracked private reconciliation files
    const trackedPrivate = findTrackedPrivateReconcilePaths(hostDir, baseSha).filter((p) => !prefix || p === prefix || p.startsWith(`${prefix}/`));
    if (trackedPrivate.length > 0) return null;
    const listed = prefix
      ? [tree, ...(host(["ls-tree", "--full-tree", "-r", "-t", tree]) ?? "").split("\n").flatMap((line) => (/^\d+ (?:blob|tree) ([0-9a-f]+)\t/.exec(line) ?? []).slice(1))]
      : (host(["rev-list", "--objects", "--no-walk", baseSha]) ?? "").split("\n").map((line) => line.split(" ")[0]).filter(Boolean);
    if (host(["pack-objects", "-q", path.join(work, ".git/objects/pack/pack")], `${listed.join("\n")}\n`) === null) return null;
    if (prefix) return own(["commit-tree", tree, "-m", `What the work began from (${baseSha})`]);
    fs.writeFileSync(path.join(work, ".git/shallow"), `${baseSha}\n`); // Its parents are not here
    return baseSha;
  })();
  if (imported) {
    own(["update-ref", "refs/heads/work", imported]);
    own(["read-tree", imported]);
  }
  if (!imported) {
    own(["add", "-A"]);
    own(["commit", "-q", "--allow-empty", "-m", "The files as they were"]);
  } else if (isReadOnly) {
    // A reviewer cannot write to the repository, so it already knows the files as they are now: as a tree, and as new files in `git diff`
    const index = { GIT_INDEX_FILE: path.join(root, "now.index") };
    own(["read-tree", imported], index);
    own(["add", "-A"], index);
    own(["write-tree"], index);
    own(["add", "-A", "-N"]);
  }
  return imported;
}

const STAGE_PREFIX = "sbx-stage-";
const QUARANTINED = "QUARANTINED.txt";

export interface SyncedFiles {
  added: string[];
  modified: string[];
  deleted: string[];
}

export interface StagedWorkspace {
  root: string;
  /** What becomes `/work`. */
  workDir: string;
  /** What becomes `/run/sdd-out`, for what the command leaves next to the project. Empty at first. */
  outDir: string;
  manifest: WorkspaceManifest;
  /** The commit that `git diff` in the copy compares with. Null: the copy as it was. */
  baseSha: string | null;
  /**
   * Takes over what the container changed: ordinary files that were added, changed or deleted, and nothing else. All of it is
   * looked at before the first file is written, so a refusal changes nothing. Call it only once the container is surely gone.
   */
  syncBack: () => SyncedFiles;
  /** Does nothing to a copy that was put into quarantine. */
  cleanup: () => void;
  /** Keeps the copy, because a container may still write to it. Returns where it is. */
  quarantine: (why: string) => string;
}

/** `readOnly`: for a reviewer, whose copy also knows the files as they are now as a git tree. */
export function stageContainerWorkspace(opts: { workDir: string; readOnly?: boolean; baseSha?: string; requireCompleteGit?: boolean }): StagedWorkspace {
  const hostDir = fs.realpathSync(path.resolve(opts.workDir));
  const root = path.join(fs.realpathSync(resolveWorktreesDir()), `${STAGE_PREFIX}${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  if (root.startsWith(`${hostDir}${path.sep}`)) throw new RunError("settings", `The folder for worktrees is inside of ${hostDir}, so a copy of it would contain itself. Set SDD_GLOBAL_STATE_DIR to another place.`);
  const work = path.join(root, "work");
  const outDir = path.join(root, "out");
  let isKept = false;
  const cleanup = () => {
    if (!isKept) removeTree(root);
  };
  try {
    for (const dir of [root, outDir]) fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdirSync(work, { mode: 0o755 });
    const { isComplete, ignored, tracked } = inspectRepoVisibility(hostDir);
    if (opts.requireCompleteGit && !isComplete && enclosingRepository(hostDir)) {
      throw new RunError("environment", `Git cannot say which files of ${hostDir} it tracks and ignores, so nobody knows which of them may be sent to another computer. Nothing was sent.`);
    }
    const isExcluded = (rel: string, abs?: string) => (opts.requireCompleteGit && isLocalSecretPath(rel)) || isExcludedPath(rel, ignored, tracked, abs);
    const manifest = copyTree(hostDir, work, isExcluded);
    const baseSha = initOwnGit(hostDir, work, root, opts.baseSha ?? "HEAD", opts.readOnly === true);
    return {
      root, workDir: work, outDir, manifest, baseSha, cleanup,
      syncBack: () => {
        if (isKept || opts.readOnly) throw new RunError("environment", `Nothing is taken over from ${root}: it is ${isKept ? "in quarantine" : "read-only"}.`);
        return syncTree(work, hostDir, manifest, isExcluded);
      },
      quarantine: (why) => {
        isKept = true;
        fs.writeFileSync(path.join(root, QUARANTINED), `${new Date().toISOString()} ${why}\nRemove this folder once the container is gone.\n`);
        return root;
      },
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** The copies of programs that were killed. Their containers have to be removed first. */
export function removeLeftStages(isAlive: (pid: number) => boolean = isProcessAliveWithIdentity): void {
  const dir = resolveWorktreesDir();
  for (const name of fs.readdirSync(dir)) {
    const [, pid] = new RegExp(`^${STAGE_PREFIX}(\\d+)-[0-9a-f]+$`).exec(name) ?? [];
    const root = path.join(dir, name);
    if (pid && !isAlive(Number(pid)) && fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() && !fs.existsSync(path.join(root, QUARANTINED))) removeTree(root);
  }
}

// --- The way back -------------------------------------------------------------------------------------------------------------

/** Never setuid, setgid or writable for others. */
const plainMode = (mode: number): number => (mode & 0o111 ? 0o755 : 0o644);

/** What is at a path here. Null when nothing is; refused when a folder on the way is not an ordinary one. */
function entryAt(top: string, rel: string): ManifestEntry | null {
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    const stat = fs.lstatSync(path.join(top, ...parts.slice(0, i)), { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isDirectory()) return stat.isSymbolicLink() ? refuse(`'${parts.slice(0, i).join("/")}' is a symlink here, so nothing is written through it.`) : null;
  }
  const abs = path.join(top, rel);
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return { kind: "symlink", target: fs.readlinkSync(abs) };
  if (stat.isDirectory()) return { kind: "dir" };
  const { sha256, mode } = digestOf(abs);
  return { kind: "file", mode, sha256 };
}

/** Also for what came back from another computer: `work` is a new folder then, with what was in the archive (`remote-node.ts`). */
export function syncTree(work: string, hostDir: string, before: WorkspaceManifest, isExcluded: (rel: string, abs?: string) => boolean): SyncedFiles {
  const seen: WorkspaceManifest = new Map();
  const changed: string[] = [];
  let changedBytes = 0;
  // The repository at the top is ours and thrown away. Another one would be used by git here
  for (const found of walk(work, ({ rel }) => rel !== ".git")) {
    const { rel, abs, kind } = found;
    if (rel === ".git") continue;
    // A comparison in the container makes these too. They end with it
    if (isPrivateReconcileFile(rel, abs)) continue;
    const old = before.get(rel);
    if (isGitName(found.name) || (!old && /[\r\n\\]/.test(rel))) refuse(`The container made '${rel}', a name that is not taken over.`);
    if (!old && (isExcluded(rel, abs) || isLocalSecretPath(rel))) refuse(`The container wrote '${rel}', which is an excluded local secret or ignored path and is not taken over.`);
    if (kind === "special") refuse(`The container made '${rel}', which is neither a file nor a folder.`);
    if (kind === "symlink") {
      const now: ManifestEntry = { kind, target: fs.readlinkSync(abs) };
      if (!isSame(old, now)) refuse(`The container made or changed the symlink '${rel}'. Symlinks are not taken over.`);
      seen.set(rel, now);
    } else if (kind === "dir") seen.set(rel, { kind });
    else if (kind === "file") {
      const { sha256, mode, size } = digestOf(abs);
      const isExecutable = (m: number) => (m & 0o111) !== 0;
      const isUnchanged = old?.kind === "file" && old.sha256 === sha256 && isExecutable(old.mode) === isExecutable(mode);
      seen.set(rel, { kind, mode, sha256 });
      if (isUnchanged) continue;
      changedBytes += size;
      if (size > STAGE_LIMITS.changedFileBytes || changedBytes > STAGE_LIMITS.changedBytes) refuse(`The container wrote too much to take over ('${rel}' has ${size} bytes).`);
      changed.push(rel);
    }
  }
  const deleted = [...before].filter(([rel, old]) => old.kind !== "dir" && seen.get(rel)?.kind !== old.kind).map(([rel]) => rel);

  // Somebody may have worked here meanwhile. Their change is not written over
  const writes: string[] = [];
  for (const rel of changed) {
    const here = entryAt(hostDir, rel);
    const now = seen.get(rel)!;
    if (here?.kind === "file" && now.kind === "file" && here.sha256 === now.sha256 && plainMode(here.mode) === plainMode(now.mode)) continue; // Already so
    const old = before.get(rel);
    if (here === null ? old !== undefined && old.kind !== "dir" : !isSame(old, here)) refuse(`'${rel}' was changed here while the container worked on its copy, so nothing was taken over.`);
    writes.push(rel);
  }
  const removals = deleted.filter((rel) => {
    const here = entryAt(hostDir, rel);
    if (here !== null && !isSame(before.get(rel), here)) refuse(`'${rel}' was changed here while the container deleted it, so nothing was taken over.`);
    return here !== null;
  });

  for (const rel of removals) fs.rmSync(path.join(hostDir, rel));
  // The deepest first. One that still has something in it, for example what git ignores, stays
  for (const [rel, old] of [...before].reverse()) {
    if (old.kind !== "dir" || seen.get(rel)?.kind === "dir" || entryAt(hostDir, rel)?.kind !== "dir") continue;
    if (fs.readdirSync(path.join(hostDir, rel)).length === 0) fs.rmdirSync(path.join(hostDir, rel));
  }
  for (const rel of writes) {
    const data = readRegularFileBounded(path.join(work, rel), STAGE_LIMITS.changedFileBytes);
    const dest = path.join(hostDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    entryAt(hostDir, rel); // Throws when a folder on the way is a symlink
    const mode = plainMode((seen.get(rel) as { mode: number }).mode);
    const tmp = path.join(path.dirname(dest), `.sdd-sync-${crypto.randomBytes(6).toString("hex")}`);
    const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, dest);
  }
  const isNew = (rel: string) => before.get(rel)?.kind !== "file";
  return { added: changed.filter(isNew), modified: changed.filter((rel) => !isNew(rel)), deleted: deleted.filter((rel) => !changed.includes(rel)) };
}
