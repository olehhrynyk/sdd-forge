/**
 * Compares two versions of data products and contracts from the side of the consumer.
 *
 * A contract is a promise. A change is breaking when the new contract allows something that the old one
 * ruled out: a column that is gone, a value that may now be empty, a weaker quality rule. This is also
 * how the Data Contract CLI judges a change. On top of that, this looks at whole products, at whether
 * the version numbers fit the changes, and at who depends on what changed.
 */
import { readRule, type OdcsQualityRule } from "../odcs-quality.ts";
import { contractsOf, findingAt, isContract, isProduct, versionOf, type Finding, type LoadedDocument } from "./check.ts";
import { asObject, asText, entriesOf, readTables, type Column, type Obj } from "./contract.ts";
import { sameValue, type Path } from "./json-schema.ts";
import type { OutputPort } from "./product.ts";

/** A `detail` is a change in words, such as a description. It does not need a new version. */
type Kind = "breaking" | "unclear" | "compatible" | "detail";

interface Change {
  kind: Kind;
  message: string;
  /** Where it is in the new document. */
  path: Path;
}

export interface Consumer {
  contract: string;
  product: string;
  file: string;
}

export interface Comparison {
  findings: Finding[];
  /** Products that use a contract with a breaking or unclear change. */
  consumers: Consumer[];
}

const show = (value: unknown): string => {
  const text = typeof value === "string" ? `'${value}'` : (JSON.stringify(value) ?? "nothing");
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const same = (a: unknown, b: unknown) => sameValue(a ?? null, b ?? null);
const omit = (object: Obj, keys: string[]): Obj => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
const changedKeys = (a: Obj, b: Obj): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => !same(a[key], b[key]));

/** Finds what belongs together: first by the first key, then what is left by the next one. */
function pair<T>(before: T[], after: T[], keys: Array<(item: T) => string | undefined>): { both: Array<[T, T]>; gone: T[]; added: T[] } {
  const both: Array<[T, T]> = [];
  let gone = before;
  let added = after;
  for (const key of keys) {
    const rest = [...added];
    gone = gone.filter((old) => {
      const wanted = key(old);
      const at = wanted === undefined ? -1 : rest.findIndex((item) => key(item) === wanted);
      if (at < 0) return true;
      both.push([old, rest.splice(at, 1)[0]!]);
      return false;
    });
    added = rest;
  }
  return { both, gone, added };
}

// ---------------------------------------------------------------------------------------------------
// Columns

/** The lowest or highest value that is allowed, from an inclusive and an exclusive limit. */
interface Limit {
  value: number | string;
  exclusive: boolean;
}

function limitOf(options: Obj, inclusive: string, exclusive: string, tighter: (a: Limit, b: Limit) => boolean): Limit | "unknown" | undefined {
  const limits: Limit[] = [];
  for (const [key, isExclusive] of [[inclusive, false], [exclusive, true]] as const) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    // Dates are compared as text, which works for ISO 8601 of the same precision.
    if (typeof value !== "number" && !(typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value))) return "unknown";
    limits.push({ value, exclusive: isExclusive });
  }
  return limits.length === 2 && tighter(limits[1]!, limits[0]!) ? limits[1] : limits[0];
}

const RANGES = [
  { low: ["minimum", "exclusiveMinimum"], high: ["maximum", "exclusiveMaximum"] },
  { low: ["minLength", ""], high: ["maxLength", ""] },
  { low: ["minItems", ""], high: ["maxItems", ""] },
  { low: ["minProperties", ""], high: ["maxProperties", ""] },
] as const;

function compareOptions(before: Obj, after: Obj, what: string, path: Path): Change[] {
  const changes: Change[] = [];
  const handled: string[] = [];
  for (const range of RANGES) {
    for (const [side, sign] of [["low", 1], ["high", -1]] as const) {
      const [inclusive, exclusive] = range[side];
      handled.push(inclusive, exclusive);
      const tighter = (a: Limit, b: Limit) => (a.value === b.value ? a.exclusive && !b.exclusive : sign > 0 ? a.value > b.value : a.value < b.value);
      const [old, now] = [limitOf(before, inclusive, exclusive, tighter), limitOf(after, inclusive, exclusive, tighter)];
      if (sameValue(old ?? null, now ?? null) && old !== "unknown") continue;
      if ([inclusive, exclusive].every((key) => same(before[key], after[key]))) continue;
      const unclear = old === "unknown" || now === "unknown" || (old && now && typeof old.value !== typeof now.value);
      const loosened = !unclear && old !== undefined && (now === undefined || tighter(old as Limit, now as Limit));
      const text = (limit: typeof old) => (limit === undefined ? "nothing" : limit === "unknown" ? "another form" : `${limit.exclusive ? "exclusive " : ""}${limit.value}`);
      changes.push({
        kind: unclear ? "unclear" : loosened ? "breaking" : "compatible",
        message: `${what}: ${inclusive} changed from ${text(old)} to ${text(now)}.`,
        path,
      });
    }
  }
  if (!same(before.uniqueItems === true, after.uniqueItems === true)) {
    changes.push({ kind: before.uniqueItems === true ? "breaking" : "compatible", message: `${what}: items ${before.uniqueItems === true ? "can now be there twice" : "are now unique"}.`, path });
  }
  for (const key of changedKeys(omit(before, [...handled, "uniqueItems"]), omit(after, [...handled, "uniqueItems"]))) {
    changes.push({ kind: "unclear", message: `${what}: ${key} changed from ${show(before[key])} to ${show(after[key])}.`, path });
  }
  return changes;
}

function compareAllowedValues(before: unknown[] | undefined, after: unknown[] | undefined, what: string, path: Path): Change[] {
  const [old, now] = [before, after].map((values) => values && new Set(values.map((v) => JSON.stringify(v))));
  if (!old && !now) return [];
  if (!old) return [{ kind: "compatible", message: `${what} now has a list of allowed values.`, path }];
  if (!now) return [{ kind: "breaking", message: `${what} no longer has a list of allowed values.`, path }];
  const added = [...now].filter((v) => !old.has(v));
  const removed = [...old].filter((v) => !now.has(v));
  return [
    ...(added.length > 0 ? [{ kind: "breaking" as const, message: `${what} can now also be ${added.join(", ")}.`, path }] : []),
    ...(removed.length > 0 ? [{ kind: "compatible" as const, message: `${what} can no longer be ${removed.join(", ")}.`, path }] : []),
  ];
}

/** Naming the sources for the first time says more about the same data. Other sources can mean other data. */
function compareSourceObjects(before: unknown, after: unknown, what: string, path: Path): Change[] {
  const read = (value: unknown) => [...new Set(Array.isArray(value) ? value.map(String) : [])].sort();
  const [old, now] = [read(before), read(after)];
  if (sameValue(old, now)) return [];
  if (old.length === 0) return [{ kind: "detail", message: `${what} now says what it is calculated from: ${now.join(", ")}.`, path }];
  if (now.length === 0) return [{ kind: "unclear", message: `${what} no longer says what it is calculated from. Before: ${old.join(", ")}.`, path }];
  return [{ kind: "unclear", message: `${what} is calculated from other objects: ${now.join(", ")}, before ${old.join(", ")}. Its values can mean something else.`, path }];
}

const typeText = (value: unknown) => asText(value)?.toUpperCase().replace(/\s+/g, "");
const enumValues = (raw: Obj) => (Array.isArray(raw.enum) ? entriesOf(raw.enum).map((e) => e.raw.value) : undefined);

function compareColumn(old: Column, now: Column, before: Column[], after: Column[], table: string): Change[] {
  const changes: Change[] = [];
  const what = `column '${table}.${now.name}'`;
  const [a, b] = [old.raw, now.raw];
  const add = (kind: Kind, message: string, field?: string) => changes.push({ kind, message, path: field && field in b ? [...now.path, field] : now.path });
  const flag = (field: string, lost: string, gained: string) => {
    if ((a[field] === true) !== (b[field] === true)) add(a[field] === true ? "breaking" : "compatible", `${what} ${a[field] === true ? lost : gained}.`, field);
  };

  if (localName(old) !== localName(now)) add("unclear", `column '${table}.${old.name}' is now called '${now.name}' in the contract. In the data, its name is the same.`, "name");
  else if (old.physicalName !== now.physicalName) add("breaking", `${what} has another name in the data: '${now.physicalName}' instead of '${old.physicalName}'.`, "physicalName");
  for (const field of ["logicalType", "physicalType"]) {
    if (typeText(a[field]) === typeText(b[field])) continue;
    if (a[field] === undefined) add("compatible", `${what} now has the ${field} ${show(b[field])}.`, field);
    else add("breaking", `${what}: ${field} changed from ${show(a[field])} to ${show(b[field])}.`, field);
  }
  flag("required", "can now be empty", "is never empty from now on");
  flag("unique", "no longer has unique values", "has unique values from now on");
  if ((a.primaryKey === true) !== (b.primaryKey === true)) {
    const [had, has] = [before, after].map((columns) => columns.some((c) => c.raw.primaryKey === true));
    if (a.primaryKey === true) add("breaking", `${what} is no longer part of the primary key.`);
    // One more column in a key means that the old key alone can repeat.
    else if (had && has) add("breaking", `${what} is now part of the primary key, so the key without it is no longer unique.`, "primaryKey");
    else add("compatible", `${what} is now the primary key.`, "primaryKey");
  }
  changes.push(...compareAllowedValues(enumValues(a), enumValues(b), what, "enum" in b ? [...now.path, "enum"] : now.path));
  changes.push(...compareOptions(asObject(a.logicalTypeOptions), asObject(b.logicalTypeOptions), what, "logicalTypeOptions" in b ? [...now.path, "logicalTypeOptions"] : now.path));
  for (const [field, meaning] of [
    ["transformLogic", "is calculated in another way, so its values can mean something else"],
    ["semanticType", "has another role"],
  ] as const) {
    if (!same(a[field], b[field])) add("unclear", `${what} ${meaning}.`, field);
  }
  changes.push(...compareSourceObjects(a.transformSourceObjects, b.transformSourceObjects, what, "transformSourceObjects" in b ? [...now.path, "transformSourceObjects"] : now.path));
  if (a.classification === undefined && b.classification !== undefined) add("compatible", `${what} is now classified as ${show(b.classification)}.`, "classification");
  else if (!same(a.classification, b.classification)) add("unclear", `${what}: classification changed from ${show(a.classification)} to ${show(b.classification)}. That can change who may read it.`, "classification");
  if (a.deprecated !== true && b.deprecated === true) add("compatible", `${what} is now deprecated.`, "deprecated");
  if (!same(a.description, b.description)) add("detail", `${what} has another description: ${show(b.description)}, before ${show(a.description)}.`, "description");
  changes.push(...compareRules(a, b, what, now.path), ...compareRelationships(a, b, what, now.path));

  const handled = [
    "name", "physicalName", "logicalType", "physicalType", "required", "unique", "primaryKey", "enum", "logicalTypeOptions", "transformSourceObjects", "transformLogic",
    "semanticType", "classification", "deprecated", "description", "quality", "relationships", "properties", "items", "map",
  ];
  const other = changedKeys(omit(a, handled), omit(b, handled));
  if (other.length > 0) add("detail", `${what}: other details changed (${other.join(", ")}).`);
  return changes;
}

/** The name without the names around it, which can have changed too. */
const localName = (c: Column) => (c.parent ? c.name.slice(c.parent.name.length) : c.name);

function compareColumns(before: Column[], after: Column[], table: string, path: Path, parents: [Column?, Column?] = []): Change[] {
  const [old, now] = [before.filter((c) => c.parent === parents[0]), after.filter((c) => c.parent === parents[1])];
  const { both, gone, added } = pair(old, now, [localName, (c) => c.physicalName]);
  return [
    ...gone.map((c): Change => ({ kind: "breaking", message: `column '${table}.${c.name}' is gone.`, path })),
    ...added.map((c): Change => ({ kind: "compatible", message: `column '${table}.${c.name}' is new.`, path: c.path })),
    ...both.flatMap(([a, b]) => [...compareColumn(a, b, before, after, table), ...compareColumns(before, after, table, b.path, [a, b])]),
  ];
}

// ---------------------------------------------------------------------------------------------------
// Quality rules, relationships, service levels, servers

interface PlacedRule {
  rule: OdcsQualityRule;
  raw: Obj;
  index: number;
}

/** Whether data that breaks the rule breaks the contract. */
const isGuarantee = ({ rule, raw }: PlacedRule): boolean =>
  rule.severity === "error" && (rule.type === "custom" ? raw.implementation !== undefined : rule.bounds.length > 0 && (rule.type === "sql" ? rule.query : rule.metric) !== undefined);

/** Numbers at which the two rules could give different answers. */
function probes(rules: OdcsQualityRule[]): number[] {
  const limits = [...new Set(rules.flatMap((r) => r.bounds.flatMap((b) => b.limits)))].sort((a, b) => a - b);
  const counts = rules.every((r) => r.type === "library" && !r.percent);
  if (counts) return limits.flatMap((l) => [Math.floor(l) - 1, Math.floor(l), Math.ceil(l), Math.ceil(l) + 1]).filter((n) => n >= 0);
  const between = limits.slice(1).map((l, i) => (l + limits[i]!) / 2);
  const all = [...limits, ...between, limits[0]! - 1, limits.at(-1)! + 1];
  return rules.every((r) => r.type === "library") ? all.filter((n) => n >= 0 && n <= 100) : all;
}

function compareRules(before: Obj, after: Obj, what: string, path: Path): Change[] {
  const read = (raw: Obj): PlacedRule[] => entriesOf(raw.quality).map((e) => ({ rule: readRule(e.raw, { columns: new Map() }), ...e }));
  const content = ({ rule, raw }: PlacedRule) => JSON.stringify([rule.type, rule.metric, rule.query?.replace(/\s+/g, " "), rule.arguments, rule.percent, rule.engine, raw.implementation]);
  const { both, gone, added } = pair(read(before), read(after), [(r) => r.rule.id, content, ({ rule }) => `${rule.type} ${rule.metric}`]);
  const label = ({ rule }: PlacedRule) => `the quality rule '${rule.id ?? rule.metric ?? rule.label}'`;
  const placeOf = (r: PlacedRule): Path => [...path, "quality", r.index];

  return [
    ...gone.map((r): Change => ({ kind: isGuarantee(r) ? "breaking" : "detail", message: `${what} no longer has ${label(r)}.`, path })),
    ...added.map((r): Change => ({ kind: isGuarantee(r) ? "compatible" : "detail", message: `${what} now has ${label(r)}.`, path: placeOf(r) })),
    ...both.flatMap(([old, now]): Change[] => {
      const at = placeOf(now);
      const [was, is] = [isGuarantee(old), isGuarantee(now)];
      if (was && !is) return [{ kind: "breaking", message: `${what}: ${label(now)} no longer has to hold.`, path: at }];
      if (!was && is) return [{ kind: "compatible", message: `${what}: ${label(now)} has to hold from now on.`, path: at }];
      if (!was) return same(old.raw, now.raw) ? [] : [{ kind: "detail", message: `${what}: ${label(now)} changed.`, path: at }];

      const [allowedBefore, allowedNow] = [old, now].map(({ rule }) => (Array.isArray(rule.arguments.validValues) ? rule.arguments.validValues : undefined));
      if (allowedBefore && allowedNow && content({ ...old, rule: { ...old.rule, arguments: {} } }) === content({ ...now, rule: { ...now.rule, arguments: {} } })) {
        const values = compareAllowedValues(allowedBefore, allowedNow, what, at);
        if (values.length > 0) return values;
      }
      if (content(old) !== content(now)) return [{ kind: "unclear", message: `${what}: ${label(now)} measures something else.`, path: at }];
      const allows = (r: PlacedRule, n: number) => r.rule.bounds.every((b) => b.holds(n));
      const numbers = probes([old.rule, now.rule]);
      const loosened = numbers.some((n) => allows(now, n) && !allows(old, n));
      const tightened = numbers.some((n) => allows(old, n) && !allows(now, n));
      if (!loosened && !tightened) return [];
      const limits = ({ rule }: PlacedRule) => rule.bounds.map((b) => b.expected).join(" and ");
      return [{ kind: loosened ? "breaking" : "compatible", message: `${what}: the limit of ${label(now)} changed from ${limits(old)} to ${limits(now)}.`, path: at }];
    }),
  ];
}

function compareRelationships(before: Obj, after: Obj, what: string, path: Path): Change[] {
  const read = (raw: Obj) => entriesOf(raw.relationships).map((r) => JSON.stringify([r.raw.type ?? "foreignKey", r.raw.from ?? null, r.raw.to ?? null]));
  const { gone, added } = pair(read(before), read(after), [(r) => r]);
  const text = (r: string) => show([JSON.parse(r)[2]].flat().join(", "));
  return [
    ...gone.map((r): Change => ({ kind: "breaking", message: `${what} no longer refers to ${text(r)}.`, path })),
    ...added.map((r): Change => ({ kind: "compatible", message: `${what} now refers to ${text(r)}.`, path: [...path, "relationships"] })),
  ];
}

/** Whether more is better, for the service levels that the standard describes. */
const MORE_IS_BETTER: Record<string, boolean> = {
  availability: true, throughput: true, retention: true, endofsupport: true, endoflife: true,
  latency: false, freshness: false, frequency: false, errorrate: false, timetodetect: false, timetonotify: false, timetorepair: false,
};
const MINUTES: Array<[unit: RegExp, minutes: number]> = [
  [/^(?:ms|millis|milliseconds?)$/i, 1 / 60_000], [/^(?:s|secs?|seconds?)$/i, 1 / 60], [/^(?:min|mins|minutes?)$/i, 1], [/^(?:h|hrs?|hours?)$/i, 60],
  [/^(?:d|days?)$/i, 1440], [/^(?:w|wks?|weeks?)$/i, 10_080], [/^(?:mo|months?)$/i, 43_830], [/^(?:y|yrs?|years?)$/i, 525_960],
];

/** A number to compare, when both values are in units that can be compared. */
function comparable(old: Obj, now: Obj): [number, number] | undefined {
  const [a, b] = [old, now].map(({ value, unit }) => {
    const time = MINUTES.find(([name]) => name.test(asText(unit) ?? ""))?.[1];
    const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(value) : NaN;
    const number = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : date;
    return { number: number * (time ?? 1), unit: time ? "time" : (asText(unit) ?? "").toLowerCase() };
  }) as [{ number: number; unit: string }, { number: number; unit: string }];
  return Number.isNaN(a.number) || Number.isNaN(b.number) || a.unit !== b.unit ? undefined : [a.number, b.number];
}

function compareServiceLevels(before: Obj, after: Obj): Change[] {
  const read = (doc: Obj) => entriesOf(doc.slaProperties);
  const name = ({ raw, index }: { raw: Obj; index: number }) => asText(raw.property) ?? `#${index + 1}`;
  const { both, gone, added } = pair(read(before), read(after), [(e) => JSON.stringify([name(e), e.raw.element, e.raw.driver]), name]);
  const text = (raw: Obj) => [raw.value, raw.unit].filter((v) => v !== undefined).map((v) => asText(v) ?? show(v)).join(" ");
  return [
    ...gone.map((e): Change => ({ kind: "breaking", message: `the service level '${name(e)}' (${text(e.raw)}) is gone.`, path: ["slaProperties"] })),
    ...added.map((e): Change => ({ kind: "compatible", message: `the service level '${name(e)}' is new.`, path: ["slaProperties", e.index] })),
    ...both.flatMap(([old, now]): Change[] => {
      const facts = ["value", "valueExt", "unit", "element", "driver", "schedule", "scheduler"];
      if (facts.every((key) => same(old.raw[key], now.raw[key]))) return [];
      const numbers = facts.slice(3).every((key) => same(old.raw[key], now.raw[key])) && same(old.raw.valueExt, now.raw.valueExt) ? comparable(old.raw, now.raw) : undefined;
      if (numbers && numbers[0] === numbers[1]) return [];
      const better = MORE_IS_BETTER[name(now).toLowerCase().replace(/[^a-z]/g, "")];
      const kind = !numbers || better === undefined ? "unclear" : numbers[1] > numbers[0] === better ? "compatible" : "breaking";
      return [{ kind, message: `the service level '${name(now)}' changed from ${text(old.raw)} to ${text(now.raw)}.`, path: ["slaProperties", now.index] }];
    }),
  ];
}

function compareServers(before: Obj, after: Obj): Change[] {
  const read = (doc: Obj) => entriesOf(doc.servers);
  const name = ({ raw, index }: { raw: Obj; index: number }) => asText(raw.server) ?? `#${index + 1}`;
  const { both, gone, added } = pair(read(before), read(after), [name]);
  // Consumers do not read from a test system.
  const kind = (raw: Obj): Kind => (raw.environment === undefined || /^(?:prd|prod|live)/i.test(String(raw.environment)) ? "breaking" : "detail");
  const words = ["id", "description", "roles", "customProperties"];
  return [
    ...gone.map((s): Change => ({ kind: kind(s.raw), message: `the server '${name(s)}' is gone.`, path: ["servers"] })),
    ...added.map((s): Change => ({ kind: "compatible", message: `the server '${name(s)}' is new.`, path: ["servers", s.index] })),
    ...both.flatMap(([old, now]): Change[] => {
      const keys = changedKeys(omit(old.raw, words), omit(now.raw, words));
      const text = keys.map((key) => `${key} from ${show(old.raw[key])} to ${show(now.raw[key])}`).join(", ");
      return keys.length > 0 ? [{ kind: kind(old.raw), message: `the data on server '${name(now)}' moved: ${text}.`, path: ["servers", now.index] }] : [];
    }),
  ];
}

// ---------------------------------------------------------------------------------------------------
// Contracts and products

function compareStatus(old: string | undefined, now: string | undefined): Change[] {
  if (old === now || now === undefined) return [];
  const kind: Kind = now === "retired" ? "breaking" : now === "active" || now === "production" ? "compatible" : "unclear";
  return [{ kind, message: `the status changed from ${old ?? "nothing"} to ${now}.${now === "deprecated" ? " Tell the consumers until when it works." : ""}`, path: ["status"] }];
}

export function compareContracts(before: Obj, after: Obj): Change[] {
  const changes = compareStatus(asText(before.status), asText(after.status));
  const { both, gone, added } = pair(readTables(before), readTables(after), [(t) => t.name, (t) => t.physicalName]);
  changes.push(
    ...gone.map((t): Change => ({ kind: "breaking", message: `table '${t.name}' is gone.`, path: ["schema"] })),
    ...added.map((t): Change => ({ kind: "compatible", message: `table '${t.name}' is new.`, path: t.path })),
  );
  for (const [old, now] of both) {
    const what = `table '${now.name}'`;
    const add = (kind: Kind, message: string, field: string) => changes.push({ kind, message, path: field in now.raw ? [...now.path, field] : now.path });
    if (old.name !== now.name) add("unclear", `table '${old.name}' is now called '${now.name}' in the contract. In the data, its name is the same.`, "name");
    else if (old.physicalName !== now.physicalName) add("breaking", `${what} has another name in the data: '${now.physicalName}' instead of '${old.physicalName}'.`, "physicalName");
    if (!same(old.raw.dataGranularityDescription, now.raw.dataGranularityDescription)) {
      add("unclear", `${what}: what one row stands for changed from ${show(old.raw.dataGranularityDescription)} to ${show(now.raw.dataGranularityDescription)}.`, "dataGranularityDescription");
    }
    changes.push(
      ...compareColumns(old.columns, now.columns, now.name, "properties" in now.raw ? [...now.path, "properties"] : now.path),
      ...compareRules(old.raw, now.raw, what, now.path),
      ...compareRelationships(old.raw, now.raw, what, now.path),
    );
    const handled = ["name", "physicalName", "dataGranularityDescription", "properties", "quality", "relationships"];
    const other = changedKeys(omit(old.raw, handled), omit(now.raw, handled));
    if (other.length > 0) changes.push({ kind: "detail", message: `${what}: other details changed (${other.join(", ")}).`, path: now.path });
  }
  changes.push(...compareServiceLevels(before, after), ...compareServers(before, after));

  const limitations = (doc: Obj) => asObject(doc.description).limitations;
  if (!same(limitations(before), limitations(after))) {
    changes.push({ kind: "unclear", message: `the limitations changed from ${show(limitations(before))} to ${show(limitations(after))}.`, path: ["description"] });
  }
  for (const [key, meaning] of [["price", "the price"], ["roles", "the roles that give access"]] as const) {
    if (!same(before[key], after[key])) changes.push({ kind: "unclear", message: `${meaning} changed.`, path: [key] });
  }
  const handled = ["id", "version", "status", "schema", "slaProperties", "servers", "price", "roles", "description"];
  const other = changedKeys(omit(before, handled), omit(after, handled));
  if (!same(omit(asObject(before.description), ["limitations"]), omit(asObject(after.description), ["limitations"]))) other.push("description");
  if (other.length > 0) changes.push({ kind: "detail", message: `other details changed (${other.join(", ")}).`, path: [] });
  return changes;
}

type Raise = "none" | "lower" | "minor" | "major";

/** Before 1.0.0 nothing is stable, and by custom the second number counts as the major one. */
export function raiseOf(before: string | undefined, after: string | undefined): Raise {
  if (before === after) return "none";
  const [old, now] = [before, after].map((v) => /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(v ?? "")?.slice(1).map((n) => Number(n ?? 0)));
  // Not a number such as 1.2.0, but it changed, and nobody can say by how much.
  if (!old || !now) return "major";
  const at = [0, 1, 2].find((i) => old[i] !== now[i]);
  if (at === undefined) return "minor";
  if (now[at]! < old[at]!) return "lower";
  return at === 0 || (at === 1 && old[0] === 0) ? "major" : "minor";
}

const nextMajor = (version: string | undefined): string => {
  const [major, minor] = (/^v?(\d+)(?:\.(\d+))?/.exec(version ?? "") ?? []).slice(1).map(Number);
  return major === undefined ? "a new major version" : major === 0 ? `0.${(minor ?? 0) + 1}.0` : `${major + 1}.0.0`;
};

/** Nothing is promised yet, or nothing any more. */
const promisesNothing = (status: string | undefined) => ["proposed", "draft", "retired", "announcement", "development", "testing"].includes(status ?? "");

/** Compares every contract and product of `before` with the same one in `after`. */
export function compareDocuments(before: LoadedDocument[], after: LoadedDocument[]): Comparison {
  const findings: Finding[] = [];
  const affected = new Set<string>();
  const own = after.filter((d) => !d.foreign);

  const add = (level: Finding["level"], rule: Finding["rule"], source: LoadedDocument, path: Path, message: string) =>
    findings.push(findingAt(source, level, rule, path, capital(message)));

  /** Turns the changes of one contract or product into findings, and checks its version number. */
  const report = (what: string, source: LoadedDocument, changes: Change[], versions: Array<[old?: string, now?: string]>, status: string | undefined) => {
    const open = promisesNothing(status);
    const raises = versions.map(([old, now]) => raiseOf(old, now));
    const announced = raises.includes("major");
    for (const { kind, message, path } of changes) {
      const rule = kind === "detail" ? "compatible" : kind;
      const level = open || rule === "compatible" ? "note" : kind === "breaking" && !announced ? "error" : "warning";
      add(level, rule, source, path, message);
    }
    if (open) return;
    const [old, now] = versions[0]!;
    const at = source.product?.standard === "odps-odpi" ? [] : ["version"];
    const breaking = changes.filter((c) => c.kind === "breaking").length;
    if (breaking > 0 && !announced) {
      add("error", "version-number", source, at, `${what} has ${breaking} breaking change(s), but its version ${old === now ? `is still ${old ?? "missing"}` : `went from ${old ?? "nothing"} to ${now ?? "nothing"}`}. Take them back, keep the old version next to the new one until its consumers have moved, or tell them and raise it to ${nextMajor(old)}.`);
    } else if (raises[0] === "lower") add("warning", "version-number", source, at, `${what}: the version went down, from ${old} to ${now}.`);
    else if (raises.every((r) => r === "none") && changes.some((c) => c.kind !== "detail")) {
      add("warning", "version-number", source, at, `${what} changed, and its version is still ${now ?? "missing"}.`);
    }
  };

  const reportContract = (old: LoadedDocument, now: LoadedDocument, ports: Array<[old?: string, now?: string]> = []) => {
    const changes = compareContracts(old.doc, now.doc);
    if (changes.some((c) => c.kind === "breaking" || c.kind === "unclear")) for (const { doc } of [old, now]) affected.add(doc.id as string);
    report(`contract '${now.doc.id}'`, now, changes, [[versionOf(old), versionOf(now)], ...ports], asText(old.doc.status));
  };

  // Contracts with the same id. Several versions of one can be kept side by side.
  const id = (d: LoadedDocument) => d.doc.id as string;
  const contracts = pair(before.filter((d) => isContract(d) && !d.foreign), newestFirst(own.filter(isContract)), [(d) => `${id(d)} ${versionOf(d)}`, id]);
  for (const [old, now] of contracts.both) reportContract(old, now);
  const replaced = new Set<LoadedDocument>();

  /** A product without an id is not valid, but it is still the same one when the file is. */
  const productId = (d: LoadedDocument) => d.product?.id ?? d.shown;
  const products = pair(before.filter(isProduct).filter((d) => !d.foreign), own.filter(isProduct), [productId]);
  const gone = (what: string, source: LoadedDocument, status: string | undefined) => {
    const level = promisesNothing(status) ? "note" : status === "deprecated" || status === "sunset" ? "warning" : "error";
    add(level, "breaking", source, [], `${what} is gone.`);
  };
  for (const source of products.gone) gone(`product '${productId(source)}'`, source, source.product.status);
  for (const source of products.added) add("note", "compatible", source, [], `product '${productId(source)}' is new.`);

  for (const [old, now] of products.both) {
    // The two ODPS have other words for a status and for the type of a port.
    const sameStandard = old.product.standard === now.product.standard;
    const changes = (sameStandard ? compareStatus(old.product.status, now.product.status) : []).map((c) => ({ ...c, path: now.product.standard === "odps-odpi" ? [] : c.path }));
    if (!sameStandard) changes.push({ kind: "detail", message: `it now follows ${now.product.standard === "odps-bitol" ? "Bitol's ODPS" : "ODPI's ODPS"}. Its status and the types of its ports were not compared.`, path: [] });
    if (old.product.visibility !== now.product.visibility) {
      changes.push({ kind: "unclear", message: `the visibility changed from ${old.product.visibility ?? "nothing"} to ${now.product.visibility ?? "nothing"}.`, path: [] });
    }
    const ports = pair(old.product.outputPorts, newestFirst(now.product.outputPorts), [(p: OutputPort) => `${p.name} ${p.version}`, (p: OutputPort) => p.name]);
    changes.push(
      ...ports.gone.map((p): Change => ({ kind: "breaking", message: `output port '${p.name}'${p.version ? ` version ${p.version}` : ""} is gone.`, path: "outputPorts" in now.doc ? ["outputPorts"] : [] })),
      ...ports.added.map((p): Change => ({ kind: "compatible", message: `output port '${p.name}'${p.version ? ` version ${p.version}` : ""} is new.`, path: p.path })),
    );
    for (const [a, b] of ports.both) {
      const what = `output port '${b.name}'`;
      const portRaise = raiseOf(a.version, b.version);
      // A new major version of the port announces what changed in it.
      const kind: Kind = portRaise === "major" && a.version ? "unclear" : "breaking";
      if (portRaise === "lower") changes.push({ kind: "unclear", message: `${what}: the version went down, from ${a.version} to ${b.version}.`, path: b.path });
      if (sameStandard && a.type !== undefined && a.type !== b.type) changes.push({ kind, message: `${what}: type changed from ${a.type} to ${b.type ?? "nothing"}.`, path: b.path });
      if (sameStandard && a.format !== undefined && a.format !== b.format) changes.push({ kind, message: `${what}: format changed from ${a.format} to ${b.format ?? "nothing"}.`, path: b.path });
      if (a.contractId === b.contractId) continue;
      if (!b.contractId) {
        changes.push({ kind: "breaking", message: `${what} no longer has a contract.`, path: b.path });
        continue;
      }
      if (!a.contractId) {
        changes.push({ kind: "compatible", message: `${what} now has a contract.`, path: b.path });
        continue;
      }
      const [was, is] = [contractsOf(old, a, before)[0], contractsOf(now, b, after)[0]];
      changes.push({ kind: was && is ? "compatible" : "unclear", message: `${what} now has the contract '${b.contractId}' instead of '${a.contractId}'.${was && is ? "" : " One of them was not found, so they were not compared."}`, path: b.path });
      if (was && is && !contracts.both.some(([x, y]) => x === was && y === is)) {
        if (!replaced.has(was)) reportContract(was, is, [[a.version, b.version]]);
        replaced.add(was);
      }
    }
    const other = changedKeys(omit(old.doc, ["version"]), omit(now.doc, ["version"]));
    if (changes.length === 0 && other.length > 0) changes.push({ kind: "detail", message: `other details changed (${other.join(", ")}).`, path: [] });
    report(`product '${productId(now)}'`, now, changes, [[old.product.version, now.product.version]], old.product.status);
  }

  for (const source of contracts.gone) {
    // A port that moved to another contract was compared above.
    if (replaced.has(source)) continue;
    affected.add(id(source));
    const kept = own.some((d) => isContract(d) && id(d) === id(source));
    gone(`contract '${id(source)}'${kept ? ` version ${versionOf(source)}` : ""}`, source, asText(source.doc.status));
  }
  const taken = new Set([...replaced].map(id));
  for (const source of contracts.added) if (!taken.has(id(source))) add("note", "compatible", source, [], `contract '${id(source)}' version ${versionOf(source)} is new.`);

  const consumers = after.filter(isProduct).flatMap(({ product, shown }) =>
    [...new Set(product.inputs.map((i) => i.contractId))].flatMap((contract) => (contract && affected.has(contract) ? [{ contract, product: product.id ?? shown, file: shown }] : [])),
  );
  const rank = { error: 0, warning: 1, note: 2 };
  findings.sort((a, b) => (a.file === b.file ? rank[a.level] - rank[b.level] || a.line - b.line : a.file < b.file ? -1 : 1));
  return { findings, consumers };
}

/** So an old version is compared with the newest one that has no other partner. */
function newestFirst<T extends { version?: string } | LoadedDocument>(items: T[]): T[] {
  const version = (item: T) => ("doc" in item ? versionOf(item) : (item as { version?: string }).version);
  return [...items].sort((a, b) => {
    const raise = raiseOf(version(a), version(b));
    return raise === "none" ? 0 : raise === "lower" ? -1 : 1;
  });
}
