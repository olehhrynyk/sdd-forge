---
name: sdd-odps-verify
description: Stage 6 runtime and contract verifier for the Open Data Product (ODPS 4.0) pack. Executes validate-odps.ts for schema and $ref integrity, checks output port ODCS conformance, compares live metrics against declared SLA and dataQuality objectives, and verifies license and PII compliance before Gate 6 catalog promotion.
disable-model-invocation: true
---

# SDD ODPS Verify (Open Data Product Pack — Stage 6 Runtime Verifier)

## Overview

Verifies a built and deployed Open Data Product against its ODPS 4.0 `odps.yaml` descriptor, linked ODCS schema contract, live output ports, declared SLA/dataQuality objectives, and legal/ethical guardrails before Gate 6 catalog publication.

## When to Use

- Invoked by `/sdd-verify` (or directly) after Stage 5 review passes and the data product output ports are live in staging or local runtime.
- Re-run whenever Gate 6 returns `investigate` or after a contract/SLA amendment.

**When NOT to Use:** Before Stage 5 review has approved the implementation and `odps.yaml` has been authored.

## Verification Checks

Execute all five checks and append exact commands + observed results to `.sdd/audit/<initiative_id>.tsv`:

1. **ODPS 4.0 & ODCS v3.1 Schema + `$ref` Cross-Validation**:
   - Run `bun skills/packs/open-data-product/scripts/validate-odps.ts <path/to/odps.yaml>` (validates ODPS 4.0 structure, ISO 639-1 keys, `$ref` pointers, AND automatically runs `validate-odcs.ts` on the linked local `product.contract.contractURL` checking table/column schemas, `id`/`productID` alignment, and public-visibility PII guards).
   - Confirm exit code `0` and zero `TODO`/placeholder markers or leaked secrets in either file.
2. **Output Port & ODCS Contract Conformance**:
   - Verify every output port declared in `product.dataAccess` is reachable and its live schema/columns/types match the referenced `product.contract` (ODCS).
3. **Live SLA Objective Conformance**:
   - Compare observed runtime telemetry (uptime/availability, freshness lag, response latency, update frequency) against every numeric `objective` + `unit` declared in `product.SLA.declarative`.
4. **Live Data Quality Objective Conformance**:
   - Compare observed dataset metrics (completeness, uniqueness/duplicate rate, validity, accuracy) against every numeric `objective` + `unit` in `product.dataQuality.declarative`.
5. **Legal, Licensing & Ethical/PII Compliance**:
   - Confirm `product.license` matches the approved legal terms (and has a live non-placeholder URL when `visibility: public`).
   - Run a zero-PII scan on published output ports to confirm no unmasked PII or restricted fields leak across visibility boundaries.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "The `odps.yaml` schema validated, so the data product is ready to publish." | Static YAML validity does not prove live output ports meet declared freshness, completeness, or zero-PII guarantees. Run all 5 checks against actual runtime outputs. |
| "One minor dataQuality dimension missed by 0.5%; we can publish and fix later." | Publishing a data product that already violates its own ODPS 4.0 SLA/quality commitment breaks consumer trust immediately. Record a `blocking` `runtime` issue and resolve before Gate 6. |

## Exit Criteria

- [ ] All 5 ODPS verification checks executed with evidence logged in `.sdd/audit/<initiative_id>.tsv`.
- [ ] Checklist `skills/packs/open-data-product/checklists/odps-governance-gates.md` completed across Business, Technical, Legal, and Ethical pillars.
- [ ] Any discrepancy recorded as a `blocking` `runtime` issue in `.sdd/context.yaml#issues`.
- [ ] Zero unresolved `blocking` issues before Gate 6 catalog publication.
