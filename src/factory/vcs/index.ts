import fs from "node:fs";
import path from "node:path";
import { callMcpToolSync, type McpServerSpec } from "../../mcp-client.ts";
import { installGitPreCommitHook } from "../../commit-hook.ts";
import { runCommand } from "../../run-command.ts";
import { isContainedRun } from "../../sandbox/host-guard.ts";
import { scanStagedSecrets } from "../../secret-scanner.ts";
import { ALLOW_MAIN_ENV } from "../../shared-checkout.ts";
import type {
  PullRequestComment,
  PullRequestRecord,
  VcsConfig,
  VcsProviderId,
  VerificationAttestation,
} from "../../types.ts";
import { atomicWriteFileSync, resolveRepoStateDir, withFileLockSync } from "../concurrency.ts";
import { approvedChangeOfPr, whyNotMerge } from "../merge-policy.ts";
import { hasReconcileMapping } from "../reconcile-gate.ts";
import { RunError } from "../problems.ts";
import { hasFactoryChanges, stageFactoryChanges, setStagedFilesAside, unstageHeldFiles } from "../user-changes.ts";
import { currentBranch, folderOfBranch, isFactoryRecord, isRecordedOn, projectOnBranch, REQUIREMENT_PATHS, slugifyBranchPart } from "../worktree.ts";

export interface VcsAdapter {
  id: VcsProviderId;
  config: VcsConfig;
  ensureChangePr(opts: { rootDir: string; initiativeId: string; title: string; body?: string }): PullRequestRecord | null;
  commitStage(opts: { rootDir: string; pr: PullRequestRecord; stage: string; message: string; actionId?: string }): string | null;
  postComment(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    comment: Omit<PullRequestComment, "id" | "created_at">;
    actionId?: string;
  }): PullRequestRecord;
  recordApproval(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    gateId: string;
    actor: string;
    notes?: string;
    actionId?: string;
  }): PullRequestRecord;
  mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string; actionId?: string; callerRootDir?: string }): PullRequestRecord;
}

export const GIT_AUTHOR_FLAGS = ["-c", "user.name=SDD Factory", "-c", "user.email=sdd-factory@local"];

function runCmd(cmd: string[], cwd: string, env: Record<string, string> = {}): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  if (!Bun.which(cmd[0], { PATH: process.env.PATH })) return { ok: false, stdout: "", stderr: `'${cmd[0]}' is not installed`, exitCode: 127 };
  const proc = runCommand(cmd, { cwd, env: { ...process.env, ...env } });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
    exitCode: proc.exitCode,
  };
}

/** Merging a finished change, and recording that, is the one thing that commits to a protected base branch. */
function runGit(args: string[], cwd: string) {
  return runCmd(["git", ...args], cwd, { [ALLOW_MAIN_ENV]: "1" });
}

function getPrsDir(rootDir: string, config?: VcsConfig): string {
  return path.join(rootDir, config?.prs_dir ?? ".sdd/prs");
}

export function listPullRequests(rootDir: string, prsDirRel = ".sdd/prs"): PullRequestRecord[] {
  const dir = path.join(rootDir, prsDirRel);
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort();
  const out: PullRequestRecord[] = [];
  for (const f of files) {
    try {
      const parsed = Bun.YAML.parse(fs.readFileSync(path.join(dir, f), "utf8")) as PullRequestRecord;
      if (parsed && parsed.id) out.push(parsed);
    } catch {
      // Skip malformed files
    }
  }
  return out;
}

export function readPullRequest(rootDir: string, prId: string, prsDirRel = ".sdd/prs"): PullRequestRecord | null {
  const file = path.join(rootDir, prsDirRel, `${prId}.yaml`);
  if (!fs.existsSync(file)) return null;
  return Bun.YAML.parse(fs.readFileSync(file, "utf8")) as PullRequestRecord;
}

export function formatPullRequestMarkdown(pr: PullRequestRecord, rootDir?: string): string {
  const lines: string[] = [
    `# ${pr.id}: ${pr.title}`,
    "",
    `| Field | Value |`,
    `|---|---|`,
    `| **Provider** | \`${pr.provider}\` |`,
    `| **Status** | \`${pr.status.toUpperCase()}\` |`,
    `| **Initiative** | \`${pr.initiative_id}\` |`,
    `| **Branch** | \`${pr.branch}\` → \`${pr.base_branch}\` |`,
    `| **Created** | \`${pr.created_at}\` |`,
    `| **Updated** | \`${pr.updated_at}\` |`,
  ];
  if (pr.url) lines.push(`| **URL** | ${pr.url} |`);
  if (pr.merged_at) lines.push(`| **Merged At** | \`${pr.merged_at}\` |`);
  if (pr.merge_commit) lines.push(`| **Merge Commit** | \`${pr.merge_commit}\` |`);

  if (rootDir) {
    const stat = runGit(["diff", "--stat", `${pr.base_branch}...${pr.branch}`], rootDir);
    if (stat.ok && stat.stdout) {
      lines.push("", "## Diff Summary", "", "```text", stat.stdout, "```");
    }
  }

  lines.push("", "## Approvals", "");
  if (pr.approvals.length === 0) {
    lines.push("_No gate approvals recorded yet._");
  } else {
    lines.push("| Gate | Actor | Approved At | Notes |", "|---|---|---|---|");
    for (const a of pr.approvals) {
      lines.push(`| \`${a.gate_id}\` | \`${a.actor}\` | \`${a.approved_at}\` | ${(a.notes ?? "").replace(/\|/g, "\\|")} |`);
    }
  }

  lines.push("", "## Review & Activity Comments", "");
  if (pr.comments.length === 0) {
    lines.push("_No review comments yet._");
  } else {
    for (const c of pr.comments) {
      lines.push(`### ${c.id} · [${c.verdict}] \`${c.author}\` (${c.role} / ${c.stage}) — \`${c.created_at}\``, "");
      lines.push(c.body, "");
      if (c.issues && c.issues.length > 0) {
        lines.push("**Findings:**");
        for (const iss of c.issues) {
          lines.push(`- **[${iss.severity.toUpperCase()}] \`${iss.id}\`**: ${iss.description} _(${iss.evidence})_`);
        }
        lines.push("");
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function persistPullRequest(rootDir: string, pr: PullRequestRecord, config?: VcsConfig): void {
  const dir = getPrsDir(rootDir, config);
  fs.mkdirSync(dir, { recursive: true });
  pr.updated_at = new Date().toISOString();
  const yamlPath = path.join(dir, `${pr.id}.yaml`);
  const mdPath = path.join(dir, `${pr.id}.md`);
  atomicWriteFileSync(yamlPath, Bun.YAML.stringify(pr, null, 2));
  atomicWriteFileSync(mdPath, formatPullRequestMarkdown(pr, rootDir));
}

export function stampVerificationAttestation(
  rootDir: string,
  pr: PullRequestRecord,
  attestation: VerificationAttestation,
  config?: VcsConfig,
): PullRequestRecord {
  const latest = readPullRequest(rootDir, pr.id, config?.prs_dir) ?? pr;
  latest.verification_attestation = attestation;
  persistPullRequest(rootDir, latest, config);
  return latest;
}

/**
 * Validates head/base-bound verification attestation and Data Product `NO_UNDO`
 * irreversibility protection BEFORE landing a PR.
 */
export function validateVerificationAttestationForMerge(
  rootDir: string,
  pr: PullRequestRecord,
  opts: { actor: string; requireAttestation?: boolean },
): { ok: boolean; reason?: string } {
  const att = pr.verification_attestation;
  if (!att) {
    if (opts.requireAttestation) {
      return {
        ok: false,
        reason: `PR ${pr.id} cannot land: missing head-bound verification attestation (Stage 5/6 PASS required).`,
      };
    }
    return { ok: true };
  }
  if (att.verdict !== "PASS") {
    return {
      ok: false,
      reason: `PR ${pr.id} cannot land: verification attestation verdict is '${att.verdict}' (expected 'PASS').`,
    };
  }
  // Verify branch HEAD has not drifted since verification was stamped
  const branchHead = runGit(["rev-parse", pr.branch], rootDir);
  if (branchHead.ok && branchHead.stdout && att.head_sha && branchHead.stdout !== att.head_sha) {
    return {
      ok: false,
      reason: `PR ${pr.id} verification attestation is stale: verified head_sha=${att.head_sha.slice(0, 8)} != current ${pr.branch}=${branchHead.stdout.slice(0, 8)}. Re-verify before landing.`,
    };
  }
  // Data Product irreversibility guard: NO_UNDO diffs (DDL/PII/ODPS) require explicit human Gate 6 sign-off
  if (att.undo_tier === "NO_UNDO") {
    const isAutonomousActor = /^autonomous(?:[:\-]factory)?$/i.test(opts.actor.trim());
    const hasHumanGate6Approval = (pr.approvals ?? []).some(
      (a) => a.gate_id === "gate_6_promote" && !/^autonomous(?:[:\-]factory)?$/i.test(a.actor.trim()),
    );
    if (isAutonomousActor && !hasHumanGate6Approval) {
      return {
        ok: false,
        reason: `PR ${pr.id} contains NO_UNDO changes (DDL/PII/ODPS contract) and cannot auto-merge under actor '${opts.actor}' without explicit human Gate 6 approval.`,
      };
    }
  }
  return { ok: true };
}

export function buildProviderMergeCommand(
  provider: "github" | "gitlab",
  branch: string,
  config?: VcsConfig,
  matchHeadSha?: string,
): string[] {
  const useProviderQueue = config?.merge_queue?.mode === "provider-native";
  if (provider === "github") {
    const stratFlag =
      config?.merge_strategy === "squash"
        ? "--squash"
        : config?.merge_strategy === "ff-only"
          ? "--rebase"
          : "--merge";
    const matchFlags = matchHeadSha ? ["--match-head-commit", matchHeadSha] : [];
    return useProviderQueue
      ? ["gh", "pr", "merge", branch, stratFlag, "--auto", ...matchFlags]
      : ["gh", "pr", "merge", branch, stratFlag, ...matchFlags];
  }
  // glab waits for the pipeline unless told otherwise
  const strategy = config?.merge_strategy === "squash" ? ["--squash"] : config?.merge_strategy === "ff-only" ? ["--rebase"] : [];
  const shaFlags = matchHeadSha ? ["--sha", matchHeadSha] : [];
  return ["glab", "mr", "merge", branch, ...strategy, ...shaFlags, `--auto-merge=${useProviderQueue}`, "--yes"];
}

/** Throws when a person has to approve this change and has not. Every adapter asks before it merges, whoever calls it. */
function assertMayMerge(rootDir: string, pr: PullRequestRecord, opts?: { candidateRef?: string; frameworkRoot?: string; callerRootDir?: string }): void {
  const problem = whyNotMerge(rootDir, pr, opts);
  if (problem) throw new RunError("merge-refused", problem);
}

function ensureGitRepoReady(rootDir: string, config: VcsConfig): { isGit: boolean; baseBranch: string } {
  const desiredBase = config.base_branch ?? "main";
  const top = runGit(["rev-parse", "--show-toplevel"], rootDir);

  if (!top.ok) {
    if (config.auto_init_git === false) {
      return { isGit: false, baseBranch: desiredBase };
    }
    const init = runGit(["init", "-b", desiredBase], rootDir);
    if (!init.ok) {
      runGit(["init"], rootDir);
      runGit(["checkout", "-b", desiredBase], rootDir);
    }
    runGit(["add", "-A"], rootDir);
    runGit([...GIT_AUTHOR_FLAGS, "commit", "--allow-empty", "-m", "chore(sdd): initialize baseline repository"], rootDir);
    return { isGit: true, baseBranch: desiredBase };
  }

  // Ensure repo has at least one commit
  const hasHead = runGit(["rev-parse", "--verify", "HEAD"], rootDir).ok;
  if (!hasHead) {
    runGit(["add", "-A"], rootDir);
    runGit([...GIT_AUTHOR_FLAGS, "commit", "--allow-empty", "-m", "chore(sdd): initial baseline commit"], rootDir);
  }

  // Resolve base branch: prefer configured base_branch if it exists, otherwise current branch
  const baseExists = runGit(["rev-parse", "--verify", `refs/heads/${desiredBase}`], rootDir).ok;
  if (baseExists) {
    return { isGit: true, baseBranch: desiredBase };
  }
  const current = runGit(["branch", "--show-current"], rootDir).stdout || desiredBase;
  return { isGit: true, baseBranch: current };
}

function nextLocalPrId(rootDir: string, prsDirRel: string, baseBranch: string): string {
  const stateDir = resolveRepoStateDir(rootDir);
  const lockPath = path.join(stateDir, "locks", "prs.lock");
  const seqPath = path.join(stateDir, "pr-seq.json");

  return withFileLockSync(
    lockPath,
    () => {
      let maxNum = 0;
      if (fs.existsSync(seqPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(seqPath, "utf8")) as { last?: number };
          if (typeof parsed.last === "number" && Number.isFinite(parsed.last)) {
            maxNum = Math.max(maxNum, Math.floor(parsed.last));
          }
        } catch {
          // Re-seed from existing files
        }
      }
      for (const pr of listPullRequests(rootDir, prsDirRel)) {
        const m = /^PR-(\d+)$/.exec(pr.id);
        if (m) maxNum = Math.max(maxNum, Number(m[1]));
      }
      // Also scan baseBranch tree in case merged PRs exist there
      const lsBase = runGit(["ls-tree", "--name-only", baseBranch, prsDirRel], rootDir);
      if (lsBase.ok && lsBase.stdout) {
        for (const line of lsBase.stdout.split("\n")) {
          const m = /PR-(\d+)\.yaml$/.exec(line.trim());
          if (m) maxNum = Math.max(maxNum, Number(m[1]));
        }
      }
      const next = maxNum + 1;
      atomicWriteFileSync(seqPath, JSON.stringify({ last: next, updated_at: new Date().toISOString() }, null, 2));
      return `PR-${next}`;
    },
    { owner: "pr-id-alloc", ttlMs: 15_000, timeoutMs: 10_000 },
  );
}

export class DisabledVcsAdapter implements VcsAdapter {
  id: VcsProviderId = "disabled";
  config: VcsConfig;

  constructor(config?: Partial<VcsConfig>) {
    this.config = { provider: "disabled", ...config };
  }

  ensureChangePr(): null {
    return null;
  }

  commitStage(): null {
    return null;
  }

  postComment(opts: { pr: PullRequestRecord }): PullRequestRecord {
    return opts.pr;
  }

  recordApproval(opts: { pr: PullRequestRecord }): PullRequestRecord {
    return opts.pr;
  }

  mergePr(opts: { pr: PullRequestRecord }): PullRequestRecord {
    return opts.pr;
  }
}

/**
 * A checkout holds uncommitted copies of the `.sdd/` records of a running initiative, and the files it was started with.
 * Git refuses to bring in the committed ones over them, so they go first: records always, other files only when exactly
 * this version is also on the incoming branch. The result puts them back, for when the merge does not happen.
 */
function removeRecordCopies(checkout: string, incoming: string): () => void {
  const names = (args: string[]) => runGit(["-c", "core.quotepath=off", ...args], checkout).stdout.split(/\r?\n/).filter(Boolean);
  const isRequirement = (file: string) => REQUIREMENT_PATHS.some((p) => file.startsWith(`${p}/`));
  const committed = new Set(names(["ls-tree", "-r", "--name-only", incoming]));
  for (const file of names(["ls-files", "--others", "--exclude-standard"])) {
    if (file.startsWith(".sdd/") && !isRequirement(file) && committed.has(file)) fs.rmSync(path.join(checkout, file), { force: true });
  }
  const changed = new Set(names(["diff", "--name-only", "--no-renames", "--relative", `HEAD...${incoming}`]));
  const kept = new Map<string, Buffer>();
  for (const file of new Set([...names(["diff", "--name-only", "--relative", "HEAD"]), ...names(["ls-files", "--others", "--exclude-standard"])])) {
    const full = path.join(checkout, file);
    if (!changed.has(file) || !fs.existsSync(full) || !(isFactoryRecord(file) || isRecordedOn(checkout, file, incoming))) continue;
    kept.set(full, fs.readFileSync(full));
    if (!runGit(["checkout", "-q", "HEAD", "--", file], checkout).ok) fs.rmSync(full, { force: true }); // Not in the last commit
  }
  return () => {
    for (const [file, content] of kept) fs.writeFileSync(file, content);
  };
}

export class LocalGitVcsAdapter implements VcsAdapter {
  id: VcsProviderId = "local-git";
  config: VcsConfig;

  constructor(config?: Partial<VcsConfig>) {
    this.config = {
      provider: "local-git",
      base_branch: "main",
      branch_prefix: "sdd/",
      merge_strategy: "merge",
      auto_merge_on_approve: true,
      auto_init_git: true,
      prs_dir: ".sdd/prs",
      ...config,
    };
  }

  ensureChangePr(opts: { rootDir: string; initiativeId: string; title: string; body?: string }): PullRequestRecord {
    const prsDirRel = this.config.prs_dir ?? ".sdd/prs";
    const prefix = this.config.branch_prefix ?? "sdd/";
    const branch = `${prefix}${slugifyBranchPart(opts.initiativeId)}`;
    const { isGit, baseBranch } = ensureGitRepoReady(opts.rootDir, this.config);

    // Check if an open/approved PR already exists for this branch & initiative
    const existing = listPullRequests(opts.rootDir, prsDirRel).find(
      (p) => p.initiative_id === opts.initiativeId && p.branch === branch && p.status !== "merged" && p.status !== "closed",
    );

    if (isGit) {
      installGitPreCommitHook(opts.rootDir);
      const current = runGit(["branch", "--show-current"], opts.rootDir).stdout;
      const branchExists = runGit(["rev-parse", "--verify", `refs/heads/${branch}`], opts.rootDir).ok;
      if (current !== branch) {
        if (branchExists) {
          const co = runGit(["checkout", branch], opts.rootDir);
          if (!co.ok) throw new RunError("environment", `Failed to checkout branch '${branch}': ${co.stderr}`);
        } else {
          // Branch cleanly from baseBranch
          const co = runGit(["checkout", "-b", branch, baseBranch], opts.rootDir);
          if (!co.ok) throw new RunError("environment", `Failed to create branch '${branch}' from '${baseBranch}': ${co.stderr}`);
        }
      }
    }

    if (existing) {
      return existing;
    }

    const now = new Date().toISOString();
    const id = nextLocalPrId(opts.rootDir, prsDirRel, baseBranch);
    const pr: PullRequestRecord = {
      id,
      provider: this.id,
      initiative_id: opts.initiativeId,
      title: opts.title,
      branch,
      base_branch: baseBranch,
      status: "open",
      url: `${prsDirRel}/${id}.md`,
      created_at: now,
      updated_at: now,
      merged_at: null,
      merge_commit: null,
      approvals: [],
      comments: [
        {
          id: "C-1",
          author: "sdd-factory",
          role: "orchestrator",
          stage: "open",
          verdict: "INFO",
          body: opts.body ?? `Opened change PR \`${id}\` on branch \`${branch}\` targeting \`${baseBranch}\`.`,
          created_at: now,
        },
      ],
    };

    persistPullRequest(opts.rootDir, pr, this.config);
    return pr;
  }

  commitStage(opts: { rootDir: string; pr: PullRequestRecord; stage: string; message: string; actionId?: string }): string | null {
    const pr = readPullRequest(opts.rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr;
    if (opts.actionId && (pr.completed_action_ids ?? []).includes(opts.actionId)) {
      return null;
    }
    if (!runGit(["rev-parse", "--is-inside-work-tree"], opts.rootDir).ok) return null;
    if (!hasFactoryChanges(opts.rootDir)) return null;

    const prevActionIds = [...(pr.completed_action_ids ?? [])];
    const rollbackActionId = () => {
      if (!opts.actionId) return;
      pr.completed_action_ids = prevActionIds;
      persistPullRequest(opts.rootDir, pr, this.config);
    };

    if (opts.actionId) {
      pr.completed_action_ids = [...new Set([...prevActionIds, opts.actionId])];
      persistPullRequest(opts.rootDir, pr, this.config);
    }

    if (!stageFactoryChanges(opts.rootDir)) {
      rollbackActionId();
      return null;
    }
    const stagedDiff = runGit(["diff", "--cached", "--quiet"], opts.rootDir);
    if (stagedDiff.ok) {
      rollbackActionId();
      return null;
    }
    const secretScan = scanStagedSecrets(opts.rootDir);
    if (!secretScan.ok) {
      runGit(["reset"], opts.rootDir);
      rollbackActionId();
      const details = secretScan.findings.map((f) => `[${f.rule}] ${f.file}: ${f.message}`).join("; ");
      throw new RunError("check-failed", `Secret guard (${secretScan.engine}) blocked git commit in stage '${opts.stage}': ${details}`);
    }
    const cleanMsg = opts.message.replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    const commit = runGit(
      [...GIT_AUTHOR_FLAGS, "commit", "-m", `sdd(${opts.stage}): ${cleanMsg}`],
      opts.rootDir,
    );
    if (!commit.ok) {
      runGit(["reset"], opts.rootDir);
      rollbackActionId();
      const reason = commit.stderr || commit.stdout || `exit ${commit.exitCode}`;
      throw new RunError("check-failed", `git commit failed in stage '${opts.stage}': ${reason}`);
    }
    return runGit(["rev-parse", "--short", "HEAD"], opts.rootDir).stdout || null;
  }

  postComment(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    comment: Omit<PullRequestComment, "id" | "created_at">;
    actionId?: string;
  }): PullRequestRecord {
    const pr = readPullRequest(opts.rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr;
    const key = opts.actionId ?? opts.comment.action_id;
    if (key) {
      const alreadyDone =
        (pr.completed_action_ids ?? []).includes(key) || pr.comments.some((c) => c.action_id === key);
      if (alreadyDone) return pr;
      pr.completed_action_ids = [...new Set([...(pr.completed_action_ids ?? []), key])];
    }
    const nextIdx = pr.comments.length + 1;
    pr.comments.push({
      id: `C-${nextIdx}`,
      created_at: new Date().toISOString(),
      ...opts.comment,
      ...(key ? { action_id: key } : {}),
    });
    persistPullRequest(opts.rootDir, pr, this.config);
    return pr;
  }

  recordApproval(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    gateId: string;
    actor: string;
    notes?: string;
    actionId?: string;
  }): PullRequestRecord {
    const pr = readPullRequest(opts.rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr;
    if (opts.actionId) {
      const alreadyDone =
        (pr.completed_action_ids ?? []).includes(opts.actionId) ||
        pr.approvals.some((a) => a.action_id === opts.actionId);
      if (alreadyDone) return pr;
      pr.completed_action_ids = [...new Set([...(pr.completed_action_ids ?? []), opts.actionId])];
    }
    const now = new Date().toISOString();
    pr.approvals.push({
      gate_id: opts.gateId,
      actor: opts.actor,
      approved_at: now,
      notes: opts.notes,
      ...(opts.actionId ? { action_id: opts.actionId } : {}),
      ...(opts.gateId === "gate_6_promote" ? approvedChangeOfPr(opts.rootDir, pr) : {}),
    });
    if (opts.gateId === "gate_6_promote" && pr.status === "open") {
      pr.status = "approved";
    }
    pr.comments.push({
      id: `C-${pr.comments.length + 1}`,
      author: opts.actor,
      role: "approver",
      stage: opts.gateId,
      verdict: "APPROVED",
      body: `Approved gate \`${opts.gateId}\`${opts.notes ? ` — ${opts.notes}` : ""}`,
      ...(opts.actionId ? { action_id: opts.actionId } : {}),
      created_at: now,
    });
    persistPullRequest(opts.rootDir, pr, this.config);
    return pr;
  }

  mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string; actionId?: string; callerRootDir?: string }): PullRequestRecord {
    const pr = readPullRequest(opts.rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr;
    if (pr.status === "merged") return pr;
    if (opts.actionId && (pr.completed_action_ids ?? []).includes(opts.actionId)) return pr;
    if (opts.actionId) {
      pr.completed_action_ids = [...new Set([...(pr.completed_action_ids ?? []), opts.actionId])];
    }

    const now = new Date().toISOString();
    const isGit = runGit(["rev-parse", "--is-inside-work-tree"], opts.rootDir).ok;
    let mergeSha: string | null = null;

    const attCheck = validateVerificationAttestationForMerge(opts.rootDir, pr, {
      actor: opts.actor,
      requireAttestation: this.config.merge_queue?.require_attestation,
    });
    if (!attCheck.ok) {
      throw new Error(attCheck.reason ?? `Verification attestation failed for ${pr.id}`);
    }
    const { callerRootDir } = opts;
    assertMayMerge(opts.rootDir, pr, { callerRootDir });

    let expectedHeadSha: string | null = null;
    if (isGit) {
      const preHead = runGit(["rev-parse", "--verify", `refs/heads/${pr.branch}^{commit}`], opts.rootDir);
      expectedHeadSha = preHead.ok && preHead.stdout ? preHead.stdout : null;
      // Ensure any final PR ledger metadata on the change branch is committed before merging. Only there: a person who merges from
      // their own checkout has copies of it on the base branch, and committing those would conflict with the branch
      if (currentBranch(opts.rootDir) === pr.branch && this.commitStage({ rootDir: opts.rootDir, pr, stage: "finalize", message: `finalize ${pr.id} before merge` })) {
        const postHead = runGit(["rev-parse", "--verify", `refs/heads/${pr.branch}^{commit}`], opts.rootDir);
        expectedHeadSha = postHead.ok && postHead.stdout ? postHead.stdout : expectedHeadSha;
        assertMayMerge(opts.rootDir, pr, { candidateRef: expectedHeadSha ?? undefined, callerRootDir });
      }
      unstageHeldFiles(opts.rootDir);
    }

    if (isGit) {
      const stateDir = resolveRepoStateDir(opts.rootDir);
      const mergeLock = path.join(stateDir, "locks", "merge.lock");
      let putBack = () => {};
      let stageAgain = () => {};
      const merge = () => withFileLockSync(
        mergeLock,
        () => {
          // Resolve and pin the candidate commit INSIDE the merge lock, then verify no concurrent move occurred and revalidate merge policy.
          // Before the base branch is checked out, because the data of the change can be in this very folder
          const commitRes = runGit(["rev-parse", "--verify", `refs/heads/${pr.branch}^{commit}`], opts.rootDir);
          if (!commitRes.ok || !commitRes.stdout) {
            throw new Error(`Failed to resolve candidate commit for '${pr.branch}': ${commitRes.stderr}`);
          }
          const targetCommit = commitRes.stdout;
          if (expectedHeadSha && targetCommit !== expectedHeadSha) {
            throw new RunError(
              "merge-refused",
              `PR ${pr.id} branch '${pr.branch}' moved concurrently before acquiring the merge lock (verified ${expectedHeadSha.slice(0, 8)}, now ${targetCommit.slice(0, 8)}).`,
            );
          }
          assertMayMerge(opts.rootDir, pr, { candidateRef: targetCommit, callerRootDir });

          let mergeCwd = opts.rootDir;
          const coBase = runGit(["checkout", pr.base_branch], mergeCwd);
          if (!coBase.ok) {
            // If `opts.rootDir` is a linked initiative worktree and `base_branch` is already checked out
            // in the primary repo worktree, perform the serialized merge inside that owning worktree.
            const alreadyCheckedOut = coBase.stderr.match(/already (?:used by worktree|checked out) at ['"]([^'"]+)['"]/i);
            if (alreadyCheckedOut?.[1] && fs.existsSync(alreadyCheckedOut[1])) {
              mergeCwd = alreadyCheckedOut[1];
            } else {
              throw new Error(`Failed to checkout base branch '${pr.base_branch}' for merge: ${coBase.stderr}`);
            }
          }

          // Git names the top of that checkout; the project can be a folder below it
          const project = projectOnBranch(opts.rootDir, pr.base_branch) ?? mergeCwd;
          if (mergeCwd !== opts.rootDir) stageAgain = setStagedFilesAside(mergeCwd);
          putBack = removeRecordCopies(project, targetCommit);

          const strategy = this.config.merge_strategy ?? "merge";
          if (strategy === "squash") {
            const sq = runGit(["merge", "--squash", targetCommit], mergeCwd);
            if (!sq.ok) {
              runGit(["merge", "--abort"], mergeCwd);
              throw new Error(`Squash merge conflict for ${pr.id} (${pr.branch} -> ${pr.base_branch}): ${sq.stderr}`);
            }
            const sqStatus = runGit(["status", "--porcelain"], mergeCwd);
            if (sqStatus.stdout) {
              const cm = runGit(
                [...GIT_AUTHOR_FLAGS, "commit", "-m", `Merge ${pr.id} (squash): ${pr.title} (${pr.branch})`],
                mergeCwd,
              );
              if (!cm.ok) throw new Error(`Squash commit failed for ${pr.id}: ${cm.stderr}`);
            }
          } else if (strategy === "ff-only") {
            const ff = runGit(["merge", "--ff-only", targetCommit], mergeCwd);
            if (!ff.ok) throw new Error(`Fast-forward merge failed for ${pr.id}: ${ff.stderr}`);
          } else {
            const mg = runGit(
              [
                ...GIT_AUTHOR_FLAGS,
                "merge",
                "--no-ff",
                "-m",
                `Merge ${pr.id}: ${pr.title} (${pr.branch} -> ${pr.base_branch})`,
                targetCommit,
              ],
              mergeCwd,
            );
            if (!mg.ok) {
              // Auto-resolve ONLY deterministic generated/append-only projections (audit TSVs, SOLUTION-ARCHITECTURE.md)
              // so concurrent initiatives never falsely conflict on timestamps/audit headers; fail closed on ANY real code/spec conflict.
              const unmerged = runGit(["diff", "--name-only", "--diff-filter=U"], mergeCwd).stdout
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean);
              const isGeneratedProjection = (p: string) =>
                p.endsWith(".tsv") ||
                p === "docs/SOLUTION-ARCHITECTURE.md" ||
                p === ".sdd/.compile-manifest.json" ||
                p === ".sdd/adr/README.md" ||
                p === "CLAUDE.md" ||
                p === "AGENTS.md" ||
                p === "GEMINI.md" ||
                p.startsWith(".sdd/audit/") ||
                p.startsWith("openspec/") ||
                p.startsWith("specs/") ||
                p.startsWith(".specify/") ||
                p.startsWith(".kiro/") ||
                p.startsWith(".claude/") ||
                p.startsWith(".agents/") ||
                p.startsWith(".agent/");
              if (unmerged.length > 0 && unmerged.every(isGeneratedProjection)) {
                for (const rel of unmerged) {
                  if (rel.endsWith(".tsv")) {
                    const full = path.join(mergeCwd, rel);
                    if (fs.existsSync(full)) {
                      const cleaned = fs
                        .readFileSync(full, "utf8")
                        .split(/\r?\n/)
                        .filter((line) => !/^(<<<<<<<|=======|>>>>>>>)/.test(line))
                        .join("\n");
                      atomicWriteFileSync(full, cleaned);
                      runGit(["add", rel], mergeCwd);
                    }
                  } else {
                    const coTheirs = runGit(["checkout", "--theirs", "--", rel], mergeCwd);
                    if (coTheirs.ok) {
                      runGit(["add", rel], mergeCwd);
                    } else {
                      // Deleted in theirs (e.g. rename/rename of old compiled initiative folder)
                      runGit(["rm", "-f", "--", rel], mergeCwd);
                    }
                  }
                }
                const finish = runGit(
                  [
                    ...GIT_AUTHOR_FLAGS,
                    "commit",
                    "-m",
                    `Merge ${pr.id}: ${pr.title} (${pr.branch} -> ${pr.base_branch})`,
                  ],
                  mergeCwd,
                );
                if (!finish.ok) {
                  runGit(["merge", "--abort"], mergeCwd);
                  throw new Error(`Merge conflict for ${pr.id} (${pr.branch} -> ${pr.base_branch}): ${finish.stderr || finish.stdout}`);
                }
              } else {
                runGit(["merge", "--abort"], mergeCwd);
                throw new Error(
                  `Merge conflict for ${pr.id} (${pr.branch} -> ${pr.base_branch}) on [${unmerged.join(", ")}]: ${mg.stderr || mg.stdout}`,
                );
              }
            }
          }

          const sha = runGit(["rev-parse", "--short", "HEAD"], mergeCwd).stdout || null;
          return { sha, mergeCwd: project };
        },
        { owner: `merge:${pr.id}`, ttlMs: 30_000, timeoutMs: 20_000 },
      );
      let mergeOutcome: ReturnType<typeof merge>;
      try {
        mergeOutcome = merge();
      } catch (error) {
        putBack();
        throw error;
      } finally {
        stageAgain();
      }
      mergeSha = mergeOutcome.sha;
      pr.status = "merged";
      pr.merged_at = now;
      pr.merge_commit = mergeSha;
      pr.comments.push({
        id: `C-${pr.comments.length + 1}`,
        author: opts.actor,
        role: "merger",
        stage: "merge",
        verdict: "MERGED",
        body: `Merged \`${pr.branch}\` into \`${pr.base_branch}\` (${this.config.merge_strategy ?? "merge"}${mergeSha ? ` @ ${mergeSha}` : ""})${opts.notes ? ` — ${opts.notes}` : ""}`,
        created_at: now,
      });
      persistPullRequest(mergeOutcome.mergeCwd, pr, this.config);
      if (path.resolve(mergeOutcome.mergeCwd) !== path.resolve(opts.rootDir)) {
        persistPullRequest(opts.rootDir, pr, this.config);
      }
      withFileLockSync(
        mergeLock,
        () => {
          const prsDirRel = this.config.prs_dir ?? ".sdd/prs";
          const ledgerFiles = [`${pr.id}.yaml`, `${pr.id}.md`].map((f) => path.posix.join(prsDirRel, f));
          runGit(["add", "--", ...ledgerFiles], mergeOutcome.mergeCwd);
          const staged = runGit(["diff", "--cached", "--name-only", "--", ...ledgerFiles], mergeOutcome.mergeCwd).stdout;
          if (staged) {
            // Name the files: this can be the person's own checkout, with other changes already staged
            runGit(
              [
                ...GIT_AUTHOR_FLAGS,
                "commit",
                "-m",
                `sdd(${pr.initiative_id}/pr-ledger): record merged ${pr.id}`,
                "--",
                ...ledgerFiles,
              ],
              mergeOutcome.mergeCwd,
            );
          }
        },
        { owner: `merge-ledger:${pr.id}`, ttlMs: 15_000, timeoutMs: 10_000 },
      );
      return pr;
    }

    pr.status = "merged";
    pr.merged_at = now;
    pr.merge_commit = mergeSha;
    pr.comments.push({
      id: `C-${pr.comments.length + 1}`,
      author: opts.actor,
      role: "merger",
      stage: "merge",
      verdict: "MERGED",
      body: `Merged \`${pr.branch}\` into \`${pr.base_branch}\` (${this.config.merge_strategy ?? "merge"}${mergeSha ? ` @ ${mergeSha}` : ""})${opts.notes ? ` — ${opts.notes}` : ""}`,
      created_at: now,
    });
    persistPullRequest(opts.rootDir, pr, this.config);
    return pr;
  }
}

interface ServerRequest {
  url: string;
  state: "open" | "merged" | "closed";
  mergeCommit: string | null;
}

const isUrl = (url: string | undefined) => /^https?:\/\//.test(url ?? "");

/**
 * Pull requests on a server. The record in `.sdd/prs/` is the Factory's own memory; only the server says what is merged.
 * If it refuses (a branch rule, a failed check, a conflict), that is the answer: nothing is merged on this machine instead.
 */
abstract class ServerVcsAdapter extends LocalGitVcsAdapter {
  protected abstract readonly service: "GitHub" | "GitLab";
  protected abstract find(rootDir: string, branch: string): ServerRequest | null;
  protected abstract createCommand(pr: PullRequestRecord): string[];
  protected abstract commentCommand(pr: PullRequestRecord, body: string): string[];

  private get remote(): string {
    return this.config.remote ?? "origin";
  }

  /** Pushes the branch and opens the request once there is something in it. Returns what went wrong, or null. */
  private publish(rootDir: string, pr: PullRequestRecord): string | null {
    const push = runGit(["push", "-u", this.remote, pr.branch], rootDir);
    if (!push.ok) return `Could not push '${pr.branch}' to '${this.remote}': ${push.stderr}`;
    if (isUrl(pr.url)) return null;
    // Servers refuse a request without commits, and at the start the branch is a copy of its base
    if (runGit(["rev-list", "--count", `${pr.base_branch}..${pr.branch}`], rootDir).stdout === "0") return null;
    const existing = this.find(rootDir, pr.branch);
    let url = existing?.state === "open" ? existing.url : undefined;
    if (!url) {
      const created = runCmd(this.createCommand(pr), rootDir);
      url = created.stdout.match(/https?:\/\/\S+/)?.[0];
      if (!created.ok || !url) return `${this.service} did not open a request for '${pr.branch}': ${created.stderr || created.stdout}`;
    }
    pr.url = url;
    persistPullRequest(rootDir, pr, this.config);
    return null;
  }

  private withHint(problem: string): Error {
    return new Error(`${problem}\nfactory.vcs.provider is '${this.id}'. To work without a server, set it to 'local-git' or pass --vcs local-git.`);
  }

  override ensureChangePr(opts: { rootDir: string; initiativeId: string; title: string; body?: string }): PullRequestRecord {
    const pr = super.ensureChangePr(opts);
    const problem = this.publish(opts.rootDir, pr);
    if (problem) throw this.withHint(problem);
    return pr;
  }

  override commitStage(opts: { rootDir: string; pr: PullRequestRecord; stage: string; message: string; actionId?: string }): string | null {
    const sha = super.commitStage(opts);
    const pr = readPullRequest(opts.rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr;
    // After the merge the server may have deleted the branch; pushing would bring it back
    if (!sha || pr.status === "merged") return sha;
    const problem = this.publish(opts.rootDir, pr);
    opts.pr.url = pr.url;
    // Once the request is open, a push that fails is repeated by the next one, and the merge insists on it
    if (problem && !isUrl(pr.url)) throw this.withHint(problem);
    return sha;
  }

  override postComment(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    comment: Omit<PullRequestComment, "id" | "created_at">;
    actionId?: string;
  }): PullRequestRecord {
    const pr = super.postComment(opts);
    const { verdict, author, stage, body, issues } = opts.comment;
    const findings = (issues ?? []).map((i) => `- ${i.description}${i.evidence ? ` (\`${i.evidence}\`)` : ""}`);
    if (isUrl(pr.url)) {
      runCmd(this.commentCommand(pr, [`**[${verdict}] ${author} (${stage})**`, body, findings.join("\n")].filter(Boolean).join("\n\n")), opts.rootDir);
    }
    return pr;
  }

  override recordApproval(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    gateId: string;
    actor: string;
    notes?: string;
    actionId?: string;
  }): PullRequestRecord {
    const pr = super.recordApproval(opts);
    if (isUrl(pr.url)) {
      runCmd(this.commentCommand(pr, `Approved gate \`${opts.gateId}\` by \`${opts.actor}\`${opts.notes ? `: ${opts.notes}` : ""}`), opts.rootDir);
    }
    return pr;
  }

  override mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string; actionId?: string; callerRootDir?: string }): PullRequestRecord {
    const { rootDir } = opts;
    const pr = readPullRequest(rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr;
    if (pr.status === "merged") return pr;
    const attCheck = validateVerificationAttestationForMerge(rootDir, pr, {
      actor: opts.actor,
      requireAttestation: this.config.merge_queue?.require_attestation,
    });
    if (!attCheck.ok) throw new Error(attCheck.reason ?? `Verification attestation failed for ${pr.id}`);

    let request = this.find(rootDir, pr.branch);
    // Someone may have merged it on the server already
    if (request?.state !== "merged") {
      const { callerRootDir } = opts;
      assertMayMerge(rootDir, pr, { callerRootDir });
      const previous = pr.status;
      const putBack = () => {
        pr.status = previous;
        pr.merged_at = null;
        persistPullRequest(rootDir, pr, this.config);
      };
      // The last commit already says "merged": it reaches the base branch only by being merged, and nobody has to commit there
      pr.status = "merged";
      pr.merged_at = new Date().toISOString();
      persistPullRequest(rootDir, pr, this.config);
      super.commitStage({ rootDir, pr, stage: "finalize", message: `finalize ${pr.id}` });
      // Pin the exact head commit verified locally and pass it to the provider merge command so concurrent pushes cannot slip in
      const headRes = runGit(["rev-parse", "--verify", `refs/heads/${pr.branch}^{commit}`], rootDir);
      const verifiedHeadSha = headRes.ok && headRes.stdout ? headRes.stdout : undefined;
      // Again, because that was a commit too
      const problem = whyNotMerge(rootDir, pr, { candidateRef: verifiedHeadSha, callerRootDir }) ?? this.publish(rootDir, pr);
      if (problem) {
        putBack();
        throw new RunError("merge-refused", problem);
      }
      const command = buildProviderMergeCommand(this.id as "github" | "gitlab", pr.branch, this.config, verifiedHeadSha);
      let merge = runCmd(command, rootDir);
      // Right after a push the server is still working out whether the branch can be merged
      for (let i = 0; i < 5 && !merge.ok && /try (the merge )?again|was modified|not mergeable: unknown|being checked/i.test(merge.stderr); i++) {
        Bun.sleepSync(2_000);
        merge = runCmd(command, rootDir);
      }
      request = this.find(rootDir, pr.branch);
      if (request?.state !== "merged") {
        putBack();
        if (merge.ok) return pr; // Accepted, but it waits for checks or a queue
        throw new Error(`${this.service} did not merge ${pr.url}: ${merge.stderr || merge.stdout}`);
      }
    }
    this.updateLocalBase(rootDir, pr);
    return { ...pr, status: "merged", merged_at: pr.merged_at ?? new Date().toISOString(), merge_commit: request.mergeCommit?.slice(0, 7) ?? null };
  }

  /** What `git pull` does, where the base branch is checked out. Leaves it alone when that would touch someone's changes. */
  private updateLocalBase(rootDir: string, pr: PullRequestRecord): void {
    const base = pr.base_branch;
    if (!runGit(["fetch", this.remote, base], rootDir).ok) return;
    const dir = folderOfBranch(rootDir, base);
    if (dir) {
      const putBack = removeRecordCopies(projectOnBranch(rootDir, base) ?? dir, `${this.remote}/${base}`);
      if (!runGit(["merge", "--ff-only", `${this.remote}/${base}`], dir).ok) putBack();
    } else runGit(["fetch", this.remote, `${base}:${base}`], rootDir);
  }
}

export class GitHubCliVcsAdapter extends ServerVcsAdapter {
  override id: VcsProviderId = "github";
  protected readonly service = "GitHub";

  constructor(config?: Partial<VcsConfig>) {
    super({ ...config, provider: "github", remote: config?.remote ?? "origin" });
  }

  protected find(rootDir: string, branch: string): ServerRequest | null {
    const view = runCmd(["gh", "pr", "view", branch, "--json", "url,state,mergeCommit"], rootDir);
    if (!view.ok) return null;
    const { url, state, mergeCommit } = JSON.parse(view.stdout) as { url: string; state: string; mergeCommit: { oid: string } | null };
    return { url, state: state.toLowerCase() as ServerRequest["state"], mergeCommit: mergeCommit?.oid ?? null };
  }

  protected createCommand(pr: PullRequestRecord): string[] {
    return ["gh", "pr", "create", "--base", pr.base_branch, "--head", pr.branch, "--title", pr.title, "--body", requestBody(pr)];
  }

  protected commentCommand(pr: PullRequestRecord, body: string): string[] {
    return ["gh", "pr", "comment", pr.branch, "--body", body];
  }
}

export class GitLabCliVcsAdapter extends ServerVcsAdapter {
  override id: VcsProviderId = "gitlab";
  protected readonly service = "GitLab";

  constructor(config?: Partial<VcsConfig>) {
    super({ ...config, provider: "gitlab", remote: config?.remote ?? "origin" });
  }

  protected find(rootDir: string, branch: string): ServerRequest | null {
    const view = runCmd(["glab", "mr", "view", branch, "--output", "json"], rootDir);
    if (!view.ok) return null;
    const mr = JSON.parse(view.stdout) as { web_url: string; state: string; merge_commit_sha?: string | null; squash_commit_sha?: string | null };
    const state = mr.state === "merged" ? "merged" : mr.state === "opened" ? "open" : "closed";
    return { url: mr.web_url, state, mergeCommit: mr.merge_commit_sha ?? mr.squash_commit_sha ?? null };
  }

  protected createCommand(pr: PullRequestRecord): string[] {
    return ["glab", "mr", "create", "--source-branch", pr.branch, "--target-branch", pr.base_branch, "--title", pr.title, "--description", requestBody(pr), "--yes"];
  }

  protected commentCommand(pr: PullRequestRecord, body: string): string[] {
    return ["glab", "mr", "note", pr.branch, "-m", body];
  }
}

const requestBody = (pr: PullRequestRecord) =>
  `Made by SDD Forge for \`${pr.initiative_id}\`. The request, the state and the audit trail are in \`.sdd/\` on this branch. Reviews appear below as comments.`;

const DEFAULT_GIT_PR_MCP_SCRIPT = path.resolve(import.meta.dir, "../../../scripts/mcp/git-pr-mcp.ts");

/**
 * Pluggable MCP-backed VCS Adapter (`factory.vcs.transport: "mcp"`).
 * Dispatches branch creation, stage commits, review PR comments, gate approvals, and PR merges
 * over standard MCP JSON-RPC 2.0 stdio to either the bundled local `scripts/mcp/git-pr-mcp.ts`
 * server OR any external GitHub/GitLab MCP server configured via `mcp_command` + `mcp_tool_map`.
 */
export class McpVcsAdapter implements VcsAdapter {
  id: VcsProviderId;
  config: VcsConfig;

  constructor(config?: Partial<VcsConfig>) {
    this.id = config?.provider ?? "local-git";
    this.config = {
      provider: this.id,
      transport: "mcp",
      mcp_server: config?.mcp_server ?? "sdd_git_pr",
      base_branch: "main",
      branch_prefix: "sdd/",
      merge_strategy: "merge",
      auto_merge_on_approve: true,
      auto_init_git: true,
      prs_dir: ".sdd/prs",
      ...config,
    };
  }

  private getServerSpec(rootDir: string): McpServerSpec {
    if (this.config.mcp_command && this.config.mcp_command.length > 0) {
      const [cmd, ...args] = this.config.mcp_command;
      return { command: cmd === "bun" ? process.execPath : cmd, args, cwd: rootDir };
    }
    return {
      command: process.execPath,
      args: [DEFAULT_GIT_PR_MCP_SCRIPT],
      cwd: rootDir,
    };
  }

  private toolName(key: "ensure_pr" | "commit_stage" | "post_comment" | "record_approval" | "merge_pr"): string {
    const defaults: Record<typeof key, string> = {
      ensure_pr: "vcs_ensure_change_pr",
      commit_stage: "vcs_commit_stage",
      post_comment: "vcs_post_pr_comment",
      record_approval: "vcs_record_pr_approval",
      merge_pr: "vcs_merge_pr",
    };
    return this.config.mcp_tool_map?.[key] ?? defaults[key];
  }

  ensureChangePr(opts: { rootDir: string; initiativeId: string; title: string; body?: string }): PullRequestRecord {
    const res = callMcpToolSync(this.getServerSpec(opts.rootDir), this.toolName("ensure_pr"), {
      root_dir: opts.rootDir,
      initiative_id: opts.initiativeId,
      title: opts.title,
      body: opts.body,
      vcs_config: this.config,
    });
    if (res.isError || !res.json) {
      throw new RunError("environment", `MCP VCS ensure_pr failed: ${res.text}`);
    }
    return res.json as PullRequestRecord;
  }

  commitStage(opts: { rootDir: string; pr: PullRequestRecord; stage: string; message: string; actionId?: string }): string | null {
    const res = callMcpToolSync(this.getServerSpec(opts.rootDir), this.toolName("commit_stage"), {
      root_dir: opts.rootDir,
      pr_id: opts.pr.id,
      stage: opts.stage,
      message: opts.message,
      action_id: opts.actionId,
      vcs_config: this.config,
    });
    if (res.isError) return null;
    const obj = res.json as { commit_sha?: string | null } | undefined;
    return obj?.commit_sha ?? null;
  }

  postComment(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    comment: Omit<PullRequestComment, "id" | "created_at">;
    actionId?: string;
  }): PullRequestRecord {
    const res = callMcpToolSync(this.getServerSpec(opts.rootDir), this.toolName("post_comment"), {
      root_dir: opts.rootDir,
      pr_id: opts.pr.id,
      comment: opts.actionId ? { ...opts.comment, action_id: opts.actionId } : opts.comment,
      action_id: opts.actionId,
      vcs_config: this.config,
    });
    if (res.isError || !res.json) {
      throw new RunError("environment", `MCP VCS post_comment failed: ${res.text}`);
    }
    return res.json as PullRequestRecord;
  }

  recordApproval(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    gateId: string;
    actor: string;
    notes?: string;
    actionId?: string;
  }): PullRequestRecord {
    const res = callMcpToolSync(this.getServerSpec(opts.rootDir), this.toolName("record_approval"), {
      root_dir: opts.rootDir,
      pr_id: opts.pr.id,
      gate_id: opts.gateId,
      actor: opts.actor,
      notes: opts.notes,
      action_id: opts.actionId,
      vcs_config: this.config,
    });
    if (res.isError || !res.json) {
      throw new RunError("environment", `MCP VCS record_approval failed: ${res.text}`);
    }
    return res.json as PullRequestRecord;
  }

  mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string; actionId?: string; callerRootDir?: string }): PullRequestRecord {
    // Here, because the server on the other side can be anybody's
    assertMayMerge(opts.rootDir, readPullRequest(opts.rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr, { callerRootDir: opts.callerRootDir });
    const res = callMcpToolSync(this.getServerSpec(opts.rootDir), this.toolName("merge_pr"), {
      root_dir: opts.rootDir,
      pr_id: opts.pr.id,
      actor: opts.actor,
      notes: opts.notes,
      action_id: opts.actionId,
      vcs_config: this.config,
      // Only our own server knows it: that is where the record of runs of the data reconciliation is
      ...(opts.callerRootDir && opts.callerRootDir !== opts.rootDir && hasReconcileMapping(opts.rootDir) ? { caller_root_dir: opts.callerRootDir } : {}),
    });
    if (res.isError || !res.json) {
      throw new RunError("environment", `MCP VCS merge_pr failed: ${res.text}`);
    }
    return res.json as PullRequestRecord;
  }
}

export function createVcsAdapter(config?: Partial<VcsConfig>): VcsAdapter {
  const provider: VcsProviderId = config?.provider ?? "disabled";
  if (provider === "disabled") {
    return new DisabledVcsAdapter(config);
  }
  if (config?.transport === "mcp") {
    if (isContainedRun()) {
      throw new RunError("settings", "VCS transport 'mcp' starts a project-configured MCP server on this computer, which is refused in contained mode. Use --vcs-transport cli or disable VCS.");
    }
    return new McpVcsAdapter(config);
  }
  switch (provider) {
    case "local-git":
      return new LocalGitVcsAdapter(config);
    case "github":
      return new GitHubCliVcsAdapter(config);
    case "gitlab":
      return new GitLabCliVcsAdapter(config);
    default:
      return new DisabledVcsAdapter(config);
  }
}
