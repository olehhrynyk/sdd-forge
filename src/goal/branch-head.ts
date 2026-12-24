import path from "node:path";
import { RunError } from "../factory/problems.ts";
import { runCommand } from "../run-command.ts";
import { commitLocalCheckpoint } from "./engines/factory.ts";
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

/** What the coordinator and Factory write about this one group. Everything else in `.sdd/` steers the runs or belongs to somebody else. */
export const isOwnRecord = (file: string, initiativeId: string): boolean =>
  [
    `.sdd/initiatives/${initiativeId}/context.yaml`,
    `.sdd/initiatives/${initiativeId}/spec.md`,
    `.sdd/audit/${initiativeId}.tsv`,
    ".sdd/audit/resolved-issues.jsonl",
  ].includes(file);

/** What differs between two trees, one text per file: `:<mode> <mode> <blob> <blob> <status>`. Paths count from the project, so other projects of the repository begin with `../`. */
export function changesBetween(workDir: string, from: string, to: string): Map<string, string> {
  const project = git(workDir, "rev-parse", "--show-prefix");
  const fields = git(workDir, "diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", "-z", from, to).split("\0");
  const changes = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const file = fields[i + 1];
    changes.set(file.startsWith(project) ? file.slice(project.length) : path.posix.relative(project, file), fields[i]);
  }
  return changes;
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

  constructor(private readonly opts: { store: GoalStore; key: GroupKey; workDir: string; initiativeId: string; trustedSha?: string }) {
    this.trustedSha = opts.trustedSha;
  }

  /** The commit the branch is at. Throws when the branch is a lane and somebody else moved it. */
  current(): string {
    const { workDir } = this.opts;
    const live = git(workDir, "rev-parse", "--verify", "HEAD");
    if (this.trustedSha === undefined || live === this.trustedSha) return live;
    throw this.moved(live);
  }

  private moved(live: string): RunError {
    const { workDir, key } = this.opts;
    const saved = this.trustedSha!;
    const branch = tryGit(workDir, "branch", "--show-current") || "HEAD";
    return new RunError(
      "merge-refused",
      `Branch '${branch}' moved from ${saved.slice(0, 8)} to ${live.slice(0, 8)} while group '${key.groupId}' was built on it, and nobody has reviewed that. Neither the coordinator nor a reviewed edit did it, but a commit hook can have. Keep what you need of it, put the branch back with 'git update-ref refs/heads/${branch} ${saved}', and resume.`,
    );
  }

  /** Commits the records of the group. In a lane nothing else is committed: other files there came neither from an edit nor through a review. */
  checkpoint(stage: string, message: string): string | null {
    const { store, key, workDir, initiativeId } = this.opts;
    const from = this.current();
    let expectedTree = "";
    const sha = commitLocalCheckpoint(workDir, stage, message, (treeSha) => {
      if (this.trustedSha !== undefined) {
        const others = [...changesBetween(workDir, from, treeSha)].filter(([file, change]) => !isOwnRecord(file, initiativeId) || !/^(?:100644|000000)$/.test(change.split(" ")[1])).map(([file]) => `'${file}'`);
        if (others.length > 0) {
          throw new RunError("merge-refused", `Files in ${workDir} were changed outside of the reviewed edits of group '${key.groupId}', so they were not committed: ${others.slice(0, 10).join(", ")}. Resume to go on without them; they are kept as a patch.`);
        }
      }
      expectedTree = treeSha;
      store.savePendingEdit({ ...key, taskId: CHECKPOINT_TASK, stage: "checkpoint", baseSha: from, workDir, branchName: "", reviewedTreeSha: treeSha, resultJson: "{}" });
    });
    if (!sha) return null;
    if (this.trustedSha !== undefined) {
      if (parentsOf(workDir, sha).join() !== from || treeOf(workDir, sha) !== expectedTree) throw this.moved(sha);
      this.trustedSha = sha;
    }
    store.advanceGroupHead(key, from, sha);
    return sha;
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

  /** Before anything else is checked: whatever stops the group now, the edit was paid for. */
  saveEdit(edit: EditKey, saved: Pick<PendingEditRecord, "workDir" | "branchName" | "reviewedTreeSha"> & { originalBase: string; res: unknown }): void {
    const { store, key } = this.opts;
    const { originalBase, res, ...folder } = saved;
    const before = this.rowOf(edit);
    store.transaction(() => {
      if (before) store.clearPendingEdit(before);
      store.savePendingEdit({ ...key, taskId: edit.taskId, stage: edit.stage, baseSha: this.trustedSha ?? this.current(), ...folder, resultJson: JSON.stringify({ res, originalBase }) });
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
