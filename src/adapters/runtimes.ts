import fs from "node:fs";
import path from "node:path";
import { resolveEffectiveGraphProvider } from "../context-graph.ts";
import { FRAMEWORK_ROOT, isInsideFramework, toInstalledText } from "../framework.ts";
import { collectInputsInventory } from "../inputs-manifest.ts";
import { FACTORY_ROLES, resolveRoleModel } from "../models.ts";
import { PRIVATE_DATA_GUARD, PRIVATE_DATA_PRECHECK } from "../reconcile/privacy.ts";
import { renderOwnFolderRules, SHARED_CHECKOUT_GUARD } from "../shared-checkout.ts";
import type { EmittedFile, FactoryDriverId, LoadedProject, RuntimeAdapterSpec, RuntimeId } from "../types.ts";

function renderContextGraphRule(project: LoadedProject): string {
  const resolved = resolveEffectiveGraphProvider(project.rootDir, project.config.context_graph, { deterministic: true });
  if (!resolved) return "";
  const fallbackNote = resolved.fallbackUsed
    ? ` *(configured: \`${resolved.configured}\`; active fallback: \`${resolved.mcpServerName}\`)*`
    : "";
  return `6. **Query the Context Graph First** (\`${resolved.mcpServerName}\` via \`.mcp.json\`${fallbackNote}): If your session has its tools, query them before broad \`Grep\`/\`Glob\` for structural dependencies, SQL table lineage, contract links, and change blast radius. If not, search the files; that is no reason to stop and no review finding.\n`;
}

// A session may `cd` into a subfolder, and a hook that cannot be found lets the write through
export const claudeHook = (script: string) => `bash "$CLAUDE_PROJECT_DIR/${script}"`;
export const CLAUDE_EDIT_TOOLS = "Write|Edit|MultiEdit";
/** The guard also stops whoever reads values of reconciled data. An entry of its own, so that both stay easy to find. */
export const CLAUDE_READ_TOOLS = "Read|Grep|Glob|Bash|NotebookRead";
/** Worktrees start from what is checked out. By default Claude Code takes the server's version, which can be older. */
export const CLAUDE_WORKTREES = { worktree: { baseRef: "head" } };

export const CODEX_GUARD_PATH = ".codex/hooks/sdd-pre-tool-use.sh";
/**
 * Codex can be started in any subfolder. Everyone approves this exact text once, so changing it asks them again. That is why it
 * still names only `apply_patch`: the script also judges a shell command, for a team that adds `Bash` in its own entry.
 */
export function codexHooksConfig(): string {
  const findGuard = `d=$PWD; until [ -f "$d/${CODEX_GUARD_PATH}" ] || [ "$d" = / ]; do d=$(dirname "$d"); done; [ ! -f "$d/${CODEX_GUARD_PATH}" ] || exec bash "$d/${CODEX_GUARD_PATH}"`;
  const guard = { type: "command", command: `sh -c '${findGuard}'`, timeout: 15, statusMessage: "SDD write guard" };
  return `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^apply_patch$", hooks: [guard] }] } }, null, 2)}\n`;
}

const RUNTIME_DRIVER: Partial<Record<RuntimeId, FactoryDriverId>> = {
  "claude-code": "claude-cli",
  codex: "codex-cli",
  antigravity: "antigravity-cli",
};

function renderRolePolicyTable(project: LoadedProject, runtime: RuntimeAdapterSpec): string {
  const lines: string[] = ["| SDD Role | Model | Effort |", "|---|---|---|"];
  for (const role of FACTORY_ROLES) {
    const { model, effort } = resolveRoleModel(project, role, RUNTIME_DRIVER[runtime.id], { ignoreEnv: true });
    lines.push(`| \`${role}\` | \`${model}\` | \`${effort}\` |`);
  }
  return lines.join("\n");
}

function renderActivePacksSummary(project: LoadedProject): string {
  if (project.activePacks.length === 0) return "- None (domain-agnostic core only)";
  return project.activePacks
    .map((p) => {
      const rules = p.stage_hooks?.implementation?.safety_rules ?? [];
      const checklists = p.stage_hooks?.validation?.checklists ?? [];
      return [
        `- **${p.name}** (\`${p.id}\`)`,
        checklists.length > 0 ? `  - Checklists: ${checklists.map((c) => `\`${c}\``).join(", ")}` : null,
        rules.length > 0 ? `  - Safety rules: ${rules.length} active rule(s) in \`${p.packDir}/pack.yaml\`` : null,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

function isFactorySkill(skill: LoadedProject["skills"][number]): boolean {
  return skill.name === "sdd-factory" || skill.upstreamMeta?.stageBinding === "factory";
}

function renderUpstreamSkillsSummary(project: LoadedProject, includeFactorySkills: boolean): string {
  if (project.upstreamSources.length === 0) return "- None pinned.";
  const lines = [
    "| Upstream Source | Pinned Commit | Composed Skills |",
    "|---|---|---|",
  ];
  for (const src of project.upstreamSources) {
    const visibleSkills = src.skills.filter((s) => includeFactorySkills || s.stageBinding !== "factory");
    const skillsList = visibleSkills.map((s) => `\`${s.name}\``).join(", ") || "—";
    lines.push(`| \`${src.sourceId}\` | \`${src.commit.slice(0, 10)}\` | ${skillsList} |`);
  }
  return lines.join("\n");
}

function renderWorkerPreamble(project: LoadedProject, runtime: RuntimeAdapterSpec): string {
  const header = runtime.obligations.generated_header;
  const pstackWorker = project.upstreamSources
    .flatMap((s) => s.files)
    .find((f) => f.targetPath === "references/pstack-worker.md");
  const upstreamExcerpt =
    pstackWorker && fs.existsSync(pstackWorker.fullPath)
      ? `\n## Inherited Upstream Subagent Discipline (\`pstack/worker.md\`)\n\n${fs.readFileSync(pstackWorker.fullPath, "utf8").trim()}\n`
      : "";

  return `${header}

# SDD Subagent Worker Contract (${runtime.id})

> Every delegated Stage 4/5 subagent MUST read this file before touching code.
>
> **Your state file** is the \`context.yaml\` in your context pointers. Wherever a skill or guide says \`.sdd/context.yaml\`, it means that one. The others belong to other initiatives: do not judge by them and do not change them.

## Non-Negotiable Anti-Slop Rules

1. **Stay Inside Declared \`output_paths\`**: Never modify files outside your assigned task's \`output_paths\`. A small fix declares none: change only what its description needs, plus the test.
2. **Seam-First TDD (Red → Green)**: Follow the pinned \`tdd\` skill. Never write tautological assertions or mock internal collaborators.
3. **Zero Slop Before Handoff**: Follow pinned \`deslop\`:
   - Remove redundant defensive wrappers, one-use helper abstractions, dead code, leftover \`TODO\`/\`FIXME\`, and narrating comments.
   - Never add \`@ts-ignore\`, \`@ts-nocheck\`, or \`eslint-disable\`.
4. **Evidence Over Confidence**: Every claim ("tests pass", "bug fixed", "no PII leaks") MUST include the exact command run and observed output. Unverified review findings are dropped per \`interrogate\`.
5. **No Nested Subagent Spawns**: Do not recursively spawn subagents; return concise evidence and sparse pointers to the main orchestrator. Do not run \`sdd fix\` or \`sdd factory\`, and do not change gates in \`.sdd/\`: whoever started you keeps the record and gets the approval.
${renderContextGraphRule(project)}${upstreamExcerpt}`;
}

export function renderPreToolUseHook(runtime: Pick<RuntimeAdapterSpec, "id">, protectCheckout: boolean): string {
  return `#!/usr/bin/env bash
# GENERATED BY sdd-framework (${runtime.id} adapter); DO NOT HAND-EDIT
# Deterministic PreToolUse guardrail enforcing:
#  1. Gate 3 (spec) & Gate 4 (plan) approval before Stage 4 writes
#  2. Scope enforcement: Stage 4 writes stay inside active task output_paths
#  3. Zero raw secrets or unmasked PII written to scan-results/
#  4. Values of reconciled data (.reconcile/details.json, .reconcile/*.csv, .reconcile/reladiff/private/, reports/data-validation/) stay with people
set -euo pipefail

# Touch ephemeral activity heartbeat when supervised by SDD Factory watchdog (zero overhead when unset)
if [ -n "\${SDD_ACTIVITY_FILE:-}" ]; then
  touch "\$SDD_ACTIVITY_FILE" 2>/dev/null || true
fi

PAYLOAD="$(cat)"
if [ -z "$PAYLOAD" ]; then
  exit 0
fi

# The session may be in a subfolder: file paths are relative to it, .sdd/ is in the project this script belongs to
export SDD_SESSION_DIR="$PWD"
cd "$(dirname "\${BASH_SOURCE[0]}")/../.."

${PRIVATE_DATA_PRECHECK}
# Delegate JSON/YAML parsing cleanly to bun. Without it, only the values of reconciled data are still guarded
if ! command -v bun >/dev/null 2>&1; then
  if mentions_private_data; then refuse_private_data; fi
  exit 0
fi

GUARD_EXIT=0
SDD_PAYLOAD="$PAYLOAD" bun -e '
import fs from "node:fs";
import path from "node:path";

const payload = JSON.parse(process.env.SDD_PAYLOAD || "{}");
const toolName = String(payload.tool_name || "");
const input = payload.tool_input || {};

// Claude Code and Antigravity edit one file per call. Codex sends a patch that can add, change, move and delete several.
const filesInPatch = (patch) => {
  const edits = [];
  for (const line of patch.split(/\\r?\\n/)) {
    const file = /^\\*\\*\\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line);
    if (file) edits.push({ file: file[1].trim(), content: "" });
    else if (line.startsWith("+") && edits.length > 0) edits[edits.length - 1].content += line.slice(1) + "\\n";
  }
  return edits;
};
const editedFile = String(input.file_path || input.path || input.Path || "");
const edits =
  toolName === "apply_patch"
    ? filesInPatch(String(input.command || ""))
    : /^(Write|Edit|MultiEdit|NotebookEdit|write_file|edit_file)$/i.test(toolName) && editedFile
      ? [{ file: editedFile, content: String(input.content || input.new_string || input.Content || input.Replacement || "") }]
      : [];

const root = fs.realpathSync(process.cwd());
const sessionDir = String(payload.cwd || process.env.SDD_SESSION_DIR || root);
${PRIVATE_DATA_GUARD}
if (edits.length === 0) process.exit(0);

const toProjectPath = (file) => {
  const full = path.resolve(sessionDir, file);
  // The file and its folder may not exist yet, and either side may be reached through a symlink (/tmp on macOS)
  let folder = path.dirname(full);
  while (!fs.existsSync(folder)) folder = path.dirname(folder);
  return path.relative(root, path.join(fs.realpathSync(folder), path.relative(folder, full))).replaceAll(path.sep, "/");
};

// Guard 1: Never write real .env / private key files or leak raw credentials anywhere
const secretPatterns = [
  /\\bsk-ant-[A-Za-z0-9_-]{20,}\\b/,
  /\\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\\b/,
  /\\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\\b/,
  /\\bglpat-[A-Za-z0-9_-]{20,}\\b/,
  /\\bAKIA[0-9A-Z]{16}\\b/,
  /\\bAIza[0-9A-Za-z_-]{35}\\b/,
  /\\bxox[baprs]-[0-9A-Za-z-]{10,}\\b/,
  /\\bsk_live_[0-9a-zA-Z]{24,}\\b/,
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  /\\b(?:postgres(?:ql)?|mysql|mongodb(?:\\+srv)?|redis):\\/\\/[^:\\s/]+:(?!replace|placeholder|changeme|example|password|\\$\\{)[^@\\s]{6,}@/i,
];
const refusalForContent = (relPath, content) => {
  const baseName = path.basename(relPath).toLowerCase();
  const isEnvTemplate = baseName.endsWith(".example") || baseName.endsWith(".sample") || baseName.endsWith(".template");
  if (!isEnvTemplate && (baseName === ".env" || baseName.startsWith(".env.") || /\\.(pem|key|p12|pfx|jks)$/.test(baseName) || baseName === "id_rsa" || baseName === "id_ed25519")) {
    return "Refusing to write secret/key file " + relPath + " (use .env.example for templates).";
  }
  if (secretPatterns.some((re) => re.test(content))) return "Possible hardcoded secret detected when writing " + relPath;
  // Guard 2: Never dump raw email PII into .sdd/scan-results/
  if (relPath.startsWith(".sdd/scan-results/") && /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/.test(content)) {
    return "Raw email PII detected in scan artifact " + relPath + ". Store metadata only.";
  }
  return null;
};

// Guard 3 & 4: Pre-implementation Stages 0-3 write fence (IMP-020) & Stage 4 implementation output_paths scope.
// Every initiative counts, because a small fix can be open next to the main one. Work nobody has started blocks nothing.
const readContext = (file) => {
  try {
    return Bun.YAML.parse(fs.readFileSync(file, "utf8")) || {};
  } catch {
    return {};
  }
};
const initiativesDir = ".sdd/initiatives";
const contextFiles = [
  ".sdd/context.yaml",
  ...(fs.existsSync(initiativesDir) ? fs.readdirSync(initiativesDir).map((id) => initiativesDir + "/" + id + "/context.yaml") : []),
].filter((file) => fs.existsSync(file));
const open = contextFiles
  .map(readContext)
  .filter((c) => c.stage?.current && c.stage.current !== "done" && !["not_started", "completed"].includes(c.stage.status));

const outsideTask = (relPath, allowedPaths) => "File " + relPath + " is outside active task output_paths (" + allowedPaths.join(", ") + ")";
const refusalInStage4 = (ctx, relPath) => {
  for (const gateId of ["gate_3_spec", "gate_4_plan"]) {
    const g = ctx.gates?.[gateId];
    if (g?.mode === "human" && g?.status !== "approved") {
      return "Cannot write code in Stage 4 while human gate " + gateId + " is " + (g?.status || "pending");
    }
  }
  const activeTasks = (ctx.tasks || []).filter((t) => ["ready", "in_progress", "invalidated"].includes(t.status));
  const allowedPaths = new Set(activeTasks.flatMap((t) => t.output_paths || []));
  return allowedPaths.size > 0 && !allowedPaths.has(relPath) ? outsideTask(relPath, [...allowedPaths]) : null;
};

const buildPrefixes = ["src/", "tests/", "scripts/", "infra/"];
const buildFiles = new Set(["package.json", "pyproject.toml", "tsconfig.json", "Makefile", "Dockerfile"]);
const refusalForStage = (relPath) => {
  // .sdd/ state & generated adapter files are never implementation code
  if ([".sdd/", ".claude/", ".agents/", ".agent/", ".codex/"].some((p) => relPath.startsWith(p))) return null;
  // Set by the Factory for its implementers, whose copy of the state files is older than their task
  if (process.env.SDD_TASK_PATHS) {
    const taskPaths = JSON.parse(process.env.SDD_TASK_PATHS);
    const isAllowed = (p) => p.includes("*") || relPath === p || relPath.startsWith(p.replace(/\\/$/, "") + "/");
    return taskPaths.length === 0 || taskPaths.some(isAllowed) ? null : outsideTask(relPath, taskPaths);
  }
  const refusals = open.filter((c) => c.stage.current === "implementation").map((c) => refusalInStage4(c, relPath));
  if (refusals.includes(null)) return null;
  if (open.some((c) => ["validation", "runtime_verify"].includes(c.stage.current))) return null;
  if (refusals.length > 0) return refusals[0];
  const planning = open.find((c) => ["discovery", "requirements", "specification", "planning"].includes(c.stage.current));
  if (!planning || !(buildFiles.has(relPath) || buildPrefixes.some((p) => relPath.startsWith(p)))) return null;
  return (
    "Cannot write implementation/build path " + relPath + " during pre-implementation stage " + planning.stage.current +
    " of initiative " + (planning.initiative?.id || "(unnamed)") + " (complete & approve Gate 3/4 first). For a small change that does not belong to it, open a fix first: bun src/cli.ts fix \\"<what to fix>\\" --no-run"
  );
};
${protectCheckout ? SHARED_CHECKOUT_GUARD : ""}
for (const edit of edits) {
  const relPath = toProjectPath(edit.file);
  const refusal = refusalForContent(relPath, edit.content) || ${
    // A file in another folder is not judged by the stage of the project in this one
    protectCheckout ? 'refusalInSharedCheckout(edit.file) || (relPath.startsWith("../") ? null : refusalForStage(relPath))' : "refusalForStage(relPath)"
  };
  if (refusal) {
    console.error("[sdd-guard] BLOCKED: " + refusal);
    process.exit(2);
  }
}
process.exit(0);
' || GUARD_EXIT=$?
# A guard that broke has judged nothing
if [ "$GUARD_EXIT" -ne 0 ] && [ "$GUARD_EXIT" -ne 2 ] && mentions_private_data; then refuse_private_data; fi
exit "$GUARD_EXIT"
`;
}

export const CLAUDE_STOP_PATH = ".claude/hooks/sdd-stop-observe.sh";
/** Runs after every turn, so most of the time it has to be over before Bun is even started. The agent never waits long for it. */
export const claudeStopHooks = (script: string) => [{ hooks: [{ type: "command", command: claudeHook(script), timeout: 30 }] }];

/** `cli`: how `sdd` is started from the folder of the project. */
export function renderStopObserveHook(cli: string): string {
  return `#!/usr/bin/env bash
# GENERATED BY sdd-framework (claude-code adapter); DO NOT HAND-EDIT
# Live observer: checks the turn that just ended, with free rules and without a model. Off until a person runs 'observe on'.
# Whatever goes wrong, the agent does not notice it: this always ends with 0.

# Agents of the Factory are observed by the Factory
if [ -n "\${SDD_FACTORY_ROLE:-}" ]; then exit 0; fi
cd "$(dirname "\${BASH_SOURCE[0]}")/../.." >/dev/null 2>&1 || exit 0

# The same place as locateObserverStateDir in src/observe-state.ts: Git membership is required even with SDD_STATE_DIR
COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)" || exit 0
if [ -z "$COMMON_DIR" ]; then exit 0; fi
STATE_ROOT="\${SDD_STATE_DIR:-}"
if [ -z "$STATE_ROOT" ]; then
  STATE_ROOT="$COMMON_DIR/sdd-state"
  STATE_FILE="$STATE_ROOT/observer/state.json"
  if [ -L "$STATE_ROOT" ] || [ -L "$STATE_ROOT/observer" ] || [ ! -f "$STATE_FILE" ] || [ -L "$STATE_FILE" ]; then exit 0; fi
  grep -Eq '"enabled"[[:space:]]*:[[:space:]]*true' "$STATE_FILE" 2>/dev/null || exit 0
else
  if [ "\${STATE_ROOT#/}" = "$STATE_ROOT" ] || [ -L "$STATE_ROOT" ] || [ ! -d "$STATE_ROOT/observer" ] || [ -L "$STATE_ROOT/observer" ]; then exit 0; fi
  FOUND=0
  for f in "$STATE_ROOT/observer"/*/state.json; do
    if [ -f "$f" ] && [ ! -L "$f" ] && [ ! -L "$(dirname "$f")" ] && grep -Eq '"enabled"[[:space:]]*:[[:space:]]*true' "$f" 2>/dev/null; then
      FOUND=1
      break
    fi
  done
  if [ "$FOUND" -ne 1 ]; then exit 0; fi
fi

command -v ${cli.split(" ", 1)[0]} >/dev/null 2>&1 || exit 0
${cli} observe hook 2>/dev/null || true
exit 0
`;
}

/** Inside of our own repository there is no installed `sdd`. */
const cliFrom = (rootDir: string): string =>
  isInsideFramework(rootDir) ? `bun --no-env-file ${path.relative(fs.realpathSync(rootDir), path.join(fs.realpathSync(FRAMEWORK_ROOT), "src/cli.ts")).replaceAll(path.sep, "/")}` : "sdd";

function runtimeWorkerPath(runtime: RuntimeAdapterSpec): string {
  if (runtime.id === "claude-code") return ".claude/worker.md";
  if (runtime.id === "antigravity") return ".agent/worker.md";
  return ".agents/worker.md";
}

function runtimeAgentsDir(runtime: RuntimeAdapterSpec): string {
  if (runtime.id === "claude-code") return ".claude/agents";
  if (runtime.id === "antigravity") return ".agent/agents";
  return ".agents/agents";
}

/** `/sdd-start`, `$sdd-start` or a sentence, depending on the tool. */
const skillCommand = (runtime: RuntimeAdapterSpec, skill: string) =>
  runtime.invocation.user_stage_format.replaceAll("{skill_name}", skill);

const toolName = (runtime: RuntimeAdapterSpec) => runtime.name.replace(/ Runtime Adapter$/, "");

/** `readers`: every selected tool that reads this file. More than one for `AGENTS.md`. */
function renderInstructionDoc(
  project: LoadedProject,
  runtime: RuntimeAdapterSpec,
  readers: RuntimeAdapterSpec[],
  includeFactorySkills: boolean,
): string {
  const shared = readers.length > 1;
  const hasTiers = Object.keys(runtime.model_tiers ?? {}).length > 0;
  const header = runtime.obligations.generated_header;
  const localize = localizer(project, runtime);
  const editableSkills = project.usesInstalledFramework ? ".sdd/skills/" : "skills/";
  const specEngine = project.config.adapters.spec_engine.id;
  const workerPath = runtimeWorkerPath(runtime);
  const skillCmds = project.skills
    .filter((s) => s.disableModelInvocation && !s.upstreamMeta && (includeFactorySkills || !isFactorySkill(s)))
    .map((s) => `- \`${shared ? s.name : skillCommand(runtime, s.name)}\` — ${s.description}`)
    .join("\n");
  const byCommand = Map.groupBy(readers, (r) => skillCommand(r, "sdd-start"));
  const howToRun = shared
    ? `How to run one, for example \`sdd-start\`:\n${[...byCommand]
        .map(([command, tools]) => `- ${tools.map(toolName).join(", ")}: \`${command}\``)
        .join("\n")}\n\n`
    : "";

  const toolSheetNote =
    runtime.tool_map.emit_tool_sheet && runtime.tool_map.tool_sheet_path
      ? `\n## Runtime Tool Mapping\n\n${shared ? `${toolName(runtime)}: resolve` : "Resolve"} canonical tool names via \`${String(runtime.tool_map.tool_sheet_path)}\`.\n`
      : "";

  const hasInputsManifest = (() => {
    const inv = collectInputsInventory(project.rootDir);
    return inv.exists && inv.files.length > 0;
  })();

  const inputsManifestLine = hasInputsManifest
    ? `5. **Human Project Inputs**: Inspect \`.sdd/inputs-manifest.md\` first (pointer-first progressive disclosure index of \`inputs/\`) and read only files needed for your active stage.\n`
    : "";
  const graphStepNum = hasInputsManifest ? 6 : 5;

  const instructions = `${header}

# ${project.config.project.name} — SDD Agent Instructions (${shared ? readers.map(toolName).join(", ") : runtime.name})

> Canonical source of truth lives in \`.sdd/\`. Do not hand-edit this generated file; edit \`.sdd/constitution.md\`, \`.sdd/config.yaml\`, or \`${editableSkills}\` and run \`bun run compile\`.

## Session Bootstrap

1. Read \`.sdd/config.yaml\` (governance profile: **\`${project.config.governance.profile}\`**, spec engine: **\`${specEngine}\`**).
2. Read the state file to inspect current stage, confirmed decisions, ready task frontier, and open gates. It is \`.sdd/initiatives/<id>/context.yaml\` when your task names that initiative or your branch is \`sdd/<id>\`, otherwise \`.sdd/context.yaml\`. Skills that say \`.sdd/context.yaml\` mean this file.
3. Enforce domain terminology from \`.sdd/glossary.md\`.
4. Every delegated subagent MUST open with: \`Read ${workerPath} before anything else.\`
${inputsManifestLine}${renderContextGraphRule(project) ? `${graphStepNum}. **Context Graph MCP**: If your session has the context graph tools (\`${resolveEffectiveGraphProvider(project.rootDir, project.config.context_graph, { deterministic: true })?.mcpServerName}\` in \`.mcp.json\`), use them to inspect file/symbol/SQL/contract blast radius before broad text searches. If not, search the files.\n` : ""}${toolSheetNote}${renderOwnFolderRules(project)}
## Active Domain Packs

${renderActivePacksSummary(project)}

## Pinned Upstream Craft Skills (Read-Only Sync)

${renderUpstreamSkillsSummary(project, includeFactorySkills)}

## Available Stage Commands

${howToRun}${skillCmds}
${hasTiers ? `\n## Role Model Policy (${runtime.id})\n\n${renderRolePolicyTable(project, runtime)}\n` : ""}
---
`;
  // The constitution is the team's own text: never rewrite commands or paths in it
  return `${localize(instructions)}
${project.constitution.trim()}
`;
}

function renderRuntimeToolSheet(project: LoadedProject, runtime: RuntimeAdapterSpec): string {
  const header = runtime.obligations.generated_header;
  const toolRows = Object.entries(runtime.tool_map)
    .filter(([k]) => !["emit_tool_sheet", "tool_sheet_path"].includes(k))
    .map(([canonical, native]) => `| \`${canonical}\` | \`${String(native)}\` |`)
    .join("\n");

  return `${header}

# ${runtime.name} — Tool & Model Mapping Sheet

Canonical SDD skills stay portable and tool-neutral. When running on **${runtime.name}**, translate canonical primitives as follows:

| Canonical SDD Primitive | ${runtime.id} Equivalent |
|---|---|
${toolRows}

## Role Model & Effort Mapping

${renderRolePolicyTable(project, runtime)}

## Degradation Fallbacks

- **Hooks untrusted**: ${runtime.degradation?.when_hooks_untrusted ?? "Read .sdd/context.yaml manually at session start."}
- **Task tracking fallback**: ${runtime.degradation?.fallback_task_tracker ?? ".sdd/context.yaml#tasks"}
`;
}

/** Framework text for a project with an installed framework may only mention commands and files that exist there. */
function localizer(project: LoadedProject, runtime: RuntimeAdapterSpec): (text: string) => string {
  return project.usesInstalledFramework ? (text) => toInstalledText(text, runtime.discovery.skills_dir) : (text) => text;
}

function stampSkillCopy(skillContent: string, header: string): string {
  const match = skillContent.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/);
  if (!match) return `${header}\n\n${skillContent}`;
  return `${match[1]}\n${header}\n\n${match[2].trimStart()}`;
}

export function compileRuntimeAdapter(
  project: LoadedProject,
  runtime: RuntimeAdapterSpec,
  options?: { includeFactorySkills?: boolean; readers?: RuntimeAdapterSpec[] },
): EmittedFile[] {
  const includeFactorySkills = Boolean(options?.includeFactorySkills);
  const visibleSkills = project.skills.filter((s) => includeFactorySkills || !isFactorySkill(s));
  const files: EmittedFile[] = [];
  const header = runtime.obligations.generated_header;
  const owner = `runtime:${runtime.id}`;
  const localize = localizer(project, runtime);
  const isOurs = (skill: LoadedProject["skills"][number]) => !skill.upstreamMeta && !skill.source.startsWith("product:");

  // 1. Project instruction file (CLAUDE.md / AGENTS.md)
  files.push({
    relativePath: runtime.discovery.instruction_file,
    content: renderInstructionDoc(project, runtime, options?.readers ?? [runtime], includeFactorySkills),
    owner,
  });

  // 2. Portable SKILL.md copies (core + active packs + pinned upstream skills) + companion files
  for (const skill of visibleSkills) {
    const skillBase = `${runtime.discovery.skills_dir}/${skill.name}`;
    files.push({
      relativePath: `${skillBase}/SKILL.md`,
      content: stampSkillCopy(isOurs(skill) ? localize(skill.rawContent) : skill.rawContent, header),
      owner,
    });
    for (const comp of skill.companionFiles ?? []) {
      files.push({
        relativePath: `${skillBase}/${comp.relativePath}`,
        content: comp.content,
        executable: comp.executable,
        owner,
      });
    }
  }

  // 3. Subagent worker.md anti-slop contract + upstream agent definitions (e.g., comment-sicko)
  const workerRel = runtimeWorkerPath(runtime);
  files.push({
    relativePath: workerRel,
    content: renderWorkerPreamble(project, runtime),
    owner,
  });

  const agentsOutDir = runtimeAgentsDir(runtime);
  for (const src of project.upstreamSources) {
    for (const f of src.files) {
      if (!f.targetPath.startsWith("agents/") || !fs.existsSync(f.fullPath)) continue;
      const agentFileName = f.targetPath.slice("agents/".length);
      files.push({
        relativePath: `${agentsOutDir}/${agentFileName}`,
        content: stampSkillCopy(fs.readFileSync(f.fullPath, "utf8"), header),
        owner,
      });
    }
  }

  // 4. Claude Code specific wrappers, plugin manifest, blocking hooks, and settings.json
  const protectCheckout = Boolean(project.config.governance.protect_checkout);
  const guardHook = localize(renderPreToolUseHook(runtime, protectCheckout));
  if (runtime.id === "claude-code") {
    const cmdDir = runtime.discovery.commands_dir ?? ".claude/commands";
    const template =
      runtime.invocation.command_wrapper_template ??
      "---\ndescription: \"{description}\"\n---\nFollow `{canonical_skill_path}`.\n";

    for (const skill of visibleSkills) {
      if (skill.upstreamMeta) continue;
      if (!skill.disableModelInvocation && skill.name !== "sdd-check") continue;
      const body = template
        .replaceAll("{description}", skill.description.replaceAll('"', '\\"'))
        .replaceAll(
          "{canonical_skill_path}",
          project.usesInstalledFramework ? `${runtime.discovery.skills_dir}/${skill.name}/SKILL.md` : skill.canonicalPath,
        )
        .replaceAll("{skill_name}", skill.name);
      files.push({
        relativePath: `${cmdDir}/${skill.name}.md`,
        content: stampSkillCopy(localize(body), header),
        owner,
      });
    }

    if (runtime.discovery.plugin_manifest) {
      files.push({
        relativePath: runtime.discovery.plugin_manifest,
        content:
          JSON.stringify(
            {
              $comment: "GENERATED BY sdd-framework (claude-code adapter); DO NOT HAND-EDIT",
              name: `${project.config.project.id}-sdd`,
              version: project.config.version,
              description: `Compiled SDD skills for ${project.config.project.name}`,
              skills: ".claude/skills",
              commands: ".claude/commands",
            },
            null,
            2,
          ) + "\n",
        owner,
      });
    }

    const sessionHookPath = runtime.hooks?.generated_scripts?.session_start ?? ".claude/hooks/sdd-session-start.sh";
    files.push({
      relativePath: sessionHookPath,
      executable: true,
      content: `#!/usr/bin/env bash
# GENERATED BY sdd-framework (claude-code adapter); DO NOT HAND-EDIT
set -euo pipefail
if [ -f ".sdd/context.yaml" ]; then
  echo "[sdd] Active project: ${project.config.project.id} | governance: ${project.config.governance.profile} | spec-engine: ${project.config.adapters.spec_engine.id}"
  echo "[sdd] Read .sdd/context.yaml and .claude/worker.md before mutating state or running stage skills."
fi
`,
      owner,
    });

    const preToolHookPath = runtime.hooks?.generated_scripts?.pre_tool_use ?? ".claude/hooks/sdd-pre-tool-use.sh";
    files.push({
      relativePath: preToolHookPath,
      executable: true,
      content: guardHook,
      owner,
    });

    const stopHookPath = runtime.hooks?.generated_scripts?.stop ?? CLAUDE_STOP_PATH;
    files.push({ relativePath: stopHookPath, executable: true, content: renderStopObserveHook(cliFrom(project.rootDir)), owner });

    // Wire upstream ETag doc-cache hooks from addyosmani/agent-skills if synced
    const upstreamCachePre = project.upstreamSources
      .flatMap((s) => s.files)
      .find((f) => f.targetPath === "hooks/sdd-cache-pre.sh");
    const upstreamCachePost = project.upstreamSources
      .flatMap((s) => s.files)
      .find((f) => f.targetPath === "hooks/sdd-cache-post.sh");

    const preToolHooks: Array<Record<string, unknown>> = [
      {
        matcher: CLAUDE_EDIT_TOOLS,
        hooks: [{ type: "command", command: claudeHook(preToolHookPath) }],
      },
      {
        matcher: CLAUDE_READ_TOOLS,
        hooks: [{ type: "command", command: claudeHook(preToolHookPath) }],
      },
    ];
    const postToolHooks: Array<Record<string, unknown>> = [];

    if (upstreamCachePre && fs.existsSync(upstreamCachePre.fullPath)) {
      files.push({
        relativePath: ".claude/hooks/sdd-cache-pre.sh",
        executable: true,
        content: fs.readFileSync(upstreamCachePre.fullPath, "utf8"),
        owner,
      });
      preToolHooks.push({
        matcher: "WebFetch",
        hooks: [{ type: "command", command: claudeHook(".claude/hooks/sdd-cache-pre.sh") }],
      });
    }
    if (upstreamCachePost && fs.existsSync(upstreamCachePost.fullPath)) {
      files.push({
        relativePath: ".claude/hooks/sdd-cache-post.sh",
        executable: true,
        content: fs.readFileSync(upstreamCachePost.fullPath, "utf8"),
        owner,
      });
      postToolHooks.push({
        matcher: "WebFetch",
        hooks: [{ type: "command", command: claudeHook(".claude/hooks/sdd-cache-post.sh") }],
      });
    }

    if (runtime.discovery.hooks_config) {
      files.push({
        relativePath: runtime.discovery.hooks_config,
        content:
          JSON.stringify(
            {
              $comment: "GENERATED BY sdd-framework (claude-code adapter); DO NOT HAND-EDIT",
              hooks: {
                SessionStart: [{ hooks: [{ type: "command", command: claudeHook(sessionHookPath) }] }],
                PreToolUse: preToolHooks,
                ...(postToolHooks.length > 0 ? { PostToolUse: postToolHooks } : {}),
                Stop: claudeStopHooks(stopHookPath),
              },
              ...(protectCheckout ? CLAUDE_WORKTREES : {}),
            },
            null,
            2,
          ) + "\n",
        owner,
      });
    }
  }

  // 5. Codex specific tool-mapping sheet, blocking hook script, & plugin manifest
  if (runtime.id === "codex") {
    if (runtime.tool_map.emit_tool_sheet && runtime.tool_map.tool_sheet_path) {
      files.push({
        relativePath: String(runtime.tool_map.tool_sheet_path),
        content: renderRuntimeToolSheet(project, runtime),
        owner,
      });
    }

    files.push({
      relativePath: CODEX_GUARD_PATH,
      executable: true,
      content: guardHook,
      owner,
    });
    if (runtime.discovery.hooks_config) {
      files.push({ relativePath: runtime.discovery.hooks_config, content: codexHooksConfig(), owner });
    }

    if (runtime.discovery.plugin_manifest) {
      files.push({
        relativePath: runtime.discovery.plugin_manifest,
        content:
          JSON.stringify(
            {
              $comment: "GENERATED BY sdd-framework (codex adapter); DO NOT HAND-EDIT",
              name: `${project.config.project.id}-sdd`,
              version: project.config.version,
              description: `Compiled SDD skills for ${project.config.project.name}`,
              skills_dir: ".agents/skills",
              instructions: "AGENTS.md",
            },
            null,
            2,
          ) + "\n",
        owner,
      });
    }
  }

  // 6. Google Antigravity (agy) specific tool sheet, lifecycle hooks (.agent/hooks.json), & plugin manifest
  if (runtime.id === "antigravity") {
    if (runtime.tool_map.emit_tool_sheet && runtime.tool_map.tool_sheet_path) {
      files.push({
        relativePath: String(runtime.tool_map.tool_sheet_path),
        content: renderRuntimeToolSheet(project, runtime),
        owner,
      });
    }

    const sessionHookPath = runtime.hooks?.generated_scripts?.session_start ?? ".agent/hooks/sdd-session-start.sh";
    files.push({
      relativePath: sessionHookPath,
      executable: true,
      content: `#!/usr/bin/env bash
# GENERATED BY sdd-framework (antigravity adapter); DO NOT HAND-EDIT
set -euo pipefail
if [ -f ".sdd/context.yaml" ]; then
  echo "[sdd] Active project: ${project.config.project.id} | governance: ${project.config.governance.profile} | spec-engine: ${project.config.adapters.spec_engine.id}"
  echo "[sdd] Read .sdd/context.yaml and .agent/worker.md before mutating state or running stage skills."
fi
`,
      owner,
    });

    const preToolHookPath = runtime.hooks?.generated_scripts?.pre_tool_use ?? ".agent/hooks/sdd-pre-tool-use.sh";
    files.push({
      relativePath: preToolHookPath,
      executable: true,
      content: guardHook,
      owner,
    });

    if (runtime.discovery.hooks_config) {
      files.push({
        relativePath: runtime.discovery.hooks_config,
        content:
          JSON.stringify(
            {
              "sdd-guard": {
                enabled: true,
                SessionStart: [
                  {
                    type: "command",
                    command: `bash ${sessionHookPath}`,
                    timeout: 10,
                  },
                ],
                PreToolUse: [
                  {
                    matcher: "write_file|edit_file",
                    hooks: [
                      {
                        type: "command",
                        command: `bash ${preToolHookPath}`,
                        timeout: 15,
                      },
                    ],
                  },
                  {
                    matcher: "read_file|view_file|grep_search|find_by_name|run_command",
                    hooks: [
                      {
                        type: "command",
                        command: `bash ${preToolHookPath}`,
                        timeout: 15,
                      },
                    ],
                  },
                ],
              },
            },
            null,
            2,
          ) + "\n",
        owner,
      });
    }

    if (runtime.discovery.plugin_manifest) {
      files.push({
        relativePath: runtime.discovery.plugin_manifest,
        content:
          JSON.stringify(
            {
              $comment: "GENERATED BY sdd-framework (antigravity adapter); DO NOT HAND-EDIT",
              name: `${project.config.project.id}-sdd`,
              version: project.config.version,
              description: `Compiled SDD skills, rules, and hooks for ${project.config.project.name}`,
              skills: "../../skills",
              instructions: "../../../GEMINI.md",
              hooks: "../../hooks.json",
            },
            null,
            2,
          ) + "\n",
        owner,
      });
    }
  }

  return files;
}
