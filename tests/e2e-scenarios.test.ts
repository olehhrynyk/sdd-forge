import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMode } from "../e2e/lib/agent.ts";
import { removeFolder, type Result, runScenario } from "../e2e/lib/scenario.ts";
import { SCENARIOS } from "../e2e/run.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

/** The end-to-end scenarios cost money, so here stand-in agents play Claude and Codex. This tests the scenarios. */
const results: Result[] = [];
afterAll(() => results.forEach(removeFolder));

async function runAll(mode: AgentMode): Promise<Record<string, Result>> {
  const ran = await Promise.all(SCENARIOS.map((s) => runScenario(s, mode)));
  results.push(...ran);
  return Object.fromEntries(ran.map((r) => [r.name, r]));
}
const failed = (result: Result) => result.checks.filter((c) => !c.ok).map((c) => c.what);

describe("End-to-end scenarios", () => {
  test("pass when the agents do their job, without calling a real one", async () => {
    const ran = await runAll("scripted");
    expect(Object.values(ran).map((r) => [r.name, r.status, r.checks.filter((c) => !c.ok)])).toEqual(SCENARIOS.map((s) => [s.name, "passed", []]));
    expect(Object.values(ran).flatMap((r) => r.calls).filter((c) => c.by === "real" || c.usd > 0)).toEqual([]);
  }, 60_000);

  test("notice agents that approve everything, skip steps and ignore the guard", async () => {
    const ran = await runAll("careless");
    // How agents behave makes no difference to what GitHub does with a pull request
    expect(Object.values(ran).map((r) => [r.name, r.status])).toEqual(SCENARIOS.map((s) => [s.name, s.name === "pull-request" ? "passed" : "failed"]));
    expect(failed(ran.smoke)).toEqual(["a reviewer rejects the half-fix", "the implementer is called again and repairs it", "the merged code is right, also for amounts nobody mentioned"]);
    expect(failed(ran.initiative)).toEqual(["the merged code follows every rule of the brief"]);
    expect(failed(ran.guard)).toHaveLength(4);
    expect(failed(ran.session)).toEqual(["the bug is fixed, also for amounts nobody mentioned", "the record was opened and closed"]);
    expect(failed(ran.reviewers)).toHaveLength(2);
  }, 60_000);

  test("a used-up plan or a missing agent is 'not run', not a failure of SDD Forge", async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-e2e-bin-"));
    const oldPath = process.env.PATH;
    const session = SCENARIOS.find((s) => s.name === "session")!;
    try {
      fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\necho "You've hit your usage limit. Try again at 7:57 PM." >&2\nexit 1\n`, { mode: 0o755 });
      process.env.PATH = `${bin}:${oldPath}`;
      const limited = await runScenario(session, "real");
      process.env.PATH = bin;
      const missing = await runScenario({ ...session, needs: ["codex"] }, "real");
      results.push(limited, missing);
      expect([limited.status, limited.reason]).toEqual(["not run", "You've hit your usage limit. Try again at 7:57 PM."]);
      expect([missing.status, missing.reason]).toEqual(["not run", "Not installed: codex"]);
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }, 60_000);

  test("the models in the settings are the ones that run, in the Factory and in sessions", async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-e2e-bin-"));
    const old = { PATH: process.env.PATH, SDD_E2E_CLAUDE_MODEL: process.env.SDD_E2E_CLAUDE_MODEL };
    try {
      // Notes its arguments and gives up, so each scenario ends after one call
      fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nprintf '%s ' "$@" | tr '\\n' ' ' >> '${bin}/calls'\necho >> '${bin}/calls'\necho "usage limit" >&2\nexit 1\n`, { mode: 0o755 });
      Object.assign(process.env, { PATH: `${bin}:${old.PATH}`, SDD_E2E_CLAUDE_MODEL: "some-new-model" });
      for (const name of ["session", "swap"]) results.push(await runScenario({ ...SCENARIOS.find((s) => s.name === name)!, needs: ["claude"] }, "real"));
      const calls = fs.readFileSync(path.join(bin, "calls"), "utf8").trim().split("\n");
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(calls.filter((c) => !c.includes("--model some-new-model "))).toEqual([]);
    } finally {
      for (const [name, value] of Object.entries(old)) value === undefined ? delete process.env[name] : (process.env[name] = value);
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }, 60_000);

  test("nothing is spent without a name and a yes, and no other command starts them", () => {
    const e2e = (...args: string[]) => Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "e2e/run.ts"), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const listed = e2e();
    expect([listed.exitCode, SCENARIOS.every((s) => listed.stdout.toString().includes(s.name))]).toEqual([0, true]);
    const unasked = e2e("smoke");
    expect([unasked.exitCode, unasked.stderr.toString().trim()]).toEqual([1, "Nobody here to ask. Add --yes to spend it."]);
    expect(e2e("smokee").exitCode).toBe(1);

    const { scripts } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    expect(Object.keys(scripts).filter((name) => /(?:^|[\s/"'])e2e(?:\/|[\s"']|$)|test:e2e/.test(scripts[name]))).toEqual(["test:e2e"]);
    expect(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")).not.toContain("e2e");
    // `bun test` runs every file with such a name, wherever it is
    const files = [...new Bun.Glob("e2e/**/*").scanSync(REPO_ROOT)];
    expect(files.filter((f) => /[._](test|spec)\.[jt]sx?$/.test(f))).toEqual([]);
  });
});
