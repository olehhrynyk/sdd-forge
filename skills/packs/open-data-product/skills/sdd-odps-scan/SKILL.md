---
name: sdd-odps-scan
description: Optional Preparation stage for the Open Data Product (ODPS 4.0) pack. Scans existing odps.yaml, ODCS contracts, OpenAPI specs, and data catalog metadata into .sdd/scan-results/odps-surface.yaml to inventory output ports, SLA/quality baselines, license/visibility posture, and consumer impact without storing raw PII.
disable-model-invocation: true
---

# SDD ODPS Scan (Open Data Product Pack — Optional Prep Stage)

## Overview

Inspects an existing or candidate Data Product repository and catalog metadata to produce a read-only baseline of its ODPS 4.0 surface (`odps.yaml`), technical schema contracts (`odcs.yaml` / OpenAPI / SQL DDL), output ports, SLA/dataQuality commitments, and licensing/PII posture before Stage 0b Discovery.

## When to Use

- Before `/sdd-explainer` when onboarding an existing data product to ODPS 4.0 or planning a versioned contract/SLA change.
- When consumers already depend on published output ports and breaking-change risk must be mapped up front.

**When NOT to Use:** For greenfield data products with zero existing manifests, contracts, or catalogs (skip directly to `/sdd-explainer`).

## Process

1. **Locate Existing Descriptors**:
   - Search read-only for `odps.yaml`, `odps.yml`, `data-product.yaml`, `odcs.yaml`, `contracts/odcs/*`, and OpenAPI/AsyncAPI specs.
   - If an `odps.yaml` already exists, run `bun skills/packs/open-data-product/scripts/validate-odps.ts <path>` to capture current schema or `$ref` defects.
2. **Inventory the Four ODPS Pillars**:
   - **Business**: `product.details.<lang>` (name, productID, version, status, visibility, value proposition), `dataHolder`, and `pricingPlans`.
   - **Technical**: `product.contract` (ODCS refs), `product.dataAccess` output ports (SQL, API, storage, stream), `SLA.declarative`, and `dataQuality.declarative`.
   - **Legal**: `product.license` (URL, scope, IPR, resale/attribution clauses) and regulatory frameworks.
   - **Ethical**: PII/sensitive column metadata, consent/retention flags, and anonymization policies (metadata only—never copy raw PII rows or credentials).
3. **Map Consumer & Breaking-Change Surface**:
   - Identify active output ports, declared semver, and any fields or SLAs whose removal or weakening would break downstream subscribers.
4. **Persist Scan Artifact**:
   - Write structured summary to `.sdd/scan-results/odps-surface.yaml`.
   - Append `.sdd/scan-results/odps-surface.yaml` to `.sdd/context.yaml#artifacts.scan_results`.

## Common Rationalizations

| Rationalization | Rebuttal |
|---|---|
| "We can read the SQL tables directly during discovery; no need to scan ODPS/ODCS contracts." | Tables do not express licensing, pricing tiers, visibility, or SLA commitments. Scanning contracts surfaces Business/Legal obligations before requirements are locked. |
| "I'll paste a few sample rows with emails into scan-results for clarity." | Never persist raw PII, tokens, or customer records into `.sdd/scan-results/`. Record column names, types, and classification flags only. |

## Exit Criteria

- [ ] `.sdd/scan-results/odps-surface.yaml` written with zero raw PII or secret values.
- [ ] Existing ODPS/ODCS manifests, output ports, visibility, licensing, and SLA baselines inventoried.
- [ ] `.sdd/context.yaml#artifacts.scan_results` updated with the scan artifact path.
