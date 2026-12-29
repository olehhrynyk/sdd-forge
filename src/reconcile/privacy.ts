/**
 * Which files of a reconciliation have values of the data in them, and what keeps agents away from them:
 *
 *   isPrivateReconcilePath      for programs that copy or commit files
 *   PRIVATE_RECONCILE_GLOBS     the same for Git
 *   PRIVATE_DATA_PRECHECK       the part of the guard hook that works without Bun
 *   PRIVATE_DATA_GUARD          the guard hook itself
 *
 * `report.md`, `report.json`, `runs.jsonl` and `lineage.json` have names and counts only. Agents read those.
 * This is a second wall behind the instructions of the skill. A program that builds a path while it runs gets past it.
 */

/** On a path with `/` in lower case. The folders can be anywhere, also in a product of a larger repository. */
const PRIVATE_PATH = String.raw`(?:^|\/)(?:\.reconcile\/(?:.*\/)?(?:[^\/]*details\.json[^\/]*|[^\/]*\.csv[^\/]*)|reports\/data-validation(?:\/.*)?)$`;
const PRIVATE_PATH_RE = new RegExp(PRIVATE_PATH);

/** On macOS and Windows, upper and lower case name the same file. */
export function isPrivateReconcilePath(relPath: string): boolean {
  const plain = relPath.normalize("NFC").replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/(?:\.\/)+/g, "/").replace(/\/$/, "").toLowerCase();
  return PRIVATE_PATH_RE.test(plain);
}

/** For `git reset` after `git add -A`, so that no `.gitignore` has to be right. */
export const PRIVATE_RECONCILE_GLOBS = ["**/.reconcile/**/*details.json*", "**/.reconcile/**/*.csv*", "**/reports/data-validation/**"].map((glob) => `:(top,glob,icase)${glob}`);

const BLOCKED = "has values of the data that were compared, and those are for people. Read .reconcile/report.md or report.json. When a person allows the values of one group, run: reconcile details --group <name> --allow-values";

/**
 * Shell functions. `mentions_private_data` looks at the text of the call, and at the files it names: a link with another name
 * leads there too. Without Bun nothing else would stop a read, so a mere mention is enough.
 */
export const PRIVATE_DATA_PRECHECK = String.raw`
is_private_data() {
  local text
  text="$(printf '%s' "$1" | tr -d "\"'\\\\" | tr '[:upper:]' '[:lower:]' | sed -e 's#//*#/#g' -e 's#/\(\./\)*#/#g')" || text="$1"
  [[ "$text" == *.reconcile/*details.json* || "$text" == *.reconcile/*.csv* || "$text" == *reports/data-validation* ]] || [[ "$text" == *.reconcile* && "$text" == *details.json* ]]
}
mentions_private_data() {
  if is_private_data "$PAYLOAD"; then return 0; fi
  local cwd word dir file target
  cwd="$(printf '%s' "$PAYLOAD" | sed -n 's/.*"cwd"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)" || cwd=""
  [ -n "$( { printf '%s\n' "$PAYLOAD" | tr '"\134\047' '\n'; printf '%s\n' "$PAYLOAD" | tr '"\134\047;|&<>()=,{}[] \t' '\n'; } | sort -u | while IFS= read -r word; do
    [ -n "$word" ] || continue
    for dir in "$SDD_SESSION_DIR" "$cwd"; do
      if [[ "$word" == /* ]]; then file="$word"; else file="$dir/$word"; fi
      [ -e "$file" ] || continue
      target="$(realpath "$file" 2>/dev/null || readlink -f "$file" 2>/dev/null || true)"
      if [ -n "$target" ] && is_private_data "$target"; then echo found; break 2; fi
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
const foldPath = (p) => p.normalize("NFC").replace(/\/+/g, "/").replace(/\/(?:\.\/)+/g, "/").replace(/(.)\/$/, "$1").toLowerCase();
const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
const realOf = (p) => {
  let known = p;
  while (!fs.existsSync(known) && path.dirname(known) !== known) known = path.dirname(known);
  try { return path.join(fs.realpathSync(known), path.relative(known, p)); } catch { return p; }
};
// With --out, the file with the values can be anywhere. It says so itself at its start
const saysItHasValues = (p) => {
  if (!statOf(p)?.isFile()) return false;
  let handle;
  try {
    handle = fs.openSync(p, "r");
    const start = Buffer.alloc(200);
    fs.readSync(handle, start);
    return start.toString().includes("\"about\": \"Values of the data, at most");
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
      } else if (privatePath.test(foldPath(full))) found.push(full);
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
  if (isGlob) return named(/pattern|glob/).some((glob) => /\.reconcile\/.*(?:details\.json|\.csv)|reports\/data-validation/.test(foldPath(path.join(top, glob))));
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
  if (/\.reconcile\/[^\s;|&<>()]*(?:details\.json|\.csv)|reports\/data-validation(?![\w-])/.test(text)) return true;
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
