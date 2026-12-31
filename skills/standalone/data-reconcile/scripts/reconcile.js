#!/usr/bin/env bun
// GENERATED STANDALONE SKILL BUNDLE (IMP-022) — DO NOT HAND-EDIT.
// Rebuild & verify with: bun run qa:bundle && bun run qa:bundle:check
// source-sha256: fd0ef1ba585c63cfe11f52df3f98abad2f33df1cc1662e720ba9ee30d466d9c2
// body-sha256: fd26af6c4ee862d7bcda83d833a3300502107c60e519c9bed3650e61c677fe41
// bun-version: 1.3.14
// @bun

// src/reconcile/command.ts
import fs4 from "fs";
import path5 from "path";

// src/reconcile/mapping.ts
import crypto2 from "crypto";
import path2 from "path";
// schemas/reconcile.schema.json
var reconcile_schema_default = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Data reconciliation mapping",
  description: "Which table of the source belongs to which table of the target, how they are compared, and which differences are approved. Written and approved before the comparison.",
  type: "object",
  additionalProperties: false,
  required: ["version", "source", "target", "groups"],
  properties: {
    version: { enum: ["1.0.0"] },
    source: { $ref: "#/$defs/Side" },
    target: { $ref: "#/$defs/Side" },
    max_parallel_reads: { type: "integer", minimum: 1, description: "How many reads the source can take at once, for the loader and the comparison together. It is a limit for the plan: nobody can enforce it on another loader." },
    groups: { type: "array", minItems: 1, items: { $ref: "#/$defs/Group" } },
    out_of_scope: {
      type: "array",
      description: "What is left out on purpose.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["object", "because"],
        properties: {
          object: { $ref: "#/$defs/Name", description: "A table or view of the source, or a column of a mapped table: ORDERS.NOTE." },
          because: { $ref: "#/$defs/Text" },
          approved_by: { $ref: "#/$defs/Text" }
        }
      }
    },
    manual_checks: {
      type: "array",
      description: "Objects without rows to compare, which a person checks by hand or with a parallel run. They count only with approved_by.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["object", "because"],
        properties: {
          object: { $ref: "#/$defs/Name", description: 'A procedure, a job, a report: SALES.CLOSE_MONTH, or "Monthly revenue" in double quotes.' },
          kind: {
            enum: ["procedure", "function", "package", "trigger", "job", "db_link", "sequence", "synonym", "right", "report", "dynamic_sql", "other"],
            description: "Needed when a mapped table has the same name. dynamic_sql: a person has answered what the code of this object reads and writes."
          },
          because: { $ref: "#/$defs/Text", description: "What was checked, and how." },
          approved_by: { $ref: "#/$defs/Text" }
        }
      }
    }
  },
  $defs: {
    Text: { type: "string", minLength: 1 },
    Name: {
      type: "string",
      minLength: 1,
      description: 'As in SQL: SALES.ORDERS, or "Orders" in double quotes when upper and lower case count. In mysql, the names of databases and tables are always taken as they are written.'
    },
    Side: {
      type: "object",
      additionalProperties: false,
      required: ["engine"],
      properties: {
        engine: { enum: ["sqlite", "oracle", "snowflake", "postgres", "mysql", "duckdb"] },
        path: { $ref: "#/$defs/Text", description: "Only for sqlite: the file, from the folder of the mapping." },
        database: { $ref: "#/$defs/Name", description: "Only for snowflake, postgres and duckdb: put in front of names that have only a schema and a table." },
        schemas: { type: "array", minItems: 1, items: { $ref: "#/$defs/Name" }, description: "Only for the source, and not for sqlite: the schemas whose objects all have to be accounted for." }
      }
    },
    Group: {
      type: "object",
      additionalProperties: false,
      required: ["name", "tables"],
      description: "Tables that belong together. They are read as of one moment and pass or fail as a whole.",
      properties: {
        name: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
        tables: { type: "array", minItems: 1, items: { $ref: "#/$defs/Table" } },
        relations: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["child", "parent"],
            description: "Every value of the child column exists in the parent column. Both are columns of the source, in tables of this group.",
            properties: { child: { $ref: "#/$defs/Name" }, parent: { $ref: "#/$defs/Name" } }
          }
        },
        figures: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "source_sql", "target_sql"],
            description: "A number people know, calculated on both sides. Each file has one query with a column PART (text) and a column RESULT (number).",
            properties: {
              name: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
              source_sql: { $ref: "#/$defs/Text" },
              target_sql: { $ref: "#/$defs/Text" },
              tolerance: { type: "number", minimum: 0 }
            }
          }
        }
      }
    },
    Slices: {
      type: "object",
      additionalProperties: false,
      required: ["by", "size"],
      properties: { by: { $ref: "#/$defs/Name" }, size: { enum: ["day", "month", "year"] } }
    },
    Table: {
      type: "object",
      additionalProperties: false,
      required: ["from", "to"],
      properties: {
        from: { $ref: "#/$defs/Name" },
        to: { $ref: "#/$defs/Name" },
        key: {
          type: "array",
          minItems: 1,
          description: "Columns of the source that identify a row. Without them, a report can say that rows differ, but not where.",
          items: {
            anyOf: [
              { $ref: "#/$defs/Name" },
              {
                type: "object",
                additionalProperties: false,
                required: ["column", "type"],
                properties: {
                  column: { $ref: "#/$defs/Name" },
                  type: { enum: ["text", "integer", "char", "date", "timestamp"], description: "How both databases write the value for the checksum. char ignores spaces at the end." }
                }
              }
            ]
          }
        },
        depth: { enum: ["structure", "totals", "rows"], description: "rows is the default. Less needs a reason in because." },
        because: { $ref: "#/$defs/Text" },
        columns: {
          type: "object",
          minProperties: 1,
          description: "Only columns with another name in the target: {ORDER_DT: ORDER_DATE}.",
          additionalProperties: { $ref: "#/$defs/Name" }
        },
        only_rows: {
          type: "object",
          additionalProperties: false,
          required: ["because"],
          anyOf: [{ required: ["source"] }, { required: ["target"] }],
          description: "SQL conditions for the rows that are compared, such as only the last five years.",
          properties: {
            source: { $ref: "#/$defs/Text" },
            target: { $ref: "#/$defs/Text" },
            because: { $ref: "#/$defs/Text" },
            approved_by: { $ref: "#/$defs/Text" }
          }
        },
        load: {
          type: "object",
          additionalProperties: false,
          required: ["mode"],
          description: "How the table is loaded again and again. The comparison never uses changed_by to choose rows.",
          properties: {
            mode: { enum: ["full", "delta"], description: "delta needs a key and changed_by." },
            changed_by: { $ref: "#/$defs/Name", description: "Only for delta: the column of the source that says when a row changed." },
            full_check: { type: "string", pattern: "^[1-9]\\d*[hdw]$", description: "Only for delta: how old the last comparison of all rows may be, such as 7d. A missed update shows neither in the counts nor in the keys." }
          }
        },
        final_check: {
          type: "object",
          additionalProperties: false,
          required: ["depth", "because"],
          description: "Only for the final switch, when the time is too short for all rows. Every other run keeps its depth.",
          properties: {
            depth: { enum: ["totals", "structure"] },
            because: { $ref: "#/$defs/Text" },
            approved_by: { $ref: "#/$defs/Text" }
          }
        },
        slices: { $ref: "#/$defs/Slices", description: "Counts and keys are compared for each slice, which shows where rows are missing." },
        totals: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["by"],
            properties: {
              by: { $ref: "#/$defs/Name" },
              size: { enum: ["day", "month", "year"], description: "Only when by is a date." },
              sum: { type: "array", minItems: 1, items: { $ref: "#/$defs/Name" } },
              tolerance: { type: "number", minimum: 0 }
            }
          }
        },
        expected: {
          type: "array",
          description: "Differences that are meant to be there.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "column", "because"],
            oneOf: [{ required: ["pairs"] }, { required: ["change"] }],
            properties: {
              id: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
              column: { $ref: "#/$defs/Name" },
              pairs: {
                type: "array",
                minItems: 1,
                description: "Each value of the source becomes this value in the target. A row where that did not happen is a difference.",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["from", "to"],
                  properties: {
                    from: { type: ["string", "number", "boolean", "null"] },
                    to: { type: ["string", "number", "boolean", "null"] }
                  }
                }
              },
              change: { $ref: "#/$defs/Text", description: "The kind of change as the report names it in brackets, such as moved+1h or rounded-2." },
              at_most: {
                anyOf: [{ type: "integer", minimum: 0 }, { type: "string", pattern: "^\\d+(?:\\.\\d+)?%$" }],
                description: "Rows, or percent of the rows: 60%. More than this opens the question again."
              },
              because: { $ref: "#/$defs/Text" },
              approved_by: { $ref: "#/$defs/Text" }
            }
          }
        }
      }
    }
  }
};

// src/data-product/contract.ts
var asObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
var asText = (v) => v === undefined || v === null || typeof v === "object" ? undefined : String(v);
var entriesOf = (v) => Array.isArray(v) ? v.flatMap((raw, index) => typeof raw === "object" && raw !== null && !Array.isArray(raw) ? [{ raw, index }] : []) : [];
function readColumns(list, path, parent) {
  return entriesOf(list).flatMap(({ raw, index }) => {
    const name = asText(raw.name) ?? `#${index + 1}`;
    const column = { name: parent ? `${parent.name}.${name}` : name, physicalName: asText(raw.physicalName) ?? name, raw, path: [...path, index], parent };
    return [column, ...readInner(column)];
  });
}
function readInner(parent) {
  const map = asObject(parent.raw.map);
  const parts = [
    { inner: parent.raw.items, at: ["items"], suffix: "[]" },
    { inner: map.key, at: ["map", "key"], suffix: "{key}" },
    { inner: map.value, at: ["map", "value"], suffix: "{value}" }
  ].flatMap(({ inner, at, suffix }) => {
    const raw = asObject(inner);
    if (Object.keys(raw).length === 0)
      return [];
    const column = { name: `${parent.name}${suffix}`, physicalName: suffix, raw, path: [...parent.path, ...at], parent };
    return [column, ...readInner(column)];
  });
  return [...readColumns(parent.raw.properties, [...parent.path, "properties"], parent), ...parts];
}
function readTables(doc) {
  return entriesOf(doc.schema).map(({ raw, index }) => {
    const name = asText(raw.name) ?? `#${index + 1}`;
    const path = ["schema", index];
    return { name, physicalName: asText(raw.physicalName) ?? name, raw, path, columns: readColumns(raw.properties, [...path, "properties"]) };
  });
}
// src/data-product/json-schema.ts
var ANNOTATIONS = new Set(["$schema", "$id", "$comment", "$defs", "definitions", "title", "description", "examples", "default", "deprecated", "readOnly"]);
var KEYWORDS = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "properties",
  "patternProperties",
  "additionalProperties",
  "unevaluatedProperties",
  "required",
  "minProperties",
  "items",
  "contains",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum"
]);
var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var has = (o, key) => Object.prototype.hasOwnProperty.call(o, key);
function typeOf(value) {
  if (value === null || value === undefined)
    return "null";
  if (Array.isArray(value))
    return "array";
  if (typeof value === "number")
    return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}
var isType = (value, type) => typeOf(value) === type || type === "number" && typeOf(value) === "integer";
function sameValue(a, b) {
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (isObject(a)) {
    if (!isObject(b))
      return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => has(b, k) && sameValue(a[k], b[k]));
  }
  return Object.is(a, b);
}
function isDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match)
    return false;
  const [year, month, day] = match.slice(1).map(Number);
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}
var FORMATS = {
  date: isDate,
  "date-time": (t) => {
    const match = /^(\S{10})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):?(\d{2}))$/.exec(t);
    return !!match && isDate(match[1]) && Number(match[2]) < 24 && Number(match[3]) < 60 && Number(match[4]) <= 60;
  },
  email: (t) => /^[^\s@]+@[^\s@]+$/.test(t),
  uri: (t) => /^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|\\^`]*$/.test(t),
  "uri-reference": (t) => /^[^\s<>"{}|\\^`]*$/.test(t)
};
var show = (value) => {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};
var article = (type) => /^[aeio]/.test(type) ? `an ${type}` : `a ${type}`;
var errorsOf = (r) => r.issues.filter((i) => i.level === "error");

class SchemaValidator {
  root;
  subject;
  refs = new Map;
  constructor(root, subject = "the standard") {
    this.root = root;
    this.subject = subject;
    this.audit(root, "#", new Set);
  }
  audit(schema, at, seen) {
    if (typeof schema === "boolean" || seen.has(schema))
      return;
    seen.add(schema);
    if (!isObject(schema))
      throw new Error(`Not a schema: ${at}`);
    for (const [keyword, value] of Object.entries(schema)) {
      if (ANNOTATIONS.has(keyword))
        continue;
      if (!KEYWORDS.has(keyword))
        throw new Error(`JSON Schema keyword '${keyword}' at ${at} is not supported.`);
      const next = `${at}/${keyword}`;
      if (keyword === "$ref")
        this.audit(this.resolve(value), String(value), seen);
      else if (keyword === "format" && !FORMATS[value])
        throw new Error(`JSON Schema format '${value}' at ${at} is not supported.`);
      else if (keyword === "pattern")
        new RegExp(value, "u");
      else if (["properties", "patternProperties"].includes(keyword)) {
        for (const [name, child] of Object.entries(value))
          this.audit(child, `${next}/${name}`, seen);
      } else if (["allOf", "anyOf", "oneOf"].includes(keyword)) {
        for (const [i, child] of value.entries())
          this.audit(child, `${next}/${i}`, seen);
      } else if (["not", "if", "then", "else", "items", "contains", "additionalProperties", "unevaluatedProperties"].includes(keyword)) {
        this.audit(value, next, seen);
      }
    }
  }
  resolve(ref) {
    let target = this.refs.get(ref);
    if (target === undefined) {
      if (!ref.startsWith("#"))
        throw new Error(`Only references inside the schema are supported, not '${ref}'.`);
      let node = this.root;
      for (const part of ref.slice(1).split("/").filter(Boolean)) {
        const key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
        node = isObject(node) || Array.isArray(node) ? node[key] : undefined;
      }
      if (node === undefined)
        throw new Error(`The schema has a reference to '${ref}', which does not exist.`);
      target = node;
      this.refs.set(ref, target);
    }
    return target;
  }
  validate(value) {
    const seen = new Set;
    return this.run(this.root, value, []).issues.filter((issue) => {
      const key = JSON.stringify([issue.path, issue.message]);
      return seen.has(key) ? false : seen.add(key);
    });
  }
  run(schema, value, path) {
    const result = { issues: [], evaluated: new Set, attempted: new Set };
    if (schema === true)
      return result;
    if (schema === false) {
      result.issues.push({ path, level: "error", message: "is not allowed here" });
      return result;
    }
    const s = schema;
    const fail = (message, extra = {}) => result.issues.push({ path, level: "error", message, ...extra });
    const include = (other) => {
      result.issues.push(...other.issues);
      for (const name of other.attempted)
        result.attempted.add(name);
      if (errorsOf(other).length === 0)
        for (const name of other.evaluated)
          result.evaluated.add(name);
    };
    if (typeof s.$ref === "string")
      include(this.run(this.resolve(s.$ref), value, path));
    if (s.type !== undefined) {
      const types = [s.type].flat();
      if (!types.some((t) => isType(value, t))) {
        const expected = types.map(article).join(" or ");
        fail(`must be ${expected}, not ${value === null || value === undefined ? "empty" : show(value)}`, { expected: types.join("|") });
        return result;
      }
    }
    if (Array.isArray(s.enum) && !s.enum.some((e) => sameValue(e, value)))
      fail(`${show(value)} is not one of: ${s.enum.join(", ")}`);
    if ("const" in s && !sameValue(s.const, value))
      fail(`must be ${show(s.const)}`);
    if (typeof value === "string")
      this.checkString(s, value, path, result);
    if (typeof value === "number") {
      if (typeof s.minimum === "number" && value < s.minimum)
        fail(`${value} is less than ${s.minimum}`);
      if (typeof s.maximum === "number" && value > s.maximum)
        fail(`${value} is more than ${s.maximum}`);
      if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum)
        fail(`${value} must be more than ${s.exclusiveMinimum}`);
      if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum)
        fail(`${value} must be less than ${s.exclusiveMaximum}`);
    }
    if (Array.isArray(value))
      this.checkArray(s, value, path, result);
    const own = new Set;
    if (isObject(value))
      this.checkObject(s, value, path, result, own);
    for (const child of s.allOf ?? [])
      include(this.run(child, value, path));
    this.checkAlternatives(s, value, path, result, include);
    if (s.not !== undefined && errorsOf(this.run(s.not, value, path)).length === 0) {
      fail(isObject(value) ? "has a combination of fields that is not allowed" : `${show(value)} is not allowed`);
    }
    if (s.if !== undefined) {
      const condition = this.run(s.if, value, path);
      const holds = errorsOf(condition).length === 0;
      if (holds)
        for (const name of condition.evaluated)
          result.evaluated.add(name);
      const branch = holds ? s.then : s.else;
      if (branch !== undefined)
        include(this.run(branch, value, path));
    }
    if (s.unevaluatedProperties !== undefined && isObject(value)) {
      const hasErrors = errorsOf(result).length > 0;
      for (const name of Object.keys(value)) {
        if (result.evaluated.has(name))
          continue;
        if (hasErrors && result.attempted.has(name))
          continue;
        const outcome = this.run(s.unevaluatedProperties, value[name], [...path, name]);
        if (s.unevaluatedProperties === false)
          this.unknownField(name, path, result, [...result.attempted]);
        else
          result.issues.push(...outcome.issues);
        result.evaluated.add(name);
      }
    }
    return result;
  }
  unknownField(name, path, result, known) {
    const near = known.find((k) => isTypo(k, name));
    result.issues.push({
      path: [...path, name],
      level: "error",
      message: `'${name}' is not a field of ${this.subject} here${near ? `. Did you mean '${near}'?` : ""}`
    });
  }
  checkString(s, value, path, result) {
    const fail = (message) => result.issues.push({ path, level: "error", message });
    const length = [...value].length;
    if (typeof s.minLength === "number" && length < s.minLength)
      fail(`is shorter than ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && length > s.maxLength)
      fail(`has ${length} characters, more than the ${s.maxLength} allowed`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value))
      fail(`${show(value)} does not match the pattern ${s.pattern}`);
    if (typeof s.format === "string" && !value.includes("${") && !FORMATS[s.format](value)) {
      result.issues.push({ path, level: "warning", message: `${show(value)} is not a valid ${s.format}. Some tools reject it.` });
    }
  }
  checkArray(s, value, path, result) {
    const fail = (message) => result.issues.push({ path, level: "error", message });
    if (typeof s.minItems === "number" && value.length < s.minItems)
      fail(`needs at least ${s.minItems} item(s), and has ${value.length}`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems)
      fail(`may have at most ${s.maxItems} item(s), and has ${value.length}`);
    if (s.uniqueItems === true) {
      const repeated = value.findIndex((item, i) => value.slice(0, i).some((other) => sameValue(other, item)));
      if (repeated >= 0)
        result.issues.push({ path: [...path, repeated], level: "error", message: `${show(value[repeated])} is in the list twice` });
    }
    if (s.contains !== undefined && !value.some((item, i) => errorsOf(this.run(s.contains, item, [...path, i])).length === 0)) {
      fail(`has no item that fits ${show(s.contains)}`);
    }
    if (s.items !== undefined)
      for (const [i, item] of value.entries())
        result.issues.push(...this.run(s.items, item, [...path, i]).issues);
  }
  checkObject(s, value, path, result, own) {
    const missing = (s.required ?? []).filter((name) => !has(value, name));
    for (const name of missing)
      result.issues.push({ path, level: "error", message: `'${name}' is missing` });
    if (typeof s.minProperties === "number" && Object.keys(value).length < s.minProperties) {
      result.issues.push({ path, level: "error", message: `needs at least ${s.minProperties} field(s)` });
    }
    const properties = s.properties ?? {};
    const patterns = Object.entries(s.patternProperties ?? {});
    for (const name of Object.keys(properties))
      result.attempted.add(name);
    for (const [name, child] of Object.entries(value)) {
      const schemas = [
        ...has(properties, name) ? [properties[name]] : [],
        ...patterns.filter(([pattern]) => new RegExp(pattern, "u").test(name)).map(([, schema]) => schema)
      ];
      if (schemas.length > 0) {
        own.add(name);
        for (const schema of schemas)
          result.issues.push(...this.run(schema, child, [...path, name]).issues);
      } else if (s.additionalProperties === false) {
        own.add(name);
        this.unknownField(name, path, result, Object.keys(properties));
      } else if (s.additionalProperties !== undefined) {
        own.add(name);
        result.issues.push(...this.run(s.additionalProperties, child, [...path, name]).issues);
      }
    }
    for (const name of own) {
      result.evaluated.add(name);
      result.attempted.add(name);
    }
  }
  checkAlternatives(s, value, path, result, include) {
    for (const keyword of ["anyOf", "oneOf"]) {
      const branches = s[keyword];
      if (!branches)
        continue;
      const outcomes = branches.map((branch) => this.run(branch, value, path));
      const passing = outcomes.filter((o) => errorsOf(o).length === 0);
      if (passing.length === 0) {
        include({ ...this.closest(outcomes, path), evaluated: new Set });
      } else if (keyword === "oneOf" && passing.length > 1) {
        result.issues.push({ path, level: "error", message: "fits more than one of the allowed shapes, and must fit exactly one" });
      } else
        for (const outcome of passing)
          include(outcome);
      for (const outcome of outcomes)
        for (const name of outcome.attempted)
          result.attempted.add(name);
    }
  }
  closest(outcomes, path) {
    const attempted = new Set(outcomes.flatMap((o) => [...o.attempted]));
    const missing = outcomes.map((o) => o.issues.length === 1 ? /^'(.+)' is missing$/.exec(o.issues[0].message)?.[1] : undefined);
    if (missing.every((name) => name !== undefined)) {
      return { issues: [{ path, level: "error", message: `needs one of: ${[...new Set(missing)].join(", ")}` }], evaluated: new Set, attempted };
    }
    const types = outcomes.flatMap((o) => o.issues.length === 1 && o.issues[0].expected && o.issues[0].path.length === path.length ? [o.issues[0]] : []);
    if (types.length === outcomes.length) {
      const expected = [...new Set(types.flatMap((t) => t.expected.split("|")))];
      const got = /, not (.*)$/.exec(types[0].message)?.[1];
      return {
        issues: [{ path, level: "error", expected: expected.join("|"), message: `must be ${expected.map(article).join(" or ")}, not ${got}` }],
        evaluated: new Set,
        attempted
      };
    }
    const ranked = outcomes.filter((o) => !types.includes(errorsOf(o)[0])).sort((a, b) => errorsOf(a).length - errorsOf(b).length);
    return { ...ranked[0] ?? outcomes[0], attempted };
  }
}
function isTypo(a, b) {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  if (x === y)
    return true;
  if (Math.abs(x.length - y.length) > 1 || Math.min(x.length, y.length) < 4)
    return false;
  let i = 0;
  while (i < x.length && x[i] === y[i])
    i++;
  let j = 0;
  while (j < Math.min(x.length, y.length) - i && x[x.length - 1 - j] === y[y.length - 1 - j])
    j++;
  if (Math.max(x.length, y.length) - i - j <= 1)
    return true;
  return x.length === y.length && x.length - i - j === 2 && x[i] === y[i + 1] && x[i + 1] === y[i];
}

// src/data-product/standards.ts
var validators = new Map;

// src/data-product/yaml.ts
class YamlError extends Error {
  position;
  constructor(message, position) {
    super(message);
    this.position = position;
  }
}
var MAX_DEPTH = 100;
var MAX_NODES = 200000;
var INT = /^[-+]?[0-9]+$/;
var FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
function readPlain(text) {
  if (/^(?:~|null|Null|NULL|)$/.test(text))
    return null;
  if (/^(?:true|True|TRUE)$/.test(text))
    return true;
  if (/^(?:false|False|FALSE)$/.test(text))
    return false;
  if (INT.test(text) || FLOAT.test(text))
    return Number(text);
  if (/^0o[0-7]+$/.test(text) || /^0x[0-9a-fA-F]+$/.test(text))
    return Number(text);
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(text))
    return text.startsWith("-") ? -Infinity : Infinity;
  if (/^\.(?:nan|NaN|NAN)$/.test(text))
    return NaN;
  return text;
}
function yaml11Reading(text) {
  if (/^(?:yes|Yes|YES|on|On|ON)$/.test(text))
    return "true";
  if (/^(?:no|No|NO|off|Off|OFF)$/.test(text))
    return "false";
  if (/^[-+]?0[0-9]+$/.test(text))
    return /[89]/.test(text) ? `the text "${text}"` : `the octal number ${Number.parseInt(text, 8)}`;
  if (/^[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+$/.test(text)) {
    return `the number ${text.replaceAll("_", "").split(":").reduce((sum, part) => sum * 60 + Number(part), 0)}`;
  }
  if (/^[-+]?[1-9][0-9]*_[0-9_]*$/.test(text))
    return `the number ${text.replaceAll("_", "")}`;
  return;
}
var ESCAPES = {
  "0": "\x00",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: `
`,
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1B",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\x85",
  _: "\xA0",
  L: "\u2028",
  P: "\u2029"
};
function foldLines(lines) {
  let out = lines[0];
  let breaks = 0;
  for (const line of lines.slice(1)) {
    if (line === "") {
      breaks++;
      continue;
    }
    out += breaks > 0 ? `
`.repeat(breaks) + line : ` ${line}`;
    breaks = 0;
  }
  return out;
}

class Reader {
  text;
  pos = 0;
  lineStarts = [0];
  anchors = new Map;
  depth = 0;
  constructor(text) {
    this.text = text;
    for (let i = 0;i < text.length; i++)
      if (text[i] === `
`)
        this.lineStarts.push(i + 1);
  }
  position(at) {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const mid = low + high + 1 >> 1;
      if (this.lineStarts[mid] <= at)
        low = mid;
      else
        high = mid - 1;
    }
    return { line: low + 1, column: at - this.lineStarts[low] + 1 };
  }
  fail(message, at = this.pos) {
    throw new YamlError(message, this.position(at));
  }
  peek() {
    return this.text[this.pos] ?? "";
  }
  column(at = this.pos) {
    return this.position(at).column - 1;
  }
  atBreak(at = this.pos) {
    return at >= this.text.length || this.text[at] === `
`;
  }
  atComment(at = this.pos) {
    return this.text[at] === "#" && (at === 0 || /[\s]/.test(this.text[at - 1]));
  }
  isSpace(at) {
    const c = this.text[at];
    return c === undefined || c === " " || c === "\t" || c === `
`;
  }
  atMarker(marker, at = this.pos) {
    return this.column(at) === 0 && this.text.startsWith(marker, at) && this.isSpace(at + 3);
  }
  skipSpaces() {
    while (this.peek() === " " || this.peek() === "\t")
      this.pos++;
  }
  skipToBreak() {
    while (!this.atBreak())
      this.pos++;
  }
  skipBlank(flow = false) {
    for (;; ) {
      const from = this.pos;
      this.skipSpaces();
      if (this.atComment())
        this.skipToBreak();
      if (this.pos >= this.text.length)
        return;
      if (this.peek() !== `
`) {
        const indent = this.text.slice(this.lineStarts[this.position(from).line - 1], this.pos);
        if (!flow && indent.trim() === "" && indent.includes("\t"))
          this.fail("A tab is used for indentation. Use spaces.");
        return;
      }
      this.pos++;
    }
  }
  endLine() {
    this.skipSpaces();
    if (this.atComment())
      this.skipToBreak();
    if (!this.atBreak()) {
      this.fail(this.peek() === ":" ? "A second ': ' on one line. Put the value in quotes." : `Unexpected text '${this.rest()}' after the value.`);
    }
  }
  rest() {
    const end = this.text.indexOf(`
`, this.pos);
    return this.text.slice(this.pos, Math.min(end < 0 ? this.text.length : end, this.pos + 30));
  }
  read() {
    this.skipBlank();
    if (this.peek() === "%")
      this.fail("YAML directives (%) are not supported.");
    if (this.atMarker("---")) {
      this.pos += 3;
      this.skipSpaces();
      if (!this.atBreak() && !this.atComment() && this.isKeyHere())
        this.fail("A key cannot stand on the line of '---'.");
    }
    this.skipBlank();
    if (this.pos >= this.text.length || this.atMarker("...") || this.atMarker("---")) {
      if (this.atMarker("---"))
        this.fail("More than one document in the file. Use one file for each contract or product.");
      return { kind: "scalar", at: 0, value: null, plain: "" };
    }
    const node = this.readBlock(-1);
    this.skipBlank();
    if (this.atMarker("...")) {
      this.pos += 3;
      this.skipBlank();
    }
    if (this.atMarker("---"))
      this.fail("More than one document in the file. Use one file for each contract or product.");
    if (this.pos < this.text.length)
      this.fail(`Unexpected '${this.rest()}'. Check the indentation.`);
    return node;
  }
  readProperties() {
    let anchor;
    let asString = false;
    for (;; ) {
      const match = /^(?:&([^\s,[\]{}]+)|(![^\s,[\]{}]*))(?=[\s,\]}]|$)/.exec(this.text.slice(this.pos, this.pos + 200));
      if (!match)
        return { anchor, asString };
      if (match[1])
        anchor = match[1];
      else if (match[2] === "!!str" || match[2] === "!")
        asString = true;
      else if (!/^!!(?:map|seq|int|float|bool|null)$/.test(match[2]))
        this.fail(`The tag '${match[2]}' is not supported.`);
      this.pos += match[0].length;
      this.skipSpaces();
    }
  }
  finish(node, props) {
    if ((props.anchor || props.asString) && [...this.anchors.values()].includes(node))
      this.fail("An alias cannot have an anchor or tag of its own.");
    if (props.asString && node.kind === "scalar" && node.plain !== undefined) {
      node.value = node.plain;
      node.plain = undefined;
    }
    if (props.anchor)
      this.anchors.set(props.anchor, node);
    return node;
  }
  readAlias() {
    const at = this.pos;
    const name = /^\*([^\s,[\]{}]+)/.exec(this.text.slice(at, at + 200))?.[1];
    const target = name && this.anchors.get(name);
    if (!target)
      this.fail(`Unknown alias '${this.rest()}'.`);
    this.pos += name.length + 1;
    return target;
  }
  readBlock(parentIndent, minIndent = parentIndent + 1) {
    if (++this.depth > MAX_DEPTH)
      this.fail(`More than ${MAX_DEPTH} levels of nesting.`);
    const start = this.pos;
    const props = this.readProperties();
    const hasProps = this.pos > start;
    if (hasProps && (this.atBreak() || this.atComment())) {
      this.skipBlank();
      const indent2 = this.column();
      const isList = this.peek() === "-" && this.isSpace(this.pos + 1);
      if (this.pos >= this.text.length || indent2 < (isList ? minIndent : parentIndent + 1)) {
        this.depth--;
        return this.finish({ kind: "scalar", at: start, value: null, plain: "" }, props);
      }
    }
    const indent = this.column();
    let node;
    if (this.peek() === "-" && this.isSpace(this.pos + 1)) {
      if (hasProps && this.position(start).line === this.position(this.pos).line)
        this.fail("A list cannot start on the line of an anchor or tag.");
      node = this.readBlockSeq(indent);
    } else if (this.peek() === "?" && this.isSpace(this.pos + 1)) {
      this.fail("Keys written with '? ' are not supported.");
    } else if (this.isKeyHere()) {
      if (hasProps && this.position(start).line === this.position(this.pos).line) {
        this.fail("An anchor or tag before a key is not supported. Put it after the colon.");
      }
      node = this.readBlockMap(indent);
    } else {
      node = this.readInline(parentIndent);
      this.endLine();
    }
    this.depth--;
    return this.finish(node, props);
  }
  isKeyHere() {
    const from = this.pos;
    const end = this.text.indexOf(`
`, from) < 0 ? this.text.length : this.text.indexOf(`
`, from);
    if (this.peek() === '"' || this.peek() === "'") {
      const quote = this.peek();
      let i = from + 1;
      for (;i < end; i++) {
        if (quote === '"' && this.text[i] === "\\")
          i++;
        else if (this.text[i] === quote) {
          if (quote === "'" && this.text[i + 1] === "'")
            i++;
          else
            break;
        }
      }
      return /^["'][ \t]*:(?:\s|$)/.test(this.text.slice(i, end + 1));
    }
    if (/[[\]{},#&*!|>%@`]/.test(this.peek()))
      return false;
    for (let i = from;i < end; i++) {
      if (this.text[i] === ":" && this.isSpace(i + 1))
        return true;
      if (this.atComment(i))
        return false;
    }
    return false;
  }
  readKey(flow) {
    const at = this.pos;
    if (this.peek() === '"' || this.peek() === "'")
      return { key: this.readQuoted(-1).value, at };
    if (/[&*!]/.test(this.peek()))
      this.fail("An anchor, alias or tag as a key is not supported.");
    if (/[[{]/.test(this.peek()))
      this.fail("A list or map as a key is not supported.");
    while (!this.atBreak()) {
      if (this.peek() === ":" && (this.isSpace(this.pos + 1) || flow && /[,[\]{}]/.test(this.text[this.pos + 1] ?? "")))
        break;
      if (flow && /[,[\]{}]/.test(this.peek()))
        break;
      if (this.atComment())
        break;
      this.pos++;
    }
    const key = this.text.slice(at, this.pos).trimEnd();
    if (!key)
      this.fail("A key is missing before the ':'.", at);
    return { key, at };
  }
  addEntry(map, key, at, node) {
    if (key === "<<") {
      const sources = node.kind === "seq" ? node.items : [node];
      for (const source of sources) {
        if (source.kind !== "map")
          this.fail("'<<' needs a map, or a list of maps.", at);
        for (const entry of source.entries)
          if (!map.entries.some((e) => e.key === entry.key))
            map.entries.push({ ...entry, merged: true });
      }
      return;
    }
    const existing = map.entries.findIndex((e) => e.key === key);
    if (existing >= 0) {
      const before = map.entries[existing];
      if (!before.merged) {
        this.fail(`The key '${key}' is already set in line ${this.position(before.at).line}. Tools disagree on which one counts.`, at);
      }
      map.entries.splice(existing, 1);
    }
    map.entries.push({ key, at, node });
  }
  readBlockMap(indent) {
    const map = { kind: "map", at: this.pos, entries: [] };
    for (;; ) {
      if (!this.isKeyHere())
        this.fail(`Expected 'key: value', found '${this.rest()}'.`);
      const { key, at } = this.readKey(false);
      this.skipSpaces();
      this.pos++;
      this.addEntry(map, key, at, this.readValueOf(indent));
      this.skipBlank();
      if (this.atEnd() || this.column() < indent)
        return map;
      if (this.column() > indent)
        this.fail(`'${this.rest()}' is indented more than the keys before it.`);
    }
  }
  atEnd() {
    return this.pos >= this.text.length || this.atMarker("---") || this.atMarker("...");
  }
  readValueOf(indent) {
    const colon = this.pos;
    this.skipSpaces();
    const start = this.pos;
    const props = this.readProperties();
    if (!this.atBreak() && !this.atComment()) {
      if (this.peek() === "-" && this.isSpace(this.pos + 1))
        this.fail("A list must start on the line below its key.");
      if (this.isKeyHere())
        this.fail("A second ': ' on one line. Put the value in quotes.");
      const node = this.readInline(indent);
      this.endLine();
      return this.finish(node, props);
    }
    this.skipBlank();
    const column = this.column();
    const isList = this.peek() === "-" && this.isSpace(this.pos + 1);
    if (this.atEnd() || column < indent || column === indent && !isList) {
      return this.finish({ kind: "scalar", at: Math.min(start, colon), value: null, plain: "" }, props);
    }
    return this.finish(this.readBlock(indent, isList ? indent : indent + 1), props);
  }
  readBlockSeq(indent) {
    const seq = { kind: "seq", at: this.pos, items: [] };
    for (;; ) {
      const dash = this.pos;
      this.pos++;
      this.skipSpaces();
      if (this.atBreak() || this.atComment()) {
        this.skipBlank();
        if (this.atEnd() || this.column() <= indent)
          seq.items.push({ kind: "scalar", at: dash, value: null, plain: "" });
        else
          seq.items.push(this.readBlock(indent));
      } else {
        if (this.text.slice(dash, this.pos).includes("\t") && (this.isKeyHere() || this.peek() === "-")) {
          this.fail("A tab is used for indentation. Use spaces.");
        }
        seq.items.push(this.readBlock(indent));
      }
      this.skipBlank();
      if (this.atEnd() || this.column() < indent)
        return seq;
      if (this.column() > indent)
        this.fail(`'${this.rest()}' is indented more than the list before it.`);
      if (!(this.peek() === "-" && this.isSpace(this.pos + 1)))
        return seq;
    }
  }
  readInline(parentIndent) {
    const c = this.peek();
    if (c === "[" || c === "{")
      return this.readFlow(parentIndent);
    if (c === '"' || c === "'")
      return this.readQuoted(parentIndent);
    if (c === "|" || c === ">")
      return this.readBlockScalar(parentIndent);
    if (c === "*")
      return this.readAlias();
    return this.readPlainScalar(parentIndent, false);
  }
  readPlainScalar(parentIndent, flow) {
    const at = this.pos;
    if (/[,[\]{}#&*!|>'"%@`]/.test(this.peek()) || /[-?:]/.test(this.peek()) && (this.isSpace(at + 1) || flow && /[,[\]{}]/.test(this.text[at + 1] ?? ""))) {
      this.fail(`A value cannot start with '${this.peek()}'. Put it in quotes.`);
    }
    const lines = [];
    for (;; ) {
      const from = this.pos;
      while (!this.atBreak() && !this.atComment()) {
        const next2 = this.text[this.pos + 1] ?? "";
        if (this.peek() === ":" && (this.isSpace(this.pos + 1) || flow && /[,[\]{}]/.test(next2)))
          break;
        if (flow && /[,[\]{}]/.test(this.peek()))
          break;
        this.pos++;
      }
      lines.push(this.text.slice(from, this.pos).trimEnd());
      if (!this.atBreak()) {
        if (!flow && this.peek() === ":") {
          if (lines.length > 1)
            this.fail("This line counts as part of the value above it, because it is indented more. Check the indentation.", from);
          this.fail("': ' inside a value. Put the value in quotes.");
        }
        break;
      }
      const end = this.pos;
      let blanks = 0;
      let next = this.pos;
      while (next < this.text.length) {
        next++;
        const lineStart = next;
        while (this.text[next] === " " || this.text[next] === "\t")
          next++;
        if (this.text[next] !== `
`) {
          if (next - lineStart <= parentIndent)
            next = this.text.length;
          break;
        }
        blanks++;
      }
      const stop = next >= this.text.length || this.text[next] === "#" || this.atMarker("---", next) || this.atMarker("...", next) || flow && /[,[\]{}]/.test(this.text[next]);
      if (stop) {
        this.pos = end;
        break;
      }
      for (let i = 0;i < blanks; i++)
        lines.push("");
      this.pos = next;
    }
    const plain = foldLines(lines);
    return { kind: "scalar", at, value: readPlain(plain), plain };
  }
  readQuoted(parentIndent) {
    const at = this.pos;
    const quote = this.peek();
    this.pos++;
    const lines = [];
    let line = "";
    let keep = 0;
    const close = () => {
      const trimmed = line.slice(keep).replace(/[ \t]+$/, "");
      return line.slice(0, keep) + trimmed;
    };
    for (;; ) {
      if (this.pos >= this.text.length)
        this.fail("The quote is never closed.", at);
      const c = this.peek();
      if (c === quote) {
        if (quote === "'" && this.text[this.pos + 1] === "'") {
          line += "'";
          this.pos += 2;
          continue;
        }
        this.pos++;
        lines.push(line);
        break;
      }
      if (c === `
`) {
        lines.push(close());
        line = "";
        keep = 0;
        this.nextQuotedLine(parentIndent, at);
        continue;
      }
      if (quote === '"' && c === "\\") {
        const next = this.text[this.pos + 1] ?? "";
        if (next === `
`) {
          this.pos++;
          this.nextQuotedLine(parentIndent, at);
          keep = line.length;
          continue;
        }
        const size = { x: 2, u: 4, U: 8 }[next];
        if (size) {
          const hex = this.text.slice(this.pos + 2, this.pos + 2 + size);
          const code = Number.parseInt(hex, 16);
          if (!new RegExp(`^[0-9a-fA-F]{${size}}$`).test(hex) || code > 1114111)
            this.fail(`Invalid escape '\\${next}${hex}'.`);
          line += String.fromCodePoint(code);
          this.pos += 2 + size;
        } else {
          if (!(next in ESCAPES))
            this.fail(`Invalid escape '\\${next}'. Use single quotes, or write '\\\\'.`);
          line += ESCAPES[next];
          this.pos += 2;
        }
        keep = line.length;
        continue;
      }
      line += c;
      this.pos++;
    }
    return { kind: "scalar", at, value: foldQuoted(lines) };
  }
  nextQuotedLine(parentIndent, start) {
    this.pos++;
    if (this.atMarker("---") || this.atMarker("..."))
      this.fail("The quote is never closed.", start);
    const from = this.pos;
    this.skipSpaces();
    if (!this.atBreak() && this.pos - from < parentIndent)
      this.fail("The quoted text is indented less than its key, or a quote is missing.");
  }
  readBlockScalar(parentIndent) {
    const at = this.pos;
    const header = /^([|>])(?:([1-9])([+-]?)|([+-])([1-9]?))?(?=[ \t\n]|$)/.exec(this.text.slice(at, at + 4)) ?? this.fail(`Invalid text block '${this.rest()}'.`);
    const folded = header[1] === ">";
    const chomp = header[3] || header[4] || "";
    const given = header[2] || header[5];
    this.pos += header[0].length;
    this.endLine();
    const base = Math.max(parentIndent, -1);
    let indent = given ? Math.max(base, 0) + Number(given) : -1;
    const lines = [];
    let blankIndent = 0;
    while (this.pos < this.text.length) {
      const lineStart = this.pos + 1;
      if (lineStart > this.text.length)
        break;
      let i = lineStart;
      while (this.text[i] === " ")
        i++;
      const end = this.text.indexOf(`
`, lineStart) < 0 ? this.text.length : this.text.indexOf(`
`, lineStart);
      const isBlank = i >= end;
      if (indent < 0 && !isBlank) {
        if (i - lineStart <= base)
          break;
        if (this.text[i] === "\t" && i - lineStart <= base)
          this.fail("A tab is used for indentation. Use spaces.", i);
        indent = i - lineStart;
        if (blankIndent > indent)
          this.fail("The first lines of the text block are indented more than its text.", i);
      }
      if (indent < 0 && isBlank)
        blankIndent = Math.max(blankIndent, i - lineStart);
      if (!isBlank && i - lineStart < indent)
        break;
      if (!isBlank && this.column(lineStart) === 0 && (this.atMarker("---", lineStart) || this.atMarker("...", lineStart)))
        break;
      if (lineStart >= this.text.length) {
        this.pos = this.text.length;
        break;
      }
      lines.push(isBlank && i - lineStart <= indent ? "" : indent < 0 ? "" : this.text.slice(lineStart + indent, end));
      this.pos = end;
    }
    let trailing = 0;
    while (lines.length > 0 && lines.at(-1) === "") {
      lines.pop();
      trailing++;
    }
    let value = folded ? foldBlock(lines) : lines.join(`
`);
    if (lines.length === 0)
      value = chomp === "+" ? `
`.repeat(trailing) : "";
    else if (chomp === "+")
      value += `
`.repeat(trailing + 1);
    else if (chomp === "")
      value += `
`;
    return { kind: "scalar", at, value };
  }
  readFlow(parentIndent) {
    if (++this.depth > MAX_DEPTH)
      this.fail(`More than ${MAX_DEPTH} levels of nesting.`);
    const at = this.pos;
    const isMap = this.text[at] === "{";
    const close = isMap ? "}" : "]";
    this.pos++;
    const map = { kind: "map", at, entries: [] };
    const seq = { kind: "seq", at, items: [] };
    const next = () => {
      this.skipBlank(true);
      if (this.pos >= this.text.length || this.atMarker("---") || this.atMarker("..."))
        this.fail(`'${isMap ? "{" : "["}' is never closed.`, at);
      const lineStart = this.lineStarts[this.position(this.pos).line - 1];
      if (lineStart > at && this.text.slice(lineStart, this.pos).trim() === "" && this.peek() !== close && this.column() <= parentIndent) {
        this.fail(`'${isMap ? "{" : "["}' in line ${this.position(at).line} is not closed.`);
      }
    };
    next();
    while (this.peek() !== close) {
      if (this.peek() === ",")
        this.fail("A value is missing before the ','.");
      if (isMap) {
        if (this.peek() === "?" && this.isSpace(this.pos + 1))
          this.fail("Keys written with '? ' are not supported.");
        const quoted = this.peek() === '"' || this.peek() === "'";
        const key = this.readKey(true);
        next();
        let node = { kind: "scalar", at: key.at, value: null, plain: "" };
        if (this.peek() === ":") {
          if (!quoted && !this.isSpace(this.pos + 1) && !/[,[\]{}]/.test(this.text[this.pos + 1] ?? ""))
            this.fail("A space is missing after the ':'.");
          this.pos++;
          next();
          if (this.peek() !== "," && this.peek() !== close)
            node = this.readFlowValue(parentIndent);
        }
        this.addEntry(map, key.key, key.at, node);
      } else {
        const item = this.readFlowValue(parentIndent);
        this.skipBlank(true);
        if (this.peek() === ":")
          this.fail("'key: value' inside [ ] is not supported. Write { key: value }.");
        seq.items.push(item);
      }
      next();
      if (this.peek() === ",") {
        this.pos++;
        next();
      } else if (this.peek() !== close)
        this.fail(`Expected ',' or '${close}', found '${this.rest()}'.`);
    }
    this.pos++;
    this.depth--;
    return isMap ? map : seq;
  }
  readFlowValue(parentIndent) {
    const props = this.readProperties();
    const c = this.peek();
    let node;
    if (c === "[" || c === "{")
      node = this.readFlow(parentIndent);
    else if (c === '"' || c === "'")
      node = this.readQuoted(parentIndent);
    else if (c === "*")
      node = this.readAlias();
    else if ((c === "," || c === "]" || c === "}") && (props.anchor || props.asString))
      node = { kind: "scalar", at: this.pos, value: null, plain: "" };
    else
      node = this.readPlainScalar(parentIndent, true);
    return this.finish(node, props);
  }
}
function foldQuoted(lines) {
  if (lines.length === 1)
    return lines[0];
  let out = lines[0];
  let breaks = 0;
  for (const [i, line] of lines.slice(1).entries()) {
    const isLast = i === lines.length - 2;
    if (line === "" && !isLast) {
      breaks++;
      continue;
    }
    out += breaks > 0 ? `
`.repeat(breaks) : " ";
    out += line;
    breaks = 0;
  }
  return out;
}
function foldBlock(lines) {
  let out = "";
  let breaks = 0;
  let previous;
  for (const line of lines) {
    if (line === "") {
      breaks++;
      continue;
    }
    const indented = (l) => /^[ \t]/.test(l);
    if (previous === undefined)
      out += `
`.repeat(breaks);
    else if (indented(line) || indented(previous))
      out += `
`.repeat(breaks + 1);
    else
      out += breaks > 0 ? `
`.repeat(breaks) : " ";
    out += line;
    previous = line;
    breaks = 0;
  }
  return out;
}
function parseYaml(source) {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, `
`);
  const reader = new Reader(text);
  const root = reader.read();
  const ambiguous = [];
  let nodes = 0;
  const toValue = (node, path) => {
    if (++nodes > MAX_NODES)
      throw new YamlError(`More than ${MAX_NODES} values, counting repeated aliases.`, reader.position(node.at));
    if (node.kind === "seq")
      return node.items.map((item, i) => toValue(item, [...path, i]));
    if (node.kind === "map") {
      const out = {};
      for (const { key, node: child } of node.entries) {
        Object.defineProperty(out, key, { value: toValue(child, [...path, key]), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    const readAs = node.plain === undefined ? undefined : yaml11Reading(node.plain);
    if (readAs)
      ambiguous.push({ path, text: node.plain, readAs });
    return node.value;
  };
  const find = (path) => {
    let node = root;
    let at = root.at;
    for (const segment of path) {
      if (node.kind === "map") {
        const entry = node.entries.find((e) => e.key === String(segment));
        if (!entry)
          return { at, node, complete: false };
        at = entry.at;
        node = entry.node;
      } else if (node.kind === "seq" && node.items[Number(segment)]) {
        node = node.items[Number(segment)];
        at = node.at;
      } else
        return { at, node, complete: false };
    }
    return { at, node, complete: true };
  };
  return {
    value: toValue(root, []),
    ambiguous,
    locate: (path) => reader.position(find(path).at),
    plainText: (path) => {
      const { node, complete } = find(path);
      return complete && node.kind === "scalar" ? node.plain : undefined;
    }
  };
}

// src/data-product/check.ts
var SKIPPED_FOLDERS = new Set(["node_modules", "venv", "site-packages", "__pycache__", "dbt_packages", "target"]);
function formatPath(segments) {
  return segments.map((s, i) => typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`).join("");
}

// src/reconcile/numbers.ts
function readDecimal(text) {
  const match = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?\s*$/.exec(text);
  if (!match || !(match[2] || match[3]))
    return;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  let digits = BigInt(whole + fraction);
  let scale = fraction.length - Number(exponent);
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  while (scale > 0 && digits % 10n === 0n) {
    digits /= 10n;
    scale--;
  }
  return { digits: sign === "-" ? -digits : digits, scale };
}
function align(a, b) {
  const scale = Math.max(a.scale, b.scale);
  const raise = (d) => d.digits * 10n ** BigInt(scale - d.scale);
  return { a: raise(a), b: raise(b), scale };
}
var abs = (n) => n < 0n ? -n : n;
function sameNumber(a, b, tolerance = 0) {
  const both = align(a, b);
  const allowed = readDecimal(String(tolerance)) ?? { digits: 0n, scale: 0 };
  const limit = align({ digits: abs(both.a - both.b), scale: both.scale }, allowed);
  return limit.a <= limit.b;
}
function writeDecimal({ digits, scale }) {
  const text = abs(digits).toString().padStart(scale + 1, "0");
  return `${digits < 0n ? "-" : ""}${scale === 0 ? text : `${text.slice(0, -scale)}.${text.slice(-scale)}`}`;
}
function add(a, b) {
  const both = align(a, b);
  return { digits: both.a + both.b, scale: both.scale };
}

// src/reconcile/changes.ts
var CATCH_ALL = { "null-to-value": "a value instead of NULL", "value-to-null": "NULL instead of a value", number: "another number", date: "another date or time", text: "another text", bytes: "other bytes", value: "another kind of value" };
var KINDS = {
  ...CATCH_ALL,
  "null-to-zero": "0 instead of NULL",
  "null-to-empty": "an empty text instead of NULL",
  "zero-to-null": "NULL instead of 0",
  "empty-to-null": "NULL instead of an empty text",
  type: "the same value, stored as another type",
  sign: "plus and minus exchanged",
  "time-lost": "the time of day is gone",
  "fraction-lost": "parts of a second are gone",
  "date-format": "the same moment, written in another way",
  spaces: "spaces at the start or end",
  case: "upper and lower case",
  "unicode-form": "the same letters, encoded in another way",
  "characters-lost": "letters replaced by a question mark",
  encoding: "UTF-8 read as Latin-1"
};
var COUNTED = [
  [/^moved([+-]\d+(?:d|h|h\d+m|m))$/, (n) => `moved by ${n.replace("h", "h ").replace(/(\d)([dhm])/g, "$1 $2").trim()}`],
  [/^rounded-(\d+)$/, (n) => `rounded to ${n} decimals`],
  [/^truncated-(\d+)$/, (n) => `cut off after ${n} decimals`],
  [/^times-(10+)$/, (n) => `multiplied by ${n}`],
  [/^divided-by-(10+)$/, (n) => `divided by ${n}`],
  [/^cut-(\d+)$/, (n) => `cut off after ${n} characters`]
];
function explainChange(kind) {
  if (Object.hasOwn(KINDS, kind))
    return KINDS[kind];
  for (const [pattern, text] of COUNTED) {
    const match = pattern.exec(kind);
    if (match)
      return text(match[1]);
  }
  return kind;
}
var canBeApproved = (kind) => !Object.hasOwn(CATCH_ALL, kind) && (Object.hasOwn(KINDS, kind) || COUNTED.some(([pattern]) => pattern.test(kind)));
function canonical(value) {
  if (value === null)
    return "0";
  if (typeof value === "string")
    return `s${value}`;
  if (typeof value === "bigint")
    return `n${value}`;
  if (typeof value === "number")
    return `n${Number.isInteger(value) ? BigInt(value) : value}`;
  return `b${Buffer.from(value).toString("hex")}`;
}
var isNumeric = (v) => typeof v === "bigint" || typeof v === "number";
var decimalOf = (v) => isNumeric(v) || typeof v === "string" ? readDecimal(String(v)) : undefined;
function numberKinds(a, b) {
  const both = align(a, b);
  if (both.a === -both.b)
    return ["sign"];
  const kinds = [];
  for (let zeros = 1;zeros <= 6; zeros++) {
    const factor = 10n ** BigInt(zeros);
    if (both.a * factor === both.b)
      kinds.push(`times-${factor}`);
    if (both.b * factor === both.a)
      kinds.push(`divided-by-${factor}`);
  }
  for (let decimals = b.scale;decimals < a.scale; decimals++) {
    const unit = 10n ** BigInt(both.scale - decimals);
    if (2n * abs(both.a - both.b) <= unit)
      kinds.push(`rounded-${decimals}`);
    if (both.a / unit * unit === both.b)
      kinds.push(`truncated-${decimals}`);
  }
  return [...kinds, "number"];
}
var SECOND = 1000000000n;
var MINUTE = 60n * SECOND;
var HOUR = 60n * MINUTE;
var DAY = 24n * HOUR;
function readTime(text) {
  const match = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?)?\s*(?:Z|([+-])(\d\d):?(\d\d)?)?$/.exec(text);
  if (!match)
    return;
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", sign, zoneHour = "0", zoneMinute = "0"] = match;
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  if (Number.isNaN(ms))
    return;
  const zone = BigInt(zoneHour) * HOUR + BigInt(zoneMinute) * MINUTE;
  return BigInt(ms) * 1000000n + BigInt(fraction.padEnd(9, "0")) - (sign === "-" ? -zone : zone);
}
function timeKinds(a, b) {
  const moved = b - a;
  if (moved === 0n)
    return ["date-format"];
  const kinds = [];
  const startOf = (time, unit) => time - (time % unit + unit) % unit;
  if (startOf(a, SECOND) === b || startOf(a, SECOND / 1000n) === b || startOf(a, SECOND / 1000000n) === b)
    kinds.push("fraction-lost");
  else if (startOf(a, DAY) === b)
    kinds.push("time-lost");
  const size = abs(moved);
  const sign = moved < 0n ? "-" : "+";
  if (size % DAY === 0n && size <= 7n * DAY)
    kinds.push(`moved${sign}${size / DAY}d`);
  else if (size % (15n * MINUTE) === 0n && size <= 26n * HOUR) {
    const minutes = size % HOUR / MINUTE;
    kinds.push(`moved${sign}${size < HOUR ? "" : `${size / HOUR}h`}${minutes === 0n ? "" : `${minutes}m`}`);
  }
  return [...kinds, "date"];
}
function textKinds(a, b) {
  const kinds = [];
  if (a.trim() === b.trim())
    kinds.push("spaces");
  if (a.toLowerCase() === b.toLowerCase())
    kinds.push("case");
  if (a.normalize() === b.normalize())
    kinds.push("unicode-form");
  if (b !== "" && a.startsWith(b))
    kinds.push(`cut-${[...b].length}`);
  if (Buffer.from(a, "utf8").toString("latin1") === b)
    kinds.push("encoding");
  const [before, after] = [[...a], [...b]];
  if (before.length === after.length && before.every((c, i) => c === after[i] || c > "\x7F" && ["?", "\xBF", "\uFFFD"].includes(after[i])))
    kinds.push("characters-lost");
  return [...kinds, "text"];
}
function kindsOfCellChange(a, b, isNumber) {
  if (!isNumber)
    return kindsOfChange(a, b);
  const [x, y] = [a, b].map((text) => text === null ? undefined : readDecimal(text));
  if (a !== null && b !== null)
    return x && y ? numberKinds(x, y) : ["value"];
  const size = (d) => d === undefined ? null : d.digits === 0n ? 0n : 1n;
  return kindsOfChange(size(x), size(y));
}
function kindsOfChange(a, b) {
  const zero = (v) => isNumeric(v) && Number(v) === 0;
  if (a === null)
    return zero(b) ? ["null-to-zero"] : b === "" ? ["null-to-empty"] : ["null-to-value"];
  if (b === null)
    return zero(a) ? ["zero-to-null"] : a === "" ? ["empty-to-null"] : ["value-to-null"];
  const [x, y] = [decimalOf(a), decimalOf(b)];
  if (isNumeric(a) && isNumeric(b))
    return x && y ? numberKinds(x, y) : ["number"];
  if (isNumeric(a) || isNumeric(b))
    return x && y && x.digits === y.digits && x.scale === y.scale ? ["type"] : ["value"];
  if (typeof a === "string" && typeof b === "string") {
    const [from, to] = [readTime(a), readTime(b)];
    return from !== undefined && to !== undefined ? timeKinds(from, to) : textKinds(a, b);
  }
  return a instanceof Uint8Array && b instanceof Uint8Array ? ["bytes"] : ["value"];
}

// src/reconcile/files.ts
import crypto from "crypto";
import fs from "fs";
import path from "path";

class InputError extends Error {
}

class LinkError extends InputError {
}
var { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
var at = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
function linkAbove(folder, workspace) {
  const top = path.resolve(workspace);
  const isWorkspace = (dir) => dir === top || at(path.join(dir, ".git")) !== undefined;
  const folders = [path.resolve(folder)];
  while (path.dirname(folders.at(-1)) !== folders.at(-1))
    folders.push(path.dirname(folders.at(-1)));
  return folders.find((dir, i) => at(dir)?.isSymbolicLink() && dir !== top && (i === 0 || folders.slice(i + 1).some(isWorkspace)));
}
function checkPlainFile(file, workspace = process.cwd()) {
  if (linkAbove(path.dirname(path.resolve(file)), workspace))
    throw new LinkError(`'${file}' is in a folder that is a link. Name the real folder.`);
  const stats = at(file);
  if (stats?.isSymbolicLink())
    throw new LinkError(`'${file}' is a link. Name the real file.`);
  if (stats && !stats.isFile())
    throw new InputError(`'${file}' is not a file.`);
  return stats;
}
function readPlainFile(file, workspace) {
  const stats = checkPlainFile(file, workspace);
  if (!stats)
    return;
  let handle;
  try {
    handle = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    throw new InputError(`'${file}' cannot be read: ${err.code ?? "unknown error"}.`);
  }
  try {
    const opened = fs.fstatSync(handle);
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev)
      throw new InputError(`'${file}' was replaced while it was read.`);
    return fs.readFileSync(handle, "utf8");
  } finally {
    fs.closeSync(handle);
  }
}
function readInputFile(file, workspace) {
  return readPlainFile(file, workspace) ?? refuse(`'${file}' does not exist.`);
}
function refuse(message) {
  throw new InputError(message);
}
function ensureSafeOutputDir(folder, names = [], opts = {}) {
  const check = () => {
    if (linkAbove(folder, opts.workspace ?? process.cwd()))
      throw new LinkError(`The folder for the results '${folder}' is a link, or is in one. Name the real folder.`);
    const stats = at(folder);
    if (stats && !stats.isDirectory())
      refuse(`'${folder}' is not a folder.`);
    return stats;
  };
  if (!check()) {
    fs.mkdirSync(folder, { recursive: true, ...opts.mode === undefined ? {} : { mode: opts.mode } });
    check();
  }
  for (const name of names)
    checkTarget(folder, name);
}
function checkTarget(folder, name) {
  if (name !== path.basename(name) || name === "" || name === "." || name === "..")
    refuse(`'${name}' is not the name of a file.`);
  const target = path.join(folder, name);
  const stats = at(target);
  if (stats?.isSymbolicLink())
    throw new LinkError(`'${target}' is a link, so nothing is written there. Remove it.`);
  if (stats && !stats.isFile())
    refuse(`'${target}' is not a file, so nothing is written there.`);
  return target;
}
function writeSafeOutputFile(folder, name, content, opts = {}) {
  ensureSafeOutputDir(folder, [], opts.workspace === undefined ? {} : { workspace: opts.workspace });
  const target = checkTarget(folder, name);
  const fresh = path.join(folder, `.${name}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const handle = fs.openSync(fresh, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, opts.mode ?? 420);
  try {
    try {
      fs.writeFileSync(handle, content);
    } finally {
      fs.closeSync(handle);
    }
    checkTarget(folder, name);
    fs.renameSync(fresh, target);
  } catch (err) {
    fs.rmSync(fresh, { force: true });
    throw err;
  }
  return target;
}

// src/reconcile/moments.ts
var isDay = (year, month, day) => Number(day) >= 1 && Number(day) <= new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
var SLICES = { year: /^\d{4}$/, month: /^\d{4}-(?:0[1-9]|1[0-2])$/, day: /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/ };
function isCalendarSlice(text, size) {
  if (!size)
    return Object.keys(SLICES).some((s) => isCalendarSlice(text, s));
  const match = SLICES[size].exec(text);
  return !!match && (size !== "day" || isDay(match[1], match[2], match[3]));
}
function readMoment(text) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(text);
  if (!match || !isDay(match[1], match[2], match[3]))
    return;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}
var MOMENT_HELP = "a moment with its time zone, and milliseconds at most, such as 2027-01-31T10:00:00Z";
var UNITS = { m: 60000, h: 3600000, d: 86400000, w: 604800000 };
function readDuration(text, units = "mhdw") {
  const match = /^([1-9]\d*)([mhdw])$/.exec(text);
  if (!match || !units.includes(match[2]))
    return;
  const ms = Number(match[1]) * UNITS[match[2]];
  return Number.isSafeInteger(ms) ? ms : undefined;
}
function showDuration(ms) {
  if (ms < 60000)
    return `${Math.max(0, Math.round(ms / 100) / 10)} s`;
  const minutes = Math.round(ms / 60000);
  const parts = [[Math.floor(minutes / 1440), "d"], [Math.floor(minutes % 1440 / 60), "h"], [minutes % 60, "min"]];
  return parts.filter(([n]) => n > 0).map(([n, unit]) => `${n} ${unit}`).join(" ");
}

// src/reconcile/names.ts
var SERVER_ENGINES = ["oracle", "snowflake", "postgres", "mysql", "duckdb"];
var PART = /^(?:"((?:[^"\p{Cc}]|"")+)"|([\p{L}_][\p{L}\p{N}_$#]*))/u;
var BACKTICKS = /^`((?:[^`\p{Cc}]|``)+)`/u;
var asciiLower = (text) => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
function fold(name, engine) {
  if (engine === "oracle" || engine === "snowflake")
    return name.toUpperCase();
  return engine === "postgres" ? asciiLower(name) : name;
}
var carryName = (name, from, to) => from !== to && PLAIN[from].test(name) ? fold(name, to) : name;
function parseName(text, engine) {
  const parts = [];
  let rest = text.trim();
  while (true) {
    const ticks = engine === "mysql" ? BACKTICKS.exec(rest) : null;
    const match = ticks ?? PART.exec(rest);
    if (!match)
      throw new Error(`'${text}' is not a name. Put a name with spaces or other signs in double quotes.`);
    parts.push(ticks ? ticks[1].replaceAll("``", "`") : match[1]?.replaceAll('""', '"') ?? fold(match[2], engine));
    rest = rest.slice(match[0].length);
    if (rest === "")
      return parts;
    if (rest[0] !== ".")
      throw new Error(`'${text}' is not a name. Put a name with spaces or other signs in double quotes.`);
    rest = rest.slice(1);
  }
}
var quoteName = (parts, engine) => {
  const sign = engine === "mysql" ? "`" : '"';
  return parts.map((p) => `${sign}${p.replaceAll(sign, sign + sign)}${sign}`).join(".");
};
var nameKey = (parts, engine) => JSON.stringify(engine === "sqlite" ? parts.map((p) => p.toLowerCase()) : engine === "duckdb" ? parts.map(asciiLower) : parts);
var plainKey = (name, engine) => engine === "duckdb" ? asciiLower(name) : engine === "sqlite" || engine === "mysql" ? name.toLowerCase() : name;
var ANY_CASE = /^[\p{L}_][\p{L}\p{N}_$#]*$/u;
var PLAIN = { sqlite: ANY_CASE, duckdb: ANY_CASE, mysql: ANY_CASE, oracle: /^[A-Z_][A-Z0-9_$#]*$/, snowflake: /^[A-Z_][A-Z0-9_$#]*$/, postgres: /^[a-z_][a-z0-9_$#]*$/ };
var showName = (parts, engine) => parts.map((p) => PLAIN[engine].test(p) ? p : quoteName([p], engine)).join(".");
var printable = (text) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

// src/reconcile/mapping.ts
var MAPPING_FILE = "reconcile.yaml";

class MappingError extends Error {
}
var HAS_DATABASE = new Set(["snowflake", "postgres", "duckdb"]);
var validate = new SchemaValidator(reconcile_schema_default, "a mapping");
var QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g;
var QUOTED_MYSQL = /'(?:[^'\\]|''|\\[\s\S])*'|"(?:[^"\\]|""|\\[\s\S])*"|`(?:[^`]|``)*`|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g;
function problemInSql(sql, engine) {
  const code = sql.replace(engine === "mysql" ? QUOTED_MYSQL : QUOTED, " ");
  if (/['"]|\/\*|\*\//.test(code) || engine === "mysql" && code.includes("`"))
    return "a quote or a comment is not closed.";
  if ((engine === "postgres" || engine === "duckdb") && /\$\w*\$/.test(code))
    return "it has a text between dollar signs. Put it in single quotes.";
  if (code.includes(";"))
    return "it has more than one statement.";
  let open = 0;
  for (const c of code) {
    if (c === "(")
      open++;
    if (c === ")" && --open < 0)
      break;
  }
  return open === 0 ? undefined : "the brackets do not fit together.";
}
var usedColumns = (t) => [
  ...t.key.map((k) => k.column),
  ...t.slices ? [t.slices.by] : [],
  ...t.totals.flatMap((x) => [x.by, ...x.sum]),
  ...t.expected.map((e) => e.column)
];
var namedColumns = (t) => [...usedColumns(t), ...t.load?.changedBy ? [t.load.changedBy] : [], ...t.renamed.map((r) => r.from)];
function stable(value) {
  if (Array.isArray(value))
    return `[${value.map(stable).join(",")}]`;
  if (typeof value !== "object" || value === null)
    return JSON.stringify(value) ?? "null";
  const fields = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1);
  return `{${fields.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}
var shaOf = (value) => crypto2.createHash("sha256").update(stable(value)).digest("hex").slice(0, 16);
var inOrder = (items) => [...items].sort((a, b) => stable(a) < stable(b) ? -1 : 1);
var placeOf = ({ engine, database }) => ({ engine, database: database && nameKey([database], engine) });
function fingerprint(table, source, target, files) {
  const from = (c) => plainKey(c, source.engine);
  for (const e of table.expected) {
    e.sha = shaOf({ id: e.id, column: from(e.column), pairs: e.pairs && inOrder(e.pairs), change: e.change, atMost: e.atMost, because: e.because, approvedBy: e.approvedBy });
  }
  table.sha = shaOf({
    from: table.sourceKey,
    to: table.targetKey,
    files,
    source: placeOf(source),
    target: placeOf(target),
    key: table.key.map((k) => [from(k.column), k.type]),
    depth: table.depth,
    because: table.because,
    columns: inOrder(table.renamed.map((r) => [from(r.from), plainKey(r.to, target.engine)])),
    onlyRows: table.onlyRows,
    slices: table.slices && [from(table.slices.by), table.slices.size],
    totals: inOrder(table.totals.map((t) => ({ by: from(t.by), size: t.size, sum: t.sum.map(from).sort(), tolerance: t.tolerance }))),
    load: table.load && { mode: table.load.mode, changedBy: table.load.changedBy && from(table.load.changedBy), fullCheckMs: table.load.fullCheckMs },
    skipped: inOrder(table.skipped.map((s) => ({ column: from(s.column), because: s.because, approvedBy: s.approvedBy }))),
    expected: table.expected.map((e) => e.sha).sort()
  });
}
function findTables(mapping, table, target) {
  const keyOf = (which, text) => {
    const { engine, database } = mapping[which];
    const parts = parseName(text, engine);
    return nameKey(database && parts.length === 2 ? [database, ...parts] : parts, engine);
  };
  const [from, to] = [keyOf("source", table), target === undefined ? undefined : keyOf("target", target)];
  return mapping.groups.flatMap((g) => g.tables).filter((t) => t.sourceKey === from && (to === undefined || t.targetKey === to));
}
function targetColumn(table, column, source, target = source) {
  const key = plainKey(column, source);
  return table.renamed.find((r) => plainKey(r.from, source) === key)?.to ?? carryName(column, source, target);
}
function readMapping(file, workspace) {
  const shown = path2.basename(file);
  const folder = path2.dirname(path2.resolve(file));
  let content;
  try {
    content = readInputFile(file, workspace);
  } catch (err) {
    throw new MappingError(err instanceof LinkError ? err.message : `The mapping '${file}' cannot be read.`);
  }
  let yaml;
  try {
    yaml = parseYaml(content);
  } catch (err) {
    if (!(err instanceof YamlError))
      throw err;
    throw new MappingError(`${shown}:${err.position.line}: ${err.message}`);
  }
  const fail = (at2, message) => {
    throw new MappingError(`${shown}:${yaml.locate(at2).line}: ${at2.length > 0 ? `${formatPath(at2)}: ` : ""}${message}`);
  };
  const issue = validate.validate(yaml.value)[0];
  if (issue)
    fail(issue.path, issue.message);
  const raw = yaml.value;
  const hash = crypto2.createHash("sha256").update(content);
  const name = (text, engine, at2) => {
    try {
      return parseName(text, engine);
    } catch (err) {
      return fail(at2, err.message);
    }
  };
  const column = (text, engine, at2) => {
    const parts = name(text, engine, at2);
    return parts.length === 1 ? parts[0] : fail(at2, `'${text}' has to be a column, without its table.`);
  };
  const once = (items, keyOf, at2, message) => {
    const seen = new Set;
    for (const [i, item] of items.entries()) {
      if (seen.has(keyOf(item)))
        fail(at2(i), message(item));
      seen.add(keyOf(item));
    }
  };
  const side = (which) => {
    const { engine, path: dbPath, database, schemas } = raw[which];
    if (engine === "sqlite" && !dbPath)
      fail([which], "sqlite needs the path of the file.");
    if (engine !== "sqlite" && dbPath)
      fail([which, "path"], "Only sqlite has a path.");
    if (!HAS_DATABASE.has(engine) && database)
      fail([which, "database"], `${engine} has no database in front of its schemas. Only ${[...HAS_DATABASE].join(", ")} have one.`);
    if (schemas && which === "target")
      fail([which, "schemas"], "Only the source has schemas: they say which objects have to be accounted for.");
    if (schemas && engine === "sqlite")
      fail([which, "schemas"], "sqlite has no schemas. All tables and views of the file count.");
    const names = schemas?.map((s, i) => {
      const parts2 = name(s, engine, [which, "schemas", i]);
      return parts2.length === 1 ? parts2[0] : fail([which, "schemas", i], `'${s}' has to be the name of one schema.`);
    });
    if (names)
      once(names, (n) => nameKey([n], engine), (i) => [which, "schemas", i], (n) => `${n} is there twice.`);
    const parts = database === undefined ? undefined : name(database, engine, [which, "database"]);
    if (parts && parts.length !== 1)
      fail([which, "database"], `'${database}' has to be the name of one database.`);
    return { engine, ...dbPath ? { path: path2.resolve(folder, dbPath) } : {}, ...parts ? { database: parts[0] } : {}, ...names ? { schemas: names } : {} };
  };
  const source = side("source");
  const target = side("target");
  hash.update("\x00").update(stable([placeOf(source), placeOf(target)]));
  if (source.engine === "sqlite" !== (target.engine === "sqlite")) {
    fail(["target", "engine"], "SQLite can only be compared with SQLite.");
  }
  const complete = (which, parts) => {
    const { database } = which === "source" ? source : target;
    return database && parts.length === 2 ? [database, ...parts] : parts;
  };
  const tableName = (which, text, at2) => {
    const { engine } = raw[which];
    const parts = name(text, engine, at2);
    return parts.length > (HAS_DATABASE.has(engine) ? 3 : 2) ? fail(at2, `'${text}' has too many parts for a table in ${engine}.`) : complete(which, parts);
  };
  const sourceKey = (parts) => nameKey(parts, source.engine);
  const targetKey = (parts) => nameKey(parts, target.engine);
  const sourceColumn = (name2) => plainKey(name2, source.engine);
  const readLoad = (load, at2) => {
    if (load.mode === "full") {
      const extra = load.changed_by !== undefined ? "changed_by" : load.full_check !== undefined ? "full_check" : undefined;
      if (extra)
        fail([...at2, extra], `'${extra}' is only for the mode 'delta'. A full load brings every row, and its check looks at every row.`);
      return { mode: "full" };
    }
    if (load.changed_by === undefined)
      return fail(at2, "A delta load needs 'changed_by', the column that says when a row changed.");
    const ms = load.full_check === undefined ? undefined : readDuration(load.full_check, "hdw");
    if (load.full_check !== undefined && ms === undefined)
      fail([...at2, "full_check"], `'${load.full_check}' is too long.`);
    return { mode: "delta", changedBy: column(load.changed_by, source.engine, [...at2, "changed_by"]), fullCheckMs: ms, fullCheckText: load.full_check };
  };
  const readTable = (t, group, at2) => {
    const col = (text, ...rest) => column(text, source.engine, [...at2, ...rest]);
    const [from, to] = [tableName("source", t.from, [...at2, "from"]), tableName("target", t.to, [...at2, "to"])];
    const table = {
      group,
      sourceKey: sourceKey(from),
      targetKey: targetKey(to),
      sha: "",
      label: t.from,
      toLabel: t.to,
      from,
      to,
      key: (t.key ?? []).map((k, i) => typeof k === "string" ? { column: col(k, "key", i), type: "text" } : { column: col(k.column, "key", i), type: k.type }),
      depth: t.depth ?? "rows",
      because: t.because,
      slices: t.slices && { by: col(t.slices.by, "slices", "by"), size: t.slices.size },
      totals: (t.totals ?? []).map((x, i) => ({
        by: col(x.by, "totals", i, "by"),
        size: x.size,
        sum: (x.sum ?? []).map((s, j) => col(s, "totals", i, "sum", j)),
        tolerance: x.tolerance ?? 0
      })),
      onlyRows: t.only_rows && { source: t.only_rows.source, target: t.only_rows.target, because: t.only_rows.because, approvedBy: t.only_rows.approved_by },
      renamed: Object.entries(t.columns ?? {}).map(([from2, to2]) => ({ from: col(from2, "columns", from2), to: column(to2, target.engine, [...at2, "columns", from2]) })),
      skipped: [],
      load: t.load && readLoad(t.load, [...at2, "load"]),
      finalCheck: t.final_check && { depth: t.final_check.depth, because: t.final_check.because, approvedBy: t.final_check.approved_by },
      expected: (t.expected ?? []).map((e, i) => {
        const here = [...at2, "expected", i];
        if (e.change !== undefined && !canBeApproved(e.change)) {
          fail([...here, "change"], `'${e.change}' is not a kind of change that can be approved. Take the word in brackets from the report. Kinds that say nothing, such as [number], need pairs instead.`);
        }
        const share = typeof e.at_most === "string" ? Number(e.at_most.slice(0, -1)) / 100 : undefined;
        if (share !== undefined && share > 1)
          fail([...here, "at_most"], "More than 100% of the rows cannot differ.");
        return {
          id: e.id,
          column: col(e.column, "expected", i, "column"),
          pairs: e.pairs,
          change: e.change,
          atMost: share !== undefined ? { share } : typeof e.at_most === "number" ? { rows: e.at_most } : undefined,
          atMostText: e.at_most === undefined ? undefined : typeof e.at_most === "string" ? e.at_most : `${e.at_most} rows`,
          because: e.because,
          approvedBy: e.approved_by,
          sha: ""
        };
      })
    };
    for (const which of ["source", "target"]) {
      const problem = t.only_rows?.[which] && problemInSql(t.only_rows[which], raw[which].engine);
      if (problem)
        fail([...at2, "only_rows", which], `This condition cannot be used: ${problem}`);
    }
    if (table.depth !== "rows" && !table.because)
      fail([...at2, "depth"], "Comparing less than the rows needs a reason in 'because'.");
    if (table.depth !== "rows" && table.expected.length > 0)
      fail([...at2, "expected"], "Expected differences are counted by row, so they need the depth 'rows'.");
    if (table.load?.mode === "delta" && table.key.length === 0)
      fail([...at2, "load"], "A delta load needs a key: without it, a changed row cannot replace the old one.");
    if (table.load?.fullCheckMs && table.depth !== "rows")
      fail([...at2, "load", "full_check"], "A full check compares the rows, so it needs the depth 'rows'.");
    if (table.finalCheck && (table.depth === "structure" || table.depth === table.finalCheck.depth))
      fail([...at2, "final_check"], `The depth is '${table.depth}' already, so the final check cannot do less.`);
    if (table.key.length === 0 && table.expected.some((e) => e.change))
      fail([...at2, "expected"], "A kind of change can only be seen with a key: without it, nobody knows which rows belong together.");
    once(table.key, (k) => sourceColumn(k.column), (i) => [...at2, "key", i], (k) => `${k.column} is in the key twice.`);
    once(table.renamed, (r) => sourceColumn(r.from), () => [...at2, "columns"], (r) => `${r.from} is there twice.`);
    once(table.renamed, (r) => plainKey(r.to, target.engine), () => [...at2, "columns"], (r) => `Two columns become ${r.to}.`);
    once(table.expected, (e) => e.id, (i) => [...at2, "expected", i, "id"], (e) => `'${e.id}' is there twice.`);
    const pairs = table.expected.flatMap((e, i) => (e.pairs ?? []).map((p, j) => ({ key: JSON.stringify([sourceColumn(e.column), typeof p.from, p.from]), at: [...at2, "expected", i, "pairs", j], from: p.from })));
    once(pairs, (p) => p.key, (i) => pairs[i].at, (p) => `There are two pairs for ${JSON.stringify(p.from)} in this column.`);
    const changes = table.expected.filter((e) => e.change);
    once(changes, (e) => `${sourceColumn(e.column)} ${e.change}`, () => [...at2, "expected"], (e) => `[${e.change}] is there twice for ${e.column}.`);
    const grouped = [...table.key.map((k) => k.column), ...table.slices ? [table.slices.by] : [], ...table.totals.flatMap((x) => x.size ? [x.by] : [])];
    const summed = table.totals.flatMap((x) => x.sum);
    for (const [i, e] of table.expected.entries()) {
      const isIn = (columns) => columns.some((c) => sourceColumn(c) === sourceColumn(e.column));
      if (isIn(grouped))
        fail([...at2, "expected", i], `${e.column} is expected to change, so it cannot be in 'key', in 'slices', or be the date in 'totals'. Use another column there.`);
      if (e.pairs && isIn(summed))
        fail([...at2, "expected", i], `${e.column} has pairs, so its sums cannot be compared.`);
    }
    return table;
  };
  const readSql = (file2, engine, at2) => {
    let sql;
    try {
      sql = readInputFile(path2.resolve(folder, file2), workspace);
    } catch (err) {
      return fail(at2, `The file '${file2}' cannot be read${err instanceof LinkError ? ", because it is a link, or is in a folder that is one" : ""}.`);
    }
    hash.update("\x00").update(sql);
    const query = sql.replace(/;(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$/, "").trim();
    if (!/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:select|with)\b/i.test(query))
      fail(at2, `'${file2}' has to be one query that starts with SELECT or WITH.`);
    const problem = problemInSql(query, engine);
    return problem ? fail(at2, `'${file2}' cannot be used: ${problem}`) : query;
  };
  const groups = raw.groups.map((g, gi) => {
    const at2 = ["groups", gi];
    const tables = g.tables.map((t, i) => readTable(t, g.name, [...at2, "tables", i]));
    const end = (text, where) => {
      const parts = name(text, source.engine, where);
      const owner = sourceKey(complete("source", parts.slice(0, -1)));
      const table = tables.find((t) => sourceKey(t.from) === owner);
      return table ? { table, column: parts.at(-1) } : fail(where, `'${text}' has to be a column of a table in this group, such as ${tables[0].label}.ID.`);
    };
    const group = {
      name: g.name,
      sha: "",
      tables,
      relations: (g.relations ?? []).map((r, i) => ({
        label: `${r.child} in ${r.parent}`,
        child: end(r.child, [...at2, "relations", i, "child"]),
        parent: end(r.parent, [...at2, "relations", i, "parent"])
      })),
      figures: (g.figures ?? []).map((f, i) => ({
        name: f.name,
        sourceSql: readSql(f.source_sql, source.engine, [...at2, "figures", i, "source_sql"]),
        targetSql: readSql(f.target_sql, target.engine, [...at2, "figures", i, "target_sql"]),
        tolerance: f.tolerance ?? 0
      }))
    };
    const place = (e) => [e.table.sourceKey, e.table.targetKey, sourceColumn(e.column)];
    group.sha = shaOf({ relations: inOrder(group.relations.map((r) => [place(r.child), place(r.parent)])), figures: inOrder(group.figures) });
    return group;
  });
  once(groups, (g) => g.name, (i) => ["groups", i, "name"], (g) => `There are two groups called '${g.name}'.`);
  const all = groups.flatMap((g, gi) => g.tables.map((table, i) => ({ table, at: ["groups", gi, "tables", i] })));
  once(all, (t) => targetKey(t.table.to), (i) => [...all[i].at, "to"], (t) => `Two tables become ${t.table.toLabel}. Compare them through a view that puts them together.`);
  const outOfScope = [];
  for (const [i, o] of (raw.out_of_scope ?? []).entries()) {
    const at2 = ["out_of_scope", i, "object"];
    const parts = name(o.object, source.engine, at2);
    const approval = { because: o.because, approvedBy: o.approved_by };
    const object = sourceKey(complete("source", parts));
    if (all.some((t) => sourceKey(t.table.from) === object))
      fail(at2, `${o.object} is also in a group.`);
    const owner = sourceKey(complete("source", parts.slice(0, -1)));
    const owners = all.filter((t) => sourceKey(t.table.from) === owner);
    for (const { table } of owners)
      table.skipped.push({ column: parts.at(-1), ...approval });
    if (owners.length === 0)
      outOfScope.push({ label: o.object, name: parts, ...approval });
  }
  once(outOfScope, (o) => sourceKey(o.name), () => ["out_of_scope"], (o) => `${o.label} is there twice.`);
  for (const { table, at: at2 } of all) {
    const skipped = new Set(table.skipped.map((s) => sourceColumn(s.column)));
    const used = namedColumns(table).find((c) => skipped.has(sourceColumn(c)));
    if (used)
      fail(at2, `${used} is out of scope, and used here.`);
    fingerprint(table, source, target, [raw.source.path, raw.target.path]);
  }
  const manualChecks = (raw.manual_checks ?? []).map((m, i) => {
    const at2 = ["manual_checks", i, "object"];
    const parts = name(m.object, source.engine, at2);
    const object = sourceKey(complete("source", parts));
    if (!m.kind && all.some((t) => t.table.sourceKey === object))
      fail(at2, `${m.object} is also in a group. Say in 'kind' what is checked by hand.`);
    if (!m.kind && outOfScope.some((o) => sourceKey(complete("source", o.name)) === object))
      fail(at2, `${m.object} is also out of scope.`);
    return { label: m.object, name: parts, kind: m.kind, because: m.because, approvedBy: m.approved_by };
  });
  once(manualChecks, (m) => `${sourceKey(m.name)} ${m.kind ?? ""}`, (i) => ["manual_checks", i], (m) => `${m.label} is there twice.`);
  return { sha: hash.digest("hex").slice(0, 16), source, target, groups, outOfScope, manualChecks, ...raw.max_parallel_reads ? { maxParallelReads: raw.max_parallel_reads } : {} };
}

// src/reconcile/checks.ts
var NO_VALUE = "(none)";
var INVALID_SLICE = "[invalid-slice]";
var isSlice = (part, size) => part === "" || part === NO_VALUE || isCalendarSlice(part, size);
var publicSlice = (part, size) => isSlice(part, size) ? part : INVALID_SLICE;
function checksOf(group) {
  const checks = [
    ...group.tables.flatMap((table) => [
      { kind: "counts", table },
      ...table.onlyRows ? [{ kind: "left-out", table }] : [],
      ...table.totals.map((total) => ({ kind: "totals", table, total }))
    ]),
    ...group.relations.map((relation) => ({ kind: "relation", relation })),
    ...group.figures.map((figure) => ({ kind: "figure", figure }))
  ];
  return checks.map((check, i) => ({ ...check, id: `c${i + 1}` }));
}
var sideOf = (table, which, mapping) => which === "source" ? { name: table.from, column: (c) => c, onlyRows: table.onlyRows?.source } : { name: table.to, column: (c) => targetColumn(table, c, mapping.source.engine, mapping.target.engine), onlyRows: table.onlyRows?.target };
var DATE_LENGTH = { year: 4, month: 7, day: 10 };
var dateLength = (size) => DATE_LENGTH[size];
var partOf = (value) => value === null ? NO_VALUE : typeof value === "boolean" ? String(Number(value)) : String(value);
function rename(parts, table, column, engine) {
  const pairs = table.expected.filter((e) => plainKey(e.column, engine) === plainKey(column, engine)).flatMap((e) => e.pairs ?? []);
  if (pairs.length === 0)
    return parts;
  const names = new Map(pairs.map((p) => [partOf(p.from), partOf(p.to)]));
  const out = new Map;
  for (const [part, numbers] of parts) {
    const name = names.get(part) ?? part;
    const known = out.get(name);
    out.set(name, known ? Object.fromEntries(Object.entries(numbers).map(([k, v]) => [k, sum(known[k] ?? "", v)])) : numbers);
  }
  return out;
}
function sum(a, b) {
  const [x, y] = [readDecimal(a), readDecimal(b)];
  return x && y ? writeDecimal(add(x, y)) : x ? a : b;
}
var same = (a, b, tolerance) => {
  const [x, y] = [readDecimal(a), readDecimal(b)];
  return x && y ? sameNumber(x, y, tolerance) : a.trim() === b.trim();
};
var isCount = (text) => text !== undefined && /^\d+$/.test(text.trim());
var isAmount = (text) => text !== undefined && (text.trim() === "" || readDecimal(text) !== undefined);
function isMeasured(check, parts) {
  const isWhole = check.kind === "relation" || check.kind === "left-out" || check.kind === "counts" && !check.table.slices;
  if (isWhole && !parts.has(""))
    return false;
  return [...parts.values()].every((numbers) => {
    if (check.kind === "relation")
      return isCount(numbers.broken);
    if (check.kind === "figure")
      return isAmount(numbers.value);
    if (!isCount(numbers.rows))
      return false;
    if (check.kind === "counts") {
      if (check.table.key.length === 0)
        return true;
      if (numbers.keys === undefined)
        return false;
      if (BigInt(numbers.rows) === 0n)
        return numbers.keys.trim() === "" || numbers.keys.trim() === "0";
      return isCount(numbers.keys);
    }
    return check.kind !== "totals" || check.total.sum.every((_, i) => isAmount(numbers[`sum${i + 1}`]));
  });
}
function compareCheck(check, source, target, engine) {
  let [before, after] = [source.get(check.id), target.get(check.id)];
  if (!before || !after)
    return;
  if (!isMeasured(check, before) || !isMeasured(check, after))
    return;
  if (check.kind === "totals")
    before = rename(before, check.table, check.total.by, engine);
  const tolerance = check.kind === "totals" ? check.total.tolerance : check.kind === "figure" ? check.figure.tolerance : 0;
  const parts = [...new Set([...before.keys(), ...after.keys()])].sort();
  const differences = [];
  for (const part of parts) {
    const [a, b] = [before.get(part), after.get(part)];
    if (!a || !b) {
      differences.push({ part, source: a && Object.values(a).join(", "), target: b && Object.values(b).join(", ") });
      continue;
    }
    for (const measure of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!same(a[measure] ?? "", b[measure] ?? "", measure === "rows" ? 0 : tolerance))
        differences.push({ part, measure, source: a[measure], target: b[measure] });
    }
  }
  if (check.kind === "figure" && differences.length === 0 && [...before.values()].some((a) => a.value.trim() === ""))
    return;
  return { parts: parts.length, differences };
}

// src/reconcile/inventory.ts
import { Database } from "bun:sqlite";

// src/reconcile/csv.ts
function readCsv(text, separator) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    if (row.length > 1 || row[0].trim() !== "")
      rows.push(row);
    [row, cell] = [[], ""];
  };
  for (let i = 0;i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"')
        cell += c;
      else if (text[i + 1] === '"')
        cell += text[++i];
      else
        quoted = false;
    } else if (c === '"' && cell.trim() === "")
      [quoted, cell] = [true, ""];
    else if (c === separator) {
      row.push(cell);
      cell = "";
    } else if (c === `
`)
      endRow();
    else if (c !== "\r")
      cell += c;
  }
  const closed = !quoted;
  endRow();
  return { rows, closed };
}
function readColumns2(content, columns) {
  const text = content.replace(/^\uFEFF/, "");
  const is = (cell, column) => cell.trim().toUpperCase() === column;
  for (const separator of [",", ";", "\t", "|"]) {
    const { rows: all, closed } = readCsv(text, separator);
    const at2 = all.findIndex((r) => columns.every((c) => r.some((cell) => is(cell, c))));
    if (at2 === -1)
      continue;
    const header = all[at2];
    const order = columns.map((c) => header.findIndex((cell) => is(cell, c)));
    const rows = all.slice(at2 + 1);
    return { rows: rows.map((r) => order.map((i) => r[i] ?? "")), uneven: rows.flatMap((r, i) => r.length === header.length ? [] : [i + 1]), closed };
  }
  return;
}
function readRecords(content, required) {
  const text = content.replace(/^\uFEFF/, "");
  for (const separator of [",", ";", "\t", "|"]) {
    const { rows: all, closed } = readCsv(text, separator);
    const names = (row) => row.map((c) => c.trim().toUpperCase());
    const at2 = all.findIndex((r) => required.every((some) => names(r).some((n) => some.includes(n))));
    if (at2 === -1)
      continue;
    const header = names(all[at2]);
    const rows = all.slice(at2 + 1);
    return { rows: rows.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()]))), uneven: rows.flatMap((r, i) => r.length === header.length ? [] : [i + 1]), closed };
  }
  return;
}

// src/reconcile/report.ts
var STATES = ["different", "not-compared", "outdated", "matched"];
var EXIT_CODE = { matched: 0, different: 1, "not-compared": 2, outdated: 2 };
var worst = (states) => STATES.find((s) => states.includes(s)) ?? "matched";
var count = (n, what) => `${n.toLocaleString("en-US")} ${what}${n === 1 ? "" : "s"}`;
var TITLE = {
  matched: "MATCHED: everything was compared, and nothing is different without an approval.",
  different: "DIFFERENT: there are differences without a decision.",
  outdated: "OUTDATED: everything matched once, but data was loaded or the mapping changed since, or an approval is open again.",
  "not-compared": "NOT COMPLETE: no difference without a decision was found, but not everything was compared."
};
function renderReport(report) {
  const lines = [];
  const section = (title, items) => {
    if (items.length > 0)
      lines.push("", `## ${title}`, "", ...items);
  };
  const tables = report.groups.flatMap((g) => g.tables);
  lines.push("# Reconciliation", "", TITLE[report.state], "");
  lines.push(`- Tables: ${tables.filter((t) => t.state === "matched").length} of ${tables.length} matched`);
  lines.push(`- Compared: ${report.comparedAt}${report.cutOff ? `, data as of ${report.cutOff}` : ""}`);
  lines.push(`- Mapping: ${report.mapping.file} (${report.mapping.sha})`);
  section("Differences", report.differences.map((d) => `- **${d.id}** ${d.object}${d.column ? `.${d.column}` : ""}: ${d.what} [${d.kind}]`));
  section("Not compared", report.notCompared.map((n) => `- ${n.object}: ${n.because}`));
  section("Tables", report.groups.flatMap((g) => [
    `- Group ${g.name}: ${g.state}`,
    ...g.tables.flatMap((t) => [`  - ${t.table} -> ${t.to}: ${t.state} (depth: ${t.depth})`, ...t.checks.map((c) => `    - ${c.check}: ${c.state}. ${c.detail}`)]),
    ...g.checks.map((c) => `  - ${c.check}: ${c.state}. ${c.detail}`)
  ]));
  section("Expected differences", report.expected.map((e) => `- ${e.table}, ${e.id}: ${count(e.rows, "row")} of ${e.of.toLocaleString("en-US")}${e.atMost ? `, at most ${e.atMost}` : ""}. ${e.because} (${e.approvedBy ?? "not approved"})`));
  section("Left out on purpose", report.outOfScope.map((o) => `- ${o.object}: ${o.because} (${o.approvedBy})`));
  section("Notes", report.notes.map((n) => `- ${n}`));
  return `${lines.map(printable).join(`
`)}
`;
}

// src/reconcile/sql.ts
var DIGITS = 12;
var HEX = "X".repeat(DIGITS);
var bars = (parts, between = " ") => parts.join(`${between}|| `);
var ISO_FF6 = { date: "YYYY-MM-DD", timestamp: "YYYY-MM-DD HH24:MI:SS.FF6" };
var ISO_US = { date: "YYYY-MM-DD", timestamp: "YYYY-MM-DD HH24:MI:SS.US" };
var isoSlice = (size) => "YYYY-MM-DD".slice(0, dateLength(size));
var PERCENT_SLICES = { year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" };
var textWith = (formats, format, plain) => (c, type) => type === "char" ? `RTRIM(${plain(c)})` : formats[type] ? format(c, formats[type]) : plain(c);
var exact = (text) => `CONVERT(${text} USING utf8mb4) COLLATE utf8mb4_0900_bin`;
var DIALECTS = {
  oracle: {
    text: (c, type) => type === "char" ? `RTRIM(${c})` : ISO_FF6[type] ? `TO_CHAR(${c}, '${ISO_FF6[type]}')` : `TO_CHAR(${c})`,
    slice: (c, size) => `TO_CHAR(${c}, '${isoSlice(size)}')`,
    number: (e) => `TO_CHAR(${e}, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''')`,
    concat: bars,
    length: (t) => `TO_CHAR(LENGTH(${t}))`,
    checksum: (t) => `SUM(TO_NUMBER(SUBSTR(RAWTOHEX(STANDARD_HASH(CONVERT(${t}, 'AL32UTF8'), 'MD5')), 1, ${DIGITS}), '${HEX}'))`,
    noTable: " FROM DUAL"
  },
  snowflake: {
    text: (c, type) => type === "char" ? `RTRIM(${c})` : ISO_FF6[type] ? `TO_VARCHAR(${c}, '${ISO_FF6[type]}')` : `TO_VARCHAR(${c})`,
    slice: (c, size) => `TO_CHAR(${c}, '${isoSlice(size)}')`,
    number: (e) => `COALESCE(TO_VARCHAR(${e}), '')`,
    concat: bars,
    length: (t) => `TO_VARCHAR(LENGTH(${t}))`,
    checksum: (t) => `SUM(TO_NUMBER(UPPER(SUBSTR(MD5(${t}), 1, ${DIGITS})), '${HEX}'))`,
    noTable: ""
  },
  postgres: {
    text: textWith(ISO_US, (c, format) => `TO_CHAR(${c}, '${format}')`, (c) => `CAST(${c} AS text)`),
    slice: (c, size) => `TO_CHAR(${c}, '${isoSlice(size)}')`,
    number: (e) => `COALESCE(CAST(${e} AS text), '')`,
    concat: bars,
    length: (t) => `CAST(LENGTH(${t}) AS text)`,
    checksum: (t) => `SUM(('x' || SUBSTR(MD5(CONVERT_TO(${t}, 'UTF8')), 1, ${DIGITS}))::bit(${DIGITS * 4})::bigint)`,
    noTable: ""
  },
  mysql: {
    text: (c, type) => exact(textWith({ date: "%Y-%m-%d", timestamp: "%Y-%m-%d %H:%i:%s.%f" }, (x, format) => `DATE_FORMAT(${x}, '${format}')`, (x) => x)(c, type)),
    slice: (c, size) => exact(`DATE_FORMAT(${c}, '${PERCENT_SLICES[size]}')`),
    number: (e) => `COALESCE(CAST(${e} AS CHAR), '')`,
    concat: (parts, between = " ") => `CONCAT(${parts.join(`,${between}`)})`,
    length: (t) => `CAST(CHAR_LENGTH(${t}) AS CHAR)`,
    checksum: (t) => `SUM(CAST(CONV(SUBSTRING(MD5(CONVERT(${t} USING utf8mb4)), 1, ${DIGITS}), 16, 10) AS DECIMAL(38, 0)))`,
    noTable: ""
  },
  duckdb: {
    text: textWith({ date: "%Y-%m-%d", timestamp: "%Y-%m-%d %H:%M:%S.%f" }, (c, format) => `STRFTIME(CAST(${c} AS TIMESTAMP), '${format}')`, (c) => `CAST(${c} AS VARCHAR)`),
    slice: (c, size) => `STRFTIME(CAST(${c} AS TIMESTAMP), '${PERCENT_SLICES[size]}')`,
    number: (e) => `COALESCE(CAST(${e} AS VARCHAR), '')`,
    concat: bars,
    length: (t) => `CAST(LENGTH(${t}) AS VARCHAR)`,
    checksum: (t) => `SUM(CAST(('0x' || SUBSTR(MD5(${t}), 1, ${DIGITS})) AS UBIGINT))`,
    noTable: ""
  }
};
var quoteText = (text) => `'${text.replaceAll("'", "''")}'`;
var keyText = (columns, sql) => {
  const parts = columns.map((c) => `CASE WHEN ${c} IS NULL THEN 'N' ELSE ${sql.concat(["'V'", sql.length(c), "':'", c])} END`);
  return parts.length === 1 ? parts[0] : sql.concat(parts.flatMap((p, i) => i > 0 ? ["'|'", p] : [p]), `
    `);
};
var where = (only) => only ? ` WHERE (
${only.replace(/\n\s*\n/g, `
`).trim()}
)` : "";
var brokenRows = (child, parent) => ` FROM ${child.table} C${where(child.only) || " WHERE 1 = 1"} AND C.${child.column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${parent.table} P${where(parent.only) || " WHERE 1 = 1"} AND P.${parent.column} = C.${child.column})`;
var DONE = "__done__";
var DONE_RESULT = "ok=1";
function select(check, which, mapping) {
  const engine = mapping[which].engine;
  const sql = DIALECTS[engine];
  const isWithOracle = mapping.source.engine === "oracle" || mapping.target.engine === "oracle";
  const text = (column2, type) => isWithOracle && engine !== "oracle" ? `NULLIF(${sql.text(column2, type)}, '')` : sql.text(column2, type);
  const name = (parts) => quoteName(parts, engine);
  const measure = (label, expression) => sql.concat([`'${label}='`, sql.number(expression)]);
  const together = (measures) => measures.length === 1 ? measures[0] : sql.concat(measures, `
  `);
  const row = (part, result, rest) => `SELECT ${quoteText(check.id)} AS CHECK_ID,
  ${part} AS PART,
  ${result} AS RESULT
 ${rest}`;
  if (check.kind === "figure") {
    const query = (which === "source" ? check.figure.sourceSql : check.figure.targetSql).replace(/\n\s*\n/g, `
`);
    return row(text("PART", "text"), measure("value", "RESULT"), ` FROM (
${query}
) FIGURE`);
  }
  if (check.kind === "relation") {
    const { child, parent } = check.relation;
    const [c, p] = [sideOf(child.table, which, mapping), sideOf(parent.table, which, mapping)];
    return row("''", measure("broken", "COUNT(*)"), brokenRows({ table: name(c.name), column: name([c.column(child.column)]), only: c.onlyRows }, { table: name(p.name), column: name([p.column(parent.column)]), only: p.onlyRows }));
  }
  const side = sideOf(check.table, which, mapping);
  const column = (c) => name([side.column(c)]);
  const all = ` FROM ${name(side.name)}`;
  const from = `${all}${where(side.onlyRows)}`;
  const rows = measure("rows", "COUNT(*)");
  if (check.kind === "left-out")
    return row("''", rows, all);
  const each = (by, measures) => {
    const part = `COALESCE(${by}, '${NO_VALUE}')`;
    return row(part, together(measures), `${from} GROUP BY ${engine === "mysql" ? part : by}`);
  };
  if (check.kind === "counts") {
    const { key, slices } = check.table;
    const measures = [rows, ...key.length > 0 ? [measure(";keys", sql.checksum(keyText(key.map((k) => text(column(k.column), k.type)), sql)))] : []];
    return slices ? each(sql.slice(column(slices.by), slices.size), measures) : row("''", together(measures), from);
  }
  const { total } = check;
  return each(total.size ? sql.slice(column(total.by), total.size) : text(column(total.by), "text"), [rows, ...total.sum.map((s, i) => measure(`;sum${i + 1}`, `SUM(${column(s)})`))]);
}
var END = "end";
var NOTHING = "-";
var RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
var writeTracking = (sha, group, side, { run, cutOff }) => run || cutOff ? [sha, group, side, run ?? NOTHING, cutOff ?? NOTHING].join("/") : sha;
function readTracking(text) {
  const [sha = "", group, side, run, cutOff, ...rest] = text.split("/");
  if (group === undefined)
    return { sha, tracked: false };
  const given = (part) => part === undefined || part === NOTHING ? undefined : part;
  const ours = rest.length === 0 && cutOff !== undefined && (run === NOTHING || RUN_ID.test(run)) && (cutOff === NOTHING || readMoment(cutOff) !== undefined);
  return { sha: ours ? sha : "", tracked: true, group, side, run: given(run), cutOff: given(cutOff) };
}
function writeSql(mapping, group, which, tracking = {}) {
  const engine = mapping[which].engine;
  const { noTable } = DIALECTS[engine];
  const checks = checksOf(group);
  const what = (c) => c.kind === "relation" ? c.relation.label : c.kind === "figure" ? c.figure.name : c.table.label;
  return `-- ${group.name}: the ${which} (${engine}), for the mapping ${mapping.sha}.
-- It only reads. Save the whole result as CSV with its header, as ${group.name}.${which}.csv.
-- The last line has to be '${END}'. Without it, the client has cut the result off.
${engine === "mysql" ? `-- It needs MySQL 8.0.17 or newer.
` : ""}${tracking.run ? `-- Run ${printable(tracking.run)}.
` : ""}${tracking.cutOff ? `-- Read the database as of ${printable(tracking.cutOff)}: with a query as of that moment, a copy that stands still, or while nothing is written.
` : ""}SELECT CHECK_ID, PART, RESULT FROM (
${checks.map((c) => `-- ${c.kind}: ${printable(what(c))}
${select(c, which, mapping)}
UNION ALL
SELECT ${quoteText(c.id)} AS CHECK_ID, '${DONE}' AS PART, '${DONE_RESULT}' AS RESULT${noTable}`).join(`
UNION ALL
`)}
UNION ALL
SELECT '${END}' AS CHECK_ID, '' AS PART, ${quoteText(writeTracking(mapping.sha, group.name, which, tracking))} AS RESULT${noTable}
) MEASURED
ORDER BY CASE WHEN CHECK_ID = '${END}' THEN 1 ELSE 0 END, CHECK_ID, PART;
`;
}

// src/reconcile/inventory.ts
var isTableLike = (kind) => kind === "table" || kind === "view" || kind === "materialized_view";
var FIELDS = ["ITEM", "OWNER", "OBJECT_NAME", "KIND", "PART", "POS", "DETAIL", "REF_OWNER", "REF_NAME", "REF_PART", "REF_KIND"];
var END2 = "end";
var schemaToken = (schemas) => [...schemas].sort().map(encodeURIComponent).join(",");
var DYNAMIC_ORACLE = "(^|[^A-Z0-9_$#])(EXECUTE[[:space:]]+IMMEDIATE|EXECUTE[[:space:]]*$|DBMS_SQL)([^A-Z0-9_$#]|$)";
var DYNAMIC = /(?:^|[^A-Z0-9_$#])(?:EXECUTE\s+IMMEDIATE|DBMS_SQL)(?:[^A-Z0-9_$#]|$)/i;
var NOT_LISTED = ["INDEX", "INDEX PARTITION", "INDEX SUBPARTITION", "TABLE PARTITION", "TABLE SUBPARTITION", "LOB", "LOB PARTITION", "LOB SUBPARTITION", "JOB", "DATABASE LINK"];
var SYSTEM_OWNERS = ["SYS", "SYSTEM", "PUBLIC"];
var DYNAMIC_POSTGRES = "(^|[^a-z0-9_$])execute([^a-z0-9_$]|$)";
var DYNAMIC_MYSQL = "(^|[^a-z0-9_$])prepare([^a-z0-9_$]|$)";
function postgresDictionary(owners) {
  const text = (e) => `CAST(${e} AS text)`;
  const kindOf = (c) => `CASE ${c}.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END`;
  const inSchemas = (n) => `${n}.nspname IN (${owners})`;
  const tables = "pg_catalog.pg_class C JOIN pg_catalog.pg_namespace N ON N.oid = C.relnamespace";
  const withRows = "C.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT C.relispartition";
  const notOfExtension = (oid, catalog) => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend E WHERE E.classid = 'pg_catalog.${catalog}'::regclass AND E.objid = ${oid} AND E.deptype = 'e')`;
  return {
    position: "CAST(COALESCE(NULLIF(POS, ''), '0') AS integer)",
    notes: ["PostgreSQL does not know which tables a function reads, or which jobs run outside of it. Add that with 'reconcile lineage --manual'.", "Objects of extensions are not listed."],
    items: [
      { item: "object", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: kindOf("C") }, from: `${tables} WHERE ${inSchemas("N")} AND C.relkind IN ('r', 'p', 'f', 'v', 'm', 'S') AND NOT C.relispartition AND ${notOfExtension("C.oid", "pg_class")}` },
      { item: "object", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("P.proname"), KIND: "CASE P.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END" }, from: `pg_catalog.pg_proc P JOIN pg_catalog.pg_namespace N ON N.oid = P.pronamespace WHERE ${inSchemas("N")} AND ${notOfExtension("P.oid", "pg_proc")}`, distinct: true },
      { item: "object", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("T.tgname"), KIND: "'TRIGGER'" }, from: `pg_catalog.pg_trigger T JOIN pg_catalog.pg_class C ON C.oid = T.tgrelid JOIN pg_catalog.pg_namespace N ON N.oid = C.relnamespace WHERE ${inSchemas("N")} AND NOT T.tgisinternal`, distinct: true },
      { item: "column", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: "pg_catalog.format_type(A.atttypid, A.atttypmod)", PART: text("A.attname"), POS: text("A.attnum"), DETAIL: "CASE WHEN A.attnotnull THEN 'N' ELSE 'Y' END" }, from: `${tables} JOIN pg_catalog.pg_attribute A ON A.attrelid = C.oid WHERE ${inSchemas("N")} AND ${withRows} AND A.attnum > 0 AND NOT A.attisdropped` },
      {
        item: "key",
        values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: "CASE K.contype WHEN 'p' THEN 'P' WHEN 'u' THEN 'U' ELSE 'R' END", PART: text("A.attname"), POS: text("X.pos"), DETAIL: text("K.conname"), REF_OWNER: `COALESCE(${text("RN.nspname")}, '')`, REF_NAME: `COALESCE(${text("RC.relname")}, '')`, REF_PART: `COALESCE(${text("RA.attname")}, '')` },
        from: `${tables} JOIN pg_catalog.pg_constraint K ON K.conrelid = C.oid AND K.contype IN ('p', 'u', 'f')
 CROSS JOIN LATERAL unnest(K.conkey) WITH ORDINALITY AS X(attnum, pos)
 JOIN pg_catalog.pg_attribute A ON A.attrelid = C.oid AND A.attnum = X.attnum
 LEFT JOIN pg_catalog.pg_class RC ON RC.oid = K.confrelid
 LEFT JOIN pg_catalog.pg_namespace RN ON RN.oid = RC.relnamespace
 LEFT JOIN pg_catalog.pg_attribute RA ON RA.attrelid = K.confrelid AND RA.attnum = K.confkey[X.pos]
 WHERE ${inSchemas("N")} AND NOT C.relispartition`
      },
      {
        item: "dependency",
        values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: kindOf("C"), REF_OWNER: text("RN.nspname"), REF_NAME: text("RC.relname"), REF_KIND: kindOf("RC") },
        from: `${tables} JOIN pg_catalog.pg_rewrite R ON R.ev_class = C.oid
 JOIN pg_catalog.pg_depend D ON D.classid = 'pg_catalog.pg_rewrite'::regclass AND D.objid = R.oid AND D.refclassid = 'pg_catalog.pg_class'::regclass AND D.refobjid <> C.oid
 JOIN pg_catalog.pg_class RC ON RC.oid = D.refobjid
 JOIN pg_catalog.pg_namespace RN ON RN.oid = RC.relnamespace
 WHERE (${inSchemas("N")} OR ${inSchemas("RN")}) AND RN.nspname NOT IN ('pg_catalog', 'information_schema')`,
        distinct: true
      },
      {
        item: "dependency",
        values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: kindOf("C"), REF_OWNER: text("RN.nspname"), REF_NAME: text("RP.proname"), REF_KIND: "'FUNCTION'" },
        from: `${tables} JOIN pg_catalog.pg_rewrite R ON R.ev_class = C.oid
 JOIN pg_catalog.pg_depend D ON D.classid = 'pg_catalog.pg_rewrite'::regclass AND D.objid = R.oid AND D.refclassid = 'pg_catalog.pg_proc'::regclass
 JOIN pg_catalog.pg_proc RP ON RP.oid = D.refobjid
 JOIN pg_catalog.pg_namespace RN ON RN.oid = RP.pronamespace
 WHERE (${inSchemas("N")} OR ${inSchemas("RN")}) AND RN.nspname NOT IN ('pg_catalog', 'information_schema')`,
        distinct: true
      },
      { item: "dependency", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("T.tgname"), KIND: "'TRIGGER'", REF_OWNER: text("N.nspname"), REF_NAME: text("C.relname"), REF_KIND: kindOf("C") }, from: `${tables} JOIN pg_catalog.pg_trigger T ON T.tgrelid = C.oid WHERE ${inSchemas("N")} AND NOT T.tgisinternal`, distinct: true },
      { item: "dynamic", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("P.proname"), KIND: "CASE P.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END" }, from: `pg_catalog.pg_proc P JOIN pg_catalog.pg_namespace N ON N.oid = P.pronamespace WHERE ${inSchemas("N")} AND P.prosrc ~* ${quoteText(DYNAMIC_POSTGRES)} AND ${notOfExtension("P.oid", "pg_proc")}`, distinct: true },
      { item: "link", values: { OWNER: "'PUBLIC'", OBJECT_NAME: text("S.srvname"), KIND: "'DATABASE LINK'" }, from: "pg_catalog.pg_foreign_server S" },
      { item: "right", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: "'GRANT'" }, from: `${tables} WHERE ${inSchemas("N")} AND ${withRows} AND C.relacl IS NOT NULL` },
      { item: "right", values: { OWNER: text("N.nspname"), OBJECT_NAME: text("C.relname"), KIND: "'POLICY'" }, from: `${tables} JOIN pg_catalog.pg_policy Y ON Y.polrelid = C.oid WHERE ${inSchemas("N")}`, distinct: true }
    ]
  };
}
function mysqlDictionary(owners) {
  const text = (e) => `CONVERT(${e} USING utf8mb4) COLLATE utf8mb4_0900_bin`;
  const from = (table, alias, schema = "TABLE_SCHEMA") => `information_schema.${table} ${alias} WHERE ${alias}.${schema} IN (${owners})`;
  const kind = (type) => text(`CASE ${type} WHEN 'BASE TABLE' THEN 'TABLE' ELSE 'VIEW' END`);
  return {
    position: "CAST(COALESCE(NULLIF(POS, ''), '0') AS UNSIGNED)",
    notes: ["It needs MySQL 8.0.17 or newer.", "MySQL does not know which tables a procedure or a function reads. Add that with 'reconcile lineage --manual'."],
    items: [
      { item: "object", values: { OWNER: text("T.TABLE_SCHEMA"), OBJECT_NAME: text("T.TABLE_NAME"), KIND: kind("T.TABLE_TYPE") }, from: from("TABLES", "T") },
      { item: "object", values: { OWNER: text("R.ROUTINE_SCHEMA"), OBJECT_NAME: text("R.ROUTINE_NAME"), KIND: text("R.ROUTINE_TYPE") }, from: from("ROUTINES", "R", "ROUTINE_SCHEMA") },
      { item: "object", values: { OWNER: text("G.TRIGGER_SCHEMA"), OBJECT_NAME: text("G.TRIGGER_NAME"), KIND: "'TRIGGER'" }, from: from("TRIGGERS", "G", "TRIGGER_SCHEMA") },
      { item: "job", values: { OWNER: text("E.EVENT_SCHEMA"), OBJECT_NAME: text("E.EVENT_NAME"), KIND: "'JOB'" }, from: from("EVENTS", "E", "EVENT_SCHEMA") },
      { item: "column", values: { OWNER: text("C.TABLE_SCHEMA"), OBJECT_NAME: text("C.TABLE_NAME"), KIND: text("C.COLUMN_TYPE"), PART: text("C.COLUMN_NAME"), POS: text("C.ORDINAL_POSITION"), DETAIL: text("CASE C.IS_NULLABLE WHEN 'NO' THEN 'N' ELSE 'Y' END") }, from: from("COLUMNS", "C") },
      {
        item: "key",
        values: { OWNER: text("K.TABLE_SCHEMA"), OBJECT_NAME: text("K.TABLE_NAME"), KIND: text("CASE S.CONSTRAINT_TYPE WHEN 'PRIMARY KEY' THEN 'P' WHEN 'UNIQUE' THEN 'U' ELSE 'R' END"), PART: text("K.COLUMN_NAME"), POS: text("K.ORDINAL_POSITION"), DETAIL: text("K.CONSTRAINT_NAME"), REF_OWNER: text("COALESCE(K.REFERENCED_TABLE_SCHEMA, '')"), REF_NAME: text("COALESCE(K.REFERENCED_TABLE_NAME, '')"), REF_PART: text("COALESCE(K.REFERENCED_COLUMN_NAME, '')") },
        from: `information_schema.KEY_COLUMN_USAGE K
 JOIN information_schema.TABLE_CONSTRAINTS S ON S.CONSTRAINT_SCHEMA = K.CONSTRAINT_SCHEMA AND S.CONSTRAINT_NAME = K.CONSTRAINT_NAME AND S.TABLE_SCHEMA = K.TABLE_SCHEMA AND S.TABLE_NAME = K.TABLE_NAME
 WHERE K.TABLE_SCHEMA IN (${owners}) AND S.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')`
      },
      {
        item: "dependency",
        values: { OWNER: text("U.VIEW_SCHEMA"), OBJECT_NAME: text("U.VIEW_NAME"), KIND: "'VIEW'", REF_OWNER: text("U.TABLE_SCHEMA"), REF_NAME: text("U.TABLE_NAME"), REF_KIND: text("CASE T.TABLE_TYPE WHEN 'BASE TABLE' THEN 'TABLE' WHEN 'VIEW' THEN 'VIEW' ELSE '' END") },
        from: `information_schema.VIEW_TABLE_USAGE U
 LEFT JOIN information_schema.TABLES T ON T.TABLE_SCHEMA = U.TABLE_SCHEMA AND T.TABLE_NAME = U.TABLE_NAME
 WHERE U.VIEW_SCHEMA IN (${owners}) OR U.TABLE_SCHEMA IN (${owners})`
      },
      { item: "dependency", values: { OWNER: text("F.TABLE_SCHEMA"), OBJECT_NAME: text("F.TABLE_NAME"), KIND: "'VIEW'", REF_OWNER: text("F.SPECIFIC_SCHEMA"), REF_NAME: text("F.SPECIFIC_NAME"), REF_KIND: "'FUNCTION'" }, from: from("VIEW_ROUTINE_USAGE", "F") },
      { item: "dependency", values: { OWNER: text("G.TRIGGER_SCHEMA"), OBJECT_NAME: text("G.TRIGGER_NAME"), KIND: "'TRIGGER'", REF_OWNER: text("G.EVENT_OBJECT_SCHEMA"), REF_NAME: text("G.EVENT_OBJECT_TABLE"), REF_KIND: "'TABLE'" }, from: from("TRIGGERS", "G", "TRIGGER_SCHEMA") },
      { item: "dynamic", values: { OWNER: text("R.ROUTINE_SCHEMA"), OBJECT_NAME: text("R.ROUTINE_NAME"), KIND: text("R.ROUTINE_TYPE") }, from: `${from("ROUTINES", "R", "ROUTINE_SCHEMA")} AND REGEXP_LIKE(R.ROUTINE_DEFINITION, ${quoteText(DYNAMIC_MYSQL)}, 'i')` },
      { item: "right", values: { OWNER: text("P.TABLE_SCHEMA"), OBJECT_NAME: text("P.TABLE_NAME"), KIND: "'GRANT'" }, from: from("TABLE_PRIVILEGES", "P"), distinct: true }
    ]
  };
}
function duckdbDictionary(owners) {
  const inSchemas = "database_name = CURRENT_DATABASE() AND TRANSLATE(schema_name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN";
  const key = (type, kind, extra = {}) => ({
    item: "key",
    values: { OWNER: "K.schema_name", OBJECT_NAME: "K.table_name", KIND: `'${kind}'`, PART: "K.constraint_column_names[K.pos]", POS: "CAST(K.pos AS VARCHAR)", DETAIL: "CAST(K.constraint_index AS VARCHAR)", ...extra },
    from: `(SELECT *, UNNEST(GENERATE_SERIES(1, LEN(constraint_column_names))) AS pos FROM duckdb_constraints() WHERE ${inSchemas} (${owners}) AND constraint_type = '${type}') K`
  });
  return {
    position: "CAST(COALESCE(NULLIF(POS, ''), '0') AS INTEGER)",
    notes: ["It needs DuckDB 1.2 or newer.", "DuckDB does not know which tables a view or a macro reads. Add that with 'reconcile lineage --manual'."],
    items: [
      { item: "object", values: { OWNER: "schema_name", OBJECT_NAME: "table_name", KIND: "'TABLE'" }, from: `duckdb_tables() WHERE ${inSchemas} (${owners}) AND NOT internal` },
      { item: "object", values: { OWNER: "schema_name", OBJECT_NAME: "view_name", KIND: "'VIEW'" }, from: `duckdb_views() WHERE ${inSchemas} (${owners}) AND NOT internal` },
      { item: "object", values: { OWNER: "schema_name", OBJECT_NAME: "sequence_name", KIND: "'SEQUENCE'" }, from: `duckdb_sequences() WHERE ${inSchemas} (${owners})` },
      { item: "object", values: { OWNER: "schema_name", OBJECT_NAME: "function_name", KIND: "'FUNCTION'" }, from: `duckdb_functions() WHERE ${inSchemas} (${owners}) AND NOT internal`, distinct: true },
      { item: "column", values: { OWNER: "schema_name", OBJECT_NAME: "table_name", KIND: "data_type", PART: "column_name", POS: "CAST(column_index AS VARCHAR)", DETAIL: "CASE WHEN is_nullable THEN 'Y' ELSE 'N' END" }, from: `duckdb_columns() WHERE ${inSchemas} (${owners}) AND NOT internal` },
      key("PRIMARY KEY", "P"),
      key("UNIQUE", "U"),
      key("FOREIGN KEY", "R", { REF_OWNER: "K.schema_name", REF_NAME: "COALESCE(K.referenced_table, '')", REF_PART: "COALESCE(K.referenced_column_names[K.pos], '')" })
    ]
  };
}
function snowflakeDictionary(owners) {
  const from = (view, alias, schema) => `INFORMATION_SCHEMA.${view} ${alias} WHERE ${alias}.${schema} IN (${owners})`;
  return {
    position: "TO_NUMBER(COALESCE(NULLIF(POS, ''), '0'))",
    notes: [
      "It reads INFORMATION_SCHEMA of the current database. Run USE DATABASE first.",
      "Snowflake shows the columns of a key, who reads what, and tasks only elsewhere. Write the keys into the mapping, and add the rest with 'reconcile lineage'."
    ],
    items: [
      { item: "object", values: { OWNER: "T.TABLE_SCHEMA", OBJECT_NAME: "T.TABLE_NAME", KIND: "CASE T.TABLE_TYPE WHEN 'VIEW' THEN 'VIEW' WHEN 'MATERIALIZED VIEW' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END" }, from: from("TABLES", "T", "TABLE_SCHEMA") },
      { item: "object", values: { OWNER: "P.PROCEDURE_SCHEMA", OBJECT_NAME: "P.PROCEDURE_NAME", KIND: "'PROCEDURE'" }, from: from("PROCEDURES", "P", "PROCEDURE_SCHEMA"), distinct: true },
      { item: "object", values: { OWNER: "F.FUNCTION_SCHEMA", OBJECT_NAME: "F.FUNCTION_NAME", KIND: "'FUNCTION'" }, from: from("FUNCTIONS", "F", "FUNCTION_SCHEMA"), distinct: true },
      { item: "object", values: { OWNER: "S.SEQUENCE_SCHEMA", OBJECT_NAME: "S.SEQUENCE_NAME", KIND: "'SEQUENCE'" }, from: from("SEQUENCES", "S", "SEQUENCE_SCHEMA") },
      { item: "column", values: { OWNER: "C.TABLE_SCHEMA", OBJECT_NAME: "C.TABLE_NAME", KIND: "C.DATA_TYPE", PART: "C.COLUMN_NAME", POS: "TO_VARCHAR(C.ORDINAL_POSITION)", DETAIL: "CASE C.IS_NULLABLE WHEN 'NO' THEN 'N' ELSE 'Y' END" }, from: from("COLUMNS", "C", "TABLE_SCHEMA") },
      { item: "dynamic", values: { OWNER: "P.PROCEDURE_SCHEMA", OBJECT_NAME: "P.PROCEDURE_NAME", KIND: "'PROCEDURE'" }, from: `${from("PROCEDURES", "P", "PROCEDURE_SCHEMA")} AND (P.PROCEDURE_LANGUAGE <> 'SQL' OR REGEXP_INSTR(P.PROCEDURE_DEFINITION, 'EXECUTE\\\\s+IMMEDIATE', 1, 1, 0, 'i') > 0)`, distinct: true },
      { item: "right", values: { OWNER: "G.OBJECT_SCHEMA", OBJECT_NAME: "G.OBJECT_NAME", KIND: "'GRANT'" }, from: `${from("OBJECT_PRIVILEGES", "G", "OBJECT_SCHEMA")} AND G.OBJECT_TYPE IN ('TABLE', 'VIEW') AND G.PRIVILEGE_TYPE <> 'OWNERSHIP'`, distinct: true }
    ]
  };
}
var DATABASE_NAMES = { oracle: "Oracle", postgres: "PostgreSQL", mysql: "MySQL", duckdb: "DuckDB", snowflake: "Snowflake" };
var nameText = (name, engine) => engine === "mysql" && name.includes("\\") ? `CONVERT(X'${Buffer.from(name, "utf8").toString("hex")}' USING utf8mb4)` : quoteText(name);
function writeInventorySql(schemas, engine = "oracle") {
  if (schemas.length === 0)
    throw new InputError("The list needs at least one schema: 'source.schemas' in the mapping, or --schemas.");
  if (engine === "oracle")
    return writeOracleInventorySql(schemas);
  const foldedSchemas = engine === "duckdb" ? [...new Set(schemas.map(asciiLower))] : schemas;
  const owners = [...foldedSchemas].sort().map((s) => nameText(s, engine)).join(", ");
  const { items, position, notes } = { postgres: postgresDictionary, mysql: mysqlDictionary, duckdb: duckdbDictionary, snowflake: snowflakeDictionary }[engine](owners);
  const select2 = ({ item, values, from, distinct }) => `SELECT ${distinct ? "DISTINCT " : ""}${FIELDS.map((f) => `${f === "ITEM" ? quoteText(item) : values[f] ?? "''"} AS ${f}`).join(`,
  `)}${from ? `
 FROM ${from}` : ""}`;
  const end = { item: END2, values: { DETAIL: quoteText(`${engine}:${schemaToken(schemas)}`), ...engine === "mysql" ? {} : { REF_OWNER: "CURRENT_DATABASE()" } } };
  return `-- All objects of ${printable(schemas.join(", "))}, for 'reconcile inventory'.
-- It only reads the dictionary of ${DATABASE_NAMES[engine]}, never a table and never the code of a procedure.
-- It shows what this user may see. Run it as a user who may see everything in these schemas.
${notes.map((n) => `-- ${n}
`).join("")}-- Save the whole result as CSV with its header. The last line has to be '${END2}'.
SELECT ${FIELDS.join(", ")} FROM (
${[...items, end].map(select2).join(`
UNION ALL
`)}
) INVENTORY
ORDER BY CASE WHEN ITEM = '${END2}' THEN 1 ELSE 0 END, ITEM, OWNER, OBJECT_NAME, KIND, DETAIL, ${position}, PART;
`;
}
function writeOracleInventorySql(schemas) {
  const list = (texts) => texts.map(quoteText).join(", ");
  const owners = list([...schemas].sort());
  const select2 = (item, values, rest, distinct = false) => `SELECT ${distinct ? "DISTINCT " : ""}${FIELDS.map((f) => `${f === "ITEM" ? quoteText(item) : values[f] ?? "''"} AS ${f}`).join(`,
  `)}
 ${rest}`;
  const parts = [
    select2("object", { OWNER: "OWNER", OBJECT_NAME: "OBJECT_NAME", KIND: "OBJECT_TYPE" }, `FROM ALL_OBJECTS WHERE OWNER IN (${owners}) AND OBJECT_TYPE NOT IN (${list(NOT_LISTED)})`, true),
    select2("column", { OWNER: "OWNER", OBJECT_NAME: "TABLE_NAME", KIND: "DATA_TYPE", PART: "COLUMN_NAME", POS: "TO_CHAR(COLUMN_ID)", DETAIL: "NULLABLE" }, `FROM ALL_TAB_COLUMNS WHERE OWNER IN (${owners})`),
    select2("key", { OWNER: "C.OWNER", OBJECT_NAME: "C.TABLE_NAME", KIND: "C.CONSTRAINT_TYPE", PART: "K.COLUMN_NAME", POS: "TO_CHAR(K.POSITION)", DETAIL: "C.CONSTRAINT_NAME", REF_OWNER: "P.OWNER", REF_NAME: "P.TABLE_NAME", REF_PART: "P.COLUMN_NAME" }, `FROM ALL_CONSTRAINTS C
 JOIN ALL_CONS_COLUMNS K ON K.OWNER = C.OWNER AND K.CONSTRAINT_NAME = C.CONSTRAINT_NAME AND K.TABLE_NAME = C.TABLE_NAME
 LEFT JOIN ALL_CONS_COLUMNS P ON P.OWNER = C.R_OWNER AND P.CONSTRAINT_NAME = C.R_CONSTRAINT_NAME AND P.POSITION = K.POSITION
 WHERE C.OWNER IN (${owners}) AND (C.CONSTRAINT_TYPE = 'R' OR (C.CONSTRAINT_TYPE IN ('P', 'U') AND C.STATUS = 'ENABLED'))`),
    select2("dependency", { OWNER: "OWNER", OBJECT_NAME: "NAME", KIND: "TYPE", REF_OWNER: "REFERENCED_OWNER", REF_NAME: "REFERENCED_NAME", REF_PART: "REFERENCED_LINK_NAME", REF_KIND: "REFERENCED_TYPE" }, `FROM ALL_DEPENDENCIES WHERE (OWNER IN (${owners}) OR REFERENCED_OWNER IN (${owners})) AND REFERENCED_OWNER NOT IN (${list(SYSTEM_OWNERS)})`),
    select2("dynamic", { OWNER: "OWNER", OBJECT_NAME: "NAME", KIND: "TYPE" }, `FROM ALL_SOURCE WHERE OWNER IN (${owners}) AND REGEXP_LIKE(TEXT, ${quoteText(DYNAMIC_ORACLE)}, 'i')`, true),
    select2("link", { OWNER: "OWNER", OBJECT_NAME: "DB_LINK", KIND: "'DATABASE LINK'" }, `FROM ALL_DB_LINKS WHERE OWNER IN (${list([...new Set([...schemas, "PUBLIC"])].sort())})`),
    select2("job", { OWNER: "OWNER", OBJECT_NAME: "JOB_NAME", KIND: "'JOB'" }, `FROM ALL_SCHEDULER_JOBS WHERE OWNER IN (${owners})`),
    select2("right", { OWNER: "TABLE_SCHEMA", OBJECT_NAME: "TABLE_NAME", KIND: "'GRANT'" }, `FROM ALL_TAB_PRIVS WHERE TABLE_SCHEMA IN (${owners})`, true),
    select2("right", { OWNER: "OBJECT_OWNER", OBJECT_NAME: "OBJECT_NAME", KIND: "'POLICY'" }, `FROM ALL_POLICIES WHERE OBJECT_OWNER IN (${owners})`, true),
    select2(END2, { DETAIL: quoteText(schemaToken(schemas)) }, "FROM DUAL")
  ];
  return `-- All objects of ${printable(schemas.join(", "))}, for 'reconcile inventory'.
-- It only reads the dictionary of Oracle, never a table and never the code of a procedure.
-- It shows what this user may see. Run it as a user who may see everything in these schemas.
-- Save the whole result as CSV with its header. The last line has to be '${END2}'.
SELECT ${FIELDS.join(", ")} FROM (
${parts.join(`
UNION ALL
`)}
) INVENTORY
ORDER BY CASE WHEN ITEM = '${END2}' THEN 1 ELSE 0 END, ITEM, OWNER, OBJECT_NAME, KIND, DETAIL, TO_NUMBER(NVL(POS, '0')), PART;
`;
}
var ORACLE_KINDS = {
  TABLE: "table",
  VIEW: "view",
  "MATERIALIZED VIEW": "materialized_view",
  PROCEDURE: "procedure",
  FUNCTION: "function",
  PACKAGE: "package",
  "PACKAGE BODY": "package",
  TRIGGER: "trigger",
  SEQUENCE: "sequence",
  SYNONYM: "synonym",
  JOB: "job",
  "DATABASE LINK": "db_link"
};
var oracleKind = (type) => ORACLE_KINDS[type.trim().toUpperCase()] ?? "other";
var ITEMS = ["object", "column", "key", "dependency", "dynamic", "link", "job", "right"];
function rowsOfJson(content, what) {
  let value;
  try {
    value = JSON.parse(content);
  } catch {
    throw new InputError(`${what} is not JSON.`);
  }
  const inside = (v, key) => typeof v === "object" && v !== null && (key in v) ? v[key] : undefined;
  const first = inside(value, "results");
  const rows = Array.isArray(value) ? value : inside(value, "rows") ?? inside(Array.isArray(first) ? first[0] : undefined, "items");
  if (!Array.isArray(rows))
    throw new InputError(`${what} has no list of rows.`);
  return rows.map((row, i) => {
    if (typeof row !== "object" || row === null || Array.isArray(row))
      throw new InputError(`${what}: row ${i + 1} is not an object.`);
    const cells = new Map(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v === null || v === undefined ? "" : String(v)]));
    if (!cells.has("ITEM"))
      throw new InputError(`${what}: row ${i + 1} has no ITEM.`);
    return FIELDS.map((f) => cells.get(f) ?? "");
  });
}
function readToken(token) {
  const engine = SERVER_ENGINES.find((e) => token.startsWith(`${e}:`));
  return engine ? { engine, schemas: token.slice(engine.length + 1) } : { engine: "oracle", schemas: token };
}
function parseInventory(content, what, expectedSchemas, expectedEngine = "oracle", expectedDatabase) {
  let rows;
  const malformed = (row) => {
    throw new InputError(`${what} has a line that does not come from our query: number ${row} after the header.`);
  };
  if (/^\uFEFF?\s*[[{]/.test(content))
    rows = rowsOfJson(content, what);
  else {
    const csv = readColumns2(content, FIELDS);
    if (!csv)
      throw new InputError(`${what} has no header with ${FIELDS.join(", ")}. Save the result of 'reconcile inventory-sql' as CSV with its header.`);
    if (!csv.closed)
      throw new InputError(`${what} is not complete: it ends inside a value.`);
    const last = csv.rows.findIndex((r) => r[0].trim() === END2);
    const uneven = csv.uneven.find((n) => last === -1 || n <= last + 1);
    if (uneven !== undefined)
      malformed(uneven);
    rows = csv.rows;
  }
  const read = rows.map((r) => Object.fromEntries(FIELDS.map((f, i) => [f, f === "PART" || f === "OBJECT_NAME" ? r[i] : r[i].trim()])));
  const end = read.findIndex((r) => r.ITEM === END2);
  if (end === -1)
    throw new InputError(`${what} is not complete: the last line is missing. Many clients show only the first lines, so export all of them.`);
  if (read.slice(end + 1).some((r) => r.ITEM === END2 || ITEMS.includes(r.ITEM)))
    throw new InputError(`${what} has lines after its last line. Is it the result of one query?`);
  const { engine, schemas: token } = readToken(read[end].DETAIL);
  if (token === "")
    malformed(end + 1);
  if (expectedEngine !== "any" && engine !== expectedEngine)
    throw new InputError(`${what} is a list of ${DATABASE_NAMES[engine]}, and the source is ${expectedEngine === "sqlite" ? "SQLite" : DATABASE_NAMES[expectedEngine]}. Write the query again and run it.`);
  const database = read[end].REF_OWNER;
  if (expectedDatabase !== undefined) {
    if (!database)
      throw new InputError(`${what} does not say which database it came from, and the mapping requires ${expectedDatabase}. Write the query again and run it.`);
    if (nameKey([database], engine) !== nameKey([expectedDatabase], engine))
      throw new InputError(`${what} is a list of the database ${database}, not of ${expectedDatabase}. Run the query there.`);
  }
  let schemas = [];
  try {
    schemas = token.split(",").map(decodeURIComponent);
  } catch {
    malformed(end + 1);
  }
  const canonicalSchemas = (names) => schemaToken(engine === "duckdb" ? [...new Set(names.map(asciiLower))] : names);
  if (expectedSchemas && canonicalSchemas(expectedSchemas) !== canonicalSchemas(schemas))
    throw new InputError(`${what} is the list of other schemas (${schemas.join(", ")}), not of ${expectedSchemas.join(", ")}. Write the query again and run it.`);
  const allowedSchemaKeys = new Set(schemas.map((s) => nameKey([s], engine)));
  const objects = new Map;
  const keyOf = (name, kind) => JSON.stringify([name, kind]);
  const add2 = (name, kind) => {
    const known = objects.get(keyOf(name, kind));
    if (known)
      return known;
    const object = { name, kind, columns: [], uniqueKeys: [], foreignKeys: [], dynamicSql: false };
    objects.set(keyOf(name, kind), object);
    return object;
  };
  const list = read.slice(0, end);
  for (const [i, r] of list.entries()) {
    if (!ITEMS.includes(r.ITEM) || r.OWNER === "" || r.OBJECT_NAME === "")
      malformed(i + 1);
    if (!["dependency", "link"].includes(r.ITEM) && !allowedSchemaKeys.has(nameKey([r.OWNER], engine)))
      malformed(i + 1);
    const name = [r.OWNER, r.OBJECT_NAME];
    if (r.ITEM === "object" || r.ITEM === "job" || r.ITEM === "link")
      add2(name, oracleKind(r.KIND));
    else if (r.ITEM === "dynamic")
      add2(name, oracleKind(r.KIND)).dynamicSql = true;
    else if (r.ITEM === "right") {
      const right = add2(name, "right");
      right.detail = [...new Set([...right.detail?.split(", ") ?? [], r.KIND === "POLICY" ? "row policy" : "grants"])].sort().join(", ");
    }
  }
  for (const { name, kind } of [...objects.values()])
    if (kind === "materialized_view")
      objects.delete(keyOf(name, "table"));
  const tableOf = (r) => ["table", "materialized_view", "view"].map((k) => objects.get(keyOf([r.OWNER, r.OBJECT_NAME], k))).find((o) => o);
  const position = (r) => Number(r.POS || 0);
  const keys = new Map;
  for (const [i, r] of list.entries()) {
    if (r.ITEM === "column") {
      if (r.PART === "")
        malformed(i + 1);
      tableOf(r)?.columns.push({ name: r.PART, type: r.KIND, nullable: r.DETAIL !== "N" });
    }
    if (r.ITEM === "key") {
      if (!["P", "U", "R"].includes(r.KIND) || r.PART === "")
        malformed(i + 1);
      const id = JSON.stringify([r.OWNER, r.OBJECT_NAME, r.DETAIL]);
      keys.set(id, [...keys.get(id) ?? [], r]);
    }
  }
  for (const rows2 of keys.values()) {
    const sorted = [...rows2].sort((a, b) => position(a) - position(b));
    const [table, first] = [tableOf(sorted[0]), sorted[0]];
    if (!table)
      continue;
    const columns = sorted.map((r) => r.PART);
    if (first.KIND === "P")
      table.primaryKey = columns;
    else if (first.KIND === "U")
      table.uniqueKeys.push(columns);
    else if (first.REF_NAME !== "")
      table.foreignKeys.push({ columns, parent: [first.REF_OWNER, first.REF_NAME], parentColumns: sorted.map((r) => r.REF_PART) });
  }
  const dependencies = list.filter((r) => r.ITEM === "dependency").map((r) => ({ from: [r.REF_OWNER, r.REF_NAME].filter((p) => p !== ""), fromKind: r.REF_KIND, ...r.REF_PART ? { link: r.REF_PART } : {}, to: [r.OWNER, r.OBJECT_NAME], toKind: r.KIND })).filter((d) => d.from.length > 0);
  return { engine, ...database ? { database } : {}, schemas, objects: [...objects.values()], dependencies };
}
function readSqliteInventory(file, workspace) {
  if (!checkPlainFile(file, workspace))
    throw new InputError(`The source '${file}' does not exist.`);
  for (const suffix of ["-wal", "-journal", "-shm"])
    checkPlainFile(`${file}${suffix}`, workspace);
  const db = new Database(file, { readonly: true });
  try {
    const rows = (sql, name) => db.query(sql).all(name);
    const listed = db.query("SELECT type, name, tbl_name AS owner, sql FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name, type").all();
    const dependencies = [];
    const primaryKeyOf = (table) => rows("SELECT name, pk FROM pragma_table_info(?)", table).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    const objects = listed.map(({ type, name, owner, sql }) => {
      const object = { name: [name], kind: type, columns: [], uniqueKeys: [], foreignKeys: [], dynamicSql: type !== "table" && DYNAMIC.test(sql ?? "") };
      if (type === "trigger") {
        dependencies.push({ from: [owner], to: [name], toKind: "trigger" });
        return object;
      }
      try {
        object.columns = rows('SELECT name, type, "notnull", pk FROM pragma_table_info(?)', name).map((c) => ({ name: c.name, type: c.type, nullable: c.notnull === 0 && c.pk === 0 }));
      } catch {
        return object;
      }
      if (type === "view")
        return object;
      const primary = primaryKeyOf(name);
      if (primary.length > 0)
        object.primaryKey = primary;
      for (const index of rows('SELECT name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY name', name)) {
        if (index.unique !== 1 || index.partial === 1 || index.origin === "pk")
          continue;
        const columns = rows("SELECT name FROM pragma_index_info(?) ORDER BY seqno", index.name).map((c) => c.name);
        if (columns.every((c) => c !== null))
          object.uniqueKeys.push(columns);
      }
      const foreign = new Map;
      for (const f of rows('SELECT id, "table", "from", "to" FROM pragma_foreign_key_list(?) ORDER BY id, seq', name))
        foreign.set(f.id, [...foreign.get(f.id) ?? [], f]);
      for (const parts of foreign.values()) {
        const parent = parts[0].table;
        object.foreignKeys.push({ columns: parts.map((p) => p.from), parent: [parent], parentColumns: parts.map((p, i) => p.to ?? primaryKeyOf(parent)[i] ?? "") });
      }
      return object;
    });
    return { engine: "sqlite", schemas: [], objects, dependencies };
  } finally {
    db.close();
  }
}
function objectKey(name, engine, schemas, database) {
  if (engine === "sqlite")
    return nameKey(name.slice(-1), engine);
  if (name.length === 3 && database !== undefined && nameKey([name[0]], engine) === nameKey([database], engine))
    return nameKey(name.slice(1), engine);
  return nameKey(name.length === 1 && schemas.length === 1 ? [schemas[0], ...name] : name, engine);
}
var UNANSWERED = "It uses dynamic SQL, so its lineage is unknown until a person answers what it reads and writes.";
function dynamicThrough(inventory, isAnswered) {
  const key = (name) => objectKey(name, inventory.engine, inventory.schemas, inventory.database);
  const users = new Map;
  for (const { from, to, link } of inventory.dependencies)
    if (!link)
      users.set(key(from), [...users.get(key(from)) ?? [], key(to)]);
  const through = new Map;
  for (const object of inventory.objects) {
    if (!object.dynamicSql || isAnswered(key(object.name)))
      continue;
    const label = showName(object.name, inventory.engine);
    const open = [...users.get(key(object.name)) ?? []];
    while (open.length > 0) {
      const next = open.pop();
      if (through.has(next) || next === key(object.name))
        continue;
      through.set(next, label);
      if (!isAnswered(next))
        open.push(...users.get(next) ?? []);
    }
  }
  return through;
}
function evaluateInventory(mapping, inventory, options = {}) {
  const { engine, schemas } = inventory;
  const database = inventory.database ?? mapping.source.database;
  const key = (name) => objectKey(name, engine, schemas, database);
  const label = (name) => showName(name, engine);
  const objects = [];
  const notes = [];
  const tables = mapping.groups.flatMap((g) => g.tables);
  const ignored = new Set((options.ignore ?? []).map(key));
  const seen = new Set;
  const usedChecks = new Set;
  const checksOf2 = (name) => mapping.manualChecks.filter((m) => key(m.name) === name);
  const isAnswered = (name) => checksOf2(name).some((m) => m.approvedBy) || mapping.outOfScope.some((o) => o.approvedBy && key(o.name) === name);
  const through = dynamicThrough({ ...inventory, ...database === undefined ? {} : { database } }, isAnswered);
  const byHand = (check) => check.approvedBy ? { state: "matched", because: `Checked by hand, and not tested here: ${check.because}`, handChecked: true, approvedBy: check.approvedBy } : { state: "not-compared", because: `Checked by hand (${check.because}), but nobody approved that.` };
  for (const object of [...inventory.objects].sort((a, b) => label(a.name) < label(b.name) ? -1 : label(a.name) > label(b.name) ? 1 : a.kind < b.kind ? -1 : 1)) {
    const own = key(object.name);
    if (ignored.has(own) && !tables.some((t) => key(t.from) === own))
      continue;
    const via = through.get(own);
    const isDynamic = object.dynamicSql || via !== undefined;
    const unanswered = via === undefined || object.dynamicSql ? UNANSWERED : `It uses ${via}, which has dynamic SQL, so its lineage is unknown until a person answers what that reads and writes.`;
    const check = checksOf2(own).filter((m) => m.kind === undefined || m.kind === object.kind || m.kind === "dynamic_sql" && isDynamic).sort((a, b) => Number(!!b.approvedBy) - Number(!!a.approvedBy))[0];
    if (check)
      usedChecks.add(check);
    const mapped = isTableLike(object.kind) ? tables.filter((t) => key(t.from) === own) : [];
    const left = mapping.outOfScope.find((o) => key(o.name) === own);
    if (mapped.length > 0 || left)
      seen.add(own);
    const add2 = (rest) => objects.push({ object: label(object.name), kind: object.kind, ...rest });
    if (mapped.length > 0) {
      const groups = mapped.flatMap((t) => options.runs?.groups.find((g) => g.name === t.group) ?? []);
      const status = mapped.map((t) => groups.find((g) => g.name === t.group)?.tables.find((s) => s.table === t.label && s.to === t.toLabel));
      const open = isDynamic && !check?.approvedBy ? [unanswered] : [];
      const because = [...open, ...status.flatMap((s) => s ? s.because : ["No comparison of it is recorded."]), ...groups.flatMap((g) => g.because)];
      const last = status.find((s) => s?.run);
      add2({
        state: worst([...status.map((s) => s?.state ?? "not-compared"), ...groups.map((g) => g.own), ...open.length > 0 ? ["not-compared"] : []]),
        because: because.length > 0 ? [...new Set(because)].join(" ") : "Compared, and nothing was loaded or changed since.",
        ...last?.run ? { run: last.run, comparedAt: last.comparedAt } : {}
      });
    } else if (left && (!check || isTableLike(object.kind)))
      add2(left.approvedBy ? { state: "out-of-scope", because: left.because, approvedBy: left.approvedBy } : { state: "not-compared", because: "It is out of scope, but nobody approved that." });
    else if (isTableLike(object.kind)) {
      const reasons = [
        check ? "It has rows, so a check by hand does not count. Put it in a group, or leave it out with an approval." : "The mapping does not mention it.",
        ...isDynamic && !check?.approvedBy ? [unanswered] : []
      ];
      add2({ state: "not-compared", because: reasons.join(" ") });
    } else if (isDynamic)
      add2(check ? byHand(check) : { state: "not-compared", because: unanswered });
    else
      add2(check ? byHand(check) : { state: "not-compared", because: `Listed for a check by hand or a parallel run${object.detail ? ` (${object.detail})` : ""}. Nobody has recorded one in 'manual_checks'.` });
  }
  for (const t of tables) {
    if (seen.has(key(t.from)))
      continue;
    seen.add(key(t.from));
    objects.push({ object: t.label, kind: "table", state: "not-compared", because: "The mapping names it, and the list of the source does not have it. Is its schema missing, or a right to see it?" });
  }
  for (const o of mapping.outOfScope)
    if (!seen.has(key(o.name)))
      notes.push(`${o.label} is out of scope, but the source does not have it.`);
  for (const check of mapping.manualChecks) {
    if (usedChecks.has(check))
      continue;
    if (check.kind === undefined || check.kind === "report" || check.kind === "other")
      objects.push({ object: check.label, kind: check.kind ?? "other", ...byHand(check) });
    else
      notes.push(`${check.label} (${check.kind}) is in 'manual_checks', but the source does not have it.`);
  }
  const listed = new Set(inventory.objects.map((o) => key(o.name)));
  for (const { name, parts, kind } of options.lineage?.unlistedObjects ?? []) {
    if (!listed.has(key(parts)))
      objects.push({ object: name, kind: kind ?? "other", state: "not-compared", because: "The lineage names it, and the mapping does not say what happens to it." });
  }
  return { state: worst(objects.flatMap((o) => o.state === "out-of-scope" ? [] : [o.state])), objects, notes };
}

// src/reconcile/ledger.ts
import fs2 from "fs";
import path3 from "path";
// schemas/reconcile-runs.schema.json
var reconcile_runs_schema_default = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "The record of runs of a data reconciliation",
  description: "One line of runs.jsonl. A loader, or a person with `reconcile record-load`, adds a line for each load, and every comparison adds one for each group. Lines are only added, never changed. Moments have a time zone, and milliseconds at most.",
  anyOf: [{ $ref: "#/$defs/load" }, { $ref: "#/$defs/compare" }, { $ref: "#/$defs/approve" }, { $ref: "#/$defs/rehearsal" }],
  $defs: {
    Text: { type: "string", minLength: 1, maxLength: 1000 },
    Run: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$", description: "Names the run. The load and the comparison of one run can have the same name." },
    Group: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
    Sha: { type: "string", minLength: 1, maxLength: 100 },
    Moment: { type: "string", minLength: 1, maxLength: 40 },
    Count: { type: "integer", minimum: 0 },
    State: { enum: ["matched", "outdated", "different", "not-compared"] },
    load: {
      type: "object",
      additionalProperties: false,
      required: ["run", "kind", "mode", "group", "table", "started", "finished", "mapping"],
      properties: {
        run: { $ref: "#/$defs/Run" },
        kind: { const: "load" },
        mode: { enum: ["full", "delta"] },
        group: { $ref: "#/$defs/Group" },
        table: { $ref: "#/$defs/Text", description: "The table of the source, as in the mapping." },
        target: { $ref: "#/$defs/Text", description: "Needed when one table of the source becomes several tables of the target." },
        slices: { type: "array", items: { type: "string" }, description: "Years, months or days whose data was replaced. Without it, the load was about the whole table." },
        cut_off: { $ref: "#/$defs/Moment", description: "The moment the source was read as of. Tables of one group need the same one." },
        started: { $ref: "#/$defs/Moment" },
        finished: { $ref: "#/$defs/Moment" },
        mapping: { $ref: "#/$defs/Sha" }
      }
    },
    compare: {
      type: "object",
      additionalProperties: false,
      required: ["run", "kind", "group", "started", "finished", "mapping", "state", "group_checks_state", "tables", "differences"],
      properties: {
        run: { $ref: "#/$defs/Run" },
        kind: { const: "compare" },
        group: { $ref: "#/$defs/Group" },
        cut_off: { $ref: "#/$defs/Moment" },
        started: { $ref: "#/$defs/Moment", description: "Before the first row was read. What was loaded later is not in the result." },
        finished: { $ref: "#/$defs/Moment" },
        mapping: { $ref: "#/$defs/Sha" },
        state: { $ref: "#/$defs/State" },
        group_checks_state: { $ref: "#/$defs/State", description: "The relationships and figures of the group." },
        group_sha: { $ref: "#/$defs/Sha", description: "Which relationships and figures they were." },
        differences: { $ref: "#/$defs/Count" },
        tables: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["from", "to", "table_sha", "depth", "state"],
            properties: {
              from: { $ref: "#/$defs/Text" },
              to: { $ref: "#/$defs/Text" },
              table_sha: { $ref: "#/$defs/Sha" },
              source_columns: { type: "array", items: { $ref: "#/$defs/Text" } },
              source_schema_sha: { $ref: "#/$defs/Sha" },
              new_columns: { type: "array", minItems: 1, items: { $ref: "#/$defs/Text" }, description: "Columns the source got since the last accepted comparison. They stopped the table." },
              depth: { enum: ["structure", "totals", "rows"] },
              state: { $ref: "#/$defs/State" },
              check_ms: { $ref: "#/$defs/Count", description: "How long this table took." },
              expected_hits: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["id", "rule_sha", "rows", "of"],
                  properties: {
                    id: { $ref: "#/$defs/Text" },
                    rule_sha: { $ref: "#/$defs/Sha" },
                    rows: { $ref: "#/$defs/Count" },
                    of: { $ref: "#/$defs/Count" },
                    approved_by: { $ref: "#/$defs/Text" },
                    exceeded: { const: true, description: "More rows than at_most allows. The approval is open again." }
                  }
                }
              }
            }
          }
        }
      }
    },
    approve: {
      type: "object",
      additionalProperties: false,
      required: ["run", "kind", "group", "from", "to", "table_sha", "approved_by", "because", "approved_at"],
      description: "A person renews an approval, for exactly one version of the table and its rule. Without a rule, it is about the whole mapping of the table.",
      properties: {
        run: { $ref: "#/$defs/Run" },
        kind: { const: "approve" },
        group: { $ref: "#/$defs/Group" },
        from: { $ref: "#/$defs/Text" },
        to: { $ref: "#/$defs/Text" },
        table_sha: { $ref: "#/$defs/Sha" },
        rule_id: { $ref: "#/$defs/Text" },
        rule_sha: { $ref: "#/$defs/Sha" },
        approved_by: { $ref: "#/$defs/Text" },
        because: { $ref: "#/$defs/Text" },
        approved_at: { $ref: "#/$defs/Moment" }
      }
    },
    rehearsal: {
      type: "object",
      additionalProperties: false,
      required: ["run", "kind", "started", "finished", "freeze_duration_ms", "groups"],
      properties: {
        run: { $ref: "#/$defs/Run" },
        kind: { const: "rehearsal" },
        started: { $ref: "#/$defs/Moment" },
        finished: { $ref: "#/$defs/Moment" },
        freeze_duration_ms: { type: "integer", minimum: 1, description: "How long the source stood still: the last load, the final check and the switch." },
        groups: { type: "array", minItems: 1, items: { $ref: "#/$defs/Group" } },
        notes: { $ref: "#/$defs/Text" }
      }
    }
  }
};

// src/reconcile/ledger.ts
var LEDGER_FILE = "runs.jsonl";

class LedgerError extends Error {
}
var KINDS2 = ["load", "compare", "approve", "rehearsal"];
var validators2 = new Map(KINDS2.map((kind) => [kind, new SchemaValidator({ $ref: `#/$defs/${kind}`, $defs: reconcile_runs_schema_default.$defs }, "the record of runs")]));
function problemOf(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return "it is not an object.";
  const kind = KINDS2.find((k) => ("kind" in value) && value.kind === k);
  if (!kind)
    return `'kind' has to be one of ${KINDS2.join(", ")}.`;
  const issue = validators2.get(kind).validate(value)[0];
  if (issue)
    return issue.path[0] === "slices" ? "'slices' has to be a list of years, months or days." : `${issue.path.length > 0 ? `${formatPath(issue.path)}: ` : ""}${issue.message}.`;
  const entry = value;
  const moments = entry.kind === "approve" ? { approved_at: entry.approved_at } : { started: entry.started, finished: entry.finished, ..."cut_off" in entry ? { cut_off: entry.cut_off } : {} };
  for (const [field, moment] of Object.entries(moments))
    if (moment !== undefined && readMoment(moment) === undefined)
      return `'${field}' has to be ${MOMENT_HELP}.`;
  if (entry.kind !== "approve" && readMoment(entry.finished) < readMoment(entry.started))
    return "it finished before it started.";
  if (entry.kind === "load" && entry.slices?.some((s) => !isSlice(s)))
    return "a slice is not a year, a month or a day of the calendar. It is not shown here, because it can be a value of the data.";
  if (entry.kind === "approve" && entry.rule_id === undefined !== (entry.rule_sha === undefined))
    return "'rule_id' and 'rule_sha' belong together.";
  return;
}
function readLedger(file, workspace) {
  const content = readPlainFile(file, workspace);
  return content === undefined ? [] : parseLedger(content, path3.basename(file));
}
function parseLedger(content, what) {
  const lines = content.split(`
`);
  if (lines.at(-1) === "")
    lines.pop();
  return lines.map((line, i) => {
    const fail = (problem2) => {
      throw new LedgerError(`${what}:${i + 1}: ${problem2} Nothing is judged with a record that cannot be read.`);
    };
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return fail("this is not JSON.");
    }
    const problem = problemOf(value);
    return problem ? fail(problem) : value;
  });
}
function appendLedger(file, entries, workspace) {
  for (const entry of entries) {
    const problem = problemOf(entry);
    if (problem)
      throw new LedgerError(`This cannot be recorded: ${problem}`);
  }
  readLedger(file, workspace);
  const stats = checkPlainFile(file, workspace);
  let handle;
  try {
    handle = fs2.openSync(file, fs2.constants.O_RDWR | fs2.constants.O_APPEND | fs2.constants.O_CREAT | fs2.constants.O_NOFOLLOW, 420);
  } catch (err) {
    throw new InputError(`'${file}' cannot be written: ${err.message}`);
  }
  try {
    const last = Buffer.alloc(1);
    const open = !!stats && stats.size > 0 && fs2.readSync(handle, last, 0, 1, stats.size - 1) === 1 && last.toString() !== `
`;
    fs2.writeSync(handle, `${open ? `
` : ""}${entries.map((e) => `${JSON.stringify(e)}
`).join("")}`);
  } finally {
    fs2.closeSync(handle);
  }
}
function compareEntries(mapping, { report, facts }, run) {
  const ofData = (states) => worst(states.filter((s) => s !== "outdated"));
  return mapping.groups.map((group, gi) => {
    const result = report.groups[gi];
    const tables = group.tables.map((table, ti) => {
      const fact = facts.get(table);
      return {
        from: table.label,
        to: table.toLabel,
        table_sha: table.sha,
        ...fact?.columns ? { source_columns: fact.columns, source_schema_sha: fact.schemaSha } : {},
        ...fact?.newColumns ? { new_columns: fact.newColumns } : {},
        depth: table.depth,
        state: ofData(result.tables[ti].checks.map((c) => c.state)),
        ...fact ? { check_ms: Math.ceil(fact.ms) } : {},
        ...fact?.hits ? { expected_hits: fact.hits.map(({ expected, rows, of, exceeded }) => ({ id: expected.id, rule_sha: expected.sha, rows, of, ...expected.approvedBy ? { approved_by: expected.approvedBy } : {}, ...exceeded ? { exceeded: true } : {} })) } : {}
      };
    });
    const checks = ofData(result.checks.map((c) => c.state));
    return {
      run: run.run,
      kind: "compare",
      group: group.name,
      ...run.cutOff ? { cut_off: run.cutOff } : {},
      started: run.started,
      finished: run.finished,
      mapping: mapping.sha,
      state: worst([...tables.map((t) => t.state), checks]),
      group_checks_state: checks,
      group_sha: group.sha,
      tables,
      differences: report.differences.filter((d) => d.group === group.name).length
    };
  });
}

// src/reconcile/lineage.ts
var PROVENANCES = ["database", "tool", "ai", "person"];
var emptyLineage = () => ({ edges: [], nodes: [], holes: [], dynamic: [], notes: [] });
function nameOf(text, engine) {
  try {
    parseName(text, engine);
    return text;
  } catch {
    const plain = text.replace(/\p{Cc}/gu, " ").trim();
    if (plain === "")
      throw new InputError("An object has no name.");
    return quoteName([plain]);
  }
}
function readYamlOrJson(content, what) {
  if (/^\uFEFF?\s*[[{]/.test(content)) {
    try {
      return JSON.parse(content.replace(/^\uFEFF/, ""));
    } catch {}
  }
  try {
    return parseYaml(content).value;
  } catch (err) {
    if (err instanceof YamlError)
      throw new InputError(`${what}:${err.position.line}: ${err.message}`);
    throw err;
  }
}
function checkCsv(csv, what, columns) {
  if (!csv)
    throw new InputError(`${what} has no header with ${columns}. Save the result as CSV with its header.`);
  if (!csv.closed)
    throw new InputError(`${what} is not complete: it ends inside a value.`);
  if (csv.uneven.length > 0)
    throw new InputError(`${what} has a line with another number of values than its header: number ${csv.uneven[0]} after the header.`);
  return csv;
}
var ORACLE_ITSELF = new Set(["SYS", "SYSTEM", "PUBLIC", "XDB", "MDSYS", "CTXSYS"]);
function lineageOfInventory({ engine, dependencies, objects }) {
  const input = emptyLineage();
  const show2 = (parts) => showName(parts, engine);
  const kindOf = (type) => type === undefined || type === "" ? undefined : engine === "sqlite" ? type : oracleKind(type);
  for (const { from, fromKind, link, to, toKind } of dependencies) {
    const name = link ? quoteName([`${from.join(".")}@${link}`], engine) : show2(from);
    input.nodes.push({ name, side: link ? "external" : "source", kind: link ? "db_link" : kindOf(fromKind) }, { name: show2(to), side: "source", kind: kindOf(toKind) });
    input.edges.push({ from: name, to: show2(to), kind: "object", provenance: "database" });
    if (/^NON-EXISTENT$/i.test(fromKind ?? ""))
      input.holes.push({ object: show2(to), because: `It uses ${name}, which does not exist.` });
  }
  input.dynamic.push(...objects.filter((o) => o.dynamicSql).map((o) => show2(o.name)));
  return input;
}
function readDependencies(content, what, schemas, engine = "oracle") {
  if (/\bREF_NAME\b/i.test(content.slice(0, 5000)))
    return lineageOfInventory(parseInventory(content, what, schemas, engine));
  const columns = ["OWNER", "NAME", "TYPE", "REFERENCED_OWNER", "REFERENCED_NAME", "REFERENCED_TYPE"];
  const csv = readRecords(content, columns.map((c) => [c]));
  if (!csv?.closed)
    checkCsv(csv, what, columns.join(", "));
  const { rows, uneven } = csv;
  const end = rows.findIndex((r) => r.OWNER.toLowerCase() === "end");
  if (end !== -1 && rows.slice(end + 1).some((r) => r.REFERENCED_NAME || r.OWNER.toLowerCase() === "end"))
    throw new InputError(`${what} has lines after its last line. Is it the result of one query?`);
  const bad = uneven.find((n) => end === -1 || n <= end);
  if (bad !== undefined)
    throw new InputError(`${what} has a line with another number of values than its header: number ${bad} after the header.`);
  const token = end === -1 ? "" : rows[end].NAME;
  if (token && schemas && token !== schemaToken(schemas))
    throw new InputError(`${what} is about other schemas than the mapping.`);
  const input = { engine: "oracle", schemas: [], objects: [], dependencies: [] };
  const dynamic = new Set;
  for (const [i, r] of (end === -1 ? rows : rows.slice(0, end)).entries()) {
    if (!r.OWNER || !r.NAME || !r.REFERENCED_NAME)
      throw new InputError(`${what} has a line without a name: number ${i + 1} after the header.`);
    const user = [r.OWNER, r.NAME];
    if (r.REFERENCED_NAME === "DBMS_SQL")
      dynamic.add(showName(user, "oracle"));
    const link = r.REFERENCED_LINK_NAME;
    if (!link && ORACLE_ITSELF.has(r.REFERENCED_OWNER))
      continue;
    input.dependencies.push({ from: [r.REFERENCED_OWNER, r.REFERENCED_NAME].filter((p) => p !== ""), fromKind: r.REFERENCED_TYPE, ...link ? { link } : {}, to: user, toKind: r.TYPE });
  }
  const lineage = lineageOfInventory(input);
  if (end === -1)
    lineage.notes.push(`${what} has no last line of ours, so nobody can tell whether it is complete.`);
  return { ...lineage, dynamic: [...dynamic] };
}
var isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var upperKeys = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v]));
function jsonRows(value, fields, what) {
  const list = Array.isArray(value) ? value : isRecord(value) ? fields.map((f) => value[f]).find(Array.isArray) : undefined;
  if (!list)
    throw new InputError(`${what} has no list called ${fields.join(" or ")}.`);
  return list.map((row, i) => {
    if (!isRecord(row))
      throw new InputError(`${what}: entry ${i + 1} is not an object.`);
    return upperKeys(row);
  });
}
var isJson = (content) => /^\uFEFF?\s*[[{]/.test(content);
var textOf = (row, ...names) => {
  const value = names.map((n) => row[n]).find((v) => v !== undefined && v !== null && v !== "");
  return value === undefined ? "" : asText(value)?.trim() ?? "";
};
var isTrue = (value) => value === true || typeof value === "string" && value.trim().toLowerCase() === "true";
function readMigrationAgent(content, what, engine = "oracle") {
  const rows = isJson(content) ? jsonRows(readYamlOrJson(content, what), ["edges", "lineage"], what) : checkCsv(readRecords(content, [["SOURCE", "FROM"], ["TARGET", "TO"]]), what, "SOURCE, TARGET").rows;
  const input = emptyLineage();
  for (const [i, row] of rows.entries()) {
    const [from, to] = [textOf(row, "SOURCE", "FROM"), textOf(row, "TARGET", "TO")];
    if (!from || !to)
      throw new InputError(`${what}: entry ${i + 1} has no source or no target.`);
    const [fromColumn, toColumn] = [textOf(row, "SOURCE_COLUMN"), textOf(row, "TARGET_COLUMN")];
    const level = (textOf(row, "KIND", "LEVEL") || (fromColumn && toColumn ? "column" : "object")).toLowerCase();
    if (level !== "object" && level !== "column")
      throw new InputError(`${what}: the kind of entry ${i + 1} has to be object or column.`);
    const given = textOf(row, "PROVENANCE", "DERIVED_BY").toLowerCase();
    const isAi = level === "column" ? given !== "tool" && given !== "database" : given === "ai";
    const confidence = Number(textOf(row, "CONFIDENCE") || NaN);
    const place = (object, column) => column ? `${nameOf(object, engine)}.${nameOf(column, engine)}` : nameOf(object, engine);
    input.edges.push({
      from: place(from, fromColumn),
      to: place(to, toColumn),
      kind: level,
      provenance: isAi ? "ai" : "tool",
      ...isAi ? { reviewed: isTrue(row.REVIEWED) } : {},
      ...Number.isNaN(confidence) ? {} : { detail: `confidence ${confidence}` }
    });
    if (level === "object") {
      const kinds = [textOf(row, "SOURCE_KIND", "SOURCE_TYPE"), textOf(row, "TARGET_KIND", "TARGET_TYPE")].map((k) => k.toLowerCase().replaceAll(" ", "_") || undefined);
      input.nodes.push({ name: nameOf(from, engine), kind: kinds[0] }, { name: nameOf(to, engine), kind: kinds[1] });
    }
  }
  return input;
}
var MAX_DISTANCE = 5;
function readGetLineage(content, what) {
  const columns = ["SOURCE_OBJECT_NAME", "TARGET_OBJECT_NAME"];
  const rows = isJson(content) ? jsonRows(readYamlOrJson(content, what), ["data", "rows"], what) : checkCsv(readRecords(content, columns.map((c) => [c])), what, columns.join(", ")).rows;
  const input = emptyLineage();
  const ends = new Set;
  for (const [i, row] of rows.entries()) {
    if (!columns.every((c) => (c in row)))
      throw new InputError(`${what}: entry ${i + 1} does not come from GET_LINEAGE.`);
    const side = (which) => {
      const parts = [`${which}_OBJECT_DATABASE`, `${which}_OBJECT_SCHEMA`, `${which}_OBJECT_NAME`].map((f) => textOf(row, f));
      return { parts: parts.filter((p) => p !== ""), hidden: parts[2] === "" || /MASKED/i.test(textOf(row, `${which}_STATUS`)), column: textOf(row, `${which}_COLUMN_NAME`), kind: textOf(row, `${which}_OBJECT_DOMAIN`).toLowerCase().replaceAll(" ", "_") || undefined };
    };
    const [from, to] = [side("SOURCE"), side("TARGET")];
    const show2 = (parts) => showName(parts, "snowflake");
    if (from.hidden || to.hidden) {
      const seen = from.hidden ? to : from;
      input.holes.push({ object: seen.hidden ? "An object" : show2(seen.parts), because: `Snowflake hides ${from.hidden ? "what it reads" : "what reads it"} from this role.` });
      continue;
    }
    input.nodes.push({ name: show2(from.parts), kind: from.kind, side: "target" }, { name: show2(to.parts), kind: to.kind, side: "target" });
    const isColumn = from.column !== "" && to.column !== "";
    input.edges.push({ from: show2(isColumn ? [...from.parts, from.column] : from.parts), to: show2(isColumn ? [...to.parts, to.column] : to.parts), kind: isColumn ? "column" : "object", provenance: "database" });
    if (Number(textOf(row, "DISTANCE")) >= MAX_DISTANCE)
      ends.add(show2(to.parts));
  }
  if (ends.size > 0)
    input.notes.push(`${what}: GET_LINEAGE stops after ${MAX_DISTANCE} steps. Ask it again for what comes after ${[...ends].sort().join(", ")}.`);
  return input;
}
function readDbtManifest(content, what) {
  const doc = readYamlOrJson(content, what);
  if (!isRecord(doc) || !isRecord(doc.nodes))
    throw new InputError(`${what} is not the manifest.json of dbt: it has no 'nodes'.`);
  const input = emptyLineage();
  const names = new Map;
  const has2 = new Set(["model", "seed", "snapshot", "source", "exposure"]);
  const entries = [...Object.entries(doc.nodes), ...Object.entries(asObject(doc.sources)), ...Object.entries(asObject(doc.exposures))].flatMap(([id, node]) => isRecord(node) ? [{ id, node }] : []);
  const typeOf2 = (id, node) => asText(node.resource_type) ?? id.split(".")[0];
  for (const { id, node } of entries) {
    const type = typeOf2(id, node);
    if (!has2.has(type))
      continue;
    if (type === "exposure") {
      names.set(id, quoteName([asText(node.name) ?? id]));
      input.nodes.push({ name: names.get(id), kind: asText(node.type) ?? "report", side: "external" });
      continue;
    }
    const relation = asText(node.relation_name)?.replaceAll("`", '"');
    const parts = [node.database, node.schema, node.identifier ?? node.alias ?? node.name].map(asText).filter((p) => !!p);
    names.set(id, relation && relation.trim() !== "" ? nameOf(relation, "snowflake") : parts.map((p) => nameOf(p, "snowflake")).join("."));
    input.nodes.push({ name: names.get(id), kind: type === "source" ? "table" : `dbt ${type}`, side: type === "source" ? "source" : "target" });
  }
  for (const { id, node } of entries) {
    const to = names.get(id);
    const reads = asObject(node.depends_on).nodes;
    if (!to || !Array.isArray(reads))
      continue;
    for (const read of reads.map(String)) {
      const from = names.get(read);
      if (from)
        input.edges.push({ from, to, kind: "object", provenance: "tool", detail: `dbt ${typeOf2(id, node)}` });
      else if (has2.has(read.split(".")[0]))
        input.holes.push({ object: to, because: `It reads ${read}, which the manifest does not have.` });
    }
  }
  return input;
}
function readContractLineage(content, what, provenance = "person", engine = "oracle") {
  const doc = asObject(readYamlOrJson(content, what));
  if (doc.kind !== "DataContract" || !Array.isArray(doc.schema))
    throw new InputError(`${what} is not a data contract with a schema.`);
  const input = emptyLineage();
  for (const table of readTables(doc)) {
    const to = nameOf(table.physicalName, engine);
    input.nodes.push({ name: to, kind: "table", side: "target" });
    const readBy = new Map;
    for (const { name, raw } of table.columns) {
      const objects = raw.transformSourceObjects;
      if (objects !== undefined && (!Array.isArray(objects) || objects.some((o) => typeof o !== "string" || o.trim() === "")))
        throw new InputError(`${what}: transformSourceObjects of ${table.name}.${name} has to be a list of names.`);
      const from = objects ?? [];
      if (from.length === 0 && asText(raw.transformLogic))
        input.holes.push({ object: `${to}, column ${name}`, because: "The contract says that it is calculated (transformLogic), but not from what (transformSourceObjects)." });
      for (const object of from)
        readBy.set(object.trim(), [...readBy.get(object.trim()) ?? [], name]);
    }
    for (const [object, columns] of readBy)
      input.edges.push({ from: nameOf(object, engine), to, kind: "object", provenance, detail: `for ${columns.join(", ")}` });
  }
  return input;
}
var MANUAL_FIELDS = ["from", "to", "kind", "detail", "from_kind", "to_kind"];
var EXTERNAL_KINDS = new Set(["report", "application", "script", "spreadsheet", "dashboard", "notebook", "file", "db_link", "other"]);
function oneOfFields(row, allowed, what) {
  const unknown = Object.keys(row).find((k) => !allowed.includes(k));
  if (unknown)
    throw new InputError(`${what} has the unknown field '${unknown}'. It can have ${allowed.join(", ")}.`);
}
var listOf = (value, field, what) => {
  const list = isRecord(value) ? value[field] : undefined;
  if (!Array.isArray(list) || !list.every(isRecord))
    throw new InputError(`${what} needs a list called '${field}', and each entry of it is an object.`);
  return list;
};
function readManualLineage(content, what, engine = "oracle") {
  const doc = readYamlOrJson(content, what);
  const input = emptyLineage();
  if (isRecord(doc))
    oneOfFields(doc, ["edges"], what);
  for (const [i, row] of listOf(doc, "edges", what).entries()) {
    const at2 = `${what}: edge ${i + 1}`;
    oneOfFields(row, MANUAL_FIELDS, at2);
    if (MANUAL_FIELDS.some((f) => row[f] !== undefined && typeof row[f] !== "string") || !row.from || !row.to)
      throw new InputError(`${at2} needs 'from' and 'to', and every field of it is a text.`);
    const { from, to, kind, detail, from_kind, to_kind } = row;
    if (kind !== undefined && kind !== "object" && kind !== "column")
      throw new InputError(`${at2}: 'kind' has to be object or column.`);
    const [source, target] = [nameOf(from, engine), nameOf(to, engine)];
    input.edges.push({ from: source, to: target, kind: kind ?? "object", provenance: "person", ...detail ? { detail } : {} });
    const nodeOf = (name, of) => ({ name, ...of ? { kind: of } : {}, ...of && EXTERNAL_KINDS.has(of) ? { side: "external" } : {} });
    if (kind !== "column")
      input.nodes.push(nodeOf(source, from_kind), nodeOf(target, to_kind));
  }
  return input;
}
var LINEAGE_FILE = "lineage.json";
var MERGED_FIELDS = ["about", "edges", "nodes", "holes", "dynamic", "notes"];
var writeLineage = (input) => `${JSON.stringify({ about: "Written by 'reconcile lineage'. Change its sources, not this file.", ...input }, null, 2)}
`;
function readLineage(content, what) {
  let doc;
  try {
    doc = JSON.parse(content);
  } catch {
    throw new InputError(`${what} is not JSON. It has to be the file that 'reconcile lineage' writes.`);
  }
  if (!isRecord(doc))
    throw new InputError(`${what} is not the file that 'reconcile lineage' writes.`);
  oneOfFields(doc, MERGED_FIELDS, what);
  const texts = (field) => {
    const list = doc[field] ?? [];
    if (!Array.isArray(list) || !list.every((t) => typeof t === "string"))
      throw new InputError(`${what}: '${field}' has to be a list of texts.`);
    return list;
  };
  const optional = (row, fields) => fields.every((f) => row[f] === undefined || typeof row[f] === "string");
  const edges = listOf(doc, "edges", what).map((e, i) => {
    oneOfFields(e, ["from", "to", "kind", "provenance", "reviewed", "detail"], `${what}: edge ${i + 1}`);
    const provenance = PROVENANCES.find((p) => p === e.provenance);
    if (typeof e.from !== "string" || typeof e.to !== "string" || e.kind !== "object" && e.kind !== "column" || !provenance || !optional(e, ["detail"]) || e.reviewed !== undefined && typeof e.reviewed !== "boolean") {
      throw new InputError(`${what}: edge ${i + 1} needs from, to, a kind (object or column) and a provenance (${PROVENANCES.join(", ")}).`);
    }
    return e;
  });
  const nodes = listOf({ nodes: [], ...doc }, "nodes", what).map((n, i) => {
    if (typeof n.name !== "string" || !optional(n, ["kind"]) || ![undefined, "source", "target", "external"].includes(n.side))
      throw new InputError(`${what}: node ${i + 1} is not one of ours.`);
    return n;
  });
  const holes = listOf({ holes: [], ...doc }, "holes", what).map((h, i) => {
    if (typeof h.object !== "string" || typeof h.because !== "string")
      throw new InputError(`${what}: hole ${i + 1} is not one of ours.`);
    return h;
  });
  return { edges, nodes, holes, dynamic: texts("dynamic"), notes: texts("notes") };
}
var mergeInputs = (inputs) => ({
  edges: inputs.flatMap((i) => i.edges),
  nodes: inputs.flatMap((i) => i.nodes),
  holes: inputs.flatMap((i) => i.holes),
  dynamic: [...new Set(inputs.flatMap((i) => i.dynamic))],
  notes: [...new Set(inputs.flatMap((i) => i.notes))]
});
var link = (graph, from, to) => {
  graph.nodes.add(from).add(to);
  if (from === to)
    return;
  if (!graph.next.has(from))
    graph.next.set(from, new Set);
  graph.next.get(from).add(to);
};
var sorted = (items) => [...items].sort();
function partsOf({ nodes, next }) {
  const index = new Map;
  const low = new Map;
  const stack = [];
  const onStack = new Set;
  const parts = [];
  for (const root of sorted(nodes)) {
    if (index.has(root))
      continue;
    const work = [];
    const enter = (node) => {
      index.set(node, index.size);
      low.set(node, index.get(node));
      stack.push(node);
      onStack.add(node);
      work.push({ node, rest: sorted(next.get(node) ?? []) });
    };
    enter(root);
    while (work.length > 0) {
      const { node, rest } = work.at(-1);
      const child = rest.shift();
      if (child !== undefined) {
        if (!index.has(child))
          enter(child);
        else if (onStack.has(child))
          low.set(node, Math.min(low.get(node), index.get(child)));
        continue;
      }
      work.pop();
      const parent = work.at(-1)?.node;
      if (parent !== undefined)
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      if (low.get(node) !== index.get(node))
        continue;
      const part = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        part.push(member);
      } while (member !== node);
      parts.push(part.sort());
    }
  }
  return parts;
}
function orderOf(graph) {
  const parts = partsOf(graph);
  const partOf2 = new Map(parts.flatMap((part, i) => part.map((node) => [node, i])));
  const waits = new Map;
  const users = new Map;
  for (const [from, targets] of graph.next) {
    for (const to of targets) {
      const [a, b] = [partOf2.get(from), partOf2.get(to)];
      if (a === b)
        continue;
      waits.set(b, (waits.get(b) ?? new Set).add(a));
      users.set(a, (users.get(a) ?? new Set).add(b));
    }
  }
  const byName = (a, b) => parts[a][0] < parts[b][0] ? -1 : 1;
  const order = [];
  let ready = [...parts.keys()].filter((i) => !waits.has(i)).sort(byName);
  while (ready.length > 0) {
    const later = [];
    for (const i of ready) {
      order.push(...parts[i]);
      for (const user of users.get(i) ?? []) {
        const open = waits.get(user);
        open.delete(i);
        if (open.size === 0)
          later.push(user);
      }
    }
    ready = later.sort(byName);
  }
  return { order, cycles: parts.filter((p) => p.length > 1).sort((a, b) => a[0] < b[0] ? -1 : 1) };
}
function buildLineage(inputs, { engine, mapping, inventory }) {
  const all = mergeInputs([...inputs, ...inventory ? [lineageOfInventory(inventory)] : []]);
  const schemas = inventory?.schemas ?? mapping?.source.schemas ?? [];
  const holes = [...all.holes];
  const names = new Map;
  const database = inventory?.database ?? mapping?.source.database;
  const keyOf = (parts) => objectKey(parts, engine, schemas, database);
  const know = (parts) => {
    const key = keyOf(parts);
    if (!names.has(key))
      names.set(key, engine !== "sqlite" && parts.length === 1 && schemas.length === 1 && key !== nameKey(parts, engine) ? [schemas[0], ...parts] : parts);
    return key;
  };
  const tables = mapping?.groups.flatMap((g) => g.tables) ?? [];
  for (const t of tables)
    [t.from, t.to].forEach(know);
  for (const o of [...mapping?.outOfScope ?? [], ...mapping?.manualChecks ?? []])
    know(o.name);
  for (const o of inventory?.objects ?? [])
    know(o.name);
  const known = [...names.entries()];
  const ends = (a, b) => b.length < a.length && nameKey(a.slice(-b.length), engine) === nameKey(b, engine);
  const resolved = new Map;
  const resolve = (parts) => {
    const written = nameKey(parts, engine);
    const before = resolved.get(written);
    if (before !== undefined)
      return before;
    let key = keyOf(parts);
    if (!names.has(key)) {
      const meant = known.filter(([, other]) => ends(other, parts) || ends(parts, other));
      if (meant.length === 1)
        key = meant[0][0];
      else if (meant.length > 1)
        holes.push({ object: showName(parts, engine), because: `It can mean ${meant.map(([, p]) => showName(p, engine)).sort().join(" or ")}. Write its full name.` });
    }
    if (!names.has(key))
      names.set(key, parts);
    resolved.set(written, key);
    return key;
  };
  const read = (name) => {
    try {
      return parseName(name, engine);
    } catch {
      throw new InputError(`'${name}' in the lineage is not a name.`);
    }
  };
  const objectOf = (name, kind) => {
    const parts = read(name);
    if (kind === "object")
      return { key: resolve(parts) };
    if (parts.length < 2)
      throw new InputError(`The lineage has the column '${name}' without its table.`);
    return { key: resolve(parts.slice(0, -1)), column: parts.at(-1) };
  };
  const show2 = (key) => showName(names.get(key), engine);
  const graph = { nodes: new Set, next: new Map };
  const edges = new Map;
  const confirmed = new Set;
  for (const edge of all.edges) {
    const [from, to] = [objectOf(edge.from, edge.kind), objectOf(edge.to, edge.kind)];
    if (from.key === to.key && edge.kind === "object")
      continue;
    link(graph, from.key, to.key);
    const full = (e) => showName([...names.get(e.key), ...e.column === undefined ? [] : [e.column]], engine);
    const complete = { ...edge, from: full(from), to: full(to) };
    const pair = JSON.stringify([edge.kind, complete.from, complete.to]);
    if (edge.provenance !== "ai" || edge.reviewed === true)
      confirmed.add(pair);
    const id = JSON.stringify([pair, edge.provenance]);
    const same2 = edges.get(id);
    edges.set(id, same2 ? { ...same2, ...same2.reviewed || complete.reviewed ? { reviewed: true } : {} } : complete);
  }
  const sortedEdges = [...edges.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([, edge]) => edge);
  for (const e of sortedEdges) {
    if (e.provenance === "ai" && !confirmed.has(JSON.stringify([e.kind, e.from, e.to])))
      holes.push({ object: e.to, because: `An AI says that it comes from ${e.from}, and nobody has reviewed that${e.detail ? ` (${e.detail})` : ""}.` });
  }
  const kinds = new Map;
  const sides = new Map;
  for (const node of all.nodes) {
    const key = resolve(read(node.name));
    graph.nodes.add(key);
    if (node.kind && !kinds.has(key))
      kinds.set(key, node.kind);
    if (node.side && sides.get(key) !== "target")
      sides.set(key, node.side);
  }
  for (const o of inventory?.objects ?? [])
    if (o.kind !== "right" && (isTableLike(o.kind) || !kinds.has(keyOf(o.name))))
      kinds.set(keyOf(o.name), o.kind);
  const isTarget = (key) => sides.get(key) === "target" || sides.get(key) === undefined && mapping?.target.database !== undefined && names.get(key).length === 3 && names.get(key)[0] === mapping.target.database;
  const accounted = new Set([...mapping?.outOfScope ?? [], ...mapping?.manualChecks ?? []].map((o) => keyOf(o.name)));
  const answered = new Set([...mapping?.outOfScope ?? [], ...mapping?.manualChecks ?? []].filter((o) => o.approvedBy).map((o) => keyOf(o.name)));
  for (const name of new Set(all.dynamic)) {
    const key = resolve(read(name));
    if (!answered.has(key))
      holes.push({ object: show2(key), because: "It uses dynamic SQL, so nobody knows what it reads and writes until a person answers." });
  }
  if (inventory && inventory.schemas.length > 0) {
    const listed = new Set(inventory.objects.map((o) => keyOf(o.name)));
    for (const key of sorted(graph.nodes)) {
      const parts = names.get(key);
      if (!listed.has(key) && parts.length === 2 && inventory.schemas.includes(parts[0]) && sides.get(key) !== "target" && sides.get(key) !== "external" && !tables.some((t) => nameKey(t.to, engine) === key))
        holes.push({ object: show2(key), because: "The lineage names it, and the list of the source does not have it." });
    }
  }
  const mapped = new Set(tables.flatMap((t) => [keyOf(t.from), keyOf(t.to)]));
  const unlistedObjects = mapping ? sorted(graph.nodes).filter((key) => !mapped.has(key) && !accounted.has(key) && !isTarget(key)).map((key) => ({ name: show2(key), parts: names.get(key), ...kinds.has(key) ? { kind: kinds.get(key) } : {} })) : [];
  const related = { nodes: new Set(graph.nodes), next: new Map([...graph.next].map(([k, v]) => [k, new Set(v)])) };
  for (const o of inventory?.objects ?? []) {
    if (isTableLike(o.kind))
      related.nodes.add(keyOf(o.name));
    for (const f of o.foreignKeys)
      link(related, resolve(f.parent), keyOf(o.name));
  }
  const isTable = (key) => !isTarget(key) && sides.get(key) !== "external" && (inventory ? isTableLike(kinds.get(key)) : kinds.get(key) === undefined || isTableLike(kinds.get(key)));
  const group = new Map;
  const neighbours = new Map;
  for (const [from, targets] of related.next)
    for (const to of targets)
      for (const [a, b] of [[from, to], [to, from]])
        neighbours.set(a, (neighbours.get(a) ?? new Set).add(b));
  for (const start of sorted(related.nodes)) {
    if (group.has(start))
      continue;
    const open = [start];
    while (open.length > 0) {
      const node = open.pop();
      if (group.has(node))
        continue;
      group.set(node, start);
      open.push(...neighbours.get(node) ?? []);
    }
  }
  const members = new Map;
  for (const key of sorted(related.nodes))
    if (isTable(key))
      members.set(group.get(key), [...members.get(group.get(key)) ?? [], key]);
  const { order, cycles } = orderOf(related);
  const place = new Map(order.map((key, i) => [key, i]));
  const impact = { nodes: new Set(graph.nodes), next: new Map([...graph.next].map(([k, v]) => [k, new Set(v)])) };
  for (const t of tables)
    link(impact, keyOf(t.from), keyOf(t.to));
  return {
    edges: sortedEdges,
    holes: [...new Map(holes.map((h) => [JSON.stringify(h), h])).values()].sort((a, b) => a.object < b.object ? -1 : a.object > b.object ? 1 : a.because < b.because ? -1 : 1),
    unlistedObjects,
    suggestedGroups: [...members.values()].map((keys) => keys.sort((a, b) => place.get(a) - place.get(b)).map(show2)).sort((a, b) => a[0] < b[0] ? -1 : 1),
    migrationOrder: order.filter((key) => !isTarget(key) && sides.get(key) !== "external").map(show2),
    cycles: cycles.map((c) => c.map(show2)),
    notes: all.notes,
    downstreamImpact: (table) => {
      let start;
      try {
        start = resolve(parseName(table, engine));
      } catch {
        return;
      }
      if (!impact.nodes.has(start) && !known.some(([key]) => key === start))
        return;
      const seen = new Set([start]);
      const open = [start];
      while (open.length > 0)
        for (const next of impact.next.get(open.pop()) ?? [])
          if (!seen.has(next))
            open.push(...(seen.add(next), [next]));
      seen.delete(start);
      return sorted(seen).map((key) => ({ name: show2(key), ...kinds.has(key) ? { kind: kinds.get(key) } : {} }));
    }
  };
}

// src/reconcile/plan.ts
var DEFAULT_PARALLEL_READS = 4;
var FULL_CHECK = "7d";
var CHANGED = /^(?:last_)?(?:updated|modified|changed)(?:_at|_on|_date|_time|_ts)?$|^last_update(?:_date)?$|^(?:update|modification|change)_(?:date|time|ts)$/i;
var DATES = [/^order_date$/i, /_date$/i, /^created(?:_at|_on)?$/i, /_(?:day|dt)$/i];
var isDate2 = (type, engine) => engine === "sqlite" ? /DATE|TIME|TEXT|CHAR/i.test(type) : /^(?:DATE|TIMESTAMP)/i.test(type);
function keyType(type, engine) {
  if (engine === "sqlite")
    return "text";
  if (/^(?:N?CHAR\b|character\((?!.*varying))/i.test(type))
    return "char";
  if (/^DATE$/i.test(type) && engine !== "oracle")
    return "date";
  return /^(?:DATE|TIMESTAMP)/i.test(type) ? "timestamp" : "text";
}
var isPlain = (text) => /^[A-Za-z_][A-Za-z0-9_.$ -]*$/.test(text) && !/\s$|\s#|^(?:true|false|null|yes|no|on|off|y|n)$/i.test(text);
var scalar = (value) => typeof value === "number" || isPlain(value) ? String(value) : JSON.stringify(value);
function flow(value) {
  if (Array.isArray(value))
    return `[${value.map(flow).join(", ")}]`;
  if (typeof value !== "object")
    return typeof value === "string" && /[,[\]{}:]/.test(value) ? JSON.stringify(value) : scalar(value);
  return `{${Object.entries(value).flatMap(([k, v]) => v === undefined ? [] : [`${k}: ${flow(v)}`]).join(", ")}}`;
}
var slug = (text) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "group";
function keyOf(object) {
  const neverEmpty = (columns) => columns.every((c) => object.columns.some((x) => x.name === c && !x.nullable));
  return object.primaryKey ?? object.uniqueKeys.filter(neverEmpty).sort((a, b) => a.length - b.length || (a.join() < b.join() ? -1 : 1))[0];
}
function buildReconcilePlan(inventory, lineage, options) {
  const { engine, schemas } = inventory;
  const key = (name) => objectKey(name, engine, schemas, inventory.database);
  const show2 = (name) => showName(name, engine);
  const questions = [];
  const objects = new Map(inventory.objects.filter((o) => isTableLike(o.kind)).map((o) => [show2(o.name), o]));
  const used = new Set;
  const nameGroup = (table) => {
    const base = slug(table.name.at(-1));
    let name = base;
    for (let n = 2;used.has(name); n++)
      name = `${base}-${n}`;
    used.add(name);
    return name;
  };
  const groups = lineage.suggestedGroups.flatMap((names) => {
    const members = names.flatMap((n) => objects.get(n) ?? []);
    if (members.length === 0)
      return [];
    const byKey = new Map(members.map((m) => [key(m.name), m]));
    const relations = [];
    const tables = members.map((object) => {
      const label = show2(object.name);
      const column = (name) => object.columns.find((c) => c.name === name);
      const own = keyOf(object);
      if (!own)
        questions.push(`${label} has no key in the dictionary. Which columns identify a row? Without them, a report can say that rows differ, but not where.`);
      const changed = object.columns.find((c) => CHANGED.test(c.name) && isDate2(c.type, engine));
      const date = DATES.map((d) => object.columns.find((c) => d.test(c.name) && c !== changed && isDate2(c.type, engine))).find((c) => c);
      if (object.dynamicSql)
        questions.push(`${label} uses dynamic SQL. What does it read?`);
      const isDelta = own !== undefined && changed !== undefined && object.kind === "table";
      if (isDelta)
        questions.push(`${label}: does every update and every deletion change ${show2([changed.name])}? If not, a full load is safer.`);
      for (const f of object.foreignKeys) {
        const parent = byKey.get(key(f.parent));
        const what = `The foreign key of ${label} (${f.columns.join(", ")})`;
        if (!parent)
          questions.push(`${what} refers to ${show2(f.parent)}, which is not in the list.`);
        else if (f.columns.length > 1)
          questions.push(`${what} has several columns, and a relationship compares one. Compare it as a figure.`);
        else if (f.parentColumns[0])
          relations.push({ child: show2([...object.name, f.columns[0]]), parent: show2([...parent.name, f.parentColumns[0]]) });
      }
      return {
        from: label,
        to: label,
        ...own ? {
          key: own.map((c) => {
            const type = keyType(column(c)?.type ?? "", engine);
            return type === "text" ? show2([c]) : { column: show2([c]), type };
          })
        } : {},
        load: isDelta ? { mode: "delta", changed_by: show2([changed.name]), full_check: FULL_CHECK } : { mode: "full" },
        ...date ? { slices: { by: show2([date.name]), size: "month" } } : {}
      };
    });
    return [{ name: nameGroup(members[0]), tables, relations: relations.filter((r, i) => relations.findIndex((o) => o.child === r.child && o.parent === r.parent) === i) }];
  });
  if (groups.length === 0)
    throw new InputError("The list has no table and no view, so there is nothing to plan.");
  const others = inventory.objects.filter((o) => !isTableLike(o.kind)).sort((a, b) => show2(a.name) < show2(b.name) ? -1 : show2(a.name) > show2(b.name) ? 1 : a.kind < b.kind ? -1 : 1);
  for (const o of others)
    if (o.dynamicSql)
      questions.push(`${show2(o.name)} (${o.kind}) uses dynamic SQL. What does it read and write?`);
  for (const cycle of lineage.cycles)
    questions.push(`${cycle.join(", ")} need each other. In which order are they loaded?`);
  for (const hole of lineage.holes)
    questions.push(`${hole.object}: ${hole.because}`);
  const { target } = options;
  const lines = [
    "# A draft. Read every line, and change what is wrong: the names in the target, keys, slices, and full or delta.",
    "# Nothing is approved in it. An exception counts only when a person adds 'approved_by'.",
    'version: "1.0.0"',
    `source: ${flow({ engine, path: options.sourcePath, database: inventory.database === undefined ? undefined : show2([inventory.database]), schemas: schemas.length > 0 ? schemas.map((s) => show2([s])) : undefined })}`,
    `target: ${flow({ engine: target.engine, path: target.path, database: target.database })}`,
    `max_parallel_reads: ${options.maxParallelReads ?? DEFAULT_PARALLEL_READS}   # For the loader and the comparison together. Ask who runs the source`,
    "groups:",
    ...groups.flatMap((g) => [
      `  - name: ${g.name}`,
      "    tables:",
      ...g.tables.flatMap((t) => [
        `      - from: ${scalar(t.from)}`,
        `        to: ${scalar(t.to)}`,
        ...t.key ? [`        key: ${flow(t.key)}`] : [],
        `        load: ${flow(t.load)}`,
        ...t.slices ? [`        slices: ${flow(t.slices)}`] : []
      ]),
      ...g.relations.length > 0 ? ["    relations:", ...g.relations.map((r) => `      - ${flow(r)}`)] : []
    ]),
    ...others.length > 0 ? ["manual_checks:   # Nobody has checked these yet. Without 'approved_by' they stay open", ...others.map((o) => `  - ${flow({ object: show2(o.name), kind: o.kind, because: "Not checked yet" })}`)] : []
  ];
  return { yaml: `${lines.join(`
`)}
`, groups, order: lineage.migrationOrder, questions: [...new Set(questions)] };
}
var MODES = ["none", "full-replace", "watermark"];
function readLoaderConfig(content, what) {
  try {
    return parseYaml(content).value;
  } catch (err) {
    if (err instanceof YamlError)
      throw new InputError(`${what}:${err.position.line}: ${err.message}`);
    throw err;
  }
}
function validateLoaderConfig(loaderConfig, mapping) {
  const config = asObject(loaderConfig);
  if (Object.keys(config).length === 0)
    throw new InputError("The configuration of the loader is empty.");
  const findings = [];
  const entries = config.tables === undefined ? [{}] : config.tables;
  if (!Array.isArray(entries))
    throw new InputError("'tables' in the configuration of the loader has to be a list.");
  const loaded = new Set;
  for (const [i, raw] of entries.entries()) {
    const entry = { ...config, ...asObject(raw) };
    const name = config.tables === undefined ? undefined : [entry.table, entry.source, entry.from].find((n) => typeof n === "string");
    if (config.tables !== undefined && name === undefined)
      throw new InputError(`Entry ${i + 1} of 'tables' in the configuration of the loader does not name its 'table'.`);
    const add2 = (level, rule, message) => findings.push({ level, rule, ...name === undefined ? {} : { table: name }, message });
    if (name !== undefined) {
      let meant = [];
      try {
        meant = findTables(mapping, name);
      } catch {}
      for (const t of meant)
        loaded.add(t);
      if (meant.length === 0)
        add2("warning", "not-in-mapping", "The mapping does not name it, so nobody compares what is loaded.");
    }
    const mode = entry.mode ?? "none";
    if (mode === "none")
      add2("error", "adds-rows-again", `The mode ${entry.mode === undefined ? "is not set, and the default 'none'" : "'none'"} adds every row again on a second run.`);
    else if (mode === "full-replace")
      add2("warning", "empties-target", "The mode 'full-replace' empties the target first. Until the load is finished, or when it fails, rows are missing.");
    else if (mode === "watermark") {
      if (entry.trackModifications !== true)
        add2("warning", "duplicates-changes", "The mode 'watermark' without 'trackModifications: true' adds a changed row a second time.");
      if (entry.trackDeletions !== true)
        add2("warning", "keeps-deleted-rows", "The mode 'watermark' without 'trackDeletions: true' keeps rows that were deleted in the source.");
    } else
      add2("error", "unknown-mode", `This mode is not known. It can be ${MODES.join(", ")}.`);
  }
  if (config.tables !== undefined) {
    for (const t of mapping.groups.flatMap((g) => g.tables))
      if (!loaded.has(t))
        findings.push({ level: "warning", rule: "not-loaded", table: t.label, message: "The mapping names it, and the loader does not load it." });
  }
  const reads = [config.maxParallelReads, config.max_parallel_reads, config.concurrency, ...entries.flatMap((e) => [asObject(e).maxParallelReads, asObject(e).concurrency])].filter((n) => typeof n === "number");
  const most = Math.max(0, ...reads);
  if (mapping.maxParallelReads !== undefined && most > mapping.maxParallelReads) {
    findings.push({ level: "warning", rule: "too-many-reads", message: `The loader may read ${most} times at once, and the mapping allows ${mapping.maxParallelReads} (max_parallel_reads), for the loader and the comparison together. That can overload the source. We cannot enforce the limit on another loader.` });
  }
  return findings;
}

// src/reconcile/reladiff.ts
import crypto4 from "crypto";
import path4 from "path";

// src/reconcile/reladiff_runner.py
var reladiff_runner_default = `#!/usr/bin/env python3
"""Compares the rows of two databases with reladiff, as reladiff.plan.json next to this file says.

    pip install 'reladiff==0.6.0'          # and the driver of each database, such as reladiff[postgresql]
    export RECONCILE_SOURCE_DSN=...        # Only from the environment, never as an argument
    export RECONCILE_TARGET_DSN=...        # Use accounts that can only read
    python3 reladiff_runner.py

It only reads. Values of the data go to the folder private/, which only your user can open. What it prints, and what
the *.manifest.json files have in them, are names and counts. Only when everything went well does it write
reladiff.complete.json, and 'reconcile results --reladiff <this folder>' reads nothing without that file.

This file is always the same, and nothing of a mapping or a login is written into it. It needs macOS or Linux.
"""
import contextlib
import datetime
import decimal
import hashlib
import json
import logging
import os
import re
import stat
import sys
import traceback
import urllib.parse

FORMAT = "1.0.0"
RELADIFF = "0.6.0"
HERE = os.path.dirname(os.path.abspath(__file__))
PLAN, COMPLETE, PRIVATE, ERROR = "reladiff.plan.json", "reladiff.complete.json", "private", "last-error.txt"
SOURCE_DSN, TARGET_DSN = "RECONCILE_SOURCE_DSN", "RECONCILE_TARGET_DSN"
SCHEMES = {"oracle": "oracle", "snowflake": "snowflake", "postgres": "postgresql", "mysql": "mysql", "duckdb": "duckdb"}
#: What reladiff writes for NULL when it calculates the hash of a row, and between two columns.
NULL_TEXT, SEPARATOR = "<null>", "|"
MOST_DIGITS = 38


class Stop(Exception):
    """Nothing can be compared. The message is ours, and has no value and no login in it."""


class NotCompared(Exception):
    """The rows of one table cannot be compared. The code is one that 'reconcile results' knows."""


# --- Files ------------------------------------------------------------------------------------------------------------


class Folder:
    """Everything goes through an open folder, so that nobody can put a link in its place in between."""

    def __init__(self, path, private=False):
        if private:
            with contextlib.suppress(FileExistsError):
                os.mkdir(path, 0o700)
        if not stat.S_ISDIR(os.lstat(path).st_mode):
            raise Stop("The folder '%s' is a link, or no folder. Remove it." % os.path.basename(path))
        self.fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        if os.fstat(self.fd).st_uid != os.getuid():
            raise Stop("The folder '%s' belongs to somebody else." % os.path.basename(path))
        if private:
            os.fchmod(self.fd, 0o700)

    def check(self, name):
        with contextlib.suppress(FileNotFoundError):
            if not stat.S_ISREG(os.lstat(name, dir_fd=self.fd).st_mode):
                raise Stop("'%s' is a link, or no file, so nothing is written there. Remove it." % name)

    def remove(self, name):
        self.check(name)
        with contextlib.suppress(FileNotFoundError):
            os.unlink(name, dir_fd=self.fd)

    def read(self, name):
        try:
            handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=self.fd)
        except OSError:
            raise Stop("'%s' is missing, or is a link. Write it again with 'reconcile reladiff'." % name) from None
        with os.fdopen(handle, "rb") as file:
            return file.read()

    @contextlib.contextmanager
    def replace(self, name):
        """A new file, which takes the place of the old one only when nothing went wrong."""
        self.check(name)
        fresh = ".%s.%s.tmp" % (name, os.urandom(6).hex())
        handle = os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.fd)
        try:
            with os.fdopen(handle, "wb") as file:
                os.fchmod(file.fileno(), 0o600)
                yield file
                file.flush()
                os.fsync(file.fileno())
            self.check(name)
            os.replace(fresh, name, src_dir_fd=self.fd, dst_dir_fd=self.fd)
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(fresh, dir_fd=self.fd)
            raise

    def write_json(self, name, value):
        content = (json.dumps(value, indent=2, sort_keys=True) + "\\n").encode("ascii")
        with self.replace(name) as file:
            file.write(content)
        return hashlib.sha256(content).hexdigest()


# --- Logins -----------------------------------------------------------------------------------------------------------

SECRETS = []


def read_dsn(variable, engine):
    dsn = os.environ.pop(variable, "").strip()
    if not dsn:
        raise Stop("Set %s, such as %s://user:password@host/database." % (variable, SCHEMES[engine]))
    remember_secrets(dsn)
    scheme, sign, rest = dsn.partition("://")
    if scheme == "postgres":
        scheme = "postgresql"
    if not sign or scheme != SCHEMES[engine]:
        raise Stop("%s has to start with %s://, because the mapping says %s." % (variable, SCHEMES[engine], engine))
    return scheme + sign + rest


def remember_secrets(dsn):
    found = {dsn, dsn.partition("://")[2]}
    with contextlib.suppress(ValueError):
        parts = urllib.parse.urlsplit(dsn)
        found.update([parts.netloc, parts.password or "", parts.username or "", parts.hostname or ""])
        found.update(value for _, value in urllib.parse.parse_qsl(parts.query))
    found.update([urllib.parse.unquote(text) for text in found])
    # The longest first, so that a part of one never stays behind.
    SECRETS.extend(text for text in found if len(text) > 2)
    SECRETS.sort(key=len, reverse=True)


def scrub(text):
    for secret in SECRETS:
        text = text.replace(secret, "***")
    return text


# --- Databases --------------------------------------------------------------------------------------------------------

#: What makes everything read as of one moment, and refuses to write. Snowflake has nothing like it, so there the account has to do that.
READ_ONLY = {
    "postgres": "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    "mysql": "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    "oracle": "SET TRANSACTION READ ONLY",
}
CURRENT_DATABASE = {"postgres": "SELECT CURRENT_DATABASE()", "duckdb": "SELECT CURRENT_DATABASE()", "snowflake": "SELECT CURRENT_DATABASE()"}
#: Where upper and lower case name the same column.
ANY_CASE = ("mysql", "duckdb")
PLAIN_NAME = {"oracle": r"[A-Z_][A-Z0-9_$#]*", "snowflake": r"[A-Z_][A-Z0-9_$#]*", "postgres": r"[a-z_][a-z0-9_$#]*", "mysql": r"[^\\W\\d][\\w$#]*", "duckdb": r"[^\\W\\d][\\w$#]*"}


def carry_name(name, source, target):
    """The name a column has in the other database when nobody gave it another one: ORDER_ID of Oracle is order_id in PostgreSQL."""
    if not re.fullmatch(PLAIN_NAME[source], name):
        return name
    if target in ("oracle", "snowflake"):
        return name.upper()
    return re.sub("[A-Z]+", lambda m: m.group().lower(), name) if target == "postgres" else name


class Side:
    """One database, with one connection."""

    def __init__(self, reladiff, engine, dsn):
        self.engine = engine
        if engine == "duckdb":
            open_duckdb_read_only()
        self.db = reladiff.connect(dsn, thread_count=1, shared=False)
        if engine in READ_ONLY:
            self.db.query(READ_ONLY[engine])

    def query(self, sql):
        return [tuple(row) for row in self.db.query(sql, list)]

    def numbers(self, sql):
        """One row of counts. A sum of nothing is NULL."""
        rows = self.query(sql)
        if len(rows) != 1:
            raise RuntimeError("one row was expected")
        return [int(value or 0) for value in rows[0]]

    def name(self, *parts):
        sign = "\`" if self.engine == "mysql" else '"'
        if any(c in part for part in parts for c in "\`\\"'\\\\\\0"):
            raise NotCompared("name")
        return ".".join(sign + part + sign for part in parts)

    def fold(self, column):
        if self.engine == "duckdb":
            return re.sub(r"[A-Z]+", lambda m: m.group(0).lower(), column)
        return column.lower() if self.engine in ANY_CASE else column

    def text(self, value):
        if self.engine == "mysql":
            return "CONVERT(X'%s' USING utf8mb4)" % value.encode("utf-8").hex()
        value = value.replace("'", "''")
        return "'%s'" % (value.replace("\\\\", "\\\\\\\\") if self.engine == "snowflake" else value)

    def find(self, path):
        """The table under the name that the dictionary has for it, and its columns. None when there is no such table."""
        path = tuple(path)
        if len(path) == 3 and self.engine in CURRENT_DATABASE:
            current = self.query(CURRENT_DATABASE[self.engine])[0][0]
            if current == path[0] or (self.engine == "duckdb" and self.fold(str(current)) == self.fold(path[0])):
                path = path[1:]
        self.name(*path)
        if self.engine == "duckdb":
            schema = path[-2] if len(path) > 1 else "main"
            found = self.query(
                "SELECT table_schema, table_name FROM information_schema.tables WHERE table_catalog = %s "
                "AND TRANSLATE(table_schema, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') = %s "
                "AND TRANSLATE(table_name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') = %s"
                % (self.text(path[0]) if len(path) == 3 else "CURRENT_DATABASE()", self.text(self.fold(schema)), self.text(self.fold(path[-1])))
            )
            if len(found) == 1:
                path = path[:-2] + found[0]
        rows = self.query(self.db.select_table_schema(path))
        columns = [Column(self.engine, *row) for row in rows]
        return path, (columns or None)


def open_duckdb_read_only():
    """reladiff opens the file for writing, and makes a new one when the name is wrong."""
    import duckdb

    if not getattr(duckdb.connect, "is_read_only", False):
        connect = duckdb.connect

        def read_only(database, *args, **options):
            return connect(database, *args, **{**options, "read_only": True})

        read_only.is_read_only = True
        duckdb.connect = read_only


# --- Types ------------------------------------------------------------------------------------------------------------

INTEGER, DECIMAL, FLOAT, BOOLEAN, TEXT, UUID, TIME = "integer", "decimal", "float", "boolean", "text", "uuid", "time"
#: The types that reladiff knows how to write in the same way in every database. It passes any other one on as it is.
TYPES = {
    "postgres": {
        "smallint": INTEGER, "integer": INTEGER, "bigint": INTEGER, "numeric": DECIMAL, "decimal": DECIMAL, "real": FLOAT, "double precision": FLOAT, "boolean": BOOLEAN,
        "character": TEXT, "character varying": TEXT, "varchar": TEXT, "text": TEXT, "uuid": UUID, "timestamp without time zone": TIME, "timestamp": TIME, "timestamp with time zone": TIME, "date": TIME,
    },
    "mysql": {
        "tinyint": INTEGER, "smallint": INTEGER, "mediumint": INTEGER, "int": INTEGER, "bigint": INTEGER, "decimal": DECIMAL, "float": FLOAT, "double": FLOAT, "boolean": BOOLEAN,
        "char": TEXT, "varchar": TEXT, "tinytext": TEXT, "text": TEXT, "mediumtext": TEXT, "longtext": TEXT, "datetime": TIME, "timestamp": TIME, "date": TIME,
    },
    "oracle": {
        "number": DECIMAL, "float": FLOAT, "char": TEXT, "nchar": TEXT, "varchar2": TEXT, "nvarchar2": TEXT, "date": TIME,
        "timestamp": TIME, "timestamp with time zone": TIME, "timestamp with local time zone": TIME,
    },
    "snowflake": {"number": DECIMAL, "float": FLOAT, "text": TEXT, "boolean": BOOLEAN, "timestamp_ntz": TIME, "timestamp_ltz": TIME, "timestamp_tz": TIME, "date": TIME},
    "duckdb": {
        "integer": INTEGER, "bigint": INTEGER, "decimal": DECIMAL, "float": FLOAT, "double": FLOAT, "boolean": BOOLEAN, "varchar": TEXT, "uuid": UUID,
        "timestamp": TIME, "timestamp with time zone": TIME,
    },
}
#: Types that a database writes exactly, as long as the same one is on both sides.
WRITTEN_EXACTLY = {"duckdb": ("date", "tinyint", "smallint", "hugeint", "utinyint", "usmallint", "uinteger", "ubigint")}


def whole(value):
    return None if value is None else int(value)


class Column:
    def __init__(self, engine, name, kind, time_digits=None, precision=None, scale=None):
        self.engine, self.name, self.type = engine, name, str(kind)
        # NUMBER, TIMESTAMP(6) WITH TIME ZONE and DECIMAL(10,2) with and without their sizes
        self.base = re.sub(r"\\s+", " ", re.sub(r"\\([^)]*\\)", "", self.type)).strip().lower()
        sizes = [int(n) for n in re.findall(r"\\d+", (re.findall(r"\\(([\\d, ]+)\\)", self.type) or [""])[0])]
        self.family = TYPES[engine].get(self.base)
        self.precision, self.scale = (sizes + [0])[:2] if engine == "duckdb" and sizes else (whole(precision), whole(scale))
        self.has_zone = "with" in self.base.split() and "without" not in self.base or self.base in ("timestamp_tz", "timestamp_ltz")
        # \`claimed\` is how many digits of a second reladiff asks for, and \`real\` how many there can be.
        self.claimed = whole(time_digits)
        if engine == "oracle" and self.base.startswith("timestamp"):
            self.claimed = sizes[0] if sizes else 6
        self.claimed = 6 if self.claimed is None else self.claimed
        self.real = 0 if self.base == "date" else self.claimed


def describe(columns):
    return None if columns is None else [{"name": c.name, "type": c.type} for c in columns]


def finer_than(side, column, digits):
    """A condition for the moments that have more digits of a second than this."""
    name = side.name(column.name)
    if side.engine == "oracle":
        return "MOD(TO_NUMBER(TO_CHAR(%s, 'FF9')), %d) <> 0" % (name, 10 ** (9 - digits))
    if side.engine == "snowflake":
        return "MOD(DATE_PART(NANOSECOND, %s), %d) <> 0" % (name, 10 ** (9 - digits))
    if side.engine == "mysql":
        return "MOD(MICROSECOND(%s), %d) <> 0" % (name, 10 ** (6 - digits))
    return "MOD(CAST(EXTRACT(MICROSECONDS FROM %s) AS BIGINT), %d) <> 0" % (name, 10 ** (6 - digits))


class Pair:
    """A column on both sides, and what reladiff would not see in it."""

    def __init__(self, source, a, target, b):
        self.source, self.target = a, b
        #: Whether reladiff compares it at all, how its values are read, and why a match in it would prove nothing.
        self.projected, self.family, self.lossy = True, None, None
        #: (code, side, condition): rows for which the condition holds could differ without being seen.
        self.checks = []
        sides = ((source, a), (target, b))
        numbers = (INTEGER, DECIMAL, BOOLEAN)
        if a.family is None or b.family is None:
            exact = source.engine == target.engine and a.type == b.type and a.base in WRITTEN_EXACTLY.get(source.engine, ())
            self.family = "exact"
            if not exact:
                self.leave_out("type")
        elif FLOAT in (a.family, b.family) and a.family in numbers + (FLOAT,) and b.family in numbers + (FLOAT,):
            self.leave_out("float")
        elif a.family in numbers and b.family in numbers:
            self.family = "number"
            # reladiff writes both with the smaller number of decimals, and takes a scale it does not know for 0.
            self.digits = min(x.scale or 0 if x.family == DECIMAL else 0 for x in (a, b))
            for side, x in sides:
                if x.family != DECIMAL:
                    continue
                name = side.name(x.name)
                conditions = []
                if x.scale is None or x.scale > self.digits or x.precision is None:
                    conditions.append("%s <> ROUND(%s, %d)" % (name, name, self.digits))
                if x.precision is None or x.precision > MOST_DIGITS:
                    conditions.append("ABS(%s) >= 1%s" % (name, "0" * (MOST_DIGITS - self.digits)))
                if conditions:
                    self.checks.append(("digits", side, " OR ".join(conditions)))
        elif a.family == b.family == TIME:
            self.family = "time"
            digits = min(a.claimed, b.claimed, 6)
            if a.has_zone != b.has_zone:
                self.leave_out("zone")
                return
            for side, x in sides:
                if x.real > digits:
                    self.checks.append(("digits", side, finer_than(side, x, digits)))
        elif a.family == b.family == UUID:
            self.family = "uuid"
        elif a.family == b.family == TEXT:
            self.family = "text"
            for side, x in sides:
                self.checks.extend((code, side, condition) for code, condition in unseen_texts(side, x))
        else:
            self.leave_out("type")

    def leave_out(self, reason):
        self.projected, self.lossy, self.checks = False, reason, []


def unseen_texts(side, column):
    """In the hash of a row, reladiff writes NULL as a text, and puts a sign between the columns that a text can have too."""
    name = side.name(column.name)
    yield "null-text", "%s = %s" % (name, side.text(NULL_TEXT))
    yield "separator", "%s LIKE '%%%s%%'" % (name, SEPARATOR)
    if side.engine == "oracle":
        yield "length", "LENGTHB(%s) > 1024" % name
        if column.base.startswith("n"):
            yield "characters", "TO_NCHAR(TO_CHAR(%s)) <> %s" % (name, name)
    if side.engine == "mysql":
        # reladiff reads with 3 bytes for each character, and MySQL makes a question mark of the others.
        yield "characters", "HEX(CONVERT(%s USING utf8mb4)) REGEXP '^(..)*F[0-4]'" % name


# --- One table --------------------------------------------------------------------------------------------------------


class Table:
    def __init__(self, plan, source, target):
        self.plan, self.source, self.target = plan, source, target
        self.where = plan["onlyRows"]
        self.pairs, self.lossy = [], {}
        self.source_path, self.source_columns = source.find(plan["fromPath"])
        self.target_path, self.target_columns = target.find(plan["toPath"])

    def match_columns(self):
        """Pairs every column of the source with the one in the target, the key first. This is the order of the cells in every line."""
        plan, source, target = self.plan, self.source, self.target
        if self.source_columns is None or self.target_columns is None:
            raise NotCompared("no-table")
        before = {}
        for c in self.source_columns:
            folded = source.fold(c.name)
            if folded in before:
                raise NotCompared("ambiguous-column")
            before[folded] = c
        after = {}
        for c in self.target_columns:
            folded = target.fold(c.name)
            if folded in after:
                raise NotCompared("ambiguous-column")
            after[folded] = c
        renamed = {source.fold(r["from"]): r["to"] for r in plan["columnRenames"]}
        skipped = {source.fold(c) for c in plan["skippedColumns"]}
        keys = [source.fold(k["column"]) for k in plan["keys"]]
        needed = keys + [source.fold(e["column"]) for e in plan["expected"]]
        if any(c not in before for c in needed + list(renamed) + list(skipped)):
            raise NotCompared("unknown-column")
        taken = set()
        for column in keys + [c for c in before if c not in keys and c not in skipped]:
            wanted = target.fold(renamed.get(column) or carry_name(before[column].name, source.engine, target.engine))
            if wanted not in after:
                if column in needed:
                    raise NotCompared("missing-column")
                continue
            if wanted in taken:
                raise NotCompared("same-target")
            taken.add(wanted)
            try:
                pair = Pair(source, before[column], target, after[wanted])
            except NotCompared:
                if column in needed:
                    raise
                self.lossy[before[column].name] = "name"
                continue
            self.pairs.append(pair)

    def check_losses(self):
        """Looks for values that reladiff would not see. Only when there are none, a match of the column counts."""
        found = {}
        for side in (self.source, self.target):
            checks = [(pair, code, condition) for pair in self.pairs for code, of, condition in pair.checks if of is side]
            for start in range(0, len(checks), 50):
                part = checks[start : start + 50]
                sums = ", ".join("SUM(CASE WHEN %s THEN 1 ELSE 0 END)" % condition for _, _, condition in part)
                for (pair, code, _), rows in zip(part, side.numbers("SELECT %s FROM %s" % (sums, self.rows_of(side)))):
                    if rows > 0:
                        found.setdefault(code, set()).add(pair)
        # A value moves over the border between two columns only when both can have the sign in it.
        if len(found.get("separator", ())) < 2:
            found.pop("separator", None)
        for code, pairs in found.items():
            for pair in pairs:
                pair.lossy = pair.lossy or code
        self.lossy.update((pair.source.name, pair.lossy) for pair in self.pairs if pair.lossy)

    def rows_of(self, side, more=None):
        path = self.source_path if side is self.source else self.target_path
        # On lines of their own, because a condition can end with a comment.
        conditions = (["(\\n%s\\n)" % self.where] if self.where else []) + ([more] if more else [])
        return side.name(*path) + (" WHERE " + " AND ".join(conditions) if conditions else "")

    def key_names(self, side):
        return [side.name((p.source if side is self.source else p.target).name) for p in self.keys]

    def check_keys(self):
        self.keys = self.pairs[: len(self.plan["keys"])]
        for pair in self.keys:
            is_number = pair.family == "number" and pair.digits == 0 and BOOLEAN not in (pair.source.family, pair.target.family)
            is_text = pair.family == "text" and "mysql" not in (self.source.engine, self.target.engine)
            if pair.lossy or not pair.projected or not (is_number or is_text or pair.family == "uuid"):
                raise NotCompared("key-type")
        for side in (self.source, self.target):
            for pair, name in zip(self.keys, self.key_names(side)):
                if pair.family != "text":
                    continue
                others = {
                    "postgres": "%s !~ '^[0-9A-Za-z_ -]+$'",
                    "duckdb": "NOT REGEXP_FULL_MATCH(%s, '[0-9A-Za-z_ -]+')",
                    "snowflake": "NOT RLIKE(%s, '[0-9A-Za-z_ -]+')",
                    "oracle": "NOT REGEXP_LIKE(%s, '^[0-9A-Za-z_ -]+$')",
                }[side.engine] % name
                if side.numbers("SELECT COUNT(*) FROM " + self.rows_of(side, others))[0] > 0:
                    raise NotCompared("key-text")

    def count(self, side):
        """Rows, rows without a complete key, and the keys that more than one row has. reladiff says nothing about the last two."""
        names = self.key_names(side)
        empty = " OR ".join("%s IS NULL" % n for n in names)
        rows, nulls = side.numbers("SELECT COUNT(*), SUM(CASE WHEN %s THEN 1 ELSE 0 END) FROM %s" % (empty, self.rows_of(side)))
        there = " AND ".join("%s IS NOT NULL" % n for n in names)
        twice = side.query("SELECT %s, COUNT(*) FROM %s GROUP BY %s HAVING COUNT(*) > 1" % (", ".join(names), self.rows_of(side, there), ", ".join(names)))
        return rows, nulls, twice

    def segment(self, reladiff, side):
        columns = [p.source.name if side is self.source else p.target.name for p in self.pairs if p.projected]
        keys = columns[: len(self.keys)]
        path = self.source_path if side is self.source else self.target_path
        segment = reladiff.connect_to_table(side.db, path, key_columns=tuple(keys), extra_columns=tuple(columns[len(keys) :]), where="\\n%s\\n" % self.where if self.where else None)
        # \`refine\` guesses from a few rows that a text is a UUID, and then ignores spaces around it.
        segment = segment.with_schema(refine=False, allow_empty_table=True)
        if any(p.family == "text" for p in self.keys):
            from sqeleton.abcs.database_types import String_VaryingAlphanum

            for name, pair in zip(keys, self.keys):
                if pair.family == "text":
                    segment._schema[name] = String_VaryingAlphanum()
        return segment

    def compare(self, reladiff, folder):
        """Writes a line for each row that is only on one side, and for each key that is there twice."""
        checked = [(i, e, p) for e in self.plan["expected"] if e.get("pairs") for i, p in enumerate(self.pairs) if self.source.fold(p.source.name) == self.source.fold(e["column"]) and p.projected]
        at = {id(p): i for i, p in enumerate([p for p in self.pairs if p.projected])}
        if any(p.family not in ("number", "text") for _, _, p in checked):
            raise NotCompared("pair-type")
        (source_rows, source_nulls, source_twice), (target_rows, target_nulls, target_twice) = self.count(self.source), self.count(self.target)
        there = " AND ".join("%s IS NOT NULL" % n for n in self.key_names(self.source))
        pairs = []
        for _, rule, pair in checked:
            for number, change in enumerate(rule["pairs"]):
                condition = equals(self.source, pair, change["from"])
                all_rows = self.source.numbers("SELECT COUNT(*) FROM " + self.rows_of(self.source, condition))[0]
                with_key = self.source.numbers("SELECT COUNT(*) FROM " + self.rows_of(self.source, "%s AND %s" % (condition, there)))[0]
                pairs.append({"id": rule["id"], "pair": number, "sourceRows": all_rows, "comparableRows": with_key, "changed": 0, "at": at[id(pair)], "family": pair.family, "from": change["from"]})

        a, b = self.segment(reladiff, self.source), self.segment(reladiff, self.target)
        width = len([p for p in self.pairs if p.projected])
        # The databases order texts in different ways, so a table with a text as its key is read in one piece.
        options = {"bisection_threshold": float("inf")} if any(p.family == "text" for p in self.keys) else {}
        only = {"-": 0, "+": 0}
        name = self.plan["slug"] + ".diff.jsonl"
        digest, lines = hashlib.sha256(), 0
        with folder.replace(name) as file:

            def write(value):
                nonlocal lines
                line = (json.dumps(value) + "\\n").encode("ascii")
                digest.update(line)
                file.write(line)
                lines += 1

            for sign, twice in (("2-", source_twice), ("2+", target_twice)):
                for row in twice:
                    write([sign, [cell_of(v) for v in row[:-1]], int(row[-1])])
            with reladiff.diff_tables(a, b, algorithm=reladiff.Algorithm.HASHDIFF, allow_empty_tables=True, skip_sort_results=True, max_threadpool_size=1, **options) as diff:
                counts = collect_counts(diff.info_tree)
                for sign, row in diff:
                    cells = [cell_of(v) for v in row]
                    if sign not in only or len(cells) != width:
                        raise RuntimeError("reladiff wrote a line of another form")
                    only[sign] += 1
                    if sign == "-":
                        for p in pairs:
                            p["changed"] += is_value(cells[p["at"]], p["family"], p["from"])
                    write([sign, cells])
            looked_at = {side: sum(c.get(side, 0) for c in counts) for side in (1, 2)}
            # A row that it did not look at would count as equal.
            if (looked_at[1], looked_at[2]) != (source_rows - source_nulls, target_rows - target_nulls):
                raise NotCompared("not-every-row")
            if only["-"] - only["+"] != looked_at[1] - looked_at[2] or any(p["changed"] > p["comparableRows"] for p in pairs):
                raise RuntimeError("the numbers of rows do not fit together")
        return {
            "stats": {
                "sourceRows": source_rows, "targetRows": target_rows, "sourceDuplicateKeys": len(source_twice), "targetDuplicateKeys": len(target_twice),
                "sourceNullKeys": source_nulls, "targetNullKeys": target_nulls, "onlyInSource": only["-"], "onlyInTarget": only["+"],
            },
            # Rows that still have the old value. When a whole row is the same on both sides, reladiff does not mention it.
            "pairChecks": [{"id": p["id"], "pair": p["pair"], "sourceRows": p["sourceRows"], "comparableRows": p["comparableRows"], "unchangedRows": p["comparableRows"] - p["changed"]} for p in pairs],
            "diffFile": "%s/%s" % (PRIVATE, name), "diffSha256": digest.hexdigest(), "diffLines": lines,
        }


def collect_counts(tree):
    """
    How many rows reladiff looked at. Where the keys of both sides do not begin and end with the same one, it compares several parts,
    and each writes its number over the one before. This keeps all of them.
    """
    counts = []

    class Counted(type(tree.info)):
        @property
        def rowcounts(self):
            return counts[-1] if counts else {}

        @rowcounts.setter
        def rowcounts(self, value):
            counts.append(value)

    # Nothing was compared yet: that starts with the first line that is read.
    object.__setattr__(tree, "info", Counted(tree.info.tables))
    return counts


def cell_of(value):
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8")
    if isinstance(value, decimal.Decimal):
        return format(value, "f")
    return str(value)


def equals(side, pair, value):
    """The rows whose cell is this value of the mapping. A text is never a number, and a number never a text."""
    name = side.name(pair.source.name)
    if value is None:
        return "%s IS NULL" % name
    if pair.family == "number" and not isinstance(value, str):
        column = "CAST(%s AS INTEGER)" % name if pair.source.family == BOOLEAN else name
        return "%s = %s" % (column, format(decimal.Decimal(int(value) if isinstance(value, bool) else value), "f"))
    if pair.family == "text" and isinstance(value, str):
        if side.engine == "mysql":
            return "HEX(CONVERT(%s USING utf8mb4)) = '%s'" % (name, value.encode("utf-8").hex().upper())
        kind = {"oracle": "VARCHAR(1024)", "snowflake": "STRING"}.get(side.engine, "VARCHAR")
        return "CAST(%s AS %s) = %s" % (name, kind, side.text(value))
    return "1 = 0"


def is_value(cell, family, value):
    if value is None or cell is None:
        return cell is None and value is None
    if family == "number":
        return not isinstance(value, str) and decimal.Decimal(cell) == decimal.Decimal(int(value) if isinstance(value, bool) else value)
    return isinstance(value, str) and cell == value


# --- The run ----------------------------------------------------------------------------------------------------------


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def compare_table(reladiff, plan, plan_sha, table, source, target, folder, private):
    started = now()
    result = {"notCompared": None, "stats": None, "pairChecks": [], "diffFile": None, "diffSha256": None, "diffLines": 0}
    data = Table(table, source, target)
    try:
        data.match_columns()
        data.check_losses()
        data.check_keys()
        result.update(data.compare(reladiff, private))
    except NotCompared as reason:
        result["notCompared"] = str(reason)
    manifest = {
        "completed": True, "version": FORMAT, "mappingSha": plan["mappingSha"], "planSha256": plan_sha, "tableSha": table["tableSha"], "group": table["group"], "from": table["from"], "to": table["to"],
        "sourceEngine": plan["sourceEngine"], "targetEngine": plan["targetEngine"], "run": plan["run"], "cutOff": plan["cutOff"], "started": started, "finished": now(),
        "columnsOrder": [{"source": p.source.name, "target": p.target.name, "family": p.family} for p in data.pairs if p.projected],
        "sourceSchema": describe(data.source_columns), "targetSchema": describe(data.target_columns),
        "lossyColumns": [{"column": c, "because": code} for c, code in sorted(data.lossy.items())], **result,
    }
    stats = result["stats"]
    say = "not compared (%s)" % result["notCompared"] if stats is None else "%d rows and %d rows, %d lines of differences" % (stats["sourceRows"], stats["targetRows"], result["diffLines"])
    print(scrub("%s -> %s: %s" % (table["from"], table["to"], say)))
    return {"slug": table["slug"], "manifestSha256": folder.write_json(table["slug"] + ".manifest.json", manifest)}


def run(folder, private):
    # Invalidate any previous completion marker immediately before fallible argument or plan parsing.
    folder.remove(COMPLETE)
    private.remove(ERROR)
    if len(sys.argv) > 1:
        raise Stop("It takes no arguments. The logins come from %s and %s." % (SOURCE_DSN, TARGET_DSN))
    raw_plan = folder.read(PLAN).decode("utf-8")
    plan = json.loads(raw_plan, parse_float=decimal.Decimal)
    if not isinstance(plan, dict) or plan.get("version") != FORMAT:
        raise Stop("The plan has another version than this script. Write both again with 'reconcile reladiff'.")
    canonical_plan = json.dumps(json.loads(raw_plan), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    plan_sha = hashlib.sha256(canonical_plan.encode("utf-8")).hexdigest()
    for table in plan["tables"]:
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", table["slug"]):
            raise Stop("The plan has a name that is no name of a file.")
        folder.remove(table["slug"] + ".manifest.json")
        private.remove(table["slug"] + ".diff.jsonl")
    logins = [read_dsn(SOURCE_DSN, plan["sourceEngine"]), read_dsn(TARGET_DSN, plan["targetEngine"])]

    # This folder is for results. A program must not be loaded from it.
    sys.path[:] = [p for p in sys.path if os.path.abspath(p or os.curdir) != HERE]
    try:
        import reladiff
    except ImportError:
        raise Stop("reladiff is not installed: pip install 'reladiff==%s'" % RELADIFF) from None
    if getattr(reladiff, "__version__", None) != RELADIFF:
        raise Stop("This script needs reladiff %s: pip install 'reladiff==%s'" % (RELADIFF, RELADIFF))

    started = now()
    sides = []
    try:
        for engine, login in zip((plan["sourceEngine"], plan["targetEngine"]), logins):
            sides.append(Side(reladiff, engine, login))
        done = [compare_table(reladiff, plan, plan_sha, table, sides[0], sides[1], folder, private) for table in plan["tables"] if table["eligible"]]
    finally:
        for side in sides:
            with contextlib.suppress(Exception):
                side.db.close()
    folder.write_json(COMPLETE, {
        "completed": True, "version": FORMAT, "reladiff": RELADIFF, "mappingSha": plan["mappingSha"], "planSha256": plan_sha, "sourceEngine": plan["sourceEngine"], "targetEngine": plan["targetEngine"],
        "run": plan["run"], "cutOff": plan["cutOff"], "started": started, "finished": now(), "tables": done,
    })
    print("Done. Now: reconcile results --reladiff <this folder>%s%s" % (" --run " + plan["run"] if plan["run"] else "", " --cut-off " + plan["cutOff"] if plan["cutOff"] else ""))


def main():
    # Messages of the libraries can have logins and values in them.
    logging.disable(logging.CRITICAL)
    os.umask(0o077)
    private = None
    try:
        folder = Folder(HERE)
        private = Folder(os.path.join(HERE, PRIVATE), private=True)
        run(folder, private)
        return 0
    except Stop as problem:
        print(scrub("reladiff_runner: %s" % problem), file=sys.stderr)
    except BaseException as problem:
        print("reladiff_runner: it failed (%s), and nothing counts as compared. What happened is in %s/%s, which can have values of the data in it." % (type(problem).__name__, PRIVATE, ERROR), file=sys.stderr)
        if private is not None:
            with contextlib.suppress(Exception), private.replace(ERROR) as file:
                file.write(scrub(traceback.format_exc()).encode("utf-8", "backslashreplace"))
    return 1


if __name__ == "__main__":
    code = main()
    sys.stdout.flush()
    sys.stderr.flush()
    # A thread of a library that still waits for a database must not keep a failed run alive.
    os._exit(code)
`;

// src/reconcile/results.ts
class ResultError extends Error {
}
var COLUMNS = ["CHECK_ID", "PART", "RESULT"];
function checkOrigin(text, mapping, group, what, expected) {
  const origin = readTracking(text);
  const refuse2 = (problem) => {
    throw new ResultError(`${what} ${problem}`);
  };
  if (origin.sha !== mapping.sha)
    refuse2("was made with another version of the mapping. Write the queries again and run them.");
  if (!origin.tracked) {
    if (expected?.run || expected?.cutOff)
      refuse2("does not say which run or cut-off it belongs to. Write the queries with the same --run and --cut-off, and run them again.");
    return;
  }
  if (origin.group !== group.name)
    refuse2(`is the result of another group, not of ${group.name}.`);
  if (expected && origin.side !== expected.side)
    refuse2(`is the result of the other side, not of the ${expected.side}.`);
  if (origin.run !== expected?.run)
    refuse2(origin.run ? `belongs to the run ${origin.run}${expected?.run ? `, not to ${expected.run}` : `. Say so with --run ${origin.run}`}.` : `belongs to no run, and not to ${expected?.run}.`);
  const moment = (cutOff) => cutOff === undefined ? undefined : readMoment(cutOff);
  if (moment(origin.cutOff) !== moment(expected?.cutOff))
    refuse2(origin.cutOff ? `was read as of ${origin.cutOff}${expected?.cutOff ? `, not as of ${expected.cutOff}` : `. Say so with --cut-off ${origin.cutOff}`}.` : `names no cut-off, and not ${expected?.cutOff}.`);
}
function readResult(content, mapping, group, what, expected) {
  const csv = readColumns2(content, COLUMNS);
  if (!csv)
    throw new ResultError(`${what} has no header with ${COLUMNS.join(", ")}. Save the result as CSV with its header.`);
  const measured = new Map(checksOf(group).map((c) => [c.id, new Map]));
  const done = new Set;
  for (const [i, row] of csv.rows.entries()) {
    const [id, part, result] = row;
    if (id.trim() === END) {
      checkOrigin(result.trim(), mapping, group, what, expected);
      if (i !== csv.rows.length - 1) {
        throw new ResultError(`${what} has extra rows after '${END}' (line ${i + 2}). Save one result per file.`);
      }
      for (const [check, parts2] of measured)
        if (done.size > 0 ? !done.has(check) : parts2.size === 0)
          measured.delete(check);
      return measured;
    }
    const parts = measured.get(id.trim());
    const numbers = result.split(";").map((pair) => /^\s*(\w+)=(.*)$/.exec(pair));
    if (!parts || numbers.some((n) => !n))
      throw new ResultError(`${what} has a line that does not come from our query: number ${i + 1} after the header.`);
    if (part.trim() === DONE && result.trim() === DONE_RESULT) {
      if (done.has(id.trim()))
        throw new ResultError(`${what} has a line twice. Is it the result of one run?`);
      done.add(id.trim());
      continue;
    }
    if (parts.has(part))
      throw new ResultError(`${what} has a line twice. Is it the result of one run?`);
    const record = {};
    for (const match of numbers) {
      const key = match[1];
      if (Object.hasOwn(record, key))
        throw new ResultError(`${what} has the measurement '${key}' twice on line ${i + 2}.`);
      record[key] = match[2].trim();
    }
    parts.set(part, record);
  }
  throw new ResultError(`${what} is not complete: the last line is missing. Many clients show only the first lines, so export all of them.`);
}

// src/reconcile/rows.ts
import crypto3 from "crypto";
var MAX_SAMPLES = 100;

class Digest {
  items = [];
  add(value) {
    this.items.push(crypto3.createHash("sha256").update(JSON.stringify(value)).digest("hex"));
  }
  finish() {
    return crypto3.createHash("sha256").update(this.items.sort().join(`
`)).digest("hex");
  }
}

class CellGroups {
  cells = new Map;
  add(at2, kinds, rows, sample) {
    if (!this.cells.has(at2))
      this.cells.set(at2, new Map);
    const group = this.cells.get(at2).get(kinds.join(" ")) ?? { kinds, rows: 0, samples: [] };
    this.cells.get(at2).set(kinds.join(" "), group);
    group.rows += rows;
    if (group.samples.length < MAX_SAMPLES)
      group.samples.push(sample());
  }
  finish(columns) {
    return [...this.cells].sort(([a], [b]) => a - b).flatMap(([i, groups]) => {
      const fits = new Map;
      for (const { kinds, rows } of groups.values())
        for (const kind of kinds)
          if (canBeApproved(kind))
            fits.set(kind, (fits.get(kind) ?? 0) + rows);
      const byKind = new Map;
      for (const { kinds, rows, samples } of groups.values()) {
        const kind = kinds.reduce((best, k) => (fits.get(k) ?? 0) > (fits.get(best) ?? 0) ? k : best, kinds[0]);
        const known = byKind.get(kind) ?? { column: columns[i], kind, rows: 0, samples: [] };
        byKind.set(kind, { ...known, rows: known.rows + rows, samples: [...known.samples, ...samples].slice(0, MAX_SAMPLES) });
      }
      return [...byKind.values()].sort((a, b) => b.rows - a.rows);
    });
  }
}
var toValue = (v) => typeof v === "boolean" ? BigInt(v) : typeof v === "number" && Number.isInteger(v) ? BigInt(v) : v;
var show2 = (v) => v === null ? null : v instanceof Uint8Array ? `0x${Buffer.from(v).toString("hex")}` : String(v);
var keyOf2 = (row, key) => JSON.stringify(key.map((i) => row[i] === null ? null : canonical(row[i]).slice(1)));
var hashOf = (row) => crypto3.createHash("md5").update(JSON.stringify(row.map(canonical))).digest("base64");
function compareRows(source, target, spec) {
  const pairs = new Map;
  const occurred = new Map(spec.expected.map(({ expected }) => [expected.id, 0]));
  const count2 = (id) => occurred.set(id, occurred.get(id) + 1);
  for (const { at: at2, expected } of spec.expected) {
    for (const { from, to } of expected.pairs ?? []) {
      if (!pairs.has(at2))
        pairs.set(at2, new Map);
      pairs.get(at2).set(canonical(toValue(from)), { to: toValue(to), id: expected.id });
    }
  }
  const translate = (row, onPair) => {
    if (pairs.size === 0)
      return row;
    return row.map((value, i) => {
      const pair = pairs.get(i)?.get(canonical(value));
      if (pair)
        onPair?.(pair.id);
      return pair ? pair.to : value;
    });
  };
  const digest = new Digest;
  const hashItem = (value) => digest.add(value);
  const finalizeDigest = () => {
    result.digest = digest.finish();
    return result;
  };
  const result = {
    source: 0,
    target: 0,
    missing: { rows: 0, samples: [] },
    extra: { rows: 0, samples: [] },
    twiceInSource: { rows: 0, samples: [] },
    twiceInTarget: { rows: 0, samples: [] },
    changed: [],
    expected: occurred,
    digest: ""
  };
  const note = (into, rows, sample) => {
    into.rows += rows;
    if (into.samples.length < MAX_SAMPLES)
      into.samples.push(sample());
  };
  if (spec.key.length === 0) {
    const balance = new Map;
    for (const row of source()) {
      result.source++;
      const hash = hashOf(translate(row, count2));
      balance.set(hash, (balance.get(hash) ?? 0) + 1);
    }
    for (const row of target()) {
      result.target++;
      const hash = hashOf(row);
      balance.set(hash, (balance.get(hash) ?? 0) - 1);
    }
    for (const [hash, n] of balance.entries()) {
      if (n > 0) {
        result.missing.rows += n;
        hashItem(["keyless-missing", hash, n]);
      }
      if (n < 0) {
        result.extra.rows -= n;
        hashItem(["keyless-extra", hash, -n]);
      }
    }
    return finalizeDigest();
  }
  const read = (rows, which) => {
    const hashes = new Map;
    const twice = new Set;
    for (const raw of rows) {
      result[which]++;
      const row = which === "source" ? translate(raw, count2) : raw;
      const key = keyOf2(row, spec.key);
      if (hashes.has(key))
        twice.add(key);
      else
        hashes.set(key, hashOf(row));
    }
    for (const key of twice) {
      hashItem([`twice-${which}`, key]);
      note(which === "source" ? result.twiceInSource : result.twiceInTarget, 1, () => ({ key: JSON.parse(key) }));
    }
    return { hashes, twice };
  };
  const before = read(source(), "source");
  const after = read(target(), "target");
  const changed = new Map;
  for (const [key, hash] of before.hashes) {
    const other = after.hashes.get(key);
    if (other === undefined) {
      hashItem(["missing", key]);
      note(result.missing, 1, () => ({ key: JSON.parse(key) }));
    } else if (other !== hash && !before.twice.has(key) && !after.twice.has(key))
      changed.set(key, undefined);
  }
  for (const key of after.hashes.keys()) {
    if (!before.hashes.has(key)) {
      hashItem(["extra", key]);
      note(result.extra, 1, () => ({ key: JSON.parse(key) }));
    }
  }
  if (changed.size === 0)
    return finalizeDigest();
  for (const raw of source()) {
    const row = translate(raw);
    const key = keyOf2(row, spec.key);
    if (changed.has(key))
      changed.set(key, row);
  }
  const approved = spec.expected.filter(({ expected }) => expected.change);
  const cells = new CellGroups;
  for (const row of target()) {
    const key = keyOf2(row, spec.key);
    const old = changed.get(key);
    if (!old)
      continue;
    for (const [i, value] of row.entries()) {
      if (canonical(old[i]) === canonical(value))
        continue;
      const kinds = kindsOfChange(old[i], value);
      const approval = approved.find(({ at: at2, expected }) => at2 === i && kinds.includes(expected.change));
      if (approval) {
        count2(approval.expected.id);
        continue;
      }
      hashItem(["cell", spec.columns[i], key, canonical(old[i]), canonical(value)]);
      cells.add(i, kinds, 1, () => ({ key: JSON.parse(key), source: show2(old[i]), target: show2(value) }));
    }
  }
  result.changed = cells.finish(spec.columns);
  return finalizeDigest();
}

// src/reconcile/reladiff.ts
var RELADIFF_FOLDER = "reladiff";
var RELADIFF_PLAN_FILE = "reladiff.plan.json";
var RELADIFF_RUNNER_FILE = "reladiff_runner.py";
var RELADIFF_COMPLETE_FILE = "reladiff.complete.json";
var RELADIFF_PRIVATE_FOLDER = "private";
var RELADIFF_RUNNER = reladiff_runner_default;
var FORMAT = "1.0.0";
var RELADIFF_VERSION = "0.6.0";
var slugOf = (table, index) => `t${index + 1}-${table.to.at(-1).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "")}`.replace(/-$/, "");
var hasQuote = (name) => /["'`\\]/.test(name);
function whyNotEligible(table) {
  if (table.key.length === 0)
    return "It has no key, so nobody can say which rows belong together.";
  if (table.depth === "structure")
    return "The mapping compares only its structure.";
  if (table.onlyRows && table.onlyRows.source?.trim() !== table.onlyRows.target?.trim())
    return "'only_rows' does not have the same condition on both sides, so both would not show the same rows.";
  if ([...table.from, ...table.to].some(hasQuote))
    return "Its name has a quote or a backslash in it, which reladiff cannot write.";
  return null;
}
function buildReladiffPlan(mapping, tracking = {}) {
  return {
    version: FORMAT,
    mappingSha: mapping.sha,
    run: tracking.run ?? null,
    cutOff: tracking.cutOff ?? null,
    sourceEngine: mapping.source.engine,
    targetEngine: mapping.target.engine,
    maxParallelReads: mapping.maxParallelReads ?? null,
    tables: mapping.groups.flatMap((g) => g.tables).map((table, i) => {
      const ineligibleReason = whyNotEligible(table);
      return {
        slug: slugOf(table, i),
        group: table.group,
        from: table.label,
        to: table.toLabel,
        fromPath: table.from,
        toPath: table.to,
        tableSha: table.sha,
        depth: table.depth,
        keys: table.key.map((k) => ({ column: k.column, type: k.type })),
        columnRenames: table.renamed.map((r) => ({ from: r.from, to: r.to })),
        skippedColumns: table.skipped.map((s) => s.column),
        onlyRows: ineligibleReason === null && table.onlyRows?.source?.trim() || null,
        expected: table.expected.map((e) => ({ id: e.id, column: e.column, pairs: e.pairs ?? null, change: e.change ?? null, atMost: e.atMost ?? null })),
        eligible: ineligibleReason === null,
        ineligibleReason
      };
    })
  };
}
var text = { type: "string", minLength: 1, maxLength: 1000 };
var sha256 = { type: "string", pattern: "^[0-9a-f]{64}$" };
var rows = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
var orNull = (type) => ({ type: [type, "null"] });
var object = (properties) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
var list = (items) => ({ type: "array", items });
var ORIGIN = { completed: { const: true }, version: { const: FORMAT }, mappingSha: text, planSha256: sha256, sourceEngine: text, targetEngine: text, run: orNull("string"), cutOff: orNull("string"), started: text, finished: text };
function canonicalJson(value) {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
var planShaOf = (plan) => hashOf2(canonicalJson(plan));
var NOT_COMPARED = {
  "no-table": "The table is missing on one side.",
  "unknown-column": "The mapping names a column that the source does not have.",
  "missing-column": "This needs a column that the target does not have.",
  "same-target": "Two columns of the source would become the same column of the target. Give each its own name in 'columns'.",
  "ambiguous-column": "Two distinct columns collide under this database's identifier folding rules and cannot be unambiguously projected.",
  name: "The name of a column it needs has a quote or a backslash in it, which reladiff cannot write.",
  "key-type": "reladiff cannot use the type of the key. It takes whole numbers and UUIDs, and texts everywhere but in MySQL.",
  "key-text": "The key has texts with other signs than letters from A to Z, digits, spaces, '-' and '_', which reladiff cannot sort.",
  "pair-type": "'pairs' are only for texts and numbers here.",
  "not-every-row": "reladiff did not look at every row. For texts as keys, the databases sort in different ways. Or rows were written in between."
};
var LOSSY = {
  type: "reladiff does not know its type, or cannot compare the types of both sides.",
  float: "Its numbers are not exact, and each database writes them in another way. Compare its sum in 'totals', with a tolerance.",
  zone: "Only one side has a time zone.",
  digits: "It has more digits than reladiff compares.",
  "null-text": "It has the text '<null>', which reladiff cannot tell from NULL.",
  separator: "It has a '|' in its texts, and so has another column. reladiff would not see a part that moved from one to the other.",
  length: "It has texts of more than 1024 bytes, and reladiff cuts them off in Oracle.",
  characters: "It has characters that reladiff loses when it reads them.",
  name: "Its name has a quote or a backslash in it, which reladiff cannot write."
};
var STATS = { sourceRows: rows, targetRows: rows, sourceDuplicateKeys: rows, targetDuplicateKeys: rows, sourceNullKeys: rows, targetNullKeys: rows, onlyInSource: rows, onlyInTarget: rows };
var COLUMNS2 = { type: ["array", "null"], items: object({ name: text, type: { type: "string", maxLength: 200 } }) };
var COMPLETE_SCHEMA = new SchemaValidator(object({ ...ORIGIN, reladiff: { const: RELADIFF_VERSION }, tables: list(object({ slug: text, manifestSha256: sha256 })) }), "the result");
var MANIFEST_SCHEMA = new SchemaValidator(object({
  ...ORIGIN,
  tableSha: text,
  group: text,
  from: text,
  to: text,
  columnsOrder: list(object({ source: text, target: text, family: { enum: ["number", "text", "time", "uuid", "exact"] } })),
  sourceSchema: COLUMNS2,
  targetSchema: COLUMNS2,
  lossyColumns: list(object({ column: text, because: { enum: Object.keys(LOSSY) } })),
  notCompared: { enum: [null, ...Object.keys(NOT_COMPARED)] },
  stats: { anyOf: [{ type: "null" }, object(STATS)] },
  pairChecks: list(object({ id: text, pair: rows, sourceRows: rows, comparableRows: rows, unchangedRows: rows })),
  diffFile: orNull("string"),
  diffSha256: { anyOf: [{ type: "null" }, sha256] },
  diffLines: rows
}), "a manifest");
var hashOf2 = (content) => crypto4.createHash("sha256").update(content).digest("hex");
function readReladiffResult(folder, mapping, tracking, workspace) {
  const read = (...names) => {
    const content = readPlainFile(path4.join(folder, ...names), workspace);
    return content ?? refuse2(names.join("/"), names[0] === RELADIFF_COMPLETE_FILE ? `is not there, so the comparison has not finished without an error. Run ${RELADIFF_RUNNER_FILE} again.` : "is missing.");
  };
  const plan = buildReladiffPlan(mapping, tracking);
  const parse = (name, content, schema) => {
    let value;
    try {
      value = JSON.parse(content);
    } catch {
      return refuse2(name, "is not JSON.");
    }
    const issue = schema.validate(value)[0];
    if (issue)
      refuse2(name, `is not a finished result of ${RELADIFF_RUNNER_FILE}${issue.path.length > 0 ? `: look at ${formatPath(issue.path)}` : ""}.`);
    const origin = value;
    checkOrigin2(origin, name, mapping, tracking);
    return origin;
  };
  const complete = parse(RELADIFF_COMPLETE_FILE, read(RELADIFF_COMPLETE_FILE), COMPLETE_SCHEMA);
  const tables = new Map;
  const missing = new Map;
  const listed = new Map(complete.tables.map((t) => [t.slug, t.manifestSha256]));
  const expected = plan.tables.filter((t) => t.eligible).map((t) => t.slug);
  if (listed.size !== complete.tables.length || [...listed.keys()].some((slug2) => !expected.includes(slug2)))
    refuse2(RELADIFF_COMPLETE_FILE, "names a table that the plan does not have.");
  for (const [i, table] of mapping.groups.flatMap((g) => g.tables).entries()) {
    const { slug: slug2, eligible, ineligibleReason } = plan.tables[i];
    if (!eligible || !listed.has(slug2)) {
      missing.set(table, ineligibleReason ?? "It is not in the result of reladiff.");
      continue;
    }
    const name = `${slug2}.manifest.json`;
    const content = read(name);
    if (hashOf2(content) !== listed.get(slug2))
      refuse2(name, `is not the one that ${RELADIFF_COMPLETE_FILE} is about. Somebody changed it, or it is from another run.`);
    const manifest = parse(name, content, MANIFEST_SCHEMA);
    if (manifest.tableSha !== table.sha || manifest.group !== table.group || manifest.from !== table.label || manifest.to !== table.toLabel)
      refuse2(name, "is about another table, or another version of its mapping.");
    const problem = problemWithColumns(manifest, table, mapping);
    if (problem)
      refuse2(name, problem);
    const result = {
      ...manifest.sourceSchema ? { sourceColumns: manifest.sourceSchema } : {},
      ...manifest.targetSchema ? { targetColumns: manifest.targetSchema } : {},
      lossy: manifest.lossyColumns.map((l) => ({ column: l.column, because: LOSSY[l.because] })),
      ms: readMoment(manifest.finished) - readMoment(manifest.started)
    };
    if (manifest.notCompared !== null) {
      if (manifest.stats || manifest.diffFile !== null)
        refuse2(name, "says that the rows were not compared, and has a result of them.");
      result.because = NOT_COMPARED[manifest.notCompared];
    } else {
      const file = `${RELADIFF_PRIVATE_FOLDER}/${slug2}.diff.jsonl`;
      if (!manifest.stats || manifest.diffFile !== file)
        refuse2(name, "does not say where its lines are.");
      const lines = read(RELADIFF_PRIVATE_FOLDER, `${slug2}.diff.jsonl`);
      if (hashOf2(lines) !== manifest.diffSha256)
        refuse2(file, `is not the one that ${name} is about. Somebody changed it.`);
      result.rows = judgeLines(lines, manifest, table, mapping, { lines: file, manifest: name });
    }
    tables.set(table, result);
  }
  const earliestStart = Math.min(readMoment(complete.started), ...[...tables.values()].length === 0 ? [] : []);
  let minStartMs = earliestStart;
  for (const [i] of mapping.groups.flatMap((g) => g.tables).entries()) {
    const { slug: slug2, eligible } = plan.tables[i];
    if (!eligible || !listed.has(slug2))
      continue;
    const manifest = JSON.parse(read(`${slug2}.manifest.json`));
    const ms = readMoment(manifest.started);
    if (ms !== undefined && ms < minStartMs)
      minStartMs = ms;
  }
  return { started: new Date(minStartMs).toISOString(), tables, missing };
}
function refuse2(name, problem) {
  throw new ResultError(`${name} ${problem}`);
}
function checkOrigin2(origin, name, mapping, tracking) {
  const again = "Write the plan again with 'reconcile reladiff', and run it.";
  if (origin.mappingSha !== mapping.sha)
    refuse2(name, `was made with another version of the mapping. ${again}`);
  if (origin.sourceEngine !== mapping.source.engine || origin.targetEngine !== mapping.target.engine)
    refuse2(name, `is about other databases than the mapping. ${again}`);
  if (origin.run !== (tracking.run ?? null))
    refuse2(name, `belongs to another run than ${tracking.run ?? "this one, which has no name"}. Say the same --run for both. ${again}`);
  const moment = (cutOff) => cutOff ? readMoment(cutOff) : undefined;
  if (origin.cutOff === null !== (tracking.cutOff === undefined) || moment(origin.cutOff) !== moment(tracking.cutOff))
    refuse2(name, `was read as of another moment than ${tracking.cutOff ?? "one that nobody named"}. Say the same --cut-off for both. ${again}`);
  const expectedPlanSha = planShaOf(buildReladiffPlan(mapping, { run: tracking.run, cutOff: origin.cutOff ?? undefined }));
  if (origin.planSha256 !== expectedPlanSha)
    refuse2(name, `was made with a modified or outdated plan (${RELADIFF_PLAN_FILE}). ${again}`);
  const [started, finished] = [readMoment(origin.started), readMoment(origin.finished)];
  if (started === undefined || finished === undefined || finished < started)
    refuse2(name, "does not say when it was made.");
}
function problemWithColumns({ columnsOrder, sourceSchema, targetSchema, lossyColumns, notCompared }, table, mapping) {
  const [source, target] = [mapping.source.engine, mapping.target.engine];
  const beforeList = (sourceSchema ?? []).map((c) => plainKey(c.name, source));
  const afterList = (targetSchema ?? []).map((c) => plainKey(c.name, target));
  const before = new Set(beforeList);
  const after = new Set(afterList);
  if (notCompared === null && (before.size !== beforeList.length || after.size !== afterList.length))
    return "has distinct columns that collide under identifier folding.";
  const order = columnsOrder.map((c) => plainKey(c.source, source));
  const lossy = new Set(lossyColumns.map((c) => plainKey(c.column, source)));
  const skipped = new Set(table.skipped.map((s) => plainKey(s.column, source)));
  const wanted = (column) => plainKey(targetColumn(table, column, source, target), target);
  if (new Set(order).size !== order.length || new Set(columnsOrder.map((c) => plainKey(c.target, target))).size !== order.length)
    return "has a column twice.";
  if (columnsOrder.some((c, i) => !before.has(order[i]) || !after.has(plainKey(c.target, target)) || skipped.has(order[i]) || wanted(c.source) !== plainKey(c.target, target)))
    return "compares columns that do not belong together.";
  if ([...lossy].some((c) => !before.has(c)))
    return "names a column that the source does not have.";
  if (notCompared !== null)
    return;
  if (table.key.some((k, i) => order[i] !== plainKey(k.column, source) || lossy.has(order[i])))
    return "does not have the key of the mapping.";
  const forgotten = (sourceSchema ?? []).filter((c) => after.has(wanted(c.name))).map((c) => plainKey(c.name, source)).filter((c) => !order.includes(c) && !lossy.has(c) && !skipped.has(c));
  return forgotten.length > 0 ? `does not say what happened to ${forgotten.length} columns that both sides have.` : undefined;
}
var textOf2 = (value) => value === null ? null : typeof value === "boolean" ? String(Number(value)) : String(value);
function sameCell(a, b, isNumber) {
  if (a === null || b === null || !isNumber)
    return a === b;
  const [x, y] = [readDecimal(a), readDecimal(b)];
  return x && y ? sameNumber(x, y) : a === b;
}
var isCell = (value) => value === null || typeof value === "string";
var isCells = (value, length) => Array.isArray(value) && value.length === length && value.every(isCell);
function judgeLines(content, manifest, table, mapping, names) {
  const stats = manifest.stats;
  const engine = mapping.source.engine;
  const columns = manifest.columnsOrder;
  const width = table.key.length;
  const isNumber = columns.map((c) => c.family === "number");
  const keyOf3 = (cells2) => JSON.stringify(cells2.slice(0, width).map((c, i) => {
    const number = c !== null && isNumber[i] ? readDecimal(c) : undefined;
    return number ? writeDecimal(number) : c;
  }));
  const found = { "-": new Map, "+": new Map };
  const count2 = { "-": 0, "+": 0 };
  const twice = { "-": new Set, "+": new Set };
  const again = { "-": new Set, "+": new Set };
  const digest = new Digest;
  const rules = table.expected.flatMap((e) => {
    const at2 = columns.findIndex((c) => plainKey(c.source, engine) === plainKey(e.column, engine));
    return at2 === -1 ? [] : [{ at: at2, expected: e }];
  });
  const pairs = rules.flatMap(({ at: at2, expected }) => (expected.pairs ?? []).map((p, pair) => {
    const fits2 = p.from === null || typeof p.from === "string" !== isNumber[at2];
    return { at: at2, id: expected.id, pair, from: textOf2(p.from), to: textOf2(p.to), changed: 0, is: (cell) => fits2 && sameCell(cell, textOf2(p.from), isNumber[at2]) };
  }));
  const occurred = new Map(rules.map(({ expected }) => [expected.id, 0]));
  const occur = (id, times) => occurred.set(id, occurred.get(id) + times);
  const lines = content.split(`
`);
  if (lines.pop() !== "" || lines.length !== manifest.diffLines)
    refuse2(names.lines, "does not have as many lines as it should have.");
  for (const [i, line] of lines.entries()) {
    const wrong = () => refuse2(names.lines, `has a line that does not come from ${RELADIFF_RUNNER_FILE}: number ${i + 1}.`);
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      wrong();
    }
    if (!Array.isArray(value))
      return wrong();
    const [sign, cells2, times] = value;
    if ((sign === "2-" || sign === "2+") && value.length === 3 && isCells(cells2, width) && Number.isSafeInteger(times) && times > 1) {
      const side = sign === "2-" ? "-" : "+";
      const key2 = keyOf3(cells2);
      if (twice[side].has(key2))
        wrong();
      twice[side].add(key2);
      digest.add([sign, key2, times]);
      continue;
    }
    if (sign !== "-" && sign !== "+" || value.length !== 2 || !isCells(cells2, columns.length) || cells2.slice(0, width).includes(null))
      return wrong();
    const key = keyOf3(cells2);
    count2[sign]++;
    if (found[sign].has(key))
      again[sign].add(key);
    else
      found[sign].set(key, cells2);
    if (sign === "-") {
      for (const p of pairs)
        if (p.is(cells2[p.at]))
          p.changed++;
    }
    digest.add([sign, cells2]);
  }
  const fits = count2["-"] === stats.onlyInSource && count2["+"] === stats.onlyInTarget && twice["-"].size === stats.sourceDuplicateKeys && twice["+"].size === stats.targetDuplicateKeys && stats.sourceNullKeys <= stats.sourceRows && stats.targetNullKeys <= stats.targetRows && count2["-"] - count2["+"] === stats.sourceRows - stats.sourceNullKeys - (stats.targetRows - stats.targetNullKeys) && ["-", "+"].every((side) => [...again[side]].every((key) => twice[side].has(key)));
  if (!fits)
    refuse2(names.lines, "does not fit to the numbers of rows in its manifest.");
  const samplesOf = (keys) => [...keys].slice(0, MAX_SAMPLES).map((key) => ({ key: JSON.parse(key) }));
  const isTwice = (key) => twice["-"].has(key) || twice["+"].has(key);
  const missing = [...found["-"].keys()].filter((key) => !found["+"].has(key) && !isTwice(key));
  const extra = [...found["+"].keys()].filter((key) => !found["-"].has(key) && !isTwice(key));
  const cells = new CellGroups;
  const differ = (at2, old, value, times, key, allowChangeApproval = true) => {
    const kinds = kindsOfCellChange(old, value, isNumber[at2]);
    const approval = allowChangeApproval ? rules.find((r) => r.at === at2 && r.expected.change !== undefined && kinds.includes(r.expected.change)) : undefined;
    if (approval)
      occur(approval.expected.id, times);
    else
      cells.add(at2, kinds, times, () => ({ ...key === undefined ? {} : { key: JSON.parse(key) }, source: old, target: value }));
  };
  const checks = new Map(manifest.pairChecks.map((c) => [`${c.pair} ${c.id}`, c]));
  if (checks.size !== pairs.length || manifest.pairChecks.length !== pairs.length)
    refuse2(names.manifest, "does not have a check for each of the 'pairs' in the mapping.");
  for (const p of pairs) {
    const check = checks.get(`${p.pair} ${p.id}`);
    if (!check || check.comparableRows > check.sourceRows || check.sourceRows > stats.sourceRows || check.unchangedRows !== check.comparableRows - p.changed)
      return refuse2(names.lines, "does not fit to the checks of the 'pairs' in its manifest.");
    occur(p.id, check.sourceRows);
    if (check.unchangedRows === 0 || sameCell(p.from, p.to, isNumber[p.at]))
      continue;
    digest.add(["unchanged", p.id, p.pair, check.unchangedRows]);
    differ(p.at, p.to, p.from, check.unchangedRows, undefined, false);
  }
  for (const [key, before] of found["-"]) {
    const after = found["+"].get(key);
    if (!after || isTwice(key))
      continue;
    for (const [at2, value] of after.entries()) {
      const pair = pairs.find((p) => p.at === at2 && p.is(before[at2]));
      const old = pair ? pair.to : before[at2];
      if (at2 >= width && !sameCell(old, value, isNumber[at2]))
        differ(at2, old, value, 1, key, pair === undefined);
    }
  }
  digest.add(["without-key", stats.sourceNullKeys, stats.targetNullKeys]);
  return {
    source: stats.sourceRows,
    target: stats.targetRows,
    missing: { rows: missing.length, samples: samplesOf(missing) },
    extra: { rows: extra.length, samples: samplesOf(extra) },
    twiceInSource: { rows: twice["-"].size, samples: samplesOf(twice["-"]) },
    twiceInTarget: { rows: twice["+"].size, samples: samplesOf(twice["+"]) },
    withoutKey: { source: stats.sourceNullKeys, target: stats.targetNullKeys },
    changed: cells.finish(columns.map((c) => c.source)),
    expected: occurred,
    digest: digest.finish()
  };
}
var reladiffHelp = (folder, { run, cutOff }) => [
  `  pip install 'reladiff==${RELADIFF_VERSION}'          # and the driver of each database`,
  "  export RECONCILE_SOURCE_DSN=...             # never as an argument. Use accounts that can only read",
  "  export RECONCILE_TARGET_DSN=...",
  `  python3 ${folder}/${RELADIFF_RUNNER_FILE}`,
  `Then run 'reconcile results --reladiff ${folder}${run ? ` --run ${run}` : ""}${cutOff ? ` --cut-off ${cutOff}` : ""}'.`
];

// src/reconcile/run.ts
import crypto6 from "crypto";

// src/reconcile/sqlite.ts
import { Database as Database2 } from "bun:sqlite";
import crypto5 from "crypto";
import fs3 from "fs";
var writeNumber = (v) => v === null ? "" : typeof v === "number" ? String(Number(v.toPrecision(12))) : String(v);
var asKeyText = (value, type) => {
  if (value === null)
    return null;
  const text2 = value instanceof Uint8Array ? Buffer.from(value).toString("hex") : typeof value === "number" && Number.isInteger(value) ? String(BigInt(value)) : String(value);
  if (type === "char")
    return text2.replace(/ +$/, "");
  return type === "date" ? text2.slice(0, 10) : type === "timestamp" ? text2.slice(0, 19).replace("T", " ") : text2;
};

class SqliteFile {
  which;
  mapping;
  db;
  realPath;
  constructor(file, which, mapping, workspace) {
    this.which = which;
    this.mapping = mapping;
    const stats = checkPlainFile(file, workspace);
    if (!stats)
      throw new Error(`The ${which} '${file}' does not exist.`);
    for (const suffix of ["-wal", "-journal", "-shm"])
      checkPlainFile(`${file}${suffix}`, workspace);
    this.realPath = fs3.realpathSync(file);
    this.db = new Database2(file, { readonly: true, safeIntegers: true });
    this.db.exec("PRAGMA query_only = ON");
    this.db.exec("BEGIN");
  }
  close() {
    this.db.close();
  }
  objects() {
    return this.db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name").all().map((o) => o.name);
  }
  columns(name) {
    const schema = name.length > 1 ? `${quoteName(name.slice(0, -1))}.` : "";
    const columns = this.db.query(`PRAGMA ${schema}table_xinfo(${quoteName(name.slice(-1))})`).all();
    return columns.length > 0 ? columns.filter((c) => c.hidden !== 1n).map((c) => ({ name: c.name, type: c.type })) : undefined;
  }
  *rows(side, columns) {
    const list2 = columns.map((c, i) => `${quoteName([c])} AS c${i}`).join(", ");
    for (const row of this.db.query(`SELECT ${list2} FROM ${quoteName(side.name)}${where(side.onlyRows)}`).iterate())
      yield Object.values(row);
  }
  columnTotals(side, columns) {
    const numbers = (c) => `SUM(CASE WHEN typeof(${c}) IN ('integer', 'real') THEN ${c} END)`;
    return columns.map((name) => {
      const c = quoteName([name]);
      const [values, sum2, min, max] = Object.values(this.db.query(`SELECT COUNT(${c}) AS a, ${numbers(c)} AS b, MIN(${c}) AS c, MAX(${c}) AS d FROM ${quoteName(side.name)}${where(side.onlyRows)}`).get());
      return { "number of values": writeNumber(values), sum: writeNumber(sum2), "smallest value": writeNumber(min), "largest value": writeNumber(max) };
    });
  }
  measure(check) {
    if (check.kind === "counts")
      return this.countKeys(check.table);
    let sql;
    let names;
    if (check.kind === "figure") {
      [sql, names] = [`SELECT PART AS part, RESULT AS a FROM (
${this.which === "source" ? check.figure.sourceSql : check.figure.targetSql}
)`, ["value"]];
    } else if (check.kind === "relation") {
      const end = ({ table, column }) => {
        const side = sideOf(table, this.which, this.mapping);
        return { table: quoteName(side.name), column: quoteName([side.column(column)]), only: side.onlyRows };
      };
      [sql, names] = [`SELECT '' AS part, COUNT(*) AS a${brokenRows(end(check.relation.child), end(check.relation.parent))}`, ["broken"]];
    } else {
      const side = sideOf(check.table, this.which, this.mapping);
      const column = (c) => quoteName([side.column(c)]);
      if (check.kind === "left-out")
        [sql, names] = [`SELECT '' AS part, COUNT(*) AS a FROM ${quoteName(side.name)}`, ["rows"]];
      else {
        const { by, size, sum: sum2 } = check.total;
        const part = size ? `substr(${column(by)}, 1, ${dateLength(size)})` : column(by);
        const sums = sum2.map((s, i) => `, SUM(${column(s)}) AS s${i}`).join("");
        [sql, names] = [`SELECT ${part} AS part, COUNT(*) AS a${sums} FROM ${quoteName(side.name)}${where(side.onlyRows)} GROUP BY ${part}`, ["rows", ...sum2.map((_, i) => `sum${i + 1}`)]];
      }
    }
    const parts = new Map;
    for (const row of this.db.query(sql).iterate()) {
      const [part, ...numbers] = Object.values(row);
      const name = asKeyText(part ?? null, "text") ?? NO_VALUE;
      if (parts.has(name))
        throw new Error("two lines have the same PART.");
      parts.set(name, Object.fromEntries(names.map((n, i) => [n, writeNumber(numbers[i])])));
    }
    return parts;
  }
  countKeys(table) {
    const side = sideOf(table, this.which, this.mapping);
    const parts = new Map;
    if (!table.slices)
      parts.set("", { rows: 0n, keys: 0n });
    const columns = [...table.key.map((k) => k.column), ...table.slices ? [table.slices.by] : []].map(side.column);
    const rows2 = columns.length > 0 ? this.rows(side, columns) : this.db.query(`SELECT 1 AS a FROM ${quoteName(side.name)}${where(side.onlyRows)}`).iterate();
    for (const raw of rows2) {
      const row = columns.length > 0 ? raw : [];
      const slice = table.slices ? asKeyText(row.at(-1), "text")?.slice(0, dateLength(table.slices.size)) ?? NO_VALUE : "";
      const text2 = table.key.map((k, i) => asKeyText(row[i], k.type)).map((t) => t === null ? "N" : `V${[...t].length}:${t}`).join("|");
      const sum2 = parts.get(slice) ?? { rows: 0n, keys: 0n };
      sum2.rows++;
      if (table.key.length > 0)
        sum2.keys += BigInt(`0x${crypto5.createHash("md5").update(text2).digest("hex").slice(0, 12)}`);
      parts.set(slice, sum2);
    }
    return new Map([...parts].map(([part, { rows: n, keys }]) => [part, { rows: String(n), ...table.key.length > 0 ? { keys: String(keys) } : {} }]));
  }
}

// src/reconcile/run.ts
var VALIDATOR = "Snowflake's validator compares this. Reading its result is not built yet.";

class Findings {
  mapping;
  differences = [];
  samples = {};
  notCompared = [];
  expected = [];
  notes = [];
  facts = new Map;
  groups = [];
  rawDigests = [];
  constructor(mapping) {
    this.mapping = mapping;
  }
  noteDigest(tag, value) {
    this.rawDigests.push(crypto6.createHash("sha256").update(JSON.stringify([tag, value])).digest("hex"));
  }
  difference(d, samples = []) {
    const id = `D${this.differences.length + 1}`;
    this.differences.push({ id, ...d });
    if (samples.length > 0)
      this.samples[id] = samples;
    this.noteDigest("diff", [d.group, d.object, d.column ?? "", d.kind, d.rows ?? "", d.what, samples]);
  }
  factsOf(table) {
    const facts = this.facts.get(table) ?? { ms: 0 };
    this.facts.set(table, facts);
    return facts;
  }
  addGroup(group, lines, checks) {
    const tables = group.tables.map((t) => {
      const own = lines.get(t) ?? [];
      for (const s of t.skipped)
        if (!s.approvedBy)
          own.push({ check: `column ${s.column}`, state: "not-compared", detail: "It is out of scope, but nobody approved that." });
      for (const line of own)
        if (line.state === "not-compared")
          this.notCompared.push({ object: `${t.label}, ${line.check}`, because: line.detail });
      return { table: t.label, to: t.toLabel, depth: t.depth, state: worst(own.map((l) => l.state)), checks: own };
    });
    for (const line of checks)
      if (line.state === "not-compared")
        this.notCompared.push({ object: line.check, because: line.detail });
    this.groups.push({ name: group.name, state: worst([...tables, ...checks].map((x) => x.state)), tables, checks });
  }
  finish(options) {
    const { mapping } = this;
    const outOfScope = [];
    const leaveOut = (object2, because, approvedBy) => {
      if (approvedBy)
        outOfScope.push({ object: object2, because, approvedBy });
    };
    for (const o of mapping.outOfScope) {
      leaveOut(o.label, o.because, o.approvedBy);
      if (!o.approvedBy)
        this.notCompared.push({ object: o.label, because: "It is out of scope, but nobody approved that." });
    }
    for (const t of mapping.groups.flatMap((g) => g.tables))
      for (const s of t.skipped)
        leaveOut(`${t.label}.${s.column}`, s.because, s.approvedBy);
    if (!options.cutOff)
      this.notes.push("No cut-off was named. When data was written while it was compared or loaded, differences can come from that.");
    const state = worst([...this.groups.map((g) => g.state), ...this.differences.length > 0 ? ["different"] : [], ...this.notCompared.length > 0 ? ["not-compared"] : []]);
    const comparedAt = (options.now ?? new Date).toISOString();
    return {
      report: {
        state,
        mapping: { file: options.mappingFile, sha: mapping.sha },
        comparedAt,
        ...options.cutOff ? { cutOff: options.cutOff } : {},
        groups: this.groups,
        differences: this.differences,
        notCompared: this.notCompared,
        outOfScope,
        expected: this.expected,
        notes: this.notes
      },
      details: {
        about: `Values of the data, at most ${MAX_SAMPLES} for each difference. Do not commit this file or pass it on, and let no agent read it unless its owner agrees.`,
        mapping: mapping.sha,
        comparedAt,
        groups: Object.fromEntries(mapping.groups.map((g) => [g.name, this.differences.filter((d) => d.group === g.name).map((d) => d.id)])),
        differences: this.samples
      },
      facts: this.facts,
      discrepancyDigest: crypto6.createHash("sha256").update([...this.rawDigests].sort().join(`
`)).digest("hex")
    };
  }
}
function namePlaces(parts, total, size, areSlices = size !== undefined) {
  if (total === 1 && parts[0] === "")
    return "";
  const names = [...new Set(parts.map((p) => publicSlice(p, size)))];
  const shown = areSlices ? `: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", ..." : ""}` : "";
  return `in ${parts.length} of ${total} ${areSlices ? "slices" : "groups"}${shown}`;
}
var sentence = (text2) => `${text2[0].toUpperCase()}${text2.slice(1)}.`;
var samplesOf = (differences) => differences.slice(0, MAX_SAMPLES).map((d) => ({ key: [d.part, ...d.measure ? [d.measure] : []], source: d.source ?? null, target: d.target ?? null }));
function judgeChecks(group, checks, source, target, mapping, findings, lines, failed) {
  const own = [];
  for (const check of checks) {
    const table = "table" in check ? check.table : undefined;
    const add2 = (line) => table ? lines.get(table).push(line) : own.push(line);
    const title = check.kind === "counts" ? check.table.key.length > 0 ? "rows and keys counted" : "rows counted" : check.kind === "left-out" ? "rows left out" : check.kind === "totals" ? `totals by ${check.total.by}` : check.kind === "relation" ? `relation ${check.relation.label}` : `figure ${check.figure.name}`;
    const result = compareCheck(check, source, target, mapping.source.engine);
    if (!result) {
      add2({ check: title, state: "not-compared", detail: failed.get(check.id) ?? "There is no result for it, or not all of its numbers." });
      continue;
    }
    const { parts, differences } = result;
    if (check.kind === "left-out") {
      const all = Number(source.get(check.id)?.get("")?.rows ?? 0);
      const counts = source.get(checks.find((c) => c.kind === "counts" && c.table === check.table).id);
      const compared = [...counts?.values() ?? []].reduce((n, p) => n + Number(p.rows), 0);
      const { because, approvedBy } = check.table.onlyRows;
      add2({ check: title, state: approvedBy ? "matched" : "not-compared", detail: `${count(all - compared, "row")} of ${all.toLocaleString("en-US")} in the source: ${because} (${approvedBy ?? "nobody approved that"})` });
      continue;
    }
    if (check.kind === "relation") {
      const [rawBefore, rawAfter] = [source.get(check.id)?.get("")?.broken, target.get(check.id)?.get("")?.broken];
      if (rawBefore === undefined || rawAfter === undefined || !/^\d+$/.test(rawBefore.trim()) || !/^\d+$/.test(rawAfter.trim())) {
        add2({ check: title, state: "not-compared", detail: "The relationship measurement is missing or malformed on one side." });
        continue;
      }
      const [before, after] = [Number(rawBefore), Number(rawAfter)];
      if (after > before)
        findings.difference({ group: group.name, object: check.relation.label, kind: "relation", what: `${count(after - before, "row")} lost the row they belong to`, rows: after - before });
      add2({ check: title, state: after > before ? "different" : "matched", detail: before === 0 && after === 0 ? "Every row has the row it belongs to." : `Rows without the row they belong to: ${before.toLocaleString("en-US")} in the source, ${after.toLocaleString("en-US")} in the target.` });
      continue;
    }
    if (differences.length === 0) {
      add2({ check: title, state: "matched", detail: parts <= 1 ? "The same on both sides." : `The same in all ${parts} parts.` });
      continue;
    }
    if (check.kind === "counts") {
      const areRows = (d) => d.measure === undefined || d.measure === "rows";
      const places2 = (some) => namePlaces([...new Set(some.map((d) => d.part))], parts, check.table.slices?.size, true);
      const inRows = differences.filter(areRows);
      const onlyKeys = differences.filter((d) => !inRows.some((r) => r.part === d.part));
      const texts = [
        ...inRows.length > 0 ? [{ kind: "row-count", what: `another number of rows ${places2(inRows)}`.trim(), some: inRows }] : [],
        ...onlyKeys.length > 0 ? [{ kind: "keys", what: `the same number of rows, but other keys ${places2(onlyKeys)}`.trim(), some: onlyKeys }] : []
      ];
      add2({ check: title, state: "different", detail: sentence(texts.map((t) => t.what).join(", and ")) });
      findings.noteDigest("check-counts", [group.name, check.table.label, differences]);
      if (!lines.get(check.table).some((l) => l.check === ROWS && l.state !== "not-compared"))
        for (const { kind, what: what2, some } of texts)
          findings.difference({ group: group.name, object: check.table.label, kind, what: what2 }, samplesOf(some));
      continue;
    }
    const places = [...new Set(differences.map((d) => d.part))];
    const what = check.kind === "figure" ? `the figure differs in ${places.length} of ${parts} parts` : `other totals ${namePlaces(places, parts, check.total.size)}`;
    findings.noteDigest(`check-${check.kind}`, [group.name, check.kind === "figure" ? check.figure.name : check.table.label, differences]);
    findings.difference({ group: group.name, object: check.kind === "figure" ? check.figure.name : check.table.label, ...check.kind === "totals" ? { column: check.total.by } : {}, kind: check.kind === "figure" ? "figure" : "group-total", what }, samplesOf(differences));
    add2({ check: title, state: "different", detail: sentence(what) });
  }
  return own;
}
var ROWS = "rows";
var serverFamily = ({ type }) => {
  const t = type.toLowerCase();
  if (/^(?:(?:tiny|small|medium|big|huge|u|utiny|usmall|ubig|uhuge)?int(?:eger)?\d?\b|number|numeric|decimal|float|double|real|bool)/.test(t))
    return "number";
  if (/^(?:n?char|n?varchar|character|(?:tiny|medium|long)?text|n?clob|string)/.test(t))
    return "text";
  if (/^(?:date|timestamp)/.test(t))
    return "time";
  return /^(?:(?:tiny|medium|long)?blob|bytea|(?:var)?binary|(?:long )?raw)/.test(t) ? "bytes" : undefined;
};
var sqliteFamily = ({ type }) => {
  const t = type.toUpperCase();
  if (/INT|REAL|FLOA|DOUB|NUM|DEC|BOOL/.test(t))
    return "number";
  if (/CHAR|CLOB|TEXT/.test(t))
    return "text";
  return /BLOB|BINARY/.test(t) ? "bytes" : undefined;
};
function describeSqliteFailure(err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (/no such (?:table|column)/i.test(msg))
    return "the query named a table or column that does not exist";
  if (/no such function/i.test(msg))
    return "the query used a SQL function that SQLite does not support";
  if (/ambiguous column/i.test(msg))
    return "the query has an ambiguous column name";
  if (/syntax error|incomplete input|unrecognized token/i.test(msg))
    return "the query has a SQL syntax error";
  if (/malformed json|bad json|json path|\bjson\b/i.test(msg))
    return "a row value failed JSON evaluation (details omitted to avoid exposing row data)";
  if (/database is locked|sqlite_busy/i.test(msg))
    return "the database was busy";
  return "the database query failed (raw error omitted to avoid exposing row data)";
}
function openTable(findings, mapping, options, { group, table, from, to, familyOf }, add2) {
  const [engine, targetEngine] = [mapping.source.engine, mapping.target.engine];
  const same2 = (a, b) => plainKey(a, engine) === plainKey(b, engine);
  if (!from) {
    add2({ check: "structure", state: "not-compared", detail: `The source has no ${table.label}. The mapping is wrong, or ${engine === "sqlite" ? "the file is" : "this user may not see it"}.` });
    return;
  }
  const facts = findings.factsOf(table);
  facts.columns = from.map((c) => plainKey(c.name, engine));
  facts.schemaSha = shaOf(from.map((c) => [plainKey(c.name, engine), c.type.toUpperCase()]));
  const known = options.baselines?.get(table)?.columns;
  if (known) {
    const inMapping = new Set([...namedColumns(table), ...table.skipped.map((s) => s.column)].map((c) => plainKey(c, engine)));
    const added = from.filter((_, i) => !known.includes(facts.columns[i]) && !inMapping.has(facts.columns[i])).map((c) => c.name);
    const gone = known.filter((c) => !facts.columns.includes(c));
    if (gone.length > 0)
      findings.notes.push(`${table.label} no longer has ${count(gone.length, "column")} that the last accepted comparison had: ${gone.join(", ")}.`);
    if (added.length > 0) {
      facts.newColumns = added.map((c) => plainKey(c, engine));
      for (const column of added)
        findings.difference({ group: group.name, object: table.label, column, kind: "column-added", what: "the source got this column after the last accepted comparison" });
      add2({
        check: "structure",
        state: "different",
        detail: `The source has ${count(added.length, "new column")}: ${added.join(", ")}. Nothing else of this table was compared, because nobody has decided what the mapping does with it. Name it in 'columns' or 'out_of_scope', or accept the mapping as it is with 'reconcile approve --group ${group.name} --table ${table.label}'.`
      });
      return;
    }
  }
  if (!to) {
    findings.difference({ group: group.name, object: table.label, kind: "table-missing", what: `the target has no ${table.toLabel}` });
    add2({ check: "structure", state: "different", detail: `The target has no ${table.toLabel}.` });
    return;
  }
  const needed = usedColumns(table);
  const unknown = [...new Set([...namedColumns(table), ...table.skipped.map((s) => s.column)])].filter((c) => !from.some((f) => same2(f.name, c)));
  if (unknown.length > 0) {
    add2({ check: "structure", state: "not-compared", detail: `The mapping names columns that ${table.label} does not have: ${unknown.join(", ")}.` });
    return;
  }
  const columns = [];
  const problems = [];
  for (const column of from) {
    if (table.skipped.some((s) => same2(s.column, column.name)))
      continue;
    const wanted = targetColumn(table, column.name, engine, targetEngine);
    const other = to.find((c) => plainKey(c.name, targetEngine) === plainKey(wanted, targetEngine));
    if (!other) {
      problems.push(`${column.name} is missing`);
      findings.difference({ group: group.name, object: table.label, column: column.name, kind: "column-missing", what: `the target has no column ${wanted}` });
      continue;
    }
    columns.push({ source: column.name, target: other.name });
    const [a, b] = [familyOf(column), familyOf(other)];
    if (a && b && a !== b) {
      problems.push(`${column.name} has another type`);
      findings.difference({ group: group.name, object: table.label, column: column.name, kind: "column-type", what: `${column.type} became ${other.type}` });
    }
  }
  const extra = to.filter((c) => !columns.some((x) => x.target === c.name)).map((c) => c.name);
  if (extra.length > 0)
    findings.notes.push(`${table.toLabel} has columns that do not come from the source: ${extra.join(", ")}.`);
  add2({ check: "structure", state: problems.length > 0 ? "different" : "matched", detail: problems.length > 0 ? `${problems.join(", ")}.` : `${count(columns.length, "column")} compared.` });
  const lost = needed.filter((c) => !columns.some((x) => same2(x.source, c)));
  if (lost.length > 0 && table.depth !== "structure") {
    add2({ check: table.depth === "rows" ? ROWS : "totals", state: "not-compared", detail: `This needs columns that the target does not have: ${[...new Set(lost)].join(", ")}.` });
    return;
  }
  return { columns };
}
function compareSqlite(mapping, options) {
  const findings = new Findings(mapping);
  const engine = mapping.source.engine;
  const same2 = (a, b) => plainKey(a, engine) === plainKey(b, engine);
  const source = new SqliteFile(mapping.source.path, "source", mapping, options.workspace);
  let target;
  try {
    target = new SqliteFile(mapping.target.path, "target", mapping, options.workspace);
  } catch (err) {
    source.close();
    throw err;
  }
  const compareAllRows = (group, table, { columns }) => {
    const at2 = (name) => columns.findIndex((c) => same2(c.source, name));
    const result = compareRows(() => source.rows(sideOf(table, "source", mapping), columns.map((c) => c.source)), () => target.rows(sideOf(table, "target", mapping), columns.map((c) => c.target)), { columns: columns.map((c) => c.source), key: table.key.map((k) => at2(k.column)), expected: table.expected.map((expected) => ({ at: at2(expected.column), expected })) });
    const before = findings.differences.length;
    reportRows(group, table, result, findings);
    const compared = `${count(result.source, "row")} in the source, ${result.target.toLocaleString("en-US")} in the target`;
    return { check: ROWS, state: findings.differences.length > before ? "different" : "matched", detail: `${compared}${table.key.length === 0 ? ", compared without a key" : ""}.` };
  };
  const compareTotals = (group, table, { columns }) => {
    const before = source.columnTotals(sideOf(table, "source", mapping), columns.map((c) => c.source));
    const after = target.columnTotals(sideOf(table, "target", mapping), columns.map((c) => c.target));
    let different = 0;
    for (const [i, { source: column }] of columns.entries()) {
      const measures = Object.keys(before[i]).filter((m) => before[i][m] !== after[i][m]);
      if (measures.length === 0)
        continue;
      different++;
      findings.difference({ group: group.name, object: table.label, column, kind: "column-total", what: `another ${measures.join(", another ")}` }, measures.map((m) => ({ key: [m], source: before[i][m], target: after[i][m] })));
    }
    return { check: "totals of the columns", state: different > 0 ? "different" : "matched", detail: different > 0 ? `${count(different, "column")} of ${columns.length} differ.` : `The same in ${count(columns.length, "column")}. Values that were exchanged between rows would not show.` };
  };
  try {
    for (const group of mapping.groups) {
      const lines = new Map(group.tables.map((t) => [t, []]));
      const usable = new Set;
      for (const table of group.tables) {
        const add2 = (line) => lines.get(table).push(line);
        const start = performance.now();
        const facts = findings.factsOf(table);
        for (const { rule, because } of options.baselines?.get(table)?.openApprovals ?? [])
          add2({ check: `approval of '${rule}'`, state: "outdated", detail: because });
        const open = openTable(findings, mapping, options, { group, table, from: source.columns(table.from), to: target.columns(table.to), familyOf: sqliteFamily }, add2);
        facts.ms = performance.now() - start;
        if (!open)
          continue;
        usable.add(table);
        if (table.depth === "structure")
          continue;
        try {
          add2(table.depth === "rows" ? compareAllRows(group, table, open) : compareTotals(group, table, open));
        } catch (err) {
          add2({ check: table.depth === "rows" ? ROWS : "totals of the columns", state: "not-compared", detail: `SQLite refused it: ${describeSqliteFailure(err)}.` });
        }
        facts.ms = performance.now() - start;
      }
      const checks = checksOf(group).filter((c) => c.kind === "relation" || c.kind === "figure" || usable.has(c.table) && c.table.depth !== "structure");
      const failed = new Map;
      const measure = (file, which) => {
        const measured = new Map;
        for (const check of checks) {
          const closed = check.kind === "relation" ? [check.relation.child.table, check.relation.parent.table].find((t) => !usable.has(t)) : undefined;
          if (closed) {
            failed.set(check.id, `${closed.label} was not compared, or not on both sides.`);
            continue;
          }
          const start = performance.now();
          try {
            if (check.kind === "relation") {
              for (const { table, column } of [check.relation.child, check.relation.parent]) {
                const name = sideOf(table, which, mapping);
                if (!file.columns(name.name)?.some((c) => same2(c.name, name.column(column))))
                  throw new Error(`there is no column ${name.column(column)}`);
              }
            }
            measured.set(check.id, file.measure(check));
          } catch (err) {
            failed.set(check.id, `The query failed in the ${which}: ${describeSqliteFailure(err)}.`);
          }
          if ("table" in check)
            findings.factsOf(check.table).ms += performance.now() - start;
        }
        return measured;
      };
      findings.addGroup(group, lines, judgeChecks(group, checks, measure(source, "source"), measure(target, "target"), mapping, findings, lines, failed));
    }
    const known = new Set([...mapping.groups.flatMap((g) => g.tables.map((t) => t.from)), ...mapping.outOfScope.map((o) => o.name)].map((n) => nameKey(n.slice(-1), engine)));
    if (source.realPath === target.realPath)
      for (const t of mapping.groups.flatMap((g) => g.tables))
        known.add(nameKey(t.to.slice(-1), engine));
    const objects = source.objects();
    for (const name of objects)
      if (!known.has(nameKey([name], engine)))
        findings.notCompared.push({ object: name, because: "The mapping does not mention it." });
    for (const o of mapping.outOfScope)
      if (!objects.some((name) => nameKey([name], engine) === nameKey(o.name.slice(-1), engine)))
        findings.notes.push(`${o.label} is out of scope, but the source does not have it.`);
    return findings.finish(options);
  } finally {
    source.close();
    target.close();
  }
}
function reportRows(group, table, result, findings) {
  findings.noteDigest("rows", [group.name, table.label, table.toLabel, result.digest]);
  const add2 = (kind, rows2, what, samples, column) => {
    if (rows2 > 0)
      findings.difference({ group: group.name, object: table.label, ...column ? { column } : {}, kind, what, rows: rows2 }, samples);
  };
  const noKey = table.key.length === 0 ? ", or changed. Without a key, nobody can tell" : "";
  add2("rows-missing", result.missing.rows, `${count(result.missing.rows, "row")} missing in the target${noKey}`, result.missing.samples);
  for (const [side, rows2] of Object.entries(result.withoutKey ?? {}))
    add2("null-key", rows2, `${count(rows2, "row")} in the ${side} whose key has an empty part. Nobody can say which row belongs to them, so they are not compared`, []);
  add2("rows-extra", result.extra.rows, `${count(result.extra.rows, "row")} only in the target${noKey}`, result.extra.samples);
  add2("key-twice-in-source", result.twiceInSource.rows, `${count(result.twiceInSource.rows, "key")} with more than one row in the source. The key of the mapping is not unique`, result.twiceInSource.samples);
  add2("key-twice-in-target", result.twiceInTarget.rows, `${count(result.twiceInTarget.rows, "key")} with more than one row in the target`, result.twiceInTarget.samples);
  for (const { column, kind, rows: rows2, samples } of result.changed)
    add2(kind, rows2, `${count(rows2, "row")}: ${explainChange(kind)}`, samples, column);
  const hits = findings.factsOf(table).hits ??= [];
  for (const e of table.expected) {
    const rows2 = result.expected.get(e.id);
    if (rows2 === undefined) {
      findings.notes.push(`${table.label}: nobody checked the expected difference '${e.id}', because its column was not compared.`);
      continue;
    }
    const exceeded = e.approvedBy !== undefined && e.atMost !== undefined && rows2 > ("rows" in e.atMost ? e.atMost.rows : e.atMost.share * result.source);
    hits.push({ expected: e, rows: rows2, of: result.source, exceeded });
    findings.expected.push({ table: table.label, id: e.id, rows: rows2, of: result.source, atMost: e.atMostText, because: e.because, approvedBy: e.approvedBy });
    if (rows2 === 0)
      findings.notes.push(`${table.label}: the expected difference '${e.id}' did not occur. The mapping is wrong, or the source has no such value any more.`);
    else if (!e.approvedBy)
      add2("not-approved", rows2, `${count(rows2, "row")} changed as in '${e.id}', and nobody approved that`, [], e.column);
    else if (exceeded)
      add2("more-than-approved", rows2, `${count(rows2, "row")} changed as in '${e.id}', and at most ${e.atMostText} were approved`, [], e.column);
  }
}
var NO_QUERIES = "Nobody ran the queries of 'reconcile sql' for it.";
function reportReladiff(group, table, reladiff, mapping, options, findings) {
  const lines = [];
  const add2 = (line) => lines.push(line);
  for (const { rule, because } of options.baselines?.get(table)?.openApprovals ?? [])
    add2({ check: `approval of '${rule}'`, state: "outdated", detail: because });
  const result = reladiff.tables.get(table);
  if (!result) {
    for (const check of table.depth === "structure" ? ["structure"] : ["structure", ROWS])
      add2({ check, state: "not-compared", detail: reladiff.missing.get(table) ?? VALIDATOR });
    return lines;
  }
  findings.factsOf(table).ms = result.ms;
  const open = openTable(findings, mapping, options, { group, table, from: result.sourceColumns, to: result.targetColumns, familyOf: serverFamily }, add2);
  if (!open)
    return lines;
  for (const { column, because } of result.lossy)
    add2({ check: `column ${column}`, state: "not-compared", detail: because });
  if (!result.rows) {
    if (!lines.some((l) => l.check === ROWS))
      add2({ check: ROWS, state: "not-compared", detail: result.because ?? VALIDATOR });
    return lines;
  }
  const before = findings.differences.length;
  reportRows(group, table, result.rows, findings);
  add2({ check: ROWS, state: findings.differences.length > before ? "different" : "matched", detail: `${count(result.rows.source, "row")} in the source, ${result.rows.target.toLocaleString("en-US")} in the target, compared with reladiff.` });
  return lines;
}
function compareResults(mapping, results, options, reladiff) {
  const findings = new Findings(mapping);
  for (const group of mapping.groups) {
    const lines = new Map(group.tables.map((t) => [
      t,
      reladiff ? reportReladiff(group, t, reladiff, mapping, options, findings) : [{ check: "structure", state: "not-compared", detail: VALIDATOR }, ...t.depth === "structure" ? [] : [{ check: t.depth === "rows" ? ROWS : "totals of the columns", state: "not-compared", detail: VALIDATOR }]]
    ]));
    const measured = results.get(group.name);
    const checks = checksOf(group).filter((c) => measured !== undefined || c.kind !== "counts" || !reladiff?.tables.get(c.table)?.rows);
    const { source, target } = measured ?? { source: new Map, target: new Map };
    findings.addGroup(group, lines, judgeChecks(group, checks, source, target, mapping, findings, lines, new Map(measured ? [] : checks.map((c) => [c.id, NO_QUERIES]))));
  }
  findings.notCompared.push({ object: "All other objects of the source", because: "This compares only what the mapping names. 'reconcile inventory' lists the others." });
  return findings.finish(options);
}

// src/reconcile/status.ts
var at2 = (moment) => readMoment(moment);
var latest = (items, valueOf) => items.reduce((best, item) => best === undefined || valueOf(item) >= valueOf(best) ? item : best, undefined);
var resolved = new WeakMap;
function tablesOf(mapping, from, to) {
  const known = resolved.get(mapping) ?? new Map;
  resolved.set(mapping, known);
  const key = JSON.stringify([from, to]);
  if (!known.has(key)) {
    let tables = [];
    try {
      tables = findTables(mapping, from, to);
    } catch {}
    known.set(key, tables);
  }
  return known.get(key);
}
var comparedAs = (entry, table, mapping) => entry.group === table.group ? entry.tables.find((t) => tablesOf(mapping, t.from, t.to).includes(table)) : undefined;
function readBaseline(table, entries, mapping) {
  const approvals = [];
  let accepted;
  const overflow = new Map;
  let columns;
  let newColumns = [];
  let last;
  const isApproved = (tableSha, rule, ruleSha, after) => approvals.some(({ index, entry }) => index > after && entry.table_sha === tableSha && (entry.rule_id === undefined || entry.rule_id === rule && entry.rule_sha === ruleSha));
  const isWholeTableApproved = (tableSha, after) => approvals.some(({ index, entry }) => index > after && entry.table_sha === tableSha && entry.rule_id === undefined);
  const replacedRules = (now) => [...overflow.keys()].filter((id) => !now.includes(id));
  const accept = (compared) => {
    if (compared.state !== "matched")
      return;
    const hits = compared.expected_hits ?? [];
    const next = new Map(accepted);
    const replaced = replacedRules(hits.map((h) => h.id));
    for (const { id, rule_sha } of hits) {
      const prev = accepted?.get(id);
      const known = overflow.has(id) ? false : accepted === undefined ? replaced.length === 0 : prev !== undefined && prev.ruleSha === rule_sha && prev.tableSha === compared.table_sha;
      if (!known && !isApproved(compared.table_sha, id, rule_sha, overflow.get(id) ?? -1)) {
        continue;
      }
      next.set(id, { tableSha: compared.table_sha, ruleSha: rule_sha });
      overflow.delete(id);
    }
    for (const id of replaced) {
      const exceededAt = overflow.get(id);
      if (isWholeTableApproved(compared.table_sha, exceededAt))
        overflow.delete(id);
    }
    accepted = next;
  };
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "compare") {
      const compared = comparedAs(entry, table, mapping);
      if (!compared)
        continue;
      for (const hit of compared.expected_hits ?? [])
        if (hit.exceeded)
          overflow.set(hit.id, index);
      if (compared.new_columns)
        newColumns = [...new Set([...newColumns, ...compared.new_columns])];
      else if (compared.source_columns)
        [columns, newColumns] = [compared.source_columns, []];
      last = compared;
      accept(compared);
    } else if (entry.kind === "approve" && entry.group === table.group && tablesOf(mapping, entry.from, entry.to).includes(table)) {
      approvals.push({ index, entry });
      if (entry.rule_id === undefined && entry.table_sha === table.sha && columns)
        [columns, newColumns] = [[...columns, ...newColumns], []];
      if (last)
        accept(last);
    }
  }
  const openApprovals = table.expected.flatMap((rule) => {
    const renew = `A person has to renew it: 'reconcile approve --group ${table.group} --table ${table.label} --rule ${rule.id}'.`;
    const exceeded = overflow.get(rule.id);
    if (exceeded !== undefined)
      return isApproved(table.sha, rule.id, rule.sha, exceeded) ? [] : [{ rule: rule.id, because: `It is open again, because more rows differed than were approved, in the run ${entries[exceeded].run}. ${renew}` }];
    const prev = accepted?.get(rule.id);
    const isNew = accepted ? prev === undefined || prev.ruleSha !== rule.sha || prev.tableSha !== table.sha : replacedRules(table.expected.map((e) => e.id)).length > 0;
    if (!isNew || isApproved(table.sha, rule.id, rule.sha, -1))
      return [];
    if (!accepted)
      return [{ rule: rule.id, because: `It replaces a rule that covered more rows than were approved. ${renew}` }];
    const whatChanged = !prev ? "was added" : prev.ruleSha !== rule.sha ? "changed" : "depends on a table mapping that changed";
    return [{ rule: rule.id, because: `It is open again, because the rule ${whatChanged} after the table matched. ${renew}` }];
  });
  return { ...columns ? { columns } : {}, openApprovals };
}
var readBaselines = (mapping, entries) => new Map(mapping.groups.flatMap((g) => g.tables).map((t) => [t, readBaseline(t, entries, mapping)]));
function readHistories(mapping, entries) {
  const baselines = readBaselines(mapping, entries);
  const histories = new Map([...baselines].map(([table, baseline]) => [table, { loads: [], recorded: false, unclear: [], compared: [], baseline }]));
  const unknown = new Set;
  for (const entry of entries) {
    if (entry.kind === "compare") {
      for (const [table, history] of histories) {
        const compared = comparedAs(entry, table, mapping);
        if (compared)
          history.compared.push({ entry, table: compared });
      }
    }
    if (entry.kind !== "load")
      continue;
    const meant = tablesOf(mapping, entry.table, entry.target);
    if (meant.length === 0)
      unknown.add(entry.table);
    const own = meant.filter((t) => t.group === entry.group);
    for (const table of own.length > 0 ? own : meant) {
      const history = histories.get(table);
      history.loads.push(entry);
      const targetVerified = entry.target !== undefined || entry.mapping === mapping.sha;
      if (own.length === 1 && targetVerified)
        history.recorded = true;
      if (own.length > 1 || own.length === 1 && !targetVerified)
        history.unclear.push(entry.run);
    }
  }
  return { histories, notes: [...unknown].sort().map((name) => `The record has loads of ${name}, which the mapping does not name.`) };
}
var ALL = "";
var slicesOf = (load) => load.slices && load.slices.length > 0 && !load.slices.includes(ALL) ? load.slices : [ALL];
var isIn = (part, whole) => part === whole || whole === ALL || whole !== NO_VALUE && part.startsWith(`${whole}-`);
var overlap = (a, b) => slicesOf(a).flatMap((x) => slicesOf(b).flatMap((y) => isIn(x, y) ? [x] : isIn(y, x) ? [y] : []));
function openCollisions(loads) {
  const inTime = loads.map((load) => ({ load, from: at2(load.started), to: at2(load.finished) })).sort((a, b) => a.from - b.from);
  const collisions = [];
  for (const [i, a] of inTime.entries()) {
    for (const b of inTime.slice(i + 1)) {
      if (b.from >= a.to)
        break;
      if (a.from < b.to)
        for (const slice of new Set(overlap(a.load, b.load)))
          collisions.push({ slice, a, b });
    }
  }
  const replaces = (load, slice) => slicesOf(load).some((s) => s === ALL ? load.mode === "full" : isIn(slice, s));
  const isClean = (x, slice) => !collisions.some((c) => (c.a === x || c.b === x) && (isIn(c.slice, slice) || isIn(slice, c.slice)));
  return collisions.filter(({ slice, a, b }) => !inTime.some((x) => x.from >= Math.max(a.to, b.to) && replaces(x.load, slice) && isClean(x, slice))).map(({ slice, a, b }) => ({ slice, runs: [a.load.run, b.load.run] }));
}
function judgeTable(table, history, now) {
  const { loads, compared, baseline } = history;
  const found = [];
  const add2 = (state, because) => found.push({ state, because });
  const last = latest(compared, (c) => at2(c.entry.started));
  const lastLoad = latest(loads, (l) => at2(l.finished));
  if (!history.recorded) {
    const unclear = history.unclear.at(-1);
    add2("not-compared", unclear ? `The load ${unclear} does not say which of the targets of ${table.label} it is about.` : "The record has no load of it, so nobody can say whether a result is outdated.");
  }
  if (!last)
    add2("not-compared", "No comparison of it is recorded.");
  else {
    const started = at2(last.entry.started);
    const run = `the comparison of the run ${last.entry.run}`;
    if (last.table.state === "different")
      add2("different", `The latest comparison, in the run ${last.entry.run}, found differences without a decision.`);
    if (last.table.state === "not-compared")
      add2("not-compared", `The latest comparison, in the run ${last.entry.run}, was not complete.`);
    if (last.table.state === "outdated")
      add2("outdated", `The latest comparison, in the run ${last.entry.run}, says so.`);
    const later = loads.filter((l) => at2(l.finished) >= started);
    if (later.length > 0)
      add2("outdated", `The load ${latest(later, (l) => at2(l.finished)).run} ended after ${run} had started.`);
    if (started > now)
      add2("outdated", `The time of ${run} is in the future, so nobody can say what was loaded before it.`);
    if (last.table.table_sha !== table.sha)
      add2("outdated", `Its mapping changed after ${run}.`);
    const { load } = table;
    if (load?.mode === "delta" && load.fullCheckMs !== undefined) {
      const full = latest(compared.filter((c) => c.table.depth === "rows" && c.table.state === "matched"), (c) => at2(c.entry.started));
      const age = full && now - at2(full.entry.started);
      if (age === undefined)
        add2("outdated", "Its full check of all rows is due: none has matched yet. A delta check never relies on changed_by alone.");
      else if (age > load.fullCheckMs)
        add2("outdated", `Its full check of all rows is overdue: the last one that matched is ${showDuration(age)} old, and ${load.fullCheckText} are allowed. A delta check never relies on changed_by alone.`);
    }
  }
  const collisions = openCollisions(loads);
  if (collisions.length > 0) {
    const { slice, runs } = collisions.at(-1);
    add2("outdated", `The loads ${runs.join(" and ")} wrote ${slice === ALL ? "the table" : `the slice ${slice}`} at the same time${collisions.length > 1 ? `, and ${collisions.length - 1} more pairs did` : ""}. Load it again, alone, and compare it.`);
  }
  for (const { rule, because } of baseline.openApprovals)
    add2("outdated", `The approval of '${rule}': ${because}`);
  return {
    group: table.group,
    table: table.label,
    to: table.toLabel,
    state: worst(found.map((f) => f.state)),
    because: found.map((f) => f.because),
    ...last ? { run: last.entry.run, comparedAt: last.entry.started } : {},
    ...last?.entry.cut_off ? { cutOff: last.entry.cut_off } : {},
    ...lastLoad ? { loadedAt: lastLoad.finished } : {}
  };
}
function contributingLoads(loads) {
  const lastLoad = latest(loads, (l) => at2(l.finished));
  if (!lastLoad)
    return [];
  const ordered = loads.map((load, idx) => ({ load, idx, finished: at2(load.finished) }));
  return ordered.filter(({ load, idx, finished }) => {
    if (load.run === lastLoad.run)
      return true;
    const ownSlices = slicesOf(load);
    if (ownSlices.length === 1 && ownSlices[0] === ALL)
      return false;
    const later = ordered.filter((other) => other.finished > finished || other.finished === finished && other.idx > idx);
    if (later.length === 0)
      return true;
    return !ownSlices.every((slice) => later.some(({ load: newer }) => slicesOf(newer).some((newerSlice) => newerSlice === ALL ? newer.mode === "full" : isIn(slice, newerSlice))));
  }).map((x) => x.load);
}
function cutOffProblem(group, histories) {
  const cutOffs = new Map;
  for (const table of group.tables) {
    const { loads, compared } = histories.get(table);
    const lastLoad = latest(loads, (l) => at2(l.finished));
    const comparison = latest(compared, (c) => at2(c.entry.started))?.entry;
    const isLater = comparison !== undefined && (!lastLoad || at2(comparison.started) > at2(lastLoad.finished));
    const activeLoads = contributingLoads(loads);
    for (const entry of [...activeLoads, ...isLater ? [comparison] : []]) {
      if (entry.cut_off === undefined)
        return `The ${entry.kind === "load" ? "load" : "comparison"} ${entry.run} of ${table.label} names no cut-off, so nobody can say whether the tables of the group show the same moment.`;
      cutOffs.set(at2(entry.cut_off), entry.cut_off);
    }
  }
  return cutOffs.size > 1 ? `Its tables were loaded or compared as of different moments: ${[...cutOffs].sort(([a], [b]) => a - b).map(([, text2]) => text2).join(", ")}.` : undefined;
}
function evaluateRuns(mapping, entries, now) {
  const { histories, notes } = readHistories(mapping, entries);
  const groups = mapping.groups.map((group) => {
    const tables = group.tables.map((t) => judgeTable(t, histories.get(t), now.getTime()));
    const found = [];
    const last = latest(entries.filter((e) => e.kind === "compare" && e.group === group.name), (e) => at2(e.started));
    if (last && last.group_checks_state !== "matched") {
      const what = last.group_checks_state === "different" ? "has differences without a decision" : "was not complete";
      found.push({ state: last.group_checks_state, because: `The comparison of its relationships and figures, in the run ${last.run}, ${what}.` });
    }
    const hasChecks = group.relations.length + group.figures.length > 0;
    if (last && hasChecks && (last.group_sha === undefined ? last.mapping !== mapping.sha : last.group_sha !== group.sha))
      found.push({ state: "outdated", because: `Its relationships or figures changed in the mapping after the run ${last.run}.` });
    const problem = cutOffProblem(group, histories);
    if (problem)
      found.push({ state: "not-compared", because: problem });
    const own = worst(found.map((f) => f.state));
    return { name: group.name, state: worst([...tables.map((t) => t.state), own]), own, because: found.map((f) => f.because), tables };
  });
  return { state: worst(groups.map((g) => g.state)), groups, notes };
}
function loadsOf(mapping, entries) {
  return new Map([...readHistories(mapping, entries).histories].map(([table, { loads, compared }]) => [table, { loads, compared }]));
}

// src/reconcile/switchover.ts
var CONTINUOUS_BELOW_MS = 15 * 60000;
var at3 = (moment) => readMoment(moment);
function evaluateSwitchover(mapping, entries, options) {
  const runs = options.runs ?? evaluateRuns(mapping, entries, options.now);
  const tables = mapping.groups.flatMap((g) => g.tables);
  const histories = loadsOf(mapping, entries);
  const steps = [];
  const add2 = (title, missing, done, state = "ready") => steps.push({ step: steps.length + 1, title, state: missing.length > 0 ? "not-ready" : state, details: [...missing, ...done] });
  const matchedAfter = (table, moment, opts = {}) => histories.get(table).compared.some((c) => c.table.state === "matched" && (!opts.requireFullRows || c.table.depth === "rows") && at3(c.entry.started) > moment && (opts.before === undefined || at3(c.entry.started) <= opts.before));
  const fullMissing = [];
  for (const table of tables) {
    const fullLoads = histories.get(table).loads.filter((l) => l.mode === "full");
    const completeFull = fullLoads.filter((l) => !l.slices || l.slices.length === 0);
    if (completeFull.length === 0) {
      fullMissing.push(fullLoads.length > 0 ? `${table.label}: only sliced full loads were recorded, not a complete full load of the whole table.` : `${table.label}: the record has no full load.`);
    } else {
      const lastCompleteFull = Math.max(...completeFull.map((l) => at3(l.finished)));
      if (!matchedAfter(table, lastCompleteFull, { requireFullRows: true })) {
        fullMissing.push(`${table.label}: no complete row comparison after its full load matched.`);
      }
    }
  }
  add2("Load everything completely, and check it completely", fullMissing, fullMissing.length === 0 ? [`${count(tables.length, "table")} loaded completely and matched afterwards.`] : []);
  const deltas = tables.filter((t) => t.load?.mode === "delta");
  const deltaMissing = [];
  for (const table of deltas) {
    const deltaLoads = histories.get(table).loads.filter((l) => l.mode === "delta");
    if (deltaLoads.length === 0) {
      deltaMissing.push(`${table.label}: the record has no delta load.`);
      continue;
    }
    const byRun = new Map;
    for (const l of deltaLoads) {
      const cur = byRun.get(l.run);
      const s = at3(l.started);
      const f = at3(l.finished);
      if (!cur)
        byRun.set(l.run, { run: l.run, started: s, finished: f });
      else {
        cur.started = Math.min(cur.started, s);
        cur.finished = Math.max(cur.finished, f);
      }
    }
    const cycles = [...byRun.values()].sort((a, b) => a.started - b.started || a.finished - b.finished);
    const unchecked = cycles.filter((cycle, i) => {
      const nextCycleStart = cycles[i + 1]?.started;
      return !matchedAfter(table, cycle.finished, { before: nextCycleStart });
    });
    if (unchecked.length > 0) {
      deltaMissing.push(`${table.label}: delta load cycle ${unchecked.map((c) => c.run).join(", ")} had no qualifying matched comparison.`);
    }
  }
  add2("Load the changes, and check each load", deltaMissing, deltas.length === 0 ? ["No table is loaded by its changes."] : deltaMissing.length === 0 ? [`${count(deltas.length, "table")} matched after every delta load cycle.`] : []);
  const rehearsals = entries.filter((e) => e.kind === "rehearsal").sort((a, b) => at3(a.finished) - at3(b.finished));
  const complete = rehearsals.filter((r) => mapping.groups.every((g) => r.groups.includes(g.name)));
  const rehearsal = complete.at(-1);
  add2("Rehearse the switch, and measure it", rehearsal ? [] : [rehearsals.length > 0 ? "No rehearsal covered all groups, so nobody knows how long the source has to stand still." : "There was no rehearsal, so nobody knows how long the source has to stand still. We do not guess it: rehearse steps 5 to 7, and record it with 'reconcile record-load --rehearsal'."], rehearsal ? [`The source stood still for ${showDuration(rehearsal.freeze_duration_ms)} in the rehearsal ${rehearsal.run}.`] : []);
  const open = [];
  for (const group of runs.groups) {
    if (group.state === "matched")
      continue;
    const own = group.tables.filter((t) => t.state !== "matched").map((t) => `${t.table} is ${t.state}`);
    open.push(`Group ${group.name} is ${group.state}: ${[...own, ...group.because].join("; ")}`);
  }
  if (!options.inventory)
    open.push("Nobody has listed the objects of the source, so something can be missing. Give the list with --inventory.");
  else {
    const mapped = new Set(tables.map((t) => t.label));
    const others = options.inventory.objects.filter((o) => o.state !== "matched" && o.state !== "out-of-scope" && !mapped.has(o.object));
    if (others.length > 0)
      open.push(`${count(others.length, "object")} of the source ${others.length === 1 ? "is" : "are"} open: ${others.slice(0, 5).map((o) => o.object).join(", ")}${others.length > 5 ? ", ..." : ""}.`);
    else if (options.inventory.state !== "matched" && open.length === 0)
      open.push("Not every object of the source is accounted for. See 'reconcile inventory'.");
  }
  const holes = options.lineage?.holes ?? [];
  if (holes.length > 0)
    open.push(`The lineage has ${count(holes.length, "hole")}: ${[...new Set(holes.map((h) => h.object))].slice(0, 5).join(", ")}${holes.length > 5 ? ", ..." : ""}.`);
  add2("Check everything while the source is still in use", open, [...open.length === 0 ? ["All groups matched, and every object of the source is accounted for."] : [], ...options.lineage ? [] : ["No lineage was given, so unknown consumers of the source would not show."]]);
  const last = tables.map((t) => `${t.label} (${t.load?.mode ?? "full"})`);
  add2("Stop all writing in the source, and load the last changes", [], [`Load ${last.join(", ")} as of one cut-off for each group, and record each load.`], "person");
  add2(...finalCheck(mapping, histories, rehearsal, options.freezeWindowMs));
  const rollback = options.rollbackPlan?.trim();
  add2("A person decides about the switch", rollback ? [] : ["Nobody has written how to go back after the switch. Say it with --rollback-plan."], ["Until the switch, going back only means staying on the source.", ...rollback ? [`After the switch: ${rollback}`] : []], "person");
  const advice = options.freezeWindowMs !== undefined && options.freezeWindowMs <= CONTINUOUS_BELOW_MS ? [`${showDuration(options.freezeWindowMs)} are short for a last load and a check. Consider continuous replication. The checks stay the same.`] : [];
  return { ready: steps.every((s) => s.state !== "not-ready"), state: worst([runs.state, ...options.inventory ? [options.inventory.state] : []]), steps, advice };
}
function finalCheck(mapping, histories, rehearsal, window) {
  const title = "Check everything a last time while the source stands still";
  const pieces = [];
  const unmeasured = [];
  let ofGroups = 0;
  for (const group of mapping.groups) {
    const last = group.tables.map((t) => ({ table: t, compared: histories.get(t).compared.filter((c) => c.table.state !== "not-compared").sort((a, b) => at3(a.entry.started) - at3(b.entry.started)).at(-1) }));
    const missing2 = last.filter((l) => !l.compared);
    unmeasured.push(...missing2.map((l) => l.table.label));
    if (missing2.length > 0)
      continue;
    const runs = [...new Set(last.map((l) => l.compared.entry))];
    const whole = Math.max(...runs.map((e) => at3(e.finished) - at3(e.started)));
    if (last.some((l) => l.compared.table.check_ms === undefined))
      pieces.push({ tables: group.tables, ms: whole });
    else {
      for (const { table, compared } of last)
        pieces.push({ tables: [table], ms: compared.table.check_ms });
      ofGroups += Math.max(0, whole - last.reduce((n, l) => n + l.compared.table.check_ms, 0));
    }
  }
  const checks = pieces.reduce((n, p) => n + p.ms, 0) + ofGroups;
  const measured = unmeasured.length === 0 ? [`The last complete comparisons took ${showDuration(checks)} together.`] : [];
  const missing = unmeasured.length > 0 ? [`No comparison of ${unmeasured.join(", ")} was measured.`] : [];
  if (window === undefined)
    return [title, [...missing, "Nobody has said how long the source may stand still, so nobody can say whether the check fits. Say it with --freeze-window, such as 4h."], measured];
  if (missing.length > 0)
    return [title, missing, measured];
  const fixed = Math.max(ofGroups, (rehearsal?.freeze_duration_ms ?? 0) - (checks - ofGroups));
  const needed = checks - ofGroups + fixed;
  if (needed <= window)
    return [title, [], [...measured, `The switch needs ${showDuration(needed)}, and the source may stand still for ${showDuration(window)}. All tables are compared to their full depth.`]];
  if (fixed > window)
    return [title, [`Without any check, the last load and the switch need ${showDuration(fixed)}, and the source may stand still for ${showDuration(window)}.`], measured];
  const reducible = (p) => p.tables.every((t) => t.finalCheck?.approvedBy);
  let fullKeptMs = 0;
  let left = window - fixed;
  const without = [];
  for (const piece of [...pieces].sort((a, b) => Number(reducible(a)) - Number(reducible(b)) || a.ms - b.ms)) {
    if (piece.ms <= left) {
      left -= piece.ms;
      fullKeptMs += piece.ms;
    } else
      without.push(...piece.tables);
  }
  const intro = `The switch needs ${showDuration(needed)}, and the source may stand still for ${showDuration(window)}, so not every table can be compared to its full depth.`;
  const open = without.filter((t) => !t.finalCheck?.approvedBy).map((t) => `${t.label} does not fit, and ${t.finalCheck ? "nobody has approved its final_check" : "has no final_check in the mapping"}. Say before the switch which depth is enough, and who accepts it.`);
  const approvedReduced = without.filter((t) => t.finalCheck?.approvedBy);
  let reducedMs = 0;
  const unmeasuredReduced = [];
  const accepted = [];
  for (const t of approvedReduced) {
    const depth = t.finalCheck.depth;
    const measuredRun = histories.get(t).compared.filter((c) => c.table.depth === depth && c.table.check_ms !== undefined && c.table.state !== "not-compared").sort((a, b) => at3(a.entry.started) - at3(b.entry.started)).at(-1);
    accepted.push(`${t.label} gets only ${depth === "totals" ? "counts, keys and totals" : "its structure"}: ${t.finalCheck.because} (${t.finalCheck.approvedBy}).`);
    if (!measuredRun) {
      unmeasuredReduced.push(`${t.label}: the duration of its approved ${depth} final_check has not been measured yet. Measure a '${depth}' comparison before relying on it to fit the freeze window.`);
    } else {
      reducedMs += measuredRun.table.check_ms;
    }
  }
  const totalWithReduced = fixed + fullKeptMs + reducedMs;
  const stillTooLong = open.length === 0 && unmeasuredReduced.length === 0 && totalWithReduced > window ? [`Even with the approved reduced checks (${showDuration(reducedMs)}), the switch needs ${showDuration(totalWithReduced)}, which exceeds the ${showDuration(window)} freeze window.`] : [];
  return [title, [...open, ...unmeasuredReduced, ...stillTooLong], [intro, ...accepted, ...measured]];
}

// src/reconcile/views.ts
var text2 = (lines) => lines.map(printable).join(`
`);
var section = (title, items) => items.length > 0 ? ["", `## ${title}`, "", ...items] : [];
function renderStatus(status, impact = new Map) {
  return text2([
    ...status.groups.flatMap((g) => [
      `- Group ${g.name}: ${g.state}`,
      ...g.because.map((b) => `    - ${b}`),
      ...g.tables.flatMap((t) => [
        `  - ${t.table} -> ${t.to}: ${t.state}${t.run ? `, compared in the run ${t.run} (${t.comparedAt}${t.cutOff ? `, data as of ${t.cutOff}` : ""})` : ""}`,
        ...t.because.map((b) => `    - ${b}`),
        ...t.state !== "matched" && impact.get(t.table)?.length ? [`    - This also concerns: ${impact.get(t.table).join(", ")}.`] : []
      ])
    ]),
    ...section("Notes", status.notes.map((n) => `- ${n}`))
  ]);
}
var ORDER = ["different", "not-compared", "outdated", "matched", "out-of-scope"];
function renderCoverage(coverage) {
  const of = (state) => coverage.objects.filter((o) => o.state === state);
  const line = (o) => `- ${o.object} (${o.kind}): ${o.because}${o.approvedBy ? ` (${o.approvedBy})` : ""}`;
  const byHand = of("matched").filter((o) => o.handChecked);
  return text2([
    `${count(coverage.objects.length, "object")} of the source: ${ORDER.map((s) => `${of(s).length} ${s}`).join(", ")}.`,
    ...section("Different", of("different").map(line)),
    ...section("Not compared", of("not-compared").map(line)),
    ...section("Outdated", of("outdated").map(line)),
    ...section("Checked by hand, not tested", byHand.map(line)),
    ...section("Matched", of("matched").filter((o) => !o.handChecked).map((o) => `- ${o.object} (${o.kind})${o.run ? `: run ${o.run}, ${o.comparedAt}` : ""}`)),
    ...section("Left out on purpose", of("out-of-scope").map(line)),
    ...section("Notes", coverage.notes.map((n) => `- ${n}`))
  ]);
}
function renderLineage(lineage) {
  const from = ["database", "tool", "ai", "person"].map((p) => `${lineage.edges.filter((e) => e.provenance === p).length} ${p}`).join(", ");
  return text2([
    `${count(lineage.edges.length, "edge")}, by where they come from: ${from}.`,
    ...section("Holes", lineage.holes.map((h) => `- ${h.object}: ${h.because}`)),
    ...section("Not in the mapping", lineage.unlistedObjects.map((o) => `- ${o.name}${o.kind ? ` (${o.kind})` : ""}`)),
    ...section("Tables that belong together", lineage.suggestedGroups.map((g) => `- ${g.join(", ")}`)),
    ...section("Order", lineage.migrationOrder.length > 0 ? [lineage.migrationOrder.join(", ")] : []),
    ...section("Cycles", lineage.cycles.map((c) => `- ${c.join(", ")}`)),
    ...section("Notes", lineage.notes.map((n) => `- ${n}`))
  ]);
}
var MARK = { ready: "ready", "not-ready": "NOT READY", person: "for a person" };
var renderSwitchover = (plan) => text2([
  "# The final switch",
  "",
  plan.ready ? "Nothing is missing. A person can decide." : `Not ready: ${plan.steps.filter((s) => s.state === "not-ready").map((s) => `step ${s.step}`).join(", ")}.`,
  "",
  ...plan.steps.flatMap((s) => [`${s.step}. ${s.title}: ${MARK[s.state]}`, ...s.details.map((d) => `   - ${d}`)]),
  ...section("Advice", plan.advice.map((a) => `- ${a}`))
]);
var title = (state) => TITLE[state];

// src/reconcile/command.ts
var RECONCILE_FOLDER = ".reconcile";
var SIDES = ["source", "target"];
var DETAILS_FILE = "details.json";
var REPORTS = ["report.json", "report.md", DETAILS_FILE];
var inventorySqlFile = (engine) => `inventory.${engine}.sql`;
var DRAFT_FILE = "reconcile.draft.yaml";
var USAGE = `Compares a source with a target, as ${MAPPING_FILE} says. It never loads or changes data.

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

The report has names and counts, never values. Those are in details.json, which is not for agents:
'details' shows one group of it, when a person allows that.
Exit code: 0 matched, 1 differences without a decision, 2 something was not compared or is outdated, or a wrong command.`;

class UsageError extends Error {
}
var VALUES = ["mapping", "out", "cut-off", "run", "ledger", "started", "finished", "mode", "group", "table", "target", "slices", "freeze-ms", "notes", "rule", "by", "because", "inventory", "lineage", "impact", "db", "loader-config", "freeze-window", "rollback-plan", "schemas", "engine", "reladiff"];
var LISTS = ["deps", "sf-lineage", "get-lineage", "dbt", "odcs", "manual"];
var SWITCHES = ["json", "rehearsal", "allow-values"];
var EVERYWHERE = ["mapping", "out", "json"];
var COMMANDS = {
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
  details: ["group", "allow-values"]
};
var find = (list2, text3) => list2.find((x) => x === text3);
function gitignoreExcludesPrivate(content) {
  let ignoresDetails = false;
  let ignoresCsv = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#"))
      continue;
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
function readOptions(command, args) {
  const options = { values: {}, lists: {}, switches: new Set };
  const allowed = new Set([...EVERYWHERE, ...COMMANDS[command]]);
  const rest = [...args];
  while (rest.length > 0) {
    const [arg, inline] = rest.shift().split(/=(.*)/s);
    const flag = arg.startsWith("--") ? arg.slice(2) : "";
    const [value, list2, isSwitch] = [find(VALUES, flag), find(LISTS, flag), find(SWITCHES, flag)];
    if (!value && !list2 && !isSwitch)
      throw new UsageError(`Unknown option '${arg}'.`);
    if (!allowed.has(flag))
      throw new UsageError(`${arg} is not for 'reconcile ${command}'.`);
    if (isSwitch) {
      if (inline !== undefined)
        throw new UsageError(`${arg} takes no value.`);
      options.switches.add(isSwitch);
      continue;
    }
    const text3 = inline ?? rest.shift();
    if (!text3 || text3.startsWith("--"))
      throw new UsageError(`${arg} needs a value.`);
    if (list2)
      (options.lists[list2] ??= []).push(text3);
    else
      options.values[value] = text3;
  }
  const { run, started, finished } = options.values;
  const cutOff = options.values["cut-off"];
  if (cutOff && (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(cutOff) || Number.isNaN(Date.parse(cutOff))))
    throw new UsageError("--cut-off needs a date and a time, such as 2027-01-31T10:00:00Z.");
  if (run && !RUN_ID.test(run))
    throw new UsageError("--run needs a name of letters, digits, '.', '_', ':' and '-', such as 2027-01-31 or 14.");
  for (const [flag, moment] of [["--started", started], ["--finished", finished]])
    if (moment && readMoment(moment) === undefined)
      throw new UsageError(`${flag} needs ${MOMENT_HELP}.`);
  return options;
}

class Session {
  command;
  options;
  print;
  cwd;
  file;
  out;
  json;
  now = new Date;
  known;
  constructor(command, options, print, cwd) {
    this.command = command;
    this.options = options;
    this.print = print;
    this.cwd = cwd;
    this.file = path5.resolve(cwd, options.values.mapping ?? MAPPING_FILE);
    this.out = options.values.out ? path5.resolve(cwd, options.values.out) : path5.join(path5.dirname(this.file), RECONCILE_FOLDER);
    this.json = options.switches.has("json");
  }
  get mapping() {
    return this.known ??= readMapping(this.file, this.cwd);
  }
  get isSqlite() {
    return this.mapping.source.engine === "sqlite";
  }
  value(flag) {
    return this.options.values[flag];
  }
  required(flag) {
    return this.value(flag) ?? this.wrong(`'reconcile ${this.command}' needs --${flag}.`);
  }
  wrong(message) {
    throw new UsageError(message);
  }
  cutOff() {
    const text3 = this.value("cut-off");
    return text3 !== undefined && readMoment(text3) === undefined ? this.wrong(`--cut-off needs ${MOMENT_HELP}.`) : text3;
  }
  input(file) {
    return { content: readInputFile(path5.resolve(this.cwd, file), this.cwd), what: path5.basename(file) };
  }
  shown(file) {
    return printable(path5.relative(this.cwd, path5.resolve(this.out, file)) || ".");
  }
  prepareFolder(names = []) {
    ensureSafeOutputDir(this.out, [".gitignore", ...names], { workspace: this.cwd });
    const ignoreFile = path5.join(this.out, ".gitignore");
    const existing = readPlainFile(ignoreFile, this.cwd);
    if (existing === undefined) {
      writeSafeOutputFile(this.out, ".gitignore", `*
`, { workspace: this.cwd });
    } else if (names.some((name) => name === DETAILS_FILE || name.endsWith(".sql")) && !gitignoreExcludesPrivate(existing)) {
      throw new InputError(`'${ignoreFile}' does not ignore ${DETAILS_FILE} and *.csv. Remove it, add those rules, or choose an empty --out folder.`);
    }
  }
  write(name, content) {
    this.prepareFolder([name]);
    writeSafeOutputFile(this.out, name, content, { workspace: this.cwd, ...name === DETAILS_FILE ? { mode: 384 } : {} });
  }
  get ledgerFile() {
    const named = this.value("ledger");
    return named ? path5.resolve(this.cwd, named) : path5.join(this.out, LEDGER_FILE);
  }
  get hasRecord() {
    return fs4.lstatSync(this.ledgerFile, { throwIfNoEntry: false }) !== undefined;
  }
  readRecord() {
    if (this.hasRecord)
      return readLedger(this.ledgerFile, this.cwd);
    return this.value("ledger") ? this.wrong(`The record of runs '${this.value("ledger")}' does not exist.`) : undefined;
  }
  record(entries) {
    if (!this.value("ledger"))
      this.prepareFolder();
    appendLedger(this.ledgerFile, entries, this.cwd);
  }
  newRun() {
    return this.value("run") ?? `${this.command}-${this.now.toISOString().replace(/[-:.]/g, "")}`;
  }
  inventory() {
    const file = this.value("inventory");
    if (this.isSqlite)
      return file ? this.wrong("--inventory is for databases on a server. A SQLite file is read directly.") : readSqliteInventory(this.mapping.source.path, this.cwd);
    if (!file)
      return;
    const { content, what } = this.input(file);
    return parseInventory(content, what, this.mapping.source.schemas, this.mapping.source.engine, this.mapping.source.database);
  }
  lineageInputs() {
    const file = this.value("lineage");
    if (!file)
      return [];
    const { content, what } = this.input(file);
    return [readLineage(content, what)];
  }
  lineage(inventory) {
    return buildLineage(this.lineageInputs(), { engine: this.mapping.source.engine, mapping: this.mapping, inventory });
  }
  coverage(inventory, runs, lineage) {
    const { source, target, groups } = this.mapping;
    const both = source.path !== undefined && target.path !== undefined && fs4.existsSync(target.path) && fs4.realpathSync(source.path) === fs4.realpathSync(target.path);
    return evaluateInventory(this.mapping, inventory, { runs, lineage, ignore: both ? groups.flatMap((g) => g.tables.map((t) => t.to)) : [] });
  }
  table() {
    const [group, table, target] = [this.required("group"), this.required("table"), this.value("target")];
    if (!this.mapping.groups.some((g) => g.name === group))
      this.wrong(`The mapping has no group '${group}'.`);
    let meant;
    try {
      meant = findTables(this.mapping, table, target).filter((t) => t.group === group);
    } catch (err) {
      return this.wrong(err.message);
    }
    if (meant.length === 0)
      this.wrong(`The group '${group}' has no table '${table}'${target ? ` that becomes '${target}'` : ""}.`);
    if (meant.length > 1)
      this.wrong(`'${table}' becomes ${meant.map((t) => t.toLabel).join(" and ")}. Say with --target which one is meant.`);
    return meant[0];
  }
  needsTarget(table) {
    return this.mapping.groups.flatMap((g) => g.tables).filter((t) => t.sourceKey === table.sourceKey).length > 1;
  }
}
function readResults({ mapping, out: folder, cwd }, tracking, isPartial = false) {
  const read = (group, side) => {
    const file = path5.join(folder, `${group.name}.${side}.csv`);
    const content = readPlainFile(file, cwd);
    if (content === undefined)
      throw new ResultError(`'${file}' does not exist. Run the query in ${group.name}.${side}.sql, and save its result there.`);
    return readResult(content, mapping, group, path5.basename(file), { side, ...tracking });
  };
  const wasRun = (group) => SIDES.some((side) => fs4.lstatSync(path5.join(folder, `${group.name}.${side}.csv`), { throwIfNoEntry: false }) !== undefined);
  return new Map(mapping.groups.filter((g) => !isPartial || wasRun(g)).map((g) => [g.name, { source: read(g, "source"), target: read(g, "target") }]));
}
function sql(s) {
  const { mapping } = s;
  const tracking = { run: s.value("run"), cutOff: s.cutOff() };
  s.prepareFolder(mapping.groups.flatMap((g) => SIDES.map((side) => `${g.name}.${side}.sql`)));
  for (const group of mapping.groups)
    for (const side of SIDES)
      s.write(`${group.name}.${side}.sql`, writeSql(mapping, group, side, tracking));
  s.print(`Wrote ${mapping.groups.length * 2} queries to ${s.shown("")}:`);
  for (const group of mapping.groups)
    for (const side of SIDES)
      s.print(`  ${group.name}.${side}.sql   run it in ${mapping[side].engine}, and save the result as ${group.name}.${side}.csv next to it`);
  s.print(`Then run 'reconcile results${tracking.run ? ` --run ${tracking.run}` : ""}${tracking.cutOff ? ` --cut-off ${tracking.cutOff}` : ""}'.`);
  return 0;
}
function reladiff(s) {
  const tracking = { run: s.value("run"), cutOff: s.cutOff() };
  const plan = buildReladiffPlan(s.mapping, tracking);
  s.prepareFolder([DETAILS_FILE]);
  const folder = path5.join(s.out, RELADIFF_FOLDER);
  ensureSafeOutputDir(folder, [".gitignore", RELADIFF_PLAN_FILE, RELADIFF_RUNNER_FILE], { workspace: s.cwd });
  const ignored = readPlainFile(path5.join(folder, ".gitignore"), s.cwd);
  if (ignored === undefined)
    writeSafeOutputFile(folder, ".gitignore", `*
`, { workspace: s.cwd });
  else if (!/^\s*\*\s*$/.test(ignored))
    throw new InputError(`'${path5.join(folder, ".gitignore")}' does not ignore everything in its folder. Remove it, or choose an empty --out folder.`);
  writeSafeOutputFile(folder, RELADIFF_PLAN_FILE, `${JSON.stringify(plan, null, 2)}
`, { workspace: s.cwd });
  writeSafeOutputFile(folder, RELADIFF_RUNNER_FILE, RELADIFF_RUNNER, { workspace: s.cwd });
  const open = plan.tables.filter((t) => !t.eligible);
  if (s.json)
    s.print(JSON.stringify(plan, null, 2));
  else {
    s.print(`Wrote ${s.shown(path5.join(RELADIFF_FOLDER, RELADIFF_PLAN_FILE))} and ${RELADIFF_RUNNER_FILE}, for ${plan.tables.length - open.length} of ${count(plan.tables.length, "table")}. A person or CI runs it:`);
    s.print(reladiffHelp(s.shown(RELADIFF_FOLDER), tracking).join(`
`));
    if (open.length > 0)
      s.print(["Not with reladiff:", ...open.map((t) => printable(`- ${t.from}: ${t.ineligibleReason}`))].join(`
`));
  }
  return 0;
}
function startOfQueries(s, ran, reladiffResult) {
  const given = s.value("started");
  const reladiffMs = reladiffResult ? readMoment(reladiffResult.started) : undefined;
  if (given) {
    const givenMs = readMoment(given);
    return reladiffMs !== undefined && reladiffMs < givenMs ? new Date(reladiffMs).toISOString() : given;
  }
  const groups = [...ran];
  if (reladiffResult && groups.length === 0)
    return reladiffResult.started;
  const files = groups.flatMap((g) => SIDES.map((side) => path5.join(s.out, `${g}.${side}.sql`)));
  const written = files.map((f) => checkPlainFile(f, s.cwd)?.mtimeMs);
  if (written.includes(undefined))
    s.wrong("The record needs the moment when the first query was started. Say it with --started.");
  return new Date(Math.min(...written.map((ms) => Math.floor(ms)), ...reladiffMs !== undefined ? [reladiffMs] : [])).toISOString();
}
function compare(s) {
  const { mapping, command } = s;
  s.prepareFolder(REPORTS);
  const isRecorded = s.value("run") !== undefined || s.value("ledger") !== undefined || s.hasRecord;
  const entries = isRecorded ? readLedger(s.ledgerFile, s.cwd) : [];
  const run = { run: s.newRun(), cutOff: isRecorded ? s.cutOff() : s.value("cut-off") };
  const options = { mappingFile: path5.relative(s.cwd, s.file), cutOff: run.cutOff, workspace: s.cwd, ...isRecorded ? { baselines: readBaselines(mapping, entries) } : {} };
  let outcome;
  let started = s.now.toISOString();
  if (command === "compare")
    outcome = compareSqlite(mapping, options);
  else {
    const tracking = { run: s.value("run"), cutOff: s.value("cut-off") === undefined ? undefined : s.cutOff() };
    const folder = s.value("reladiff");
    const rows2 = folder === undefined ? undefined : readReladiffResult(path5.resolve(s.cwd, folder), mapping, tracking, s.cwd);
    const measured = readResults(s, tracking, rows2 !== undefined);
    outcome = compareResults(mapping, measured, options, rows2);
    if (isRecorded)
      started = startOfQueries(s, measured.keys(), rows2);
  }
  if (isRecorded)
    s.record(compareEntries(mapping, outcome, { ...run, started, finished: new Date().toISOString() }));
  const { report, details } = outcome;
  const text3 = renderReport(report);
  s.write("report.json", `${JSON.stringify(report, null, 2)}
`);
  s.write("report.md", text3);
  s.write(DETAILS_FILE, `${JSON.stringify(details, null, 2)}
`);
  if (s.json)
    s.print(JSON.stringify(report, null, 2));
  else {
    s.print(text3);
    s.print(`Report: ${s.shown("report.md")}`);
    if (Object.keys(details.differences).length > 0)
      s.print(`Values of the differences: ${s.shown(DETAILS_FILE)}. This file has data in it.`);
    if (isRecorded)
      s.print(`Recorded as the run ${run.run}. 'reconcile status' says what holds after all loads.`);
  }
  return EXIT_CODE[report.state];
}
var readSchemas = (s, text3, engine) => text3.split(",").map((name) => {
  try {
    const parts = parseName(name, engine);
    if (parts.length === 1)
      return parts[0];
  } catch {}
  return s.wrong("--schemas needs names of schemas with commas between them, such as SALES,HR.");
});
function inventorySql(s) {
  const [given, named] = [s.value("schemas"), s.value("engine")];
  if (named !== undefined && !find(SERVER_ENGINES, named))
    s.wrong(`--engine has to be one of ${SERVER_ENGINES.join(", ")}.`);
  const known = given === undefined || fs4.existsSync(s.file) ? s.mapping.source : undefined;
  if (named !== undefined && known && known.engine !== "sqlite" && known.engine !== named)
    s.wrong(`The source of the mapping is ${known.engine}, not ${named}.`);
  const engine = named !== undefined ? find(SERVER_ENGINES, named) : given && known?.engine === "sqlite" ? "oracle" : known?.engine ?? "oracle";
  if (engine === "sqlite")
    return s.wrong("'inventory-sql' is for databases on a server. 'reconcile inventory' reads a SQLite file directly.");
  const schemas = given ? readSchemas(s, given, engine) : known?.schemas ?? s.wrong("Which schemas? Write them into 'source.schemas' of the mapping, or say --schemas SALES,HR.");
  const file = inventorySqlFile(engine);
  s.write(file, writeInventorySql(schemas, engine));
  s.print(`Wrote ${s.shown(file)}. It reads the dictionary only. Run it in ${engine}, save the result as CSV, and then run 'reconcile inventory --inventory <file>'.`);
  return 0;
}
function inventory(s) {
  const list2 = s.inventory() ?? s.wrong("Which objects does the source have? Run the query of 'reconcile inventory-sql', and give its result with --inventory.");
  const entries = s.readRecord();
  const coverage = s.coverage(list2, entries && evaluateRuns(s.mapping, entries, s.now), s.lineage(list2));
  s.print(s.json ? JSON.stringify(coverage, null, 2) : `${title(coverage.state)}

${renderCoverage(coverage)}`);
  return EXIT_CODE[coverage.state];
}
function lineage(s) {
  const { engine, schemas } = s.mapping.source;
  const readers = {
    deps: (c, w) => readDependencies(c, w, schemas, engine === "sqlite" ? undefined : engine),
    "sf-lineage": (c, w) => readMigrationAgent(c, w, engine),
    "get-lineage": readGetLineage,
    dbt: readDbtManifest,
    odcs: (c, w) => readContractLineage(c, w, "person", engine),
    manual: (c, w) => readManualLineage(c, w, engine)
  };
  const inputs = LISTS.flatMap((flag) => (s.options.lists[flag] ?? []).map((file) => {
    const { content, what } = s.input(file);
    return readers[flag](content, what);
  }));
  const list2 = s.inventory();
  if (inputs.length === 0 && !list2)
    s.wrong("'reconcile lineage' needs at least one source, such as --deps or --dbt.");
  const input = mergeInputs(inputs);
  const all = buildLineage([input], { engine, mapping: s.mapping, inventory: list2 });
  const { downstreamImpact, ...facts } = all;
  const table = s.value("impact");
  const impact = table === undefined ? undefined : downstreamImpact(table) ?? s.wrong(`The lineage does not know '${table}'.`);
  s.write(LINEAGE_FILE, writeLineage(input));
  if (s.json)
    s.print(JSON.stringify({ ...facts, ...impact ? { impact: { table, objects: impact } } : {} }, null, 2));
  else {
    if (impact)
      s.print(printable(impact.length > 0 ? `When ${table} is wrong, so are: ${impact.map((o) => `${o.name}${o.kind ? ` (${o.kind})` : ""}`).join(", ")}.` : `Nothing that the lineage knows reads ${table}.`));
    s.print(renderLineage(all));
    s.print(`
Wrote ${s.shown(LINEAGE_FILE)}, for --lineage of the other commands.`);
  }
  return all.holes.length + all.unlistedObjects.length > 0 ? 2 : 0;
}
function plan(s) {
  const [db, listFile, loader] = [s.value("db"), s.value("inventory"), s.value("loader-config")];
  const hasMapping = fs4.existsSync(s.file);
  let code = 0;
  const result = {};
  if (db || listFile || !loader) {
    if (db && listFile)
      s.wrong("--db is for SQLite and --inventory for databases on a server, so only one of them can be there.");
    if (!db && !listFile && !(hasMapping && s.isSqlite))
      s.wrong("'reconcile plan' needs the objects of the source: --inventory with the result of 'reconcile inventory-sql', or --db with a SQLite file.");
    let list2;
    if (listFile) {
      const { content, what } = s.input(listFile);
      const schemas = s.value("schemas");
      const engine = hasMapping ? s.mapping.source.engine : "any";
      list2 = parseInventory(content, what, undefined, engine, hasMapping ? s.mapping.source.database : undefined);
      const expected = schemas ? readSchemas(s, schemas, list2.engine) : hasMapping ? s.mapping.source.schemas : undefined;
      if (expected)
        list2 = parseInventory(content, what, expected, engine);
    } else
      list2 = readSqliteInventory(db ? path5.resolve(s.cwd, db) : s.mapping.source.path);
    const folder = path5.dirname(s.file);
    const isSqlite = list2.engine === "sqlite";
    const targetFile = s.value("target");
    if (targetFile && !isSqlite)
      s.wrong("--target is for SQLite.");
    const relative = (file) => path5.relative(folder, file) || file;
    const draft = buildReconcilePlan(list2, buildLineage(s.lineageInputs(), { engine: list2.engine, inventory: list2 }), {
      sourcePath: isSqlite ? relative(db ? path5.resolve(s.cwd, db) : s.mapping.source.path) : undefined,
      target: isSqlite ? { engine: "sqlite", path: relative(targetFile ? path5.resolve(s.cwd, targetFile) : !db && hasMapping ? s.mapping.target.path : path5.join(folder, "target.sqlite")) } : hasMapping ? { engine: s.mapping.target.engine, database: s.mapping.target.database } : { engine: "snowflake" },
      maxParallelReads: hasMapping ? s.mapping.maxParallelReads : undefined
    });
    s.write(DRAFT_FILE, draft.yaml);
    result.plan = draft;
    if (!s.json) {
      s.print(`Wrote the draft ${s.shown(DRAFT_FILE)}: ${count(draft.groups.length, "group")}, ${count(draft.groups.reduce((n, g) => n + g.tables.length, 0), "table or view").replace("table or views", "tables and views")}. Read it, correct it, and save it as ${printable(path5.relative(s.cwd, s.file) || MAPPING_FILE)}.`);
      if (draft.questions.length > 0)
        s.print(["", "Only a person can answer these:", ...draft.questions.map((q) => `- ${printable(q)}`)].join(`
`));
    }
  }
  if (loader) {
    const { content, what } = s.input(loader);
    const findings = validateLoaderConfig(readLoaderConfig(content, what), s.mapping);
    result.loader = findings;
    if (findings.some((f) => f.level === "error"))
      code = 1;
    if (!s.json)
      s.print(findings.length === 0 ? "The settings of the loader: nothing found." : ["The settings of the loader:", ...findings.map((f) => printable(`- ${f.level}${f.table ? `, ${f.table}` : ""}: ${f.message} [${f.rule}]`))].join(`
`));
  }
  if (s.json)
    s.print(JSON.stringify(result, null, 2));
  return code;
}
function recordLoad(s) {
  const { mapping } = s;
  const run = s.required("run");
  const started = s.required("started");
  const finished = s.value("finished") ?? s.now.toISOString();
  if (s.options.switches.has("rehearsal")) {
    for (const flag of ["mode", "table", "target", "slices", "cut-off"])
      if (s.value(flag))
        s.wrong(`--${flag} is for a load, not for a rehearsal.`);
    const freeze = s.required("freeze-ms");
    if (!/^[1-9]\d{0,11}$/.test(freeze))
      s.wrong("--freeze-ms needs the milliseconds that the source stood still, as a whole number.");
    if (Number(freeze) > readMoment(finished) - readMoment(started))
      s.wrong("The source cannot have stood still for longer than the rehearsal took.");
    const groups = s.value("group")?.split(",").map((g) => g.trim()) ?? mapping.groups.map((g) => g.name);
    const unknown = groups.find((g) => !mapping.groups.some((x) => x.name === g));
    if (unknown !== undefined)
      s.wrong(`The mapping has no group '${unknown}'.`);
    s.record([{ run, kind: "rehearsal", started, finished, freeze_duration_ms: Number(freeze), groups: [...new Set(groups)], ...s.value("notes") ? { notes: s.value("notes") } : {} }]);
    s.print(`Recorded the rehearsal ${run}.`);
    return 0;
  }
  for (const flag of ["freeze-ms", "notes"])
    if (s.value(flag))
      s.wrong(`--${flag} is only for a rehearsal.`);
  const table = s.table();
  const mode = s.required("mode");
  if (mode !== "full" && mode !== "delta")
    return s.wrong("--mode has to be full or delta.");
  const slices = s.value("slices")?.split(",").map((x) => x.trim());
  if (slices?.some((x) => x === "" || !isSlice(x)))
    s.wrong("--slices needs years, months or days of the calendar, such as 2027-01,2027-02. One of them is something else.");
  const cutOff = s.cutOff();
  s.record([
    { run, kind: "load", mode, group: table.group, table: table.label, target: table.toLabel, ...slices ? { slices: [...new Set(slices)] } : {}, ...cutOff ? { cut_off: cutOff } : {}, started, finished, mapping: mapping.sha }
  ]);
  s.print(`Recorded the ${mode} load ${run} of ${printable(table.label)}. Compare it now: until then, it is outdated.`);
  if (!cutOff)
    s.print("It names no --cut-off, so nobody can say whether the tables of its group show the same moment.");
  return 0;
}
function approve(s) {
  const table = s.table();
  const [by, because, ruleId] = [s.required("by"), s.required("because"), s.value("rule")];
  const rule = ruleId === undefined ? undefined : table.expected.find((e) => e.id === ruleId) ?? s.wrong(`${table.label} has no expected difference '${ruleId}'.`);
  if (rule && !rule.approvedBy)
    s.wrong(`'${ruleId}' has no 'approved_by' in the mapping. Add it first: that changes the rule, and this approval is about exactly one version of it.`);
  s.record([
    { run: s.newRun(), kind: "approve", group: table.group, from: table.label, to: table.toLabel, table_sha: table.sha, ...rule ? { rule_id: rule.id, rule_sha: rule.sha } : {}, approved_by: by, because, approved_at: s.now.toISOString() }
  ]);
  s.print(printable(`Recorded: ${by} approves ${rule ? `'${rule.id}' of ${table.label}` : `the mapping of ${table.label}, with its rules (${table.expected.map((e) => e.id).join(", ") || "none"}) and the columns that stopped it`}, as it is now. A change of it opens the question again.`));
  return 0;
}
function status(s) {
  const { mapping } = s;
  const runs = evaluateRuns(mapping, s.readRecord() ?? [], s.now);
  const list2 = s.inventory();
  const all = s.lineage(list2);
  const coverage = list2 && s.coverage(list2, runs, all);
  const state = worst([runs.state, coverage?.state ?? "not-compared"]);
  const impact = new Map(s.value("lineage") ? runs.groups.flatMap((g) => g.tables).map((t) => [t.table, (all.downstreamImpact(t.table) ?? []).map((o) => o.name)]) : []);
  const others = "Nobody has listed the other objects of the source. Give the list with --inventory.";
  if (s.json) {
    s.print(JSON.stringify({ state, mapping: { file: path5.relative(s.cwd, s.file), sha: mapping.sha }, evaluatedAt: s.now.toISOString(), groups: runs.groups, inventory: coverage ?? null, holes: all.holes, impact: Object.fromEntries(impact), notes: [...runs.notes, ...list2 ? [] : [others]] }, null, 2));
  } else {
    s.print(`# Status

${title(state)}

${renderStatus(runs, impact)}`);
    s.print(`
## Objects of the source

${coverage ? renderCoverage(coverage) : others}`);
    if (all.holes.length > 0)
      s.print(`
## Holes in the lineage

${all.holes.map((h) => printable(`- ${h.object}: ${h.because}`)).join(`
`)}`);
  }
  return EXIT_CODE[state];
}
function switchover(s) {
  const [window, rollback] = [s.value("freeze-window"), s.value("rollback-plan")];
  const freezeWindowMs = window === undefined ? undefined : readDuration(window) ?? s.wrong("--freeze-window needs a time such as 30m, 4h or 2d.");
  let rollbackPlan = rollback;
  if (rollback !== undefined) {
    const file = path5.resolve(s.cwd, rollback);
    const isFile = !/[\r\n]/.test(rollback) && rollback.length < 1000 && fs4.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    if (isFile)
      rollbackPlan = s.input(rollback).content.trim() === "" ? s.wrong(`'${rollback}' is empty.`) : `as ${rollback} says`;
    else if (/^\S+\.(?:md|txt|docx?|pdf|ya?ml)$/i.test(rollback))
      s.wrong(`The rollback plan '${rollback}' does not exist.`);
  }
  const entries = s.readRecord() ?? [];
  const runs = evaluateRuns(s.mapping, entries, s.now);
  const list2 = s.inventory();
  const all = s.lineage(list2);
  const result = evaluateSwitchover(s.mapping, entries, { now: s.now, freezeWindowMs, rollbackPlan, runs, inventory: list2 && s.coverage(list2, runs, all), ...s.value("lineage") || list2 ? { lineage: all } : {} });
  s.print(s.json ? JSON.stringify(result, null, 2) : renderSwitchover(result));
  return result.ready ? 0 : result.state === "different" ? 1 : 2;
}
function details(s) {
  const group = s.required("group");
  if (!s.options.switches.has("allow-values"))
    s.wrong("'reconcile details' shows values of the data. Ask the person who is responsible for them. When they agree, for this one group, add --allow-values.");
  const file = path5.join(s.out, DETAILS_FILE);
  const content = readPlainFile(file, s.cwd) ?? s.wrong(`There is no ${s.shown(DETAILS_FILE)}. Compare first.`);
  const all = readDetails(content);
  const ids = Object.hasOwn(all.groups, group) ? all.groups[group] : s.wrong("The last comparison has no such group. Name exactly one.");
  const differences = Object.fromEntries(ids.flatMap((id) => Object.hasOwn(all.differences, id) ? [[id, all.differences[id]]] : []));
  const shown = { group, mapping: all.mapping, comparedAt: all.comparedAt, differences };
  const text3 = JSON.stringify(shown, null, 2).split(`
`).map(printable).join(`
`);
  if (!s.json)
    s.print(`Values of the group ${printable(group)}, as a person allowed. Do not save them, and do not pass them on.`);
  s.print(text3);
  return 0;
}
function readDetails(content) {
  let value;
  try {
    value = JSON.parse(content);
  } catch {}
  const isObject2 = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
  if (isObject2(value) && isObject2(value.differences) && isObject2(value.groups) && Object.values(value.groups).every((ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string")))
    return value;
  throw new InputError(`${DETAILS_FILE} does not say which difference belongs to which group. Compare again.`);
}
var RUN = { compare, sql, reladiff, results: compare, "inventory-sql": inventorySql, inventory, lineage, plan, "record-load": recordLoad, approve, status, switchover, details };
function runReconcileCli(args, print, cwd = process.cwd()) {
  const [name, ...rest] = args.filter((a) => a !== "--");
  if (!name || name === "help" || name === "--help" || rest.includes("--help")) {
    print(USAGE);
    return name ? 0 : 2;
  }
  try {
    const command = find(Object.keys(COMMANDS), name);
    if (!command)
      throw new UsageError(`Unknown command '${name}'.`);
    const session = new Session(command, readOptions(command, rest), print, cwd);
    if (command === "compare" && !session.isSqlite)
      throw new UsageError("'compare' reads SQLite files. For databases on a server, use 'sql' and 'reladiff', and then 'results'.");
    if ((command === "sql" || command === "reladiff" || command === "results") && session.isSqlite)
      throw new UsageError(`'${command}' is for databases on a server. For SQLite, use 'compare'.`);
    return RUN[command](session);
  } catch (err) {
    const kind = err instanceof UsageError ? "Usage" : err instanceof MappingError ? "Mapping" : err instanceof ResultError ? "Result" : err instanceof LedgerError ? "Record" : err instanceof InputError ? "Input" : "Error";
    print(`${kind}: ${printable(err.message)}${kind === "Usage" ? " See --help." : ""}`);
    return 2;
  }
}

// src/reconcile/standalone-cli.ts
process.exitCode = runReconcileCli(process.argv.slice(2), (line) => console.log(line));
