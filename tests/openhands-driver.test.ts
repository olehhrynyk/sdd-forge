import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getModelPricing } from "../src/cost-tracker.ts";
import { estimateRemainingCost } from "../src/spend/estimate.ts";
import { createDriver, OpenHandsDriver } from "../src/factory/drivers/index.ts";
import { loadProject } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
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

describe("OpenHands Sandboxed Driver & Kestra+OpenHands Infra", () => {
  test("createDriver('openhands') returns OpenHandsDriver and handles headless CLI mode + readonly & structured verdicts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-oh-cli-"));
    tempDirs.push(tmp);

    // Create a mock openhands executable script that echoes args/env & structured JSON output
    const mockBin = path.join(tmp, "mock-openhands.sh");
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env bash
if [ "$SDD_ACCESS_MODE" = "readonly" ]; then
  if echo "$*" | grep -q -- "--always-approve"; then
    echo "ERROR: readonly must not pass --always-approve" >&2
    exit 1
  fi
  cat <<'EOF'
{"result":"Audit complete.\\n\`\`\`json\\n{\\"verdict\\":\\"FAIL\\",\\"summary\\":\\"Missing PK\\",\\"issues\\":[{\\"id\\":\\"OH-1\\",\\"axis\\":\\"standards\\",\\"severity\\":\\"blocking\\",\\"description\\":\\"Missing PRIMARY KEY\\",\\"evidence\\":\\"src/mart.ts:10\\"}]}\\n\`\`\`","metrics":{"accumulated_cost":0.0123,"accumulated_token_usage":{"prompt_tokens":1200,"completion_tokens":350,"cache_read_tokens":200}}}
EOF
else
  cat <<'EOF'
{"result":"Implemented cleanly via OpenHands using model $LLM_MODEL","metrics":{"accumulated_cost":0.025,"accumulated_token_usage":{"prompt_tokens":2400,"completion_tokens":800,"cache_read_tokens":0}}}
EOF
fi
`,
      { mode: 0o755 },
    );

    setEnv("SDD_OPENHANDS_SERVER_URL", undefined);
    setEnv("SDD_OPENHANDS_BIN", mockBin);
    setEnv("SDD_OPENHANDS_MODEL", "gemini/gemini-2.5-pro");

    const driver = createDriver("openhands");
    expect(driver).toBeInstanceOf(OpenHandsDriver);

    // 1. Edit mode succeeds and parses OpenHands metrics
    const editRes = await driver.dispatch({
      runId: "oh-run-1",
      role: "implementer",
      stage: "implementation",
      taskId: "T-01",
      model: "sonnet",
      effort: "medium",
      cwd: tmp,
      workerPreamblePath: ".claude/worker.md",
      pointers: [".sdd/context.yaml"],
      objective: "Implement T-01",
      timeoutMs: 15_000,
      accessMode: "edit",
    });
    expect(editRes.ok).toBe(true);
    expect(editRes.usage?.inputTokens).toBe(2400);
    expect(editRes.usage?.outputTokens).toBe(800);
    expect(editRes.usage?.costUsd).toBe(0.025);
    expect(editRes.commandsRun?.[0]).toContain("--always-approve");
    expect(editRes.commandsRun?.[0]).toContain("LLM_MODEL=gemini/gemini-2.5-pro");

    // 2. Readonly structured review omits --always-approve and parses FAIL blocking verdict
    const revRes = await driver.dispatch({
      runId: "oh-run-1",
      role: "reviewer_standards",
      stage: "validation",
      model: "sonnet",
      effort: "high",
      cwd: tmp,
      workerPreamblePath: ".claude/worker.md",
      pointers: [".sdd/constitution.md"],
      objective: "Audit standards",
      timeoutMs: 15_000,
      accessMode: "readonly",
      expectStructuredVerdict: true,
    });
    expect(revRes.ok).toBe(false);
    expect(revRes.summary).toBe("Missing PK");
    expect(revRes.issues).toHaveLength(1);
    expect(revRes.issues?.[0].id).toBe("OH-1");
    expect(revRes.issues?.[0].severity).toBe("blocking");
    expect(revRes.usage?.cacheReadTokens).toBe(200);
    expect(revRes.commandsRun?.[0]).not.toContain("--always-approve");
  });

  test("OpenHandsDriver HTTP Agent Server mode posts conversation, polls async status, and validates Bearer auth", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-oh-http-"));
    tempDirs.push(tmp);

    let seenAuth = "";
    let seenModel = "";
    let seenMode = "";
    let pollCount = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        seenAuth = req.headers.get("authorization") ?? "";
        if (req.method === "POST" && url.pathname === "/api/conversations") {
          const body = (await req.json()) as Record<string, unknown>;
          seenModel = String(body.model ?? "");
          seenMode = String(body.access_mode ?? "");
          return Response.json({ conversation_id: "conv-42", status: "running" });
        }
        if (req.method === "GET" && url.pathname === "/api/conversations/conv-42") {
          pollCount++;
          if (pollCount === 1) {
            return Response.json({ conversation_id: "conv-42", status: "running" });
          }
          return Response.json({
            conversation_id: "conv-42",
            status: "completed",
            result: 'All clean.\n```json\n{"verdict":"PASS","summary":"HTTP review passed","issues":[]}\n```',
            metrics: {
              accumulated_cost: 0.008,
              accumulated_token_usage: { prompt_tokens: 900, completion_tokens: 210, cache_read_tokens: 100 },
            },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      setEnv("SDD_OPENHANDS_SERVER_URL", `http://127.0.0.1:${server.port}`);
      setEnv("SDD_OPENHANDS_API_KEY", "test-oh-token");
      setEnv("SDD_OPENHANDS_MODEL", "anthropic/claude-sonnet-4-6");
      setEnv("SDD_OPENHANDS_POLL_MS", "50");

      const driver = createDriver("openhands");
      const res = await driver.dispatch({
        runId: "oh-http-1",
        role: "stage_reviewer",
        stage: "phase_review:discovery",
        model: "sonnet",
        effort: "medium",
        cwd: tmp,
        workerPreamblePath: ".claude/worker.md",
        pointers: [".sdd/context.yaml"],
        objective: "Review discovery",
        timeoutMs: 10_000,
        accessMode: "readonly",
        expectStructuredVerdict: true,
      });

      expect(res.ok).toBe(true);
      expect(res.summary).toBe("HTTP review passed");
      expect(seenAuth).toBe("Bearer test-oh-token");
      expect(seenModel).toBe("anthropic/claude-sonnet-4-6");
      expect(seenMode).toBe("readonly");
      expect(pollCount).toBe(2);
      expect(res.usage?.totalTokens).toBe(1210);
      expect(res.usage?.costUsd).toBe(0.008);
    } finally {
      server.stop(true);
    }
  });

  test("cost tracker supports LiteLLM OpenHands models (paid cloud & $0 air-gapped ollama) and docker-compose parses cleanly", () => {
    const tmp = createTempStarterRepo("sdd-oh-cost-");
    tempDirs.push(tmp);
    const project = loadProject(tmp);

    // Paid LiteLLM model
    setEnv("SDD_OPENHANDS_MODEL", "gemini/gemini-2.5-pro");
    const paidEst = estimateRemainingCost(project, "openhands", { preset: "demo" });
    expect(paidEst.free).toBe(false);
    expect(paidEst.likelyUsd).toBeGreaterThan(0);
    expect(paidEst.steps.every((s) => s.model === "gemini/gemini-2.5-pro")).toBe(true);

    // Air-gapped local Ollama model -> $0.00
    expect(getModelPricing("ollama/qwen2.5-coder:32b").inputPer1M).toBe(0);
    setEnv("SDD_OPENHANDS_MODEL", "ollama/qwen2.5-coder:32b");
    const localEst = estimateRemainingCost(project, "openhands", { preset: "demo" });
    expect(localEst.likelyUsd).toBe(0);

    // Verify self-hosted docker-compose.yml is valid YAML with kestra + openhands + postgres services
    const composePath = path.join(REPO_ROOT, "infra/kestra-openhands/docker-compose.yml");
    expect(fs.existsSync(composePath)).toBe(true);
    const compose = Bun.YAML.parse(fs.readFileSync(composePath, "utf8")) as { services?: Record<string, unknown> };
    expect(Object.keys(compose.services ?? {}).sort()).toEqual(["kestra", "openhands", "postgres"]);
  });
});
