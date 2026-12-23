# Open Data Product Governance Checklist

> Loaded by `/sdd-interviewer`, `/sdd-spec`, `/sdd-code`, `/sdd-review` (Standards axis) and `/sdd-odps-verify` when the `open-data-product` pack is on. `validate-odps.ts` checks the points marked (auto).

## 1. Business
- [ ] `description.purpose` says what the product is for, in words a consumer uses. (auto: present)
- [ ] `team.members` names a person as owner. (auto)
- [ ] `visibility` is `public`, `private` or `internal`, and matches the confirmed decision. (auto: valid value)
- [ ] A price, if there is one, is in the contract's `price`.

## 2. Technical
- [ ] `odps.yaml` and its contracts are valid against the official schemas, and every `contractId` leads to a contract. (auto)
- [ ] Every column has a type, a classification and a description with its unit or time zone.
- [ ] Quality rules are on the table or column they are about, and together cover completeness, uniqueness of the grain, and the business limits.
- [ ] Service levels are numbers with units, and somebody measures them.
- [ ] A breaking change has a new major version and a time in which the old port still works, approved by `data_product_owner` at Gate 3. (`bun src/cli.ts odps compare --since main` lists them, and who uses the contract)

## 3. Legal
- [ ] `license` is an SPDX id (such as `CC-BY-4.0`) or the name of the company's own terms; a public product has a `licenseUrl`. (auto)
- [ ] Limits on redistribution, resale, attribution and location are in `.sdd/context.yaml#decisions` and in `description.limitations`.
- [ ] A public product has the sign-off of `legal_counsel` at Gate 2.

## 4. Ethical and Privacy
- [ ] Personal data is left out, irreversibly anonymized, or in a private product with a legal basis and the sign-off of `data_steward`. (auto: public products)
- [ ] No personal data, credentials or connection secrets are in the files, scan results or examples. (auto: known credentials)
- [ ] Known gaps, biases and time limits of the data are in `description.limitations`.
