import type { QualityCheckDomainConfig, RuleSeverity } from "./types.ts";

export interface TestIntegrityFinding {
  rule: "test-focused-only" | "test-constant-tautology" | "test-unwaived-skip";
  severity: "error" | "warning";
  file: string;
  line: number;
  message: string;
}

export interface TestIntegrityResult {
  ok: boolean;
  isTestFile: boolean;
  errors: TestIntegrityFinding[];
  warnings: TestIntegrityFinding[];
}

const TEST_FILE_RE =
  /(?:^|\/)(?:tests|__tests__)\/.*\.(?:[cm]?[jt]sx?|py)$|(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.py$)/i;

export function isRecognizedTestFile(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  return TEST_FILE_RE.test(norm);
}

/** After one of these words a `/` starts a regex and is no division. */
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await|yield|instanceof)\s*$/;

/**
 * Stateful lexer that replaces comments and string/regex literal interiors with spaces
 * while preserving exact newline positions (1-to-1 line numbering).
 * Handles JS/TS single/double/multiline template strings (with ${...} nesting), regex literals,
 * line/block comments, and Python single/double/triple-quoted strings & `#` comments.
 * `onComment` is told where each comment begins and ends, for a caller that wants to read the comments alone.
 */
export function stripStringsAndCommentsPreserveLines(content: string, isPython: boolean, onComment?: (start: number, end: number) => void): string {
  const out: string[] = [];
  const n = content.length;
  let i = 0;

  if (isPython) {
    while (i < n) {
      const ch = content[i];
      if (ch === "#") {
        const start = i;
        while (i < n && content[i] !== "\n") {
          out.push(" ");
          i++;
        }
        onComment?.(start, i);
        continue;
      }
      if (ch === '"' || ch === "'") {
        const triple = content.slice(i, i + 3) === ch + ch + ch;
        const delim = triple ? ch + ch + ch : ch;
        for (let k = 0; k < delim.length; k++) out.push(" ");
        i += delim.length;
        while (i < n) {
          if (content[i] === "\\") {
            out.push(" ");
            i++;
            if (i < n) {
              out.push(content[i] === "\n" ? "\n" : " ");
              i++;
            }
            continue;
          }
          if (triple && content.slice(i, i + 3) === delim) {
            out.push(" ", " ", " ");
            i += 3;
            break;
          }
          if (!triple && content[i] === ch) {
            out.push(" ");
            i++;
            break;
          }
          out.push(content[i] === "\n" ? "\n" : " ");
          i++;
        }
        continue;
      }
      out.push(ch);
      i++;
    }
    return out.join("");
  }

  // JS/TS stateful lexer (tracks template expression brace depth + regex-start context)
  const templateBraceDepths: number[] = [];
  let lastSig = "";

  const canStartRegex = (prev: string): boolean => {
    if (!prev) return true;
    return "([{:;,=!?&|+-*%^~<>".includes(prev) || REGEX_AFTER_WORD.test(content.slice(Math.max(0, i - 16), i));
  };

  while (i < n) {
    const ch = content[i];
    const next = i + 1 < n ? content[i + 1] : "";

    // Line comment
    if (ch === "/" && next === "/") {
      const start = i;
      out.push(" ", " ");
      i += 2;
      while (i < n && content[i] !== "\n") {
        out.push(" ");
        i++;
      }
      onComment?.(start, i);
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      const start = i;
      out.push(" ", " ");
      i += 2;
      while (i < n) {
        if (content[i] === "*" && i + 1 < n && content[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(content[i] === "\n" ? "\n" : " ");
        i++;
      }
      onComment?.(start, i);
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex(lastSig)) {
      out.push(" ");
      i++;
      let inClass = false;
      while (i < n && content[i] !== "\n") {
        const c = content[i];
        if (c === "\\") {
          out.push(" ");
          i++;
          if (i < n && content[i] !== "\n") {
            out.push(" ");
            i++;
          }
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          out.push(" ");
          i++;
          while (i < n && /[a-z]/i.test(content[i])) {
            out.push(" ");
            i++;
          }
          break;
        }
        out.push(" ");
        i++;
      }
      lastSig = ")";
      continue;
    }

    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(" ");
      i++;
      while (i < n) {
        const c = content[i];
        if (c === "\n") break; // Such a string ends with its line, so an apostrophe in a text takes only that one with it
        if (c === "\\") {
          out.push(" ");
          i++;
          if (i < n) {
            out.push(content[i] === "\n" ? "\n" : " ");
            i++;
          }
          continue;
        }
        if (c === quote) {
          out.push(" ");
          i++;
          break;
        }
        out.push(c === "\n" ? "\n" : " ");
        i++;
      }
      lastSig = ")";
      continue;
    }

    // Template literal start (`) or continuation after closing `}` of `${...}`
    if (ch === "`") {
      out.push(" ");
      i++;
      while (i < n) {
        const c = content[i];
        if (c === "\\") {
          out.push(" ");
          i++;
          if (i < n) {
            out.push(content[i] === "\n" ? "\n" : " ");
            i++;
          }
          continue;
        }
        if (c === "$" && i + 1 < n && content[i + 1] === "{") {
          out.push(" ", " ");
          i += 2;
          templateBraceDepths.push(1);
          lastSig = "{";
          break;
        }
        if (c === "`") {
          out.push(" ");
          i++;
          lastSig = ")";
          break;
        }
        out.push(c === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }

    // Track braces when inside a template `${...}` expression
    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      } else if (ch === "}") {
        templateBraceDepths[templateBraceDepths.length - 1]--;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          // Resume scanning template literal body
          out.push(" ");
          i++;
          while (i < n) {
            const c = content[i];
            if (c === "\\") {
              out.push(" ");
              i++;
              if (i < n) {
                out.push(content[i] === "\n" ? "\n" : " ");
                i++;
              }
              continue;
            }
            if (c === "$" && i + 1 < n && content[i + 1] === "{") {
              out.push(" ", " ");
              i += 2;
              templateBraceDepths.push(1);
              lastSig = "{";
              break;
            }
            if (c === "`") {
              out.push(" ");
              i++;
              lastSig = ")";
              break;
            }
            out.push(c === "\n" ? "\n" : " ");
            i++;
          }
          continue;
        }
      }
    }

    out.push(ch);
    if (!/\s/.test(ch)) lastSig = ch;
    i++;
  }

  return out.join("");
}

function resolveRuleSeverity(
  ruleId: TestIntegrityFinding["rule"],
  defaultSeverity: RuleSeverity,
  cfg?: QualityCheckDomainConfig,
): RuleSeverity {
  return cfg?.rules?.[ruleId] ?? defaultSeverity;
}

const FOCUSED_RE = /\b(?:(?:test|it|describe)\.only|fit|fdescribe)\s*\(/;
const JS_TAUTOLOGY_RE =
  /\bexpect\s*\(\s*(true|false|1|0)\s*\)\s*\.to(?:Be|Equal|StrictEqual)\s*\(\s*\1\s*\)/;
const PY_TAUTOLOGY_RE = /^\s*assert\s+(?:True\b|1\s*==\s*1\b|0\s*==\s*0\b)/;
const SKIP_JS_RE = /\b(?:(?:test|it|describe)\.skip|xit|xdescribe)\s*\(/;
const SKIP_PY_RE = /@pytest\.mark\.skip\b/;
const WAIVER_RE = /\breason\s*=|#\d+|\bREQ-\d+|\bWAIVE\b/i;

/**
 * Pure, zero-dependency high-confidence test-integrity checker (IMP-007).
 * Scans ONLY recognized test files for focused tests, constant tautologies, and unwaived skips.
 */
export function checkTestIntegrity(
  relPath: string,
  content: string,
  cfg?: QualityCheckDomainConfig,
): TestIntegrityResult {
  if (cfg?.enabled === false) {
    return { ok: true, isTestFile: isRecognizedTestFile(relPath), errors: [], warnings: [] };
  }
  const isTest = isRecognizedTestFile(relPath);
  if (!isTest) {
    return { ok: true, isTestFile: false, errors: [], warnings: [] };
  }

  const isPython = relPath.toLowerCase().endsWith(".py");
  const masked = stripStringsAndCommentsPreserveLines(content, isPython);
  const maskedLines = masked.split(/\r?\n/);
  const rawLines = content.split(/\r?\n/);

  const errors: TestIntegrityFinding[] = [];
  const warnings: TestIntegrityFinding[] = [];

  const pushFinding = (
    rule: TestIntegrityFinding["rule"],
    defaultSev: RuleSeverity,
    line: number,
    message: string,
  ) => {
    const sev = resolveRuleSeverity(rule, defaultSev, cfg);
    if (sev === "off") return;
    const item: TestIntegrityFinding = {
      rule,
      severity: sev === "error" ? "error" : "warning",
      file: relPath,
      line,
      message,
    };
    if (item.severity === "error") errors.push(item);
    else warnings.push(item);
  };

  for (let idx = 0; idx < maskedLines.length; idx++) {
    const codeLine = maskedLines[idx];
    const rawLine = rawLines[idx] ?? "";
    const prevRawLine = idx > 0 ? rawLines[idx - 1] ?? "" : "";
    const lineNum = idx + 1;

    if (!isPython && FOCUSED_RE.test(codeLine)) {
      pushFinding(
        "test-focused-only",
        "error",
        lineNum,
        "Focused test directive (.only / fit / fdescribe) skips the rest of the suite; remove before Stage 5.",
      );
    }

    if ((!isPython && JS_TAUTOLOGY_RE.test(codeLine)) || (isPython && PY_TAUTOLOGY_RE.test(codeLine))) {
      pushFinding(
        "test-constant-tautology",
        "error",
        lineNum,
        "Constant tautology assertion detected (e.g. expect(true).toBe(true) / assert True); assert real public seam behavior.",
      );
    }

    const hasSkip = isPython ? SKIP_PY_RE.test(codeLine) : SKIP_JS_RE.test(codeLine);
    if (hasSkip) {
      const waiverContext = `${prevRawLine}\n${rawLine}`;
      if (!WAIVER_RE.test(waiverContext)) {
        pushFinding(
          "test-unwaived-skip",
          "warn",
          lineNum,
          "Skipped test without an explicit waiver/reason (include reason=..., #ticket, REQ-XX, or WAIVE).",
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    isTestFile: true,
    errors,
    warnings,
  };
}
