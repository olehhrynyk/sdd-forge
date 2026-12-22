import { FACTORY_ROLES, findModelProblems, type ModelRunOptions, OWN_EFFORT, resolveRoleDriver, resolveRoleModel, TOOL_DEFAULT } from "./models.ts";
import type { FactoryDriverId, LoadedProject } from "./types.ts";

export interface RoleSetting {
  role: string;
  tool: FactoryDriverId;
  /** The exact name handed to the tool, or `tool-default`. */
  model: string;
  /** As written in the settings, when that differs: `latest:opus`. */
  asked?: string;
  effort: string;
  modelFrom: string;
  effortFrom: string;
}

export interface ModelReport {
  project: string;
  roles: RoleSetting[];
  problems: string[];
}

/** Who runs on what, and why. */
export function describeModels(project: LoadedProject, mainDriver: FactoryDriverId, run: ModelRunOptions & { roleDrivers?: Record<string, FactoryDriverId> } = {}): ModelReport {
  const roles = FACTORY_ROLES.map((role) => {
    const tool = resolveRoleDriver(project, role, mainDriver, run.roleDrivers);
    const { model, asked, effort, modelFrom, effortFrom } = resolveRoleModel(project, role, tool, run);
    return { role, tool, model, ...(asked !== model ? { asked } : {}), effort, modelFrom, effortFrom };
  });
  return { project: project.config.project.id, roles, problems: findModelProblems(project, mainDriver, run) };
}

export function formatModels({ project, roles, problems }: ModelReport): string {
  const noModel = roles.every((r) => r.tool === "mock" || r.tool === "in-session");
  const rows = roles.map((r) => [
    r.role,
    r.tool,
    r.model === TOOL_DEFAULT ? "(set in the tool)" : r.asked ? `${r.model} (${r.asked})` : r.model,
    r.tool === "openhands" ? "-" : r.effort === OWN_EFFORT ? "(tool)" : r.effort,
    r.modelFrom === r.effortFrom || r.modelFrom.startsWith(`${r.effortFrom} (`) ? r.modelFrom : `${r.modelFrom}; effort: ${r.effortFrom}`,
  ]);
  const table = [["Role", "Tool", "Model", "Effort", "Set by"], ...rows];
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
  return [
    `Models of ${project}`,
    "",
    ...table.map((row) => `  ${row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join("  ")}`),
    "",
    ...(noModel ? ["This project runs without a real agent (factory.driver). Pass --driver claude-cli to see the models it would use."] : []),
    ...(problems.length > 0 ? ["To fix:", ...problems.map((p) => `  - ${p}`)] : ["Change this in .sdd/config.yaml under model_policy, or for one run with --model and --effort."]),
  ].join("\n");
}
