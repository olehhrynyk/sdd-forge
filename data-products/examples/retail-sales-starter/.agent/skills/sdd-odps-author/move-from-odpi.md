# Moving a product from the Open Data Product Specification to Bitol ODPS

Both are called ODPS. The Specification (`product.details`, `opendataproducts.org`) describes a product together with its price, license and service levels. Bitol's Standard (`kind: DataProduct`) describes ownership and ports, and leaves the rest to the data contract. Move a product only when the person asks: other tools may read the old file.

| Specification | Goes to |
|---|---|
| `details.<lang>.productID`, `name`, `productVersion` | `id`, `name`, `version` |
| `details.<lang>.valueProposition`, `description` | `description.purpose`, `description.usage`, `description.limitations` |
| `details.<lang>.status` | `status`: `announcement`, `development`, `testing`, `acceptance` → `draft`; `production` → `active`; `sunset` → `deprecated` |
| `details.<lang>.visibility` | `customProperties`: `visibility` |
| `details.<lang>.type` | `type` has another meaning here (`sourceAligned`, `aggregate`, `consumerAligned`). Decide it again. |
| `details.<lang>.categories`, `tags`, `productSeries` | `tags` |
| `dataHolder` | `team.name`, `team.members` with `role: owner` and `role: steward` |
| `contract.id` | `contractId` of every output port |
| `dataAccess.<name>` | One entry in `outputPorts`. Its address goes to `servers` in the contract. |
| `license.name`, `license.url` | `customProperties`: `license`, `licenseUrl`. Limits on use go to `description.limitations`. |
| `SLA` | Contract: `slaProperties` |
| `dataQuality` | Contract: `quality` rules that can run. An objective without a rule becomes `type: text`. |
| `pricingPlans` | Contract: `price`. It holds one price; several plans need `customProperties` or their own contracts. |
| `productStrategy`, `paymentGateways`, other languages | No place in Bitol ODPS. Ask before leaving them out. |

The move is done when the check of both files passes and every value of the old file is in a new place or on a list of dropped values that the person has seen.
