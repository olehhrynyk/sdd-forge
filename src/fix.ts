import fs from "node:fs";
import path from "node:path";
import { commandHint } from "./framework.ts";
import { INPUTS_THAT_COUNT } from "./factory/review-rules.ts";
import { isExcludedFromDiffBudget } from "./factory/scope-guard.ts";
import { listHeldProjectFiles, listHeldUserFiles } from "./factory/user-changes.ts";
import { evaluateProtectedChangePolicy } from "./guardrails.ts";
import { listInitiatives, newContext, normalizeInitiativeId, readYamlFile, resolveContextRelPath, titleWithTicket } from "./loader.ts";
import { listGeneratedPaths } from "./managed-files.ts";
import { detectBaseBranch } from "./repo-detect.ts";
import { runCommand } from "./run-command.ts";
import type { LoadedProject, SddConfig, SddContext } from "./types.ts";

/**
 * The short path for a small change: one task, no discovery, requirements, spec or plan stage. The description the
 * person typed is the spec. Reviewed and verified by the Factory (four agent calls), or done by hand in a session.
 */

const FIX_LIMITS = { max_files: 8, max_lines: 300 };
/** Reviewers get the change itself, so they need not search for it. Longer ones are cut. */
const MAX_DIFF_CHARS = 60_000;

const git = (args: string[], cwd: string) => {
  const proc = runCommand(["git", ...args], { cwd });
  return { ok: proc.exitCode === 0, stdout: proc.stdout.toString() };
};

/**
 * The Factory's working files that stay out of a small fix's commits, so its pull request shows the change and one
 * short record (`.sdd/initiatives/<id>/`, `.sdd/audit/<id>.tsv`).
 */
export const FIX_LOCAL_FILES = [
  ".sdd/prs/**",
  ".sdd/graph/**",
  ".sdd/cache/**",
  ".sdd/audit/slices/**",
  ".sdd/audit/*.json",
  ".sdd/audit/*.jsonl",
  ".sdd/audit/*.txt",
  ".sdd/audit/*.md",
];

export const isFix = (context: SddContext): boolean => context.initiative.change_tier === "fix";

export interface FixRequest {
  what: string;
  /** Where to start looking. A hint: other files may change too. */
  files?: string[];
  /** Ticket key or any other id; taken from the start of `what` or made up when missing. */
  id?: string;
}

/** `DATA-42: ...`, `DATA-42 - ...` or `[DATA-42] ...`. A bare `UTF-8 names break` is not a ticket. */
const LEADING_TICKET = /^(?:\[([A-Z][A-Z0-9_]*-\d+)\]:?|([A-Z][A-Z0-9_]*-\d+)(?::|\s+[–—-]))\s+/;

function slugFromText(text: string): string {
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let slug = "fix";
  for (const word of words) {
    if (slug.length + word.length > 40) break;
    slug += `-${word}`;
  }
  return slug;
}

export function toProjectPath(rootDir: string, cwd: string, file: string): string {
  const rel = path.relative(rootDir, path.resolve(cwd, file)).replaceAll(path.sep, "/");
  if (!rel || rel.startsWith("../") || rel === ".." || path.isAbsolute(rel)) {
    throw new Error(`'${file}' is outside this project (${rootDir}).`);
  }
  return rel;
}

function renderFixSpec(title: string, what: string, files: string[]): string {
  // One bullet without blank lines: that is what gets cut out of the spec for the implementer
  const lines = what.trim().split(/\r?\n/).filter((line) => line.trim()).map((line) => `  > ${line}`);
  if (files.length > 0) lines.push(`  Start looking in: ${files.map((f) => `\`${f}\``).join(", ")}`);
  return `# Fix: ${title}

## Requirements

- **REQ-01**: The request below is settled. If it describes a fault, that is what happens today and must no longer happen; if it says what should happen, that is what happens.
${lines.join("\n")}
- **REQ-02**: A test fails without this change and passes with it. When no automated test can show the problem (wording, documentation, configuration), the report says so and names the check that was run instead.

## Assumptions

- What works today keeps working. Settling the same fault for other inputs too is part of REQ-01, not extra scope.

## Public Testing Seams

- The existing function, endpoint, command or page where the problem shows.
`;
}

/** Records a new small fix, ready to be worked on. */
export function startFix(rootDir: string, request: FixRequest, cwd = rootDir): { id: string; title: string; contextPath: string } {
  const root = path.resolve(rootDir);
  const leading = LEADING_TICKET.exec(request.what);
  const ticket = request.id ?? leading?.[1] ?? leading?.[2];
  const what = request.what.replace(LEADING_TICKET, "").trim() || request.what.trim();
  if (!what) throw new Error("Say what to fix.");
  const files = (request.files ?? []).map((f) => toProjectPath(root, cwd, f));

  const wanted = ticket ? normalizeInitiativeId(ticket) : slugFromText(what);
  let id = wanted;
  for (let n = 2; fs.existsSync(path.join(root, resolveContextRelPath(id))); n++) {
    const existing = readYamlFile<SddContext>(path.join(root, resolveContextRelPath(id)));
    if (existing.stage.current !== "done") {
      throw new Error(`'${ticket ?? id}' is already open (${existing.initiative.title}). ${commandHint(`Continue it with: bun src/cli.ts fix --id ${ticket ?? id}`)}`);
    }
    id = `${wanted}-${n}`;
  }

  const firstLine = what.split(/\r?\n/)[0];
  const title = titleWithTicket(ticket ?? "", firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine);
  const contextPath = resolveContextRelPath(id);
  const specPath = `${path.posix.dirname(contextPath)}/spec.md`;
  const ctx = newContext(readYamlFile<SddConfig>(path.join(root, ".sdd/config.yaml")), {
    id,
    title,
    changeTier: "fix",
    artifacts: { spec_path: specPath, design_path: null, tasks_path: null, audit_trail_path: `.sdd/audit/${id}.tsv` },
  });
  ctx.initiative.base_commit = git(["rev-parse", "HEAD"], root).stdout.trim() || null;
  ctx.stage = { ...ctx.stage, current: "implementation", status: "in_progress" };
  // The record is committed with the fix, so leave out the stages a fix does not have
  delete ctx.discovery;
  ctx.checks = {};
  for (const [gateId, gate] of Object.entries(ctx.gates)) if (gate.mode === "disabled") delete ctx.gates[gateId];
  ctx.tasks = [
    {
      id: "T-01",
      title,
      slice_type: "vertical_slice",
      seam: "the existing interface where the problem shows",
      status: "ready",
      blocked_by: [],
      output_paths: [],
      acceptance_criteria: ["REQ-01 is met", "The whole test suite passes"],
      spec_refs: ["REQ-01", "REQ-02"],
    },
  ];
  fs.mkdirSync(path.join(root, path.dirname(contextPath)), { recursive: true });
  fs.writeFileSync(path.join(root, specPath), renderFixSpec(title, what, files), "utf8");
  fs.writeFileSync(path.join(root, contextPath), Bun.YAML.stringify(ctx, null, 2), "utf8");
  return { id, title, contextPath };
}

/** Fixes that wait for approval on a branch of their own, and are on the base branch: someone merged them there by hand. */
function mergedByHand(rootDir: string): Set<string> {
  const configured = readYamlFile<SddConfig>(path.join(rootDir, ".sdd/config.yaml")).factory?.vcs?.base_branch ?? "main";
  const onBranch = (branch: string) => git(["ls-tree", "-r", "--name-only", branch, ".sdd/initiatives/"], rootDir);
  const listed = onBranch(configured);
  const files = (listed.ok ? listed : onBranch(detectBaseBranch(rootDir))).stdout.split("\n");
  return new Set(files.map((f) => /^\.sdd\/initiatives\/([^/]+)\/context\.yaml$/.exec(f)?.[1] ?? "").filter(Boolean));
}

export function listOpenFixes(rootDir: string): Array<{ id: string; title: string; stage: string; status: string }> {
  const open = listInitiatives(rootDir).filter((i) => i.sharded && i.changeTier === "fix" && i.stage !== "done");
  if (!open.some((i) => i.status === "awaiting_gate")) return open;
  const merged = mergedByHand(rootDir);
  return open.filter((i) => i.status !== "awaiting_gate" || !merged.has(i.id));
}

// --- What the fix changed ----------------------------------------------------------------------

export interface FixChange {
  /** Project-relative, without SDD Forge's own records and generated files. */
  files: string[];
  deleted: string[];
  /** Added plus removed, without lock files and snapshots. */
  lines: number;
}

/** Everything that differs from where the fix started, committed or not. Null without git. */
export function measureFix(rootDir: string, context: SddContext, onlyFiles?: string[]): FixChange | null {
  const base = context.initiative.base_commit;
  if (!base || !git(["cat-file", "-e", `${base}^{commit}`], rootDir).ok) return null;
  const generated = new Set(listGeneratedPaths(rootDir));
  const notMine = new Set(listHeldProjectFiles(rootDir));
  const counts = (file: string) =>
    onlyFiles ? onlyFiles.includes(file) : !file.startsWith(".sdd/") && !generated.has(file) && !notMine.has(file);

  const change: FixChange = { files: [], deleted: [], lines: 0 };
  const record = (file: string, lines: number) => {
    if (!counts(file)) return;
    (fs.existsSync(path.join(rootDir, file)) ? change.files : change.deleted).push(file);
    if (!isExcludedFromDiffBudget(file)) change.lines += lines;
  };
  for (const row of git(["diff", "--numstat", "-z", "--no-renames", "--relative", base], rootDir).stdout.split("\0")) {
    const [added, removed, file] = row.split("\t");
    if (file) record(file, (Number(added) || 0) + (Number(removed) || 0));
  }
  for (const file of git(["ls-files", "--others", "--exclude-standard", "-z"], rootDir).stdout.split("\0")) {
    if (!file || !counts(file)) continue;
    const content = fs.readFileSync(path.join(rootDir, file));
    record(file, content.includes(0) ? 0 : content.toString("utf8").split("\n").length - 1);
  }
  change.files.sort();
  return change;
}

/** The change as a patch, for reviewers whose tools cannot run git. */
export function fixDiff(rootDir: string, context: SddContext): string {
  const change = measureFix(rootDir, context);
  if (!change) return "";
  const paths = [...change.files, ...change.deleted];
  const tracked = paths.length > 0 ? git(["diff", "--no-renames", "--relative", context.initiative.base_commit!, "--", ...paths], rootDir).stdout : "";
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths], rootDir)
    .stdout.split("\0")
    .filter((f) => f && change.files.includes(f))
    .map((f) => git(["diff", "--no-index", "--", "/dev/null", f], rootDir).stdout);
  const diff = [tracked, ...untracked].join("");
  return diff.length > MAX_DIFF_CHARS
    ? `${diff.slice(0, MAX_DIFF_CHARS)}\n[cut here: ${diff.length - MAX_DIFF_CHARS} more characters; read the files for the rest]`
    : diff;
}

/** What reviewers of a small fix have seen and blocked so far in this run. */
export interface FixReview {
  /** The change as they saw it last. */
  diff: string;
  findings: Array<{ id?: string; axis?: string; description?: string; evidence?: string }>;
}

/** Without these, a strict model also blocks a correct fix. */
const FIX_REVIEW_TERMS =
  `${INPUTS_THAT_COUNT} Something is broken when a result that was right is now wrong, not when a result changes because the same fault is settled there too. A missing test for one more case is a warning.`;

/**
 * What reviewers of a small fix are asked, and what they get to see. The first review looks at everything. After a repair
 * only the earlier findings and the repair can block: a strict model finds one more unusual input every time, and the run
 * would never end.
 */
export function fixReviewTask(files: string[], diff: string, previous: FixReview | null, ownNotes: string[]): { objective: string; shown: Array<{ label: string; content: string }> } {
  const change = { label: "The change under review", content: diff };
  const notes = ownNotes.length > 0 ? [{ label: "Your earlier warnings", content: ownNotes.map((note) => `- ${note}`).join("\n") }] : [];
  const askNotes = ownNotes.length > 0 ? " You also see your earlier warnings. If one still applies, report it again as a warning; one that you leave out counts as settled." : "";
  const scope = `Judge the change shown below (${files.join(", ")}) and the code it touches, not the rest of the repository.`;
  if (!previous) {
    const objective = `This is a small fix. ${scope} Block it if it does not settle REQ-01, breaks something, has no test that fails without it although one is possible, or changes more than it had to. The request may give only one example: work out which other inputs take the same path through the changed code, edge values included, and check those too. ${FIX_REVIEW_TERMS} Name everything you find now: a repeat review only checks the repair.${askNotes}`;
    return { objective, shown: [change, ...notes] };
  }
  const findings = previous.findings.map((f) => `- [${f.id}/${f.axis}] ${f.description}${f.evidence ? ` (${f.evidence})` : ""}`);
  return {
    objective: `This is a repeat review of a small fix, after a repair. ${scope} You also see the change as it was before the repair, and the earlier findings. Only two things can block it now: (1) an earlier finding is not settled, for the inputs it names or for others that fail for the same reason; (2) the repair itself broke something. ${FIX_REVIEW_TERMS} Everything else you notice is a warning, also when it concerns REQ-01: it was there before the repair, and the person who approves the fix gets to see it.${askNotes}`,
    shown: [change, { label: "The change as it was before the repair", content: previous.diff }, { label: "Earlier findings", content: findings.join("\n") }, ...notes],
  };
}

/** What reviewers noticed without blocking the fix, for the person who approves it. Several of them may say the same. */
export function openNotes(context: SddContext, axis?: string): string[] {
  const oneLine = (text: unknown) => String(text ?? "").replace(/\s+/g, " ").trim();
  const notes = (context.issues ?? []).filter((i) => i.status === "open" && i.severity !== "blocking" && (!axis || i.axis === axis));
  return [...new Set(notes.map((i) => `${oneLine(i.description)}${i.evidence ? ` (${oneLine(i.evidence)})` : ""}`))];
}

/** Text of a file before this fix or this branch, or null when it did not exist or nobody can tell. */
export function contentBeforeChange(rootDir: string, context: SddContext, file: string): string | null {
  const base = isFix(context) ? context.initiative.base_commit : branchPoint(rootDir, context.pull_request?.base_branch);
  const res = base ? git(["show", `${base}:./${file}`], rootDir) : null;
  return res?.ok ? res.stdout : null;
}

/** Where the current branch left its base, or null on the base itself: there, nothing tells old from new. */
function branchPoint(rootDir: string, baseBranch: string | undefined): string | null {
  if (!baseBranch) return null;
  const point = git(["merge-base", "HEAD", baseBranch], rootDir).stdout.trim();
  return point && point !== git(["rev-parse", "HEAD"], rootDir).stdout.trim() ? point : null;
}

function oversizeReason(config: SddConfig, change: FixChange): string | null {
  const limits = { ...FIX_LIMITS, ...config.governance.fix_limits };
  const files = [...change.files, ...change.deleted].filter((f) => !isExcludedFromDiffBudget(f)).length;
  if (files <= limits.max_files && change.lines <= limits.max_lines) return null;
  return `larger than a small fix: ${files} file(s), ${change.lines} line(s) (governance.fix_limits: ${limits.max_files} files, ${limits.max_lines} lines)`;
}

/**
 * Updates the record to what was really changed. A fix that grew past the limits, or that touches what only a person may
 * change, then needs a person to merge it. `onlyFiles`: the files that belong to it, when somebody named them.
 */
export function recordFixChange(project: LoadedProject, change: FixChange, options: { onlyFiles?: string[]; callerRootDir?: string; localSettings?: string[] } = {}): void {
  const { context, config, rootDir } = project;
  for (const task of context.tasks) task.output_paths = change.files;
  const policy = evaluateProtectedChangePolicy(rootDir, {
    baseRef: context.initiative.base_commit ?? undefined,
    callerRootDir: options.callerRootDir,
    exclude: listHeldUserFiles(rootDir),
    excludeInProject: options.localSettings,
    onlyFiles: options.onlyFiles,
  });
  const reasons = [oversizeReason(config, change), ...policy.reasons].filter((reason) => reason !== null);
  if (reasons.length > 0) context.initiative.needs_person = reasons.join("; and ");
  else delete context.initiative.needs_person;
}
