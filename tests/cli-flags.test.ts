import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ALL_FLAGS, findFlagProblems } from "../src/cli-flags.ts";
import { REPO_ROOT } from "./helpers/fixture.ts";

describe("Unknown CLI options", () => {
  test("every flag src/cli.ts reads is listed, so no valid option is ever rejected", () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, "src/cli.ts"), "utf8");
    const read = [...source.matchAll(/\bflags(?:\.([a-zA-Z]\w*)|\["([^"]+)"\])/g)].map((m) => m[1] ?? m[2]);
    expect(read.length).toBeGreaterThan(100);
    expect([...new Set(read)].filter((f) => !ALL_FLAGS.has(f) && !["h", "help", "version"].includes(f))).toEqual([]);

    const onboardBlock = source.slice(source.indexOf('if (command === "onboard")'), source.indexOf('if (command === "project")'));
    const onboardFlags = [...onboardBlock.matchAll(/\bflags(?:\.([a-zA-Z]\w*)|\["([^"]+)"\])/g)].map((m) => m[1] ?? m[2]);
    expect(findFlagProblems("onboard", Object.fromEntries(onboardFlags.map((f) => [f, "x"])))).toEqual([]);
  });

  test("names the problem and suggests the closest option", () => {
    expect(findFlagProblems("onboard", { "governance-profile": "fast" })).toEqual([
      "Unknown option '--governance-profile' for 'onboard'. Did you mean '--profile'?",
    ]);
    expect(findFlagProblems("status", { initative: "x" })[0]).toContain("Did you mean '--initiative'?");
    expect(findFlagProblems("onboard", { packs: true })).toEqual(["Option '--packs' needs a value."]);
    expect(findFlagProblems("compile", {}, ["compile", "-x"])).toEqual(["Unknown option '-x'."]);
    expect(findFlagProblems("qa", { "min-repro": "2" })).toEqual([]);
  });

  test("the CLI stops before doing anything", () => {
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, path.join(REPO_ROOT, "src/cli.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
    const res = run("compile", "--chekc");
    expect(res.exitCode).toBe(1);
    expect(res.stdout.toString()).toBe("");
    expect(res.stderr.toString()).toContain("Did you mean '--check'?");
    expect(run("status", `--root=${path.join(REPO_ROOT, "data-products/commerce/customer-orders")}`).exitCode).toBe(0);
  });
});
