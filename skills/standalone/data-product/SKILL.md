---
name: data-product
description: Checks data products (ODPS) and data contracts (ODCS) against the official schemas, finds broken links between them, and fixes what fails. Use when the user wants odps.yaml, *.odps.yaml or *.odcs.yaml files validated or repaired, asks why a contract is invalid, or wants the check in CI. Not for Alibaba MaxCompute, which is also called ODPS.
---

# Data Product Check

A **data product** (`kind: DataProduct`, ODPS) says what is offered and by whom. A **data contract** (`kind: DataContract`, ODCS) says what an output port promises: columns, quality rules, service levels. The port's `contractId` is the contract's `id`.

## Steps

1. **Run the check** from the root of the repository. `<skill>` is the folder of this file.

   ```bash
   node <skill>/scripts/data-product.mjs check .      # or: bun <skill>/scripts/data-product.mjs check .
   ```

   It reads files only: no network, no database, no packages. Without Node 18+ and Bun, follow [No Node or Bun](#no-node-or-bun).

2. **Fix the errors**, using the table below. Change the structure of a file freely, and its meaning never: an id, a status, a threshold, an owner or a classification that is not in the repository is a question for the user.

3. **Run it again** until it exits with `0`. Then go through the warnings: fix each one, or tell the user why it stays.

4. **Report** what you changed, what needs an answer from the user, and that the check covers files only. It has not compared a contract with live data.

## What the findings mean

| Rule | What to do |
|---|---|
| `schema` | The message names the field and what is allowed. A field that the standard does not have goes into `customProperties` as `property` and `value`. |
| `version` | The version of the standard is missing, too old or too new for this check. Raising it can make other fields invalid, so change it alone and check again. |
| `missing-contract` | Find out which of three it is: a typo in `contractId`, a contract nobody wrote yet, or one that is kept elsewhere (`--contracts <folder>`). |
| `duplicate-contract`, `duplicate-port` | Two files or ports claim to be the same thing. Ask which one counts. |
| `secret` | Replace the value by `${VARIABLE}` and tell the user at once: the secret is in the Git history and must be changed. |
| `yaml` | The file cannot be read as YAML without guessing. The line is right; the cause can be in the line above it. |
| `yaml-ambiguous` | Put the value in quotes. Python tools read a plain `NO` as false. |
| `format` | A value is not a valid URI, date or email. Some tools reject the file for it. |
| `unknown-standard` | `kind` is missing, or the file is something else with the name of a contract. |
| `broken-ref`, `contract-id` | Only in ODPI products: a link inside the product file is wrong. |

A quality rule belongs to its table (`schema[].quality`) or its column (`schema[].properties[].quality`), and needs a `metric`, or a `query` with `type: sql`, and an operator such as `mustBe`.

## Two standards are called ODPS

- `kind: DataProduct` is Bitol's Open Data Product **Standard**, made to go with ODCS. Use it for a new product.
- `product:` with `details:` is the Open Data Product **Specification** of the Open Data Product Initiative (ODPI).

The check knows both. Repair a file in the standard it is written in. When the user asks to move a product to Bitol's, follow [references/move-from-odpi.md](references/move-from-odpi.md).

## In CI

Exit code `0` is no errors, `1` errors, `2` nothing found to check. For a repository with many old findings, record them once and fail only on new ones:

```bash
node <skill>/scripts/data-product.mjs check . --baseline data-product-baseline.json --update-baseline   # once
node <skill>/scripts/data-product.mjs check . --baseline data-product-baseline.json                     # in CI
```

Write a baseline only when the user asks for it. `--help` has the other options.

## No Node or Bun

If they are already installed, use the tools of the Data Contract project: `datacontract lint <file>` and `dataproduct lint <file>`. Two things they leave to you:

- `dataproduct lint` exits with `0` when a `contractId` leads nowhere. Read its warnings, or compare every `contractId` with the `id` of the contracts.
- Both can pass a quality rule that names no metric and no query.

Install something only when the user agrees.

## Related work

For checks against live data use `datacontract test`, and for the effect of a change on consumers `datacontract breaking <old> <new>`.

## Exit Criteria

- [ ] The check exits with `0`, or every remaining error is a question the user has seen.
- [ ] Every warning is fixed or explained.
- [ ] No value was made up, and no finding was hidden with a baseline the user did not ask for.
