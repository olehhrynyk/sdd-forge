import fs from "node:fs";
import path from "node:path";
import type { CommentAllowCategory, CommentPolicyConfig } from "./types.ts";

export type CommentLanguage = "ts_js" | "python" | "sql";

export interface CommentSpan {
  startLine: number;
  endLine: number;
  kind: "line" | "block" | "doc_block";
  raw: string;
  body: string;
  isExportedDocBlock: boolean;
}

export interface CommentLexResult {
  language: CommentLanguage;
  spans: CommentSpan[];
  inconclusive?: string;
}

export interface CommentPolicyFinding {
  file: string;
  line: number;
  severity: "error" | "warn";
  rule: "comment-policy" | "comment-policy-inconclusive";
  snippet: string;
  message: string;
}

export interface CommentPolicyReport {
  errors: CommentPolicyFinding[];
  warnings: CommentPolicyFinding[];
  checkedFiles: number;
  inconclusiveFiles: string[];
}

const DEFAULT_ALLOW: CommentAllowCategory[] = ["url", "shebang", "license", "pragma", "doc_block"];

const PLACEHOLDER_URL_HOSTS = new Set([
  "example.com",
  "www.example.com",
  "example.org",
  "example.net",
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "foo.bar",
  "test.local",
  "placeholder.invalid",
]);

const SAFE_PRAGMA_RE =
  /(?:@ts-expect-error\s+\S|eslint-disable-next-line\s+\S+.*https:\/\/|biome-ignore\s+\S|prettier-ignore\b|istanbul\s+ignore\b|c8\s+ignore\b|v8\s+ignore\b|\bnoqa\b|type:\s*ignore\b|pyright:\s*ignore\b|fmt:\s*(?:off|on|skip)\b|pragma:\s*no\s+cover\b|-\*-\s*coding[:=])/i;

const LICENSE_HEADER_RE = /\b(?:SPDX-License-Identifier|Copyright(?:\s*\(c\)|\s*©|\s+\d{4}))\b/i;

export function detectCommentLanguage(relPath: string): CommentLanguage | null {
  const lower = relPath.toLowerCase();
  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(lower)) return "ts_js";
  if (/\.py$/.test(lower)) return "python";
  if (/\.sql$/.test(lower)) return "sql";
  return null;
}

function nextNonEmptyLine(lines: string[], afterLine1Based: number): string {
  for (let i = afterLine1Based; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    return trimmed;
  }
  return "";
}

/**
 * Single-pass TS/JS lexer that tracks single/double quotes, escapes, template literals
 * with nested `${...}` expressions, regex literals (using preceding-token context + `[...]`),
 * `//` line comments, and `/* ... *\/` / `/** ... *\/` block comments.
 */
function lexTsJsComments(source: string): CommentLexResult {
  const spans: CommentSpan[] = [];
  const lines = source.split(/\r?\n/);
  const n = source.length;
  let i = 0;
  let line = 1;

  // Track whether `/` starts a regex literal based on the last significant non-whitespace token
  let canStartRegex = true;
  // Stack of brace depths for nested `${...}` inside template literals
  const templateBraceStack: number[] = [];

  const regexPrecedingKeywords = new Set([
    "return",
    "case",
    "throw",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "new",
    "else",
    "do",
    "yield",
    "await",
  ]);

  const readIdent = (start: number): { word: string; end: number } => {
    let j = start;
    while (j < n && /[A-Za-z0-9_$]/.test(source[j])) j++;
    return { word: source.slice(start, j), end: j };
  };

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    // Line 1 shebang
    if (i === 0 && ch === "#" && next === "!") {
      const start = i;
      while (i < n && source[i] !== "\n") i++;
      const raw = source.slice(start, i);
      spans.push({
        startLine: 1,
        endLine: 1,
        kind: "line",
        raw,
        body: raw.slice(2).trim(),
        isExportedDocBlock: false,
      });
      continue;
    }

    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment `// ...`
    if (ch === "/" && next === "/") {
      const startLine = line;
      const start = i;
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      const raw = source.slice(start, i);
      spans.push({
        startLine,
        endLine: startLine,
        kind: "line",
        raw,
        body: raw.slice(2).trim(),
        isExportedDocBlock: false,
      });
      continue;
    }

    // Block comment `/* ... */` or JSDoc `/** ... */`
    if (ch === "/" && next === "*") {
      const startLine = line;
      const start = i;
      const isDoc = i + 2 < n && source[i + 2] === "*" && !(i + 3 < n && source[i + 3] === "/");
      i += 2;
      let closed = false;
      while (i < n) {
        if (source[i] === "\n") line++;
        if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { language: "ts_js", spans, inconclusive: `Unterminated block comment starting at line ${startLine}.` };
      }
      const raw = source.slice(start, i);
      const inner = raw
        .slice(isDoc ? 3 : 2, -2)
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*\*\s?/, "").trim())
        .filter(Boolean)
        .join(" ");
      const following = nextNonEmptyLine(lines, line);
      const isExportedDocBlock =
        isDoc && /^(?:export\s+(?:default\s+|async\s+|declare\s+|abstract\s+)?(?:function|class|interface|type|const|let|var|enum)\b|export\s*\{)/.test(following);
      spans.push({
        startLine,
        endLine: line,
        kind: isDoc ? "doc_block" : "block",
        raw,
        body: inner,
        isExportedDocBlock,
      });
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      i++;
      let closed = false;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          if (i + 1 < n && source[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (c === "\n") {
          return { language: "ts_js", spans, inconclusive: `Unterminated string literal at line ${startLine}.` };
        }
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { language: "ts_js", spans, inconclusive: `Unterminated string literal at line ${startLine}.` };
      }
      canStartRegex = false;
      continue;
    }

    // Template literal `` `...` `` (handles nested `${ ... }` expressions)
    if (ch === "`") {
      const startLine = line;
      i++;
      let closedOrExpr = false;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          if (i + 1 < n && source[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (c === "\n") {
          line++;
          i++;
          continue;
        }
        if (c === "$" && i + 1 < n && source[i + 1] === "{") {
          i += 2;
          templateBraceStack.push(0);
          canStartRegex = true;
          closedOrExpr = true;
          break;
        }
        if (c === "`") {
          i++;
          canStartRegex = false;
          closedOrExpr = true;
          break;
        }
        i++;
      }
      if (!closedOrExpr) {
        return { language: "ts_js", spans, inconclusive: `Unterminated template literal starting at line ${startLine}.` };
      }
      continue;
    }

    // Resume template literal when closing matching `${ ... }` brace
    if (ch === "}" && templateBraceStack.length > 0) {
      const depth = templateBraceStack[templateBraceStack.length - 1];
      if (depth === 0) {
        templateBraceStack.pop();
        const resumeLine = line;
        i++;
        let closedOrExpr = false;
        while (i < n) {
          const c = source[i];
          if (c === "\\") {
            if (i + 1 < n && source[i + 1] === "\n") line++;
            i += 2;
            continue;
          }
          if (c === "\n") {
            line++;
            i++;
            continue;
          }
          if (c === "$" && i + 1 < n && source[i + 1] === "{") {
            i += 2;
            templateBraceStack.push(0);
            canStartRegex = true;
            closedOrExpr = true;
            break;
          }
          if (c === "`") {
            i++;
            canStartRegex = false;
            closedOrExpr = true;
            break;
          }
          i++;
        }
        if (!closedOrExpr) {
          return { language: "ts_js", spans, inconclusive: `Unterminated template literal after line ${resumeLine}.` };
        }
        continue;
      } else {
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
        i++;
        canStartRegex = true;
        continue;
      }
    }

    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++;
      i++;
      canStartRegex = true;
      continue;
    }

    // Regex literal `/pattern/flags`
    if (ch === "/" && canStartRegex) {
      const startLine = line;
      i++;
      let inClass = false;
      let closed = false;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          if (i + 1 < n && source[i + 1] === "\n") {
            return { language: "ts_js", spans, inconclusive: `Unterminated regex literal at line ${startLine}.` };
          }
          i += 2;
          continue;
        }
        if (c === "\n") {
          // Ambiguous `/` (e.g. division across newline in JSX/complex expression) — fall back conservatively
          return { language: "ts_js", spans, inconclusive: `Ambiguous '/' token at line ${startLine}.` };
        }
        if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          i++;
          while (i < n && /[a-z]/i.test(source[i])) i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { language: "ts_js", spans, inconclusive: `Unterminated regex literal at line ${startLine}.` };
      }
      canStartRegex = false;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const { word, end } = readIdent(i);
      i = end;
      canStartRegex = regexPrecedingKeywords.has(word);
      continue;
    }

    // Numeric literals
    if (/[0-9]/.test(ch)) {
      while (i < n && /[0-9a-fA-FxXoObB_.eE]/.test(source[i])) i++;
      canStartRegex = false;
      continue;
    }

    // Punctuation updates regex-start context
    if ("([{,:;=?&|!~+-*%^<>".includes(ch)) {
      canStartRegex = true;
    } else if (")]}".includes(ch)) {
      canStartRegex = false;
    }
    i++;
  }

  return { language: "ts_js", spans };
}

/**
 * Single-pass Python lexer that tracks string prefixes (`r`, `f`, `b`, `u`, `rf`, etc.),
 * single/double/triple-quoted strings (including docstrings), and `#` comments.
 */
function lexPythonComments(source: string): CommentLexResult {
  const spans: CommentSpan[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;

  while (i < n) {
    const ch = source[i];
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }

    // `# ...` comment
    if (ch === "#") {
      const startLine = line;
      const start = i;
      while (i < n && source[i] !== "\n") i++;
      const raw = source.slice(start, i);
      spans.push({
        startLine,
        endLine: startLine,
        kind: "line",
        raw,
        body: raw.slice(1).trim(),
        isExportedDocBlock: false,
      });
      continue;
    }

    // Optional string prefix before quote (`r`, `u`, `b`, `f`, `rb`, `rf`, `fr`, `br`)
    let quoteStart = i;
    let isRaw = false;
    if (/[rRuUbBfF]/.test(ch)) {
      let j = i;
      while (j < n && j - i < 2 && /[rRuUbBfF]/.test(source[j])) j++;
      if (j < n && (source[j] === "'" || source[j] === '"')) {
        const prefix = source.slice(i, j).toLowerCase();
        isRaw = prefix.includes("r");
        quoteStart = j;
      }
    }

    if (source[quoteStart] === "'" || source[quoteStart] === '"') {
      const q = source[quoteStart];
      const isTriple = quoteStart + 2 < n && source[quoteStart + 1] === q && source[quoteStart + 2] === q;
      const startLine = line;
      i = quoteStart + (isTriple ? 3 : 1);
      let closed = false;
      while (i < n) {
        const c = source[i];
        if (c === "\\" && (!isRaw || (i + 1 < n && (source[i + 1] === q || source[i + 1] === "\\")))) {
          if (i + 1 < n && source[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (c === "\n") {
          if (!isTriple) {
            return { language: "python", spans, inconclusive: `Unterminated Python string at line ${startLine}.` };
          }
          line++;
          i++;
          continue;
        }
        if (isTriple) {
          if (c === q && i + 2 < n && source[i + 1] === q && source[i + 2] === q) {
            i += 3;
            closed = true;
            break;
          }
        } else if (c === q) {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { language: "python", spans, inconclusive: `Unterminated Python string starting at line ${startLine}.` };
      }
      continue;
    }

    i++;
  }

  return { language: "python", spans };
}

/**
 * Single-pass SQL lexer that tracks single-quoted strings (`''` escape), double-quoted identifiers,
 * PostgreSQL `$tag$...$tag$` dollar-quoted strings, `--` line comments, and nested `/* ... *\/` block comments.
 */
function lexSqlComments(source: string): CommentLexResult {
  const spans: CommentSpan[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    if (ch === "\n") {
      line++;
      i++;
      continue;
    }

    // `--` line comment
    if (ch === "-" && next === "-") {
      const startLine = line;
      const start = i;
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      const raw = source.slice(start, i);
      spans.push({
        startLine,
        endLine: startLine,
        kind: "line",
        raw,
        body: raw.slice(2).trim(),
        isExportedDocBlock: false,
      });
      continue;
    }

    // Nested `/* ... */` block comment
    if (ch === "/" && next === "*") {
      const startLine = line;
      const start = i;
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (source[i] === "\n") {
          line++;
          i++;
        } else if (source[i] === "/" && i + 1 < n && source[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth !== 0) {
        return { language: "sql", spans, inconclusive: `Unterminated SQL block comment starting at line ${startLine}.` };
      }
      const raw = source.slice(start, i);
      spans.push({
        startLine,
        endLine: line,
        kind: "block",
        raw,
        body: raw.slice(2, -2).replace(/\s+/g, " ").trim(),
        isExportedDocBlock: false,
      });
      continue;
    }

    // Single-quoted SQL string (with doubled `''` escape)
    if (ch === "'") {
      const startLine = line;
      i++;
      let closed = false;
      while (i < n) {
        if (source[i] === "\n") line++;
        if (source[i] === "'") {
          if (i + 1 < n && source[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { language: "sql", spans, inconclusive: `Unterminated SQL string starting at line ${startLine}.` };
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      const startLine = line;
      i++;
      let closed = false;
      while (i < n) {
        if (source[i] === "\n") line++;
        if (source[i] === '"') {
          if (i + 1 < n && source[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { language: "sql", spans, inconclusive: `Unterminated SQL identifier starting at line ${startLine}.` };
      }
      continue;
    }

    // PostgreSQL dollar-quoted string `$tag$...$tag$`
    if (ch === "$") {
      const tagMatch = source.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const delim = tagMatch[0];
        const startLine = line;
        i += delim.length;
        const closeIdx = source.indexOf(delim, i);
        if (closeIdx === -1) {
          return { language: "sql", spans, inconclusive: `Unterminated SQL dollar-quoted string starting at line ${startLine}.` };
        }
        const inner = source.slice(i, closeIdx);
        for (const c of inner) {
          if (c === "\n") line++;
        }
        i = closeIdx + delim.length;
        continue;
      }
    }

    i++;
  }

  return { language: "sql", spans };
}

export function lexSourceComments(relPath: string, source: string): CommentLexResult | null {
  const lang = detectCommentLanguage(relPath);
  if (!lang) return null;
  if (lang === "ts_js") return lexTsJsComments(source);
  if (lang === "python") return lexPythonComments(source);
  return lexSqlComments(source);
}

/**
 * Validates that a comment contains at least one syntactically valid `https://` URL
 * pointing to a non-placeholder host (curbs trivial `// https://example.com` gaming).
 */
export function hasValidNonPlaceholderHttpsUrl(text: string): boolean {
  const matches = text.match(/https:\/\/[^\s)\]}"'<>]+/gi);
  if (!matches) return false;
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, "");
    try {
      const u = new URL(cleaned);
      if (u.protocol !== "https:") continue;
      const host = u.hostname.toLowerCase();
      if (!host || !host.includes(".") || PLACEHOLDER_URL_HOSTS.has(host) || host.endsWith(".invalid") || host.endsWith(".example")) {
        continue;
      }
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

function isCommentExempt(
  span: CommentSpan,
  language: CommentLanguage,
  mode: "url_only" | "forbid",
  allowSet: Set<CommentAllowCategory>,
  validSpecReqIds?: Set<string>,
): boolean {
  // 1. Shebang on line 1 (or Python PEP 263 encoding declaration on line 1-2)
  if (allowSet.has("shebang")) {
    if (span.startLine === 1 && (span.raw.startsWith("#!") || span.body.startsWith("!"))) return true;
    if (language === "python" && span.startLine <= 2 && /-\*-\s*coding[:=]/i.test(span.raw)) return true;
  }

  // 2. License / copyright header within first 5 lines
  if (allowSet.has("license") && span.startLine <= 5 && LICENSE_HEADER_RE.test(span.raw)) {
    return true;
  }

  // 3. Safe compiler/linter pragmas (bare @ts-ignore / eslint-disable are separately blocked by SLOP_PATTERNS)
  if (allowSet.has("pragma") && SAFE_PRAGMA_RE.test(span.raw)) {
    return true;
  }

  // 4. Exported JSDoc/TSDoc block on public API symbols
  if (allowSet.has("doc_block") && span.isExportedDocBlock) {
    return true;
  }

  // 5. Verified spec requirement / improvement link (`REQ-###` or `IMP-###`)
  if (allowSet.has("req_link")) {
    const refs = span.raw.match(/\b(?:REQ|IMP)-\d+\b/g) ?? [];
    if (refs.length > 0) {
      if (!validSpecReqIds || validSpecReqIds.size === 0) return true;
      if (refs.some((id) => validSpecReqIds.has(id) || id.startsWith("IMP-"))) return true;
    }
  }

  // 6. External `https://` URL (enabled in `url_only` mode when `url` is allowed)
  if (mode === "url_only" && allowSet.has("url") && hasValidNonPlaceholderHttpsUrl(span.raw)) {
    return true;
  }

  return false;
}

/**
 * Extracts 1-based added/modified line numbers for `relPath` from `git diff -U0`.
 * Returns:
 * - `{ kind: "all" }` if the file is untracked / newly added in git
 * - `{ kind: "lines", lines: Set<number> }` for modified tracked files
 * - `{ kind: "unavailable", reason: string }` if not in a git repo or git diff fails
 */
export function extractGitAddedLines(
  rootDir: string,
  relPath: string,
  baseRef?: string,
): { kind: "all" } | { kind: "lines"; lines: Set<number> } | { kind: "unavailable"; reason: string } {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const isGit = Bun.spawnSync(["git", "rev-parse", "--is-inside-work-tree"], {
    cwd: rootDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (isGit.exitCode !== 0) {
    return { kind: "unavailable", reason: "Not a git repository; diff-scoped comment check cannot compute added lines." };
  }

  // Check if file is untracked (new file -> scan all lines)
  const untracked = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "--", norm], {
    cwd: rootDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (untracked.exitCode === 0 && new TextDecoder().decode(untracked.stdout).trim().length > 0) {
    return { kind: "all" };
  }

  // Check if file is newly added vs baseRef / HEAD
  const ref = baseRef && baseRef.trim() ? baseRef.trim() : "HEAD";
  const hasRef = Bun.spawnSync(["git", "rev-parse", "--verify", ref], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
  const diffArgs =
    hasRef.exitCode === 0
      ? ["diff", "-U0", "--no-color", ref, "--", norm]
      : ["diff", "-U0", "--no-color", "--cached", "--", norm];
  const proc = Bun.spawnSync(["git", ...diffArgs], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    return { kind: "unavailable", reason: `git diff failed for '${norm}'.` };
  }

  const diffText = new TextDecoder().decode(proc.stdout);
  if (/^--- \/dev\/null$/m.test(diffText)) {
    return { kind: "all" };
  }

  const added = new Set<number>();
  for (const line of diffText.split(/\r?\n/)) {
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let k = 0; k < count; k++) {
      added.add(start + k);
    }
  }
  return { kind: "lines", lines: added };
}

function matchesSimpleGlob(relPath: string, patterns: string[]): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  for (const raw of patterns) {
    const pat = raw.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!pat) continue;
    let re = "^";
    for (let i = 0; i < pat.length; i++) {
      const c = pat[i];
      if (c === "*") {
        if (pat[i + 1] === "*") {
          i++;
          if (pat[i + 1] === "/") {
            i++;
            re += "(?:.*/)?";
          } else {
            re += ".*";
          }
        } else {
          re += "[^/]*";
        }
      } else if (c === "?") {
        re += "[^/]";
      } else if ("\\^$+?.()|[]{}".includes(c)) {
        re += `\\${c}`;
      } else {
        re += c;
      }
    }
    re += "$";
    if (new RegExp(re).test(norm)) return true;
  }
  return false;
}

/**
 * Evaluates Lauren Tan's configurable comment discipline (`quality_checks.comments`) on a single file.
 * Defaults to `mode: "off"`, `scope: "diff"`, `severity: "warn"`.
 */
export function checkFileComments(
  relPath: string,
  source: string,
  cfg?: CommentPolicyConfig,
  opts?: {
    addedLines?: Set<number> | "all";
    validSpecReqIds?: Set<string>;
  },
): { findings: CommentPolicyFinding[]; inconclusive?: string } {
  const mode = cfg?.mode ?? "off";
  if (mode === "off") return { findings: [] };
  if (cfg?.exclude && cfg.exclude.length > 0 && matchesSimpleGlob(relPath, cfg.exclude)) {
    return { findings: [] };
  }

  const lexed = lexSourceComments(relPath, source);
  if (!lexed) return { findings: [] };

  const severity: "error" | "warn" = cfg?.severity ?? "warn";
  const allowSet = new Set<CommentAllowCategory>(cfg?.allow ?? DEFAULT_ALLOW);
  const findings: CommentPolicyFinding[] = [];

  for (const span of lexed.spans) {
    if (opts?.addedLines && opts.addedLines !== "all") {
      let intersects = false;
      for (let ln = span.startLine; ln <= span.endLine; ln++) {
        if (opts.addedLines.has(ln)) {
          intersects = true;
          break;
        }
      }
      if (!intersects) continue;
    }

    if (isCommentExempt(span, lexed.language, mode, allowSet, opts?.validSpecReqIds)) {
      continue;
    }

    const snippet = span.raw.replace(/\s+/g, " ").trim().slice(0, 72);
    const fixHint =
      mode === "url_only"
        ? "Delete narrating/workaround comment and make the code self-explanatory, move rationale to the commit/PR summary, or link a real https:// issue/doc URL."
        : "Remove comment (comment policy is 'forbid') and express intent through clear naming or tests.";

    findings.push({
      file: relPath,
      line: span.startLine,
      severity,
      rule: "comment-policy",
      snippet,
      message: `Comment "${snippet}" disallowed under quality_checks.comments.mode='${mode}'. ${fixHint}`,
    });
  }

  return { findings, inconclusive: lexed.inconclusive };
}

/**
 * Runs configured comment policy across a list of repository-relative files.
 * In default `scope: "diff"` mode, lexes the full post-image file and intersects with `git diff -U0` added lines.
 */
export function runCommentPolicyCheck(
  rootDir: string,
  relPaths: string[],
  cfg?: CommentPolicyConfig,
  opts?: {
    baseRef?: string;
    validSpecReqIds?: Set<string>;
  },
): CommentPolicyReport {
  const mode = cfg?.mode ?? "off";
  const report: CommentPolicyReport = { errors: [], warnings: [], checkedFiles: 0, inconclusiveFiles: [] };
  if (mode === "off") return report;

  const scope = cfg?.scope ?? "diff";
  const seen = new Set<string>();

  for (const rawRel of relPaths) {
    const rel = rawRel.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    if (!detectCommentLanguage(rel)) continue;
    if (cfg?.exclude && cfg.exclude.length > 0 && matchesSimpleGlob(rel, cfg.exclude)) continue;

    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;

    let addedLines: Set<number> | "all" = "all";
    if (scope === "diff") {
      const diffRes = extractGitAddedLines(rootDir, rel, opts?.baseRef);
      if (diffRes.kind === "unavailable") {
        report.inconclusiveFiles.push(rel);
        report.warnings.push({
          file: rel,
          line: 1,
          severity: "warn",
          rule: "comment-policy-inconclusive",
          snippet: rel,
          message: `${diffRes.reason} Set quality_checks.comments.scope='file' to enforce without Git.`,
        });
        continue;
      }
      addedLines = diffRes.kind === "all" ? "all" : diffRes.lines;
      if (addedLines !== "all" && addedLines.size === 0) continue;
    }

    report.checkedFiles++;
    const source = fs.readFileSync(full, "utf8");
    const res = checkFileComments(rel, source, cfg, {
      addedLines,
      validSpecReqIds: opts?.validSpecReqIds,
    });
    if (res.inconclusive) {
      report.inconclusiveFiles.push(rel);
      report.warnings.push({
        file: rel,
        line: 1,
        severity: "warn",
        rule: "comment-policy-inconclusive",
        snippet: rel,
        message: `Comment lexer was inconclusive on '${rel}': ${res.inconclusive}`,
      });
    }
    for (const f of res.findings) {
      if (f.severity === "error") report.errors.push(f);
      else report.warnings.push(f);
    }
  }

  return report;
}

/**
 * Generates a concise prompt instruction injected into implementer WorkerBriefs when comment policy is active.
 */
export function buildCommentPolicyPromptNote(cfg?: CommentPolicyConfig): string {
  if (!cfg || !cfg.mode || cfg.mode === "off") return "";
  if (cfg.mode === "url_only") {
    return " Comment policy (url_only): do NOT add inline/narrating code comments unless citing a real https:// issue/doc URL (exported JSDoc, shebangs, and SPDX license headers remain allowed).";
  }
  return " Comment policy (forbid): do NOT add code comments — express intent via clear naming and tests.";
}
