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
import { RULES } from "../src/data-product/rules.ts";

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
    expect(script).not.toMatch(/from "bun|\bfetch\s*\(|process\.env/);
    // The only other program it runs is Git.
    expect([...script.matchAll(/\b(?:execFile|execSync|spawn|fork)\w*\(([^,)]*)/g)].map((m) => m[1])).toEqual(['"git"']);
  });

  test("links in the skill lead somewhere, and it explains every rule a finding can have", () => {
    for (const name of ["SKILL.md", "README.md", "references/write-new.md"]) {
      const text = fs.readFileSync(path.join(SKILL, name), "utf8");
      for (const [, target] of text.matchAll(/\]\(((?!https?:)[^)#]+)\)/g)) expect({ name, target, there: fs.existsSync(path.join(SKILL, path.dirname(name), target!)) }).toEqual({ name, target, there: true });
    }
    const text = fs.readFileSync(path.join(SKILL, "SKILL.md"), "utf8");
    // These say in their message all there is to do.
    expect(Object.keys(RULES).filter((rule) => !text.includes(`\`${rule}\``)).sort()).toEqual(["compatible", "missing-input-contract", "no-output-port", "port-without-contract", "unreadable"]);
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

    write("old/c.odcs.yaml", contract("schema: [{name: t, properties: [{name: a}]}]\n").replace("draft", "active"));
    write("new/c.odcs.yaml", contract("schema: [{name: t, properties: [{name: b}]}]\n").replace("draft", "active"));
    const compared = run(runtime, "compare", "old", "new");
    expect([compared.code, compared.err]).toEqual([1, ""]);
    expect(compared.out).toContain("new/c.odcs.yaml:6:20 error [breaking] schema[0].properties: Column 't.a' is gone.");
  });

  test("a wrong command, a missing folder and nothing to check are not a pass", () => {
    write("none/readme.md", "x");
    for (const args of [["chek"], ["check", "gone"], ["check", "none"], ["check", "--typo"], ["check", "--baseline"], ["check", "data", "--baseline", "gone.json"], ["check", "data", "--policy", "gone.yaml"], ["compare", "data"], ["compare", "data", "gone"], ["compare", "data", "data"], ["compare", "data", "none", "--policy", "x"], []]) {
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

  test("the policy at the root is always applied, and one from elsewhere is added", () => {
    const policy = (rule: string) => `apiVersion: v1\nkind: DataProductPolicy\nname: Shop\nrules:\n  - ${rule}\n`;
    write("pol/c.odcs.yaml", contract("schema:\n  - {name: t, properties: [{name: b}]}\n"));
    write("central/policy.yaml", policy("{id: team, for: contract, field: owner, why: Ask Ann.}"));
    try {
      write("data-product-policy.yaml", policy("{id: described, for: column, field: description, level: warning}"));
      const check = (...args: string[]) => run(process.execPath, "check", "pol", ...args);
      expect(check().out).toContain("Policy: Shop (1 rule(s)).");
      const both = check("--policy", "central/policy.yaml");
      expect([both.code, both.out]).toEqual([1, expect.stringContaining("error [policy/team]: Contract 'x' has no owner. Ask Ann.")]);
      expect(both.out).toContain("warning [policy/described] schema[0].properties[0]: Column 't.b' has no description.");

      // A baseline stays valid when a column is added above, or when the policy explains itself better.
      expect(check("--policy", "central/policy.yaml", "--baseline", "pol.json", "--update-baseline").code).toBe(0);
      write("pol/c.odcs.yaml", contract("schema:\n  - {name: t, properties: [{name: a, description: New}, {name: b}]}\n"));
      write("central/policy.yaml", policy("{id: team, for: contract, field: owner, why: Ask Bob.}"));
      expect(check("--policy", "central/policy.yaml", "--baseline", "pol.json", "--strict").out).toContain("PASS: 0 error(s), 0 warning(s)");

      write("data-product-policy.yaml", policy("{id: described, for: colum, field: description}"));
      expect(check()).toMatchObject({ code: 2, out: expect.stringContaining("Policy: data-product-policy.yaml:5: rules[0].for") });
    } finally {
      fs.rmSync(path.join(repo, "data-product-policy.yaml"));
    }
  });

  test("SARIF names files from the root of the repository, wherever it runs", () => {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    write("my data/sub/c.odcs.yaml", contract("oldField: 1\ntags: [NO]\n"));
    const script = path.join(repo, ".claude/skills/data-product/scripts/data-product.mjs");
    const p = Bun.spawnSync([process.execPath, script, "check", ".", "--sarif", "out.sarif"], { cwd: path.join(repo, "my data") });
    expect(p.exitCode).toBe(1);
    const [report] = JSON.parse(fs.readFileSync(path.join(repo, "my data/out.sarif"), "utf8")).runs;
    expect(report.tool.driver.rules.map((r: { id: string }) => r.id)).toEqual(["schema", "yaml-ambiguous"]);
    expect(report.results.map((r: any) => [r.level, r.ruleIndex, r.locations[0].physicalLocation.artifactLocation.uri, r.locations[0].physicalLocation.region.startLine])).toEqual([
      ["error", 0, "my%20data/sub/c.odcs.yaml", 6],
      ["warning", 1, "my%20data/sub/c.odcs.yaml", 7],
    ]);
  });

  test("compare finds its way when one version is a folder inside the other, and refuses files it cannot read", () => {
    const active = (extra: string) => contract(extra).replace("draft", "active");
    write("whole/c.odcs.yaml", active("schema: [{name: t}]\n"));
    write("whole/base/c.odcs.yaml", active("schema: [{name: t}]\n"));
    expect(run(process.execPath, "compare", "whole/base", "whole")).toMatchObject({ code: 0, out: "PASS: 0 error(s), 0 warning(s) in 1 x ODCS v3.1.0, compared with 1 x ODCS v3.1.0.\n" });
    expect(run(process.execPath, "compare", "whole", "whole/base").out).toContain("compared with 1 x");
    fs.mkdirSync(path.join(repo, "empty"));
    expect(run(process.execPath, "compare", "empty", "whole").code).toBe(2);
    expect(run(process.execPath, "compare", "none", "whole")).toMatchObject({ code: 0, out: expect.stringContaining("there was nothing to break") });
    write("whole/c.odcs.yaml", active("schema: [\n"));
    const broken = run(process.execPath, "compare", "whole/base", "whole");
    expect([broken.code, broken.out]).toEqual([1, expect.stringContaining("error [yaml]: The new version cannot be compared")]);
  });

  test("compare --since reads the old version from Git", () => {
    const git = (cwd: string, ...args: string[]) => {
      const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { cwd: path.join(repo, cwd) });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    };
    const orders = (columns: string, version = "1.0.0") => contract(`schema: [{name: t, properties: [${columns}]}]\n`).replace("draft", "active").replace("1.0.0", version);
    const file = "Käufe & more/c.odcs.yaml";
    write(`git/${file}`, orders("{name: a}, {name: b}"));
    git("git", "init", "-q", "-b", "main");
    git("git", "add", "-A");
    git("git", "commit", "-qm", "one");
    git("git", "checkout", "-qb", "feature");
    git("git", "checkout", "-q", "main");
    write("git/other.odcs.yaml", orders("{name: z}").replace("id: x", "id: other"));
    git("git", "add", "-A");
    git("git", "commit", "-qm", "others added a contract");
    git("git", "checkout", "-q", "feature");

    const script = path.join(repo, ".claude/skills/data-product/scripts/data-product.mjs");
    const compare = (cwd: string, ...args: string[]) => {
      const p = Bun.spawnSync([process.execPath, script, "compare", "--since", ...args], { cwd: path.join(repo, cwd) });
      return { code: p.exitCode, out: p.stdout.toString() };
    };
    // What others added to main is not reported as gone.
    expect(compare("git", "main")).toMatchObject({ code: 0, out: expect.stringMatching(/^PASS: 0 error\(s\), 0 warning\(s\) in 1 x .* at \w{7}, where this branch left main\.\n$/) });
    // A change that is not committed counts, also from inside a folder.
    write(`git/${file}`, orders("{name: a}"));
    for (const [cwd, ...args] of [["git", "main"], ["git/Käufe & more", "main"], ["git", "main", file], ["git", "HEAD"]] as const) {
      expect(compare(cwd, ...args)).toMatchObject({ code: 1, out: expect.stringContaining("Column 't.b' is gone.") });
    }
    git("git", "commit", "-qam", "two");

    // The way it runs in CI: a clone with one commit, which does not know what the branches have in common.
    git("", "clone", "-q", "--depth=1", "-b", "feature", `file://${path.join(repo, "git")}`, "shallow");
    git("shallow", "fetch", "-q", "--depth=1", "origin", "main");
    expect(compare("shallow", "FETCH_HEAD").out).toMatch(/Column 't\.b' is gone\.[\s\S]* at \w{7} \(FETCH_HEAD\)\./);

    write("git/new.odcs.yaml", orders("{name: n}").replace("id: x", "id: new"));
    expect(compare("git", "main", "new.odcs.yaml")).toMatchObject({ code: 0, out: expect.stringContaining("there was nothing to break") });
    for (const args of [["nope"], ["--help-me"], ["main", ".", "."], ["--output=x"]]) expect(compare("git", ...args).code).toBe(2);
    expect(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("data-product-"))).toEqual([]);
  });

  test("compare --since stops when Git does not return the old version completely", () => {
    const real = Bun.which("git")!;
    const git = (...args: string[]) => Bun.spawnSync([real, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { cwd: path.join(repo, "cut") });
    const names = ["a", "b"];
    for (const name of names) write(`cut/${name}.yaml`, contract("").replace("id: x", `id: ${name}`).replace("draft", "active"));
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-qm", "one"]]) git(...args);
    for (const name of names) fs.rmSync(path.join(repo, `cut/${name}.yaml`));
    write("cut/new.yaml", contract("").replace("id: x", "id: new"));

    // Files without `.odcs` in their name are known by their content only, so an empty one would not be missed.
    /** Runs with a Git that prints only the first bytes of one of its answers. */
    const compare = (command: string, bytes: number) => {
      write("fake/git", `#!/bin/sh\nif [ "$1" = ${command} ]; then "${real}" "$@" ${bytes === 0 ? ">/dev/null" : `| head -c ${bytes}`}; else exec "${real}" "$@"; fi\n`);
      fs.chmodSync(path.join(repo, "fake/git"), 0o755);
      const script = path.join(repo, ".claude/skills/data-product/scripts/data-product.mjs");
      const p = Bun.spawnSync([process.execPath, script, "compare", "--since", "HEAD"], { cwd: path.join(repo, "cut"), env: { PATH: `${path.join(repo, "fake")}:${process.env.PATH}` } });
      return { code: p.exitCode, out: p.stdout.toString() };
    };
    const whole = compare("cat-file", 1_000_000);
    expect([whole.code, whole.out]).toEqual([1, expect.stringMatching(/Contract 'a' is gone[\s\S]*Contract 'b' is gone/)]);
    // Nothing, part of the first header, part of the first file, the first file without the second, and the last byte missing
    const size = git("cat-file", "-s", "HEAD:a.yaml").stdout.toString().trim();
    const file = 40 + ` blob ${size}\n`.length + Number(size) + 1;
    for (const bytes of [0, 20, 80, file, 2 * file - 1]) {
      expect({ bytes, ...compare("cat-file", bytes) }).toEqual({ bytes, code: 2, out: expect.stringMatching(/^Git: Git did not return the old version of [ab]\.yaml completely\. Run it again\.\n$/) });
    }
    expect(compare("ls-tree", 50)).toEqual({ code: 2, out: "Git: Git did not return the list of old files completely. Run it again.\n" });
    expect(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("data-product-"))).toEqual([]);
  });

  test("templates of a skill are not taken for products, unless they are named", () => {
    fs.cpSync(SKILL, path.join(repo, "skills/data-product"), { recursive: true });
    expect(run(process.execPath, "check", "skills").code).toBe(2);
    expect(run(process.execPath, "check", "skills/data-product/templates").out).toContain("1 x ODCS v3.1.0, 1 x Bitol ODPS v1.1.0");
  });

  test("text from a file cannot control the terminal", () => {
    write("esc/c.odcs.yaml", contract('"\\e[2Jevil": 1\n'));
    const { out } = run(process.execPath, "check", "esc");
    expect(out).toContain("evil");
    expect(out).not.toContain("\u001b");
  });
});
