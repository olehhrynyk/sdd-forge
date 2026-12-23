import type { SddContext } from "./types.ts";

/**
 * What agents found out about a project in the first stage. Some write objects, most write a line of text. Read it only
 * through this file: a rule that looks for a field finds nothing in a text, and then a person is not asked.
 */

/** Names of columns that hold personal data. */
const PERSONAL = /(?:^|_)(?:email|e_mail|phone|mobile|ssn|social_security|passport|credit_card|card_number|iban|dob|date_of_birth|birth_date|street_address|home_address)(?:$|_)/i;
/** `customer_email_hash` holds none any more. */
const MADE_SAFE = /_(?:hash|hashed|masked|encrypted|sha256)$/i;
const DENIED = /\b(?:no|zero|0|without|non)[- ]PII\b|\bPII\s*[:=]?\s*(?:none|no|zero|0|n\/a)\b/i;

/** Every text in a value, however deep. */
const textsIn = (value: unknown): string[] =>
  typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(textsIn) : [];

/** `PII: customer_email, diagnosis` names columns no pattern can know. */
const listedNames = (text: string): string[] =>
  [...text.matchAll(/\bPII(?:[ _](?:columns?|candidates?|fields?))?\s*[:=]\s*([^;)\n]+)/gi)]
    .flatMap((match) => match[1]!.split(/,|\band\b/))
    .map((name) => name.trim())
    .filter((name) => /^[A-Za-z_][\w.]*$/.test(name) && !/^(?:none|no|zero|nothing)$/i.test(name));

const personalNames = (text: string): string[] =>
  (text.match(/[A-Za-z_]\w*/g) ?? []).filter((word) => PERSONAL.test(word) && !MADE_SAFE.test(word) && word.toLowerCase() !== "mobile");

export interface PersonalData {
  /** The columns, as far as they are named. */
  columns: string[];
  /** Also true when a text says that there is personal data, but not where. When in doubt, a person is asked. */
  found: boolean;
}

export function personalData({ discovery }: Pick<SddContext, "discovery">): PersonalData {
  const columns = new Set<string>();
  let mentioned = false;
  const read = (text: string) => {
    const names = [...listedNames(text), ...personalNames(text)];
    for (const name of names) columns.add(name);
    if (names.length === 0 && /\bPII\b|\bpersonal data\b/i.test(text) && !DENIED.test(text)) mentioned = true;
  };
  for (const entity of discovery?.entities ?? []) {
    // An empty list says that somebody looked
    if (typeof entity === "object" && Array.isArray(entity.pii_candidates)) for (const name of entity.pii_candidates) columns.add(String(name));
    else textsIn(entity).forEach(read);
  }
  textsIn(discovery?.pii_candidates).forEach(read);
  // "Logs must not leak PII" is a risk everywhere. One that names the columns says that they are here
  for (const risk of riskTexts({ discovery })) if (/\bPII\b|\bpersonal data\b/i.test(risk)) for (const name of personalNames(risk)) columns.add(name);
  return { columns: [...columns], found: mentioned || columns.size > 0 };
}

export const riskTexts = ({ discovery }: Pick<SddContext, "discovery">): string[] =>
  (discovery?.risks ?? []).map((risk) => (typeof risk === "string" ? risk : String(risk.risk ?? risk.description ?? textsIn(risk).join(" "))).trim()).filter(Boolean);

/** What the conditions of `gate_escalations` in a domain pack ask for. */
export function discoverySignals(context: Pick<SddContext, "discovery">): Record<string, boolean> {
  const risks = riskTexts(context);
  const isPublic = (context.discovery?.entities ?? []).some((entity) =>
    typeof entity === "string" ? /\bvisibility\s*[:=]?\s*public\b/i.test(entity) : String(entity.visibility ?? "").toLowerCase() === "public",
  );
  return {
    "pii_candidates > 0": personalData(context).found,
    "breaking_contract_change == true": risks.some((risk) => /(?<!tie[- ])breaking/i.test(risk)),
    // Not "author" and "authoritative"
    "auth_boundary_changed == true": risks.some((risk) => /auth(?!or(?!i[sz]))/i.test(risk)),
    "public_visibility == true": isPublic || risks.some((risk) => /(?:public|external) visibility|public data product/i.test(risk)),
  };
}
