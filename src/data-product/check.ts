/**
 * Checks data products and data contracts: each file against the official schema of its standard, and
 * the links between products and contracts. It only reads files, never the network or the environment.
 *
 * It reports what the standards say. Rules of a team or company belong to the caller.
 */
import fs from "node:fs";
import path from "node:path";
import { SECRET_PATTERNS } from "../secret-patterns.ts";
import { asObject, entriesOf, readTables, type Obj } from "./contract.ts";
import type { Path } from "./json-schema.ts";
import { readDataProduct, type DataProduct, type OutputPort } from "./product.ts";
import type { RuleId } from "./rules.ts";
import { recognise, type StandardId } from "./standards.ts";
import { parseYaml, YamlError, type YamlDocument } from "./yaml.ts";

export interface Finding {
  /** A note says what changed and asks for nothing. Only a comparison gives notes. */
  level: "error" | "warning" | "note";
  rule: RuleId;
  /** Relative to `cwd`, with `/`. */
  file: string;
  line: number;
  column: number;
  /** Where in the document, such as `schema[0].properties[2].name`. */
  path: string;
  /** The same with names, such as `schema[orders].properties[amount].name`. It stays when something is added above. */
  place: string;
  message: string;
  /** What to do or why it matters, from the author of a policy. */
  advice?: string;
}

export interface CheckedFile {
  file: string;
  standard: StandardId;
  label: string;
  id?: string;
}

/** A contract or product that could be read, valid or not. */
export interface LoadedDocument {
  /** The full path. */
  file: string;
  /** The path for people, as in `Finding.file`. */
  shown: string;
  yaml: YamlDocument;
  doc: Record<string, unknown>;
  /** Set when the document is a data product. */
  product?: DataProduct;
  /** From a folder with files of others, so not checked itself. */
  foreign: boolean;
}

export interface CheckResult {
  ok: boolean;
  files: CheckedFile[];
  findings: Finding[];
  documents: LoadedDocument[];
}

export interface CheckOptions {
  /** Files and folders to check. */
  paths: string[];
  /** Folders with contracts and products of others. They are used to resolve links and are not checked themselves. */
  contracts?: string[];
  /** Files and folders to leave out. */
  exclude?: string[];
  cwd?: string;
}

type LoadedProduct = LoadedDocument & { product: DataProduct };
export const isContract = ({ doc }: LoadedDocument): boolean => doc.kind === "DataContract" && typeof doc.id === "string";
export const isProduct = (d: LoadedDocument): d is LoadedProduct => d.product !== undefined;
export const versionOf = ({ doc }: LoadedDocument): string | undefined => (doc.version === undefined || doc.version === null ? undefined : String(doc.version));

/** What a port promises. Several contracts when more than one version is kept. ODPI links them to the whole product. */
export function contractsOf(source: LoadedProduct, port: Pick<OutputPort, "contractId">, documents: LoadedDocument[]): LoadedDocument[] {
  const location = source.product.contract?.location;
  const file = location && !/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(location) ? path.resolve(path.dirname(source.file), location) : undefined;
  const found = documents.filter((d) => isContract(d) && (file ? d.file === file : d.doc.id === port.contractId));
  return found.some((d) => !d.foreign) ? found.filter((d) => !d.foreign) : found;
}

const SKIPPED_FOLDERS = new Set(["node_modules", "venv", "site-packages", "__pycache__", "dbt_packages", "target"]);
const NAMED_FILE = /\.(?:odcs|odps)\.(?:ya?ml|json)$/i;
const MAX_BYTES = 10_000_000;

/** `["schema", 0, "name"]` as `schema[0].name`. */
export function formatPath(segments: Path): string {
  return segments.map((s, i) => (typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`)).join("");
}

/** A finding at a place in a document. */
export function findingAt(source: Pick<LoadedDocument, "shown" | "yaml">, level: Finding["level"], rule: RuleId, at: Path, message: string): Finding {
  let node: unknown = source.yaml.value;
  const names = at.map((segment) => {
    node = (node as Record<string | number, unknown> | undefined)?.[segment];
    if (typeof segment === "string") return segment;
    const { name, property, server, username, id } = (node ?? {}) as Record<string, unknown>;
    return { entry: [name, property, server, username, id].find((v) => typeof v === "string") ?? segment };
  });
  const place = names.map((s, i) => (typeof s === "object" ? `[${s.entry}]` : i === 0 ? s : `.${s}`)).join("");
  return { level, rule, file: source.shown, ...source.yaml.locate(at), path: formatPath(at), place, message };
}

/** Cheap test before parsing, so a scan of a repository leaves other YAML files alone. */
function looksRelevant(file: string, content: string): boolean {
  if (NAMED_FILE.test(file)) return true;
  const kind = /^["']?kind["']?\s*:\s*["']?(?:DataContract|DataProduct)\b/m.test(content);
  // Kubernetes resources have a kind too, but their apiVersion is `group/v1`.
  if (kind) return !/^["']?apiVersion["']?\s*:\s*["']?[\w.-]+\//m.test(content);
  if (/^["']?dataContractSpecification["']?\s*:/m.test(content)) return true;
  return /^["']?product["']?\s*:/m.test(content) && content.includes("opendataproducts");
}

/** The folder of an agent skill, such as this one, holds templates and not products. */
const isSkill = (folder: string) => fs.existsSync(path.join(folder, "SKILL.md"));

function findFiles(target: string, excluded: (full: string) => boolean): string[] {
  if (fs.statSync(target).isFile()) return [target];
  return fs
    .readdirSync(target, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const full = path.join(target, entry.name);
      if (excluded(full)) return [];
      if (entry.isDirectory()) return entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name) || isSkill(full) ? [] : findFiles(full, excluded);
      return entry.isFile() && (/\.ya?ml$/i.test(entry.name) || NAMED_FILE.test(entry.name)) ? [full] : [];
    });
}

class Checker {
  readonly findings: Finding[] = [];
  readonly files: CheckedFile[] = [];
  readonly documents: LoadedDocument[] = [];

  constructor(private readonly cwd: string) {}

  private contracts(id: string): LoadedDocument[] {
    return this.documents.filter((d) => isContract(d) && d.doc.id === id);
  }

  private relative(file: string): string {
    return (path.relative(this.cwd, file) || path.basename(file)).split(path.sep).join("/");
  }

  private add(level: Finding["level"], rule: RuleId, source: LoadedDocument, at: Path, message: string): void {
    this.findings.push(findingAt(source, level, rule, at, message));
  }

  /** For what is wrong with a file before it could be read as a document. */
  private addAtLine(level: Finding["level"], rule: RuleId, file: string, position: { line: number; column: number }, message: string): void {
    this.findings.push({ level, rule, file: this.relative(file), ...position, path: "", place: "", message });
  }

  /** Reads a file. `named` means a person named it, so it must be a contract or product. */
  private load(file: string, named: boolean): LoadedDocument | undefined {
    if (fs.statSync(file).size > MAX_BYTES) {
      if (named || NAMED_FILE.test(file)) this.addAtLine("error", "unreadable", file, { line: 1, column: 1 }, "The file is larger than 10 MB.");
      return undefined;
    }
    const content = fs.readFileSync(file, "utf8");
    if (!named && !looksRelevant(file, content)) return undefined;
    try {
      const yaml = parseYaml(content);
      for (const [i, line] of content.split("\n").entries()) {
        const secrets = SECRET_PATTERNS.filter(({ regex }) => regex.test(line));
        for (const { label } of secrets) {
          this.addAtLine("error", "secret", file, { line: i + 1, column: 1 }, `This line holds a secret (${label}). Remove it, change the secret, and use \${VARIABLE} here.`);
        }
        const open = /\b(?:TODO|FIXME)\b[:\s]*(.*)/.exec(line);
        const what = secrets.length === 0 ? open?.[1]!.trim().replace(/["']$/, "").slice(0, 120) : "";
        if (open) this.addAtLine("warning", "todo", file, { line: i + 1, column: open.index + 1 }, what ? `Still open: ${what}` : "Still open.");
      }
      const doc = (yaml.value ?? {}) as Record<string, unknown>;
      return { file, shown: this.relative(file), yaml, doc, product: readDataProduct(doc), foreign: false };
    } catch (err) {
      if (!(err instanceof YamlError)) throw err;
      this.addAtLine("error", "yaml", file, err.position, err.message);
      return undefined;
    }
  }

  addForeign(file: string): LoadedDocument | undefined {
    const known = this.documents.find((d) => d.file === file);
    if (known) return known;
    const loaded = this.quietly(() => this.load(file, false));
    if (loaded) this.documents.push({ ...loaded, foreign: true });
    return loaded;
  }

  /** Runs without keeping findings: what is wrong in files of others is not reported. */
  private quietly<T>(read: () => T): T {
    const before = this.findings.length;
    try {
      return read();
    } finally {
      this.findings.length = before;
    }
  }

  checkFile(file: string, named: boolean): void {
    const loaded = this.load(file, named);
    if (!loaded) return;
    const { yaml, doc } = loaded;
    const recognised = recognise(doc);
    if (!recognised) {
      this.add("error", "unknown-standard", loaded, [], "This is not an ODCS contract or an ODPS product. A contract has 'kind: DataContract', a product 'kind: DataProduct'.");
      return;
    }
    const { product } = loaded;
    const id = product ? product.id : typeof doc.id === "string" ? doc.id : undefined;
    this.files.push({ file: this.relative(file), standard: recognised.standard, label: recognised.label, id });
    if (recognised.problem) this.add("error", "version", loaded, "apiVersion" in doc ? ["apiVersion"] : "version" in doc ? ["version"] : [], recognised.problem);

    for (const issue of recognised.validator?.validate(doc) ?? []) {
      const plain = yaml.plainText(issue.path);
      const needsQuotes = plain && issue.expected?.split("|").includes("string");
      const noStatus = issue.path.length === 0 && issue.message === "'status' is missing" && recognised.standard !== "odps-odpi";
      const hint = noStatus ? ". It is proposed, draft, active, deprecated or retired" : recognised.standard === "odcs" ? odcsHint(formatPath(issue.path)) : "";
      const message = needsQuotes ? `must be text, but ${plain} without quotes is not. Write "${plain}"` : issue.message + hint;
      this.add(issue.level, issue.level === "error" ? "schema" : "format", loaded, issue.path, message);
    }
    for (const { path: at, text, readAs } of yaml.ambiguous) {
      this.add("warning", "yaml-ambiguous", loaded, at, `Some tools read ${text} without quotes as ${readAs}. Put it in quotes.`);
    }
    this.documents.push(loaded);
    if (!product) {
      this.checkNames(loaded);
      this.checkQualityRules(loaded);
    }
  }

  /** The standard says on which level a metric works, but its schema does not. A rule in the wrong place is valid and never runs. */
  private checkQualityRules(source: LoadedDocument): void {
    const check = (holder: { raw: Obj; path: Path }, level: "table" | "column") => {
      for (const { raw, index } of entriesOf(holder.raw.quality)) {
        const problem = whyRuleCannotRun(raw, level);
        if (problem) this.add("warning", "rule-cannot-run", source, [...holder.path, "quality", index], `No tool can run this rule: ${problem}`);
      }
    };
    for (const table of readTables(source.doc)) {
      check(table, "table");
      for (const column of table.columns) check(column, "column");
    }
  }

  /** The schemas cannot say that a name may be there once. */
  private checkNames(source: LoadedDocument): void {
    const tables = readTables(source.doc);
    for (const [what, things] of [["Table '", tables], ...tables.map((t) => [`Column '${t.name}.`, t.columns] as const)] as const) {
      const seen = new Set<string>();
      for (const { name, path: at } of things) {
        if (seen.has(name)) this.add("error", "duplicate-name", source, at, `${what}${name}' is there twice, so it is not clear which one counts.`);
        seen.add(name);
      }
    }
  }

  checkLinks(): void {
    const products = this.documents.filter(isProduct).filter((d) => !d.foreign);
    const linked = new Set(products.flatMap(({ product }) => [...product.outputPorts, ...product.inputs].map((link) => link.contractId)));
    // A copy among the files of others is no problem: a catalog often has one, and the own file counts.
    const contracts = this.documents.filter((d) => isContract(d) && !d.foreign);
    for (const [i, copy] of contracts.entries()) {
      const id = copy.doc.id as string;
      const same = contracts.slice(0, i).find((c) => c.doc.id === id && versionOf(c) === versionOf(copy));
      if (!same) continue;
      const consequence = linked.has(id) ? "A product links to it, and it is not clear which one counts." : "A link to it would have two meanings.";
      this.add(linked.has(id) ? "error" : "warning", "duplicate-contract", copy, ["id"], `Contract '${id}' version ${versionOf(copy) ?? "(none)"} is also in ${same.shown}. ${consequence}`);
    }
    for (const source of products) {
      if (source.product.standard === "odps-bitol") this.checkBitolLinks(source);
      else this.checkOdpiLinks(source);
    }
  }

  private checkBitolLinks(source: LoadedProduct): void {
    const { outputPorts, inputs } = source.product;
    if (outputPorts.length === 0) this.add("warning", "no-output-port", source, [], "The product has no output port, so nobody can use it.");
    for (const [i, port] of outputPorts.entries()) {
      if (outputPorts.slice(0, i).some((p) => p.name === port.name && p.version === port.version)) {
        this.add("error", "duplicate-port", source, port.path, `Output port '${port.name}' version ${port.version ?? "(none)"} is there twice. Name and version together identify a port.`);
      }
      if (!port.contractId) this.add("warning", "port-without-contract", source, port.path, `Output port '${port.name}' has no contractId, so consumers cannot see what it promises.`);
      else if (this.contracts(port.contractId).length === 0) {
        this.add("error", "missing-contract", source, [...port.path, "contractId"], `No contract has the id '${port.contractId}'. If it is kept somewhere else, add that folder with --contracts.`);
      }
    }
    for (const input of inputs) {
      const found = input.contractId ? this.contracts(input.contractId) : [];
      if (input.contractId && found.length === 0) {
        this.add("warning", "missing-input-contract", source, input.path, `The input contract '${input.contractId}' was not found. If it is kept somewhere else, add that folder with --contracts.`);
      } else if (input.contractId && input.version && !found.some((c) => versionOf(c) === input.version)) {
        this.add("warning", "missing-input-contract", source, input.path, `Version ${input.version} of the input contract '${input.contractId}' was not found, only ${found.map(versionOf).join(", ")}.`);
      }
    }
  }

  private checkOdpiLinks(source: LoadedProduct): void {
    for (const { ref, at } of internalRefs(source.doc)) {
      if (!pointerExists(source.doc, ref)) this.add("error", "broken-ref", source, at, `'${ref}' does not exist in this file.`);
    }
    const contract = source.product.contract;
    if (!contract?.location || contract.location.startsWith("#")) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(contract.location)) {
      if (!contract.contractId || this.contracts(contract.contractId).length === 0) {
        this.add("warning", "missing-contract", source, contract.path, "The contract is behind a URL. This check does not use the network, so the link was not checked.");
      }
      return;
    }
    const file = path.resolve(path.dirname(source.file), contract.location);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      this.add("error", "missing-contract", source, contract.path, `The contract file '${contract.location}' does not exist.`);
      return;
    }
    const linked = this.addForeign(file);
    if (linked && contract.contractId && linked.doc.id !== contract.contractId) {
      this.add("error", "contract-id", source, ["product", "contract", "id"], `The product names contract '${contract.contractId}', but ${contract.location} has the id '${String(linked.doc.id)}'.`);
    }
  }
}

/** For the rules that every tool should be able to run: those with a metric of the standard, and SQL. */
function whyRuleCannotRun(rule: Obj, level: "table" | "column"): string | undefined {
  const args = asObject(rule.arguments);
  if (rule.type === "sql") {
    const wantsColumn = /\{(?:property|column|field)\}/.exec(String(rule.query ?? ""))?.[0];
    return level === "table" && wantsColumn ? `${wantsColumn} is the column that a rule belongs to, and this one is on a table. Move it to its column, or name the column in the query.` : undefined;
  }
  if (rule.type !== undefined && rule.type !== "library") return undefined;
  const metric = String(rule.metric ?? "");
  if (level === "column" && metric === "rowCount") return "rowCount counts the rows of a table. Move it to the table.";
  if (level === "table" && ["nullValues", "missingValues", "invalidValues"].includes(metric)) {
    const column = typeof args.property === "string" ? `the column '${args.property}'` : "its column";
    return `${metric} counts values of one column. Move it to ${column} (properties[].quality).`;
  }
  if (level === "table" && metric === "duplicateValues" && !Array.isArray(args.properties)) {
    return "duplicateValues on a table needs the columns in arguments.properties. For one column, move it there.";
  }
  if (metric === "invalidValues" && args.validValues === undefined && args.pattern === undefined) return "invalidValues needs validValues or a pattern in its arguments.";
  return undefined;
}

/** Advice for the mistakes seen most in contracts. */
function odcsHint(at: string): string {
  if (at === "quality") return ". Move each rule to the column it is about (schema[].properties[].quality), such as the one in arguments.property, or to its table (schema[].quality)";
  if (/\.quality\[\d+\]\.must\w+$/.test(at)) return ". The rule compares nothing: it needs a 'metric', or 'type: sql' with a 'query'";
  if (/^servers\[\d+\]\.type$/.test(at)) return ". For any other platform, use 'custom'";
  return "";
}

function internalRefs(node: unknown, at: Path = []): Array<{ ref: string; at: Path }> {
  if (typeof node !== "object" || node === null) return [];
  const entries: Array<[string | number, unknown]> = Array.isArray(node) ? [...node.entries()] : Object.entries(node);
  return entries.flatMap(([key, value]) =>
    key === "$ref" && typeof value === "string" ? (value.startsWith("#/") ? [{ ref: value, at: [...at, key] }] : []) : internalRefs(value, [...at, key]),
  );
}

function pointerExists(doc: unknown, pointer: string): boolean {
  let node = doc;
  for (const part of pointer.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof node !== "object" || node === null || !Object.prototype.hasOwnProperty.call(node, key)) return false;
    node = (node as Record<string, unknown>)[key];
  }
  return true;
}

export function checkDataProducts(options: CheckOptions): CheckResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const full = (p: string) => path.resolve(cwd, p);
  for (const p of [...options.paths, ...(options.contracts ?? [])]) {
    if (!fs.existsSync(full(p))) throw new Error(`'${p}' does not exist.`);
  }
  const excludes = (options.exclude ?? []).map(full);
  const excluded = (file: string) => excludes.some((e) => file === e || file.startsWith(e + path.sep));
  const checker = new Checker(cwd);

  const targets = new Map<string, boolean>();
  for (const target of options.paths.map(full)) {
    for (const file of findFiles(target, excluded)) targets.set(file, targets.get(file) || file === target);
  }
  for (const [file, named] of targets) checker.checkFile(file, named);
  for (const folder of (options.contracts ?? []).map(full)) {
    for (const file of findFiles(folder, excluded)) if (!targets.has(file)) checker.addForeign(file);
  }
  checker.checkLinks();

  const findings = checker.findings.sort((a, b) => (a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1));
  return { ok: !findings.some((f) => f.level === "error"), files: checker.files, findings, documents: checker.documents };
}
