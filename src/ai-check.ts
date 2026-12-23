import fs from "node:fs";
import path from "node:path";
import type { QualityCheckDomainConfig, RuleSeverity } from "./types.ts";

export type AiRuleId =
  | "pii-to-external-llm"
  | "unsafe-llm-code-exec"
  | "unsafe-llm-sql-interp"
  | "unbounded-llm-loop"
  | "floating-model-alias"
  | "missing-llm-limits"
  | "unpinned-embedding-dim";

export const DEFAULT_AI_RULES: Record<AiRuleId, RuleSeverity> = {
  "pii-to-external-llm": "error",
  "unsafe-llm-code-exec": "error",
  "unsafe-llm-sql-interp": "error",
  "unbounded-llm-loop": "error",
  "floating-model-alias": "warn",
  "missing-llm-limits": "warn",
  "unpinned-embedding-dim": "warn",
};

export interface AiCheckFinding {
  rule: string;
  severity: "error" | "warn";
  engine: "builtin" | "promptfoo";
  file: string;
  line?: number;
  message: string;
}

export interface AiCheckReport {
  ok: boolean;
  filesScanned: number;
  availableOssTools: string[];
  errors: AiCheckFinding[];
  warnings: AiCheckFinding[];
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

const AI_EXTS = new Set([".py", ".ts", ".js", ".mjs", ".yaml", ".yml", ".sql"]);

const LLM_CALL_RE =
  /\b(?:chat\.completions\.create|responses\.create|messages\.create|generate_content|generateContent|litellm\.completion|invoke_model|anthropic\.messages|openai\.chat)\s*\(/;
const RAW_PII_IDENT_RE =
  /\b(?:customer_email|customer_phone|raw_email|raw_phone|user_email|user_phone|ssn|social_security|credit_card|passport_number|bank_account)\b/i;
const REDACTION_GUARD_RE = /\b(?:redact|mask|anonymize|presidio|sha256|hash_email|scrub_pii|pii_scrub)\b/i;
const LLM_OUTPUT_IDENT_RE =
  /\b(?:llm_output|llm_response|llm_sql|model_output|model_response|completion_text|generated_sql|generated_code|assistant_reply|response\.text|choices\[0\])\b/i;
const FLOATING_MODEL_RE =
  /["'](?:gpt-4o|gpt-4-turbo|gpt-4o-mini|claude-3-5-sonnet-latest|claude-3-7-sonnet-latest|claude-sonnet-latest|gemini-pro|gemini-flash-latest|gemini-2\.5-pro-latest)["']/;

function collectAiFiles(rootDir: string, explicitFiles?: string[]): string[] {
  if (explicitFiles && explicitFiles.length > 0) {
    return explicitFiles
      .map((f) => (path.isAbsolute(f) ? f : path.resolve(rootDir, f)))
      .filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  }

  const out: string[] = [];
  const candidateRoots = ["src", "app", "etl", "scripts", "prompts", "models", "pipelines"];
  const walk = (cur: string) => {
    if (!fs.existsSync(cur)) return;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && AI_EXTS.has(path.extname(entry.name))) {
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

function resolveAiRules(cfg?: QualityCheckDomainConfig): Record<string, RuleSeverity> {
  return {
    ...DEFAULT_AI_RULES,
    ...(cfg?.rules ?? {}),
  };
}

/**
 * Pure static analysis of a single AI Data Product source file with configurable per-rule severities.
 */
export function analyzeAiSource(
  content: string,
  relPath: string,
  cfg?: QualityCheckDomainConfig,
): { errors: AiCheckFinding[]; warnings: AiCheckFinding[] } {
  const rules = resolveAiRules(cfg);
  const errors: AiCheckFinding[] = [];
  const warnings: AiCheckFinding[] = [];
  const lines = content.split(/\r?\n/);

  const emit = (rule: AiRuleId, message: string, line?: number) => {
    const sev = rules[rule] ?? DEFAULT_AI_RULES[rule];
    if (sev === "off") return;
    const finding: AiCheckFinding = { rule, severity: sev, engine: "builtin", file: relPath, line, message };
    if (sev === "error") errors.push(finding);
    else warnings.push(finding);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:#|\/\/|\*)/.test(line)) continue;

    // 1. pii-to-external-llm
    if (LLM_CALL_RE.test(line)) {
      const callWindow = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 10)).join("\n");
      if (RAW_PII_IDENT_RE.test(callWindow) && !REDACTION_GUARD_RE.test(callWindow)) {
        emit(
          "pii-to-external-llm",
          "Raw PII identifier passed near external LLM API call without redaction/masking (use Microsoft Presidio, hashing, or explicit redaction first).",
          i + 1,
        );
      }

      // 6. missing-llm-limits
      if (!/\b(?:max_tokens|max_output_tokens|max_completion_tokens|timeout)\s*[:=]/.test(callWindow)) {
        emit(
          "missing-llm-limits",
          "External LLM call omits both `max_tokens`/`max_output_tokens` and `timeout` guard.",
          i + 1,
        );
      }

      // 4. unbounded-llm-loop: check if line is indented inside a nearby `for` loop without batch/rate/budget guard
      const curIndent = line.match(/^(\s*)/)?.[1].length ?? 0;
      const lookback = lines.slice(Math.max(0, i - 12), i);
      const enclosingFor = lookback.some((prev) => {
        const prevIndent = prev.match(/^(\s*)/)?.[1].length ?? 0;
        return prevIndent < curIndent && /^\s*for\s*(?:\(|[A-Za-z_])/.test(prev);
      });
      if (
        enclosingFor &&
        !/\b(?:Semaphore|RateLimiter|batch|chunk|max_calls|budget|max_items|slice\(|[:]\s*\d+\s*\])/i.test(
          lines.slice(Math.max(0, i - 15), Math.min(lines.length, i + 5)).join("\n"),
        )
      ) {
        emit(
          "unbounded-llm-loop",
          "External LLM API call inside an unbounded `for` loop without batching, concurrency semaphore, or cost/call cap.",
          i + 1,
        );
      }
    }

    // 2. unsafe-llm-code-exec
    if (
      (/\b(?:eval|exec)\s*\(/.test(line) || /\bsubprocess\.\w+\s*\([^)]*shell\s*=\s*True/.test(line)) &&
      LLM_OUTPUT_IDENT_RE.test(lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 2)).join(" "))
    ) {
      emit(
        "unsafe-llm-code-exec",
        "LLM-generated output passed to `eval()` / `exec()` / `subprocess(..., shell=True)` (critical code-injection risk).",
        i + 1,
      );
    }

    // 3. unsafe-llm-sql-interp
    if (
      (/\.(?:execute|query|exec)\s*\(\s*f["']/.test(line) || /\.(?:execute|query|exec)\s*\(\s*`[^`]*\$\{/.test(line)) &&
      LLM_OUTPUT_IDENT_RE.test(line)
    ) {
      emit(
        "unsafe-llm-sql-interp",
        "LLM-generated output interpolated directly into SQL string execution (SQL injection risk; use parameterized queries + read-only allowlist).",
        i + 1,
      );
    }

    // 5. floating-model-alias
    if (FLOATING_MODEL_RE.test(line) && /\bmodel\s*[:=]/.test(line)) {
      emit(
        "floating-model-alias",
        "Floating/unpinned model alias detected; pin an explicit dated/versioned model snapshot for reproducible AI outputs.",
        i + 1,
      );
    }
  }

  // 7. unpinned-embedding-dim
  if (
    /\b(?:pgvector|qdrant|milvus|chromadb|faiss|create_embedding|embeddings\.create|vector_store)\b/i.test(content) &&
    !/\b(?:embedding_dim|dimensions|vector\s*\(\s*\d+\s*\)|embedding_model)\b/i.test(content)
  ) {
    emit(
      "unpinned-embedding-dim",
      "Vector/embedding store usage lacks pinned `embedding_model` and explicit vector dimension declaration.",
      1,
    );
  }

  return { errors, warnings };
}

/**
 * Runs configurable zero-dependency AI Data Product static checks and reports detected OSS AI tools
 * (`promptfoo`, `deepeval`, `ragas`, `garak`) available on PATH.
 */
export function runAiCheck(
  rootDir: string,
  opts?: {
    files?: string[];
    config?: QualityCheckDomainConfig;
  },
): AiCheckReport {
  const resolvedRoot = path.resolve(rootDir);
  const files = collectAiFiles(resolvedRoot, opts?.files);
  const resolvedRules = resolveAiRules(opts?.config);
  const errors: AiCheckFinding[] = [];
  const warnings: AiCheckFinding[] = [];

  for (const full of files) {
    const rel = path.relative(resolvedRoot, full).replaceAll(path.sep, "/");
    const content = fs.readFileSync(full, "utf8");
    const res = analyzeAiSource(content, rel, opts?.config);
    errors.push(...res.errors);
    warnings.push(...res.warnings);
  }

  const availableOssTools: string[] = [];
  if (opts?.config?.prefer_external_tools !== false) {
    for (const bin of ["promptfoo", "deepeval", "garak"]) {
      if (commandExists(bin)) availableOssTools.push(bin);
    }
  }

  return {
    ok: errors.length === 0,
    filesScanned: files.length,
    availableOssTools,
    errors,
    warnings,
    resolvedRules,
  };
}
