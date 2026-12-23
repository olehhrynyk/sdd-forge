import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "./helpers/fixture.ts";

/** The demos replace the files of a product, so they run in a copy of the repository. */
describe("The offline demos of the README", () => {
  let copy: string;
  let product: string;

  const run = (command: string[], env: Record<string, string | undefined> = {}) => {
    const proc = Bun.spawnSync(command, { cwd: copy, env: { ...process.env, CUSTOMER_EMAIL_SALT: "only-for-the-test", ...env }, stdout: "pipe", stderr: "pipe" });
    return { ok: proc.exitCode === 0, text: `${proc.stdout}${proc.stderr}` };
  };
  const git = (...args: string[]) => run(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", ...args]).text.trim();
  const demo = (name: string, ...args: string[]) => run([process.execPath, "run", `demo:${name}`, ...args]);
  const backToTheProduct = () => git("restore", ".") + git("clean", "-fdq");
  const failedChecks = () =>
    fs.readFileSync(path.join(product, "reports/sdd-delivery-report.md"), "utf8").split("\n").filter((line) => /^\| `CHK-\d+`/.test(line) && !line.includes("**PASS**"));

  beforeAll(() => {
    copy = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-demos-"));
    product = path.join(copy, "data-products/commerce/customer-orders");
    const files = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard", "-z"], { cwd: REPO_ROOT }).stdout.toString().split("\0").filter(Boolean);
    for (const file of files) {
      const from = path.join(REPO_ROOT, file);
      if (!fs.lstatSync(from, { throwIfNoEntry: false })) continue;
      fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
      fs.cpSync(from, path.join(copy, file), { verbatimSymlinks: true });
    }
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "start");
  });
  afterAll(() => fs.rmSync(copy, { recursive: true, force: true }));

  test("run to the end one after the other, with a report where every check passed, and commit nothing", () => {
    const start = git("rev-parse", "HEAD");
    for (const name of ["fresh", "change", "factory", "factory:changes"]) {
      const { ok, text } = demo(name);
      expect({ name, ok, text: ok ? "" : text.slice(-1500), failed: failedChecks() }).toEqual({ name, ok: true, text: "", failed: [] });
    }
    expect(git("rev-parse", "HEAD")).toBe(start);
    expect(git("branch", "--format=%(refname:short)")).toBe("main");
    backToTheProduct();
  }, 180_000);

  test("do not delete work that is not committed, unless told to", () => {
    const mine = path.join(product, "src/mine.ts");
    fs.writeFileSync(mine, "export const mine = 1;\n");
    for (const name of ["fresh", "change", "factory", "blank", "clean"]) {
      const { ok, text } = demo(name);
      expect({ name, ok, says: text.includes("src/mine.ts"), changed: git("status", "--porcelain") }).toEqual({ name, ok: false, says: true, changed: "?? data-products/commerce/customer-orders/src/mine.ts" });
    }
    expect(demo("clean", "--force").ok).toBe(true);
    expect(fs.existsSync(mine)).toBe(false);
    // What a demo left behind is no work
    expect(demo("clean").ok).toBe(true);
    // An agent worked in the blank product
    expect(demo("blank").ok).toBe(true);
    fs.writeFileSync(mine, "export const mine = 1;\n");
    expect(demo("clean").ok).toBe(false);
    expect(fs.existsSync(mine)).toBe(true);
    backToTheProduct();
  }, 120_000);

  test("ask for the salt before they change a file", () => {
    for (const name of ["fresh", "change", "factory", "factory:changes"]) {
      const { ok, text } = run([process.execPath, "run", `demo:${name}`], { CUSTOMER_EMAIL_SALT: undefined });
      expect({ name, ok, says: text.includes("export CUSTOMER_EMAIL_SALT="), changed: git("status", "--porcelain") }).toEqual({ name, ok: false, says: true, changed: "" });
    }
  }, 60_000);
});
