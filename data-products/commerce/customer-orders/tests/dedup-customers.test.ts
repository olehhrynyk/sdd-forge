import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { deduplicateCustomers } from "../src/dedup-customers";

const salt = "test-salt";
const sha = (email: string) =>
  createHash("sha256").update(`${salt}:${email}`).digest("hex");

const snap = (
  customer_id: string | null,
  updated_at: string,
  segment: string | null = "retail",
  customer_email: string | null = null,
  customer_phone: string | null = "phone-token-0",
) => ({ customer_id, customer_email, customer_phone, segment, updated_at });

describe("deduplicateCustomers", () => {
  test("hashes lower(trim(email)) with salt; NULL email yields NULL hash", () => {
    const out = deduplicateCustomers(
      [snap("c1", "2026-12-08T08:00:00Z", "retail", "  Subject-Alpha  "), snap("c2", "2026-12-08T08:00:00Z")],
      salt,
    );
    expect(out.find((r) => r.customer_id === "c1")?.customer_email_hash).toBe(sha("subject-alpha"));
    expect(out.find((r) => r.customer_id === "c2")?.customer_email_hash).toBeNull();
  });

  test("keeps the greatest updated_at per customer_id", () => {
    const out = deduplicateCustomers(
      [
        snap("c1", "2026-12-08T08:00:00Z", "old"),
        snap("c1", "2026-12-09T01:15:00Z", "new"),
        snap("c2", "2026-12-08T09:00:00Z", "only"),
      ],
      salt,
    );
    expect(out).toHaveLength(2);
    expect(out.find((r) => r.customer_id === "c1")?.segment).toBe("new");
  });

  test("ties on updated_at break by segment ASC regardless of input order", () => {
    const rows = [snap("c1", "t", "b"), snap("c1", "t", "a")];
    expect(deduplicateCustomers(rows, salt)[0].segment).toBe("a");
    expect(deduplicateCustomers([...rows].reverse(), salt)[0].segment).toBe("a");
  });

  test("ties on updated_at and segment break by hash ASC, NULL hash last", () => {
    const emails = ["subject-x", "subject-y"];
    const lowest = emails.sort((a, b) => (sha(a) < sha(b) ? -1 : 1))[0];
    const rows = [snap("c1", "t", "s", null), snap("c1", "t", "s", "subject-x"), snap("c1", "t", "s", "subject-y")];
    for (const input of [rows, [...rows].reverse()]) {
      expect(deduplicateCustomers(input, salt)[0].customer_email_hash).toBe(sha(lowest));
    }
  });

  test("drops NULL customer_id rows", () => {
    expect(deduplicateCustomers([snap(null, "t"), snap("c1", "t")], salt).map((r) => r.customer_id)).toEqual(["c1"]);
  });

  test("exposes no raw email or phone and never leaks the salt", () => {
    const out = deduplicateCustomers([snap("c1", "t", "s", "subject-alpha", "phone-token-1")], salt);
    const json = JSON.stringify(out);
    expect(Object.keys(out[0]).sort()).toEqual(["customer_email_hash", "customer_id", "segment", "updated_at"]);
    expect(json).not.toContain("subject-alpha");
    expect(json).not.toContain("phone-token-1");
    expect(json).not.toContain(salt);
  });
});
