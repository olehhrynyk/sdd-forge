#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { pricesWithoutSource } from "../src/spend/steps.ts";
import { validateOdpsFile } from "../skills/packs/open-data-product/scripts/validate-odps.ts";
import { validateDsnTargetHost, validateQaTargetUrl, validateReadOnlySql } from "../src/black-box-qa.ts";
import { buildAllEmittedFiles } from "../src/compiler.ts";
import { parseStrictBooleanFlag } from "../src/qa-cli.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  buildApprovalPackage,
  classifyFailureLayer,
  computeTaskSpecSliceSha,
  invalidateChangedTaskDependencies,
  makeActionId,
} from "../src/factory/reliability.ts";
import { runCodeGardenSweep } from "../src/factory/garden.ts";
import { persistContext } from "../src/factory/state-machine.ts";
import type { WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import { LocalGitVcsAdapter } from "../src/factory/vcs/index.ts";
import { buildGoalBoard, renderGoalBoard } from "../src/goal/board.ts";
import { initGoalScaffold } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import { loadProject, parseSkillFile, readYamlFile, resolveEffectiveGates } from "../src/loader.ts";
import { scanContentForSecrets } from "../src/secret-scanner.ts";
import { checkSqlAndDataModel } from "../src/sql-check.ts";
import type { DomainPackManifest, LoadedSkill } from "../src/types.ts";
import { createTempStarterRepo } from "../tests/helpers/fixture.ts";

const ROOT = path.resolve(import.meta.dir, "..");

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "before", "by", "for", "from", "in",
  "into", "is", "it", "of", "on", "or", "the", "to", "with", "using", "new", "run",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

function loadAllSkillsIncludingDisabledPacks(): LoadedSkill[] {
  const skills: LoadedSkill[] = [];
  const coreDir = path.join(ROOT, "skills/core");
  for (const entry of fs.readdirSync(coreDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      skills.push(parseSkillFile(path.join(coreDir, entry.name, "SKILL.md"), ROOT, "core"));
    }
  }
  const packsDir = path.join(ROOT, "skills/packs");
  for (const packEntry of fs.readdirSync(packsDir, { withFileTypes: true })) {
    if (!packEntry.isDirectory()) continue;
    const packSkillsDir = path.join(packsDir, packEntry.name, "skills");
    if (!fs.existsSync(packSkillsDir)) continue;
    for (const entry of fs.readdirSync(packSkillsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        skills.push(parseSkillFile(path.join(packSkillsDir, entry.name, "SKILL.md"), ROOT, packEntry.name));
      }
    }
  }
  return skills;
}

function loadAllPacks(): Map<string, DomainPackManifest> {
  const map = new Map<string, DomainPackManifest>();
  const packsDir = path.join(ROOT, "skills/packs");
  for (const entry of fs.readdirSync(packsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(packsDir, entry.name, "pack.yaml");
    if (fs.existsSync(manifestPath)) {
      const parsed = readYamlFile<Omit<DomainPackManifest, "packDir">>(manifestPath);
      map.set(parsed.id, { ...parsed, packDir: `skills/packs/${entry.name}` });
    }
  }
  return map;
}

function routePromptToSkill(prompt: string, skills: LoadedSkill[]): { skill: string; score: number } {
  const promptTokens = new Set(tokenize(prompt));
  let best = { skill: "", score: -1 };

  for (const s of skills) {
    const descTokens = new Set(tokenize(`${s.name.replaceAll("-", " ")} ${s.description}`));
    let overlap = 0;
    for (const t of promptTokens) {
      if (descTokens.has(t)) overlap += 1;
    }
    // Slight bonus for exact skill-name suffix match (e.g., reconcile, planner, status)
    const slugWord = s.name.replace(/^sdd-/, "");
    if (prompt.toLowerCase().includes(slugWord)) overlap += 1.5;

    const score = overlap / Math.sqrt(descTokens.size || 1);
    if (score > best.score) {
      best = { skill: s.name, score };
    }
  }
  return best;
}

function detectPack(repoFiles: string[], packs: Map<string, DomainPackManifest>): string | null {
  let bestPack: string | null = null;
  let bestHits = 0;
  for (const [id, pack] of packs) {
    const markers = pack.applies_to?.file_markers ?? [];
    let hits = 0;
    for (const marker of markers) {
      if (marker.startsWith("*.")) {
        const ext = marker.slice(1);
        if (repoFiles.some((f) => f.endsWith(ext))) hits++;
      } else if (marker.endsWith("/")) {
        if (repoFiles.some((f) => f.startsWith(marker) || f.includes(`/${marker}`))) hits++;
      } else if (repoFiles.includes(marker)) {
        hits++;
      }
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestPack = id;
    }
  }
  return bestPack;
}

const startedAt = performance.now();
const emitJson = process.argv.includes("--json");
const outIdx = process.argv.indexOf("--out");
const jsonOutPath =
  outIdx !== -1 && process.argv[outIdx + 1]
    ? path.resolve(process.argv[outIdx + 1])
    : emitJson
      ? path.join(ROOT, "evals/last-report.json")
      : null;

const failures: string[] = [];
const tierStats: Record<string, { passed: number; failed: number }> = {};
let passed = 0;
let total = 0;

function assertEval(name: string, condition: boolean, detail: string) {
  total++;
  const tierKey = name.split("/")[0] || "Other";
  tierStats[tierKey] = tierStats[tierKey] ?? { passed: 0, failed: 0 };
  if (condition) {
    passed++;
    tierStats[tierKey].passed++;
  } else {
    tierStats[tierKey].failed++;
    failures.push(`[FAIL] ${name}: ${detail}`);
  }
}

// --- TIER 1: Trigger, Routing & Pack Detection ---
const allSkills = loadAllSkillsIncludingDisabledPacks();
const allPacks = loadAllPacks();
const routingCases = JSON.parse(
  fs.readFileSync(path.join(ROOT, "evals/cases/routing.cases.json"), "utf8"),
);

for (const tc of routingCases.skill_routing_cases) {
  const routed = routePromptToSkill(tc.prompt, allSkills);
  assertEval(
    `Tier1/${tc.id}`,
    routed.skill === tc.expected_skill,
    `expected '${tc.expected_skill}', got '${routed.skill}' (score=${routed.score.toFixed(2)})`,
  );
}

for (const pc of routingCases.pack_detection_cases) {
  const detected = detectPack(pc.repo_files, allPacks);
  assertEval(
    `Tier1/${pc.id}`,
    detected === pc.expected_pack,
    `expected pack '${pc.expected_pack}', got '${detected}'`,
  );
}

// --- TIER 2: Anti-Rationalization & Governance Guardrails ---
const govCases = JSON.parse(
  fs.readFileSync(path.join(ROOT, "evals/cases/governance-and-rationalization.cases.json"), "utf8"),
);
const skillsByName = new Map(allSkills.map((s) => [s.name, s]));

for (const skillName of govCases.required_guardrail_skills) {
  const skill = skillsByName.get(skillName);
  const hasGuardrail = Boolean(skill?.body.includes("## Common Rationalizations"));
  const hasExit = Boolean(skill?.body.includes("## Exit Criteria"));
  assertEval(
    `Tier2/guardrail-${skillName}`,
    hasGuardrail && hasExit,
    `missing Common Rationalizations (${hasGuardrail}) or Exit Criteria (${hasExit})`,
  );
}

const evalFixtureDir = createTempStarterRepo("sdd-eval-");
const baseProject = loadProject(evalFixtureDir);
for (const sc of govCases.governance_scenarios) {
  const cfg = structuredClone(baseProject.config);
  cfg.governance.profile = sc.profile;
  const ctx = structuredClone(baseProject.context);
  ctx.discovery = { entities: sc.entities, seams: [], risks: sc.risks, open_questions: [] };
  const pack = allPacks.get(sc.pack);
  const effective = resolveEffectiveGates(cfg, ctx, pack ? [pack] : []);

  for (const [gateId, expectedMode] of Object.entries(sc.expected_modes)) {
    const actualMode = effective[gateId]?.mode;
    assertEval(
      `Tier2/${sc.id}/${gateId}`,
      actualMode === expectedMode,
      `expected mode '${expectedMode}', got '${actualMode}'`,
    );
  }
  for (const [gateId, approvers] of Object.entries(sc.expected_approvers ?? {})) {
    const actual = effective[gateId]?.requiredApprovers ?? [];
    const ok = (approvers as string[]).every((a) => actual.includes(a));
    assertEval(
      `Tier2/${sc.id}/${gateId}-approvers`,
      ok,
      `expected approvers ${JSON.stringify(approvers)}, got ${JSON.stringify(actual)}`,
    );
  }
}

// --- TIER 3: Cross-Runtime Parity (Claude Code vs Codex vs Antigravity/agy) ---
const emitted = buildAllEmittedFiles(baseProject);
const claudeSkills = emitted
  .filter((f) => f.relativePath.startsWith(".claude/skills/") && f.relativePath.endsWith("/SKILL.md"))
  .map((f) => f.relativePath.split("/")[2])
  .sort();
const codexSkills = emitted
  .filter((f) => f.relativePath.startsWith(".agents/skills/") && f.relativePath.endsWith("/SKILL.md"))
  .map((f) => f.relativePath.split("/")[2])
  .sort();
const agySkills = emitted
  .filter((f) => f.relativePath.startsWith(".agent/skills/") && f.relativePath.endsWith("/SKILL.md"))
  .map((f) => f.relativePath.split("/")[2])
  .sort();

assertEval(
  "Tier3/skill-catalog-parity",
  JSON.stringify(claudeSkills) === JSON.stringify(codexSkills) &&
    JSON.stringify(claudeSkills) === JSON.stringify(agySkills) &&
    claudeSkills.length >= 12,
  `Claude (${claudeSkills.length}) vs Codex (${codexSkills.length}) vs Antigravity (${agySkills.length}) mismatch`,
);

const claudeMd = emitted.find((f) => f.relativePath === "CLAUDE.md")?.content ?? "";
const agentsMd = emitted.find((f) => f.relativePath === "AGENTS.md")?.content ?? "";
const geminiMd = emitted.find((f) => f.relativePath === "GEMINI.md")?.content ?? "";
const roles = Object.keys(baseProject.config.model_policy?.roles ?? {});

for (const role of roles) {
  assertEval(
    `Tier3/role-parity-${role}`,
    claudeMd.includes(`\`${role}\``) && agentsMd.includes(`\`${role}\``) && geminiMd.includes(`\`${role}\``),
    `role '${role}' missing from CLAUDE.md, AGENTS.md, or GEMINI.md`,
  );
}

// --- TIER 4: Upstream Composition & Mechanical Anti-Slop Pressure Evals ---
const pressureCases = JSON.parse(
  fs.readFileSync(path.join(ROOT, "evals/cases/pressure-tests.cases.json"), "utf8"),
);
for (const upSkill of pressureCases.required_upstream_skills) {
  assertEval(
    `Tier4/upstream-compiled-${upSkill}`,
    claudeSkills.includes(upSkill) && codexSkills.includes(upSkill) && agySkills.includes(upSkill),
    `upstream skill '${upSkill}' missing from compiled Claude Code, Codex, or Antigravity catalog`,
  );
}

const emittedPaths = new Set(emitted.map((f) => f.relativePath));
assertEval(
  "Tier4/worker-preamble-parity",
  emittedPaths.has(".claude/worker.md") && emittedPaths.has(".agents/worker.md") && emittedPaths.has(".agent/worker.md"),
  "worker.md anti-slop subagent contract missing from Claude Code, Codex, or Antigravity outputs",
);
assertEval(
  "Tier4/blocking-pre-tool-use-hooks",
  emittedPaths.has(".claude/hooks/sdd-pre-tool-use.sh") &&
    emittedPaths.has(".claude/settings.json") &&
    emittedPaths.has(".codex/hooks/sdd-pre-tool-use.sh") &&
    emittedPaths.has(".codex/hooks.json") &&
    emittedPaths.has(".agent/hooks/sdd-pre-tool-use.sh") &&
    emittedPaths.has(".agent/hooks.json"),
  "blocking PreToolUse guard hook missing from compiled runtime outputs",
);
assertEval(
  "Tier4/upstream-etag-cache-hooks",
  emittedPaths.has(".claude/hooks/sdd-cache-pre.sh") && emittedPaths.has(".claude/hooks/sdd-cache-post.sh"),
  "upstream addyosmani ETag doc-cache hooks missing from Claude Code compiled outputs",
);

// --- TIER 5: Workflow Resilience Evals (Normal, Missing Evidence, Contradiction/Caveat, Tool Failure, Crash/Restart) ---
{
  // 5.1 Normal case -> accepted artifact + stamped spec_slice_sha
  const t5NormalDir = createTempStarterRepo("sdd-eval-t5-norm-");
  try {
    const p = loadProject(t5NormalDir);
    p.config.factory = { ...(p.config.factory ?? {}), driver: "mock", worktree_isolation: false, vcs: { provider: "disabled" } };
    fs.writeFileSync(path.join(t5NormalDir, ".sdd/config.yaml"), Bun.YAML.stringify(p.config, null, 2), "utf8");
    const res = await runFactory({
      rootDir: t5NormalDir,
      driverId: "mock",
      autonomous: true,
      enforceStageGatekeepers: false,
      verifyOutputFilesOnDisk: false,
    });
    const after = loadProject(t5NormalDir);
    const stamped = after.context.tasks.every((t) => t.status === "done" && Boolean(t.spec_slice_sha));
    assertEval(
      "Tier5/normal-accepted-artifact",
      res.status === "DONE" && stamped,
      `expected DONE with spec_slice_sha on all tasks, got status=${res.status}, stamped=${stamped}`,
    );

    // 5.5b Selective per-REQ invalidation: edit only REQ-01 -> only tasks referencing REQ-01 (and dependents) reset
    const specFile = path.join(t5NormalDir, after.context.artifacts?.spec_path ?? "");
    const beforeSpec = fs.readFileSync(specFile, "utf8");
    fs.writeFileSync(specFile, beforeSpec.replace("REQ-01:", "REQ-01: [UPDATED SLA]"), "utf8");
    const reloaded = loadProject(t5NormalDir);
    reloaded.context.tasks = [
      {
        id: "T-A",
        title: "Uses REQ-01",
        slice_type: "vertical_slice",
        seam: "seamA",
        status: "done",
        blocked_by: [],
        output_paths: ["src/a.ts"],
        spec_refs: ["REQ-01"],
        spec_slice_sha: "old-sha-req01",
      },
      {
        id: "T-B",
        title: "Independent REQ-02",
        slice_type: "vertical_slice",
        seam: "seamB",
        status: "done",
        blocked_by: [],
        output_paths: ["src/b.ts"],
        spec_refs: ["REQ-02"],
        spec_slice_sha: "",
      },
      {
        id: "T-C",
        title: "Depends on T-A",
        slice_type: "vertical_slice",
        seam: "seamC",
        status: "done",
        blocked_by: ["T-A"],
        output_paths: ["src/c.ts"],
        spec_refs: ["REQ-02"],
        spec_slice_sha: "",
      },
    ];
    reloaded.context.tasks[1].spec_slice_sha = computeTaskSpecSliceSha(reloaded, reloaded.context.tasks[1]);
    reloaded.context.tasks[2].spec_slice_sha = computeTaskSpecSliceSha(reloaded, reloaded.context.tasks[2]);
    const inv = invalidateChangedTaskDependencies(reloaded);
    assertEval(
      "Tier5/selective-req-dependency-invalidation",
      inv.includes("T-A") && inv.includes("T-C") && !inv.includes("T-B") && reloaded.context.tasks[1].status === "done",
      `expected T-A & T-C invalidated while T-B preserved, got inv=${JSON.stringify(inv)}`,
    );
  } finally {
    fs.rmSync(t5NormalDir, { recursive: true, force: true });
  }

  // 5.2 Missing evidence -> honest escalation (PAUSED_FOR_ANSWERS, never fabricates decisions)
  const t5MissingDir = createTempStarterRepo("sdd-eval-t5-miss-");
  try {
    const p = loadProject(t5MissingDir);
    p.config.factory = { ...(p.config.factory ?? {}), driver: "mock", worktree_isolation: false, vcs: { provider: "disabled" } };
    fs.writeFileSync(path.join(t5MissingDir, ".sdd/config.yaml"), Bun.YAML.stringify(p.config, null, 2), "utf8");
    p.context.stage.current = "requirements";
    p.context.stage.status = "in_progress";
    p.context.discovery = {
      ...(p.context.discovery ?? {}),
      open_questions: [{ id: "Q-99", topic: "retention", question: "What retention window applies?", status: "open" }],
    };
    persistContext(t5MissingDir, p.context);
    const res = await runFactory({
      rootDir: t5MissingDir,
      driverId: "mock",
      qaMode: "human",
      enforceStageGatekeepers: false,
    });
    assertEval(
      "Tier5/missing-evidence-honest-escalation",
      res.status === "PAUSED_FOR_ANSWERS" && (res.openQuestions?.length ?? 0) === 1,
      `expected PAUSED_FOR_ANSWERS with 1 question, got status=${res.status}`,
    );
  } finally {
    fs.rmSync(t5MissingDir, { recursive: true, force: true });
  }

  // 5.3 Contradiction / open caveat -> visible caveat in Human Approval Evidence Package
  const pkg = buildApprovalPackage(evalFixtureDir, baseProject, {
    gateId: "gate_3_spec",
    stage: "specification",
    escalatedBy: ["data-engineering (pii_candidates > 0)"],
    requiredApprovers: ["tech_lead", "data_steward"],
  });
  assertEval(
    "Tier5/contradiction-visible-caveat-package",
    fs.existsSync(path.join(evalFixtureDir, pkg.relativePath)) &&
      pkg.markdown.includes(pkg.artifactSha) &&
      pkg.caveats.some((c) => c.includes("pii_candidates > 0")),
    `approval package missing artifact_sha or visible caveat`,
  );

  // 5.4 Tool/environment failure -> ENVIRONMENT_FAILURE without burning code-fix cycles
  const t5EnvDir = createTempStarterRepo("sdd-eval-t5-env-");
  try {
    const p = loadProject(t5EnvDir);
    p.config.factory = { ...(p.config.factory ?? {}), driver: "mock", worktree_isolation: false, vcs: { provider: "disabled" } };
    fs.writeFileSync(path.join(t5EnvDir, ".sdd/config.yaml"), Bun.YAML.stringify(p.config, null, 2), "utf8");
    p.context.stage.current = "discovery";
    p.context.stage.status = "in_progress";
    p.context.checks.explainer = { status: "not_run", ran_at: null, failures: [] };
    persistContext(t5EnvDir, p.context);
    const failingDriver: WorkerDriver = {
      id: "claude-cli",
      async dispatch(): Promise<WorkerResult> {
        return { ok: false, summary: "401 unauthorized", error: "HTTP 401 unauthorized", failureKind: "environment", durationMs: 2 };
      },
    };
    const res = await runFactory({
      rootDir: t5EnvDir,
      driver: failingDriver,
      driverId: "claude-cli",
      enforceStageGatekeepers: false,
    });
    assertEval(
      "Tier5/tool-failure-non-defect-isolation",
      res.status === "ENVIRONMENT_FAILURE" && res.fixCyclesUsed === 0,
      `expected ENVIRONMENT_FAILURE with 0 fixCycles, got status=${res.status}, fixCycles=${res.fixCyclesUsed}`,
    );
  } finally {
    fs.rmSync(t5EnvDir, { recursive: true, force: true });
  }

  // 5.5 Crash/Restart -> idempotent VCS actionId prevents duplicate PR comments & approvals + Layer attribution
  const t5RestartDir = createTempStarterRepo("sdd-eval-t5-vcs-");
  try {
    const vcs = new LocalGitVcsAdapter({ auto_init_git: true, base_branch: "main" });
    let pr = vcs.ensureChangePr({ rootDir: t5RestartDir, initiativeId: "eval-restart", title: "Restart Safety" });
    const commentKey = makeActionId(["eval", "comment", "stage-5", 1]);
    pr = vcs.postComment({
      rootDir: t5RestartDir,
      pr,
      actionId: commentKey,
      comment: { author: "reviewer", role: "stage_reviewer", stage: "validation", verdict: "PASS", body: "Clean" },
    });
    const afterFirstCount = pr.comments.length;
    pr = vcs.postComment({
      rootDir: t5RestartDir,
      pr,
      actionId: commentKey,
      comment: { author: "reviewer", role: "stage_reviewer", stage: "validation", verdict: "PASS", body: "Clean" },
    });
    const layerCheck =
      classifyFailureLayer("issue:standards", "raw PII email in fixture").layer === "Harness" &&
      classifyFailureLayer("STALLED", "circuit breaker max_fix_cycles").layer === "Loop" &&
      classifyFailureLayer("issue:spec", "stale artifact drifted").layer === "Graph";
    assertEval(
      "Tier5/restart-zero-duplicate-vcs-and-layer-attribution",
      pr.comments.length === afterFirstCount && layerCheck,
      `expected duplicate comment suppressed (${afterFirstCount} vs ${pr.comments.length}) and accurate Harness/Loop/Graph attribution`,
    );
  } finally {
    fs.rmSync(t5RestartDir, { recursive: true, force: true });
  }

  // 5.6 False-Rejection vs. False-Acceptance Guardrail Matrix (Precision & Recall)
  const cleanSql = `
    CREATE TABLE IF NOT EXISTS mart_orders (order_id TEXT PRIMARY KEY, order_date_utc TEXT, net_revenue_cents INTEGER);
    INSERT INTO mart_orders (order_id, order_date_utc, net_revenue_cents)
    SELECT o.order_id, o.order_date_utc, CASE WHEN o.gross_cents < 0 THEN 0 ELSE o.gross_cents END
    FROM raw_orders o WHERE o.order_date_utc = :run_date_utc
    ON CONFLICT(order_id) DO UPDATE SET net_revenue_cents = excluded.net_revenue_cents;
  `;
  const cleanSqlRes = checkSqlAndDataModel("sql/mart.sql", cleanSql, { piiCandidates: ["customer_email"] });
  assertEval(
    "Tier5/false-rejection-clean-sql-accepted",
    cleanSqlRes.findings.filter((f) => f.severity === "error").length === 0,
    `clean idempotent SQL was falsely rejected: ${JSON.stringify(cleanSqlRes.findings)}`,
  );

  const badSql = `DROP TABLE mart_orders; INSERT INTO mart_orders SELECT *, customer_email FROM raw_orders WHERE order_date_utc = CURRENT_DATE;`;
  const badSqlRes = checkSqlAndDataModel("sql/bad.sql", badSql, { piiCandidates: ["customer_email"] });
  assertEval(
    "Tier5/false-acceptance-bad-sql-rejected",
    badSqlRes.findings.filter((f) => f.severity === "error").length >= 2,
    `bad SQL with DROP/SELECT */raw PII was falsely accepted`,
  );

  const cleanEnvExample = `ANTHROPIC_API_KEY=your-key-here\nCUSTOMER_EMAIL_SALT=replace-in-ci\n`;
  assertEval(
    "Tier5/false-rejection-env-example-accepted",
    scanContentForSecrets(".env.example", cleanEnvExample).length === 0,
    `.env.example placeholders were falsely flagged as secrets`,
  );

  const leakedSecret = `const apiKey = "${"sk-" + "1234567890abcdefghijklmnop"}";`;
  assertEval(
    "Tier5/false-acceptance-secret-rejected",
    scanContentForSecrets("src/config.ts", leakedSecret).length > 0,
    `hardcoded API key was falsely accepted by secret scanner`,
  );

  const validOdpsCheck = validateOdpsFile(path.join(evalFixtureDir, "odps.yaml"));
  assertEval(
    "Tier5/false-rejection-clean-odps-accepted",
    validOdpsCheck.ok,
    `valid ODPS + ODCS template was falsely rejected: ${validOdpsCheck.errors.join("; ")}`,
  );

  const brokenOdpsDir = createTempStarterRepo("sdd-eval-t5-odps-");
  try {
    const brokenPath = path.join(brokenOdpsDir, "odps.yaml");
    const rawOdps = fs
      .readFileSync(brokenPath, "utf8")
      .replace("value: internal #", "value: public #")
      .replace(/ {2}- property: licenseUrl\n.*\n/, "");
    fs.writeFileSync(brokenPath, rawOdps, "utf8");
    const brokenCheck = validateOdpsFile(brokenPath);
    assertEval(
      "Tier5/false-acceptance-broken-odps-rejected",
      !brokenCheck.ok,
      `public ODPS product without licenseUrl was falsely accepted`,
    );
  } finally {
    fs.rmSync(brokenOdpsDir, { recursive: true, force: true });
  }

  // 5.6b Standalone agent-cost skill, and prices that no command printed
  {
    const dir = path.join(ROOT, "skills/standalone/agent-cost");
    const missing = ["SKILL.md", "README.md", "LICENSE", "evals/evals.json", "scripts/cost.js"].filter((f) => !fs.existsSync(path.join(dir, f)));
    const text = missing.includes("SKILL.md") ? "" : fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    assertEval(
      "Tier5/agent-cost-skill-structure",
      missing.length === 0 && text.includes("name: agent-cost") && !/\bbun run |src\/cli\.ts|\.sdd\//.test(text),
      `missing=[${missing.join(",")}], or it refers to SDD Forge`,
    );
    const { output, cases } = JSON.parse(fs.readFileSync(path.join(ROOT, "evals/cases/quoted-prices.cases.json"), "utf8")) as { output: string; cases: Array<{ id: string; answer: string; made_up: string[] }> };
    for (const c of cases) {
      const found = pricesWithoutSource(c.answer, output);
      assertEval(`Tier5/quoted-prices-${c.id}`, JSON.stringify(found) === JSON.stringify(c.made_up), `expected ${JSON.stringify(c.made_up)}, got ${JSON.stringify(found)}`);
    }
  }

  // 5.6c Standalone data-reconcile skill: complete, without SDD Forge, and the same names of files everywhere
  {
    const dir = path.join(ROOT, "skills/standalone/data-reconcile");
    const required = ["SKILL.md", "README.md", "LICENSE", "evals/evals.json", "templates/reconcile.yaml", "schemas/reconcile.schema.json", "schemas/reconcile-runs.schema.json", "scripts/reconcile.js"];
    const missing = required.filter((f) => !fs.existsSync(path.join(dir, f)));
    const read = (f: string) => (missing.includes(f) ? "" : fs.readFileSync(path.join(dir, f), "utf8"));
    const skill = read("SKILL.md");
    assertEval(
      "Tier5/data-reconcile-skill-structure",
      missing.length === 0 && /^name: data-reconcile$/m.test(skill) && /^description: \S/m.test(skill) && skill.includes("## Exit Criteria") && skill.includes("## Common Rationalizations") && skill.split("\n").length <= 250,
      `missing=[${missing.join(",")}], or SKILL.md lacks a part or is too long`,
    );
    const brokenLinks = ["SKILL.md", "README.md"].flatMap((f) => [...read(f).matchAll(/\[[^\]]+\]\(([^)#]+)\)/g)].map((m) => m[1]).filter((href) => !href.startsWith("http") && !fs.existsSync(path.join(dir, href))));
    assertEval("Tier5/data-reconcile-links", brokenLinks.length === 0, `brokenLinks=[${brokenLinks.join(",")}]`);
    // Below its first comment lines, which say how the script is built
    const script = read("scripts/reconcile.js").replace(/^(?:#!.*\n|\/\/.*\n)+/, "");
    const coupled = [["SKILL.md", skill], ["templates/reconcile.yaml", read("templates/reconcile.yaml")], ["evals/evals.json", read("evals/evals.json")], ["scripts/reconcile.js", script]].filter(([, text]) => /\bbun run |src\/cli\.ts|\.sdd\/|\bsdd /i.test(text)).map(([f]) => f);
    assertEval("Tier5/data-reconcile-no-sdd-coupling", coupled.length === 0, `refers to SDD Forge: ${coupled.join(", ")}`);
    const privacy = [".reconcile/details.json", ".reconcile/*.csv", "reports/data-validation/", "--allow-values", ".reconcile/report.md", ".reconcile/report.json"].filter((text) => !skill.includes(text));
    assertEval("Tier5/data-reconcile-privacy-rules", privacy.length === 0 && !/summary\.json/.test(`${skill}${read("README.md")}`), `SKILL.md does not mention: ${privacy.join(", ")}`);
    let portable = false;
    try {
      const parsed = JSON.parse(read("evals/evals.json")) as { skill_name?: string; version?: string; evals?: Array<{ id?: string; prompt?: string; expected_output?: string; expectations?: string[] }> };
      portable = parsed.skill_name === "data-reconcile" && Boolean(parsed.version) && (parsed.evals?.length ?? 0) >= 4 && parsed.evals!.every((e) => Boolean(e.id && e.prompt && e.expected_output) && (e.expectations?.length ?? 0) >= 2);
    } catch {
      portable = false;
    }
    assertEval("Tier5/data-reconcile-portable-evals-json", portable, "skills/standalone/data-reconcile/evals/evals.json is missing or malformed");
  }

  // 5.6d Standalone agent-observe skill: complete, without SDD Forge, and the switch and the labels stay with the person
  {
    const dir = path.join(ROOT, "skills/standalone/agent-observe");
    const required = ["SKILL.md", "README.md", "LICENSE", "evals/evals.json", "scripts/observe.js"];
    const missing = required.filter((f) => !fs.existsSync(path.join(dir, f)));
    const read = (f: string) => (missing.includes(f) ? "" : fs.readFileSync(path.join(dir, f), "utf8"));
    const skill = read("SKILL.md");
    assertEval(
      "Tier5/agent-observe-skill-structure",
      missing.length === 0 && /^name: agent-observe$/m.test(skill) && /^description: \S/m.test(skill) && skill.includes("## Exit Criteria") && skill.includes("## Common Rationalizations") && !/\bbun run |src\/cli\.ts|\.sdd\/|\bsdd observe/.test(skill),
      `missing=[${missing.join(",")}], or SKILL.md lacks a part or refers to SDD Forge`,
    );
    const rules = ["Labels are for the person", "only when the person asks for it", "Do not copy its text"].filter((text) => !skill.includes(text));
    assertEval("Tier5/agent-observe-person-decides", rules.length === 0, `SKILL.md does not say: ${rules.join(", ")}`);
    let portable = false;
    try {
      const parsed = JSON.parse(read("evals/evals.json")) as { skill_name?: string; evals?: Array<{ id?: string; prompt?: string; expected_output?: string; expectations?: string[] }> };
      portable = parsed.skill_name === "agent-observe" && (parsed.evals?.length ?? 0) >= 4 && parsed.evals!.every((e) => Boolean(e.id && e.prompt && e.expected_output) && (e.expectations?.length ?? 0) >= 2);
    } catch {
      portable = false;
    }
    assertEval("Tier5/agent-observe-portable-evals-json", portable, "skills/standalone/agent-observe/evals/evals.json is missing or malformed");
  }

  // 5.6e The garden finds what nothing uses and what a rule of the project forbids, takes no word in a comment for code, and says which rule it skipped
  {
    const dir = createTempStarterRepo("sdd-eval-garden-");
    try {
      const write = (rel: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      };
      write("src/used.ts", "// Left out: any\nexport const used = 1;\nexport const byName = 2;\nexport const nobodyUsesThis = 3;\nconsole.log(used);\n");
      write("src/main.ts", 'import { used } from "./used.ts";\nconst load = { name: "byName" };\n');
      const rule = (id: string, match: string) => write(`.sdd/garden-rules/${id}.yaml`, `version: 1\nid: ${id}\nstatus: active\nseverity: low\nmessage: m\nfix: f\npaths: ["src/**"]\nmatch: ${match}\n`);
      rule("no-console", "{ regex: 'console\\.log\\(', in: code }");
      rule("with-ast", "{ ast_grep: { language: typescript, pattern: 'console.log($A)' } }");
      const { findings, skippedRules } = runCodeGardenSweep(dir, loadProject(dir));
      const found = findings.filter((f) => f.target.startsWith("src/")).map((f) => `${f.ruleId}:${f.target}:${f.symbols?.join("+") ?? f.line}`).sort();
      assertEval("Tier5/garden-dead-exports-and-rules", JSON.stringify(found) === JSON.stringify(["dead-export:src/used.ts:nobodyUsesThis", "no-console:src/used.ts:5"]) && skippedRules.map((s) => s.ruleId).join() === "with-ast", `found=${JSON.stringify(found)}, skipped=${JSON.stringify(skippedRules)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 5.6f The goal board: what is handed over is not merged, a missing recording is a risk, and no text of a project gets on it
  {
    const dir = createTempStarterRepo("sdd-eval-board-");
    const stateBefore = process.env.SDD_STATE_DIR;
    process.env.SDD_STATE_DIR = path.join(dir, "state");
    try {
      const secret = "text-of-an-agent";
      const projectId = loadProject(dir).config.project.id;
      const at = new Date().toISOString();
      const sha = "a".repeat(40);
      initGoalScaffold(dir, { id: "g", title: secret, goal: secret, outcomes: [{ id: "OUT-A", description: "d", verification_kind: "qa_browser" }] });
      const store = new GoalStore(dir, projectId, "g");
      store.upsertRun({
        goalId: "g", runId: "run-1", specSha: "s", verificationPlanSha: "v", planRevision: 1, baseBranch: "main", baseSha: sha, candidateSha: sha, candidateTreeSha: "tree", verifiedBaseSha: sha, initiativeId: "i", worktreeDir: null, branchName: null, status: "HANDED_OFF",
        repairsUsed: 0, baseRefreshesUsed: 0, spentUsd: 0, limitUsd: null, problemCode: null, problemDetail: secret, createdAt: at, updatedAt: at,
      });
      store.recordPlanApproval({ goalId: "g", runId: "run-1", gateId: "gate_plan", planRevision: 1, specSha: "s", verificationPlanSha: "v", executionPlanSha: "p", verificationPlanJson: JSON.stringify({ bindings: [{ outcome_id: "OUT-A", verification_kind: "qa_browser" }] }), actor: "lead" });
      store.close();
      const board = buildGoalBoard({ rootDir: dir, projectId });
      const [card] = board.cards;
      assertEval(
        "Tier5/goal-board-needs-you",
        board.cards.length === 1 && card.column === "needs_you" && card.badge.includes("ready to merge") && card.risks.some((risk) => risk.startsWith("no UI clip for 1 of 1")) && !`${JSON.stringify(board)}${renderGoalBoard(board)}`.includes(secret),
        JSON.stringify(board),
      );
    } finally {
      if (stateBefore === undefined) delete process.env.SDD_STATE_DIR;
      else process.env.SDD_STATE_DIR = stateBefore;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 5.7 Standalone black-box-qa Skill Integrity, Link Validity, Portable Evals & Guardrail Precision/Recall
  {
    const qaSkillDir = path.join(ROOT, "skills/standalone/black-box-qa");
    const qaSkillMdPath = path.join(qaSkillDir, "SKILL.md");
    const qaSkillText = fs.existsSync(qaSkillMdPath) ? fs.readFileSync(qaSkillMdPath, "utf8") : "";
    const requiredFiles = [
      "SKILL.md",
      "README.md",
      "LICENSE",
      "evals/evals.json",
      "templates/qa-target.yaml",
      "references/ui.md",
      "references/api.md",
      "references/data.md",
      "references/semantic.md",
      "references/ai.md",
      "references/bug-report.md",
      "scripts/qa.js",
      "scripts/qa-findings-mcp.js",
    ];
    const missingFiles = requiredFiles.filter((f) => !fs.existsSync(path.join(qaSkillDir, f)));
    const mdLinks = [...qaSkillText.matchAll(/\[[^\]]+\]\(([^)#]+)\)/g)].map((m) => m[1]);
    const brokenLinks = mdLinks.filter((href) => !href.startsWith("http") && !fs.existsSync(path.join(qaSkillDir, href)));
    const noSddCoupling = !/\bbun run qa\b/.test(qaSkillText) && !qaSkillText.includes(".sdd/");
    assertEval(
      "Tier5/black-box-qa-skill-structure-and-links",
      qaSkillText.includes("name: black-box-qa") && missingFiles.length === 0 && brokenLinks.length === 0 && noSddCoupling,
      `missing=[${missingFiles.join(",")}], brokenLinks=[${brokenLinks.join(",")}], noSddCoupling=${noSddCoupling}`,
    );

    let portableEvalsOk = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(qaSkillDir, "evals/evals.json"), "utf8")) as {
        skill_name?: string;
        evals?: Array<{ id?: string; prompt?: string; expected_output?: string; expectations?: string[] }>;
      };
      portableEvalsOk =
        parsed.skill_name === "black-box-qa" &&
        Array.isArray(parsed.evals) &&
        parsed.evals.length >= 4 &&
        parsed.evals.every(
          (e) =>
            Boolean(e.id && e.prompt && e.expected_output) &&
            Array.isArray(e.expectations) &&
            e.expectations.length >= 2,
        );
    } catch {
      portableEvalsOk = false;
    }
    assertEval(
      "Tier5/black-box-qa-portable-evals-json",
      portableEvalsOk,
      "skills/standalone/black-box-qa/evals/evals.json is missing or malformed",
    );

    const cleanChecksOk =
      validateQaTargetUrl("http://127.0.0.1:4000/health", { allowHosts: [], allowNonLocal: false }).ok &&
      validateReadOnlySql("WITH cte AS (SELECT 1 AS ok) SELECT * FROM cte").ok &&
      validateDsnTargetHost("postgres://ro@127.0.0.1:5432/app", { allowHosts: [], allowNonLocal: false }).ok &&
      parseStrictBooleanFlag("allow-mutations", "true").ok;
    const badChecksBlocked =
      !validateQaTargetUrl("https://api.example.com/v1", { allowHosts: ["api.example.com"], allowNonLocal: false }).ok &&
      !validateReadOnlySql("SELECT pg_terminate_backend(1)").ok &&
      !validateDsnTargetHost("postgres://ro@prod.rds.internal:5432/prod", { allowHosts: [], allowNonLocal: false }).ok &&
      parseStrictBooleanFlag("allow-mutations", "false").ok &&
      (parseStrictBooleanFlag("allow-mutations", "false") as { ok: true; value: boolean }).value === false;
    assertEval(
      "Tier5/black-box-qa-guardrail-precision-recall",
      cleanChecksOk && badChecksBlocked,
      `cleanChecksOk=${cleanChecksOk}, badChecksBlocked=${badChecksBlocked}`,
    );
  }
}

// Clean up temporary eval fixture workspace
fs.rmSync(evalFixtureDir, { recursive: true, force: true });

const durationMs = Math.round(performance.now() - startedAt);
const scorecard = {
  generated_at: new Date().toISOString(),
  passed,
  total,
  pass_rate_pct: total > 0 ? Math.round((passed / total) * 1000) / 10 : 100,
  duration_ms: durationMs,
  tiers: tierStats,
  failures,
};

if (jsonOutPath) {
  fs.mkdirSync(path.dirname(jsonOutPath), { recursive: true });
  fs.writeFileSync(jsonOutPath, `${JSON.stringify(scorecard, null, 2)}\n`, "utf8");
}

// Report
console.log(
  `SDD Evals: ${passed}/${total} passed (${durationMs}ms) across Tier 1 (Routing), Tier 2 (Guardrails & Governance), Tier 3 (Cross-Runtime Parity), Tier 4 (Upstream & Anti-Slop), Tier 5 (Workflow Resilience & Precision/Recall).`,
);
if (jsonOutPath) {
  console.log(`Scorecard written -> ${path.relative(ROOT, jsonOutPath)}`);
}
if (failures.length > 0) {
  console.error("\nFailures:");
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log("PASS: All SDD eval tiers succeeded.");
