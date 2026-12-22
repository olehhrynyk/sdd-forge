/**
 * Checks data products and data contracts: each file against the official schema of its standard, and
 * the links between products and contracts. It only reads files, never the network or the environment.
 *
 * It reports what the standards say. Rules of a team or company belong to the caller.
 */
import fs from "node:fs";
import path from "node:path";
import { SECRET_PATTERNS } from "../secret-patterns.ts";
import type { Path } from "./json-schema.ts";
import { readDataProduct, type DataProduct } from "./product.ts";
import { recognise, type StandardId } from "./standards.ts";
import { parseYaml, YamlError, type YamlDocument } from "./yaml.ts";

export interface Finding {
  level: "error" | "warning";
  rule: string;
  /** Relative to `cwd`, with `/`. */
  file: string;
  line: number;
  column: number;
  /** Where in the document, such as `schema[0].properties[2].name`. */
  path: string;
  message: string;
}

export interface CheckedFile {
  file: string;
  standard: StandardId;
  label: string;
  id?: string;
}

export interface CheckResult {
  ok: boolean;
  files: CheckedFile[];
  findings: Finding[];
  /** Every contract that links can point to, with its full path. */
  contracts: Array<{ id: string; version?: string; file: string }>;
}

export interface CheckOptions {
  /** Files and folders to check. */
  paths: string[];
  /** Folders with contracts of others. They are used to resolve links and are not checked themselves. */
  contracts?: string[];
  /** Files and folders to leave out. */
  exclude?: string[];
  cwd?: string;
}

interface LoadedDocument {
  file: string;
  yaml: YamlDocument;
  doc: Record<string, unknown>;
}

const SKIPPED_FOLDERS = new Set(["node_modules", "venv", "site-packages", "__pycache__", "dbt_packages", "target"]);
const NAMED_FILE = /\.(?:odcs|odps)\.(?:ya?ml|json)$/i;
const MAX_BYTES = 10_000_000;

/** `["schema", 0, "name"]` as `schema[0].name`. */
export function formatPath(segments: Path): string {
  return segments.map((s, i) => (typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`)).join("");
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

function findFiles(target: string, excluded: (full: string) => boolean): string[] {
  if (fs.statSync(target).isFile()) return [target];
  return fs
    .readdirSync(target, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const full = path.join(target, entry.name);
      if (excluded(full)) return [];
      if (entry.isDirectory()) return entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name) ? [] : findFiles(full, excluded);
      return entry.isFile() && (/\.ya?ml$/i.test(entry.name) || NAMED_FILE.test(entry.name)) ? [full] : [];
    });
}

class Checker {
  readonly findings: Finding[] = [];
  readonly files: CheckedFile[] = [];
  private readonly contracts = new Map<string, Array<{ file: string; version?: string }>>();
  private readonly products: Array<LoadedDocument & { product: DataProduct }> = [];

  constructor(private readonly cwd: string) {}

  private relative(file: string): string {
    return (path.relative(this.cwd, file) || path.basename(file)).split(path.sep).join("/");
  }

  private add(level: Finding["level"], rule: string, source: { file: string; yaml?: YamlDocument }, at: Path | { line: number; column: number }, message: string): void {
    const position = Array.isArray(at) ? (source.yaml?.locate(at) ?? { line: 1, column: 1 }) : at;
    this.findings.push({ level, rule, file: this.relative(source.file), ...position, path: Array.isArray(at) ? formatPath(at) : "", message });
  }

  /** Reads a file. `named` means a person named it, so it must be a contract or product. */
  private load(file: string, named: boolean): LoadedDocument | undefined {
    if (fs.statSync(file).size > MAX_BYTES) {
      if (named || NAMED_FILE.test(file)) this.add("error", "unreadable", { file }, { line: 1, column: 1 }, "The file is larger than 10 MB.");
      return undefined;
    }
    const content = fs.readFileSync(file, "utf8");
    if (!named && !looksRelevant(file, content)) return undefined;
    try {
      const yaml = parseYaml(content);
      for (const [i, line] of content.split("\n").entries()) {
        for (const { label, regex } of SECRET_PATTERNS) {
          if (regex.test(line)) this.add("error", "secret", { file }, { line: i + 1, column: 1 }, `This line holds a secret (${label}). Remove it, change the secret, and use \${VARIABLE} here.`);
        }
      }
      return { file, yaml, doc: (yaml.value ?? {}) as Record<string, unknown> };
    } catch (err) {
      if (!(err instanceof YamlError)) throw err;
      this.add("error", "yaml", { file }, err.position, err.message);
      return undefined;
    }
  }

  private indexContract({ doc, file }: LoadedDocument): void {
    if (doc.kind !== "DataContract" || typeof doc.id !== "string") return;
    const known = this.contracts.get(doc.id) ?? [];
    if (!known.some((c) => c.file === file)) this.contracts.set(doc.id, [...known, { file, version: doc.version === undefined ? undefined : String(doc.version) }]);
  }

  knownContracts(): CheckResult["contracts"] {
    return [...this.contracts].flatMap(([id, copies]) => copies.map((copy) => ({ id, ...copy })));
  }

  addForeignContracts(file: string): void {
    const loaded = this.quietly(() => this.load(file, false));
    if (loaded) this.indexContract(loaded);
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
    const product = readDataProduct(doc);
    const id = product ? product.id : typeof doc.id === "string" ? doc.id : undefined;
    this.files.push({ file: this.relative(file), standard: recognised.standard, label: recognised.label, id });
    if (recognised.problem) this.add("error", "version", loaded, "apiVersion" in doc ? ["apiVersion"] : "version" in doc ? ["version"] : [], recognised.problem);

    for (const issue of recognised.validator?.validate(doc) ?? []) {
      const plain = yaml.plainText(issue.path);
      const needsQuotes = plain && issue.expected?.split("|").includes("string");
      const hint = recognised.standard === "odcs" ? odcsHint(formatPath(issue.path)) : "";
      const message = needsQuotes ? `must be text, but ${plain} without quotes is not. Write "${plain}"` : issue.message + hint;
      this.add(issue.level, issue.level === "error" ? "schema" : "format", loaded, issue.path, message);
    }
    for (const { path: at, text, readAs } of yaml.ambiguous) {
      this.add("warning", "yaml-ambiguous", loaded, at, `Some tools read ${text} without quotes as ${readAs}. Put it in quotes.`);
    }
    this.indexContract(loaded);
    if (product) this.products.push({ ...loaded, product });
  }

  checkLinks(): void {
    const linked = new Set(this.products.flatMap(({ product }) => [...product.outputPorts, ...product.inputs].map((link) => link.contractId)));
    for (const [id, copies] of this.contracts) {
      for (const [i, copy] of copies.entries()) {
        const same = copies.slice(0, i).find((c) => c.version === copy.version);
        if (same && this.files.some((f) => f.file === this.relative(copy.file))) {
          const source = this.quietly(() => this.load(copy.file, true))!;
          const consequence = linked.has(id) ? "A product links to it, and it is not clear which one counts." : "A link to it would have two meanings.";
          this.add(linked.has(id) ? "error" : "warning", "duplicate-contract", source, ["id"], `Contract '${id}' version ${copy.version ?? "(none)"} is also in ${this.relative(same.file)}. ${consequence}`);
        }
      }
    }
    for (const source of this.products) {
      if (source.product.standard === "odps-bitol") this.checkBitolLinks(source);
      else this.checkOdpiLinks(source);
    }
  }

  private checkBitolLinks(source: LoadedDocument & { product: DataProduct }): void {
    const { outputPorts, inputs } = source.product;
    if (outputPorts.length === 0) this.add("warning", "no-output-port", source, [], "The product has no output port, so nobody can use it.");
    for (const [i, port] of outputPorts.entries()) {
      if (outputPorts.slice(0, i).some((p) => p.name === port.name && p.version === port.version)) {
        this.add("error", "duplicate-port", source, port.path, `Output port '${port.name}' version ${port.version ?? "(none)"} is there twice. Name and version together identify a port.`);
      }
      if (!port.contractId) this.add("warning", "port-without-contract", source, port.path, `Output port '${port.name}' has no contractId, so consumers cannot see what it promises.`);
      else if (!this.contracts.has(port.contractId)) {
        this.add("error", "missing-contract", source, [...port.path, "contractId"], `No contract has the id '${port.contractId}'. If it is kept somewhere else, add that folder with --contracts.`);
      }
    }
    for (const input of inputs) {
      const found = input.contractId && this.contracts.get(input.contractId);
      if (input.contractId && !found) {
        this.add("warning", "missing-input-contract", source, input.path, `The input contract '${input.contractId}' was not found. If it is kept somewhere else, add that folder with --contracts.`);
      } else if (found && input.version && !found.some((c) => c.version === input.version)) {
        this.add("warning", "missing-input-contract", source, input.path, `Version ${input.version} of the input contract '${input.contractId}' was not found, only ${found.map((c) => c.version).join(", ")}.`);
      }
    }
  }

  private checkOdpiLinks(source: LoadedDocument & { product: DataProduct }): void {
    for (const { ref, at } of internalRefs(source.doc)) {
      if (!pointerExists(source.doc, ref)) this.add("error", "broken-ref", source, at, `'${ref}' does not exist in this file.`);
    }
    const contract = source.product.contract;
    if (!contract?.location || contract.location.startsWith("#")) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(contract.location)) {
      if (!contract.contractId || !this.contracts.has(contract.contractId)) {
        this.add("warning", "missing-contract", source, contract.path, "The contract is behind a URL. This check does not use the network, so the link was not checked.");
      }
      return;
    }
    const file = path.resolve(path.dirname(source.file), contract.location);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      this.add("error", "missing-contract", source, contract.path, `The contract file '${contract.location}' does not exist.`);
      return;
    }
    const linked = this.quietly(() => this.load(file, true));
    if (linked && contract.contractId && linked.doc.id !== contract.contractId) {
      this.add("error", "contract-id", source, ["product", "contract", "id"], `The product names contract '${contract.contractId}', but ${contract.location} has the id '${String(linked.doc.id)}'.`);
    }
  }
}

/** Advice for the mistakes seen most in contracts. */
function odcsHint(at: string): string {
  if (at === "quality") return ". Rules belong to a table (schema[].quality) or a column (schema[].properties[].quality)";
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
    for (const file of findFiles(folder, () => false)) if (!targets.has(file)) checker.addForeignContracts(file);
  }
  checker.checkLinks();

  const findings = checker.findings.sort((a, b) => (a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1));
  return { ok: !findings.some((f) => f.level === "error"), files: checker.files, findings, contracts: checker.knownContracts() };
}
