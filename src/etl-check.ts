import fs from "node:fs";
import path from "node:path";
import { runCommand } from "./run-command.ts";
import { isContainedRun } from "./sandbox/host-guard.ts";
import type { QualityCheckDomainConfig, RuleSeverity } from "./types.ts";

export type EtlRuleId =
  | "http-missing-timeout"
  | "non-idempotent-write"
  | "bare-except-swallow"
  | "wall-clock-in-transform"
  | "unbounded-collect"
  | "hardcoded-local-path"
  | "dbt-incremental-no-unique-key"
  | "airflow-missing-retries";

export const DEFAULT_ETL_RULES: Record<EtlRuleId, RuleSeverity> = {
  "http-missing-timeout": "error",
  "non-idempotent-write": "error",
  "bare-except-swallow": "error",
  "wall-clock-in-transform": "warn",
  "unbounded-collect": "warn",
  "hardcoded-local-path": "error",
  "dbt-incremental-no-unique-key": "error",
  "airflow-missing-retries": "warn",
};

export interface EtlCheckFinding {
  rule: string;
  severity: "error" | "warn";
  engine: "builtin" | "ruff" | "sqlfluff" | "semgrep";
  file: string;
  line?: number;
  message: string;
}

export interface EtlCheckReport {
  ok: boolean;
  filesScanned: number;
  externalToolsRun: string[];
  errors: EtlCheckFinding[];
  warnings: EtlCheckFinding[];
  resolvedRules: Record<string, RuleSeverity>;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".claude",
  ".agents",
  ".agent",
  ".sdd",
  "dist",
  "build",
  "data",
  "tests",
  "test",
]);

const ETL_EXTS = new Set([".py", ".sql", ".ts", ".js", ".mjs"]);

function collectEtlFiles(rootDir: string, explicitFiles?: string[]): string[] {
  if (explicitFiles && explicitFiles.length > 0) {
    return explicitFiles
      .map((f) => (path.isAbsolute(f) ? f : path.resolve(rootDir, f)))
      .filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  }

  const out: string[] = [];
  const candidateRoots = ["src", "etl", "models", "dags", "scripts", "pipelines"];
  const walk = (cur: string) => {
    if (!fs.existsSync(cur)) return;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && ETL_EXTS.has(path.extname(entry.name))) {
        if (/\.test\.[jt]s$|^test_.*\.py$|_test\.py$/.test(entry.name)) continue;
        out.push(full);
      }
    }
  };
  for (const sub of candidateRoots) {
    walk(path.join(rootDir, sub));
  }
  return out;
}

function commandExists(bin: string): boolean {
  const proc = Bun.spawnSync(["which", bin], { stdout: "ignore", stderr: "ignore" });
  return proc.exitCode === 0;
}

function resolveEtlRules(cfg?: QualityCheckDomainConfig): Record<string, RuleSeverity> {
  return {
    ...DEFAULT_ETL_RULES,
    ...(cfg?.rules ?? {}),
  };
}

/**
 * Pure static analysis of a single ETL source string with configurable per-rule severities.
 */
export function analyzeEtlSource(
  content: string,
  relPath: string,
  cfg?: QualityCheckDomainConfig,
): { errors: EtlCheckFinding[]; warnings: EtlCheckFinding[] } {
  const rules = resolveEtlRules(cfg);
  const errors: EtlCheckFinding[] = [];
  const warnings: EtlCheckFinding[] = [];
  const ext = path.extname(relPath).toLowerCase();
  const lines = content.split(/\r?\n/);

  const emit = (rule: EtlRuleId, message: string, line?: number) => {
    const sev = rules[rule] ?? DEFAULT_ETL_RULES[rule];
    if (sev === "off") return;
    const finding: EtlCheckFinding = { rule, severity: sev, engine: "builtin", file: relPath, line, message };
    if (sev === "error") errors.push(finding);
    else warnings.push(finding);
  };

  // 1. http-missing-timeout (Python requests/httpx/urllib — balanced-paren call scan)
  if (ext === ".py") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*#/.test(line)) continue;
      const callMatch = line.match(/\b(?:requests|httpx)\.(?:get|post|put|patch|delete|request)\s*\(|\burlopen\s*\(/);
      if (callMatch) {
        // Walk balanced parentheses across up to 30 lines to capture full multi-line call arguments
        let depth = 0;
        let seenOpen = false;
        let callText = "";
        for (let j = i; j < Math.min(lines.length, i + 30); j++) {
          const seg = j === i ? lines[j].slice(callMatch.index ?? 0) : lines[j];
          callText += seg + " ";
          for (const ch of seg) {
            if (ch === "(") {
              depth++;
              seenOpen = true;
            } else if (ch === ")") {
              depth--;
              if (seenOpen && depth <= 0) break;
            }
          }
          if (seenOpen && depth <= 0) break;
        }
        if (!/\btimeout\s*=/.test(callText)) {
          emit(
            "http-missing-timeout",
            "External HTTP call missing explicit `timeout=...` parameter (risk of hanging ETL job).",
            i + 1,
          );
        }
      }
    }
  }

  // 2. non-idempotent-write (blind pandas to_sql replace/append, Spark mode("append") without overwrite, Iceberg .append without overwrite)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:#|\/\/)/.test(line)) continue;
    if (/\.to_sql\s*\([^)]*if_exists\s*=\s*["'](?:replace|append)["']/.test(line)) {
      emit(
        "non-idempotent-write",
        "Non-idempotent pandas `.to_sql(..., if_exists='replace'|'append')` detected; use transactional staging + atomic upsert/partition-replace.",
        i + 1,
      );
    }
    if (/\.mode\s*\(\s*["']append["']\s*\)/.test(line) && !/overwrite|replaceWhere|partitionOverwriteMode/i.test(content)) {
      emit(
        "non-idempotent-write",
        "Blind `.mode('append')` without partition overwrite or idempotent key deduplication.",
        i + 1,
      );
    }
  }

  // 3. bare-except-swallow (Python `except: pass` or `except Exception: pass`)
  if (ext === ".py") {
    const bareExceptRe = /^([ \t]*)except(?:\s+Exception(?:\s+as\s+\w+)?)?\s*:\s*(?:pass\b|\.\.\.)/gm;
    for (const m of content.matchAll(bareExceptRe)) {
      const lineNo = content.slice(0, m.index ?? 0).split(/\r?\n/).length;
      emit("bare-except-swallow", "Silent `except: pass` swallows ETL failures and risks partial/corrupt outputs.", lineNo);
    }
    for (let i = 0; i < lines.length - 1; i++) {
      if (/^[ \t]*except(?:\s+Exception(?:\s+as\s+\w+)?)?\s*:\s*$/.test(lines[i]) && /^[ \t]+(?:pass|\.\.\.)\s*(?:#.*)?$/.test(lines[i + 1])) {
        emit("bare-except-swallow", "Silent `except: pass` swallows ETL failures and risks partial/corrupt outputs.", i + 1);
      }
    }
  }

  // 4. wall-clock-in-transform (`datetime.now()` / `date.today()` used in filtering/windowing rather than audit timestamps)
  if (ext === ".py") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*#/.test(line)) continue;
      if (/\b(?:datetime\.now|datetime\.utcnow|date\.today)\s*\(/.test(line)) {
        // Ignore pure audit/metadata timestamp assignments (updated_at, evaluated_at, created_at, logged_at, ran_at, default arg)
        if (/(?:updated_at|evaluated_at|created_at|logged_at|ran_at|timestamp|def\s+\w+.*=|logger|logging|audit)/i.test(line)) {
          continue;
        }
        emit(
          "wall-clock-in-transform",
          "Direct wall-clock call (`datetime.now()`/`date.today()`) inside ETL logic; inject a deterministic logical run date for reproducible backfills.",
          i + 1,
        );
      }
    }
  }

  // 5. unbounded-collect (Spark / Polars `.collect()` or `.toPandas()` without `.limit(`)
  if (ext === ".py") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*#/.test(line)) continue;
      if (/(?:\.collect\s*\(\s*\)|\.toPandas\s*\(\s*\))/.test(line) && !/\.limit\s*\(|pl\.LazyFrame|lazy/i.test(line)) {
        emit(
          "unbounded-collect",
          "Unbounded `.collect()` / `.toPandas()` can OOM driver memory on large datasets; bound with `.limit()` or stream/partition.",
          i + 1,
        );
      }
    }
  }

  // 6. hardcoded-local-path (`/Users/<name>/` or `C:\Users\<name>\`)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:#|\/\/|\*)/.test(line)) continue;
    if (/(?:\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\)/.test(line)) {
      emit(
        "hardcoded-local-path",
        "Hardcoded developer workstation path detected; use relative paths, config, or environment variables.",
        i + 1,
      );
    }
  }

  // 7. dbt-incremental-no-unique-key
  if (ext === ".sql" && /materialized\s*=\s*['"]incremental['"]/i.test(content) && !/unique_key\s*=/i.test(content)) {
    emit(
      "dbt-incremental-no-unique-key",
      "dbt incremental model omits `unique_key=...` (risk of duplicate rows on backfill/retry).",
      1,
    );
  }

  // 8. airflow-missing-retries
  if (ext === ".py" && /\bwith\s+DAG\s*\(|\bDAG\s*\(/.test(content)) {
    if (!/\bretries\s*[:=]/.test(content) || !/\bcatchup\s*=\s*False\b/.test(content)) {
      emit(
        "airflow-missing-retries",
        "Airflow DAG definition missing explicit `retries` or `catchup=False` guard.",
        1,
      );
    }
  }

  return { errors, warnings };
}

/**
 * Runs tool-first OSS ETL analyzers (`ruff`, `sqlfluff`, `semgrep` when installed & enabled)
 * plus SDD Forge's configurable zero-dependency built-in ETL rules.
 */
export function runEtlCheck(
  rootDir: string,
  opts?: {
    files?: string[];
    config?: QualityCheckDomainConfig;
    builtinOnly?: boolean;
  },
): EtlCheckReport {
  const resolvedRoot = path.resolve(rootDir);
  const files = collectEtlFiles(resolvedRoot, opts?.files);
  const resolvedRules = resolveEtlRules(opts?.config);
  const errors: EtlCheckFinding[] = [];
  const warnings: EtlCheckFinding[] = [];
  const externalToolsRun: string[] = [];

  // 1. Built-in zero-dep configurable checks
  for (const full of files) {
    const rel = path.relative(resolvedRoot, full).replaceAll(path.sep, "/");
    const content = fs.readFileSync(full, "utf8");
    const res = analyzeEtlSource(content, rel, opts?.config);
    errors.push(...res.errors);
    warnings.push(...res.warnings);
  }

  // 2. External OSS analyzers when available on PATH and prefer_external_tools !== false
  // In a contained run none of them runs here: their settings are in the project and can name programs, for example `.sqlfluff`
  const preferExternal = opts?.builtinOnly || isContainedRun() ? false : opts?.config?.prefer_external_tools !== false;
  if (preferExternal && files.length > 0) {
    const pyFiles = files.filter((f) => f.endsWith(".py"));
    if (pyFiles.length > 0 && commandExists("ruff")) {
      externalToolsRun.push("ruff");
      const proc = runCommand(["ruff", "check", "--output-format", "json", ...pyFiles], {
        cwd: resolvedRoot,
      });
      const out = new TextDecoder().decode(proc.stdout).trim();
      if (out.startsWith("[")) {
        try {
          const items = JSON.parse(out) as Array<{
            code?: string;
            message?: string;
            filename?: string;
            location?: { row?: number };
          }>;
          for (const item of items) {
            const code = item.code ?? "ruff";
            const customSev = opts?.config?.rules?.[code] ?? opts?.config?.rules?.[`ruff:${code}`];
            const sev: RuleSeverity = customSev ?? "warn";
            if (sev === "off") continue;
            const finding: EtlCheckFinding = {
              rule: `ruff:${code}`,
              severity: sev,
              engine: "ruff",
              file: item.filename ? path.relative(resolvedRoot, item.filename).replaceAll(path.sep, "/") : "python",
              line: item.location?.row,
              message: item.message ?? `Ruff rule ${code}`,
            };
            if (sev === "error") errors.push(finding);
            else warnings.push(finding);
          }
        } catch {
          // Ignore unparseable ruff output
        }
      }
    }

    const sqlFiles = files.filter((f) => f.endsWith(".sql"));
    if (sqlFiles.length > 0 && commandExists("sqlfluff")) {
      externalToolsRun.push("sqlfluff");
      const proc = runCommand(["sqlfluff", "lint", "--format", "json", ...sqlFiles], {
        cwd: resolvedRoot,
      });
      const out = new TextDecoder().decode(proc.stdout).trim();
      if (out.startsWith("[")) {
        try {
          const items = JSON.parse(out) as Array<{
            filepath?: string;
            violations?: Array<{ code?: string; description?: string; line_no?: number }>;
          }>;
          for (const f of items) {
            for (const v of f.violations ?? []) {
              const code = v.code ?? "sqlfluff";
              const sev: RuleSeverity = opts?.config?.rules?.[`sqlfluff:${code}`] ?? "warn";
              if (sev === "off") continue;
              const finding: EtlCheckFinding = {
                rule: `sqlfluff:${code}`,
                severity: sev,
                engine: "sqlfluff",
                file: f.filepath ? path.relative(resolvedRoot, f.filepath).replaceAll(path.sep, "/") : "sql",
                line: v.line_no,
                message: v.description ?? `SQLFluff rule ${code}`,
              };
              if (sev === "error") errors.push(finding);
              else warnings.push(finding);
            }
          }
        } catch {
          // Ignore unparseable sqlfluff output
        }
      }
    }

    if (fs.existsSync(path.join(resolvedRoot, ".semgrep.yml")) && commandExists("semgrep")) {
      externalToolsRun.push("semgrep");
      const proc = runCommand(["semgrep", "--config", ".semgrep.yml", "--json", "--quiet", ...files], {
        cwd: resolvedRoot,
      });
      const out = new TextDecoder().decode(proc.stdout).trim();
      if (out.startsWith("{")) {
        try {
          const parsed = JSON.parse(out) as {
            results?: Array<{ check_id?: string; path?: string; start?: { line?: number }; extra?: { message?: string; severity?: string } }>;
          };
          for (const r of parsed.results ?? []) {
            const ruleId = r.check_id ?? "semgrep";
            const defaultSev: RuleSeverity = String(r.extra?.severity ?? "").toUpperCase() === "ERROR" ? "error" : "warn";
            const sev: RuleSeverity = opts?.config?.rules?.[`semgrep:${ruleId}`] ?? defaultSev;
            if (sev === "off") continue;
            const finding: EtlCheckFinding = {
              rule: `semgrep:${ruleId}`,
              severity: sev,
              engine: "semgrep",
              file: r.path ? path.relative(resolvedRoot, r.path).replaceAll(path.sep, "/") : "file",
              line: r.start?.line,
              message: r.extra?.message ?? `Semgrep rule ${ruleId}`,
            };
            if (sev === "error") errors.push(finding);
            else warnings.push(finding);
          }
        } catch {
          // Ignore unparseable semgrep output
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    filesScanned: files.length,
    externalToolsRun,
    errors,
    warnings,
    resolvedRules,
  };
}
