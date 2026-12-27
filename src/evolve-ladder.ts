import fs from "node:fs";
import path from "node:path";
import { checkProtectedInvariantTouch, pitchPathUnion } from "./evolve-critique.ts";
import { baseCompiledManifestPaths, checkCompiledArtifactsConformant, placeInRepo, readGit, TRUSTED_ROOT_GUARD_PATHS } from "./evolve-mirrors.ts";
import { resolveConfinedNoSymlink } from "./goal/spec.ts";

/**
 * The fix ladder of `sdd evolve`: a rule that code enforces beats a sentence that an agent may forget. A proposal says on
 * which level it is and why no harder one works, and what adds text to a skill takes at least as much out.
 *
 * It is checked twice: what the proposal promises (`evaluateFixLadderContract`), and what the implementer really did
 * (`checkFixLadderDiff`), against the proposal as it was before the implementer could touch it.
 */

export const FIX_LADDER_LEVELS = [
  { level: 1, id: "remove_or_constrain", label: "Remove or constrain", description: "Remove a step, simplify, or tighten a schema or a setting, so that the mistake cannot be expressed" },
  { level: 2, id: "hard_guard", label: "Hard guard", description: "A deterministic guard, invariant or gate in src/" },
  { level: 3, id: "automated_checker", label: "Automated checker", description: "A checker, a test or an offline eval in tests/, evals/ or scripts/" },
  { level: 4, id: "skill_line", label: "Skill line", description: "Text in skills/**/*.md or in a template that becomes a prompt (adapters/runtimes/, adapters/spec-engines/, improvements/worker.md)" },
  { level: 5, id: "constitution", label: "Constitution", description: "A rule in .sdd/constitution.md, the last resort" },
] as const;

export type FixLadderLevel = (typeof FIX_LADDER_LEVELS)[number]["level"];
export type FixLadderLevelId = (typeof FIX_LADDER_LEVELS)[number]["id"];

export interface SkillDeletionTarget {
  path: string;
  /** Text that is in the file now, word for word, and will not be there afterwards. */
  target: string;
}
export interface FixLadderContract {
  fixLevel: FixLadderLevel;
  /** By level number: `{ "1": "...", "2": "..." }`. */
  whyHigherLevelsCannotWork: Record<string, string>;
  skillDeletionTargets: SkillDeletionTarget[];
  /** Removal-only contract (`zero_additions: true`): no prompt addition is permitted regardless of level or deletion credit. */
  zeroAdditions?: boolean;
}

export const fixLadderLevel = (level: FixLadderLevel) => FIX_LADDER_LEVELS[level - 1];

/** Null for anything that is neither a number from 1 to 5 nor one of the ids. */
export const toFixLadderLevel = (raw: unknown): FixLadderLevel | null => FIX_LADDER_LEVELS.find((l) => l.level === raw || l.id === raw)?.level ?? null;

/** For the prompts of the agents. */
export const describeFixLadder = (): string => FIX_LADDER_LEVELS.map((l) => `  ${l.level}. ${l.id}: ${l.description}.`).join("\n");

// --- What a path is ---------------------------------------------------------------------------------------------------

export type EvolutionPathKind =
  | "constitution"
  | "skill_prompt"
  | "template_prompt"
  | "upstream_locked"
  | "product_skill_forbidden"
  | "compiled_mirror"
  | "other"
  /** Absolute, empty, or it leads out of the repository. */
  | "invalid";

const GENERATED_FOLDER = String.raw`\.(?:claude|agents|agent|kiro|codex)\/`;
const PRODUCT_GENERATED = new RegExp(
  String.raw`^data-products\/(?:.+\/)?(?:${GENERATED_FOLDER}|\.(?:cursor|windsurf|gemini|specify|claude-plugin|codex-plugin)\/|\.github\/copilot-instructions\.md$|\.mcp\.json$|openspec\/|specs\/|\.sdd\/(?:\.compile-manifest\.json$|references\/)|(?:claude|agents|gemini)\.md$)`,
);
const ROOT_INSTRUCTION_RE = /^(?:agents|claude|gemini)\.md$/;
const CONSTITUTION_RE = /^(?:.+\/)?constitution\.md$/;
const SKILL_PROMPT_RE = /^skills\/.+\.md$/;
const TEMPLATE_PROMPT_RE = /^(?:adapters\/(?:runtimes|spec-engines)\/[^/]+\.ya?ml|improvements\/worker\.md|(?:agents|claude|gemini)\.md)$/;

/** Forbidden/generated precedence first, then constitution/prompt. In lower case, because on macOS `Skills/` is `skills/`. */
const PATH_KINDS: ReadonlyArray<[RegExp, EvolutionPathKind]> = [
  [/^skills\/upstream(?:\/|$)/, "upstream_locked"],
  [new RegExp(`^${GENERATED_FOLDER}`), "compiled_mirror"],
  [PRODUCT_GENERATED, "compiled_mirror"],
  [/^data-products\/(?:.+\/)?(?:\.sdd\/)?skills(?:\/|$)/, "product_skill_forbidden"],
  [CONSTITUTION_RE, "constitution"],
  [SKILL_PROMPT_RE, "skill_prompt"],
  [TEMPLATE_PROMPT_RE, "template_prompt"],
];

function safeRelPath(raw: string): string | null {
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const slashes = raw.trim().replaceAll("\\", "/");
  if (/^(?:\/|~|[a-z]:)/i.test(slashes)) return null;
  const parts = slashes.split("/").filter((part) => part !== "" && part !== ".");
  return parts.length === 0 || parts.includes("..") ? null : parts.join("/");
}

export function classifyEvolutionPath(raw: string, baseManifestPaths?: ReadonlySet<string>): EvolutionPathKind {
  const rel = safeRelPath(raw)?.toLowerCase();
  if (rel === undefined) return "invalid";
  if (/^skills\/upstream(?:\/|$)/.test(rel)) return "upstream_locked";
  if (baseManifestPaths?.has(rel) || TRUSTED_ROOT_GUARD_PATHS.has(rel)) return "compiled_mirror";
  return PATH_KINDS.find(([pattern]) => pattern.test(rel))?.[1] ?? "other";
}

/** True when a path is ALSO a canonical prompt/skill file (even if it overlaps `constitution`, e.g. `skills/core/constitution.md`). */
function isPromptPath(raw: string, kind: EvolutionPathKind): boolean {
  if (kind === "skill_prompt" || kind === "template_prompt") return true;
  if (kind !== "constitution") return false;
  const rel = safeRelPath(raw)?.toLowerCase();
  return rel !== undefined && (SKILL_PROMPT_RE.test(rel) || TEMPLATE_PROMPT_RE.test(rel) || ROOT_INSTRUCTION_RE.test(rel));
}

/** A pitch may also name a line (`x.md:12`), a folder or a pattern (`skills/core/**`). Control characters are always invalid. */
function classifyPitchPath(raw: string): EvolutionPathKind {
  if (/[\x00-\x1f\x7f]/.test(raw)) return "invalid";
  const cleaned = raw.replaceAll("`", "").trim().replace(/\s.*$/s, "").replace(/(?:#L?|:)\d[\d:,-]*$/, "");
  const kind = classifyEvolutionPath(cleaned);
  const last = path.posix.basename(cleaned);
  if (kind !== "other" || (last.includes(".") && !last.includes("*"))) return kind;
  return ["x.md", "x.yaml"].map((name) => classifyEvolutionPath(`${cleaned}/${name}`)).find((inside) => inside !== "other") ?? kind;
}

const REFUSED_TARGET: Partial<Record<EvolutionPathKind, string>> = {
  invalid: "is not a path inside the repository",
  upstream_locked: "is pinned upstream text; it changes with 'sdd upstream sync' only",
  product_skill_forbidden: "is a skill of a data product, not of the framework",
  compiled_mirror: "is generated; change its source in skills/ or adapters/",
};

// --- What an agent reads of a file ------------------------------------------------------------------------------------

const RULE_LINE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const wordsIn = (text: string): number => text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
const visibleLength = (text: string): number => text.replace(/[\s​-‍⁠﻿]/g, "").length;

/**
 * Line by line what counts as text of a prompt: without the header, comments and lines that only separate. Taking those out
 * earns nothing. A header or a comment that does not end goes on to the end of the file.
 */
export function promptBodyLines(content: string, isYaml = false): string[] {
  const text = content.replaceAll("\r\n", "\n");
  const blank = (part: string) => part.replace(/[^\n]/g, "\0");
  const visible = isYaml
    ? text.replace(/^[ \t]*#.*$/gm, blank)
    : text.replace(/^---[ \t]*\n(?:[\s\S]*?\n)??---[ \t]*(?=\n|$)|^---[ \t]*\n[\s\S]*$/, blank).replace(/<!--[\s\S]*?(?:-->|$)/g, blank);
  return visible.split("\n").map((line) => {
    const bare = line.replaceAll("\0", "");
    return visibleLength(bare) === 0 || RULE_LINE.test(bare) ? "" : line;
  });
}

const INVISIBLE_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
/** Normalized visible text: removes HTML comments and invisible zero-width/format characters so trivial obfuscation cannot spoof deletion. */
const visibleFlat = (text: string) =>
  text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(INVISIBLE_CHARS_RE, "")
    .replaceAll("\0", "")
    .replace(/\s+/g, " ")
    .trim();
const count = (text: string, part: string): number => (part === "" ? 0 : text.split(part).length - 1);
const inBody = (content: string, target: string): number => count(flat(promptBodyLines(content).join("\n")), flat(target));
const inVisibleBody = (content: string, target: string): number => count(visibleFlat(promptBodyLines(content).join("\n")), visibleFlat(target));

// --- What a proposal promises -----------------------------------------------------------------------------------------

/** From an agent or a file, so nothing is known about the types. */
export interface FixLadderPitch {
  change_kind?: unknown;
  target_paths?: unknown;
  files_to_touch?: unknown;
  fix_level?: unknown;
  why_higher_levels_cannot_work?: unknown;
  skill_deletion_targets?: unknown;
  /** With `change_kind: deprecate`: nothing is added to any prompt, so nothing has to be named that goes out in return. */
  zero_additions?: unknown;
}
export interface FixLadderCheck {
  ok: boolean;
  reasons: string[];
  /** The hardest level that the paths allow. */
  inferredMinLevel: FixLadderLevel;
  /** Only when `ok`. */
  contract?: FixLadderContract;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

const BOILERPLATE = /\b(?:n\s*\/?\s*a|none|nothing|todo|tbd|tba|fixme|not applicable|not possible|not needed|see above|same as above|same|placeholder|lorem ipsum)\b/gi;

function isSubstantive(text: string): boolean {
  if (visibleLength(text) < 15) return false;
  const rest = text.replace(BOILERPLATE, "").toLowerCase().match(/[\p{L}\p{N}]/gu) ?? [];
  return rest.length >= 8 && new Set(rest).size >= 5;
}

function readTargets(raw: unknown, reasons: string[], frameworkRoot?: string): SkillDeletionTarget[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    reasons.push("Fix ladder: skill_deletion_targets has to be a list of { path, target }");
    return [];
  }
  return raw.flatMap((entry: unknown): SkillDeletionTarget[] => {
    if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.target !== "string") {
      reasons.push("Fix ladder: every entry of skill_deletion_targets needs a path and a target, both as text");
      return [];
    }
    const { target } = entry;
    const rel = safeRelPath(entry.path);
    if (rel === null || classifyEvolutionPath(rel) !== "skill_prompt" || path.posix.basename(rel).toLowerCase() === "readme.md") {
      reasons.push(`Fix ladder: skill_deletion_targets names '${entry.path}', which is not a skill of the framework (skills/**/*.md without skills/upstream/)`);
      return [];
    }
    const body = promptBodyLines(target).join("").replaceAll("\0", "");
    if (visibleLength(body) < 8 || wordsIn(body) === 0) {
      reasons.push(`Fix ladder: the text to delete from '${rel}' is empty, a comment, a header or a separator, or shorter than 8 characters`);
      return [];
    }
    if (frameworkRoot !== undefined) {
      const problem = whyNotInFile(frameworkRoot, rel, target);
      if (problem) {
        reasons.push(`Fix ladder: ${problem}`);
        return [];
      }
    }
    return [{ path: rel, target }];
  });
}

const missingExcerpt = (rel: string) => `the text to delete is not in the body of '${rel}', word for word`;

function whyNotInFile(frameworkRoot: string, rel: string, target: string): string | null {
  let file: string;
  try {
    file = resolveConfinedNoSymlink(frameworkRoot, rel, "skill_deletion_targets");
  } catch (err) {
    return messageOf(err);
  }
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return `skill_deletion_targets names '${rel}', which does not exist`;
  const body = promptBodyLines(fs.readFileSync(file, "utf8")).join("\n");
  return body.includes(target.replaceAll("\r\n", "\n").trim()) ? null : missingExcerpt(rel);
}

/** `frameworkRoot`: also look whether the text to delete is really there. */
export function evaluateFixLadderContract(pitch: FixLadderPitch, opts: { frameworkRoot?: string } = {}): FixLadderCheck {
  const reasons: string[] = [];
  const paths = pitchPathUnion(pitch).map((file) => ({ file, kind: classifyPitchPath(file) }));
  for (const { file, kind } of paths) {
    const why = REFUSED_TARGET[kind];
    if (why) reasons.push(`Fix ladder: '${file}' ${why}`);
  }

  if (pitch.zero_additions !== undefined && typeof pitch.zero_additions !== "boolean") {
    reasons.push("Fix ladder: zero_additions has to be true or false");
  }
  // Persisted and enforced in the diff check too (`zeroAdditions`)
  const zeroAdditions = pitch.zero_additions === true;
  const onlyRemoves = pitch.change_kind === "deprecate" && zeroAdditions;
  const addsToPrompt = !onlyRemoves && paths.some(({ file, kind }) => isPromptPath(file, kind));
  const inferredMinLevel: FixLadderLevel = paths.some(({ kind }) => kind === "constitution") ? 5 : addsToPrompt ? 4 : 1;

  const fixLevel = toFixLadderLevel(pitch.fix_level);
  if (fixLevel === null) {
    reasons.push(`Fix ladder: fix_level is missing or unknown (1 to 5, or ${FIX_LADDER_LEVELS.map((l) => l.id).join(", ")})`);
  } else if (fixLevel < inferredMinLevel) {
    reasons.push(`Fix ladder: claims level ${fixLevel}, but its paths are level ${inferredMinLevel} (${fixLadderLevel(inferredMinLevel).id})`);
  }

  const why: Record<string, string> = {};
  const given = pitch.why_higher_levels_cannot_work;
  if (given !== undefined && given !== null && (!isRecord(given) || Object.values(given).some((text) => typeof text !== "string"))) {
    reasons.push("Fix ladder: why_higher_levels_cannot_work has to have one text for each level");
  }
  for (const { level, id } of FIX_LADDER_LEVELS.filter((l) => fixLevel !== null && l.level < fixLevel)) {
    const text = isRecord(given) ? (given[String(level)] ?? given[id]) : undefined;
    if (typeof text === "string" && isSubstantive(text)) why[String(level)] = text.trim();
    else reasons.push(`Fix ladder: why_higher_levels_cannot_work does not say why level ${level} (${id}) cannot work`);
  }

  const problemsBefore = reasons.length;
  const skillDeletionTargets = readTargets(pitch.skill_deletion_targets, reasons, opts.frameworkRoot);
  if ((addsToPrompt || (fixLevel === 4 && !onlyRemoves)) && skillDeletionTargets.length === 0 && reasons.length === problemsBefore) {
    reasons.push("Fix ladder: text for a skill or a prompt needs skill_deletion_targets, the text that goes out in return");
  }

  const ok = reasons.length === 0 && fixLevel !== null;
  return {
    ok,
    reasons,
    inferredMinLevel,
    ...(ok ? { contract: { fixLevel, whyHigherLevelsCannotWork: why, skillDeletionTargets, ...(zeroAdditions ? { zeroAdditions: true } : {}) } } : {}),
  };
}

// --- The contract in a proposal ---------------------------------------------------------------------------------------

export type SpecFixLadderResult =
  | { kind: "contract"; contract: FixLadderContract }
  /** Written before the ladder: may only do what levels 1 to 3 may. */
  | { kind: "legacy" }
  | { kind: "invalid"; reasons: string[] };

const LADDER_KEYS = ["fix_level", "why_higher_levels_cannot_work", "skill_deletion_targets", "zero_additions"];
const plainKey = (key: string) => key.toLowerCase().replace(/[^a-z]/g, "");
const HEADER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
export const LADDER_HEADING = "### Fix Ladder & Zero-Sum Skill Contract";

export function parseSpecFixLadderContract(rawContent: string): SpecFixLadderResult {
  const header = HEADER.exec(rawContent)?.[1];
  if (header === undefined) return { kind: "invalid", reasons: ["The proposal has no YAML header"] };
  // Enforce canonical unquoted top-level YAML keys before parsing so escaped/quoted duplicates (`"fix\u005flevel"`) or anchors cannot override a key
  const topKeys: string[] = [];
  const topKeySet = new Set<string>();
  const rawReasons: string[] = [];
  for (const line of header.split(/\r?\n/)) {
    if (!line.trim() || /^[ \t]/.test(line) || line.startsWith("#")) continue;
    const match = /^([a-z][a-z0-9_]*)[ \t]*:/.exec(line);
    if (!match) {
      rawReasons.push(`The header of the proposal has a non-canonical or quoted top-level key: ${JSON.stringify(line.slice(0, 60))}`);
      continue;
    }
    const key = match[1];
    if (topKeySet.has(key)) rawReasons.push(`The header of the proposal has '${key}' twice`);
    topKeySet.add(key);
    topKeys.push(key);
  }
  if (/^[ \t]*<<[ \t]*:/m.test(header) || /(?:^|[ \t])[&*][a-zA-Z0-9_-]+/m.test(header)) {
    rawReasons.push("The header of the proposal uses YAML anchors, aliases or merge keys");
  }
  let fields: unknown;
  try {
    fields = Bun.YAML.parse(header);
  } catch (err) {
    return { kind: "invalid", reasons: [`The YAML header of the proposal is broken: ${messageOf(err)}`] };
  }
  if (!isRecord(fields)) return { kind: "invalid", reasons: ["The YAML header of the proposal has no fields"] };

  // Any parsed key that did not appear as a canonical unquoted top-level line (e.g. flow mapping or escaped key) is rejected
  for (const parsedKey of Object.keys(fields)) {
    if (!topKeySet.has(parsedKey)) rawReasons.push(`The header of the proposal has an ambiguous key '${parsedKey}'`);
  }
  const reasons = [
    ...rawReasons,
    ...LADDER_KEYS.flatMap((key) => {
      const alike = [...new Set([...topKeys, ...Object.keys(fields)])].filter((k) => k !== key && plainKey(k) === plainKey(key));
      return alike.map((k) => `The header of the proposal has '${k}' instead of '${key}'`);
    }),
  ];
  if (reasons.length > 0) return { kind: "invalid", reasons };
  if (!LADDER_KEYS.some((key) => key in fields)) return { kind: "legacy" };
  const check = evaluateFixLadderContract(fields);
  return check.contract ? { kind: "contract", contract: check.contract } : { kind: "invalid", reasons: check.reasons };
}

/** The part of a proposal that was approved: its header and the section about the ladder. */
function approvedParts(content: string): string {
  const text = content.replaceAll("\r\n", "\n");
  const at = text.indexOf(LADDER_HEADING);
  const section = at < 0 ? "" : text.slice(at).split(/\n(?=#{1,3} )/)[0];
  return JSON.stringify([HEADER.exec(text)?.[1] ?? null, section.trim()]);
}

/** The body as it is now, under the header that was approved. */
export function withApprovedHeader(current: string, approved: string, status: string): string {
  const header = (HEADER.exec(approved)?.[0] ?? "").replace(/^status:.*$/m, () => `status: ${status}`);
  return `${header}${current.replace(HEADER, "")}`;
}

// --- What the implementer did -----------------------------------------------------------------------------------------

export interface FixLadderDiffOptions {
  /** The proposal as it was before the implementer started. */
  approvedSpec?: { filePath: string; content: string };
}
export interface FixLadderDiffResult {
  ok: boolean;
  violations: string[];
}

interface Change {
  /** Relative to the framework root. */
  file: string;
  kind: EvolutionPathKind;
  /** Empty when it did not exist. */
  oldMode: string;
  newMode: string;
}

/** Everything a commit would have, compared with `base`. */
function changesSince(root: string, base: string, baseManifestPaths: ReadonlySet<string>): Change[] {
  const { top, prefix } = placeInRepo(root);
  readGit(["add", "-A", "--intent-to-add"], top); // Otherwise new files are missing below
  const raw = readGit(["diff", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", "--ignore-submodules=none", base, "--"], top).toString();
  const fields = raw.split("\0");
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ [A-Z]\d*$/.exec(fields[i]);
    if (!meta) throw new Error(`git diff --raw said something unexpected: ${fields[i].slice(0, 80)}`);
    const full = fields[i + 1];
    if (full.includes("�")) throw new Error("a changed file has a name that is not UTF-8");
    const file = full.startsWith(prefix) ? full.slice(prefix.length) : `../${full}`;
    const mode = (value: string) => (value === "000000" ? "" : value);
    changes.push({ file, kind: full.startsWith(prefix) ? classifyEvolutionPath(file, baseManifestPaths) : "other", oldMode: mode(meta[1]), newMode: mode(meta[2]) });
  }
  return changes;
}

/** Prompts that Git was told not to look at. They would not be committed, and yet the generated files would have them. */
function hiddenPrompts(root: string): string[] {
  const names = (args: string[]) => readGit(["ls-files", "-z", ...args, "--", "skills", "adapters", "improvements/worker.md", "AGENTS.md", "CLAUDE.md", "GEMINI.md"], root).toString().split("\0").filter(Boolean);
  const flagged = names(["-v"]).filter((line) => /^[a-zS] /.test(line)).map((line) => line.slice(2));
  return [...flagged, ...names(["--others", "--ignored", "--exclude-standard"])].filter((file) => isPromptPath(file, classifyEvolutionPath(file)));
}

interface PromptChange {
  file: string;
  before: string;
  after: string;
  addedLines: number;
  addedWords: number;
  deletedLines: number;
  deletedWords: number;
}

/** Added: every line that is not empty. Deleted: only what an agent would have read. */
function measurePrompt(root: string, base: string, { file, oldMode, newMode }: Change): PromptChange {
  const before = oldMode ? readGit(["show", `${base}:./${file}`], root).toString() : "";
  const after = newMode ? fs.readFileSync(path.join(root, file), "utf8") : "";
  const bodyBefore = promptBodyLines(before, /\.ya?ml$/i.test(file));
  const sum = { file, before, after, addedLines: 0, addedWords: 0, deletedLines: 0, deletedWords: 0 };
  // `--text`: a .gitattributes in the same change could call the file binary
  const diff = readGit(["diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--text", base, "--", `:(literal)${file}`], root).toString().split("\n");
  for (let i = 0; i < diff.length; i++) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(diff[i]);
    if (!hunk) continue;
    let [deleted, added] = [Number(hunk[2] ?? 1), Number(hunk[3] ?? 1)];
    // By number of lines, because a line of the text may itself look like a hunk
    for (let oldLine = Number(hunk[1]); deleted + added > 0; ) {
      const line = diff[++i];
      if (line === undefined) throw new Error(`git diff of ${file} ended too early`);
      if (line.startsWith("\\")) continue;
      if (deleted > 0) {
        const text = (bodyBefore[oldLine++ - 1] ?? "").replaceAll("\0", "");
        if (text !== "") sum.deletedLines++;
        sum.deletedWords += wordsIn(text);
        deleted--;
      } else {
        const text = line.slice(1);
        if (text.trim() !== "") sum.addedLines++;
        sum.addedWords += wordsIn(text);
        added--;
      }
    }
  }
  return sum;
}

function checkBudget(prompts: PromptChange[], targets: SkillDeletionTarget[], baseText: (file: string) => string): string[] {
  const total = (key: "addedLines" | "addedWords" | "deletedLines" | "deletedWords") => prompts.reduce((sum, p) => sum + p[key], 0);
  const [addedLines, addedWords, deletedLines, deletedWords] = [total("addedLines"), total("addedWords"), total("deletedLines"), total("deletedWords")];
  if (addedLines === 0 && addedWords === 0) return [];
  const violations: string[] = [];
  if (targets.length === 0) violations.push("Text was added to a prompt, but the proposal names no skill_deletion_targets");
  if (addedLines > deletedLines) violations.push(`Zero-sum skill budget: ${addedLines} line(s) added to prompts, only ${deletedLines} taken out (headers, comments and separators do not count)`);
  if (addedWords > deletedWords) violations.push(`Zero-sum skill budget: ${addedWords} word(s) added to prompts, only ${deletedWords} taken out`);
  for (const { path: file, target } of targets) {
    const wanted = flat(target);
    const wantedVisible = visibleFlat(target);
    const shown = JSON.stringify(wanted.slice(0, 80));
    const change = prompts.find((p) => p.file === file);
    const before = change?.before ?? baseText(file);
    if (inBody(before, target) === 0 || inVisibleBody(before, target) === 0) {
      violations.push(`The text to delete was never in '${file}': ${shown}`);
      continue;
    }
    const gone =
      change !== undefined &&
      inBody(change.after, target) < inBody(before, target) &&
      count(flat(change.after), wanted) < count(flat(before), wanted) &&
      inVisibleBody(change.after, target) < inVisibleBody(before, target) &&
      count(visibleFlat(change.after), wantedVisible) < count(visibleFlat(before), wantedVisible);
    if (!gone) violations.push(`The text that the proposal promised to delete is still in '${file}': ${shown}`);
    else if (
      prompts.reduce((sum, p) => sum + count(flat(p.after), wanted) - count(flat(p.before), wanted), 0) >= 0 ||
      prompts.reduce((sum, p) => sum + count(visibleFlat(p.after), wantedVisible) - count(visibleFlat(p.before), wantedVisible), 0) >= 0
    ) {
      violations.push(`The text that the proposal promised to delete from '${file}' was only moved to another prompt: ${shown}`);
    }
  }
  return violations;
}

/** Null when it is the approved one. */
function proposalProblem(root: string, { filePath, content }: { filePath: string; content: string }): string | null {
  const file = resolveConfinedNoSymlink(root, filePath, "proposal");
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return `The approved proposal was removed: ${filePath}`;
  return approvedParts(fs.readFileSync(file, "utf8")) === approvedParts(content) ? null : `The header or the fix ladder contract of the approved proposal was changed: ${filePath}`;
}

const isBinary = (file: string): boolean => fs.readFileSync(file).includes(0);

/** Whether the generated files may differ after this change. */
const affectsGenerated = ({ file, kind }: Change): boolean =>
  kind === "compiled_mirror" || kind === "constitution" || /^(?:skills|adapters|src\/adapters)\/|^src\/compiler\.ts$|^scripts\/build-root-guard\.ts$/i.test(file);

const modifiesCompiler = ({ file }: Change): boolean => /^(?:src\/adapters\/|src\/compiler\.ts$|scripts\/build-root-guard\.ts$)/i.test(file);

/**
 * Compares the worktree with `baseSha`, the commit that the idea is built on. That must not be the last attempt, whose
 * changes would then go unseen. No option switches this off, `--allow-guardrail-edit` included.
 */
export function checkFixLadderDiff(worktreeRoot: string, baseSha: string, contractResult: SpecFixLadderResult, opts: FixLadderDiffOptions = {}): FixLadderDiffResult {
  if (contractResult.kind === "invalid") {
    return { ok: false, violations: contractResult.reasons.map((reason) => `Invalid fix ladder contract: ${reason}`) };
  }
  const violations: string[] = [];
  try {
    const root = fs.realpathSync(worktreeRoot);
    if (!baseSha || baseSha.startsWith("-")) throw new Error(`'${baseSha}' is not a commit`);
    const base = readGit(["rev-parse", "--verify", `${baseSha}^{commit}`], root).toString().trim();
    const baseManifestPaths = baseCompiledManifestPaths(root, base);
    const changes = changesSince(root, base, baseManifestPaths);
    if (opts.approvedSpec) {
      const problem = proposalProblem(root, opts.approvedSpec);
      if (problem) violations.push(problem);
    }
    violations.push(...hiddenPrompts(root).map((file) => `Git was told to ignore a prompt: ${file}`));

    const legacy = contractResult.kind === "legacy";
    const level = legacy ? 3 : contractResult.contract.fixLevel;
    const ceiling = legacy ? "The proposal has no fix ladder contract. Add fix_level (4 or 5), why_higher_levels_cannot_work and skill_deletion_targets to its header first" : `The proposal is level ${level} (${fixLadderLevel(level).id})`;
    const prompts: PromptChange[] = [];
    for (const change of changes) {
      const { file, kind, newMode } = change;
      if (kind === "upstream_locked" || kind === "product_skill_forbidden" || kind === "invalid") violations.push(`'${file}' ${REFUSED_TARGET[kind]}`);
      // Of a folder as well: skills/core/x could lead to text that is not in skills/
      if (newMode === "120000" || newMode === "160000") {
        violations.push(`A symlink or a nested repository cannot be checked: ${file}`);
        continue;
      }
      if (newMode && (kind !== "other" || checkProtectedInvariantTouch([file]).touchesProtected) && isBinary(path.join(root, file))) {
        violations.push(`Binary content where text belongs: ${file}`);
        continue;
      }
      if (kind === "constitution" && level < 5) violations.push(`${ceiling}, so it must not touch '${file}'`);
      if (isPromptPath(file, kind)) prompts.push(measurePrompt(root, base, change));
    }

    const grown = prompts.filter((p) => p.addedLines > 0 || p.addedWords > 0);
    if (!legacy && contractResult.contract.zeroAdditions) {
      violations.push(...grown.map((p) => `The proposal declared zero_additions: true, so it must not add text to '${p.file}' (${p.addedLines} line(s))`));
    } else if (level < 4) {
      violations.push(...grown.map((p) => `${ceiling}, so it must not add text to '${p.file}' (${p.addedLines} line(s))`));
    } else if (!legacy) {
      violations.push(...checkBudget(prompts, contractResult.contract.skillDeletionTargets, (file) => readBase(root, base, file) ?? ""));
    }

    if (changes.some(affectsGenerated)) {
      violations.push(
        ...checkCompiledArtifactsConformant(
          root,
          base,
          changes.filter((c) => c.kind === "compiled_mirror").map((c) => c.file),
          { compilerChanged: changes.some(modifiesCompiler) },
        ),
      );
    }
  } catch (err) {
    violations.push(`The fix ladder could not be checked: ${messageOf(err)}`);
  }
  return { ok: violations.length === 0, violations };
}

/** Null when the file is not in that commit. */
function readBase(root: string, commit: string, file: string): string | null {
  const there = readGit(["ls-tree", "-z", "--name-only", commit, "--", `./${file}`], root).length > 0;
  return there ? readGit(["show", `${commit}:./${file}`], root).toString() : null;
}

/** Before an implementer is paid: the text that shall go out has to be there. Empty when it is. */
export function missingDeletionTargets(root: string, baseSha: string, { skillDeletionTargets }: FixLadderContract): string[] {
  return skillDeletionTargets.filter(({ path: file, target }) => inBody(readBase(root, baseSha, file) ?? "", target) === 0).map(({ path: file }) => missingExcerpt(file));
}
