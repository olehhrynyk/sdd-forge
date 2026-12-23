import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject } from "../src/compiler.ts";
import { runFactory } from "../src/factory/orchestrator.ts";
import {
  buildApprovalPackage,
  checkIfChanged,
  reconcileFactoryStateOnStartup,
  saveRunFingerprint,
} from "../src/factory/reliability.ts";
import { checkStage } from "../src/gatekeeper.ts";
import { checkInputFileBlob, checkInputsHygiene } from "../src/inputs-hygiene.ts";
import {
  collectInputsInventory,
  computeInputsFingerprint,
  renderInputsManifestMarkdown,
} from "../src/inputs-manifest.ts";
import { loadProject } from "../src/loader.ts";
import { onboardProject } from "../src/onboard.ts";
import { scanStagedSecrets } from "../src/secret-scanner.ts";
import { validateProjectSchemas } from "../src/typed-validator.ts";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function onboardTempProject(dir: string) {
  return onboardProject(WORKSPACE_ROOT, {
    target: dir,
    name: "inputs-gov-demo",
    title: "Inputs Governance Demo",
    packs: ["data-engineering", "open-data-product"],
    runtimes: "all",
    goal: "Test inputs manifest, provenance drift detection, and mechanical hygiene.",
  });
}

describe("Inputs Governance Bundle (IMP-001 Provenance, IMP-002 Hygiene & Pointer Manifest)", () => {
  test("1. collectInputsInventory classifies taxonomy, enforces symlink containment, and emits zero raw sample/eval values", () => {
    const tmp = makeTempDir("sdd-inputs-manifest-");
    const outsideFile = path.join(tmp, "secret-outside.txt");
    const projectDir = path.join(tmp, "proj");
    try {
      fs.writeFileSync(outsideFile, "OUTSIDE_SECRET_CONTENT", "utf8");
      fs.mkdirSync(path.join(projectDir, "inputs/docs"), { recursive: true });
      fs.mkdirSync(path.join(projectDir, "inputs/schemas"), { recursive: true });
      fs.mkdirSync(path.join(projectDir, "inputs/samples"), { recursive: true });
      fs.mkdirSync(path.join(projectDir, "inputs/evals"), { recursive: true });

      fs.writeFileSync(path.join(projectDir, "inputs/requirements.md"), "# Sales Brief\n## KPIs\nRevenue & margin.\n", "utf8");
      fs.writeFileSync(path.join(projectDir, "inputs/docs/sla.md"), "# SLA Policy\n99.5% daily.\n", "utf8");
      fs.writeFileSync(
        path.join(projectDir, "inputs/schemas/orders.sql"),
        "CREATE TABLE raw_orders (order_id TEXT PRIMARY KEY, amount REAL);\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(projectDir, "inputs/samples/orders.csv"),
        "order_id,customer_email,amount\nORD-1,alice@example.com,99.50\nORD-2,SENSITIVE_ROW_SENTINEL_42,10.00\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(projectDir, "inputs/evals/golden.jsonl"),
        '{"prompt":"q1","expected":"EVAL_SENTINEL_99"}\n',
        "utf8",
      );
      fs.symlinkSync(outsideFile, path.join(projectDir, "inputs/escape-link.txt"));

      const inv = collectInputsInventory(projectDir);
      expect(inv.exists).toBe(true);
      expect(inv.skippedSymlinks).toContain("inputs/escape-link.txt");
      expect(inv.files.map((f) => f.category)).toContain("requirements");
      expect(inv.files.map((f) => f.category)).toContain("docs");
      expect(inv.files.map((f) => f.category)).toContain("schemas");
      expect(inv.files.map((f) => f.category)).toContain("samples");
      expect(inv.files.map((f) => f.category)).toContain("evals");

      const md = renderInputsManifestMarkdown(inv);
      expect(md).toContain("SQL DDL (raw_orders)");
      expect(md).toContain("metadata-only (2 data row(s); cols=[order_id, customer_email, amount])");
      expect(md).not.toContain("SENSITIVE_ROW_SENTINEL_42");
      expect(md).not.toContain("EVAL_SENTINEL_99");
      expect(md).not.toContain("OUTSIDE_SECRET_CONTENT");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("2. compileProject emits .sdd/inputs-manifest.md, wires pointers into CLAUDE.md/AGENTS.md/GEMINI.md, and stays drift-free", () => {
    const proj = makeTempDir("sdd-inputs-compile-");
    try {
      const onboarded = onboardTempProject(proj);
      expect(onboarded.ok).toBe(true);
      expect(fs.existsSync(path.join(proj, ".sdd/inputs-manifest.md"))).toBe(true);
      expect(fs.existsSync(path.join(proj, "inputs/README.md"))).toBe(true);

      for (const doc of ["CLAUDE.md", "AGENTS.md", "GEMINI.md"]) {
        const text = fs.readFileSync(path.join(proj, doc), "utf8");
        expect(text).toContain(".sdd/inputs-manifest.md");
      }

      const drift = compileProject({ rootDir: proj, checkOnly: true });
      expect(drift.ok).toBe(true);
      expect(drift.drifted.length).toBe(0);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  test("3. IMP-001: full SHA-256 detects equal-size edits past 4KB and wakes up --if-changed immediately", () => {
    const proj = makeTempDir("sdd-inputs-sha-");
    try {
      onboardTempProject(proj);
      const reqPath = path.join(proj, "inputs/requirements.md");
      const padding = "A".repeat(5000);
      fs.writeFileSync(reqPath, `# Requirements\n${padding}\nTAIL_VALUE_1\n`, "utf8");

      const loaded1 = loadProject(proj);
      const fp1 = computeInputsFingerprint(proj);
      const check1 = checkIfChanged(proj, loaded1);
      saveRunFingerprint(proj, check1.currentSha);
      expect(checkIfChanged(proj, loaded1).changed).toBe(false);

      // Same exact byte length, modified past 4KB boundary
      fs.writeFileSync(reqPath, `# Requirements\n${padding}\nTAIL_VALUE_2\n`, "utf8");
      const fp2 = computeInputsFingerprint(proj);
      expect(fp2.inputsSha).not.toBe(fp1.inputsSha);
      expect(checkIfChanged(proj, loaded1).changed).toBe(true);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  test("4. IMP-001: startup reconciliation stales Gate 1/2/3 on inputs/ drift (preserving green tasks) and Box 2 cites input SHAs", () => {
    const proj = makeTempDir("sdd-inputs-reconcile-");
    try {
      onboardTempProject(proj);
      const loaded = loadProject(proj);
      const initialFp = computeInputsFingerprint(proj);

      loaded.context.artifacts = {
        ...(loaded.context.artifacts ?? {}),
        inputs_sha: initialFp.inputsSha,
        inputs_files: initialFp.files,
      };
      loaded.context.gates.gate_1_discovery.status = "approved";
      loaded.context.gates.gate_2_requirements.status = "approved";
      loaded.context.gates.gate_3_spec.status = "approved";
      loaded.context.phase_reviews = {
        discovery: { status: "pass", reviewed_at: new Date().toISOString() },
        requirements: { status: "pass", reviewed_at: new Date().toISOString() },
      };
      loaded.context.tasks = [
        {
          id: "T-01",
          title: "Unaffected green task",
          slice_type: "vertical_slice",
          status: "done",
          blocked_by: [],
          output_paths: ["src/a.ts"],
        },
      ];

      // Unchanged inputs -> zero false invalidations
      const cleanReport = reconcileFactoryStateOnStartup(proj, loaded);
      expect(cleanReport.invalidatedGates).toEqual([]);
      expect(cleanReport.invalidatedReviews).toEqual([]);

      // Modify inputs/requirements.md -> dependent gates 1/2/3 & reviews invalidated, green task preserved
      fs.appendFileSync(path.join(proj, "inputs/requirements.md"), "\n## New SLA\nLatency < 30s.\n", "utf8");
      const driftReport = reconcileFactoryStateOnStartup(proj, loaded);
      expect(driftReport.invalidatedGates).toEqual(["gate_1_discovery", "gate_2_requirements", "gate_3_spec"]);
      expect(driftReport.invalidatedReviews).toEqual(["discovery", "requirements"]);
      expect(loaded.context.gates.gate_1_discovery.invalidated_reason).toContain("inputs/requirements.md");
      expect(loaded.context.tasks[0].status).toBe("done");

      // Approval Package Box 2 cites inputs/ provenance hashes
      const pkg = buildApprovalPackage(proj, loaded, {
        gateId: "gate_1_discovery",
        stage: "discovery",
        escalatedBy: [],
        requiredApprovers: ["owner"],
      });
      const pkgMd = fs.readFileSync(path.join(proj, pkg.relativePath), "utf8");
      expect(pkgMd).toContain("inputs_sha=");
      expect(pkgMd).toContain("inputs/requirements.md");
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  test("5. IMP-002: hygiene gatekeeper blocks real PII, inline credentials/DSNs, binary blobs, and oversized files with strict redaction", () => {
    const proj = makeTempDir("sdd-inputs-hygiene-");
    try {
      fs.mkdirSync(path.join(proj, "inputs/samples"), { recursive: true });
      fs.mkdirSync(path.join(proj, "inputs/evals"), { recursive: true });

      // Synthetic sample passes cleanly
      fs.writeFileSync(
        path.join(proj, "inputs/samples/clean.csv"),
        "id,email,phone\n1,alice@example.com,555-0100\n2,bob@example.org,555-0199\n",
        "utf8",
      );
      expect(checkInputsHygiene(proj).ok).toBe(true);

      // Inject real PII (email, SSN, Luhn-valid test card), inline DSN, and blocked .parquet binary
      const realEmail = "jane.doe@realcorp-domain.io";
      const realSsn = "123-45-6789";
      const realDsn = ["postgres://admin", "SuperSecret99@db.prod.local/app"].join(":");
      fs.writeFileSync(
        path.join(proj, "inputs/samples/dirty.csv"),
        `id,email,ssn,card\n1,${realEmail},${realSsn},4532015112830366\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(proj, "inputs/sources.yaml"),
        `connection_env: "not-an-env-var://bad"\ndsn: "${realDsn}"\n`,
        "utf8",
      );
      fs.writeFileSync(path.join(proj, "inputs/samples/dump.parquet"), Buffer.from([0x50, 0x41, 0x52, 0x31]));
      fs.writeFileSync(path.join(proj, "inputs/samples/huge.csv"), "x".repeat(300 * 1024), "utf8");

      const res = checkInputsHygiene(proj);
      expect(res.ok).toBe(false);
      const rules = res.errors.map((e) => e.rule);
      expect(rules).toContain("inputs-raw-pii-email");
      expect(rules).toContain("inputs-raw-pii-ssn");
      expect(rules).toContain("inputs-raw-pii-card");
      expect(rules).toContain("inputs-env-var-only");
      expect(rules).toContain("inputs-inline-credential");
      expect(rules).toContain("inputs-blocked-binary");
      expect(rules).toContain("inputs-file-too-large");

      // Redaction guarantee: NONE of the raw PII or DSN strings appear in error messages
      const allMsgs = [...res.errors, ...res.warnings].map((x) => x.message).join("\n");
      expect(allMsgs).not.toContain(realEmail);
      expect(allMsgs).not.toContain(realSsn);
      expect(allMsgs).not.toContain("4532015112830366");
      expect(allMsgs).not.toContain("SuperSecret99");

      // Configurable allowlist & warn mode work as expected
      const blobCheck = checkInputFileBlob(
        "inputs/samples/dirty.csv",
        Buffer.from(`email\n${realEmail}\n`),
        { allow_pii_paths: ["inputs/samples/dirty.csv"] },
      );
      expect(blobCheck.length).toBe(0);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  test("6. IMP-002: scanStagedSecrets audits Git index blobs under inputs/ (not stale worktree contents)", () => {
    const repo = makeTempDir("sdd-inputs-git-index-");
    const prevScanner = process.env.SDD_SECRET_SCANNER;
    try {
      process.env.SDD_SECRET_SCANNER = "builtin";
      Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
      fs.mkdirSync(path.join(repo, "inputs/samples"), { recursive: true });

      const samplePath = path.join(repo, "inputs/samples/staged.csv");
      // Stage a dirty blob containing a real email & SSN
      fs.writeFileSync(samplePath, "email,ssn\njohn.smith@acmecorp.com,123-45-6789\n", "utf8");
      Bun.spawnSync(["git", "add", "inputs/samples/staged.csv"], { cwd: repo });

      // Now overwrite the WORKTREE with clean synthetic data WITHOUT re-staging
      fs.writeFileSync(samplePath, "email,ssn\nalice@example.com,000-00-0000\n", "utf8");

      const scan = scanStagedSecrets(repo);
      expect(scan.ok).toBe(false);
      expect(scan.findings.some((f) => f.rule === "inputs-raw-pii-email")).toBe(true);
      expect(scan.findings.some((f) => f.rule === "inputs-raw-pii-ssn")).toBe(true);
    } finally {
      if (prevScanner === undefined) delete process.env.SDD_SECRET_SCANNER;
      else process.env.SDD_SECRET_SCANNER = prevScanner;
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("7. IMP-002: gatekeeper --stage inputs and Factory orchestrator fail fast at $0.00 before Discovery", async () => {
    const proj = makeTempDir("sdd-inputs-failfast-");
    try {
      onboardTempProject(proj);
      fs.mkdirSync(path.join(proj, "inputs/samples"), { recursive: true });
      fs.writeFileSync(path.join(proj, "inputs/samples/leak.csv"), "email\nreal.user@company.io\n", "utf8");

      const gate = checkStage(proj, "inputs");
      expect(gate.ok).toBe(false);
      expect(gate.failures.some((f) => f.includes("inputs-raw-pii-email"))).toBe(true);

      let dispatchedWorkers = 0;
      const run = await runFactory({
        rootDir: proj,
        driverId: "mock",
        mockHandler: () => {
          dispatchedWorkers++;
          return { ok: true, summary: "should never run", durationMs: 1 };
        },
      });
      expect(run.status).toBe("BLOCKED");
      expect(run.blockedReason).toContain("Inputs hygiene gatekeeper blocked Discovery");
      expect(dispatchedWorkers).toBe(0);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  test("8. Updated config & context JSON Schemas validate inputs_hygiene and inputs_sha/inputs_files cleanly", () => {
    const proj = makeTempDir("sdd-inputs-schema-");
    try {
      onboardTempProject(proj);
      const cfgPath = path.join(proj, ".sdd/config.yaml");
      const cfg = Bun.YAML.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, any>;
      cfg.governance.inputs_hygiene = {
        enabled: true,
        max_file_bytes: 524288,
        category_max_bytes: { samples: 131072 },
        pii_mode: "error",
        allow_pii_paths: [],
      };
      fs.writeFileSync(cfgPath, Bun.YAML.stringify(cfg, null, 2), "utf8");

      const ctxPath = path.join(proj, ".sdd/context.yaml");
      const ctx = Bun.YAML.parse(fs.readFileSync(ctxPath, "utf8")) as Record<string, any>;
      const fp = computeInputsFingerprint(proj);
      ctx.artifacts.inputs_sha = fp.inputsSha;
      ctx.artifacts.inputs_files = fp.files;
      fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

      const validation = validateProjectSchemas(proj, { schemasDir: path.join(WORKSPACE_ROOT, "schemas") });
      expect(validation.ok).toBe(true);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  test("9. checkInputsHygiene reuses tool-first gitleaks (--no-git --redact) when available and respects SDD_SECRET_SCANNER=builtin", () => {
    const tmp = makeTempDir("sdd-inputs-gitleaks-");
    const prevBin = process.env.SDD_GITLEAKS_BIN;
    const prevScanner = process.env.SDD_SECRET_SCANNER;
    try {
      const proj = path.join(tmp, "proj");
      fs.mkdirSync(path.join(proj, "inputs"), { recursive: true });
      fs.writeFileSync(path.join(proj, "inputs/requirements.md"), "# Clean Brief\n", "utf8");

      const fakeGl = path.join(tmp, "fake-gitleaks.sh");
      fs.writeFileSync(
        fakeGl,
        `#!/usr/bin/env bash
if [ "$1" = "version" ]; then echo "8.21.0"; exit 0; fi
if [ "$1" = "detect" ] && [[ "$*" == *"--no-git"* ]] && [[ "$*" == *"--redact"* ]]; then
  echo "leaks found: 1 (RuleID: generic-provider-key)" >&2
  exit 1
fi
exit 0
`,
        "utf8",
      );
      fs.chmodSync(fakeGl, 0o755);

      delete process.env.SDD_SECRET_SCANNER;
      process.env.SDD_GITLEAKS_BIN = fakeGl;
      const withGl = checkInputsHygiene(proj);
      expect(withGl.secretEngine).toBe("gitleaks+builtin");
      expect(withGl.ok).toBe(false);
      expect(withGl.errors.some((e) => e.rule === "inputs-secret:gitleaks")).toBe(true);

      process.env.SDD_SECRET_SCANNER = "builtin";
      const builtinOnly = checkInputsHygiene(proj);
      expect(builtinOnly.secretEngine).toBe("builtin");
      expect(builtinOnly.ok).toBe(true);
    } finally {
      if (prevBin === undefined) delete process.env.SDD_GITLEAKS_BIN;
      else process.env.SDD_GITLEAKS_BIN = prevBin;
      if (prevScanner === undefined) delete process.env.SDD_SECRET_SCANNER;
      else process.env.SDD_SECRET_SCANNER = prevScanner;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
