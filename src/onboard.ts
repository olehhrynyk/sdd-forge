import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject, type CompileResult } from "./compiler.ts";
import { FRAMEWORK_ROOT, frameworkRef, isInsideFramework, toInstalledCommands } from "./framework.ts";
import { newContext, setActiveProject } from "./loader.ts";
import { BACKUP_DIR, FileJournal, listOnboardedPaths, ONBOARD_MANIFEST } from "./managed-files.ts";
import { detectBaseBranch, detectDataSignals, detectTestCommand, pickDrivers } from "./repo-detect.ts";
import { installGitPreCommitHook } from "./commit-hook.ts";
import { validateProjectSchemas, type ProjectSchemaValidationReport } from "./typed-validator.ts";
import type {
  AutonomyRung,
  ContextGraphProviderId,
  FactoryDriverId,
  FactoryMode,
  FactoryPresetId,
  FactoryRunnerSelection,
  GovernanceProfile,
  RuntimeId,
  SpecEngineId,
  VcsProviderId,
} from "./types.ts";

export interface OnboardManifest {
  domain?: string;
  name?: string;
  title?: string;
  /** Optional target path to onboard an existing external repo instead of data-products/<domain>/<name>. */
  target?: string;
  project_type?: string;
  governance_profile?: GovernanceProfile;
  /** Agents work in worktrees of their own, and the base branch only changes by merging. Default: only for products in this repository. */
  protect_checkout?: boolean;
  packs?: string[];
  runtimes?: "all" | RuntimeId[];
  spec_engine?: SpecEngineId;
  factory?: {
    mode?: FactoryMode;
    runner?: FactoryRunnerSelection;
    preset?: FactoryPresetId;
    driver?: FactoryDriverId;
    reviewer_driver?: FactoryDriverId;
    verifier_fallback_driver?: FactoryDriverId;
    autonomy_rung?: AutonomyRung;
    review_every_phase?: boolean;
    qa_mode?: "direct" | "human" | "agent-then-human";
    vcs?: VcsProviderId;
    skill_scout?: boolean;
    self_improve?: boolean;
  };
  context_graph?: ContextGraphProviderId;
  /** Path to an existing Markdown/text requirements brief imported into inputs/requirements.md (or referenced in place if already inside inputs/). */
  requirements_file?: string;
  /** Short project goal used when requirements_file is not provided. */
  goal?: string;
  install_secret_hook?: boolean;
  set_active_project?: boolean;
  force?: boolean;
}

export interface PrereqStatus {
  tool: string;
  installed: boolean;
  purpose: string;
}

export interface OnboardProjectResult {
  ok: boolean;
  mode: "monorepo" | "external-repo";
  projectId: string;
  title: string;
  targetDir: string;
  relativeTarget: string;
  packs: string[];
  /** Files that suggest the data packs, when none was chosen. */
  dataSignals: string[];
  /** What the Factory runs before reviews; undefined when it could not be told from the repository. */
  testCommand?: string;
  requirementsPath: string;
  onboardingGuidePath: string;
  odpsPath?: string;
  odcsPath?: string;
  compiled: CompileResult;
  schemaValidation: ProjectSchemaValidationReport;
  prereqs: PrereqStatus[];
  secretHookInstalled: boolean;
  activeProjectUpdated: boolean;
  /** True when nothing was written (`--dry-run`). */
  dryRun: boolean;
  /** Project files (config, inputs, contracts) created next to the compiled projections. */
  scaffolded: string[];
  /** Existing files whose previous version was copied to `backupDir` first. */
  backedUp: string[];
  backupDir?: string;
}

interface ScaffoldFile {
  relPath: string;
  content: string;
  /** `always` rewrites (after a backup); `missing` never touches an existing file; `missing-or-force` only with --force. */
  write: "always" | "missing" | "missing-or-force";
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
export const DOMAIN_PACKS = [
  "data-engineering",
  "open-data-product",
  "ai-data-product",
  "backend-api",
  "devops-platform",
] as const;
/** `all`: the tools with write guards and Factory drivers of their own. */
const MAIN_RUNTIMES: RuntimeId[] = ["claude-code", "codex", "antigravity"];
/** Work from the shared AGENTS.md and .agents/skills/. Only added when asked for. */
const SHARED_RUNTIMES: RuntimeId[] = ["cursor", "copilot", "gemini-cli", "opencode", "zed", "kiro-cli"];
const DRIVERS: FactoryDriverId[] = ["mock", "claude-cli", "codex-cli", "antigravity-cli", "openhands", "in-session"];

const MANIFEST_CHOICES: Record<string, readonly string[]> = {
  project_type: ["data-product", "ai-data-product", "backend-api", "devops-platform"],
  governance_profile: ["strict", "balanced", "fast"],
  spec_engine: ["openspec", "github-speckit", "kiro", "native-sdd"],
  context_graph: ["codegraph", "graphify", "builtin", "none"],
  packs: DOMAIN_PACKS,
  runtimes: ["all", ...MAIN_RUNTIMES, ...SHARED_RUNTIMES],
  "factory.mode": ["none", "in-session", "headless", "all"],
  "factory.runner": ["local", "kestra", "symphony", "all"],
  "factory.preset": ["demo", "prod"],
  "factory.driver": DRIVERS,
  "factory.reviewer_driver": DRIVERS,
  "factory.verifier_fallback_driver": DRIVERS,
  "factory.autonomy_rung": ["investigate", "draft", "autopilot", "full-autopilot"],
  "factory.qa_mode": ["direct", "human", "agent-then-human"],
  "factory.vcs": ["disabled", "local-git", "github", "gitlab"],
};
const MANIFEST_FREE_KEYS = [
  "domain", "name", "title", "target", "factory", "requirements_file", "goal", "install_secret_hook",
  "protect_checkout", "set_active_project", "force", "factory.review_every_phase", "factory.skill_scout", "factory.self_improve",
];

/** Rejects misspelled keys and unsupported values instead of silently falling back to defaults. */
export function validateOnboardManifest(manifest: OnboardManifest): void {
  const known = [...Object.keys(MANIFEST_CHOICES), ...MANIFEST_FREE_KEYS];
  const problems: string[] = [];
  const entries = Object.entries(manifest).flatMap(([key, value]) =>
    key === "factory" && value && typeof value === "object"
      ? Object.entries(value).map(([k, v]) => [`factory.${k}`, v] as const)
      : [[key, value] as const],
  );
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue;
    if (!known.includes(key)) {
      problems.push(`unknown setting '${key}'`);
      continue;
    }
    const allowed = MANIFEST_CHOICES[key];
    for (const v of allowed ? [value].flat() : []) {
      if (allowed.includes(String(v))) continue;
      const label = key === "packs" ? "Unknown domain pack" : `${key}: unsupported value`;
      problems.push(`${label} '${v}'. Available: ${allowed.join(", ")}`);
    }
  }
  if (problems.length > 0) throw new Error(`Onboarding settings are not valid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
}

function slugifyId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "sdd-project";
}

function commandExists(bin: string): boolean {
  const proc = Bun.spawnSync(["which", bin], { stdout: "ignore", stderr: "ignore" });
  return proc.exitCode === 0;
}

export function checkOnboardingPrereqs(selectedPacks?: string[]): PrereqStatus[] {
  const items: Array<{ tool: string; purpose: string }> = [
    { tool: "bun", purpose: "Core SDD Forge runtime & compiler" },
    { tool: "git", purpose: "Worktrees, PRs & secret hook" },
    { tool: "claude", purpose: "Claude Code CLI driver (claude-cli)" },
    { tool: "codex", purpose: "OpenAI Codex CLI driver (codex-cli)" },
    { tool: "agy", purpose: "Google Antigravity CLI driver (antigravity-cli)" },
    { tool: "gitleaks", purpose: "Secret scanning (builtin fallback available)" },
    { tool: "ruff", purpose: "Python/ETL static linter (builtin fallback available)" },
    { tool: "codegraph", purpose: "Context Graph MCP (builtin fallback available)" },
  ];
  if (selectedPacks?.includes("devops-platform")) {
    items.push(
      { tool: "hadolint", purpose: "Optional Dockerfile linter (devops-platform pack)" },
      { tool: "actionlint", purpose: "Optional GitHub Actions workflow linter (devops-platform pack)" },
      { tool: "tflint", purpose: "Optional Terraform IaC linter (devops-platform pack)" },
    );
  }
  return items.map((i) => ({ ...i, installed: commandExists(i.tool) }));
}

/**
 * Writes the self-documented declarative onboarding template to `destPath`.
 */
export function writeOnboardTemplate(workspaceRoot: string, destPath: string): string {
  const templateSrc = path.join(FRAMEWORK_ROOT, "templates/onboard.yaml");
  const fullDest = path.resolve(workspaceRoot, destPath);
  fs.mkdirSync(path.dirname(fullDest), { recursive: true });
  if (fs.existsSync(templateSrc)) {
    const template = fs.readFileSync(templateSrc, "utf8");
    fs.writeFileSync(fullDest, isInsideFramework(fullDest) ? template : toInstalledCommands(template), "utf8");
  } else {
    throw new Error(`Onboarding template missing at ${templateSrc}`);
  }
  return fullDest;
}

/**
 * Loads an onboarding manifest YAML file and merges optional CLI overrides on top.
 */
export function loadOnboardManifest(manifestPath: string, overrides?: Partial<OnboardManifest>): OnboardManifest {
  const full = path.resolve(manifestPath);
  if (!fs.existsSync(full)) {
    throw new Error(`Onboarding manifest not found: ${full}`);
  }
  const parsed = (Bun.YAML.parse(fs.readFileSync(full, "utf8")) ?? {}) as OnboardManifest;
  // Resolve requirements_file relative to the manifest's directory when provided in the file
  const baseDir = path.dirname(full);
  const resolvedReqFile =
    overrides?.requirements_file ??
    (parsed.requirements_file
      ? path.isAbsolute(parsed.requirements_file)
        ? parsed.requirements_file
        : path.resolve(baseDir, parsed.requirements_file)
      : undefined);

  const cleanObj = <T extends Record<string, unknown>>(obj?: T): Partial<T> => {
    if (!obj) return {};
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
  };

  const cleanedOverrides = cleanObj(overrides);
  const cleanedFactoryOverrides = cleanObj(overrides?.factory);

  return {
    ...parsed,
    ...cleanedOverrides,
    factory: {
      ...(parsed.factory ?? {}),
      ...cleanedFactoryOverrides,
    },
    ...(resolvedReqFile ? { requirements_file: resolvedReqFile } : {}),
  };
}

function buildRequirementsTemplate(opts: {
  projectId: string;
  title: string;
  domain: string;
  packs: string[];
  goal: string;
}): string {
  const hasData = opts.packs.includes("data-engineering") || opts.packs.includes("open-data-product");
  const hasAi = opts.packs.includes("ai-data-product");
  return `# Requirements Brief — ${opts.title}

> **Drop your project requirements here (\`inputs/\`).** SDD Forge automatically injects every \`inputs/*.md\` (and \`.sdd/tickets/*.md\`) file into Discovery (\`explainer\`), Requirements (\`interviewer\` / \`answerer\`), Specification (\`spec_author\`), Planning (\`planner\`), and Phase Reviews (\`stage_reviewer\`).

## 1. Business Goal & Problem Statement
${opts.goal}

- **Project ID:** \`${opts.projectId}\`
- **Domain:** \`${opts.domain}\`
- **Active Packs:** ${opts.packs.map((p) => `\`${p}\``).join(", ") || "none"}

${
  hasData
    ? `## 2. Inputs & Data Sources
- **Source 1:** *(describe database/API/file source, schema, grain, and refresh cadence)*
- **Source 2:** *(optional secondary source or reference data)*`
    : `## 2. Where It Fits Today
- **Affected parts:** *(modules, services, screens or commands this touches)*
- **Depends on:** *(APIs, databases, other teams)*`
}

## 3. Expected ${hasData ? "Outputs & Serving Layer" : "Behaviour"}
${
  hasData
    ? `- **Target Table / Contract:** \`mart_${opts.projectId.replaceAll("-", "_")}\` (documented in \`odps.yaml\` & \`contracts/odcs/${opts.projectId}.odcs.yaml\`)
- **Grain / Primary Key:** *(e.g., 1 row per \`order_id\` or \`entity_date\`)*
- **Serving Interface:** *(SQLite / Snowflake / BigQuery / Iceberg / REST API / HTML or Power BI dashboard)*`
    : `- **What a user or caller sees:** *(screens, endpoints, commands, payloads; include one concrete example)*
- **What must not change:** *(existing behaviour others rely on)*`
}

## 4. Non-Functional Requirements, SLAs & Constraints
${
  hasData
    ? `- **Freshness / Latency SLA:** *(e.g., daily by 06:00 UTC; batch runtime <= 5 minutes)*
- **Idempotency & Backfill:** *(re-running any date window must produce identical outputs with zero duplicates)*`
    : `- **Speed & Load:** *(e.g., p95 under 200 ms at 50 requests per second; or "no special needs")*
- **Compatibility:** *(clients, versions, data already stored)*`
}
- **PII & Security Constraints:** *(list any PII fields such as email/phone and required hashing/redaction treatment; zero secrets in repo)*
${
  hasAi
    ? `- **AI / Model Constraints:** *(pinned model IDs, PII-to-LLM redaction boundary, max tokens/cost cap, and offline golden eval threshold)*`
    : ""
}

## 5. Acceptance Criteria (Definition of Done)
- [ ] All requirements above are traced to \`REQ-*\` items in \`.sdd/specs/${opts.projectId}/spec.md\`.
- [ ] Automated tests cover all public seams and edge cases without external network flakiness.
- [ ] Mechanical gatekeepers (\`bun src/cli.ts check\`, ${hasData ? "\`bun run reconcile\`, " : ""}\`bun run secrets:check\`) pass cleanly.
`;
}

function buildOnboardingGuide(opts: {
  projectId: string;
  title: string;
  targetDir: string;
  relativeTarget: string;
  mode: "monorepo" | "external-repo";
  packs: string[];
  runtimes: RuntimeId[];
  factoryMode: FactoryMode;
  driver: FactoryDriverId;
  reviewerDriver: FactoryDriverId;
  rung: AutonomyRung;
  prereqs: PrereqStatus[];
  odpsRel?: string;
  odcsRel?: string;
}): string {
  // Installed `sdd` finds the project from any folder inside it
  const rootFlag = opts.mode === "external-repo" ? "" : ` --root ${opts.relativeTarget}`;
  const hasData = opts.packs.includes("data-engineering") || opts.packs.includes("open-data-product");
  const prereqRows = opts.prereqs
    .map((p) => `| \`${p.tool}\` | ${p.installed ? "Installed" : "Not found"} | ${p.purpose} |`)
    .join("\n");

  return `# Onboarding Guide — ${opts.title} (\`${opts.projectId}\`)

This project has been onboarded to **SDD Forge** (\`${opts.mode}\` mode).

## 1. Where to Drop Project Inputs (Human-Owned Files)

| What You Want to Provide | Exact Path | Notes |
|---|---|---|
| **Requirements / Business Brief** | \`inputs/\` (e.g. \`inputs/requirements.md\`) | Drop requirements briefs, specs, or business docs in \`inputs/*.md\` (and optional synced tickets in \`.sdd/tickets/\`). Auto-injected into Discovery, Requirements, Spec, Plan, and Review! |
| **Project Configuration & Rules** | \`.sdd/config.yaml\` | Edit packs, runtimes, Factory drivers/rung, Skill Scout, or \`quality_checks\` rules, then run \`bun run compile${rootFlag}\`. |
| **Immutable Safety & PII Rules** | \`.sdd/constitution.md\` | Hard constraints enforced by agents, hooks, and gatekeepers. |
| **Domain Glossary** | \`.sdd/glossary.md\` | Canonical business metrics, formulas, and definitions. |
${
  hasData
    ? "| **Data Sources, MCPs & CLI Tools** | \`.sdd/tools.yaml\` | Wire read-only warehouse MCPs (SQLite/Snowflake/BigQuery/Postgres), \`dbt\`, \`pytest\`, or \`promptfoo\`. |"
    : "| **Test Command, MCPs & CLI Tools** | \`.sdd/tools.yaml\` | \`test_runner.command\` runs before every review. Add linters and MCP servers here. |"
}
| **Product-Scoped Skills (Optional)** | \`.sdd/skills/<name>/SKILL.md\` | Drop custom skills/packs here or run \`bun run skills scout${rootFlag}\` / \`bun run skills add <path>${rootFlag}\`. |
${
  opts.odpsRel
    ? `| **Data Product & Schema Contracts** | \`${opts.odpsRel}\` & \`${opts.odcsRel}\` | Open Data Product (ODPS 4.0) & Open Data Contract (ODCS v3.1) validated by \`bun run reconcile${rootFlag}\`. |`
    : ""
}

> **What you can edit:** in \`CLAUDE.md\`, \`AGENTS.md\`, \`GEMINI.md\` and \`openspec/project.md\`, anything outside the \`SDD-FORGE\` markers is yours. In \`.claude/settings.json\` and \`.mcp.json\`, only the entries SDD Forge added are managed. Everything else it generates (\`.claude/commands/\`, \`.agents/\`, \`.agent/\`, ...) is rewritten by \`bun run compile${rootFlag}\`: change \`.sdd/\` instead. If you did edit a generated file, the previous version is kept in \`.sdd/backup/\`.

## 2. Installed Prerequisites Snapshot

| Tool | Status | Purpose |
|---|---|---|
${prereqRows}

## 3. Exact Commands to Start Building

### A Small Fix
\`\`\`bash
bun src/cli.ts fix "DATA-42: Totals are one cent off for refunds"${rootFlag}   # one implementer, two reviewers, one verifier
bun src/cli.ts fix --approve DATA-42${rootFlag}                              # merge it
\`\`\`
Or type \`/sdd-fix\` in your coding agent to make the change in the session you are in.

For anything larger, use one of these:

### Option A — Interactive Pure SDD (Claude Code, Codex, or Antigravity)
Open this project in your coding agent and invoke:
1. \`/sdd-start\` (or \`$sdd-start\` in Codex) — runs Discovery → Requirements Q&A → Spec → Plan → TDD Implementation → 2-Axis Review → Verification.

### Option B — Automated Agent Factory (\`${opts.factoryMode}\`)
\`\`\`bash
# 1. Inspect pre-flight token & USD cost estimate
bun run estimate -- --driver ${opts.driver}${rootFlag}

# 2. Run Factory (parks cleanly at Gate 6 with 4-box Approval Evidence Package)
bun run factory run -- --driver ${opts.driver} --reviewer-driver ${opts.reviewerDriver} --rung ${opts.rung} --review-phases --yes${rootFlag}

# 3. Check approvals/blockers & resume after human review
bun run factory inbox
bun run factory resume -- --approve gate_6_promote --actor "owner@company.com"${rootFlag}
\`\`\`

### Day-2 Verification & Operations
\`\`\`bash
bun run compile -- --check${rootFlag}      # Verify zero drift in compiled projections
bun run reconcile${rootFlag}               # Strongly typed .sdd/*.yaml schema check${hasData ? " + ODCS live reconciliation" : ""}
${hasData ? `bun src/cli.ts check --stage etl${rootFlag} # Configurable ETL static checks (ruff/sqlfluff/semgrep + builtin)\n` : ""}${opts.packs.includes("ai-data-product") ? `bun src/cli.ts check --stage ai${rootFlag}  # Configurable AI Data Product safety checks\n` : ""}bun run report -- --dag${rootFlag}         # Generate Solution Architecture, ADRs & interactive Execution DAG
\`\`\`
`;
}

/**
 * Non-interactive, declarative project onboarding engine.
 * Supports both monorepo Data Products (`data-products/<domain>/<name>`) and existing external repos (`--target`).
 */
export function onboardProject(
  workspaceRoot: string,
  manifest: OnboardManifest,
  options?: { dryRun?: boolean; replaceExisting?: boolean },
): OnboardProjectResult {
  validateOnboardManifest(manifest);
  const wsRoot = path.resolve(workspaceRoot);

  const isExternal = Boolean(manifest.target);
  const domain = slugifyId(manifest.domain ?? (isExternal ? "external" : "analytics"));
  const rawName = manifest.name ?? (manifest.target ? path.basename(path.resolve(wsRoot, manifest.target)) : "");
  if (!rawName) {
    throw new Error("Onboarding requires either `--name <slug>` (with `--domain <domain>`) or `--target <path>`.");
  }
  const projectId = slugifyId(rawName);
  if (!SLUG_RE.test(projectId)) {
    throw new Error(`Invalid project name '${projectId}'. Use lowercase alphanumeric, hyphen, or underscore.`);
  }

  const targetDir = isExternal
    ? path.resolve(wsRoot, manifest.target!)
    : path.join(wsRoot, "data-products", domain, projectId);
  const relativeTarget = path.relative(wsRoot, targetDir).replaceAll(path.sep, "/") || ".";
  const insideMonorepo = isInsideFramework(targetDir);
  const mode: "monorepo" | "external-repo" = insideMonorepo && !isExternal ? "monorepo" : "external-repo";

  if (fs.existsSync(path.join(targetDir, ".sdd/config.yaml")) && !manifest.force) {
    throw new Error(`Project already onboarded at '${targetDir}' (.sdd/config.yaml exists; pass --force to re-onboard).`);
  }

  // Relative paths inside the monorepo; `@sdd/...` elsewhere, which works on every machine that has `sdd`
  const targetFwPath = (sub: string): string =>
    insideMonorepo ? path.relative(targetDir, path.join(FRAMEWORK_ROOT, sub)).replaceAll(path.sep, "/") : frameworkRef(sub);
  const sddCommand = insideMonorepo ? `bun ${targetFwPath("src/cli.ts")}` : "sdd";

  const packsByType: Record<string, string[]> = {
    "backend-api": ["backend-api"],
    "devops-platform": ["devops-platform"],
    "ai-data-product": ["data-engineering", "open-data-product", "ai-data-product"],
    "data-product": ["data-engineering", "open-data-product"],
  };
  // Products inside our monorepo are data products; any other repository chooses its packs
  const packs = manifest.packs ?? packsByType[manifest.project_type ?? (insideMonorepo ? "data-product" : "")] ?? [];

  const title = manifest.title?.trim() || (isExternal ? rawName : `${domain} / ${projectId}`);
  const projectType =
    manifest.project_type ??
    (packs.includes("ai-data-product")
      ? "ai-data-product"
      : packs.includes("devops-platform") && !packs.includes("data-engineering") && !packs.includes("backend-api")
        ? "devops-platform"
        : packs.includes("backend-api") && !packs.includes("data-engineering")
          ? "backend-api"
          : packs.length === 0
            ? "software"
            : "data-product");
  const governanceProfile: GovernanceProfile = manifest.governance_profile ?? "strict";
  const specEngine: SpecEngineId = manifest.spec_engine ?? "openspec";
  const selectedRuntimes: RuntimeId[] =
    manifest.runtimes === "all" || !manifest.runtimes ? [...MAIN_RUNTIMES] : manifest.runtimes;

  const factoryMode: FactoryMode = manifest.factory?.mode ?? "headless";
  const factoryRunner: FactoryRunnerSelection = manifest.factory?.runner ?? "local";
  const factoryPreset: FactoryPresetId = manifest.factory?.preset ?? "demo";
  const usual: ReturnType<typeof pickDrivers> = insideMonorepo
    ? { driver: "claude-cli", reviewer: "codex-cli" }
    : pickDrivers(commandExists);
  const factoryDriver: FactoryDriverId = manifest.factory?.driver ?? usual.driver;
  // With a driver chosen by hand, reviews go to the other installed CLI, if there is one
  const reviewerDriver: FactoryDriverId =
    manifest.factory?.reviewer_driver ?? [usual.reviewer, usual.driver].find((d) => d !== factoryDriver) ?? factoryDriver;
  const testCommand = insideMonorepo ? "bun test" : detectTestCommand(targetDir);
  const dataSignals = packs.length === 0 ? detectDataSignals(targetDir) : [];
  const baseBranch = insideMonorepo ? "main" : detectBaseBranch(targetDir);
  const verifierFallback: FactoryDriverId = manifest.factory?.verifier_fallback_driver ?? factoryDriver;
  const autonomyRung: AutonomyRung = manifest.factory?.autonomy_rung ?? "draft";
  const reviewEveryPhase = manifest.factory?.review_every_phase ?? true;
  const qaMode = manifest.factory?.qa_mode ?? "agent-then-human";
  const vcsProvider: VcsProviderId = manifest.factory?.vcs ?? "local-git";
  const skillScoutEnabled = Boolean(manifest.factory?.skill_scout);
  const selfImproveEnabled = Boolean(manifest.factory?.self_improve);
  // Outside our monorepo, default to the graph server that ships with `sdd`: teammates may not have codegraph
  const contextGraph: ContextGraphProviderId = manifest.context_graph ?? (insideMonorepo ? "codegraph" : "builtin");

  const hasDataPack = packs.includes("data-engineering") || packs.includes("open-data-product");
  const hasOdpsPack = packs.includes("open-data-product");
  const hasAiPack = packs.includes("ai-data-product");
  const tableName = `mart_${projectId.replaceAll("-", "_")}`;
  const odcsRel = `contracts/odcs/${projectId}.odcs.yaml`;

  // Resolve the requirements brief before writing anything. A brief already inside inputs/ is used in place.
  let reqRel = "inputs/requirements.md";
  let importedBrief: string | undefined;
  if (manifest.requirements_file) {
    const srcReq = path.resolve(wsRoot, manifest.requirements_file);
    if (!fs.existsSync(srcReq)) throw new Error(`Requirements file not found: ${srcReq}`);
    const relFromInputs = path.relative(path.join(targetDir, "inputs"), srcReq);
    if (!relFromInputs.startsWith("..") && !path.isAbsolute(relFromInputs)) {
      reqRel = path.join("inputs", relFromInputs).replaceAll(path.sep, "/");
    } else {
      importedBrief = fs.readFileSync(srcReq, "utf8");
    }
  }

  const prereqs = checkOnboardingPrereqs(packs);
  const odpsRel = hasOdpsPack ? "odps.yaml" : undefined;
  const odcsOutRel = hasOdpsPack ? odcsRel : undefined;
  const guideHeading = "# Onboarding Guide — ";
  const existingGuide = path.join(targetDir, "ONBOARDING.md");
  // A team's own ONBOARDING.md stays theirs; ours then lives under .sdd/
  const onboardingRel =
    fs.existsSync(existingGuide) && !fs.readFileSync(existingGuide, "utf8").startsWith(guideHeading)
      ? ".sdd/ONBOARDING.md"
      : "ONBOARDING.md";

  const renderScaffold = (fwPath: (sub: string) => string): ScaffoldFile[] => {
    const files: ScaffoldFile[] = [];
    const put = (relPath: string, content: string, write: ScaffoldFile["write"] = "always") =>
      files.push({ relPath, content, write });
    /** Text we author ourselves, with commands that exist where it will be read. */
    const ours = (text: string) => (insideMonorepo ? text : toInstalledCommands(text));

    // 1. Write .sdd/config.yaml
    const packYamlBlocks = DOMAIN_PACKS.map((p) => {
      const enabled = packs.includes(p);
      return `  - id: "${p}"\n    path: "${fwPath(`skills/packs/${p}/pack.yaml`)}"\n    enabled: ${enabled}`;
    }).join("\n");

    const runtimeYamlBlocks = [...new Set([...MAIN_RUNTIMES, ...selectedRuntimes])].map((rt) => {
      const enabled = selectedRuntimes.includes(rt);
      return `    - id: "${rt}"\n      enabled: ${enabled}\n      adapter_spec: "${fwPath(`adapters/runtimes/${rt}.yaml`)}"`;
    }).join("\n");

    const stackRuntimesYaml =
      manifest.runtimes === "all" || !manifest.runtimes
        ? `"all"`
        : `[${selectedRuntimes.map((r) => `"${r}"`).join(", ")}]`;

    put(
      ".sdd/config.yaml",
      ours(`# SDD Forge Project Configuration (generated by \`bun run onboard\`)
# Edit any setting below, then run \`bun run compile\` to regenerate runtime projections.
version: "0.1.0"

project:
  id: "${projectId}"
  name: "${title}"
  type: "${projectType}"
  issue_tracker:
    kind: "local"
    config:
      local_dir: ".sdd/tickets"

governance:
  profile: "${governanceProfile}"
  protect_checkout: ${manifest.protect_checkout ?? insideMonorepo}
  doubt_driven:
    enabled: true
    max_cycles: 3
    triggers:
      - "pii_detected"
      - "schema_migration"
      - "irreversible_operation"
  token_budget:
    amendment_max: 45000
    partial_rerun_max: 110000
    full_rerun_max: 270000

domain_packs:
${packYamlBlocks}

stack:
  runtimes: ${stackRuntimesYaml}
  spec_engines: ["${specEngine}"]
  factory: "${factoryMode}"
  prune_unselected: true

factory:
  driver: "${factoryDriver}"
  preset: "${factoryPreset}"
  runner: ${typeof factoryRunner === "string" ? `"${factoryRunner}"` : JSON.stringify(factoryRunner)}
  autonomy_rung: "${autonomyRung}"
  max_parallel_workers: 3
  worktree_isolation: true
  max_fix_cycles: 3
  review_every_phase: ${reviewEveryPhase}
  qa_mode: "${qaMode}"
  verifier_fallback_driver: "${verifierFallback}"
  skill_scout:
    enabled: ${skillScoutEnabled}
    hook_stage: "post_requirements"
    max_skills: 3
    require_approval_for_unknown: true
  self_improve:
    enabled: ${selfImproveEnabled}
    mode: "draft-pr"
    min_fix_cycles: 2
    advocate_driver: "${factoryDriver}"
    skeptic_driver: "${reviewerDriver}"
    min_arena_score: 19
  vcs:
    provider: "${vcsProvider}"
    base_branch: "${baseBranch}"
    branch_prefix: "sdd/"
    merge_strategy: "merge"
    auto_merge_on_approve: true
    prs_dir: ".sdd/prs"
  budgets:
    max_wall_minutes: 60
    per_worker_timeout_ms: 600000

context_graph:
  provider: "${contextGraph}"
  scope: "data-product"
  auto_refresh: true
  fallback_to_builtin: true

quality_checks:
  etl:
    enabled: ${hasDataPack}
    prefer_external_tools: true
    rules:
      http-missing-timeout: "error"
      non-idempotent-write: "error"
      bare-except-swallow: "error"
      wall-clock-in-transform: "warn"
  ai:
    enabled: ${hasAiPack}
    prefer_external_tools: true
    rules:
      pii-to-external-llm: "error"
      unsafe-llm-code-exec: "error"
      unsafe-llm-sql-interp: "error"
      unbounded-llm-loop: "error"
      floating-model-alias: "warn"

adapters:
  runtimes:
${runtimeYamlBlocks}
  spec_engine:
    id: "${specEngine}"
    sync_mode: "canonical-primary"
    adapter_spec: "${fwPath(`adapters/spec-engines/${specEngine}.yaml`)}"
    emit_also: []

# Which tool, model and effort each role runs on. "sdd models" shows the result.
#   model:   a short name (opus), an exact version (claude-opus-5-5), the newest one (latest:opus),
#            or tool-default for the model set in the tool itself
#   effort:  low, medium, high, xhigh, max
# What is not set here comes from factory.preset. Examples:
#   model: { claude-cli: "sonnet", codex-cli: "latest:sol" }          every role, per tool
#   effort: "medium"                                                  every role
#   roles: { spec_author: { model: "claude-opus-5-5", effort: "high" } }
model_policy:
  roles:
    answerer: { driver: "${reviewerDriver}" }
    stage_reviewer: { driver: "${reviewerDriver}" }
    reviewer_standards: { driver: "${reviewerDriver}" }
    reviewer_spec: { driver: "${reviewerDriver}" }
    verifier: { driver: "${reviewerDriver}" }
`),
    );

    // 2. Write .sdd/skills.yaml
    const activeSkillRoots = [fwPath("skills/core"), ...packs.map((p) => fwPath(`skills/packs/${p}/skills`))];
    const activeChecklists: string[] = [];
    if (packs.includes("data-engineering")) activeChecklists.push(fwPath("skills/packs/data-engineering/checklists/data-product-gates.md"));
    if (packs.includes("open-data-product")) activeChecklists.push(fwPath("skills/packs/open-data-product/checklists/odps-governance-gates.md"));
    if (packs.includes("ai-data-product")) activeChecklists.push(fwPath("skills/packs/ai-data-product/checklists/ai-data-product-gates.md"));
    if (packs.includes("backend-api")) activeChecklists.push(fwPath("skills/packs/backend-api/checklists/backend-api-gates.md"));
    if (packs.includes("devops-platform")) activeChecklists.push(fwPath("skills/packs/devops-platform/checklists/devops-platform-gates.md"));

    const prepSkills: string[] = [];
    if (packs.includes("data-engineering")) prepSkills.push("sdd-scan");
    if (hasOdpsPack) prepSkills.push("sdd-odps-scan");
    if (hasAiPack) prepSkills.push("sdd-ai-scan");
    if (packs.includes("backend-api")) prepSkills.push("sdd-api-scan");
    if (packs.includes("devops-platform")) prepSkills.push("sdd-infra-scan");

    const specSkills: string[] = ["sdd-spec"];
    if (hasOdpsPack) specSkills.push("sdd-odps-author");

    const runtimeVerifySkills: string[] = ["sdd-verify"];
    if (packs.includes("data-engineering")) runtimeVerifySkills.push("sdd-reconcile");
    if (hasOdpsPack) runtimeVerifySkills.push("sdd-odps-verify");
    if (hasAiPack) runtimeVerifySkills.push("sdd-ai-eval");
    if (packs.includes("backend-api")) runtimeVerifySkills.push("sdd-smoke-verify");
    if (packs.includes("devops-platform")) runtimeVerifySkills.push("sdd-deploy-verify");

    const fmtList = (arr: string[]) => `[${arr.map((s) => `"${s}"`).join(", ")}]`;

    put(
      ".sdd/skills.yaml",
      `version: "0.1.0"
skill_roots:
${activeSkillRoots.map((r) => `  - "${r}"`).join("\n")}

stages:
  prep:
    skills: ${fmtList(prepSkills)}
  discovery:
    skills: ["sdd-explainer"]
  requirements:
    skills: ["sdd-interviewer"]
  specification:
    skills: ${fmtList(specSkills)}
  planning:
    skills: ["sdd-planner"]
  implementation:
    skills: ["sdd-code"]
  validation:
    skills: ["sdd-review"]
    checklists: ${fmtList(activeChecklists)}
  runtime_verify:
    skills: ${fmtList(runtimeVerifySkills)}
`,
    );

    // 3. Write .sdd/tools.yaml (if not already present or --force)
    put(
      ".sdd/tools.yaml",
      `version: "0.1.0"
capabilities:
  test_runner:
    kind: "cli"
    description: "Runs the whole test suite. The Factory runs it before every review."
    stages: ["implementation", "validation", "runtime_verify"]
    command: "${testCommand ?? ""}"${testCommand ? "" : " # not found in this repository: fill it in, or tests are not run before reviews"}
    read_only: false
    required: ${Boolean(testCommand)}
  secret_scanner:
    kind: "cli"
    description: "Verify zero staged secrets before commits and Gate 5"
    stages: ["validation", "runtime_verify"]
    command: "${sddCommand} secrets --staged --root ."
    read_only: true
    required: true
  typed_reconciler:
    kind: "cli"
    description: "Validate .sdd/*.yaml JSON Schemas and reconcile live SQLite tables against ODCS contracts"
    stages: ["validation", "runtime_verify"]
    command: "${sddCommand} reconcile --root ."
    read_only: true
    required: false
`,
      "missing-or-force",
    );

    // 4. Write .sdd/constitution.md & .sdd/glossary.md (preserve if already customized unless --force)
    put(
      ".sdd/constitution.md",
      `# ${title} — Engineering Constitution

1. **Zero Hardcoded Secrets & Zero Raw PII Leakage**: Never commit credentials, tokens, or raw PII (email, phone, SSN) in source code, test fixtures, logs, or non-restricted outputs.
${
  hasDataPack
    ? `2. **Idempotent, Deterministic Execution**: Re-running any window/job must produce identical outputs with zero duplicates. Inject logical run dates instead of wall-clock coupling.
3. **Contract-Driven Quality**: Keep specs, tests, and data contracts (\`odps.yaml\` / \`contracts/odcs/\`) synchronized with live behavior.`
    : `2. **Follow This Codebase**: Match the existing structure, naming, and libraries. A new dependency or pattern needs a reason in the spec.
3. **Tested Behaviour**: Every change in behaviour comes with a test that fails without it. Specs and tests are updated together with the code.`
}
4. **Evidence Over Confidence**: Every stage completion and review verdict must cite exact commands run and observed output.
${hasAiPack ? `5. **AI Safety & Reproducibility**: Scrub raw PII before external LLM APIs, pin explicit model/embedding versions, enforce token/timeout/loop caps, and verify offline golden evals before promotion.\n` : ""}`,
      "missing-or-force",
    );

    put(
      ".sdd/glossary.md",
      `# ${title} — Domain Glossary

| Term | Definition |
|---|---|
${hasDataPack ? "| **Logical Run Partition** | Deterministic date/partition key injected into pipeline execution for reproducible backfills. |\n" : ""}| **Public Testing Seam** | Stable module/function boundary verified via red-green TDD tests without mocking internal helpers. |
`,
      "missing-or-force",
    );

    // 5. Write .sdd/context.yaml
    put(
      ".sdd/context.yaml",
      Bun.YAML.stringify(
        newContext(
          { governance: { profile: governanceProfile }, factory: { review_every_phase: reviewEveryPhase } },
          {
            id: projectId,
            title,
            artifacts: {
              spec_path: `.sdd/specs/${projectId}/spec.md`,
              design_path: `.sdd/specs/${projectId}/design.md`,
              tasks_path: `.sdd/specs/${projectId}/tasks.md`,
              audit_trail_path: `.sdd/audit/${projectId}.tsv`,
            },
          },
        ),
        null,
        2,
      ),
    );

    // 6. Write starter spec/design/tasks placeholders
    for (const [file, heading] of [
      ["spec.md", `# Specification — ${title}\n\n*(Populated during Stage 2 \`/sdd-spec\` from confirmed decisions in \`.sdd/context.yaml\` and requirements in \`inputs/\`.)*\n`],
      ["design.md", `# Architecture & Design — ${title}\n\n*(Populated during Stage 2 \`/sdd-spec\`.)*\n`],
      ["tasks.md", `# Implementation Tasks — ${title}\n\n*(Populated during Stage 3 \`/sdd-planner\`.)*\n`],
    ] as const) {
      put(`.sdd/specs/${projectId}/${file}`, heading, "missing-or-force");
    }

    // 7. Populate inputs/requirements.md (from the imported brief OR rich template)
    if (importedBrief !== undefined) {
      put(reqRel, importedBrief);
    } else if (!manifest.requirements_file) {
      put(
        reqRel,
        ours(
          buildRequirementsTemplate({
            projectId,
            title,
            domain,
            packs,
            goal: manifest.goal ?? "Describe the business problem, data sources, serving outputs, and SLAs here.",
          }),
        ),
        "missing-or-force",
      );
    }

    // 7b. Write inputs/README.md documenting canonical inputs/ taxonomy & single-source-of-truth rules
    put(
      "inputs/README.md",
      ours(`# Project Inputs (\`inputs/\`)

Drop human-owned project inputs here and run \`bun run compile\` to refresh the pointer-first \`.sdd/inputs-manifest.md\` index:

| Path | Purpose | Guardrails |
|---|---|---|
| \`inputs/onboard.yaml\` | Declarative onboarding manifest | Env-var names only (\`*_env\`); zero inline secrets/DSNs |
| \`inputs/requirements*.md\` | Business briefs, PRDs, user stories, acceptance criteria | Auto-injected into Discovery, Requirements, Spec, Plan & Review |
| \`inputs/docs/\` | Architecture notes, KPI formulas, compliance/SLA policies | Indexed by heading summary in \`.sdd/inputs-manifest.md\` |
| \`inputs/schemas/\` | Upstream SQL DDL, OpenAPI, dbt \`schema.yml\`, ODCS/JSON Schemas | Pointer-first discovery; never copied blindly into prompts |
| \`inputs/samples/\` | Tiny **synthetic** CSV/JSON fixtures (<= 256 KB) | **No real PII** (use \`@example.com\` / \`555-01xx\`); metadata-only in manifest |
| \`inputs/evals/\` | Golden AI Data Product evaluation sets (\`.jsonl\`/\`.yaml\`, <= 512 KB) | **No real PII**; metadata-only in manifest |

> **Live databases, warehouses & MCPs:** Configure read-only live table connections in **\`.sdd/tools.yaml\`** (single source of truth — never commit raw \`.sqlite\`/\`.parquet\`/\`.xlsx\` dumps or inline credentials in \`inputs/\`).
> Verify hygiene anytime with \`bun src/cli.ts check --stage inputs\`.
`),
      "missing-or-force",
    );

    // 8. Write .sdd/skills/README.md (drop-in guide for product-scoped skills)
    put(
      ".sdd/skills/README.md",
      ours(`# Product-Scoped Skills (\`.sdd/skills/\`)

Drop any custom skill directory (\`<skill-name>/SKILL.md\`) or multi-skill pack here, then run \`bun run compile\`.
Skills placed here are compiled **only** into this project's agent runtimes (\`.claude/skills/\`, \`.agents/skills/\`, \`.agent/skills/\`) with zero leakage to other projects.

Or manage product skills via CLI:
- \`bun run skills list\`
- \`bun run skills scout [--apply]\`
- \`bun run skills add <local-path | owner/repo/path>\`
- \`bun run skills check\`
`),
    );

    // Our own repository ignores these at its root
    if (!insideMonorepo) {
      put(
        ".sdd/.gitignore",
        `# Local working state of SDD Forge. Everything else in .sdd/ belongs in git. Remove a line to share that file too.
/backup/
/cache/
/graph/
/worktrees/
/audit/evidence/
/audit/factory-timeline*.json
/audit/factory-runs.tsv
/audit/incidents.jsonl
/audit/last-run-fingerprint*.txt
/audit/trust-outcomes.jsonl
`,
        "missing",
      );
    }

    // 9. Optional ODPS 4.0 & ODCS v3.1 contracts when open-data-product pack is active
    if (odpsRel && odcsOutRel) {
      const safeDesc = (manifest.goal ?? `Managed Data Product for ${title}`).replaceAll('"', '\\"');
      put(
        odpsRel,
          `schema: "https://opendataproducts.org/v4.0/schema/odps.yaml"
version: "4.0"

product:
  details:
    en:
      name: "${title}"
      productID: "${domain}-${projectId}-v1"
      valueProposition: "${safeDesc}"
      description: "${safeDesc}"
      productSeries: "${domain}"
      visibility: "internal"
      status: "draft"
      type: "derived data"
  dataHolder:
    organization: "${domain} Domain Team"
    owner: "data-product-owner@company.internal"
    steward: "data-engineering@company.internal"
  contract:
    id: "odcs-${domain}-${projectId}-001"
    type: "ODCS"
    contractVersion: "3.1.0"
    contractURL: "${odcsOutRel}"
  license:
    name: "Internal-Data-License"
    title:
      en: "Internal Enterprise Data Product License"
    url: "https://opendataproducts.org/v4.0/"
  SLA:
    declarative:
      default:
        name:
          en: "Standard Batch SLA"
        dimensions:
          - dimension: "availability"
            objective: 99.5
            unit: "percent"
          - dimension: "freshness"
            objective: 1440
            unit: "minutes"
  dataQuality:
    declarative:
      default:
        dimensions:
          - dimension: "completeness"
            objective: 100
            unit: "percent"
            description: "Primary keys are 100% non-null"
          - dimension: "uniqueness"
            objective: 100
            unit: "percent"
            description: "Primary keys are 100% unique"
  pricingPlans:
    declarative:
      en:
        - name: "Internal Access"
          priceCurrency: "USD"
          price: "0.00"
          billingDuration: "month"
          unit: "recurring"
          SLA:
            $ref: "#/product/SLA/declarative/default"
          dataQuality:
            $ref: "#/product/dataQuality/declarative/default"
  dataAccess:
    ${tableName}:
      outputPortType: "SQL"
      authenticationMethod: "internal"
      format: "sqlite"
      accessURL: "data/warehouse.sqlite#${tableName}"
      specsURL: "${odcsOutRel}"
`,
        "missing-or-force",
      );
      put(
        odcsOutRel,
          `apiVersion: "v3.1.0"
kind: "DataContract"
id: "odcs-${domain}-${projectId}-001"
name: "${tableName}"
version: "0.1.0"
status: "draft"
domain: "${domain}"
dataProduct: "${domain}-${projectId}-v1"

servers:
  - server: "local-sqlite"
    type: "sqlite"
    environment: "local"
    path: "data/warehouse.sqlite"
    location: "data/warehouse.sqlite"

schema:
  - name: "${tableName}"
    logicalType: "object"
    physicalType: "table"
    physicalName: "${tableName}"
    properties:
      - name: "record_id"
        logicalType: "string"
        physicalType: "TEXT"
        primaryKey: true
        primaryKeyPosition: 1
        required: true
        unique: true
        classification: "internal"
      - name: "as_of_date"
        logicalType: "date"
        physicalType: "TEXT"
        required: true
        classification: "internal"

quality:
  - type: "library"
    dimension: "completeness"
    metric: "nullValues"
    mustBe: 0
    severity: "error"
    arguments:
      property: "record_id"
  - type: "library"
    dimension: "uniqueness"
    metric: "duplicateValues"
    mustBe: 0
    severity: "error"
    arguments:
      property: "record_id"

slaProperties:
  - property: "availability"
    value: 99.5
    unit: "percent"
`,
        "missing-or-force",
      );
    }

    // 10. Monorepo products get package.json scripts; other repositories use the `sdd` command instead
    if (insideMonorepo) {
      const scripts = {
        compile: `${sddCommand} compile --root .`,
        reconcile: `${sddCommand} reconcile --root .`,
        check: `${sddCommand} check --root .`,
        report: `${sddCommand} report --dag --root .`,
        test: "bun test",
      };
      const pkg = { name: projectId, version: "0.1.0", private: true, type: "module", scripts };
      put("package.json", `${JSON.stringify(pkg, null, 2)}\n`, "missing");
    }

    // 11. Write personalized onboarding guide
    put(
      onboardingRel,
      ours(
        buildOnboardingGuide({
          projectId,
          title,
          targetDir,
          relativeTarget,
          mode,
          packs,
          runtimes: selectedRuntimes,
          factoryMode,
          driver: factoryDriver,
          reviewerDriver,
          rung: autonomyRung,
          prereqs,
          odpsRel,
          odcsRel: odcsOutRel,
        }),
      ),
    );
    return files;
  };

  const schemasDir = path.join(FRAMEWORK_ROOT, "schemas");
  const replaceExisting = Boolean(options?.replaceExisting);
  const isWritten = (file: ScaffoldFile) =>
    file.write === "always" ||
    (file.write === "missing-or-force" && Boolean(manifest.force)) ||
    !fs.existsSync(path.join(targetDir, file.relPath));

  // 12. Preflight in a scratch directory: load, validate and plan everything against the real target first.
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-onboard-preflight-"));
  let planned: CompileResult;
  let schemaValidation: ProjectSchemaValidationReport;
  try {
    const stage = new FileJournal(stageDir);
    for (const file of renderScaffold(frameworkRef)) stage.write(file.relPath, file.content);
    schemaValidation = validateProjectSchemas(stageDir, { schemasDir });
    if (!schemaValidation.ok) {
      const issues = schemaValidation.results.flatMap((r) =>
        r.ok ? [] : r.issues.map((i) => `  - ${r.targetPath ?? ".sdd"} ${i.path}: ${i.message}`),
      );
      throw new Error(`Nothing was written. The generated project settings are not valid:\n${issues.join("\n")}`);
    }
    planned = compileProject({ rootDir: stageDir, dryRun: true, planAgainstDir: targetDir, replaceExisting });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  const scaffold = renderScaffold(targetFwPath).filter(isWritten);
  const replaced = scaffold.filter((f) => {
    const full = path.join(targetDir, f.relPath);
    return fs.existsSync(full) && fs.readFileSync(full, "utf8") !== f.content;
  });
  const summary = {
    mode,
    projectId,
    title,
    targetDir,
    relativeTarget,
    packs,
    dataSignals,
    testCommand,
    requirementsPath: path.join(relativeTarget, reqRel).replaceAll(path.sep, "/"),
    onboardingGuidePath: path.join(relativeTarget, onboardingRel).replaceAll(path.sep, "/"),
    odpsPath: odpsRel ? path.join(relativeTarget, odpsRel).replaceAll(path.sep, "/") : undefined,
    odcsPath: odcsOutRel ? path.join(relativeTarget, odcsOutRel).replaceAll(path.sep, "/") : undefined,
    prereqs,
    scaffolded: scaffold.map((f) => f.relPath),
  };
  if (options?.dryRun) {
    return {
      ...summary,
      ok: true,
      dryRun: true,
      compiled: planned,
      schemaValidation,
      backedUp: [...replaced.map((f) => f.relPath), ...planned.backedUp],
      secretHookInstalled: false,
      activeProjectUpdated: false,
    };
  }

  // 13. Write for real. Any failure puts the repository back exactly as it was.
  const journal = new FileJournal(targetDir);
  let compiled: CompileResult;
  try {
    for (const dir of ["inputs", `.sdd/specs/${projectId}`, ".sdd/tickets", ".sdd/skills", ".sdd/audit"]) journal.mkdir(dir);
    for (const file of scaffold) journal.write(file.relPath, file.content, { backup: replaced.includes(file) });
    compiled = compileProject({ rootDir: targetDir, replaceExisting, journal });
    const created = [...new Set([...listOnboardedPaths(targetDir), ...journal.created])]
      .filter((p) => !p.startsWith(`${BACKUP_DIR}/`))
      .sort();
    journal.write(ONBOARD_MANIFEST, `${JSON.stringify({ created }, null, 2)}\n`);
  } catch (err) {
    journal.rollback();
    throw err;
  }

  // 14. Optionally install Git pre-commit secret-scanning hook
  let secretHookInstalled = false;
  if (manifest.install_secret_hook && fs.existsSync(path.join(targetDir, ".git"))) {
    secretHookInstalled = installGitPreCommitHook(targetDir).installed;
  }

  // 15. Optionally update active project in .sdd/workspace.yaml (only for monorepo products)
  let activeProjectUpdated = false;
  if (mode === "monorepo" && manifest.set_active_project) {
    setActiveProject(FRAMEWORK_ROOT, path.relative(FRAMEWORK_ROOT, targetDir).replaceAll(path.sep, "/"));
    activeProjectUpdated = true;
  }

  return {
    ...summary,
    ok: compiled.ok,
    dryRun: false,
    compiled,
    schemaValidation,
    backedUp: journal.backups,
    ...(journal.backups.length > 0 ? { backupDir: journal.backupDir } : {}),
    secretHookInstalled,
    activeProjectUpdated,
  };
}
