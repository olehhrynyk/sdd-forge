---
name: data-product
description: Checks, repairs, compares and writes data products (ODPS) and data contracts (ODCS). Use before any edit of an odps.yaml, *.odps.yaml or *.odcs.yaml file, even a small one such as a version number, a column or a classification, and when CI reports a finding about one, such as [schema], [breaking], [version-number] or [policy/...]. Also when the user asks what a contract change breaks for consumers, wants a contract or data product for a table, or wants company rules for contracts. Not for Alibaba MaxCompute, which is also called ODPS.
---

# Data Products and Data Contracts

A **data product** (`kind: DataProduct`, ODPS) says what is offered and by whom. A **data contract** (`kind: DataContract`, ODCS) says what an output port promises: columns, quality rules, service levels. The port's `contractId` is the contract's `id`.

| The user wants to | Go to |
|---|---|
| Validate or repair files, or fix a finding of `check` | [Check](#check) |
| Change a published contract, know what a change breaks, or fix a `breaking` or `version-number` finding | [Compare](#compare) |
| Describe a table or dataset for the first time | [references/write-new.md](references/write-new.md) |
| Enforce rules of the company | [Policy](#policy) |
| Move a product from ODPI's ODPS to Bitol's | [references/move-from-odpi.md](references/move-from-odpi.md) |

Every command is one script, run from the root of the repository. `<skill>` is the folder of this file.

```bash
node <skill>/scripts/data-product.mjs check .      # or: bun <skill>/scripts/data-product.mjs check .
```

If `node` is not found, run the same with `bun`. The script reads files only: no network, no database, no packages. Exit code `0` is no errors, `1` errors, `2` nothing to check or a wrong command. `--help` has all options. Without Node 18+ and Bun, follow [No Node or Bun](#no-node-or-bun).

## Check

1. **Run** `check .`. When the user only asked to validate, report the findings and the standard of the file, offer the fixes, and stop here.
2. **Fix the errors**, using the table below. Change the structure of a file freely, and its meaning never: an id, a status, a threshold, an owner or a classification that is not in the repository is a question for the user.
3. **Run it again** until it exits with `0`. Then go through the warnings: fix each one, or tell the user why it stays.
4. **Report** what you changed, what needs an answer from the user, and that the check covers files only. It has not compared a contract with live data.

| Rule | What to do |
|---|---|
| `schema` | The message names the field and what is allowed. A field that the standard does not have goes into `customProperties` as `property` and `value`. |
| `version` | The version of the standard is missing, too old or too new for this check. Raising it can make other fields invalid, so change it alone and check again. |
| `missing-contract` | Find out which of three it is: a typo in `contractId`, a contract nobody wrote yet, or one that is kept elsewhere (`--contracts <folder>`). |
| `rule-cannot-run` | The quality rule is valid and never runs, so nobody would see that it fails. Move it as the message says, with the same limit. |
| `duplicate-contract`, `duplicate-port`, `duplicate-name` | Two files, ports, tables or columns claim to be the same thing. Ask which one counts. |
| `policy/...` | A rule of the company. See [Policy](#policy). |
| `secret` | Replace the value by `${VARIABLE}` and tell the user at once: the secret is in the Git history and must be changed. |
| `todo` | A question that was left open. Ask the user, or say that it is still open. |
| `yaml` | The file cannot be read as YAML without guessing. The line is right; the cause can be in the line above it. |
| `yaml-ambiguous` | Put the value in quotes. Python tools read a plain `NO` as false. |
| `format` | A value is not a valid URI, date or email. Some tools reject the file for it. |
| `unknown-standard` | `kind` is missing, or the file is something else with the name of a contract. |
| `broken-ref`, `contract-id` | Only in ODPI products: a link inside the product file is wrong. |

A quality rule about one column belongs to that column (`schema[].properties[].quality`), and one about whole rows to the table (`schema[].quality`). In older files, `arguments.property` names the column; it is dropped when the rule has moved there. A rule needs a `metric`, or a `query` with `type: sql`, and an operator such as `mustBe`.

## Compare

1. **Run it first**, before you change a version number:

   ```bash
   node <skill>/scripts/data-product.mjs compare --since origin/main
   ```

   It reads the old version from Git, from where this branch left `origin/main`, and includes changes that are not committed. The last lines name the products that use a changed contract. Add `--contracts <folder>` with the products of other teams to find those too. `compare <old> <new>` takes two folders or files instead.

2. **Go through the findings:**

   | Rule | What to do |
   |---|---|
   | `breaking` | The new contract allows what the old one ruled out. Give the user the choices: take the change back, keep the old version next to the new one (a second contract version and output port) until consumers have moved, or announce it with a new major version. |
   | `unclear` | Read the change and judge it: another calculation, grain, classification or price can matter more than a column that is gone. |
   | `version-number` | The version does not fit the changes. A new major version tells consumers to act, so raise it only when the user has decided to break them. When the user has asked for exactly that, do it, and name who has to be told: a green check does not repair what breaks for them. |

3. **Report** the breaking changes in plain words, who uses the contract, and which choice is open. `note` lines are for information.

A change of a `draft` or `proposed` contract breaks nothing, because nothing was promised yet.

## Policy

`data-product-policy.yaml` at the root of the repository holds the rules of the company, and `check` always applies it. A central one is added with `--policy <file>`.

- **A finding `policy/<id>`** is fixed in the product or contract, as its message says. Changing a rule or adding an exception is a decision of whoever owns the policy, so ask the user.
- **To write a policy**, copy [templates/data-product-policy.yaml](templates/data-product-policy.yaml). Its comments explain the format. Take the rules from the user or from a written guideline, start with `level: warning` where many files would fail, and run `check` to see what each rule finds.
- **`These rules had nothing to look at`** is fine when there is no such thing yet, and otherwise a mistake in `for` or `when`.

## Two standards are called ODPS

- `kind: DataProduct` is Bitol's Open Data Product **Standard**, made to go with ODCS. Use it for a new product.
- `product:` with `details:` is the Open Data Product **Specification** of the Open Data Product Initiative (ODPI).

The script knows both. Repair a file in the standard it is written in, and move it to the other one only when the user asks.

## In CI

The [README](README.md) has the steps for GitHub, SARIF reports for code scanning, and baselines for a repository with many old findings. Write a baseline only when the user asks for it.

## No Node or Bun

If they are already installed, use the tools of the Data Contract project: `datacontract lint <file>`, `dataproduct lint <file>`, and `datacontract breaking <old file> <new file>`. What they leave to you:

- `dataproduct lint` exits with `0` when a `contractId` leads nowhere. Read its warnings, or compare every `contractId` with the `id` of the contracts.
- Both can pass a quality rule that names no metric and no query.
- `datacontract breaking` compares one contract, without version numbers, servers, output ports or consumers.
- The policy: go through its rules one by one.

Install something only when the user agrees. For checks against live data, `datacontract test` is the tool.

## Exit Criteria

- [ ] The command exits with `0`, or every remaining error is a question the user has seen.
- [ ] Every warning is fixed or explained.
- [ ] No value was made up, and no finding was hidden with a baseline, an exception or a new version number the user did not ask for.
