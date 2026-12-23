/**
 * Reads contract files as they were at an earlier commit, so nobody has to unpack an old version by hand.
 * It only runs `git`, and only commands that read.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openOutputFile, readOutputFile } from "../output-file.ts";

export class GitError extends Error {}

export interface OldVersion {
  /** The place of `target` in the old version. Nothing is there when it did not exist yet. */
  path: string;
  /** Such as `1a2b3c4, where this branch left origin/main`. */
  label: string;
  remove: () => void;
}

/** Its output goes through a file, because Bun now and then loses what comes through a pipe. An empty list of old files would read as "all new". */
function git(cwd: string, args: string[], input?: string): Buffer {
  const output = openOutputFile();
  try {
    const piped = execFileSync("git", args, { cwd, input, maxBuffer: 1 << 30, stdio: ["pipe", output ?? "pipe", "pipe"] });
    return output === null ? piped : readOutputFile(output);
  } finally {
    if (output !== null) fs.closeSync(output);
  }
}
const line = (cwd: string, args: string[]) => git(cwd, args).toString("utf8").trim();

/** Writes the YAML and JSON files under `target` to a temporary folder, as they were where the branch left `ref`. */
export function readOldVersion(ref: string, target: string): OldVersion {
  const cwd = fs.statSync(target).isDirectory() ? target : path.dirname(target);
  let root: string;
  try {
    root = fs.realpathSync(line(cwd, ["rev-parse", "--show-toplevel"]));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new GitError("--since needs Git, and it was not found.");
    throw new GitError("--since needs a Git repository.");
  }
  let commit: string;
  try {
    commit = line(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  } catch {
    throw new GitError(`Git does not know '${ref}' here. Fetch it first, or name another branch or commit.`);
  }
  let label = `${commit.slice(0, 7)} (${ref})`;
  try {
    // What others added to the branch since then would look as if it was removed here.
    commit = line(cwd, ["merge-base", commit, "HEAD"]);
    label = `${commit.slice(0, 7)}, where this branch left ${ref}`;
  } catch {
    // A shallow clone does not know the common commit. CI then has the branch merged already.
  }

  const inside = path.relative(root, target).split(path.sep).join("/");
  /** What is missing from an answer would look as if it had not been there, and then nothing can break. */
  const incomplete = (what: string) => new GitError(`Git did not return ${what} completely. Run it again.`);
  const listing = git(root, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...(inside ? [`:(literal)${inside}`] : [])]).toString("utf8");
  if (listing !== "" && !listing.endsWith("\0")) throw incomplete("the list of old files");
  const files = listing
    .split("\0")
    .flatMap((entry) => {
      const [, blob, name] = /^100\d{3} blob (\w+)\t(.+)$/s.exec(entry) ?? [];
      return blob && name && /\.(?:ya?ml|json)$/i.test(name) ? [{ blob, name }] : [];
    });

  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "data-product-")));
  const remove = () => fs.rmSync(folder, { recursive: true, force: true });
  try {
    // The answer has `<blob> blob <size>` and a line break before each file, and a line break after it.
    const answer = files.length > 0 ? git(root, ["cat-file", "--batch"], files.map((f) => `${f.blob}\n`).join("")) : Buffer.alloc(0);
    let at = 0;
    for (const { blob, name } of files) {
      const start = answer.indexOf(10, at) + 1;
      const [found, , bytes] = answer.toString("utf8", at, start).trim().split(" ");
      const size = Number(bytes);
      if (found !== blob || answer[start + size] !== 10) throw incomplete(`the old version of ${name}`);
      at = start + size + 1;
      const full = path.resolve(folder, name);
      if (!full.startsWith(folder + path.sep)) continue;
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, answer.subarray(start, start + size));
    }
  } catch (err) {
    remove();
    throw err;
  }
  return { path: path.join(folder, inside), label, remove };
}
