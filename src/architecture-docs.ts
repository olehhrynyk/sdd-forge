import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { buildProjectCostReport } from "./cost-tracker.ts";
import { computeTaskWaves, resolveEffectiveGates, type LoadedProject } from "./loader.ts";
import type { ConfirmedDecision, TaskItem } from "./types.ts";

export interface AdrRecord {
  number: string;
  id: string;
  title: string;
  status: string;
  date: string;
  decisionId: string | null;
  topic: string | null;
  confirmedBy: string | null;
  relativePath: string;
  source: "manual" | "generated";
  summary: string;
}

export interface AdrSyncResult {
  adrDir: string;
  readmePath: string;
  created: string[];
  unchanged: string[];
  updatedDecisionRefs: number;
  records: AdrRecord[];
}

export interface SolutionArchResult {
  docPath: string;
  relativeDocPath: string;
  adrSync: AdrSyncResult;
  sections: string[];
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56) || "decision";
}

function titleFromTopic(topic: string): string {
  return topic
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function firstSentence(text: string, maxLen = 180): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const dot = clean.search(/\.\s/);
  const candidate = dot > 0 && dot <= maxLen ? clean.slice(0, dot + 1) : clean;
  return candidate.length > maxLen ? `${candidate.slice(0, maxLen - 1).trimEnd()}…` : candidate;
}

function escapeMermaidLabel(text: string): string {
  return text.replace(/"/g, "'").replace(/[\r\n]+/g, " ").trim();
}

function parseExistingAdr(filePath: string, rootDir: string): AdrRecord {
  const relPath = path.relative(rootDir, filePath).replaceAll("\\", "/");
  const base = path.basename(filePath, ".md");
  const numMatch = base.match(/^(\d{4})-(.+)$/);
  const number = numMatch ? numMatch[1] : "0000";
  const content = fs.readFileSync(filePath, "utf8");

  const titleMatch = content.match(/^#\s+(?:ADR[- ]?\d+:\s*)?(.+)$/m);
  const title = titleMatch ? titleMatch[1].trim() : titleFromTopic(numMatch ? numMatch[2] : base);

  const statusMatch =
    content.match(/^\|\s*Status\s*\|\s*([^|]+)\|/im) ??
    content.match(/^(?:-\s*)?\*\*Status\*\*:\s*(.+)$/im) ??
    content.match(/^Status:\s*(.+)$/im);
  const status = statusMatch ? statusMatch[1].replace(/\*/g, "").trim() : "Accepted";

  const dateMatch =
    content.match(/^\|\s*Date\s*\|\s*([^|]+)\|/im) ??
    content.match(/^(?:-\s*)?\*\*Date\*\*:\s*(.+)$/im) ??
    content.match(/^Date:\s*(.+)$/im);
  const date = dateMatch ? dateMatch[1].replace(/`/g, "").trim() : "—";

  const decMatch =
    content.match(/<!--\s*sdd-decision:\s*([A-Za-z0-9_-]+)\s*-->/i) ??
    content.match(/^\|\s*Decision ID\s*\|\s*`?([A-Za-z0-9_-]+)`?\s*\|/im) ??
    content.match(/\b(D-\d{2,})\b/);
  const decisionId = decMatch ? decMatch[1] : null;

  const topicMatch = content.match(/^\|\s*Topic\s*\|\s*`?([^|`]+)`?\s*\|/im);
  const topic = topicMatch ? topicMatch[1].trim() : null;

  const approverMatch = content.match(/^\|\s*Confirmed By\s*\|\s*`?([^|`]+)`?\s*\|/im);
  const confirmedBy = approverMatch ? approverMatch[1].trim() : null;

  const isGenerated = content.includes("<!-- sdd-generated-adr -->");

  // Extract a concise summary from ## Decision section if present
  const decSection = content.split(/^##\s+Decision\b/im)[1]?.split(/^##\s+/m)[0]?.trim() ?? "";
  const summary = firstSentence(decSection.replace(/^[-*]\s+/gm, "").replace(/\*\*/g, "") || title);

  return {
    number,
    id: `ADR-${number}`,
    title,
    status,
    date,
    decisionId,
    topic,
    confirmedBy,
    relativePath: relPath,
    source: isGenerated ? "generated" : "manual",
    summary,
  };
}

function findRelatedReqIds(specMd: string, decisionId: string): string[] {
  if (!specMd.trim()) return [];
  const matches = new Set<string>();
  for (const line of specMd.split(/\r?\n/)) {
    if (line.includes(decisionId)) {
      for (const req of line.matchAll(/\bREQ-\d+\b/g)) {
        matches.add(req[0]);
      }
    }
  }
  return [...matches].sort();
}

function findRelatedTasks(tasks: TaskItem[], reqIds: string[]): TaskItem[] {
  if (reqIds.length === 0) return [];
  const reqSet = new Set(reqIds);
  return tasks.filter((t) => (t.spec_refs ?? []).some((r) => reqSet.has(r)));
}

function renderGeneratedAdr(
  number: string,
  decision: ConfirmedDecision,
  project: LoadedProject,
): string {
  const title = titleFromTopic(decision.topic);
  const dateStr = (decision.confirmed_at ?? project.context.stage.updated_at ?? new Date().toISOString()).slice(0, 10);
  const openQ = (project.context.discovery?.open_questions ?? []).find((q) => q.topic === decision.topic);
  const reqIds = findRelatedReqIds(project.specMd, decision.id);
  const relatedTasks = findRelatedTasks(project.context.tasks ?? [], reqIds);

  const lines: string[] = [
    `<!-- sdd-generated-adr -->`,
    `<!-- sdd-decision: ${decision.id} -->`,
    `# ADR-${number}: ${title}`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| ADR ID | \`ADR-${number}\` |`,
    `| Decision ID | \`${decision.id}\` |`,
    `| Topic | \`${decision.topic}\` |`,
    `| Status | **Accepted** (${decision.status}) |`,
    `| Date | \`${dateStr}\` |`,
    `| Initiative | \`${project.context.initiative.id}\` |`,
    `| Confirmed By | \`${decision.confirmed_by ?? "unknown"}\` |`,
    `| Spec Traceability | ${reqIds.length > 0 ? reqIds.map((r) => `\`${r}\``).join(", ") : "—"} |`,
    "",
    "## Context",
    "",
    openQ
      ? `During Stage 1 Requirements Discovery (\`${openQ.id}\`), the following architectural question required resolution:\n\n> ${openQ.question}`
      : `Architectural decision required for topic \`${decision.topic}\` under initiative \`${project.context.initiative.id}\` (${project.context.initiative.title}).`,
    "",
  ];

  if (openQ?.options && openQ.options.length > 0) {
    lines.push("### Considered Options", "");
    for (const opt of openQ.options) {
      lines.push(`- ${opt}`);
    }
    lines.push("");
  }

  lines.push(
    "## Decision",
    "",
    decision.decision,
    "",
    "## Rationale",
    "",
    decision.rationale?.trim() || "Confirmed during SDD requirements review to satisfy project constitution and domain-pack governance constraints.",
    "",
    "## Consequences & Implementation Traceability",
    "",
    `- **Governance:** Enforced by active domain pack(s) (${project.activePacks.map((p) => `\`${p.id}\``).join(", ") || "core"}) under \`${project.config.governance.profile}\` profile.`,
  );

  if (reqIds.length > 0) {
    lines.push(`- **Requirements:** Traceable to ${reqIds.map((r) => `\`${r}\``).join(", ")}.`);
  }
  if (relatedTasks.length > 0) {
    lines.push(
      `- **Implementation Slices:** ${relatedTasks.map((t) => `\`${t.id}\` (${t.title})`).join("; ")}.`,
    );
  }
  lines.push("");

  return lines.join("\n");
}

/**
 * Syncs confirmed decisions from `.sdd/context.yaml` into MADR-style Markdown files under `.sdd/adr/`
 * while preserving all manually authored ADRs verbatim, and writes `.sdd/adr/README.md`.
 */
export function syncAdrsFromContext(
  project: LoadedProject,
  opts: { backfillContextRefs?: boolean } = {},
): AdrSyncResult {
  const adrDir = path.join(project.rootDir, ".sdd/adr");
  fs.mkdirSync(adrDir, { recursive: true });

  const existingFiles = fs
    .readdirSync(adrDir)
    .filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md")
    .sort();

  const records: AdrRecord[] = existingFiles.map((f) => parseExistingAdr(path.join(adrDir, f), project.rootDir));
  const unchanged: string[] = records.map((r) => r.relativePath);
  const created: string[] = [];

  const coveredDecisionIds = new Set(records.map((r) => r.decisionId).filter((x): x is string => Boolean(x)));
  const coveredTopics = new Set(records.map((r) => r.topic).filter((x): x is string => Boolean(x)));
  const coveredRelPaths = new Set(records.map((r) => r.relativePath));

  let maxNum = records.reduce((m, r) => Math.max(m, Number.parseInt(r.number, 10) || 0), 0);
  let updatedDecisionRefs = 0;

  const confirmedDecisions = (project.context.decisions ?? []).filter((d) => d.status === "confirmed");
  for (const dec of confirmedDecisions) {
    const normalizedRef = dec.adr_ref ? dec.adr_ref.replace(/^\.\//, "").replaceAll("\\", "/") : null;
    const existingRec = records.find(
      (r) =>
        (r.decisionId && r.decisionId === dec.id) ||
        (normalizedRef && r.relativePath === normalizedRef) ||
        (dec.topic && r.topic === dec.topic),
    );
    if (existingRec || coveredDecisionIds.has(dec.id) || (normalizedRef && coveredRelPaths.has(normalizedRef)) || (dec.topic && coveredTopics.has(dec.topic))) {
      if (opts.backfillContextRefs && existingRec && !dec.adr_ref) {
        dec.adr_ref = existingRec.relativePath;
        updatedDecisionRefs++;
      }
      continue;
    }

    maxNum += 1;
    const numStr = String(maxNum).padStart(4, "0");
    const fileName = `${numStr}-${slugify(dec.topic || dec.id)}.md`;
    const fullPath = path.join(adrDir, fileName);
    const content = renderGeneratedAdr(numStr, dec, project);
    fs.writeFileSync(fullPath, content, "utf8");

    const rec = parseExistingAdr(fullPath, project.rootDir);
    records.push(rec);
    created.push(rec.relativePath);
    coveredDecisionIds.add(dec.id);
    if (dec.topic) coveredTopics.add(dec.topic);
    if (opts.backfillContextRefs && !dec.adr_ref) {
      dec.adr_ref = rec.relativePath;
      updatedDecisionRefs++;
    }
  }

  records.sort((a, b) => a.number.localeCompare(b.number));

  const readmePath = path.join(adrDir, "README.md");
  const readmeLines: string[] = [
    `# Architecture Decision Records — ${project.context.initiative.title}`,
    "",
    `> Initiative: \`${project.context.initiative.id}\` | Project: \`${project.config.project.id}\` | Total ADRs: **${records.length}**`,
    "",
    "| ADR | Decision | Title | Status | Date | Source |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const r of records) {
    const link = `[${r.id}](./${path.basename(r.relativePath)})`;
    readmeLines.push(
      `| ${link} | ${r.decisionId ? `\`${r.decisionId}\`` : "—"} | ${r.title} | ${r.status} | \`${r.date}\` | \`${r.source}\` |`,
    );
  }
  readmeLines.push("");
  fs.writeFileSync(readmePath, readmeLines.join("\n"), "utf8");

  return {
    adrDir,
    readmePath,
    created,
    unchanged,
    updatedDecisionRefs,
    records,
  };
}

interface SqliteTableMeta {
  name: string;
  rowCount: number;
  columns: Array<{ name: string; type: string; notnull: number; pk: number }>;
}

function inspectSqliteMetadataReadonly(rootDir: string): SqliteTableMeta[] {
  const dbPath = path.join(rootDir, "data/warehouse.sqlite");
  if (!fs.existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    return tables.map(({ name }) => {
      const rowCount = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM "${name}"`).get()?.n ?? 0;
      const columns = db
        .query<{ name: string; type: string; notnull: number; pk: number }, []>(`PRAGMA table_info("${name}")`)
        .all();
      return { name, rowCount, columns };
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function extractConstitutionRules(constitutionMd: string | undefined): string[] {
  if (!constitutionMd) return [];
  const rules: string[] = [];
  for (const line of constitutionMd.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:\d+\.|-)\s+\*\*(.+?)\*\*:?\s*(.*)$/);
    if (m) {
      rules.push(`**${m[1].trim()}**: ${m[2].trim()}`.replace(/:\s*$/, ""));
    }
  }
  return rules;
}

function asEntityText(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const obj = item as Record<string, unknown>;
    return String(obj.name ?? obj.id ?? obj.entity ?? JSON.stringify(obj));
  }
  return String(item ?? "");
}

function extractDesignOverview(designMd: string): string {
  if (!designMd.trim()) return "";
  const cleaned = designMd.replace(/^#\s+.+\n+/, "").trim();
  const paragraphs = cleaned.split(/\n\n+/).slice(0, 4).join("\n\n");
  return paragraphs.length > 1400 ? `${paragraphs.slice(0, 1400).trimEnd()}\n\n…` : paragraphs;
}

function buildMermaidDataFlow(
  project: LoadedProject,
  sqliteTables: SqliteTableMeta[],
  seams: string[],
): string {
  const rawTables = sqliteTables.filter((t) => t.name.startsWith("raw_")).map((t) => t.name);
  const martTables = sqliteTables.filter((t) => t.name.startsWith("mart_")).map((t) => t.name);

  const sources =
    rawTables.length > 0
      ? rawTables
      : (project.context.discovery?.entities ?? [])
          .map(asEntityText)
          .filter((e) => !e.toLowerCase().includes("target") && !e.toLowerCase().startsWith("mart_"))
          .map((e) => e.split(/\s*\(/)[0].trim())
          .slice(0, 4);

  const targets =
    martTables.length > 0
      ? martTables
      : (project.context.discovery?.entities ?? [])
          .map(asEntityText)
          .filter((e) => e.toLowerCase().includes("target") || e.toLowerCase().startsWith("mart_"))
          .map((e) => e.split(/\s*\(/)[0].trim())
          .slice(0, 2);

  const srcList = sources.length > 0 ? sources : ["Upstream Sources"];
  const tgtList = targets.length > 0 ? targets : [`${project.config.project.id} Output`];
  const seamList =
    seams.length > 0
      ? seams.slice(0, 3)
      : ["Core Transformation Seam"];

  const lines: string[] = ["```mermaid", "flowchart LR"];
  lines.push(`  subgraph Sources["Read-Only Source Layer"]`);
  srcList.forEach((s, i) => {
    lines.push(`    SRC${i}["${escapeMermaidLabel(s)}"]`);
  });
  lines.push("  end");

  lines.push(`  subgraph Controls["Preflight & Privacy Controls"]`);
  lines.push(`    PRE["Read-Only Preflight + PII Hash/Drop"]`);
  lines.push("  end");

  lines.push(`  subgraph Seams["Public Transformation Seams"]`);
  seamList.forEach((s, i) => {
    lines.push(`    SEAM${i}["${escapeMermaidLabel(s)}"]`);
  });
  lines.push("  end");

  lines.push(`  subgraph Targets["Materialized Data Product & Verification"]`);
  tgtList.forEach((t, i) => {
    lines.push(`    TGT${i}["${escapeMermaidLabel(t)}"]`);
  });
  lines.push(`    REC["Stage 6 Reconciliation + Audit TSV"]`);
  lines.push("  end");

  srcList.forEach((_, i) => lines.push(`  SRC${i} --> PRE`));
  lines.push(`  PRE --> SEAM0`);
  for (let i = 0; i < seamList.length - 1; i++) {
    lines.push(`  SEAM${i} --> SEAM${i + 1}`);
  }
  const lastSeam = `SEAM${seamList.length - 1}`;
  tgtList.forEach((_, i) => {
    lines.push(`  ${lastSeam} --> TGT${i}`);
    lines.push(`  TGT${i} --> REC`);
  });

  lines.push("```");
  return lines.join("\n");
}

function readScanPiiCandidates(rootDir: string): Array<{ table: string; piiColumns: string[]; rowCount: number }> {
  const scanDir = path.join(rootDir, ".sdd/scan-results");
  if (!fs.existsSync(scanDir)) return [];
  const results: Array<{ table: string; piiColumns: string[]; rowCount: number }> = [];
  for (const file of fs.readdirSync(scanDir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort()) {
    try {
      const parsed = Bun.YAML.parse(fs.readFileSync(path.join(scanDir, file), "utf8")) as {
        tables?: Array<{ name: string; row_count?: number; pii_candidates?: string[] }>;
      };
      for (const t of parsed?.tables ?? []) {
        results.push({
          table: t.name,
          piiColumns: t.pii_candidates ?? [],
          rowCount: t.row_count ?? 0,
        });
      }
    } catch {
      // Ignore malformed scan files
    }
  }
  return results;
}

function listSourceFiles(rootDir: string): string[] {
  const srcDir = path.join(rootDir, "src");
  if (!fs.existsSync(srcDir)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(ts|js|sql|py)$/.test(entry.name)) {
        out.push(path.relative(rootDir, full).replaceAll("\\", "/"));
      }
    }
  };
  walk(srcDir);
  return out.sort();
}

function listKeyEntryScripts(rootDir: string): string[] {
  const scriptsDir = path.join(rootDir, "scripts");
  if (!fs.existsSync(scriptsDir)) return [];
  const preferred = [
    "scripts/run-pipeline.ts",
    "scripts/scan-local.ts",
    "scripts/explain-local.ts",
    "scripts/reconcile-local.ts",
    "scripts/test-audited.ts",
  ];
  const found = preferred.filter((rel) => fs.existsSync(path.join(rootDir, rel)));
  if (found.length > 0) return found;
  return fs
    .readdirSync(scriptsDir)
    .filter((f) => /\.(ts|js|py|sh)$/.test(f) && !f.startsWith("clean-") && !f.startsWith("init-") && !f.startsWith("demo-"))
    .sort()
    .slice(0, 5)
    .map((f) => `scripts/${f}`);
}

function extractRelativeImportEdges(rootDir: string, files: string[]): Array<{ from: string; to: string }> {
  const fileSet = new Set(files);
  const edges: Array<{ from: string; to: string }> = [];
  const seen = new Set<string>();
  const importRe = /(?:import|export)\s+(?:[\s\S]*?from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g;

  for (const rel of files) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, "utf8");
    const baseDir = path.dirname(rel);
    for (const m of text.matchAll(importRe)) {
      const spec = m[1] || m[2];
      if (!spec) continue;
      const resolvedBase = path.normalize(path.join(baseDir, spec)).replaceAll("\\", "/");
      const candidates = [
        resolvedBase,
        `${resolvedBase}.ts`,
        `${resolvedBase}.js`,
        `${resolvedBase}/index.ts`,
      ];
      const target = candidates.find((c) => fileSet.has(c));
      if (target && target !== rel) {
        const key = `${rel}->${target}`;
        if (!seen.has(key)) {
          seen.add(key);
          edges.push({ from: rel, to: target });
        }
      }
    }
  }
  return edges;
}

interface TechStackRow {
  layer: string;
  technology: string;
  role: string;
  evidence: string;
}

interface ComponentTechProfile {
  runtimeLabel: string;
  entryScripts: string[];
  sourceFiles: string[];
  importEdges: Array<{ from: string; to: string }>;
  mcpServers: string[];
  outputPorts: Array<{ name: string; format: string; protocol: string }>;
  hasSqlite: boolean;
  hasOdps: boolean;
  hasOdcs: boolean;
  techRows: TechStackRow[];
}

function detectTechStackAndComponents(
  project: LoadedProject,
  sqliteTables: SqliteTableMeta[],
  sourceFiles: string[],
  odpsDoc: any,
  odcsDoc: any,
): ComponentTechProfile {
  const rootDir = project.rootDir;
  const entryScripts = listKeyEntryScripts(rootDir);
  const allCodeFiles = [...entryScripts, ...sourceFiles];
  const importEdges = extractRelativeImportEdges(rootDir, allCodeFiles);

  const hasTs = allCodeFiles.some((f) => f.endsWith(".ts")) || fs.existsSync(path.join(rootDir, "package.json"));
  const hasPy = allCodeFiles.some((f) => f.endsWith(".py")) || fs.existsSync(path.join(rootDir, "pyproject.toml"));
  const hasSql = allCodeFiles.some((f) => f.endsWith(".sql")) || fs.existsSync(path.join(rootDir, "dbt_project.yml"));
  const hasSqlite = sqliteTables.length > 0 || fs.existsSync(path.join(rootDir, "data/warehouse.sqlite"));
  const hasOdps = Boolean(odpsDoc?.product);
  const hasOdcs = Boolean(odcsDoc?.apiVersion);

  const runtimeParts: string[] = [];
  if (hasTs) runtimeParts.push("Bun 1.3+ / TypeScript");
  if (hasPy) runtimeParts.push("Python");
  if (hasSql) runtimeParts.push("SQL");
  const runtimeLabel = runtimeParts.join(" + ") || "TypeScript / Bun";

  // Detect configured MCP servers from .mcp.json (or .sdd/tools.yaml)
  const mcpServers: string[] = [];
  const mcpPath = path.join(rootDir, ".mcp.json");
  if (fs.existsSync(mcpPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, unknown> };
      mcpServers.push(...Object.keys(parsed?.mcpServers ?? {}));
    } catch {
      // Ignore malformed .mcp.json
    }
  }

  // Output ports from ODPS 4.0
  const outputPorts: Array<{ name: string; format: string; protocol: string }> = [];
  if (odpsDoc?.product?.dataAccess && typeof odpsDoc.product.dataAccess === "object") {
    for (const [name, port] of Object.entries<any>(odpsDoc.product.dataAccess)) {
      outputPorts.push({
        name,
        format: String(port?.format ?? "table"),
        protocol: String(port?.outputPortType ?? "SQL"),
      });
    }
  }

  const techRows: TechStackRow[] = [
    {
      layer: "Runtime & Language",
      technology: runtimeLabel,
      role: "Pipeline execution, CLI adapters, unit & property-based test runner (`bun test`)",
      evidence: fs.existsSync(path.join(rootDir, "package.json")) ? "`package.json`, `src/*.ts`" : "`src/`",
    },
  ];

  if (hasSqlite) {
    techRows.push({
      layer: "Storage / Data Engine",
      technology: "SQLite (`bun:sqlite`)",
      role: "Local zero-dependency analytical store with read-only source handles & transactional mart partitions",
      evidence: "`data/warehouse.sqlite`",
    });
  }
  if (hasOdps || hasOdcs) {
    techRows.push({
      layer: "Data Contracts & Metadata",
      technology: [hasOdps ? `ODPS ${odpsDoc.version ?? "4.0"}` : "", hasOdcs ? `ODCS ${odcsDoc.apiVersion}` : ""]
        .filter(Boolean)
        .join(" + "),
      role: "Declarative product descriptor, SLAs, column lineage, PII classification & quality rules",
      evidence: [hasOdps ? "`odps.yaml`" : "", hasOdcs ? "`contracts/odcs/*.odcs.yaml`" : ""].filter(Boolean).join(", "),
    });
  }
  if (mcpServers.length > 0) {
    techRows.push({
      layer: "MCP Tooling & Context Graph",
      technology: mcpServers.map((s) => `\`${s}\``).join(", "),
      role: "Read-only DB metadata inspection, code/data context graph, and pluggable VCS/PR transport",
      evidence: "`.mcp.json`, `.sdd/tools.yaml`",
    });
  }
  techRows.push(
    {
      layer: "AI Agent Runtimes",
      technology: project.runtimeAdapters.map((r) => `\`${r.id}\``).join(", ") || "none",
      role: "Compiled skills, PreToolUse guardrails, and cross-driver execution",
      evidence: "`.claude/`, `.agents/`, `CLAUDE.md`, `AGENTS.md`",
    },
    {
      layer: "Spec Engines & Governance",
      technology: [
        project.config.adapters.spec_engine.id,
        ...(project.config.adapters.spec_engine.emit_also ?? []),
      ]
        .map((e) => `\`${e}\``)
        .join(", "),
      role: `Canonical \`.sdd/\` projection under \`${project.config.governance.profile}\` profile (${project.activePacks.map((p) => p.id).join(", ") || "core"})`,
      evidence: "`.sdd/config.yaml`, `openspec/`, `.specify/`, `.kiro/`",
    },
    {
      layer: "Orchestration & VCS",
      technology: `Runner: \`${String(project.config.factory?.runner ?? "local")}\` · VCS: \`${project.config.factory?.vcs?.provider ?? "local-git"}\` (\`${project.config.factory?.vcs?.transport ?? "cli"}\`)`,
      role: "Stage state machine, worktree isolation, PR review comments, and merge automation",
      evidence: "`.sdd/config.yaml`, `.sdd/prs/`",
    },
  );

  return {
    runtimeLabel,
    entryScripts,
    sourceFiles,
    importEdges,
    mcpServers,
    outputPorts,
    hasSqlite,
    hasOdps,
    hasOdcs,
    techRows,
  };
}

function buildMermaidComponentsAndTechDiagram(
  project: LoadedProject,
  profile: ComponentTechProfile,
): string {
  const lines: string[] = ["```mermaid", "flowchart TB"];
  const nodeIdByRel = new Map<string, string>();

  // Layer 1: Entry Points & Output Ports
  lines.push(`  subgraph EntryLayer["Entry Points & Output Ports (${escapeMermaidLabel(profile.runtimeLabel)})"]`);
  if (profile.entryScripts.length > 0) {
    profile.entryScripts.forEach((rel, i) => {
      const id = `CLI${i}`;
      nodeIdByRel.set(rel, id);
      lines.push(`    ${id}["${escapeMermaidLabel(path.basename(rel))} (CLI)"]`);
    });
  } else {
    lines.push(`    CLI0["CLI / Pipeline Entrypoint"]`);
  }
  profile.outputPorts.forEach((p, i) => {
    lines.push(`    PORT${i}["Port: ${escapeMermaidLabel(p.name)} (${escapeMermaidLabel(p.protocol)} / ${escapeMermaidLabel(p.format)})"]`);
  });
  lines.push("  end");

  // Layer 2: Core Domain Modules
  lines.push(`  subgraph CoreLayer["Core Application Modules (${escapeMermaidLabel(profile.runtimeLabel)})"]`);
  if (profile.sourceFiles.length > 0) {
    profile.sourceFiles.slice(0, 10).forEach((rel, i) => {
      const id = `MOD${i}`;
      nodeIdByRel.set(rel, id);
      lines.push(`    ${id}["${escapeMermaidLabel(rel)}"]`);
    });
  } else {
    lines.push(`    MOD0["Core Transformation Modules (src/)"]`);
  }
  lines.push("  end");

  // Layer 3: Storage, Contracts & Audit
  lines.push(`  subgraph DataLayer["Storage, Contracts & Audit Layer"]`);
  if (profile.hasSqlite) {
    lines.push(`    DB["SQLite Warehouse (data/warehouse.sqlite)"]`);
  }
  if (profile.hasOdps || profile.hasOdcs) {
    lines.push(`    CONTRACT["ODPS 4.0 + ODCS v3.1 Contracts"]`);
  }
  lines.push(`    AUDIT["Append-Only Audit TSV (.sdd/audit/)"]`);
  lines.push("  end");

  // Layer 4: Governance, MCP & Orchestration Tooling
  lines.push(`  subgraph GovLayer["SDD Governance, MCP & Orchestration"]`);
  const runnerLabel = String(project.config.factory?.runner ?? "local");
  const vcsLabel = project.config.factory?.vcs?.provider ?? "local-git";
  const graphLabel = project.config.context_graph?.provider ?? "codegraph";
  lines.push(`    ORCH["SDD Factory (${escapeMermaidLabel(runnerLabel)}) + VCS (${escapeMermaidLabel(vcsLabel)})"]`);
  if (profile.mcpServers.length > 0) {
    lines.push(`    MCP["MCP Servers: ${escapeMermaidLabel(profile.mcpServers.join(", "))}"]`);
  } else {
    lines.push(`    MCP["Context Graph (${escapeMermaidLabel(graphLabel)}) + Read-Only Tools"]`);
  }
  lines.push("  end");

  // Wire real relative import edges discovered from code
  const wiredEdges = new Set<string>();
  for (const edge of profile.importEdges) {
    const fromId = nodeIdByRel.get(edge.from);
    const toId = nodeIdByRel.get(edge.to);
    if (fromId && toId) {
      const key = `${fromId}-->${toId}`;
      if (!wiredEdges.has(key)) {
        wiredEdges.add(key);
        lines.push(`  ${fromId} --> ${toId}`);
      }
    }
  }

  // Fallback wiring if no explicit script->src imports were detected (e.g. dynamic imports)
  if (wiredEdges.size === 0 && profile.sourceFiles.length > 0) {
    const firstCli = nodeIdByRel.get(profile.entryScripts[0]) ?? "CLI0";
    const firstMod = nodeIdByRel.get(profile.sourceFiles[0]) ?? "MOD0";
    lines.push(`  ${firstCli} --> ${firstMod}`);
  }

  // Connect Core/CLI to Data Layer
  if (profile.hasSqlite) {
    const builderMod = profile.sourceFiles.find((f) => /build|pipeline|mart/i.test(f));
    const builderId = (builderMod && nodeIdByRel.get(builderMod)) || (profile.sourceFiles.length > 0 ? "MOD0" : "CLI0");
    lines.push(`  ${builderId} --> DB`);
    const reconcileCli = profile.entryScripts.find((f) => /reconcile/i.test(f));
    if (reconcileCli && nodeIdByRel.get(reconcileCli)) {
      lines.push(`  ${nodeIdByRel.get(reconcileCli)} --> DB`);
    }
    profile.outputPorts.forEach((_, i) => {
      lines.push(`  PORT${i} --> DB`);
    });
  }

  const auditMod = profile.sourceFiles.find((f) => /audit/i.test(f));
  if (auditMod && nodeIdByRel.get(auditMod)) {
    lines.push(`  ${nodeIdByRel.get(auditMod)} --> AUDIT`);
  } else {
    lines.push(`  CoreLayer --> AUDIT`);
  }

  if (profile.hasOdps || profile.hasOdcs) {
    if (profile.hasSqlite) lines.push(`  CONTRACT -.-> DB`);
    lines.push(`  ORCH --> CONTRACT`);
  }

  lines.push(`  ORCH --> MCP`);
  lines.push(`  ORCH --> EntryLayer`);
  if (profile.hasSqlite) {
    lines.push(`  MCP -.-> DB`);
  }

  lines.push("```");
  return lines.join("\n");
}

/**
 * Generates (1) synced MADR-style ADRs in `.sdd/adr/` and (2) a comprehensive
 * `docs/SOLUTION-ARCHITECTURE.md` synthesized from canonical `.sdd/` artifacts,
 * ODPS/ODCS contracts, live metadata (zero raw PII), and governance evidence.
 */
export function generateSolutionArchitectureDoc(
  project: LoadedProject,
  opts: { outRelPath?: string; syncAdrs?: boolean; backfillContextRefs?: boolean } = {},
): SolutionArchResult {
  const adrSync = opts.syncAdrs === false
    ? {
        adrDir: path.join(project.rootDir, ".sdd/adr"),
        readmePath: path.join(project.rootDir, ".sdd/adr/README.md"),
        created: [],
        unchanged: [],
        updatedDecisionRefs: 0,
        records: fs.existsSync(path.join(project.rootDir, ".sdd/adr"))
          ? fs
              .readdirSync(path.join(project.rootDir, ".sdd/adr"))
              .filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md")
              .sort()
              .map((f) => parseExistingAdr(path.join(project.rootDir, ".sdd/adr", f), project.rootDir))
          : [],
      }
    : syncAdrsFromContext(project, { backfillContextRefs: opts.backfillContextRefs });

  const relativeDocPath = (opts.outRelPath ?? "docs/SOLUTION-ARCHITECTURE.md").replaceAll("\\", "/");
  const docPath = path.join(project.rootDir, relativeDocPath);
  const docDir = path.dirname(docPath);

  const relLink = (targetRelFromRoot: string): string =>
    path.relative(docDir, path.join(project.rootDir, targetRelFromRoot)).replaceAll("\\", "/");

  const dag = computeTaskWaves(project.context.tasks ?? []);
  const effectiveGates = resolveEffectiveGates(project.config, project.context, project.activePacks);
  const sqliteTables = inspectSqliteMetadataReadonly(project.rootDir);
  const scanPii = readScanPiiCandidates(project.rootDir);
  const sourceFiles = listSourceFiles(project.rootDir);
  const costReport = buildProjectCostReport(project);

  // Optional ODPS 4.0 + ODCS v3.1 metadata
  const odpsPath = path.join(project.rootDir, "odps.yaml");
  const odpsDoc: any = fs.existsSync(odpsPath) ? Bun.YAML.parse(fs.readFileSync(odpsPath, "utf8")) : null;
  const odpsDetails =
    odpsDoc?.product?.details?.en ??
    (odpsDoc?.product?.details ? Object.values<any>(odpsDoc.product.details)[0] : null);
  const odcsContractUrl = odpsDoc?.product?.contract?.contractURL;
  const odcsPath =
    typeof odcsContractUrl === "string" ? path.resolve(project.rootDir, odcsContractUrl) : null;
  const odcsDoc: any = odcsPath && fs.existsSync(odcsPath) ? Bun.YAML.parse(fs.readFileSync(odcsPath, "utf8")) : null;
  const odcsTable = Array.isArray(odcsDoc?.schema) ? odcsDoc.schema[0] : null;
  const odcsCols: any[] = Array.isArray(odcsTable?.properties) ? odcsTable.properties : [];

  // Unique public seams from tasks + discovery
  const seamSet = new Set<string>();
  for (const t of project.context.tasks ?? []) {
    if (t.seam) seamSet.add(t.seam);
  }
  if (seamSet.size === 0) {
    for (const s of project.context.discovery?.seams ?? []) {
      seamSet.add(asEntityText(s).split(/\s*\(/)[0].trim());
    }
  }
  const seams = [...seamSet];

  // Audit TSV summary
  const auditRel = project.context.artifacts?.audit_trail_path ?? `.sdd/audit/${project.context.initiative.id}.tsv`;
  const auditFull = path.join(project.rootDir, auditRel);
  const auditRows = fs.existsSync(auditFull)
    ? fs
        .readFileSync(auditFull, "utf8")
        .trim()
        .split(/\r?\n/)
        .slice(1)
        .map((l) => l.split("\t"))
        .filter((r) => r.length >= 5)
    : [];
  const auditPassCount = auditRows.filter((r) => r[4] === "PASS").length;

  const pkgPath = path.join(project.rootDir, "package.json");
  const pkgScripts: Record<string, string> = fs.existsSync(pkgPath)
    ? (JSON.parse(fs.readFileSync(pkgPath, "utf8")).scripts ?? {})
    : {};

  const constitutionRules = extractConstitutionRules(project.constitution);
  const designSummary = extractDesignOverview(project.designMd ?? "");
  const specVersions = project.context.spec_versions ?? [];
  const latestSpecVer =
    specVersions.length > 0
      ? ((specVersions[specVersions.length - 1] as any).version ?? (specVersions[specVersions.length - 1] as any).id ?? "1")
      : "0.1.0";

  const techProfile = detectTechStackAndComponents(project, sqliteTables, sourceFiles, odpsDoc, odcsDoc);

  const sections = [
    "1. Executive Overview & Product Identity",
    "2. System Context & Data Flow Architecture",
    "3. Component & Technology Architecture",
    "4. Data Model, Schema & Contracts",
    "5. Architecture Decision Records (ADR Log)",
    "6. Security, Privacy & Governance Controls",
    "7. Operational Runbook, SLA & Verification",
    "8. Related Artifacts & Evidence",
  ];

  const curStage = project.context.stage.current;
  const docStatus =
    curStage === "done"
      ? "Final (As-Built & Verified)"
      : ["implementation", "validation", "runtime_verify"].includes(curStage)
        ? "In Progress (As-Implemented)"
        : "Draft (As-Designed)";

  const md: string[] = [
    `# Solution Architecture Document — ${project.context.initiative.title}`,
    "",
    `> **Status:** \`${docStatus}\` | Generated by **Pluggable SDD Framework** on \`${new Date().toISOString()}\` | Zero raw PII captured.`,
    "",
    `## ${sections[0]}`,
    "",
    "| Attribute | Value |",
    "| --- | --- |",
    `| Project ID | \`${project.config.project.id}\` |`,
    `| Initiative | \`${project.context.initiative.id}\` — ${project.context.initiative.title} |`,
    `| Spec Version / Tier | \`${latestSpecVer}\` (\`${project.context.initiative.change_tier}\`) |`,
    `| Lifecycle Stage | \`${project.context.stage.current}\` (\`${project.context.stage.status}\`) |`,
    `| Governance Profile | \`${project.config.governance.profile}\` |`,
    `| Active Domain Packs | ${project.activePacks.map((p) => `\`${p.id}\``).join(", ") || "none"} |`,
    `| VCS / PR | ${project.context.pull_request ? `\`${project.context.pull_request.id}\` (\`${project.context.pull_request.branch}\` -> \`${project.context.pull_request.base_branch}\`, status: \`${project.context.pull_request.status}\`)` : "local workspace"} |`,
  ];

  if (odpsDoc?.product) {
    const productId = odpsDetails?.productID ?? odpsDoc.product.productID ?? "—";
    const odpsVer = odpsDoc.version ?? odpsDoc.product.version ?? "4.0";
    const visibility = odpsDetails?.visibility ?? odpsDoc.product.visibility ?? "—";
    const owner =
      odpsDoc.product.dataHolder?.owner ??
      odpsDoc.product.dataHolder?.organization ??
      odpsDoc.product.dataHolder?.legalName ??
      "—";
    md.push(
      `| ODPS 4.0 Product | \`${productId}\` (ODPS v\`${odpsVer}\`, visibility: \`${visibility}\`, owner: \`${owner}\`) |`,
    );
  }
  if (odpsDetails?.description) {
    md.push("", odpsDetails.description.trim());
  }

  md.push(
    "",
    `## ${sections[1]}`,
    "",
    buildMermaidDataFlow(project, sqliteTables, seams),
    "",
  );

  if ((project.context.discovery?.entities ?? []).length > 0) {
    md.push("### Discovered Entities & Boundaries", "");
    for (const ent of project.context.discovery.entities) {
      md.push(`- ${asEntityText(ent)}`);
    }
    md.push("");
  }

  md.push(
    `## ${sections[2]}`,
    "",
    "### Components & Technology Stack Diagram",
    "",
    buildMermaidComponentsAndTechDiagram(project, techProfile),
    "",
    "### Technology Stack & Integrations",
    "",
    "| Layer | Technology | Component / Role | Evidence |",
    "| --- | --- | --- | --- |",
    ...techProfile.techRows.map(
      (r) => `| **${r.layer}** | ${r.technology} | ${r.role} | ${r.evidence} |`,
    ),
    "",
  );
  if (designSummary) {
    md.push("### Design Notes (from `design.md`)", "", designSummary, "");
  }

  if (sourceFiles.length > 0) {
    md.push("### Implemented Modules", "");
    for (const sf of sourceFiles) {
      md.push(`- [\`${sf}\`](${relLink(sf)})`);
    }
    md.push("");
  }

  if (dag.waves.length > 0) {
    md.push(
      "### Vertical-Slice Implementation Waves & Public Seams",
      "",
      "| Wave | Task | Public Seam | Output Paths | Spec Refs | Status |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    dag.waves.forEach((wave, idx) => {
      for (const t of wave) {
        const outputs = (t.output_paths ?? []).map((p) => `\`${p}\``).join(", ") || "—";
        const refs = (t.spec_refs ?? []).map((r) => `\`${r}\``).join(", ") || "—";
        md.push(
          `| Wave ${idx + 1} | \`${t.id}\` — ${t.title} | \`${t.seam ?? "—"}\` | ${outputs} | ${refs} | \`${t.status}\` |`,
        );
      }
    });
    md.push("");
  }

  md.push(`## ${sections[3]}`, "");
  if (odcsCols.length > 0) {
    md.push(
      `### ODCS Technical Contract Schema (\`${odcsTable?.name ?? "mart"}\`)`,
      "",
      "| Column | Logical Type | Physical Type | PK | Required | Classification |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const c of odcsCols) {
      md.push(
        `| \`${c.name}\` | \`${c.logicalType ?? "—"}\` | \`${c.physicalType ?? "—"}\` | ${c.primaryKey ? "PK" : "—"} | ${c.required ? "NOT NULL" : "nullable"} | \`${c.classification ?? "internal"}\` |`,
      );
    }
    md.push("");
  }

  if (sqliteTables.length > 0) {
    md.push("### Materialized & Source SQLite Schema Inventory (Metadata Only)", "");
    for (const tbl of sqliteTables) {
      const colList = tbl.columns
        .map((c) => `\`${c.name}\` (${c.type || "ANY"}${c.pk ? ", PK" : ""}${c.notnull ? ", NOT NULL" : ""})`)
        .join(", ");
      md.push(`- **\`${tbl.name}\`** (${tbl.rowCount} rows): ${colList}`);
    }
    md.push("");
  } else if (odcsCols.length === 0) {
    md.push("_No materialized SQLite tables or ODCS schema contracts detected yet._", "");
  }

  md.push(
    `## ${sections[4]}`,
    "",
    `All key architectural decisions are tracked in [\`${path.relative(project.rootDir, adrSync.readmePath).replaceAll("\\", "/")}\`](${relLink(path.relative(project.rootDir, adrSync.readmePath))}).`,
    "",
  );
  if (adrSync.records.length > 0) {
    md.push(
      "| ADR | Decision | Title | Status | Date | Summary |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const r of adrSync.records) {
      md.push(
        `| [${r.id}](${relLink(r.relativePath)}) | ${r.decisionId ? `\`${r.decisionId}\`` : "—"} | ${r.title} | ${r.status} | \`${r.date}\` | ${r.summary} |`,
      );
    }
    md.push("");
  } else {
    md.push("_No confirmed ADRs recorded yet. Run Stage 1 Requirements or author `.sdd/adr/0001-*.md`._", "");
  }

  md.push(`## ${sections[5]}`, "");
  if (constitutionRules.length > 0) {
    md.push("### Project Constitution Invariants", "");
    for (const rule of constitutionRules) {
      md.push(`- ${rule}`);
    }
    md.push("");
  }

  if (scanPii.length > 0) {
    md.push(
      "### PII Candidate Inventory (Metadata Only — Zero Raw Values)",
      "",
      "| Source Table | Observed Rows | PII Candidate Columns |",
      "| --- | ---: | --- |",
    );
    for (const s of scanPii) {
      md.push(
        `| \`${s.table}\` | ${s.rowCount} | ${s.piiColumns.length > 0 ? s.piiColumns.map((c) => `\`${c}\``).join(", ") : "none"} |`,
      );
    }
    md.push("");
  }

  md.push(
    "### Governance Gates & Review Status",
    "",
    "| Gate | Mode | Status | Escalation |",
    "| --- | --- | --- | --- |",
  );
  for (const [gateId, eff] of Object.entries(effectiveGates)) {
    const g = project.context.gates?.[gateId];
    md.push(
      `| \`${gateId}\` | \`${eff.mode}\` | \`${g?.status ?? "pending"}\` | ${eff.escalatedBy.join(", ") || "—"} |`,
    );
  }
  md.push("");

  const phaseReviews = project.context.phase_reviews ?? {};
  if (Object.keys(phaseReviews).length > 0) {
    md.push(
      "### Independent Phase Reviews",
      "",
      "| Phase | Status | Reviewer | Model |",
      "| --- | --- | --- | --- |",
    );
    for (const [phase, pr] of Object.entries(phaseReviews)) {
      md.push(`| \`${phase}\` | \`${pr.status}\` | \`${pr.reviewer_driver}\` | \`${pr.reviewer_model}\` |`);
    }
    md.push("");
  }

  md.push(`## ${sections[6]}`, "");
  const runnableKeys = ["seed", "scan", "explain", "build:mart", "reconcile", "test", "report", "check:all"].filter(
    (k) => Boolean(pkgScripts[k]),
  );
  if (runnableKeys.length > 0) {
    md.push("### Key Operational Commands", "", "| Command | Action |", "| --- | --- |");
    for (const k of runnableKeys) {
      md.push(`| \`bun run ${k}\` | \`${pkgScripts[k]}\` |`);
    }
    md.push("");
  }

  md.push(
    "### Verification & Cost Telemetry",
    "",
    `- **Audit Trail:** \`${auditRel}\` (${auditPassCount}/${auditRows.length} entries \`PASS\`)`,
    `- **Execution Cost:** \`$${costReport.actual.costUsd.toFixed(4)}\` (${costReport.actual.totalTokens.toLocaleString("en-US")} tokens, mode: \`${costReport.mode}\`)`,
    `- **Token Budget Utilization:** ${costReport.budget.utilizationPercent}% of ${costReport.budget.tierMaxTokens.toLocaleString("en-US")} max tokens (\`${costReport.budget.tier}\`)`,
    "",
  );

  md.push(`## ${sections[7]}`, "");
  const artifactLinks: Array<[string, string | null | undefined]> = [
    ["Canonical Context", project.contextPath],
    ["Specification", project.context.artifacts?.spec_path],
    ["Technical Design", project.context.artifacts?.design_path],
    ["Task DAG", project.context.artifacts?.tasks_path],
    ["ADR Index", path.relative(project.rootDir, adrSync.readmePath).replaceAll("\\", "/")],
    ["ODPS 4.0 Manifest", fs.existsSync(odpsPath) ? "odps.yaml" : null],
    ["Delivery Report (Markdown)", "reports/sdd-delivery-report.md"],
    ["Delivery Report (HTML)", "reports/sdd-delivery-report.html"],
  ];
  for (const [label, rel] of artifactLinks) {
    if (!rel) continue;
    if (fs.existsSync(path.join(project.rootDir, rel))) {
      md.push(`- **${label}:** [\`${rel}\`](${relLink(rel)})`);
    }
  }
  md.push("");

  fs.mkdirSync(docDir, { recursive: true });
  fs.writeFileSync(docPath, md.join("\n"), "utf8");

  return {
    docPath,
    relativeDocPath,
    adrSync,
    sections,
  };
}
