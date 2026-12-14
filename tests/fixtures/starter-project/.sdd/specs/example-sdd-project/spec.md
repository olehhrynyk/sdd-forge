# Specification: Customer Orders Daily Mart

## Assumptions
1. Source tables `raw.orders` and `raw.customers` are replicated hourly into the analytics warehouse.
2. Monetary amounts are stored in integer cents in UTC; no multi-currency FX conversion is required in V1.

## Problem Statement
Analysts currently join raw transactional tables ad hoc, causing inconsistent revenue totals, duplicate rows on retry, and accidental exposure of raw customer email addresses.

## Requirements & Behavioral Scenarios
- REQ-01: When daily orders are ingested, the system shall produce one deduplicated row per `order_id` at daily partition grain `order_date_utc`.
- REQ-02: When a customer record has an email address, the system shall replace raw `customer_email` with a salted SHA-256 hash (`customer_email_hash`) before writing to the mart.
- REQ-03: When `raw.orders` contains null `discount_cents`, the system shall default `discount_cents` to `0` and guard `net_revenue_cents >= 0`.
- REQ-04: When the pipeline is re-run for an existing `order_date_utc` partition, the system shall execute an idempotent `MERGE` producing identical row counts and checksums.

## Entities & Grain
- Target entity: `mart.customer_orders_daily`
- Grain: 1 row per `order_id` (partitioned by `order_date_utc`).

## Transformations & Join Semantics
- `LEFT JOIN raw.customers` on `orders.customer_id = customers.id` (`N:1` cardinality; deduplicate `customers` by latest `updated_at` prior to join).

## Data Quality Rules
- `order_id` is `NOT NULL` and `UNIQUE`.
- `net_revenue_cents >= 0` for all non-refund orders.
- Zero raw email pattern (`*@*.*`) in output columns.

## PII Treatments
- `customer_email`: salted SHA-256 hash (`customer_email_hash`); raw column excluded.
- `customer_phone`: dropped.

## SLA & Schedule
- Daily batch at `02:00 UTC`; freshness SLA `< 60 minutes`.

## Product Details & Ownership
- ODPS 4.0 `productID`: `customer-orders-daily-v1` (`visibility: internal`, `status: active`, `type: derived data`).
- Data Holder: Commerce Data Platform (`data-product-owner@company.internal`, steward `data-steward@company.internal`).
- Canonical descriptor template: `skills/packs/open-data-product/templates/odps-4.0.template.yaml`.

## Output Ports & Data Access
- **SQL Port**: `warehouse://analytics/mart/customer_orders_daily` (`OIDC-RBAC`, table format, ODCS contract `contracts/odcs/customer-orders-daily.odcs.yaml`).
- **Storage Port**: `s3://analytics-data-products/commerce/customer_orders_daily/` (`IAM-Role`, Parquet format).

## SLA Objectives
- `uptime`: `99.5 percent`
- `updateFrequency`: `1440 minutes`
- `latency` (freshness after `02:00 UTC`): `60 minutes`

## Licensing & Pricing Plans
- License: `INTERNAL-RESTRICTED-1.0` (internal analytics use only; no external redistribution).
- Pricing Plan: `Internal Standard Consumer` (`0.00 USD/month`), referencing `#/product/SLA/declarative/default` and `#/product/dataQuality/declarative/default` via `$ref`.

## Legal, Ethical & PII Governance
- Complies with internal data governance and GDPR data minimization.
- Raw `customer_email` and `customer_phone` are excluded from all published output ports.

## Out of Scope
- Real-time streaming ingestion.
- Multi-currency FX conversion.

## Warnings & Known Caveats
- Historical backfills prior to `2025-01-01` lack `discount_cents` and rely on the `COALESCE(..., 0)` null guard.
