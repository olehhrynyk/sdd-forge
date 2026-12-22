---
name: sdd-odps-author
description: Write or update a data product's odps.yaml (Bitol ODPS) and its data contracts (ODCS) from confirmed .sdd/context.yaml decisions, then validate both.
disable-model-invocation: true
---

# SDD ODPS Author (Open Data Product Pack)

## Overview

A data product is described in two kinds of files:

- **`odps.yaml`**: what the product is, who owns it, its output ports. Bitol's Open Data Product **Standard**, `kind: DataProduct`.
- **`contracts/odcs/<name>.odcs.yaml`**: what a port promises: columns, personal data, quality rules, service levels, servers. The Open Data Contract Standard, `kind: DataContract`.

An output port links to its contract by id (`contractId` = the contract's `id`). Each fact lives in one of the two files, never in both.

Another standard is also called ODPS: the Open Data Product **Specification** (`product.details`, `opendataproducts.org`). A product written in it stays in it, and `validate-odps.ts` checks it too. When the person asks to move it, follow [move-from-odpi.md](move-from-odpi.md).

## When to Use

- Stage 2 (`/sdd-spec`) or Stage 4 (`/sdd-code`), when a data product or its contract is created or changed.

**When NOT to Use:** Before `/sdd-interviewer` has confirmed visibility, license, service levels, grain and personal data in `.sdd/context.yaml`.

## Process

1. **Read the decisions** in `.sdd/context.yaml` and the approved spec. A fact that neither has is a question for the person, not a guess.
2. **Write the contract**, starting from `skills/packs/open-data-product/templates/contract.odcs.yaml`:
   - Every column has a `logicalType`, `physicalType`, `classification` and `description`. A primary key column has `required: true`.
   - A quality rule sits on what it is about: `schema[].quality` for the table, `properties[].quality` for a column. In SQL, `{object}` and `{property}` stand for them.
   - Service levels have a value that can be measured and a `unit`.
   - For a platform that ODCS does not list, such as SQLite, the server type is `custom`.
3. **Write the product**, starting from `skills/packs/open-data-product/templates/product.odps.yaml`:
   - One output port for each way to read the data, each with a `contractId`.
   - `team.members` names a person with the role `owner`.
   - `customProperties` has `visibility` (`public`, `private` or `internal`) and `license`; a public product also has `licenseUrl`. The gates read these.
4. **Validate** with `bun skills/packs/open-data-product/scripts/validate-odps.ts <path/to/odps.yaml>`. It checks both files against the official schemas, the links between them, and the SDD rules. Fix every error and read every warning. Record the command and its output in `.sdd/audit/<initiative_id>.tsv`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "The columns are in spec.md, so the contract can wait." | Nothing can check prose against the live table. The contract is what `/sdd-odps-verify` and QA run. |
| "High availability is clear enough for now." | A service level without a number cannot be missed, so it promises nothing. |
| "The validator complains about an extra field, so I will drop the check." | An unknown field is ignored by every other tool. Put it in `customProperties`, where the standard keeps such things. |

## Exit Criteria

- [ ] `odps.yaml` and every contract it links to come from confirmed decisions.
- [ ] `validate-odps.ts` exits with `0`, and every warning is fixed or explained in the audit trail.
- [ ] Command and output are recorded in `.sdd/audit/<initiative_id>.tsv`.
