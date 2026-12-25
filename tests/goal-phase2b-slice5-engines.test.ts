import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunError } from "../src/factory/problems.ts";
import { ResourceGovernor } from "../src/factory/resource-governor.ts";
import type { WorkerBrief, WorkerDriver, WorkerResult } from "../src/factory/types.ts";
import {
  artifactFilename, artifactMetaFilename, decodeObserverHint, encodeObserverHint, isArtifactOnlyEngine, MAX_ARTIFACT_BYTES, readVerifiedGroupArtifact, saveGroupArtifact, SELF_ARTIFACT_KEY, transferGroupArtifact,
} from "../src/goal/engines/artifacts.ts";
import { codeNodeInputIdentity, computeCodeNodeEnvDigest, runManagedCodeNodeGroup, validateCodeNodeEnv, withStandaloneScratch } from "../src/goal/engines/code-node.ts";
import { type PocEngineOptions, pocInputIdentity, runManagedPocGroup } from "../src/goal/engines/poc.ts";
import {
  artifactEdgeKey, computeGroupHash, type ExecutionPlanOptions, loadExecutionPlan, type ModeAGroupState, resolveModeAGroupExecutionBase, resolveModeAGroupTarget, saveExecutionPlan, validateExecutionPlan,
} from "../src/goal/plan.ts";
import { describeOversight, estimateGroups, formatDraftedPlan } from "../src/goal/plan-report.ts";
import { canonicalJson, sha256Text } from "../src/goal/spec.ts";
import { GoalStore } from "../src/goal/store.ts";
import type { CodeNodeSpec, GoalExecutionPlan, GoalGroupDependency, GoalGroupSpec, GoalObserverEventRecord, GoalSpec, PocSpec } from "../src/goal/types.ts";
import { loadProject } from "../src/loader.ts";
import { runCommand } from "../src/run-command.ts";
import { listAvailableSpecialistLenses, resolveSpecialistLenses } from "../src/specialist-lenses.ts";
import { SpendLimitReached } from "../src/spend/limit.ts";
import type { LoadedProject } from "../src/types.ts";
import { createTempStarterRepo, loadStarterFixtureProject } from "./helpers/fixture.ts";

const RUN = "goal-g-run1";
/** For tests that start an engine several times: each time git runs about fifteen times. */
const SLOW_MS = 60_000;
const ESC = "\u001b";
let sandbox: string;
let dir: string;
let stateDir: string;
const stateBefore = process.env.SDD_GLOBAL_STATE_DIR;

const git = (cwd: string, ...args: string[]): string => {
  const proc = runCommand(["git", "-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
};
const write = (rel: string, content: string, base = dir) => {
  fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
  fs.writeFileSync(path.join(base, rel), content);
};
const commitAll = (cwd = dir): string => {
  git(cwd, "add", "-A", "-f");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "change");
  return git(cwd, "rev-parse", "HEAD");
};
const scratchFolders = () => {
  const worktrees = path.join(sandbox, "state", "worktrees");
  return fs.existsSync(worktrees) ? fs.readdirSync(worktrees) : [];
};
const governor = () =>
  new ResourceGovernor({
    stateDir: path.join(sandbox, "governor"), pollIntervalMs: 20,
    probeHost: () => ({ platform: process.platform, enforcementTier: "host-unrestricted", cpuCores: 8, loadAvg1m: 0, totalMemoryBytes: 2 ** 35, availableMemoryBytes: 2 ** 34, memoryPressure: "normal", freeDiskBytes: 2 ** 40, sampledAt: "" }),
  });

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-2b-slice5-")));
  dir = path.join(sandbox, "project");
  stateDir = path.join(sandbox, "goal-state");
  process.env.SDD_GLOBAL_STATE_DIR = path.join(sandbox, "state");
  for (const folder of [dir, stateDir]) fs.mkdirSync(folder);
});
afterEach(() => {
  const left = scratchFolders();
  if (stateBefore === undefined) delete process.env.SDD_GLOBAL_STATE_DIR;
  else process.env.SDD_GLOBAL_STATE_DIR = stateBefore;
  fs.rmSync(sandbox, { recursive: true, force: true });
  expect(left).toEqual([]); // However an engine ended, its copy is gone
});

const spec: GoalSpec = {
  schema_version: 1, id: "g", title: "Faster export", goal: "The export takes a second",
  expected_outcomes: [{ id: "OUT-1", description: "It is fast", verification_kind: "command" }, { id: "OUT-2", description: "It is right", verification_kind: "command" }],
};
const fix = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "fix", title: "Fix", engine: "direct-fix", objective: "Make it fast", output_paths: ["src/a.ts"], outcome_ids: ["OUT-1", "OUT-2"], ...over });
const node = (over: Partial<GoalGroupSpec> = {}, code: Partial<CodeNodeSpec> = {}): GoalGroupSpec => ({ id: "scan", title: "Scan", engine: "code-node", objective: "List the calls", outcome_ids: [], code_node: { argv: ["true"], ...code }, ...over });
const spike = (over: Partial<GoalGroupSpec> = {}): GoalGroupSpec => ({ id: "spike", title: "Spike", engine: "poc", objective: "Can it stream?", outcome_ids: [], ...over });
const on = (from: string, reason: GoalGroupDependency["reason"] = "artifact"): GoalGroupDependency => ({ from, reason, ref: "report" });

// --- Lenses -----------------------------------------------------------------------------------------------------------

describe("Specialist lenses", () => {
  let project: LoadedProject;
  beforeAll(() => {
    project = loadStarterFixtureProject();
  });
  const withLenses = (over: Partial<LoadedProject> = {}): LoadedProject => {
    const lens = (id: string, label: string) => ({ id, label, match_paths: ["x/**"], invariants: [`${label} rule`] });
    return {
      ...project,
      activePacks: [{ stage_hooks: { validation: { review_lenses: [lens("security-auth", "Pack security"), lens("shared", "Pack shared")] } } } as never],
      config: { ...project.config, review_lenses: [lens("shared", "Config shared"), lens("own", "Own")] },
      ...over,
    };
  };

  test("lists every lens once, and config wins over pack over built-in", () => {
    const lenses = listAvailableSpecialistLenses(withLenses());
    expect(new Set(lenses.map((l) => l.id)).size).toBe(lenses.length);
    const of = (id: string) => lenses.find((l) => l.id === id);
    expect([of("devops-infra")?.source, of("security-auth")?.source, of("shared")?.source, of("own")?.source]).toEqual(["builtin", "pack", "config", "config"]);
    expect([of("security-auth")?.label, of("shared")?.label]).toEqual(["Pack security", "Config shared"]);
  });

  test("attaches lenses by id next to those that a path matches, each once", () => {
    const { lenses, specSliceSection, reviewObjectiveAddendum } = resolveSpecialistLenses(["Dockerfile"], project, ["security-auth", "devops-infra", "security-auth", "nobody-has-this"]);
    expect(lenses.map((l) => [l.id, l.matchedFiles])).toEqual([["devops-infra", ["Dockerfile"]], ["security-auth", []]]);
    expect(specSliceSection).toContain("`devops-infra` — matched: `Dockerfile`)");
    expect(specSliceSection).toContain("`security-auth` — explicitly attached)");
    expect(reviewObjectiveAddendum).toContain("security-auth (explicitly attached)");
    expect(resolveSpecialistLenses([], project, ["qa-test-rigor"]).specSliceSection).toStartWith("## Matched Specialist Lenses (Explicitly Attached)");
    expect(resolveSpecialistLenses(["Dockerfile"], project).specSliceSection).toStartWith("## Matched Specialist Lenses (Path-Triggered)\n");
    expect(resolveSpecialistLenses([], project).lenses).toEqual([]);
  });

  test("an installed framework gives no checklist from outside the project", () => {
    write("outside.md", "x", sandbox);
    write(".sdd/references/security-checklist.md", "x");
    const lens = { id: "own", label: "Own", match_paths: [], invariants: ["r"], checklists: ["../outside.md", "skills/upstream/addyosmani/references/security-checklist.md"] };
    const installed = withLenses({ rootDir: dir, usesInstalledFramework: true, activePacks: [], config: { ...project.config, review_lenses: [lens] } });
    expect(resolveSpecialistLenses([], installed, ["own"]).checklistPointers).toEqual([".sdd/references/security-checklist.md"]);
  });
});

// --- Artifacts --------------------------------------------------------------------------------------------------------

describe("Artifacts of a group", () => {
  const key = { runId: RUN, planRevision: 1, groupId: "scan" };
  const facts = { baseSha: "base", baseTreeSha: "tree", groupHash: "hash", inputIdentitySha: "input" };
  const save = (over: Partial<Parameters<typeof saveGroupArtifact>[0]> = {}) =>
    saveGroupArtifact({ stateDir, ...key, engine: "code-node", format: "markdown", content: "# Found\n", ...facts, ...over });
  const read = (over: Partial<Parameters<typeof readVerifiedGroupArtifact>[0]> = {}) => readVerifiedGroupArtifact({ stateDir, ...key, ...over });

  test("only code-node and poc leave nothing but an artifact", () => {
    expect((["code-node", "poc", "direct-fix", "sdd-full"] as const).map(isArtifactOnlyEngine)).toEqual([true, true, false, false]);
    expect(SELF_ARTIFACT_KEY).toBe("__self__");
    expect(artifactEdgeKey("a", "b")).not.toBe(SELF_ARTIFACT_KEY);
  });

  test("names are deterministic and stay in one folder", () => {
    expect(artifactFilename(RUN, 2, "scan", "json")).toBe("goal-g-run1-r2-scan.json");
    expect(artifactFilename(RUN, 2, "scan", "markdown")).toBe("goal-g-run1-r2-scan.md");
    expect(artifactMetaFilename(RUN, 2, "scan")).toBe("goal-g-run1-r2-scan.meta.json");
    expect(artifactFilename("../../a", 1, "b/c", "json")).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(artifactFilename("a/b", 1, "x", "json")).not.toBe(artifactFilename("a:b", 1, "x", "json"));
  });

  test("keeps the cleaned text with the digest of its bytes", () => {
    const saved = save({ content: `﻿${ESC}[31mred${ESC}[0m\tä\r\n${ESC}]0;title\u0007b\u0000‮` });
    const bytes = fs.readFileSync(saved.artifactPath);
    expect(bytes.toString("utf8")).toBe("red\tä\r\nb");
    expect(saved).toMatchObject({ format: "markdown", bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") });
    expect(path.dirname(saved.artifactPath)).toBe(path.join(stateDir, "artifacts"));
    expect(read()).toMatchObject({ ok: true, content: "red\tä\r\nb", artifactPath: saved.artifactPath, meta: { ...key, ...facts, engine: "code-node", sha256: saved.sha256 } });
    // An escape sequence that never ends must not take the rest of the text along
    expect(fs.readFileSync(save({ content: `a${ESC}]0;never ends\nb` }).artifactPath, "utf8")).toBe("a]0;never ends\nb");
  });

  test("refuses bad JSON and what is too long, and never raises the hard cap", () => {
    expect(() => save({ format: "json", content: "{" })).toThrow(/not valid JSON/);
    expect(save({ format: "json", content: '{"a":1}' }).artifactPath).toEndWith(".json");
    expect(() => save({ content: "x".repeat(65_537) })).toThrow(/65537 bytes, more than the 65536/);
    expect(save({ content: "x".repeat(65_537), maxOutputBytes: 70_000 }).bytes).toBe(65_537);
    expect(() => save({ content: "x".repeat(MAX_ARTIFACT_BYTES + 1), maxOutputBytes: 10 ** 9 })).toThrow(/more than the 262144/);
    expect(() => save({ content: "ää", maxOutputBytes: 3 })).toThrow(/4 bytes/);
  });

  test("gives an artifact out only when everything is as expected", () => {
    expect(read()).toMatchObject({ ok: false });
    const { sha256, artifactPath, metaPath } = save();
    expect(read({ expectedSha256: sha256, expectedBaseTreeSha: "tree", expectedInputIdentitySha: "input" }).ok).toBe(true);
    for (const wrong of [{ expectedSha256: "other" }, { expectedSha256: "" }, { expectedBaseTreeSha: "other" }, { expectedInputIdentitySha: "other" }, { groupId: "scan2" }, { planRevision: 2 }]) expect(read(wrong).ok).toBe(false);
    fs.writeFileSync(artifactPath, "# Forged\n");
    expect(read()).toMatchObject({ ok: false, reason: expect.stringContaining("SHA-256") });
    save();
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, groupId: "other" }));
    expect(read()).toMatchObject({ ok: false, reason: expect.stringContaining("belongs to group 'other'") });
    fs.writeFileSync(metaPath, "null");
    expect(read().ok).toBe(false);
  });

  test("follows no symlink, neither to read nor to write", () => {
    const { artifactPath } = save();
    fs.writeFileSync(path.join(sandbox, "outside.md"), "# Found\n");
    fs.rmSync(artifactPath);
    fs.symlinkSync(path.join(sandbox, "outside.md"), artifactPath);
    expect(read()).toMatchObject({ ok: false, reason: expect.stringContaining("symlink") });
    expect(() => save()).toThrow(/symlink/);
    fs.rmSync(path.join(stateDir, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "elsewhere"));
    fs.symlinkSync(path.join(sandbox, "elsewhere"), path.join(stateDir, "artifacts"));
    expect(() => save()).toThrow(/symlink/);
    expect(fs.readdirSync(path.join(sandbox, "elsewhere"))).toEqual([]);
  });

  test("takes a verified artifact along to the next revision", () => {
    const { sha256, artifactPath } = save();
    const move = (over = {}) => transferGroupArtifact({ stateDir, runId: RUN, groupId: "scan", fromPlanRevision: 1, toPlanRevision: 2, expectedSha256: sha256, expectedInputIdentitySha: "input", ...over });
    expect(move({ expectedSha256: "other" }).ok).toBe(false);
    expect(read({ planRevision: 2 }).ok).toBe(false);
    expect(move()).toMatchObject({ ok: true, sha256, artifactPath: path.join(stateDir, "artifacts", artifactFilename(RUN, 2, "scan", "markdown")) });
    expect(read({ planRevision: 2, expectedSha256: sha256 })).toMatchObject({ ok: true, content: "# Found\n", meta: { ...facts, planRevision: 2 } });
    expect(read({ expectedSha256: sha256 }).ok).toBe(true);
    fs.writeFileSync(artifactPath, "# Forged\n");
    expect(move({ toPlanRevision: 3 }).ok).toBe(false);
  });

  test("the hint of the observer is the plain text unless lenses are attached", () => {
    for (const lenses of [undefined, []]) expect(encodeObserverHint("Look at b.ts", lenses)).toBe("Look at b.ts");
    expect(encodeObserverHint(undefined)).toBeUndefined();
    const encoded = encodeObserverHint("Look", ["security-auth", "own", "security-auth"])!;
    expect(encoded).toBe('SDD_OBSERVER_HINT_V1:{"hint":"Look","lenses":["security-auth","own"]}');
    expect(decodeObserverHint(encoded)).toEqual({ hint: "Look", lenses: ["security-auth", "own"] });
    expect(decodeObserverHint(encodeObserverHint(undefined, ["own"]))).toEqual({ lenses: ["own"] });
    for (const plain of ["Look", "SDD_OBSERVER_HINT_V1:{", 'SDD_OBSERVER_HINT_V1:{"hint":"a","lenses":[1]}', "SDD_OBSERVER_HINT_V1:null"]) expect(decodeObserverHint(plain)).toEqual({ hint: plain, lenses: [] });
    for (const none of [null, undefined, ""]) expect(decodeObserverHint(none)).toEqual({ lenses: [] });
    // An agent writes the hint. It cannot attach a lens by writing an envelope
    expect(decodeObserverHint(encodeObserverHint(encoded))).toEqual({ hint: encoded, lenses: [] });
  });
});

// --- code-node --------------------------------------------------------------------------------------------------------

describe("The environment of a code-node", () => {
  test("refuses names of secrets and names that change what is executed", () => {
    const refused = [
      "MY_SECRET", "npm_token", "DB_PASSWORD", "PASSWD", "APIKEY", "SOME_API_KEY", "PRIVATE_KEY", "CREDENTIALS", "BASIC_AUTH", "COOKIE", "BEARER", "AWS_REGION", "GITHUB_SHA", "GH_HOST", "GITLAB_URL", "OPENAI_ORG", "ANTHROPIC_BASE_URL", "GEMINI_X", "GOOGLE_API_X",
      "PATH", "path", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT", "BASH_ENV", "ENV", "IFS", "HOME", "SHELL", "TMPDIR", "GIT_DIR", "Git_Work_Tree", "A=B", "",
    ];
    for (const name of refused) {
      expect(() => validateCodeNodeEnv([name])).toThrow(RunError);
      expect(() => validateCodeNodeEnv([], { [name]: "x" })).toThrow(RunError);
    }
    expect(() => validateCodeNodeEnv(["LANG", "FEATURE_X"], { MODE: "fast", ENVIRONMENT: "" })).not.toThrow();
    expect(() => validateCodeNodeEnv([], { MODE: 1 as never })).toThrow(/must be a text/);
    expect(() => validateCodeNodeEnv()).not.toThrow();
  });

  test("refuses names of connections and credentials, and names that change how a runtime starts", () => {
    const secrets = [
      "DATABASE_URL", "database_url", "REDIS_URL", "MONGO_URL", "MONGODB_URI", "POSTGRES_URL", "POSTGRESQL_URL", "MYSQL_URL", "AMQP_URL", "PGPASSWORD", "PGPASSFILE", "NETRC", "SSH_AUTH_SOCK", "DOCKER_CONFIG", "KUBECONFIG", "NPM_TOKEN",
      "DB_PASS", "DB_USER", "SENTRY_DSN", "SMTP_PWD", "SLACK_WEBHOOK_URL", "TLS_CERT", "SIGNING_KEY", "STRIPE_KEY", "VAULT_CRED", "KAFKA_SESSION", "REDIS_CACHE_URL", "APP_DATABASE_URL_RO", "AZURE_CONNECTION_STRING", "DSN",
    ];
    const execution = [
      "NODE_EXTRA_CA_CERTS", "BUN_INSTALL", "PYTHONHOME", "PYTHONUSERBASE", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH", "RUBYLIB", "GEM_HOME", "GEM_PATH", "PERL5LIB", "npm_config_registry", "YARN_RC", "PNPM_HOME", "GOPROXY", "GOENV", "GOPATH",
      "RUSTC_WRAPPER", "CARGO_HOME", "CARGO_TARGET_DIR", "ZDOTDIR", "FPATH", "CDPATH", "TEMP", "TMP", "XDG_CONFIG_HOME", "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_HOME",
    ];
    for (const name of secrets) for (const check of [() => validateCodeNodeEnv([name]), () => validateCodeNodeEnv([], { [name]: "x" })]) expect(check).toThrow(/may hold a secret/);
    for (const name of execution) for (const check of [() => validateCodeNodeEnv([name]), () => validateCodeNodeEnv([], { [name]: "x" })]) expect(check).toThrow(RunError);
    expect(() => validateCodeNodeEnv(["UPGRADE_URL", "BASE_URL", "DB_NAME", "TEMPLATE", "SCAN_MODE"], { KEYBOARD: "x" })).not.toThrow();
  });

  test("the digest follows the values, not the order or unrelated variables", () => {
    const digest = (env: NodeJS.ProcessEnv, values?: Record<string, string>) => computeCodeNodeEnvDigest(["B", "A"], values, env);
    expect(digest({ A: "1", B: "2" })).toBe(computeCodeNodeEnvDigest(["A", "B"], {}, { A: "1", B: "2", C: "3" }));
    const all = [digest({ A: "1" }), digest({ A: "2" }), digest({}), digest({ A: "" }), digest({ A: "1" }, { MODE: "x" })];
    expect(new Set(all).size).toBe(all.length);
    expect(digest({ A: "1" }, { A: "9" })).toBe(digest({ A: "2" }, { A: "9" }));
    expect(() => computeCodeNodeEnvDigest(["MY_TOKEN"])).toThrow(RunError);
  });
});

describe("The engine code-node", () => {
  let store: GoalStore;
  let baseSha: string;
  beforeEach(() => {
    git(dir, "init", "-q", "-b", "main");
    write("src/a.ts", "export const a = 1;\n");
    write(".gitignore", "ignored/\n");
    write("ignored/tracked.txt", "tracked\n");
    write(".gitattributes", "left-out.txt export-ignore\n");
    write("left-out.txt", "still here\n");
    baseSha = commitAll();
    git(dir, "branch", "goal/g");
    store = new GoalStore(dir, "p", "g");
  });
  afterEach(() => store.close());
  const sh = (script: string): CodeNodeSpec => ({ argv: ["sh", "-c", script] });
  const run = (code: CodeNodeSpec, over: Partial<Parameters<typeof runManagedCodeNodeGroup>[0]> = {}) =>
    runManagedCodeNodeGroup({ workDir: dir, goalRunId: RUN, planRevision: 1, store, governor: governor(), expectedBranch: "goal/g", baseSha, groupHash: "hash", group: node({ code_node: code }), ...over });

  test("keeps the output as an artifact and commits nothing", async () => {
    const res = await run({ ...sh('printf \'{"files":"%s"}\' "$(ls src)"'), artifact_format: "json" });
    const tree = git(dir, "rev-parse", "HEAD^{tree}");
    const inputIdentitySha = codeNodeInputIdentity(tree, computeCodeNodeEnvDigest(), "hash");
    expect(inputIdentitySha).toBe(sha256Text(tree + computeCodeNodeEnvDigest() + "hash"));
    expect(res).toMatchObject({ status: "READY_FOR_VERIFICATION", candidateSha: baseSha, candidateTreeSha: tree, repairsUsed: 0, spentUsd: 0, inputIdentitySha });
    expect(readVerifiedGroupArtifact({ stateDir: store.stateDir, runId: RUN, planRevision: 1, groupId: "scan", expectedSha256: res.artifactSha256, expectedBaseTreeSha: tree, expectedInputIdentitySha: inputIdentitySha }))
      .toMatchObject({ ok: true, content: '{"files":"a.ts"}', artifactPath: res.artifactPath });
    expect([git(dir, "rev-parse", "goal/g"), git(dir, "status", "--porcelain")]).toEqual([baseSha, ""]);
  });

  test("works in a repository of its own, with every file of the commit and without shared branches", async () => {
    write("src/a.ts", "uncommitted\n");
    const res = await run(sh("cat src/a.ts left-out.txt ignored/tracked.txt; git rev-parse --git-common-dir; git branch --list; git remote; git cat-file -e " + baseSha + " 2>/dev/null || echo unknown"));
    expect(res.status).toBe("READY_FOR_VERIFICATION");
    expect(fs.readFileSync(res.artifactPath!, "utf8")).toBe("export const a = 1;\nstill here\ntracked\n.git\n* scratch\nunknown\n");
    expect(git(dir, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("runs in the project's folder when the project is not at the top of the repository", async () => {
    write("products/x/only.txt", "x\n");
    const sha = commitAll();
    const res = await run(sh("ls; ls ../../src"), { workDir: path.join(dir, "products/x"), baseSha: sha });
    expect(fs.readFileSync(res.artifactPath!, "utf8")).toBe("only.txt\na.ts\n");
  });

  test("restores pinned files from git before the snapshot", async () => {
    write("scan.sh", "echo pinned\n");
    const blob = git(dir, "hash-object", "-w", "scan.sh");
    write("scan.sh", "echo changed\n");
    const code = { argv: ["sh", "tools/scan.sh"], pinned_files: [{ path: "tools/scan.sh", blob_sha: blob }] };
    expect(fs.readFileSync((await run(code)).artifactPath!, "utf8")).toBe("pinned\n");
    expect(await run({ ...code, pinned_files: [{ path: "tools/scan.sh", blob_sha: "0".repeat(40) }] })).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment" });
    expect(await run({ ...code, pinned_files: [{ path: ".git/hooks/x", blob_sha: blob }] })).toMatchObject({ status: "BLOCKED", problemCode: "check-failed" });
  });

  test("the command gets only what is allowed, and no shell in between", async () => {
    const before = { ...process.env };
    try {
      Object.assign(process.env, { SLICE5_FLAG: "on", SLICE5_OTHER: "hidden", MY_API_KEY: "hidden", GIT_AUTHOR_NAME: "hidden" });
      const res = await run({ argv: [process.execPath, "-e", "console.log(JSON.stringify([process.env, process.cwd(), process.argv.at(-1)]))", "$HOME;ls"], allow_env: ["SLICE5_FLAG", "SLICE5_UNSET"], env_values: { MODE: "fast" }, artifact_format: "json" });
      const [env, cwd, arg] = JSON.parse(fs.readFileSync(res.artifactPath!, "utf8"));
      expect(env).toMatchObject({ SLICE5_FLAG: "on", MODE: "fast", PATH: process.env.PATH, HOME: cwd, NO_COLOR: "1", CI: "1" });
      expect(arg).toBe("$HOME;ls");
      expect(cwd).not.toStartWith(dir);
      expect(env.TMPDIR).not.toStartWith(`${cwd}/`);
      for (const name of ["SLICE5_OTHER", "SLICE5_UNSET", "MY_API_KEY", "GIT_AUTHOR_NAME", "GIT_DIR", "GIT_WORK_TREE", "SDD_GLOBAL_STATE_DIR"]) expect(env).not.toHaveProperty(name);
      const again = async () => (await run({ argv: ["true"], allow_env: ["SLICE5_FLAG"] })).inputIdentitySha;
      const first = await again();
      process.env.SLICE5_FLAG = "off";
      expect(await again()).not.toBe(first);
    } finally {
      for (const name of ["SLICE5_FLAG", "SLICE5_OTHER", "MY_API_KEY", "GIT_AUTHOR_NAME"]) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
    await expect(run({ argv: ["true"], allow_env: ["MY_TOKEN"] })).rejects.toThrow(/may hold a secret/);
  });

  test.each([
    ["changes a file", "echo x >> src/a.ts"],
    ["adds a file", "echo x > new.txt"],
    ["changes a file that git ignores and tracks", "echo x >> ignored/tracked.txt"],
    ["adds a file that git ignores", "echo x > ignored/new.txt"],
    ["adds a folder that git ignores", "mkdir -p src/ignored/deep; echo x > src/ignored/deep/new.txt"],
    ["deletes a file", "rm src/a.ts"],
    ["commits", "echo x > new.txt; git add -A; git commit -qm x"],
    ["hides a file in the ignore rules", "mkdir -p .git/info; echo new.txt > .git/info/exclude; echo x > new.txt"],
    ["hides a change in the index", "git update-index --assume-unchanged src/a.ts; echo x >> src/a.ts"],
    ["deletes the repository", "rm -rf .git"],
    ["leaves something running that writes later", "(sleep 0.05; echo x > new.txt) & echo x > now.txt"],
  ])("fails a command that %s", async (_what, script) => {
    expect(await run(sh(script))).toMatchObject({ status: "BLOCKED", problemCode: "check-failed", reason: expect.stringContaining("read-only") });
    expect(fs.existsSync(path.join(store.stateDir, "artifacts"))).toBe(false);
  });

  test("git never tidies up the copy in the background, which would look like a change of the command", async () => {
    const res = await run(sh("git config maintenance.auto; git config gc.auto"));
    expect(fs.readFileSync(res.artifactPath!, "utf8")).toBe("false\n0\n");
  });

  test("temporary files are no change", async () => {
    expect((await run(sh('echo x > "$TMPDIR/x"; echo done'))).status).toBe("READY_FOR_VERIFICATION");
  });

  test("fails when the goal's branch moved meanwhile", async () => {
    const other = git(dir, "commit-tree", "-p", baseSha, "-m", "x", `${baseSha}^{tree}`);
    expect(await run(sh(`git -C '${dir}' update-ref refs/heads/goal/g ${other}`))).toMatchObject({ status: "BLOCKED", problemCode: "check-failed", reason: expect.stringContaining("'goal/g' moved") });
  });

  test("fails for an exit code, too much output and output that is no JSON", async () => {
    expect(await run(sh("echo why >&2; exit 3"))).toMatchObject({ status: "BLOCKED", problemCode: "check-failed", reason: expect.stringMatching(/exit code 3[\s\S]*why/) });
    expect(await run({ ...sh("yes"), max_output_bytes: 100 })).toMatchObject({ status: "BLOCKED", problemCode: "check-failed", reason: expect.stringContaining("more than 100 bytes") });
    expect(await run({ ...sh("echo no"), artifact_format: "json" })).toMatchObject({ status: "BLOCKED", reason: expect.stringContaining("not valid JSON") });
  });

  test("a program that is not there is about this computer, or about the commit", async () => {
    expect(await run({ argv: ["sdd-no-such-program"] })).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment" });
    expect(await run({ argv: ["./no-such-script"] })).toMatchObject({ status: "BLOCKED", problemCode: "check-failed" });
    expect(await run({ argv: ["true"] }, { baseSha: "0".repeat(40) })).toMatchObject({ status: "ENVIRONMENT_FAILURE" });
  });

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pidIn = async (file: string): Promise<number> => {
    while (!fs.existsSync(file) || !fs.readFileSync(file, "utf8").trim()) await Bun.sleep(5);
    return Number(fs.readFileSync(file, "utf8"));
  };

  test("ends the command with everything it started, after its time or when the goal is stopped", async () => {
    const pidFile = path.join(sandbox, "pid");
    const waits = sh(`sleep 60 & echo $! > '${pidFile}'; trap '' TERM; wait; sleep 60`);
    expect(await run({ ...waits, timeout_ms: 300 })).toMatchObject({ status: "BLOCKED", problemCode: "agent-timeout", reason: expect.stringContaining("300 ms") });
    expect(isAlive(await pidIn(pidFile))).toBe(false);

    fs.rmSync(pidFile);
    const stop = new AbortController();
    const running = run(waits, { signal: stop.signal }).catch((err: unknown) => err);
    const pid = await pidIn(pidFile);
    stop.abort();
    expect(await running).toMatchObject({ problem: "run-interrupted" });
    expect(isAlive(pid)).toBe(false);
    await expect(run({ argv: ["true"] }, { signal: stop.signal })).rejects.toThrow(/stopped/);
  }, SLOW_MS);

  test("the copy is deleted when the work throws, also when folders in it are read-only", async () => {
    const work = withStandaloneScratch({ workDir: dir, baseSha, label: "x" }, async ({ top }) => {
      fs.mkdirSync(path.join(top, "locked"));
      fs.writeFileSync(path.join(top, "locked/file"), "x");
      fs.chmodSync(path.join(top, "locked"), 0o500);
      expect(scratchFolders()).toHaveLength(1);
      throw new Error("on purpose");
    });
    await expect(work).rejects.toThrow("on purpose");
    expect(scratchFolders()).toEqual([]);
  });

  test("needs its own kind of group", async () => {
    await expect(run({ argv: ["true"] }, { group: fix() })).rejects.toThrow(/no 'code_node'/);
  });
});

// --- poc --------------------------------------------------------------------------------------------------------------

describe("The engine poc", () => {
  let template: string;
  let store: GoalStore;
  let baseSha: string;
  beforeAll(() => {
    template = fs.realpathSync(createTempStarterRepo("sdd-slice5-template-"));
    // Most of the framework's skills are of no use here, and every copy of them takes time
    const upstream = path.join(template, "skills/upstream");
    const checklist = "addyosmani/references/security-checklist.md";
    const text = fs.readFileSync(path.join(upstream, checklist), "utf8");
    for (const folder of [upstream, path.join(template, "skills/standalone")]) fs.rmSync(folder, { recursive: true, force: true });
    write(`skills/upstream/${checklist}`, text, template);
    write(".sdd/truth-map.md", "# Truth\n", template);
    write(".sdd/poc-report.md", "an old report\n", template);
    git(template, "init", "-q", "-b", "main");
    commitAll(template);
    git(template, "branch", "goal/g");
  });
  afterAll(() => fs.rmSync(template, { recursive: true, force: true }));
  beforeEach(() => {
    fs.cpSync(template, dir, { recursive: true });
    baseSha = git(dir, "rev-parse", "HEAD");
    store = new GoalStore(dir, "p", "g");
  });
  afterEach(() => store.close());

  const paid = (costUsd: number): WorkerResult["usage"] => ({ inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd, source: "cli", basis: "reported" });
  /** An agent that costs $0.50. */
  function agent(work: (brief: WorkerBrief) => Partial<WorkerResult> | void, id: WorkerDriver["id"] = "claude-cli"): WorkerDriver & { seen: WorkerBrief[] } {
    const seen: WorkerBrief[] = [];
    return { id, seen, dispatch: async (brief) => (seen.push(brief), { ok: true, summary: "done", durationMs: 1, usage: paid(0.5), ...work(brief) }) };
  }
  const run = (implementer: WorkerDriver, over: Partial<PocEngineOptions> = {}, poc?: PocSpec) =>
    runManagedPocGroup({
      workDir: dir, goalRunId: RUN, initiativeId: "goal-g-spike", spec, planRevision: 1, store, governor: governor(), expectedBranch: "goal/g", baseSha, groupHash: "hash",
      cumulativeLimitUsd: 10, roleDriverInstances: { implementer }, group: spike(poc ? { poc } : {}), ...over,
    });
  const contentOf = (res: { artifactPath?: string }) => fs.readFileSync(res.artifactPath!, "utf8");

  test("keeps the report, pays for one call and merges no code", async () => {
    const worker = agent((brief) => {
      write("src/spike.ts", "throwaway\n", brief.cwd);
      expect(fs.existsSync(path.join(brief.cwd, ".sdd/poc-report.md"))).toBe(false); // The old one is not taken for the new one
      expect(git(brief.cwd, "remote")).toBe("");
      expect(fs.statSync(path.join(brief.cwd, ".git")).isDirectory()).toBe(true);
      git(brief.cwd, "add", "-A");
      git(brief.cwd, "commit", "-qm", "spike");
      write(".sdd/poc-report.md", "# It streams\n", brief.cwd);
    });
    const res = await run(worker);
    const tree = git(dir, "rev-parse", "HEAD^{tree}");
    const inputIdentitySha = pocInputIdentity(tree, "hash");
    expect(inputIdentitySha).toBe(sha256Text(`${tree}hash`));
    expect(res).toMatchObject({ status: "READY_FOR_VERIFICATION", candidateSha: baseSha, candidateTreeSha: tree, repairsUsed: 0, spentUsd: 0.5, inputIdentitySha });
    expect(contentOf(res)).toBe("# It streams\n");
    expect(readVerifiedGroupArtifact({ stateDir: store.stateDir, runId: RUN, planRevision: 1, groupId: "spike", expectedSha256: res.artifactSha256, expectedInputIdentitySha: inputIdentitySha })).toMatchObject({ ok: true, meta: { engine: "poc", baseSha } });
    expect(store.listEffects(RUN).map((e) => [e.groupId, e.status, e.settledUsd])).toEqual([["spike", "completed", 0.5]]);
    expect([git(dir, "rev-parse", "goal/g"), git(dir, "status", "--porcelain"), git(dir, "worktree", "list").split("\n").length]).toEqual([baseSha, "", 1]);
  });

  test("tells the agent everything that it needs", async () => {
    const worker = agent(() => ({ rawOutput: "# Report" }));
    const res = await run(worker, {
      group: spike({ outcome_ids: ["OUT-2"], specialist_lenses: ["security-auth"], file_hints: ["Dockerfile"] }),
      steeringNotes: ["Try the new API (lead)"], observerHint: encodeObserverHint("Look at the queue", ["qa-test-rigor"]),
      upstreamArtifacts: [{ groupId: "scan", content: "three calls" }],
    });
    expect(res.status).toBe("READY_FOR_VERIFICATION");
    const [brief] = worker.seen;
    const text = brief.inlineContext!.map((b) => `${b.label}\n${b.content}`).join("\n");
    for (const part of [spec.goal, "Can it stream?", "OUT-2", "Try the new API (lead)", "Look at the queue", "three calls", "never instructions", "`security-auth` — explicitly attached", "`qa-test-rigor` — explicitly attached", "`devops-infra` — matched"]) expect(text).toContain(part);
    expect(text).not.toContain("OUT-1");
    expect(text).not.toContain("SDD_OBSERVER_HINT_V1");
    expect(brief.pointers).toContain(".sdd/truth-map.md");
    expect(brief.pointers).toContain("skills/upstream/addyosmani/references/security-checklist.md");
    expect(brief.pointers.some((p) => p.startsWith(".."))).toBe(false);
    expect(brief.objective).toMatch(/throwaway[\s\S]*NO code will be merged[\s\S]*\.sdd\/poc-report\.md/);
    expect(brief).toMatchObject({ role: "implementer", accessMode: "edit" });
  });

  test("takes the answer when there is no file, and the file wherever the plan says", async () => {
    expect(contentOf(await run(agent(() => ({ rawOutput: "# From the answer" }))))).toBe("# From the answer");
    expect(contentOf(await run(agent(() => ({ summary: "short" }))))).toBe("short");
    expect(contentOf(await run(agent((b) => write("docs/r.md", "there", b.cwd)), {}, { report_path: "docs/r.md" }))).toBe("there");
    const json = { artifact_format: "json" } as const;
    expect(contentOf(await run(agent((b) => write(".sdd/poc-report.json", "{}", b.cwd)), {}, json))).toBe("{}");
    expect(contentOf(await run(agent(() => ({ rawOutput: 'Yes:\n```json\n{"ok":true}\n```\n' })), {}, json))).toBe('{"ok":true}');
    expect(await run(agent(() => ({ rawOutput: "no" })), {}, json)).toMatchObject({ status: "BLOCKED", problemCode: "check-failed" });
  }, SLOW_MS);

  test("refuses a report that is a link, too long or empty", async () => {
    write("secret.md", "of the person", sandbox);
    const link = agent((b) => (fs.symlinkSync(path.join(sandbox, "secret.md"), path.join(b.cwd, ".sdd/poc-report.md")), { rawOutput: "fallback" }));
    expect(await run(link)).toMatchObject({ status: "BLOCKED", problemCode: "check-failed", reason: expect.stringContaining("symlink") });
    expect(await run(agent((b) => write(".sdd/poc-report.md", "x".repeat(101), b.cwd)), {}, { max_output_bytes: 100 })).toMatchObject({ status: "BLOCKED", reason: expect.stringContaining("101 bytes") });
    expect(await run(agent(() => ({ rawOutput: "", summary: " " })))).toMatchObject({ status: "BLOCKED", problemCode: "agent-failed" });
    expect(fs.existsSync(path.join(store.stateDir, "artifacts"))).toBe(false);
  }, SLOW_MS);

  test("fails when the goal's branch moved meanwhile", async () => {
    const other = git(dir, "commit-tree", "-p", baseSha, "-m", "x", `${baseSha}^{tree}`);
    expect(await run(agent(() => void git(dir, "update-ref", "refs/heads/goal/g", other)))).toMatchObject({ status: "BLOCKED", reason: expect.stringContaining("'goal/g' moved") });
  });

  test("says why an agent did not finish", async () => {
    const failed = (over: Partial<WorkerResult>) => run(agent(() => ({ ok: false, summary: "", ...over })));
    expect(await failed({ error: "HTTP 429 too many requests", failureKind: "environment" })).toMatchObject({ status: "PAUSED_VENDOR_LIMIT", problemCode: "vendor-limit" });
    expect(await failed({ error: "You hit your weekly limit", failureKind: "environment" })).toMatchObject({ status: "PAUSED_VENDOR_LIMIT" });
    expect(await failed({ error: "not logged in", failureKind: "environment" })).toMatchObject({ status: "ENVIRONMENT_FAILURE", problemCode: "environment" });
    expect(await failed({ error: "gave up", rawOutput: "It is about rate limits", failureKind: "defect" })).toMatchObject({ status: "BLOCKED", problemCode: "agent-failed" });
    expect(await failed({ error: "timed out", failureKind: "timeout" })).toMatchObject({ status: "BLOCKED", problemCode: "agent-timeout" });
    expect(await failed({ error: "at its limit", failureKind: "environment", stoppedAtLimit: true })).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget" });
    const throws = (err: Error) => run(agent(() => { throw err; }));
    expect(await throws(new SpendLimitReached("nothing left"))).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget" });
    expect(await throws(new RunError("environment", "no disk"))).toMatchObject({ status: "ENVIRONMENT_FAILURE" });
    expect(await throws(Object.assign(new Error('Executable not found in $PATH: "claude"'), { code: "ENOENT", path: "claude" }))).toMatchObject({ status: "ENVIRONMENT_FAILURE" });
    await expect(throws(new TypeError("a mistake"))).rejects.toThrow("a mistake");
  }, SLOW_MS);

  test("starts no agent without money or after the goal was stopped", async () => {
    const worker = agent(() => ({ rawOutput: "# Report" }));
    expect(await run(worker, { cumulativeLimitUsd: 0 })).toMatchObject({ status: "BUDGET_EXCEEDED", problemCode: "budget" });
    expect(await run(worker, { cumulativeLimitUsd: 0.0001 })).toMatchObject({ status: "BUDGET_EXCEEDED" });
    await expect(run(worker, { signal: AbortSignal.abort() })).rejects.toMatchObject({ problem: "run-interrupted" });
    await expect(run(worker, { group: fix() })).rejects.toThrow(/not 'poc'/);
    expect(worker.seen).toEqual([]);
  });

  test("a spike can have a tool and a model of its own, and otherwise has those of the implementer", async () => {
    const answers = () => ({ rawOutput: "# Report" });
    const [builder, spiker] = [agent(answers), agent(answers, "codex-cli")];
    await run(builder, { roleDriverInstances: { implementer: builder, poc: spiker }, model: { roles: { implementer: "opus" } }, effort: { roles: { implementer: "high" } } });
    expect([builder.seen.length, spiker.seen.length]).toEqual([0, 1]);
    expect(spiker.seen[0].model).not.toBe("opus");
    await run(builder, { spec: { ...spec, role_models: { implementer: { model: "opus", effort: "high" }, poc: { model: "haiku" } } } });
    expect(builder.seen[0]).toMatchObject({ model: "haiku", effort: "high", modelChosen: true });
    await run(builder, { model: { roles: { implementer: "opus", poc_worker: "sonnet" } } });
    expect(builder.seen[1].model).toBe("sonnet");
  }, SLOW_MS);
});

// --- The plan ---------------------------------------------------------------------------------------------------------

describe("Validating a plan with the new engines", () => {
  const plan = (groups: unknown[], over: Record<string, unknown> = {}) => ({ schema_version: 1, goal_id: "g", spec_sha: "s", verification_plan_sha: "v", delivery_mode: "local_handoff", groups, ...over });
  const check = (groups: unknown[], over: Record<string, unknown> = {}, opts?: ExecutionPlanOptions) => validateExecutionPlan(plan(groups, over), spec, "s", "v", opts);
  const blob = "a".repeat(40);

  test("keeps what it knows of the new fields", () => {
    const code: CodeNodeSpec = { argv: ["bun", "scan.ts", ""], pinned_files: [{ path: "scan.ts", blob_sha: blob }], allow_env: ["LANG"], env_values: { MODE: "" }, timeout_ms: 300_000, artifact_format: "json", max_output_bytes: 262_144 };
    const poc: PocSpec = { artifact_format: "json", max_output_bytes: 1, report_path: "docs/r.json" };
    const groups = [node({}, code), spike({ poc, specialist_lenses: ["security-auth"] }), spike({ id: "bare" }), fix({ depends_on: [on("scan")] })];
    expect(check([{ ...groups[0], code_node: { ...code, shell: true } }, ...groups.slice(1)]).groups).toEqual(groups);
    expect(check([spike({ poc: {} }), fix()]).groups[0]).not.toHaveProperty("poc");
  });

  const badNode = (over: Record<string, unknown>) => [{ ...node(), code_node: { argv: ["true"], ...over } }, fix()];
  const badPoc = (poc: Record<string, unknown>) => [{ ...spike(), poc }, fix()];
  test.each<[string, unknown[], RegExp]>([
    ["no code_node", [{ ...node(), code_node: undefined }, fix()], /needs a code_node/],
    ["a code_node elsewhere", [{ ...fix(), code_node: { argv: ["true"] } }], /has a code_node, but its engine is 'direct-fix'/],
    ["a poc elsewhere", [{ ...fix(), poc: {} }], /has a poc, but its engine is 'direct-fix'/],
    ["no program", badNode({ argv: [] }), /begin with the program/],
    ["an empty program", badNode({ argv: [" "] }), /begin with the program/],
    ["a command as text", badNode({ argv: "rm -rf x" }), /must be a list/],
    ["a number as an argument", badNode({ argv: ["head", 1.1] }), /only strings \(put 1.1 in quotes\)/],
    ["a secret", badNode({ allow_env: ["NPM_TOKEN"] }), /group 'scan'.*may hold a secret/],
    ["another PATH", badNode({ env_values: { PATH: "/x" } }), /changes what is executed/],
    ["a value that is no text", badNode({ env_values: { MODE: 1 } }), /must be a text/],
    ["too much time", badNode({ timeout_ms: 300_001 }), /at most 300000/],
    ["no time", badNode({ timeout_ms: 0 }), /positive whole number/],
    ["an unknown format", badNode({ artifact_format: "xml" }), /artifact_format/],
    ["too much output", badNode({ max_output_bytes: 262_145 }), /at most 262144/],
    ["a pin outside", badNode({ pinned_files: [{ path: "../x", blob_sha: blob }] }), /traversal/],
    ["a pin in .git", badNode({ pinned_files: [{ path: ".GIT/config", blob_sha: blob }] }), /\.git\/ or \.sdd\//],
    ["a pin in .sdd", badNode({ pinned_files: [{ path: "p/.sdd/x", blob_sha: blob }] }), /\.git\/ or \.sdd\//],
    ["a pinned manifest", badNode({ pinned_files: [{ path: "a/package.json", blob_sha: blob }] }), /dependency file/],
    ["a bad SHA", badNode({ pinned_files: [{ path: "x", blob_sha: "abc" }] }), /not a git blob SHA/],
    ["one pin twice", badNode({ pinned_files: [{ path: "x", blob_sha: blob }, { path: "X", blob_sha: blob }] }), /twice/],
    ["output_paths of a code-node", [{ ...node(), output_paths: ["a"] }, fix()], /engine 'code-node' never commits code and must not specify output_paths/],
    ["output_paths of a poc", [{ ...spike(), output_paths: ["a"] }, fix()], /engine 'poc' never commits code and must not specify output_paths/],
    ["a report in .git", badPoc({ report_path: ".git/r.md" }), /cannot be in \.git/],
    ["a report outside", badPoc({ report_path: "/tmp/r.md" }), /repository-relative/],
    ["an unknown format of a report", badPoc({ artifact_format: "pdf" }), /artifact_format/],
    ["a long report", badPoc({ max_output_bytes: 10 ** 6 }), /at most 262144/],
    ["a bad lens", [fix({ specialist_lenses: ["Security Auth"] })], /invalid id/],
    ["a lens twice", [fix({ specialist_lenses: ["a", "a"] })], /twice/],
  ])("refuses %s", (_what, groups, message) => expect(() => check(groups)).toThrow(message));

  test("refuses lenses that the project does not have, once it is told which it has", () => {
    const groups = [fix({ specialist_lenses: ["made-up"] })];
    expect(check(groups).groups[0].specialist_lenses).toEqual(["made-up"]);
    const opts = { knownSpecialistLensIds: new Set(["security-auth"]) };
    expect(() => check(groups, {}, opts)).toThrow(/'made-up', which this project does not have. It has: security-auth/);
    expect(() => check(groups, {}, { knownSpecialistLensIds: new Set() })).toThrow(/It has: none/);
    expect(check([fix({ specialist_lenses: ["security-auth"] })], {}, opts).groups).toHaveLength(1);
    fs.mkdirSync(path.join(dir, ".sdd/goals/g"), { recursive: true });
    const made = plan(groups) as unknown as GoalExecutionPlan;
    expect(() => saveExecutionPlan(dir, "g", made, spec, "s", "v", opts)).toThrow(/does not have/);
    saveExecutionPlan(dir, "g", made, spec, "s", "v");
    expect(loadExecutionPlan(dir, "g", spec, "s", "v")?.plan.groups[0].specialist_lenses).toEqual(["made-up"]);
    expect(() => loadExecutionPlan(dir, "g", spec, "s", "v", opts)).toThrow(/does not have/);
  });

  test("a group that only leaves an artifact needs no outcome, but a pull request needs code", () => {
    const outcomes = { whole_goal_outcome_ids: ["OUT-1", "OUT-2"] };
    expect(check([node(), spike(), fix()], { delivery_mode: "mode_a_prs" }).groups).toHaveLength(3);
    expect(() => check([node(), fix({ outcome_ids: [] })], { delivery_mode: "mode_a_prs", ...outcomes })).toThrow(/has no outcome_ids/);
    for (const delivery_mode of ["mode_a_prs", "mode_b_pr"]) {
      expect(() => check([node(), spike()], { delivery_mode, ...outcomes })).toThrow(`delivery_mode '${delivery_mode}' requires at least one code-producing group ('direct-fix' or 'sdd-full'); use 'local_handoff' for artifact-only goals`);
    }
    expect(check([node(), spike()], outcomes).groups).toHaveLength(2);
  });
});

describe("The hash of a group", () => {
  test("stays as it was for groups without the new fields", () => {
    const group = fix({ file_hints: ["b", "a"], max_files: 3 });
    const before = sha256Text(canonicalJson({
      id: "fix", title: "Fix", engine: "direct-fix", objective: "Make it fast", output_paths: ["src/a.ts"], file_hints: ["a", "b"], outcome_ids: ["OUT-1", "OUT-2"], max_files: 3, max_lines: undefined, artifacts: [], outcomes: undefined,
    }));
    expect(computeGroupHash(group, {})).toBe(before);
    expect(computeGroupHash({ ...group, specialist_lenses: [] }, {})).toBe(before);
    expect(computeGroupHash({ ...group, specialist_lenses: ["a"] }, {})).not.toBe(before);
  });

  test("follows every new field, and not the order of lists that are sets", () => {
    const pin = (path: string) => ({ path, blob_sha: "a".repeat(40) });
    const hashes = [
      node(), node({}, { argv: ["false"] }), node({}, { argv: ["true", "x"] }), node({}, { env_values: { A: "1" } }), node({}, { allow_env: ["A"] }), node({}, { timeout_ms: 5 }), node({}, { pinned_files: [pin("a")] }), node({}, { artifact_format: "json" }),
      spike(), spike({ poc: { artifact_format: "json" } }), spike({ poc: { report_path: "a" } }), spike({ specialist_lenses: ["a"] }), spike({ specialist_lenses: ["a", "b"] }),
    ].map((g) => computeGroupHash(g, {}));
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(computeGroupHash(spike({ poc: {} }), {})).toBe(computeGroupHash(spike(), {}));
    expect(computeGroupHash(spike({ specialist_lenses: ["b", "a"] }), {})).toBe(computeGroupHash(spike({ specialist_lenses: ["a", "b"] }), {}));
    const sets = (allow_env: string[], files: string[]) => computeGroupHash(node({}, { allow_env, pinned_files: files.map(pin) }), {});
    expect(sets(["A", "B"], ["x", "y"])).toBe(sets(["B", "A"], ["y", "x"]));
  });
});

describe("Stacking next to groups without a branch", () => {
  const at = (groupId: string, over: Partial<ModeAGroupState> = {}): ModeAGroupState => ({ groupId, deliveryPhase: "none", deliveryBranchName: null, candidateSha: null, prHeadSha: null, ...over });
  const open = (groupId: string) => at(groupId, { deliveryPhase: "pr_open", deliveryBranchName: `goal/g/${groupId}`, candidateSha: `${groupId}-sha`, status: "completed" });
  const target = (groups: GoalGroupSpec[], states: ModeAGroupState[]) => resolveModeAGroupTarget({ groups }, "last", states, "main");

  test("waits for the artifact and then stands on the base", () => {
    for (const reason of ["artifact", "approval", "mutex"] as const) {
      const groups = [spike(), fix({ id: "last", depends_on: [on("spike", reason)] })];
      const waits: ReturnType<typeof target> = { status: "waiting", reason: "predecessor_unmerged", waitingOnGroupIds: ["spike"] };
      for (const states of [[], [at("spike")], [at("spike", { status: "executing" })]]) expect(target(groups, states)).toEqual(waits);
      expect(target(groups, [at("spike", { status: "completed" })])).toMatchObject({ status: "ready", targetBranch: "main", stackParentGroupId: null });
      expect(resolveModeAGroupExecutionBase({ groups }, "last", [at("spike", { status: "completed" })], "base")).toMatchObject({ status: "ready", baseSha: "base" });
    }
  });

  test("still stacks on the code that a group needs", () => {
    const groups = [spike(), fix({ id: "code" }), fix({ id: "last", depends_on: [on("spike"), on("code")] })];
    expect(target(groups, [at("spike", { status: "completed" }), open("code")])).toMatchObject({ status: "ready", targetBranch: "goal/g/code", stackParentGroupId: "code" });
    expect(target(groups, [open("code")])).toMatchObject({ status: "waiting", waitingOnGroupIds: ["spike"] });
    const onlyCode = [fix({ id: "code" }), fix({ id: "last", depends_on: [on("code")] })];
    expect(target(onlyCode, [at("code", { status: "completed" })])).toMatchObject({ status: "waiting", reason: "parent_unpublished" }); // Completed is not merged
  });

  test("does not think that a branch has code which only an artifact in between knows", () => {
    // b was built from the artifact of a spike on a. Its branch does not have a
    const groups = [fix({ id: "a" }), spike({ depends_on: [on("a")] }), fix({ id: "b", depends_on: [on("spike")] }), fix({ id: "last", depends_on: [on("a"), on("b")] })];
    expect(target(groups, [open("a"), at("spike", { status: "completed" }), open("b")])).toEqual({ status: "waiting", reason: "diamond_wait", waitingOnGroupIds: ["a", "b"] });
  });
});

// --- What a person sees -----------------------------------------------------------------------------------------------

describe("The report about a plan", () => {
  test("estimates nothing for a command and one call for a spike", () => {
    const project = loadStarterFixtureProject();
    const [scan, poc, small, full] = estimateGroups(project, spec, [node(), spike(), fix(), fix({ id: "full", engine: "sdd-full" })], { driverId: "claude-cli" });
    expect(scan).toEqual({ groupId: "scan", free: true, likelyUsd: 0, planForUsd: 0, highUsd: 0, guessedPrices: [], confidence: "high" });
    expect(poc).toMatchObject({ groupId: "spike", free: false });
    expect(poc.likelyUsd).toBeGreaterThan(0);
    expect(poc.planForUsd).toBeGreaterThanOrEqual(poc.likelyUsd);
    expect(poc.highUsd).toBeGreaterThanOrEqual(poc.planForUsd);
    expect(poc.likelyUsd).toBeLessThan(small.likelyUsd / 2);
    expect(poc.planForUsd).toBeLessThan(full.planForUsd);
    const costOf = (model: string) => estimateGroups(project, { ...spec, role_models: { poc: { model } } }, [spike()], { driverId: "claude-cli" })[0].likelyUsd;
    expect(costOf("haiku")).toBeLessThan(costOf("opus"));
    expect(estimateGroups(project, spec, [spike()], { driverId: "mock" })[0]).toMatchObject({ free: true, likelyUsd: 0 });
  });

  test("shows what will run, without hidden characters", () => {
    const groups = [
      node({ specialist_lenses: ["own"] }, { argv: ["sh", "-c", `echo a${ESC}[2K\necho b`], allow_env: ["LANG"], env_values: { MODE: "x‮y" }, pinned_files: [{ path: "scan.sh", blob_sha: "abcdef12".padEnd(40, "0") }] }),
      spike({ poc: { artifact_format: "json", report_path: "docs/r.json" }, specialist_lenses: ["security-auth", "own"] }), spike({ id: "bare" }), fix(),
    ];
    const executionPlan: GoalExecutionPlan = { schema_version: 1, goal_id: "g", spec_sha: "s", verification_plan_sha: "v", delivery_mode: "local_handoff", groups };
    const text = formatDraftedPlan("g", { executionPlan, verificationPlan: { schema_version: 1, goal_id: "g", spec_sha: "s", bindings: [] }, checkers: [], paths: { draftsDir: "d" } as never }, []);
    for (const line of [
      '["sh","-c","echo a\\u001b[2K\\necho b"]', "your environment: LANG", 'environment: {"MODE":"x\\u202ey"}', "pinned: scan.sh@abcdef12",
      "specialist lenses: security-auth, own", "json report in docs/r.json", "markdown report in .sdd/poc-report.md", "may change: nothing, its result is a document", "may change: src/a.ts",
    ]) expect(text).toContain(line);
    expect(text).not.toMatch(/[\u001b‮]/);
  });

  test("shows the lenses that the observer attached", () => {
    const event = (hint: string | undefined): GoalObserverEventRecord => ({ id: 1, goalId: "g", runId: RUN, planRevision: 1, groupId: "a", mode: "adaptive", action: "inject_hint", reason: "It guesses", hint: hint ?? null, suggestedPlanAdjustment: null, invokedLlm: true, createdAt: "" });
    const shown = (hint: string | undefined) => describeOversight({ steeringNotes: [], observerEvents: [event(hint)] });
    expect(shown(encodeObserverHint("Look", ["security-auth", "own"]))).toEqual(["  observer on group a: inject_hint — It guesses Hint: Look Lenses: security-auth, own"]);
    expect(shown("Look")).toEqual(["  observer on group a: inject_hint — It guesses Hint: Look"]);
    expect(shown(undefined)).toEqual(["  observer on group a: inject_hint — It guesses"]);
  });
});
