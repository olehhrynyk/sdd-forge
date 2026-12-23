/**
 * The `check` and `compare` commands. They run on Node 18+ and on Bun, need no packages, and only read
 * the files they check. They write a baseline or a SARIF report when asked to.
 */
import fs from "node:fs";
import path from "node:path";
import { checkDataProducts, type Finding } from "./check.ts";
import { compareDocuments, type Consumer } from "./compare.ts";
import { GitError, readOldVersion } from "./git.ts";
import { applyPolicies, findPolicyFile, findRepository, loadPolicies, PolicyError, POLICY_FILE } from "./policy.ts";
import { toSarif } from "./sarif.ts";

const USAGE = `Checks data products (ODPS) and data contracts (ODCS), and compares two versions of them.

  data-product check [file or folder ...]   official schemas, links, and the policy of the company
                                            default: the current folder
  data-product compare --since <branch>     what this branch breaks for consumers, uncommitted changes too
  data-product compare <old> <new>          the same for two folders or two files

Both:
  --contracts <folder>    contracts and products of others, to resolve links and find consumers (repeat for more)
  --exclude <path>        leave a file or folder out (repeat for more)
  --strict                warnings fail too
  --json                  print the result as JSON
  --sarif <file>          also write the findings as SARIF, for code scanning

Only compare:
  --since <branch>        compare with the place where this branch left another one, such as origin/main

Only check:
  --policy <file>         a policy, in addition to ${POLICY_FILE} (repeat for more)
  --baseline <file>       ignore the findings recorded in this file, except secrets
  --update-baseline       write the current findings to the baseline file

${POLICY_FILE} in the current folder, or above it in the same repository, is always used.
Exit code: 0 no errors, 1 errors found, 2 nothing to check or a wrong command.
Standards: ODCS 3.0 to 3.2, Bitol ODPS 1.0 and 1.1, ODPI ODPS 4.0 and 4.1. No network, no environment variables.`;

class UsageError extends Error {}

const FLAGS = { "--strict": "strict", "--json": "json", "--update-baseline": "updateBaseline" } as const;
const VALUES = { "--sarif": "sarif", "--baseline": "baseline", "--since": "since" } as const;
const LISTS = { "--contracts": "contracts", "--exclude": "exclude", "--policy": "policy" } as const;
const ONLY_CHECK = ["--policy", "--baseline", "--update-baseline"];
const ONLY_COMPARE = ["--since"];

interface Options {
  paths: string[];
  contracts: string[];
  exclude: string[];
  policy: string[];
  strict?: boolean;
  json?: boolean;
  sarif?: string;
  baseline?: string;
  since?: string;
  updateBaseline?: boolean;
}

function readOptions(command: string, args: string[]): Options {
  const options: Options = { paths: [], contracts: [], exclude: [], policy: [] };
  const rest = [...args];
  const value = (flag: string) => {
    const next = rest.shift();
    if (next === undefined || next.startsWith("--")) throw new UsageError(`${flag} needs a value.`);
    return next;
  };
  while (rest.length > 0) {
    const arg = rest.shift()!;
    if (command !== "check" && ONLY_CHECK.includes(arg)) throw new UsageError(`${arg} is only for 'check'.`);
    if (command !== "compare" && ONLY_COMPARE.includes(arg)) throw new UsageError(`${arg} is only for 'compare'.`);
    if (arg in FLAGS) options[FLAGS[arg as keyof typeof FLAGS]] = true;
    else if (arg in VALUES) options[VALUES[arg as keyof typeof VALUES]] = value(arg);
    else if (arg in LISTS) options[LISTS[arg as keyof typeof LISTS]].push(value(arg));
    else if (arg.startsWith("-")) throw new UsageError(`Unknown option '${arg}'.`);
    else options.paths.push(arg);
  }
  if (options.updateBaseline && !options.baseline) throw new UsageError("--update-baseline needs --baseline <file>.");
  return options;
}

/** A finding in a baseline. An edit above it does not make it new, and neither does another advice in the policy. */
type Known = Pick<Finding, "file" | "rule" | "place" | "message">;
/** A secret stays a finding: a baseline must not make a leak disappear. */
const canBeKnown = (f: Finding) => f.rule !== "secret";
const known = ({ file, rule, place, message }: Known): Known => ({ file, rule, place, message });
const keyOf = (k: Known) => JSON.stringify(Object.values(known(k)));

function readBaseline(file: string): Known[] {
  try {
    const findings = JSON.parse(fs.readFileSync(file, "utf8")).findings;
    if (Array.isArray(findings)) return findings;
  } catch (err) {
    throw new UsageError(`The baseline '${file}' cannot be read: ${(err as Error).message}`);
  }
  throw new UsageError(`'${file}' is not a baseline file.`);
}

/** Text from a checked file must not control the terminal or a CI log. */
const printable = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

interface Outcome {
  findings: Finding[];
  /** The last lines, after the result. */
  notes: string[];
  /** What was looked at, such as `3 x ODCS v3.1.0`. Without it, there was nothing to look at. */
  scope?: string;
  /** More for `--json`. */
  details: object;
  policyRules?: Map<string, string>;
}

const count = (n: number, what: string) => `${n} ${what}(s)`;
const countLabels = (files: Array<{ label: string }>) => {
  const counts = new Map<string, number>();
  for (const { label } of files) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, n]) => `${n} x ${label}`).join(", ") || "0 readable files";
};

/** A text when a baseline was written: then nothing is judged. */
function check(options: Options, cwd: string): Outcome | string {
  const paths = options.paths.length > 0 ? options.paths : ["."];
  const repositoryPolicy = findPolicyFile(cwd);
  const policies = loadPolicies([...(repositoryPolicy ? [repositoryPolicy] : []), ...options.policy], cwd);
  const result = checkDataProducts({ ...options, paths, cwd });
  const { findings: broken, excepted, idle } = applyPolicies(policies, result.documents);
  const all = [...result.findings, ...broken].sort((a, b) => (a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1));

  const baseline = options.baseline && path.resolve(cwd, options.baseline);
  if (baseline && options.updateBaseline) {
    const findings = all.filter(canBeKnown).map(known);
    fs.writeFileSync(baseline, `${JSON.stringify({ findings }, null, 2)}\n`);
    return `Wrote ${count(findings.length, "finding")} to ${options.baseline}. They are ignored from now on, until they are fixed or changed.`;
  }
  const old = baseline ? readBaseline(baseline) : [];
  const oldKeys = new Set(old.map(keyOf));
  const findings = all.filter((f) => !canBeKnown(f) || !oldKeys.has(keyOf(f)));
  const ignored = all.length - findings.length;
  const current = new Set(all.map(keyOf));
  const fixed = old.filter((k) => !current.has(keyOf(k))).length;

  const rules = policies.flatMap((p) => p.rules);
  const notes: string[] = [];
  if (policies.length > 0) notes.push(`Policy: ${policies.map((p) => `${p.name} (${count(p.rules.length, "rule")})`).join(", ")}.`);
  if (idle.length > 0 && result.documents.length > 0) notes.push(`These rules had nothing to look at: ${idle.join(", ")}.`);
  if (excepted > 0) notes.push(`${count(excepted, "finding")} fall under an exception in the policy.`);
  if (ignored > 0) notes.push(`${count(ignored, "known finding")} in ${options.baseline} were ignored.`);
  if (fixed > 0) notes.push(`${count(fixed, "finding")} in ${options.baseline} are fixed. Run with --update-baseline to remove them.`);
  return {
    findings,
    notes,
    scope: result.files.length > 0 || all.length > 0 ? countLabels(result.files) : undefined,
    details: { ignored, excepted, policies: policies.map((p) => p.name), files: result.files },
    policyRules: new Map(rules.map((r) => [`policy/${r.id}`, r.why ?? r.id])),
  };
}

/** Without these, a file that cannot be read would look like one that was deleted. */
const UNREADABLE = ["yaml", "unreadable", "unknown-standard"];

function compare(options: Options, cwd: string): Outcome {
  const { since, paths } = options;
  if (paths.length !== 2 && !since) throw new UsageError("compare needs --since <branch>, or two folders or files: the old one and the new one.");
  if (paths.length > 1 && since) throw new UsageError("With --since, name one folder or file, or none for the current folder.");
  for (const p of paths) if (!fs.existsSync(path.resolve(cwd, p))) throw new UsageError(`'${p}' does not exist.`);
  // Real paths, so that one place is one path, also through a link.
  const real = (p: string) => fs.realpathSync(path.resolve(cwd, p));

  if (since) {
    const after = real(paths[0] ?? ".");
    const old = readOldVersion(since, after);
    try {
      return compareVersions(options, cwd, old.path, after, old.label);
    } finally {
      old.remove();
    }
  }
  const [before, after] = paths.map(real) as [string, string];
  if (before === after) throw new UsageError("The old and the new version are the same path.");
  const isFolder = fs.statSync(before).isDirectory();
  if (isFolder !== fs.statSync(after).isDirectory()) throw new UsageError("compare needs two folders or two files, not one of each.");
  if (isFolder && fs.readdirSync(before).length === 0) throw new UsageError(`'${paths[0]}' is empty, so there is nothing to compare with.`);
  return compareVersions(options, cwd, before, after);
}

/** `label` says what the old version is, when the person did not name its folder. */
function compareVersions(options: Options, cwd: string, before: string, after: string, label?: string): Outcome {
  const excludes = options.exclude.map((p) => path.resolve(cwd, p));
  const inOld = excludes.map((p) => path.resolve(before, path.relative(after, p)));
  /** One version can be a folder inside the other, and is then left out of it. */
  const inside = (outer: string, inner: string) => (inner.startsWith(outer + path.sep) ? [inner] : []);
  const existed = fs.existsSync(before);
  // Messages name an old file by its place in the old version.
  const oldRoot = existed && fs.statSync(before).isDirectory() ? before : path.dirname(before);
  const old = checkDataProducts({ paths: existed ? [before] : [], exclude: [...inOld, ...inside(before, after)], cwd: oldRoot });
  const now = checkDataProducts({ paths: [after], contracts: options.contracts, exclude: [...excludes, ...inside(after, before)], cwd });
  const { findings, consumers } = compareDocuments(old.documents, now.documents);

  const unreadable = (list: Finding[], which: string) => list.filter((f) => UNREADABLE.includes(f.rule)).map((f) => ({ ...f, message: `${which} cannot be compared: ${f.message}` }));
  const byContract = new Map<string, Consumer[]>();
  for (const c of consumers) byContract.set(c.contract, [...(byContract.get(c.contract) ?? []), c]);
  return {
    findings: [...unreadable(old.findings, "The old version"), ...unreadable(now.findings, "The new version"), ...findings],
    notes: [
      ...(old.files.length === 0 ? ["The old version has no data product or data contract, so there was nothing to break."] : []),
      ...[...byContract].map(([contract, users]) => `Contract '${contract}' is used by ${users.map((u) => `${u.product} (${u.file})`).join(", ")}. They have to know about this change.`),
    ],
    scope: old.files.length > 0 || now.files.length > 0 ? `${countLabels(now.files)}, compared with ${countLabels(old.files)}${label ? ` at ${label}` : ""}` : undefined,
    details: { consumers },
  };
}

export function runDataProductCli(args: string[], print: (line: string) => void, cwd = process.cwd()): number {
  const [command, ...rest] = args;
  if (!command || command === "help" || rest.includes("--help") || command === "--help") {
    print(USAGE);
    return command ? 0 : 2;
  }
  let options: Options;
  let outcome: Outcome | string;
  try {
    if (command !== "check" && command !== "compare") throw new UsageError(`Unknown command '${command}'.`);
    options = readOptions(command, rest);
    outcome = command === "check" ? check(options, cwd) : compare(options, cwd);
    if (typeof outcome === "string") {
      print(outcome);
      return 0;
    }
    if (options.sarif) {
      const report = toSarif(outcome.findings, { name: command, cwd, root: findRepository(cwd) ?? cwd, policyRules: outcome.policyRules ?? new Map() });
      fs.writeFileSync(path.resolve(cwd, options.sarif), `${JSON.stringify(report, null, 2)}\n`);
    }
  } catch (err) {
    const kind = err instanceof UsageError ? "Usage" : err instanceof PolicyError ? "Policy" : err instanceof GitError ? "Git" : "Error";
    print(`${kind}: ${printable((err as Error).message)}${kind === "Usage" ? " See --help." : ""}`);
    return 2;
  }

  const { findings, notes, scope, details } = outcome;
  const errors = findings.filter((f) => f.level === "error").length;
  const warnings = findings.filter((f) => f.level === "warning").length;
  const failed = errors > 0 || (options.strict === true && warnings > 0);
  const code = scope === undefined ? 2 : failed ? 1 : 0;
  if (options.json) {
    print(JSON.stringify({ ok: code === 0, errors, warnings, ...details, findings }, null, 2));
    return code;
  }
  for (const f of findings) print(printable(`${f.file}:${f.line}:${f.column} ${f.level} [${f.rule}]${f.path ? ` ${f.path}` : ""}: ${f.message}${f.advice ? ` ${f.advice}` : ""}`));
  if (scope === undefined) {
    print(`Error: no data product or data contract was found in ${printable(options.paths.join(", ") || ".")}. A contract has 'kind: DataContract', a product 'kind: DataProduct'.`);
    return code;
  }
  if (findings.length > 0) print("");
  print(`${failed ? "FAIL" : "PASS"}: ${count(errors, "error")}, ${count(warnings, "warning")} in ${printable(scope)}.`);
  for (const note of notes) print(printable(note));
  return code;
}
