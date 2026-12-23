import { describe, expect, test } from "bun:test";
import { parseYaml, YamlError } from "../src/data-product/yaml.ts";

const read = (text: string) => parseYaml(text).value;
function failure(text: string): { message: string; at: string } {
  try {
    parseYaml(text);
  } catch (err) {
    if (err instanceof YamlError) return { message: err.message, at: `${err.position.line}:${err.position.column}` };
    throw err;
  }
  throw new Error("Expected a YamlError");
}

describe("the YAML reader for contracts", () => {
  test.each<[string, string, unknown]>([
    ["maps, lists and comments", "a: 1 # one\nb:\n- x\n- y: 2\n  z: 3\nc:\n  - - 1\n    - 2\n", { a: 1, b: ["x", { y: 2, z: 3 }], c: [[1, 2]] }],
    ["scalars of YAML 1.2", "a: true\nb: ~\nc:\nd: 1.50\ne: -3\nf: 0x1F\ng: 1e3\nh: 2026-01-01\ni: 1.0.0\nj: yes", { a: true, b: null, c: null, d: 1.5, e: -3, f: 31, g: 1000, h: "2026-01-01", i: "1.0.0", j: "yes" }],
    ["text that only starts like a number", "a: 12243434-12\nb: 12:30\nc: 1_000\nd: +", { a: "12243434-12", b: "12:30", c: "1_000", d: "+" }],
    ["quotes", `a: 'it''s'\nb: "a\\n\\u00e9\\"" # x\n'c d': "x: y"\n"e": '# no comment'`, { a: "it's", b: 'a\né"', "c d": "x: y", e: "# no comment" }],
    ["long text", "a: one\n  two\n\n  three\nb: \"one\n  two\\\n  three\"\nc: x", { a: "one two\nthree", b: "one twothree", c: "x" }],
    ["text blocks", "a: |\n  x\n   y\n\nb: >-\n  x\n  y\n\n  z\nc: |2+\n   x\n\nd: |\n", { a: "x\n y\n", b: "x y\nz", c: " x\n\n", d: "" }],
    ["SQL in a text block", "q: |\n  SELECT * -- a: b # c\n  FROM t\n", { q: "SELECT * -- a: b # c\nFROM t\n" }],
    ["flow style and JSON", 'a: [1, "b", {c: d, e: }, [ ]]\nb: {"x":1,"y":[true,null]}\nc: [\n  1,\n  2, # two\n]', { a: [1, "b", { c: "d", e: null }, []], b: { x: 1, y: [true, null] }, c: [1, 2] }],
    ["anchors and merges", "a: &x\n  k: 1\n  l: 2\nb:\n  <<: *x\n  l: 3\nc: *x", { a: { k: 1, l: 2 }, b: { k: 1, l: 3 }, c: { k: 1, l: 2 } }],
    ["a byte order mark, Windows line ends and a document start", "\uFEFF---\r\na: 1\r\nb:\r\n  - x\r\n", { a: 1, b: ["x"] }],
    ["a tag that keeps text", "a: !!str 1.0", { a: "1.0" }],
    ["an empty file", "# nothing\n", null],
  ])("reads %s", (_what, text, value) => {
    expect(read(text)).toEqual(value);
  });

  test("a key called __proto__ stays a key", () => {
    expect(Object.keys(read("__proto__: {polluted: 1}") as object)).toEqual(["__proto__"]);
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
  });

  test.each<[string, string, string, string]>([
    ["the same key twice", "a: 1\nb: 2\na: 3", "The key 'a' is already set in line 1", "3:1"],
    ["a tab as indentation", "a:\n\tb: 1", "A tab is used for indentation", "2:2"],
    ["two colons on a line", "a: b: c", "Put the value in quotes", "1:4"],
    ["wrong indentation", "a:\n  b: 1\n   c: 2", "Check the indentation", "3:4"],
    ["an open quote", 'a: "b\nc: 1', "never closed", "1:4"],
    ["an open bracket", "a: [1, 2\nb: 3", "'[' in line 1 is not closed", "2:1"],
    ["two documents", "a: 1\n---\nb: 2", "More than one document", "2:1"],
    ["an unknown alias", "a: *b", "Unknown alias", "1:4"],
    ["a custom tag", "a: !secret x", "The tag '!secret' is not supported", "1:4"],
    ["a wrong escape", 'a: "C:\\data"', "Invalid escape '\\d'", "1:7"],
    ["a template", "{{ name }}: 1", "", "1:2"],
  ])("refuses %s, and says where", (_what, text, message, at) => {
    const error = failure(text);
    expect(error.message).toContain(message);
    expect(error.at).toBe(at);
  });

  test("aliases that multiply are stopped", () => {
    const levels = Array.from({ length: 12 }, (_, i) => `l${i + 1}: &l${i + 1} [${Array(9).fill(`*l${i}`).join(", ")}]`);
    expect(failure(`l0: &l0 [x]\n${levels.join("\n")}`).message).toContain("counting repeated aliases");
    expect(failure("[".repeat(500)).message).toContain("levels of nesting");
  });

  test("finds the line of a value, or of the nearest parent", () => {
    const doc = parseYaml("a: 1\nlist:\n  - name: x\n  - name: y\n    version: 1.0\n");
    expect(doc.locate(["list", 1, "version"])).toEqual({ line: 5, column: 5 });
    expect(doc.locate(["list", 1, "missing", "deeper"])).toEqual({ line: 4, column: 5 });
    expect(doc.plainText(["list", 1, "version"])).toBe("1.0");
    expect(doc.plainText(["list", 1, "missing"])).toBeUndefined();
  });

  test("lists values that YAML 1.1 tools read differently", () => {
    const { ambiguous } = parseYaml("country: NO\nquoted: 'NO'\ntime: 12:30\ngtin: 0068780060324\noctal: 0755\nfine: [1, 12.5, 2026-01-01, a]");
    expect(ambiguous.map((a) => [a.path.join("."), a.readAs])).toEqual([
      ["country", "false"],
      ["time", "the number 750"],
      ["gtin", 'the text "0068780060324"'],
      ["octal", "the octal number 493"],
    ]);
  });
});
