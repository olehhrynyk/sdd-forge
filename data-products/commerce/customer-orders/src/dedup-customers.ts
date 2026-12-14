import { createHash } from "node:crypto";

export interface CustomerSnapshot {
  customer_id: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  segment: string | null;
  updated_at: string;
}

export interface LatestCustomerSnapshot {
  customer_id: string;
  segment: string | null;
  updated_at: string;
  customer_email_hash: string | null;
}

const hashEmail = (email: string | null, salt: string): string | null =>
  email === null
    ? null
    : createHash("sha256").update(`${salt}:${email.trim().toLowerCase()}`).digest("hex");

const compareNullsFirst = (a: string | null, b: string | null): number =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1;

const compareNullsLast = (a: string | null, b: string | null): number =>
  a === null || b === null ? compareNullsFirst(b, a) : compareNullsFirst(a, b);

const precedes = (a: LatestCustomerSnapshot, b: LatestCustomerSnapshot): boolean =>
  (a.updated_at !== b.updated_at
    ? b.updated_at.localeCompare(a.updated_at)
    : compareNullsFirst(a.segment, b.segment) ||
      compareNullsLast(a.customer_email_hash, b.customer_email_hash)) < 0;

export function deduplicateCustomers(
  snapshots: readonly CustomerSnapshot[],
  salt: string,
): LatestCustomerSnapshot[] {
  const latest = new Map<string, LatestCustomerSnapshot>();
  for (const s of snapshots) {
    if (s.customer_id === null) continue;
    const candidate: LatestCustomerSnapshot = {
      customer_id: s.customer_id,
      segment: s.segment,
      updated_at: s.updated_at,
      customer_email_hash: hashEmail(s.customer_email, salt),
    };
    const current = latest.get(s.customer_id);
    if (current === undefined || precedes(candidate, current)) {
      latest.set(s.customer_id, candidate);
    }
  }
  return [...latest.values()].sort((a, b) => compareNullsFirst(a.customer_id, b.customer_id));
}
