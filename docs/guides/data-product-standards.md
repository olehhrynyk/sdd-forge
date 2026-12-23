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
2. **The links**: every `contractId` leads to a contract, no contract, port, table or column is there twice, and every quality rule is where a tool can run it.
3. **SDD rules**, marked as such in the output. They are ours, not the standard's: an owner, a visibility, a license, a type for every column, no personal data in a public product, and no `TODO` left. The approval gates depend on them. They are in [`policy.yaml`](../../skills/packs/open-data-product/policy.yaml) of the pack.
4. **Company rules**, when the repository has a `data-product-policy.yaml`.

The same command runs in the spec and review gatekeepers and in the Factory.

**A file that passed before now fails?** Earlier versions compared files with a schema of our own that differed from the standards. The usual fixes:

| Message | Fix |
|---|---|
| `'quality' is not a field of the standard here` | Move each rule to the table (`schema[].quality`) or column (`properties[].quality`) it is about, and drop `arguments.property`. |
| `"validity" is not one of ...` | The ODCS word is `conformity`. |
| `"sqlite" is not one of ...` | Use `type: custom` with `path`. |
| `"rowCountMatch" is not one of ...` | Write it as a rule with `type: sql`. |
| `must be text, but 1.0 without quotes is not` | Put the value in quotes. |

## Rules of your company

Copy `skills/packs/open-data-product/templates/data-product-policy.yaml` to the root of the repository and change it. The comments in it explain the format: each rule names what it looks at, a field, and what the value must be, as a JSON Schema.

```yaml
- id: column-classification
  for: column
  field: classification
  must: { enum: [public, internal, confidential, restricted] }
  why: Access is granted by classification.
```

The rules apply to every product of the repository, in the gates and in the Factory, on top of the SDD rules. A field that is missing breaks its rule unless the rule is `optional`. Exceptions need a reason and a last day. A mistake in the file blocks, so a typo cannot switch a rule off.

## What a change breaks

```bash
bun src/cli.ts odps compare --since main      # `sdd odps compare` in your own repository
```

It compares your files with the place where your branch left `main`. `odps compare <old> <new>` takes two folders or files instead.

| Finding | Meaning |
|---|---|
| `breaking` | The new version allows something that the old one ruled out: a column is gone, a value may be empty, a limit is looser, a server moved. An error, or a warning when the major version went up. |
| `unclear` | A person has to judge it: another calculation, grain, classification or price. |
| `version-number` | The version does not fit the changes. |

It also names the products that use a changed contract; add those of other teams with `--contracts <folder>`. For columns, types, keys, limits and quality rules it follows the same principle as `datacontract breaking` of the Data Contract CLI. `src/data-product/compare.ts` has the rules.

## In other repositories

`skills/standalone/data-product/` has the same check, policy and comparison as a skill in one folder, for repositories without SDD Forge, and guides an agent in writing a new contract. It runs on Node 18+ or Bun and needs no packages. It leaves out the SDD rules. Its [README](../../skills/standalone/data-product/README.md) covers installation, CI, SARIF reports for code scanning, and baselines for old findings.

## Updating the official schemas

`schemas/official/` has unchanged copies, with the commit and checksum of each in `SOURCES.json`. Bitol corrects the schema of a released version in place, so what is valid can change:

```bash
bun scripts/sync-standards.ts             # are the copies unchanged? (offline, also part of the tests)
bun scripts/sync-standards.ts --upgrade   # take the newest published files, then read the diff
bun run qa:bundle                         # build them into the standalone skill
```
