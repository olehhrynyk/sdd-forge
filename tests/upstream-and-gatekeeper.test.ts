import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileProject } from "../src/compiler.ts";
import { evaluateStageGate } from "../src/gatekeeper.ts";
import { loadProject } from "../src/loader.ts";
import { checkUpstreamIntegrity, discoverUpstream, syncUpstream } from "../src/upstream.ts";
import { createTempStarterRepo, loadStarterFixtureProject, REPO_ROOT } from "./helpers/fixture.ts";

const tempDirs: string[] = [];

function createTempRepoCopy(): string {
  const tmp = createTempStarterRepo("sdd-hardening-");
  tempDirs.push(tmp);
  return tmp;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Upstream Pin Integrity & Mechanical Anti-Slop Enforcement", () => {
  test("checkUpstreamIntegrity passes on clean synced tree and rejects hand-edited upstream files", () => {
    const clean = checkUpstreamIntegrity(REPO_ROOT);
    expect(clean.ok).toBe(true);
    expect(clean.checkedFiles).toBeGreaterThanOrEqual(30);

    const tmp = createTempRepoCopy();
    // Hand-edit a read-only upstream skill
    const upstreamSkill = path.join(tmp, "skills/upstream/pstack/deslop/SKILL.md");
    fs.appendFileSync(upstreamSkill, "\n<!-- unauthorized local edit -->\n");

    const tampered = checkUpstreamIntegrity(tmp);
    expect(tampered.ok).toBe(false);
    expect(tampered.errors.some((e) => e.includes("modified locally"))).toBe(true);
  });

  test("upstream sync --all-skills dynamically discovers new skills & agents and namespaces collisions safely", () => {
    const tmp = createTempRepoCopy();

    // Create two tiny local fake upstream git repos in a cache dir, both containing a colliding `tdd` skill + a brand-new unhardcoded skill
    const fakeCache = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-fake-upstreams-"));
    tempDirs.push(fakeCache);

    const makeRepo = (dirName: string, files: Record<string, string>) => {
      const dir = path.join(fakeCache, dirName);
      fs.mkdirSync(dir, { recursive: true });
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
      }
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
      Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
      Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: dir });
      return new TextDecoder().decode(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout).trim();
    };

    const shaA = makeRepo("alpha", {
      "skills/tdd/SKILL.md": "---\nname: tdd\ndescription: Alpha TDD skill for testing\n---\n# Alpha TDD\n",
      "skills/brand-new-alpha/SKILL.md": "---\nname: brand-new-alpha\ndescription: Newly released upstream alpha skill\n---\n# Brand New Alpha\n",
    });
    const shaB = makeRepo("beta", {
      "plugins/beta/skills/tdd/SKILL.md": "---\nname: tdd\ndescription: Beta TDD skill (same name collision test)\n---\n# Beta TDD\n",
      "plugins/beta/skills/brand-new-beta/SKILL.md": "---\nname: brand-new-beta\ndescription: Newly released upstream beta skill\n---\n# Brand New Beta\n",
      "plugins/beta/agents/hyper-critic.md": "---\nname: hyper-critic\ndescription: Upstream critic subagent\n---\n# Critic\n",
    });

    fs.writeFileSync(
      path.join(tmp, ".sdd/upstream.yaml"),
      Bun.YAML.stringify(
        {
          version: "0.1.0",
          destination_root: "skills/upstream",
          sources: [
            { id: "alpha", repo: path.join(fakeCache, "alpha"), commit: shaA, sync_mode: "curated", skill_dirs: ["skills"], skills: [{ source_path: "skills/tdd", name: "tdd" }] },
            { id: "beta", repo: path.join(fakeCache, "beta"), commit: shaB, sync_mode: "curated", skill_dirs: ["plugins/beta/skills"], agent_dirs: ["plugins/beta/agents"], skills: [] },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    // 1. Discover shows brand-new unhardcoded skills available upstream
    const disc = discoverUpstream({ rootDir: tmp, upgrade: false, cacheDir: fakeCache });
    expect(disc.find((d) => d.id === "alpha")?.newSkills).toContain("brand-new-alpha");
    expect(disc.find((d) => d.id === "beta")?.newSkills).toContain("brand-new-beta");

    // 2. Sync with --all-skills pulls ALL discovered skills + agents (not just hardcoded allowlist)
    const synced = syncUpstream({ rootDir: tmp, allSkills: true, cacheDir: fakeCache });
    expect(synced.sources.find((s) => s.id === "alpha")?.skillCount).toBe(2);
    expect(synced.sources.find((s) => s.id === "beta")?.skillCount).toBe(2);
    expect(checkUpstreamIntegrity(tmp).ok).toBe(true);

    // 3. Compile handles colliding `tdd` cleanly via `beta-tdd` namespacing & compiles discovered agent!
    const compiled = compileProject({ rootDir: tmp });
    expect(compiled.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/tdd/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/beta-tdd/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/brand-new-alpha/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/skills/brand-new-beta/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(tmp, ".claude/agents/hyper-critic.md"))).toBe(true);
    expect(compileProject({ rootDir: tmp, checkOnly: true }).ok).toBe(true);
  });

  test("deterministic stage gatekeeper validates all stages and rejects slop, missing sections, and unmapped REQs", () => {
    const project = loadStarterFixtureProject();

    // Valid starter project passes explainer, interviewer, spec, planner
    expect(evaluateStageGate(project, "explainer").ok).toBe(true);
    expect(evaluateStageGate(project, "interviewer").ok).toBe(true);
    expect(evaluateStageGate(project, "spec").ok).toBe(true);
    expect(evaluateStageGate(project, "planner").ok).toBe(true);

    // Stage 4 code gatekeeper MUST FAIL while Gate 4 is still pending!
    const codeCheck = evaluateStageGate(project, "code", { verifyOutputFilesOnDisk: false });
    expect(codeCheck.ok).toBe(false);
    expect(codeCheck.failures.some((f) => f.includes("gate_4_plan"))).toBe(true);

    // Interviewer gatekeeper MUST FAIL if a mandatory Data Engineering topic is missing
    const missingTopicProj = structuredClone(project);
    missingTopicProj.context.decisions = missingTopicProj.context.decisions.filter(
      (d) => d.topic !== "pii_classification_and_treatment",
    );
    const intCheck = evaluateStageGate(missingTopicProj, "interviewer");
    expect(intCheck.ok).toBe(false);
    expect(intCheck.failures.some((f) => f.includes("pii_classification_and_treatment"))).toBe(true);

    // Planner gatekeeper MUST FAIL if a spec REQ-04 is dropped from task spec_refs
    const missingReqProj = structuredClone(project);
    missingReqProj.context.tasks = missingReqProj.context.tasks.map((t) => ({
      ...t,
      spec_refs: (t.spec_refs ?? []).filter((r) => r !== "REQ-04"),
    }));
    const planCheck = evaluateStageGate(missingReqProj, "planner");
    expect(planCheck.ok).toBe(false);
    expect(planCheck.failures.some((f) => f.includes("REQ-04"))).toBe(true);

    // Review gatekeeper MUST FAIL on slop markers (TODO / @ts-ignore) inside declared output_paths
    const tmp = createTempRepoCopy();
    const sloppyFile = path.join(tmp, "models/staging/stg_customers_dedup.sql");
    fs.mkdirSync(path.dirname(sloppyFile), { recursive: true });
    fs.writeFileSync(sloppyFile, "-- TODO: fix this later\nSELECT * FROM raw_customers;\n", "utf8");
    const tmpProj = loadProject(tmp);
    const reviewCheck = evaluateStageGate(tmpProj, "review", { verifyOutputFilesOnDisk: true });
    expect(reviewCheck.ok).toBe(false);
    expect(reviewCheck.failures.some((f) => f.includes("TODO/FIXME"))).toBe(true);
  });

  test("compiled PreToolUse blocking hook enforces Gate 4 approval, output_paths scope, PII, and secrets", () => {
    const tmp = createTempRepoCopy();
    compileProject({ rootDir: tmp });
    const hookScript = path.join(tmp, ".claude/hooks/sdd-pre-tool-use.sh");
    expect(fs.existsSync(hookScript)).toBe(true);

    const runHook = (payload: Record<string, unknown>) =>
      Bun.spawnSync(["bash", hookScript], {
        cwd: tmp,
        stdin: new TextEncoder().encode(JSON.stringify(payload)),
        stdout: "pipe",
        stderr: "pipe",
      });

    // 1. Block hardcoded secret anywhere
    const secretRes = runHook({
      tool_name: "Write",
      tool_input: { file_path: "src/foo.ts", content: `const k = '${"sk-" + "1234567890abcdefghijklmno"}';` },
    });
    expect(secretRes.exitCode).toBe(2);

    // 2. Block raw email PII in .sdd/scan-results/
    const piiRes = runHook({
      tool_name: "Write",
      tool_input: { file_path: ".sdd/scan-results/db.yaml", content: "sample: alice@example.com" },
    });
    expect(piiRes.exitCode).toBe(2);

    // 3. Switch stage to implementation while gate_4_plan is still pending -> MUST BLOCK write
    const ctxPath = path.join(tmp, ".sdd/context.yaml");
    const ctx = loadProject(tmp).context;
    ctx.stage.current = "implementation";
    fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

    const gateBlocked = runHook({
      tool_name: "Write",
      tool_input: { file_path: "models/staging/stg_customers_dedup.sql", content: "SELECT 1;" },
    });
    expect(gateBlocked.exitCode).toBe(2);
    expect(new TextDecoder().decode(gateBlocked.stderr)).toContain("gate_4_plan");

    // 4. Approve gate_4_plan -> write INSIDE active T-01 output_paths succeeds (0), OUTSIDE is blocked (2)
    ctx.gates.gate_4_plan.status = "approved";
    fs.writeFileSync(ctxPath, Bun.YAML.stringify(ctx, null, 2), "utf8");

    const allowedWrite = runHook({
      tool_name: "Write",
      tool_input: { file_path: "models/staging/stg_customers_dedup.sql", content: "SELECT 1;" },
    });
    expect(allowedWrite.exitCode).toBe(0);

    const outOfScopeWrite = runHook({
      tool_name: "Write",
      tool_input: { file_path: "models/unrelated/scope_creep.sql", content: "SELECT 1;" },
    });
    expect(outOfScopeWrite.exitCode).toBe(2);
    expect(new TextDecoder().decode(outOfScopeWrite.stderr)).toContain("outside active task output_paths");
  });
});
