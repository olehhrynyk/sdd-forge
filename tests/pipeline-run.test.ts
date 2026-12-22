import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runPipeline } from "../src/pipeline-run.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

let repo: string;
let product: string;
beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-pipeline-")));
  product = path.join(repo, "data-products/shop/orders");
  write(".sdd/config.yaml", "project:\n  id: Shop Orders\n");
  tools('echo new > data/out.csv');
  write("data/out.csv", "old\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\nignored/\n__pycache__/\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "baseline");
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

const write = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(product, rel)), { recursive: true });
  fs.writeFileSync(path.join(product, rel), content);
};
const read = (rel: string) => fs.readFileSync(path.join(product, rel), "utf8");
const tools = (command: string, outputs: string[] = []) =>
  write(".sdd/tools.yaml", JSON.stringify({ version: "0.1.0", capabilities: { pipeline_runner: { kind: "cli", stages: [], command, outputs } } }));
const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: repo }).stdout.toString().trimEnd();
const onBranch = (branch: string | null, file: string) => git("show", `${branch}:data-products/shop/orders/${file}`);
const worktrees = () => git("worktree", "list").split("\n").length;

describe("sdd pipeline", () => {
  test("keeps each run on a branch of its own, and changes nothing in the folder it was started from", async () => {
    write("src/wip.ts", "wip\n");
    const events: string[] = [];
    const runs = await Promise.all([runPipeline(product, { onEvent: (e) => events.push(e) }), runPipeline(product, { command: "echo other > data/out.csv" })]);
    expect(runs.map((r) => [r.exitCode, r.files, r.folder])).toEqual([[0, ["data/out.csv"], undefined], [0, ["data/out.csv"], undefined]]);
    expect(runs[0].branch).toMatch(/^run\/shop-orders-\d{8}-\d{4}-[0-9a-f]{4}$/);
    expect(runs.map((r) => onBranch(r.branch, "data/out.csv"))).toEqual(["new", "other"]);
    expect(events[0]).toContain("your uncommitted data-products/shop/orders/src/wip.ts");
    expect(read("data/out.csv")).toBe("old\n");
    expect(git("branch", "--show-current")).toBe("main");
    expect(worktrees()).toBe(1);
  });

  test("goes on from an earlier run, and leaves no branch when nothing changed", async () => {
    const first = await runPipeline(product);
    const second = await runPipeline(product, { command: "cat data/out.csv > data/copy.csv", from: first.branch! });
    expect(onBranch(second.branch, "data/copy.csv")).toBe("new");
    expect(await runPipeline(product, { command: "true" })).toEqual({ exitCode: 0, branch: null, files: [] });
    expect(git("branch", "--list", "run/*").split("\n")).toHaveLength(2);
    expect(worktrees()).toBe(1);
    await expect(runPipeline(product, { from: "nope" })).rejects.toThrow("No branch or commit 'nope'");
  });

  test("a failed run keeps what it wrote, and says so in the commit", async () => {
    const res = await runPipeline(product, { command: "echo half > data/out.csv; exit 3" });
    expect(res).toMatchObject({ exitCode: 3, files: ["data/out.csv"] });
    expect(git("log", "-1", "--format=%B", res.branch!)).toMatch(/Exit code 3, \d+ s\. Started from main \([0-9a-f]{7}\)\./);
  });

  test("ignored results are kept too: on the branch when declared, otherwise with the folder", async () => {
    const command = "mkdir -p ignored __pycache__; echo 1 > ignored/a.parquet; echo 1 > __pycache__/x.pyc";
    const loose = await runPipeline(product, { command });
    expect(loose.notKept).toContain("git ignores ignored/. List them as outputs");
    expect(fs.existsSync(path.join(loose.folder!, "ignored/a.parquet"))).toBe(true);

    tools(command, ["ignored/", "never-written/"]);
    const declared = await runPipeline(product);
    expect(declared).toMatchObject({ files: ["ignored/a.parquet"] });
    expect(declared.folder).toBeUndefined();
    expect(onBranch(declared.branch, "ignored/a.parquet")).toBe("1");
  });

  test("lends the run its .env files, and never commits them or a password", async () => {
    write(".env", "TOKEN=from-env-file\n");
    const res = await runPipeline(product, { command: ". ./.env; echo $TOKEN > data/out.csv" });
    expect(onBranch(res.branch, "data/out.csv")).toBe("from-env-file");
    expect(git("ls-tree", "-r", "--name-only", res.branch!)).not.toContain(".env");

    const key = "AKIA" + "IOSFODNN7EXAMPLE";
    const leaked = await runPipeline(product, { command: `echo ${key} > data/out.csv` });
    expect(leaked.notKept).toContain("Not committed, it contains secrets");
    expect(fs.existsSync(path.join(leaked.folder!, "data/out.csv"))).toBe(true);
    const shown = await runPipeline(product, { command: `KEY=${key}; echo 1 > data/out.csv` });
    expect(git("log", "-1", "--format=%B", shown.branch!)).not.toContain(key);
  });

  test("the command reports the branch and passes on the exit code", () => {
    const sdd = (...args: string[]) => {
      const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "pipeline", ...args], { cwd: product });
      return { code: proc.exitCode, out: `${proc.stdout}${proc.stderr}` };
    };
    expect(sdd()).toMatchObject({ code: 0, out: expect.stringMatching(/1 changed file\(s\) kept on run\/shop-orders-/) });
    expect(sdd("exit 4")).toMatchObject({ code: 4, out: expect.stringContaining("The pipeline failed (exit code 4)") });
    expect(sdd("--frm", "x").out).toContain("Did you mean '--from'?");
  });
});
