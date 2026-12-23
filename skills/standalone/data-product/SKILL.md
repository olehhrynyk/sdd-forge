---
name: data-product
description: Checks, compares and writes data products (ODPS) and data contracts (ODCS). Use when the user wants odps.yaml, *.odps.yaml or *.odcs.yaml files validated or repaired, asks what a contract change breaks for consumers, wants a contract or data product written for a table, or wants company rules for contracts enforced in CI. Not for Alibaba MaxCompute, which is also called ODPS.
---

# Data Products and Data Contracts

A **data product** (`kind: DataProduct`, ODPS) says what is offered and by whom. A **data contract** (`kind: DataContract`, ODCS) says what an output port promises: columns, quality rules, service levels. The port's `contractId` is the contract's `id`.

| The user wants to | Go to |
|---|---|
| Validate or repair files | [Check](#check) |
| Know what a change breaks, or review a change of a contract | [Compare](#compare) |
| Describe a table or dataset for the first time | [references/write-new.md](references/write-new.md) |
| Enforce rules of the company | [Policy](#policy) |
| Move a product from ODPI's ODPS to Bitol's | [references/move-from-odpi.md](references/move-from-odpi.md) |

Every command is one script, run from the root of the repository. `<skill>` is the folder of this file.

```bash
node <skill>/scripts/data-product.mjs check .      # or: bun <skill>/scripts/data-product.mjs check .
```

It reads files only: no network, no database, no packages. Exit code `0` is no errors, `1` errors, `2` nothing to check or a wrong command. `--help` has all options. Without Node 18+ and Bun, follow [No Node or Bun](#no-node-or-bun).

## Check

1. **Run** `check .`.
2. **Fix the errors**, using the table below. Change the structure of a file freely, and its meaning never: an id, a status, a threshold, an owner or a classification that is not in the repository is a question for the user.
3. **Run it again** until it exits with `0`. Then go through the warnings: fix each one, or tell the user why it stays.
4. **Report** what you changed, what needs an answer from the user, and that the check covers files only. It has not compared a contract with live data.

| Rule | What to do |
|---|---|
| `schema` | The message names the field and what is allowed. A field that the standard does not have goes into `customProperties` as `property` and `value`. |
| `version` | The version of the standard is missing, too old or too new for this check. Raising it can make other fields invalid, so change it alone and check again. |
| `missing-contract` | Find out which of three it is: a typo in `contractId`, a contract nobody wrote yet, or one that is kept elsewhere (`--contracts <folder>`). |
| `duplicate-contract`, `duplicate-port`, `duplicate-name` | Two files, ports, tables or columns claim to be the same thing. Ask which one counts. |
| `policy/...` | A rule of the company. See [Policy](#policy). |
| `secret` | Replace the value by `${VARIABLE}` and tell the user at once: the secret is in the Git history and must be changed. |
| `todo` | A question that was left open. Ask the user, or say that it is still open. |
| `yaml` | The file cannot be read as YAML without guessing. The line is right; the cause can be in the line above it. |
| `yaml-ambiguous` | Put the value in quotes. Python tools read a plain `NO` as false. |
| `format` | A value is not a valid URI, date or email. Some tools reject the file for it. |
| `unknown-standard` | `kind` is missing, or the file is something else with the name of a contract. |
| `broken-ref`, `contract-id` | Only in ODPI products: a link inside the product file is wrong. |

A quality rule belongs to its table (`schema[].quality`) or its column (`schema[].properties[].quality`), and needs a `metric`, or a `query` with `type: sql`, and an operator such as `mustBe`.

## Compare

1. **Get the old version** into a folder outside the repository. The merge base leaves out what others changed in the meantime:

   ```bash
   old=$(mktemp -d) && git archive "$(git merge-base origin/main HEAD)" | tar -x -C "$old"
   node <skill>/scripts/data-product.mjs compare "$old" .
   ```

   Two single files work too. Add `--contracts <folder>` with the products of other teams to see who uses what changed.

2. **Go through the findings:**

   | Rule | What to do |
   |---|---|
   | `breaking` | The new contract allows what the old one ruled out. Give the user the choices: take the change back, keep the old version next to the new one (a second contract version and output port) until consumers have moved, or announce it with a new major version. |
   | `unclear` | Read the change and judge it: another calculation, grain, classification or price can matter more than a column that is gone. |
   | `version-number` | The version does not fit the changes. A new major version tells consumers to act, so raise it only when the user has decided to break them. |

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
