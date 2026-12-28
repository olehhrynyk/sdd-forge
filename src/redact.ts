import { SECRET_PATTERNS } from "./secret-patterns.ts";

/** Takes credentials out of texts that are shown, kept or given to an agent. Imports nothing but the patterns, so everything can use it. */

/** As `UI_CAPS.maxSummaryChars`. */
const DEFAULT_MAX_CHARS = 400;

/** The lengths are the longest that an address can have. Without them a long word takes minutes. */
const RAW_EMAIL_RE = /[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,}/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
/** Without an end, because the output was cut off, it goes on to the end of the text. */
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)(?!\[REDACTED)[^\s/@"<>]+@/gi;
/** Complete header values (including quoted/escaped params and any auth scheme); in JSON/quoted objects stop at the matching quote. */
const AUTH_HEADER_RE =
  /\b((?:proxy-)?authorization(?:\\?["'`])?\s{0,8}(?:[:=]|%3A)\s{0,8})(?:(\\")((?:\\\\|\\[^"]|[^\\"\r\n])*)(\\")|(["'`])((?:\\[\s\S]|(?!\5)[^\\\r\n])*)\5|(?!\[REDACTED)(?:(bearer|basic|token|apikey)(?:\s+|%20|\+)[^\s"'`,;\\]+|[^\r\n]+))/gi;
const COOKIE_RE =
  /\b((?:set-)?cookie(?:\\?["'`])?\s{0,8}[:=]\s{0,8})(?:(\\")((?:\\\\|\\[^"]|[^\\"\r\n])*)(\\")|(["'`])((?:\\[\s\S]|(?!\5)[^\\\r\n])*)\5|(?!\[REDACTED)[^\r\n]+)/gi;
/** Without the name of its header. The words are those of a sentence about it: "Bearer token is missing". */
const BEARER_RE = /\b(bearer)(\s+|%20)(?!\[REDACTED|(?:tokens?|auth|authentication|authorization|header|scheme|credentials?|is|was|or|and|not|missing|required|realm)\b)[a-z0-9._~+/=-]{4,}/gi;
const BASIC_RE = /\b(basic)(\s+|%20)([a-z0-9+/_-]{6,}={0,2})/gi;
const SECRET_NAME = String.raw`(?:token(?!s\b|iz)|secret(?![_-]?leak)|passw(?:or)?d|passwd|passphrase|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)`;
/** A quoted value goes up to its own quote. A bare one keeps the next parameter of a URL, and has signs that a password can have. */
const SECRET_VALUE = String.raw`(?:\\(["'${"`"}])[\s\S]*?(?:\\\2|$)|(["'${"`"}])(?:\\[\s\S]|(?!\3)[^\\])*(?:\3|$)|(?:[^\s,;&'"${"`"}\\<>]|[,;&](?!\s|$|[\w.-]+=))+)`;
const NAMED_SECRET_RE = new RegExp(String.raw`((?<![\w.-])[\w.-]{0,60}?${SECRET_NAME}[\w-]{0,40}(?:\\?["'${"`"}])?\s*(?:[=:]|%3D)\s*)(?!\\?["'${"`"}]?\[REDACTED)${SECRET_VALUE}`, "gi");
/** Too short to be a secret anywhere but in a URL. */
const QUERY_SECRET_RE = /([?&](?:key|sig|signature|auth|jwt|session|sessionid|code)=)(?!\[REDACTED)[^\s&#"'`<>]+/gi;
const SECRET_OPTION_RE = new RegExp(String.raw`((?<![\w-])--?[\w-]{0,40}?${SECRET_NAME}\s+)(?!-|\[REDACTED)${SECRET_VALUE}`, "gi");

/** Of a key whose beginning was cut off only the end can be recognised. What stands before it goes too, as far as it can be part of the key. */
function redactCutKey(text: string): string {
  let out = "";
  let rest = text;
  for (let end = PEM_END_RE.exec(rest); end; end = PEM_END_RE.exec(rest)) {
    let from = end.index;
    while (from > 0 && /[A-Za-z0-9+/=\s\\]/.test(rest[from - 1])) from--;
    out += `${rest.slice(0, from)} [REDACTED:private-key-block]`;
    rest = rest.slice(end.index + end[0].length);
  }
  return out + rest;
}

/**
 * Takes out what looks like a credential, whoever wrote it, and leaves line ends as they are: known tokens
 * (`SECRET_PATTERNS`), private keys, `Authorization` and cookie headers, credentials in URLs, values whose name says that
 * they are secret, and email addresses. When it is not clear, the value goes.
 */
export function redactSecrets(input: string): string {
  let text = input.replace(ANSI_RE, "").replace(PEM_PRIVATE_KEY_RE, "[REDACTED:private-key-block]");
  text = redactCutKey(text).replace(CONTROL_CHARS_RE, " ");
  for (const pat of SECRET_PATTERNS) {
    const flags = pat.regex.flags.includes("g") ? pat.regex.flags : `${pat.regex.flags}g`;
    text = text.replace(new RegExp(pat.regex.source, flags), `[REDACTED:${pat.id}]`);
  }
  return text
    .replace(URL_USERINFO_RE, "$1[REDACTED:url-credentials]@")
    .replace(
      AUTH_HEADER_RE,
      (all, name: string, escQ?: string, escVal?: string, _escEnd?: string, q?: string, qVal?: string, oneWord?: string) => {
        if (escQ !== undefined) return escVal?.startsWith("[REDACTED") ? all : `${name}${escQ}[REDACTED:auth-token]${escQ}`;
        if (q !== undefined) return qVal?.startsWith("[REDACTED") ? all : `${name}${q}[REDACTED:auth-token]${q}`;
        return `${name}${oneWord ? `${oneWord} ` : ""}[REDACTED:auth-token]`;
      },
    )
    .replace(
      COOKIE_RE,
      (all, name: string, escQ?: string, escVal?: string, _escEnd?: string, q?: string, qVal?: string) => {
        if (escQ !== undefined) return escVal?.startsWith("[REDACTED") ? all : `${name}${escQ}[REDACTED:cookie]${escQ}`;
        if (q !== undefined) return qVal?.startsWith("[REDACTED") ? all : `${name}${q}[REDACTED:cookie]${q}`;
        return `${name}[REDACTED:cookie]`;
      },
    )
    .replace(BEARER_RE, "$1$2[REDACTED:auth-token]")
    // "Basic validation" is a word, and base64 has digits, signs or capitals in the middle
    .replace(BASIC_RE, (all, name: string, space: string, value: string) => (/[0-9+/=]|[a-z][A-Z]/.test(value) ? `${name}${space}[REDACTED:auth-token]` : all))
    .replace(NAMED_SECRET_RE, "$1[REDACTED:secret-field]")
    .replace(QUERY_SECRET_RE, "$1[REDACTED:query-secret]")
    .replace(SECRET_OPTION_RE, "$1[REDACTED:secret-field]")
    .replace(RAW_EMAIL_RE, "[REDACTED:email]");
}

/** `redactSecrets`, on one line and not longer than `maxLen`. */
export function redactSensitiveText(input: unknown, maxLen: number = DEFAULT_MAX_CHARS): string {
  if (input === null || input === undefined) return "";
  const text = redactSecrets(String(input)).replace(/\s+/g, " ").trim();
  if (text.length > maxLen) {
    return `${text.slice(0, Math.max(0, maxLen - 3))}...`;
  }
  return text;
}

/** In the spellings that a program is likely to print it in. */
function spellingsOf(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  return [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), bytes.toString("base64"), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url"), bytes.toString("hex")];
}

/**
 * Takes out these very values, whatever they look like, and then everything that `redactSecrets` recognises. For what a
 * program or a server said that was given credentials.
 */
export function scrubSecretValues(text: string, values: Iterable<string | undefined> = []): string {
  const known = [...values].flatMap((value) => (value ? [value, value.trim()] : [])).filter(Boolean);
  const spelled = [...new Set(known.flatMap(spellingsOf))].filter(Boolean).sort((a, b) => b.length - a.length);
  // In one go, so that a short value is not looked for in the marks of a longer one
  const clean = spelled.length === 0 ? text : text.replace(new RegExp(spelled.map((s) => RegExp.escape(s)).join("|"), "g"), "[REDACTED:credential]");
  return redactSecrets(clean);
}
