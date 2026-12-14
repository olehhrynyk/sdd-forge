<!-- sdd-generated-adr -->
<!-- sdd-decision: D-01 -->
# ADR-0001: Pii Classification And Treatment

| Field | Value |
| --- | --- |
| ADR ID | `ADR-0001` |
| Decision ID | `D-01` |
| Topic | `pii_classification_and_treatment` |
| Status | **Accepted** (confirmed) |
| Date | `2026-12-11` |
| Initiative | `customer-orders-local` |
| Confirmed By | `answerer:codex-cli (pending Gate 2 human ratification)` |
| Spec Traceability | — |

## Context

During Stage 1 Requirements Discovery (`OQ-1`), the following architectural question required resolution:

> How is the salt for customer_email_hash sourced and managed, and is customer_phone dropped (not hashed) before the mart?

### Considered Options

- A: Salt from env var CUSTOMER_EMAIL_SALT, fail-fast if unset; never stored in repo or DB
- B: Salt from a gitignored local file
- C: Hardcoded constant (demo only; violates secret hygiene)

## Decision

Source the email-hash salt exclusively from the CUSTOMER_EMAIL_SALT environment variable; fail Preflight before any write when it is unset or empty, and never persist or log the salt. Normalize and hash non-NULL email as SHA-256(salt + ':' + lower(trim(customer_email))). Drop customer_phone and raw customer_email before mart materialization; do not hash or otherwise retain customer_phone. For a NULL customer_email, emit customer_email_hash = NULL.

## Rationale

Resolves OQ-1 and satisfies the constitution's zero-raw-PII rule while keeping the pseudonym deterministic across idempotent re-runs. The environment-owned salt avoids repository and database secret storage.

## Consequences & Implementation Traceability

- **Governance:** Enforced by active domain pack(s) (`data-engineering`) under `strict` profile.
