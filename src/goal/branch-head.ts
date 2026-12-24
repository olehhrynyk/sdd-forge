import path from "node:path";
import { assertOnBranch, branchOf, exactOutput, isSameRecord, readInside, some, statInside, WITHOUT_HOOKS, withFreshIndex } from "../factory/leftovers.ts";
import { RunError } from "../factory/problems.ts";
import { runCommand } from "../run-command.ts";
import { CHECKPOINT_TASK, type GoalStore } from "./store.ts";
import type { PendingEditRecord } from "./types.ts";

/**
 * How the branch of a group goes on, and how the coordinator knows its own commits again. Who a commit says it is from
 * proves nothing, so everything that it is about to commit or merge is saved in `pending_edits` first. After a crash the
 * branch is accepted only at the saved head, or one step after it when that step is exactly what was saved.
 */

function tryGit(cwd: string, ...args: string[]): string | null {
  const proc = runCommand(["git", ...args], { cwd });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : null;
}
function git(cwd: string, ...args: string[]): string {
  const out = tryGit(cwd, ...args);
  if (out === null) throw new RunError("environment", `git ${args.join(" ")} failed in ${cwd}.`);
  return out;
}
const parentsOf = (cwd: string, sha: string): string[] => git(cwd, "show", "-s", "--format=%P", sha).split(" ").filter(Boolean);
const treeOf = (cwd: string, sha: string): string => git(cwd, "rev-parse", "--verify", `${sha}^{tree}`);

/** What differs, by the path from the top of the repository: `<mode> <mode> <blob> <blob> <status>`. */
function parseRaw(raw: string): Map<string, string> {
  const fields = raw.split("\0");
  const changes = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) changes.set(fields[i + 1], fields[i]);
  return changes;
}
const RAW = ["--raw", "--no-renames", "--no-abbrev", "-z"];
const treeChanges = (cwd: string, from: string, to: string) => parseRaw(exactOutput(cwd, ["diff-tree", "-r", ...RAW, from, to]).toString());
/** What the index of the folder has otherwise than `from`. Files that are hidden from `git status` (`--assume-unchanged`) are among them. */
const stagedChanges = (cwd: string, from: string) => parseRaw(exactOutput(cwd, ["diff", "--cached", "--no-ext-diff", "--no-relative", ...RAW, from]).toString());

/**
 * After the branch has moved from `from` to `treeSha`, the index of the folder gets the files that were committed, or git
 * would show them as changed back. What somebody has staged since stays as it is.
 */
function followInIndex(top: string, from: string, treeSha: string): void {
  const staged = stagedChanges(top, from);
  const entries = [...treeChanges(top, from, treeSha)].filter(([file]) => !staged.has(file)).map(([file, change]) => {
    const [, mode, , sha] = change.slice(1).split(" ");
    return `${mode === "000000" ? "0" : mode} ${sha}\t${file}\0`;
  });
  if (entries.length > 0) exactOutput(top, ["update-index", "-z", "--index-info"], { stdin: Buffer.from(entries.join("")) });
}

/**
 * Commits everything that is uncommitted in a folder to `expectedBranch`, or without one to the branch the folder is on.
 * Null when there is nothing. `git commit` would commit to wherever HEAD is once the hooks of the project have run. Here no
 * hook runs, and the branch is moved by its name, only from the commit that was looked at.
 *
 * The tree is made from what is on disk, with an index of its own. What the index of the folder has is never committed, and
 * when that is something else it is refused and stays there: somebody staged it, or hid it there. So does everything else
 * when anything fails.
 */
export function commitCheckpoint(
  workDir: string,
  opts: {
    stage: string;
    message: string;
    expectedBranch?: string;
    /** Its records are committed exactly as they are on disk, or not at all. */
    initiativeId?: string;
    /** Commits what is in the index, and not what is on disk. */
    asStaged?: boolean;
    /** Gets the tree that is about to be committed and the commit it goes on, and can refuse it. */
    beforeCommit?: (treeSha: string, from: string) => void;
  },
): string | null {
  const { stage, message, initiativeId } = opts;
  const run = (...args: string[]) => git(workDir, ...WITHOUT_HOOKS, ...args);
  const branch = opts.expectedBranch ?? branchOf(workDir);
  if (branch) assertOnBranch(workDir, branch);
  const from = run("rev-parse", "--verify", branch ? `refs/heads/${branch}` : "HEAD");
  const top = run("rev-parse", "--show-toplevel");
  // Before a filter of the project can run
  const records = (initiativeId ? [contextOf(initiativeId), specOf(initiativeId)] : []).map((file) => ({ file, onDisk: statInside(workDir, file)?.isFile() ? readInside(workDir, file) : null }));
  const treeSha = opts.asStaged
    ? run("write-tree")
    : withFreshIndex(workDir, from, (withIndex) => {
        withIndex(["add", "-A"]);
        return withIndex(["write-tree"]).toString().trim();
      });
  if (!opts.asStaged) {
    const changes = treeChanges(top, from, treeSha);
    const others = [...stagedChanges(top, from)].filter(([file, change]) => changes.get(file) !== change).map(([file]) => `'${file}'`);
    if (others.length > 0) {
      throw new RunError("merge-refused", `Something else is staged in ${workDir} than is on disk, and nobody has reviewed that: ${some(others)}. So nothing was committed, and it is still staged. Resume to go on without it; it is kept as a patch.`);
    }
  }
  if (treeSha === treeOf(workDir, from)) return null;
  for (const { file, onDisk } of records) {
    const blob = runCommand(["git", "cat-file", "blob", `${treeSha}:./${file}`], { cwd: workDir });
    if (isSameRecord(blob.exitCode === 0 ? blob.stdout : null, onDisk)) continue;
    if (blob.exitCode !== 0 && tryGit(workDir, "check-ignore", "--", file) !== null) continue; // A project can keep its records out of git
    throw new RunError("merge-refused", `The record '${file}' in ${workDir} would not be committed as it is on disk, so nothing was committed. Somebody changed it meanwhile, or a git filter does. Resume to try again.`);
  }
  opts.beforeCommit?.(treeSha, from);
  const text = `goal(${stage}): ${message.replace(/[\r\n]+/g, " ").trim().slice(0, 120)}`;
  const sha = run("-c", "user.name=SDD Goal Coordinator", "-c", "user.email=sdd-goal@local", "commit-tree", treeSha, "-p", from, "-m", text);
  if (branch) assertOnBranch(workDir, branch); // Again: a filter of the project ran for `git add`
  if (tryGit(workDir, ...WITHOUT_HOOKS, "update-ref", "-m", text, ...(branch ? [`refs/heads/${branch}`] : ["--no-deref", "HEAD"]), sha, from) === null) {
    throw new RunError("merge-refused", `Branch '${branch ?? "HEAD"}' moved away from ${from.slice(0, 8)} while the checkpoint '${stage}' was made in ${workDir}, so nothing was committed. Resume to look at it again.`);
  }
  if (!opts.asStaged) followInIndex(top, from, treeSha);
  return sha;
}

export { assertOnBranch, WITHOUT_HOOKS };

/** What the coordinator and Factory write about this one group. Everything else in `.sdd/` steers the runs or belongs to somebody else. */
export const isOwnRecord = (file: string, initiativeId: string): boolean =>
  [
    contextOf(initiativeId),
    specOf(initiativeId),
    `.sdd/audit/${initiativeId}.tsv`,
    ".sdd/audit/resolved-issues.jsonl",
  ].includes(file);

const contextOf = (initiativeId: string): string => `.sdd/initiatives/${initiativeId}/context.yaml`;
/** Written once, when the group begins. After that nobody has a reason to change it, and workers and reviewers believe it. */
export const specOf = (initiativeId: string): string => `.sdd/initiatives/${initiativeId}/spec.md`;
/** The checkpoint that begins a group. */
const SEED_STAGE = "init";

/** What differs between two trees, one text per file: `:<mode> <mode> <blob> <blob> <status>`. Paths count from the project, so other projects of the repository begin with `../`. */
export function changesBetween(workDir: string, from: string, to: string): Map<string, string> {
  const project = git(workDir, "rev-parse", "--show-prefix");
  return new Map([...treeChanges(workDir, from, to)].map(([file, change]) => [file.startsWith(project) ? file.slice(project.length) : path.posix.relative(project, file), change]));
}

export interface GroupKey {
  runId: string;
  planRevision: number;
  groupId: string;
}
type EditKey = Pick<PendingEditRecord, "taskId" | "stage">;

/** What is kept in `result_json` of an edit next to the answer of the worker. */
interface EditNote {
  /** Where the edit began. `baseSha` of its row is the head of the branch, which goes on with checkpoints meanwhile. */
  originalBase?: string;
  /** Its review has passed and its merge may have been made. */
  merging?: boolean;
  /** The merge that has it. The row stays until a checkpoint has in the records that the task is done. */
  mergedSha?: string;
  /** The next checkpoint has that. Only true for the process that merged it: what it had not committed is gone after a crash. */
  recorded?: boolean;
}
const noteOf = (row: Pick<PendingEditRecord, "resultJson">): EditNote => JSON.parse(row.resultJson) as EditNote;
const withNote = <T extends Pick<PendingEditRecord, "resultJson">>(row: T, note: EditNote): T => ({ ...row, resultJson: JSON.stringify({ ...noteOf(row), ...note }) });

/**
 * Whether `tip` merges exactly this reviewed edit, into `onto` when that is known: its second parent has the reviewed tree
 * on the edit's own base, and the merge changes the same files in the same way, and no others.
 */
function isReviewedMerge(workDir: string, tip: string, row: Pick<PendingEditRecord, "resultJson" | "reviewedTreeSha">, onto?: string): boolean {
  const [first, second, ...more] = parentsOf(workDir, tip);
  const { originalBase } = noteOf(row);
  if (!second || more.length > 0 || !originalBase || (onto !== undefined && first !== onto)) return false;
  if (parentsOf(workDir, second).join() !== originalBase || treeOf(workDir, second) !== row.reviewedTreeSha) return false;
  const [reviewed, merged] = [changesBetween(workDir, originalBase, row.reviewedTreeSha), changesBetween(workDir, first, tip)];
  return reviewed.size === merged.size && [...reviewed].every(([file, change]) => merged.get(file) === change);
}

/** The edit is part of the branch since `tip`. In one step, so a crash leaves it waiting or merged. */
function saveMerge(store: GoalStore, key: GroupKey, row: PendingEditRecord, from: string, tip: string, recorded: boolean): void {
  store.transaction(() => {
    store.advanceGroupHead(key, from, tip);
    store.clearPendingEdit(row);
    store.savePendingEdit({ ...withNote(row, { mergedSha: tip, recorded }), baseSha: tip });
  });
}

/**
 * Finds out how a branch that is at `tip` got there, when the run that worked on it was killed. False when it is neither at
 * `trustedSha` nor exactly one saved step after it: then somebody else moved it. Without `trustedSha`, in the goal's own
 * folder where people commit too, it only looks for the saved step.
 */
export function recoverHead(opts: { store: GoalStore; key: GroupKey; workDir: string; tip: string; trustedSha?: string }): boolean {
  const { store, key, workDir, tip, trustedSha } = opts;
  let known = trustedSha === undefined || tip === trustedSha;
  if (tip !== trustedSha) {
    const parents = parentsOf(workDir, tip);
    const isNext = (from: string) => parents[0] === from && (trustedSha === undefined || from === trustedSha);
    for (const row of store.listPendingEdits(key)) {
      if (row.taskId === CHECKPOINT_TASK) {
        if (parents.length !== 1 || !isNext(row.baseSha) || treeOf(workDir, tip) !== row.reviewedTreeSha) continue;
        store.advanceGroupHead(key, row.baseSha, tip);
      } else {
        if (!noteOf(row).merging || !isReviewedMerge(workDir, tip, row, trustedSha)) continue;
        saveMerge(store, key, row, parents[0], tip, false);
      }
      known = true;
      break;
    }
  }
  if (known) {
    for (const row of store.listPendingEdits(key)) if (row.baseSha === tip && noteOf(row).recorded) store.savePendingEdit(withNote(row, { recorded: false }));
  }
  return known;
}

/** The branch of a group while it is built. */
export class BranchHead {
  /** In a lane: the only commit the branch may be at. */
  private trustedSha: string | undefined;

  /** `expectedBranch` is the branch that `workDir` has to be on. A lane cannot do without it. */
  constructor(private readonly opts: { store: GoalStore; key: GroupKey; workDir: string; initiativeId: string; expectedBranch?: string; trustedSha?: string }) {
    if (opts.trustedSha !== undefined && !opts.expectedBranch) throw new RunError("settings", `The lane of group '${opts.key.groupId}' was opened without the name of its branch.`);
    this.trustedSha = opts.trustedSha;
  }

  private assertBranch(): void {
    if (this.opts.expectedBranch) assertOnBranch(this.opts.workDir, this.opts.expectedBranch);
  }

  /** The commit the branch is at. Throws when the folder is on another branch, and when the branch is a lane and somebody else moved it. */
  current(): string {
    const { workDir } = this.opts;
    this.assertBranch();
    const live = git(workDir, "rev-parse", "--verify", "HEAD");
    if (this.trustedSha === undefined || live === this.trustedSha) return live;
    throw this.moved(live);
  }

  private moved(live: string, saved = this.trustedSha!): RunError {
    const { key } = this.opts;
    const branch = this.opts.expectedBranch;
    return new RunError(
      "merge-refused",
      `Branch '${branch}' moved from ${saved.slice(0, 8)} to ${live.slice(0, 8)} while group '${key.groupId}' was built on it, and nobody has reviewed that. Neither the coordinator nor a reviewed edit did it, but a commit hook can have. Keep what you need of it, put the branch back with 'git update-ref refs/heads/${branch} ${saved}', and resume.`,
    );
  }

  /** Commits the records of the group, and its `spec.md` only when the group begins. In a lane nothing else is committed: other files there came neither from an edit nor through a review. */
  checkpoint(stage: string, message: string): string | null {
    const { store, key, workDir, initiativeId, expectedBranch } = this.opts;
    const from = this.current();
    const beforeCommit = (treeSha: string, head: string) => {
      if (head !== from) throw this.moved(head, from);
      const changes = changesBetween(workDir, from, treeSha);
      const spec = changes.get(specOf(initiativeId));
      if (spec && !(stage === SEED_STAGE && spec.startsWith(":000000 "))) throw this.recordsChanged();
      if (this.trustedSha !== undefined) {
        const others = [...changes].filter(([file, change]) => !isOwnRecord(file, initiativeId) || !/^(?:100644|000000)$/.test(change.split(" ")[1])).map(([file]) => `'${file}'`);
        if (others.length > 0) {
          throw new RunError("merge-refused", `Files in ${workDir} were changed outside of the reviewed edits of group '${key.groupId}', so they were not committed: ${others.slice(0, 10).join(", ")}. Resume to go on without them; they are kept as a patch.`);
        }
      }
      store.savePendingEdit({ ...key, taskId: CHECKPOINT_TASK, stage: "checkpoint", baseSha: from, workDir, branchName: "", reviewedTreeSha: treeSha, resultJson: "{}" });
    };
    const sha = commitCheckpoint(workDir, { stage, message, expectedBranch, initiativeId, beforeCommit });
    if (!sha) return null;
    if (this.trustedSha !== undefined) this.trustedSha = sha;
    store.advanceGroupHead(key, from, sha);
    this.current(); // Somebody can have switched the folder meanwhile. The commit is on the right branch, and saved
    return sha;
  }

  private recordsChanged(): RunError {
    const { workDir, key, initiativeId } = this.opts;
    return new RunError(
      "merge-refused",
      `The records of group '${key.groupId}' in ${path.join(workDir, ".sdd/initiatives", initiativeId)} were changed by somebody else while the group was built, and nobody has reviewed that, so they were not committed. Resume to go on without the change; it is kept as a patch.`,
    );
  }

  private rowOf({ taskId, stage }: EditKey): PendingEditRecord | undefined {
    return this.opts.store.listPendingEdits(this.opts.key).findLast((row) => row.taskId === taskId && row.stage === stage && !noteOf(row).recorded);
  }

  /** An edit that was paid for and is not merged, or was merged by a run that was killed then. Only while the branch is where it was left. */
  waitingEdit(edit: EditKey): (PendingEditRecord & EditNote) | null {
    const row = this.rowOf(edit);
    return row && row.baseSha === this.current() ? { ...row, ...noteOf(row) } : null;
  }

  /** Where an edit began that is merged and of which the records say nothing yet. */
  mergedEditBase(): string | undefined {
    const { store, key } = this.opts;
    const live = this.current();
    return store.listPendingEdits(key).filter((row) => row.baseSha === live).map(noteOf).find((note) => note.mergedSha && !note.recorded)?.originalBase;
  }

  /** Before anything else is checked: whatever stops the group now, the edit was paid for. So it waits at the right branch, wherever the folder is. */
  saveEdit(edit: EditKey, saved: Pick<PendingEditRecord, "workDir" | "branchName" | "reviewedTreeSha"> & { originalBase: string; res: unknown }): void {
    const { store, key, workDir, expectedBranch } = this.opts;
    const { originalBase, res, ...folder } = saved;
    const baseSha = this.trustedSha ?? git(workDir, "rev-parse", "--verify", expectedBranch ? `refs/heads/${expectedBranch}` : "HEAD");
    const earlier = this.rowOf(edit);
    store.transaction(() => {
      if (earlier) store.clearPendingEdit(earlier);
      store.savePendingEdit({ ...key, taskId: edit.taskId, stage: edit.stage, baseSha, ...folder, resultJson: JSON.stringify({ res, originalBase }) });
    });
    this.current();
  }

  /** The edit is given up, or what it is about goes into the records now. */
  clearEdit(edit: EditKey): void {
    const row = this.rowOf(edit);
    if (!row) return;
    if (noteOf(row).mergedSha) this.opts.store.savePendingEdit(withNote(row, { recorded: true }));
    else this.opts.store.clearPendingEdit(row);
  }

  /** Its review has passed. */
  beforeMerge(edit: EditKey): void {
    this.current();
    const row = this.rowOf(edit);
    if (row) this.opts.store.savePendingEdit(withNote(row, { merging: true }));
  }

  /** In a lane the branch has to be exactly the merge of the edit now. If it is not, the edit goes on waiting at the commit before. */
  afterMerge(edit: EditKey): void {
    const { store, key, workDir } = this.opts;
    this.assertBranch();
    const tip = git(workDir, "rev-parse", "--verify", "HEAD");
    const row = this.rowOf(edit);
    if (!row || !isReviewedMerge(workDir, tip, row, this.trustedSha)) {
      if (this.trustedSha !== undefined) throw this.moved(tip);
      return;
    }
    saveMerge(store, key, row, parentsOf(workDir, tip)[0], tip, true);
    if (this.trustedSha !== undefined) this.trustedSha = tip;
  }
}
