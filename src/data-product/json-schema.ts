/**
 * Validates a value against a JSON Schema (drafts 2019-09 and 2020-12), without dependencies: the
 * official schemas of ODCS and ODPS, and the conditions in a policy.
 *
 * It knows the keywords those schemas use. A schema with any other keyword is refused, so an updated
 * schema can never be checked only in part.
 */

export type Path = Array<string | number>;

export interface SchemaIssue {
  path: Path;
  message: string;
  /** `format` is advice in JSON Schema, and tools differ on it. */
  level: "error" | "warning";
  /** Set for a value of the wrong type, so the caller can explain missing quotes. */
  expected?: string;
}

type Schema = boolean | { [keyword: string]: unknown };

const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "$defs", "definitions", "title", "description", "examples", "default", "deprecated", "readOnly"]);
const KEYWORDS = new Set([
  "$ref", "type", "enum", "const", "allOf", "anyOf", "oneOf", "not", "if", "then", "else",
  "properties", "patternProperties", "additionalProperties", "unevaluatedProperties", "required", "minProperties",
  "items", "contains", "minItems", "maxItems", "uniqueItems",
  "minLength", "maxLength", "pattern", "format",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

function typeOf(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

const isType = (value: unknown, type: string) => typeOf(value) === type || (type === "number" && typeOf(value) === "integer");

export function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (isObject(a)) {
    if (!isObject(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => has(b, k) && sameValue(a[k], b[k]));
  }
  return Object.is(a, b);
}

function isDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const FORMATS: Record<string, (text: string) => boolean> = {
  date: isDate,
  "date-time": (t) => {
    const match = /^(\S{10})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):?(\d{2}))$/.exec(t);
    return !!match && isDate(match[1]!) && Number(match[2]) < 24 && Number(match[3]) < 60 && Number(match[4]) <= 60;
  },
  email: (t) => /^[^\s@]+@[^\s@]+$/.test(t),
  uri: (t) => /^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|\\^`]*$/.test(t),
  "uri-reference": (t) => /^[^\s<>"{}|\\^`]*$/.test(t),
};

const show = (value: unknown): string => {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};
const article = (type: string) => (/^[aeio]/.test(type) ? `an ${type}` : `a ${type}`);

interface Result {
  issues: SchemaIssue[];
  /** Properties that a passing schema has described. */
  evaluated: Set<string>;
  /** The same, counting schemas that failed. Their properties are known, so naming them "unknown" would mislead. */
  attempted: Set<string>;
}

const errorsOf = (r: Result) => r.issues.filter((i) => i.level === "error");

export class SchemaValidator {
  private readonly refs = new Map<string, Schema>();

  /** `subject` is what an unknown field is not a field of. */
  constructor(
    private readonly root: Schema,
    private readonly subject = "the standard",
  ) {
    this.audit(root, "#", new Set());
  }

  /** Walks every schema that can be reached and refuses keywords that `run` would ignore. */
  private audit(schema: Schema, at: string, seen: Set<Schema>): void {
    if (typeof schema === "boolean" || seen.has(schema)) return;
    seen.add(schema);
    if (!isObject(schema)) throw new Error(`Not a schema: ${at}`);
    for (const [keyword, value] of Object.entries(schema)) {
      if (ANNOTATIONS.has(keyword)) continue;
      if (!KEYWORDS.has(keyword)) throw new Error(`JSON Schema keyword '${keyword}' at ${at} is not supported.`);
      const next = `${at}/${keyword}`;
      if (keyword === "$ref") this.audit(this.resolve(value as string), String(value), seen);
      else if (keyword === "format" && !FORMATS[value as string]) throw new Error(`JSON Schema format '${value}' at ${at} is not supported.`);
      else if (keyword === "pattern") new RegExp(value as string, "u");
      else if (["properties", "patternProperties"].includes(keyword)) {
        for (const [name, child] of Object.entries(value as object)) this.audit(child, `${next}/${name}`, seen);
      } else if (["allOf", "anyOf", "oneOf"].includes(keyword)) {
        for (const [i, child] of (value as Schema[]).entries()) this.audit(child, `${next}/${i}`, seen);
      } else if (["not", "if", "then", "else", "items", "contains", "additionalProperties", "unevaluatedProperties"].includes(keyword)) {
        this.audit(value as Schema, next, seen);
      }
    }
  }

  private resolve(ref: string): Schema {
    let target = this.refs.get(ref);
    if (target === undefined) {
      if (!ref.startsWith("#")) throw new Error(`Only references inside the schema are supported, not '${ref}'.`);
      let node: unknown = this.root;
      for (const part of ref.slice(1).split("/").filter(Boolean)) {
        const key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
        node = isObject(node) || Array.isArray(node) ? (node as Record<string, unknown>)[key] : undefined;
      }
      if (node === undefined) throw new Error(`The schema has a reference to '${ref}', which does not exist.`);
      target = node as Schema;
      this.refs.set(ref, target);
    }
    return target;
  }

  validate(value: unknown): SchemaIssue[] {
    const seen = new Set<string>();
    return this.run(this.root, value, []).issues.filter((issue) => {
      const key = JSON.stringify([issue.path, issue.message]);
      return seen.has(key) ? false : seen.add(key);
    });
  }

  private run(schema: Schema, value: unknown, path: Path): Result {
    const result: Result = { issues: [], evaluated: new Set(), attempted: new Set() };
    if (schema === true) return result;
    if (schema === false) {
      result.issues.push({ path, level: "error", message: "is not allowed here" });
      return result;
    }
    const s = schema as Record<string, unknown>;
    const fail = (message: string, extra: Partial<SchemaIssue> = {}) => result.issues.push({ path, level: "error", message, ...extra });
    /** Adds the outcome of a schema that applies to this same value. */
    const include = (other: Result) => {
      result.issues.push(...other.issues);
      for (const name of other.attempted) result.attempted.add(name);
      if (errorsOf(other).length === 0) for (const name of other.evaluated) result.evaluated.add(name);
    };

    if (typeof s.$ref === "string") include(this.run(this.resolve(s.$ref), value, path));

    if (s.type !== undefined) {
      const types = [s.type].flat() as string[];
      if (!types.some((t) => isType(value, t))) {
        const expected = types.map(article).join(" or ");
        fail(`must be ${expected}, not ${value === null || value === undefined ? "empty" : show(value)}`, { expected: types.join("|") });
        return result;
      }
    }
    if (Array.isArray(s.enum) && !s.enum.some((e) => sameValue(e, value))) fail(`${show(value)} is not one of: ${s.enum.join(", ")}`);
    if ("const" in s && !sameValue(s.const, value)) fail(`must be ${show(s.const)}`);

    if (typeof value === "string") this.checkString(s, value, path, result);
    if (typeof value === "number") {
      if (typeof s.minimum === "number" && value < s.minimum) fail(`${value} is less than ${s.minimum}`);
      if (typeof s.maximum === "number" && value > s.maximum) fail(`${value} is more than ${s.maximum}`);
      if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) fail(`${value} must be more than ${s.exclusiveMinimum}`);
      if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) fail(`${value} must be less than ${s.exclusiveMaximum}`);
    }
    if (Array.isArray(value)) this.checkArray(s, value, path, result);

    const own = new Set<string>();
    if (isObject(value)) this.checkObject(s, value, path, result, own);

    for (const child of (s.allOf as Schema[] | undefined) ?? []) include(this.run(child, value, path));
    this.checkAlternatives(s, value, path, result, include);
    if (s.not !== undefined && errorsOf(this.run(s.not as Schema, value, path)).length === 0) {
      fail(isObject(value) ? "has a combination of fields that is not allowed" : `${show(value)} is not allowed`);
    }
    if (s.if !== undefined) {
      const condition = this.run(s.if as Schema, value, path);
      const holds = errorsOf(condition).length === 0;
      if (holds) for (const name of condition.evaluated) result.evaluated.add(name);
      const branch = (holds ? s.then : s.else) as Schema | undefined;
      if (branch !== undefined) include(this.run(branch, value, path));
    }

    if (s.unevaluatedProperties !== undefined && isObject(value)) {
      const hasErrors = errorsOf(result).length > 0;
      for (const name of Object.keys(value)) {
        if (result.evaluated.has(name)) continue;
        if (hasErrors && result.attempted.has(name)) continue;
        const outcome = this.run(s.unevaluatedProperties as Schema, value[name], [...path, name]);
        if (s.unevaluatedProperties === false) this.unknownField(name, path, result, [...result.attempted]);
        else result.issues.push(...outcome.issues);
        result.evaluated.add(name);
      }
    }
    return result;
  }

  private unknownField(name: string, path: Path, result: Result, known: string[]): void {
    const near = known.find((k) => isTypo(k, name));
    result.issues.push({
      path: [...path, name],
      level: "error",
      message: `'${name}' is not a field of ${this.subject} here${near ? `. Did you mean '${near}'?` : ""}`,
    });
  }

  private checkString(s: Record<string, unknown>, value: string, path: Path, result: Result): void {
    const fail = (message: string) => result.issues.push({ path, level: "error", message });
    const length = [...value].length;
    if (typeof s.minLength === "number" && length < s.minLength) fail(`is shorter than ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && length > s.maxLength) fail(`has ${length} characters, more than the ${s.maxLength} allowed`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) fail(`${show(value)} does not match the pattern ${s.pattern}`);
    if (typeof s.format === "string" && !value.includes("${") && !FORMATS[s.format]!(value)) {
      result.issues.push({ path, level: "warning", message: `${show(value)} is not a valid ${s.format}. Some tools reject it.` });
    }
  }

  private checkArray(s: Record<string, unknown>, value: unknown[], path: Path, result: Result): void {
    const fail = (message: string) => result.issues.push({ path, level: "error", message });
    if (typeof s.minItems === "number" && value.length < s.minItems) fail(`needs at least ${s.minItems} item(s), and has ${value.length}`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) fail(`may have at most ${s.maxItems} item(s), and has ${value.length}`);
    if (s.uniqueItems === true) {
      const repeated = value.findIndex((item, i) => value.slice(0, i).some((other) => sameValue(other, item)));
      if (repeated >= 0) result.issues.push({ path: [...path, repeated], level: "error", message: `${show(value[repeated])} is in the list twice` });
    }
    if (s.contains !== undefined && !value.some((item, i) => errorsOf(this.run(s.contains as Schema, item, [...path, i])).length === 0)) {
      fail(`has no item that fits ${show(s.contains)}`);
    }
    if (s.items !== undefined) for (const [i, item] of value.entries()) result.issues.push(...this.run(s.items as Schema, item, [...path, i]).issues);
  }

  private checkObject(s: Record<string, unknown>, value: Record<string, unknown>, path: Path, result: Result, own: Set<string>): void {
    const missing = ((s.required as string[] | undefined) ?? []).filter((name) => !has(value, name));
    for (const name of missing) result.issues.push({ path, level: "error", message: `'${name}' is missing` });
    if (typeof s.minProperties === "number" && Object.keys(value).length < s.minProperties) {
      result.issues.push({ path, level: "error", message: `needs at least ${s.minProperties} field(s)` });
    }
    const properties = (s.properties as Record<string, Schema> | undefined) ?? {};
    const patterns = Object.entries((s.patternProperties as Record<string, Schema> | undefined) ?? {});
    for (const name of Object.keys(properties)) result.attempted.add(name);
    for (const [name, child] of Object.entries(value)) {
      const schemas = [
        ...(has(properties, name) ? [properties[name]!] : []),
        ...patterns.filter(([pattern]) => new RegExp(pattern, "u").test(name)).map(([, schema]) => schema),
      ];
      if (schemas.length > 0) {
        own.add(name);
        for (const schema of schemas) result.issues.push(...this.run(schema, child, [...path, name]).issues);
      } else if (s.additionalProperties === false) {
        own.add(name);
        this.unknownField(name, path, result, Object.keys(properties));
      } else if (s.additionalProperties !== undefined) {
        own.add(name);
        result.issues.push(...this.run(s.additionalProperties as Schema, child, [...path, name]).issues);
      }
    }
    for (const name of own) {
      result.evaluated.add(name);
      result.attempted.add(name);
    }
  }

  private checkAlternatives(s: Record<string, unknown>, value: unknown, path: Path, result: Result, include: (r: Result) => void): void {
    for (const keyword of ["anyOf", "oneOf"] as const) {
      const branches = s[keyword] as Schema[] | undefined;
      if (!branches) continue;
      const outcomes = branches.map((branch) => this.run(branch, value, path));
      const passing = outcomes.filter((o) => errorsOf(o).length === 0);
      if (passing.length === 0) {
        include({ ...this.closest(outcomes, path), evaluated: new Set() });
      } else if (keyword === "oneOf" && passing.length > 1) {
        result.issues.push({ path, level: "error", message: "fits more than one of the allowed shapes, and must fit exactly one" });
      } else for (const outcome of passing) include(outcome);
      for (const outcome of outcomes) for (const name of outcome.attempted) result.attempted.add(name);
    }
  }

  /** Explains why no alternative fits: the choice between fields, or the errors of the one that came closest. */
  private closest(outcomes: Result[], path: Path): Result {
    const attempted = new Set(outcomes.flatMap((o) => [...o.attempted]));
    const missing = outcomes.map((o) => (o.issues.length === 1 ? /^'(.+)' is missing$/.exec(o.issues[0]!.message)?.[1] : undefined));
    if (missing.every((name) => name !== undefined)) {
      return { issues: [{ path, level: "error", message: `needs one of: ${[...new Set(missing)].join(", ")}` }], evaluated: new Set(), attempted };
    }
    const types = outcomes.flatMap((o) => (o.issues.length === 1 && o.issues[0]!.expected && o.issues[0]!.path.length === path.length ? [o.issues[0]!] : []));
    if (types.length === outcomes.length) {
      const expected = [...new Set(types.flatMap((t) => t.expected!.split("|")))];
      const got = /, not (.*)$/.exec(types[0]!.message)?.[1];
      return {
        issues: [{ path, level: "error", expected: expected.join("|"), message: `must be ${expected.map(article).join(" or ")}, not ${got}` }],
        evaluated: new Set(),
        attempted,
      };
    }
    // An alternative of another type says little; then prefer the one with the fewest errors.
    const ranked = outcomes.filter((o) => !types.includes(errorsOf(o)[0]!)).sort((a, b) => errorsOf(a).length - errorsOf(b).length);
    return { ...(ranked[0] ?? outcomes[0]!), attempted };
  }
}

/** One edit, or only different capitals. */
function isTypo(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  if (x === y) return true;
  if (Math.abs(x.length - y.length) > 1 || Math.min(x.length, y.length) < 4) return false;
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  let j = 0;
  while (j < Math.min(x.length, y.length) - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  if (Math.max(x.length, y.length) - i - j <= 1) return true;
  return x.length === y.length && x.length - i - j === 2 && x[i] === y[i + 1] && x[i + 1] === y[i];
}
