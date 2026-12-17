import fs from "node:fs";
import path from "node:path";
import { compileProject, type CompileResult } from "./compiler.ts";
import { findFrameworkRoot } from "./evolve.ts";
import { setActiveProject } from "./loader.ts";
import { installGitPreCommitHook } from "./secret-scanner.ts";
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
  requirementsPath: string;
  onboardingGuidePath: string;
  odpsPath?: string;
  odcsPath?: string;
  compiled: CompileResult;
  schemaValidation: ProjectSchemaValidationReport;
  prereqs: PrereqStatus[];
  secretHookInstalled: boolean;
  activeProjectUpdated: boolean;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ALL_KNOWN_PACKS = [
  "data-engineering",
  "open-data-product",
  "ai-data-product",
  "backend-api",
  "devops-platform",
] as const;
const ALL_KNOWN_RUNTIMES: RuntimeId[] = ["claude-code", "codex", "antigravity"];

function slugifyId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "sdd-project";
}

function commandExists(bin: string): boolean {
  const proc = Bun.spawnSync(["which", bin], { stdout: "pipe", stderr: "pipe" });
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
  const fwRoot = findFrameworkRoot(workspaceRoot);
  const templateSrc = path.join(fwRoot, "templates/onboard.yaml");
  const fullDest = path.resolve(workspaceRoot, destPath);
  fs.mkdirSync(path.dirname(fullDest), { recursive: true });
  if (fs.existsSync(templateSrc)) {
    fs.copyFileSync(templateSrc, fullDest);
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
- **Active Packs:** ${opts.packs.map((p) => `\`${p}\``).join(", ")}

## 2. Inputs & Data Sources
- **Source 1:** *(describe database/API/file source, schema, grain, and refresh cadence)*
- **Source 2:** *(optional secondary source or reference data)*

## 3. Expected Outputs & Serving Layer
${
  hasData
    ? `- **Target Table / Contract:** \`mart_${opts.projectId.replaceAll("-", "_")}\` (documented in \`odps.yaml\` & \`contracts/odcs/${opts.projectId}.odcs.yaml\`)
- **Grain / Primary Key:** *(e.g., 1 row per \`order_id\` or \`entity_date\`)*
- **Serving Interface:** *(SQLite / Snowflake / BigQuery / Iceberg / REST API / HTML or Power BI dashboard)*`
    : `- **Primary API / Service Outputs:** *(describe endpoints, payloads, or artifacts)*`
}

## 4. Non-Functional Requirements, SLAs & Constraints
- **Freshness / Latency SLA:** *(e.g., daily by 06:00 UTC; batch runtime <= 5 minutes)*
- **Idempotency & Backfill:** *(re-running any date window must produce identical outputs with zero duplicates)*
- **PII & Security Constraints:** *(list any PII fields such as email/phone and required hashing/redaction treatment; zero secrets in repo)*
${
  hasAi
    ? `- **AI / Model Constraints:** *(pinned model IDs, PII-to-LLM redaction boundary, max tokens/cost cap, and offline golden eval threshold)*`
    : ""
}

## 5. Acceptance Criteria (Definition of Done)
- [ ] All requirements above are traced to \`REQ-*\` items in \`.sdd/specs/${opts.projectId}/spec.md\`.
- [ ] Automated tests cover all public seams and edge cases without external network flakiness.
- [ ] Mechanical gatekeepers (\`bun src/cli.ts check\`, \`bun run reconcile\`, \`bun run secrets:check\`) pass cleanly.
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
  const rootFlag = opts.mode === "external-repo" ? ` --root "${opts.targetDir}"` : ` --root ${opts.relativeTarget}`;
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
| **Data Sources, MCPs & CLI Tools** | \`.sdd/tools.yaml\` | Wire read-only warehouse MCPs (SQLite/Snowflake/BigQuery/Postgres), \`dbt\`, \`pytest\`, or \`promptfoo\`. |
| **Product-Scoped Skills (Optional)** | \`.sdd/skills/<name>/SKILL.md\` | Drop custom skills/packs here or run \`bun run skills scout${rootFlag}\` / \`bun run skills add <path>${rootFlag}\`. |
${
  opts.odpsRel
    ? `| **Data Product & Schema Contracts** | \`${opts.odpsRel}\` & \`${opts.odcsRel}\` | Open Data Product (ODPS 4.0) & Open Data Contract (ODCS v3.1) validated by \`bun run reconcile${rootFlag}\`. |`
    : ""
}

> **Never hand-edit compiled projections:** \`CLAUDE.md\`, \`AGENTS.md\`, \`GEMINI.md\`, \`.claude/\`, \`.agents/\`, \`.agent/\`, \`openspec/\`, \`.mcp.json\`. Always edit \`.sdd/\` and run \`bun run compile${rootFlag}\`.

## 2. Installed Prerequisites Snapshot

| Tool | Status | Purpose |
|---|---|---|
${prereqRows}

## 3. Exact Commands to Start Building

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
bun run reconcile${rootFlag}               # Strongly typed .sdd/*.yaml schema check + ODCS live reconciliation
bun src/cli.ts check --stage etl${rootFlag} # Configurable ETL static checks (ruff/sqlfluff/semgrep + builtin)
bun src/cli.ts check --stage ai${rootFlag}  # Configurable AI Data Product safety checks
bun run report -- --dag${rootFlag}         # Generate Solution Architecture, ADRs & interactive Execution DAG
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
): OnboardProjectResult {
  const wsRoot = path.resolve(workspaceRoot);
  const fwRoot = findFrameworkRoot(wsRoot);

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
  const insideMonorepo = !path.relative(fwRoot, targetDir).startsWith("..") && !path.isAbsolute(path.relative(fwRoot, targetDir));
  const mode: "monorepo" | "external-repo" = insideMonorepo && !isExternal ? "monorepo" : "external-repo";

  if (fs.existsSync(path.join(targetDir, ".sdd/config.yaml")) && !manifest.force) {
    throw new Error(`Project already onboarded at '${targetDir}' (.sdd/config.yaml exists; pass --force to re-onboard).`);
  }

  // Helper to produce clean relative paths inside monorepo OR portable absolute paths for external repos
  const fwPath = (sub: string): string => {
    const abs = path.join(fwRoot, sub);
    if (insideMonorepo) {
      return path.relative(targetDir, abs).replaceAll(path.sep, "/");
    }
    return abs.replaceAll(path.sep, "/");
  };

  const packs =
    manifest.packs && manifest.packs.length > 0
      ? manifest.packs
      : manifest.project_type === "backend-api"
        ? ["backend-api"]
        : manifest.project_type === "devops-platform"
          ? ["devops-platform"]
          : manifest.project_type === "ai-data-product"
            ? ["data-engineering", "open-data-product", "ai-data-product"]
            : ["data-engineering", "open-data-product"];

  for (const p of packs) {
    if (!ALL_KNOWN_PACKS.includes(p as (typeof ALL_KNOWN_PACKS)[number])) {
      throw new Error(`Unknown domain pack '${p}'. Available: ${ALL_KNOWN_PACKS.join(", ")}`);
    }
  }

  const title = manifest.title?.trim() || `${domain} / ${projectId}`;
  const projectType =
    manifest.project_type ??
    (packs.includes("ai-data-product")
      ? "ai-data-product"
      : packs.includes("devops-platform") && !packs.includes("data-engineering") && !packs.includes("backend-api")
        ? "devops-platform"
        : packs.includes("backend-api") && !packs.includes("data-engineering")
          ? "backend-api"
          : "data-product");
  const governanceProfile: GovernanceProfile = manifest.governance_profile ?? "strict";
  const specEngine: SpecEngineId = manifest.spec_engine ?? "openspec";
  const selectedRuntimes: RuntimeId[] =
    manifest.runtimes === "all" || !manifest.runtimes ? [...ALL_KNOWN_RUNTIMES] : manifest.runtimes;

  const factoryMode: FactoryMode = manifest.factory?.mode ?? "headless";
  const factoryRunner: FactoryRunnerSelection = manifest.factory?.runner ?? "local";
  const factoryPreset: FactoryPresetId = manifest.factory?.preset ?? "demo";
  const factoryDriver: FactoryDriverId = manifest.factory?.driver ?? "claude-cli";
  const reviewerDriver: FactoryDriverId = manifest.factory?.reviewer_driver ?? "codex-cli";
  const verifierFallback: FactoryDriverId = manifest.factory?.verifier_fallback_driver ?? factoryDriver;
  const autonomyRung: AutonomyRung = manifest.factory?.autonomy_rung ?? "draft";
  const reviewEveryPhase = manifest.factory?.review_every_phase ?? true;
  const qaMode = manifest.factory?.qa_mode ?? "agent-then-human";
  const vcsProvider: VcsProviderId = manifest.factory?.vcs ?? "local-git";
  const skillScoutEnabled = Boolean(manifest.factory?.skill_scout);
  const selfImproveEnabled = Boolean(manifest.factory?.self_improve);
  const contextGraph: ContextGraphProviderId = manifest.context_graph ?? "codegraph";

  const hasDataPack = packs.includes("data-engineering") || packs.includes("open-data-product");
  const hasOdpsPack = packs.includes("open-data-product");
  const hasAiPack = packs.includes("ai-data-product");
  const tableName = `mart_${projectId.replaceAll("-", "_")}`;
  const odcsRel = `contracts/odcs/${projectId}.odcs.yaml`;
  const now = new Date().toISOString();

  // Create canonical directories (safe for existing repos — never deletes or overwrites user code)
  fs.mkdirSync(path.join(targetDir, "inputs"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, `.sdd/specs/${projectId}`), { recursive: true });
  fs.mkdirSync(path.join(targetDir, ".sdd/tickets"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, ".sdd/skills"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, ".sdd/audit"), { recursive: true });
  if (hasOdpsPack) {
    fs.mkdirSync(path.join(targetDir, "contracts/odcs"), { recursive: true });
  }

  // 1. Write .sdd/config.yaml
  const packYamlBlocks = ALL_KNOWN_PACKS.map((p) => {
    const enabled = packs.includes(p);
    return `  - id: "${p}"\n    path: "${fwPath(`skills/packs/${p}/pack.yaml`)}"\n    enabled: ${enabled}`;
  }).join("\n");

  const runtimeYamlBlocks = ALL_KNOWN_RUNTIMES.map((rt) => {
    const enabled = selectedRuntimes.includes(rt);
    return `    - id: "${rt}"\n      enabled: ${enabled}\n      adapter_spec: "${fwPath(`adapters/runtimes/${rt}.yaml`)}"`;
  }).join("\n");

  const stackRuntimesYaml =
    manifest.runtimes === "all" || !manifest.runtimes
      ? `"all"`
      : `[${selectedRuntimes.map((r) => `"${r}"`).join(", ")}]`;

  fs.writeFileSync(
    path.join(targetDir, ".sdd/config.yaml"),
    `# SDD Forge Project Configuration (generated by \`bun run onboard\`)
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
  role_drivers:
    answerer: "${reviewerDriver}"
    stage_reviewer: "${reviewerDriver}"
    reviewer_standards: "${reviewerDriver}"
    reviewer_spec: "${reviewerDriver}"
    verifier: "${reviewerDriver}"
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
    base_branch: "main"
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

model_policy:
  default_tier: "balanced"
  roles:
    explainer:
      tier: "balanced"
      effort: "medium"
    interviewer:
      tier: "reasoning"
      effort: "high"
    spec_author:
      tier: "reasoning"
      effort: "high"
    planner:
      tier: "reasoning"
      effort: "high"
    implementer:
      tier: "balanced"
      effort: "medium"
    reviewer_standards:
      tier: "reasoning"
      effort: "high"
    reviewer_spec:
      tier: "reasoning"
      effort: "high"
    adversarial_critic:
      tier: "panel"
      effort: "xhigh"
`,
    "utf8",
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

  fs.writeFileSync(
    path.join(targetDir, ".sdd/skills.yaml"),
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
    "utf8",
  );

  // 3. Write .sdd/tools.yaml (if not already present or --force)
  const toolsPath = path.join(targetDir, ".sdd/tools.yaml");
  if (!fs.existsSync(toolsPath) || manifest.force) {
    const cliPath = fwPath("src/cli.ts");
    fs.writeFileSync(
      toolsPath,
      `version: "0.1.0"
capabilities:
  test_runner:
    kind: "cli"
    description: "Run project automated test suite (customize to pytest, bun test, go test, etc.)"
    stages: ["implementation", "validation", "runtime_verify"]
    command: "bun test"
    read_only: false
    required: true
  secret_scanner:
    kind: "cli"
    description: "Verify zero staged secrets before commits and Gate 5"
    stages: ["validation", "runtime_verify"]
    command: "bun ${cliPath} secrets --staged --root ."
    read_only: true
    required: true
  typed_reconciler:
    kind: "cli"
    description: "Validate .sdd/*.yaml JSON Schemas and reconcile live SQLite tables against ODCS contracts"
    stages: ["validation", "runtime_verify"]
    command: "bun ${cliPath} reconcile --root ."
    read_only: true
    required: false
`,
      "utf8",
    );
  }

  // 4. Write .sdd/constitution.md & .sdd/glossary.md (preserve if already customized unless --force)
  const constPath = path.join(targetDir, ".sdd/constitution.md");
  if (!fs.existsSync(constPath) || manifest.force) {
    fs.writeFileSync(
      constPath,
      `# ${title} — Engineering Constitution

1. **Zero Hardcoded Secrets & Zero Raw PII Leakage**: Never commit credentials, tokens, or raw PII (email, phone, SSN) in source code, test fixtures, logs, or non-restricted outputs.
2. **Idempotent, Deterministic Execution**: Re-running any window/job must produce identical outputs with zero duplicates. Inject logical run dates instead of wall-clock coupling.
3. **Contract-Driven Quality**: Keep specs, tests, and data contracts (\`odps.yaml\` / \`contracts/odcs/\`) synchronized with live behavior.
4. **Evidence Over Confidence**: Every stage completion and review verdict must cite exact commands run and observed output.
${hasAiPack ? `5. **AI Safety & Reproducibility**: Scrub raw PII before external LLM APIs, pin explicit model/embedding versions, enforce token/timeout/loop caps, and verify offline golden evals before promotion.\n` : ""}`,
      "utf8",
    );
  }

  const glossaryPath = path.join(targetDir, ".sdd/glossary.md");
  if (!fs.existsSync(glossaryPath) || manifest.force) {
    fs.writeFileSync(
      glossaryPath,
      `# ${title} — Domain Glossary

| Term | Definition |
|---|---|
| **Logical Run Partition** | Deterministic date/partition key injected into pipeline execution for reproducible backfills. |
| **Public Testing Seam** | Stable module/function boundary verified via red-green TDD tests without mocking internal helpers. |
`,
      "utf8",
    );
  }

  // 5. Write .sdd/context.yaml
  fs.writeFileSync(
    path.join(targetDir, ".sdd/context.yaml"),
    `schema_version: "0.1.0"
initiative:
  id: "${projectId}"
  title: "${title}"
  change_tier: "initial"
  active_module: "${projectId}"
  capability_map_path: null

stage:
  current: "discovery"
  status: "in_progress"
  updated_at: "${now}"

artifacts:
  scan_results: []
  spec_path: ".sdd/specs/${projectId}/spec.md"
  design_path: ".sdd/specs/${projectId}/design.md"
  tasks_path: ".sdd/specs/${projectId}/tasks.md"
  audit_trail_path: ".sdd/audit/${projectId}.tsv"

discovery:
  entities: []
  seams: []
  risks: []
  open_questions: []

decisions: []
spec_versions: []

gates:
  gate_0_capability_map:
    mode: "human"
    status: "skipped"
    escalated_by: null
    approvers: []
  gate_1_discovery:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_2_requirements:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_3_spec:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_4_plan:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_5_review:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []
  gate_6_promote:
    mode: "human"
    status: "pending"
    escalated_by: null
    approvers: []

checks:
  explainer:
    status: "not_run"
    ran_at: null
    failures: []
  interviewer:
    status: "not_run"
    ran_at: null
    failures: []
  spec:
    status: "not_run"
    ran_at: null
    failures: []
  planner:
    status: "not_run"
    ran_at: null
    failures: []
  code:
    status: "not_run"
    ran_at: null
    failures: []
  review:
    status: "not_run"
    ran_at: null
    failures: []

tasks: []
issues: []
`,
    "utf8",
  );

  // 6. Write starter spec/design/tasks placeholders
  for (const [file, heading] of [
    ["spec.md", `# Specification — ${title}\n\n*(Populated during Stage 2 \`/sdd-spec\` from confirmed decisions in \`.sdd/context.yaml\` and requirements in \`inputs/\`.)*\n`],
    ["design.md", `# Architecture & Design — ${title}\n\n*(Populated during Stage 2 \`/sdd-spec\`.)*\n`],
    ["tasks.md", `# Implementation Tasks — ${title}\n\n*(Populated during Stage 3 \`/sdd-planner\`.)*\n`],
  ] as const) {
    const p = path.join(targetDir, `.sdd/specs/${projectId}/${file}`);
    if (!fs.existsSync(p) || manifest.force) {
      fs.writeFileSync(p, heading, "utf8");
    }
  }

  // 7. Populate inputs/requirements.md (from --requirements / requirements_file OR rich template)
  // If requirements_file is already inside targetDir/inputs/, preserve it in place without duplicating it.
  let reqRel = "inputs/requirements.md";
  if (manifest.requirements_file) {
    const srcReq = path.isAbsolute(manifest.requirements_file)
      ? manifest.requirements_file
      : path.resolve(wsRoot, manifest.requirements_file);
    if (!fs.existsSync(srcReq)) {
      throw new Error(`Requirements file not found: ${srcReq}`);
    }
    const inputsDir = path.join(targetDir, "inputs");
    const relFromInputs = path.relative(inputsDir, srcReq);
    if (!relFromInputs.startsWith("..") && !path.isAbsolute(relFromInputs)) {
      reqRel = path.join("inputs", relFromInputs).replaceAll(path.sep, "/");
    } else {
      fs.copyFileSync(srcReq, path.join(targetDir, reqRel));
    }
  } else {
    const reqFull = path.join(targetDir, reqRel);
    if (!fs.existsSync(reqFull) || manifest.force) {
      fs.writeFileSync(
        reqFull,
        buildRequirementsTemplate({
          projectId,
          title,
          domain,
          packs,
          goal: manifest.goal ?? "Describe the business problem, data sources, serving outputs, and SLAs here.",
        }),
        "utf8",
      );
    }
  }

  // 7b. Write inputs/README.md documenting canonical inputs/ taxonomy & single-source-of-truth rules
  const inputsReadmePath = path.join(targetDir, "inputs/README.md");
  if (!fs.existsSync(inputsReadmePath) || manifest.force) {
    fs.writeFileSync(
      inputsReadmePath,
      `# Project Inputs (\`inputs/\`)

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
`,
      "utf8",
    );
  }

  // 8. Write .sdd/skills/README.md (drop-in guide for product-scoped skills)
  fs.writeFileSync(
    path.join(targetDir, ".sdd/skills/README.md"),
    `# Product-Scoped Skills (\`.sdd/skills/\`)

Drop any custom skill directory (\`<skill-name>/SKILL.md\`) or multi-skill pack here, then run \`bun run compile\`.
Skills placed here are compiled **only** into this project's agent runtimes (\`.claude/skills/\`, \`.agents/skills/\`, \`.agent/skills/\`) with zero leakage to other projects.

Or manage product skills via CLI:
- \`bun run skills list\`
- \`bun run skills scout [--apply]\`
- \`bun run skills add <local-path | owner/repo/path>\`
- \`bun run skills check\`
`,
    "utf8",
  );

  // 9. Optional ODPS 4.0 & ODCS v3.1 contracts when open-data-product pack is active
  let odpsRel: string | undefined;
  let odcsOutRel: string | undefined;
  if (hasOdpsPack) {
    odpsRel = "odps.yaml";
    odcsOutRel = odcsRel;
    const odpsFull = path.join(targetDir, odpsRel);
    const odcsFull = path.join(targetDir, odcsOutRel);
    if (!fs.existsSync(odpsFull) || manifest.force) {
      const safeDesc = (manifest.goal ?? `Managed Data Product for ${title}`).replaceAll('"', '\\"');
      fs.writeFileSync(
        odpsFull,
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
        "utf8",
      );
    }
    if (!fs.existsSync(odcsFull) || manifest.force) {
      fs.writeFileSync(
        odcsFull,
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
        "utf8",
      );
    }
  }

  // 10. Create minimal package.json ONLY if targetDir doesn't already have one (safe for existing repos!)
  const pkgPath = path.join(targetDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    const cliRef = fwPath("src/cli.ts");
    fs.writeFileSync(
      pkgPath,
      JSON.stringify(
        {
          name: projectId,
          version: "0.1.0",
          private: true,
          type: "module",
          scripts: {
            compile: `bun ${cliRef} compile --root .`,
            reconcile: `bun ${cliRef} reconcile --root .`,
            check: `bun ${cliRef} check --root .`,
            report: `bun ${cliRef} report --dag --root .`,
            test: "bun test",
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }

  // 11. Check prerequisites and write personalized ONBOARDING.md
  const prereqs = checkOnboardingPrereqs(packs);
  const onboardingRel = "ONBOARDING.md";
  fs.writeFileSync(
    path.join(targetDir, onboardingRel),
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
    "utf8",
  );

  // 12. Compile projections & validate all generated .sdd/*.yaml against JSON Schemas
  const compiled = compileProject({ rootDir: targetDir });
  const schemaValidation = validateProjectSchemas(targetDir, { schemasDir: path.join(fwRoot, "schemas") });

  // 13. Optionally install Git pre-commit secret-scanning hook
  let secretHookInstalled = false;
  if (manifest.install_secret_hook && fs.existsSync(path.join(targetDir, ".git"))) {
    installGitPreCommitHook(targetDir);
    secretHookInstalled = true;
  }

  // 14. Optionally update active project in .sdd/workspace.yaml (only for monorepo products)
  let activeProjectUpdated = false;
  if (mode === "monorepo" && manifest.set_active_project) {
    setActiveProject(fwRoot, relativeTarget);
    activeProjectUpdated = true;
  }

  return {
    ok: compiled.ok && schemaValidation.ok,
    mode,
    projectId,
    title,
    targetDir,
    relativeTarget,
    packs,
    requirementsPath: path.join(relativeTarget, reqRel).replaceAll(path.sep, "/"),
    onboardingGuidePath: path.join(relativeTarget, onboardingRel).replaceAll(path.sep, "/"),
    odpsPath: odpsRel ? path.join(relativeTarget, odpsRel).replaceAll(path.sep, "/") : undefined,
    odcsPath: odcsOutRel ? path.join(relativeTarget, odcsOutRel).replaceAll(path.sep, "/") : undefined,
    compiled,
    schemaValidation,
    prereqs,
    secretHookInstalled,
    activeProjectUpdated,
  };
}
