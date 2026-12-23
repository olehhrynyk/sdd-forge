import path from "node:path";

/**
 * The texts in source code, as the program sees them: parts that are joined with `+` or written next to each other are
 * one text, comments and docstrings are left out. It is not a full parser. Where it does not understand a line it goes on
 * with the next one, because a reader that gives up looks the same as a file without texts.
 */

interface Language {
  python?: boolean;
  /** `'` starts a text. In Java, Go and the like it is a single character. */
  singleQuotes: boolean;
}

const LANGUAGES: Record<string, Language> = {
  ...Object.fromEntries([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].map((ext) => [ext, { singleQuotes: true }])),
  ...Object.fromEntries([".java", ".kt", ".scala", ".go", ".cs"].map((ext) => [ext, { singleQuotes: false }])),
  ".py": { python: true, singleQuotes: true },
};

/** Stands for a value that is only known when the program runs: `${table}` becomes `__expr_table`. */
export const RUNTIME_VALUE = "__expr_";
const runtimeValue = (expression: string) => RUNTIME_VALUE + expression.trim().replace(/\W+/g, "_").replace(/^_+|_+$/g, "");
/** For messages. */
export const readable = (text: string) => text.replace(/__expr_(\w*)/g, "{$1}");

interface Text {
  text: string;
  end: number;
}

/** The text that starts with the quote at `start`, or null when it does not end where it has to. */
function readText(source: string, start: number, options: { raw?: boolean; braces?: "${" | "{" }): Text | null {
  const one = source[start]!;
  const quote = one !== "`" && source.startsWith(one.repeat(3), start) ? one.repeat(3) : one;
  const oneLine = quote.length === 1 && one !== "`";
  let text = "";
  let i = start + quote.length;
  while (i < source.length) {
    if (source.startsWith(quote, i)) return { text, end: i + quote.length };
    const ch = source[i]!;
    if (ch === "\\") {
      const next = source[i + 1] ?? "";
      text += options.raw ? ch + next : next === "n" || next === "t" || next === "r" ? "\n" : next === "\n" ? "" : next;
      i += 2;
    } else if (ch === "\n" && oneLine) return null;
    else if (options.braces === "{" && (source.startsWith("{{", i) || source.startsWith("}}", i))) {
      text += ch;
      i += 2;
    } else if (options.braces && source.startsWith(options.braces, i)) {
      const from = i + options.braces.length;
      const end = endOfExpression(source, from, options.braces === "{");
      if (end === -1) return null;
      text += runtimeValue(source.slice(from, end));
      i = end + 1;
    } else {
      text += ch;
      i++;
    }
  }
  return null;
}

const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;
const BEFORE_REGEX = /(?:^|[([{,;=:?&|!~+\-*%^<>]|\b(?:return|case|typeof|of|in|do|else|yield|await))\s*$/;

/** The end of the regular expression at `start`, or null when the `/` there divides. It can have quotes that start no text. */
function endOfRegex(source: string, start: number, before: string): number | null {
  if (!BEFORE_REGEX.test(before.slice(-20))) return null;
  REGEX.lastIndex = start;
  return REGEX.test(source) ? REGEX.lastIndex : null;
}

/** Where the `}` is that closes the expression which starts at `from`. */
function endOfExpression(source: string, from: number, python: boolean): number {
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const inner = readText(source, i, { braces: ch === "`" ? "${" : undefined });
      if (inner) i = inner.end - 1;
    } else if (ch === "/" && !python) i = (endOfRegex(source, i, source.slice(from, i)) ?? i + 1) - 1;
    else if (ch === "{") depth++;
    else if (ch === "}" && depth-- === 0) return i;
  }
  return -1;
}

/** Every text with the code in front of it, and the code after the last one. */
function readSource(source: string, { python, singleQuotes }: Language): { texts: Array<{ before: string; text: string; docstring: boolean }>; rest: string } {
  const texts: Array<{ before: string; text: string; docstring: boolean }> = [];
  let code = "";
  let depth = 0;
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (python ? ch === "#" : source.startsWith("//", i)) {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (!python && source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      code += " ";
      i = end === -1 ? i + 2 : end + 2;
      continue;
    }
    const regexEnd = !python && ch === "/" ? endOfRegex(source, i, code) : null;
    if (regexEnd) {
      code += "0";
      i = regexEnd;
      continue;
    }
    if (ch === "'" && !singleQuotes) {
      const character = /^'(?:\\.[^'\n]*|[^\\'\n])'/.exec(source.slice(i, i + 12));
      code += "0";
      i += character?.[0].length ?? 1;
      continue;
    }
    if (ch === '"' || ch === "'" || (ch === "`" && !python)) {
      const prefix = python ? (/(?<!\w)[rbuf]{1,2}$/i.exec(code)?.[0] ?? "") : "";
      const found = readText(source, i, { raw: /r/i.test(prefix), braces: ch === "`" ? "${" : /f/i.test(prefix) ? "{" : undefined });
      if (found) {
        const before = code.slice(0, code.length - prefix.length);
        const startsLine = /(?<!\\)\n[ \t]*$/.test(before) || (texts.length === 0 && !before.trim());
        texts.push({ before, text: found.text, docstring: Boolean(python) && depth === 0 && startsLine });
        code = "";
        i = found.end;
        continue;
      }
    }
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
    code += ch;
    i++;
  }
  return { texts, rest: code };
}

/** Null for a file in a language it cannot read. */
export function textsInCode(relPath: string, source: string): string[] | null {
  const language = LANGUAGES[path.extname(relPath).toLowerCase()];
  if (!language) return null;
  const { texts, rest } = readSource(source, language);
  const joined: string[] = [];
  let current: string | null = null;
  const finish = () => {
    if (current !== null) joined.push(current);
    current = null;
  };
  for (const { before, text, docstring } of [...texts, { before: rest, text: "", docstring: false }]) {
    if (current !== null) {
      const variable = /^\s*\+\s*([\w$.]+)\s*(\+?)\s*/.exec(before);
      if (variable) current += runtimeValue(variable[1]!);
      const goesOn = variable ? variable[2] === "+" && variable[0].length === before.length : /^\s*\+\s*$/.test(before) || (language.python && /^[\s\\]*$/.test(before));
      if (!goesOn) finish();
    }
    if (docstring) finish();
    else current = (current ?? "") + text;
  }
  finish();
  return joined.filter(Boolean);
}
