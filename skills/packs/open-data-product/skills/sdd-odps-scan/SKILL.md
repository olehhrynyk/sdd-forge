---
name: sdd-odps-scan
description: Optional preparation for the Open Data Product pack. Inventories the existing product files (ODPS), data contracts (ODCS) and API specs into .sdd/scan-results/odps-surface.yaml, with output ports, service levels, license, visibility and who a change would affect.
disable-model-invocation: true
---

# SDD ODPS Scan (Open Data Product Pack: Optional Prep Stage)

## Overview

Reads what a data product already promises to others, before anyone changes it. Read-only.

## When to Use

- Before `/sdd-explainer`, when an existing product is onboarded or a published contract will change.

**When NOT to Use:** For a new product without any files or consumers. Go to `/sdd-explainer`.

## Process

1. **Find the files**: `odps.yaml`, `*.odps.yaml`, `*.odcs.yaml`, `contracts/`, OpenAPI and AsyncAPI specs. Run `bun skills/packs/open-data-product/scripts/validate-odps.ts <path>` on the product file and keep the result: existing errors are findings, not something to fix now.
2. **Name the standard.** Two are called ODPS: Bitol's (`kind: DataProduct`) and the Open Data Product Initiative's (`product.details`). Record which one the file uses.
3. **Inventory**, by where it is:
   - Product file: id, version, status, owner, visibility, license, output ports.
   - Contracts: tables, columns with their classification, quality rules, service levels, servers.
   - API specs: endpoints that serve the same data.
4. **Map who is affected**: the ports in use, and the columns, rules or service levels whose removal or weakening would break a consumer.
5. **Save** the result to `.sdd/scan-results/odps-surface.yaml` and add that path to `.sdd/context.yaml#artifacts.scan_results`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "The tables show everything; the contracts can be skipped." | A table does not say who may use it, under which license, or how fresh it must be. |
| "A few sample rows with emails make the scan clearer." | Scan results are committed. Record column names, types and classifications only. |

## Exit Criteria

- [ ] `.sdd/scan-results/odps-surface.yaml` exists, without personal data or secrets.
- [ ] Every product file, contract and port found is in it, with the validation result.
- [ ] `.sdd/context.yaml#artifacts.scan_results` has the path.
