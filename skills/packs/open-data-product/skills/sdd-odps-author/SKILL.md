---
name: sdd-odps-author
description: Author or update both a schema-valid Open Data Product Specification (ODPS 4.0) odps.yaml manifest and its companion Open Data Contract Standard (ODCS v3.1) technical schema contract (*.odcs.yaml) from confirmed .sdd/context.yaml decisions, linking DRY $ref SLA/dataQuality profiles, column schemas, PII classifications, output ports, and licensing, then cross-validate with validate-odps.ts and validate-odcs.ts.
disable-model-invocation: true
---

# SDD ODPS Author (Open Data Product Pack — ODPS 4.0 + ODCS v3.1 Authoring)

## Overview

Translates confirmed decisions in `.sdd/context.yaml` and the approved specification into the canonical **two-file Data Product contract pair**:
1. **`odps.yaml` (ODPS 4.0)** — Business, Legal, SLA, Data Quality, Pricing Plans, and Output Ports.
2. **`contracts/odcs/<product>.odcs.yaml` (ODCS v3.1)** — Technical table & column schemas (`schema[].properties`), primary keys, partition keys, PII `classification`, `transformLogic`, `servers`, and executable `quality[]` rules.

## When to Use

- During Stage 2 (`/sdd-spec`) or Stage 4 (`/sdd-code`) when creating or amending a data product's ODPS 4.0 descriptor and ODCS v3.1 schema contract.
- When bumping a data product's `version`, modifying table columns/types, adding an output port, or updating SLA/dataQuality objectives.

**When NOT to Use:** Before `/sdd-interviewer` has confirmed product visibility, license terms, SLA dimensions, column grain, and PII classification in `.sdd/context.yaml`.

## Process

1. **Read Confirmed State & Templates**:
   - Load `.sdd/context.yaml` (`decisions`, `discovery.entities`, `discovery.risks`) and the approved spec in `.sdd/specs/`.
   - Start from BOTH bundled templates:
     - `skills/packs/open-data-product/templates/odps-4.0.template.yaml`
     - `skills/packs/open-data-product/templates/odcs-3.1.template.yaml`
2. **Author the ODCS v3.1 Technical Schema Contract (`contracts/odcs/<product>.odcs.yaml`)**:
   - Set `apiVersion: "v3.1.0"`, `kind: "DataContract"`, matching `id`, `version`, `status`, `domain`, and `dataProduct` (= ODPS `productID`).
   - Declare `servers[]` matching the ODPS output ports (`SQL`, `Storage`, `API`, etc.).
   - Define every output table in `schema[]` with `logicalType: "object"` and complete `properties[]` columns (`name`, `logicalType`, `physicalType`, `primaryKey`, `required`, `partitioned`, `classification`, `transformLogic`, `description`).
   - Define executable `quality[]` rules (`library` / `sql`) and numeric `slaProperties[]`.
3. **Author the ODPS 4.0 Product Manifest (`odps.yaml`)**:
   - **Identity & Multilingual Details**: Populate `product.details.<iso639-1>` (e.g., `en`) with `name`, `productID`, `status`, `visibility`, and `valueProposition`.
   - **Ownership & Contract Link**: Populate `product.dataHolder` and link `product.contract` (`id`, `type: "ODCS"`, `contractVersion: "3.1.0"`, `contractURL: "contracts/odcs/<product>.odcs.yaml"`).
   - **Measurable SLA & Data Quality**: Declare numeric `objective` + explicit `unit` (`percent`, `minutes`, `milliseconds`) in `product.SLA.declarative.<profile>` and `product.dataQuality.declarative.<profile>`.
   - **DRY Pricing / Access Plans**: Bind each tier's `SLA` and `dataQuality` via internal JSON Pointers (`$ref: "#/product/SLA/declarative/default"`). Never duplicate SLA blocks across tiers.
   - **Output Ports & Licensing**: Define `product.dataAccess` ports referencing the ODCS `specsURL` and complete `product.license` (real URL mandatory for `visibility: public`).
4. **Cross-Validate Mechanically**:
   - Run `bun skills/packs/open-data-product/scripts/validate-odps.ts <path/to/odps.yaml>` (automatically validates `odps.yaml`, resolves and runs `validate-odcs.ts` on the linked `contractURL`, checks `id`/`productID` alignment, and enforces zero raw/restricted PII on public products).
   - Log exact validation commands and observed output to `.sdd/audit/<initiative_id>.tsv`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "Putting column schemas only in prose spec.md is enough; skip the ODCS YAML file." | Prose specs cannot be mechanically cross-checked against output ports or PII classifications. Always author both `odps.yaml` and `contracts/odcs/<product>.odcs.yaml`. |
| "We can write 'high availability' instead of a numeric SLA objective for now." | Vague prose SLAs cannot be monitored or verified at Stage 6. Always specify numeric `objective` + explicit `unit`. |
| "Duplicating SLA objects inside each pricing plan is simpler than `$ref`." | Duplicated SLA/quality objects drift across tiers. ODPS 4.0 requires DRY JSON Pointers (`$ref`) into `SLA.declarative` and `dataQuality.declarative`. |

## Exit Criteria

- [ ] Both `odps.yaml` (ODPS 4.0) and `contracts/odcs/<product>.odcs.yaml` (ODCS v3.1) authored from confirmed `.sdd/context.yaml` decisions.
- [ ] `bun skills/packs/open-data-product/scripts/validate-odps.ts <path/to/odps.yaml>` passes with exit code `0` (including linked ODCS cross-validation).
- [ ] Command and observed output recorded in `.sdd/audit/<initiative_id>.tsv`.
