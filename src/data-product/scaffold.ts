/** The first `odps.yaml` and data contract of a new product. Both are valid and meant to be edited. */

export interface ScaffoldOptions {
  domain: string;
  name: string;
  title: string;
  purpose: string;
  table: string;
  owner: string;
  steward: string;
  /** The SQLite file of a local product. Without it, the team fills in its platform. */
  sqlitePath?: string;
}

export const productIdOf = (domain: string, name: string): string => `${domain}-${name}-v1`;
export const contractIdOf = (domain: string, name: string): string => `odcs-${domain}-${name}-001`;

/** Any text as a YAML value. A JSON string is a valid YAML string. */
const q = (text: string): string => JSON.stringify(text);

export function renderProduct(o: ScaffoldOptions): string {
  return `# Bitol Open Data Product Standard: https://bitol-io.github.io/open-data-product-standard/v1.1.0/
apiVersion: v1.1.0
kind: DataProduct

id: ${q(productIdOf(o.domain, o.name))}
name: ${q(o.title)}
version: 0.1.0
status: draft
domain: ${q(o.domain)}
type: consumerAligned

description:
  purpose: ${q(o.purpose)}

customProperties:
  - property: visibility
    value: internal
  - property: license
    value: Internal-Data-License

outputPorts:
  - name: ${q(o.table)}
    version: 0.1.0
    type: table
    contractId: ${q(contractIdOf(o.domain, o.name))}

team:
  name: ${q(`${o.domain} Domain Team`)}
  members:
    - username: ${q(o.owner)}
      role: owner
    - username: ${q(o.steward)}
      role: steward
`;
}

export function renderContract(o: ScaffoldOptions): string {
  const server = o.sqlitePath
    ? `  # ODCS has no server type for SQLite, so it is custom.
  - server: local-sqlite
    type: custom
    environment: local
    path: ${q(o.sqlitePath)}`
    : `  - server: warehouse
    type: custom
    environment: staging
    description: Set the type and address of your platform here.`;
  return `# Open Data Contract Standard: https://bitol-io.github.io/open-data-contract-standard/v3.1.0/
apiVersion: v3.1.0
kind: DataContract

id: ${q(contractIdOf(o.domain, o.name))}
name: ${q(o.table)}
version: 0.1.0
status: draft
domain: ${q(o.domain)}

description:
  purpose: ${q(o.purpose)}

servers:
${server}

schema:
  - name: ${q(o.table)}
    logicalType: object
    physicalType: table
    properties:
      - name: record_id
        logicalType: string
        physicalType: TEXT
        primaryKey: true
        primaryKeyPosition: 1
        required: true
        unique: true
        classification: internal
        quality:
          - metric: nullValues
            dimension: completeness
            mustBe: 0
            severity: error
          - metric: duplicateValues
            dimension: uniqueness
            mustBe: 0
            severity: error
      - name: as_of_date
        logicalType: date
        physicalType: TEXT
        required: true
        classification: internal

slaProperties:
  - property: availability
    value: 99.5
    unit: percent
  - property: latency
    value: 1440
    unit: minutes
`;
}
