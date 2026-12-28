import path from "node:path";
import { redactSecrets } from "./redact.ts";
import { scanContentForSecrets } from "./secret-scanner.ts";

/**
 * Notes about a team (`improvements/inbox/private/`) help `evolve` to find what to improve, but the models get only the
 * problem, without who has it, and nothing that becomes public may repeat them.
 *
 *   sanitizePrivateInboxNote   what an agent gets to see of a note
 *   detectPrivateNoteLeaks     whether a text names something of a note or quotes it
 *   scrubPrivateNoteLeaks      takes that out of a value, at any depth
 *
 * Texts are compared as words in lower case, so that `Acme-Corp`, `acme corp` and `AcmeCorp` are the same.
 */

/** This many words in a row are no coincidence, and neither are this many characters. */
const QUOTE_WORDS = 6;
const QUOTE_CHARS = 36;
/** Written together, a shorter name can be a part of another word. */
const MIN_JOINED_NAME = 8;
const REMOVED = "[private]";

const NAMING_KEYS = [
  "team", "company", "companies", "org", "organization", "organisation", "customer", "client", "contact", "author", "reporter", "email", "project", "product", "repo", "repository",
  "title", "url", "source_url", "canonical_url", "redact", "redact_terms",
];
/** Whoever writes these wants exactly them gone. */
const REDACT_KEYS = new Set(["redact", "redact_terms"]);
const DECLARATION_RE = /^[ \t>*+-]*(?:\*\*|__)?(team|compan(?:y|ies)|organi[sz]ation|org|customer|client|contact|author|reporter|redact(?:_terms)?)s?(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?[ \t]*(.*)$/gim;
const PRIVATE_SECTION_RE = /^(private|team|contact|internal|raw|customer)s?(?![\p{L}\p{N}])[\s:–—-]*/iu;
const NAMING_SECTIONS = new Set(["team", "contact", "customer"]);
const COMPANY_FORMS = /(?:[\s,]+(?:corp(?:oration)?|inc|incorporated|ltd|limited|llc|llp|gmbh|ag|se|sa|s\.a\.|plc|co|company|group|holding|b\.?v\.?|oy|ab|a\/s))\.?$/i;
/** Without these every idea would seem to talk about a team. */
const TOO_COMMON = new Set([
  "a", "an", "and", "context", "data", "detail", "details", "evolve", "factory", "feedback", "forge", "framework", "impact", "info", "information", "internal", "issue", "member",
  "members", "n a", "na", "no", "none", "note", "notes", "person", "platform", "private", "problem", "public", "sdd", "sdd forge", "size", "tbd", "team", "test", "tests", "the", "unknown", "yes",
]);
const PUBLIC_HOSTS = /(?:^|\.)(?:github|gitlab|bitbucket|google|gmail|googlemail|outlook|hotmail|live|yahoo|icloud|proton|protonmail|gmx|x|twitter|youtube|medium|stackoverflow|anthropic|openai)\.[a-z.]+$/i;

export interface PrivateNote {
  /** Normalized names: who it is about, its title and its file. */
  names: string[];
  quotes: Set<string>;
  windows: Set<string>;
}

export interface SanitizedNote {
  /** Null when the note must not be sent. */
  text: string | null;
  /** Why not. Says nothing about the content. */
  omitted?: string;
}

export type PrivateLeak = "folder" | "name" | "quote";

// --- Comparing texts --------------------------------------------------------------------------------------------------

/** Only letters and digits in lower case, one space between words. `at` says where each character was. */
interface Flat {
  text: string;
  at: number[];
}

/** Stands for something that is in the note and public. No text has it. */
const GAP = "\0";

function flatten(raw: string): Flat {
  let text = "";
  const at: number[] = [];
  const push = (char: string, index: number) => {
    if (char === " " && (text === "" || text.endsWith(" "))) return;
    text += char;
    for (let i = 0; i < char.length; i++) at.push(index);
  };
  let index = 0;
  for (const char of raw) {
    if (char === GAP) {
      push(" ", index);
      push(GAP, index);
      push(" ", index);
    } else if (!/\p{Cf}/u.test(char)) {
      const plain = char.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "");
      if (plain === "" && /\p{M}/u.test(char)) {
        // An accent of the letter before
      } else if (/^[\p{L}\p{N}]+$/u.test(plain)) push(plain, index);
      else push(" ", index);
    }
    index += char.length;
  }
  return text.endsWith(" ") ? { text: text.slice(0, -1), at: at.slice(0, -1) } : { text, at };
}

const wordsOf = (flat: string): Array<{ start: number; end: number }> => [...flat.matchAll(/[^ ]+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }));

function* spansOfWords(flat: string): Generator<[number, number]> {
  const words = wordsOf(flat);
  for (let i = 0; i + QUOTE_WORDS <= words.length; i++) yield [words[i].start, words[i + QUOTE_WORDS - 1].end];
}
function* spansOfChars(flat: string): Generator<[number, number]> {
  for (let i = 0; i + QUOTE_CHARS <= flat.length; i++) yield [i, i + QUOTE_CHARS];
}

// --- Names ------------------------------------------------------------------------------------------------------------

const leavesOf = (value: unknown): string[] =>
  value === null || value === undefined ? [] : typeof value === "object" ? Object.values(value).flatMap(leavesOf) : [String(value)];

/** `ACME Corp (Jane Doe <jane@acme.com>)` names a company, a person and an address. */
function namesIn(value: string): string[] {
  const parts = [value, ...value.split(/[,;<>|()[\]\n]+|\s\/\s|\s[–—-]\s/)].map((part) => part.replace(/[*_`"']/g, " ").trim());
  const hosts = [...value.matchAll(/(?:@|:\/\/(?:www\.)?)([\w.-]+\.[a-z]{2,})/gi)].map((m) => m[1]).filter((host) => !PUBLIC_HOSTS.test(host));
  return [...parts, ...parts.map((part) => part.replace(COMPANY_FORMS, "")), ...hosts, ...hosts.map((host) => host.replace(/\.[a-z]{2,}$/i, ""))];
}

const cleanNames = (names: string[], isAsked = false): string[] =>
  names.map((name) => flatten(name).text).filter((name) => name.length >= 2 && (isAsked || !TOO_COMMON.has(name)));

function asObject(yaml: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = Bun.YAML.parse(yaml);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function namesOfHeader(yaml: string): string[] {
  const parsed = asObject(yaml);
  const entries: Array<[string, string[]]> = parsed
    ? Object.entries(parsed).map(([key, value]) => [key.toLowerCase().replaceAll("-", "_"), leavesOf(value)])
    : [...yaml.matchAll(/^[ \t]*["']?([\w-]+)["']?[ \t]*:[ \t]*(.*)$/gm)].map((m) => [m[1].toLowerCase().replaceAll("-", "_"), [m[2]]]);
  return entries.filter(([key]) => NAMING_KEYS.includes(key) || NAMING_KEYS.includes(key.replace(/s$/, ""))).flatMap(([key, values]) => values.flatMap((v) => cleanNames(namesIn(v), REDACT_KEYS.has(key))));
}

// --- The parts of a note ----------------------------------------------------------------------------------------------

interface Section {
  level: number;
  heading: string;
  lines: string[];
  /** It, or one that it belongs to, is not for others. */
  isPrivate: boolean;
}

const plainHeading = (text: string): string => text.replace(/^[^\p{L}\p{N}]+/u, "").replace(/^\d+[.)]\s*/, "").replace(/[*_`]/g, "").trim();

/** Null when it cannot be told where a part ends, so that something private could pass for something else. */
function sectionsOf(body: string): Section[] | null {
  const sections: Section[] = [{ level: 0, heading: "", lines: [], isPrivate: false }];
  let fence = "";
  let privateLevel = 0;
  for (const line of body.split("\n")) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (mark && (fence ? mark[1].startsWith(fence) && !mark[2].trim() : true)) fence = fence ? "" : mark[1];
    const heading = fence ? null : /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*[ \t]*$/.exec(line);
    if (!heading) {
      sections.at(-1)!.lines.push(line);
      continue;
    }
    const [level, text] = [heading[1].length, plainHeading(heading[2] ?? "")];
    if (level <= privateLevel) privateLevel = 0;
    if (!privateLevel && PRIVATE_SECTION_RE.test(text)) privateLevel = level;
    sections.push({ level, heading: text, lines: [], isPrivate: privateLevel > 0 });
  }
  return fence ? null : sections;
}

interface ReadNote {
  names: string[];
  sections: Section[] | null;
  problem?: string;
}

function readNote(raw: string): ReadNote {
  const names: string[] = [];
  let text = raw.replace(/^\p{Cf}+/u, "").replace(/\r\n?|\p{Zl}|\p{Zp}/gu, "\n");
  if (/^\s*---[ \t]*\n/.test(text)) {
    const header = /^\s*---[ \t]*\n([\s\S]*?)(?:^|\n)---[ \t]*(?:\n|$)/.exec(text);
    if (!header) return { names: namesOfHeader(text), sections: null, problem: "its header has no end" };
    names.push(...namesOfHeader(header[1]));
    if (header[1].trim() && !asObject(header[1])) return { names, sections: null, problem: "its header could not be parsed" };
    text = text.slice(header[0].length);
  }
  // A file that was added with `--file` can bring its own header along; fail closed if it is malformed or unterminated
  const YAML_KEY_LINE = /^[ \t]*["']?[\w-]+["']?[ \t]*:/;
  const YAML_HEAD_LINE = /^[ \t]*(?:#.*|["']?[\w-]+["']?[ \t]*:)/;
  const bodyLines = text.split("\n");
  const strippedLines: string[] = [];
  let embedFence = "";
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (mark && (embedFence ? mark[1].startsWith(embedFence) && !mark[2].trim() : true)) {
      embedFence = embedFence ? "" : mark[1];
      strippedLines.push(line);
      continue;
    }
    if (!embedFence && /^[ \t]*---[ \t]*$/.test(line)) {
      const next = bodyLines[i + 1];
      if (next !== undefined && YAML_HEAD_LINE.test(next)) {
        let close = -1;
        for (let j = i + 1; j < bodyLines.length; j++) {
          if (/^[ \t]*---[ \t]*$/.test(bodyLines[j])) {
            close = j;
            break;
          }
        }
        if (close === -1) {
          const rest = bodyLines.slice(i + 1).join("\n");
          if (YAML_KEY_LINE.test(next) || bodyLines.slice(i + 1).some((l) => YAML_KEY_LINE.test(l))) {
            names.push(...namesOfHeader(rest));
            return { names, sections: null, problem: "an embedded header has no end" };
          }
        } else {
          const yaml = bodyLines.slice(i + 1, close).join("\n");
          const parsed = asObject(yaml);
          if (parsed) {
            names.push(...namesOfHeader(yaml));
            i = close;
            continue;
          }
          if (bodyLines.slice(i + 1, close).some((l) => YAML_KEY_LINE.test(l))) {
            names.push(...namesOfHeader(yaml));
            return { names, sections: null, problem: "an embedded header could not be parsed" };
          }
        }
      }
    }
    strippedLines.push(line);
  }
  text = strippedLines.join("\n");
  text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  text = text.replace(DECLARATION_RE, (_all, key: string, value: string) => {
    names.push(...cleanNames(namesIn(value), REDACT_KEYS.has(key.toLowerCase())));
    return "";
  });
  // Headings that are underlined instead
  text = text.replace(/^(?![ \t]*(?:[#>|`~*+-]|\d+[.)]))([^\n]*\S[^\n]*)\n {0,3}(={2,}|-{2,})[ \t]*$/gm, (_all, title: string, line: string) => `${line[0] === "=" ? "#" : "##"} ${title.trim()}`);

  const sections = sectionsOf(text);
  if (!sections) return { names, sections: null, problem: "a code block in it has no end" };
  for (const section of sections) {
    if (section.level === 1) names.push(...cleanNames([section.heading]));
    const kind = PRIVATE_SECTION_RE.exec(section.heading);
    if (!kind || !NAMING_SECTIONS.has(kind[1].toLowerCase())) continue;
    names.push(...cleanNames(namesIn(section.heading.slice(kind[0].length))));
    for (const line of section.lines) {
      const value = line.replace(/^[\s>*+-]+/, "").replace(/^[^:]{1,30}:\s+/, "").trim();
      if (/[\p{Lu}\p{N}@]/u.test(value) && value.split(/\s+/).length <= 6) names.push(...cleanNames(namesIn(value)));
    }
  }
  return { names, sections };
}

/** What a text must not repeat. `isPublicFile`: a path that this repository has is no secret, although the note names it. */
export function rememberPrivateNote(fileName: string, raw: string, isPublicFile: (file: string) => boolean = () => false): PrivateNote {
  const { names } = readNote(raw);
  const base = path.basename(fileName).replace(/\.[a-z0-9]+$/i, "");
  names.push(...cleanNames([base, base.replace(/^(?:\d{3}|[0-9a-f]{7})-/i, ""), /^[0-9a-f]{7}(?=-)/i.exec(base)?.[0] ?? ""]));
  const flat = flatten(raw.replaceAll(GAP, " ").replace(/[\w.@-]+(?:\/[\w.@-]+)+/g, (file) => (isPublicFile(file.replace(/\.$/, "")) ? GAP : file))).text;
  const pick = (spans: Iterable<[number, number]>) => new Set([...spans].map(([from, to]) => flat.slice(from, to)).filter((part) => !part.includes(GAP)));
  return { names: [...new Set(names)], quotes: pick(spansOfWords(flat)), windows: pick(spansOfChars(flat)) };
}

// --- Leaks ------------------------------------------------------------------------------------------------------------

interface FoundLeaks {
  kinds: Set<PrivateLeak>;
  /** In the text as it was given. */
  spans: Array<[number, number]>;
}

function findLeaks(text: string, notes: readonly PrivateNote[], kinds: readonly PrivateLeak[]): FoundLeaks {
  const found: FoundLeaks = { kinds: new Set(), spans: [] };
  if (notes.length === 0 || !text) return found;
  const { text: flat, at } = flatten(text);
  const add = (kind: PrivateLeak, from: number, to: number) => {
    const last = at[to - 1];
    found.kinds.add(kind);
    found.spans.push([at[from], last + String.fromCodePoint(text.codePointAt(last)!).length]);
  };
  if (kinds.includes("folder")) {
    for (const m of text.matchAll(/improvements[\\/]+inbox[\\/]+private[^\s"'`)\]}>,;]*/gi)) {
      found.kinds.add("folder");
      found.spans.push([m.index, m.index + m[0].length]);
    }
  }
  if (kinds.includes("name")) {
    const padded = ` ${flat} `;
    const kept = [...flat].flatMap((char, i) => (char === " " ? [] : [i]));
    const joined = flat.replaceAll(" ", "");
    for (const name of new Set(notes.flatMap((n) => n.names))) {
      for (let i = padded.indexOf(` ${name} `); i !== -1; i = padded.indexOf(` ${name} `, i + 1)) add("name", i, i + name.length);
      const together = name.replaceAll(" ", "");
      if (together.length < MIN_JOINED_NAME) continue;
      for (let i = joined.indexOf(together); i !== -1; i = joined.indexOf(together, i + 1)) add("name", kept[i], kept[i + together.length - 1] + 1);
    }
  }
  if (kinds.includes("quote")) {
    for (const [from, to] of spansOfWords(flat)) if (notes.some((n) => n.quotes.has(flat.slice(from, to)))) add("quote", from, to);
    for (const [from, to] of spansOfChars(flat)) if (notes.some((n) => n.windows.has(flat.slice(from, to)))) add("quote", from, to);
  }
  return found;
}

const ALL_LEAKS: readonly PrivateLeak[] = ["folder", "name", "quote"];

/** What of the notes a text repeats. Empty when nothing. Never contains anything of the notes itself. */
export const detectPrivateNoteLeaks = (text: string, notes: readonly PrivateNote[], kinds: readonly PrivateLeak[] = ALL_LEAKS): PrivateLeak[] => [...findLeaks(text, notes, kinds).kinds];

function scrubText(text: string, notes: readonly PrivateNote[], kinds: readonly PrivateLeak[], mark: string): string {
  const { spans } = findLeaks(text, notes, kinds);
  if (spans.length === 0) return text;
  let out = "";
  let end = 0;
  for (const [from, to] of spans.toSorted((a, b) => a[0] - b[0])) {
    if (from > end || out === "") out += text.slice(end, Math.max(from, end)) + mark;
    end = Math.max(end, to);
  }
  out += text.slice(end);
  return detectPrivateNoteLeaks(out, notes, kinds).length > 0 ? mark : out;
}

/** The fields of a run's log, which are no text of an agent. */
const LOG_KEYS = new Set([
  "acceptance_criteria", "advocateDriver", "advocateDrivers", "agents", "blendedScores", "cachedInputTokens", "cacheReadTokens", "cacheWriteTokens", "candidate_slug", "candidatesEvaluated", "change_kind", "costUsd",
  "critique", "design", "doc_updates", "driver", "effort", "evidence", "evidence_strength", "expected_reduction", "files_to_touch", "fix_level", "flow", "inputTokens", "layer", "limitUsd", "minScore", "model",
  "novelty_vs_codebase", "outputTokens", "passed", "path", "pillar_alignment", "pitch", "preserved_invariants", "problem", "proposed_by", "real_impact", "rejectReasons", "role", "rollback_path", "runId", "scope",
  "scored", "scores", "simplicity_fit", "skeptic", "skepticDriver", "skill_deletion_targets", "slug", "source", "sources", "supersedes", "target", "target_paths", "test_plan", "timestamp", "title", "totalScore",
  "totalTokens", "usage", "verification_profile", "veto", "veto_reason", "webSearchEnabled", "why_higher_levels_cannot_work", "winnersCount", "zero_additions",
]);

/** All texts and scalar numbers of a value, also the names of fields that an agent made up. */
export function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "number" || typeof value === "bigint") return [String(value)];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) => [...(Array.isArray(value) || LOG_KEYS.has(key) ? [] : [key]), ...textsOf(inner)]);
}

/** Leaks in any field, and a quote that is spread over several of them. */
export function detectPrivateNoteLeaksIn(value: unknown, notes: readonly PrivateNote[]): PrivateLeak[] {
  const texts = textsOf(value);
  return [...new Set([...texts.flatMap((text) => detectPrivateNoteLeaks(text, notes)), ...detectPrivateNoteLeaks(texts.join("\n"), notes, ["quote"])])];
}

const blank = (value: unknown, notes: readonly PrivateNote[]): unknown => {
  if (typeof value === "string") return REMOVED;
  if (typeof value === "number" || typeof value === "bigint") return detectPrivateNoteLeaks(String(value), notes, ALL_LEAKS).length > 0 ? REMOVED : value;
  if (Array.isArray(value)) return value.map((item) => blank(item, notes));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => LOG_KEYS.has(key)).map(([key, inner]) => [key, blank(inner, notes)]));
};

/** The same value without anything of the notes. */
export function scrubPrivateNoteLeaks<T>(value: T, notes: readonly PrivateNote[]): T {
  const scrub = (inner: unknown): unknown => {
    if (typeof inner === "string") return scrubText(inner, notes, ALL_LEAKS, REMOVED);
    if (typeof inner === "number" || typeof inner === "bigint") return detectPrivateNoteLeaks(String(inner), notes, ALL_LEAKS).length > 0 ? REMOVED : inner;
    if (!inner || typeof inner !== "object") return inner;
    const clean = Array.isArray(inner)
      ? inner.map(scrub)
      : Object.fromEntries(Object.entries(inner).map(([key, field]) => [LOG_KEYS.has(key) ? key : scrubText(key, notes, ALL_LEAKS, REMOVED), scrub(field)]));
    return detectPrivateNoteLeaks(textsOf(clean).join("\n"), notes, ["quote"]).length > 0 ? blank(clean, notes) : clean;
  };
  return notes.length === 0 ? value : (scrub(value) as T);
}

// --- What an agent gets to see ----------------------------------------------------------------------------------------

const URL_RE = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s<>"'`)\]]+|\bwww\.[^\s<>"'`)\]]+/gi;
/** Folders of a person can have spaces in their names, so everything up to the next sign goes. */
const HOME_PATH_RE = /(?:~|\/(?:Users|home|root|var|private|mnt|srv|opt|Volumes|data|tmp)|\b[a-z]:[\\/]|\\\\[\w.$-]+)[\\/][^\n"'`,;)\]>]*/gi;
const ABSOLUTE_PATH_RE = /(?<![\w.\]~/])\/(?:[\w.@~+%-]+\/)+[\w.@~+%-]*|\b[a-z]:\\[^\s"'`,;)\]>]*/gi;
const INTERNAL_HOST_RE = /\b(?:[\w-]+\.)+(?:internal|intranet|corp|local|lan|home|private)\b(?::\d+)?/gi;
const IP_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b(?::\d+)?/g;

/**
 * The problem of a note, in the words of the note but without who has it. The header, the private parts, names, addresses,
 * paths and credentials are gone. `others`: names from other notes, which can be about the same team.
 */
export function sanitizePrivateInboxNote(raw: string, others: readonly PrivateNote[] = []): SanitizedNote {
  const { names, sections, problem } = readNote(raw);
  if (!sections) return { text: null, omitted: problem };
  const open = sections.filter((section) => !section.isPrivate);
  /** With what is below it, up to the next heading of the same level. */
  const under = (heading: RegExp): Section[] => {
    let level = 0;
    return open.filter((section) => {
      if (section.level > 0 && section.level <= level) level = 0;
      if (level === 0 && section.level > 0 && heading.test(section.heading)) level = section.level;
      return level > 0;
    });
  };
  const chosen = [under(/^public problem\b/i), under(/^problem\b/i), open].find((list) => list.length > 0)!;
  const isRest = chosen === open;
  const text = chosen
    .flatMap((section, i) => [...(section.level > 1 && (isRest || i > 0) ? [`${"#".repeat(section.level)} ${section.heading}`] : []), ...section.lines])
    .join("\n");

  const hidden = redactSecrets(text)
    .replace(URL_RE, "[URL]")
    .replace(HOME_PATH_RE, "[PATH]")
    .replace(ABSOLUTE_PATH_RE, "[PATH]")
    .replace(INTERNAL_HOST_RE, "[HOST]")
    .replace(IP_RE, "[ADDRESS]");
  const own: PrivateNote = { names, quotes: new Set(), windows: new Set() };
  const clean = scrubText(hidden, [own, ...others], ["folder", "name"], "[REDACTED]").replace(/\n{3,}/g, "\n\n").trim();
  if (scanContentForSecrets("(private note)", clean).length > 0) return { text: null, omitted: "something in it still looks like a credential" };
  const said = clean.replace(/\[(?:REDACTED[^\]]*|URL|PATH|HOST|ADDRESS)\]/g, "").replace(/^#+ .*$/gm, "");
  return /[\p{L}\p{N}]/u.test(said) ? { text: clean } : { text: null, omitted: "nothing is left of it without its private parts" };
}
