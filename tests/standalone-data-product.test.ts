import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildOrCheckStandaloneQaBundle,
  STANDALONE_DATA_PRODUCT_COPIES,
  STANDALONE_DATA_PRODUCT_DIR,
  STANDALONE_DATA_PRODUCT_ENTRIES,
} from "../scripts/build-standalone-qa.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const SKILL = path.join(ROOT, STANDALONE_DATA_PRODUCT_DIR);
const TEMPLATES = path.join(ROOT, "skills/packs/open-data-product/templates");

/** A repository that has nothing of ours but the copied skill. */
let repo: string;
beforeAll(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sdd-dp-skill-")));
  fs.cpSync(SKILL, path.join(repo, ".claude/skills/data-product"), { recursive: true });
  fs.cpSync(TEMPLATES, path.join(repo, "data"), { recursive: true });
});
afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

function run(runtime: string, ...args: string[]) {
  const script = path.join(repo, ".claude/skills/data-product/scripts/data-product.mjs");
  const p = Bun.spawnSync([runtime, script, ...args], { cwd: repo, env: { PATH: process.env.PATH ?? "" } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const write = (name: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  fs.writeFileSync(path.join(repo, name), content);
};
const contract = (extra: string) => `apiVersion: v3.1.0\nkind: DataContract\nid: x\nversion: 1.0.0\nstatus: draft\n${extra}`;

// CI has Node. Without it, Bun still shows that the copied folder is complete.
const runtimes = [process.execPath, ...(Bun.which("node") ? [Bun.which("node")!] : [])];

describe("the standalone data-product skill", () => {
  test("is built from the current sources, for Node", async () => {
    const res = await buildOrCheckStandaloneQaBundle({
      repoRoot: ROOT,
      checkOnly: true,
      bundleDir: STANDALONE_DATA_PRODUCT_DIR,
      entries: STANDALONE_DATA_PRODUCT_ENTRIES,
      copies: STANDALONE_DATA_PRODUCT_COPIES,
    });
    expect(res.errors).toEqual([]);
    const script = fs.readFileSync(path.join(SKILL, "scripts/data-product.mjs"), "utf8");
    expect(script).toStartWith("#!/usr/bin/env node\n");
    expect(script).not.toMatch(/from "bun|\bfetch\s*\(|child_process|process\.env/);
  });

  test("links in the skill lead somewhere, and it names every rule the check can report", () => {
    const text = fs.readFileSync(path.join(SKILL, "SKILL.md"), "utf8");
    for (const [, target] of text.matchAll(/\]\(([^)#]+)\)/g)) expect(fs.existsSync(path.join(SKILL, target!))).toBe(true);
    const source = fs.readFileSync(path.join(ROOT, "src/data-product/check.ts"), "utf8");
    const rules = new Set([...source.matchAll(/this\.add\((?:"\w+"|[^"]*\? "\w+" : "\w+"), "([\w-]+)"/g)].map((m) => m[1]!));
    expect(rules.size).toBeGreaterThan(8);
    const explained = new Set([...rules].filter((rule) => text.includes(`\`${rule}\``)));
    // These two say in their message all there is to do.
    expect([...rules].filter((r) => !explained.has(r)).sort()).toEqual(["missing-input-contract", "no-output-port", "port-without-contract", "unreadable"]);
  });

  test.each(runtimes)("runs from a copied folder with %s", (runtime) => {
    expect(run(runtime, "check", "data")).toEqual({
      code: 0,
      out: "PASS: 0 error(s), 0 warning(s) in 1 x ODCS v3.1.0, 1 x Bitol ODPS v1.1.0.\n",
      err: "",
    });
    write("bad/c.odcs.yaml", contract("quality: []\n"));
    const failed = run(runtime, "check", "bad");
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("bad/c.odcs.yaml:6:1 error [schema] quality: 'quality' is not a field of the standard here");
  });

  test("a wrong command, a missing folder and nothing to check are not a pass", () => {
    write("none/readme.md", "x");
    for (const args of [["chek"], ["check", "gone"], ["check", "none"], ["check", "--typo"], ["check", "--baseline"], ["check", "data", "--baseline", "gone.json"], []]) {
      expect({ args, code: run(process.execPath, ...args).code }).toEqual({ args, code: 2 });
    }
  });

  test("a baseline ignores known findings until they change, and never a secret", () => {
    write("old/c.odcs.yaml", contract(`oldField: 1\ndescription:\n  usage: AKIA${"ABCDEFGHIJKLMNOP"}\n`));
    const check = (...args: string[]) => run(process.execPath, "check", "old", "--baseline", "known.json", ...args);
    expect(check("--update-baseline").code).toBe(0);
    expect(fs.readFileSync(path.join(repo, "known.json"), "utf8")).not.toContain("secret");
    expect(check().out).toMatch(/error \[secret\][\s\S]*1 known finding\(s\)/);

    write("old/c.odcs.yaml", contract("# moved down\n\noldField: 1\n"));
    expect(check().code).toBe(0);
    write("old/c.odcs.yaml", contract("oldField: 1\nnewField: 1\n"));
    expect(check().out).toContain("'newField'");
    expect(check().code).toBe(1);
    write("old/c.odcs.yaml", contract(""));
    expect(check().out).toContain("1 finding(s) in known.json are fixed");
  });

  test("--json and --strict", () => {
    write("warn/c.odcs.yaml", contract("tags: [NO]\n"));
    expect(run(process.execPath, "check", "warn").code).toBe(0);
    const strict = run(process.execPath, "check", "warn", "--strict", "--json");
    expect(strict.code).toBe(1);
    expect(JSON.parse(strict.out)).toMatchObject({ ok: false, errors: 0, warnings: 1, findings: [{ rule: "yaml-ambiguous", file: "warn/c.odcs.yaml", line: 6 }] });
  });

  test("text from a file cannot control the terminal", () => {
    write("esc/c.odcs.yaml", contract('"\\e[2Jevil": 1\n'));
    const { out } = run(process.execPath, "check", "esc");
    expect(out).toContain("evil");
    expect(out).not.toContain("\u001b");
  });
});
