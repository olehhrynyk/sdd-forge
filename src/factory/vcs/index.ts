import fs from "node:fs";
import path from "node:path";
import { callMcpToolSync, type McpServerSpec } from "../../mcp-client.ts";
import { installGitPreCommitHook, scanStagedSecrets } from "../../secret-scanner.ts";
import type {
  PullRequestComment,
  PullRequestRecord,
  VcsConfig,
  VcsProviderId,
  VerificationAttestation,
} from "../../types.ts";
import { atomicWriteFileSync, resolveRepoStateDir, withFileLockSync } from "../concurrency.ts";
import { hasFactoryChanges, stageFactoryChanges, unstageHeldFiles } from "../user-changes.ts";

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
  mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string; actionId?: string }): PullRequestRecord;
}

const GIT_AUTHOR_FLAGS = ["-c", "user.name=SDD Factory", "-c", "user.email=sdd-factory@local"];

function runCmd(cmd: string[], cwd: string): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
    exitCode: proc.exitCode,
  };
}

function runGit(args: string[], cwd: string) {
  return runCmd(["git", ...args], cwd);
}

function slugifyBranchPart(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "change";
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
): string[] {
  const useProviderQueue = config?.merge_queue?.mode === "provider-native";
  if (provider === "github") {
    const stratFlag =
      config?.merge_strategy === "squash"
        ? "--squash"
        : config?.merge_strategy === "ff-only"
          ? "--rebase"
          : "--merge";
    return useProviderQueue
      ? ["gh", "pr", "merge", branch, stratFlag, "--auto"]
      : ["gh", "pr", "merge", branch, stratFlag];
  }
  return useProviderQueue
    ? ["glab", "mr", "merge", branch, "--auto-merge", "--yes"]
    : ["glab", "mr", "merge", branch, "--yes"];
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
          if (!co.ok) throw new Error(`Failed to checkout branch '${branch}': ${co.stderr}`);
        } else {
          // Branch cleanly from baseBranch
          const co = runGit(["checkout", "-b", branch, baseBranch], opts.rootDir);
          if (!co.ok) throw new Error(`Failed to create branch '${branch}' from '${baseBranch}': ${co.stderr}`);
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

    if (opts.actionId) {
      pr.completed_action_ids = [...new Set([...(pr.completed_action_ids ?? []), opts.actionId])];
      persistPullRequest(opts.rootDir, pr, this.config);
    }

    if (!stageFactoryChanges(opts.rootDir)) return null;
    const secretScan = scanStagedSecrets(opts.rootDir);
    if (!secretScan.ok) {
      runGit(["reset"], opts.rootDir);
      const details = secretScan.findings.map((f) => `[${f.rule}] ${f.file}: ${f.message}`).join("; ");
      throw new Error(`Secret guard (${secretScan.engine}) blocked git commit in stage '${opts.stage}': ${details}`);
    }
    const cleanMsg = opts.message.replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    const commit = runGit(
      [...GIT_AUTHOR_FLAGS, "commit", "-m", `sdd(${opts.stage}): ${cleanMsg}`],
      opts.rootDir,
    );
    if (!commit.ok) return null;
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

  mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string; actionId?: string }): PullRequestRecord {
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

    if (isGit) {
      // Ensure any final PR ledger metadata on the change branch is committed before merging
      this.commitStage({ rootDir: opts.rootDir, pr, stage: "finalize", message: `finalize ${pr.id} before merge` });
      unstageHeldFiles(opts.rootDir);
    }

    if (isGit) {
      const stateDir = resolveRepoStateDir(opts.rootDir);
      const mergeLock = path.join(stateDir, "locks", "merge.lock");
      const mergeOutcome = withFileLockSync(
        mergeLock,
        () => {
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

          // Clear stale untracked `.sdd/` seed files in mergeCwd that are tracked on pr.branch
          // (e.g., `.sdd/initiatives/<id>/context.yaml` initialized before branching) so git merge won't abort.
          const untrackedRes = runGit(["ls-files", "--others", "--exclude-standard"], mergeCwd);
          if (untrackedRes.ok && untrackedRes.stdout) {
            const branchTreeRes = runGit(["ls-tree", "-r", "--name-only", pr.branch], mergeCwd);
            const branchFiles = new Set(
              (branchTreeRes.ok ? branchTreeRes.stdout : "")
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean),
            );
            for (const rel of untrackedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
              if (rel.startsWith(".sdd/") && branchFiles.has(rel)) {
                const full = path.join(mergeCwd, rel);
                if (fs.existsSync(full)) fs.rmSync(full, { force: true });
              }
            }
          }

          const strategy = this.config.merge_strategy ?? "merge";
          if (strategy === "squash") {
            const sq = runGit(["merge", "--squash", pr.branch], mergeCwd);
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
            const ff = runGit(["merge", "--ff-only", pr.branch], mergeCwd);
            if (!ff.ok) throw new Error(`Fast-forward merge failed for ${pr.id}: ${ff.stderr}`);
          } else {
            const mg = runGit(
              [
                ...GIT_AUTHOR_FLAGS,
                "merge",
                "--no-ff",
                "-m",
                `Merge ${pr.id}: ${pr.title} (${pr.branch} -> ${pr.base_branch})`,
                pr.branch,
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
          return { sha, mergeCwd };
        },
        { owner: `merge:${pr.id}`, ttlMs: 30_000, timeoutMs: 20_000 },
      );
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

export class GitHubCliVcsAdapter extends LocalGitVcsAdapter {
  override id: VcsProviderId = "github";

  constructor(config?: Partial<VcsConfig>) {
    super({ ...config, provider: "github", remote: config?.remote ?? "origin" });
  }

  override ensureChangePr(opts: { rootDir: string; initiativeId: string; title: string; body?: string }): PullRequestRecord {
    const pr = super.ensureChangePr(opts);
    const remote = this.config.remote ?? "origin";
    const push = runGit(["push", "-u", remote, pr.branch], opts.rootDir);
    if (push.ok) {
      const view = runCmd(["gh", "pr", "view", pr.branch, "--json", "url,number"], opts.rootDir);
      if (view.ok && view.stdout) {
        try {
          const parsed = JSON.parse(view.stdout) as { url?: string; number?: number };
          if (parsed.url) pr.url = parsed.url;
          persistPullRequest(opts.rootDir, pr, this.config);
          return pr;
        } catch {
          // Fall through to create
        }
      }
      const created = runCmd(
        [
          "gh",
          "pr",
          "create",
          "--base",
          pr.base_branch,
          "--head",
          pr.branch,
          "--title",
          pr.title,
          "--body",
          opts.body ?? `SDD Change PR for initiative \`${pr.initiative_id}\``,
        ],
        opts.rootDir,
      );
      if (created.ok && created.stdout) {
        pr.url = created.stdout.split("\n").pop()?.trim() || pr.url;
        persistPullRequest(opts.rootDir, pr, this.config);
      }
    }
    return pr;
  }

  override postComment(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    comment: Omit<PullRequestComment, "id" | "created_at">;
  }): PullRequestRecord {
    const pr = super.postComment(opts);
    const body = `**[${opts.comment.verdict}] ${opts.comment.author} (${opts.comment.stage})**\n\n${opts.comment.body}`;
    runCmd(["gh", "pr", "comment", pr.branch, "--body", body], opts.rootDir);
    return pr;
  }

  override recordApproval(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    gateId: string;
    actor: string;
    notes?: string;
  }): PullRequestRecord {
    const pr = super.recordApproval(opts);
    runCmd(
      ["gh", "pr", "comment", pr.branch, "--body", `Approved gate \`${opts.gateId}\` by \`${opts.actor}\`${opts.notes ? `: ${opts.notes}` : ""}`],
      opts.rootDir,
    );
    return pr;
  }

  override mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string }): PullRequestRecord {
    const latestPr = readPullRequest(opts.rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr;
    const remote = this.config.remote ?? "origin";
    const attCheck = validateVerificationAttestationForMerge(opts.rootDir, latestPr, {
      actor: opts.actor,
      requireAttestation: this.config.merge_queue?.require_attestation,
    });
    if (!attCheck.ok) {
      throw new Error(attCheck.reason ?? `Verification attestation failed for ${latestPr.id}`);
    }
    this.commitStage({ rootDir: opts.rootDir, pr: latestPr, stage: "finalize", message: `finalize ${latestPr.id}` });
    runGit(["push", remote, latestPr.branch], opts.rootDir);
    const mergeCmd = buildProviderMergeCommand("github", latestPr.branch, this.config);
    const remoteMerge = runCmd(mergeCmd, opts.rootDir);
    if (remoteMerge.ok) {
      const pr = readPullRequest(opts.rootDir, latestPr.id, this.config.prs_dir) ?? latestPr;
      pr.status = "merged";
      pr.merged_at = new Date().toISOString();
      persistPullRequest(opts.rootDir, pr, this.config);
      return pr;
    }
    return super.mergePr(opts);
  }
}

export class GitLabCliVcsAdapter extends LocalGitVcsAdapter {
  override id: VcsProviderId = "gitlab";

  constructor(config?: Partial<VcsConfig>) {
    super({ ...config, provider: "gitlab", remote: config?.remote ?? "origin" });
  }

  override ensureChangePr(opts: { rootDir: string; initiativeId: string; title: string; body?: string }): PullRequestRecord {
    const pr = super.ensureChangePr(opts);
    const remote = this.config.remote ?? "origin";
    const push = runGit(["push", "-u", remote, pr.branch], opts.rootDir);
    if (push.ok) {
      const created = runCmd(
        [
          "glab",
          "mr",
          "create",
          "--source-branch",
          pr.branch,
          "--target-branch",
          pr.base_branch,
          "--title",
          pr.title,
          "--description",
          opts.body ?? `SDD Change MR for initiative \`${pr.initiative_id}\``,
          "--yes",
        ],
        opts.rootDir,
      );
      if (created.ok && created.stdout) {
        const urlMatch = created.stdout.match(/https?:\/\/\S+/);
        if (urlMatch) pr.url = urlMatch[0];
        persistPullRequest(opts.rootDir, pr, this.config);
      }
    }
    return pr;
  }

  override postComment(opts: {
    rootDir: string;
    pr: PullRequestRecord;
    comment: Omit<PullRequestComment, "id" | "created_at">;
  }): PullRequestRecord {
    const pr = super.postComment(opts);
    const body = `**[${opts.comment.verdict}] ${opts.comment.author} (${opts.comment.stage})**\n\n${opts.comment.body}`;
    runCmd(["glab", "mr", "note", pr.branch, "-m", body], opts.rootDir);
    return pr;
  }

  override mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string }): PullRequestRecord {
    const latestPr = readPullRequest(opts.rootDir, opts.pr.id, this.config.prs_dir) ?? opts.pr;
    const remote = this.config.remote ?? "origin";
    const attCheck = validateVerificationAttestationForMerge(opts.rootDir, latestPr, {
      actor: opts.actor,
      requireAttestation: this.config.merge_queue?.require_attestation,
    });
    if (!attCheck.ok) {
      throw new Error(attCheck.reason ?? `Verification attestation failed for ${latestPr.id}`);
    }
    this.commitStage({ rootDir: opts.rootDir, pr: latestPr, stage: "finalize", message: `finalize ${latestPr.id}` });
    runGit(["push", remote, latestPr.branch], opts.rootDir);
    const mergeCmd = buildProviderMergeCommand("gitlab", latestPr.branch, this.config);
    const remoteMerge = runCmd(mergeCmd, opts.rootDir);
    if (remoteMerge.ok) {
      const pr = readPullRequest(opts.rootDir, latestPr.id, this.config.prs_dir) ?? latestPr;
      pr.status = "merged";
      pr.merged_at = new Date().toISOString();
      persistPullRequest(opts.rootDir, pr, this.config);
      return pr;
    }
    return super.mergePr(opts);
  }
}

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
      throw new Error(`MCP VCS ensure_pr failed: ${res.text}`);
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
      throw new Error(`MCP VCS post_comment failed: ${res.text}`);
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
      throw new Error(`MCP VCS record_approval failed: ${res.text}`);
    }
    return res.json as PullRequestRecord;
  }

  mergePr(opts: { rootDir: string; pr: PullRequestRecord; actor: string; notes?: string; actionId?: string }): PullRequestRecord {
    const res = callMcpToolSync(this.getServerSpec(opts.rootDir), this.toolName("merge_pr"), {
      root_dir: opts.rootDir,
      pr_id: opts.pr.id,
      actor: opts.actor,
      notes: opts.notes,
      action_id: opts.actionId,
      vcs_config: this.config,
    });
    if (res.isError || !res.json) {
      throw new Error(`MCP VCS merge_pr failed: ${res.text}`);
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
