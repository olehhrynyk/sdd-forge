#!/usr/bin/env -S bun --no-env-file
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { generateSolutionArchitectureDoc } from "./architecture-docs.ts";
import { runQaCli } from "./qa-cli.ts";
import { installGitPreCommitHook } from "./commit-hook.ts";
import { runPipeline } from "./pipeline-run.ts";
import { runCommand } from "./run-command.ts";
import { scanStagedSecrets } from "./secret-scanner.ts";
import {
  addProductSkill,
  promoteProductSkill,
  runSkillScout,
  verifyProductSkillsLock,
} from "./skill-scout.ts";
import {
  addInboxItem,
  archiveInboxItem,
  listInboxItems,
} from "./evolve-inbox.ts";
import {
  applyImprovementSpec,
  findFrameworkRoot,
  listImprovementSpecs,
  readImprovementSpec,
  rejectImprovementSpec,
  runEvolutionScout,
  runPostRunSelfImprove,
  type ScoredArenaCandidate,
} from "./evolve.ts";
import { runSkillAbEval } from "./evolve-ab.ts";
import { answeredBriefs, filesOnBranches, findEvolveBranch, listRunsWithoutWinner, newImprovementId } from "./evolve-branches.ts";
import { describeEvolveModel, EVOLVE_CONFIG_PATH, loadEvolveSettings, resolveEvolveModel } from "./evolve-models.ts";
import { evaluateImprovementOutcomes } from "./evolve-outcomes.ts";
import {
  DOMAIN_PACKS,
  loadOnboardManifest,
  onboardProject,
  writeOnboardTemplate,
  type OnboardManifest,
} from "./onboard.ts";
import { runProjectTypedReconciliation } from "./typed-reconciler.ts";
import {
  checkProjectHealth,
  type CompileResult,
  compileProject,
  listRuntimeIds,
  resolveSelectedStack,
  setProjectStack,
  syncProject,
  type StackSelectionOverride,
} from "./compiler.ts";
import {
  buildBuiltinDataProductGraph,
  computeImpactRadius,
  formatGraphSummaryMd,
  refreshContextGraph,
  resolveEffectiveGraphProvider,
} from "./context-graph.ts";
import { runCostCommand } from "./spend/cli.ts";
import { type EstimateOptions, estimateRemainingCost, formatEstimate } from "./spend/estimate.ts";
import { type ChosenLimit, chooseLimit } from "./spend/limit.ts";
import { runStepsCommand } from "./spend/steps.ts";
import { writeExecutionDag } from "./dag-graph.ts";
import { runFactoryBatch } from "./factory/dispatcher.ts";
import {
  clearBoard,
  formatBoardGistLine,
  grepBoard,
  listBoardEntries,
} from "./factory/context-board.ts";
import { formatFactoryDoctorReport, runFactoryDoctor } from "./factory/harness-check.ts";
import { noteCommandError, noticeAftermath } from "./factory/aftermath.ts";
import { readLiveRuns } from "./factory/live-state.ts";
import { exportFactoryUiSnapshot, startFactoryUiServer } from "./factory/ui-server.ts";
import {
  buildWorkspaceInbox,
  formatFuzzReport,
  formatGardenReport,
  formatWorkspaceInbox,
  runCodeGardenSweep,
  runDataProductFuzz,
} from "./factory/operations.ts";
import { runFactory } from "./factory/orchestrator.ts";
import {
  approveGoalGate,
  approveGoalOssAdoption,
  approveGoalPlan,
  assertGoalExists,
  getGoalStatus,
  LOCAL_HANDOFF_GATE_ID,
  OPEN_PR_GATE_ID,
  OSS_GATE_ID,
  planGoalWithArchitect,
  reopenGoalDelivery,
  runGoal,
  steerGoal,
} from "./goal/coordinator.ts";
import { PLAN_GATE_ID } from "./goal/architect.ts";
import { describeApprovalEnds, describeGroupDelivery, describeOversight, estimateGroups, formatDraftedPlan, formatResolvers } from "./goal/plan-report.ts";
import { listResolvers, renderResolverAnswers, renderResolvers, resolveForOperator } from "./goal/resolver-commands.ts";
import { describeResolvers } from "./goal/resolvers.ts";
import { buildEscalationDossier, renderEscalationDossier, summarizeEscalation } from "./goal/root-cause.ts";
import { mineGoalFriction, renderFrictionMining } from "./goal/friction-miner.ts";
import { buildGoalBoard, renderGoalBoard, writeGoalBoard } from "./goal/board.ts";
import { buildGoalScorecard, buildShiftDigest, presentFrameworkRoot, queueAblations, renderGoalScorecard, renderShiftDigest } from "./goal/scorecard.ts";
import { handleGoalWakeEvent, MAX_WAKEUP_BODY_BYTES, readBounded, startGoalWatchServer } from "./goal/event-wakeup.ts";
import { GoalStore } from "./goal/store.ts";
import { initGoalScaffold, loadGoalSpecOnly, pinCheckerBlobs, resolveConfinedNoSymlink, saveVerificationPlan } from "./goal/spec.ts";
import type { StructuredReporterKind } from "./goal/types.ts";
import { parseCommandArgs } from "./tools-runner.ts";
import { buildFactoryRetro, emitPostmortemConstraints, skipUnchangedRun } from "./factory/reliability.ts";
import { INITIATIVE_ENV, refuseAgent } from "./factory/decision-guard.ts";
import { renderProblemSummary, summarizeProblems } from "./factory/problem-summary.ts";
import { isPrIndependentlyMerged, whyNotMerge } from "./factory/merge-policy.ts";
import { whySelfRunIsRefused } from "./self-run.ts";
import { approveGate, DEFAULT_MAX_FIX_CYCLES, persistContext, planNextFactoryAction, recordHumanAnswers } from "./factory/state-machine.ts";
import { evaluateTrustCalibration, recordTrustOutcome, type TrustOutcomeKind } from "./factory/trust-ledger.ts";
import {
  createVcsAdapter,
  formatPullRequestMarkdown,
  listPullRequests,
  readPullRequest,
} from "./factory/vcs/index.ts";
import { checkStage, type GatekeeperStage, stageCheckVerdict } from "./gatekeeper.ts";
import {
  clearActiveProject,
  computeTaskWaves,
  discoverProjects,
  initInitiative,
  normalizeInitiativeId,
  listInitiatives,
  loadProject,
  readYamlFile,
  resolveActiveProjectRoot,
  resolveContextRelPath,
  resolveEffectiveGates,
  scaffoldDataProduct,
  setActiveProject,
  whyPersonMerges,
} from "./loader.ts";
import { findFlagProblems, readContainmentFlags, readEmptyValue, readGardenSwitches, readGoalFlags, readGoalSwitches, readTieBreakerFlag, readWebhookSecret, SWITCHES } from "./cli-flags.ts";
import { finishFix } from "./fix-finish.ts";
import { listOpenFixes, openNotes, startFix } from "./fix.ts";
import { configuredRoleDrivers, findModelProblems, lookUpLatest, type ModelRunOptions, parseRoleFlag } from "./models.ts";
import { describeModels, formatModels } from "./models-report.ts";
import {
  BUNDLED_MCP_SERVERS,
  type BundledMcpServer,
  commandHint,
  frameworkBuild,
  frameworkVersion,
  isInsideFramework,
  mcpServerScript,
  putSddOnPath,
} from "./framework.ts";
import { holdBackUserFiles } from "./factory/user-changes.ts";
import { BACKUP_DIR } from "./managed-files.ts";
import { runObserve, runObserveHook, setObserveProgram } from "./observe.ts";
import { RunError } from "./factory/problems.ts";
import { resolveContainedPolicy } from "./sandbox/contained.ts";
import { inContainedRun } from "./sandbox/host-guard.ts";
import { sliceSpecForTask } from "./spec-slicer.ts";
import type {
  AutonomyRung,
  ContextGraphProviderId,
  FactoryDriverId,
  FactoryMode,
  FactoryPresetId,
  FactoryRunnerId,
  FactoryRunnerSelection,
  GovernanceProfile,
  RuntimeId,
  SpecEngineId,
  VcsProviderId,
  VcsTransport,
  SddConfig,
  LoadedProject,
} from "./types.ts";
import { checkUpstreamIntegrity, discoverUpstream, syncUpstream } from "./upstream.ts";

function parseArgs(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    } else if (arg === "-y") {
      flags.yes = true;
    } else if (arg === "-h") {
      flags.h = true;
    } else if (/^--[a-z0-9-]+=/i.test(arg)) {
      const eq = arg.indexOf("=");
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !SWITCHES.has(key) && (next === "-" || !next.startsWith("-") || /^-\d+(?:\.\d+)?$/.test(next))) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  const command = positionals[0] ?? "help";
  for (const [flag, value] of Object.entries(flags)) if (value === "") flags[flag] = readEmptyValue(command, flag);
  return { command, subcommand: positionals[1], positionals, flags };
}

function parseListFlag<T extends string>(raw: string | boolean | undefined): "all" | T[] | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "all") return "all";
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as T[];
}

function parseRuntimeListFlag(raw: string | boolean | undefined): "all" | RuntimeId[] | undefined {
  const parsed = parseListFlag<string>(raw);
  if (!parsed || parsed === "all") return parsed;
  const aliases: Record<string, RuntimeId> = { agy: "antigravity", gemini: "gemini-cli", kiro: "kiro-cli", "github-copilot": "copilot" };
  return parsed.map((id) => aliases[id] ?? id) as RuntimeId[];
}

/** Reports everything that touched, skipped or preserved a file the user already had. */
function printFileOutcome(res: Pick<CompileResult, "joined" | "kept" | "backedUp" | "backupDir" | "notices">, dryRun = false) {
  if (res.joined.length > 0) {
    console.log(`  ${dryRun ? "Would add to" : "Added to"} your files (your content stays): ${res.joined.join(", ")}`);
  }
  for (const notice of res.notices) console.log(`  ${notice}`);
  if (res.backedUp.length > 0) {
    console.log(`  ${dryRun ? "Would back up" : "Backed up"} ${res.backedUp.length} file(s) to ${res.backupDir ?? BACKUP_DIR}/: ${res.backedUp.join(", ")}`);
  }
}

function summarizeByTopLevel(paths: string[]): string[] {
  const counts = new Map<string, number>();
  for (const p of paths) {
    const top = p.includes("/") ? `${p.slice(0, p.indexOf("/"))}/` : p;
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([top, n]) => (top.endsWith("/") ? `${top} (${n})` : top));
}

function printHelp() {
  console.log(commandHint(`Pluggable SDD Framework CLI

Usage:
  bun src/cli.ts project [list | use <path> | new --domain <domain> --name <product> [--title "<title>"] | reset]
  bun src/cli.ts onboard [--init-template [file] | --from <onboard.yaml>] [--domain <d> --name <n> | --target <dir>] [--title "<t>"] [--packs <none|a,b>] [--runtimes <all|a,b>] [--spec-engine <id>] [--factory <mode>] [--driver <id>] [--reviewer-driver <id>] [--rung <r>] [--vcs <p>] [--context-graph <p>] [--requirements <file>] [--goal "<g>"] [--install-hook] [--use] [--force] [--dry-run] [--replace-existing]
  bun src/cli.ts odps validate [odps.yaml]
  bun src/cli.ts odps compare --since <branch> | <old> <new>
  bun src/cli.ts mcp <context-graph | context-board | git-pr | qa-findings | sqlite-readonly> [options]
  bun src/cli.ts compile [--check | --dry-run] [--replace-existing] [--initiative <id>] [--runtimes <all|a,b>] [--spec-engines <all|a,b>] [--factory <none|in-session|headless|all>] [--factory-runner <local|kestra|symphony|all|a,b>] [--root <dir>]
  bun src/cli.ts stack [--all] [--packs <none|a,b>] [--runtimes <all|a,b>] [--spec-engines <all|a,b>] [--factory <none|in-session|headless|all>] [--factory-runner <local|kestra|symphony|all|a,b>] [--context-graph <codegraph|graphify|builtin|none>] [--root <dir>]
  bun src/cli.ts graph [build | summary | impact <node_id>] [--provider <codegraph|graphify|builtin>] [--root <dir>]
  bun src/cli.ts initiative list [--root <dir>]
  bun src/cli.ts initiative new --id <slug> --title "<title>" [--root <dir>]
  bun src/cli.ts factory run [--initiative <id>] [--driver <mock|claude-cli|codex-cli|antigravity-cli|openhands>] [--preset <demo|prod>] [--model <m | role=m,...>] [--timeout <sec>] [--silence-timeout <sec>] [--preflight] [--max-cost <usd>] [--max-tokens <n>] [--vcs <disabled|local-git|github|gitlab>] [--vcs-transport <cli|mcp>] [--autonomous] [--review-phases] [--review-tie-breaker=<true|false>] [--reviewer-driver <id>] [--implementer-driver <id>] [--verifier-driver <id>] [--qa-mode <direct|human|agent-then-human>] [--answerer-driver <id>] [--scout-skills] [--scout-hook <post_discovery|post_requirements|pre_implementation>] [--yes|-y] [--dry-run] [--dag [path]] [--root <dir>]
  bun src/cli.ts factory doctor [--driver <id>] [--reviewer-driver <id>] [--implementer-driver <id>] [--verifier-driver <id>] [--json] [--strict] [--root <dir>]
  bun src/cli.ts factory board [list | grep <q> | clear] [--scope <id>] [--all] [--root <dir>]
  bun src/cli.ts factory ui [--port <n>] [--export <file.html>] [--force] [--project <id>] [--initiative <id>] [--root <dir>]
  bun src/cli.ts factory answer [--initiative <id>] [--actor <name>] [--answers-json <file>] [--root <dir>]
  bun src/cli.ts factory resume [--initiative <id>] [--approve <gate_id>] [--actor <name>] [--driver <id>] [--preset <demo|prod>] [--timeout <sec>] [--max-cost <usd>] [--max-tokens <n>] [--vcs <disabled|local-git|github|gitlab>] [--vcs-transport <cli|mcp>] [--autonomous] [--review-phases] [--review-tie-breaker=<true|false>] [--reviewer-driver <id>] [--implementer-driver <id>] [--verifier-driver <id>] [--qa-mode <direct|human|agent-then-human>] [--answerer-driver <id>] [--scout-skills] [--scout-hook <post_discovery|post_requirements|pre_implementation>] [--yes|-y] [--dag [path]] [--root <dir>]
  bun src/cli.ts factory status [--initiative <id>] [--autonomous] [--review-phases] [--qa-mode <direct|human|agent-then-human>] [--dag [path]] [--root <dir>]
  bun src/cli.ts factory batch [--initiatives <a,b,c> | --all-pending] [--max-concurrent <n>] [--max-workers <n>] [--driver <id>] [--rung <r>] [--vcs <p>] [--root <dir>]
  bun src/cli.ts factory outcome --pr <PR-ID> --status <merged|reverted|escaped_defect|held> [--initiative <id>] [--undo-tier <NO_UNDO|CLEANUP_UNDO|ONE_CLICK_UNDO>] [--note "<why>"] [--root <dir>]
  bun src/cli.ts factory inbox [--quiet] [--root <dir>]
  bun src/cli.ts factory retro [--initiative <id>] [--root <dir>]
  bun src/cli.ts factory problems [--days <n>] [--root <dir>]
  bun src/cli.ts factory garden [--emit-plan] [--propose-rules] [--ast-grep] [--json] [--root <dir>]
  bun src/cli.ts skills [list | scout [--apply] [--hook <post_discovery|post_requirements|pre_implementation>] [--catalog <dir>] [--offline] | add <path-or-repo/skill> [--allow-unknown] | promote <skill-name> [--pack <pack-id>] [--overwrite] | check] [--root <dir>]
  bun src/cli.ts evolve [scout [--critique] [--web | --offline] [--driver <id|a,b>] [--skeptic-driver <id>] [--model <driver>=<model>,...] [--effort <level> | <driver>=<level>,...] [--timeout <seconds>] [--from <IMP-ID | run id>] [--apply] | models | inbox <add|list|archive> | from-run [--driver <id>] [--skeptic-driver <id>] [--apply] | outcomes [IMP-XXX] [--min-runs <N>] [--propose-deprecate] [--json] | ab <skill-path> [--base <ref>] [--ablate] [--fixtures <path>] [--live [--max-cost <usd>]] [--driver <id>] [--judge-driver <id>] [--json] | list | show <IMP-ID | run id> | apply <IMP-ID> [--continue] [--driver <id>] [--skeptic-driver <id>] [--vcs <local-git|github|gitlab>] | reject <IMP-ID> --reason "<why>"] [--root <dir>]
  bun src/cli.ts observe [on | off | status | scan [--path <file or folder>] | show <id> [--path <file or folder>] | label <id> <new|known|false> | stats [--source <interactive|factory>]]
  bun src/cli.ts pr [list | view <pr-id> | merge <pr-id> [--actor <name>]] [--root <dir>]
  bun src/cli.ts fix "<what to fix>" [file ...] [--id DATA-42] [--driver <id>] [--model <m>] [--base <branch>] [--no-run] [--yes] [--root <dir>]
  bun src/cli.ts fix [--id <id> | --approve <id> | --done [file ...]] [--root <dir>] [--isolation <host|contained>] [--sandbox <docker|podman>] [--sandbox-runtime <runc|runsc>] [--sandbox-image <image@sha256:...>] [--remote-node <name>]
  bun src/cli.ts models [--model <m>] [--effort <e>] [--preset <demo|prod>] [--driver <id>] [--refresh] [--json] [--root <dir>]
  bun src/cli.ts estimate [--model <m>] [--effort <e>] [--driver <claude-cli|codex-cli|antigravity-cli|openhands|mock>] [--preset <demo|prod>] [--initiative <id>] [--json] [--root <dir>]
  bun src/cli.ts cost [--days <n>] [--no-sessions] [--json] | steps --sizes <small=3,large=1> [--model <m>] | now [--root <dir>]
  bun src/cli.ts goal init --id <id> [--title "<t>"] [--goal "<g>"] [--base <branch>] [--max-cost <usd>]
  bun src/cli.ts goal plan --id <id> --architect [--delivery <local|mode_b_pr|mode_a_prs>] [--provider <github|gitlab>] [--remote <name>] [--driver <id>] [--max-cost <usd>] [--unattended] [--max-runs-24h <n>] [--max-cost-24h <usd>] [--isolation <host|contained>] [--sandbox <docker|podman>] [--sandbox-runtime <runc|runsc>] [--sandbox-image <image@sha256:...>] [--remote-node <name>] [--json]
  bun src/cli.ts goal plan --id <id> --command "<argv>" [--pin <files>] [--test-ids <ids>] [--reporter-kind <kind>] [--reporter-out <file>]
  bun src/cli.ts goal approve --id <id> [--gate <gate_plan|gate_oss_adoption|gate_group_oversize|gate_6_promote|gate_open_pr|outcome:<id>>] [--actor <name>] [--group <id>] [--allow-manifests <files>] [--allow-lockfile-hash <path>=<sha256>,...] [--ack-baseline-pass] [--allow-pin-update] [--expires-in <hours>] [--expect-sha <commit>] [--note "<why>"]
  bun src/cli.ts goal <run|resume> --id <id> [--driver <id>] [--implementer-driver <id>] [--reviewer-driver <id>] [--max-cost <usd>] [--max-base-refreshes <n>] [--max-parallel <n>] [--delivery <local|mode_b_pr|mode_a_prs>] [--provider <github|gitlab>] [--remote <name>] [--observer-mode <fast_path|adaptive|every_step>] [--auto-resolve-conflicts] [--review-tie-breaker=<true|false>] [--record-evidence <off|on_ui_failure|on_escalation|always>] [--stop-at <HH:MM>] [--no-proof-cache] [--unattended] [--max-runs-24h <n>] [--max-cost-24h <usd>] [--isolation <host|contained>] [--sandbox <docker|podman>] [--sandbox-runtime <runc|runsc>] [--sandbox-image <image@sha256:...>] [--remote-node <name>] [--json]
  bun src/cli.ts goal wake --event <file|-> [--provider <github|gitlab>] [--secret-env <NAME> (--signature <X-Hub-Signature-256> | --token <X-Gitlab-Token>)] [--event-type <type>] [--delivery-id <id>] [--dry-run] [--max-runs-24h <n>] [--max-cost-24h <usd>] [--driver <id>] [--isolation <host|contained>] [--sandbox <docker|podman>] [--sandbox-runtime <runc|runsc>] [--sandbox-image <image@sha256:...>] [--remote-node <name>] [--json]
  bun src/cli.ts goal watch --secret-env <NAME> [--provider <github|gitlab>] [--host <127.0.0.1|::1>] [--port <n>] [--max-runs-24h <n>] [--max-cost-24h <usd>] [--driver <id>] [--isolation <host|contained>] [--sandbox <docker|podman>] [--sandbox-runtime <runc|runsc>] [--sandbox-image <image@sha256:...>] [--remote-node <name>]
  bun src/cli.ts goal reopen <id> [--group <id>] [--provider <github|gitlab>] [--remote <name>]
  bun src/cli.ts goal steer <id> --note "<guidance>" [--group <groupId>] [--actor <name>] [--json]
  bun src/cli.ts goal resolvers [list] [--json]
  bun src/cli.ts goal resolve --id <id> [--resolver <id>] [--dry-run] [--json]
  bun src/cli.ts goal status --id <id> [--json]
  bun src/cli.ts goal dossier <id> [--json]
  bun src/cli.ts goal board [--days <n>] [--write <file>] [--json]
  bun src/cli.ts goal scorecard [--days <n>] [--queue-ablations] [--ablate-all] [--json]
  bun src/cli.ts goal digest [--days <n>] [--json]
  bun src/cli.ts goal mine [--days <n>] [--write-inbox] [--json]
  bun src/cli.ts sync [--initiative <id>] [--engine <id>] [--root <dir>]
  bun src/cli.ts status [--initiative <id>] [--dag [path]] [--root <dir>]
  bun src/cli.ts docs [--out <path>] [--initiative <id>] [--root <dir>]
  bun src/cli.ts secrets [--staged] [--install-hook] [--root <dir>]
  bun src/cli.ts report [--dag [path]] [--initiative <id>] [--root <dir>]
  bun src/cli.ts check [--initiative <id>] [--stage <inputs|explainer|interviewer|spec|planner|code|review|etl|ai>] [--dag [path]] [--root <dir>]
  bun src/cli.ts reconcile [--contract <path>] [--db <path>] [--schemas] [--json] [--no-audit] [--initiative <id>] [--root <dir>]
  bun src/cli.ts reconcile <compare | sql | reladiff | results [--reladiff <dir>]> [--mapping <reconcile.yaml>] [--out <dir>] [--run <id>] [--cut-off <time>] [--ledger <file>] [--json]
  bun src/cli.ts reconcile <inventory-sql [--engine <name>] [--schemas A,B] | inventory [--inventory <file>]> [--lineage <file>] [--mapping <reconcile.yaml>] [--json]
  bun src/cli.ts reconcile lineage [--deps <file>] [--sf-lineage <file>] [--get-lineage <file>] [--dbt <file>] [--odcs <file>] [--manual <file>] [--inventory <file>] [--impact <table>] [--json]
  bun src/cli.ts reconcile plan [--inventory <file> | --db <sqlite> [--target <sqlite>]] [--lineage <file>] [--loader-config <file>] [--json]
  bun src/cli.ts reconcile record-load --run <id> --mode <full|delta> --group <name> --table <name> [--target <name>] [--slices <a,b>] [--cut-off <time>] --started <time> [--finished <time>]
  bun src/cli.ts reconcile record-load --rehearsal --run <id> --freeze-ms <n> --started <time> [--finished <time>] [--group <a,b>] [--notes <text>]
  bun src/cli.ts reconcile approve --group <name> --table <name> [--target <name>] [--rule <id>] --by <name> --because <text>
  bun src/cli.ts reconcile <status | switchover> [--inventory <file>] [--lineage <file>] [--ledger <file>] [--freeze-window <4h>] [--rollback-plan <text|file>] [--json]
  bun src/cli.ts reconcile details --group <name> --allow-values [--mapping <reconcile.yaml>] [--out <dir>] [--json]
  bun src/cli.ts pipeline ["<command>"] [--from <branch|commit>] [--root <dir>]
  bun src/cli.ts slice --task <task_id> [--initiative <id>] [--root <dir>]
  bun src/cli.ts upstream sync [--upgrade] [--all-skills] [--source <id>] [--cache-dir <dir>]
  bun src/cli.ts upstream discover [--source <id>] [--cache-dir <dir>]
  bun src/cli.ts upstream check [--root <dir>]
`));
}

function maybeEmitDag(rootDir: string, initiativeId: string | undefined, flags: Record<string, string | boolean>) {
  if (!flags.dag) return;
  const customOut =
    typeof flags["dag-out"] === "string"
      ? flags["dag-out"]
      : typeof flags.dag === "string"
        ? flags.dag
        : undefined;
  const project = loadProject(rootDir, { initiativeId });
  const { mdPath, htmlPath, artifact } = writeExecutionDag(project, customOut);
  const s = artifact.summary;
  console.log(
    `\nGenerated opt-in Execution DAG (--dag): ${mdPath} & ${htmlPath} [agents=${s.agentsExecuted}/${s.agentsConfigured}, tasks=${s.tasksDone}/${s.tasksTotal} (${s.waves} waves), skills=${s.skillsExecuted}/${s.skillsBound}, edges=${artifact.edges.length}]`,
  );
}

/** `null` when there is nobody to answer: input ends, and the question itself would never settle. */
async function askPerson(question: string): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string | null>((resolve) => {
    rl.once("close", () => resolve(null));
    rl.question(question).then(resolve, () => resolve(null));
  });
  rl.close();
  return answer;
}
const isYes = (answer: string | null) => ["y", "yes"].includes(answer?.trim().toLowerCase() ?? "");

async function confirmPreFlightCost(
  rootDir: string,
  initiativeId: string | undefined,
  driverId: FactoryDriverId,
  options: { autoApprove: boolean; dryRun?: boolean; maxCostUsd?: number; run: EstimateOptions },
): Promise<boolean> {
  const project = loadProject(rootDir, { initiativeId });
  const est = estimateRemainingCost(project, driverId, options.run);
  const configuredUsd = project.config.factory?.budgets?.max_cost_usd;
  const configured: ChosenLimit | undefined = configuredUsd ? { usd: configuredUsd, from: "factory.budgets.max_cost_usd" } : undefined;
  const limit = est.free
    ? undefined
    : options.dryRun
      ? options.maxCostUsd
        ? ({ usd: options.maxCostUsd, from: "--max-cost" } as const)
        : configured
      : chooseLimit(rootDir, { project: est.project, initiative: est.initiative, asked: options.maxCostUsd, configured, suggestedUsd: est.suggestedLimitUsd });
  console.log(formatEstimate(est, limit));

  if (options.dryRun) {
    console.log("[dry-run: skipping confirmation]");
    return true;
  }
  // Nothing left to pay for, e.g. only a merge
  if (est.steps.length === 0) return true;
  if (options.autoApprove) {
    console.log("[auto-approved via --yes / SDD_AUTO_APPROVE]\n");
    return true;
  }

  const answer = await askPerson("\nProceed with execution? [y/N]: ");
  if (answer === null) {
    console.log("\nConfirmation required in non-interactive terminal. Re-run with --yes (-y) to auto-approve.");
    return false;
  }
  if (isYes(answer)) {
    console.log("");
    return true;
  }
  console.log("Cancelled by user. Re-run with --yes (-y) to auto-approve.");
  return false;
}

/** Commands about several products look at the current folder, or at the enclosing project when it holds none. */
function resolveWorkspaceDir(cwd: string, rootFlag: string | undefined, projectRoot: string): string {
  if (rootFlag) return path.resolve(cwd, rootFlag);
  return discoverProjects(cwd).length > 0 ? cwd : projectRoot;
}

/** Runs one of our MCP servers on this process's stdin and stdout. */
async function runBundledMcpServer(args: string[]): Promise<number> {
  const [name, ...rest] = args;
  if (!BUNDLED_MCP_SERVERS.includes(name)) {
    console.error(`Usage: sdd mcp <${BUNDLED_MCP_SERVERS.join(" | ")}> [options]`);
    return 1;
  }
  const server = Bun.spawn([process.execPath, mcpServerScript(name as BundledMcpServer), ...rest], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.kill(signal));
  return await server.exited;
}

function readLoopFlags(flags: Record<string, string | boolean>) {
  const qaModeFlag =
    typeof flags["qa-mode"] === "string" ? (flags["qa-mode"] as "direct" | "human" | "agent-then-human") : undefined;
  if (qaModeFlag && !["direct", "human", "agent-then-human"].includes(qaModeFlag)) {
    console.error(`Invalid --qa-mode '${qaModeFlag}'. Expected: direct | human | agent-then-human`);
    process.exit(1);
  }
  return {
    qaModeFlag,
    reviewPhasesFlag: flags["review-phases"] ? true : undefined,
    autonomousFlag: flags.autonomous ? true : undefined,
  };
}

function printFixReady(rootDir: string, fixName: string, res: Awaited<ReturnType<typeof runFactory>>): void {
  const { context } = loadProject(rootDir, { initiativeId: normalizeInitiativeId(fixName) });
  const reasons = whyPersonMerges(context);
  if (reasons.length > 0) console.log(`\nLook closely: this is ${reasons.join("; and ")}.`);
  const notes = openNotes(context);
  if (notes.length > 0) console.log(`\nReviewers also noticed (does not block the fix):\n${notes.map((note) => `- ${note}`).join("\n")}`);
  const pr = res.pullRequest;
  const onServer = /^https?:/.test(pr?.url ?? "");
  if (pr) console.log(`\nReady${onServer ? "" : " on branch"} ${onServer ? pr.url : `'${pr.branch}'${pr.url ? ` (${pr.url})` : ""}`}. See it here: git diff ${pr.base_branch}...${pr.branch}`);
  console.log(`Merge it: ${fixCommand(`--approve ${fixName}`)}`);
  if (onServer) console.log("If someone merges it on the server instead, run the same command afterwards: it closes the fix and updates your checkout.");
}

/** Before anything is written, asked or paid. `runFactory` looks too, for whoever starts it another way. */
function refuseUnsafeSelfRun(rootDir: string, flags: Record<string, string | boolean>): void {
  const refusal = whySelfRunIsRefused(rootDir, { baseBranch: typeof flags.base === "string" ? flags.base : undefined });
  if (!refusal) return;
  console.error(refusal);
  process.exit(1);
}

interface FactoryCommand {
  initiativeId?: string;
  /** Record this approval first, then continue the run. */
  approveGateId?: string;
  /** Used when neither `--rung` nor the project sets one. */
  defaultRung?: AutonomyRung;
  /** Set for `sdd fix`: how the person refers to this fix. */
  fixName?: string;
  onDecline?: () => void;
}

/** `sdd factory run|resume`, and the Factory half of `sdd fix`. */
async function runFactoryCommand(
  rootDir: string,
  flags: Record<string, string | boolean>,
  { initiativeId, approveGateId, defaultRung, fixName, onDecline }: FactoryCommand,
): Promise<void> {
  const { qaModeFlag, reviewPhasesFlag, autonomousFlag } = readLoopFlags(flags);
  refuseUnsafeSelfRun(rootDir, flags);
  const project = loadProject(rootDir, { initiativeId });
  const stack = resolveSelectedStack(project);
  if (stack.factory === "none" && !flags.force) {
    console.error(
    commandHint("Factory layer is disabled (stack.factory: none). Enable it with `bun run stack -- --factory headless` (or `--factory all`), or pass `--force`."),
  );
    process.exit(1);
  }

  const driverId: FactoryDriverId =
    typeof flags.driver === "string"
      ? (flags.driver as FactoryDriverId)
      : (project.config.factory?.driver ?? "mock");
  const autoApprove = Boolean(flags.yes || flags["auto-approve"] || process.env.SDD_AUTO_APPROVE === "1");
  const dryRun = Boolean(flags["dry-run"]);

  const modelRun = readModelFlags(flags);
  const { roleDrivers } = modelRun;
  const effectiveQaMode =
    qaModeFlag ?? (typeof flags["answerer-driver"] === "string" ? "agent-then-human" : undefined);

  const vcsProviderFlag =
    typeof flags.vcs === "string" ? (flags.vcs as VcsProviderId) : undefined;
  if (vcsProviderFlag && !["disabled", "local-git", "github", "gitlab"].includes(vcsProviderFlag)) {
    console.error(`Invalid --vcs '${vcsProviderFlag}'. Expected: disabled | local-git | github | gitlab`);
    process.exit(1);
  }
  const vcsTransportFlag =
    typeof flags["vcs-transport"] === "string" ? (flags["vcs-transport"] as VcsTransport) : undefined;
  if (vcsTransportFlag && !["cli", "mcp"].includes(vcsTransportFlag)) {
    console.error(`Invalid --vcs-transport '${vcsTransportFlag}'. Expected: cli | mcp`);
    process.exit(1);
  }
  const presetFlag =
    typeof flags.preset === "string" ? (flags.preset as FactoryPresetId) : undefined;
  if (presetFlag && !["demo", "prod"].includes(presetFlag)) {
    console.error(`Invalid --preset '${presetFlag}'. Expected: demo | prod`);
    process.exit(1);
  }
  const timeoutSec = typeof flags.timeout === "string" ? Number(flags.timeout) : undefined;
  if (timeoutSec !== undefined && (!Number.isFinite(timeoutSec) || timeoutSec < 10)) {
    console.error(`Invalid --timeout '${flags.timeout}'. Expected number of seconds >= 10.`);
    process.exit(1);
  }
  const rawSilenceSec = flags["silence-timeout"];
  const silenceTimeoutSec = rawSilenceSec !== undefined ? Number(rawSilenceSec) : undefined;
  if (rawSilenceSec !== undefined && (typeof rawSilenceSec !== "string" || !Number.isFinite(silenceTimeoutSec) || (silenceTimeoutSec ?? -1) < 0)) {
    console.error(`Invalid --silence-timeout '${String(rawSilenceSec)}'. Expected seconds >= 0 (0 disables).`);
    process.exit(1);
  }
  const preflightFlag = Boolean(flags.preflight) ? true : undefined;
  const rawMaxCostFlag = flags["max-cost"] ?? flags["max-cost-usd"];
  const maxCostUsd = rawMaxCostFlag !== undefined ? Number(rawMaxCostFlag) : undefined;
  if (rawMaxCostFlag !== undefined && (typeof rawMaxCostFlag !== "string" || !Number.isFinite(maxCostUsd) || (maxCostUsd ?? 0) <= 0)) {
    console.error(`Invalid --max-cost '${String(rawMaxCostFlag)}'. Expected positive USD number (e.g. 5.0).`);
    process.exit(1);
  }
  const rawMaxTokensFlag = flags["max-tokens"];
  const maxTokens = rawMaxTokensFlag !== undefined ? Number(rawMaxTokensFlag) : undefined;
  if (rawMaxTokensFlag !== undefined && (typeof rawMaxTokensFlag !== "string" || !Number.isFinite(maxTokens) || (maxTokens ?? 0) < 100)) {
    console.error(`Invalid --max-tokens '${String(rawMaxTokensFlag)}'. Expected integer >= 100.`);
    process.exit(1);
  }
  const rungFlag =
    typeof flags.rung === "string"
      ? (flags.rung as AutonomyRung)
      : project.config.factory?.autonomy_rung
        ? undefined
        : defaultRung;
  if (rungFlag && !["investigate", "draft", "autopilot", "full-autopilot"].includes(rungFlag)) {
    console.error(`Invalid --rung '${rungFlag}'. Expected: investigate | draft | autopilot | full-autopilot`);
    process.exit(1);
  }
  // An approval is a change, only not written down yet
  const ifChangedFlag = Boolean(flags["if-changed"]) && !approveGateId;

  // Short-circuit BEFORE the pre-flight cost prompt when --if-changed detects nothing changed ($0.00)
  if (ifChangedFlag && !dryRun) {
    const rung = rungFlag ?? project.config.factory?.autonomy_rung;
    const skipped = skipUnchangedRun(rootDir, project, { runId: `factory-noop-${Date.now()}`, initiativeId, driver: driverId, rung });
    if (skipped) {
      if (!skipped.stopped) return console.log(skipped.message);
      console.error(skipped.message);
      process.exit(1);
    }
  }

  if (!dryRun) await settleModels(project, driverId, modelRun);
  const confirmed = await confirmPreFlightCost(rootDir, initiativeId, driverId, {
    autoApprove,
    dryRun,
    maxCostUsd,
    run: { ...modelRun, reviewEveryPhase: reviewPhasesFlag, qaMode: effectiveQaMode, autonomyRung: rungFlag ?? project.config.factory?.autonomy_rung },
  });
  if (!confirmed) {
    onDecline?.();
    process.exit(1);
  }

  const containment = readContainmentFlags(flags);
  const containedPolicy = resolveContainedPolicy({ rootDir, project: project.config.factory?.sandbox, cli: containment });
  const isContained = containedPolicy.tier === "contained";

  if (approveGateId) {
    // Resolve VCS config and reject host-executed MCP transport BEFORE recording gate approval in contained mode
    const vcsCfg = {
      ...(project.config.factory?.vcs ?? { provider: "disabled" as VcsProviderId }),
      ...(vcsProviderFlag ? { provider: vcsProviderFlag } : {}),
      ...(vcsTransportFlag ? { transport: vcsTransportFlag } : {}),
    };
    if (isContained && vcsCfg.provider !== "disabled" && vcsCfg.transport === "mcp") {
      throw new RunError("settings", "VCS transport 'mcp' starts a project-configured MCP server on this computer, which is refused in contained mode. Use --vcs-transport cli or disable VCS.");
    }
    inContainedRun(isContained, () => {
      const actor = typeof flags.actor === "string" ? flags.actor : "human-approver";
      const updatedCtx = approveGate(rootDir, approveGateId, actor, "Approved via sdd factory resume", initiativeId);
      console.log(`Approved gate '${approveGateId}' as '${actor}'${initiativeId ? ` (initiative=${initiativeId})` : ""}.`);
      // Mirror gate approval onto the active Pull Request if VCS is enabled
      if (vcsCfg.provider !== "disabled" && updatedCtx.pull_request?.id) {
        const vcs = createVcsAdapter(vcsCfg);
        const existingPr = readPullRequest(rootDir, updatedCtx.pull_request.id, vcsCfg.prs_dir);
        if (existingPr) {
          vcs.recordApproval({
            rootDir,
            pr: existingPr,
            gateId: approveGateId,
            actor,
            notes: "Approved via sdd factory resume",
          });
        }
      }
    });
  }

  const res = await runFactory({
    rootDir,
    initiativeId,
    driverId,
    roleDrivers: Object.keys(roleDrivers).length > 0 ? roleDrivers : undefined,
    reviewEveryPhase: reviewPhasesFlag,
    qaMode: effectiveQaMode,
    autonomous: autonomousFlag,
    vcsProvider: vcsProviderFlag,
    vcsTransport: vcsTransportFlag,
    preset: presetFlag,
    model: modelRun.model,
    effort: modelRun.effort,
    baseBranch: typeof flags.base === "string" ? flags.base : undefined,
    autonomyRung: rungFlag,
    ifChanged: ifChangedFlag,
    containment,
    scoutSkills: Boolean(flags["scout-skills"]) ? true : undefined,
    skillScoutHook:
      typeof flags["scout-hook"] === "string"
        ? (flags["scout-hook"] as "post_discovery" | "post_requirements" | "pre_implementation")
        : undefined,
    selfImprove: Boolean(flags["self-improve"]) ? true : undefined,
    reviewTieBreaker: readTieBreakerFlag(flags),
    workerTimeoutMs: timeoutSec ? Math.round(timeoutSec * 1000) : undefined,
    silenceTimeoutMs: silenceTimeoutSec !== undefined ? Math.round(silenceTimeoutSec * 1000) : undefined,
    preflightCheck: preflightFlag,
    maxCostUsd,
    maxTokens: maxTokens !== undefined ? Math.floor(maxTokens) : undefined,
    dryRun,
    enforceStageGatekeepers: !Boolean(flags["skip-gatekeepers"]),
    verifyOutputFilesOnDisk: !Boolean(flags["skip-disk"]),
    onEvent: (msg) => console.log(msg),
  });

  const costNote = res.totalUsage
    ? `, tokens=${res.totalUsage.totalTokens}, cost=$${res.totalUsage.costUsd.toFixed(4)}`
    : "";
  const prNote = res.pullRequest
    ? `, pr=${res.pullRequest.id}(${res.pullRequest.status}:${res.pullRequest.branch}->${res.pullRequest.base_branch})`
    : "";
  console.log(`Factory Run ${res.runId} -> status=${res.status} (driver=${res.driver}, steps=${res.stepsExecuted}, fixCycles=${res.fixCyclesUsed}${costNote}${prNote})`);
  for (const entry of res.timeline) {
    const taskPart = entry.taskId ? ` [${entry.taskId}]` : "";
    const wtPart = entry.worktree ? ` (wt:${entry.worktree})` : "";
    console.log(`  [${entry.verdict}] step ${entry.step} ${entry.action}${taskPart}${wtPart} (${entry.role}/${entry.usage?.model ?? entry.model}): ${entry.summary}`);
  }
  if (res.status === "PAUSED_FOR_ANSWERS" && res.openQuestions) {
    const initFlag = initiativeId ? ` --initiative ${initiativeId}` : "";
    console.log(`\nPaused for human answers (${res.openQuestions.length} open question(s)):`);
    for (const q of res.openQuestions) {
      console.log(`  - [${q.id}] (${q.topic ?? "general"}): ${q.question}`);
    }
    console.log(
    commandHint(`\nAnswer them interactively (or pass --answers-json <file>):\n  bun run factory answer --${initFlag}`),
  );
  } else if (res.status === "PAUSED_AT_GATE" && res.pausedGate) {
    const initFlag = initiativeId ? ` --initiative ${initiativeId}` : "";
    if (res.pausedGate.approvalPackagePath) {
      console.log(`\nApproval Evidence Package: ${res.pausedGate.approvalPackagePath}`);
    }
    if (fixName) printFixReady(rootDir, fixName, res);
    else {
      const why = res.pausedGate.escalatedBy;
      if (why.length > 0) console.log(`\nWhy a person decides: ${why.join("; ")}`);
      console.log(commandHint(`\nPaused at human gate '${res.pausedGate.gateId}'. Resume with:\n  bun src/cli.ts factory resume${initFlag} --approve ${res.pausedGate.gateId} --actor "<your-name>"`));
    }
  } else if (
    res.status === "BLOCKED" ||
    res.status === "STALLED" ||
    res.status === "BUDGET_EXCEEDED" ||
    res.status === "ENVIRONMENT_FAILURE"
  ) {
    maybeEmitDag(rootDir, initiativeId, flags);
    console.error(`\n${res.status}: ${res.blockedReason}`);
    if (res.status === "BUDGET_EXCEEDED") {
      const { suggestedLimitUsd, free } = estimateRemainingCost(loadProject(rootDir, { initiativeId }), driverId, modelRun);
      if (!free && !autoApprove && process.stdin.isTTY && isYes(await askPerson(`\nRaise the limit to $${suggestedLimitUsd.toFixed(2)} and go on? [y/N]: `))) {
        return runFactoryCommand(rootDir, { ...flags, "max-cost": String(suggestedLimitUsd), yes: true }, { initiativeId, defaultRung, fixName });
      }
      const again = fixName ? fixCommand(`--id ${fixName}`) : commandHint(`bun src/cli.ts factory resume${initiativeId ? ` --initiative ${initiativeId}` : ""}`);
      if (!free) console.error(`To go on: ${again} --max-cost ${suggestedLimitUsd}`);
    }
    process.exit(1);
  }
  if (res.status === "DONE" && res.pullRequest && res.pullRequest.status !== "merged" && project.config.factory?.vcs?.auto_merge_on_approve === false) {
    console.log(commandHint(`\nFinished, and not merged (factory.vcs.auto_merge_on_approve is off). Merge it: bun src/cli.ts pr merge ${res.pullRequest.id}${typeof flags.root === "string" ? ` --root ${flags.root}` : ""} --actor "<your-name>"`));
  }
  maybeEmitDag(rootDir, initiativeId, flags);
  return;
}

const fixCommand = (args: string) => commandHint(`bun src/cli.ts fix ${args}`.trim());

const fixUsage = () => `Usage:
  ${fixCommand('"<what to fix>" [file ...] [--id DATA-42] [--driver <id>] [--model <m>] [--base <branch>] [--yes]')}
      Fixes it on its own branch: one implementer, two reviewers, one verifier.
  ${fixCommand("--approve <id>")}
      Merges a finished fix.
  ${fixCommand("--id <id>")}
      Continues one that stopped.
  ${fixCommand('"<what to fix>" --no-run')}
      Only opens the record. Make the change yourself, or let the agent you are talking to do it.
  ${fixCommand("--done [file ...]")}
      Checks a change made that way and closes its record.`;

function currentGitUser(rootDir: string): string {
  const proc = runCommand(["git", "config", "user.name"], { cwd: rootDir });
  return proc.stdout.toString().trim() || "human-approver";
}

function gitOutput(rootDir: string, args: string[]): string {
  return runCommand(["git", ...args], { cwd: rootDir }).stdout.toString().trim();
}

/** A small change without the full pipeline. */
async function runFixCommand(rootDir: string, cwd: string, args: string[], flags: Record<string, string | boolean>): Promise<void> {
  const idFlag = typeof flags.id === "string" ? flags.id : typeof flags.approve === "string" ? flags.approve : undefined;
  const actor = typeof flags.actor === "string" ? flags.actor : currentGitUser(rootDir);
  const open = listOpenFixes(rootDir);

  if (flags.done) {
    const res = await finishFix(rootDir, { id: idFlag, files: args.length > 0 ? args : undefined, actor, containment: readContainmentFlags(flags) }, cwd);
    console.log(`${res.id}: ${res.title}`);
    if (res.files.length > 0) console.log(`  Changed: ${res.files.join(", ")}`);
    for (const note of res.notes) console.log(`  ${note}`);
    for (const problem of res.problems) console.error(`  PROBLEM: ${problem}`);
    console.log(res.ok ? "Closed. Commit it and open a pull request as you normally do." : `Still open. Fix the problems, then run: ${fixCommand("--done")}`);
    if (!res.ok) process.exit(1);
    return;
  }

  const [what, ...files] = args;
  let fixId = idFlag && normalizeInitiativeId(idFlag);
  let undoRecord: (() => void) | undefined;
  if (what) {
    if (!flags["no-run"]) {
      refuseUnsafeSelfRun(rootDir, flags);
      requireOwnBranch(rootDir, flags);
    }
    const created = startFix(rootDir, { what, files, id: idFlag }, cwd);
    fixId = created.id;
    console.log(`Opened ${created.id}: ${created.title}`);
    if (flags["no-run"]) {
      const dirty = gitOutput(rootDir, ["status", "--porcelain"]).split("\n").filter((l) => l && !l.includes(".sdd/"));
      console.log(`Record: ${path.posix.dirname(created.contextPath)}/. Make the change with a test for it, then run: ${fixCommand(open.length > 0 ? `--done --id ${created.id}` : "--done")}`);
      if (dirty.length > 0) console.log(`You already have ${dirty.length} uncommitted file(s). Name the fix's own files when you finish: ${fixCommand("--done <file ...>")}`);
      return;
    }
    undoRecord = () => fs.rmSync(path.join(rootDir, path.dirname(created.contextPath)), { recursive: true, force: true });
  } else if (!fixId || !open.some((f) => f.id === fixId)) {
    if (fixId) console.error(`No open fix '${idFlag}'.`);
    if (open.length > 0) console.log(`Open fixes:\n${open.map((f) => `  - ${f.id}: ${f.title} (${f.stage}, ${f.status})`).join("\n")}\n`);
    console.log(fixUsage());
    if (fixId) process.exit(1);
    return;
  }

  const { stage, gates } = loadProject(rootDir, { initiativeId: fixId }).context;
  const waitingGate = stage.current === "validation" ? "gate_5_review" : "gate_6_promote";
  const approved = gates[waitingGate]?.status === "approved";
  // Approved, but the run stopped before the merge: go on from there
  const onlyMergeLeft = approved && waitingGate === "gate_6_promote";
  if (flags.approve && (stage.status !== "awaiting_gate" || (approved && !onlyMergeLeft))) {
    throw new Error(`'${idFlag}' is not ready to merge yet (${stage.current}, ${stage.status}). Continue it with: ${fixCommand(`--id ${idFlag}`)}`);
  }
  await runFactoryCommand(rootDir, { ...flags, actor }, {
    initiativeId: fixId,
    approveGateId: flags.approve && !approved ? waitingGate : undefined,
    defaultRung: "draft",
    fixName: idFlag ?? fixId,
    onDecline: undoRecord,
  });
}

/** What stands in the way of a pull request on a server, or undefined. */
function serverProblem(rootDir: string, provider: string, remote: string): string | undefined {
  const cli = { github: "gh", gitlab: "glab" }[provider];
  if (!cli) return undefined;
  const instead = "or pass --vcs local-git to keep the branch on this machine.";
  if (!Bun.which(cli)) return `factory.vcs.provider is '${provider}', which needs '${cli}'. Install it and log in, ${instead}`;
  if (!gitOutput(rootDir, ["remote", "get-url", remote])) return `factory.vcs.provider is '${provider}', but there is no git remote '${remote}'. Add it, ${instead}`;
  return undefined;
}

/** The Factory works on a branch of its own; say what is missing before spending anything. */
function requireOwnBranch(rootDir: string, flags: Record<string, string | boolean>): void {
  const { config } = loadProject(rootDir);
  const provider = typeof flags.vcs === "string" ? flags.vcs : (config.factory?.vcs?.provider ?? "disabled");
  const problem = !gitOutput(rootDir, ["rev-parse", "--verify", "HEAD"])
    ? "This needs a git repository with at least one commit."
    : provider === "disabled"
      ? "This keeps each fix on its own branch, but factory.vcs.provider is 'disabled'. Pass --vcs local-git or change it in .sdd/config.yaml."
      : config.factory?.autonomy_rung === "investigate" && flags.rung === undefined
        ? "This project only allows read-only runs (factory.autonomy_rung: investigate). Pass --rung draft to allow this fix."
        : serverProblem(rootDir, provider, config.factory?.vcs?.remote ?? "origin");
  if (problem) throw new Error(`${problem} Or add --no-run and make the change yourself.`);

  const current = gitOutput(rootDir, ["branch", "--show-current"]);
  const wanted = typeof flags.base === "string" ? flags.base : (config.factory?.vcs?.base_branch ?? "main");
  if (typeof flags.base === "string" && !gitOutput(rootDir, ["rev-parse", "--verify", `refs/heads/${wanted}`])) {
    throw new Error(`No local branch '${wanted}'.`);
  }
  const base = gitOutput(rootDir, ["rev-parse", "--verify", `refs/heads/${wanted}`]) ? wanted : current;
  if (current && current !== base) {
    console.log(`This fix starts from '${base}', not from your current branch '${current}'. To start there, pass --base ${current}.`);
  }
}

/** `--preset`, `--model`, `--effort` and the driver flags of single roles. */
function readModelFlags(flags: Record<string, string | boolean>): ModelRunOptions & { roleDrivers: Record<string, FactoryDriverId> } {
  const value = (name: string) => (typeof flags[name] === "string" ? (flags[name] as string) : undefined);
  const preset = value("preset");
  if (preset && !["demo", "prod"].includes(preset)) throw new Error(`Invalid --preset '${preset}'. Expected: demo | prod`);
  const model = value("model");
  const effort = value("effort");
  const roleDrivers: Record<string, FactoryDriverId> = {};
  const flagRoles = { reviewer: ["stage_reviewer", "reviewer_standards", "reviewer_spec"], answerer: ["answerer"], implementer: ["implementer"], verifier: ["verifier"] };
  for (const [name, roles] of Object.entries(flagRoles)) {
    const driver = value(`${name}-driver`) as FactoryDriverId | undefined;
    if (driver) for (const role of roles) roleDrivers[role] = driver;
  }
  return {
    preset: preset as FactoryPresetId | undefined,
    model: model ? parseRoleFlag("--model", model) : undefined,
    effort: effort ? parseRoleFlag("--effort", effort) : undefined,
    roleDrivers,
  };
}

/** The reviewer of `sdd goal` also reviews code before it is merged, so it is not the same list as above. */
function readGoalRoleDrivers(flags: Record<string, string | boolean>): Record<string, FactoryDriverId> {
  const roleDrivers: Record<string, FactoryDriverId> = {};
  if (typeof flags["implementer-driver"] === "string") roleDrivers.implementer = flags["implementer-driver"] as FactoryDriverId;
  if (typeof flags["reviewer-driver"] === "string") {
    roleDrivers.code_reviewer = flags["reviewer-driver"] as FactoryDriverId;
    roleDrivers.stage_reviewer = flags["reviewer-driver"] as FactoryDriverId;
  }
  if (typeof flags["verifier-driver"] === "string") roleDrivers.verifier = flags["verifier-driver"] as FactoryDriverId;
  return roleDrivers;
}

/** Stops on mistakes in the model settings, and finds out what `latest:<family>` stands for today. */
async function settleModels(project: LoadedProject, driverId: FactoryDriverId, run: ReturnType<typeof readModelFlags>): Promise<void> {
  const problems = findModelProblems(project, driverId, run);
  if (problems.length > 0) throw new Error(`The model settings need fixing first:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  for (const warning of await lookUpLatest(project, driverId, run)) console.error(warning);
}

/** The initiative someone is working on without naming it: the one a Factory agent was started for, or whose branch is checked out. */
function currentInitiative(rootDir: string): string | undefined {
  const prefix = readYamlFile<SddConfig>(path.join(rootDir, ".sdd/config.yaml")).factory?.vcs?.branch_prefix ?? "sdd/";
  const branch = gitOutput(rootDir, ["branch", "--show-current"]);
  const id = process.env[INITIATIVE_ENV] ?? (branch.startsWith(prefix) ? branch.slice(prefix.length) : "");
  return id && fs.existsSync(path.join(rootDir, `.sdd/initiatives/${id}/context.yaml`)) ? id : undefined;
}

/** `sdd goal wake` deals with one event, `sdd goal watch` with those that a webhook sends. */
async function runWakeupCommand(subcommand: "wake" | "watch", rootDir: string, flags: Record<string, string | boolean>): Promise<void> {
  const chosen = readGoalFlags(flags);
  const on = readGoalSwitches(flags);
  const text = (flag: string): string | undefined => (typeof flags[flag] === "string" ? flags[flag].trim() : undefined);
  const roleDrivers = readGoalRoleDrivers(flags);
  const shared = {
    rootDir,
    provider: chosen.deliveryProvider,
    maxRuns24h: chosen.maxRuns24h,
    maxCost24hUsd: chosen.maxCost24hUsd,
    runOptions: {
      driverId: text("driver") as FactoryDriverId | undefined,
      roleDrivers: Object.keys(roleDrivers).length > 0 ? roleDrivers : undefined,
      preset: text("preset") as FactoryPresetId | undefined,
      model: typeof flags.model === "string" ? parseRoleFlag("--model", flags.model) : undefined,
      effort: typeof flags.effort === "string" ? parseRoleFlag("--effort", flags.effort) : undefined,
      ...readContainmentFlags(flags),
    },
    onEvent: (msg: string) => (on.json ? console.error(msg) : console.log(msg)),
  };
  const captureAndScrubSecret = (envName: string): string => {
    const secret = readWebhookSecret(envName);
    // Remove webhook secret from process.env immediately so spawned worker/tool subprocesses can never inherit it
    delete process.env[envName];
    return secret;
  };
  if (subcommand === "watch") {
    const server = startGoalWatchServer({ ...shared, secret: captureAndScrubSecret(chosen.secretEnv!), host: chosen.watchHost, port: chosen.watchPort });
    shared.onEvent(`Waiting for merged and closed pull requests at ${server.url} (this computer only). Ctrl+C ends it.`);
    await new Promise<void>((resolve, reject) => {
      let isStopping = false;
      const shutdown = () => {
        if (isStopping) process.exit(130); // Asked twice: whatever still runs is settled by the next run
        isStopping = true;
        shared.onEvent("Stopping. The goal that runs now goes on to its end; press Ctrl+C again to leave at once.");
        server.stop().then(resolve, reject);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
    return;
  }

  const source = text("event")!;
  const rawBody = await readBounded(source === "-" ? Bun.stdin.stream() : Bun.file(source).stream());
  if (!rawBody) throw new Error(`The event is larger than ${MAX_WAKEUP_BODY_BYTES} bytes.`);
  const result = await handleGoalWakeEvent({
    ...shared,
    rawBody,
    eventType: text("event-type"),
    deliveryId: text("delivery-id"),
    signature: text("signature"),
    token: typeof flags.token === "string" ? flags.token : undefined,
    secret: chosen.secretEnv === undefined ? undefined : captureAndScrubSecret(chosen.secretEnv),
    dryRun: on["dry-run"],
  });
  if (on.json) console.log(JSON.stringify(result, null, 2));
  else {
    for (const goalId of result.unreadableGoals) console.error(`The database of goal '${goalId}' cannot be read, so nobody knows whether it waits for this event.`);
    if (result.goals.length === 0) console.log(`Nothing to wake: ${result.reason ?? "no goal waits for this event"}`);
    for (const goal of result.goals) console.log(`Goal '${goal.goalId}'${goal.groupId ? ` (group ${goal.groupId})` : ""} -> ${goal.outcome}${goal.status ? ` [${goal.status}]` : ""}${goal.detail ? `: ${goal.detail}` : ""}`);
  }
  if (result.goals.some((goal) => goal.outcome === "released")) process.exit(1); // Whoever sent it has to send it again
}

function readProjectIdReadonly(rootDir: string): string {
  const cfgPath = resolveConfinedNoSymlink(rootDir, ".sdd/config.yaml", "project config");
  const fd = fs.openSync(cfgPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let raw: string;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Project config '.sdd/config.yaml' is not a regular file.");
    raw = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  const parsed = Bun.YAML.parse(raw) as { project?: { id?: unknown } } | null;
  const id = typeof parsed?.project?.id === "string" ? parsed.project.id.trim() : "";
  if (!id) throw new Error("Missing project.id in '.sdd/config.yaml'.");
  return id;
}

async function main() {
  const { command, subcommand, positionals, flags } = parseArgs(process.argv.slice(2));
  if (command === "observe") setObserveProgram({ name: "sdd observe", command: (args) => commandHint(`bun src/cli.ts observe ${args}`) });
  // For the `Stop` hook of Claude Code. Before anything that can fail, because it may never do that
  if (command === "observe" && subcommand === "hook") await runObserveHook({ cwd: process.cwd() });
  const flagProblems = findFlagProblems(command, flags, positionals);
  if (flagProblems.length > 0) {
    for (const problem of flagProblems) console.error(problem);
    console.error(commandHint("Run `bun src/cli.ts help` to see the options of each command."));
    process.exit(1);
  }
  // All three write files for a person. Everything else of these two commands only reads
  const writesForPerson =
    (command === "goal" && subcommand === "board" && flags.write !== undefined) ||
    (command === "factory" && subcommand === "garden" && (flags["propose-rules"] !== undefined || flags["emit-plan"] !== undefined));
  const refusal = flags.help || flags.h ? null : refuseAgent(command, subcommand, process.env, writesForPerson);
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }
  if (flags.version || command === "version") {
    console.log(frameworkBuild());
    return;
  }
  if (command === "mcp") {
    process.exit(await runBundledMcpServer(process.argv.slice(3)));
  }
  // Works in any repository, so before a project is looked for
  if (command === "observe" && !flags.help && !flags.h) {
    const textOf = (flag: string) => (typeof flags[flag] === "string" ? flags[flag] : undefined);
    console.log(runObserve(positionals.slice(1), { cwd: process.cwd(), path: textOf("path"), source: textOf("source") }));
    return;
  }
  // These start no program that needs `sdd`, and commands that only read leave nothing in the global state folder
  const isDryRun = command === "goal" && (subcommand === "wake" || subcommand === "resolve") && (flags["dry-run"] === true || flags["dry-run"] === "true");
  const onlyReads = isDryRun || (command === "goal" && ["scorecard", "digest", "mine", "dossier", "status", "resolvers"].includes(subcommand ?? "")) || (command === "goal" && subcommand === "board" && flags.write === undefined) || (command === "factory" && subcommand === "ui" && !flags.control);
  if (!onlyReads) putSddOnPath();
  const rawCwd = process.cwd();
  const rootFlag = typeof flags.root === "string" ? flags.root : undefined;
  const resolvedProject = resolveActiveProjectRoot({ rootFlag, cwd: rawCwd });
  const rootDir = resolvedProject.rootDir;
  const upstreamRoot = rootFlag ?? rawCwd;
  const initiativeId = typeof flags.initiative === "string" ? normalizeInitiativeId(flags.initiative) : undefined;

  if (command === "help" || flags.help || flags.h) {
    printHelp();
    return;
  }

  if (command === "goal") {
    const goalId = typeof flags.id === "string" ? flags.id.trim() : positionals[2]?.trim() ?? "";
    if (!subcommand || !["init", "plan", "run", "resume", "status", "dossier", "approve", "reopen", "steer", "scorecard", "digest", "mine", "board", "wake", "watch", "resolvers", "resolve"].includes(subcommand)) {
      console.error("Usage: sdd goal <init|plan|run|resume|status|dossier|approve|reopen|steer> --id <goal-id> [options]\n       sdd goal <scorecard|digest|mine|board> [--days <n>] [--json]\n       sdd goal wake --event <file|-> | sdd goal watch --secret-env <NAME>\n       sdd goal resolvers [--json] | sdd goal resolve --id <goal-id> [--resolver <id>] [--dry-run] [--json]");
      process.exit(1);
    }
    // About all goals of the project. A switch that the command does not have is an error: it would look as if it had done something
    const belongsTo: Record<string, string[]> = { days: ["scorecard", "digest", "mine", "board"], "queue-ablations": ["scorecard"], "ablate-all": ["scorecard"], "write-inbox": ["mine"] };
    for (const [flag, commands] of Object.entries(belongsTo)) {
      if (Object.hasOwn(flags, flag) && !commands.includes(subcommand)) throw new Error(`--${flag} is not for 'sdd goal ${subcommand}', only for: ${commands.map((name) => `sdd goal ${name}`).join(", ")}.`);
    }
    if (subcommand === "scorecard" || subcommand === "digest" || subcommand === "mine") {
      if (goalId) throw new Error(`'sdd goal ${subcommand}' is about all goals of the project, so it takes no goal id ('${goalId}').`);
      const { days = subcommand === "digest" ? 1 : 30 } = readGoalFlags(flags);
      const switches = readGoalSwitches(flags);
      const scope = { rootDir, projectId: readProjectIdReadonly(rootDir), days };
      if (subcommand === "digest") {
        const digest = buildShiftDigest(scope);
        console.log(switches.json ? JSON.stringify(digest, null, 2) : renderShiftDigest(digest));
        return;
      }
      if (subcommand === "mine") {
        const mined = mineGoalFriction({ ...scope, writeInbox: switches["write-inbox"] });
        const text = switches.json ? JSON.stringify(mined, null, 2) : renderFrictionMining(mined, switches["write-inbox"]);
        if (text) console.log(text);
        return;
      }
      const frameworkRoot = presentFrameworkRoot(rootDir);
      const scorecard = buildGoalScorecard({ ...scope, frameworkRoot, forceAblation: switches["ablate-all"] });
      if (switches["queue-ablations"] && !frameworkRoot) throw new Error("--queue-ablations needs the framework's own repository around the project, because the inbox is there. Nothing was written.");
      const queue = switches["queue-ablations"] && frameworkRoot ? queueAblations(frameworkRoot, scorecard.ablation) : null;
      if (switches.json) console.log(JSON.stringify(queue ? { ...scorecard, queue } : scorecard, null, 2));
      else {
        console.log(renderGoalScorecard(scorecard));
        if (queue) console.log(`\nInbox: ${queue.queued.length} new, ${queue.alreadyThere} there already. The default models of today are recorded.`);
      }
      return;
    }
    if (subcommand === "board") {
      if (goalId) throw new Error(`'sdd goal board' is about all goals of the project, so it takes no goal id ('${goalId}').`);
      const board = buildGoalBoard({ rootDir, projectId: readProjectIdReadonly(rootDir), days: readGoalFlags(flags).days });
      const written = typeof flags.write === "string" ? writeGoalBoard(rootDir, flags.write, board) : null;
      if (readGoalSwitches(flags).json) console.log(JSON.stringify(board, null, 2));
      else console.log(written ? `Wrote the goal board: ${written}` : renderGoalBoard(board));
      return;
    }
    if (subcommand === "resolvers") {
      const listed = listResolvers(rootDir);
      console.log(readGoalSwitches(flags).json ? JSON.stringify(listed, null, 2) : renderResolvers(listed));
      if (listed.resolvers.some((resolver) => resolver.problem)) process.exit(1);
      return;
    }
    if (subcommand === "wake" || subcommand === "watch") {
      await runWakeupCommand(subcommand, rootDir, flags);
      return;
    }
    if (!goalId) {
      console.error(`Missing goal id: pass --id <goal-id> for 'sdd goal ${subcommand}'.`);
      process.exit(1);
    }
    const chosen = readGoalFlags(flags);
    const on = readGoalSwitches(flags);
    if (subcommand === "resolve") {
      const answers = await resolveForOperator({ rootDir, goalId, resolver: typeof flags.resolver === "string" ? flags.resolver.trim() : undefined, dryRun: on["dry-run"] });
      console.log(on.json ? JSON.stringify(answers, null, 2) : renderResolverAnswers(answers, on["dry-run"]));
      if (answers.some((answer) => answer.error !== null)) process.exit(1);
      return;
    }
    const approveGateId = subcommand === "approve" ? ((typeof flags.gate === "string" ? flags.gate.trim() : "") || LOCAL_HANDOFF_GATE_ID) : undefined;
    if (chosen.allowLockfileHashes && !(subcommand === "approve" && approveGateId === OSS_GATE_ID)) {
      throw new Error(`--allow-lockfile-hash is part of an approval: sdd goal approve --id ${goalId} --gate ${OSS_GATE_ID} --allow-lockfile-hash <path>=<sha256>`);
    }
    if (chosen.expiresInHours !== undefined && !(subcommand === "approve" && (approveGateId === OPEN_PR_GATE_ID || approveGateId === LOCAL_HANDOFF_GATE_ID))) {
      throw new Error(`--expires-in is part of an approval that lets a candidate leave: sdd goal approve --id ${goalId} --gate <${OPEN_PR_GATE_ID}|${LOCAL_HANDOFF_GATE_ID}> --expires-in <hours>`);
    }
    const remote = typeof flags.remote === "string" ? flags.remote.trim() : undefined;

    if (subcommand === "init") {
      const title = typeof flags.title === "string" ? flags.title : goalId;
      const goalText = typeof flags.goal === "string" ? flags.goal : title;
      const created = initGoalScaffold(rootDir, {
        id: goalId,
        title,
        goal: goalText,
        baseBranch: typeof flags.base === "string" ? flags.base : undefined,
        maxCostUsd: chosen.maxCostUsd,
      });
      console.log(`Initialized goal '${goalId}': ${path.relative(rootDir, created.specPath)}`);
      console.log(`Next: draft a plan with 'sdd goal plan --id ${goalId} --architect' (or bind checks directly with '--command "<argv>"')`);
      return;
    }

    if (subcommand === "plan") {
      if (on.architect) {
        const driverId = typeof flags.driver === "string" ? (flags.driver as FactoryDriverId) : undefined;
        const models = {
          preset: typeof flags.preset === "string" ? (flags.preset as FactoryPresetId) : undefined,
          model: typeof flags.model === "string" ? parseRoleFlag("--model", flags.model) : undefined,
          effort: typeof flags.effort === "string" ? parseRoleFlag("--effort", flags.effort) : undefined,
        };
        const planned = await planGoalWithArchitect({
          rootDir,
          goalId,
          driverId,
          ...models,
          maxCostUsd: chosen.maxCostUsd,
          unattended: on.unattended,
          maxRuns24h: chosen.maxRuns24h,
          maxCost24hUsd: chosen.maxCost24hUsd,
          ...readContainmentFlags(flags),
          deliveryMode: chosen.deliveryMode,
          deliveryProvider: chosen.deliveryProvider,
          remote,
          onEvent: (msg) => (on.json ? console.error(msg) : console.log(msg)),
        });
        const estimates = estimateGroups(loadProject(rootDir), loadGoalSpecOnly(rootDir, goalId).spec, planned.drafts.executionPlan.groups, {
          driverId,
          ...models,
          roleDrivers: readGoalRoleDrivers(flags),
        });
        if (on.json) {
          console.log(JSON.stringify({ ...planned, estimates }, null, 2));
        } else {
          console.log(formatDraftedPlan(goalId, planned.drafts, estimates, describeResolvers(loadGoalSpecOnly(rootDir, goalId).spec, planned.drafts.executionPlan.groups, rootDir)));
          console.log(`\nNext: inspect drafts and approve with 'sdd goal approve --id ${goalId} --gate ${PLAN_GATE_ID} --actor <name>'`);
        }
        return;
      }

      const rawCmd = typeof flags.command === "string" ? flags.command.trim() : "";
      if (!rawCmd) {
        console.error(`Pass --command "<cmd>" to bind verification checks for goal '${goalId}'.`);
        process.exit(1);
      }
      assertGoalExists(rootDir, goalId);
      // Locked before goal.yaml is read and checkers are pinned, so what is saved belongs to one state of both (Finding #2)
      const store = new GoalStore(rootDir, loadProject(rootDir).config.project.id, goalId);
      const lock = store.acquireOwnerLock();
      try {
        const phase = store.getRun(goalId)?.deliveryPhase ?? "none";
        if (phase !== "none") throw new Error(`Goal '${goalId}' is being delivered (${phase}), so its checks cannot change.${phase === "pr_open" ? ` To deliver something else: sdd goal reopen ${goalId}` : ""}`);
        // Load only goal.yaml so replanning works cleanly even when an older verification_plan.yaml is stale (Finding #8)
        const base = loadGoalSpecOnly(rootDir, goalId);
        const parsedArgv = parseCommandArgs(rawCmd);
        const explicitPinList = typeof flags.pin === "string" ? flags.pin.split(",").map((s) => s.trim()).filter(Boolean) : [];
        // Auto-discover repo file arguments (e.g. tests/foo.test.ts) if --pin is omitted so automated bindings are always pinned
        const autoPinList =
          explicitPinList.length > 0
            ? explicitPinList
            : parsedArgv.slice(1).filter((arg) => {
                if (arg.startsWith("-")) return false;
                const abs = path.resolve(rootDir, arg);
                return abs.startsWith(path.resolve(rootDir) + path.sep) && fs.existsSync(abs) && fs.statSync(abs).isFile();
              });
        const pinned = autoPinList.length > 0 ? pinCheckerBlobs(rootDir, autoPinList) : undefined;
        const testIds = typeof flags["test-ids"] === "string"
          ? flags["test-ids"].split(",").map((s) => s.trim()).filter(Boolean)
          : undefined;
        const actor = typeof flags.actor === "string" ? flags.actor : (process.env.USER ?? "human");
        const nowIso = new Date().toISOString();
        const explicitReporterKind = typeof flags["reporter-kind"] === "string" ? (flags["reporter-kind"].trim() as StructuredReporterKind) : undefined;
        const explicitReporterOut = typeof flags["reporter-out"] === "string" ? flags["reporter-out"].trim() : undefined;

        const bindings = base.spec.expected_outcomes.map((o) => {
          const needsReporter =
            o.verification_kind === "test" ||
            o.verification_kind === "qa_browser" ||
            o.verification_kind === "metric" ||
            o.verification_kind === "data_reconcile";
          const reporterKind: StructuredReporterKind | undefined = explicitReporterKind ?? (needsReporter ? "bun-junit" : undefined);
          const reporterOut = explicitReporterOut ?? (needsReporter ? `.sdd/audit/goal-${goalId}-${o.id.toLowerCase()}.xml` : undefined);
          const isBunTest = parsedArgv[0] === "bun" && parsedArgv[1] === "test";
          const hasReporterFlag = parsedArgv.some((a) => a.startsWith("--reporter"));
          const effectiveArgv =
            reporterKind === "bun-junit" && reporterOut && isBunTest && !hasReporterFlag
              ? [...parsedArgv, "--reporter=junit", `--reporter-outfile=${reporterOut}`]
              : parsedArgv;
          return {
            outcome_id: o.id,
            verification_kind: o.verification_kind,
            ...(o.verification_kind !== "human_signoff" ? { argv: effectiveArgv } : {}),
            ...(testIds && testIds.length > 0 ? { test_ids: testIds } : {}),
            ...(reporterKind && reporterOut ? { reporter: { kind: reporterKind, output_path: reporterOut } } : {}),
            ...(pinned ? { pinned_checkers: pinned } : {}),
            ...(o.assertions && o.assertions.length > 0 ? { assertions: o.assertions } : {}),
            ...(o.fixture_constraints && o.fixture_constraints.length > 0 ? { fixture_constraints: o.fixture_constraints } : {}),
            ...(o.min_tests_executed !== undefined ? { min_tests_executed: o.min_tests_executed } : {}),
            ...(o.metric ? { metric: o.metric } : {}),
            ...(o.cacheable_by_tree !== undefined ? { cacheable_by_tree: o.cacheable_by_tree } : {}),
            human_approved: true,
            approved_by: actor,
            approved_at: nowIso,
          };
        });
        const saved = saveVerificationPlan(rootDir, goalId, bindings);
        console.log(`Saved pinned verification plan (${saved.verificationPlanSha.slice(0, 12)}): ${path.relative(rootDir, saved.verificationPlanPath)}`);
      } finally {
        lock.release();
        store.close();
      }
      return;
    }

    if (subcommand === "status") {
      const st = getGoalStatus(rootDir, goalId);
      if (on.json) {
        console.log(JSON.stringify(st, null, 2));
        return;
      }
      if (!st.run) {
        console.log(`Goal '${goalId}': not started yet.`);
        return;
      }
      console.log(`Goal '${goalId}' [${st.run.status}] run=${st.run.runId}${st.run.deliveryPhase && st.run.deliveryPhase !== "none" ? ` delivery=${st.run.deliveryPhase}` : ""}`);
      if (st.run.candidateSha) console.log(`  candidate: ${st.run.candidateSha.slice(0, 12)} (tree=${st.run.candidateTreeSha?.slice(0, 12) ?? "-"})`);
      if (st.run.prUrl) console.log(`  pr: #${st.run.prId ?? ""} ${st.run.prUrl}`);
      console.log(`  spend: $${st.run.spentUsd.toFixed(2)}${st.run.limitUsd !== null ? ` / $${st.run.limitUsd.toFixed(2)}` : ""} | repairs: ${st.run.repairsUsed}${st.maxParallelGroups > 1 ? ` | groups at once: up to ${st.maxParallelGroups}` : ""}`);
      if (st.run.problemDetail) console.log(`  note: ${st.run.problemDetail}`);
      for (const g of st.groups) {
        if (st.run.deliveryMode === "mode_a_prs") {
          for (const line of describeGroupDelivery(g)) console.log(line);
          continue;
        }
        console.log(`  group ${g.groupId} [${g.engine}]: ${g.status}${g.headSha ? ` @ ${g.headSha.slice(0, 8)}` : ""}${g.branchName ? ` on ${g.branchName}, not merged into the goal yet` : ""}`);
      }
      for (const p of st.proofs) {
        console.log(`  outcome ${p.outcomeId}: ${p.verdict}${p.reusedFromCache ? " (cached tree)" : ""}${p.details.isolationIdentity ? ` (in a container, network: ${String(p.details.networkEnforcement)})` : ""} — ${p.summary}`);
      }
      for (const line of describeApprovalEnds(st.approvals)) console.log(line);
      for (const line of describeOversight(st)) console.log(line);
      for (const line of summarizeEscalation(buildEscalationDossier({ rootDir, projectId: readProjectIdReadonly(rootDir), goalId }))) console.log(line);
      return;
    }

    // Reads and nothing else: no lock, no upgrade of the database, no folder. So it also works while the goal runs
    if (subcommand === "dossier") {
      assertGoalExists(rootDir, goalId);
      const dossier = buildEscalationDossier({ rootDir, projectId: readProjectIdReadonly(rootDir), goalId });
      console.log(on.json ? JSON.stringify(dossier, null, 2) : renderEscalationDossier(dossier));
      if (dossier.state === "unreadable") process.exit(1);
      return;
    }

    if (subcommand === "approve") {
      const gateId = approveGateId!;
      const actor = typeof flags.actor === "string" && flags.actor.trim() ? flags.actor.trim() : (process.env.USER ?? "human");
      if (gateId === PLAN_GATE_ID) {
        const promoted = await approveGoalPlan({
          rootDir,
          goalId,
          actor,
          notes: typeof flags.note === "string" ? flags.note : undefined,
          ackBaselinePass: on["ack-baseline-pass"],
          allowPinUpdate: on["allow-pin-update"],
          ...readContainmentFlags(flags),
        });
        console.log(`Approved plan (${promoted.approval.executionPlanSha.slice(0, 12)}) for '${goalId}' rev=${promoted.run.planRevision} by ${promoted.approval.actor}.`);
        const resolvers = describeResolvers(loadGoalSpecOnly(rootDir, goalId).spec, promoted.executionPlan.groups, rootDir);
        if (resolvers.length > 0) console.log(["This computer may ask these external resolvers for it now:", ...formatResolvers(resolvers)].join("\n"));
        return;
      }
      if (gateId === OSS_GATE_ID) {
        const allowedManifestFiles =
          typeof flags["allow-manifests"] === "string"
            ? flags["allow-manifests"].split(",").map((s) => s.trim()).filter(Boolean)
            : undefined;
        const rec = approveGoalOssAdoption({
          rootDir,
          goalId,
          actor,
          allowedManifestFiles,
          allowLockfileHashes: chosen.allowLockfileHashes,
          notes: typeof flags.note === "string" ? flags.note : undefined,
        });
        console.log(`Recorded SQLite OSS approval #${rec.id} for '${goalId}' plan=${rec.executionPlanSha.slice(0, 12)} by ${rec.actor}.`);
        for (const [file, sha256] of Object.entries(chosen.allowLockfileHashes ?? {})) console.log(`  lockfile ${file}: only with SHA-256 ${sha256}`);
        return;
      }
      const rec = approveGoalGate({
        rootDir,
        goalId,
        gateId,
        actor,
        groupId: chosen.groupId,
        notes: typeof flags.note === "string" ? flags.note : undefined,
        expiresInHours: chosen.expiresInHours,
        expectSha: chosen.expectSha,
        deliveryProvider: chosen.deliveryProvider,
        remote,
      });
      console.log(`Recorded SQLite approval #${rec.id} for '${goalId}' gate=${rec.gateId}${rec.groupId ? ` group=${rec.groupId}` : ""} candidate=${rec.candidateSha.slice(0, 12)} by ${rec.actor}${rec.expiresAt ? `, counts until ${rec.expiresAt}` : ""}.`);
      return;
    }

    if (subcommand === "reopen") {
      const run = reopenGoalDelivery({ rootDir, goalId, groupId: chosen.groupId, deliveryProvider: chosen.deliveryProvider, remote });
      console.log(on.json ? JSON.stringify(run, null, 2) : `Goal '${goalId}' -> ${run.status}. ${run.problemDetail ?? ""}`.trim());
      return;
    }

    if (subcommand === "steer") {
      if (typeof flags.note !== "string") {
        console.error(`Missing guidance: sdd goal steer ${goalId} --note "<guidance>" [--group <groupId>]`);
        process.exit(1);
      }
      const saved = steerGoal({ rootDir, goalId, note: flags.note, groupId: chosen.groupId, actor: typeof flags.actor === "string" ? flags.actor : undefined });
      if (on.json) console.log(JSON.stringify(saved, null, 2));
      else console.log(`Saved note #${saved.id} for ${saved.groupId ? `group '${saved.groupId}'` : "the whole goal"} of '${goalId}' by ${saved.actor}. The next agent that builds gets it: sdd goal resume ${goalId}`);
      return;
    }

    // run | resume
    const roleDrivers = readGoalRoleDrivers(flags);
    const res = await runGoal({
      rootDir,
      goalId,
      driverId: typeof flags.driver === "string" ? (flags.driver as FactoryDriverId) : undefined,
      roleDrivers: Object.keys(roleDrivers).length > 0 ? roleDrivers : undefined,
      preset: typeof flags.preset === "string" ? (flags.preset as FactoryPresetId) : undefined,
      model: typeof flags.model === "string" ? parseRoleFlag("--model", flags.model) : undefined,
      effort: typeof flags.effort === "string" ? parseRoleFlag("--effort", flags.effort) : undefined,
      ...chosen,
      remote,
      allowSameVendorReview: on["allow-same-vendor-review"],
      noProofCache: on["no-proof-cache"],
      unattended: on.unattended,
      // Left out it says nothing, so goal.yaml decides
      autoResolveConflicts: flags["auto-resolve-conflicts"] === undefined ? undefined : on["auto-resolve-conflicts"],
      reviewTieBreaker: readTieBreakerFlag(flags),
      onEvent: (msg) => (on.json ? console.error(msg) : console.log(msg)),
    });

    if (on.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Goal '${goalId}' -> ${res.run.status} (candidate=${res.run.candidateSha?.slice(0, 12) ?? "-"}, spend=$${res.run.spentUsd.toFixed(2)})`);
      if (res.run.problemDetail) console.log(`Detail: ${res.run.problemDetail}`);
    }
    // A goal with a PR for each group has no status for "waits for an approval": there is no problem then
    const waitsForApproval = res.run.deliveryMode === "mode_a_prs" && res.run.status === "WAITING_FOR_HUMAN" && !res.run.problemCode;
    if (res.unattendedRefusal || (!waitsForApproval && !["VERIFIED", "HANDED_OFF", "PR_OPEN", "DELIVERED"].includes(res.run.status))) process.exit(1);
    return;
  }

  if (command === "onboard") {
    if (flags["init-template"]) {
      const dest = typeof flags["init-template"] === "string" ? flags["init-template"] : "onboard.yaml";
      const written = writeOnboardTemplate(rawCwd, dest);
      console.log(`Created declarative onboarding template: ${path.relative(rawCwd, written) || written}`);
      console.log(`\nNext steps:`);
      console.log(`  1. Edit ${path.relative(rawCwd, written) || written} (domain, name or target, packs, runtimes, requirements_file)`);
      console.log(commandHint(`  2. Run: bun run onboard -- --from ${path.relative(rawCwd, written) || written}`));
      return;
    }

    const factoryOverrides: NonNullable<OnboardManifest["factory"]> = {};
    if (typeof flags.factory === "string") factoryOverrides.mode = flags.factory as FactoryMode;
    if (typeof flags.driver === "string") factoryOverrides.driver = flags.driver as FactoryDriverId;
    if (typeof flags["reviewer-driver"] === "string") factoryOverrides.reviewer_driver = flags["reviewer-driver"] as FactoryDriverId;
    if (typeof flags.rung === "string") factoryOverrides.autonomy_rung = flags.rung as AutonomyRung;
    if (typeof flags.vcs === "string") factoryOverrides.vcs = flags.vcs as VcsProviderId;
    if (typeof flags.preset === "string") factoryOverrides.preset = flags.preset as FactoryPresetId;
    if (flags["skill-scout"]) factoryOverrides.skill_scout = true;
    if (flags["self-improve"]) factoryOverrides.self_improve = true;

    const overrides: Partial<OnboardManifest> = {};
    if (typeof flags.domain === "string") overrides.domain = flags.domain;
    if (typeof flags.name === "string") overrides.name = flags.name;
    if (typeof flags.target === "string") overrides.target = flags.target;
    if (typeof flags.title === "string") overrides.title = flags.title;
    if (typeof flags.type === "string") overrides.project_type = flags.type;
    if (typeof flags.profile === "string") overrides.governance_profile = flags.profile as GovernanceProfile;
    if (typeof flags.packs === "string") {
      const parsedPacks = flags.packs.trim() === "none" ? [] : parseListFlag<string>(flags.packs);
      if (Array.isArray(parsedPacks)) overrides.packs = parsedPacks;
    }
    if (typeof flags.runtimes === "string") {
      const parsedRt = parseRuntimeListFlag(flags.runtimes);
      if (parsedRt) overrides.runtimes = parsedRt;
    }
    if (typeof flags["spec-engine"] === "string") overrides.spec_engine = flags["spec-engine"] as SpecEngineId;
    if (typeof flags["context-graph"] === "string") overrides.context_graph = flags["context-graph"] as ContextGraphProviderId;
    if (typeof flags.requirements === "string") overrides.requirements_file = flags.requirements;
    if (typeof flags.goal === "string") overrides.goal = flags.goal;
    if (flags["install-hook"]) overrides.install_secret_hook = true;
    if (flags.use) overrides.set_active_project = true;
    if (flags.force) overrides.force = true;
    if (Object.keys(factoryOverrides).length > 0) overrides.factory = factoryOverrides;

    const fromFile = typeof flags.from === "string" ? flags.from : undefined;
    // `sdd onboard` inside a repository means that repository
    if (!fromFile && !overrides.name && !overrides.target && !isInsideFramework(rawCwd)) overrides.target = ".";
    if (!fromFile && !overrides.name && !overrides.target) {
      console.error(
        commandHint(`Usage:\n` +
          `  bun run onboard -- --init-template [onboard.yaml]\n` +
          `  bun run onboard -- --from <onboard.yaml> [--force] [--use]\n` +
          `  bun run onboard -- --domain <domain> --name <slug> [--packs data-engineering,open-data-product] [--requirements brief.md]\n` +
          `  bun run onboard -- --target /path/to/existing-repo [--packs backend-api] [--requirements brief.md]`),
      );
      process.exit(1);
    }

    const manifest = fromFile ? loadOnboardManifest(path.resolve(rawCwd, fromFile), overrides) : overrides;
    const res = onboardProject(rawCwd, manifest, {
      dryRun: Boolean(flags["dry-run"]),
      replaceExisting: Boolean(flags["replace-existing"]),
    });

    if (res.dryRun) {
      const added = [...res.scaffolded.filter((p) => !res.backedUp.includes(p)), ...res.compiled.created];
      console.log(`Dry run for ${res.targetDir}: nothing was written.`);
      console.log(`  Would create      : ${added.length} file(s)`);
      for (const dir of summarizeByTopLevel(added)) console.log(`      ${dir}`);
      printFileOutcome({ ...res.compiled, backedUp: res.backedUp }, true);
      return;
    }

    console.log(`Onboarded SDD Forge project: ${res.projectId} (${res.title})`);
    console.log(`  Mode              : ${res.mode}`);
    console.log(`  Target Directory  : ${res.targetDir}`);
    console.log(`  Domain Packs      : ${res.packs.join(", ") || "none"}`);
    if (res.packs.length === 0) {
      const looksLikeData = res.dataSignals.length > 0 ? `This looks like a data project (${res.dataSignals.join(", ")}). ` : "";
      console.log(commandHint(`                      ${looksLikeData}Rules for data products, APIs and infrastructure: bun src/cli.ts stack --packs <${DOMAIN_PACKS.join("|")}>`));
    }
    console.log(`  Test Command      : ${res.testCommand ?? "not found; set test_runner.command in .sdd/tools.yaml. Without it no tests run before reviews, and a person has to approve every merge"}`);
    console.log(
      `  Compiled Files    : ${res.compiled.totalFiles} projection file(s) [runtimes=${res.compiled.selectedRuntimes.join(",")}, ok=${res.compiled.ok}]`,
    );
    console.log(
      `  Typed Schemas     : ${res.schemaValidation.ok ? "PASS" : "FAIL"} (${res.schemaValidation.filesChecked} .sdd/*.yaml file(s))`,
    );
    if (res.odpsPath) console.log(`  Data Contracts    : ${res.odpsPath} & ${res.odcsPath}`);
    if (res.secretHookInstalled) console.log(`  Secret Hook       : Installed (.git/hooks/pre-commit)`);
    printFileOutcome({ ...res.compiled, backedUp: res.backedUp, backupDir: res.backupDir });
    if (res.activeProjectUpdated) console.log(`  Active Project    : Switched .sdd/workspace.yaml -> ${res.relativeTarget}`);

    const installedTools = res.prereqs.filter((p) => p.installed).map((p) => p.tool);
    const missingTools = res.prereqs.filter((p) => !p.installed).map((p) => p.tool);
    console.log(`  Prereqs Installed : ${installedTools.join(", ") || "none"}`);
    if (missingTools.length > 0) {
      console.log(`  Optional Missing  : ${missingTools.join(", ")} (see ${res.onboardingGuidePath})`);
    }

    const isHere = !path.relative(res.targetDir, rawCwd).startsWith("..");
    const rootArg = res.mode !== "external-repo" ? ` --root ${res.relativeTarget}` : isHere ? "" : ` --root "${res.targetDir}"`;
    console.log(`\nWhere to drop files & Next commands:`);
    console.log(`  1. Requirements   : ${res.requirementsPath} (drop any *.md requirements briefs in inputs/)`);
    console.log(commandHint(`  2. Product Skills : ${path.join(res.relativeTarget, ".sdd/skills/").replaceAll(path.sep, "/")} (or run \`bun run skills scout${rootArg}\`)`));
    console.log(`  3. Tools & MCPs   : ${path.join(res.relativeTarget, ".sdd/tools.yaml").replaceAll(path.sep, "/")}`);
    console.log(`  4. Full Guide     : ${res.onboardingGuidePath}`);
    console.log(`  5. A Small Fix    : ${fixCommand(`"<what to fix>"${rootArg}`)}`);
    console.log(`  6. Something Big  : open in your coding agent & run /sdd-start, OR:`);
    console.log(commandHint(`                      bun run factory run -- --yes${rootArg}`));
    return;
  }

  if (command === "project") {
    const action = subcommand ?? "list";
    if (action === "list") {
      const projects = discoverProjects(rawCwd);
      console.log(`Active Project: ${resolvedProject.rootDir} (source: ${resolvedProject.source})`);
      console.log(`\nDiscovered Data Products & SDD Projects (${projects.length}):`);
      for (const p of projects) {
        const mark = p.active ? "*" : " ";
        const domTag = p.domain ? `[domain:${p.domain}] ` : "";
        console.log(`  ${mark} ${domTag}${p.relPath} — ${p.id} (${p.name})`);
      }
      console.log(commandHint(`\nSwitch: bun run project use <path> | Create: bun run project new --domain <domain> --name <product> | Reset: bun run project reset`));
      return;
    }
    if (action === "new") {
      const domain = typeof flags.domain === "string" ? flags.domain : "";
      const name = typeof flags.name === "string" ? flags.name : "";
      const title = typeof flags.title === "string" ? flags.title : undefined;
      if (!domain || !name) {
        console.error(commandHint('Usage: bun run project new --domain <domain> --name <product> [--title "<title>"]'));
        process.exit(1);
      }
      const created = scaffoldDataProduct(rawCwd, { domain, name, title });
      console.log(`Scaffolded Data Product '${created.productId}' in domain '${created.domain}':`);
      console.log(`  - Path : ${created.relPath}`);
      console.log(`  - ODPS : ${created.odpsPath}`);
      console.log(`  - ODCS : ${created.odcsPath}`);
      console.log(commandHint(`\nActivate it with: bun run project use ${created.relPath}`));
      return;
    }
    if (action === "use") {
      const target = positionals[2] ?? (typeof flags.path === "string" ? flags.path : "");
      if (!target) {
        console.error(commandHint("Usage: bun run project use <path>  (e.g., bun run project use data-products/commerce/customer-orders)"));
        process.exit(1);
      }
      const res = setActiveProject(rawCwd, target);
      console.log(`Active project set in .sdd/workspace.yaml -> '${res.activeProject}' (${res.projectId}: ${res.projectName})`);
      return;
    }
    if (action === "reset") {
      const cleared = clearActiveProject(rawCwd);
      console.log(
        cleared
          ? "Cleared .sdd/workspace.yaml — CLI now defaults to current working directory."
          : "No .sdd/workspace.yaml set — already using current working directory.",
      );
      return;
    }
    console.error(`Unknown project subcommand: ${action}. Use 'list', 'new', 'use <path>', or 'reset'.`);
    process.exit(1);
  }

  if (command === "initiative") {
    if (subcommand === "list") {
      const items = listInitiatives(rootDir);
      if (items.length === 0) {
        console.log("No initiatives found.");
        return;
      }
      console.log(`Initiatives (${items.length}):`);
      for (const it of items) {
        const mode = it.sharded ? "sharded" : "default";
        console.log(`  - ${it.id} [${mode}] stage=${it.stage} (${it.status}) — ${it.title} (${it.contextPath})`);
      }
      return;
    }
    if (subcommand === "new") {
      const id = typeof flags.id === "string" ? flags.id : "";
      const title = typeof flags.title === "string" ? flags.title : "";
      if (!id || !title) {
        console.error(commandHint('Usage: bun src/cli.ts initiative new --id <slug> --title "<title>" [--root <dir>]'));
        process.exit(1);
      }
      const created = initInitiative(rootDir, { id, title });
      console.log(`Created isolated initiative '${created.id}':`);
      console.log(`  - Context : ${created.contextPath}`);
      console.log(`  - Spec    : ${created.specPath}`);
      console.log(`  - Design  : ${created.designPath}`);
      console.log(`  - Tasks   : ${created.tasksPath}`);
      console.log(`  - Audit   : ${created.auditPath}`);
      console.log(`\nRun commands scoped to this initiative with: --initiative ${created.id}`);
      return;
    }
    console.error(`Unknown initiative subcommand: ${subcommand ?? "(none)"}. Use 'list' or 'new'.`);
    process.exit(1);
  }

  if (command === "fix") {
    await runFixCommand(rootDir, rawCwd, positionals.slice(1), flags);
    return;
  }

  if (command === "models") {
    const project = loadProject(rootDir, { initiativeId });
    const driverId = typeof flags.driver === "string" ? (flags.driver as FactoryDriverId) : (project.config.factory?.driver ?? "claude-cli");
    const run = readModelFlags(flags);
    // With mistakes in the settings there is nothing to look up yet
    if (findModelProblems(project, driverId, run).length === 0) {
      for (const warning of await lookUpLatest(project, driverId, run, { refresh: Boolean(flags.refresh) })) console.error(warning);
    }
    const report = describeModels(project, driverId, run);
    console.log(flags.json ? JSON.stringify(report, null, 2) : formatModels(report));
    if (report.problems.length > 0) process.exit(1);
    return;
  }

  if (command === "estimate" || (command === "cost" && subcommand === "estimate")) {
    const project = loadProject(rootDir, { initiativeId });
    const driverId =
      typeof flags.driver === "string"
        ? (flags.driver as FactoryDriverId)
        : (project.config.factory?.driver ?? "claude-cli");
    const run = readModelFlags(flags);
    await settleModels(project, driverId, run);
    const est = estimateRemainingCost(project, driverId, { ...run, autonomyRung: project.config.factory?.autonomy_rung });
    console.log(flags.json ? JSON.stringify(est, null, 2) : formatEstimate(est));
    return;
  }

  if (command === "cost" && (subcommand === "steps" || subcommand === "now")) {
    const model = typeof flags.model === "string" ? flags.model : undefined;
    try {
      console.log(runStepsCommand(subcommand, { rootDir, sizes: typeof flags.sizes === "string" ? flags.sizes : undefined, model, days: typeof flags.days === "string" ? Number(flags.days) : undefined, json: Boolean(flags.json) }));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    return;
  }

  if (command === "cost") {
    if (subcommand) {
      console.error(commandHint(`Unknown cost command '${subcommand}'. Usage: bun src/cli.ts cost [estimate | steps --sizes small=3,large=1 | now] [--days <n>] [--json]`));
      process.exit(1);
    }
    runCostCommand(rootDir, { json: Boolean(flags.json), days: typeof flags.days === "string" ? Number(flags.days) : undefined, sessions: !flags["no-sessions"] });
    return;
  }

  if (command === "factory") {
    const { qaModeFlag, reviewPhasesFlag, autonomousFlag } = readLoopFlags(flags);

    if (subcommand === "status") {
      const project = loadProject(rootDir, { initiativeId });
      const stack = resolveSelectedStack(project);
      const next = planNextFactoryAction(project, 0, undefined, {
        reviewEveryPhase: reviewPhasesFlag,
        qaMode: qaModeFlag,
        autonomous: autonomousFlag,
      });
      const roleDriversCfg = configuredRoleDrivers(project.config);
      console.log(`Initiative   : ${project.context.initiative.id} (${project.contextPath})`);
      console.log(`Factory Mode : ${stack.factory} (driver: ${project.config.factory?.driver ?? "mock"})`);
      console.log(
        `Loop Controls: autonomous=${autonomousFlag ?? project.config.factory?.autonomous ?? false}, review_every_phase=${reviewPhasesFlag ?? project.config.factory?.review_every_phase ?? false}, qa_mode=${qaModeFlag ?? project.config.factory?.qa_mode ?? "direct"}${Object.keys(roleDriversCfg).length > 0 ? `, role_drivers=${JSON.stringify(roleDriversCfg)}` : ""}`,
      );
      console.log(`Parallelism  : max_parallel_workers=${project.config.factory?.max_parallel_workers ?? 3}, worktrees=${project.config.factory?.worktree_isolation ?? true}, max_fix_cycles=${project.config.factory?.max_fix_cycles ?? DEFAULT_MAX_FIX_CYCLES}`);
      console.log(`Next Action  : ${JSON.stringify(next)}`);
      const activeRuns = readLiveRuns(rootDir);
      if (activeRuns.length > 0) {
        console.log(`\nActive Runs (${activeRuns.length}):`);
        const nowMs = Date.now();
        for (const run of activeRuns) {
          console.log(`  - ${run.runId} (pid=${run.pid}, stage=${run.currentStage})`);
          for (const w of Object.values(run.activeWorkers)) {
            const elapsedSec = Math.max(0, Math.round((nowMs - Date.parse(w.startedAt)) / 1000));
            const actAgoSec = Math.max(0, Math.round((nowMs - Date.parse(w.lastWorkerActivityAt)) / 1000));
            const silenceNote = w.silenceTimeoutMs > 0 ? `, silence_cap=${Math.round(w.silenceTimeoutMs / 1000)}s` : "";
            console.log(
              `      * ${w.role}${w.taskId ? `[${w.taskId}]` : ""} (${w.driver}/${w.model}) elapsed=${elapsedSec}s, last_activity=${actAgoSec}s ago${silenceNote}`,
            );
          }
        }
      }
      maybeEmitDag(rootDir, initiativeId, flags);
      return;
    }

    if (subcommand === "answer") {
      const project = loadProject(rootDir, { initiativeId });
      const openQs = (project.context.discovery?.open_questions ?? []).filter((q) => q.status === "open");
      if (openQs.length === 0) {
        console.log(commandHint("No open questions pending in context.yaml. Ready to run `bun run factory resume`."));
        return;
      }

      const actor = typeof flags.actor === "string" ? flags.actor : "human";
      let answers: Record<string, string> = {};

      if (typeof flags["answers-json"] === "string") {
        const raw = fs.readFileSync(path.resolve(flags["answers-json"]), "utf8");
        answers = JSON.parse(raw) as Record<string, string>;
      } else {
        console.log(`\n=== Open Requirements Questions (${openQs.length}) ===`);
        console.log(`Answer each question below (press Enter to skip a question for now):\n`);
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          for (const q of openQs) {
            console.log(`[${q.id}] (${q.topic ?? "general"}): ${q.question}`);
            const ans = await rl.question("  Your answer: ");
            if (ans.trim()) {
              answers[q.id] = ans.trim();
            }
          }
        } finally {
          rl.close();
        }
      }

      const recorded = recordHumanAnswers(rootDir, answers, { actor, initiativeId });
      console.log(
        `\nRecorded ${recorded.resolvedIds.length} answer(s) as '${actor}' (${recorded.resolvedIds.join(", ") || "none"}). Remaining open: ${recorded.remainingOpen}.`,
      );
      if (recorded.remainingOpen === 0) {
        if (recorded.interviewerGateOk) {
          console.log(`PASS: Interviewer stage gatekeeper verified.`);
        } else {
          console.warn(
            `WARN: Interviewer gatekeeper reported ${recorded.interviewerFailures.length} issue(s): ${recorded.interviewerFailures.join("; ")}`,
          );
        }
        const initFlag = initiativeId ? ` --initiative ${initiativeId}` : "";
        console.log(commandHint(`\nNext step:\n  bun run factory resume --${initFlag}`));
      }
      return;
    }

    if (subcommand === "problems") {
      const days = flags.days === undefined ? 30 : Number(typeof flags.days === "string" && flags.days ? flags.days : "none");
      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        console.error("--days needs a whole number of days, for example --days 90.");
        process.exit(1);
      }
      try {
        const project = loadProject(rootDir, { initiativeId });
        noticeAftermath(rootDir, project);
        console.log(renderProblemSummary(summarizeProblems(rootDir, project, { days })));
      } catch (err) {
        noteCommandError(rootDir, err, "factory");
        // Whatever this command prints may be passed on, and the error can name files and folders
        console.error(commandHint("The settings of this project cannot be read, so there is no summary. `bun src/cli.ts factory status` says why. That text is only for yourself."));
        process.exit(1);
      }
      return;
    }

    if (subcommand === "retro") {
      const project = loadProject(rootDir, { initiativeId });
      noticeAftermath(rootDir, project);
      const retro = buildFactoryRetro(rootDir, project);
      console.log(`=== SDD Factory Operational Retrospective (${project.config.project.id}) ===`);
      console.log(
        `Runs Analyzed : ${retro.runsAnalyzed} | Total Steps: ${retro.totalSteps} | Fix Cycles: ${retro.totalFixCycles}`,
      );
      console.log(
        `Total Spend   : ${retro.totalTokens.toLocaleString("en-US")} tokens | $${retro.totalCostUsd.toFixed(4)} | Cost/Accepted: $${retro.costPerAcceptedArtifactUsd.toFixed(4)} (${retro.acceptedArtifacts} accepted) | Self-Recovery: ${retro.selfRecoveryRate}%`,
      );
      console.log(
        `Token Audit   : re-read/cache share=${retro.tokenEfficiency.reReadSharePct}% | output share=${retro.tokenEfficiency.outputSharePct}% (in=${retro.tokenEfficiency.inputTokens.toLocaleString("en-US")}, cache=${retro.tokenEfficiency.cacheReadTokens.toLocaleString("en-US")}, out=${retro.tokenEfficiency.outputTokens.toLocaleString("en-US")})`,
      );
      if (retro.timeoutBreakdown.silence > 0 || retro.timeoutBreakdown.wall > 0 || retro.timeoutBreakdown.other > 0) {
        console.log(
          `Timeouts      : silence=${retro.timeoutBreakdown.silence} | wall=${retro.timeoutBreakdown.wall} | other=${retro.timeoutBreakdown.other}`,
        );
      }
      if (retro.scheduleHealth) {
        const sh = retro.scheduleHealth;
        console.log(
          `Schedule Log  : [${sh.verdict}] ${sh.loggedRuns} run(s) | no_change=${sh.noChangePct}% (${sh.noChangeCount}) | failed=${sh.failedPct}% (${sh.failedCount}) | drafts=${sh.draftLeftCount}`,
        );
      }
      if (retro.windowMeter) {
        console.log(`Window Meter  : ${retro.windowMeter.note}`);
      }
      if (retro.tokenEfficiency.topExpensiveSteps.length > 0) {
        console.log(`\nTop Expensive Steps (Cost Audit):`);
        for (const s of retro.tokenEfficiency.topExpensiveSteps) {
          console.log(
            `  - [${s.suggestion}] ${s.action} (${s.role}/${s.model}): ${s.totalTokens.toLocaleString("en-US")} tok | $${s.costUsd.toFixed(4)} — ${s.reason}`,
          );
        }
      }
      if (retro.layerBreakdown.length > 0) {
        console.log(`\nFailure Layer Attribution (Harness / Loop / Graph):`);
        for (const l of retro.layerBreakdown) {
          console.log(`  - ${l.layer}: ${l.count}x (primary: ${l.topSubsystem})`);
        }
      }
      if (retro.failureHotspots.length > 0) {
        console.log(`\nTop Failure Hotspots:`);
        for (const h of retro.failureHotspots) {
          console.log(`  - [${h.layer} / ${h.subsystem}] ${h.key} (${h.count}x): ${h.sample}`);
        }
      }
      if (retro.driverSummary.length > 0) {
        console.log(`\nRole / Driver Telemetry:`);
        for (const d of retro.driverSummary) {
          console.log(`  - ${d.role}: calls=${d.calls}, failures=${d.failures}, cost=$${d.costUsd.toFixed(4)}`);
        }
      }
      if (retro.rejectedSamples.length > 0) {
        console.log(`\nRecorded Rejected Approaches (${retro.rejectedApproachCount}):`);
        for (const r of retro.rejectedSamples) {
          console.log(`  - [${r.scope} cycle ${r.cycle}] ${r.approach} -> ${r.reason}`);
        }
      }
      console.log(`\nEvidence-Backed Recommendations:`);
      for (const rec of retro.recommendations) {
        console.log(`  - ${rec}`);
      }
      if (flags.incidents) {
        const recurring = retro.recurringIncidents ?? [];
        const backlog = retro.backlogIncidents ?? [];
        console.log(`\nCross-Run Incident Clusters (recurring=${recurring.length}, backlog=${backlog.length}):`);
        for (const c of recurring) {
          console.log(
            `  - [RECURRING fp=${c.fp}] ${c.failureClass} (${c.distinctRuns} runs / ${c.totalEvents} events, ${c.layer}/${c.subsystem}): ${c.sample}`,
          );
        }
        for (const c of backlog) {
          console.log(
            `  - [BACKLOG fp=${c.fp}] ${c.failureClass} (${c.distinctRuns} run / ${c.totalEvents} events, ${c.layer}/${c.subsystem}): ${c.sample}`,
          );
        }
      }
      if (flags["emit-constraints"]) {
        const minRunsRaw = flags["min-runs"] ? Number(flags["min-runs"]) : undefined;
        const minRuns = minRunsRaw && Number.isFinite(minRunsRaw) && minRunsRaw >= 1 ? Math.floor(minRunsRaw) : undefined;
        const draft = emitPostmortemConstraints(rootDir, project, retro, minRuns ? { minRuns } : undefined);
        console.log(
          `\nEmitted ${draft.upgradeCount} recurring Stage 7 constraint proposal(s) + ${draft.backlogCount} backlog item(s) (min-runs=${draft.minRuns}) -> ${draft.relativePath} (never auto-applied).`,
        );
      }
      return;
    }

    if (subcommand === "inbox") {
      const wsDir = resolveWorkspaceDir(rawCwd, rootFlag, rootDir);
      const text = formatWorkspaceInbox(buildWorkspaceInbox(wsDir), { quiet: Boolean(flags.quiet) });
      if (text) console.log(text);
      return;
    }

    if (subcommand === "fuzz") {
      const project = loadProject(rootDir, { initiativeId });
      const report = runDataProductFuzz(rootDir, project, {
        updateBaseline: Boolean(flags["update-baseline"]),
        strict: Boolean(flags.strict),
      });
      console.log(formatFuzzReport(report));
      if (report.releaseBlocked) {
        process.exit(1);
      }
      return;
    }

    if (subcommand === "garden") {
      const on = readGardenSwitches(flags);
      const project = loadProject(rootDir, { initiativeId });
      // Before anything is looked at: where containers are required (by host, project, or CLI), no external tool runs here
      const { tier } = resolveContainedPolicy({ rootDir, project: project.config.factory?.sandbox, cli: readContainmentFlags(flags) });
      const report = runCodeGardenSweep(rootDir, project, {
        emitPlan: on["emit-plan"],
        proposeRules: on["propose-rules"],
        allowAstGrep: on["ast-grep"],
        contained: tier === "contained",
      });
      console.log(on.json ? JSON.stringify(report, null, 2) : formatGardenReport(report));
      return;
    }

    if (subcommand === "run" || subcommand === "resume") {
      const approveGateId = subcommand === "resume" && typeof flags.approve === "string" ? flags.approve : undefined;
      await runFactoryCommand(rootDir, flags, { initiativeId, approveGateId });
      return;
    }

    if (subcommand === "batch") {
      refuseUnsafeSelfRun(rootDir, flags);
      const project = loadProject(rootDir);
      const batchContainment = readContainmentFlags(flags);
      // Validate containment / remote-node policy upfront so bad flags never silently fall back or exit 0
      resolveContainedPolicy({ rootDir, project: project.config.factory?.sandbox, cli: batchContainment });
      const rawInits = typeof flags.initiatives === "string" ? flags.initiatives.split(",").map(normalizeInitiativeId).filter(Boolean) : [];
      const initTargets =
        rawInits.length > 0
          ? rawInits.map((id) => ({ rootDir, initiativeId: id }))
          : listInitiatives(rootDir)
              .filter((i) => i.sharded && i.stage !== "done")
              .map((i) => ({ rootDir, initiativeId: i.id }));

      if (initTargets.length === 0) {
        console.log(commandHint("No pending sharded initiatives found. Create them with `bun src/cli.ts initiative new --id <slug> --title \"...\"` or pass `--initiatives a,b`."));
        return;
      }

      const maxConcurrent =
        typeof flags["max-concurrent"] === "string"
          ? Math.max(1, Number(flags["max-concurrent"]) || 2)
          : (project.config.factory?.concurrency?.max_concurrent_initiatives ?? 2);
      const maxWorkers =
        typeof flags["max-workers"] === "string"
          ? Math.max(1, Number(flags["max-workers"]) || 4)
          : project.config.factory?.concurrency?.max_global_llm_workers;
      const driverId =
        typeof flags.driver === "string"
          ? (flags.driver as FactoryDriverId)
          : (project.config.factory?.driver ?? "mock");
      const rungFlag = typeof flags.rung === "string" ? (flags.rung as AutonomyRung) : undefined;
      const vcsProviderFlag = typeof flags.vcs === "string" ? (flags.vcs as VcsProviderId) : undefined;

      const summary = await runFactoryBatch(initTargets, {
        driverId,
        autonomyRung: rungFlag,
        vcsProvider: vcsProviderFlag,
        autonomous: Boolean(flags.autonomous),
        reviewEveryPhase: Boolean(flags["review-phases"]),
        containment: batchContainment,
        maxConcurrentInitiatives: maxConcurrent,
        maxGlobalLlmWorkers: maxWorkers,
        dryRun: Boolean(flags["dry-run"]),
        onEvent: (m) => console.log(m),
      });

      console.log(
        `\nFactory Batch Complete (${summary.total} initiative(s), maxConcurrent=${summary.maxConcurrentInitiatives}, peakActive=${summary.peakActiveInitiatives}):`,
      );
      for (const o of summary.outcomes) {
        console.log(`  - [${o.status}] ${o.initiativeId ?? "default"} (${o.durationMs}ms)${o.error ? ` — ${o.error}` : ""}`);
      }
      return;
    }

    if (subcommand === "outcome") {
      const prId = typeof flags.pr === "string" ? flags.pr : undefined;
      const rawStatus = typeof flags.status === "string" ? flags.status : "";
      if (!["merged", "reverted", "escaped_defect", "held"].includes(rawStatus)) {
        console.error(commandHint('Usage: bun src/cli.ts factory outcome --pr <PR-ID> --status <merged|reverted|escaped_defect|held> [--note "..."] [--root <dir>]'));
        process.exit(1);
      }
      const project = loadProject(rootDir, { initiativeId });
      const prRec = prId ? readPullRequest(rootDir, prId, project.config.factory?.vcs?.prs_dir) : null;
      const rawTier = typeof flags["undo-tier"] === "string" ? flags["undo-tier"] : prRec?.verification_attestation?.undo_tier;
      const undoTier =
        rawTier === "NO_UNDO" || rawTier === "CLEANUP_UNDO" || rawTier === "ONE_CLICK_UNDO"
          ? rawTier
          : undefined;
      const recorded = recordTrustOutcome(rootDir, {
        initiative_id: initiativeId ?? prRec?.initiative_id ?? project.context.initiative.id,
        pr_id: prId,
        branch: prRec?.branch,
        commit_sha: prRec?.merge_commit ?? null,
        undo_tier: undoTier,
        outcome: rawStatus as TrustOutcomeKind,
        actor: typeof flags.actor === "string" ? flags.actor : "operator",
        note: typeof flags.note === "string" ? flags.note : undefined,
      });
      const cal = evaluateTrustCalibration(rootDir, project.config.factory?.trust_calibration);
      console.log(
        `Recorded trust outcome: ${recorded.outcome.toUpperCase()} (${recorded.initiative_id}${recorded.pr_id ? ` / ${recorded.pr_id}` : ""})`,
      );
      console.log(
        `Trust Calibration: merged=${cal.windowMerges}, reverted=${cal.windowReverts}, escaped=${cal.windowEscapedDefects}, revert_rate=${(cal.revertRate * 100).toFixed(1)}% -> ${cal.shouldDemote ? `AUTO-DEMOTED to draft (${cal.demotionReason})` : "OK"}`,
      );
      return;
    }

    if (subcommand === "doctor") {
      const project = loadProject(rootDir, { initiativeId });
      const driverOverrides: Array<FactoryDriverId | undefined> = [
        typeof flags.driver === "string" ? (flags.driver as FactoryDriverId) : undefined,
        typeof flags["reviewer-driver"] === "string" ? (flags["reviewer-driver"] as FactoryDriverId) : undefined,
        typeof flags["implementer-driver"] === "string" ? (flags["implementer-driver"] as FactoryDriverId) : undefined,
        typeof flags["verifier-driver"] === "string" ? (flags["verifier-driver"] as FactoryDriverId) : undefined,
        typeof flags["answerer-driver"] === "string" ? (flags["answerer-driver"] as FactoryDriverId) : undefined,
      ];
      const report = runFactoryDoctor(rootDir, project, { driverOverrides, containment: readContainmentFlags(flags) });
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatFactoryDoctorReport(report));
      }
      const passed = flags.strict ? report.strictOk : report.ok;
      if (!passed) process.exit(1);
      return;
    }

    if (subcommand === "board") {
      const project = loadProject(rootDir, { initiativeId });
      const boardAction = positionals[2] ?? "list";
      const scope =
        typeof flags.scope === "string" && flags.scope.trim()
          ? flags.scope.trim()
          : (initiativeId ?? project.context.initiative.id ?? "repo");

      if (boardAction === "list") {
        const entries = listBoardEntries(rootDir, scope, { includeInactive: Boolean(flags.all) });
        if (entries.length === 0) {
          console.log(`Shared Context Board (scope=${scope}): empty.`);
          return;
        }
        console.log(`Shared Context Board (scope=${scope}, ${entries.length} entr${entries.length === 1 ? "y" : "ies"}):`);
        for (const e of entries) {
          const flagsNote = e.superseded ? " [SUPERSEDED]" : e.expired ? " [EXPIRED]" : "";
          console.log(`  ${formatBoardGistLine(e)}${flagsNote}`);
        }
        return;
      }

      if (boardAction === "grep") {
        const query = positionals[3] ?? "";
        const res = grepBoard(rootDir, scope, query);
        console.log(
          `Shared Context Board grep (scope=${scope}, query="${query}", matches=${res.totalMatches}${res.truncated ? ", truncated" : ""}):`,
        );
        for (const m of res.matches) {
          const ev = m.evidence ? ` | evidence=${m.evidence}` : "";
          const anc = m.anchor ? ` @${m.anchor}` : "";
          console.log(`  - [${m.id}] ${m.type}${anc} (${m.author}): ${m.body}${ev}`);
        }
        return;
      }

      if (boardAction === "clear") {
        const cleared = clearBoard(rootDir, scope);
        console.log(cleared ? `Cleared Shared Context Board for scope '${scope}'.` : `Board for scope '${scope}' was already empty.`);
        return;
      }

      console.error(commandHint("Usage: bun src/cli.ts factory board [list [--all] | grep <q> | clear] [--scope <id>] [--root <dir>]"));
      process.exit(1);
    }

    if (subcommand === "ui") {
      const uiRoot = resolveWorkspaceDir(rawCwd, rootFlag, rootDir);
      const projectFilter = typeof flags.project === "string" ? flags.project : undefined;
      const exportTarget =
        typeof flags.export === "string"
          ? flags.export
          : flags.export === true
            ? ".sdd/audit/factory-replay.html"
            : undefined;

      if (exportTarget) {
        try {
          const exported = exportFactoryUiSnapshot(uiRoot, exportTarget, {
            force: Boolean(flags.force),
            projectFilter,
            initiativeFilter: initiativeId,
          });
          console.log(`Exported read-only Factory UI replay snapshot -> ${exported.outPath} (${exported.bytes} bytes, hash=${exported.snapshot.hash})`);
          console.log(`  Overview : ${exported.snapshot.overview.products} product(s), ${exported.snapshot.overview.initiatives} initiative(s), ${exported.snapshot.timelines.length} timeline(s)`);
          console.log(`  Privacy  : ${exported.snapshot.privacyNotice}`);
          return;
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      }

      const rawPort = flags.port !== undefined ? Number(flags.port) : 4173;
      if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
        console.error(`Invalid --port '${String(flags.port)}'. Expected integer between 1 and 65535.`);
        process.exit(1);
      }

      const controlEnabled = Boolean(flags.control || flags["allow-actions"]);
      try {
        const running = startFactoryUiServer({
          workspaceRoot: uiRoot,
          port: rawPort,
          projectFilter,
          initiativeFilter: initiativeId,
          controlEnabled,
        });
        console.log(
          controlEnabled
            ? `SDD Forge Interactive Control Plane UI started (loopback 127.0.0.1 ONLY, --control enabled):`
            : `SDD Forge Read-Only Live UI started (loopback 127.0.0.1 ONLY, zero mutation endpoints; pass --control for interactive actions):`,
        );
        console.log(`\n${running.bootstrapUrl}\n`);
        console.log(
          controlEnabled
            ? `  Security : Exact bound Host/Origin; one-time bootstrap URL -> HttpOnly cookie + memory-only X-SDD-CSRF token; CAS gate approvals; audited to .sdd/audit/ui-actions.jsonl`
            : `  Security : Exact bound Host; one-time bootstrap URL -> HttpOnly SameSite=Strict cookie; no CORS; Cache-Control: no-store`,
        );
        console.log(`  Tip      : Open the full URL above (including ?token=...) or pass --open to launch your browser. Press Ctrl+C to stop.`);

        if (flags.open) {
          const opener =
            process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
          const openArgs =
            process.platform === "win32" ? ["/c", "start", "", running.bootstrapUrl] : [running.bootstrapUrl];
          try {
            Bun.spawn([opener, ...openArgs], { stdout: "ignore", stderr: "ignore" });
          } catch {
            // Non-fatal if OS browser launcher is unavailable
          }
        }

        await new Promise<void>((resolve) => {
          const shutdown = () => {
            running.stop();
            resolve();
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return;
      } catch (err) {
        console.error(`Failed to start Factory UI on 127.0.0.1:${rawPort}: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    }

    console.error(`Unknown factory subcommand: ${subcommand ?? "(none)"}. Use 'run', 'batch', 'doctor', 'board', 'ui', 'outcome', 'answer', 'resume', 'status', 'retro', 'inbox', 'fuzz', or 'garden'.`);
    process.exit(1);
  }

  if (command === "pr") {
    const project = loadProject(rootDir, { initiativeId });
    const vcsCfg = project.config.factory?.vcs ?? { provider: "local-git" as VcsProviderId };
    const prsDir = vcsCfg.prs_dir ?? ".sdd/prs";
    const action = subcommand ?? "list";

    if (action === "list") {
      const prs = listPullRequests(rootDir, prsDir);
      console.log(`Pull Requests (${project.config.project.id}, vcs=${vcsCfg.provider}):`);
      if (prs.length === 0) {
        console.log(commandHint("  (none yet — run `bun run factory run` with vcs enabled to open a change branch & PR)"));
        return;
      }
      for (const pr of prs) {
        const mergePart = pr.merge_commit ? ` @ ${pr.merge_commit}` : "";
        console.log(
          `  - ${pr.id} [${pr.status.toUpperCase()}] ${pr.branch} -> ${pr.base_branch}${mergePart} | approvals=${pr.approvals.length}, comments=${pr.comments.length} | ${pr.title}`,
        );
      }
      return;
    }

    if (action === "view") {
      const prId = positionals[2];
      if (!prId) {
        console.error(commandHint("Usage: bun src/cli.ts pr view <PR-ID> [--root <dir>]"));
        process.exit(1);
      }
      const pr = readPullRequest(rootDir, prId, prsDir);
      if (!pr) {
        console.error(`Pull Request '${prId}' not found in ${path.join(rootDir, prsDir)}.`);
        process.exit(1);
      }
      console.log(formatPullRequestMarkdown(pr, rootDir));
      return;
    }

    if (action === "merge") {
      const prId = positionals[2];
      if (!prId) {
        console.error(commandHint("Usage: bun src/cli.ts pr merge <PR-ID> [--actor <name>] [--root <dir>]"));
        process.exit(1);
      }
      const pr = readPullRequest(rootDir, prId, prsDir);
      if (!pr) {
        console.error(`Pull Request '${prId}' not found in ${path.join(rootDir, prsDir)}.`);
        process.exit(1);
      }
      const actor = typeof flags.actor === "string" ? flags.actor : "human-approver";
      const vcs = createVcsAdapter(vcsCfg.provider === "disabled" ? { ...vcsCfg, provider: "local-git" } : vcsCfg);
      const refused = isPrIndependentlyMerged(rootDir, pr) ? null : whyNotMerge(rootDir, pr);
      if (refused) {
        const initiative = fs.existsSync(path.join(rootDir, resolveContextRelPath(pr.initiative_id))) ? ` --initiative ${pr.initiative_id}` : "";
        console.error(commandHint(`${refused}\nLook at it: git diff ${pr.base_branch}...${pr.branch}\nApprove it: bun src/cli.ts factory resume${initiative} --approve gate_6_promote --actor "<your-name>"`));
        process.exit(1);
      }
      const { partiallyStaged } = holdBackUserFiles(rootDir);
      if (partiallyStaged.length > 0) {
        console.error(`Partly staged changes would be lost by the merge commit: ${partiallyStaged.join(", ")}. Commit or stash them first.`);
        process.exit(1);
      }
      const merged = vcs.mergePr({ rootDir, pr, actor, notes: "Merged via `sdd pr merge`" });
      console.log(
        `Merged ${merged.id} (${merged.branch} -> ${merged.base_branch}${merged.merge_commit ? ` @ ${merged.merge_commit}` : ""}) as '${actor}'.`,
      );
      return;
    }

    console.error(`Unknown pr subcommand: '${action}'. Use 'list', 'view <PR-ID>', or 'merge <PR-ID>'.`);
    process.exit(1);
  }

  if (command === "stack") {
    const setAll = Boolean(flags.all);
    const runtimes = setAll ? "all" : parseRuntimeListFlag(flags.runtimes);
    const specEngines = setAll ? "all" : parseListFlag<SpecEngineId>(flags["spec-engines"]);
    const factory = typeof flags.factory === "string" ? (flags.factory as FactoryMode) : setAll ? "none" : undefined;
    const rawRunner = parseListFlag<FactoryRunnerId>(flags["factory-runner"]);
    const factoryRunner: FactoryRunnerSelection | undefined =
      rawRunner === "all"
        ? "all"
        : Array.isArray(rawRunner)
          ? rawRunner.length === 1
            ? rawRunner[0]
            : rawRunner
          : undefined;
    const contextGraph =
      typeof flags["context-graph"] === "string"
        ? (flags["context-graph"] as ContextGraphProviderId)
        : undefined;

    const packs = typeof flags.packs === "string" ? (flags.packs === "none" ? [] : parseListFlag<string>(flags.packs)) : undefined;
    if (packs === "all") throw new Error(`Name the packs you want: ${DOMAIN_PACKS.join(", ")}`);

    if (!runtimes && !specEngines && !factory && !factoryRunner && !contextGraph && !packs) {
      const project = loadProject(rootDir);
      const active = resolveSelectedStack(project);
      const graphInfo = resolveEffectiveGraphProvider(rootDir, project.config.context_graph);
      console.log(`Active Stack (.sdd/config.yaml):`);
      console.log(`  Runtimes       : ${active.runtimes.map((r) => r.id).join(", ") || "none"} (config: ${JSON.stringify(project.config.stack?.runtimes ?? "all")})`);
      console.log(`  Spec Engines   : ${active.specEngines.join(", ") || "none"} (config: ${JSON.stringify(project.config.stack?.spec_engines ?? "all")})`);
      console.log(`  Factory Layer  : ${active.factory} (opt-in: none | in-session | headless | all)`);
      console.log(`  Factory Runners: ${active.factoryRunners.join(", ")} (pluggable: local | kestra | symphony | all)`);
      console.log(
        `  Context Graph  : ${graphInfo ? `${graphInfo.configured} (active: ${graphInfo.effective}${graphInfo.fallbackUsed ? " fallback" : ""})` : "none"} (pluggable: codegraph | graphify | builtin | none)`,
      );
      console.log(`  Domain Packs   : ${project.activePacks.map((p) => p.id).join(", ") || "none"}`);
      console.log(`  Prune Old      : ${active.pruneUnselected}`);
      console.log(`\nAvailable Runtimes        : ${listRuntimeIds().join(", ")}`);
      console.log(`Available Domain Packs    : ${DOMAIN_PACKS.join(", ")}`);
      console.log(`Available Spec Engines    : openspec, github-speckit, kiro, native-sdd`);
      console.log(`Available Factory Runners : local, kestra, symphony`);
      console.log(`Available Context Graphs  : codegraph, graphify, builtin, none`);
      console.log(`\nExamples:`);
      console.log(commandHint(`  bun run stack -- --runtimes claude-code --spec-engines openspec`));
      console.log(commandHint(`  bun run stack -- --factory headless --factory-runner all --context-graph codegraph`));
      console.log(commandHint(`  bun run stack -- --context-graph graphify`));
      console.log(commandHint(`  bun run stack -- --packs data-engineering,open-data-product`));
      return;
    }

    const res = setProjectStack({
      rootDir,
      runtimes,
      specEngines,
      factory,
      factoryRunner,
      contextGraph,
      packs,
      replaceExisting: Boolean(flags["replace-existing"]),
    });
    console.log(
      `Updated stack -> runtimes=[${res.selectedRuntimes.join(", ")}], spec_engines=[${res.selectedSpecEngines.join(", ")}], factory=${res.selectedFactory}, runners=[${res.selectedFactoryRunners.join(", ")}]${contextGraph ? `, context_graph=${contextGraph}` : ""}${packs ? `, packs=[${packs.join(", ")}]` : ""}`,
    );
    console.log(
      `Compiled ${res.totalFiles} files (${res.created.length} created, ${res.updated.length} updated, ${res.unchanged.length} unchanged, ${res.pruned.length} pruned).`,
    );
    printFileOutcome(res);
    return;
  }

  if (command === "graph") {
    const project = loadProject(rootDir, { initiativeId });
    const providerOverride =
      typeof flags.provider === "string" ? (flags.provider as ContextGraphProviderId) : undefined;
    const cfg = {
      ...(project.config.context_graph ?? { provider: "codegraph" as ContextGraphProviderId, fallback_to_builtin: true }),
      ...(providerOverride ? { provider: providerOverride } : {}),
    };
    const action = subcommand ?? "summary";

    if (action === "build") {
      const res = refreshContextGraph(rootDir, cfg);
      console.log(`Context Graph (${res.configured} -> ${res.effective}): ${res.detail}`);
      return;
    }

    const graph = buildBuiltinDataProductGraph(rootDir);
    if (action === "summary") {
      const resolved = resolveEffectiveGraphProvider(rootDir, cfg);
      console.log(
        `Context Graph Provider: configured=${cfg.provider}, active=${resolved?.effective ?? "none"}${resolved?.fallbackUsed ? ` (${resolved.fallbackReason})` : ""}\n`,
      );
      console.log(formatGraphSummaryMd(graph));
      return;
    }

    if (action === "impact") {
      const query = positionals[2] ?? "";
      if (!query) {
        console.error(commandHint("Usage: bun src/cli.ts graph impact <node_id_or_label> [--root <dir>]"));
        process.exit(1);
      }
      const impact = computeImpactRadius(graph, query, 3);
      if (!impact.startNode) {
        console.error(`No node matching '${query}' found in context graph.`);
        process.exit(1);
      }
      console.log(`Impact Radius for [${impact.startNode.kind}] ${impact.startNode.id} (${impact.impacted.length} connected node(s)):`);
      for (const item of impact.impacted) {
        console.log(`  d=${item.depth} ${item.via} [${item.node.kind}] ${item.node.id}`);
      }
      return;
    }

    console.error(`Unknown graph subcommand: '${action}'. Use 'build', 'summary', or 'impact <node>'.`);
    process.exit(1);
  }

  if (command === "upstream") {
    if (subcommand === "discover") {
      const reports = discoverUpstream({
        rootDir: upstreamRoot,
        upgrade: !Boolean(flags.pinned),
        sourceFilter: typeof flags.source === "string" ? flags.source : undefined,
        cacheDir: typeof flags["cache-dir"] === "string" ? flags["cache-dir"] : undefined,
      });
      for (const r of reports) {
        const commitNote = r.pinnedCommit !== r.resolvedCommit ? ` -> latest ${r.resolvedCommit.slice(0, 10)}` : "";
        console.log(
          `${r.id}@${r.pinnedCommit.slice(0, 10)}${commitNote}: ${r.currentlySynced}/${r.totalAvailable} synced (${r.newSkills.length} additional available)`,
        );
        if (r.newSkills.length > 0) {
          console.log(`  Available to add: ${r.newSkills.join(", ")}`);
        }
      }
      console.log(commandHint(`\nSync all latest skills with: bun run upstream:sync:all (or add --source pstack)`));
      return;
    }
    if (subcommand === "sync") {
      const res = syncUpstream({
        rootDir: upstreamRoot,
        upgrade: Boolean(flags.upgrade),
        allSkills: Boolean(flags["all-skills"]),
        sourceFilter: typeof flags.source === "string" ? flags.source : undefined,
        cacheDir: typeof flags["cache-dir"] === "string" ? flags["cache-dir"] : undefined,
      });
      console.log(`Synced ${res.syncedFiles} upstream file(s) across ${res.sources.length} repo(s):`);
      for (const s of res.sources) {
        const moved = s.previousCommit !== s.resolvedCommit ? ` (upgraded from ${s.previousCommit.slice(0, 10)})` : "";
        console.log(`  - ${s.id}@${s.resolvedCommit.slice(0, 10)} [${s.mode}]${moved}: ${s.skillCount} skill(s), ${s.fileCount} ref/agent/hook file(s)`);
      }
      return;
    }
    if (subcommand === "check") {
      const res = checkUpstreamIntegrity(upstreamRoot);
      if (!res.ok) {
        console.error(`FAIL: Upstream integrity check failed (${res.errors.length} error(s)):`);
        for (const e of res.errors) console.error(`  - ${e}`);
        process.exit(1);
      }
      console.log(`PASS: All ${res.checkedFiles} pinned upstream file(s) match .upstream-lock.json with zero local edits.`);
      return;
    }
    console.error(`Unknown upstream subcommand: ${subcommand ?? "(none)"}. Use 'sync', 'discover', or 'check'.`);
    process.exit(1);
  }

  if (command === "skills") {
    const action = subcommand ?? "list";
    if (action === "list") {
      const project = loadProject(rootDir, { initiativeId });
      const bySource = new Map<string, string[]>();
      for (const s of project.skills) {
        const list = bySource.get(s.source) ?? [];
        list.push(s.name);
        bySource.set(s.source, list);
      }
      console.log(`Active skills for '${project.context.initiative.id}' (${project.skills.length} total):`);
      for (const [src, names] of [...bySource.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        console.log(`  [${src}] (${names.length}): ${names.join(", ")}`);
      }
      return;
    }

    if (action === "scout") {
      const project = loadProject(rootDir, { initiativeId });
      const apply = Boolean(flags.apply);
      const hookStage =
        typeof flags.hook === "string"
          ? (flags.hook as "post_discovery" | "post_requirements" | "pre_implementation")
          : undefined;
      const extraCatalogs = typeof flags.catalog === "string" ? [flags.catalog] : [];
      const offlineOverride = Boolean(flags.offline) ? true : undefined;
      const res = await runSkillScout(rootDir, project, {
        apply,
        hookStage,
        extraCatalogPaths: extraCatalogs,
        scoutConfig: offlineOverride !== undefined ? { offline: offlineOverride } : undefined,
        initiativeId,
      });
      console.log(`Skill Scout (${res.hookStage}, mode=${apply ? "apply" : "dry-run"})`);
      console.log(`Detected tech signals : ${res.detectedSignals.join(", ") || "(none)"}`);
      if (apply) {
        console.log(
          `Installed (allowlisted): ${res.installed.length > 0 ? res.installed.map((i) => `${i.name}@${i.sha256.slice(0, 8)}`).join(", ") : "none"}`,
        );
        if (res.compiledCount !== undefined) {
          console.log(`Compiled projections   : ${res.compiledCount} file(s) updated`);
        }
      } else {
        console.log(
          `Recommended (allowlist): ${res.recommended.length > 0 ? res.recommended.map((r) => `${r.name} (score=${r.score}, signals=${r.matchedSignals.join("+")})`).join("; ") : "none"}`,
        );
        if (res.recommended.length > 0) {
          console.log(`Run with --apply to install, SHA-pin in .sdd/skills-lock.json, and compile projections.`);
        }
      }
      if (res.pendingApproval.length > 0) {
        console.log(
          `Pending human approval : ${res.pendingApproval.map((p) => `${p.name} [${p.source}]`).join("; ")}${res.proposalPath ? ` -> ${res.proposalPath}` : ""}`,
        );
      }
      if (res.skippedOverlap.length > 0) {
        console.log(
          `Skipped (overlap)      : ${res.skippedOverlap.map((o) => `${o.name} (overlaps ${o.overlappingSkill})`).join("; ")}`,
        );
      }
      if (res.blockedUnsafe.length > 0) {
        console.log(
          `Blocked (safety scan)  : ${res.blockedUnsafe.map((b) => `${b.name} [${b.findings.map((f) => f.rule).join(",")}]`).join("; ")}`,
        );
      }
      return;
    }

    if (action === "add") {
      const target = positionals[2];
      if (!target) {
        console.error(commandHint("Usage: bun src/cli.ts skills add <local-path | owner/repo/path/to/skill> [--allow-unknown]"));
        process.exit(1);
      }
      const res = await addProductSkill(rootDir, target, {
        allowUnknown: Boolean(flags["allow-unknown"]),
        initiativeId,
      });
      console.log(`Installed ${res.installed.length} product-scoped skill(s) into .sdd/skills/:`);
      for (const s of res.installed) {
        console.log(`  - ${s.name} -> ${s.path} (sha256=${s.sha256.slice(0, 12)})`);
      }
      if (res.compiledCount !== undefined) {
        console.log(`Compiled ${res.compiledCount} updated projection file(s).`);
      }
      return;
    }

    if (action === "promote") {
      const skillName = positionals[2];
      if (!skillName) {
        console.error(commandHint("Usage: bun src/cli.ts skills promote <skill-name> [--pack <pack-id>] [--overwrite]"));
        process.exit(1);
      }
      const res = promoteProductSkill(rootDir, skillName, {
        packId: typeof flags.pack === "string" ? flags.pack : undefined,
        overwrite: Boolean(flags.overwrite),
      });
      console.log(`Promoted product skill '${skillName}' -> ${res.promotedPath} (scope=${res.targetScope}, sha256=${res.sha256.slice(0, 12)})`);
      console.log(commandHint(`Next: run 'bun run validate && bun run compile' to propagate across products.`));
      return;
    }

    if (action === "check") {
      const res = verifyProductSkillsLock(rootDir);
      if (!res.ok) {
        console.error(`FAIL: Product skills lock check failed (${res.failures.length} error(s)):`);
        for (const f of res.failures) console.error(`  - ${f}`);
        process.exit(1);
      }
      console.log(`PASS: All ${res.checked} pinned product skill(s) match .sdd/skills-lock.json.`);
      return;
    }

    console.error(`Unknown skills subcommand: '${action}'. Use 'list', 'scout', 'add', 'promote', or 'check'.`);
    process.exit(1);
  }

  if (command === "evolve") {
    const action = subcommand ?? "list";
    const fwRoot = findFrameworkRoot(rootDir);

    if (action === "inbox") {
      const inboxAction = positionals[2] ?? "list";
      if (inboxAction === "list") {
        const items = listInboxItems(fwRoot, { includeArchived: Boolean(flags.all) });
        if (items.length === 0) {
          console.log(
        commandHint("No pending inbox items in improvements/inbox/. Add one with: bun run evolve inbox add --title \"...\" --url \"https://x.com/...\" --text \"...\""),
      );
          return;
        }
        console.log(`Evolution Inbox (${items.length} item(s)):`);
        const answered = answeredBriefs(fwRoot);
        for (const it of items) {
          const urlPart = it.canonicalUrl ? ` | ${it.canonicalUrl}` : "";
          const tagPart = it.tags.length > 0 ? ` [${it.tags.join(",")}]` : "";
          console.log(`  - ${it.id} [${it.status}]${it.isPrivate ? " [private]" : ""} ${it.title}${tagPart}${urlPart} (${it.relPath})`);
          if (it.status === "pending" && !it.isPrivate && answered.has(it.filename)) console.log(`      Runs skip it: ${answered.get(it.filename)}.`);
        }
        return;
      }

      if (inboxAction === "add") {
        const title = typeof flags.title === "string" ? flags.title : "";
        const url = typeof flags.url === "string" ? flags.url : undefined;
        const text = typeof flags.text === "string" ? flags.text : undefined;
        const filePath = typeof flags.file === "string" ? flags.file : undefined;
        const tags =
          typeof flags.tags === "string"
            ? flags.tags.split(",").map((t) => t.trim()).filter(Boolean)
            : undefined;
        let stdinText: string | undefined;
        if (flags.stdin) {
          stdinText = await new Response(Bun.stdin.stream()).text();
        }
        const res = addInboxItem(fwRoot, { title, url, text, filePath, stdinText, tags, private: Boolean(flags.private) });
        if (!res.created && res.duplicateOf) {
          console.log(
            `Duplicate inbox item skipped (matches ${res.duplicateOf.relPath} [${res.duplicateOf.status}]).`,
          );
          return;
        }
        console.log(`Captured inbox item ${res.item.id}: ${res.item.relPath}`);
        if (res.item.isPrivate) console.log("  Private       : stays on this computer. Git ignores it, and `evolve` uses only its problem and never quotes it.");
        if (res.item.canonicalUrl) console.log(`  Canonical URL : ${res.item.canonicalUrl}`);
        if (res.warning) console.warn(`  Note          : ${res.warning}`);
        return;
      }

      if (inboxAction === "archive") {
        const target = positionals[3];
        if (!target) {
          console.error(commandHint("Usage: bun src/cli.ts evolve inbox archive <id|slug|filename>"));
          process.exit(1);
        }
        const archived = archiveInboxItem(fwRoot, target);
        console.log(`Archived inbox item ${archived.id} -> ${archived.relPath}`);
        return;
      }

      console.error(commandHint("Usage: bun src/cli.ts evolve inbox [list [--all] | add --title \"...\" [--url <url>] [--text <t> | --file <f> | --stdin] [--tags a,b] [--private] | archive <id|slug>]"));
      process.exit(1);
    }

    if (action === "list") {
      const specs = listImprovementSpecs(fwRoot);
      const lostRuns = listRunsWithoutWinner(fwRoot);
      if (specs.length + lostRuns.length === 0) {
        console.log(commandHint("No improvement specs found under improvements/. Run `bun run evolve scout` or `bun run evolve from-run`."));
        return;
      }
      console.log(`SDD Forge Improvement Specs (${specs.length} total):`);
      for (const bucket of ["proposals", "adopted", "rejected"] as const) {
        const items = specs.filter((s) => s.bucket === bucket);
        if (items.length === 0) continue;
        console.log(`\n  [${bucket.toUpperCase()}] (${items.length}):`);
        for (const s of items) {
          const scorePart = s.arenaScore > 0 ? ` | Arena ${s.arenaScore}/25` : "";
          const rejPart = s.rejectedReason ? ` | Reason: ${s.rejectedReason}` : "";
          const where = s.branch ? `branch ${s.branch}${s.status === "implemented" ? ", implemented, not merged" : ""}` : s.filePath;
          console.log(`    - ${s.id} [${s.layer}/${s.origin}${scorePart}]: ${s.title} (${where})${rejPart}`);
        }
      }
      if (lostRuns.length > 0) {
        console.log(`\n  [RUNS WITHOUT A WINNER] (${lostRuns.length}):`);
        for (const run of lostRuns) console.log(`    - ${run.name.slice("sdd/evolve-run-".length)} (branch ${run.name})`);
        console.log(commandHint("      Read one: bun run evolve show <run id>   Build on it: bun run evolve scout -- --from <run id>"));
      }
      return;
    }

    if (action === "show") {
      const target = positionals[2];
      if (!target) {
        console.error(commandHint("Usage: bun src/cli.ts evolve show <IMP-ID | slug | run id>"));
        process.exit(1);
      }
      const found = readImprovementSpec(fwRoot, target);
      if (found) {
        console.log(found.content);
        return;
      }
      const run = findEvolveBranch(fwRoot, target);
      const log = run && filesOnBranches(fwRoot, "improvements/arena-runs").filter((f) => f.branch === run.name).at(-1);
      if (!log) {
        console.error(`'${target}' is neither an improvement spec nor an evolve run. See \`evolve list\`.`);
        process.exit(1);
      }
      const { scored } = JSON.parse(log.read()) as { scored: ScoredArenaCandidate[] };
      for (const { pitch, totalScore, rejectReasons, skeptic } of scored) {
        console.log(`# ${pitch.title}\n\nScore ${totalScore}/25. ${rejectReasons.join(" ") || skeptic.critique}\n\n## Problem\n\n${pitch.problem}\n\n## Design\n\n${pitch.design}\n`);
      }
      console.log(`Full log: git show ${run!.name}:${log.filePath}`);
      return;
    }

    if (action === "reject") {
      const target = positionals[2];
      const reason = typeof flags.reason === "string" ? flags.reason : "";
      if (!target || !reason) {
        console.error(commandHint('Usage: bun src/cli.ts evolve reject <IMP-ID> --reason "<why>"'));
        process.exit(1);
      }
      const moved = rejectImprovementSpec(fwRoot, target, reason);
      console.log(`Moved ${moved.id} -> ${moved.filePath} (reason: ${reason})`);
      if (moved.branch) console.log(`Commit that file so that later runs know. You can delete the branch: git branch -D ${moved.branch}`);
      return;
    }

    const evolveSettings = () => {
      const timeoutSeconds = flags.timeout === undefined ? undefined : Number(flags.timeout);
      if (timeoutSeconds !== undefined && !(timeoutSeconds >= 10)) {
        console.error(`Invalid --timeout '${flags.timeout}'. Expected number of seconds >= 10.`);
        process.exit(1);
      }
      for (const flag of ["model", "effort"]) {
        if (flags[flag] === true) {
          console.error(`Option '--${flag}' needs a value.`);
          process.exit(1);
        }
      }
      try {
        return loadEvolveSettings(fwRoot, {
          model: flags.model as string | undefined,
          effort: flags.effort as string | undefined,
          timeoutSeconds,
        });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    };

    const evolveMaxCost = (): number | undefined => {
      const flag = flags["max-cost"] ?? flags["max-usd"]; // The older name, from `evolve ab`
      if (flag === undefined) return undefined;
      const usd = Number(flag);
      if (flag === true || !(usd > 0)) {
        console.error(`Invalid --max-cost '${String(flag)}'. Expected positive USD number (e.g. 5.0).`);
        process.exit(1);
      }
      return usd;
    };

    if (action === "models") {
      const settings = evolveSettings();
      const ids = (typeof flags.driver === "string" ? flags.driver.split(",") : ["claude-cli", "codex-cli", "antigravity-cli"]) as FactoryDriverId[];
      let failed = false;
      for (const id of ids) {
        try {
          const model = await resolveEvolveModel(settings, id);
          console.log(describeEvolveModel(id, model));
          if (model.warning) console.log(`  Warning: ${model.warning}`);
        } catch (err) {
          failed = true;
          console.error(`${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      console.log(`Time limit per agent call: ${settings.timeoutMs / 60_000} min. Change these in ${EVOLVE_CONFIG_PATH}.`);
      if (failed) process.exit(1);
      return;
    }

    if (action === "scout") {
      const settings = evolveSettings();
      const rawDriver = typeof flags.driver === "string" ? flags.driver : "claude-cli";
      const driverIds = rawDriver
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as FactoryDriverId[];
      const drv = driverIds[0] ?? "claude-cli";
      const skDrv = (typeof flags["skeptic-driver"] === "string" ? flags["skeptic-driver"] : drv) as FactoryDriverId;
      const res = await runEvolutionScout({
        frameworkRoot: fwRoot,
        driverId: drv,
        driverIds,
        skepticDriverId: skDrv,
        sourcesPath: typeof flags.sources === "string" ? flags.sources : undefined,
        web: Boolean(flags.web),
        offline: Boolean(flags.offline),
        critique: Boolean(flags.critique),
        minScore: typeof flags["min-score"] === "string" ? Number(flags["min-score"]) : undefined,
        maxProposals: typeof flags["max-proposals"] === "string" ? Number(flags["max-proposals"]) : undefined,
        settings,
        from: typeof flags.from === "string" ? flags.from : undefined,
        applyTop: Boolean(flags.apply),
        maxCostUsd: evolveMaxCost(),
        vcsProvider: typeof flags.vcs === "string" ? (flags.vcs as VcsProviderId) : undefined,
        onEvent: (m) => console.log(m),
      });
      console.log(
        `\nArena Scout Complete (Advocate=${driverIds.join("+")}, Skeptic=${res.skepticDriver}, evaluated=${res.candidatesEvaluated}):`,
      );
      if (res.winners.length === 0) {
        console.log("  Winners : none cleared the Arena threshold (no hype/bloat promoted).");
      } else {
        console.log(`  Winners (${res.winners.length}):`);
        for (const w of res.winners) {
          console.log(`    - ${w.id} (${w.totalScore}/25): ${w.title} -> ${w.branch ? `branch ${w.branch}` : w.specPath}`);
          console.log(commandHint(`      Read it: bun run evolve show ${w.id}   Build it: bun run evolve apply ${w.id}`));
        }
      }
      if (res.rejected.length > 0) {
        console.log(`  Filtered out (${res.rejected.length}):`);
        for (const r of res.rejected) {
          console.log(`    - ${r.slug} (${r.totalScore}/25): ${r.reasons.join("; ")}`);
        }
      }
      if (res.usage) console.log(`  Cost     : $${(res.usage.costUsd ?? 0).toFixed(2)} (${res.usage.totalTokens} tokens)`);
      if (res.runBranch) {
        const runId = res.runBranch.slice("sdd/evolve-run-".length);
        console.log(commandHint(`  Kept on  : branch ${res.runBranch}\n             Read it: bun run evolve show ${runId}   Build on it: bun run evolve scout -- --from ${runId}`));
      } else if (res.arenaLogPath) console.log(`  Arena Log: ${res.arenaLogPath}${res.winners[0]?.branch ? " (on the branch)" : ""}`);
      if (res.draftPr) {
        console.log(
          `  Draft PR : ${res.draftPr.prId ?? "(none)"} on branch '${res.draftPr.branch}' (verified=${res.draftPr.verified}${res.draftPr.error ? `, error=${res.draftPr.error}` : ""})`,
        );
      }
      return;
    }

    if (action === "from-run") {
      const drv = typeof flags.driver === "string" ? (flags.driver as FactoryDriverId) : undefined;
      const skDrv = typeof flags["skeptic-driver"] === "string" ? (flags["skeptic-driver"] as FactoryDriverId) : undefined;
      const res = await runPostRunSelfImprove({
        projectRoot: rootDir,
        frameworkRoot: fwRoot,
        initiativeId,
        driverId: drv,
        skepticDriverId: skDrv,
        settings: evolveSettings(),
        maxCostUsd: evolveMaxCost(),
        apply: Boolean(flags.apply),
        vcsProvider: typeof flags.vcs === "string" ? (flags.vcs as VcsProviderId) : undefined,
        onEvent: (m) => console.log(m),
      });
      if (res.skippedReason) {
        console.log(`Post-Run Self-Improve skipped (${res.skippedReason}) — $0.00 spent.`);
        return;
      }
      console.log(
        `\nPost-Run Arena Complete (Advocate=${res.advocateDriver}, Skeptic=${res.skepticDriver}, evaluated=${res.candidatesEvaluated}):`,
      );
      if (res.winners.length === 0) {
        console.log("  Systemic Winners: none (friction was product-specific or below Arena threshold).");
      } else {
        for (const w of res.winners) {
          console.log(`  - ${w.id} (${w.totalScore}/25): ${w.title} -> ${w.branch ? `branch ${w.branch}` : w.specPath}`);
        }
      }
      if (res.runBranch) console.log(`  Kept on branch ${res.runBranch}`);
      if (res.usage) console.log(`  Cost:$${(res.usage.costUsd ?? 0).toFixed(2)} (${res.usage.totalTokens} tokens)`);
      if (res.draftPr) {
        console.log(
          `  Draft PR: ${res.draftPr.prId ?? "(none)"} on branch '${res.draftPr.branch}' (verified=${res.draftPr.verified}${res.draftPr.error ? `, error=${res.draftPr.error}` : ""})`,
        );
      }
      return;
    }

    if (action === "apply") {
      const target = positionals[2];
      if (!target) {
        console.error(commandHint("Usage: bun src/cli.ts evolve apply <IMP-ID> [--continue] [--driver <id>] [--skeptic-driver <id>] [--vcs local-git|github|gitlab]"));
        process.exit(1);
      }
      const drv = (typeof flags.driver === "string" ? flags.driver : "claude-cli") as FactoryDriverId;
      const skDrv = (typeof flags["skeptic-driver"] === "string" ? flags["skeptic-driver"] : drv) as FactoryDriverId;
      const res = await applyImprovementSpec({
        frameworkRoot: fwRoot,
        specId: target,
        driverId: drv,
        skepticDriverId: skDrv,
        vcsProvider: typeof flags.vcs === "string" ? (flags.vcs as VcsProviderId) : "local-git",
        allowGuardrailEdit: Boolean(flags["allow-guardrail-edit"]),
        continueLast: Boolean(flags.continue),
        settings: evolveSettings(),
        maxCostUsd: evolveMaxCost(),
        onEvent: (m) => console.log(m),
      });
      if (!res.ok) {
        console.error(`FAIL: Could not apply ${res.specId} on branch '${res.branch}': ${res.error ?? res.summary}`);
        if (res.attemptBranch) {
          console.error(commandHint(`The work so far is kept on '${res.attemptBranch}'. Continue from it: bun run evolve apply ${res.specId} -- --continue`));
        }
        process.exit(1);
      }
      console.log(`PASS: ${res.summary}`);
      if (/^https?:/.test(res.pr?.url ?? "")) console.log(`Pull request: ${res.pr!.url}`);
      else console.log(`Look at it: git diff ${res.pr?.base_branch ?? "main"}...${res.branch}   Merge it: git merge --no-ff ${res.branch}`);
      return;
    }

    if (action === "outcomes") {
      const targetSpec = positionals[2];
      const minRunsRaw = flags["min-runs"] ? Number(flags["min-runs"]) : undefined;
      const minExposedRuns = minRunsRaw && Number.isFinite(minRunsRaw) && minRunsRaw >= 1 ? Math.floor(minRunsRaw) : undefined;
      const report = evaluateImprovementOutcomes({
        frameworkRoot: fwRoot,
        projectRoot: rootDir,
        specs: listImprovementSpecs(fwRoot),
        specId: targetSpec,
        minExposedRuns,
        proposeDeprecation: Boolean(flags["propose-deprecate"]),
        nextSpecId: () => newImprovementId(listImprovementSpecs(fwRoot).map((s) => s.id)),
      });
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(
        `SDD Forge Improvement Outcomes (evaluated=${report.evaluatedCount} | helped=${report.counts.helped}, no-effect=${report.counts["no-effect"]}, regressed=${report.counts.regressed}, unclear=${report.counts.unclear}):`,
      );
      if (report.outcomes.length === 0) {
        console.log("  (no matching adopted improvement specs found)");
        return;
      }
      for (const o of report.outcomes) {
        const depNote = o.deprecationProposalPath ? ` -> drafted ${o.deprecationProposalPath}` : "";
        console.log(
          `  - [${o.verdict.toUpperCase()}] ${o.id}: ${o.title} (post_runs=${o.exposedPostRuns}/${o.minExposedRuns}) — ${o.reason}${depNote}`,
        );
      }
      return;
    }

    if (action === "ab") {
      const skillPath = positionals[2];
      if (!skillPath) {
        console.error(
        commandHint("Usage: bun src/cli.ts evolve ab <skill-path> [--base HEAD] [--ablate] [--fixtures <path>] [--live [--max-cost <usd>]] [--driver <id>] [--judge-driver <id>] [--model <driver>=<model>,...] [--effort <level>] [--json]"),
      );
        process.exit(1);
      }
      const report = await runSkillAbEval({
        frameworkRoot: fwRoot,
        skillPath,
        baseRef: typeof flags.base === "string" ? flags.base : "HEAD",
        ablate: Boolean(flags.ablate),
        fixturesPath: typeof flags.fixtures === "string" ? flags.fixtures : undefined,
        live: Boolean(flags.live),
        maxUsd: evolveMaxCost(),
        settings: evolveSettings(),
        // With --json, the report is all that goes to stdout
        onEvent: (m) => (flags.json ? console.error(m) : console.log(m)),
        driverId: typeof flags.driver === "string" ? (flags.driver as FactoryDriverId) : undefined,
        judgeDriverId: typeof flags["judge-driver"] === "string" ? (flags["judge-driver"] as FactoryDriverId) : undefined,
        useCache: !Boolean(flags["no-cache"]),
      });
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `SDD Forge Skill Paired Eval [${report.mode.toUpperCase()}] ${report.skillName} (${report.skillPath}):`,
        );
        console.log(`  Verdict    : ${report.verdict} — ${report.verdictReason}`);
        console.log(
          `  Token Rent : base=${report.baseBytes}B -> candidate=${report.candidateBytes}B (delta=${report.estimatedTokenRentDelta >= 0 ? "+" : ""}${report.estimatedTokenRentDelta} est. tokens)`,
        );
        console.log(
          `  Routing    : base=${report.routingDelta.basePassed}/${report.routingDelta.totalCases} -> candidate=${report.routingDelta.candidatePassed}/${report.routingDelta.totalCases} (regressions=${report.routingDelta.regressions.length})`,
        );
        if (report.liveExecuted) {
          console.log(
            `  Paired Runs: candidateWins=${report.summary.candidateWins}, baseWins=${report.summary.baseWins}, ties=${report.summary.ties}, inconclusive=${report.summary.inconclusive}, vetoes=${report.summary.vetoes} (calls=${report.totalCalls}, cost=$${report.totalCostUsd.toFixed(4)})`,
          );
          if (report.sameFamilyJudge) {
            console.log(`  Warning    : worker (${report.workerDriver}) and judge (${report.judgeDriver}) share model family; pass --judge-driver for cross-family judging.`);
          }
        }
      }
      if (report.verdict === "VETO_REGRESSION" || report.agentFailed) {
        process.exit(1);
      }
      return;
    }

    console.error(
      `Unknown evolve subcommand: '${action}'. Use 'scout', 'from-run', 'models', 'outcomes', 'ab', 'inbox', 'list', 'show', 'apply', or 'reject'.`,
    );
    process.exit(1);
  }

  if (command === "pipeline") {
    const res = await runPipeline(rootDir, {
      command: positionals[1],
      from: typeof flags.from === "string" ? flags.from : undefined,
      onEvent: (msg) => console.log(`[PIPELINE] ${msg}`),
    });
    if (res.exitCode !== 0) console.error(`\nThe pipeline failed (exit code ${res.exitCode}).`);
    if (!res.branch) console.log("\nIt changed no files, so there is no branch to keep.");
    else {
      console.log(`\n${res.files.length} changed file(s) kept on ${res.branch}`);
      console.log(`  Look at them : git show --stat ${res.branch}`);
      console.log(commandHint(`  Go on from it: bun src/cli.ts pipeline --from ${res.branch}`));
      console.log(`  Delete it    : git branch -D ${res.branch}`);
    }
    if (res.folder) console.log(`\nAlso kept: ${res.folder}\n  ${res.notKept}\n  Delete it: git worktree remove --force ${res.folder}`);
    process.exit(res.exitCode);
  }

  // With a subcommand, it compares a source with a target (below).
  if (command === "reconcile" && !subcommand) {
    const res = runProjectTypedReconciliation(rootDir, {
      contractPath: typeof flags.contract === "string" ? flags.contract : undefined,
      dbPath: typeof flags.db === "string" ? flags.db : undefined,
      includeSchemas: flags.schemas !== false,
      writeAudit: !Boolean(flags["no-audit"]),
      initiativeId,
    });

    if (Boolean(flags.json)) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }

    if (res.schemaValidation) {
      const sv = res.schemaValidation;
      console.log(
        `Typed Schema Validation (.sdd/*.yaml): ${sv.ok ? "PASS" : "FAIL"} (${sv.filesChecked} file(s) checked)`,
      );
      for (const r of sv.results) {
        if (!r.ok) {
          for (const iss of r.issues) {
            console.error(`  - [${r.targetPath} ${iss.path}] (${iss.keyword}): ${iss.message}`);
          }
        }
      }
    }

    if (res.contracts.length === 0) {
      console.log("No ODCS contracts found under contracts/odcs/*.odcs.yaml.");
    } else {
      for (const c of res.contracts) {
        console.log(
          `\nContract '${c.contractId}' (${c.contractPath} -> ${c.databasePath}): ${c.ok ? "PASS" : "FAIL"}`,
        );
        for (const t of c.tables) {
          const profiles = t.numericProfiles
            .map((p) => `${p.column}:sum=${p.sum}`)
            .slice(0, 4)
            .join(", ");
          console.log(
            `  - Table ${t.table}: ${t.ok ? "PASS" : "FAIL"} | rows=${t.rowCount} | sha=${t.contentSha256}${profiles ? ` | ${profiles}` : ""}`,
          );
        }
        for (const q of c.qualityChecks) {
          console.log(
            `  - Quality [${q.ruleType}] ${q.label}: ${q.ok ? "PASS" : "FAIL"} (observed=${q.observed}, expected ${q.expected}${q.detail ? `, ${q.detail}` : ""})`,
          );
        }
        for (const reason of c.notEvaluated) console.log(`  - SKIPPED: ${reason}`);
        if (c.warnings.length > 0) {
          console.log(`  Warnings (${c.warnings.length}):`);
          for (const w of c.warnings) console.log(`    - ${w}`);
        }
        if (c.errors.length > 0) {
          console.error(`  Errors (${c.errors.length}):`);
          for (const e of c.errors) console.error(`    - ${e}`);
        }
        if (c.auditReportPath) {
          console.log(`  Audit JSON: ${c.auditReportPath}`);
        }
      }
    }

    if (!res.ok) process.exit(1);
    return;
  }

  if (command === "compile") {
    const checkOnly = Boolean(flags.check);
    const rawRunner = parseListFlag<FactoryRunnerId>(flags["factory-runner"]);
    const factoryRunner: FactoryRunnerSelection | undefined =
      rawRunner === "all"
        ? "all"
        : Array.isArray(rawRunner)
          ? rawRunner.length === 1
            ? rawRunner[0]
            : rawRunner
          : undefined;
    const stackOverride: StackSelectionOverride | undefined =
      flags.runtimes || flags["spec-engines"] || flags.factory || factoryRunner
        ? {
            runtimes: parseRuntimeListFlag(flags.runtimes),
            specEngines: parseListFlag<SpecEngineId>(flags["spec-engines"]),
            factory: typeof flags.factory === "string" ? (flags.factory as FactoryMode) : undefined,
            factoryRunner,
          }
        : undefined;

    const dryRun = Boolean(flags["dry-run"]);
    const res = compileProject({
      rootDir,
      checkOnly,
      dryRun,
      replaceExisting: Boolean(flags["replace-existing"]),
      stackOverride,
      initiativeId,
    });
    if (checkOnly) {
      if (res.ok) {
        console.log(
          `PASS: All ${res.totalFiles} compiled SDD artifacts are up to date (runtimes=[${res.selectedRuntimes.join(", ")}], spec_engines=[${res.selectedSpecEngines.join(", ")}], factory=${res.selectedFactory}, runners=[${res.selectedFactoryRunners.join(", ")}]).`,
        );
      } else {
        console.error(`FAIL: ${res.drifted.length}/${res.totalFiles} generated artifact(s) drifted:`);
        for (const d of res.drifted) {
          console.error(`  - [${d.reason}] ${d.path}`);
        }
        if (res.compiledWith && res.compiledWith !== frameworkVersion()) {
          console.error(`These files were generated by sdd ${res.compiledWith}; you are running ${frameworkVersion()}. Use the same version, or regenerate and commit.`);
        }
        console.error(commandHint("Run `bun run compile` to regenerate."));
        process.exit(1);
      }
    } else {
      const prunedNote = res.pruned.length > 0 ? `, ${res.pruned.length} pruned` : "";
      console.log(
        `${dryRun ? "Dry run, nothing was written: would compile" : "Compiled"} ${res.totalFiles} files (${res.created.length} created, ${res.updated.length} updated, ${res.unchanged.length} unchanged${prunedNote}) [runtimes=${res.selectedRuntimes.join(",")}; spec_engines=${res.selectedSpecEngines.join(",")}; factory=${res.selectedFactory}; runners=${res.selectedFactoryRunners.join(",")}].`,
      );
    }
    return;
  }

  if (command === "sync") {
    const engineId = typeof flags.engine === "string" ? (flags.engine as SpecEngineId) : undefined;
    const res = syncProject({ rootDir, engineId, initiativeId });
    console.log(
      `Synced from ${res.engineId} (${res.tasksPath}): ${res.updatedTaskIds.length} task(s) updated (${res.doneCount} done, ${res.readyCount} ready).`,
    );
    if (res.updatedTaskIds.length > 0) {
      console.log(`  Updated IDs: ${res.updatedTaskIds.join(", ")}`);
    }
    return;
  }

  if (command === "status") {
    const project = loadProject(rootDir, { initiativeId: initiativeId ?? currentInitiative(rootDir) });
    const activeStack = resolveSelectedStack(project);
    const dag = computeTaskWaves(project.context.tasks ?? []);
    const gates = resolveEffectiveGates(project.config, project.context, project.activePacks);
    const readyTasks = (project.context.tasks ?? []).filter((t) => t.status === "ready").map((t) => t.id);
    const specVersions = project.context.spec_versions ?? [];
    const latestSpecVersion = specVersions.length > 0 ? specVersions[specVersions.length - 1].version : "unversioned";

    console.log(`Project    : ${project.config.project.id} (${rootDir}) [via ${resolvedProject.source}]`);
    console.log(`Initiative : ${project.context.initiative.id} — ${project.context.initiative.title} (${project.contextPath})`);
    console.log(`SpecVersion: v${latestSpecVersion} | stage: ${project.context.stage.current} (${project.context.stage.status}) | tier: ${project.context.initiative.change_tier}`);
    console.log(`Governance : ${project.config.governance.profile}`);
    console.log(`DomainPacks: ${project.activePacks.map((p) => p.id).join(", ") || "none"}`);
    console.log(`Upstream   : ${project.upstreamSources.map((u) => `${u.sourceId}@${u.commit.slice(0, 7)}(${u.skills.length})`).join(", ") || "none"}`);
    console.log(`Stack      : runtimes=[${activeStack.runtimes.map((r) => r.id).join(", ")}] | spec_engines=[${activeStack.specEngines.join(", ")}] | factory=${activeStack.factory}`);
    console.log(`Decisions  : ${project.context.decisions.filter((d) => d.status === "confirmed").length} confirmed`);
    console.log(`Task DAG   : ${dag.valid ? `valid (${dag.waves.length} waves)` : `INVALID (${dag.errors.join("; ")})`} | ready frontier: ${readyTasks.join(", ") || "none"}`);
    console.log(`Effective Gates:`);
    for (const [gateId, g] of Object.entries(gates)) {
      const esc = g.escalatedBy.length > 0 ? ` [escalated by: ${g.escalatedBy.join(", ")}]` : "";
      console.log(`  - ${gateId}: mode=${g.mode} status=${project.context.gates[gateId]?.status ?? "pending"}${esc}`);
    }
    maybeEmitDag(rootDir, initiativeId, flags);
    return;
  }

  if (command === "check") {
    if (typeof flags.stage === "string") {
      const stage = flags.stage as GatekeeperStage;
      const validStages: GatekeeperStage[] = ["inputs", "explainer", "interviewer", "spec", "planner", "code", "review", "etl", "ai"];
      if (!validStages.includes(stage)) {
        console.error(`Invalid --stage '${stage}'. Expected one of: ${validStages.join(", ")}`);
        process.exit(1);
      }
      const res = checkStage(rootDir, stage, {
        verifyOutputFilesOnDisk: !Boolean(flags["skip-disk"]),
        initiativeId: initiativeId ?? currentInitiative(rootDir),
      });
      if (res.warnings.length > 0) {
        console.warn(`Warnings (${stage}):`);
        for (const w of res.warnings) console.warn(`  - ${w}`);
      }
      if (!res.ok) {
        console.error(stageCheckVerdict(res));
        for (const f of res.failures) console.error(`  - ${f}`);
        process.exit(1);
      }
      console.log(stageCheckVerdict(res));
      maybeEmitDag(rootDir, initiativeId, flags);
      return;
    }

    const health = checkProjectHealth(rootDir, { initiativeId: initiativeId ?? currentInitiative(rootDir) });
    if (!health.dag.valid) {
      console.error("FAIL: Task DAG validation errors:");
      for (const e of health.dag.errors) console.error(`  - ${e}`);
    }
    if (!health.upstreamCheck.ok) {
      console.error("FAIL: Upstream integrity errors:");
      for (const e of health.upstreamCheck.errors) console.error(`  - ${e}`);
    }
    if (!health.compileCheck.ok) {
      console.error(`FAIL: ${health.compileCheck.drifted.length} drifted generated file(s).`);
      for (const d of health.compileCheck.drifted) console.error(`  - [${d.reason}] ${d.path}`);
    }
    if (!health.ok) process.exit(1);
    console.log(
      `PASS: DAG valid (${health.dag.waves.length} waves), ${health.upstreamCheck.checkedFiles} upstream files intact, all ${health.compileCheck.totalFiles} compiled artifacts fresh.`,
    );
    maybeEmitDag(rootDir, initiativeId, flags);
    return;
  }

  if (command === "secrets") {
    if (flags["install-hook"]) {
      const res = installGitPreCommitHook(rootDir);
      if (res.installed) {
        console.log(`Installed Git pre-commit secret guard -> ${res.hookPath}`);
        if (res.protects?.length) console.log(`Commits on ${res.protects.join(", ")} are refused; merges are not (governance.protect_checkout).`);
      } else {
        console.log(`Skipped Git pre-commit hook: ${res.reason ?? "already present"} (${res.hookPath})`);
      }
      if (!flags.staged) return;
    }
    const scan = scanStagedSecrets(rootDir);
    if (!scan.ok) {
      console.error(`FAIL: Secret scanner (${scan.engine}) blocked ${scan.findings.length} finding(s):`);
      for (const f of scan.findings) {
        console.error(`  - [${f.rule}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`);
      }
      process.exit(1);
    }
    console.log(`PASS: Staged secret scan clean (${scan.filesScanned} file(s), engine=${scan.engine}).`);
    return;
  }

  if (command === "docs") {
    const project = loadProject(rootDir, { initiativeId });
    const outRelPath = typeof flags.out === "string" ? flags.out : undefined;
    const res = generateSolutionArchitectureDoc(project, { outRelPath, backfillContextRefs: true });
    if (res.adrSync.updatedDecisionRefs > 0) {
      persistContext(rootDir, project.context, project.contextPath);
    }
    console.log(
      `Generated Solution Architecture & ADR Log (${res.adrSync.records.length} ADR(s): ${res.adrSync.created.length} created, ${res.adrSync.unchanged.length} existing${res.adrSync.updatedDecisionRefs > 0 ? `, ${res.adrSync.updatedDecisionRefs} adr_ref(s) backfilled` : ""}):`,
    );
    console.log(`  - Solution Architecture : ${res.relativeDocPath}`);
    console.log(`  - ADR Index             : ${path.relative(rootDir, res.adrSync.readmePath)}`);
    for (const c of res.adrSync.created) {
      console.log(`  - New ADR               : ${c}`);
    }
    return;
  }

  if (command === "report") {
    const projectReportScript = path.join(rootDir, "scripts/generate-report.ts");
    if (fs.existsSync(projectReportScript)) {
      const forwardArgs: string[] = [];
      if (flags.dag) forwardArgs.push("--dag");
      const proc = Bun.spawnSync([process.execPath, projectReportScript, ...forwardArgs], {
        cwd: rootDir,
        stdout: "inherit",
        stderr: "inherit",
      });
      if (proc.exitCode !== 0) process.exit(proc.exitCode);
      return;
    }
    // Fallback for newly scaffolded data products without a custom report script yet
    const project = loadProject(rootDir, { initiativeId });
    const archRes = generateSolutionArchitectureDoc(project);
    console.log(`Project    : ${project.config.project.id} (${rootDir}) [via ${resolvedProject.source}]`);
    console.log(`Initiative : ${project.context.initiative.id} — ${project.context.initiative.title}`);
    console.log(`Stage      : ${project.context.stage.current} (${project.context.stage.status})`);
    console.log(
      `Docs       : ${archRes.relativeDocPath} (${archRes.adrSync.records.length} ADR(s) synced in .sdd/adr/)`,
    );
    maybeEmitDag(rootDir, initiativeId, flags);
    return;
  }

  if (command === "qa") {
    const qaArgv = process.argv.slice(3);
    const code = await runQaCli(qaArgv, {
      cwd: rawCwd,
      mcpScriptPath: path.resolve(import.meta.dir, "../scripts/mcp/qa-findings-mcp.ts"),
      programLabel: "bun src/cli.ts qa",
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "odps" && subcommand === "validate") {
    const { reportOdpsValidation } = await import("../skills/packs/open-data-product/scripts/validate-odps.ts");
    process.exit(reportOdpsValidation(path.resolve(rawCwd, positionals[2] ?? "odps.yaml")));
  }

  if (command === "odps" && subcommand === "compare") {
    const { runDataProductCli } = await import("./data-product/command.ts");
    process.exitCode = runDataProductCli(["compare", ...process.argv.slice(4)], (line) => console.log(line), rawCwd);
    return;
  }

  if (command === "reconcile" && subcommand) {
    const { runReconcileCli } = await import("./reconcile/command.ts");
    process.exitCode = runReconcileCli(process.argv.slice(3), (line) => console.log(line), rawCwd);
    return;
  }

  if (command === "slice") {
    const taskId = typeof flags.task === "string" ? flags.task : subcommand ?? "";
    if (!taskId) {
      console.error(commandHint("Usage: bun src/cli.ts slice --task <task_id> [--initiative <id>] [--root <dir>]"));
      process.exit(1);
    }
    const project = loadProject(rootDir, { initiativeId });
    const task = (project.context.tasks ?? []).find((t) => t.id === taskId);
    if (!task) {
      console.error(`Task '${taskId}' not found in ${project.contextPath}.`);
      process.exit(1);
    }
    const slice = sliceSpecForTask(project, task);
    console.log(slice.markdown);
    console.error(
      `\n[sdd-slice] ${task.id}: matched=${slice.matchedReqIds.join(",") || "none"}, chars=${slice.sliceChars}/${slice.fullSpecChars} (${slice.reductionPercent}% reduction)`,
    );
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

/** Remembers a crash in the project it happened in. */
function noteCrash(err: unknown): void {
  try {
    const { command, flags } = parseArgs(process.argv.slice(2));
    const { rootDir } = resolveActiveProjectRoot({ rootFlag: typeof flags.root === "string" ? flags.root : undefined, cwd: process.cwd() });
    if (fs.existsSync(path.join(rootDir, ".sdd/config.yaml"))) noteCommandError(rootDir, err, command);
  } catch {
    // The message below matters more
  }
}

main().catch((err) => {
  noteCrash(err);
  const missing = (err as NodeJS.ErrnoException)?.code === "ENOENT" ? (err as NodeJS.ErrnoException).path : undefined;
  if (missing?.endsWith(path.join(".sdd", "config.yaml"))) {
    console.error(commandHint(`No SDD project in ${path.dirname(path.dirname(missing))} or any folder above it. Set one up with \`bun src/cli.ts onboard --target .\`.`));
    process.exit(1);
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
