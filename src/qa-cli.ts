#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectQaEnvironment,
  loadQaTargetConfig,
  readQaLogin,
  resolveConfinedRepoPath,
  runBlackBoxQa,
  validateQaTargetUrl,
  validateReadOnlySql,
  type QaTargetConfig,
} from "./black-box-qa.ts";
import { callMcpToolSync, listMcpToolsSync } from "./mcp-client.ts";
import { describeQaChecks, qaStrictExitCode, untestedQaChecks } from "./qa-findings.ts";
import {
  probeSandboxCapabilities,
  SANDBOX_DETECT_BUDGET_MS,
  type SandboxEngineMode,
  type SandboxRuntimeMode,
  type SyncProbeRunner,
} from "./sandbox/runner.ts";

export interface QaCliOptions {
  cwd?: string;
  mcpScriptPath?: string;
  programLabel?: string;
  /** Test hook replacing the real `docker`/`podman` probe used by `detect`. */
  sandboxProbe?: SyncProbeRunner;
}

const QA_BOOLEAN_FLAGS = new Set([
  "help",
  "json",
  "strict",
  "allow-non-local",
  "allow-mutations",
  "allow-external-runners",
  "allow-mcp-exec",
  "allow-external-evals",
  "record-video",
  "record-trace",
  "retain-on-pass",
]);

export function parseStrictBooleanFlag(name: string, raw: string | boolean | undefined): { ok: true; value: boolean } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: false };
  if (typeof raw === "boolean") return { ok: true, value: raw };
  const norm = raw.trim().toLowerCase();
  if (norm === "true" || norm === "1" || norm === "yes") return { ok: true, value: true };
  if (norm === "false" || norm === "0" || norm === "no") return { ok: true, value: false };
  return {
    ok: false,
    error: `Invalid boolean value '${raw}' for --${name} (expected true|1|yes or false|0|no).`,
  };
}

function parseQaArgs(argv: string[]): { positionals: string[]; flags: Record<string, string | boolean>; errors: string[] } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const errors: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") continue;
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        if (QA_BOOLEAN_FLAGS.has(key)) {
          const parsed = parseStrictBooleanFlag(key, val);
          if (!parsed.ok) errors.push(parsed.error);
          else flags[key] = parsed.value;
        } else {
          flags[key] = val;
        }
      } else {
        const key = token.slice(2);
        if (QA_BOOLEAN_FLAGS.has(key)) {
          // Only consume explicit boolean literals (`--flag false` / `--flag true`); never swallow positionals!
          const next = argv[i + 1];
          if (next && /^(?:true|false|1|0|yes|no)$/i.test(next)) {
            const parsed = parseStrictBooleanFlag(key, next);
            if (!parsed.ok) errors.push(parsed.error);
            else flags[key] = parsed.value;
            i++;
          } else {
            flags[key] = true;
          }
        } else {
          const next = argv[i + 1];
          if (next && !next.startsWith("--")) {
            flags[key] = next;
            i++;
          } else {
            flags[key] = true;
          }
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags, errors };
}

export async function runQaCli(argv: string[], opts: QaCliOptions = {}): Promise<number> {
  const rawCwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const programLabel = opts.programLabel ?? "bun scripts/qa.js";
  const { positionals, flags, errors: parseErrors } = parseQaArgs(argv);
  if (parseErrors.length > 0) {
    for (const e of parseErrors) console.error(e);
    return 1;
  }
  const qaAction = positionals[0] ?? "detect";
  const rootFlag = typeof flags.root === "string" ? flags.root : undefined;
  const qaRoot = rootFlag ? path.resolve(rawCwd, rootFlag) : rawCwd;

  if (flags.help === true || qaAction === "help" || qaAction === "-h") {
    console.log(
      `Usage: ${programLabel} <detect|run|mcp|self-test> [--root <dir>] [--config <qa-target.yaml>] [--ui-url <url>] [--api-url <url>] [--openapi <file>] [--db <path>] [--db-engine <sqlite|postgres|mysql|duckdb|mcp>] [--dsn-env <ENV>] [--odcs <file>] [--mcp-server <name>] [--mcp-tool <name>] [--semantic-model <f1,f2>] [--ai-url <url>] [--ai-cases <jsonl>] [--ai-import <jsonl>] [--out <dir>] [--report <file>] [--allow-hosts <h1,h2>] [--allow-non-local] [--auth-env <ENV>] [--allow-mutations --env <local|disposable>] [--allow-external-runners] [--allow-mcp-exec] [--allow-mcp-env <V1,V2>] [--allow-external-evals] [--record-video --env <local|disposable>] [--record-trace --env <local|disposable>] [--retain-on-pass] [--sandbox <host|docker|podman>] [--sandbox-runtime <runc|runsc>] [--sandbox-image <img@sha256:...>] [--env <local|disposable|staging|production>] [--min-repro <n>] [--strict] [--json]`,
    );
    return 0;
  }

  if (qaAction === "self-test") {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "black-box-qa-selftest-"));
    let srv: ReturnType<typeof Bun.serve> | null = null;
    const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
    const record = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

    try {
      // 1. Core security guardrails
      record(
        "guardrail:loopback-default",
        validateQaTargetUrl("http://127.0.0.1:4000/health", { allowHosts: [], allowNonLocal: false }).ok &&
          !validateQaTargetUrl("https://api.example.com/v1", { allowHosts: ["api.example.com"], allowNonLocal: false }).ok,
      );
      record(
        "guardrail:readonly-sql",
        validateReadOnlySql("SELECT 1").ok && !validateReadOnlySql("DELETE FROM orders").ok,
      );
      record(
        "guardrail:strict-booleans",
        parseStrictBooleanFlag("allow-mutations", "false").ok &&
          (parseStrictBooleanFlag("allow-mutations", "false") as { ok: true; value: boolean }).value === false &&
          !parseStrictBooleanFlag("allow-mutations", "maybe").ok,
      );
      record("guardrail:path-confinement", !resolveConfinedRepoPath(tmpDir, "../escape.json", "output.json_path").ok);

      // 2. Ephemeral 5-surface fixture (UI + API + SQLite Data + Semantic + Offline AI JSONL)
      const dbPath = path.join(tmpDir, "demo.sqlite");
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE mart_orders (order_id TEXT, amount REAL); INSERT INTO mart_orders VALUES ('O-1', -10.0);`);
      db.close();

      fs.writeFileSync(
        path.join(tmpDir, "semantic.yaml"),
        `table: mart_orders\nmetrics:\n  - name: net_rev\n    expression: "SUM(amount)"\ndimensions:\n  - name: missing_dim\n    table: mart_orders\n    column: no_such_col\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(tmpDir, "ai-captured.jsonl"),
        [
          JSON.stringify({ id: "a1", response: { answer: "Revenue is 100", citations: ["mart_orders"] } }),
          JSON.stringify({ id: "a2", response: { answer: "No citation here" } }),
        ].join("\n") + "\n",
        "utf8",
      );

      let flakyCount = 0;
      const syntheticToken = ["ghp", "S1E2L3F4T5E6S7T8A9B0C1D2E3F4G5H6I7J8"].join("_");
      srv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === "/health") return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
          if (u.pathname === "/broken") return new Response(`Err ops@example-corp.com ${syntheticToken}`, { status: 500 });
          if (u.pathname === "/flaky") {
            flakyCount++;
            return flakyCount % 2 === 1 ? new Response("transient", { status: 503 }) : new Response("ok", { status: 200 });
          }
          if (u.pathname === "/ui") {
            return new Response(`<html><body><h1>Demo</h1><script src="/missing.js"></script></body></html>`, {
              status: 200,
              headers: { "Content-Type": "text/html" },
            });
          }
          return new Response("Not Found", { status: 404 });
        },
      });

      const baseUrl = `http://127.0.0.1:${srv.port}`;
      const qaRes = await runBlackBoxQa({
        targetRoot: tmpDir,
        binaryProbe: () => null,
        configOverride: {
          environment: "local",
          min_repro_runs: 2,
          surfaces: {
            api: {
              base_url: baseUrl,
              routes: [
                { path: "/health", expected_status: 200, expect_json_keys: ["status"] },
                { path: "/broken", expected_status: 200 },
                { path: "/flaky", expected_status: 200 },
              ],
            },
            ui: { url: `${baseUrl}/ui`, expect_text: ["Demo"] },
            data: {
              engine: "sqlite",
              path: "demo.sqlite",
              queries: [{ name: "no_neg_amount", sql: "SELECT * FROM mart_orders WHERE amount < 0", expect_max_rows: 0 }],
            },
            semantic: { models: ["semantic.yaml"] },
            ai: {
              import_results_jsonl: "ai-captured.jsonl",
              min_pass_rate: 0.9,
              min_sample_size: 2,
              cases: [
                { id: "a1", prompt: "q1", must_cite: ["mart_orders"] },
                { id: "a2", prompt: "q2", must_cite: ["mart_orders"] },
              ],
            },
          },
        },
      });

      const r = qaRes.report;
      record("surfaces:all-5-evaluated", ["api", "ui", "data", "semantic", "ai"].every((s) => r.surfacesEvaluated.includes(s as never)));
      record(
        "repro:verified-and-flaky-separated",
        r.findings.some((f) => f.target.includes("/broken") && f.status === "verified") &&
          r.findings.some((f) => f.target.includes("/flaky") && f.status === "flaky"),
      );
      const rawJson = qaRes.jsonPath ? fs.readFileSync(qaRes.jsonPath, "utf8") : "";
      record(
        "redaction:secrets-and-pii-scrubbed",
        Boolean(rawJson) && !rawJson.includes(syntheticToken) && !rawJson.includes("ops@example-corp.com") && rawJson.includes("[REDACTED:"),
      );

      // 3. Optional sibling read-only MCP round-trip check
      const siblingMcp = opts.mcpScriptPath ?? path.resolve(import.meta.dir, "qa-findings-mcp.js");
      if (qaRes.jsonPath && fs.existsSync(siblingMcp)) {
        const spec = { command: process.execPath, args: [siblingMcp, "--report", qaRes.jsonPath], cwd: tmpDir };
        const tools = listMcpToolsSync(spec);
        const listCall = callMcpToolSync(spec, "qa_list_findings", { status: "verified" });
        const mutCall = callMcpToolSync(spec, "qa_mutate_status", {});
        record(
          "mcp:readonly-roundtrip",
          tools.map((t) => t.name).sort().join(",") === "qa_get_finding,qa_get_repro,qa_list_findings" &&
            !listCall.isError &&
            mutCall.isError,
        );
      }

      const failed = checks.filter((c) => !c.ok);
      if (flags.json === true) {
        console.log(JSON.stringify({ ok: failed.length === 0, passed: checks.length - failed.length, total: checks.length, checks }, null, 2));
      } else {
        for (const c of checks) {
          console.log(`  ${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
        }
        console.log(
          `${failed.length === 0 ? "PASS" : "FAIL"}: black-box-qa self-test (${checks.length - failed.length}/${checks.length} checks passed).`,
        );
      }
      return failed.length === 0 ? 0 : 1;
    } finally {
      if (srv) srv.stop(true);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (qaAction === "detect") {
    const info = detectQaEnvironment(qaRoot);
    const sandbox = probeSandboxCapabilities({ budgetMs: SANDBOX_DETECT_BUDGET_MS, probeRunner: opts.sandboxProbe });
    if (flags.json) {
      console.log(JSON.stringify({ ...info, sandbox }, null, 2));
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
    console.log(
      `  Sandbox     : engine=${sandbox.engine} (${sandbox.available ? sandbox.version ?? "ready" : "not-available"}, platform=${sandbox.platform}); gVisor=${sandbox.runscAvailable ? "available" : "unavailable"}`,
    );
    for (const w of sandbox.warnings) console.log(`                [WARN] ${w}`);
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

    // Require explicit operator CLI `--env local|disposable` whenever `--allow-mutations`, `--record-video`, or `--record-trace` is enabled
    const cliEnv = typeof flags.env === "string" ? (flags.env as QaTargetConfig["environment"]) : undefined;
    const allowMutationsFlag = flags["allow-mutations"] === true;
    const recordVideoFlag = flags["record-video"] === true;
    const recordTraceFlag = flags["record-trace"] === true;
    if (allowMutationsFlag && cliEnv !== "local" && cliEnv !== "disposable") {
      console.error(
        "Refusing --allow-mutations without explicit operator confirmation '--env local' or '--env disposable'.",
      );
      return 1;
    }
    if ((recordVideoFlag || recordTraceFlag) && cliEnv !== "local" && cliEnv !== "disposable") {
      console.error(
        "Refusing --record-video / --record-trace without explicit operator confirmation '--env local' or '--env disposable' (always blocked on staging/production).",
      );
      return 1;
    }

    if (flags["retain-on-pass"] === true && !recordVideoFlag && !recordTraceFlag) {
      console.error("Refusing --retain-on-pass without --record-video or --record-trace: nothing would be recorded.");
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

    const allowMcpEnvVars =
      typeof flags["allow-mcp-env"] === "string"
        ? flags["allow-mcp-env"].split(",").map((s) => s.trim()).filter(Boolean)
        : [];
    const cliDsnEnv = typeof flags["dsn-env"] === "string" ? flags["dsn-env"].trim() : undefined;

    const rawSandbox = typeof flags.sandbox === "string" ? flags.sandbox.trim().toLowerCase() : undefined;
    if (rawSandbox && rawSandbox !== "host" && rawSandbox !== "docker" && rawSandbox !== "podman") {
      console.error(`Invalid --sandbox '${rawSandbox}' (expected host|docker|podman).`);
      return 1;
    }
    const rawRuntime = typeof flags["sandbox-runtime"] === "string" ? flags["sandbox-runtime"].trim().toLowerCase() : undefined;
    if (rawRuntime && rawRuntime !== "runc" && rawRuntime !== "runsc") {
      console.error(`Invalid --sandbox-runtime '${rawRuntime}' (expected runc|runsc).`);
      return 1;
    }

    if (flags["auth-env"] !== undefined) {
      const read = readQaLogin(String(flags["auth-env"]), "", {});
      if (!read.ok) {
        console.error(read.error);
        return 1;
      }
    }
    const operatorHosts = [
      ...(typeof flags["api-url"] === "string" && URL.canParse(flags["api-url"]) ? [new URL(flags["api-url"]).hostname] : []),
      ...(typeof flags["allow-hosts"] === "string" ? flags["allow-hosts"].split(",") : []),
    ].map((host) => host.trim().toLowerCase());

    const res = await runBlackBoxQa({
      targetRoot: qaRoot,
      configOverride: mergedCfg,
      allowNonLocal: flags["allow-non-local"] === true,
      allowMutations: allowMutationsFlag,
      allowExternalRunners: flags["allow-external-runners"] === true,
      allowMcpExec: flags["allow-mcp-exec"] === true,
      allowMcpEnvVars,
      allowExternalEvals: flags["allow-external-evals"] === true,
      recordVideo: recordVideoFlag,
      recordTrace: recordTraceFlag,
      retainOnPass: flags["retain-on-pass"] === true,
      sandboxMode: rawSandbox as SandboxEngineMode | undefined,
      sandboxRuntime: rawRuntime as SandboxRuntimeMode | undefined,
      sandboxImage: typeof flags["sandbox-image"] === "string" ? flags["sandbox-image"] : undefined,
      dsnEnv: cliDsnEnv,
      authEnv: typeof flags["auth-env"] === "string" ? flags["auth-env"] : undefined,
      operatorHosts,
      explicitEnvironment: cliEnv,
      outDir: typeof flags.out === "string" ? flags.out : undefined,
    });

    if (flags.json === true) {
      console.log(JSON.stringify(res.report, null, 2));
    } else {
      console.log(
        `Black-Box QA Complete (target=${res.report.targetRoot}, env=${res.report.environment}, surfaces=[${res.report.surfacesEvaluated.join(", ") || "none"}])`,
      );
      console.log(`  Checks   : ${describeQaChecks(res.report)}`);
      console.log(
        `  Findings : ${res.report.summary.verified} verified (${res.report.summary.blockingCount} critical/high blocking), ${res.report.summary.flaky} flaky, ${res.report.summary.total} unique`,
      );
      if (res.jsonPath) console.log(`  JSON     : ${res.jsonPath}`);
      if (res.mdPath) console.log(`  Markdown : ${res.mdPath}`);
      for (const clip of res.passEvidence ?? []) console.log(`  Recorded : ${clip.path} (passed)`);
      const untested = untestedQaChecks(res.report);
      for (const s of [...untested, ...res.report.skippedSurfaces.filter((s) => !s.required)]) {
        console.log(`  ${s.required ? "UNTESTED " : "Skipped  "}: [${s.surface}${s.adapter ? `/${s.adapter}` : ""}] ${s.reason}`);
      }
      for (const f of res.report.findings) {
        console.log(`  - [${f.id}] ${f.severity.toUpperCase()} (${f.status}) [${f.surface}/${f.adapter}] ${f.title}`);
      }
    }
    return flags.strict === true ? qaStrictExitCode(res.report) : 0;
  }

  console.error(
    `Usage: ${programLabel} <detect|run|mcp> [--root <dir>] [--config <qa-target.yaml>] [--ui-url <url>] [--api-url <url>] [--openapi <file>] [--db <path>] [--db-engine <sqlite|postgres|mysql|duckdb|mcp>] [--dsn-env <ENV>] [--odcs <file>] [--out <dir>] [--report <file>] [--auth-env <ENV>] [--allow-non-local] [--strict] [--json]\n--strict exits with 1 for critical or high bugs, and with 2 when something the config asks for was not tested.`,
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
