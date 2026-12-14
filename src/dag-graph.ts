import fs from "node:fs";
import path from "node:path";
import { computeTaskWaves, resolveEffectiveGates } from "./loader.ts";
import type { LoadedProject } from "./types.ts";

export interface DagNode {
  id: string;
  kind: "stage" | "agent" | "skill" | "task" | "gate";
  label: string;
  status: "executed" | "done" | "bound" | "pending" | "approved" | "skipped" | "failed";
  meta?: Record<string, string>;
}

export interface DagEdge {
  from: string;
  to: string;
  label?: string;
  style?: "solid" | "dashed";
}

export interface ExecutionDagArtifact {
  generatedAt: string;
  initiativeId: string;
  contextPath: string;
  nodes: DagNode[];
  edges: DagEdge[];
  summary: {
    agentsExecuted: number;
    agentsConfigured: number;
    tasksTotal: number;
    tasksDone: number;
    waves: number;
    skillsExecuted: number;
    skillsBound: number;
  };
  mermaid: string;
  markdown: string;
  html: string;
}

interface AuditEntry {
  timestamp: string;
  stage: string;
  actor: string;
  command: string;
  verdict: string;
  detail: string;
}

interface TimelineEntry {
  step: number;
  action: string;
  role: string;
  model: string;
  taskId?: string;
  verdict: string;
  durationMs: number;
  summary: string;
}

function escMermaid(text: string): string {
  return text.replaceAll('"', "'").replaceAll("\n", " ");
}

function escHtml(val: unknown): string {
  return String(val ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeId(prefix: string, raw: string): string {
  return `${prefix}_${raw.replace(/[^a-zA-Z0-9_]/g, "_")}`;
}

function resolveRoleModel(project: LoadedProject, role: string): { model: string; effort: string } {
  const policy = project.config.model_policy?.roles?.[role];
  const tier = policy?.tier ?? project.config.model_policy?.default_tier ?? "balanced";
  const effort = policy?.effort ?? "medium";
  const primaryRuntime = project.runtimeAdapters[0];
  const resolved = primaryRuntime?.model_tiers?.[tier];
  const model = resolved?.models ? resolved.models.join("+") : resolved?.model ?? tier;
  return { model, effort };
}

function readAuditEntries(project: LoadedProject): AuditEntry[] {
  const rel = project.context.artifacts?.audit_trail_path;
  if (!rel) return [];
  const full = path.join(project.rootDir, rel);
  if (!fs.existsSync(full)) return [];
  return fs
    .readFileSync(full, "utf8")
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .filter(Boolean)
    .map((line) => {
      const [timestamp = "", stage = "", actor = "", command = "", verdict = "", detail = ""] = line.split("\t");
      return { timestamp, stage, actor, command, verdict, detail };
    });
}

function readFactoryTimeline(project: LoadedProject): TimelineEntry[] {
  const fileName = project.initiativeId
    ? `factory-timeline-${project.initiativeId}.json`
    : "factory-timeline.json";
  const full = path.join(project.rootDir, ".sdd/audit", fileName);
  if (!fs.existsSync(full)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
    return Array.isArray(parsed.timeline) ? parsed.timeline : [];
  } catch {
    return [];
  }
}

const STAGE_PIPELINES: Array<{
  stage: string;
  checkKey?: string;
  gateAfter?: string;
  roles: string[];
  coreSkills: string[];
}> = [
  { stage: "prep", roles: ["explainer"], coreSkills: [] },
  { stage: "discovery", checkKey: "explainer", roles: ["explainer"], coreSkills: ["sdd-explainer"] },
  {
    stage: "requirements",
    checkKey: "interviewer",
    gateAfter: "gate_2_requirements",
    roles: ["interviewer"],
    coreSkills: ["sdd-interviewer"],
  },
  {
    stage: "specification",
    checkKey: "spec",
    gateAfter: "gate_3_spec",
    roles: ["spec_author"],
    coreSkills: ["sdd-spec"],
  },
  {
    stage: "planning",
    checkKey: "planner",
    gateAfter: "gate_4_plan",
    roles: ["planner"],
    coreSkills: ["sdd-planner"],
  },
  {
    stage: "implementation",
    checkKey: "code",
    roles: ["implementer"],
    coreSkills: ["sdd-code"],
  },
  {
    stage: "validation",
    gateAfter: "gate_5_review",
    roles: ["reviewer_standards", "reviewer_spec", "adversarial_critic"],
    coreSkills: ["sdd-review"],
  },
  {
    stage: "runtime_verify",
    gateAfter: "gate_6_promote",
    roles: ["implementer"],
    coreSkills: ["sdd-verify"],
  },
];

function mapSkillBindingToStage(stageBinding: string | undefined): string {
  const s = (stageBinding ?? "").toLowerCase();
  if (s.includes("discovery") || s.includes("explainer")) return "discovery";
  if (s.includes("interview") || s.includes("requirement")) return "requirements";
  if (s.includes("spec")) return "specification";
  if (s.includes("plan")) return "planning";
  if (s.includes("code") || s.includes("implement")) return "implementation";
  if (s.includes("review") || s.includes("valid")) return "validation";
  if (s.includes("verify") || s.includes("runtime")) return "runtime_verify";
  return "implementation";
}

/**
 * Builds a complete, opt-in DAG of SDD agents/roles, vertical-slice tasks,
 * bound & executed skills (core + active packs + pinned upstream), and human gates.
 */
export function buildExecutionDag(project: LoadedProject): ExecutionDagArtifact {
  const generatedAt = new Date().toISOString();
  const auditEntries = readAuditEntries(project);
  const timeline = readFactoryTimeline(project);
  const dag = computeTaskWaves(project.context.tasks ?? []);
  const effectiveGates = resolveEffectiveGates(project.config, project.context, project.activePacks);

  const nodes: DagNode[] = [];
  const edges: DagEdge[] = [];
  const seenNodes = new Set<string>();
  const addNode = (n: DagNode) => {
    if (seenNodes.has(n.id)) return;
    seenNodes.add(n.id);
    nodes.push(n);
  };

  // Detect which roles, stages, and skills actually ran from audit log + factory timeline + checks
  const executedStages = new Set<string>();
  const executedRoles = new Set<string>();
  const executedSkills = new Set<string>();
  const roleModelObserved = new Map<string, string>();

  for (const [checkKey, val] of Object.entries(project.context.checks ?? {})) {
    if (val?.status === "pass" || val?.status === "fail") {
      const stageDef = STAGE_PIPELINES.find((s) => s.checkKey === checkKey);
      if (stageDef) {
        executedStages.add(stageDef.stage);
        for (const r of stageDef.roles) executedRoles.add(r);
        for (const sk of stageDef.coreSkills) executedSkills.add(sk);
      }
    }
  }

  for (const a of auditEntries) {
    if (a.stage) executedStages.add(a.stage);
    const actorClean = a.actor.replace(/^factory:/, "").split(":")[0];
    if (actorClean.startsWith("sdd-")) executedSkills.add(actorClean);
    else if (actorClean) executedRoles.add(actorClean);
    const cmdSkill = a.command.match(/\bsdd-[a-z0-9-]+\b/i);
    if (cmdSkill) executedSkills.add(cmdSkill[0]);
  }

  for (const t of timeline) {
    if (t.role && t.role !== "human_gate" && t.role !== "orchestrator") {
      executedRoles.add(t.role);
      if (t.model && t.model !== "dry-run") roleModelObserved.set(t.role, t.model);
    }
    if (t.action.includes("REVIEW_STANDARDS")) executedStages.add("validation");
    if (t.action.includes("REVIEW_SPEC")) executedStages.add("validation");
    if (t.action.includes("WAVE_")) executedStages.add("implementation");
    const m = t.action.match(/^RUN_STAGE\(([^)]+)\)$/);
    if (m) executedStages.add(m[1]);
  }

  // If any task is done, implementation + implementer + sdd-code ran
  if ((project.context.tasks ?? []).some((t) => t.status === "done")) {
    executedStages.add("implementation");
    executedRoles.add("implementer");
    executedSkills.add("sdd-code");
  }

  // 1. Agent / Role Nodes
  const configuredRoles = Object.keys(project.config.model_policy?.roles ?? {});
  const allRoles = [...new Set([...configuredRoles, ...executedRoles])];
  for (const role of allRoles) {
    const { model, effort } = resolveRoleModel(project, role);
    const actualModel = roleModelObserved.get(role) ?? model;
    const ran = executedRoles.has(role);
    addNode({
      id: safeId("AG", role),
      kind: "agent",
      label: `${role} (${actualModel}, ${effort})`,
      status: ran ? "executed" : "bound",
      meta: { role, model: actualModel, effort },
    });
  }

  // 2. Skill Nodes (Core + Active Domain Packs + Pinned Upstream Craft Skills)
  const stageSkills = new Map<string, Array<{ name: string; source: string; executed: boolean }>>();
  const pushStageSkill = (stage: string, name: string, source: string) => {
    const arr = stageSkills.get(stage) ?? [];
    if (arr.some((x) => x.name === name)) return;
    const isExec = executedSkills.has(name) || (executedStages.has(stage) && (source === "core" || source.startsWith("upstream:")));
    if (isExec) executedSkills.add(name);
    arr.push({ name, source, executed: isExec });
    stageSkills.set(stage, arr);
  };

  for (const sp of STAGE_PIPELINES) {
    for (const sk of sp.coreSkills) pushStageSkill(sp.stage, sk, "core");
  }
  for (const pack of project.activePacks) {
    if (pack.stage_hooks?.prep?.skill) pushStageSkill("prep", pack.stage_hooks.prep.skill, `pack:${pack.id}`);
    if (pack.stage_hooks?.runtime_verify?.skill) {
      pushStageSkill("runtime_verify", pack.stage_hooks.runtime_verify.skill, `pack:${pack.id}`);
    }
    // Include extra pack skills (e.g., sdd-odps-author)
    for (const s of project.skills.filter((sk) => sk.source === pack.id)) {
      if (s.name !== pack.stage_hooks?.prep?.skill && s.name !== pack.stage_hooks?.runtime_verify?.skill) {
        pushStageSkill("specification", s.name, `pack:${pack.id}`);
      }
    }
  }
  for (const s of project.skills) {
    if (s.source.startsWith("upstream:") && s.upstreamMeta?.stageBinding) {
      const st = mapSkillBindingToStage(s.upstreamMeta.stageBinding);
      pushStageSkill(st, s.name, s.source);
    }
  }

  for (const [stage, list] of stageSkills.entries()) {
    for (const sk of list) {
      addNode({
        id: safeId("SK", sk.name),
        kind: "skill",
        label: `${sk.name} [${sk.source}]`,
        status: sk.executed ? "executed" : "bound",
        meta: { skill: sk.name, source: sk.source, stage },
      });
    }
  }

  // 3. Human Gates
  for (const [gateId, eff] of Object.entries(effectiveGates)) {
    const rawStatus = project.context.gates[gateId]?.status ?? "pending";
    const status =
      rawStatus === "approved" || rawStatus === "auto_passed"
        ? "approved"
        : rawStatus === "skipped"
          ? "skipped"
          : "pending";
    addNode({
      id: safeId("GT", gateId),
      kind: "gate",
      label: `${gateId} (${eff.mode}: ${rawStatus})`,
      status,
      meta: { gateId, mode: eff.mode, rawStatus, escalatedBy: eff.escalatedBy.join(", ") },
    });
  }

  // 4. Vertical-Slice Task Nodes + Dependency Edges
  const tasks = project.context.tasks ?? [];
  const taskWaveMap = new Map<string, number>();
  dag.waves.forEach((wave, idx) => {
    for (const t of wave) taskWaveMap.set(t.id, idx + 1);
  });

  for (const t of tasks) {
    const waveNum = taskWaveMap.get(t.id) ?? 1;
    addNode({
      id: safeId("TK", t.id),
      kind: "task",
      label: `${t.id} [W${waveNum}]: ${t.seam ?? t.title} (${t.status})`,
      status: t.status === "done" ? "done" : "pending",
      meta: {
        taskId: t.id,
        title: t.title,
        wave: String(waveNum),
        seam: t.seam ?? "—",
        specRefs: (t.spec_refs ?? []).join(", "),
        outputPaths: (t.output_paths ?? []).join(", "),
      },
    });
    for (const dep of t.blocked_by ?? []) {
      edges.push({ from: safeId("TK", dep), to: safeId("TK", t.id), label: "unblocks", style: "solid" });
    }
  }

  // 5. Connect Agents -> Skills -> Tasks -> Gates across SDD lifecycle
  const connectedEdges = new Set<string>();
  const addEdge = (e: DagEdge) => {
    const key = `${e.from}->${e.to}:${e.label ?? ""}`;
    if (connectedEdges.has(key)) return;
    connectedEdges.add(key);
    edges.push(e);
  };

  for (const sp of STAGE_PIPELINES) {
    const skillsForStage = stageSkills.get(sp.stage) ?? [];
    for (const role of sp.roles) {
      const agId = safeId("AG", role);
      if (!seenNodes.has(agId)) continue;
      for (const sk of skillsForStage) {
        addEdge({ from: agId, to: safeId("SK", sk.name), label: sp.stage, style: sk.executed ? "solid" : "dashed" });
      }
      if (sp.gateAfter && seenNodes.has(safeId("GT", sp.gateAfter))) {
        addEdge({ from: agId, to: safeId("GT", sp.gateAfter), label: "gate", style: "solid" });
      }
    }
  }

  // Gate 4 -> Wave 1 tasks; leaf tasks -> Stage 5 reviewers; Implementer -> tasks
  const leafTaskIds = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    for (const dep of t.blocked_by ?? []) leafTaskIds.delete(dep);
  }
  const wave1Tasks = tasks.filter((t) => (t.blocked_by ?? []).length === 0);
  for (const t of wave1Tasks) {
    if (seenNodes.has(safeId("GT", "gate_4_plan"))) {
      addEdge({ from: safeId("GT", "gate_4_plan"), to: safeId("TK", t.id), label: "unlocks", style: "solid" });
    }
    if (seenNodes.has(safeId("AG", "implementer"))) {
      addEdge({ from: safeId("AG", "implementer"), to: safeId("TK", t.id), label: "executes", style: "dashed" });
    }
  }
  for (const leafId of leafTaskIds) {
    if (seenNodes.has(safeId("AG", "reviewer_standards"))) {
      addEdge({ from: safeId("TK", leafId), to: safeId("AG", "reviewer_standards"), label: "axis-A", style: "solid" });
    }
    if (seenNodes.has(safeId("AG", "reviewer_spec"))) {
      addEdge({ from: safeId("TK", leafId), to: safeId("AG", "reviewer_spec"), label: "axis-B", style: "solid" });
    }
  }

  // --- Render Mermaid Flowchart ---
  const mLines: string[] = [
    "flowchart LR",
    "  classDef executed fill:#14532d,stroke:#22c55e,color:#f0fdf4,stroke-width:2px;",
    "  classDef bound fill:#1e293b,stroke:#64748b,color:#cbd5e1,stroke-dasharray: 4 3;",
    "  classDef pending fill:#451a03,stroke:#f59e0b,color:#fef3c7,stroke-width:1.5px;",
    "  classDef skipped fill:#0f172a,stroke:#475569,color:#94a3b8;",
    "",
  ];

  const renderSubgraph = (id: string, title: string, kind: DagNode["kind"]) => {
    const group = nodes.filter((n) => n.kind === kind);
    if (group.length === 0) return;
    mLines.push(`  subgraph ${id}["${escMermaid(title)}"]`);
    for (const n of group) {
      const shape =
        kind === "gate"
          ? `{"${escMermaid(n.label)}"}`
          : kind === "skill"
            ? `(["${escMermaid(n.label)}"])`
            : `["${escMermaid(n.label)}"]`;
      const cls =
        n.status === "executed" || n.status === "done" || n.status === "approved"
          ? "executed"
          : n.status === "pending"
            ? "pending"
            : n.status === "skipped"
              ? "skipped"
              : "bound";
      mLines.push(`    ${n.id}${shape}:::${cls}`);
    }
    mLines.push("  end", "");
  };

  renderSubgraph("SG_AGENTS", "Agents & Roles (Resolved Models)", "agent");
  renderSubgraph("SG_SKILLS", "Skills (Core, Domain Packs & Upstream)", "skill");
  renderSubgraph("SG_TASKS", "Vertical-Slice Task DAG", "task");
  renderSubgraph("SG_GATES", "Governance Gates", "gate");

  for (const e of edges) {
    const arrow = e.style === "dashed" ? "-.->" : "-->";
    const lbl = e.label ? `|${escMermaid(e.label)}|` : "";
    mLines.push(`  ${e.from} ${arrow}${lbl} ${e.to}`);
  }
  const mermaid = mLines.join("\n");

  const agentNodes = nodes.filter((n) => n.kind === "agent");
  const skillNodes = nodes.filter((n) => n.kind === "skill");
  const taskNodes = nodes.filter((n) => n.kind === "task");
  const gateNodes = nodes.filter((n) => n.kind === "gate");

  const summary = {
    agentsExecuted: agentNodes.filter((n) => n.status === "executed").length,
    agentsConfigured: agentNodes.length,
    tasksTotal: taskNodes.length,
    tasksDone: taskNodes.filter((n) => n.status === "done").length,
    waves: dag.waves.length,
    skillsExecuted: skillNodes.filter((n) => n.status === "executed").length,
    skillsBound: skillNodes.length,
  };

  // --- Render Markdown ---
  const markdown = [
    `# SDD Execution DAG: ${project.context.initiative.title}`,
    "",
    `> Generated: \`${generatedAt}\` | Initiative: \`${project.context.initiative.id}\` (\`${project.contextPath}\`)`,
    `> Agents executed: **${summary.agentsExecuted}/${summary.agentsConfigured}** | Tasks done: **${summary.tasksDone}/${summary.tasksTotal}** (${summary.waves} waves) | Skills executed/bound: **${summary.skillsExecuted}/${summary.skillsBound}**`,
    "",
    "## 1. Visual Execution DAG (Mermaid)",
    "",
    "```mermaid",
    mermaid,
    "```",
    "",
    "## 2. Agents & Resolved Models",
    "",
    "| Role | Model | Effort | Status |",
    "|---|---|---|---|",
    ...agentNodes.map(
      (n) => `| \`${n.meta?.role}\` | \`${n.meta?.model}\` | \`${n.meta?.effort}\` | **${n.status}** |`,
    ),
    "",
    "## 3. Vertical-Slice Task DAG",
    "",
    "| Wave | Task | Seam | Blocked By | Spec Refs | Status |",
    "|---|---|---|---|---|---|",
    ...tasks.map(
      (t) =>
        `| Wave ${taskWaveMap.get(t.id) ?? 1} | \`${t.id}\` — ${t.title} | \`${t.seam ?? "—"}\` | ${(t.blocked_by ?? []).map((b) => `\`${b}\``).join(", ") || "—"} | ${(t.spec_refs ?? []).join(", ")} | **${t.status}** |`,
    ),
    "",
    "## 4. Skills Used & Bound (Core, Domain Packs & Pinned Upstream)",
    "",
    "| Stage | Skill | Source | Status |",
    "|---|---|---|---|",
    ...skillNodes.map(
      (n) => `| \`${n.meta?.stage}\` | \`${n.meta?.skill}\` | \`${n.meta?.source}\` | **${n.status}** |`,
    ),
    "",
    "## 5. Governance Gates",
    "",
    "| Gate | Mode | Status | Escalation |",
    "|---|---|---|---|",
    ...gateNodes.map(
      (n) => `| \`${n.meta?.gateId}\` | \`${n.meta?.mode}\` | **${n.meta?.rawStatus}** | ${n.meta?.escalatedBy || "—"} |`,
    ),
    "",
  ].join("\n");

  // --- Render Self-Contained Offline HTML ---
  const badge = (text: string, status: string) => {
    const cls =
      status === "executed" || status === "done" || status === "approved"
        ? "ok"
        : status === "pending"
          ? "warn"
          : "muted";
    return `<span class="badge badge-${cls}">${escHtml(text)}</span>`;
  };

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SDD Execution DAG — ${escHtml(project.context.initiative.title)}</title>
  <style>
    :root { --bg:#0f172a; --surface:#1e293b; --surface2:#0b1220; --border:#334155; --text:#f1f5f9; --muted:#94a3b8; --accent:#38bdf8; }
    * { box-sizing:border-box; }
    body { margin:0; padding:28px 20px 56px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }
    .container { max-width:1160px; margin:0 auto; }
    header, section { background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:20px 24px; margin-bottom:18px; }
    h1 { margin:4px 0 8px; font-size:24px; }
    h2 { margin:0 0 12px; font-size:16px; color:var(--accent); }
    .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:12px; margin-bottom:18px; }
    .kpi { background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:14px 16px; }
    .kpi-label { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.05em; }
    .kpi-val { font-size:22px; font-weight:700; margin-top:4px; }
    .waves { display:flex; gap:14px; overflow-x:auto; padding-bottom:6px; }
    .wave { min-width:240px; flex:1; background:var(--surface2); border:1px solid var(--border); border-radius:10px; padding:12px; }
    .wave-title { font-size:12px; font-weight:700; color:var(--accent); margin-bottom:10px; text-transform:uppercase; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:8px; padding:10px 12px; margin-bottom:8px; font-size:13px; }
    .card:last-child { margin-bottom:0; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); }
    th { font-size:11px; color:var(--muted); text-transform:uppercase; }
    code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; background:var(--surface2); padding:2px 6px; border-radius:4px; color:#e2e8f0; }
    pre { background:var(--surface2); border:1px solid var(--border); border-radius:8px; padding:14px; overflow:auto; font-size:12px; line-height:1.45; }
    .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:700; text-transform:uppercase; }
    .badge-ok { background:rgba(34,197,94,.16); color:#4ade80; border:1px solid rgba(34,197,94,.4); }
    .badge-warn { background:rgba(245,158,11,.16); color:#fbbf24; border:1px solid rgba(245,158,11,.4); }
    .badge-muted { background:rgba(148,163,184,.14); color:#cbd5e1; border:1px solid rgba(148,163,184,.35); }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div style="font-size:11px;color:var(--accent);font-weight:700;text-transform:uppercase;letter-spacing:.08em;">Opt-In Execution DAG (--dag)</div>
      <h1>${escHtml(project.context.initiative.title)}</h1>
      <div style="font-size:13px;color:var(--muted);">Initiative: <code>${escHtml(project.context.initiative.id)}</code> &middot; Context: <code>${escHtml(project.contextPath)}</code> &middot; Generated: <code>${escHtml(generatedAt)}</code></div>
    </header>

    <div class="kpis">
      <div class="kpi"><div class="kpi-label">Agents Executed</div><div class="kpi-val">${summary.agentsExecuted}/${summary.agentsConfigured}</div></div>
      <div class="kpi"><div class="kpi-label">Tasks Done</div><div class="kpi-val">${summary.tasksDone}/${summary.tasksTotal} (${summary.waves} waves)</div></div>
      <div class="kpi"><div class="kpi-label">Skills Executed / Bound</div><div class="kpi-val">${summary.skillsExecuted}/${summary.skillsBound}</div></div>
      <div class="kpi"><div class="kpi-label">Graph Topology</div><div class="kpi-val">${nodes.length} nodes &middot; ${edges.length} edges</div></div>
    </div>

    <section>
      <h2>1. Task Execution Waves (DAG Frontier)</h2>
      <div class="waves">
        ${dag.waves
          .map(
            (wave, idx) => `<div class="wave">
          <div class="wave-title">Wave ${idx + 1} (${wave.length} parallel)</div>
          ${wave
            .map(
              (t) => `<div class="card">
            <div style="display:flex;justify-content:space-between;gap:8px;"><strong><code>${escHtml(t.id)}</code></strong> ${badge(t.status, t.status)}</div>
            <div style="margin-top:4px;">${escHtml(t.title)}</div>
            <div style="margin-top:4px;font-size:12px;color:var(--muted);">Seam: <code>${escHtml(t.seam ?? "—")}</code>${(t.blocked_by ?? []).length ? ` &middot; After: ${(t.blocked_by ?? []).map((b) => `<code>${escHtml(b)}</code>`).join(", ")}` : ""}</div>
          </div>`,
            )
            .join("")}
        </div>`,
          )
          .join("")}
      </div>
    </section>

    <section>
      <h2>2. Agents &amp; Resolved Models</h2>
      <table>
        <thead><tr><th>Role</th><th>Resolved Model</th><th>Effort</th><th>Status</th></tr></thead>
        <tbody>
          ${agentNodes
            .map(
              (n) => `<tr><td><code>${escHtml(n.meta?.role)}</code></td><td><code>${escHtml(n.meta?.model)}</code></td><td><code>${escHtml(n.meta?.effort)}</code></td><td>${badge(n.status, n.status)}</td></tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </section>

    <section>
      <h2>3. Skills Executed &amp; Bound (Core, Domain Packs &amp; Upstream)</h2>
      <table>
        <thead><tr><th>Stage</th><th>Skill</th><th>Source</th><th>Status</th></tr></thead>
        <tbody>
          ${skillNodes
            .map(
              (n) => `<tr><td><code>${escHtml(n.meta?.stage)}</code></td><td><code>${escHtml(n.meta?.skill)}</code></td><td><code>${escHtml(n.meta?.source)}</code></td><td>${badge(n.status, n.status)}</td></tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </section>

    <section>
      <h2>4. Mermaid Source (Copy into GitHub / Notion / Docs)</h2>
      <pre><code>${escHtml(mermaid)}</code></pre>
    </section>
  </div>
</body>
</html>
`;

  return {
    generatedAt,
    initiativeId: project.context.initiative.id,
    contextPath: project.contextPath,
    nodes,
    edges,
    summary,
    mermaid,
    markdown,
    html,
  };
}

/**
 * Writes the opt-in Execution DAG files (.md + .html) ONLY when explicitly requested via `--dag`.
 */
export function writeExecutionDag(
  project: LoadedProject,
  customOutRelPath?: string,
): { mdPath: string; htmlPath: string; artifact: ExecutionDagArtifact } {
  const artifact = buildExecutionDag(project);
  const defaultBase = project.initiativeId
    ? `.sdd/audit/execution-dag-${project.initiativeId}`
    : ".sdd/audit/execution-dag";
  const baseRel = customOutRelPath ? customOutRelPath.replace(/\.(md|html)$/i, "") : defaultBase;

  const mdRel = `${baseRel}.md`;
  const htmlRel = `${baseRel}.html`;
  const mdFull = path.join(project.rootDir, mdRel);
  const htmlFull = path.join(project.rootDir, htmlRel);

  fs.mkdirSync(path.dirname(mdFull), { recursive: true });
  fs.writeFileSync(mdFull, artifact.markdown, "utf8");
  fs.writeFileSync(htmlFull, artifact.html, "utf8");

  return { mdPath: mdRel, htmlPath: htmlRel, artifact };
}
