/**
 * Which files of a reconciliation have values of the data in them, and what keeps agents away from them:
 *
 *   isPrivateReconcilePath      for programs that copy or commit files
 *   isPrivateReconcileFile      checks both path and private details/CSV markers (for custom --out dirs)
 *   findTrackedPrivateReconcilePaths  checks committed Git trees for tracked private data
 *   PRIVATE_RECONCILE_GLOBS     the same for Git
 *   PRIVATE_DATA_PRECHECK       the part of the guard hook that works without Bun
 *   PRIVATE_DATA_GUARD          the guard hook itself
 *
 * `report.md`, `report.json`, `runs.jsonl` and `lineage.json` have names and counts only, and so have the plan and the script for
 * reladiff. Agents read those. What reladiff finds has keys and values: `reladiff/private/*.diff.jsonl`.
 * This is a second wall behind the instructions of the skill. A program that builds a path while it runs gets past it.
 */
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "../run-command.ts";

/** What reladiff's own files are called. Its name has "diff" in it, and only these have no values. */
const RELADIFF_SAFE = String.raw`reladiff(?:\.plan\.json|\.complete\.json|_runner\.py)`;
/** Under any output root (`.reconcile/` or custom `--out`): `reladiff/private/**`, diff JSONL, temp files, and diff outputs. */
const PRIVATE_RELADIFF = String.raw`reladiff\/(?:.*\/)?(?:private(?:\/.*)?|\.[^\/]*\.tmp|[^\/]*\.jsonl[^\/]*|(?!${RELADIFF_SAFE}$)[^\/]*diff[^\/]*)`;
/** On a path with `/` in lower case. The folders can be anywhere, also in a product of a larger repository. */
const PRIVATE_PATH = String.raw`(?:^|\/)(?:\.reconcile\/(?:.*\/)?(?:[^\/]*details\.json[^\/]*|[^\/]*\.csv[^\/]*|\.[^\/]*\.tmp)|${PRIVATE_RELADIFF}|[^\/]*\.diff\.jsonl[^\/]*|reports\/data-validation(?:\/.*)?)$`;
const PRIVATE_PATH_RE = new RegExp(PRIVATE_PATH);
export const DETAILS_VALUES_MARKER = '"about": "Values of the data, at most';
const DETAILS_VALUES_RE = /"about"\s*:\s*"Values of the data, at most/;
const RECONCILE_CSV_HEADER_RE = /^\s*"?CHECK_ID"?\s*,\s*"?PART"?\s*,\s*"?RESULT"?(?:\r?\n|$)/i;
const RECONCILE_CSV_END_RE = /(?:^|\r?\n)\s*"?end"?\s*,\s*"?[^"\r\n]*"?\s*,/i;

/** The first line of what reladiff found: `["-", [...]]`, or an object that says its side. */
const DIFF_LINE = String.raw`^\s*(?:\["2?[-+]"\s*,|\{\s*"side"\s*:\s*"[-+]")`;
const DIFF_LINE_RE = new RegExp(DIFF_LINE);
const RUNNER_TRACEBACK_RE = /Traceback \(most recent call last\):[\s\S]*reladiff_runner\.py/;

/** On macOS and Windows, upper and lower case name the same file. */
export function isPrivateReconcilePath(relPath: string): boolean {
  const plain = relPath.normalize("NFC").replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/(?:\.\/)+/g, "/").replace(/\/$/, "").toLowerCase();
  return PRIVATE_PATH_RE.test(plain);
}

/** Whether raw file bytes contain private reconciliation output markers (e.g. from a custom `--out` folder). */
export function isPrivateReconcileBuffer(head: string, tail = head): boolean {
  if (DETAILS_VALUES_RE.test(head) || DIFF_LINE_RE.test(head) || RUNNER_TRACEBACK_RE.test(head)) return true;
  if (RECONCILE_CSV_HEADER_RE.test(head) && RECONCILE_CSV_END_RE.test(tail)) return true;
  return false;
}

/** Safely inspects a regular file on disk without following symlinks to detect private reconcile outputs in any folder. */
export function isPrivateReconcileContent(fullPath: string): boolean {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let handle: number | undefined;
  try {
    const lstat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) return false;
    handle = fs.openSync(fullPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = fs.fstatSync(handle);
    if (!stat.isFile()) return false;
    const headLen = Math.min(stat.size, 1024);
    const headBuf = Buffer.alloc(headLen);
    if (headLen > 0) fs.readSync(handle, headBuf, 0, headLen, 0);
    const head = headBuf.toString("utf8");
    if (DETAILS_VALUES_RE.test(head) || DIFF_LINE_RE.test(head) || RUNNER_TRACEBACK_RE.test(head)) return true;
    if (!RECONCILE_CSV_HEADER_RE.test(head)) return false;
    const tailLen = Math.min(stat.size, 1024);
    const tailBuf = Buffer.alloc(tailLen);
    if (tailLen > 0) fs.readSync(handle, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
    return RECONCILE_CSV_END_RE.test(tailBuf.toString("utf8"));
  } catch {
    return false;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/** Checks both path rules and private details/CSV content markers (covering custom `--out` directories). */
export function isPrivateReconcileFile(relPath: string, fullPath?: string): boolean {
  if (isPrivateReconcilePath(relPath)) return true;
  return fullPath !== undefined && isPrivateReconcileContent(fullPath);
}

/** Lists any tracked private reconciliation files in a Git commit or tree (`ref`, default `HEAD`). */
export function findTrackedPrivateReconcilePaths(rootDir: string, ref = "HEAD"): string[] {
  const listed = runCommand(["git", "ls-tree", "-r", "--name-only", "-z", ref], { cwd: rootDir });
  if (listed.exitCode !== 0) return [];
  const found: string[] = [];
  for (const rel of listed.stdout.toString("utf8").split("\0")) {
    if (!rel) continue;
    if (isPrivateReconcilePath(rel)) {
      found.push(rel);
      continue;
    }
    const lower = rel.toLowerCase();
    if (!/\.(?:json|jsonl|csv|txt)$/.test(lower)) continue;
    const blob = runCommand(["git", "cat-file", "-p", `${ref}:${rel}`], { cwd: rootDir });
    if (blob.exitCode !== 0) continue;
    const buf = blob.stdout;
    const head = buf.subarray(0, 1024).toString("utf8");
    const tail = buf.subarray(Math.max(0, buf.length - 1024)).toString("utf8");
    if (isPrivateReconcileBuffer(head, tail)) found.push(rel);
  }
  return found;
}

/** For `git reset` after `git add -A`, so that no `.gitignore` has to be right. */
export const PRIVATE_RECONCILE_GLOBS = [
  "**/.reconcile/**/*details.json*",
  "**/.reconcile/**/*.csv*",
  "**/.reconcile/**/.*.tmp",
  "**/reladiff/**/private/**",
  "**/reladiff/**/.*.tmp",
  "**/reladiff/**/*.jsonl*",
  // This one also takes the plan and the script, which nobody has to commit.
  "**/reladiff/**/*diff*",
  "**/*.diff.jsonl*",
  "**/reports/data-validation/**",
].map((glob) => `:(top,glob,icase)${glob}`);

const BLOCKED = "has values of the data that were compared, and those are for people. Read .reconcile/report.md or report.json. When a person allows the values of one group, run: reconcile details --group <name> --allow-values";

/**
 * Shell functions. `mentions_private_data` looks at the text of the call, and at the files it names: a link with another name
 * leads there too. Without Bun nothing else would stop a read, so wildcards and directory searches over `.reconcile` are
 * refused as well, while explicit reads of safe summary files (`report.md`, `report.json`, `runs.jsonl`, `lineage.json`, `*.sql`, `reconcile.draft.yaml`, and the plan and the script for reladiff) pass.
 */
export const PRIVATE_DATA_PRECHECK = String.raw`
is_private_data() {
  local text
  text="$(printf '%s' "$1" | tr -d "\"'\\\\" | tr '[:upper:]' '[:lower:]' | sed -e 's#//*#/#g' -e 's#/\(\./\)*#/#g')" || text="$1"
  [[ "$text" == *.reconcile/*details.json* || "$text" == *.reconcile/*.csv* || "$text" == *.diff.jsonl* || "$text" == *reladiff/private* || "$text" == *reladiff/*/private* || "$text" == *reports/data-validation* ]] || [[ "$text" == *.reconcile* && "$text" == *details.json* ]]
}
# One path in lower case. Protects reladiff private/diff/jsonl/tmp files under ANY output root, not only .reconcile/
is_private_reladiff() {
  local base="${"$"}{1##*/}"
  if [[ "$1" == *.reconcile/* && "$base" == .*.tmp ]]; then return 0; fi
  [[ "$1" == *reladiff/* || "$1" == reladiff/* ]] || return 1
  [[ "$1/" == *reladiff/private/* || "$1/" == *reladiff/*/private/* || "$base" == .*.tmp || "$base" == *.jsonl* ]] && return 0
  [[ "$base" == "reladiff.plan.json" || "$base" == "reladiff.complete.json" || "$base" == "reladiff_runner.py" ]] && return 1
  [[ "$base" == *diff* ]]
}
is_private_file_content() {
  local f="$1"
  [ -f "$f" ] || return 1
  local head
  head="$(head -c 1024 "$f" 2>/dev/null || true)"
  printf '%s' "$head" | grep -qE '"about"[[:space:]]*:[[:space:]]*"Values of the data, at most' && return 0
  printf '%s' "$head" | grep -q 'Traceback (most recent call last):' && printf '%s' "$head" | grep -q 'reladiff_runner.py' && return 0
  printf '%s\n' "$head" | head -n 1 | grep -qE '^[[:space:]]*(\["2?[-+]"[[:space:]]*,|\{[[:space:]]*"side"[[:space:]]*:[[:space:]]*"[-+]")' && return 0
  if printf '%s' "$head" | grep -qiE '^[[:space:]]*"?CHECK_ID"?[[:space:]]*,[[:space:]]*"?PART"?[[:space:]]*,[[:space:]]*"?RESULT"?'; then
    tail -c 1024 "$f" 2>/dev/null | grep -qiE '(^|[[:cntrl:]])[[:space:]]*"?end"?[[:space:]]*,' && return 0
  fi
  return 1
}
is_safe_reconcile_token() {
  local tok
  tok="$(printf '%s' "$1" | tr -d "\"'\\\\" | tr '[:upper:]' '[:lower:]' | sed -e 's#//*#/#g' -e 's#/\(\./\)*#/#g')" || tok="$1"
  [[ "$tok" == *'*'* || "$tok" == *'?'* || "$tok" == *'['* || "$tok" == *'{'* ]] && return 1
  [[ "$tok" == *.reconcile/report.md || "$tok" == *.reconcile/report.json || "$tok" == *.reconcile/runs.jsonl || "$tok" == *.reconcile/lineage.json || "$tok" == *.reconcile/reconcile.draft.yaml || "$tok" == *.reconcile/inventory.oracle.sql || "$tok" == *.reconcile/inventory.snowflake.sql || "$tok" == *.reconcile/inventory.postgres.sql || "$tok" == *.reconcile/inventory.mysql.sql || "$tok" == *.reconcile/inventory.duckdb.sql || "$tok" == *.reconcile/reladiff/reladiff.plan.json || "$tok" == *.reconcile/reladiff/reladiff_runner.py || "$tok" == *.reconcile/*.source.sql || "$tok" == *.reconcile/*.target.sql ]]
}
is_safe_reconcile_command() {
  local cmd
  cmd="$(printf '%s' "$1" | tr -d "\"'\\\\" | tr '[:upper:]' '[:lower:]')" || return 1
  [[ "$cmd" == *'*'* || "$cmd" == *'?'* || "$cmd" == *'['* || "$cmd" == *'{'* ]] && return 1
  [[ "$cmd" == *';'* || "$cmd" == *'|'* || "$cmd" == *'&'* || "$cmd" == *'$('* || "$cmd" == *"$(printf '\140')"* ]] && return 1
  if printf '%s' "$cmd" | grep -qE '^[[:space:]]*ls([[:space:]]|$)'; then return 0; fi
  if printf '%s' "$cmd" | grep -qE '^[[:space:]]*(bun[[:space:]]+[^[:space:]]*reconcile(\.js|\.ts)?|sdd[[:space:]]+reconcile)[[:space:]]'; then
    [[ "$cmd" != *details* ]] && return 0
  fi
  return 1
}
mentions_private_data() {
  if is_private_data "$PAYLOAD"; then return 0; fi
  local cwd word dir file target lowered_tool cmd_text
  cwd="$(printf '%s' "$PAYLOAD" | sed -n 's/.*"cwd"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)" || cwd=""
  lowered_tool="$(printf '%s' "$PAYLOAD" | sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | tr '[:upper:]' '[:lower:]')" || lowered_tool=""
  cmd_text="$(printf '%s' "$PAYLOAD" | sed -n 's/.*"command"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p; s/.*"CommandLine"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)" || cmd_text=""
  if [ -n "$cmd_text" ] && is_safe_reconcile_command "$cmd_text"; then return 1; fi
  [ -n "$( { printf '%s\n' "$PAYLOAD" | tr '"\134\047' '\n'; printf '%s\n' "$PAYLOAD" | tr '"\134\047;|&<>()=,{}[] \t' '\n'; } | sort -u | while IFS= read -r word; do
    [ -n "$word" ] || continue
    local low
    low="$(printf '%s' "$word" | tr -d "\"'\\\\" | tr '[:upper:]' '[:lower:]' | sed -e 's#//*#/#g' -e 's#/\(\./\)*#/#g')" || low="$word"
    if is_private_reladiff "$low"; then echo found; break; fi
    if [[ "$low" == *.reconcile* ]]; then
      if [[ "$low" == *.reconcile*'*'* || "$low" == *.reconcile*'?'* || "$low" == *.reconcile*'['* || "$low" == *.reconcile*'{'* ]]; then
        if [[ "$lowered_tool" != *write* && "$lowered_tool" != *edit* && "$lowered_tool" != "apply_patch" ]]; then echo found; break; fi
      fi
      if [[ "$word" != *[[:space:]]* ]] && ! is_safe_reconcile_token "$low"; then
        if [[ "$low" == *.reconcile || "$low" == *.reconcile/ || "$low" == *.reconcile/* ]]; then
          if [[ "$lowered_tool" != *write* && "$lowered_tool" != *edit* && "$lowered_tool" != "apply_patch" ]]; then echo found; break; fi
        fi
      fi
    fi
    for dir in "$SDD_SESSION_DIR" "$cwd"; do
      if [[ "$word" == /* ]]; then file="$word"; else file="$dir/$word"; fi
      [ -e "$file" ] || continue
      target="$(realpath "$file" 2>/dev/null || readlink -f "$file" 2>/dev/null || true)"
      if [ -n "$target" ] && is_private_data "$target"; then echo found; break 2; fi
      if [ -n "$target" ] && is_private_reladiff "$(printf '%s' "$target" | tr '[:upper:]' '[:lower:]')"; then echo found; break 2; fi
      if [ -n "$target" ] && is_private_file_content "$target"; then echo found; break 2; fi
      if [ -n "$target" ] && [ -d "$target" ]; then
        local tlow
        tlow="$(printf '%s' "$target" | tr '[:upper:]' '[:lower:]')"
        if [[ "$tlow" == */.reconcile || "$tlow" == */.reconcile/* || "$tlow" == */reladiff/private || "$tlow" == */reladiff/private/* || "$tlow" == */reports/data-validation || "$tlow" == */reports/data-validation/* ]]; then
          if [[ "$lowered_tool" != *write* && "$lowered_tool" != *edit* && "$lowered_tool" != "apply_patch" ]]; then echo found; break 2; fi
        fi
      fi
    done
  done || true)" ]
}
refuse_private_data() {
  echo "[sdd-guard] BLOCKED: This names a file that ${BLOCKED}" >&2
  exit 2
}
`;

/** JavaScript inside a single-quoted shell string, so without single quotes. It needs `payload`, `toolName`, `input`, `edits` and `sessionDir`. */
export const PRIVATE_DATA_GUARD = String.raw`
// Guard 5: values of reconciled data are for people. Whoever reads, searches or copies them is stopped, also through a link.
const privatePath = new RegExp(${JSON.stringify(PRIVATE_PATH)});
const diffLine = new RegExp(${JSON.stringify(DIFF_LINE)});
const foldPath = (p) => p.normalize("NFC").replace(/\/+/g, "/").replace(/\/(?:\.\/)+/g, "/").replace(/(.)\/$/, "$1").toLowerCase();
const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
const realOf = (p) => {
  let known = p;
  while (!fs.existsSync(known) && path.dirname(known) !== known) known = path.dirname(known);
  try { return path.join(fs.realpathSync(known), path.relative(known, p)); } catch { return p; }
};
// With --out, the file with the values or SQL export CSV can be anywhere. They say so themselves
const saysItHasValues = (p) => {
  const st = statOf(p);
  if (!st?.isFile()) return false;
  let handle;
  try {
    handle = fs.openSync(p, "r");
    const headLen = Math.min(st.size, 1024);
    const headBuf = Buffer.alloc(headLen);
    if (headLen > 0) fs.readSync(handle, headBuf, 0, headLen, 0);
    const head = headBuf.toString("utf8");
    if (/"about"\s*:\s*"Values of the data, at most/.test(head) || diffLine.test(head) || /Traceback \(most recent call last\):[\s\S]*reladiff_runner\.py/.test(head)) return true;
    if (!/^\s*"?CHECK_ID"?\s*,\s*"?PART"?\s*,\s*"?RESULT"?(?:\r?\n|$)/i.test(head)) return false;
    const tailLen = Math.min(st.size, 1024);
    const tailBuf = Buffer.alloc(tailLen);
    if (tailLen > 0) fs.readSync(handle, tailBuf, 0, tailLen, Math.max(0, st.size - tailLen));
    return /(?:^|\r?\n)\s*"?end"?\s*,\s*"?[^"\r\n]*"?\s*,/i.test(tailBuf.toString("utf8"));
  } catch {
    return false;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
};
const isPrivate = (p) => privatePath.test(foldPath(p)) || privatePath.test(foldPath(realOf(p))) || saysItHasValues(p);
/** Those that are there now. Not in every folder: a repository can be large. */
const privateFilesIn = (top) => {
  const found = [];
  const queue = [{ dir: realOf(top), depth: 0 }];
  for (let seen = 0; queue.length > 0 && seen < 2000; seen++) {
    const { dir, depth } = queue.shift();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 5 && entry.name !== ".git" && entry.name !== "node_modules") queue.push({ dir: full, depth: depth + 1 });
      } else if (privatePath.test(foldPath(full)) || (/\.(?:json|jsonl|csv|txt)$/i.test(entry.name) && saysItHasValues(full))) found.push(full);
    }
  }
  return found;
};
const isIgnoredByGit = (file) => Bun.spawnSync(["git", "-C", path.dirname(file), "check-ignore", "-q", file], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const hasGlob = (text) => /[*?\[{]/.test(text);
const globMatches = (glob, files) => {
  try {
    const matcher = new Bun.Glob(glob);
    return files.some((file) => matcher.match(file));
  } catch {
    return files.length > 0;
  }
};
const beforeGlob = (glob) => path.dirname(glob.slice(0, glob.search(/[*?\[{]/)) + "x");

const inPrivateFiles = (tool) => {
  const texts = (value) => (typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);
  const entries = Object.entries(input).map(([key, value]) => [key.toLowerCase().replaceAll("_", ""), texts(value)]);
  const named = (test) => entries.filter(([key]) => test.test(key)).flatMap(([, values]) => values);
  const isGlob = /glob|find_?by_?name/i.test(tool);
  const isSearch = !isGlob && /grep|search/i.test(tool);
  const folders = named(/^(?:path|searchpath|searchdirectory|directory|directorypath|dirpath)$/).map((p) => path.resolve(sessionDir, p));
  const top = folders[0] || sessionDir;
  for (const text of named(/path|file|dir|folder/)) if (isPrivate(path.resolve(sessionDir, text))) return true;
  // Only shows names, so it is enough that it does not look for these
  if (isGlob) return named(/pattern|glob/).some((glob) => /\.reconcile\/.*(?:details\.json|\.csv)|\.reconcile\/reladiff\/.*(?:private|\.jsonl)|\.diff\.jsonl|reports\/data-validation/.test(foldPath(path.join(top, glob))));
  if (!isSearch) return false;
  const files = privateFilesIn(top);
  if (files.length === 0) return false;
  const globs = named(/glob|include/).filter((glob) => !glob.startsWith("!"));
  // A glob also finds what Git ignores
  if (globs.some((glob) => globMatches(glob.includes("/") ? path.join(realOf(top), glob) : "**/" + glob, files))) return true;
  return /(?:^|\/)\.reconcile(?:\/|$)/.test(foldPath(realOf(top))) || files.some((file) => !isIgnoredByGit(file));
};

const inShellCommand = (command) => {
  const plain = command.replace(/\\\r?\n/g, "").replace(/["\x27\x60\\]/g, "");
  const text = foldPath(plain);
  if (/\.reconcile\/[^\s;|&<>()]*(?:details\.json|\.csv)|\.reconcile\/reladiff\/(?:[^\s;|&<>()]*\/)?private(?![\w-])|\.diff\.jsonl|reports\/data-validation(?![\w-])/.test(text)) return true;
  if (text.includes(".reconcile") && text.includes("details.json")) return true;
  // Names with spaces, which the words below cut in pieces
  const whole = [...command.matchAll(/"([^"]+)"|\x27([^\x27]+)\x27|((?:[^\s\\]|\\.)*\\ (?:[^\s\\]|\\.)*)/g)].map((m) => m[1] || m[2] || m[3].replace(/\\(.)/g, "$1"));
  let folder = sessionDir;
  if (whole.some((name) => isPrivate(path.resolve(folder, name)))) return true;
  for (const part of plain.split(/[;|&\n()]+/)) {
    const words = part.split(/[\s=<>,]+/).filter(Boolean);
    while (/^(?:sudo|env|command|time|xargs|nohup|exec)$/.test(words[0] || "")) words.shift();
    const program = path.basename(words[0] || "");
    const has = (flags) => words.some((word) => flags.test(word));
    if (program === "cd" || program === "pushd") {
      folder = path.resolve(folder, words[1] || ".");
      if (isPrivate(folder) || whole.some((name) => isPrivate(path.resolve(folder, name)))) return true;
      continue;
    }
    const targets = [];
    for (const word of words.slice(1)) {
      const full = path.resolve(folder, word.replace(/^@/, "").replace(/^~(?=\/|$)/, process.env.HOME || "~"));
      if (hasGlob(word)) {
        if (program !== "ls" && globMatches(full, privateFilesIn(beforeGlob(full)).flatMap((file) => [file, path.join(beforeGlob(full), path.relative(realOf(beforeGlob(full)), file))]))) return true;
      } else if (isPrivate(full)) return true;
      else if (fs.existsSync(full)) targets.push(full);
    }
    const skipsIgnored = /^(?:rg|ag)$/.test(program) && !has(/^-[a-z]*[ug]|^--(?:no-ignore|glob|iglob|unrestricted)/);
    const readsFolders =
      /^(?:rg|ag|ack|rgrep|rsync|tar|zip|mv|scp)$/.test(program) ||
      (/^(?:grep|egrep|fgrep|diff|cp)$/.test(program) && has(/^-[a-zA-Z]*[rRa]|^--(?:recursive|archive)/)) ||
      (program === "find" && /\s-(?:exec|ok)|\bxargs\b/.test(plain));
    if (!readsFolders) continue;
    const looksIn = targets.length > 0 ? targets.filter((t) => statOf(t)?.isDirectory()) : /^(?:rg|ag|ack|rgrep|grep|egrep|fgrep|find)$/.test(program) ? [folder] : [];
    for (const dir of looksIn) if (privateFilesIn(dir).some((file) => !skipsIgnored || !isIgnoredByGit(file))) return true;
  }
  return false;
};

const commands = toolName === "apply_patch" ? [] : ["command", "CommandLine", "cmd", "script"].flatMap((key) => (Array.isArray(input[key]) ? [input[key].join(" ")] : typeof input[key] === "string" ? [input[key]] : []));
const refuseValues = (what) => {
  console.error("[sdd-guard] BLOCKED: " + what);
  process.exit(2);
};
if (process.env.SDD_FACTORY_ROLE && commands.some((command) => /\bdetails\b/.test(command) && command.includes("--allow-values"))) refuseValues("Only a person can allow that values of the data are shown, and the Factory started you.");
if (edits.some((edit) => isPrivate(path.resolve(sessionDir, edit.file))) || inPrivateFiles(toolName)) refuseValues("This is a file that ${BLOCKED}");
if (commands.some(inShellCommand)) refuseValues("The command names or reads a file that ${BLOCKED}. To write about these files, use the edit tool instead of a command.");
`;
