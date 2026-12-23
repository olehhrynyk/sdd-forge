/**
 * Applies the rules of a company or team to data products and data contracts.
 *
 * A rule names what it looks at (`for`), a `field`, and what the value `must` be, as a JSON Schema.
 * What cannot be judged fails: a missing field breaks its rule unless the rule says `optional`, and a
 * policy with an unknown key is refused, because a typo must not switch a rule off.
 */
import fs from "node:fs";
import path from "node:path";
import policySchema from "../../schemas/data-product-policy.schema.json";
import { contractsOf, findingAt, formatPath, isContract, isProduct, type Finding, type LoadedDocument } from "./check.ts";
import { asObject, asText, entriesOf, ownerOf, readTables, type Obj } from "./contract.ts";
import { SchemaValidator, type Path } from "./json-schema.ts";
import { parseYaml, YamlError } from "./yaml.ts";

type Kind = "product" | "port" | "contract" | "table" | "column" | "service-level" | "server";

interface PolicyRule {
  id: string;
  for: Kind;
  when: Array<{ field: string; test: SchemaValidator }>;
  field?: string;
  must?: SchemaValidator;
  optional: boolean;
  level: "error" | "warning";
  why?: string;
}

interface PolicyException {
  rule: string;
  in: string;
  name?: string;
  reason: string;
  until: string;
}

export interface Policy {
  name: string;
  rules: PolicyRule[];
  exceptions: PolicyException[];
}

export class PolicyError extends Error {}

/** What a rule can reach from the thing it looks at, as the first word of a field. */
const REACH: Record<Kind, Kind[]> = {
  product: ["contract"],
  port: ["product", "contract"],
  contract: ["product", "port"],
  table: ["contract", "product", "port"],
  column: ["table", "contract", "product", "port"],
  "service-level": ["contract", "product", "port"],
  server: ["contract", "product", "port"],
};

const validatePolicy = new SchemaValidator(policySchema as never, "a policy");

export function readPolicy(content: string, file: string): Policy {
  let yaml;
  try {
    yaml = parseYaml(content);
  } catch (err) {
    if (!(err instanceof YamlError)) throw err;
    throw new PolicyError(`${file}:${err.position.line}: ${err.message}`);
  }
  const fail = (at: Path, message: string): never => {
    throw new PolicyError(`${file}:${yaml.locate(at).line}: ${at.length > 0 ? `${formatPath(at)}: ` : ""}${message}`);
  };
  const issue = validatePolicy.validate(yaml.value)[0];
  if (issue) fail(issue.path, issue.message);

  const compile = (schema: Obj, at: Path): SchemaValidator => {
    try {
      return new SchemaValidator(schema as never, "what the policy allows");
    } catch (err) {
      return fail(at, (err as Error).message);
    }
  };
  const doc = yaml.value as { name?: string; rules: Obj[]; exceptions?: PolicyException[] };
  const ids = new Set<string>();
  const rules = doc.rules.map((raw, i): PolicyRule => {
    const at = ["rules", i];
    const id = raw.id as string;
    if (ids.has(id)) fail([...at, "id"], `there are two rules with the id '${id}'.`);
    ids.add(id);
    const kind = raw.for as Kind;
    /** A field that can never be found would switch the rule off, or make it fail everywhere. */
    const checkReach = (field: string, where: Path) => {
      const first = field.split(".")[0]!;
      const allowed = REACH[kind];
      if (field.includes(".") && first in REACH && first !== kind && !allowed.includes(first as Kind)) {
        fail(where, `a rule for a ${kind} cannot look at the ${first}. It can look at: ${allowed.join(", ")}.`);
      }
      return field;
    };
    return {
      id,
      for: kind,
      when: Object.entries(asObject(raw.when)).map(([field, value]) => {
        const where = [...at, "when", field];
        const isSchema = typeof value === "object" && value !== null && !Array.isArray(value);
        return { field: checkReach(field, where), test: compile(isSchema ? (value as Obj) : { enum: [value].flat() }, where) };
      }),
      field: raw.field === undefined ? undefined : checkReach(raw.field as string, [...at, "field"]),
      must: raw.must === undefined ? undefined : compile(raw.must as Obj, [...at, "must"]),
      optional: raw.optional === true,
      level: (raw.level as PolicyRule["level"]) ?? "error",
      why: raw.why as string | undefined,
    };
  });
  const exceptions = doc.exceptions ?? [];
  for (const [i, { rule }] of exceptions.entries()) if (!ids.has(rule)) fail(["exceptions", i, "rule"], `there is no rule '${rule}' in this file.`);
  return { name: doc.name ?? file, rules, exceptions };
}

export const POLICY_FILE = "data-product-policy.yaml";

/** The folder with `.git`, at or above `folder`. */
export function findRepository(folder: string): string | undefined {
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return at;
    if (at === path.dirname(at)) return undefined;
  }
}

/** The policy of the repository: in `folder`, or in a folder above it up to the root of the repository. */
export function findPolicyFile(folder: string): string | undefined {
  // Outside a repository, the folders above are not known to belong together.
  const root = findRepository(folder) ?? path.resolve(folder);
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    const file = path.join(at, POLICY_FILE);
    if (fs.existsSync(file)) return file;
    if (at === root) return undefined;
  }
}

export function loadPolicies(files: string[], cwd: string): Policy[] {
  const policies = [...new Set(files.map((file) => path.resolve(cwd, file)))].map((file) => {
    const shown = path.relative(cwd, file) || file;
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new PolicyError(`there is no file '${shown}'.`);
    return { file: shown, ...readPolicy(fs.readFileSync(file, "utf8"), shown) };
  });
  const seen = new Map<string, string>();
  for (const { file, rules } of policies) {
    for (const { id } of rules) {
      if (seen.has(id)) throw new PolicyError(`the rule '${id}' is in ${seen.get(id)} and in ${file}. Give one of them another id.`);
      seen.set(id, file);
    }
  }
  return policies;
}

/** A product, a column and so on, with what it belongs to. */
interface Thing {
  kind: Kind;
  name: string;
  source: LoadedDocument;
  node: Obj;
  path: Path;
  /** Values that are not a field of the standard itself, or are in another place in each of the two ODPS. */
  derived: Record<string, unknown>;
  related: Partial<Record<Kind, Thing[]>>;
}

interface Found {
  value: unknown;
  /** Set when the value is in the thing itself, and not in something related. */
  path?: Path;
}

const nameOf = (entry: Obj): unknown => entry.property ?? entry.name ?? entry.server ?? entry.role;

/** What one word leads to. In a list, that is every entry with this name, property, server or role. */
function step(node: unknown, word: string, path: Path): Array<{ node: unknown; path: Path }> {
  if (Array.isArray(node)) {
    return entriesOf(node)
      .filter(({ raw }) => [raw.property, raw.name, raw.server, raw.role].includes(word))
      .map(({ raw, index }) => ({ node: raw, path: [...path, index] }));
  }
  const object = asObject(node);
  return Object.prototype.hasOwnProperty.call(object, word) ? [{ node: object[word], path: [...path, word] }] : [];
}

/** All values at a dotted path. */
function find(node: unknown, words: string[], path: Path): Found[] {
  // An entry such as { property: latency, value: 60, unit: minutes } stands for its value, but has more fields.
  const entry = asObject(node);
  if ("property" in entry && "value" in entry && (words.length === 0 || !(words[0]! in entry))) return find(entry.value, words, [...path, "value"]);
  if (words.length === 0) return [{ value: node, path }];
  // A name can have dots in it, so the longest one that exists wins.
  for (let n = words.length; n > 0; n--) {
    const next = step(node, words.slice(0, n).join("."), path);
    if (next.length > 0) return next.flatMap((child) => find(child.node, words.slice(n), child.path));
  }
  // What the standard has no field for is kept in customProperties.
  return entry.customProperties === undefined ? [] : find(entry.customProperties, words, [...path, "customProperties"]);
}

function lookUp(thing: Thing, field: string): Found[] {
  const words = field.split(".");
  const kind = words[0] as Kind;
  if (words.length > 1 && kind !== thing.kind && REACH[thing.kind].includes(kind)) {
    return (thing.related[kind] ?? []).flatMap((other) => lookUp(other, words.slice(1).join("."))).map(({ value }) => ({ value }));
  }
  const derived = thing.derived[field] === undefined ? [] : [{ value: thing.derived[field], path: thing.path }];
  // ODPI files keep these fields deep inside, and use `version` for the version of the standard.
  if (derived.length > 0 && thing.source.product?.standard === "odps-odpi") return derived;
  const found = find(thing.node, words, thing.path);
  return found.length > 0 ? found : derived;
}

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && /^\s*(?:$|(?:TODO|TBD|FIXME)\b)/.test(value)) ||
  (typeof value === "object" && Object.keys(value).length === 0);

function readThings(documents: LoadedDocument[]): Thing[] {
  const contracts = new Map<LoadedDocument, Thing>();
  const things: Thing[] = [];
  const add = (thing: Omit<Thing, "derived"> & { derived?: Obj }): Thing => {
    const full = { derived: {}, ...thing };
    things.push(full);
    return full;
  };

  for (const source of documents.filter(isContract)) {
    const name = asText(source.doc.id)!;
    const contract = add({ kind: "contract", name, source, node: source.doc, path: [], derived: { owner: ownerOf(source.doc) }, related: { product: [], port: [] } });
    contracts.set(source, contract);
    const inside = { ...contract.related, contract: [contract] };
    for (const table of readTables(source.doc)) {
      const parent = add({ kind: "table", name: table.name, source, node: table.raw, path: table.path, related: inside });
      for (const column of table.columns) {
        add({ kind: "column", name: `${table.name}.${column.name}`, source, node: column.raw, path: column.path, related: { ...inside, table: [parent] } });
      }
    }
    for (const [kind, key] of [["service-level", "slaProperties"], ["server", "servers"]] as const) {
      for (const { raw, index } of entriesOf(source.doc[key])) {
        add({ kind, name: asText(nameOf(raw)) ?? `#${index + 1}`, source, node: raw, path: [key, index], related: inside });
      }
    }
  }

  for (const source of documents.filter(isProduct)) {
    const { product, doc } = source;
    const thing = add({ kind: "product", name: product.id ?? source.shown, source, node: doc, path: [], derived: { ...product }, related: { contract: [] } });
    const link = (contract: Thing, port?: Thing) => {
      // The lists are shared with the tables and columns of the contract.
      for (const [kind, other] of [["product", thing], ["port", port]] as const) {
        if (other && !contract.related[kind]!.includes(other)) contract.related[kind]!.push(other);
      }
      if (!thing.related.contract!.includes(contract)) thing.related.contract!.push(contract);
    };
    for (const port of product.outputPorts) {
      const linked = contractsOf(source, port, documents).map((d) => contracts.get(d)!);
      const node = asObject(port.path.reduce<unknown>((n, key) => (n as Record<string | number, unknown>)[key], doc));
      const portThing = add({ kind: "port", name: port.name, source, node, path: port.path, derived: { ...port }, related: { product: [thing], contract: linked } });
      for (const contract of linked) link(contract, portThing);
    }
    if (product.contract) for (const d of contractsOf(source, product.contract, documents)) link(contracts.get(d)!);
  }
  return things;
}

export interface PolicyResult {
  findings: Finding[];
  /** Findings left out because of an exception that has not ended. */
  excepted: number;
  /** Rules that found nothing to look at in these files. */
  idle: string[];
}

/** `today` is a date such as `2026-01-31`. */
export function applyPolicies(policies: Policy[], documents: LoadedDocument[], today = new Date().toISOString().slice(0, 10)): PolicyResult {
  const result: PolicyResult = { findings: [], excepted: 0, idle: [] };
  const things = readThings(documents).filter((t) => !t.source.foreign);

  for (const { rule, exceptions } of policies.flatMap((p) => p.rules.map((rule) => ({ rule, exceptions: p.exceptions })))) {
    const applies = (thing: Thing) =>
      thing.kind === rule.for && rule.when.every(({ field, test }) => lookUp(thing, field).some(({ value }) => !isEmpty(value) && test.validate(value).length === 0));
    const targets = things.filter(applies);
    if (targets.length === 0) result.idle.push(rule.id);

    for (const thing of targets) {
      const what = `${rule.for.charAt(0).toUpperCase()}${rule.for.slice(1)} '${thing.name}'`;
      const report = (path: Path, message: string) => {
        const id = thing.source.product?.id ?? thing.source.doc.id;
        const exception = exceptions.find((e) => e.rule === rule.id && e.in === id && (e.name === undefined || e.name === thing.name));
        if (exception && today <= exception.until) {
          result.excepted++;
          return;
        }
        const advice = [rule.why, exception && `The exception for it ended on ${exception.until}.`].filter(Boolean).join(" ");
        result.findings.push({ ...findingAt(thing.source, rule.level, `policy/${rule.id}`, path, message), ...(advice ? { advice } : {}) });
      };

      const found = rule.field === undefined ? [{ value: thing.node, path: thing.path }] : lookUp(thing, rule.field);
      const filled = found.filter(({ value }) => !isEmpty(value));
      if (filled.length === 0) {
        if (!rule.optional) report(found[0]?.path ?? thing.path, `${what} has no ${rule.field}.`);
        continue;
      }
      for (const { value, path } of filled) {
        for (const issue of rule.must?.validate(value) ?? []) {
          const subject = [rule.field, formatPath(issue.path)].filter(Boolean).join(" ");
          report(path ? [...path, ...issue.path] : thing.path, `${what}:${subject ? ` ${subject}` : ""} ${issue.message}.`);
        }
      }
    }
  }
  return result;
}
