/**
 * A strict YAML reader for contract files, with line numbers and no dependencies.
 *
 * Why not `Bun.YAML`: checks must also run on Node, a finding needs a line number, and Bun accepts
 * duplicate keys, tab indentation and a byte order mark, each of which changes what a contract says.
 *
 * It reads what people write in contracts and JSON. What it does not support (`? ` keys, collections
 * as keys, custom tags, several documents in one file) is an error, never a guess.
 */

export interface YamlPosition {
  /** Both start at 1. */
  line: number;
  column: number;
}

export class YamlError extends Error {
  constructor(
    message: string,
    readonly position: YamlPosition,
  ) {
    super(message);
  }
}

interface ScalarNode {
  kind: "scalar";
  at: number;
  value: string | number | boolean | null;
  /** The text as written, for a value without quotes. */
  plain?: string;
}
interface MapNode {
  kind: "map";
  at: number;
  entries: Array<{ key: string; at: number; node: Node; /** Came in through `<<`. */ merged?: boolean }>;
}
interface SeqNode {
  kind: "seq";
  at: number;
  items: Node[];
}
type Node = ScalarNode | MapNode | SeqNode;

export type PathSegment = string | number;

export interface YamlDocument {
  value: unknown;
  /** Position of the value at a path, or of the nearest parent that exists. */
  locate(path: readonly PathSegment[]): YamlPosition;
  /** The text of an unquoted value, so a message can show `1.0` where the value is the number 1. */
  plainText(path: readonly PathSegment[]): string | undefined;
  /** Unquoted values that YAML 1.1 readers, such as PyYAML, turn into something else. */
  ambiguous: Array<{ path: PathSegment[]; text: string; readAs: string }>;
}

const MAX_DEPTH = 100;
/** Aliases repeat nodes, and nested ones repeat them exponentially. */
const MAX_NODES = 200_000;

const INT = /^[-+]?[0-9]+$/;
const FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;

/** YAML 1.2 core schema. */
function readPlain(text: string): string | number | boolean | null {
  if (/^(?:~|null|Null|NULL|)$/.test(text)) return null;
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (INT.test(text) || FLOAT.test(text)) return Number(text);
  if (/^0o[0-7]+$/.test(text) || /^0x[0-9a-fA-F]+$/.test(text)) return Number(text);
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(text)) return text.startsWith("-") ? -Infinity : Infinity;
  if (/^\.(?:nan|NaN|NAN)$/.test(text)) return NaN;
  return text;
}

/** What a YAML 1.1 reader makes of a plain value, when that differs from YAML 1.2. */
function yaml11Reading(text: string): string | undefined {
  if (/^(?:yes|Yes|YES|on|On|ON)$/.test(text)) return "true";
  if (/^(?:no|No|NO|off|Off|OFF)$/.test(text)) return "false";
  if (/^[-+]?0[0-9]+$/.test(text)) return /[89]/.test(text) ? `the text "${text}"` : `the octal number ${Number.parseInt(text, 8)}`;
  if (/^[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+$/.test(text)) {
    return `the number ${text.replaceAll("_", "").split(":").reduce((sum, part) => sum * 60 + Number(part), 0)}`;
  }
  if (/^[-+]?[1-9][0-9]*_[0-9_]*$/.test(text)) return `the number ${text.replaceAll("_", "")}`;
  return undefined;
}

const ESCAPES: Record<string, string> = {
  "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b",
  " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029",
};

/** Joins the lines of a quoted or plain scalar: one break is a space, more breaks stay breaks. */
function foldLines(lines: string[]): string {
  let out = lines[0]!;
  let breaks = 0;
  for (const line of lines.slice(1)) {
    if (line === "") {
      breaks++;
      continue;
    }
    out += breaks > 0 ? "\n".repeat(breaks) + line : ` ${line}`;
    breaks = 0;
  }
  return out;
}

class Reader {
  private pos = 0;
  private readonly lineStarts: number[] = [0];
  private readonly anchors = new Map<string, Node>();
  private depth = 0;

  constructor(private readonly text: string) {
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") this.lineStarts.push(i + 1);
  }

  position(at: number): YamlPosition {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.lineStarts[mid]! <= at) low = mid;
      else high = mid - 1;
    }
    return { line: low + 1, column: at - this.lineStarts[low]! + 1 };
  }

  private fail(message: string, at = this.pos): never {
    throw new YamlError(message, this.position(at));
  }

  private peek(): string {
    return this.text[this.pos] ?? "";
  }

  private column(at = this.pos): number {
    return this.position(at).column - 1;
  }

  private atBreak(at = this.pos): boolean {
    return at >= this.text.length || this.text[at] === "\n";
  }

  /** A `#` starts a comment only at the start of a line or after a space. */
  private atComment(at = this.pos): boolean {
    return this.text[at] === "#" && (at === 0 || /[\s]/.test(this.text[at - 1]!));
  }

  private isSpace(at: number): boolean {
    const c = this.text[at];
    return c === undefined || c === " " || c === "\t" || c === "\n";
  }

  /** `---` or `...` at the start of a line. */
  private atMarker(marker: string, at = this.pos): boolean {
    return this.column(at) === 0 && this.text.startsWith(marker, at) && this.isSpace(at + 3);
  }

  private skipSpaces(): void {
    while (this.peek() === " " || this.peek() === "\t") this.pos++;
  }

  private skipToBreak(): void {
    while (!this.atBreak()) this.pos++;
  }

  /** Moves to the next content. In block context a tab may not indent it. */
  private skipBlank(flow = false): void {
    for (;;) {
      const from = this.pos;
      this.skipSpaces();
      if (this.atComment()) this.skipToBreak();
      if (this.pos >= this.text.length) return;
      if (this.peek() !== "\n") {
        const indent = this.text.slice(this.lineStarts[this.position(from).line - 1]!, this.pos);
        if (!flow && indent.trim() === "" && indent.includes("\t")) this.fail("A tab is used for indentation. Use spaces.");
        return;
      }
      this.pos++;
    }
  }

  /** After a value only a comment may follow on the line. */
  private endLine(): void {
    this.skipSpaces();
    if (this.atComment()) this.skipToBreak();
    if (!this.atBreak()) {
      this.fail(this.peek() === ":" ? "A second ': ' on one line. Put the value in quotes." : `Unexpected text '${this.rest()}' after the value.`);
    }
  }

  private rest(): string {
    const end = this.text.indexOf("\n", this.pos);
    return this.text.slice(this.pos, Math.min(end < 0 ? this.text.length : end, this.pos + 30));
  }

  read(): Node {
    this.skipBlank();
    if (this.peek() === "%") this.fail("YAML directives (%) are not supported.");
    if (this.atMarker("---")) {
      this.pos += 3;
      this.skipSpaces();
      if (!this.atBreak() && !this.atComment() && this.isKeyHere()) this.fail("A key cannot stand on the line of '---'.");
    }
    this.skipBlank();
    if (this.pos >= this.text.length || this.atMarker("...") || this.atMarker("---")) {
      if (this.atMarker("---")) this.fail("More than one document in the file. Use one file for each contract or product.");
      return { kind: "scalar", at: 0, value: null, plain: "" };
    }
    const node = this.readBlock(-1);
    this.skipBlank();
    if (this.atMarker("...")) {
      this.pos += 3;
      this.skipBlank();
    }
    if (this.atMarker("---")) this.fail("More than one document in the file. Use one file for each contract or product.");
    if (this.pos < this.text.length) this.fail(`Unexpected '${this.rest()}'. Check the indentation.`);
    return node;
  }

  /** Reads anchor and tag, which may come before any value. */
  private readProperties(): { anchor?: string; asString: boolean } {
    let anchor: string | undefined;
    let asString = false;
    for (;;) {
      const match = /^(?:&([^\s,[\]{}]+)|(![^\s,[\]{}]*))(?=[\s,\]}]|$)/.exec(this.text.slice(this.pos, this.pos + 200));
      if (!match) return { anchor, asString };
      if (match[1]) anchor = match[1];
      else if (match[2] === "!!str" || match[2] === "!") asString = true;
      else if (!/^!!(?:map|seq|int|float|bool|null)$/.test(match[2]!)) this.fail(`The tag '${match[2]}' is not supported.`);
      this.pos += match[0].length;
      this.skipSpaces();
    }
  }

  private finish(node: Node, props: { anchor?: string; asString: boolean }): Node {
    if ((props.anchor || props.asString) && [...this.anchors.values()].includes(node)) this.fail("An alias cannot have an anchor or tag of its own.");
    if (props.asString && node.kind === "scalar" && node.plain !== undefined) {
      node.value = node.plain;
      node.plain = undefined;
    }
    if (props.anchor) this.anchors.set(props.anchor, node);
    return node;
  }

  private readAlias(): Node {
    const at = this.pos;
    const name = /^\*([^\s,[\]{}]+)/.exec(this.text.slice(at, at + 200))?.[1];
    const target = name && this.anchors.get(name);
    if (!target) this.fail(`Unknown alias '${this.rest()}'.`);
    this.pos += name!.length + 1;
    return target as Node;
  }

  /**
   * Reads a node that belongs to a parent indented by `parentIndent`.
   * `minIndent` is lower for a list directly under its key, which may start in the key's column.
   */
  private readBlock(parentIndent: number, minIndent = parentIndent + 1): Node {
    if (++this.depth > MAX_DEPTH) this.fail(`More than ${MAX_DEPTH} levels of nesting.`);
    const start = this.pos;
    const props = this.readProperties();
    const hasProps = this.pos > start;
    if (hasProps && (this.atBreak() || this.atComment())) {
      this.skipBlank();
      const indent = this.column();
      const isList = this.peek() === "-" && this.isSpace(this.pos + 1);
      if (this.pos >= this.text.length || indent < (isList ? minIndent : parentIndent + 1)) {
        this.depth--;
        return this.finish({ kind: "scalar", at: start, value: null, plain: "" }, props);
      }
    }
    const indent = this.column();
    let node: Node;
    if (this.peek() === "-" && this.isSpace(this.pos + 1)) {
      if (hasProps && this.position(start).line === this.position(this.pos).line) this.fail("A list cannot start on the line of an anchor or tag.");
      node = this.readBlockSeq(indent);
    } else if (this.peek() === "?" && this.isSpace(this.pos + 1)) {
      this.fail("Keys written with '? ' are not supported.");
    } else if (this.isKeyHere()) {
      if (hasProps && this.position(start).line === this.position(this.pos).line) {
        // `&a key: value` puts the anchor on the key, which no contract needs.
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

  /** Whether the text here is `key:`. Does not move. */
  private isKeyHere(): boolean {
    const from = this.pos;
    const end = this.text.indexOf("\n", from) < 0 ? this.text.length : this.text.indexOf("\n", from);
    if (this.peek() === '"' || this.peek() === "'") {
      const quote = this.peek();
      let i = from + 1;
      for (; i < end; i++) {
        if (quote === '"' && this.text[i] === "\\") i++;
        else if (this.text[i] === quote) {
          if (quote === "'" && this.text[i + 1] === "'") i++;
          else break;
        }
      }
      return /^["'][ \t]*:(?:\s|$)/.test(this.text.slice(i, end + 1));
    }
    if (/[[\]{},#&*!|>%@`]/.test(this.peek())) return false;
    for (let i = from; i < end; i++) {
      if (this.text[i] === ":" && this.isSpace(i + 1)) return true;
      if (this.atComment(i)) return false;
    }
    return false;
  }

  private readKey(flow: boolean): { key: string; at: number } {
    const at = this.pos;
    if (this.peek() === '"' || this.peek() === "'") return { key: this.readQuoted(-1).value as string, at };
    if (/[&*!]/.test(this.peek())) this.fail("An anchor, alias or tag as a key is not supported.");
    if (/[[{]/.test(this.peek())) this.fail("A list or map as a key is not supported.");
    while (!this.atBreak()) {
      if (this.peek() === ":" && (this.isSpace(this.pos + 1) || (flow && /[,[\]{}]/.test(this.text[this.pos + 1] ?? "")))) break;
      if (flow && /[,[\]{}]/.test(this.peek())) break;
      if (this.atComment()) break;
      this.pos++;
    }
    const key = this.text.slice(at, this.pos).trimEnd();
    if (!key) this.fail("A key is missing before the ':'.", at);
    return { key, at };
  }

  private addEntry(map: MapNode, key: string, at: number, node: Node): void {
    if (key === "<<") {
      const sources = node.kind === "seq" ? node.items : [node];
      for (const source of sources) {
        if (source.kind !== "map") this.fail("'<<' needs a map, or a list of maps.", at);
        for (const entry of source.entries) if (!map.entries.some((e) => e.key === entry.key)) map.entries.push({ ...entry, merged: true });
      }
      return;
    }
    const existing = map.entries.findIndex((e) => e.key === key);
    if (existing >= 0) {
      const before = map.entries[existing]!;
      if (!before.merged) {
        this.fail(`The key '${key}' is already set in line ${this.position(before.at).line}. Tools disagree on which one counts.`, at);
      }
      map.entries.splice(existing, 1);
    }
    map.entries.push({ key, at, node });
  }

  private readBlockMap(indent: number): MapNode {
    const map: MapNode = { kind: "map", at: this.pos, entries: [] };
    for (;;) {
      if (!this.isKeyHere()) this.fail(`Expected 'key: value', found '${this.rest()}'.`);
      const { key, at } = this.readKey(false);
      this.skipSpaces();
      this.pos++; // the colon
      this.addEntry(map, key, at, this.readValueOf(indent));
      this.skipBlank();
      if (this.atEnd() || this.column() < indent) return map;
      if (this.column() > indent) this.fail(`'${this.rest()}' is indented more than the keys before it.`);
    }
  }

  private atEnd(): boolean {
    return this.pos >= this.text.length || this.atMarker("---") || this.atMarker("...");
  }

  /** The value after `key:`, on the same line or below it. */
  private readValueOf(indent: number): Node {
    const colon = this.pos;
    this.skipSpaces();
    const start = this.pos;
    const props = this.readProperties();
    if (!this.atBreak() && !this.atComment()) {
      if (this.peek() === "-" && this.isSpace(this.pos + 1)) this.fail("A list must start on the line below its key.");
      if (this.isKeyHere()) this.fail("A second ': ' on one line. Put the value in quotes.");
      const node = this.readInline(indent);
      this.endLine();
      return this.finish(node, props);
    }
    this.skipBlank();
    const column = this.column();
    const isList = this.peek() === "-" && this.isSpace(this.pos + 1);
    if (this.atEnd() || column < indent || (column === indent && !isList)) {
      return this.finish({ kind: "scalar", at: Math.min(start, colon), value: null, plain: "" }, props);
    }
    return this.finish(this.readBlock(indent, isList ? indent : indent + 1), props);
  }

  private readBlockSeq(indent: number): SeqNode {
    const seq: SeqNode = { kind: "seq", at: this.pos, items: [] };
    for (;;) {
      const dash = this.pos;
      this.pos++;
      this.skipSpaces();
      if (this.atBreak() || this.atComment()) {
        this.skipBlank();
        if (this.atEnd() || this.column() <= indent) seq.items.push({ kind: "scalar", at: dash, value: null, plain: "" });
        else seq.items.push(this.readBlock(indent));
      } else {
        if (this.text.slice(dash, this.pos).includes("\t") && (this.isKeyHere() || this.peek() === "-")) {
          this.fail("A tab is used for indentation. Use spaces.");
        }
        seq.items.push(this.readBlock(indent));
      }
      this.skipBlank();
      if (this.atEnd() || this.column() < indent) return seq;
      if (this.column() > indent) this.fail(`'${this.rest()}' is indented more than the list before it.`);
      if (!(this.peek() === "-" && this.isSpace(this.pos + 1))) return seq;
    }
  }

  /** A scalar, alias or `[...]`/`{...}` that starts here. */
  private readInline(parentIndent: number): Node {
    const c = this.peek();
    if (c === "[" || c === "{") return this.readFlow(parentIndent);
    if (c === '"' || c === "'") return this.readQuoted(parentIndent);
    if (c === "|" || c === ">") return this.readBlockScalar(parentIndent);
    if (c === "*") return this.readAlias();
    return this.readPlainScalar(parentIndent, false);
  }

  private readPlainScalar(parentIndent: number, flow: boolean): ScalarNode {
    const at = this.pos;
    if (/[,[\]{}#&*!|>'"%@`]/.test(this.peek()) || (/[-?:]/.test(this.peek()) && (this.isSpace(at + 1) || (flow && /[,[\]{}]/.test(this.text[at + 1] ?? ""))))) {
      this.fail(`A value cannot start with '${this.peek()}'. Put it in quotes.`);
    }
    const lines: string[] = [];
    for (;;) {
      const from = this.pos;
      while (!this.atBreak() && !this.atComment()) {
        const next = this.text[this.pos + 1] ?? "";
        if (this.peek() === ":" && (this.isSpace(this.pos + 1) || (flow && /[,[\]{}]/.test(next)))) break;
        if (flow && /[,[\]{}]/.test(this.peek())) break;
        this.pos++;
      }
      lines.push(this.text.slice(from, this.pos).trimEnd());
      if (!this.atBreak()) {
        if (!flow && this.peek() === ":") {
          if (lines.length > 1) this.fail("This line counts as part of the value above it, because it is indented more. Check the indentation.", from);
          this.fail("': ' inside a value. Put the value in quotes.");
        }
        break;
      }
      // The value goes on in the next lines when they are indented more than its parent.
      const end = this.pos;
      let blanks = 0;
      let next = this.pos;
      while (next < this.text.length) {
        next++;
        const lineStart = next;
        while (this.text[next] === " " || this.text[next] === "\t") next++;
        if (this.text[next] !== "\n") {
          if (next - lineStart <= parentIndent) next = this.text.length;
          break;
        }
        blanks++;
      }
      const stop =
        next >= this.text.length ||
        this.text[next] === "#" ||
        this.atMarker("---", next) ||
        this.atMarker("...", next) ||
        (flow && /[,[\]{}]/.test(this.text[next]!));
      if (stop) {
        this.pos = end;
        break;
      }
      for (let i = 0; i < blanks; i++) lines.push("");
      this.pos = next;
    }
    const plain = foldLines(lines);
    return { kind: "scalar", at, value: readPlain(plain), plain };
  }

  private readQuoted(parentIndent: number): ScalarNode {
    const at = this.pos;
    const quote = this.peek();
    this.pos++;
    const lines: string[] = [];
    let line = "";
    /** Text up to here may not lose its trailing spaces, because an escape put them there. */
    let keep = 0;
    const close = () => {
      const trimmed = line.slice(keep).replace(/[ \t]+$/, "");
      return line.slice(0, keep) + trimmed;
    };
    for (;;) {
      if (this.pos >= this.text.length) this.fail("The quote is never closed.", at);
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
      if (c === "\n") {
        lines.push(close());
        line = "";
        keep = 0;
        this.nextQuotedLine(parentIndent, at);
        continue;
      }
      if (quote === '"' && c === "\\") {
        const next = this.text[this.pos + 1] ?? "";
        if (next === "\n") {
          // An escaped break joins the lines without a space.
          this.pos++;
          this.nextQuotedLine(parentIndent, at);
          keep = line.length;
          continue;
        }
        const size = { x: 2, u: 4, U: 8 }[next];
        if (size) {
          const hex = this.text.slice(this.pos + 2, this.pos + 2 + size);
          const code = Number.parseInt(hex, 16);
          if (!new RegExp(`^[0-9a-fA-F]{${size}}$`).test(hex) || code > 0x10ffff) this.fail(`Invalid escape '\\${next}${hex}'.`);
          line += String.fromCodePoint(code);
          this.pos += 2 + size;
        } else {
          if (!(next in ESCAPES)) this.fail(`Invalid escape '\\${next}'. Use single quotes, or write '\\\\'.`);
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

  private nextQuotedLine(parentIndent: number, start: number): void {
    this.pos++;
    if (this.atMarker("---") || this.atMarker("...")) this.fail("The quote is never closed.", start);
    const from = this.pos;
    this.skipSpaces();
    if (!this.atBreak() && this.pos - from < parentIndent) this.fail("The quoted text is indented less than its key, or a quote is missing.");
  }

  private readBlockScalar(parentIndent: number): ScalarNode {
    const at = this.pos;
    const header = /^([|>])(?:([1-9])([+-]?)|([+-])([1-9]?))?(?=[ \t\n]|$)/.exec(this.text.slice(at, at + 4)) ?? this.fail(`Invalid text block '${this.rest()}'.`);
    const folded = header[1] === ">";
    const chomp = header[3] || header[4] || "";
    const given = header[2] || header[5];
    this.pos += header[0].length;
    this.endLine();
    const base = Math.max(parentIndent, -1);
    let indent = given ? Math.max(base, 0) + Number(given) : -1;
    const lines: string[] = [];
    let blankIndent = 0;
    while (this.pos < this.text.length) {
      const lineStart = this.pos + 1;
      if (lineStart > this.text.length) break;
      let i = lineStart;
      while (this.text[i] === " ") i++;
      const end = this.text.indexOf("\n", lineStart) < 0 ? this.text.length : this.text.indexOf("\n", lineStart);
      const isBlank = i >= end;
      if (indent < 0 && !isBlank) {
        if (i - lineStart <= base) break;
        if (this.text[i] === "\t" && i - lineStart <= base) this.fail("A tab is used for indentation. Use spaces.", i);
        indent = i - lineStart;
        if (blankIndent > indent) this.fail("The first lines of the text block are indented more than its text.", i);
      }
      if (indent < 0 && isBlank) blankIndent = Math.max(blankIndent, i - lineStart);
      if (!isBlank && i - lineStart < indent) break;
      if (!isBlank && this.column(lineStart) === 0 && (this.atMarker("---", lineStart) || this.atMarker("...", lineStart))) break;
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
    let value = folded ? foldBlock(lines) : lines.join("\n");
    if (lines.length === 0) value = chomp === "+" ? "\n".repeat(trailing) : "";
    else if (chomp === "+") value += "\n".repeat(trailing + 1);
    else if (chomp === "") value += "\n";
    return { kind: "scalar", at, value };
  }

  private readFlow(parentIndent: number): Node {
    if (++this.depth > MAX_DEPTH) this.fail(`More than ${MAX_DEPTH} levels of nesting.`);
    const at = this.pos;
    const isMap = this.text[at] === "{";
    const close = isMap ? "}" : "]";
    this.pos++;
    const map: MapNode = { kind: "map", at, entries: [] };
    const seq: SeqNode = { kind: "seq", at, items: [] };
    const next = () => {
      this.skipBlank(true);
      if (this.pos >= this.text.length || this.atMarker("---") || this.atMarker("...")) this.fail(`'${isMap ? "{" : "["}' is never closed.`, at);
      const lineStart = this.lineStarts[this.position(this.pos).line - 1]!;
      if (lineStart > at && this.text.slice(lineStart, this.pos).trim() === "" && this.peek() !== close && this.column() <= parentIndent) {
        this.fail(`'${isMap ? "{" : "["}' in line ${this.position(at).line} is not closed.`);
      }
    };
    next();
    while (this.peek() !== close) {
      if (this.peek() === ",") this.fail("A value is missing before the ','.");
      if (isMap) {
        if (this.peek() === "?" && this.isSpace(this.pos + 1)) this.fail("Keys written with '? ' are not supported.");
        const quoted = this.peek() === '"' || this.peek() === "'";
        const key = this.readKey(true);
        next();
        let node: Node = { kind: "scalar", at: key.at, value: null, plain: "" };
        if (this.peek() === ":") {
          if (!quoted && !this.isSpace(this.pos + 1) && !/[,[\]{}]/.test(this.text[this.pos + 1] ?? "")) this.fail("A space is missing after the ':'.");
          this.pos++;
          next();
          if (this.peek() !== "," && this.peek() !== close) node = this.readFlowValue(parentIndent);
        }
        this.addEntry(map, key.key, key.at, node);
      } else {
        const item = this.readFlowValue(parentIndent);
        this.skipBlank(true);
        if (this.peek() === ":") this.fail("'key: value' inside [ ] is not supported. Write { key: value }.");
        seq.items.push(item);
      }
      next();
      if (this.peek() === ",") {
        this.pos++;
        next();
      } else if (this.peek() !== close) this.fail(`Expected ',' or '${close}', found '${this.rest()}'.`);
    }
    this.pos++;
    this.depth--;
    return isMap ? map : seq;
  }

  private readFlowValue(parentIndent: number): Node {
    const props = this.readProperties();
    const c = this.peek();
    let node: Node;
    if (c === "[" || c === "{") node = this.readFlow(parentIndent);
    else if (c === '"' || c === "'") node = this.readQuoted(parentIndent);
    else if (c === "*") node = this.readAlias();
    else if ((c === "," || c === "]" || c === "}") && (props.anchor || props.asString)) node = { kind: "scalar", at: this.pos, value: null, plain: "" };
    else node = this.readPlainScalar(parentIndent, true);
    return this.finish(node, props);
  }
}

/** In quotes, leading and trailing breaks count too. */
function foldQuoted(lines: string[]): string {
  if (lines.length === 1) return lines[0]!;
  let out = lines[0]!;
  let breaks = 0;
  for (const [i, line] of lines.slice(1).entries()) {
    const isLast = i === lines.length - 2;
    if (line === "" && !isLast) {
      breaks++;
      continue;
    }
    out += breaks > 0 ? "\n".repeat(breaks) : " ";
    out += line;
    breaks = 0;
  }
  return out;
}

/** `>` joins lines, but keeps the breaks around lines that are indented more. */
function foldBlock(lines: string[]): string {
  let out = "";
  let breaks = 0;
  let previous: string | undefined;
  for (const line of lines) {
    if (line === "") {
      breaks++;
      continue;
    }
    const indented = (l: string) => /^[ \t]/.test(l);
    if (previous === undefined) out += "\n".repeat(breaks);
    else if (indented(line) || indented(previous)) out += "\n".repeat(breaks + 1);
    else out += breaks > 0 ? "\n".repeat(breaks) : " ";
    out += line;
    previous = line;
    breaks = 0;
  }
  return out;
}

export function parseYaml(source: string): YamlDocument {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const reader = new Reader(text);
  const root = reader.read();
  const ambiguous: YamlDocument["ambiguous"] = [];
  let nodes = 0;

  const toValue = (node: Node, path: PathSegment[]): unknown => {
    if (++nodes > MAX_NODES) throw new YamlError(`More than ${MAX_NODES} values, counting repeated aliases.`, reader.position(node.at));
    if (node.kind === "seq") return node.items.map((item, i) => toValue(item, [...path, i]));
    if (node.kind === "map") {
      const out: Record<string, unknown> = {};
      for (const { key, node: child } of node.entries) {
        // `__proto__` as a normal key, not as the prototype.
        Object.defineProperty(out, key, { value: toValue(child, [...path, key]), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    const readAs = node.plain === undefined ? undefined : yaml11Reading(node.plain);
    if (readAs) ambiguous.push({ path, text: node.plain!, readAs });
    return node.value;
  };

  const find = (path: readonly PathSegment[]): { at: number; node: Node; complete: boolean } => {
    let node = root;
    let at = root.at;
    for (const segment of path) {
      if (node.kind === "map") {
        const entry = node.entries.find((e) => e.key === String(segment));
        if (!entry) return { at, node, complete: false };
        at = entry.at;
        node = entry.node;
      } else if (node.kind === "seq" && node.items[Number(segment)]) {
        node = node.items[Number(segment)]!;
        at = node.at;
      } else return { at, node, complete: false };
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
    },
  };
}
