import fs from "node:fs";
import path from "node:path";
import { buildMinimalSubprocessEnv, callMcpToolSync, type McpServerSpec } from "./mcp-client.ts";
import {
  redactQaText,
  resolveConfinedRepoPath,
  sanitizeQaUrl,
  type QaFindingInput,
  type QaSeverity,
  type QaSkippedSurface,
} from "./qa-findings.ts";
import { runCommand } from "./run-command.ts";

export interface QaSemanticMetricCheck {
  name: string;
  metric?: string;
  source?: "http_get" | "mcp" | "tool_mf" | "tool_dbt" | "tool_cubejs";
  url?: string;
  value_path?: string;
  mcp_server?: string;
  mcp_tool?: string;
  mcp_args?: Record<string, unknown>;
  mcp_config?: string;
  baseline_sql?: string;
  baseline_value_field?: string;
  expected_value?: number;
  tolerance_abs?: number;
  tolerance_pct?: number;
  severity?: QaSeverity;
}

export interface QaSemanticConfig {
  models?: string[];
  require_certified_fields?: Array<"description" | "owner" | "grain" | "expression">;
  check_physical_refs?: boolean;
  metric_checks?: QaSemanticMetricCheck[];
}

export interface NormalizedSemanticMetric {
  name: string;
  sourceFile: string;
  format: string;
  synonyms: string[];
  certified: boolean;
  description?: string;
  owner?: string;
  grain?: string;
  expression?: string;
  physicalTable?: string;
  physicalColumn?: string;
}

export interface NormalizedSemanticDimension {
  name: string;
  sourceFile: string;
  format: string;
  synonyms: string[];
  explicitPii: boolean;
  explicitSafe: boolean;
  physicalTable?: string;
  physicalColumn?: string;
}

export interface NormalizedSemanticModel {
  format: "dbt-metricflow" | "cube" | "snowflake-cortex" | "powerbi-bim" | "generic-semantic";
  sourceFile: string;
  metrics: NormalizedSemanticMetric[];
  dimensions: NormalizedSemanticDimension[];
  tables: string[];
}

export interface QaSemanticRunnerContext {
  targetRoot: string;
  config: QaSemanticConfig;
  minReproRuns: number;
  maxDurationMs: number;
  allowMcpExec?: boolean;
  allowMcpEnvVars?: string[];
  allowExternalRunners?: boolean;
  binaryProbe: (name: string) => string | null;
  validateUrl: (rawUrl: string) => { ok: true; url: URL } | { ok: false; error: string };
  fetchGet: (url: string) => Promise<{ ok: true; status: number; body: string } | { ok: false; failureClass: string; error: string }>;
  validateSql: (sql: string) => { ok: true; normalized: string } | { ok: false; error: string };
  queryData?: (sql: string) => Promise<Record<string, unknown>[]>;
}

const SAFE_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_METRIC_ARG_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const PII_NAME_HINT_RE = /(^|_)(email|e_mail|phone|mobile|ssn|social_security|passport|credit_card|card_number|iban|dob|date_of_birth|street_address|home_address)($|_)/i;

function asString(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim()) return v.trim();
  return undefined;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean);
}

function hasExplicitPiiTag(obj: Record<string, unknown>): boolean {
  if (obj.pii === true || obj.is_pii === true || obj.contains_pii === true) return true;
  const cls = String(obj.classification ?? obj.sensitivity ?? obj.data_classification ?? "").toLowerCase();
  if (cls === "pii" || cls === "restricted_pii" || cls === "personal_data" || cls === "sensitive_pii") return true;
  const meta = (obj.meta && typeof obj.meta === "object" ? obj.meta : {}) as Record<string, unknown>;
  if (meta.pii === true || String(meta.classification ?? "").toLowerCase() === "pii") return true;
  const tags = [...asStringArray(obj.tags), ...asStringArray(meta.tags)].map((t) => t.toLowerCase());
  return tags.some((t) => t === "pii" || t === "raw_pii" || t === "classification:pii");
}

function hasExplicitSafeTag(obj: Record<string, unknown>): boolean {
  if (obj.pii === false || obj.masked === true || obj.hashed === true) return true;
  const meta = (obj.meta && typeof obj.meta === "object" ? obj.meta : {}) as Record<string, unknown>;
  if (meta.pii === false || meta.masked === true || meta.hashed === true) return true;
  const name = String(obj.name ?? "").toLowerCase();
  return name.includes("_hash") || name.includes("_masked") || name.includes("_redacted");
}

function extractSimpleColumn(expr: unknown): string | undefined {
  const s = asString(expr);
  if (!s) return undefined;
  const cleaned = s.replace(/^\{CUBE\}\./i, "").trim();
  return SAFE_IDENTIFIER_RE.test(cleaned) ? cleaned : undefined;
}

function extractSimpleTable(raw: unknown): string | undefined {
  const s = asString(raw);
  if (!s) return undefined;
  // Strip optional schema prefix for SQLite/simple verification; skip dbt Jinja ref('...')
  if (s.includes("{{") || s.includes("(") || s.includes(" ")) return undefined;
  const parts = s.split(".").map((p) => p.replace(/^["'`]|["'`]$/g, "").trim());
  const tail = parts[parts.length - 1];
  return tail && SAFE_IDENTIFIER_RE.test(tail) ? tail : undefined;
}

/**
 * Normalizes a structured semantic file (dbt/MetricFlow YAML, Cube YAML, Snowflake Cortex YAML,
 * Power BI `model.bim` JSON, or generic semantic YAML) into one canonical internal model.
 * Raw `.tmdl` files are intentionally rejected here unless converted via an installed exporter.
 */
export function parseStructuredSemanticFile(
  absPath: string,
  relPath: string,
): { ok: true; model: NormalizedSemanticModel } | { ok: false; skippedReason: string } {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".tmdl")) {
    return {
      ok: false,
      skippedReason: `Raw Power BI TMDL '${relPath}' is not parsed directly; install 'pbi-tools' or export structured 'model.bim' JSON.`,
    };
  }

  let doc: unknown;
  try {
    const text = fs.readFileSync(absPath, "utf8");
    doc = lower.endsWith(".json") || lower.endsWith(".bim") ? JSON.parse(text) : Bun.YAML.parse(text);
  } catch (err) {
    return {
      ok: false,
      skippedReason: `Could not parse semantic file '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, skippedReason: `Semantic file '${relPath}' did not contain an object root.` };
  }

  const root = doc as Record<string, unknown>;
  const metrics: NormalizedSemanticMetric[] = [];
  const dimensions: NormalizedSemanticDimension[] = [];
  const tables = new Set<string>();

  // 1. Power BI `model.bim` JSON
  if (root.model && typeof root.model === "object" && Array.isArray((root.model as Record<string, unknown>).tables)) {
    const modelObj = root.model as { tables: Array<Record<string, unknown>> };
    for (const tbl of modelObj.tables) {
      const tblName = extractSimpleTable(tbl.name);
      if (tblName) tables.add(tblName);
      const cols = Array.isArray(tbl.columns) ? (tbl.columns as Array<Record<string, unknown>>) : [];
      for (const col of cols) {
        const name = asString(col.name);
        if (!name) continue;
        dimensions.push({
          name,
          sourceFile: relPath,
          format: "powerbi-bim",
          synonyms: asStringArray(col.synonyms),
          explicitPii: hasExplicitPiiTag(col),
          explicitSafe: hasExplicitSafeTag(col),
          physicalTable: tblName,
          physicalColumn: extractSimpleColumn(col.sourceColumn ?? col.name),
        });
      }
      const measures = Array.isArray(tbl.measures) ? (tbl.measures as Array<Record<string, unknown>>) : [];
      for (const m of measures) {
        const name = asString(m.name);
        if (!name) continue;
        const annotations = Array.isArray(m.annotations) ? (m.annotations as Array<{ name?: string; value?: string }>) : [];
        const annMap = Object.fromEntries(annotations.filter((a) => a.name).map((a) => [String(a.name).toLowerCase(), String(a.value ?? "")]));
        metrics.push({
          name,
          sourceFile: relPath,
          format: "powerbi-bim",
          synonyms: asStringArray(m.synonyms),
          certified: Boolean(m.certified === true || annMap.certified === "true"),
          description: asString(m.description),
          owner: asString(m.owner ?? annMap.owner),
          grain: asString(m.grain ?? annMap.grain),
          expression: asString(Array.isArray(m.expression) ? m.expression.join("\n") : m.expression),
          physicalTable: tblName,
        });
      }
    }
    return {
      ok: true,
      model: { format: "powerbi-bim", sourceFile: relPath, metrics, dimensions, tables: [...tables] },
    };
  }

  // 2. dbt Semantic Layer / MetricFlow YAML (`semantic_models:` and/or `metrics:`)
  if (Array.isArray(root.semantic_models)) {
    for (const sm of root.semantic_models as Array<Record<string, unknown>>) {
      const tblName = extractSimpleTable(sm.model ?? sm.table ?? sm.name);
      if (tblName) tables.add(tblName);
      for (const d of (Array.isArray(sm.dimensions) ? sm.dimensions : []) as Array<Record<string, unknown>>) {
        const name = asString(d.name);
        if (!name) continue;
        dimensions.push({
          name,
          sourceFile: relPath,
          format: "dbt-metricflow",
          synonyms: asStringArray(d.synonyms ?? (d.meta as Record<string, unknown> | undefined)?.synonyms),
          explicitPii: hasExplicitPiiTag(d),
          explicitSafe: hasExplicitSafeTag(d),
          physicalTable: tblName,
          physicalColumn: extractSimpleColumn(d.expr ?? d.name),
        });
      }
      for (const ms of (Array.isArray(sm.measures) ? sm.measures : []) as Array<Record<string, unknown>>) {
        const name = asString(ms.name);
        if (!name) continue;
        const meta = (ms.meta && typeof ms.meta === "object" ? ms.meta : {}) as Record<string, unknown>;
        metrics.push({
          name,
          sourceFile: relPath,
          format: "dbt-metricflow",
          synonyms: asStringArray(ms.synonyms ?? meta.synonyms),
          certified: Boolean(ms.certified === true || meta.certified === true),
          description: asString(ms.description),
          owner: asString(ms.owner ?? meta.owner),
          grain: asString(ms.grain ?? meta.grain),
          expression: asString(ms.expr ?? ms.agg),
          physicalTable: tblName,
          physicalColumn: extractSimpleColumn(ms.expr),
        });
      }
    }
    for (const m of (Array.isArray(root.metrics) ? root.metrics : []) as Array<Record<string, unknown>>) {
      const name = asString(m.name);
      if (!name) continue;
      const meta = (m.meta && typeof m.meta === "object" ? m.meta : {}) as Record<string, unknown>;
      metrics.push({
        name,
        sourceFile: relPath,
        format: "dbt-metricflow",
        synonyms: asStringArray(m.synonyms ?? meta.synonyms),
        certified: Boolean(m.certified === true || meta.certified === true),
        description: asString(m.description),
        owner: asString(m.owner ?? meta.owner),
        grain: asString(m.grain ?? meta.grain),
        expression: asString(m.expr ?? (m.type_params as Record<string, unknown> | undefined)?.measure ?? m.type),
      });
    }
    return {
      ok: true,
      model: { format: "dbt-metricflow", sourceFile: relPath, metrics, dimensions, tables: [...tables] },
    };
  }

  // 3. Cube YAML (`cubes:`)
  if (Array.isArray(root.cubes)) {
    for (const cube of root.cubes as Array<Record<string, unknown>>) {
      const tblName = extractSimpleTable(cube.sql_table ?? cube.name);
      if (tblName) tables.add(tblName);
      for (const d of (Array.isArray(cube.dimensions) ? cube.dimensions : []) as Array<Record<string, unknown>>) {
        const name = asString(d.name);
        if (!name) continue;
        dimensions.push({
          name,
          sourceFile: relPath,
          format: "cube",
          synonyms: asStringArray(d.synonyms ?? (d.meta as Record<string, unknown> | undefined)?.synonyms),
          explicitPii: hasExplicitPiiTag(d),
          explicitSafe: hasExplicitSafeTag(d),
          physicalTable: tblName,
          physicalColumn: extractSimpleColumn(d.sql ?? d.name),
        });
      }
      for (const ms of (Array.isArray(cube.measures) ? cube.measures : []) as Array<Record<string, unknown>>) {
        const name = asString(ms.name);
        if (!name) continue;
        const meta = (ms.meta && typeof ms.meta === "object" ? ms.meta : {}) as Record<string, unknown>;
        metrics.push({
          name,
          sourceFile: relPath,
          format: "cube",
          synonyms: asStringArray(ms.synonyms ?? meta.synonyms),
          certified: Boolean(ms.certified === true || meta.certified === true),
          description: asString(ms.description),
          owner: asString(ms.owner ?? meta.owner),
          grain: asString(ms.grain ?? meta.grain),
          expression: asString(ms.sql ?? ms.type),
          physicalTable: tblName,
          physicalColumn: extractSimpleColumn(ms.sql),
        });
      }
    }
    return {
      ok: true,
      model: { format: "cube", sourceFile: relPath, metrics, dimensions, tables: [...tables] },
    };
  }

  // 4. Snowflake Cortex Semantic YAML (`tables:` with `base_table:` / `dimensions:` / `measures:` / `facts:`)
  if (Array.isArray(root.tables)) {
    for (const tbl of root.tables as Array<Record<string, unknown>>) {
      const baseTbl = (tbl.base_table && typeof tbl.base_table === "object" ? (tbl.base_table as Record<string, unknown>).table : tbl.base_table) ?? tbl.name;
      const tblName = extractSimpleTable(baseTbl);
      if (tblName) tables.add(tblName);
      for (const d of (Array.isArray(tbl.dimensions) ? tbl.dimensions : []) as Array<Record<string, unknown>>) {
        const name = asString(d.name);
        if (!name) continue;
        dimensions.push({
          name,
          sourceFile: relPath,
          format: "snowflake-cortex",
          synonyms: asStringArray(d.synonyms),
          explicitPii: hasExplicitPiiTag(d),
          explicitSafe: hasExplicitSafeTag(d),
          physicalTable: tblName,
          physicalColumn: extractSimpleColumn(d.expr ?? d.name),
        });
      }
      const mList = [
        ...(Array.isArray(tbl.measures) ? tbl.measures : []),
        ...(Array.isArray(tbl.facts) ? tbl.facts : []),
        ...(Array.isArray(tbl.metrics) ? tbl.metrics : []),
      ] as Array<Record<string, unknown>>;
      for (const ms of mList) {
        const name = asString(ms.name);
        if (!name) continue;
        metrics.push({
          name,
          sourceFile: relPath,
          format: "snowflake-cortex",
          synonyms: asStringArray(ms.synonyms),
          certified: Boolean(ms.certified === true),
          description: asString(ms.description),
          owner: asString(ms.owner),
          grain: asString(ms.grain),
          expression: asString(ms.expr),
          physicalTable: tblName,
          physicalColumn: extractSimpleColumn(ms.expr),
        });
      }
    }
    return {
      ok: true,
      model: { format: "snowflake-cortex", sourceFile: relPath, metrics, dimensions, tables: [...tables] },
    };
  }

  // 5. Generic Semantic / Enterprise Context YAML (`metrics:` and/or `dimensions:`)
  if (Array.isArray(root.metrics) || Array.isArray(root.dimensions)) {
    const defaultTable = extractSimpleTable(root.table ?? root.physical_table);
    if (defaultTable) tables.add(defaultTable);
    for (const d of (Array.isArray(root.dimensions) ? root.dimensions : []) as Array<Record<string, unknown>>) {
      const name = asString(d.name);
      if (!name) continue;
      const tblName = extractSimpleTable(d.table) ?? defaultTable;
      if (tblName) tables.add(tblName);
      dimensions.push({
        name,
        sourceFile: relPath,
        format: "generic-semantic",
        synonyms: asStringArray(d.synonyms),
        explicitPii: hasExplicitPiiTag(d),
        explicitSafe: hasExplicitSafeTag(d),
        physicalTable: tblName,
        physicalColumn: extractSimpleColumn(d.column ?? d.expr ?? d.name),
      });
    }
    for (const m of (Array.isArray(root.metrics) ? root.metrics : []) as Array<Record<string, unknown>>) {
      const name = asString(m.name);
      if (!name) continue;
      const tblName = extractSimpleTable(m.table) ?? defaultTable;
      if (tblName) tables.add(tblName);
      metrics.push({
        name,
        sourceFile: relPath,
        format: "generic-semantic",
        synonyms: asStringArray(m.synonyms),
        certified: Boolean(m.certified === true),
        description: asString(m.description),
        owner: asString(m.owner),
        grain: asString(m.grain),
        expression: asString(m.expression ?? m.expr ?? m.formula),
        physicalTable: tblName,
        physicalColumn: extractSimpleColumn(m.column),
      });
    }
    return {
      ok: true,
      model: { format: "generic-semantic", sourceFile: relPath, metrics, dimensions, tables: [...tables] },
    };
  }

  return {
    ok: false,
    skippedReason: `Unrecognized semantic format in '${relPath}' (expected dbt semantic_models, Cube cubes, Cortex tables, Power BI model.bim, or generic metrics/dimensions YAML).`,
  };
}

export function extractValueByDotPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath) return obj;
  let cur: unknown = obj;
  for (const seg of dotPath.split(".").map((s) => s.trim()).filter(Boolean)) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)];
    } else {
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

export function extractNumericScalar(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  if (Array.isArray(value) && value.length > 0) {
    return extractNumericScalar(value[0]);
  }
  if (value && typeof value === "object") {
    const vals = Object.values(value as Record<string, unknown>);
    if (vals.length === 1) return extractNumericScalar(vals[0]);
  }
  return null;
}

export function compareNumericWithinTolerance(
  observed: number,
  baseline: number,
  toleranceAbs?: number,
  tolerancePct?: number,
): { ok: boolean; absDiff: number; pctDiff: number | null; detail: string } {
  const EPS = 1e-12;
  const absDiff = Math.abs(observed - baseline);
  const effAbs = toleranceAbs ?? 0;
  if (baseline === 0) {
    const ok = absDiff <= effAbs + EPS;
    return {
      ok,
      absDiff,
      pctDiff: null,
      detail: `observed=${observed}, baseline=0, absDiff=${absDiff} (maxAbs=${effAbs})`,
    };
  }
  const pctDiff = (absDiff / Math.abs(baseline)) * 100;
  const withinAbs = toleranceAbs !== undefined && absDiff <= toleranceAbs + EPS;
  const withinPct = tolerancePct !== undefined && pctDiff <= tolerancePct + EPS;
  const ok =
    toleranceAbs === undefined && tolerancePct === undefined
      ? absDiff <= EPS
      : withinAbs || withinPct;
  return {
    ok,
    absDiff,
    pctDiff,
    detail: `observed=${observed}, baseline=${baseline}, absDiff=${absDiff.toFixed(6)}, pctDiff=${pctDiff.toFixed(4)}%`,
  };
}

/**
 * Executes `surfaces.semantic` (IMP-023):
 *  - Static namespace collisions, ambiguous synonyms, certified KPI governance, and PII dimension checks
 *  - Optional read-only physical table/column reference verification
 *  - Live metric reconciliation via GET / read-only MCP / fixed allowlisted CLI tools vs. SQL/golden baseline
 */
export async function runSemanticQaSurface(
  ctx: QaSemanticRunnerContext,
): Promise<{ findings: QaFindingInput[]; skipped: QaSkippedSurface[]; checksRun: number }> {
  const findings: QaFindingInput[] = [];
  const skipped: QaSkippedSurface[] = [];
  const models: NormalizedSemanticModel[] = [];
  /** Files that were read and metrics that were compared. */
  let checksRun = 0;
  const requiredFields = ctx.config.require_certified_fields ?? ["description", "owner", "grain"];

  // 1. Parse configured semantic model files (symlink-safe repo confinement)
  for (const rel of ctx.config.models ?? []) {
    const modelCheck = resolveConfinedRepoPath(ctx.targetRoot, rel, "surfaces.semantic.models");
    if (!modelCheck.ok) {
      findings.push({
        severity: "high",
        surface: "semantic",
        adapter: "semantic_parser",
        failureClass: "path_escape_blocked",
        title: `Semantic model path '${rel}' rejected`,
        target: rel,
        expected: "Semantic model path confined within target root without symlinks",
        actual: modelCheck.error,
        reproRuns: ctx.minReproRuns,
        reproPassed: 0,
        repro: { kind: "semantic_model", summary: `Confine semantic model path '${rel}' inside target root` },
      });
      continue;
    }
    const abs = modelCheck.absPath;
    if (!fs.existsSync(abs)) {
      skipped.push({ surface: "semantic", adapter: "semantic_parser", reason: `Semantic file not found: '${rel}'.`, required: true });
      continue;
    }
    const parsed = parseStructuredSemanticFile(abs, rel);
    if (!parsed.ok) {
      skipped.push({ surface: "semantic", adapter: "semantic_parser", reason: parsed.skippedReason, required: true });
      continue;
    }
    models.push(parsed.model);
    checksRun++;
  }

  // 2. Deterministic static KPI namespace, synonym, governance & PII checks
  const metricNameOwners = new Map<string, NormalizedSemanticMetric[]>();
  const synonymOwners = new Map<string, Array<{ kind: string; name: string; file: string }>>();

  for (const model of models) {
    for (const m of model.metrics) {
      const key = m.name.trim().toLowerCase();
      const list = metricNameOwners.get(key) ?? [];
      list.push(m);
      metricNameOwners.set(key, list);

      for (const syn of m.synonyms) {
        const sk = syn.trim().toLowerCase();
        const sList = synonymOwners.get(sk) ?? [];
        sList.push({ kind: "metric", name: m.name, file: m.sourceFile });
        synonymOwners.set(sk, sList);
      }

      if (m.certified) {
        const missing = requiredFields.filter((field) => !m[field]);
        if (missing.length > 0) {
          findings.push({
            severity: "high",
            surface: "semantic",
            adapter: model.format,
            failureClass: "certified_kpi_missing_governance",
            title: `Certified KPI '${m.name}' missing required metadata [${missing.join(", ")}]`,
            target: `${m.sourceFile}#${m.name}`,
            expected: `Certified KPI declares: ${requiredFields.join(", ")}`,
            actual: `Missing field(s): ${missing.join(", ")}`,
            reproRuns: ctx.minReproRuns,
            reproPassed: 0,
            repro: { kind: "semantic_model", summary: `Inspect certified KPI '${m.name}' in '${m.sourceFile}'` },
          });
        }
      }
    }

    for (const d of model.dimensions) {
      for (const syn of d.synonyms) {
        const sk = syn.trim().toLowerCase();
        const sList = synonymOwners.get(sk) ?? [];
        sList.push({ kind: "dimension", name: d.name, file: d.sourceFile });
        synonymOwners.set(sk, sList);
      }

      if (d.explicitPii && !d.explicitSafe) {
        findings.push({
          severity: "critical",
          surface: "semantic",
          adapter: model.format,
          failureClass: "semantic_pii_dimension_exposed",
          title: `Explicitly tagged PII dimension '${d.name}' exposed in semantic model`,
          target: `${d.sourceFile}#${d.name}`,
          expected: "Raw PII columns must be masked/hashed or excluded from semantic dimensions",
          actual: `Dimension '${d.name}' has explicit PII classification without masking`,
          reproRuns: ctx.minReproRuns,
          reproPassed: 0,
          repro: { kind: "semantic_model", summary: `Inspect PII dimension '${d.name}' in '${d.sourceFile}'` },
        });
      } else if (!d.explicitSafe && PII_NAME_HINT_RE.test(d.name)) {
        // Identifier-only suspicion -> non-blocking medium warning (never false-blocking critical/high)
        findings.push({
          severity: "medium",
          surface: "semantic",
          adapter: model.format,
          failureClass: "semantic_pii_name_warning",
          title: `Dimension '${d.name}' matches PII naming pattern without explicit pii:false/masked annotation`,
          target: `${d.sourceFile}#${d.name}`,
          expected: "Classify sensitive-looking dimensions explicitly (pii: false / masked: true) or hash/exclude",
          actual: `Dimension '${d.name}' matched identifier heuristic without explicit classification`,
          reproRuns: ctx.minReproRuns,
          reproPassed: 0,
          repro: { kind: "semantic_model", summary: `Review PII classification of '${d.name}' in '${d.sourceFile}'` },
        });
      }
    }
  }

  for (const [normName, owners] of metricNameOwners.entries()) {
    if (owners.length > 1) {
      findings.push({
        severity: "critical",
        surface: "semantic",
        adapter: "semantic_namespace",
        failureClass: "duplicate_metric_name",
        title: `Duplicate case-normalized metric name '${normName}' defined ${owners.length} times`,
        target: owners.map((o) => `${o.sourceFile}#${o.name}`).join(", "),
        expected: "Unique case-normalized metric names across semantic models",
        actual: `Conflicting definitions: ${owners.map((o) => `${o.sourceFile}#${o.name}`).join(" vs ")}`,
        reproRuns: ctx.minReproRuns,
        reproPassed: 0,
        repro: { kind: "semantic_model", summary: `Resolve duplicate metric '${normName}' across semantic files` },
      });
    }
  }

  for (const [syn, owners] of synonymOwners.entries()) {
    const distinctNames = new Set(owners.map((o) => `${o.kind}:${o.name.toLowerCase()}`));
    if (distinctNames.size > 1) {
      findings.push({
        severity: "high",
        surface: "semantic",
        adapter: "semantic_namespace",
        failureClass: "ambiguous_synonym",
        title: `Ambiguous semantic synonym '${syn}' shared by ${distinctNames.size} distinct entities`,
        target: owners.map((o) => `${o.file}#${o.name}`).join(", "),
        expected: "Every business synonym maps unambiguously to one metric or dimension",
        actual: `Claimed by: ${[...distinctNames].join(", ")}`,
        reproRuns: ctx.minReproRuns,
        reproPassed: 0,
        repro: { kind: "semantic_model", summary: `Disambiguate synonym '${syn}' across semantic definitions` },
      });
    }
  }

  // 3. Physical table & column reference checks through existing read-only DB seam
  if (ctx.config.check_physical_refs !== false && models.length > 0) {
    if (!ctx.queryData) {
      skipped.push({
        surface: "semantic",
        adapter: "physical_refs",
        reason: "No read-only surfaces.data adapter configured; skipped live physical table/column verification.",
      });
    } else {
      const checkedTables = new Map<string, boolean>();
      const checkTable = async (tbl: string): Promise<boolean> => {
        if (checkedTables.has(tbl)) return checkedTables.get(tbl)!;
        try {
          await ctx.queryData!(`SELECT 1 FROM ${tbl} LIMIT 0`);
          checkedTables.set(tbl, true);
          return true;
        } catch {
          checkedTables.set(tbl, false);
          return false;
        }
      };

      for (const model of models) {
        for (const tbl of model.tables) {
          if (!SAFE_IDENTIFIER_RE.test(tbl)) continue;
          const exists = await checkTable(tbl);
          if (!exists) {
            findings.push({
              severity: "critical",
              surface: "semantic",
              adapter: "physical_refs",
              failureClass: "missing_physical_table",
              title: `Semantic model '${model.sourceFile}' references missing physical table '${tbl}'`,
              target: `${model.sourceFile}#${tbl}`,
              expected: `Physical table '${tbl}' exists in read-only database`,
              actual: `Read-only probe 'SELECT 1 FROM ${tbl} LIMIT 0' failed`,
              reproRuns: ctx.minReproRuns,
              reproPassed: 0,
              repro: { kind: "sql_readonly", sql: `SELECT 1 FROM ${tbl} LIMIT 0`, summary: `Verify table '${tbl}' exists` },
            });
          }
        }

        const colChecks: Array<{ tbl: string; col: string; owner: string }> = [];
        for (const d of model.dimensions) {
          if (d.physicalTable && d.physicalColumn) colChecks.push({ tbl: d.physicalTable, col: d.physicalColumn, owner: d.name });
        }
        for (const m of model.metrics) {
          if (m.physicalTable && m.physicalColumn) colChecks.push({ tbl: m.physicalTable, col: m.physicalColumn, owner: m.name });
        }

        for (const cc of colChecks) {
          if (!SAFE_IDENTIFIER_RE.test(cc.tbl) || !SAFE_IDENTIFIER_RE.test(cc.col)) continue;
          if (!(await checkTable(cc.tbl))) continue;
          try {
            await ctx.queryData!(`SELECT ${cc.col} FROM ${cc.tbl} LIMIT 0`);
          } catch {
            findings.push({
              severity: "high",
              surface: "semantic",
              adapter: "physical_refs",
              failureClass: "missing_physical_column",
              title: `Semantic entity '${cc.owner}' references missing column '${cc.tbl}.${cc.col}'`,
              target: `${model.sourceFile}#${cc.owner}`,
              expected: `Column '${cc.col}' exists on table '${cc.tbl}'`,
              actual: `Read-only probe 'SELECT ${cc.col} FROM ${cc.tbl} LIMIT 0' failed`,
              reproRuns: ctx.minReproRuns,
              reproPassed: 0,
              repro: { kind: "sql_readonly", sql: `SELECT ${cc.col} FROM ${cc.tbl} LIMIT 0`, summary: `Verify column '${cc.tbl}.${cc.col}' exists` },
            });
          }
        }
      }
    }
  }

  // 4. Live metric reconciliation (strictly GET / read-only MCP / fixed allowlisted CLI tools; ZERO POST)
  for (const mc of ctx.config.metric_checks ?? []) {
    const source = mc.source ?? (mc.url ? "http_get" : mc.mcp_server ? "mcp" : "http_get");

    let baselineValue: number | null = mc.expected_value !== undefined ? mc.expected_value : null;
    if (mc.baseline_sql) {
      const sqlCheck = ctx.validateSql(mc.baseline_sql);
      if (!sqlCheck.ok) {
        findings.push({
          severity: "high",
          surface: "semantic",
          adapter: "metric_reconciliation",
          failureClass: "readonly_sql_policy_violation",
          title: `Semantic baseline_sql for '${mc.name}' blocked by read-only SQL guard`,
          target: `semantic:${mc.name}`,
          expected: "Read-only SELECT/WITH baseline SQL query",
          actual: sqlCheck.error,
          reproRuns: ctx.minReproRuns,
          reproPassed: 0,
          repro: { kind: "sql_readonly", sql: mc.baseline_sql, summary: `Fix non-readonly baseline_sql for '${mc.name}'` },
        });
        continue;
      }
      if (!ctx.queryData) {
        skipped.push({
          surface: "semantic",
          adapter: "metric_reconciliation",
          required: true,
          reason: `Metric check '${mc.name}' requires surfaces.data adapter to run baseline_sql.`,
        });
        continue;
      }
      try {
        const rows = await ctx.queryData(sqlCheck.normalized);
        const rawVal = mc.baseline_value_field ? extractValueByDotPath(rows[0], mc.baseline_value_field) : rows[0];
        baselineValue = extractNumericScalar(rawVal);
      } catch (err) {
        findings.push({
          severity: "high",
          surface: "semantic",
          adapter: "metric_reconciliation",
          failureClass: "baseline_sql_error",
          title: `Baseline SQL failed for semantic metric '${mc.name}'`,
          target: `semantic:${mc.name}`,
          expected: "Baseline SQL returns a numeric scalar",
          actual: err instanceof Error ? err.message : String(err),
          reproRuns: ctx.minReproRuns,
          reproPassed: 0,
          repro: { kind: "sql_readonly", sql: sqlCheck.normalized, summary: `Run baseline SQL for '${mc.name}'` },
        });
        continue;
      }
    }

    if (baselineValue === null) {
      skipped.push({
        surface: "semantic",
        adapter: "metric_reconciliation",
        required: true,
        reason: `Metric check '${mc.name}' had neither numeric expected_value nor resolvable baseline_sql scalar.`,
      });
      continue;
    }

    const fetchObservedScalar = async (): Promise<
      { ok: true; value: number; target: string; summary: string } | { ok: false; skipped?: boolean; failureClass: string; error: string; target: string }
    > => {
      if (source === "http_get") {
        if (!mc.url) {
          return { ok: false, skipped: true, failureClass: "missing_config", error: "Missing url for http_get semantic check", target: mc.name };
        }
        const urlCheck = ctx.validateUrl(mc.url);
        if (!urlCheck.ok) {
          return { ok: false, failureClass: "safety_policy_violation", error: urlCheck.error, target: mc.url };
        }
        const res = await ctx.fetchGet(urlCheck.url.toString());
        if (!res.ok) {
          return { ok: false, skipped: res.failureClass === "budget_exceeded", failureClass: res.failureClass, error: res.error, target: mc.url };
        }
        if (res.status >= 400) {
          return { ok: false, failureClass: "http_error", error: `HTTP ${res.status}`, target: mc.url };
        }
        try {
          const parsed = JSON.parse(res.body);
          const scalar = extractNumericScalar(extractValueByDotPath(parsed, mc.value_path));
          if (scalar === null) {
            return { ok: false, failureClass: "non_numeric_metric", error: `Value at '${mc.value_path ?? "$"}' is not numeric`, target: mc.url };
          }
          return { ok: true, value: scalar, target: mc.url, summary: `GET ${sanitizeQaUrl(mc.url)}` };
        } catch {
          return { ok: false, failureClass: "invalid_json", error: "Semantic endpoint returned non-JSON body", target: mc.url };
        }
      }

      if (source === "mcp") {
        if (!ctx.allowMcpExec) {
          return {
            ok: false,
            skipped: true,
            failureClass: "mcp_exec_not_opted_in",
            error:
              "MCP command execution from .mcp.json requires operator CLI flag --allow-mcp-exec (repo config cannot self-authorize).",
            target: mc.name,
          };
        }
        if (!mc.mcp_server || !mc.mcp_tool) {
          return { ok: false, skipped: true, failureClass: "missing_config", error: "Missing mcp_server/mcp_tool", target: mc.name };
        }
        const mcpCheck = resolveConfinedRepoPath(
          ctx.targetRoot,
          mc.mcp_config ?? ".mcp.json",
          "surfaces.semantic.metric_checks.mcp_config",
        );
        if (!mcpCheck.ok) {
          return {
            ok: false,
            failureClass: "path_escape_blocked",
            error: mcpCheck.error,
            target: mc.mcp_config ?? ".mcp.json",
          };
        }
        const mcpConfigPath = mcpCheck.absPath;
        if (!fs.existsSync(mcpConfigPath)) {
          return { ok: false, skipped: true, failureClass: "missing_mcp_config", error: `MCP config not found at '${mc.mcp_config ?? ".mcp.json"}'`, target: mc.mcp_server };
        }
        const parsedCfg = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")) as {
          mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
        };
        const srv = parsedCfg.mcpServers?.[mc.mcp_server];
        if (!srv?.command) {
          return { ok: false, skipped: true, failureClass: "missing_mcp_server", error: `MCP server '${mc.mcp_server}' not configured`, target: mc.mcp_server };
        }
        const spec: McpServerSpec = {
          command: srv.command,
          args: Array.isArray(srv.args) ? srv.args : [],
          env: srv.env,
          allowedEnvExpandVars: ctx.allowMcpEnvVars ?? [],
          cwd: ctx.targetRoot,
        };
        const res = callMcpToolSync(spec, mc.mcp_tool, mc.mcp_args ?? {});
        if (res.isError) {
          return { ok: false, failureClass: "mcp_error", error: redactQaText(res.text, 200), target: `mcp:${mc.mcp_server}/${mc.mcp_tool}` };
        }
        const parsed = res.json ?? (() => { try { return JSON.parse(res.text); } catch { return res.text; } })();
        const scalar = extractNumericScalar(extractValueByDotPath(parsed, mc.value_path));
        if (scalar === null) {
          return { ok: false, failureClass: "non_numeric_metric", error: `MCP result did not resolve to numeric scalar`, target: `mcp:${mc.mcp_server}/${mc.mcp_tool}` };
        }
        return { ok: true, value: scalar, target: `mcp:${mc.mcp_server}/${mc.mcp_tool}`, summary: `MCP ${mc.mcp_server}.${mc.mcp_tool}` };
      }

      // Fixed allowlisted external CLI tools (`tool_mf`, `tool_dbt`, `tool_cubejs`) — require operator CLI `--allow-external-runners`
      const binName = source === "tool_mf" ? "mf" : source === "tool_dbt" ? "dbt" : "cubejs";
      if (!ctx.allowExternalRunners) {
        return {
          ok: false,
          skipped: true,
          failureClass: "external_runner_not_opted_in",
          error: `External '${binName}' CLI runner requires operator CLI flag --allow-external-runners.`,
          target: binName,
        };
      }
      const binPath = ctx.binaryProbe(binName);
      if (!binPath) {
        return { ok: false, skipped: true, failureClass: "tool_not_installed", error: `External '${binName}' CLI not found on PATH.`, target: binName };
      }
      const metricName = mc.metric ?? mc.name;
      if (!SAFE_METRIC_ARG_RE.test(metricName)) {
        return {
          ok: false,
          failureClass: "safety_policy_violation",
          error: `Unsafe metric identifier '${redactQaText(metricName, 40)}' rejected (alphanumeric/._- only).`,
          target: binName,
        };
      }
      const argv =
        source === "tool_mf"
          ? [binPath, "query", "--metrics", metricName]
          : source === "tool_dbt"
            ? [binPath, "sl", "query", "--metrics", metricName]
            : [binPath, "query", "--measure", metricName];
      const proc = runCommand(argv, {
        cwd: ctx.targetRoot,
        env: buildMinimalSubprocessEnv(),
        timeout: Math.min(20_000, ctx.maxDurationMs),
      });
      if (proc.exitCode !== 0) {
        const errText = new TextDecoder().decode(proc.stderr).slice(0, 260);
        return { ok: false, failureClass: "semantic_tool_error", error: redactQaText(errText || `${binName} exited ${proc.exitCode}`, 240), target: `${binName}:${metricName}` };
      }
      const outText = new TextDecoder().decode(proc.stdout).slice(0, 65_536).trim();
      let scalar: number | null = null;
      try {
        scalar = extractNumericScalar(extractValueByDotPath(JSON.parse(outText), mc.value_path));
      } catch {
        const nums = outText.match(/-?\d+(?:\.\d+)?/g);
        scalar = nums && nums.length > 0 ? Number(nums[nums.length - 1]) : null;
      }
      if (scalar === null) {
        return { ok: false, failureClass: "non_numeric_metric", error: `Could not extract numeric scalar from ${binName} output`, target: `${binName}:${metricName}` };
      }
      return { ok: true, value: scalar, target: `${binName}:${metricName}`, summary: `${binName} query ${metricName}` };
    };

    // Execute with deterministic 2/2 repro verification
    let runs = 0;
    let passed = 0;
    let lastFail: Omit<QaFindingInput, "reproRuns" | "reproPassed"> | null = null;

    for (let attempt = 0; attempt < ctx.minReproRuns; attempt++) {
      const obs = await fetchObservedScalar();
      if (!obs.ok && obs.skipped) {
        skipped.push({ surface: "semantic", adapter: source, reason: `Metric check '${mc.name}' did not run: ${obs.error}`, required: true });
        break;
      }
      runs++;
      if (!obs.ok) {
        lastFail = {
          severity: mc.severity ?? "high",
          surface: "semantic",
          adapter: source,
          failureClass: obs.failureClass,
          title: `Semantic metric check '${mc.name}' failed (${obs.failureClass})`,
          target: obs.target,
          expected: `Numeric KPI value matching baseline=${baselineValue}`,
          actual: obs.error,
          repro: { kind: "semantic_metric", url: mc.url, summary: `Reconcile semantic metric '${mc.name}' via ${source}` },
        };
        continue;
      }

      const cmp = compareNumericWithinTolerance(obs.value, baselineValue, mc.tolerance_abs, mc.tolerance_pct);
      if (cmp.ok) {
        passed++;
        if (attempt === 0) break; // Passed on first attempt — zero extra calls needed
      } else {
        lastFail = {
          severity: mc.severity ?? "critical",
          surface: "semantic",
          adapter: source,
          failureClass: "metric_reconciliation_drift",
          title: `Semantic KPI drift on '${mc.name}': ${cmp.detail}`,
          target: obs.target,
          expected: `Baseline=${baselineValue} (tolerance_abs=${mc.tolerance_abs ?? "none"}, tolerance_pct=${mc.tolerance_pct ?? "none"}%)`,
          actual: cmp.detail,
          repro: {
            kind: "semantic_metric",
            url: mc.url,
            sql: mc.baseline_sql,
            summary: `${obs.summary} vs baseline=${baselineValue}`,
          },
          evidence: [cmp.detail],
        };
      }
    }

    if (runs > 0) checksRun++;
    if (lastFail) {
      findings.push({
        ...lastFail,
        reproRuns: runs,
        reproPassed: passed,
      });
    }
  }

  return { findings, skipped, checksRun };
}
