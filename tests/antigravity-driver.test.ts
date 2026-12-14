import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateRemainingRunCost, getModelPricing } from "../src/cost-tracker.ts";
import { AntigravityCliDriver, createDriver } from "../src/factory/drivers/index.ts";
import { resolveRoleModel } from "../src/factory/orchestrator.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(k: string, v: string | undefined) {
  if (!(k in savedEnv)) savedEnv[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Google Antigravity CLI Driver (antigravity-cli / agy -p)", () => {
  test("createDriver('antigravity-cli') handles edit, readonly, verify modes and structured verdicts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-agy-cli-"));
    tempDirs.push(tmp);

    const mockBin = path.join(tmp, "mock-agy.sh");
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env bash
if [ "$SDD_ACCESS_MODE" = "readonly" ]; then
  if echo "$*" | grep -q -- "--dangerously-skip-permissions"; then
    echo "ERROR: readonly must not pass --dangerously-skip-permissions" >&2
    exit 1
  fi
  if ! echo "$*" | grep -q -- "--sandbox"; then
    echo "ERROR: readonly must pass --sandbox" >&2
    exit 1
  fi
  cat <<'EOF'
Audit complete via Antigravity CLI.
\`\`\`json
{"verdict":"FAIL","summary":"Raw email column leaked in mart","issues":[{"id":"AGY-1","axis":"standards","severity":"blocking","description":"customer_email present in mart_customer_orders_daily","evidence":"src/mart.ts:24"}]}
\`\`\`
EOF
elif [ "$SDD_ACCESS_MODE" = "verify" ]; then
  if ! echo "$*" | grep -q -- "--sandbox"; then
    echo "ERROR: verify must pass --sandbox" >&2
    exit 1
  fi
  if ! echo "$*" | grep -q -- "--dangerously-skip-permissions"; then
    echo "ERROR: verify must pass --dangerously-skip-permissions" >&2
    exit 1
  fi
  cat <<'EOF'
All 12 tests and reconciliation checks passed.
\`\`\`json
{"verdict":"PASS","summary":"Runtime verification clean","issues":[]}
\`\`\`
EOF
else
  if ! echo "$*" | grep -q -- "--dangerously-skip-permissions"; then
    echo "ERROR: edit must pass --dangerously-skip-permissions" >&2
    exit 1
  fi
  if ! echo "$*" | grep -q -- "--print-timeout 30s"; then
    echo "ERROR: missing expected --print-timeout 30s" >&2
    exit 1
  fi
  echo "Implemented vertical slice cleanly via agy -p."
fi
`,
      { mode: 0o755 },
    );

    setEnv("SDD_ANTIGRAVITY_BIN", mockBin);
    setEnv("SDD_ANTIGRAVITY_MODEL", "gemini-2.5-pro");

    const driver = createDriver("antigravity-cli");
    expect(driver).toBeInstanceOf(AntigravityCliDriver);

    // 1. Edit mode
    const editRes = await driver.dispatch({
      runId: "agy-run-1",
      role: "implementer",
      stage: "implementation",
      taskId: "T-01",
      model: "gemini-2.5-pro",
      effort: "medium",
      cwd: tmp,
      workerPreamblePath: ".claude/worker.md",
      pointers: [".sdd/context.yaml"],
      objective: "Implement T-01",
      timeoutMs: 30_000,
      accessMode: "edit",
    });
    expect(editRes.ok).toBe(true);
    expect(editRes.summary).toContain("Implemented vertical slice cleanly");
    expect(editRes.usage?.source).toBe("estimated");
    expect((editRes.usage?.totalTokens ?? 0)).toBeGreaterThan(0);
    expect(editRes.commandsRun?.[0]).toContain("--print-timeout 30s");
    expect(editRes.commandsRun?.[0]).toContain("--dangerously-skip-permissions");

    // 2. Readonly structured review: enforces --sandbox, omits --dangerously-skip-permissions, parses FAIL
    const revRes = await driver.dispatch({
      runId: "agy-run-1",
      role: "reviewer_standards",
      stage: "validation",
      model: "gemini-2.5-pro",
      effort: "high",
      cwd: tmp,
      workerPreamblePath: ".claude/worker.md",
      pointers: [".sdd/constitution.md"],
      objective: "Audit standards",
      timeoutMs: 30_000,
      accessMode: "readonly",
      expectStructuredVerdict: true,
    });
    expect(revRes.ok).toBe(false);
    expect(revRes.summary).toBe("Raw email column leaked in mart");
    expect(revRes.issues).toHaveLength(1);
    expect(revRes.issues?.[0].id).toBe("AGY-1");
    expect(revRes.issues?.[0].severity).toBe("blocking");
    expect(revRes.commandsRun?.[0]).toContain("--sandbox");
    expect(revRes.commandsRun?.[0]).not.toContain("--dangerously-skip-permissions");

    // 3. Verify mode: uses --sandbox + --dangerously-skip-permissions and parses PASS verdict
    const verRes = await driver.dispatch({
      runId: "agy-run-1",
      role: "verifier",
      stage: "runtime_verify",
      model: "gemini-2.5-pro",
      effort: "medium",
      cwd: tmp,
      workerPreamblePath: ".claude/worker.md",
      pointers: [".sdd/context.yaml"],
      objective: "Run verification suite",
      timeoutMs: 30_000,
      accessMode: "verify",
      expectStructuredVerdict: true,
    });
    expect(verRes.ok).toBe(true);
    expect(verRes.summary).toBe("Runtime verification clean");
    expect(verRes.issues).toBeUndefined();
    expect(verRes.commandsRun?.[0]).toContain("--sandbox");
    expect(verRes.commandsRun?.[0]).toContain("--dangerously-skip-permissions");
  });

  test("classifies quota / environment CLI failures as environment instead of code defect", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-agy-err-"));
    tempDirs.push(tmp);

    const mockBin = path.join(tmp, "mock-agy-err.sh");
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env bash
echo "ERROR: HTTP 429 rate limit exceeded for quota" >&2
exit 1
`,
      { mode: 0o755 },
    );
    setEnv("SDD_ANTIGRAVITY_BIN", mockBin);

    const driver = createDriver("antigravity-cli");
    const res = await driver.dispatch({
      runId: "agy-err-1",
      role: "explainer",
      stage: "discovery",
      model: "gemini-2.5-pro",
      effort: "medium",
      cwd: tmp,
      workerPreamblePath: ".claude/worker.md",
      pointers: [".sdd/context.yaml"],
      objective: "Run discovery",
      timeoutMs: 10_000,
      accessMode: "edit",
    });
    expect(res.ok).toBe(false);
    expect(res.failureKind).toBe("environment");
    expect(res.error).toContain("429");
  });

  test("cost estimator & role model resolver map antigravity-cli to Gemini pricing and respect SDD_ANTIGRAVITY_MODEL", () => {
    const repo = createTempStarterRepo("sdd-agy-cost-");
    tempDirs.push(repo);
    const project = loadProject(repo);

    expect(getModelPricing("antigravity-default").inputPer1M).toBe(1.25);

    const defaultRole = resolveRoleModel(project, "explainer", "antigravity-cli", "demo");
    expect(defaultRole.model).toBe("gemini-2.5-pro");

    const est = estimateRemainingRunCost(project, "antigravity-cli", "demo");
    expect(est.isPaidLlm).toBe(true);
    expect(est.estimatedCostUsd).toBeGreaterThan(0);
    expect(est.steps.every((s) => s.model.startsWith("gemini-2.5-"))).toBe(true);

    setEnv("SDD_ANTIGRAVITY_MODEL", "gemini-2.5-flash");
    const flashRole = resolveRoleModel(project, "explainer", "antigravity-cli", "demo");
    expect(flashRole.model).toBe("gemini-2.5-flash");
    const flashEst = estimateRemainingRunCost(project, "antigravity-cli", "demo");
    expect(flashEst.estimatedCostUsd).toBeLessThan(est.estimatedCostUsd);
  });
});
