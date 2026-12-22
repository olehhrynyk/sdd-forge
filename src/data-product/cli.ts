/**
 * The command of the standalone data-product skill. It runs on Node 18+ and on Bun, needs no packages,
 * and only reads the files it checks. The one file it writes is a baseline, when asked to.
 */
import fs from "node:fs";
import path from "node:path";
import { checkDataProducts, type CheckResult, type Finding } from "./check.ts";

const USAGE = `Checks data products (ODPS) and data contracts (ODCS) against the official schemas, and the links between them.

  data-product check [file or folder ...]   default: the current folder

  --contracts <folder>    contracts of others, only used to resolve links (repeat for more)
  --exclude <path>        leave a file or folder out (repeat for more)
  --strict                warnings fail too
  --json                  print the result as JSON
  --baseline <file>       ignore the findings recorded in this file, except secrets
  --update-baseline       write the current findings to the baseline file

Exit code: 0 no errors, 1 errors found, 2 nothing to check or a wrong command.
Standards: ODCS 3.0 to 3.2, Bitol ODPS 1.0 and 1.1, ODPI ODPS 4.0 and 4.1. No network, no environment variables.`;

class UsageError extends Error {}

interface Options {
  paths: string[];
  contracts: string[];
  exclude: string[];
  strict: boolean;
  json: boolean;
  baseline?: string;
  updateBaseline: boolean;
}

function readOptions(args: string[]): Options {
  const options: Options = { paths: [], contracts: [], exclude: [], strict: false, json: false, updateBaseline: false };
  const rest = [...args];
  const value = (flag: string) => {
    const next = rest.shift();
    if (next === undefined || next.startsWith("--")) throw new UsageError(`${flag} needs a value.`);
    return next;
  };
  while (rest.length > 0) {
    const arg = rest.shift()!;
    if (arg === "--contracts") options.contracts.push(value(arg));
    else if (arg === "--exclude") options.exclude.push(value(arg));
    else if (arg === "--baseline") options.baseline = value(arg);
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--update-baseline") options.updateBaseline = true;
    else if (arg.startsWith("-")) throw new UsageError(`Unknown option '${arg}'.`);
    else options.paths.push(arg);
  }
  if (options.paths.length === 0) options.paths.push(".");
  if (options.updateBaseline && !options.baseline) throw new UsageError("--update-baseline needs --baseline <file>.");
  return options;
}

/** Without the line, so an edit above a known finding does not make it new. */
type Known = Pick<Finding, "file" | "rule" | "path" | "message">;
/** A secret stays a finding: a baseline must not make a leak disappear. */
const canBeKnown = (f: Finding) => f.rule !== "secret";
const keyOf = ({ file, rule, path: at, message }: Known) => JSON.stringify([file, rule, at, message]);

function readBaseline(file: string): Known[] {
  try {
    const known = JSON.parse(fs.readFileSync(file, "utf8")).findings;
    if (Array.isArray(known)) return known;
  } catch (err) {
    throw new UsageError(`The baseline '${file}' cannot be read: ${(err as Error).message}`);
  }
  throw new UsageError(`'${file}' is not a baseline file.`);
}

/** Text from a checked file must not control the terminal or a CI log. */
const printable = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

export function runDataProductCli(args: string[], print: (line: string) => void, cwd = process.cwd()): number {
  const [command, ...rest] = args;
  if (!command || command === "help" || rest.includes("--help") || command === "--help") {
    print(USAGE);
    return command ? 0 : 2;
  }
  let options: Options;
  let result: CheckResult;
  let known: Known[] = [];
  try {
    if (command !== "check") throw new UsageError(`Unknown command '${command}'.`);
    options = readOptions(rest);
    result = checkDataProducts({ ...options, cwd });
    const baseline = options.baseline && path.resolve(cwd, options.baseline);
    if (baseline && options.updateBaseline) {
      const findings = result.findings.filter(canBeKnown).map(({ file, rule, path: at, message }) => ({ file, rule, path: at, message }));
      fs.writeFileSync(baseline, `${JSON.stringify({ findings }, null, 2)}\n`);
      print(`Wrote ${findings.length} finding(s) to ${options.baseline}. They are ignored from now on, until they are fixed or changed.`);
      return 0;
    }
    if (baseline) known = readBaseline(baseline);
  } catch (err) {
    print(`${err instanceof UsageError ? "Usage" : "Error"}: ${printable((err as Error).message)}${err instanceof UsageError ? " See --help." : ""}`);
    return 2;
  }

  const knownKeys = new Set(known.map(keyOf));
  const current = new Set(result.findings.map(keyOf));
  const findings = result.findings.filter((f) => !canBeKnown(f) || !knownKeys.has(keyOf(f)));
  const errors = findings.filter((f) => f.level === "error").length;
  const warnings = findings.length - errors;
  const nothing = result.files.length === 0 && result.findings.length === 0;
  const failed = errors > 0 || (options.strict && warnings > 0);

  if (options.json) {
    print(JSON.stringify({ ok: !failed && !nothing, errors, warnings, ignored: result.findings.length - findings.length, files: result.files, findings }, null, 2));
    return nothing ? 2 : failed ? 1 : 0;
  }
  for (const f of findings) print(printable(`${f.file}:${f.line}:${f.column} ${f.level} [${f.rule}]${f.path ? ` ${f.path}` : ""}: ${f.message}`));
  if (nothing) {
    print(`Error: no data product or data contract was found in ${printable(options.paths.join(", "))}. A contract has 'kind: DataContract', a product 'kind: DataProduct'.`);
    return 2;
  }
  const counts = new Map<string, number>();
  for (const { label } of result.files) counts.set(label, (counts.get(label) ?? 0) + 1);
  if (findings.length > 0) print("");
  print(`${failed ? "FAIL" : "PASS"}: ${errors} error(s), ${warnings} warning(s) in ${printable([...counts].map(([label, n]) => `${n} x ${label}`).join(", ")) || "0 readable files"}.`);
  const ignored = result.findings.length - findings.length;
  if (ignored > 0) print(`${ignored} known finding(s) in ${options.baseline} were ignored.`);
  const fixed = known.filter((k) => !current.has(keyOf(k))).length;
  if (fixed > 0) print(`${fixed} finding(s) in ${options.baseline} are fixed. Run with --update-baseline to remove them.`);
  return failed ? 1 : 0;
}

// `exitCode` instead of `exit()`, which can cut off output that is still on its way to a pipe.
process.exitCode = runDataProductCli(process.argv.slice(2), (line) => console.log(line));
