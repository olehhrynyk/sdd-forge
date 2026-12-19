#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import {
  detectQaEnvironment,
  loadQaTargetConfig,
  runBlackBoxQa,
  type QaTargetConfig,
} from "./black-box-qa.ts";

export interface QaCliOptions {
  cwd?: string;
  mcpScriptPath?: string;
  programLabel?: string;
}

function parseQaArgs(argv: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") continue;
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

export async function runQaCli(argv: string[], opts: QaCliOptions = {}): Promise<number> {
  const rawCwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const programLabel = opts.programLabel ?? "bun scripts/qa.js";
  const { positionals, flags } = parseQaArgs(argv);
  const qaAction = positionals[0] ?? "detect";
  const rootFlag = typeof flags.root === "string" ? flags.root : undefined;
  const qaRoot = rootFlag ? path.resolve(rawCwd, rootFlag) : rawCwd;

  if (flags.help || qaAction === "help" || qaAction === "-h") {
    console.log(
      `Usage: ${programLabel} <detect|run|mcp> [--root <dir>] [--config <qa-target.yaml>] [--ui-url <url>] [--api-url <url>] [--openapi <file>] [--db <path>] [--db-engine <sqlite|postgres|mysql|duckdb|mcp>] [--dsn-env <ENV>] [--odcs <file>] [--mcp-server <name>] [--mcp-tool <name>] [--semantic-model <f1,f2>] [--ai-url <url>] [--ai-cases <jsonl>] [--ai-import <jsonl>] [--out <dir>] [--report <file>] [--allow-hosts <h1,h2>] [--allow-non-local] [--allow-mutations --env <local|disposable>] [--allow-external-runners] [--allow-mcp-exec] [--allow-external-evals] [--env <local|disposable|staging|production>] [--min-repro <n>] [--strict] [--json]`,
    );
    return 0;
  }

  if (qaAction === "detect") {
    const info = detectQaEnvironment(qaRoot);
    if (flags.json) {
      console.log(JSON.stringify(info, null, 2));
      return 0;
    }
    console.log(`Black-Box QA Environment Detection (${info.targetRoot})`);
    console.log(`  SDD Project : ${info.isSddProject ? "yes (.sdd/config.yaml found)" : "no (standalone repo mode)"}`);
    console.log(
      `  Surfaces    : ${info.surfacesAvailable.length > 0 ? info.surfacesAvailable.join(", ") : "(specify via qa-target.yaml or --ui-url/--api-url/--db)"}`,
    );
    console.log(`  Requirements: ${info.detectedFiles.requirements.join(", ") || "(none auto-detected)"}`);
    console.log(
      `  Contracts   : OpenAPI=[${info.detectedFiles.openapi.join(", ")}] ODCS=[${info.detectedFiles.odcs.join(", ")}]`,
    );
    console.log(
      `  Databases   : SQLite=[${info.detectedFiles.sqliteDbs.join(", ")}] DuckDB=[${info.detectedFiles.duckdbDbs.join(", ")}]`,
    );
    console.log(
      `  Semantic/AI : Semantic=[${info.detectedFiles.semanticModels.join(", ")}] AI-Evals=[${info.detectedFiles.aiEvals.join(", ")}]`,
    );
    console.log(`  Built-in    : ${info.tools.builtin.join(", ")}`);
    const extSummary = Object.entries(info.tools.external)
      .map(([k, v]) => `${k}=${v.installed ? "installed" : "not-found"}`)
      .join(", ");
    console.log(`  External    : ${extSummary}`);
    return 0;
  }

  if (qaAction === "mcp") {
    const reportPath =
      typeof flags.report === "string"
        ? path.resolve(qaRoot, flags.report)
        : fs.existsSync(path.join(qaRoot, ".sdd/audit/qa/qa-findings.json"))
          ? path.join(qaRoot, ".sdd/audit/qa/qa-findings.json")
          : path.join(qaRoot, ".qa-reports/qa-findings.json");
    const defaultSiblingMcp = path.resolve(import.meta.dir, "qa-findings-mcp.js");
    const mcpScript = opts.mcpScriptPath ?? defaultSiblingMcp;
    if (!fs.existsSync(mcpScript)) {
      console.error(`QA findings MCP script not found at '${mcpScript}'.`);
      return 1;
    }
    const proc = Bun.spawnSync([process.execPath, mcpScript, "--report", reportPath], {
      cwd: qaRoot,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return proc.exitCode ?? 0;
  }

  if (qaAction === "run") {
    const configPath = typeof flags.config === "string" ? flags.config : undefined;
    const baseCfg: QaTargetConfig = loadQaTargetConfig(qaRoot, configPath);

    // Require explicit operator CLI `--env local|disposable` whenever `--allow-mutations` is passed (never inherit default or repo config!)
    const cliEnv = typeof flags.env === "string" ? (flags.env as QaTargetConfig["environment"]) : undefined;
    if (flags["allow-mutations"] && cliEnv !== "local" && cliEnv !== "disposable") {
      console.error(
        "Refusing --allow-mutations without explicit operator confirmation '--env local' or '--env disposable'.",
      );
      return 1;
    }

    const mergedCfg: QaTargetConfig = {
      ...baseCfg,
      ...(cliEnv ? { environment: cliEnv } : {}),
      ...(typeof flags.requirements === "string"
        ? { requirements: flags.requirements.split(",").map((s) => s.trim()).filter(Boolean) }
        : {}),
      ...(typeof flags["allow-hosts"] === "string"
        ? { allow_hosts: flags["allow-hosts"].split(",").map((s) => s.trim()).filter(Boolean) }
        : {}),
      ...(typeof flags["min-repro"] === "string" ? { min_repro_runs: Number(flags["min-repro"]) } : {}),
      surfaces: {
        ...baseCfg.surfaces,
        ...(typeof flags["ui-url"] === "string"
          ? {
              ui: {
                ...baseCfg.surfaces?.ui,
                url: flags["ui-url"],
              },
            }
          : {}),
        ...(typeof flags["api-url"] === "string" || typeof flags.openapi === "string"
          ? {
              api: {
                ...baseCfg.surfaces?.api,
                ...(typeof flags["api-url"] === "string" ? { base_url: flags["api-url"] } : {}),
                ...(typeof flags.openapi === "string" ? { openapi: flags.openapi } : {}),
              },
            }
          : {}),
        ...(typeof flags.db === "string" ||
        typeof flags["db-engine"] === "string" ||
        typeof flags["dsn-env"] === "string" ||
        typeof flags.odcs === "string" ||
        typeof flags["mcp-server"] === "string"
          ? {
              data: {
                ...baseCfg.surfaces?.data,
                ...(typeof flags["db-engine"] === "string"
                  ? { engine: flags["db-engine"] as NonNullable<NonNullable<QaTargetConfig["surfaces"]>["data"]>["engine"] }
                  : {}),
                ...(typeof flags.db === "string" ? { path: flags.db } : {}),
                ...(typeof flags["dsn-env"] === "string" ? { dsn_env: flags["dsn-env"] } : {}),
                ...(typeof flags.odcs === "string" ? { odcs: flags.odcs } : {}),
                ...(typeof flags["mcp-server"] === "string" ? { mcp_server: flags["mcp-server"] } : {}),
                ...(typeof flags["mcp-tool"] === "string" ? { mcp_tool: flags["mcp-tool"] } : {}),
              },
            }
          : {}),
        ...(typeof flags["semantic-model"] === "string"
          ? {
              semantic: {
                ...baseCfg.surfaces?.semantic,
                models: flags["semantic-model"].split(",").map((s) => s.trim()).filter(Boolean),
              },
            }
          : {}),
        ...(typeof flags["ai-url"] === "string" ||
        typeof flags["ai-cases"] === "string" ||
        typeof flags["ai-import"] === "string"
          ? {
              ai: {
                ...baseCfg.surfaces?.ai,
                ...(typeof flags["ai-url"] === "string" ? { endpoint_url: flags["ai-url"] } : {}),
                ...(typeof flags["ai-cases"] === "string" ? { cases_jsonl: flags["ai-cases"] } : {}),
                ...(typeof flags["ai-import"] === "string" ? { import_results_jsonl: flags["ai-import"] } : {}),
              },
            }
          : {}),
      },
    };

    const res = await runBlackBoxQa({
      targetRoot: qaRoot,
      configOverride: mergedCfg,
      allowNonLocal: Boolean(flags["allow-non-local"]),
      allowMutations: Boolean(flags["allow-mutations"]),
      allowExternalRunners: Boolean(flags["allow-external-runners"]),
      allowMcpExec: Boolean(flags["allow-mcp-exec"]),
      allowExternalEvals: Boolean(flags["allow-external-evals"]),
      explicitEnvironment: cliEnv,
      outDir: typeof flags.out === "string" ? flags.out : undefined,
    });

    if (flags.json) {
      console.log(JSON.stringify(res.report, null, 2));
    } else {
      console.log(
        `Black-Box QA Complete (target=${res.report.targetRoot}, env=${res.report.environment}, surfaces=[${res.report.surfacesEvaluated.join(", ") || "none"}])`,
      );
      console.log(
        `  Findings : ${res.report.summary.verified} verified (${res.report.summary.blockingCount} critical/high blocking), ${res.report.summary.flaky} flaky, ${res.report.summary.total} unique`,
      );
      if (res.jsonPath) console.log(`  JSON     : ${res.jsonPath}`);
      if (res.mdPath) console.log(`  Markdown : ${res.mdPath}`);
      if (res.report.skippedSurfaces.length > 0) {
        for (const s of res.report.skippedSurfaces) {
          console.log(`  Skipped  : [${s.surface}${s.adapter ? `/${s.adapter}` : ""}] ${s.reason}`);
        }
      }
      for (const f of res.report.findings) {
        console.log(`  - [${f.id}] ${f.severity.toUpperCase()} (${f.status}) [${f.surface}/${f.adapter}] ${f.title}`);
      }
    }
    if (flags.strict && res.report.summary.blockingCount > 0) {
      return 1;
    }
    return 0;
  }

  console.error(
    `Usage: ${programLabel} <detect|run|mcp> [--root <dir>] [--config <qa-target.yaml>] [--ui-url <url>] [--api-url <url>] [--openapi <file>] [--db <path>] [--db-engine <sqlite|postgres|mysql|duckdb|mcp>] [--dsn-env <ENV>] [--odcs <file>] [--out <dir>] [--report <file>] [--allow-non-local] [--strict] [--json]`,
  );
  return 1;
}

if (import.meta.main) {
  runQaCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
