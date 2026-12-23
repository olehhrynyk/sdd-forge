import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject } from "../src/compiler.ts";
import { getModelPricing } from "../src/cost-tracker.ts";
import { estimateRemainingCost } from "../src/spend/estimate.ts";
import { AntigravityCliDriver, createDriver } from "../src/factory/drivers/index.ts";
import { resolveRoleModel } from "../src/models.ts";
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

    expect(getModelPricing("gemini-4-neon").inputPer1M).toBe(3);

    const defaultRole = resolveRoleModel(project, "explainer", "antigravity-cli", { preset: "demo" });
    expect(defaultRole.model).toBe("gemini-helium");

    delete project.config.factory?.role_drivers;
    const est = estimateRemainingCost(project, "antigravity-cli", { preset: "demo" });
    expect(est.free).toBe(false);
    expect(est.likelyUsd).toBeGreaterThan(0);
    expect(est.steps.every((s) => s.model === "gemini-helium")).toBe(true);

    setEnv("SDD_ANTIGRAVITY_MODEL", "gemini-3.5-flash-lite");
    const flashRole = resolveRoleModel(project, "explainer", "antigravity-cli", { preset: "demo" });
    expect(flashRole).toMatchObject({ model: "gemini-3.5-flash-lite", chosen: true });
    const flashEst = estimateRemainingCost(project, "antigravity-cli", { preset: "demo" });
    expect(flashEst.steps.every((s) => s.model === "gemini-3.5-flash-lite")).toBe(true);
  });

  test("Antigravity (agy) runtime adapter compiles GEMINI.md, .agent/skills, plugin MCP config, and blocking PreToolUse hook for write_file", () => {
    const repo = createTempStarterRepo("sdd-agy-rt-");
    tempDirs.push(repo);

    // Enable builtin context graph so MCP config emission is verified
    const proj = loadProject(repo);
    proj.config.context_graph = { provider: "builtin", scope: "data-product", auto_refresh: true };
    fs.writeFileSync(path.join(repo, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    const res = compileProject({ rootDir: repo });
    expect(res.ok).toBe(true);
    expect(res.selectedRuntimes).toContain("antigravity");

    // Verify native Antigravity customization paths
    const geminiMd = fs.readFileSync(path.join(repo, "GEMINI.md"), "utf8");
    expect(geminiMd).toContain("Google Antigravity (agy) Runtime Adapter");
    expect(geminiMd).toContain(".agent/worker.md");
    expect(geminiMd).toContain("gemini-helium");

    const mcpCfgPath = path.join(repo, ".agent/plugins/sdd/mcp_config.json");
    expect(fs.existsSync(mcpCfgPath)).toBe(true);
    const mcpCfg = JSON.parse(fs.readFileSync(mcpCfgPath, "utf8"));
    expect(Object.keys(mcpCfg.mcpServers).length).toBeGreaterThan(0);

    // Execute generated Antigravity PreToolUse hook directly on write_file payloads
    const hookPath = path.join(repo, ".agent/hooks/sdd-pre-tool-use.sh");
    const blockedEnv = Bun.spawnSync(["bash", hookPath], {
      cwd: repo,
      stdin: Buffer.from(JSON.stringify({ tool_name: "write_file", tool_input: { Path: ".env", Content: "SECRET=1" } })),
    });
    expect(blockedEnv.exitCode).toBe(2);

    const allowedWrite = Bun.spawnSync(["bash", hookPath], {
      cwd: repo,
      stdin: Buffer.from(JSON.stringify({ tool_name: "write_file", tool_input: { Path: ".sdd/notes.md", Content: "ok" } })),
    });
    expect(allowedWrite.exitCode).toBe(0);
  });
});
