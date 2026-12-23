/** The commands `compare`, `sql` and `results`. They only read the databases, and write into one folder. */
import fs from "node:fs";
import path from "node:path";
import type { Measured } from "./checks.ts";
import { MAPPING_FILE, MappingError, readMapping, type Mapping } from "./mapping.ts";
import { printable } from "./names.ts";
import { EXIT_CODE, renderReport } from "./report.ts";
import { readResult, ResultError } from "./results.ts";
import { compareResults, compareSqlite, type Outcome } from "./run.ts";
import { writeSql } from "./sql.ts";

const FOLDER = ".reconcile";
const SIDES = ["source", "target"] as const;

const USAGE = `Compares a source with a target, as ${MAPPING_FILE} says. It never changes data.

  reconcile compare     compare two SQLite files, down to the cell
  reconcile sql         write the queries for Oracle and Snowflake, two files for each group
  reconcile results     compare the results of these queries

  --mapping <file>      default: ${MAPPING_FILE}
  --out <folder>        default: ${FOLDER}, next to the mapping
  --cut-off <time>      the moment both sides were read as of, for the report: 2027-01-31T10:00:00Z
  --json                print the report as JSON

The report has names and counts, never values. Those are in details.json, which is not for agents.
Exit code: 0 matched, 1 differences without a decision, 2 something was not compared, or a wrong command.`;

class UsageError extends Error {}

const VALUES = { "--mapping": "mapping", "--out": "out", "--cut-off": "cutOff" } as const;

function readOptions(args: string[]): { mapping: string; out?: string; cutOff?: string; json: boolean } {
  const options: ReturnType<typeof readOptions> = { mapping: MAPPING_FILE, json: false };
  const rest = [...args];
  while (rest.length > 0) {
    const [arg, inline] = rest.shift()!.split(/=(.*)/s) as [string, string | undefined];
    if (arg === "--json") options.json = true;
    else if (arg in VALUES) {
      const value = inline ?? rest.shift();
      if (!value || value.startsWith("--")) throw new UsageError(`${arg} needs a value.`);
      options[VALUES[arg as keyof typeof VALUES]] = value;
    } else throw new UsageError(`Unknown option '${arg}'.`);
  }
  if (options.cutOff && (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(options.cutOff) || Number.isNaN(Date.parse(options.cutOff)))) throw new UsageError("--cut-off needs a date and a time, such as 2027-01-31T10:00:00Z.");
  return options;
}

function readResults(mapping: Mapping, folder: string): Map<string, { source: Measured; target: Measured }> {
  const read = (group: Mapping["groups"][number], side: (typeof SIDES)[number]) => {
    const file = path.join(folder, `${group.name}.${side}.csv`);
    if (!fs.existsSync(file)) throw new ResultError(`'${file}' does not exist. Run the query in ${group.name}.${side}.sql, and save its result there.`);
    return readResult(fs.readFileSync(file, "utf8"), mapping, group, path.basename(file));
  };
  return new Map(mapping.groups.map((g) => [g.name, { source: read(g, "source"), target: read(g, "target") }]));
}

export function runReconcileCli(args: string[], print: (line: string) => void, cwd = process.cwd()): number {
  // `bun run reconcile compare -- --json` keeps the two dashes.
  const [command, ...rest] = args.filter((a) => a !== "--");
  if (!command || command === "help" || command === "--help" || rest.includes("--help")) {
    print(USAGE);
    return command ? 0 : 2;
  }
  try {
    if (!["compare", "sql", "results"].includes(command)) throw new UsageError(`Unknown command '${command}'.`);
    const options = readOptions(rest);
    const file = path.resolve(cwd, options.mapping);
    const mapping = readMapping(file);
    const isSqlite = mapping.source.engine === "sqlite";
    if (command === "compare" && !isSqlite) throw new UsageError("'compare' reads SQLite files. For Oracle and Snowflake, use 'sql' and then 'results'.");
    if (command !== "compare" && isSqlite) throw new UsageError(`'${command}' is for Oracle and Snowflake. For SQLite, use 'compare'.`);

    const out = options.out ? path.resolve(cwd, options.out) : path.join(path.dirname(file), FOLDER);
    const shown = (name: string) => path.relative(cwd, path.join(out, name)) || name;
    const write = (name: string, content: string) => {
      fs.mkdirSync(out, { recursive: true });
      // Results are data, so Git leaves the folder alone.
      if (!fs.existsSync(path.join(out, ".gitignore"))) fs.writeFileSync(path.join(out, ".gitignore"), "*\n");
      fs.writeFileSync(path.join(out, name), content);
    };

    if (command === "sql") {
      for (const group of mapping.groups) for (const side of SIDES) write(`${group.name}.${side}.sql`, writeSql(mapping, group, side));
      print(`Wrote ${mapping.groups.length * 2} queries to ${printable(shown(""))}:`);
      for (const group of mapping.groups) for (const side of SIDES) print(`  ${group.name}.${side}.sql   run it in ${mapping[side].engine}, and save the result as ${group.name}.${side}.csv next to it`);
      print("Then run 'reconcile results'.");
      return 0;
    }

    const run = { mappingFile: path.relative(cwd, file), cutOff: options.cutOff };
    const { report, details }: Outcome = command === "compare" ? compareSqlite(mapping, run) : compareResults(mapping, readResults(mapping, out), run);
    const text = renderReport(report);
    write("report.json", `${JSON.stringify(report, null, 2)}\n`);
    write("report.md", text);
    write("details.json", `${JSON.stringify(details, null, 2)}\n`);
    if (options.json) print(JSON.stringify(report, null, 2));
    else {
      print(text);
      print(`Report: ${printable(shown("report.md"))}`);
      if (Object.keys(details.differences).length > 0) print(`Values of the differences: ${printable(shown("details.json"))}. This file has data in it.`);
    }
    return EXIT_CODE[report.state];
  } catch (err) {
    const kind = err instanceof UsageError ? "Usage" : err instanceof MappingError ? "Mapping" : err instanceof ResultError ? "Result" : "Error";
    print(`${kind}: ${printable((err as Error).message)}${kind === "Usage" ? " See --help." : ""}`);
    return 2;
  }
}
