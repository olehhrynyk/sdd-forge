import fs from "node:fs";
import path from "node:path";
import { resolveSpecialistLenses } from "./specialist-lenses.ts";
import type { LoadedProject, SddTask } from "./types.ts";

export interface SpecSliceResult {
  taskId: string;
  matchedReqIds: string[];
  missingReqIds: string[];
  fullSpecChars: number;
  sliceChars: number;
  reductionPercent: number;
  markdown: string;
}

function extractMarkdownSection(md: string, heading: string): string {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^##\\s+${escaped}\\s*$`, "m");
  const match = re.exec(md);
  if (!match || match.index === undefined) return "";
  const after = md.slice(match.index + match[0].length);
  const nextH2 = after.search(/^##\s+/m);
  const body = (nextH2 === -1 ? after : after.slice(0, nextH2)).trim();
  return body;
}

/**
 * Extracts only the specification requirements, assumptions, seam contract, and
 * acceptance criteria needed by a single vertical-slice task.
 * Prevents "lost-in-the-middle" degradation and cuts worker input tokens on large specs.
 */
export function sliceSpecForTask(project: LoadedProject, task: SddTask): SpecSliceResult {
  const targetReqs = [...new Set(task.spec_refs ?? [])];
  const fullSpecChars = project.specMd.length + project.designMd.length;

  const matchedLines: string[] = [];
  const matchedSet = new Set<string>();

  const specLines = project.specMd.split(/\r?\n/);
  for (let i = 0; i < specLines.length; i++) {
    const line = specLines[i];
    const idsOnLine = [...line.matchAll(/\b(REQ-\d+)\b/g)].map((m) => m[1]);
    if (idsOnLine.some((id) => targetReqs.includes(id))) {
      for (const id of idsOnLine) {
        if (targetReqs.includes(id)) matchedSet.add(id);
      }
      matchedLines.push(line);
      // Include indented continuation lines directly beneath this requirement bullet
      let j = i + 1;
      while (j < specLines.length && /^\s{2,}\S/.test(specLines[j])) {
        const contIds = [...specLines[j].matchAll(/\b(REQ-\d+)\b/g)].map((m) => m[1]);
        for (const id of contIds) {
          if (targetReqs.includes(id)) matchedSet.add(id);
        }
        matchedLines.push(specLines[j]);
        j++;
      }
      i = j - 1;
    }
  }

  const matchedReqIds = targetReqs.filter((id) => matchedSet.has(id));
  const missingReqIds = targetReqs.filter((id) => !matchedSet.has(id));

  const assumptions = extractMarkdownSection(project.specMd, "Assumptions");
  const seamsSection =
    extractMarkdownSection(project.designMd, "Public Testing Seams") ||
    extractMarkdownSection(project.specMd, "Public Testing Seams");

  // Narrow seam section to lines mentioning this task's seam if multiple seams exist
  let seamExcerpt = seamsSection;
  if (seamsSection && task.seam) {
    const matchingSeamLines = seamsSection
      .split(/\r?\n/)
      .filter((l) => l.includes(task.seam!) || l.startsWith("|---") || l.startsWith("| Seam"));
    if (matchingSeamLines.some((l) => l.includes(task.seam!))) {
      seamExcerpt = matchingSeamLines.join("\n");
    }
  }

  const safetyRules = project.activePacks.flatMap((p) =>
    (p.stage_hooks?.implementation?.safety_rules ?? []).map((r) => `- [${p.id}] ${r}`),
  );

  const lines: string[] = [
    `# Task-Scoped Spec Slice: ${task.id} — ${task.title}`,
    "",
    `> Generated sparse context slice from \`${project.context.artifacts?.spec_path ?? ".sdd/specs"}\` for \`${task.id}\`.`,
    `> Full spec pointer (read only if cross-module context is required): \`${project.context.artifacts?.spec_path ?? "N/A"}\``,
    "",
    "## Task Scope & Output Paths",
    `- **Task ID**: \`${task.id}\` (\`${task.slice_type}\`)`,
    `- **Public Seam**: \`${task.seam ?? "unspecified"}\``,
    `- **Allowed Output Paths**: ${(task.output_paths ?? []).map((p) => `\`${p}\``).join(", ") || "not fixed in advance; touch as few files as possible"}`,
    `- **Mapped Spec Refs**: ${targetReqs.map((r) => `\`${r}\``).join(", ") || "none"}`,
    "",
    "## Acceptance Criteria",
    ...(task.acceptance_criteria ?? []).map((c) => `- ${c}`),
    "",
    "## Scoped Requirements (from spec.md)",
    ...(matchedLines.length > 0 ? matchedLines : ["_No matching REQ-* lines found in spec.md._"]),
    "",
  ];

  if (assumptions) {
    lines.push("## Global Assumptions", assumptions, "");
  }
  if (seamExcerpt) {
    lines.push("## Public Testing Seam", seamExcerpt, "");
  }
  if (safetyRules.length > 0) {
    lines.push("## Active Domain Pack Safety Rules", ...safetyRules, "");
  }
  const specialistLenses = resolveSpecialistLenses(task.output_paths ?? [], project);
  if (specialistLenses.specSliceSection) {
    lines.push(specialistLenses.specSliceSection, "");
  }

  const markdown = lines.join("\n");
  const sliceChars = markdown.length;
  const reductionPercent =
    fullSpecChars > 0 ? Math.max(0, Math.round(((fullSpecChars - sliceChars) / fullSpecChars) * 100)) : 0;

  return {
    taskId: task.id,
    matchedReqIds,
    missingReqIds,
    fullSpecChars,
    sliceChars,
    reductionPercent,
    markdown,
  };
}

/**
 * Persists a task-scoped spec slice under `.sdd/audit/slices/` and returns its relative path
 * so workers receive only the exact requirements and seam for their vertical slice.
 */
export function writeTaskSpecSlice(
  rootDir: string,
  runId: string,
  task: SddTask,
  project: LoadedProject,
): { relativePath: string; slice: SpecSliceResult } {
  const slice = sliceSpecForTask(project, task);
  const relativePath = `.sdd/audit/slices/${runId}-${task.id}.md`;
  const fullPath = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, slice.markdown, "utf8");
  return { relativePath, slice };
}
