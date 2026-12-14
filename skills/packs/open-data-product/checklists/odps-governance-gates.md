# Open Data Product Specification (ODPS 4.0) Governance Checklist

> Loaded by `/sdd-interviewer`, `/sdd-spec`, `/sdd-code`, `/sdd-review` (Standards axis), and `/sdd-odps-verify` when the `open-data-product` Domain Pack is enabled. Organized around the four Linux Foundation / Bitol ODPS pillars: **Business, Technical, Legal, and Ethical**.

## 1. Business Pillar (Product Details & Commercial Model)
- [ ] `product.details.<lang>` uses valid ISO 639-1 keys (e.g., `en`) with stable `productID`, clear `valueProposition`, `description`, `visibility` (`public` | `private` | `internal`), `status` (`draft` | `active` | `deprecated` | `retired`), and `type`.
- [ ] Product owner (`dataHolder` / domain owner) and support contact are explicitly named — no orphaned data products.
- [ ] If external or metered, `pricingPlans` defines `price`, `priceCurrency`, `billingDuration`, `unit`, and `maxTransactionQuantity`.
- [ ] Every pricing tier links to reusable `SLA` and `dataQuality` profiles via valid JSON Pointers (`$ref: '#/product/SLA/...'`) rather than duplicating thresholds.

## 2. Technical Pillar (Output Ports, ODCS Contracts, SLAs & Data Quality)
- [ ] Every output port under `product.dataAccess` declares `outputPortType` (`API`, `SQL`, `Storage`, `EventStream`, `sFTP`), `authenticationMethod`, `format(s)`, and concrete `accessURL` / `specsURL` (zero `TODO` or `example.com` placeholders in release builds).
- [ ] Technical schema & field-level semantics are linked via `product.contract` (ODCS v2/v3 or OpenAPI/Avro/JSON Schema).
- [ ] `product.SLA` defines a `default` profile with measurable numeric dimensions and explicit units (`uptime` in `percent`, `updateFrequency` in `minutes`, `latency`/`responseTime` in `milliseconds`, `timeToRepair`).
- [ ] `product.dataQuality` defines a `default` profile with executable dimensions (`accuracy`, `completeness`, `uniqueness`, `timeliness`, `validity`, `consistency`) backed by automated Stage 6 checks.
- [ ] Breaking output-port or schema changes bump the major version and include a deprecation window approved by `data_product_owner` at Gate 3.

## 3. Legal Pillar (Licensing, IPR & Terms of Use)
- [ ] `product.license` declares a valid SPDX identifier (e.g., `CC-BY-4.0`, `Apache-2.0`) or explicit commercial license title + URL.
- [ ] Redistribution, resale, attribution, and geographic residency constraints are confirmed in `.sdd/context.yaml#decisions`.
- [ ] Publicly visible data products (`visibility: public`) have recorded `legal_counsel` sign-off at Gate 2.

## 4. Ethical & Privacy Pillar (PII, Bias & Transparency)
- [ ] All PII / sensitive attributes are either excluded, irreversibly anonymized, or restricted to `visibility: private` with documented legal basis and `data_steward` sign-off.
- [ ] Zero raw PII, credentials, or internal connection secrets appear in `odps.yaml`, scan outputs, or sample payloads.
- [ ] Known data caveats, sampling biases, and temporal limitations are disclosed in product documentation.
