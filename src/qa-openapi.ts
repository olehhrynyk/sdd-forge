import fs from "node:fs";
import path from "node:path";
import { SchemaValidator, type SchemaIssue } from "./data-product/json-schema.ts";

/**
 * Reads an OpenAPI 3 or Swagger 2 file: which operations there are, what they need and what they answer.
 * Whatever this cannot read is left out of the checks and never guessed at, so the API is not blamed for it.
 */

type Obj = Record<string, unknown>;
type Schema = ConstructorParameters<typeof SchemaValidator>[0];

export interface ApiParam {
  name: string;
  in: string;
  required: boolean;
  schema: Obj;
  example?: unknown;
}

export interface ApiOperation {
  method: string;
  /** With its parameters in it, such as `/orders/{id}`. */
  path: string;
  params: ApiParam[];
  /** Set when the operation requires a login. `header` is missing for a kind that cannot be sent. */
  login?: { header?: string; scheme?: string };
  /** Per status (`200`, `2XX`, `default`): the schema of a JSON answer, or `null` when there is none to check. */
  responses: Map<string, Schema | null>;
}

const METHODS = ["get", "head", "options", "post", "put", "patch", "delete"];
export const MAX_OPENAPI_BYTES = 2 * 1024 * 1024;

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const asObject = (v: unknown): Obj => (isObject(v) ? v : {});
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function isRegExp(pattern: unknown): pattern is string {
  try {
    return typeof pattern === "string" && new RegExp(pattern, "u") instanceof RegExp;
  } catch {
    return false;
  }
}

const COPIED = [
  "enum", "const", "minProperties", "minItems", "maxItems", "uniqueItems", "minLength", "maxLength", "minimum", "maximum",
] as const;
const TYPES = new Set(["null", "boolean", "object", "array", "number", "integer", "string"]);

/**
 * Turns a schema of OpenAPI into the JSON Schema that `SchemaValidator` knows. A keyword without an equivalent
 * is dropped, which can only make the check milder. For the same reason `oneOf` becomes `anyOf`, and `not`
 * and `if` are left out: with a milder schema inside, they would refuse correct answers.
 */
export function toJsonSchema(node: unknown): Schema {
  if (typeof node === "boolean") return node;
  if (!isObject(node)) return true;
  const out: Obj = {};

  if (typeof node.$ref === "string") {
    const name = /^#\/(?:components\/schemas|definitions)\/([^/]+)$/.exec(node.$ref)?.[1];
    // The validator refuses any other reference, and then the operation is listed as not compared.
    out.$ref = name ? `#/$defs/${name}` : node.$ref;
  }
  for (const keyword of COPIED) if (node[keyword] !== undefined) out[keyword] = node[keyword];
  if (isRegExp(node.pattern)) out.pattern = node.pattern;

  const types = [node.type].flat().filter((t): t is string => typeof t === "string");
  if (types.length > 0 && types.every((t) => TYPES.has(t))) out.type = types.length === 1 ? types[0] : types;

  for (const [exclusive, inclusive] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]] as const) {
    if (typeof node[exclusive] === "number") out[exclusive] = node[exclusive];
    else if (node[exclusive] === true && out[inclusive] !== undefined) {
      out[exclusive] = out[inclusive];
      delete out[inclusive];
    }
  }

  const properties = asObject(node.properties);
  if (Object.keys(properties).length > 0) {
    out.properties = Object.fromEntries(Object.entries(properties).map(([name, child]) => [name, toJsonSchema(child)]));
  }
  // A field that is only written, such as a password, has no place in an answer.
  const required = asArray(node.required).filter((name) => typeof name === "string" && asObject(properties[name]).writeOnly !== true);
  if (required.length > 0) out.required = required;
  if (isObject(node.patternProperties) && Object.keys(node.patternProperties).every(isRegExp)) {
    out.patternProperties = Object.fromEntries(Object.entries(node.patternProperties).map(([name, child]) => [name, toJsonSchema(child)]));
  }
  if (node.additionalProperties !== undefined && (node.patternProperties === undefined || out.patternProperties !== undefined)) {
    out.additionalProperties = toJsonSchema(node.additionalProperties);
  }
  if (isObject(node.items) && node.prefixItems === undefined) out.items = toJsonSchema(node.items);
  if (Array.isArray(node.allOf)) out.allOf = node.allOf.map(toJsonSchema);
  const alternatives = [node.anyOf, node.oneOf].filter(Array.isArray).map((branches) => ({ anyOf: branches.map(toJsonSchema) }));
  if (alternatives.length === 1) out.anyOf = alternatives[0]!.anyOf;
  else if (alternatives.length === 2) out.allOf = [...asArray(out.allOf), ...alternatives];

  if (node.nullable !== true) return out as Schema;
  return { anyOf: [out, { type: "null" }] } as Schema;
}

export class ApiSpec {
  readonly operations: ApiOperation[] = [];
  /** The path all operations are under, when the file names one that also holds for the tested address. */
  readonly basePath: string;
  /** Operations whose schema could not be used, with the reason. Their answers were not compared with it. */
  readonly unreadable = new Map<string, string>();
  private readonly doc: Obj;
  private readonly defs: Obj;
  private readonly validators = new Map<unknown, SchemaValidator | null>();

  constructor(doc: unknown, baseUrl?: URL) {
    this.doc = asObject(doc);
    const schemas = { ...asObject(this.doc.definitions), ...asObject(asObject(this.doc.components).schemas) };
    this.defs = Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, toJsonSchema(schema)]));
    this.basePath = this.readBasePath(baseUrl);
    for (const [route, item] of Object.entries(asObject(this.doc.paths))) {
      const pathItem = this.deref(item);
      for (const method of METHODS) {
        if (isObject(pathItem[method])) this.operations.push(this.readOperation(route, method, pathItem, pathItem[method]));
      }
    }
  }

  static read(file: string, baseUrl?: URL, maxBytes = MAX_OPENAPI_BYTES): ApiSpec {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error(`OpenAPI spec '${path.basename(file)}' exceeds max allowed size (${maxBytes} bytes).`);
    }
    const raw = fs.readFileSync(file, "utf8");
    const doc = file.endsWith(".json") ? JSON.parse(raw) : Bun.YAML.parse(raw);
    if (!isObject(doc) || !isObject(doc.paths)) throw new Error(`'${path.basename(file)}' has no 'paths', so it is not an OpenAPI file.`);
    return new ApiSpec(doc, baseUrl);
  }

  /** The operation that answers a request, with a literal path before one with parameters. */
  find(method: string, pathname: string): ApiOperation | undefined {
    const matches = this.operations.filter((op) => {
      if (op.method !== method.toUpperCase()) return false;
      const pattern = op.path.split(/\{[^}]+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+");
      return new RegExp(`^${pattern}/?$`).test(pathname);
    });
    return matches.sort((a, b) => a.path.split("{").length - b.path.split("{").length)[0];
  }

  /** What is wrong with an answer, in the words of the spec. `null` when the spec has no schema for it. */
  check(op: ApiOperation, status: number, value: unknown): string[] | null {
    const schema = this.schemaFor(op, status);
    if (schema === null || schema === undefined) return null;
    if (!this.validators.has(schema)) {
      let validator: SchemaValidator | null = null;
      try {
        validator = new SchemaValidator({ $defs: this.defs, allOf: [schema] }, "the API description");
      } catch (err) {
        // For example a reference to a schema that is not in the file.
        this.unreadable.set(`${op.method} ${op.path}`, err instanceof Error ? err.message : String(err));
      }
      this.validators.set(schema, validator);
    }
    const validator = this.validators.get(schema);
    return validator ? describeIssues(validator.validate(value)) : null;
  }

  /** `null`: the answer is documented, without JSON to check. `undefined`: this status is not documented. */
  schemaFor(op: ApiOperation, status: number): Schema | null | undefined {
    for (const key of [String(status), `${String(status)[0]}XX`, "default"]) {
      if (op.responses.has(key)) return op.responses.get(key);
    }
    return undefined;
  }

  private readBasePath(baseUrl?: URL): string {
    const tidy = (p: string) => p.replace(/\/+$/, "");
    if (typeof this.doc.basePath === "string") return tidy(this.doc.basePath);
    const url = asObject(asArray(this.doc.servers)[0]).url;
    if (typeof url !== "string" || url.includes("{")) return "";
    if (url.startsWith("/")) return tidy(url);
    try {
      const server = new URL(url);
      return baseUrl && server.host === baseUrl.host ? tidy(server.pathname) : "";
    } catch {
      return "";
    }
  }

  /** Follows references inside the file. One that leads nowhere gives an empty object. */
  private deref(node: unknown): Obj {
    let current = node;
    for (let hops = 0; hops < 10 && isObject(current) && typeof current.$ref === "string"; hops++) {
      if (!current.$ref.startsWith("#/")) return {};
      current = current.$ref
        .slice(2)
        .split("/")
        .map((part) => decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~"))
        .reduce<unknown>((at, key) => (isObject(at) ? at[key] : undefined), this.doc);
    }
    return asObject(current);
  }

  private readOperation(route: string, method: string, pathItem: Obj, op: Obj): ApiOperation {
    const params = new Map<string, ApiParam>();
    for (const raw of [...asArray(pathItem.parameters), ...asArray(op.parameters)]) {
      const p = this.deref(raw);
      if (typeof p.name !== "string" || typeof p.in !== "string" || p.in === "body") continue;
      const schema = this.deref(p.schema ?? p);
      const example = [p.example, ...Object.values(asObject(p.examples)).map((e) => this.deref(e).value), schema.example, asArray(schema.examples)[0], schema.default, asArray(schema.enum)[0]].find(
        (v) => v !== undefined && v !== null,
      );
      params.set(`${p.in}:${p.name}`, { name: p.name, in: p.in, required: p.required === true || p.in === "path", schema, ...(example !== undefined ? { example } : {}) });
    }

    const responses = new Map<string, Schema | null>();
    for (const [status, raw] of Object.entries(asObject(op.responses))) {
      const response = this.deref(raw);
      const json = Object.entries(asObject(response.content)).find(([type]) => /[/+]json\b/i.test(type));
      const schema = json ? asObject(json[1]).schema : response.schema;
      responses.set(/^\dxx$/i.test(status) ? status.toUpperCase() : status, schema === undefined ? null : toJsonSchema(schema));
    }

    const login = this.readLogin(op.security ?? this.doc.security);
    return { method: method.toUpperCase(), path: route, params: [...params.values()], responses, ...(login ? { login } : {}) };
  }

  private readLogin(security: unknown): ApiOperation["login"] {
    const choices = asArray(security).filter(isObject);
    // An empty choice means that the login is optional.
    if (choices.length === 0 || choices.some((choice) => Object.keys(choice).length === 0)) return undefined;
    const schemes = { ...asObject(this.doc.securityDefinitions), ...asObject(asObject(this.doc.components).securitySchemes) };
    for (const choice of choices) {
      const names = Object.keys(choice);
      if (names.length !== 1) continue;
      const scheme = this.deref(schemes[names[0]!]);
      const kind = String(scheme.scheme ?? "").toLowerCase();
      if (scheme.type === "basic" || (scheme.type === "http" && kind === "basic")) return { header: "Authorization", scheme: "Basic" };
      if (scheme.type === "http" && kind === "bearer") return { header: "Authorization", scheme: "Bearer" };
      if (scheme.type === "oauth2" || scheme.type === "openIdConnect") return { header: "Authorization", scheme: "Bearer" };
      if (scheme.type === "apiKey" && scheme.in === "header" && typeof scheme.name === "string") return { header: scheme.name, scheme: "" };
    }
    return {};
  }
}

/** Puts the same problem in many items of a list on one line. */
function describeIssues(issues: SchemaIssue[]): string[] {
  const seen = new Map<string, { text: string; count: number }>();
  for (const issue of issues) {
    if (issue.level !== "error") continue;
    const at = issue.path.map((part) => (typeof part === "number" ? `[${part}]` : `.${part}`)).join("").replace(/^\./, "");
    const key = `${at.replace(/\[\d+\]/g, "[]")}|${issue.message.replace(/, not .*$/, "")}`;
    const known = seen.get(key);
    if (known) known.count++;
    else seen.set(key, { text: at ? `${at}: ${issue.message}` : issue.message, count: 1 });
  }
  return [...seen.values()].map(({ text, count }) => (count > 1 ? `${text} (${count} times)` : text));
}
