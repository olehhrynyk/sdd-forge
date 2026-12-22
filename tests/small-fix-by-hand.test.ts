import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { finishFix } from "../src/fix-finish.ts";
import { listOpenFixes, startFix } from "../src/fix.ts";
import { initInitiative, loadProject, resolveContextRelPath } from "../src/loader.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";
import { git, goodFix, makeRepo, read, removeTempDirs, run, write } from "./helpers/small-fix.ts";

afterEach(removeTempDirs);

describe("A small fix made in a session", () => {
  test("closes only when something changed and the tests pass, and records who did it", async () => {
    const dir = makeRepo();
    const { id } = startFix(dir, { what: "Totals drop half a cent" });
    expect((await finishFix(dir, { actor: "Ann" })).problems).toEqual(["Nothing changed since this fix was opened."]);

    write(dir, "src/total.ts", "export const total = () => 0;\n");
    const broken = await finishFix(dir, { actor: "Ann" });
    expect(broken.ok).toBe(false);
    expect(broken.problems[0]).toContain("'bun run test' failed");
    expect(listOpenFixes(dir)).toHaveLength(1);

    git(dir, "checkout", "--", "src/total.ts");
    goodFix(dir);
    write(dir, "src/unrelated.ts", "export {};\n");
    const done = await finishFix(dir, { actor: "Ann", files: ["total.ts", "../tests/total.test.ts"] }, path.join(dir, "src"));
    expect(done).toMatchObject({ id, ok: true, files: ["src/total.ts", "tests/total.test.ts"] });
    const { context } = loadProject(dir, { initiativeId: id });
    expect(context.stage.current).toBe("done");
    expect(context.gates.gate_5_review.status).toBe("skipped");
    expect(read(dir, `.sdd/audit/${id}.tsv`)).toContain("\tAnn\tsdd fix --done\tPASS\t");
  });

  test("asks which fix is meant when several are open", async () => {
    const dir = makeRepo();
    startFix(dir, { what: "ABC-1: First" });
    startFix(dir, { what: "ABC-2: Second" });
    await expect(finishFix(dir, { actor: "Ann" })).rejects.toThrow(/Which fix.*\n.*abc-1: ABC-1: First\n.*abc-2/);
    await expect(finishFix(dir, { actor: "Ann", id: "ABC-3" })).rejects.toThrow("No open fix 'ABC-3'");
  });
});

describe("Ids of fixes and initiatives", () => {
  test("ticket keys work as typed and stay readable in titles", () => {
    const dir = makeRepo();
    const open = (what: string, id?: string) => startFix(dir, { what, id });
    expect(open("[SHOP-7] Wrong label")).toMatchObject({ id: "shop-7", title: "SHOP-7: Wrong label" });
    expect(open("Wrong label", "SHOP-8")).toMatchObject({ id: "shop-8", title: "SHOP-8: Wrong label" });
    expect(open("UTF-8 names break the export")).toMatchObject({ id: "fix-utf-8-names-break-the-export", title: "UTF-8 names break the export" });
    expect(open("Сума округлена неправильно").id).toBe("fix");
    expect(() => open("Again", "SHOP-8")).toThrow(/'SHOP-8' is already open/);
    expect(() => startFix(dir, { what: "x", files: ["../other/a.ts"] })).toThrow(/outside this project/);

    expect(initInitiative(dir, { id: "DATA-42", title: "Refunds" })).toMatchObject({ id: "data-42", contextPath: ".sdd/initiatives/data-42/context.yaml" });
    expect(loadProject(dir, { initiativeId: "DATA-42" }).context.initiative.title).toBe("DATA-42: Refunds");
    expect(() => resolveContextRelPath("../escape")).toThrow("Invalid initiative id");
  });
});

describe("Write guard", () => {
  const guard = (dir: string, file: string) => {
    const proc = Bun.spawnSync(["bash", ".claude/hooks/sdd-pre-tool-use.sh"], {
      cwd: dir,
      stdin: Buffer.from(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: file, new_string: "x" } })),
      stderr: "pipe",
    });
    return { code: proc.exitCode, message: proc.stderr.toString() };
  };
  const setStatus = (dir: string, status: string) =>
    write(dir, ".sdd/context.yaml", read(dir, ".sdd/context.yaml").replace(/status: "?(not_started|in_progress)"?/, `status: ${status}`));

  test("leaves people alone until work starts, then points to the short path", () => {
    const dir = makeRepo();
    for (const file of ["src/total.ts", "tests/new.test.ts", "package.json"]) expect(guard(dir, file)).toEqual({ code: 0, message: "" });
    expect(guard(dir, ".env").code).toBe(2);

    setStatus(dir, "in_progress");
    const blocked = guard(dir, "src/total.ts");
    expect(blocked.code).toBe(2);
    expect(blocked.message).toContain("during pre-implementation stage discovery of initiative");
    expect(blocked.message).toContain('sdd fix "<what to fix>" --no-run');
    expect(guard(dir, "README.md").code).toBe(0);

    startFix(dir, { what: "Totals drop half a cent" });
    expect(guard(dir, "src/total.ts").code).toBe(0);
  });

  test("still holds a running task to its own files", () => {
    const dir = makeRepo();
    const project = loadProject(dir);
    project.context.stage = { current: "implementation", status: "in_progress" };
    for (const gate of ["gate_3_spec", "gate_4_plan"]) project.context.gates[gate].status = "approved";
    project.context.tasks = [{ id: "T-01", title: "a", slice_type: "vertical_slice", status: "ready", blocked_by: [], output_paths: ["src/total.ts"] }];
    write(dir, ".sdd/context.yaml", Bun.YAML.stringify(project.context, null, 2));
    expect(guard(dir, "src/total.ts").code).toBe(0);
    expect(guard(dir, "src/other.ts").message).toContain("outside active task output_paths");
  });
});

describe("Approving on the command line", () => {
  test("a fix that stopped between review and verification is not ready, and nothing is started or approved", () => {
    const dir = makeRepo();
    const { id, contextPath } = startFix(dir, { what: "Totals drop half a cent" });
    const { context } = loadProject(dir, { initiativeId: id });
    context.stage = { ...context.stage, current: "validation", status: "awaiting_gate" };
    context.gates.gate_5_review = { ...context.gates.gate_5_review, mode: "human", status: "approved" };
    write(dir, contextPath, Bun.YAML.stringify(context, null, 2));
    const before = read(dir, contextPath);
    const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), "fix", "--approve", id, "--driver", "mock", "--yes"], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(proc.stderr.toString()).toContain("is not ready to merge yet");
    expect(proc.exitCode).toBe(1);
    expect(read(dir, contextPath)).toBe(before);
  }, 30_000);
});

describe("sdd fix on the command line", () => {
  const sdd = (dir: string, ...args: string[]) => {
    const proc = Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
  };

  test("says what is missing before it opens a record or spends anything", () => {
    const dir = makeRepo();
    const refused = sdd(dir, "fix", "Wrong total", "--vcs", "disabled", "--yes");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("Pass --vcs local-git");
    expect(sdd(dir, "fix", "Wrong total", "--base", "nope").out).toContain("No local branch 'nope'.");
    expect(sdd(dir, "fix", "Wrong total").out).toContain("Re-run with --yes"); // nobody there to confirm the cost
    expect(fs.existsSync(path.join(dir, ".sdd/initiatives/fix-wrong-total"))).toBe(false);

    expect(sdd(dir, "fix", "--no-run", "SHOP-9: Wrong total", "src/total.ts").out).toContain("Opened shop-9: SHOP-9: Wrong total");
    expect(sdd(dir, "fix", "--approve", "SHOP-9").out).toContain("'SHOP-9' is not ready to merge yet (implementation, in_progress)");
    expect(sdd(dir, "fix").out).toContain("- shop-9: SHOP-9: Wrong total (implementation, in_progress)");
    expect(sdd(dir, "fix", "--id", "SHOP-1").code).toBe(1);
    goodFix(dir);
    expect(sdd(dir, "fix", "--done")).toMatchObject({ code: 0, out: expect.stringContaining("Closed.") });
  }, 30_000);
});
