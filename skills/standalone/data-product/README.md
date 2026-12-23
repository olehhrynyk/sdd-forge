# `data-product`: check, compare and write data products and data contracts

A skill for coding agents, and a command for CI.

| | What it does |
|---|---|
| **Check** | Every data contract ([ODCS](https://bitol-io.github.io/open-data-contract-standard/latest/) 3.0 to 3.2) and data product ([Bitol ODPS](https://bitol-io.github.io/open-data-product-standard/latest/) 1.0 and 1.1, [ODPI ODPS](https://opendataproducts.org/) 4.0 and 4.1) against its **official schema**. The **links** between them. What makes tools **read a file differently**, such as a plain `NO`. **Quality rules that never run**, because they are in the wrong place. **Secrets**. |
| **Policy** | The rules of your company: owners, classifications, names, platforms. In one file, with exceptions that end. |
| **Compare** | What a new version **breaks** for consumers, whether the version numbers fit, and who uses what changed. |
| **Write** | A contract and product for a table that has none: the agent collects what the code says, asks for the rest, and marks what is open. |

It does not connect to databases or publish anything.

## Install

Copy this folder. There is nothing to install with it.

```bash
cp -R data-product /path/to/your-repo/.claude/skills/data-product    # Claude Code
cp -R data-product /path/to/your-repo/.agents/skills/data-product    # Codex and other agents
```

It needs Node 18 or newer, or Bun. Then ask your agent to "check our data contracts", "tell me what this change breaks" or "write a contract for the orders table". Or run it yourself:

```bash
node .claude/skills/data-product/scripts/data-product.mjs check .
```

```
contracts/orders.odcs.yaml:18:7 error [schema] schema[0].properties[2].logicalType: "varchar" is not one of: string, date, ...
products/orders.odps.yaml:21:5 error [missing-contract] outputPorts[0].contractId: No contract has the id 'orders-v2'. ...

FAIL: 2 error(s), 0 warning(s) in 14 x ODCS v3.1.0, 3 x Bitol ODPS v1.1.0.
```

## Rules of your company

Copy `templates/data-product-policy.yaml` to the root of your repository and change it. `check` finds it there by itself.

```yaml
rules:
  - id: column-classification
    for: column
    field: classification
    must: { enum: [public, internal, confidential, restricted] }
    why: Access is granted by classification.
  - id: public-columns
    for: column
    when: { product.visibility: public }
    field: classification
    must: { enum: [public] }
```

- `must` is a JSON Schema. A field that is missing breaks the rule, unless it says `optional: true`.
- A field that the standard does not have, such as `costCenter`, is looked up in `customProperties`.
- An exception needs a reason and a last day. After it, the finding is back.
- A mistake in the policy stops the check with exit code `2`. It never switches a rule off silently.

**One policy for many repositories:** keep it in a repository of its own, check that out next to yours, and add `--policy <file>`. The policy at the root applies in addition. A copy of `scripts/data-product.mjs` in the same place keeps the version of the check the same everywhere.

## What a change breaks

```bash
node .claude/skills/data-product/scripts/data-product.mjs compare --since origin/main
```

It compares your files, also those that are not committed, with the place where your branch left `origin/main`. Without Git, name two folders or files: `compare <old> <new>`.

```
contracts/orders.odcs.yaml:8:1 error [version-number] version: Contract 'orders' has 2 breaking change(s), but its version went from 1.4.0 to 1.5.0. Take them back, keep the old version next to the new one until its consumers have moved, or tell them and raise it to 2.0.0.
contracts/orders.odcs.yaml:43:5 error [breaking] schema[0].properties: Column 'orders.discount' is gone.
contracts/orders.odcs.yaml:67:9 error [breaking] schema[0].properties[1].required: Column 'orders.order_date' can now be empty.
contracts/orders.odcs.yaml:97:9 warning [unclear] schema[0].properties[5].transformLogic: Column 'orders.net' is calculated in another way, so its values can mean something else.

FAIL: 3 error(s), 1 warning(s) in ...
Contract 'orders' is used by fraud-scores (products/fraud.odps.yaml). They have to know about this change.
```

A change is **breaking** when the new contract allows something that the old one ruled out. This is also the rule of `datacontract breaking`, and the two agree on columns, types, keys, limits and quality rules. `compare` adds servers, service levels, output ports, version numbers and consumers. With a new major version, or a new minor one before `1.0.0`, breaking changes are warnings: they are announced. Contracts in status `draft` or `proposed` promise nothing yet.

## In CI

On GitHub, runners have Node, so these are all the steps:

```yaml
- uses: actions/checkout@v7
- name: Check data products
  run: node .claude/skills/data-product/scripts/data-product.mjs check .
- name: What does this pull request break?
  if: github.event_name == 'pull_request'
  run: |
    git fetch --depth=1 origin "$GITHUB_BASE_REF"
    node .claude/skills/data-product/scripts/data-product.mjs compare --since FETCH_HEAD
```

| Exit code | Meaning |
|---|---|
| `0` | No errors. With `--strict`, no warnings either. |
| `1` | Errors |
| `2` | Nothing to check was found, or the command or the policy is wrong. A moved folder does not pass unnoticed. |

**Findings next to the code.** `--sarif <file>` also writes a SARIF 2.1.0 report. Many platforms show it. On GitHub:

```yaml
- run: node .claude/skills/data-product/scripts/data-product.mjs check . --sarif data-product.sarif
- uses: github/codeql-action/upload-sarif@v4
  if: always()    # the step above fails when there are errors
  with: { sarif_file: data-product.sarif }
```

The job needs `permissions: { contents: read, security-events: write }`, and `actions: read` in a private repository. There, GitHub shows such reports only with GitHub Code Security.

**Old findings.** Record them once with `--baseline <file> --update-baseline`, and use `--baseline <file>` in CI. Only new findings fail then. Secrets are never ignored.

**Files in other repositories.** Check them out next to yours and add `--contracts <folder>`. They are used to resolve links and to find consumers, and are not checked.

**Files to leave out**, such as templates: `--exclude <path>`. Folders of agent skills (with a `SKILL.md`) are left out by themselves.

**Other tools:** `--json` prints the result.

## Safe to run

It reads the files you name, and writes only the baseline or report you ask for. No network, no environment variables, no code from the checked files. Only `compare --since` runs another program: `git`, to read the old version, which it keeps in a temporary folder while it runs. Secrets it finds are not printed.

## How it decides

- The schemas are unchanged copies of the published ones, built into the script. Their source, commit and checksum are in `schemas/official/SOURCES.json` of the SDD Forge repository.
- ODPI's 4.0 schema rejects the examples in its own documentation, so 4.0 files are checked with the 4.1 schema.
- `format` (such as `uri`) is a warning, because tools disagree on it.
- YAML that has to be guessed is an error: `? ` keys, custom tags, several documents in one file.
- When a product moves from one ODPS to the other, `compare` leaves out its status and the types of its ports, because the standards have other words for them.

## Update

Replace the folder with a newer one, and keep your policy: it is outside of it. `scripts/data-product.mjs` is generated; change `src/data-product/` in SDD Forge and run `bun run qa:bundle`.

License: MIT (`LICENSE`). The built-in schemas are Apache-2.0 (`licenses/`).
