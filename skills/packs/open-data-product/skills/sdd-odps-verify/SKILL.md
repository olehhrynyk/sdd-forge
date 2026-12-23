---
name: sdd-odps-verify
description: Stage 6 verifier for the Open Data Product pack. Validates odps.yaml and its ODCS contracts, compares the live output ports, service levels and quality with what they promise, and checks license and personal data before Gate 6.
disable-model-invocation: true
---

# SDD ODPS Verify (Open Data Product Pack: Stage 6 Runtime Verifier)

## Overview

Compares the running data product with its promises in `odps.yaml` (ODPS) and its contracts (ODCS), before it goes into the catalog.

## When to Use

- Called by `/sdd-verify` when the output ports are live in staging or locally.
- Again after a contract or service level changed, or when Gate 6 returned `investigate`.

**When NOT to Use:** Before Stage 5 review has approved the implementation.

## Verification Checks

Run all five. Record each command and its output in `.sdd/audit/<initiative_id>.tsv`.

1. **Files**: `bun skills/packs/open-data-product/scripts/validate-odps.ts <path/to/odps.yaml>` exits with `0`.
2. **Output ports**: every port in `outputPorts` can be reached, and its live columns and types match its contract. For SQLite, `bun src/cli.ts reconcile --root .` does this and check 4.
3. **Service levels**: the measured value for every entry in `slaProperties` meets it.
4. **Quality rules**: every rule in the contract was run. A rule listed as skipped is not a pass: run it with its own tool, or record why it cannot run.
5. **License and personal data**: the license matches the approved terms, and no port shows a column that its classification or the product's visibility forbids.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "The files are valid, so the product is ready." | Valid files say what was promised. Only the live ports show whether it is kept. |
| "One rule misses by 0.5%; we publish and fix it later." | The first thing consumers would see is a broken promise. Record a `blocking` `runtime` issue. |

## Exit Criteria

- [ ] All five checks ran, with evidence in `.sdd/audit/<initiative_id>.tsv`.
- [ ] `skills/packs/open-data-product/checklists/odps-governance-gates.md` is complete.
- [ ] Every difference is a `blocking` `runtime` issue in `.sdd/context.yaml#issues`, and none is open before Gate 6.
