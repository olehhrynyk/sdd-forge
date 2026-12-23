import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyProjectPricing } from "../src/cost-tracker.ts";
import { INCIDENTS_LEDGER_REL_PATH, recordIncident } from "../src/factory/incidents.ts";
import { describeSettings, renderProblemSummary, summarizeProblems } from "../src/factory/problem-summary.ts";
import type { Problem } from "../src/factory/problems.ts";
import { appendFactoryRunLog } from "../src/factory/reliability.ts";
import { recordTrustOutcome } from "../src/factory/trust-ledger.ts";
import { frameworkBuild, isOurBuild } from "../src/framework.ts";
import { isKnownModel } from "../src/latest-models.ts";
import { loadProject } from "../src/loader.ts";
import { MODEL_ENV } from "../src/models.ts";
import { DEFAULT_MAX_FIX_CYCLES } from "../src/factory/state-machine.ts";
import configSchema from "../schemas/config.schema.json";
import { onboardProject } from "../src/onboard.ts";
import { runCommand } from "../src/run-command.ts";
import { validateProjectSchemas } from "../src/typed-validator.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

const temp: string[] = [];
afterEach(() => {
  while (temp.length > 0) fs.rmSync(temp.pop()!, { recursive: true, force: true });
});
function starter(): string {
  temp.push(createTempStarterRepo("sdd-summary-"));
  return temp.at(-1)!;
}
function onboarded(packs: string[] = []): string {
  temp.push(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-summary-new-")));
  onboardProject(REPO_ROOT, { target: temp.at(-1)!, packs, runtimes: ["claude-code"], factory: { driver: "claude-cli" } });
  return temp.at(-1)!;
}

const DAY = 24 * 60 * 60_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const problem = (dir: string, days: number, runId: string, what: Problem) =>
  recordIncident(dir, { timestamp: ago(days), runId, initiativeId: "a", kind: "event", failureClass: "x", problem: what, sample: "secret text" });
const summary = (dir: string, days?: number) => summarizeProblems(dir, loadProject(dir), { days });

describe("What went wrong", () => {
  test("counts runs, not records, with the stages and the time before", () => {
    const dir = starter();
    for (const _ of [1, 2, 3]) problem(dir, 1, "r1", { code: "tests-failed", stage: "implementation" });
    problem(dir, 1, "r1", { code: "tests-failed", stage: "validation" });
    problem(dir, 5, "r2", { code: "tests-failed", stage: "implementation" });
    problem(dir, 2, "r2", { code: "sdd-crashed" });
    problem(dir, 35, "r0", { code: "tests-failed", stage: "planning" });
    problem(dir, 70, "older", { code: "tests-failed" });
    expect(summary(dir).problems).toEqual([
      { code: "tests-failed", count: 2, before: 1, stages: [{ stage: "implementation", count: 2 }, { stage: "validation", count: 1 }], last: expect.any(String) },
      { code: "sdd-crashed", count: 1, before: 0, stages: [], last: expect.any(String) },
    ]);
    expect(summary(dir, 40).problems[0]).toMatchObject({ count: 3, before: 1 });
    const text = renderProblemSummary(summary(dir));
    expect(text).toContain("  2  tests-failed  in implementation 2, validation 1  (1 in the 30 days before)\n       The project's own tests failed.");
    expect(text).not.toContain("secret text");
  });

  test("counts runs and merges, and a merge that was brought back as still there", () => {
    const dir = starter();
    const log = (runId: string, status: string) => appendFactoryRunLog(dir, { runId, initiativeId: "a", status, driver: "mock", steps: 1, fixCycles: 0, tokens: 0, costUsd: 0 });
    for (const [id, status] of [["1", "DONE"], ["2", "BLOCKED"], ["3", "NO_CHANGE"]]) log(id, status);
    const outcome = (pr: string, kind: "merged" | "reverted" | "restored", days = 1) => recordTrustOutcome(dir, { timestamp: ago(days), initiative_id: pr, pr_id: pr, commit_sha: `sha-${pr}`, outcome: kind });
    for (const pr of ["1", "1", "2", "3"]) outcome(pr, "merged");
    outcome("4", "merged", 40);
    outcome("2", "reverted");
    outcome("3", "reverted");
    outcome("3", "restored");
    outcome("4", "reverted");
    expect(summary(dir)).toMatchObject({ runs: 2, merges: 3, mergesUndone: 1 });
    expect(renderProblemSummary(summary(dir))).toContain("Last 30 days: 2 runs, 3 merges (2 still there, 1 undone)");
  });

  test("counts a run that only the incidents know, and a merge that was recorded in two ways", () => {
    const dir = starter();
    appendFactoryRunLog(dir, { runId: "factory-1", initiativeId: "a", status: "BLOCKED", driver: "mock", steps: 1, fixCycles: 0, tokens: 0, costUsd: 0 });
    problem(dir, 1, "factory-1", { code: "tests-failed" });
    problem(dir, 1, "factory-2", { code: "run-interrupted" }); // Ended before it could be logged
    problem(dir, 1, "command-3", { code: "sdd-crashed" }); // No run
    recordTrustOutcome(dir, { initiative_id: "a", pr_id: "PR-1", commit_sha: "abc1234", outcome: "merged" });
    recordTrustOutcome(dir, { initiative_id: "a", pr_id: "PR-1", outcome: "merged" });
    expect(summary(dir)).toMatchObject({ runs: 2, merges: 1, mergesUndone: 0 });
    // As `sdd factory outcome --pr PR-1 --status reverted` does it, without the initiative
    recordTrustOutcome(dir, { initiative_id: "default", pr_id: "PR-1", outcome: "reverted" });
    expect(summary(dir)).toMatchObject({ merges: 1, mergesUndone: 1 });
  });

  test("is quick with very large records", () => {
    const dir = starter();
    const line = (i: number) => JSON.stringify({ timestamp: ago(1), initiative_id: `i${i}`, pr_id: `PR-${i}`, commit_sha: `c${i}`, outcome: i % 10 === 0 ? "reverted" : "merged" });
    fs.mkdirSync(path.join(dir, ".sdd/audit"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".sdd/audit/trust-outcomes.jsonl"), `${Array.from({ length: 60_000 }, (_, i) => line(i)).join("\n")}\n`);
    const started = performance.now();
    expect(summary(dir).merges).toBe(54_000);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("tells which other versions recorded something", () => {
    const dir = starter();
    problem(dir, 1, "r1", { code: "busy" });
    const file = path.join(dir, INCIDENTS_LEDGER_REL_PATH);
    const line = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.appendFileSync(file, `${JSON.stringify({ ...line, version: "0.0.9 (1234567)" })}\n${JSON.stringify({ ...line, version: undefined })}\n${JSON.stringify({ ...line, version: "acme/orders" })}\n`);
    expect(summary(dir)).toMatchObject({ version: frameworkBuild(), otherVersions: [{ version: "0.0.9 (1234567)", records: 1 }, { version: "older", records: 2 }] });
  });

  test("is short and calm when nothing happened", () => {
    const text = renderProblemSummary(summary(starter()));
    expect(text).toContain("Last 30 days: 0 runs, 0 merges\n\nNothing went wrong that was recorded.");
  });
});

describe("Settings", () => {
  test("a new project shows only the ones that always matter", () => {
    for (const packs of [[], ["data-engineering", "open-data-product"]]) {
      const names = describeSettings(loadProject(onboarded(packs)).config).map((s) => s.name);
      expect(names).toEqual(["domain_packs", "governance.profile", "stack.runtimes", "factory.preset", "factory.autonomy_rung", "factory.review_every_phase", "factory.qa_mode", "factory.vcs.provider"]);
    }
  });

  test("shows what was changed, and nothing below what is switched off", () => {
    const { config } = loadProject(onboarded());
    expect(configSchema.properties.factory.properties.max_fix_cycles.default).toBe(DEFAULT_MAX_FIX_CYCLES);
    config.factory!.max_fix_cycles = 5;
    config.factory!.budgets = { max_cost_usd: 2.5 };
    config.factory!.vcs!.merge_strategy = "squash";
    config.factory!.self_improve = { enabled: false, max_proposals_per_run: 5 };
    config.domain_packs = [{ id: "backend-api", path: "x" }, { id: "acme-billing", path: "y" }, { id: "data-engineering", path: "z", enabled: false }];
    const settings = Object.fromEntries(describeSettings(config).map((s) => [s.name, s.value]));
    expect(settings).toMatchObject({ domain_packs: "backend-api, 1 of your own", "factory.max_fix_cycles": "5", "factory.budgets.max_cost_usd": "2.5", "factory.vcs.merge_strategy": "squash" });
    expect(Object.keys(settings).filter((name) => name.includes("self_improve"))).toEqual([]);
  });

  test("shows a check that was switched off, another tool for the last step, and another time limit than the preset has", () => {
    const { config } = loadProject(onboarded(["data-engineering"]));
    const shown = () => Object.fromEntries(describeSettings(config).map((s) => [s.name, s.value]));
    expect(shown()).not.toContainAnyKeys(["quality_checks.etl.enabled", "factory.verifier_fallback_driver", "factory.budgets.per_worker_timeout_ms", "factory.budgets.max_wall_minutes"]);
    config.quality_checks!.etl!.enabled = false;
    config.factory!.verifier_fallback_driver = "codex-cli";
    config.factory!.budgets = { per_worker_timeout_ms: 30_000 };
    expect(shown()).toMatchObject({ "quality_checks.etl.enabled": "no", "factory.verifier_fallback_driver": "codex-cli", "factory.budgets.per_worker_timeout_ms": "30000" });
    config.factory!.budgets = { per_worker_timeout_ms: 600_000, max_wall_minutes: 60 };
    expect(shown()).not.toContainAnyKeys(["factory.budgets.per_worker_timeout_ms", "factory.budgets.max_wall_minutes"]); // As the preset demo has them
    config.factory!.preset = "prod";
    expect(shown()).toMatchObject({ "factory.budgets.per_worker_timeout_ms": "600000", "factory.budgets.max_wall_minutes": "60" });
  });

  test("the schema knows the values it shows, and new projects still pass it", () => {
    const dir = onboarded(["data-engineering", "open-data-product"]);
    expect(validateProjectSchemas(dir).results.flatMap((r) => r.issues)).toEqual([]);
  });
});

test("which tool and model each role uses, but not a name somebody gave their own model", () => {
  // Not what this machine happens to have
  for (const name of Object.values(MODEL_ENV).flat()) delete process.env[name!];
  const dir = onboarded();
  const project = loadProject(dir);
  project.config.model_policy = { model: "opus", effort: "high", roles: { verifier: { model: "acme-internal-llm", effort: "acme" }, implementer: { driver: "codex-cli", model: "gpt-6.3-astra" } } };
  const { agents } = summarizeProblems(dir, project);
  expect(agents.map((a) => a.with)).toEqual(["claude-cli, opus, high effort", "codex-cli, gpt-6.3-astra, high effort", "claude-cli, a model of your own, an effort of your own"]);
  expect(agents[1].roles).toEqual(["implementer"]);

  // What really runs, with the environment of this machine
  try {
    project.config.model_policy.roles!.implementer.effort = "ultra";
    process.env.SDD_CODEX_MODEL = "gpt-6.2-sol";
    expect(summarizeProblems(dir, project).agents[1].with).toBe("codex-cli, gpt-6.2-sol, ultra effort");
    process.env.SDD_CODEX_MODEL = "gpt-acme";
    expect(summarizeProblems(dir, project).agents[1].with).toBe("codex-cli, a model of your own, ultra effort");
    process.env.SDD_CODEX_MODEL = "gpt-5.4-mini"; // Older, but in our price list
    expect(summarizeProblems(dir, project).agents[1].with).toBe("codex-cli, gpt-5.4-mini, ultra effort");
    // A project can add its own model to that list
    project.config.model_policy.pricing = { "acme-internal-llm": { input: 1, output: 1 } };
    applyProjectPricing(project);
    process.env.SDD_CODEX_MODEL = "acme-internal-llm";
    expect(summarizeProblems(dir, project).agents[1].with).toBe("codex-cli, a model of your own, ultra effort");
  } finally {
    delete process.env.SDD_CODEX_MODEL;
    project.config.model_policy.pricing = {};
    applyProjectPricing(project);
  }
  const only = (driver: string, model: string) => {
    project.config.model_policy = { model, effort: "low" };
    project.config.factory!.driver = driver as never;
    return summarizeProblems(dir, project).agents.map((a) => a.with);
  };
  expect(only("in-session", "opus")).toEqual(["in-session"]); // Runs no model
  expect(only("antigravity-cli", "gemini-4-neon-high")).toEqual(["antigravity-cli, gemini-4-neon-high"]);
  expect(only("openhands", "opus")).toEqual(["openhands, opus"]);

  for (const name of ["opus", "claude-opus-5-5", "latest:sol", "gpt-6.2-sol", "gemini-4-neon-high", "gemini-helium-high", "claude-opus-5-5-20261201", "tool-default"]) expect({ name, known: isKnownModel(name) }).toEqual({ name, known: true });
  for (const name of ["acme", "claude-acme", "gpt-acme-5", "anthropic/claude-opus-5-5", "my-claude-opus-5-5", "opus for Ann", "latest:acme", "", "gpt-6.3-astra-555-123-4567", "claude-opus-5-5-19800101", "claude-5551234567-opus", "gemini-4-neon-acme", "gpt-5551234567-sol", "gpt-6.3-carbon", "claude-sol-5"]) expect({ name, known: isKnownModel(name) }).toEqual({ name, known: false });
});

describe("Nothing about the project gets in", () => {
  const MARK = /MARKER|hunter2|ann@example\.org|\/Users\/ann|acme/i;

  test("whatever free text the schema has or will have", () => {
    // Every place in the schema that takes free text, filled with it
    const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/config.schema.json"), "utf8"));
    let places = 0;
    const fill = (node: any): unknown => {
      if (node.enum) return node.enum[0];
      if (node.oneOf) return fill(node.oneOf.at(-1));
      if (node.properties) return Object.fromEntries([...Object.entries<any>(node.properties).map(([k, v]) => [k, k === "enabled" ? true : fill(v)]), ["MARKER_unknown", "MARKER"]]);
      if (node.type === "array") return [fill(node.items ?? {})];
      if (node.additionalProperties) return { MARKER_key: fill(node.additionalProperties) };
      if (node.type === "integer" || node.type === "number") return 7;
      if (node.type === "boolean") return true;
      places++;
      return "MARKER /Users/ann hunter2 ann@example.org";
    };
    const config = fill(schema) as never;
    expect(places).toBeGreaterThan(25);
    const settings = describeSettings(config);
    expect(settings.length).toBeGreaterThan(40);
    expect(settings.filter((s) => MARK.test(`${s.name} ${s.value}`))).toEqual([]);
    expect(describeSettings({ factory: { max_fix_cycles: 5551234, budgets: { max_tokens: 5551234567, max_cost_usd: 1.5551234567 } } } as never)).toHaveLength(1);
    // A wrong value where a choice belongs is free text as well
    expect(describeSettings({ governance: { profile: "acme" }, factory: { max_fix_cycles: "acme", vcs: { provider: "acme" }, runner: ["local", "acme"] } } as never)).toEqual([{ name: "domain_packs", value: "none" }]);
  });

  test("from the records, the contracts and the names of everything", () => {
    const dir = onboarded(["data-engineering", "open-data-product"]);
    const replace = (file: string, pairs: [RegExp, string][]) => {
      const full = path.join(dir, file);
      fs.writeFileSync(full, pairs.reduce((text, [from, to]) => {
        expect({ file, from: String(from), found: from.test(text) }).toEqual({ file, from: String(from), found: true });
        return text.replace(new RegExp(from.source, `${from.flags.replace("g", "")}g`), to);
      }, fs.readFileSync(full, "utf8")));
    };
    replace(".sdd/config.yaml", [[/^( {2}name: ).*$/m, '$1"MARKER acme orders"'], [/branch_prefix: .*/, 'branch_prefix: "acme/"']]);
    const contract = fs.readdirSync(path.join(dir, "contracts"), { recursive: true }).map(String).find((f) => f.endsWith(".yaml"))!;
    const doc = Bun.YAML.parse(fs.readFileSync(path.join(dir, "contracts", contract), "utf8")) as any;
    doc.name = "MARKER";
    doc.apiVersion = "v3.1.0-acme";
    doc.schema = [{ name: "MARKER_orders", properties: [{ name: "ann@example.org", logicalType: "string", quality: [{ type: "acme", description: "MARKER" }, { type: "sql", query: "select hunter2" }] }] }];
    fs.writeFileSync(path.join(dir, "contracts", contract), Bun.YAML.stringify(doc));
    recordIncident(dir, { runId: "MARKER", initiativeId: "acme-7", kind: "event", failureClass: "MARKER", problem: { code: "busy", stage: "acme" as never }, sample: "/Users/ann/orders.sql hunter2" });
    // Every part of a record, as somebody could write it by hand
    recordIncident(dir, { timestamp: `${new Date().toUTCString()} (acme payroll)`, runId: "MARKER 2", initiativeId: "acme", kind: "event", failureClass: "x", problem: { code: "busy" } });
    recordTrustOutcome(dir, { initiative_id: "acme-7", pr_id: "MARKER", branch: "acme/7", commit_sha: "abc1234", outcome: "merged", actor: "ann@example.org", note: "MARKER" });
    appendFactoryRunLog(dir, { runId: "MARKER", initiativeId: "acme", status: "MARKER", driver: "acme", steps: 1, fixCycles: 0, tokens: 1, costUsd: 0, note: "MARKER" });

    const s = summary(dir);
    expect(s).toMatchObject({ runs: 1, merges: 1, problems: [{ code: "busy", count: 2, stages: [], last: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) }] });
    expect(s.contracts).toMatchObject({ contracts: [{ standard: "a standard or version we do not know", count: 1 }], tables: 1, columns: 1, rules: [{ type: "other", count: 1 }, { type: "sql", count: 1 }] });
    const text = renderProblemSummary(s);
    expect(text).toContain("1 table, 1 column, 2 quality rules (other 1, sql 1)");
    expect(text.split("\n").filter((l) => MARK.test(l))).toEqual([]);
    expect(MARK.test(JSON.stringify(s))).toBe(false);
  });
});

test("an ODPS version without quotes, and a version a company gave its own copy", () => {
  const dir = onboarded(["data-engineering", "open-data-product"]);
  fs.writeFileSync(path.join(dir, "odps.yaml"), 'schema: "https://opendataproducts.org/v4.0/schema/odps.yaml"\nversion: 4.0\nproduct:\n  details:\n    en:\n      name: Orders\n      productID: orders\n      visibility: private\n      status: draft\n      type: dataset\n');
  expect(summary(dir).contracts?.product).toBe("ODPI ODPS 4.0");

  const own = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-summary-own-"));
  temp.push(own);
  for (const part of ["src", "schemas", "skills", "adapters", "scripts", "package.json"]) fs.cpSync(path.join(REPO_ROOT, part), path.join(own, part), { recursive: true });
  fs.writeFileSync(path.join(own, "package.json"), fs.readFileSync(path.join(own, "package.json"), "utf8").replace(/"version": "[^"]+"/, '"version": "0.1.0-acme.1"'));
  const res = runCommand([process.execPath, path.join(own, "src/cli.ts"), "factory", "problems", "--root", starter()]);
  expect(res.stdout.toString()).toStartWith("SDD Forge of your own\n");
  expect(isOurBuild("0.1.0 (bc4419e)")).toBe(true);
  for (const other of ["212.555.0123", "2026.12.23", ["0.0.9"], "0.1.0-acme.1", "0.1.0 (acme)", "5551234567.0.0", "0.1.0 (bc4419e) acme"]) expect({ other, ours: isOurBuild(other) }).toEqual({ other, ours: false });
}, 30_000);

test("an error of the command names nothing either", () => {
  const run = (dir: string) => {
    const res = runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "factory", "problems", "--root", dir]);
    return { exitCode: res.exitCode, text: res.stdout.toString() + res.stderr.toString() };
  };
  const broken = onboarded();
  const config = path.join(broken, ".sdd/config.yaml");
  const text = fs.readFileSync(config, "utf8");
  for (const wrong of [text.replace(/domain_packs:[\s\S]*?\nstack:/, 'domain_packs:\n  - id: "acme"\n    path: "private/payroll.yaml"\nstack:'), `${text}\n  acme: [payroll`, "domain_packs: acme"]) {
    fs.writeFileSync(config, wrong);
    const { exitCode, text: said } = run(broken);
    expect(exitCode).toBe(1);
    expect(said).toContain("so there is no summary");
    expect(said).not.toMatch(/acme|payroll|sdd-summary/);
  }
  const nothing = fs.mkdtempSync(path.join(os.tmpdir(), "acme-payroll-"));
  temp.push(nothing);
  expect(run(nothing).text).not.toMatch(/acme|payroll/);
}, 30_000);

test("the command prints it, and says what is wrong with --days", () => {
  const dir = starter();
  problem(dir, 1, "r1", { code: "agent-timeout", stage: "specification" });
  const run = (...args: string[]) => {
    const res = runCommand([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "factory", "problems", "--root", dir, ...args]);
    return { exitCode: res.exitCode, text: res.stdout.toString() + res.stderr.toString() };
  };
  expect(run()).toMatchObject({ exitCode: 0, text: expect.stringContaining("1  agent-timeout  in specification 1") });
  expect(run("--days", "90").text).toContain("Last 90 days");
  for (const wrong of [["--days", "0"], ["--days", "x"], ["--days", "1.5"], ["--days"], ["--days="]]) expect(run(...wrong)).toMatchObject({ exitCode: 1, text: expect.stringContaining("--days needs a whole number") });
}, 30_000);
