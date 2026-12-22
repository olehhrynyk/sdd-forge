import fs from "node:fs";
import path from "node:path";
import { FRAMEWORK_ROOT, frameworkRef, isFrameworkRef, resolveConfiguredPath, toProjectResources } from "./framework.ts";
import type {
  CompanionFile,
  DomainPackManifest,
  LoadedProject,
  LoadedSkill,
  RuntimeAdapterSpec,
  SddConfig,
  SddContext,
  SddTask,
  SpecEngineAdapterSpec,
  SpecEngineId,
  UpstreamAssetInfo,
} from "./types.ts";
import type { UpstreamManifest } from "./upstream.ts";

export function readYamlFile<T>(filePath: string): T {
  const raw = fs.readFileSync(filePath, "utf8");
  return Bun.YAML.parse(raw) as T;
}

function collectCompanionFiles(skillDir: string): CompanionFile[] {
  const results: CompanionFile[] = [];
  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(skillDir, full).replaceAll(path.sep, "/");
        if (rel === "SKILL.md") continue;
        const stat = fs.statSync(full);
        results.push({
          relativePath: rel,
          content: fs.readFileSync(full, "utf8"),
          executable: Boolean(stat.mode & 0o111),
        });
      }
    }
  }
  walk(skillDir);
  return results;
}

export function parseSkillFile(
  filePath: string,
  rootDir: string,
  source: "core" | string,
  upstreamMeta?: LoadedSkill["upstreamMeta"],
): LoadedSkill {
  const rawContent = fs.readFileSync(filePath, "utf8");
  const match = rawContent.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(`Invalid SKILL.md frontmatter: ${filePath}`);
  }
  const fm = Bun.YAML.parse(match[1]) as Record<string, unknown>;
  const name = String(fm.name ?? "");
  const description = String(fm.description ?? "");
  if (!name || !description) {
    throw new Error(`SKILL.md missing required 'name' or 'description': ${filePath}`);
  }
  const skillDir = path.dirname(filePath);
  const companionFiles = collectCompanionFiles(skillDir);
  return {
    name,
    description,
    disableModelInvocation: Boolean(fm["disable-model-invocation"]),
    source,
    canonicalPath: path.relative(rootDir, filePath).replaceAll(path.sep, "/"),
    rawContent,
    body: match[2].trim(),
    companionFiles,
    upstreamMeta,
  };
}

function collectSkillsInDir(dirPath: string, rootDir: string, source: "core" | string): LoadedSkill[] {
  if (!fs.existsSync(dirPath)) return [];
  const skills: LoadedSkill[] = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(dirPath, entry.name, "SKILL.md");
    if (fs.existsSync(skillMd)) {
      skills.push(parseSkillFile(skillMd, rootDir, source));
    }
  }
  return skills;
}

function collectProductSkillsInDir(
  dirPath: string,
  rootDir: string,
  claimedSkillNames: Set<string>,
): LoadedSkill[] {
  if (!fs.existsSync(dirPath)) return [];
  const lockPath = path.join(rootDir, ".sdd/skills-lock.json");
  let lockEntries: Record<string, { origin?: string; source?: string; commit?: string }> = {};
  if (fs.existsSync(lockPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
        skills?: Record<string, { origin?: string; source?: string; commit?: string }>;
      };
      lockEntries = parsed.skills ?? {};
    } catch {
      lockEntries = {};
    }
  }

  const found: string[] = [];
  const walk = (cur: string, depth: number) => {
    if (depth > 3) return;
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory()) continue;
      const sub = path.join(cur, entry.name);
      const skillMd = path.join(sub, "SKILL.md");
      if (fs.existsSync(skillMd)) {
        found.push(skillMd);
      } else {
        walk(sub, depth + 1);
      }
    }
  };
  walk(dirPath, 0);

  const skills: LoadedSkill[] = [];
  for (const skillMd of found) {
    const folderName = path.basename(path.dirname(skillMd));
    const lock = lockEntries[folderName];
    const source = lock?.origin ? `product:${lock.origin}` : "product:local";
    const parsed = parseSkillFile(
      skillMd,
      rootDir,
      source,
      lock?.source
        ? {
            sourceId: `product:${folderName}`,
            repo: lock.source,
            commit: lock.commit ?? "local",
          }
        : undefined,
    );
    if (claimedSkillNames.has(parsed.name)) {
      parsed.name = `product-${parsed.name}`;
    }
    claimedSkillNames.add(parsed.name);
    skills.push(parsed);
  }
  return skills;
}

function readOptionalText(filePath: string | null | undefined, rootDir: string): string {
  if (!filePath) return "";
  const full = path.join(rootDir, filePath);
  if (!fs.existsSync(full)) return "";
  return fs.readFileSync(full, "utf8");
}

function resolveUpstreamManifestLocation(resolvedRoot: string): { manifestBaseDir: string; manifestPath: string } | null {
  let cur = resolvedRoot;
  for (let depth = 0; depth <= 6; depth++) {
    const candidate = path.join(cur, ".sdd/upstream.yaml");
    if (fs.existsSync(candidate)) {
      return { manifestBaseDir: cur, manifestPath: candidate };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

const INITIATIVE_ID_RE = /^[a-z0-9][a-z0-9-_]*$/;
const WORKSPACE_REL_PATH = ".sdd/workspace.yaml";

export interface ResolvedProjectRoot {
  rootDir: string;
  source: "flag" | "env" | "workspace" | "cwd";
  workspaceFile?: string;
}

/**
 * Resolves the active SDD project root in strict priority order:
 *   1. Explicit `--root <dir>` CLI flag
 *   2. `SDD_ROOT` environment variable
 *   3. The nearest folder, from `cwd` upwards, holding `.sdd/workspace.yaml#active_project` or `.sdd/config.yaml`
 *   4. `cwd` fallback
 */
export function resolveActiveProjectRoot(options?: {
  rootFlag?: string;
  cwd?: string;
  envRoot?: string;
}): ResolvedProjectRoot {
  const baseCwd = path.resolve(options?.cwd ?? process.cwd());
  if (options?.rootFlag && options.rootFlag.trim()) {
    return { rootDir: path.resolve(baseCwd, options.rootFlag), source: "flag" };
  }
  const envVal = options?.envRoot !== undefined ? options.envRoot : process.env.SDD_ROOT;
  if (envVal && envVal.trim()) {
    return { rootDir: path.resolve(baseCwd, envVal), source: "env" };
  }
  for (let dir = baseCwd; ; dir = path.dirname(dir)) {
    const wsPath = path.join(dir, WORKSPACE_REL_PATH);
    if (fs.existsSync(wsPath)) {
      try {
        const ws = readYamlFile<{ active_project?: string }>(wsPath);
        if (ws?.active_project && typeof ws.active_project === "string" && ws.active_project.trim()) {
          return { rootDir: path.resolve(dir, ws.active_project.trim()), source: "workspace", workspaceFile: wsPath };
        }
      } catch {
        // Ignore malformed workspace file and keep looking
      }
    }
    if (fs.existsSync(path.join(dir, ".sdd/config.yaml"))) return { rootDir: dir, source: "cwd" };
    if (path.dirname(dir) === dir) return { rootDir: baseCwd, source: "cwd" };
  }
}

export function setActiveProject(
  workspaceRoot: string,
  targetPath: string,
): { activeProject: string; resolvedRoot: string; projectId: string; projectName: string } {
  const wsRoot = path.resolve(workspaceRoot);
  const resolvedRoot = path.resolve(wsRoot, targetPath);
  const cfgPath = path.join(resolvedRoot, ".sdd/config.yaml");
  if (!fs.existsSync(cfgPath)) {
    throw new Error(`No SDD project found at '${targetPath}' (missing ${path.relative(wsRoot, cfgPath)}).`);
  }
  const cfg = readYamlFile<SddConfig>(cfgPath);
  const rel = path.relative(wsRoot, resolvedRoot).replaceAll(path.sep, "/") || ".";
  const wsPath = path.join(wsRoot, WORKSPACE_REL_PATH);
  fs.mkdirSync(path.dirname(wsPath), { recursive: true });
  fs.writeFileSync(
    wsPath,
    Bun.YAML.stringify(
      {
        active_project: rel,
        project_id: cfg.project?.id ?? rel,
        updated_at: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf8",
  );
  return {
    activeProject: rel,
    resolvedRoot,
    projectId: cfg.project?.id ?? rel,
    projectName: cfg.project?.name ?? rel,
  };
}

export function clearActiveProject(workspaceRoot: string): boolean {
  const wsPath = path.join(path.resolve(workspaceRoot), WORKSPACE_REL_PATH);
  if (fs.existsSync(wsPath)) {
    fs.rmSync(wsPath);
    return true;
  }
  return false;
}

export function discoverProjects(workspaceRoot: string): Array<{
  relPath: string;
  domain?: string;
  id: string;
  name: string;
  active: boolean;
}> {
  const wsRoot = path.resolve(workspaceRoot);
  const activeRoot = resolveActiveProjectRoot({ cwd: wsRoot }).rootDir;
  const found: Array<{ relPath: string; domain?: string; id: string; name: string; active: boolean }> = [];
  const skip = new Set(["node_modules", ".git", ".claude", ".agents", ".agent", ".kiro", ".specify", "openspec", "skills", "src", "tests", "evals", "docs", "schemas", "adapters", "scripts", "reports", "data", "contracts"]);

  function inspect(dir: string, depth: number) {
    const cfgPath = path.join(dir, ".sdd/config.yaml");
    if (fs.existsSync(cfgPath)) {
      const cfg = readYamlFile<SddConfig>(cfgPath);
      const rel = path.relative(wsRoot, dir).replaceAll(path.sep, "/") || ".";
      const parts = rel.split("/");
      const domain = parts[0] === "data-products" && parts.length >= 3 ? parts[1] : undefined;
      found.push({
        relPath: rel,
        domain,
        id: cfg.project?.id ?? rel,
        name: cfg.project?.name ?? rel,
        active: path.resolve(dir) === activeRoot,
      });
      // Do not descend inside an already-discovered SDD project
      if (rel !== ".") return;
    }
    if (depth >= 4) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || skip.has(entry.name)) continue;
      inspect(path.join(dir, entry.name), depth + 1);
    }
  }

  inspect(wsRoot, 0);
  return found;
}

/**
 * Scaffolds a new domain-organized Data Product at `data-products/<domain>/<name>/`
 * with canonical `.sdd/`, ODPS 4.0 `odps.yaml`, ODCS v3.1 contract, and `package.json`.
 */
export function scaffoldDataProduct(
  workspaceRoot: string,
  options: { domain: string; name: string; title?: string },
): { relPath: string; domain: string; productId: string; odpsPath: string; odcsPath: string } {
  const wsRoot = path.resolve(workspaceRoot);
  if (!INITIATIVE_ID_RE.test(options.domain)) {
    throw new Error(`Invalid domain '${options.domain}'. Use lowercase alphanumeric, hyphen, or underscore.`);
  }
  if (!INITIATIVE_ID_RE.test(options.name)) {
    throw new Error(`Invalid data product name '${options.name}'. Use lowercase alphanumeric, hyphen, or underscore.`);
  }

  const relPath = `data-products/${options.domain}/${options.name}`;
  const targetDir = path.join(wsRoot, relPath);
  if (fs.existsSync(path.join(targetDir, ".sdd/config.yaml"))) {
    throw new Error(`Data product already exists at '${relPath}'.`);
  }

  const productId = `${options.domain}-${options.name}-v1`;
  const title = options.title ?? `${options.domain} / ${options.name}`;
  const tableName = `mart_${options.name.replaceAll("-", "_")}`;
  const odcsRel = `contracts/odcs/${options.name}.odcs.yaml`;

  fs.mkdirSync(path.join(targetDir, `.sdd/specs/${options.name}`), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "contracts/odcs"), { recursive: true });

  fs.writeFileSync(
    path.join(targetDir, ".sdd/config.yaml"),
    `version: "0.1.0"

project:
  id: "${options.name}"
  name: "${title}"
  type: "data-product"
  issue_tracker:
    kind: "local"
    config:
      local_dir: ".sdd/tickets"

governance:
  profile: "strict"
  protect_checkout: true
  doubt_driven:
    enabled: true
    max_cycles: 3
    triggers:
      - "pii_detected"
      - "schema_migration"
      - "irreversible_operation"

domain_packs:
  - id: "data-engineering"
    path: "../../../skills/packs/data-engineering/pack.yaml"
    enabled: true
    options:
      enforce_pii_steward_gate: true
      require_idempotent_writes: true
  - id: "open-data-product"
    path: "../../../skills/packs/open-data-product/pack.yaml"
    enabled: true
    options:
      enforce_public_legal_gate: true
      require_odcs_contract: true

stack:
  runtimes: "all"
  spec_engines: "all"
  factory: "none"
  prune_unselected: true

factory:
  driver: "mock"
  preset: "prod"
  runner: "local"
  max_parallel_workers: 3
  worktree_isolation: true
  max_fix_cycles: 3
  review_every_phase: false
  qa_mode: "direct"
  vcs:
    provider: "local-git"
    base_branch: "main"
    branch_prefix: "sdd/"
    merge_strategy: "merge"
    auto_merge_on_approve: true
    prs_dir: ".sdd/prs"
  budgets:
    max_wall_minutes: 120
    per_worker_timeout_ms: 900000

context_graph:
  provider: "codegraph"
  scope: "data-product"
  auto_refresh: true
  fallback_to_builtin: true

adapters:
  runtimes:
    - id: "claude-code"
      enabled: true
      adapter_spec: "../../../adapters/runtimes/claude-code.yaml"
    - id: "codex"
      enabled: true
      adapter_spec: "../../../adapters/runtimes/codex.yaml"
    - id: "antigravity"
      enabled: true
      adapter_spec: "../../../adapters/runtimes/antigravity.yaml"
  spec_engine:
    id: "openspec"
    sync_mode: "canonical-primary"
    adapter_spec: "../../../adapters/spec-engines/openspec.yaml"
    emit_also:
      - "github-speckit"
      - "kiro"

# Models come from factory.preset. To pin one, see "Choosing models" in docs/guides/drivers-auth-and-budgets.md.
model_policy:
  default_tier: "balanced"
`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(targetDir, ".sdd/context.yaml"),
    Bun.YAML.stringify(
      newContext(
        { governance: { profile: "strict" } },
        {
          id: options.name,
          title,
          artifacts: {
            spec_path: `.sdd/specs/${options.name}/spec.md`,
            design_path: `.sdd/specs/${options.name}/design.md`,
            tasks_path: `.sdd/specs/${options.name}/tasks.md`,
            audit_trail_path: `.sdd/audit/${options.name}.tsv`,
          },
        },
      ),
      null,
      2,
    ),
    "utf8",
  );

  fs.writeFileSync(
    path.join(targetDir, ".sdd/skills.yaml"),
    `version: "0.1.0"
skill_roots:
  - "../../../skills/core"
  - "../../../skills/packs/data-engineering/skills"
  - "../../../skills/packs/open-data-product/skills"
stages:
  prep:
    primary: "sdd-scan"
  discovery:
    primary: "sdd-explainer"
  requirements:
    primary: "sdd-interviewer"
    checklists: ["../../../skills/packs/data-engineering/checklists/data-product-gates.md"]
  specification:
    primary: "sdd-spec"
    checklists: ["../../../skills/packs/open-data-product/checklists/odps-governance-gates.md"]
  planning:
    primary: "sdd-planner"
  implementation:
    primary: "sdd-code"
  validation:
    primary: "sdd-review"
    checklists: ["../../../skills/packs/data-engineering/checklists/data-product-gates.md"]
  runtime_verify:
    primary: "sdd-verify"
`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(targetDir, ".sdd/tools.yaml"),
    `version: "0.1.0"
capabilities:
  sdd_validator:
    kind: "cli"
    command: "bun ../../../src/cli.ts check --root ."
    stages: ["check", "validation"]
    read_only: true
    required: true
  test_runner:
    kind: "cli"
    command: "bun test"
    stages: ["implementation", "validation"]
    read_only: false
    required: true
`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(targetDir, ".sdd/constitution.md"),
    `# Constitution: ${title} (${options.domain})\n\n1. Never expose raw PII in output ports.\n2. Every model write must be idempotent (MERGE / atomic partition overwrite).\n3. Keep ODPS 4.0 and ODCS v3.1 contracts synchronized with live schemas.\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(targetDir, ".sdd/glossary.md"), `# Domain Glossary: ${options.domain}\n`, "utf8");
  fs.writeFileSync(
    path.join(targetDir, `.sdd/specs/${options.name}/spec.md`),
    `# Specification: ${title}\n\n## Assumptions\n1. Domain: \`${options.domain}\`.\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(targetDir, `.sdd/specs/${options.name}/design.md`),
    `# Design: ${title}\n\n## Public Testing Seams\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(targetDir, `.sdd/specs/${options.name}/tasks.md`), `# Tasks: ${title}\n`, "utf8");

  fs.writeFileSync(
    path.join(targetDir, "odps.yaml"),
    `schema: "https://opendataproducts.org/v4.0/schema/odps.yaml"
version: "4.0"

product:
  details:
    en:
      name: "${title}"
      productID: "${productId}"
      valueProposition: "Governed ${options.domain} domain data product for ${options.name}."
      description: "Domain-aligned data product managed via Pluggable SDD Framework."
      productSeries: "${options.domain}"
      visibility: "internal"
      status: "draft"
      type: "derived data"
  dataHolder:
    organization: "${options.domain} Domain Team"
    owner: "${options.domain}-owner@company.internal"
    steward: "${options.domain}-steward@company.internal"
  contract:
    id: "odcs-${options.domain}-${options.name}-001"
    type: "ODCS"
    contractVersion: "3.1.0"
    contractURL: "${odcsRel}"
  license:
    name: "INTERNAL-ANALYTICS-1.0"
    title:
      en: "Internal Analytics Data Usage License"
    url: "https://governance.company.internal/licenses/internal-analytics-1.0"
  SLA:
    declarative:
      default:
        name:
          en: "Standard Batch SLA"
        dimensions:
          - dimension: "uptime"
            objective: 99.5
            unit: "percent"
          - dimension: "latency"
            objective: 60
            unit: "minutes"
  dataQuality:
    declarative:
      default:
        dimensions:
          - dimension: "completeness"
            objective: 100
            unit: "percent"
          - dimension: "uniqueness"
            objective: 100
            unit: "percent"
  pricingPlans:
    declarative:
      en:
        - name: "Internal Domain Consumer"
          priceCurrency: "USD"
          price: "0.00"
          billingDuration: "month"
          unit: "recurring"
          SLA:
            $ref: "#/product/SLA/declarative/default"
          dataQuality:
            $ref: "#/product/dataQuality/declarative/default"
  dataAccess:
    SQL:
      outputPortType: "SQL"
      authenticationMethod: "OIDC-RBAC"
      format: "table"
      accessURL: "warehouse://${options.domain}/${tableName}"
      specsURL: "${odcsRel}"
`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(targetDir, odcsRel),
    `apiVersion: "v3.1.0"
kind: "DataContract"
id: "odcs-${options.domain}-${options.name}-001"
name: "${tableName}"
version: "0.1.0"
status: "draft"
domain: "${options.domain}"
dataProduct: "${productId}"

servers:
  - server: "SQL"
    type: "warehouse"
    environment: "staging"

schema:
  - name: "${tableName}"
    logicalType: "object"
    physicalType: "table"
    physicalName: "${options.domain}.${tableName}"
    properties:
      - name: "record_id"
        logicalType: "string"
        physicalType: "VARCHAR(64)"
        primaryKey: true
        primaryKeyPosition: 1
        required: true
        classification: "internal"
      - name: "event_date_utc"
        logicalType: "date"
        physicalType: "DATE"
        required: true
        partitioned: true
        classification: "internal"

quality:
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

  fs.writeFileSync(
    path.join(targetDir, "package.json"),
    JSON.stringify(
      {
        name: `${options.domain}-${options.name}`,
        version: "0.1.0",
        private: true,
        type: "module",
        scripts: {
          compile: "bun ../../../src/cli.ts compile --root .",
          "compile:check": "bun ../../../src/cli.ts compile --check --root .",
          status: "bun ../../../src/cli.ts status --root .",
          slice: "bun ../../../src/cli.ts slice --root .",
          initiative: "bun ../../../src/cli.ts initiative --root .",
          "check:all":
            "bun ../../../src/cli.ts check --root . && bun ../../../skills/packs/open-data-product/scripts/validate-odps.ts odps.yaml && bun test",
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  return {
    relPath,
    domain: options.domain,
    productId,
    odpsPath: `${relPath}/odps.yaml`,
    odcsPath: `${relPath}/${odcsRel}`,
  };
}

/** Ids name folders and branches: `DATA-42` becomes `data-42`, `ABC 7` becomes `abc-7`. */
export function normalizeInitiativeId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s#:]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Keeps a ticket key readable where people and issue trackers look for it: `DATA-42: Round totals`. */
export function titleWithTicket(rawId: string, title: string): string {
  const key = rawId.trim();
  const isTicketKey = /^[A-Z][A-Z0-9_]*-\d+$/.test(key);
  return isTicketKey && !title.toUpperCase().includes(key) ? `${key}: ${title}` : title;
}

export function resolveContextRelPath(initiativeId?: string): string {
  if (!initiativeId) return ".sdd/context.yaml";
  const id = normalizeInitiativeId(initiativeId);
  if (!INITIATIVE_ID_RE.test(id)) {
    throw new Error(`Invalid initiative id '${initiativeId}'. Use letters, digits and hyphens, for example DATA-42.`);
  }
  return `.sdd/initiatives/${id}/context.yaml`;
}

export function listInitiatives(rootDir: string): Array<{
  id: string;
  title: string;
  contextPath: string;
  sharded: boolean;
  stage: string;
  status: string;
  changeTier: string;
}> {
  const resolvedRoot = path.resolve(rootDir);
  const results: Array<{
    id: string;
    title: string;
    contextPath: string;
    sharded: boolean;
    stage: string;
    status: string;
    changeTier: string;
  }> = [];

  const defaultCtxPath = path.join(resolvedRoot, ".sdd/context.yaml");
  if (fs.existsSync(defaultCtxPath)) {
    const ctx = readYamlFile<SddContext>(defaultCtxPath);
    results.push({
      id: ctx.initiative?.id ?? "default",
      title: ctx.initiative?.title ?? "Default Initiative",
      contextPath: ".sdd/context.yaml",
      sharded: false,
      stage: ctx.stage?.current ?? "unknown",
      status: ctx.stage?.status ?? "unknown",
      changeTier: ctx.initiative?.change_tier ?? "initial",
    });
  }

  const initDir = path.join(resolvedRoot, ".sdd/initiatives");
  if (fs.existsSync(initDir)) {
    for (const entry of fs.readdirSync(initDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const rel = `.sdd/initiatives/${entry.name}/context.yaml`;
      const full = path.join(resolvedRoot, rel);
      if (!fs.existsSync(full)) continue;
      const ctx = readYamlFile<SddContext>(full);
      results.push({
        id: entry.name,
        title: ctx.initiative?.title ?? entry.name,
        contextPath: rel,
        sharded: true,
        stage: ctx.stage?.current ?? "unknown",
        status: ctx.stage?.status ?? "unknown",
        changeTier: ctx.initiative?.change_tier ?? "initial",
      });
    }
  }

  return results;
}

type ChangeTier = SddContext["initiative"]["change_tier"];

/** A context nobody has worked on yet. `config` decides which gates need a person. */
export function newContext(
  config: Pick<SddConfig, "governance" | "factory">,
  options: { id: string; title: string; changeTier?: ChangeTier; artifacts: NonNullable<SddContext["artifacts"]> },
): SddContext {
  const ctx: SddContext = {
    schema_version: "0.1.0",
    initiative: {
      id: options.id,
      title: options.title,
      change_tier: options.changeTier ?? "initial",
      active_module: options.id,
      capability_map_path: null,
    },
    stage: { current: "discovery", status: "not_started", updated_at: new Date().toISOString() },
    artifacts: { scan_results: [], ...options.artifacts },
    discovery: { entities: [], seams: [], risks: [], open_questions: [] },
    decisions: [],
    spec_versions: [],
    gates: {},
    checks: Object.fromEntries(
      ["explainer", "interviewer", "spec", "planner", "code"].map((id) => [id, { status: "not_run", ran_at: null, failures: [] }]),
    ),
    tasks: [],
    issues: [],
  };
  for (const [gateId, { mode }] of Object.entries(resolveEffectiveGates(config, ctx, []))) {
    // Writing Gate 1 switches it on, which is only wanted together with phase reviews
    if (gateId === "gate_1_discovery" && !config.factory?.review_every_phase) continue;
    const status = mode === "disabled" || gateId === "gate_0_capability_map" ? "skipped" : "pending";
    ctx.gates[gateId] = { mode, status, escalated_by: null, approvers: [] };
  }
  return ctx;
}

export function initInitiative(
  rootDir: string,
  options: { id: string; title: string; changeTier?: ChangeTier },
): { id: string; contextPath: string; specPath: string; designPath: string; tasksPath: string; auditPath: string } {
  const resolvedRoot = path.resolve(rootDir);
  const contextPath = resolveContextRelPath(options.id);
  const id = normalizeInitiativeId(options.id);
  const title = titleWithTicket(options.id, options.title);
  const baseRel = `.sdd/initiatives/${id}`;
  const specPath = `${baseRel}/spec.md`;
  const designPath = `${baseRel}/design.md`;
  const tasksPath = `${baseRel}/tasks.md`;
  const auditPath = `.sdd/audit/${id}.tsv`;

  const fullCtx = path.join(resolvedRoot, contextPath);
  if (fs.existsSync(fullCtx)) {
    throw new Error(`Initiative '${id}' already exists at ${contextPath}`);
  }

  const ctx = newContext(readYamlFile<SddConfig>(path.join(resolvedRoot, ".sdd/config.yaml")), {
    id,
    title,
    changeTier: options.changeTier,
    artifacts: { spec_path: specPath, design_path: designPath, tasks_path: tasksPath, audit_trail_path: auditPath },
  });
  fs.mkdirSync(path.join(resolvedRoot, baseRel), { recursive: true });
  fs.writeFileSync(fullCtx, Bun.YAML.stringify(ctx, null, 2), "utf8");
  fs.writeFileSync(path.join(resolvedRoot, specPath), `# Specification: ${title}\n\n## Assumptions\n`, "utf8");
  fs.writeFileSync(path.join(resolvedRoot, designPath), `# Design: ${title}\n\n## Public Testing Seams\n`, "utf8");
  fs.writeFileSync(path.join(resolvedRoot, tasksPath), `# Tasks: ${title}\n`, "utf8");

  return { id, contextPath, specPath, designPath, tasksPath, auditPath };
}

export function loadProject(rootDir: string, options?: { initiativeId?: string }): LoadedProject {
  const resolvedRoot = path.resolve(rootDir);
  const contextPath = resolveContextRelPath(options?.initiativeId);
  const config = readYamlFile<SddConfig>(path.join(resolvedRoot, ".sdd/config.yaml"));
  const context = readYamlFile<SddContext>(path.join(resolvedRoot, contextPath));
  const constitution = readOptionalText(".sdd/constitution.md", resolvedRoot);
  const glossary = readOptionalText(".sdd/glossary.md", resolvedRoot);

  const specMd = readOptionalText(context.artifacts?.spec_path, resolvedRoot);
  const designMd = readOptionalText(context.artifacts?.design_path, resolvedRoot);
  const tasksMd = readOptionalText(context.artifacts?.tasks_path, resolvedRoot);

  // Load enabled domain packs
  const usesInstalledFramework = [
    ...(config.domain_packs ?? []).map((p) => p.path),
    ...(config.adapters.runtimes ?? []).map((r) => r.adapter_spec ?? ""),
    config.adapters.spec_engine.adapter_spec ?? "",
  ].some(isFrameworkRef);
  const activePacks: DomainPackManifest[] = [];
  const packSkillDirs = new Map<string, string>();
  for (const packCfg of config.domain_packs ?? []) {
    if (packCfg.enabled === false) continue;
    const manifestPath = resolveConfiguredPath(resolvedRoot, packCfg.path);
    if (!fs.existsSync(manifestPath)) {
      throw new Error(
        `Domain pack '${packCfg.id}' not found at '${packCfg.path}' (.sdd/config.yaml). Packs that ship with SDD Forge are written as '${frameworkRef(`skills/packs/${packCfg.id}/pack.yaml`)}'.`,
      );
    }
    const rawPack = fs.readFileSync(manifestPath, "utf8");
    const parsed = Bun.YAML.parse(
      usesInstalledFramework ? toProjectResources(rawPack) : rawPack,
    ) as Omit<DomainPackManifest, "packDir">;
    const packDir = path.dirname(manifestPath);
    packSkillDirs.set(parsed.id, path.join(packDir, "skills"));
    activePacks.push({
      ...parsed,
      packDir: isFrameworkRef(packCfg.path)
        ? `.sdd/packs/${packCfg.id}`
        : path.relative(resolvedRoot, packDir).replaceAll(path.sep, "/"),
    });
  }

  // Resolve core skills root from .sdd/skills.yaml (supports local subprojects or submodules)
  const skillsYamlPath = path.join(resolvedRoot, ".sdd/skills.yaml");
  let coreSkillsDir = path.join(resolvedRoot, "skills/core");
  if (fs.existsSync(skillsYamlPath)) {
    const skillsCfg = readYamlFile<{ skill_roots?: string[] }>(skillsYamlPath);
    const coreRoot = (skillsCfg.skill_roots ?? []).find((r) => r.endsWith("skills/core") || r.endsWith("/core"));
    if (coreRoot) {
      coreSkillsDir = resolveConfiguredPath(resolvedRoot, coreRoot);
    }
  }

  // Load core skills + enabled pack skills
  const skills: LoadedSkill[] = [
    ...collectSkillsInDir(coreSkillsDir, resolvedRoot, "core"),
  ];
  for (const pack of activePacks) {
    skills.push(
      ...collectSkillsInDir(packSkillDirs.get(pack.id)!, resolvedRoot, pack.id),
    );
  }

  // Load pinned upstream skills & reference/agent files (supports both curated and --all-skills discovery!)
  const upstreamSources: UpstreamAssetInfo[] = [];
  const claimedSkillNames = new Set(skills.map((s) => s.name));
  const claimedAgentFiles = new Set<string>();
  const upstreamLoc = resolveUpstreamManifestLocation(usesInstalledFramework ? FRAMEWORK_ROOT : resolvedRoot);
  if (upstreamLoc) {
    const manifest = readYamlFile<UpstreamManifest>(upstreamLoc.manifestPath);
    const destRoot = path.join(upstreamLoc.manifestBaseDir, manifest.destination_root);
    for (const src of manifest.sources ?? []) {
      const info: UpstreamAssetInfo = {
        sourceId: src.id,
        repo: src.repo,
        commit: src.commit,
        skills: [],
        files: [],
      };
      const stageBindingByName = new Map((src.skills ?? []).map((s) => [s.name, s.stage_binding]));
      const srcDir = path.join(destRoot, src.id);

      // Dynamically load every synced skill directory present under skills/upstream/<src.id>/
      if (fs.existsSync(srcDir)) {
        for (const entry of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!entry.isDirectory()) continue;
          const skillMd = path.join(srcDir, entry.name, "SKILL.md");
          if (!fs.existsSync(skillMd)) continue;
          const parsed = parseSkillFile(skillMd, resolvedRoot, `upstream:${src.id}`, {
            sourceId: src.id,
            repo: src.repo,
            commit: src.commit,
            stageBinding: stageBindingByName.get(entry.name),
          });
          // Collision-safe namespacing when two upstream repos expose the same skill name (e.g., tdd/teach)
          if (claimedSkillNames.has(parsed.name)) {
            parsed.name = `${src.id}-${parsed.name}`;
          }
          claimedSkillNames.add(parsed.name);
          skills.push(parsed);
          info.skills.push({ name: parsed.name, stageBinding: stageBindingByName.get(entry.name) });
        }

        // Load all synced agent markdown files under skills/upstream/<src.id>/agents/
        const agentsDir = path.join(srcDir, "agents");
        if (fs.existsSync(agentsDir)) {
          for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
            const targetPath = claimedAgentFiles.has(entry.name)
              ? `agents/${src.id}-${entry.name}`
              : `agents/${entry.name}`;
            claimedAgentFiles.add(entry.name);
            info.files.push({
              targetPath,
              fullPath: path.join(agentsDir, entry.name),
            });
          }
        }
      }

      const loadedTargets = new Set(info.files.map((f) => f.targetPath));
      for (const f of src.files ?? []) {
        if (loadedTargets.has(f.target_path)) continue;
        const full = path.join(destRoot, src.id, f.target_path);
        if (fs.existsSync(full)) {
          info.files.push({
            targetPath: f.target_path,
            fullPath: full,
            executable: f.executable,
          });
        }
      }
      if (info.skills.length > 0 || info.files.length > 0) {
        upstreamSources.push(info);
      }
    }
  }

  // Load product-scoped skills from <product>/.sdd/skills/ (both manually dropped & Skill Scout pinned)
  const productSkillsDir = path.join(resolvedRoot, ".sdd/skills");
  skills.push(...collectProductSkillsInDir(productSkillsDir, resolvedRoot, claimedSkillNames));

  // Load enabled runtime adapters
  const runtimeAdapters: RuntimeAdapterSpec[] = [];
  for (const rt of config.adapters.runtimes ?? []) {
    if (rt.enabled === false) continue;
    const specRel = rt.adapter_spec ?? `adapters/runtimes/${rt.id}.yaml`;
    const full = resolveConfiguredPath(resolvedRoot, specRel);
    if (fs.existsSync(full)) {
      runtimeAdapters.push(readYamlFile<RuntimeAdapterSpec>(full));
    }
  }

  // Load target spec engine adapters (primary + emit_also)
  const specEngineAdapters = new Map<SpecEngineId, SpecEngineAdapterSpec>();
  const targetEngines = new Set<SpecEngineId>([
    config.adapters.spec_engine.id,
    ...(config.adapters.spec_engine.emit_also ?? []),
  ]);
  for (const engineId of targetEngines) {
    if (engineId === "native-sdd") continue;
    const specRel =
      engineId === config.adapters.spec_engine.id && config.adapters.spec_engine.adapter_spec
        ? config.adapters.spec_engine.adapter_spec
        : `${usesInstalledFramework ? frameworkRef("") : ""}adapters/spec-engines/${engineId}.yaml`;
    const full = resolveConfiguredPath(resolvedRoot, specRel);
    if (fs.existsSync(full)) {
      specEngineAdapters.set(engineId, readYamlFile<SpecEngineAdapterSpec>(full));
    }
  }

  return {
    usesInstalledFramework,
    rootDir: resolvedRoot,
    contextPath,
    initiativeId: options?.initiativeId,
    config,
    context,
    constitution,
    glossary,
    specMd,
    designMd,
    tasksMd,
    activePacks,
    skills,
    upstreamSources,
    runtimeAdapters,
    specEngineAdapters,
  };
}

/**
 * Validates that a task DAG is strictly acyclic and groups tasks into
 * concurrent execution waves (used by /sdd-check planner and Kiro adapter).
 */
export function computeTaskWaves(tasks: SddTask[]): {
  valid: boolean;
  waves: SddTask[][];
  errors: string[];
} {
  const byId = new Map<string, SddTask>();
  const errors: string[] = [];

  for (const t of tasks) {
    if (byId.has(t.id)) {
      errors.push(`Duplicate task ID: ${t.id}`);
    }
    byId.set(t.id, t);
  }

  const remaining = new Set<string>(tasks.map((t) => t.id));
  const resolved = new Set<string>();
  const waves: SddTask[][] = [];

  for (const t of tasks) {
    for (const dep of t.blocked_by ?? []) {
      if (!byId.has(dep)) {
        errors.push(`Task ${t.id} references unknown dependency '${dep}'`);
      }
      if (dep === t.id) {
        errors.push(`Task ${t.id} cannot depend on itself`);
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, waves: [], errors };
  }

  while (remaining.size > 0) {
    const wave: SddTask[] = [];
    for (const id of [...remaining].sort()) {
      const task = byId.get(id)!;
      const deps = task.blocked_by ?? [];
      if (deps.every((d) => resolved.has(d))) {
        wave.push(task);
      }
    }
    if (wave.length === 0) {
      errors.push(`Cycle detected in task DAG involving: ${[...remaining].sort().join(", ")}`);
      return { valid: false, waves: [], errors };
    }
    waves.push(wave);
    for (const t of wave) {
      remaining.delete(t.id);
      resolved.add(t.id);
    }
  }

  return { valid: true, waves, errors: [] };
}

const PROFILE_GATE_MODES: Record<string, Record<string, "human" | "auto">> = {
  strict: {
    gate_0_capability_map: "human",
    gate_1_discovery: "human",
    gate_2_requirements: "human",
    gate_3_spec: "human",
    gate_4_plan: "human",
    gate_5_review: "human",
    gate_6_promote: "human",
  },
  balanced: {
    gate_0_capability_map: "human",
    gate_1_discovery: "auto",
    gate_2_requirements: "auto",
    gate_3_spec: "human",
    gate_4_plan: "auto",
    gate_5_review: "human",
    gate_6_promote: "human",
  },
  fast: {
    gate_0_capability_map: "auto",
    gate_1_discovery: "auto",
    gate_2_requirements: "auto",
    gate_3_spec: "auto",
    gate_4_plan: "auto",
    gate_5_review: "auto",
    gate_6_promote: "auto",
  },
};

/** A small fix has no capability map, requirements, spec or plan stage for a person to approve. */
const GATES_WITHOUT_A_STAGE_IN_A_FIX = ["gate_0_capability_map", "gate_1_discovery", "gate_2_requirements", "gate_3_spec", "gate_4_plan"];

/**
 * Evaluates governance profile defaults + Domain Pack escalation rules against live context signals.
 */
export function resolveEffectiveGates(
  config: Pick<SddConfig, "governance">,
  context: SddContext,
  activePacks: DomainPackManifest[],
): Record<string, { mode: "human" | "auto" | "disabled"; escalatedBy: string[]; requiredApprovers: string[] }> {
  const base = PROFILE_GATE_MODES[config.governance.profile] ?? PROFILE_GATE_MODES.balanced;
  const overrides = config.governance.gate_overrides ?? {};

  const piiCount = (context.discovery?.entities ?? []).reduce((sum, e) => {
    const candidates = Array.isArray(e.pii_candidates) ? e.pii_candidates.length : 0;
    return sum + candidates;
  }, 0);
  const breakingContract = (context.discovery?.risks ?? []).some((r) =>
    String(r.description ?? "").toLowerCase().includes("breaking"),
  );
  const authBoundaryChanged = (context.discovery?.risks ?? []).some((r) =>
    String(r.description ?? "").toLowerCase().includes("auth"),
  );
  const publicVisibility =
    (context.discovery?.entities ?? []).some(
      (e) => String(e.visibility ?? "").toLowerCase() === "public",
    ) ||
    (context.discovery?.risks ?? []).some((r) => {
      const desc = String(r.description ?? "").toLowerCase();
      return desc.includes("public visibility") || desc.includes("external visibility") || desc.includes("public data product");
    });

  const signals: Record<string, boolean> = {
    "pii_candidates > 0": piiCount > 0,
    "breaking_contract_change == true": breakingContract,
    "auth_boundary_changed == true": authBoundaryChanged,
    "public_visibility == true": publicVisibility,
  };

  const result: Record<string, { mode: "human" | "auto" | "disabled"; escalatedBy: string[]; requiredApprovers: string[] }> = {};

  for (const [gateId, defaultMode] of Object.entries(base)) {
    result[gateId] = {
      mode: overrides[gateId] ?? defaultMode,
      escalatedBy: [],
      requiredApprovers: [],
    };
  }

  for (const pack of activePacks) {
    for (const esc of pack.gate_escalations ?? []) {
      if (signals[esc.condition]) {
        const entry = result[esc.gate] ?? { mode: "auto", escalatedBy: [], requiredApprovers: [] };
        entry.mode = esc.force_mode;
        entry.escalatedBy.push(`${pack.id} (${esc.condition})`);
        for (const approver of esc.add_approvers ?? []) {
          if (!entry.requiredApprovers.includes(approver.role)) {
            entry.requiredApprovers.push(approver.role);
          }
        }
        result[esc.gate] = entry;
      }
    }
  }

  if (context.initiative.change_tier === "fix") {
    for (const gateId of GATES_WITHOUT_A_STAGE_IN_A_FIX) {
      result[gateId] = { mode: "disabled", escalatedBy: [], requiredApprovers: [] };
    }
  }
  if (context.initiative.needs_person) {
    result.gate_6_promote = {
      mode: "human",
      escalatedBy: [...(result.gate_6_promote?.escalatedBy ?? []), context.initiative.needs_person],
      requiredApprovers: result.gate_6_promote?.requiredApprovers ?? [],
    };
  }

  return result;
}
