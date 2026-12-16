import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeAiSource, runAiCheck } from "../src/ai-check.ts";
import { compileProject } from "../src/compiler.ts";
import { analyzeEtlSource, runEtlCheck } from "../src/etl-check.ts";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject, resolveEffectiveGates } from "../src/loader.ts";
import { createTempStarterRepo } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Configurable ETL & AI Data Product Static Checks + ai-data-product Domain Pack", () => {
  test("1. ETL static analyzer catches all high-signal footguns and passes clean multi-line resilient ETL code", () => {
    const badPy = `
import requests
from datetime import datetime
from airflow import DAG

dag = DAG("orders_etl")

def run_job(df, conn):
    r = requests.get("https://api.example.com/orders")
    today = datetime.now().date()
    pdf = df.toPandas()
    try:
        pdf.to_sql("mart_orders", conn, if_exists="replace")
    except Exception:
        pass
    out = "/Users/dev/Desktop/out.csv"
    return out, r, today
`;
    const badRes = analyzeEtlSource(badPy, "src/orders_etl.py");
    expect(badRes.errors.some((e) => e.rule === "http-missing-timeout")).toBe(true);
    expect(badRes.errors.some((e) => e.rule === "non-idempotent-write")).toBe(true);
    expect(badRes.errors.some((e) => e.rule === "bare-except-swallow")).toBe(true);
    expect(badRes.errors.some((e) => e.rule === "hardcoded-local-path")).toBe(true);
    expect(badRes.warnings.some((w) => w.rule === "wall-clock-in-transform")).toBe(true);
    expect(badRes.warnings.some((w) => w.rule === "unbounded-collect")).toBe(true);
    expect(badRes.warnings.some((w) => w.rule === "airflow-missing-retries")).toBe(true);

    const badDbt = `{{ config(materialized='incremental') }}\nSELECT id, amount FROM {{ ref('stg_orders') }}\n`;
    const dbtRes = analyzeEtlSource(badDbt, "models/mart_orders.sql");
    expect(dbtRes.errors.some((e) => e.rule === "dbt-incremental-no-unique-key")).toBe(true);

    // Clean multi-line HTTP call with explicit timeout=30 passes cleanly
    const cleanPy = `
import httpx

def fetch(as_of_date: str):
    resp = httpx.get(
        "https://api.example.com/orders",
        params={"date": as_of_date, "limit": 100},
        timeout=30,
    )
    resp.raise_for_status()
    return resp.json()
`;
    const cleanRes = analyzeEtlSource(cleanPy, "src/clean_etl.py");
    expect(cleanRes.errors).toEqual([]);
    expect(cleanRes.warnings).toEqual([]);

    // Real Lviv Weather Python ETL passes with 0 blocking errors
    const lvivEtl = runEtlCheck(path.resolve("data-products/weather/lviv-weather-forecast"), { builtinOnly: true });
    expect(lvivEtl.ok).toBe(true);
    expect(lvivEtl.filesScanned).toBeGreaterThan(0);
  });

  test("2. ETL rules are fully configurable per rule (error | warn | off)", () => {
    const sample = `
import requests
from datetime import datetime
r = requests.get("https://api.example.com/a")
d = datetime.now()
`;
    // Default: http-missing-timeout=error, wall-clock-in-transform=warn
    const defRes = analyzeEtlSource(sample, "src/job.py");
    expect(defRes.errors.map((e) => e.rule)).toEqual(["http-missing-timeout"]);
    expect(defRes.warnings.map((w) => w.rule)).toEqual(["wall-clock-in-transform"]);

    // Downgrade http-missing-timeout to warn, promote wall-clock-in-transform to error
    const custom1 = analyzeEtlSource(sample, "src/job.py", {
      rules: {
        "http-missing-timeout": "warn",
        "wall-clock-in-transform": "error",
      },
    });
    expect(custom1.errors.map((e) => e.rule)).toEqual(["wall-clock-in-transform"]);
    expect(custom1.warnings.map((w) => w.rule)).toEqual(["http-missing-timeout"]);

    // Disable both rules completely ("off")
    const customOff = analyzeEtlSource(sample, "src/job.py", {
      rules: {
        "http-missing-timeout": "off",
        "wall-clock-in-transform": "off",
      },
    });
    expect(customOff.errors).toEqual([]);
    expect(customOff.warnings).toEqual([]);
  });

  test("3. AI Data Product static analyzer catches PII-to-LLM, unsafe exec/SQL, unbounded loops, floating models & unpinned embeddings — and respects configurable rules", () => {
    const badAi = `
import sqlite3
from openai import OpenAI

client = OpenAI()
vector_store = create_embedding(docs)

def enrich(rows, cursor):
    for row in rows:
        resp = client.chat.completions.create(
            model="gpt-4o",
            messages=[{"role": "user", "content": f"Summarize {row['customer_email']}"}],
        )
        llm_sql = resp.choices[0].message.content
        cursor.execute(f"SELECT * FROM orders WHERE {llm_sql}")
        eval(llm_sql)
`;
    const badRes = analyzeAiSource(badAi, "src/enrich_rag.py");
    expect(badRes.errors.some((e) => e.rule === "pii-to-external-llm")).toBe(true);
    expect(badRes.errors.some((e) => e.rule === "unbounded-llm-loop")).toBe(true);
    expect(badRes.errors.some((e) => e.rule === "unsafe-llm-sql-interp")).toBe(true);
    expect(badRes.errors.some((e) => e.rule === "unsafe-llm-code-exec")).toBe(true);
    expect(badRes.warnings.some((w) => w.rule === "floating-model-alias")).toBe(true);
    expect(badRes.warnings.some((w) => w.rule === "missing-llm-limits")).toBe(true);
    expect(badRes.warnings.some((w) => w.rule === "unpinned-embedding-dim")).toBe(true);

    // Promote floating-model-alias to error and silence missing-llm-limits
    const customAi = analyzeAiSource(badAi, "src/enrich_rag.py", {
      rules: {
        "floating-model-alias": "error",
        "missing-llm-limits": "off",
      },
    });
    expect(customAi.errors.some((e) => e.rule === "floating-model-alias")).toBe(true);
    expect(customAi.warnings.some((w) => w.rule === "missing-llm-limits")).toBe(false);

    // Clean AI pipeline with Presidio redaction, pinned model, max_tokens, timeout, batching & pinned embedding_dim passes!
    const cleanAi = `
from openai import OpenAI

EMBEDDING_MODEL = "text-embedding-3-small"
EMBEDDING_DIM = 1536

def enrich_batch(batch_rows):
    client = OpenAI()
    results = []
    for batch in batch_rows:
        safe_text = presidio_redact(batch["text"])
        resp = client.responses.create(
            model="gpt-4.1-2025-04-14",
            input=safe_text,
            max_output_tokens=256,
            timeout=20,
        )
        results.append(resp.output_text)
    return results
`;
    const cleanRes = analyzeAiSource(cleanAi, "src/clean_rag.py");
    expect(cleanRes.errors).toEqual([]);
    expect(cleanRes.warnings).toEqual([]);

    const tmpDir = makeTempDir("sdd-ai-dir-");
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src/clean_rag.py"), cleanAi, "utf8");
    const runRes = runAiCheck(tmpDir, { config: { prefer_external_tools: false } });
    expect(runRes.ok).toBe(true);
    expect(runRes.filesScanned).toBe(1);
  });

  test("4. ai-data-product Domain Pack compiles across all 3 runtimes, escalates Gate 6, and hooks into Stage 5 review gatekeeper", () => {
    const repo = createTempStarterRepo("sdd-ai-pack-");
    tempDirs.push(repo);

    // Copy ai-data-product pack into temp starter repo and enable it in .sdd/config.yaml
    fs.cpSync(path.resolve("skills/packs/ai-data-product"), path.join(repo, "skills/packs/ai-data-product"), {
      recursive: true,
    });
    const proj = loadProject(repo);
    proj.config.domain_packs.push({
      id: "ai-data-product",
      path: "skills/packs/ai-data-product/pack.yaml",
      enabled: true,
    });
    proj.config.quality_checks = {
      ai: {
        enabled: true,
        prefer_external_tools: false,
        rules: { "floating-model-alias": "error" },
      },
    };
    fs.writeFileSync(path.join(repo, ".sdd/config.yaml"), Bun.YAML.stringify(proj.config, null, 2), "utf8");

    // Compile -> sdd-ai-scan and sdd-ai-eval should appear in Claude Code, Codex, AND Antigravity!
    const compiled = compileProject({ rootDir: repo });
    expect(compiled.ok).toBe(true);
    expect(fs.existsSync(path.join(repo, ".claude/skills/sdd-ai-scan/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(repo, ".agents/skills/sdd-ai-eval/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(repo, ".agent/skills/sdd-ai-eval/SKILL.md"))).toBe(true);

    // Gate escalation check when PII risk exists
    const loaded = loadProject(repo);
    loaded.context.discovery = {
      ...(loaded.context.discovery ?? {}),
      risks: [{ risk: "customer_email PII candidate near LLM prompt" }],
    };
    const effGates = resolveEffectiveGates(loaded.config, loaded.context, loaded.activePacks);
    expect(effGates.gate_6_promote.mode).toBe("human");
    expect(effGates.gate_6_promote.requiredApprovers).toContain("ai_safety_reviewer");

    // Stage 5 review gatekeeper automatically blocks AI violation in declared task output_paths
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "src/rag_job.py"),
      `client.messages.create(model="claude-sonnet-latest", messages=[{"role": "user", "content": customer_email}])\n`,
      "utf8",
    );
    loaded.context.tasks = [
      {
        id: "T-01",
        title: "RAG job",
        slice_type: "vertical_slice",
        status: "done",
        blocked_by: [],
        output_paths: ["src/rag_job.py"],
      },
    ];
    loaded.context.issues = [];
    const revCheck = evaluateStageGate(loaded, "review");
    expect(revCheck.ok).toBe(false);
    expect(revCheck.failures.some((f) => f.includes("pii-to-external-llm"))).toBe(true);
    expect(revCheck.failures.some((f) => f.includes("floating-model-alias"))).toBe(true);
  });
});
