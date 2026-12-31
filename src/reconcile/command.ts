/** The commands of `sdd reconcile`. They only read the databases, and write into one folder. */
import fs from "node:fs";
import path from "node:path";
import { isSlice, type Measured } from "./checks.ts";
import { checkPlainFile, ensureSafeOutputDir, InputError, readInputFile, readPlainFile, writeSafeOutputFile } from "./files.ts";
import { evaluateInventory, parseInventory, readSqliteInventory, writeInventorySql, type Coverage, type Inventory } from "./inventory.ts";
import { appendLedger, compareEntries, LEDGER_FILE, LedgerError, readLedger, type LedgerEntry } from "./ledger.ts";
import { buildLineage, LINEAGE_FILE, mergeInputs, readContractLineage, readDbtManifest, readDependencies, readGetLineage, readLineage, readManualLineage, readMigrationAgent, writeLineage, type Lineage, type LineageInput } from "./lineage.ts";
import { findTables, MAPPING_FILE, MappingError, readMapping, type Mapping, type TableMapping } from "./mapping.ts";
import { MOMENT_HELP, readDuration, readMoment } from "./moments.ts";
import { type Engine, parseName, printable, SERVER_ENGINES, type ServerEngine } from "./names.ts";
import { buildReconcilePlan, readLoaderConfig, validateLoaderConfig } from "./plan.ts";
import { count, type Details, EXIT_CODE, renderReport, worst } from "./report.ts";
import { buildReladiffPlan, readReladiffResult, RELADIFF_FOLDER, RELADIFF_PLAN_FILE, RELADIFF_RUNNER, RELADIFF_RUNNER_FILE, reladiffHelp, type ReladiffResult } from "./reladiff.ts";
import { readResult, ResultError } from "./results.ts";
import { compareResults, compareSqlite, type Outcome } from "./run.ts";
import { RUN_ID, writeSql, type Tracking } from "./sql.ts";
import { evaluateRuns, readBaselines, type RunStatus } from "./status.ts";
import { evaluateSwitchover } from "./switchover.ts";
import { renderCoverage, renderLineage, renderStatus, renderSwitchover, title, type Impact } from "./views.ts";

export const RECONCILE_FOLDER = ".reconcile";
const SIDES = ["source", "target"] as const;
export const DETAILS_FILE = "details.json";
/** What `compare` and `results` write. Only the last one has values of the data. */
const REPORTS = ["report.json", "report.md", DETAILS_FILE];
export const inventorySqlFile = (engine: ServerEngine): string => `inventory.${engine}.sql`;
export const DRAFT_FILE = "reconcile.draft.yaml";

const USAGE = `Compares a source with a target, as ${MAPPING_FILE} says. It never loads or changes data.

Compare
  reconcile compare        compare two SQLite files, down to the cell
  reconcile sql            write the queries for two databases on a server, two files for each group
  reconcile reladiff       write the plan and the script that compare their rows with reladiff
  reconcile results        compare the results of these queries, and with --reladiff <folder> of that script

Is that everything?
  reconcile inventory-sql  write the query that lists all objects of a schema (--schemas A,B)
  reconcile inventory      say for each object of the source what happened to it
  reconcile lineage        collect who reads what, and show the holes
  reconcile plan           draft a mapping, and check the settings of the loader

Is it still true?
  reconcile record-load    add a load, or with --rehearsal a rehearsal, to the record of runs
  reconcile approve        a person renews an approval that is open again
  reconcile status         what still matches after all loads
  reconcile switchover     what is missing for the final switch

What do the rows look like?
  reconcile details        show the values behind the differences of one group. Only when a person allows it

Everywhere
  --mapping <file>         default: ${MAPPING_FILE}
  --out <folder>           default: ${RECONCILE_FOLDER}, next to the mapping
  --json                   print the result as JSON
Runs
  --run <id>               the name of the run. compare and results add it to the record
  --cut-off <time>         the moment both sides were read as of: 2027-01-31T10:00:00Z
  --ledger <file>          the record of runs. Default: ${LEDGER_FILE} in the folder of --out
  --started, --finished    when a load, a rehearsal or the queries of 'results' ran
record-load
  --mode full|delta  --group <name>  --table <source>  --target <target>  --slices 2027-01,2027-02
  --rehearsal --freeze-ms <n>  [--group a,b]  [--notes <text>]
approve
  --group <name> --table <source> [--target <target>] [--rule <id>] --by <name> --because <text>
inventory, status, switchover, plan
  --inventory <file>       the result of that query. SQLite is read directly
inventory-sql
  --engine <name>          ${SERVER_ENGINES.join(", ")}. Default: as the mapping says, or oracle
results
  --reladiff <folder>      where reladiff_runner.py wrote its results: ${RECONCILE_FOLDER}/${RELADIFF_FOLDER}
  --lineage <file>         ${LINEAGE_FILE}, which 'reconcile lineage' writes
lineage                    each of these can be there several times
  --deps <file>            ALL_DEPENDENCIES of Oracle       --dbt <file>     manifest.json of dbt
  --sf-lineage <file>      of Snowflake's migration agent   --odcs <file>    a data contract
  --get-lineage <file>     GET_LINEAGE of Snowflake         --manual <file>  what a person knows
  --impact <table>         what shows wrong data when this table does
details
  --group <name>           one group, never all of them
  --allow-values           a person has agreed that the values of this group are shown
plan
  --db <file> [--target <file>]   two SQLite files, when there is no mapping yet
  --loader-config <file>   warn about settings that would damage the target
switchover
  --freeze-window <time>   how long the source may stand still: 30m, 4h
  --rollback-plan <text or file>

The report has names and counts, never values. Those are in details.json, which is not for agents:\n'details' shows one group of it, when a person allows that.
Exit code: 0 matched, 1 differences without a decision, 2 something was not compared or is outdated, or a wrong command.`;

class UsageError extends Error {}

const VALUES = ["mapping", "out", "cut-off", "run", "ledger", "started", "finished", "mode", "group", "table", "target", "slices", "freeze-ms", "notes", "rule", "by", "because", "inventory", "lineage", "impact", "db", "loader-config", "freeze-window", "rollback-plan", "schemas", "engine", "reladiff"] as const;
const LISTS = ["deps", "sf-lineage", "get-lineage", "dbt", "odcs", "manual"] as const;
const SWITCHES = ["json", "rehearsal", "allow-values"] as const;
type Value = (typeof VALUES)[number];
type List = (typeof LISTS)[number];
type Switch = (typeof SWITCHES)[number];
type Flag = Value | List | Switch;

const EVERYWHERE: Flag[] = ["mapping", "out", "json"];
/** What else each command reads. Any other option would look as if it had done something. */
const COMMANDS = {
  compare: ["cut-off", "run", "ledger"],
  sql: ["cut-off", "run"],
  reladiff: ["cut-off", "run"],
  results: ["cut-off", "run", "ledger", "started", "reladiff"],
  "inventory-sql": ["schemas", "engine"],
  inventory: ["inventory", "lineage", "ledger"],
  lineage: [...LISTS, "inventory", "impact"],
  plan: ["inventory", "lineage", "db", "target", "loader-config", "schemas"],
  "record-load": ["run", "ledger", "mode", "group", "table", "target", "slices", "cut-off", "started", "finished", "rehearsal", "freeze-ms", "notes"],
  approve: ["run", "ledger", "group", "table", "target", "rule", "by", "because"],
  status: ["inventory", "lineage", "ledger"],
  switchover: ["inventory", "lineage", "ledger", "freeze-window", "rollback-plan"],
  details: ["group", "allow-values"],
} as const satisfies Record<string, readonly Flag[]>;
type Command = keyof typeof COMMANDS;

interface Options {
  values: Partial<Record<Value, string>>;
  lists: Partial<Record<List, string[]>>;
  switches: Set<Switch>;
}

const find = <T extends string>(list: readonly T[], text: string): T | undefined => list.find((x) => x === text);

/** Whether an existing `.gitignore` inside `--out` ignores both `details.json` and `*.csv` without un-ignoring them. */
function gitignoreExcludesPrivate(content: string): boolean {
  let ignoresDetails = false;
  let ignoresCsv = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const pat = (negated ? line.slice(1) : line).replace(/^\//, "").toLowerCase();
    if (pat === "*" || pat === "**" || pat === "**/*") {
      ignoresDetails = !negated;
      ignoresCsv = !negated;
    } else if (pat === "details.json" || pat === "*details.json*" || pat === "*.json" || pat === "**/details.json") {
      ignoresDetails = !negated;
    } else if (pat === "*.csv" || pat === "*.csv*" || pat === "**/*.csv") {
      ignoresCsv = !negated;
    }
  }
  return ignoresDetails && ignoresCsv;
}

function readOptions(command: Command, args: string[]): Options {
  const options: Options = { values: {}, lists: {}, switches: new Set() };
  const allowed = new Set<string>([...EVERYWHERE, ...COMMANDS[command]]);
  const rest = [...args];
  while (rest.length > 0) {
    const [arg, inline] = rest.shift()!.split(/=(.*)/s) as [string, string | undefined];
    const flag = arg.startsWith("--") ? arg.slice(2) : "";
    const [value, list, isSwitch] = [find(VALUES, flag), find(LISTS, flag), find(SWITCHES, flag)];
    if (!value && !list && !isSwitch) throw new UsageError(`Unknown option '${arg}'.`);
    if (!allowed.has(flag)) throw new UsageError(`${arg} is not for 'reconcile ${command}'.`);
    if (isSwitch) {
      if (inline !== undefined) throw new UsageError(`${arg} takes no value.`);
      options.switches.add(isSwitch);
      continue;
    }
    const text = inline ?? rest.shift();
    if (!text || text.startsWith("--")) throw new UsageError(`${arg} needs a value.`);
    if (list) (options.lists[list] ??= []).push(text);
    else options.values[value!] = text;
  }
  const { run, started, finished } = options.values;
  const cutOff = options.values["cut-off"];
  if (cutOff && (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(cutOff) || Number.isNaN(Date.parse(cutOff)))) throw new UsageError("--cut-off needs a date and a time, such as 2027-01-31T10:00:00Z.");
  if (run && !RUN_ID.test(run)) throw new UsageError("--run needs a name of letters, digits, '.', '_', ':' and '-', such as 2027-01-31 or 14.");
  for (const [flag, moment] of [["--started", started], ["--finished", finished]] as const) if (moment && readMoment(moment) === undefined) throw new UsageError(`${flag} needs ${MOMENT_HELP}.`);
  return options;
}

/** One command, with everything that several commands need. */
class Session {
  readonly file: string;
  readonly out: string;
  readonly json: boolean;
  readonly now = new Date();
  private known?: Mapping;

  constructor(
    readonly command: Command,
    readonly options: Options,
    readonly print: (line: string) => void,
    readonly cwd: string,
  ) {
    this.file = path.resolve(cwd, options.values.mapping ?? MAPPING_FILE);
    this.out = options.values.out ? path.resolve(cwd, options.values.out) : path.join(path.dirname(this.file), RECONCILE_FOLDER);
    this.json = options.switches.has("json");
  }

  get mapping(): Mapping {
    return (this.known ??= readMapping(this.file, this.cwd));
  }
  get isSqlite(): boolean {
    return this.mapping.source.engine === "sqlite";
  }

  value(flag: Value): string | undefined {
    return this.options.values[flag];
  }
  required(flag: Value): string {
    return this.value(flag) ?? this.wrong(`'reconcile ${this.command}' needs --${flag}.`);
  }
  wrong(message: string): never {
    throw new UsageError(message);
  }
  /** For the record and for queries, which are read on other computers and at other times. */
  cutOff(): string | undefined {
    const text = this.value("cut-off");
    return text !== undefined && readMoment(text) === undefined ? this.wrong(`--cut-off needs ${MOMENT_HELP}.`) : text;
  }
  input(file: string): { content: string; what: string } {
    return { content: readInputFile(path.resolve(this.cwd, file), this.cwd), what: path.basename(file) };
  }

  shown(file: string): string {
    return printable(path.relative(this.cwd, path.resolve(this.out, file)) || ".");
  }
  /** `names`: what will be written there. Looked at first, so that a link stops the command before it has done anything. */
  prepareFolder(names: string[] = []): void {
    ensureSafeOutputDir(this.out, [".gitignore", ...names], { workspace: this.cwd });
    // Results are data, so Git leaves the folder alone.
    const ignoreFile = path.join(this.out, ".gitignore");
    const existing = readPlainFile(ignoreFile, this.cwd);
    if (existing === undefined) {
      writeSafeOutputFile(this.out, ".gitignore", "*\n", { workspace: this.cwd });
    } else if (names.some((name) => name === DETAILS_FILE || name.endsWith(".sql")) && !gitignoreExcludesPrivate(existing)) {
      throw new InputError(`'${ignoreFile}' does not ignore ${DETAILS_FILE} and *.csv. Remove it, add those rules, or choose an empty --out folder.`);
    }
  }
  write(name: string, content: string): void {
    this.prepareFolder([name]);
    writeSafeOutputFile(this.out, name, content, { workspace: this.cwd, ...(name === DETAILS_FILE ? { mode: 0o600 } : {}) });
  }

  get ledgerFile(): string {
    const named = this.value("ledger");
    return named ? path.resolve(this.cwd, named) : path.join(this.out, LEDGER_FILE);
  }
  /** A link counts, and is refused when it is read. */
  get hasRecord(): boolean {
    return fs.lstatSync(this.ledgerFile, { throwIfNoEntry: false }) !== undefined;
  }
  /** Undefined when nobody has started a record. One that was named has to be there. */
  readRecord(): LedgerEntry[] | undefined {
    if (this.hasRecord) return readLedger(this.ledgerFile, this.cwd);
    return this.value("ledger") ? this.wrong(`The record of runs '${this.value("ledger")}' does not exist.`) : undefined;
  }
  record(entries: LedgerEntry[]): void {
    if (!this.value("ledger")) this.prepareFolder();
    appendLedger(this.ledgerFile, entries, this.cwd);
  }
  newRun(): string {
    return this.value("run") ?? `${this.command}-${this.now.toISOString().replace(/[-:.]/g, "")}`;
  }

  /** What the source has. Undefined when only a DBA can say it, and has not yet. */
  inventory(): Inventory | undefined {
    const file = this.value("inventory");
    if (this.isSqlite) return file ? this.wrong("--inventory is for databases on a server. A SQLite file is read directly.") : readSqliteInventory(this.mapping.source.path!, this.cwd);
    if (!file) return undefined;
    const { content, what } = this.input(file);
    return parseInventory(content, what, this.mapping.source.schemas, this.mapping.source.engine, this.mapping.source.database);
  }
  lineageInputs(): LineageInput[] {
    const file = this.value("lineage");
    if (!file) return [];
    const { content, what } = this.input(file);
    return [readLineage(content, what)];
  }
  lineage(inventory: Inventory | undefined): Lineage {
    return buildLineage(this.lineageInputs(), { engine: this.mapping.source.engine, mapping: this.mapping, inventory });
  }
  coverage(inventory: Inventory, runs: RunStatus | undefined, lineage: Lineage): Coverage {
    const { source, target, groups } = this.mapping;
    // Before and after a change, both can be in one file.
    const both = source.path !== undefined && target.path !== undefined && fs.existsSync(target.path) && fs.realpathSync(source.path) === fs.realpathSync(target.path);
    return evaluateInventory(this.mapping, inventory, { runs, lineage, ignore: both ? groups.flatMap((g) => g.tables.map((t) => t.to)) : [] });
  }

  /** The one table that --group, --table and --target mean. */
  table(): TableMapping {
    const [group, table, target] = [this.required("group"), this.required("table"), this.value("target")];
    if (!this.mapping.groups.some((g) => g.name === group)) this.wrong(`The mapping has no group '${group}'.`);
    let meant: TableMapping[];
    try {
      meant = findTables(this.mapping, table, target).filter((t) => t.group === group);
    } catch (err) {
      return this.wrong((err as Error).message);
    }
    if (meant.length === 0) this.wrong(`The group '${group}' has no table '${table}'${target ? ` that becomes '${target}'` : ""}.`);
    if (meant.length > 1) this.wrong(`'${table}' becomes ${meant.map((t) => t.toLabel).join(" and ")}. Say with --target which one is meant.`);
    return meant[0]!;
  }
  /** Whether the source alone does not say which table is meant. */
  needsTarget(table: TableMapping): boolean {
    return this.mapping.groups.flatMap((g) => g.tables).filter((t) => t.sourceKey === table.sourceKey).length > 1;
  }
}

/** With `isPartial`, a group whose queries nobody ran is left out. One that has only one of both results is a mistake all the same. */
function readResults({ mapping, out: folder, cwd }: Session, tracking: Tracking, isPartial = false): Map<string, { source: Measured; target: Measured }> {
  const read = (group: Mapping["groups"][number], side: (typeof SIDES)[number]) => {
    const file = path.join(folder, `${group.name}.${side}.csv`);
    const content = readPlainFile(file, cwd);
    if (content === undefined) throw new ResultError(`'${file}' does not exist. Run the query in ${group.name}.${side}.sql, and save its result there.`);
    return readResult(content, mapping, group, path.basename(file), { side, ...tracking });
  };
  const wasRun = (group: Mapping["groups"][number]) => SIDES.some((side) => fs.lstatSync(path.join(folder, `${group.name}.${side}.csv`), { throwIfNoEntry: false }) !== undefined);
  return new Map(mapping.groups.filter((g) => !isPartial || wasRun(g)).map((g) => [g.name, { source: read(g, "source"), target: read(g, "target") }]));
}

function sql(s: Session): number {
  const { mapping } = s;
  const tracking = { run: s.value("run"), cutOff: s.cutOff() };
  s.prepareFolder(mapping.groups.flatMap((g) => SIDES.map((side) => `${g.name}.${side}.sql`)));
  for (const group of mapping.groups) for (const side of SIDES) s.write(`${group.name}.${side}.sql`, writeSql(mapping, group, side, tracking));
  s.print(`Wrote ${mapping.groups.length * 2} queries to ${s.shown("")}:`);
  for (const group of mapping.groups) for (const side of SIDES) s.print(`  ${group.name}.${side}.sql   run it in ${mapping[side].engine}, and save the result as ${group.name}.${side}.csv next to it`);
  s.print(`Then run 'reconcile results${tracking.run ? ` --run ${tracking.run}` : ""}${tracking.cutOff ? ` --cut-off ${tracking.cutOff}` : ""}'.`);
  return 0;
}

/** The plan and the script for reladiff, in a folder of their own that Git ignores whatever stands around it. */
function reladiff(s: Session): number {
  const tracking = { run: s.value("run"), cutOff: s.cutOff() };
  const plan = buildReladiffPlan(s.mapping, tracking);
  // What the script writes there has values in it, so the folder has to be as safe as the one for details.json.
  s.prepareFolder([DETAILS_FILE]);
  const folder = path.join(s.out, RELADIFF_FOLDER);
  ensureSafeOutputDir(folder, [".gitignore", RELADIFF_PLAN_FILE, RELADIFF_RUNNER_FILE], { workspace: s.cwd });
  const ignored = readPlainFile(path.join(folder, ".gitignore"), s.cwd);
  if (ignored === undefined) writeSafeOutputFile(folder, ".gitignore", "*\n", { workspace: s.cwd });
  else if (!/^\s*\*\s*$/.test(ignored)) throw new InputError(`'${path.join(folder, ".gitignore")}' does not ignore everything in its folder. Remove it, or choose an empty --out folder.`);
  writeSafeOutputFile(folder, RELADIFF_PLAN_FILE, `${JSON.stringify(plan, null, 2)}\n`, { workspace: s.cwd });
  writeSafeOutputFile(folder, RELADIFF_RUNNER_FILE, RELADIFF_RUNNER, { workspace: s.cwd });
  const open = plan.tables.filter((t) => !t.eligible);
  if (s.json) s.print(JSON.stringify(plan, null, 2));
  else {
    s.print(`Wrote ${s.shown(path.join(RELADIFF_FOLDER, RELADIFF_PLAN_FILE))} and ${RELADIFF_RUNNER_FILE}, for ${plan.tables.length - open.length} of ${count(plan.tables.length, "table")}. A person or CI runs it:`);
    s.print(reladiffHelp(s.shown(RELADIFF_FOLDER), tracking).join("\n"));
    if (open.length > 0) s.print(["Not with reladiff:", ...open.map((t) => printable(`- ${t.from}: ${t.ineligibleReason}`))].join("\n"));
  }
  return 0;
}

/** The queries cannot have started before they were written. Always retains the earliest known start, including reladiff's own timestamp. */
function startOfQueries(s: Session, ran: Iterable<string>, reladiffResult?: ReladiffResult): string {
  const given = s.value("started");
  const reladiffMs = reladiffResult ? readMoment(reladiffResult.started)! : undefined;
  if (given) {
    const givenMs = readMoment(given)!;
    return reladiffMs !== undefined && reladiffMs < givenMs ? new Date(reladiffMs).toISOString() : given;
  }
  const groups = [...ran];
  // The script says itself when it started.
  if (reladiffResult && groups.length === 0) return reladiffResult.started;
  const files = groups.flatMap((g) => SIDES.map((side) => path.join(s.out, `${g}.${side}.sql`)));
  const written = files.map((f) => checkPlainFile(f, s.cwd)?.mtimeMs);
  if (written.includes(undefined)) s.wrong("The record needs the moment when the first query was started. Say it with --started.");
  return new Date(Math.min(...written.map((ms) => Math.floor(ms!)), ...(reladiffMs !== undefined ? [reladiffMs] : []))).toISOString();
}

function compare(s: Session): number {
  const { mapping, command } = s;
  s.prepareFolder(REPORTS);
  // Whoever has started a record wants every comparison in it. A worse one that is missing would leave an older result standing.
  const isRecorded = s.value("run") !== undefined || s.value("ledger") !== undefined || s.hasRecord;
  const entries = isRecorded ? readLedger(s.ledgerFile, s.cwd) : [];
  const run = { run: s.newRun(), cutOff: isRecorded ? s.cutOff() : s.value("cut-off") };
  const options = { mappingFile: path.relative(s.cwd, s.file), cutOff: run.cutOff, workspace: s.cwd, ...(isRecorded ? { baselines: readBaselines(mapping, entries) } : {}) };
  let outcome: Outcome;
  let started = s.now.toISOString();
  if (command === "compare") outcome = compareSqlite(mapping, options);
  else {
    const tracking = { run: s.value("run"), cutOff: s.value("cut-off") === undefined ? undefined : s.cutOff() };
    const folder = s.value("reladiff");
    const rows = folder === undefined ? undefined : readReladiffResult(path.resolve(s.cwd, folder), mapping, tracking, s.cwd);
    const measured = readResults(s, tracking, rows !== undefined);
    outcome = compareResults(mapping, measured, options, rows);
    if (isRecorded) started = startOfQueries(s, measured.keys(), rows);
  }
  if (isRecorded) s.record(compareEntries(mapping, outcome, { ...run, started, finished: new Date().toISOString() }));
  const { report, details } = outcome;
  const text = renderReport(report);
  s.write("report.json", `${JSON.stringify(report, null, 2)}\n`);
  s.write("report.md", text);
  s.write(DETAILS_FILE, `${JSON.stringify(details, null, 2)}\n`);
  if (s.json) s.print(JSON.stringify(report, null, 2));
  else {
    s.print(text);
    s.print(`Report: ${s.shown("report.md")}`);
    if (Object.keys(details.differences).length > 0) s.print(`Values of the differences: ${s.shown(DETAILS_FILE)}. This file has data in it.`);
    if (isRecorded) s.print(`Recorded as the run ${run.run}. 'reconcile status' says what holds after all loads.`);
  }
  return EXIT_CODE[report.state];
}

const readSchemas = (s: Session, text: string, engine: Engine): string[] =>
  text.split(",").map((name) => {
    try {
      const parts = parseName(name, engine);
      if (parts.length === 1) return parts[0]!;
    } catch {
      // The same message as for a name with two parts.
    }
    return s.wrong("--schemas needs names of schemas with commas between them, such as SALES,HR.");
  });

function inventorySql(s: Session): number {
  const [given, named] = [s.value("schemas"), s.value("engine")];
  if (named !== undefined && !find(SERVER_ENGINES, named)) s.wrong(`--engine has to be one of ${SERVER_ENGINES.join(", ")}.`);
  // With --schemas, it works before there is a mapping.
  const known = given === undefined || fs.existsSync(s.file) ? s.mapping.source : undefined;
  if (named !== undefined && known && known.engine !== "sqlite" && known.engine !== named) s.wrong(`The source of the mapping is ${known.engine}, not ${named}.`);
  const engine = named !== undefined ? find(SERVER_ENGINES, named)! : given && known?.engine === "sqlite" ? "oracle" : (known?.engine ?? "oracle");
  if (engine === "sqlite") return s.wrong("'inventory-sql' is for databases on a server. 'reconcile inventory' reads a SQLite file directly.");
  const schemas = given ? readSchemas(s, given, engine) : (known?.schemas ?? s.wrong("Which schemas? Write them into 'source.schemas' of the mapping, or say --schemas SALES,HR."));
  const file = inventorySqlFile(engine);
  s.write(file, writeInventorySql(schemas, engine));
  s.print(`Wrote ${s.shown(file)}. It reads the dictionary only. Run it in ${engine}, save the result as CSV, and then run 'reconcile inventory --inventory <file>'.`);
  return 0;
}

function inventory(s: Session): number {
  const list = s.inventory() ?? s.wrong("Which objects does the source have? Run the query of 'reconcile inventory-sql', and give its result with --inventory.");
  const entries = s.readRecord();
  const coverage = s.coverage(list, entries && evaluateRuns(s.mapping, entries, s.now), s.lineage(list));
  s.print(s.json ? JSON.stringify(coverage, null, 2) : `${title(coverage.state)}\n\n${renderCoverage(coverage)}`);
  return EXIT_CODE[coverage.state];
}

function lineage(s: Session): number {
  const { engine, schemas } = s.mapping.source;
  const readers: Record<List, (content: string, what: string) => LineageInput> = {
    deps: (c, w) => readDependencies(c, w, schemas, engine === "sqlite" ? undefined : engine),
    "sf-lineage": (c, w) => readMigrationAgent(c, w, engine),
    "get-lineage": readGetLineage,
    dbt: readDbtManifest,
    odcs: (c, w) => readContractLineage(c, w, "person", engine),
    manual: (c, w) => readManualLineage(c, w, engine),
  };
  const inputs = LISTS.flatMap((flag) =>
    (s.options.lists[flag] ?? []).map((file) => {
      const { content, what } = s.input(file);
      return readers[flag](content, what);
    }),
  );
  const list = s.inventory();
  if (inputs.length === 0 && !list) s.wrong("'reconcile lineage' needs at least one source, such as --deps or --dbt.");
  const input = mergeInputs(inputs);
  const all = buildLineage([input], { engine, mapping: s.mapping, inventory: list });
  const { downstreamImpact, ...facts } = all;
  const table = s.value("impact");
  const impact = table === undefined ? undefined : (downstreamImpact(table) ?? s.wrong(`The lineage does not know '${table}'.`));
  s.write(LINEAGE_FILE, writeLineage(input));
  if (s.json) s.print(JSON.stringify({ ...facts, ...(impact ? { impact: { table, objects: impact } } : {}) }, null, 2));
  else {
    if (impact) s.print(printable(impact.length > 0 ? `When ${table} is wrong, so are: ${impact.map((o) => `${o.name}${o.kind ? ` (${o.kind})` : ""}`).join(", ")}.` : `Nothing that the lineage knows reads ${table}.`));
    s.print(renderLineage(all));
    s.print(`\nWrote ${s.shown(LINEAGE_FILE)}, for --lineage of the other commands.`);
  }
  return all.holes.length + all.unlistedObjects.length > 0 ? 2 : 0;
}

function plan(s: Session): number {
  const [db, listFile, loader] = [s.value("db"), s.value("inventory"), s.value("loader-config")];
  const hasMapping = fs.existsSync(s.file);
  let code = 0;
  const result: Record<string, unknown> = {};
  if (db || listFile || !loader) {
    if (db && listFile) s.wrong("--db is for SQLite and --inventory for databases on a server, so only one of them can be there.");
    if (!db && !listFile && !(hasMapping && s.isSqlite)) s.wrong("'reconcile plan' needs the objects of the source: --inventory with the result of 'reconcile inventory-sql', or --db with a SQLite file.");
    let list: Inventory;
    if (listFile) {
      const { content, what } = s.input(listFile);
      const schemas = s.value("schemas");
      const engine = hasMapping ? s.mapping.source.engine : "any";
      list = parseInventory(content, what, undefined, engine, hasMapping ? s.mapping.source.database : undefined);
      // Which names the schemas have, only the list says when there is no mapping yet.
      const expected = schemas ? readSchemas(s, schemas, list.engine) : hasMapping ? s.mapping.source.schemas : undefined;
      if (expected) list = parseInventory(content, what, expected, engine);
    } else list = readSqliteInventory(db ? path.resolve(s.cwd, db) : s.mapping.source.path!);
    const folder = path.dirname(s.file);
    const isSqlite = list.engine === "sqlite";
    const targetFile = s.value("target");
    if (targetFile && !isSqlite) s.wrong("--target is for SQLite.");
    const relative = (file: string) => path.relative(folder, file) || file;
    const draft = buildReconcilePlan(list, buildLineage(s.lineageInputs(), { engine: list.engine, inventory: list }), {
      sourcePath: isSqlite ? relative(db ? path.resolve(s.cwd, db) : s.mapping.source.path!) : undefined,
      target: isSqlite ? { engine: "sqlite", path: relative(targetFile ? path.resolve(s.cwd, targetFile) : !db && hasMapping ? s.mapping.target.path! : path.join(folder, "target.sqlite")) } : hasMapping
          ? { engine: s.mapping.target.engine, database: s.mapping.target.database }
          : { engine: "snowflake" },
      maxParallelReads: hasMapping ? s.mapping.maxParallelReads : undefined,
    });
    s.write(DRAFT_FILE, draft.yaml);
    result.plan = draft;
    if (!s.json) {
      s.print(`Wrote the draft ${s.shown(DRAFT_FILE)}: ${count(draft.groups.length, "group")}, ${count(draft.groups.reduce((n, g) => n + g.tables.length, 0), "table or view").replace("table or views", "tables and views")}. Read it, correct it, and save it as ${printable(path.relative(s.cwd, s.file) || MAPPING_FILE)}.`);
      if (draft.questions.length > 0) s.print(["", "Only a person can answer these:", ...draft.questions.map((q) => `- ${printable(q)}`)].join("\n"));
    }
  }
  if (loader) {
    const { content, what } = s.input(loader);
    const findings = validateLoaderConfig(readLoaderConfig(content, what), s.mapping);
    result.loader = findings;
    if (findings.some((f) => f.level === "error")) code = 1;
    if (!s.json) s.print(findings.length === 0 ? "The settings of the loader: nothing found." : ["The settings of the loader:", ...findings.map((f) => printable(`- ${f.level}${f.table ? `, ${f.table}` : ""}: ${f.message} [${f.rule}]`))].join("\n"));
  }
  if (s.json) s.print(JSON.stringify(result, null, 2));
  return code;
}

function recordLoad(s: Session): number {
  const { mapping } = s;
  const run = s.required("run");
  const started = s.required("started");
  const finished = s.value("finished") ?? s.now.toISOString();
  if (s.options.switches.has("rehearsal")) {
    for (const flag of ["mode", "table", "target", "slices", "cut-off"] as const) if (s.value(flag)) s.wrong(`--${flag} is for a load, not for a rehearsal.`);
    const freeze = s.required("freeze-ms");
    if (!/^[1-9]\d{0,11}$/.test(freeze)) s.wrong("--freeze-ms needs the milliseconds that the source stood still, as a whole number.");
    if (Number(freeze) > readMoment(finished)! - readMoment(started)!) s.wrong("The source cannot have stood still for longer than the rehearsal took.");
    const groups = s.value("group")?.split(",").map((g) => g.trim()) ?? mapping.groups.map((g) => g.name);
    const unknown = groups.find((g) => !mapping.groups.some((x) => x.name === g));
    if (unknown !== undefined) s.wrong(`The mapping has no group '${unknown}'.`);
    s.record([{ run, kind: "rehearsal", started, finished, freeze_duration_ms: Number(freeze), groups: [...new Set(groups)], ...(s.value("notes") ? { notes: s.value("notes") } : {}) }]);
    s.print(`Recorded the rehearsal ${run}.`);
    return 0;
  }
  for (const flag of ["freeze-ms", "notes"] as const) if (s.value(flag)) s.wrong(`--${flag} is only for a rehearsal.`);
  const table = s.table();
  const mode = s.required("mode");
  if (mode !== "full" && mode !== "delta") return s.wrong("--mode has to be full or delta.");
  const slices = s.value("slices")?.split(",").map((x) => x.trim());
  // Not named, because it can be a value of the data.
  if (slices?.some((x) => x === "" || !isSlice(x))) s.wrong("--slices needs years, months or days of the calendar, such as 2027-01,2027-02. One of them is something else.");
  const cutOff = s.cutOff();
  s.record([
    { run, kind: "load", mode, group: table.group, table: table.label, target: table.toLabel, ...(slices ? { slices: [...new Set(slices)] } : {}), ...(cutOff ? { cut_off: cutOff } : {}), started, finished, mapping: mapping.sha },
  ]);
  s.print(`Recorded the ${mode} load ${run} of ${printable(table.label)}. Compare it now: until then, it is outdated.`);
  if (!cutOff) s.print("It names no --cut-off, so nobody can say whether the tables of its group show the same moment.");
  return 0;
}

function approve(s: Session): number {
  const table = s.table();
  const [by, because, ruleId] = [s.required("by"), s.required("because"), s.value("rule")];
  const rule = ruleId === undefined ? undefined : (table.expected.find((e) => e.id === ruleId) ?? s.wrong(`${table.label} has no expected difference '${ruleId}'.`));
  if (rule && !rule.approvedBy) s.wrong(`'${ruleId}' has no 'approved_by' in the mapping. Add it first: that changes the rule, and this approval is about exactly one version of it.`);
  s.record([
    { run: s.newRun(), kind: "approve", group: table.group, from: table.label, to: table.toLabel, table_sha: table.sha, ...(rule ? { rule_id: rule.id, rule_sha: rule.sha } : {}), approved_by: by, because, approved_at: s.now.toISOString() },
  ]);
  s.print(printable(`Recorded: ${by} approves ${rule ? `'${rule.id}' of ${table.label}` : `the mapping of ${table.label}, with its rules (${table.expected.map((e) => e.id).join(", ") || "none"}) and the columns that stopped it`}, as it is now. A change of it opens the question again.`));
  return 0;
}

function status(s: Session): number {
  const { mapping } = s;
  const runs = evaluateRuns(mapping, s.readRecord() ?? [], s.now);
  const list = s.inventory();
  const all = s.lineage(list);
  const coverage = list && s.coverage(list, runs, all);
  const state = worst([runs.state, coverage?.state ?? "not-compared"]);
  const impact: Impact = new Map(s.value("lineage") ? runs.groups.flatMap((g) => g.tables).map((t) => [t.table, (all.downstreamImpact(t.table) ?? []).map((o) => o.name)]) : []);
  const others = "Nobody has listed the other objects of the source. Give the list with --inventory.";
  if (s.json) {
    s.print(JSON.stringify({ state, mapping: { file: path.relative(s.cwd, s.file), sha: mapping.sha }, evaluatedAt: s.now.toISOString(), groups: runs.groups, inventory: coverage ?? null, holes: all.holes, impact: Object.fromEntries(impact), notes: [...runs.notes, ...(list ? [] : [others])] }, null, 2));
  } else {
    s.print(`# Status\n\n${title(state)}\n\n${renderStatus(runs, impact)}`);
    s.print(`\n## Objects of the source\n\n${coverage ? renderCoverage(coverage) : others}`);
    if (all.holes.length > 0) s.print(`\n## Holes in the lineage\n\n${all.holes.map((h) => printable(`- ${h.object}: ${h.because}`)).join("\n")}`);
  }
  return EXIT_CODE[state];
}

function switchover(s: Session): number {
  const [window, rollback] = [s.value("freeze-window"), s.value("rollback-plan")];
  const freezeWindowMs = window === undefined ? undefined : (readDuration(window) ?? s.wrong("--freeze-window needs a time such as 30m, 4h or 2d."));
  let rollbackPlan = rollback;
  if (rollback !== undefined) {
    const file = path.resolve(s.cwd, rollback);
    const isFile = !/[\r\n]/.test(rollback) && rollback.length < 1000 && fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    if (isFile) rollbackPlan = s.input(rollback).content.trim() === "" ? s.wrong(`'${rollback}' is empty.`) : `as ${rollback} says`;
    else if (/^\S+\.(?:md|txt|docx?|pdf|ya?ml)$/i.test(rollback)) s.wrong(`The rollback plan '${rollback}' does not exist.`);
  }
  const entries = s.readRecord() ?? [];
  const runs = evaluateRuns(s.mapping, entries, s.now);
  const list = s.inventory();
  const all = s.lineage(list);
  const result = evaluateSwitchover(s.mapping, entries, { now: s.now, freezeWindowMs, rollbackPlan, runs, inventory: list && s.coverage(list, runs, all), ...(s.value("lineage") || list ? { lineage: all } : {}) });
  s.print(s.json ? JSON.stringify(result, null, 2) : renderSwitchover(result));
  return result.ready ? 0 : result.state === "different" ? 1 : 2;
}

/**
 * The values behind the differences of one group. It never says what else is in the file: who allows one group has not
 * allowed the others. The groups are those that the comparison wrote, whatever the mapping says by now.
 */
function details(s: Session): number {
  const group = s.required("group");
  if (!s.options.switches.has("allow-values")) s.wrong("'reconcile details' shows values of the data. Ask the person who is responsible for them. When they agree, for this one group, add --allow-values.");
  const file = path.join(s.out, DETAILS_FILE);
  const content = readPlainFile(file, s.cwd) ?? s.wrong(`There is no ${s.shown(DETAILS_FILE)}. Compare first.`);
  const all = readDetails(content);
  const ids = Object.hasOwn(all.groups, group) ? all.groups[group]! : s.wrong("The last comparison has no such group. Name exactly one.");
  const differences = Object.fromEntries(ids.flatMap((id) => (Object.hasOwn(all.differences, id) ? [[id, all.differences[id]]] : [])));
  const shown = { group, mapping: all.mapping, comparedAt: all.comparedAt, differences };
  // Already without control characters, except those that JSON leaves alone
  const text = JSON.stringify(shown, null, 2).split("\n").map(printable).join("\n");
  if (!s.json) s.print(`Values of the group ${printable(group)}, as a person allowed. Do not save them, and do not pass them on.`);
  s.print(text);
  return 0;
}

function readDetails(content: string): Details {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    // The same message as for a file that is something else
  }
  const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
  if (isObject(value) && isObject(value.differences) && isObject(value.groups) && Object.values(value.groups).every((ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string"))) return value as unknown as Details;
  throw new InputError(`${DETAILS_FILE} does not say which difference belongs to which group. Compare again.`);
}

const RUN: Record<Command, (s: Session) => number> = { compare, sql, reladiff, results: compare, "inventory-sql": inventorySql, inventory, lineage, plan, "record-load": recordLoad, approve, status, switchover, details };

export function runReconcileCli(args: string[], print: (line: string) => void, cwd = process.cwd()): number {
  // Whoever starts this through a script of a package can leave the two dashes in.
  const [name, ...rest] = args.filter((a) => a !== "--");
  if (!name || name === "help" || name === "--help" || rest.includes("--help")) {
    print(USAGE);
    return name ? 0 : 2;
  }
  try {
    const command = find(Object.keys(COMMANDS) as Command[], name);
    if (!command) throw new UsageError(`Unknown command '${name}'.`);
    const session = new Session(command, readOptions(command, rest), print, cwd);
    if (command === "compare" && !session.isSqlite) throw new UsageError("'compare' reads SQLite files. For databases on a server, use 'sql' and 'reladiff', and then 'results'.");
    if ((command === "sql" || command === "reladiff" || command === "results") && session.isSqlite) throw new UsageError(`'${command}' is for databases on a server. For SQLite, use 'compare'.`);
    return RUN[command](session);
  } catch (err) {
    const kind = err instanceof UsageError ? "Usage" : err instanceof MappingError ? "Mapping" : err instanceof ResultError ? "Result" : err instanceof LedgerError ? "Record" : err instanceof InputError ? "Input" : "Error";
    print(`${kind}: ${printable((err as Error).message)}${kind === "Usage" ? " See --help." : ""}`);
    return 2;
  }
}
