# `data-product`: check data products and data contracts

A skill for coding agents, and a command for CI. It checks:

- every data contract ([ODCS](https://bitol-io.github.io/open-data-contract-standard/latest/) 3.0 to 3.2) and data product ([Bitol ODPS](https://bitol-io.github.io/open-data-product-standard/latest/) 1.0 and 1.1, [ODPI ODPS](https://opendataproducts.org/) 4.0 and 4.1) against its **official schema**
- the **links** between them: a port whose contract does not exist, two contracts with the same id
- what makes tools **read a file differently**: duplicate keys, tabs, a plain `NO` or `12:30`
- **secrets** in the files

It does not connect to databases, compare versions of a contract, or publish anything.

## Install

Copy this folder. There is nothing to install with it.

```bash
cp -R data-product /path/to/your-repo/.claude/skills/data-product    # Claude Code
cp -R data-product /path/to/your-repo/.agents/skills/data-product    # Codex and other agents
```

It needs Node 18 or newer, or Bun. Then ask your agent to "check our data contracts", or run it yourself:

```bash
node .claude/skills/data-product/scripts/data-product.mjs check .
```

```
contracts/orders.odcs.yaml:18:7 error [schema] schema[0].properties[2].logicalType: "varchar" is not one of: string, date, ...
products/orders.odps.yaml:21:5 error [missing-contract] outputPorts[0].contractId: No contract has the id 'orders-v2'. ...

FAIL: 2 error(s), 0 warning(s) in 14 x ODCS v3.1.0, 3 x Bitol ODPS v1.1.0.
```

## In CI

GitHub's runners have Node, so this is the whole step:

```yaml
- run: node .claude/skills/data-product/scripts/data-product.mjs check .
```

| Exit code | Meaning |
|---|---|
| `0` | No errors. With `--strict`, no warnings either. |
| `1` | Errors |
| `2` | Nothing to check was found, or the command is wrong. A moved folder does not pass unnoticed. |

`--json` prints the result for other tools.

**Old findings.** Record them once with `--baseline <file> --update-baseline`, and use `--baseline <file>` in CI. Only new findings fail then. Secrets are never ignored.

**Contracts in another repository.** Check it out next to yours and add `--contracts <folder>`. Those files are used to find contracts and are not checked.

**Files to leave out**, such as templates: `--exclude <path>`.

## Safe to run

It reads the files you name, and writes only the baseline you ask for. No network, no environment variables, no code from the checked files. Secrets it finds are not printed.

## How it decides

- The schemas are unchanged copies of the published ones, built into the script. Their source, commit and checksum are in `schemas/official/SOURCES.json` of the SDD Forge repository.
- ODPI's 4.0 schema rejects the examples in its own documentation, so 4.0 files are checked with the 4.1 schema.
- `format` (such as `uri`) is a warning, because tools disagree on it.
- YAML that has to be guessed is an error: `? ` keys, custom tags, several documents in one file.

## Update

Replace the folder with a newer one. `scripts/data-product.mjs` is generated; change `src/data-product/` in SDD Forge and run `bun run qa:bundle`.

License: MIT (`LICENSE`). The built-in schemas are Apache-2.0 (`licenses/`).
