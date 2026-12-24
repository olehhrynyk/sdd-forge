import { newContext } from "../loader.ts";
import type { ModelRunOptions, RoleFlag } from "../models.ts";
import { type CostEstimate, estimateRemainingCost } from "../spend/estimate.ts";
import type { FactoryDriverId, LoadedProject } from "../types.ts";
import type { ArchitectDrafts } from "./architect.ts";
import type { GoalGroupRecord, GoalGroupSpec, GoalObserverEventRecord, GoalSpec, GoalSteeringNoteRecord } from "./types.ts";

/** What a person has to see before they approve `gate_plan`: from then on these commands run on their machine, and this is what it may cost. */

export interface GroupCostEstimate extends Pick<CostEstimate, "free" | "likelyUsd" | "planForUsd" | "highUsd" | "guessedPrices"> {
  groupId: string;
  confidence: CostEstimate["basis"]["confidence"];
}

type EstimateGroupsOptions = Pick<ModelRunOptions, "preset" | "model" | "effort"> & { driverId?: FactoryDriverId; roleDrivers?: Record<string, FactoryDriverId> };

/** goal.yaml may name a tool, model and effort for a role; the command line wins. */
function withGoalRoles(spec: GoalSpec, options: EstimateGroupsOptions) {
  const roles = Object.entries(spec.role_models ?? {});
  const named = (field: "driver" | "model" | "effort") => Object.fromEntries(roles.flatMap(([role, own]) => (own[field]?.trim() ? [[role, own[field].trim()]] : [])));
  const flag = (field: "model" | "effort", given: RoleFlag | undefined): RoleFlag => ({ ...given, roles: { ...named(field), ...given?.roles } });
  return {
    preset: options.preset,
    model: flag("model", options.model),
    effort: flag("effort", options.effort),
    roleDrivers: { ...(named("driver") as Record<string, FactoryDriverId>), ...options.roleDrivers },
  };
}

/** The same estimate as `sdd estimate` gives for an initiative, for the one that each group will be. */
export function estimateGroups(project: LoadedProject, spec: GoalSpec, groups: GoalGroupSpec[], options: EstimateGroupsOptions = {}): GroupCostEstimate[] {
  const mainDriver = options.driverId ?? project.config.factory?.driver ?? "mock";
  return groups.map((group) => {
    const small = group.engine === "direct-fix";
    const context = newContext(project.config, { id: `goal-${spec.id}-${group.id}`, title: group.title, ...(small ? { changeTier: "fix" as const } : {}), artifacts: {} });
    if (small) {
      context.stage = { ...context.stage, current: "implementation", status: "in_progress" };
      context.checks = {};
      context.tasks = [{ id: "T-01", title: group.title, slice_type: "vertical_slice", seam: "", status: "ready", blocked_by: [], output_paths: group.output_paths ?? [], acceptance_criteria: [], spec_refs: [] }];
    }
    const estimate = estimateRemainingCost({ ...project, context }, mainDriver, {
      ...withGoalRoles(spec, options),
      // The code review before each merge has about the size of a review after each wave
      ...(small ? { reviewEveryPhase: true } : {}),
    });
    const { free, likelyUsd, planForUsd, highUsd, guessedPrices } = estimate;
    return { groupId: group.id, free, likelyUsd, planForUsd, highUsd, guessedPrices, confidence: estimate.basis.confidence };
  });
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
/** A model wrote these texts. Control characters could hide a part of a command on a terminal. */
const visible = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The same for prose, where a line break is nothing suspicious. It must not start a line that looks like one of ours. */
const oneLine = (text: string): string => visible(text.replace(/\s*\n\s*/g, " "));

export function formatDraftedPlan(goalId: string, drafts: Pick<ArchitectDrafts, "executionPlan" | "verificationPlan" | "checkers" | "paths">, estimates: GroupCostEstimate[]): string {
  const { executionPlan, verificationPlan, checkers, paths } = drafts;
  const proposals = executionPlan.oss_proposals ?? [];
  const { intent_restatement: intent, assumptions_and_unknowns: assumptions = [] } = executionPlan;
  const total = estimates.reduce((sum, e) => sum + e.planForUsd, 0);
  return [
    `Drafted plan for '${goalId}' (${executionPlan.groups.length} group(s), delivery=${executionPlan.delivery_mode}): ${paths.draftsDir}`,
    ...(intent ? ["", "Intent restatement:", `  ${oneLine(intent)}`] : []),
    ...(assumptions.length > 0 ? ["", "Assumptions & unknowns:", ...assumptions.map((a) => `  - ${oneLine(a)}`)] : []),
    "",
    "Groups:",
    ...executionPlan.groups.flatMap((g) => {
      const e = estimates.find((x) => x.groupId === g.id);
      const cost = !e ? "unknown" : e.free ? "$0.00 (no paid agent)" : `likely ${usd(e.likelyUsd)}, plan for ${usd(e.planForUsd)}${e.confidence === "low" ? " (low confidence)" : ""}`;
      return [
        `  group ${g.id} [${g.engine}]: ${visible(g.title)}`,
        `    estimated cost: ${cost}`,
        `    outcomes: ${g.outcome_ids.map(visible).join(", ") || "none"}`,
        `    may change: ${g.output_paths?.map(visible).join(", ") ?? "not restricted by the plan"}`,
        ...(g.depends_on?.length ? [`    after: ${g.depends_on.map((d) => `${d.from} (${d.reason}: ${visible(d.ref)})`).join(", ")}`] : []),
      ];
    }),
    ...(executionPlan.whole_goal_outcome_ids?.length ? [`  whole goal: ${executionPlan.whole_goal_outcome_ids.map(visible).join(", ")} (verified after all groups are in)`] : []),
    ...(executionPlan.groups.length > 1 ? [`  all groups: plan for ${usd(total)}`] : []),
    "",
    "Checks. Approving the plan runs these commands on this machine:",
    ...verificationPlan.bindings.flatMap((b) => [
      `  ${visible(b.outcome_id)} [${b.verification_kind}]: ${b.argv ? visible(JSON.stringify(b.argv)) : "a person decides"}`,
      ...(b.env_values && Object.keys(b.env_values).length > 0 ? [`    environment: ${visible(JSON.stringify(b.env_values))}`] : []),
      ...(b.service_harness ? [`    next to this service: ${visible(JSON.stringify(b.service_harness))}`] : []),
      ...(b.pinned_checkers?.length ? [`    pinned: ${b.pinned_checkers.map((p) => `${visible(p.path)}${checkers.some((c) => c.path === p.path) ? " (new)" : ""}`).join(", ")}`] : []),
    ]),
    "",
    proposals.length > 0 ? "Proposed dependencies. They need an approval of their own (gate_oss_adoption):" : "Proposed dependencies: none",
    ...proposals.map((p) => `  ${visible(`${p.package}@${p.version}`)} [${p.ecosystem}, ${visible(p.license)}]: ${visible(p.rationale)}`),
  ].join("\n");
}

/** For `sdd goal status` of a goal with a pull request for each group: how far the group is, and where. */
export function describeGroupDelivery(g: GoalGroupRecord): string[] {
  const at = (sha: string | null | undefined) => (sha ? sha.slice(0, 8) : "-");
  const facts = [
    ...(g.candidateSha ? [`candidate ${at(g.candidateSha)}, ${g.deliveryPhase === "verifying" ? "not verified yet, on base" : "verified on base"} ${at(g.verifiedBaseSha)}`] : []),
    ...(g.deliveryBranchName ? [`branch ${g.deliveryBranchName}`] : []),
    ...(g.prId ? [`PR #${g.prId} to '${g.prBaseBranch}' ${g.prUrl ?? ""}`.trim()] : []),
    ...(g.stackParentGroupId ? [`stacked on group ${g.stackParentGroupId}`] : []),
    ...(g.mergedSha ? [`merged as ${at(g.mergedSha)}`] : []),
  ];
  return [
    `  group ${g.groupId} [${g.engine}]: ${g.status}, delivery=${g.deliveryPhase ?? "none"}`,
    ...facts.map((fact) => `    ${fact}`),
    ...(g.deliveryProblemCode ? [`    problem ${g.deliveryProblemCode}: ${g.deliveryProblemDetail ?? ""}`] : []),
  ];
}

/** For `sdd goal status`: what a person said while the goal ran, and what the observer decided. */
export function describeOversight({ steeringNotes, observerEvents }: { steeringNotes: GoalSteeringNoteRecord[]; observerEvents: GoalObserverEventRecord[] }): string[] {
  return [
    ...steeringNotes.map((n) => `  note #${n.id} for ${n.groupId ? `group ${n.groupId}` : "the whole goal"} by ${oneLine(n.actor)}, ${n.consumedAt ? `given to ${n.consumedByGroup}` : "not given to an agent yet"}: ${oneLine(n.note)}`),
    ...observerEvents.map((e) => `  observer on group ${e.groupId}: ${e.action} — ${oneLine(e.reason)}${e.hint ? ` Hint: ${oneLine(e.hint)}` : ""}${e.suggestedPlanAdjustment ? ` Suggested change of the plan (not made): ${oneLine(e.suggestedPlanAdjustment)}` : ""}`),
  ];
}
