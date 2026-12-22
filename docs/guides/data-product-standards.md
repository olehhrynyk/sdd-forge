# Data Product Standards

A data product here has two kinds of files:

| File | Standard | Says |
|---|---|---|
| `odps.yaml` | [Bitol Open Data Product Standard](https://bitol-io.github.io/open-data-product-standard/v1.1.0/) v1.1.0 | What the product is, who owns it, its output ports |
| `contracts/odcs/*.odcs.yaml` | [Open Data Contract Standard](https://bitol-io.github.io/open-data-contract-standard/v3.1.0/) v3.1.0 | What a port promises: columns, personal data, quality rules, service levels, servers |

An output port links to its contract with `contractId`. `/sdd-odps-author` writes both files, from the templates in `skills/packs/open-data-product/templates/`.

## Two standards are called ODPS

| | Bitol ODPS | ODPI ODPS |
|---|---|---|
| Full name | Open Data Product **Standard** | Open Data Product **Specification** |
| Looks like | `kind: DataProduct` | `product:` with `details:` |
| Strong in | Ports that link to ODCS contracts | Price, license, strategy, several languages |

New products use Bitol's, because it is made to go with ODCS. The checks recognise both, and never turn one into the other. To move a product, ask for it: `/sdd-odps-author` has the field map.

## Checks

```bash
bun src/cli.ts odps validate data-products/<domain>/<name>/odps.yaml   # `sdd odps validate` in your own repository
```

It checks, in this order:

1. **The official schemas**, for ODCS 3.0 to 3.2, Bitol ODPS 1.0 and 1.1, and ODPI ODPS 4.0 and 4.1. ODPI's published 4.0 schema rejects the examples in its own documentation, so 4.0 files are checked with the 4.1 schema.
2. **The links**: every `contractId` leads to a contract, no contract or port is there twice.
3. **SDD rules**, marked as such in the output. They are ours, not the standard's: an owner, a visibility, a license, a type for every column, and no personal data in a public product. The approval gates depend on them.

The same command runs in the spec and review gatekeepers and in the Factory.

**A file that passed before now fails?** Earlier versions compared files with a schema of our own that differed from the standards. The usual fixes:

| Message | Fix |
|---|---|
| `'quality' is not a field of the standard here` | Move each rule to the table (`schema[].quality`) or column (`properties[].quality`) it is about, and drop `arguments.property`. |
| `"validity" is not one of ...` | The ODCS word is `conformity`. |
| `"sqlite" is not one of ...` | Use `type: custom` with `path`. |
| `"rowCountMatch" is not one of ...` | Write it as a rule with `type: sql`. |
| `must be text, but 1.0 without quotes is not` | Put the value in quotes. |

## In other repositories

`skills/standalone/data-product/` is the same check as a skill in one folder, for repositories without SDD Forge. It runs on Node 18+ or Bun and needs no packages. It reports what the standards say and leaves out the SDD rules. Its [README](../../skills/standalone/data-product/README.md) covers installation, CI and baselines for old findings.

## Updating the official schemas

`schemas/official/` has unchanged copies, with the commit and checksum of each in `SOURCES.json`. Bitol corrects the schema of a released version in place, so what is valid can change:

```bash
bun scripts/sync-standards.ts             # are the copies unchanged? (offline, also part of the tests)
bun scripts/sync-standards.ts --upgrade   # take the newest published files, then read the diff
bun run qa:bundle                         # build them into the standalone skill
```
