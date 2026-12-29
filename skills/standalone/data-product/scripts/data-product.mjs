#!/usr/bin/env node
// GENERATED STANDALONE SKILL BUNDLE (IMP-022) — DO NOT HAND-EDIT.
// Rebuild & verify with: bun run qa:bundle && bun run qa:bundle:check
// source-sha256: 9b2a18313b21653b52cd34a1b372beaea3bfaea0d31e3d6fb4f689e3157ed031
// body-sha256: 3a969e068386096b317699cf0eb7a4c4a329080067af665da6a227b740a0afc0
// bun-version: 1.3.14
// src/data-product/command.ts
import fs5 from "node:fs";
import path6 from "node:path";

// src/data-product/check.ts
import fs from "node:fs";
import path from "node:path";

// src/secret-patterns.ts
var SECRET_PATTERNS = [
  { id: "anthropic-api-key", label: "Anthropic API key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: "openai-api-key", label: "OpenAI API key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: "github-pat", label: "GitHub token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { id: "gitlab-pat", label: "GitLab token", regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { id: "aws-access-key", label: "AWS Access Key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "gcp-api-key", label: "Google/GCP API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "slack-token", label: "Slack token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { id: "stripe-live-key", label: "Stripe live secret key", regex: /\bsk_live_[0-9a-zA-Z]{24,}\b/ },
  {
    id: "private-key-block",
    label: "Private cryptographic key block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/
  },
  {
    id: "db-url-with-password",
    label: "Database URL with embedded password",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:(?!replace|placeholder|changeme|example|password|\$\{)[^@\s]{6,}@/i
  }
];

// src/data-product/contract.ts
var asObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
var asText = (v) => v === undefined || v === null || typeof v === "object" ? undefined : String(v);
var entriesOf = (v) => Array.isArray(v) ? v.flatMap((raw, index) => typeof raw === "object" && raw !== null && !Array.isArray(raw) ? [{ raw, index }] : []) : [];
function readColumns(list, path, parent) {
  return entriesOf(list).flatMap(({ raw, index }) => {
    const name = asText(raw.name) ?? `#${index + 1}`;
    const column = { name: parent ? `${parent.name}.${name}` : name, physicalName: asText(raw.physicalName) ?? name, raw, path: [...path, index], parent };
    return [column, ...readInner(column)];
  });
}
function readInner(parent) {
  const map = asObject(parent.raw.map);
  const parts = [
    { inner: parent.raw.items, at: ["items"], suffix: "[]" },
    { inner: map.key, at: ["map", "key"], suffix: "{key}" },
    { inner: map.value, at: ["map", "value"], suffix: "{value}" }
  ].flatMap(({ inner, at, suffix }) => {
    const raw = asObject(inner);
    if (Object.keys(raw).length === 0)
      return [];
    const column = { name: `${parent.name}${suffix}`, physicalName: suffix, raw, path: [...parent.path, ...at], parent };
    return [column, ...readInner(column)];
  });
  return [...readColumns(parent.raw.properties, [...parent.path, "properties"], parent), ...parts];
}
function readTables(doc) {
  return entriesOf(doc.schema).map(({ raw, index }) => {
    const name = asText(raw.name) ?? `#${index + 1}`;
    const path = ["schema", index];
    return { name, physicalName: asText(raw.physicalName) ?? name, raw, path, columns: readColumns(raw.properties, [...path, "properties"]) };
  });
}
function ownerOf(doc) {
  const members = entriesOf(Array.isArray(doc.team) ? doc.team : asObject(doc.team).members);
  const owner = members.find(({ raw }) => /owner/i.test(asText(raw.role) ?? ""))?.raw;
  return asText(owner?.username) ?? asText(owner?.name) ?? asText(asObject(doc.team).name);
}

// src/data-product/product.ts
var list = (v) => Array.isArray(v) ? v.map(asObject) : [];
function customProperty(holder, name) {
  return asText(list(asObject(holder).customProperties).find((p) => p.property === name)?.value);
}
function readBitol(doc) {
  const outputs = list(doc.outputPorts);
  const description = asObject(doc.description);
  return {
    standard: "odps-bitol",
    specVersion: asText(doc.apiVersion) ?? "",
    id: asText(doc.id),
    name: asText(doc.name),
    version: asText(doc.version),
    description: [description.purpose, description.usage].map(asText).filter(Boolean).join(" ") || undefined,
    status: asText(doc.status),
    visibility: customProperty(doc, "visibility"),
    owner: ownerOf(doc),
    license: customProperty(doc, "license"),
    licenseUrl: customProperty(doc, "licenseUrl"),
    outputPorts: outputs.map((port, i) => ({
      name: asText(port.name) ?? `#${i + 1}`,
      version: asText(port.version),
      type: asText(port.type),
      format: customProperty(port, "format"),
      contractId: asText(port.contractId),
      path: ["outputPorts", i]
    })),
    inputs: [
      ...list(doc.inputPorts).map((port, i) => ({ contractId: asText(port.contractId), path: ["inputPorts", i, "contractId"] })),
      ...outputs.flatMap((port, i) => list(port.inputContracts).map((input, j) => ({
        contractId: asText(input.id),
        version: asText(input.version),
        path: ["outputPorts", i, "inputContracts", j]
      })))
    ]
  };
}
function readOdpi(doc) {
  const product = asObject(doc.product);
  const languages = asObject(product.details);
  const language = "en" in languages ? "en" : Object.keys(languages)[0];
  const details = asObject(language && languages[language]);
  const holder = asObject(product.dataHolder);
  const contract = asObject(product.contract);
  const license = asObject(product.license);
  const location = asText(contract.contractURL) ?? asText(contract.$ref);
  return {
    standard: "odps-odpi",
    specVersion: asText(doc.version) ?? "",
    id: asText(details.productID),
    name: asText(details.name),
    version: asText(details.productVersion),
    description: asText(details.description),
    status: asText(details.status),
    visibility: asText(details.visibility),
    owner: asText(holder.owner) ?? asText(holder.organization) ?? asText(asObject(Object.values(holder)[0]).legalName),
    license: asText(license.name) ?? asText(asObject(license.scope).definition),
    licenseUrl: asText(license.url),
    outputPorts: Object.entries(asObject(product.dataAccess)).map(([name, port]) => ({
      name,
      type: asText(asObject(port).outputPortType),
      format: asText(asObject(port).format),
      contractId: asText(contract.id),
      path: ["product", "dataAccess", name]
    })),
    inputs: [],
    ...product.contract ? { contract: { contractId: asText(contract.id), location, path: ["product", "contract", ...contract.contractURL ? ["contractURL"] : []] } } : {}
  };
}
function readDataProduct(doc) {
  const d = asObject(doc);
  if (d.kind === "DataProduct")
    return readBitol(d);
  if ("details" in asObject(d.product))
    return readOdpi(d);
  return;
}
// schemas/official/odcs-v3.0.2.json
var odcs_v3_0_2_default = {
  $schema: "https://json-schema.org/draft/2019-09/schema",
  title: "Open Data Contract Standard (ODCS)",
  description: "An open data contract specification to establish agreement between data producers and consumers.",
  type: "object",
  properties: {
    version: {
      type: "string",
      description: "Current version of the data contract."
    },
    kind: {
      type: "string",
      default: "DataContract",
      description: "The kind of file this is. Valid value is `DataContract`.",
      enum: ["DataContract"]
    },
    apiVersion: {
      type: "string",
      default: "v3.0.2",
      description: "Version of the standard used to build data contract. Default value is v3.0.2.",
      enum: ["v3.0.2", "v3.0.1", "v3.0.0", "v2.2.2", "v2.2.1", "v2.2.0"]
    },
    id: {
      type: "string",
      description: "A unique identifier used to reduce the risk of dataset name collisions, such as a UUID."
    },
    name: {
      type: "string",
      description: "Name of the data contract."
    },
    tenant: {
      type: "string",
      description: "Indicates the property the data is primarily associated with. Value is case insensitive."
    },
    tags: {
      $ref: "#/$defs/Tags"
    },
    status: {
      type: "string",
      description: "Current status of the dataset.",
      examples: [
        "proposed",
        "draft",
        "active",
        "deprecated",
        "retired"
      ]
    },
    servers: {
      type: "array",
      description: "List of servers where the datasets reside.",
      items: {
        $ref: "#/$defs/Server"
      }
    },
    dataProduct: {
      type: "string",
      description: "The name of the data product."
    },
    description: {
      type: "object",
      description: "High level description of the dataset.",
      properties: {
        usage: {
          type: "string",
          description: "Intended usage of the dataset."
        },
        purpose: {
          type: "string",
          description: "Purpose of the dataset."
        },
        limitations: {
          type: "string",
          description: "Limitations of the dataset."
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      }
    },
    domain: {
      type: "string",
      description: "Name of the logical data domain.",
      examples: ["imdb_ds_aggregate", "receiver_profile_out", "transaction_profile_out"]
    },
    schema: {
      type: "array",
      description: "A list of elements within the schema to be cataloged.",
      items: {
        $ref: "#/$defs/SchemaObject"
      }
    },
    support: {
      $ref: "#/$defs/Support"
    },
    price: {
      $ref: "#/$defs/Pricing"
    },
    team: {
      type: "array",
      items: {
        $ref: "#/$defs/Team"
      }
    },
    roles: {
      type: "array",
      description: "A list of roles that will provide user access to the dataset.",
      items: {
        $ref: "#/$defs/Role"
      }
    },
    slaDefaultElement: {
      type: "string",
      description: "Element (using the element path notation) to do the checks on."
    },
    slaProperties: {
      type: "array",
      description: "A list of key/value pairs for SLA specific properties. There is no limit on the type of properties (more details to come).",
      items: {
        $ref: "#/$defs/ServiceLevelAgreementProperty"
      }
    },
    authoritativeDefinitions: {
      $ref: "#/$defs/AuthoritativeDefinitions"
    },
    customProperties: {
      $ref: "#/$defs/CustomProperties"
    },
    contractCreatedTs: {
      type: "string",
      format: "date-time",
      description: "Timestamp in UTC of when the data contract was created."
    }
  },
  required: ["version", "apiVersion", "kind", "id", "status"],
  additionalProperties: false,
  $defs: {
    Server: {
      type: "object",
      description: "Data source details of where data is physically stored.",
      properties: {
        server: {
          type: "string",
          description: "Identifier of the server."
        },
        type: {
          type: "string",
          description: "Type of the server.",
          enum: [
            "api",
            "athena",
            "azure",
            "bigquery",
            "clickhouse",
            "databricks",
            "denodo",
            "dremio",
            "duckdb",
            "glue",
            "cloudsql",
            "db2",
            "informix",
            "kafka",
            "kinesis",
            "local",
            "mysql",
            "oracle",
            "postgresql",
            "postgres",
            "presto",
            "pubsub",
            "redshift",
            "s3",
            "sftp",
            "snowflake",
            "sqlserver",
            "synapse",
            "trino",
            "vertica",
            "custom"
          ]
        },
        description: {
          type: "string",
          description: "Description of the server."
        },
        environment: {
          type: "string",
          description: "Environment of the server.",
          examples: ["prod", "preprod", "dev", "uat"]
        },
        roles: {
          type: "array",
          description: "List of roles that have access to the server.",
          items: {
            $ref: "#/$defs/Role"
          }
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "api"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ApiServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "athena"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/AthenaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "azure"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/AzureServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "bigquery"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/BigQueryServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "clickhouse"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ClickHouseServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "databricks"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DatabricksServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "denodo"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DenodoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "dremio"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DremioServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "duckdb"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DuckdbServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "glue"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/GlueServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "cloudsql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/GoogleCloudSqlServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "db2"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/IBMDB2Server"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "informix"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/InformixServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "custom"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/CustomServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "kafka"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/KafkaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "kinesis"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/KinesisServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "local"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/LocalServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "mysql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/MySqlServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "oracle"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/OracleServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "postgresql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PostgresServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "postgres"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PostgresServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "presto"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PrestoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "pubsub"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PubSubServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "redshift"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/RedshiftServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "s3"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/S3Server"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sftp"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SftpServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "snowflake"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SnowflakeServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sqlserver"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SqlserverServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "synapse"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SynapseServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "trino"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/TrinoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "vertica"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/VerticaServer"
          }
        }
      ],
      required: ["server", "type"]
    },
    ServerSource: {
      ApiServer: {
        type: "object",
        title: "AthenaServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "The url to the API.",
            examples: [
              "https://api.example.com/v1"
            ]
          }
        },
        required: [
          "location"
        ]
      },
      AthenaServer: {
        type: "object",
        title: "AthenaServer",
        properties: {
          stagingDir: {
            type: "string",
            format: "uri",
            description: "Amazon Athena automatically stores query results and metadata information for each query that runs in a query result location that you can specify in Amazon S3.",
            examples: [
              "s3://my_storage_account_name/my_container/path"
            ]
          },
          schema: {
            type: "string",
            description: "Identify the schema in the data source in which your tables exist."
          },
          catalog: {
            type: "string",
            description: "Identify the name of the Data Source, also referred to as a Catalog.",
            default: "awsdatacatalog"
          },
          regionName: {
            type: "string",
            description: "The region your AWS account uses.",
            examples: ["eu-west-1"]
          }
        },
        required: [
          "stagingDir",
          "schema"
        ]
      },
      AzureServer: {
        type: "object",
        title: "AzureServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "Fully qualified path to Azure Blob Storage or Azure Data Lake Storage (ADLS), supports globs.",
            examples: [
              "az://my_storage_account_name.blob.core.windows.net/my_container/path/*.parquet",
              "abfss://my_storage_account_name.dfs.core.windows.net/my_container_name/path/*.parquet"
            ]
          },
          format: {
            type: "string",
            enum: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          delimiter: {
            type: "string",
            enum: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location",
          "format"
        ]
      },
      BigQueryServer: {
        type: "object",
        title: "BigQueryServer",
        properties: {
          project: {
            type: "string",
            description: "The GCP project name."
          },
          dataset: {
            type: "string",
            description: "The GCP dataset name."
          }
        },
        required: [
          "project",
          "dataset"
        ]
      },
      ClickHouseServer: {
        type: "object",
        title: "ClickHouseServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the ClickHouse server."
          },
          port: {
            type: "integer",
            description: "The port to the ClickHouse server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      DatabricksServer: {
        type: "object",
        title: "DatabricksServer",
        properties: {
          host: {
            type: "string",
            description: "The Databricks host",
            examples: [
              "dbc-abcdefgh-1234.cloud.databricks.com"
            ]
          },
          catalog: {
            type: "string",
            description: "The name of the Hive or Unity catalog"
          },
          schema: {
            type: "string",
            description: "The schema name in the catalog"
          }
        },
        required: [
          "catalog",
          "schema"
        ]
      },
      DenodoServer: {
        type: "object",
        title: "DenodoServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Denodo server."
          },
          port: {
            type: "integer",
            description: "The port of the Denodo server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port"
        ]
      },
      DremioServer: {
        type: "object",
        title: "DremioServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Dremio server."
          },
          port: {
            type: "integer",
            description: "The port of the Dremio server."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port"
        ]
      },
      DuckdbServer: {
        type: "object",
        title: "DuckdbServer",
        properties: {
          database: {
            type: "string",
            description: "Path to duckdb database file."
          },
          schema: {
            type: "integer",
            description: "The name of the schema."
          }
        },
        required: [
          "database"
        ]
      },
      GlueServer: {
        type: "object",
        title: "GlueServer",
        properties: {
          account: {
            type: "string",
            description: "The AWS Glue account",
            examples: [
              "1234-5678-9012"
            ]
          },
          database: {
            type: "string",
            description: "The AWS Glue database name",
            examples: [
              "my_database"
            ]
          },
          location: {
            type: "string",
            format: "uri",
            description: "The AWS S3 path. Must be in the form of a URL.",
            examples: [
              "s3://datacontract-example-orders-latest/data/{model}"
            ]
          },
          format: {
            type: "string",
            description: "The format of the files",
            examples: [
              "parquet",
              "csv",
              "json",
              "delta"
            ]
          }
        },
        required: [
          "account",
          "database"
        ]
      },
      GoogleCloudSqlServer: {
        type: "object",
        title: "GoogleCloudSqlServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Google Cloud Sql server."
          },
          port: {
            type: "integer",
            description: "The port of the Google Cloud Sql server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      },
      IBMDB2Server: {
        type: "object",
        title: "IBMDB2Server",
        properties: {
          host: {
            type: "string",
            description: "The host of the IBM DB2 server."
          },
          port: {
            type: "integer",
            description: "The port of the IBM DB2 server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      InformixServer: {
        type: "object",
        title: "InformixServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Informix server. "
          },
          port: {
            type: "integer",
            description: "The port to the Informix server. Defaults to 9088."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "database"
        ]
      },
      CustomServer: {
        type: "object",
        title: "CustomServer",
        properties: {
          account: {
            type: "string",
            description: "Account used by the server."
          },
          catalog: {
            type: "string",
            description: "Name of the catalog."
          },
          database: {
            type: "string",
            description: "Name of the database."
          },
          dataset: {
            type: "string",
            description: "Name of the dataset."
          },
          delimiter: {
            type: "string",
            description: "Delimiter."
          },
          endpointUrl: {
            type: "string",
            description: "Server endpoint.",
            format: "uri"
          },
          format: {
            type: "string",
            description: "File format."
          },
          host: {
            type: "string",
            description: "Host name or IP address."
          },
          location: {
            type: "string",
            description: "A URL to a location.",
            format: "uri"
          },
          path: {
            type: "string",
            description: "Relative or absolute path to the data file(s)."
          },
          port: {
            type: "integer",
            description: "Port to the server. No default value is assumed for custom servers."
          },
          project: {
            type: "string",
            description: "Project name."
          },
          region: {
            type: "string",
            description: "Cloud region."
          },
          regionName: {
            type: "string",
            description: "Region name."
          },
          schema: {
            type: "string",
            description: "Name of the schema."
          },
          serviceName: {
            type: "string",
            description: "Name of the service."
          },
          stagingDir: {
            type: "string",
            description: "Staging directory."
          },
          warehouse: {
            type: "string",
            description: "Name of the cluster or warehouse."
          }
        }
      },
      KafkaServer: {
        type: "object",
        title: "KafkaServer",
        description: "Kafka Server",
        properties: {
          host: {
            type: "string",
            description: "The bootstrap server of the kafka cluster."
          },
          format: {
            type: "string",
            description: "The format of the messages.",
            examples: ["json", "avro", "protobuf", "xml"],
            default: "json"
          }
        },
        required: [
          "host"
        ]
      },
      KinesisServer: {
        type: "object",
        title: "KinesisDataStreamsServer",
        description: "Kinesis Data Streams Server",
        properties: {
          region: {
            type: "string",
            description: "AWS region.",
            examples: [
              "eu-west-1"
            ]
          },
          format: {
            type: "string",
            description: "The format of the record",
            examples: [
              "json",
              "avro",
              "protobuf"
            ]
          }
        }
      },
      LocalServer: {
        type: "object",
        title: "LocalServer",
        properties: {
          path: {
            type: "string",
            description: "The relative or absolute path to the data file(s).",
            examples: [
              "./folder/data.parquet",
              "./folder/*.parquet"
            ]
          },
          format: {
            type: "string",
            description: "The format of the file(s)",
            examples: [
              "json",
              "parquet",
              "delta",
              "csv"
            ]
          }
        },
        required: [
          "path",
          "format"
        ]
      },
      MySqlServer: {
        type: "object",
        title: "MySqlServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the MySql server."
          },
          port: {
            type: "integer",
            description: "The port of the MySql server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      OracleServer: {
        type: "object",
        title: "OracleServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the oracle server",
            examples: [
              "localhost"
            ]
          },
          port: {
            type: "integer",
            description: "The port to the oracle server.",
            examples: [
              1523
            ]
          },
          serviceName: {
            type: "string",
            description: "The name of the service.",
            examples: [
              "service"
            ]
          }
        },
        required: [
          "host",
          "port",
          "serviceName"
        ]
      },
      PostgresServer: {
        type: "object",
        title: "PostgresServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Postgres server"
          },
          port: {
            type: "integer",
            description: "The port to the Postgres server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      },
      PrestoServer: {
        type: "object",
        title: "PrestoServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Presto server",
            examples: [
              "localhost:8080"
            ]
          },
          catalog: {
            type: "string",
            description: "The name of the catalog.",
            examples: [
              "postgres"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema.",
            examples: [
              "public"
            ]
          }
        },
        required: [
          "host"
        ]
      },
      PubSubServer: {
        type: "object",
        title: "PubSubServer",
        properties: {
          project: {
            type: "string",
            description: "The GCP project name."
          }
        },
        required: [
          "project"
        ]
      },
      RedshiftServer: {
        type: "object",
        title: "RedshiftServer",
        properties: {
          host: {
            type: "string",
            description: "An optional string describing the server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          },
          region: {
            type: "string",
            description: "AWS region of Redshift server.",
            examples: ["us-east-1"]
          },
          account: {
            type: "string",
            description: "The account used by the server."
          }
        },
        required: [
          "database",
          "schema"
        ]
      },
      S3Server: {
        type: "object",
        title: "S3Server",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "S3 URL, starting with `s3://`",
            examples: [
              "s3://datacontract-example-orders-latest/data/{model}/*.json"
            ]
          },
          endpointUrl: {
            type: "string",
            format: "uri",
            description: "The server endpoint for S3-compatible servers.",
            examples: ["https://minio.example.com"]
          },
          format: {
            type: "string",
            enum: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          delimiter: {
            type: "string",
            enum: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location"
        ]
      },
      SftpServer: {
        type: "object",
        title: "SftpServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            pattern: "^sftp://.*",
            description: "SFTP URL, starting with `sftp://`",
            examples: [
              "sftp://123.123.12.123/{model}/*.json"
            ]
          },
          format: {
            type: "string",
            enum: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          delimiter: {
            type: "string",
            enum: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location"
        ]
      },
      SnowflakeServer: {
        type: "object",
        title: "SnowflakeServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Snowflake server"
          },
          port: {
            type: "integer",
            description: "The port to the Snowflake server."
          },
          account: {
            type: "string",
            description: "The Snowflake account used by the server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          },
          warehouse: {
            type: "string",
            description: "The name of the cluster of resources that is a Snowflake virtual warehouse."
          }
        },
        required: [
          "account",
          "database",
          "schema"
        ]
      },
      SqlserverServer: {
        type: "object",
        title: "SqlserverServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the database server",
            examples: [
              "localhost"
            ]
          },
          port: {
            type: "integer",
            description: "The port to the database server.",
            default: 1433,
            examples: [
              1433
            ]
          },
          database: {
            type: "string",
            description: "The name of the database.",
            examples: [
              "database"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database.",
            examples: [
              "dbo"
            ]
          }
        },
        required: [
          "host",
          "database",
          "schema"
        ]
      },
      SynapseServer: {
        type: "object",
        title: "SynapseServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Synapse server."
          },
          port: {
            type: "integer",
            description: "The port of the Synapse server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      TrinoServer: {
        type: "object",
        title: "TrinoServer",
        properties: {
          host: {
            type: "string",
            description: "The Trino host URL.",
            examples: [
              "localhost"
            ]
          },
          port: {
            type: "integer",
            description: "The Trino port."
          },
          catalog: {
            type: "string",
            description: "The name of the catalog.",
            examples: [
              "hive"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database.",
            examples: [
              "my_schema"
            ]
          }
        },
        required: [
          "host",
          "port",
          "catalog",
          "schema"
        ]
      },
      VerticaServer: {
        type: "object",
        title: "VerticaServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Vertica server."
          },
          port: {
            type: "integer",
            description: "The port of the Vertica server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      }
    },
    SchemaElement: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name of the element."
        },
        physicalType: {
          type: "string",
          description: "The physical element data type in the data source.",
          examples: ["table", "view", "topic", "file"]
        },
        description: {
          type: "string",
          description: "Description of the element."
        },
        businessName: {
          type: "string",
          description: "The business name of the element."
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      }
    },
    SchemaObject: {
      type: "object",
      properties: {
        logicalType: {
          type: "string",
          description: "The logical element data type.",
          enum: ["object"]
        },
        physicalName: {
          type: "string",
          description: "Physical name.",
          examples: ["table_1_2_0"]
        },
        dataGranularityDescription: {
          type: "string",
          description: "Granular level of the data in the object.",
          examples: ["Aggregation by country"]
        },
        properties: {
          type: "array",
          description: "A list of properties for the object.",
          items: {
            $ref: "#/$defs/SchemaProperty"
          }
        },
        quality: {
          $ref: "#/$defs/DataQualityChecks"
        }
      },
      allOf: [
        {
          $ref: "#/$defs/SchemaElement"
        }
      ],
      required: ["name"],
      unevaluatedProperties: false
    },
    SchemaBaseProperty: {
      type: "object",
      properties: {
        primaryKey: {
          type: "boolean",
          description: "Boolean value specifying whether the element is primary or not. Default is false."
        },
        primaryKeyPosition: {
          type: "integer",
          default: -1,
          description: "If element is a primary key, the position of the primary key element. Starts from 1. Example of `account_id, name` being primary key columns, `account_id` has primaryKeyPosition 1 and `name` primaryKeyPosition 2. Default to -1."
        },
        logicalType: {
          type: "string",
          description: "The logical element data type.",
          enum: ["string", "date", "number", "integer", "object", "array", "boolean"]
        },
        logicalTypeOptions: {
          type: "object",
          description: "Additional optional metadata to describe the logical type."
        },
        physicalType: {
          type: "string",
          description: "The physical element data type in the data source. For example, VARCHAR(2), DOUBLE, INT."
        },
        physicalName: {
          type: "string",
          description: "Physical name.",
          examples: ["col_str_a"]
        },
        required: {
          type: "boolean",
          default: false,
          description: "Indicates if the element may contain Null values; possible values are true and false. Default is false."
        },
        unique: {
          type: "boolean",
          default: false,
          description: "Indicates if the element contains unique values; possible values are true and false. Default is false."
        },
        partitioned: {
          type: "boolean",
          default: false,
          description: "Indicates if the element is partitioned; possible values are true and false."
        },
        partitionKeyPosition: {
          type: "integer",
          default: -1,
          description: "If element is used for partitioning, the position of the partition element. Starts from 1. Example of `country, year` being partition columns, `country` has partitionKeyPosition 1 and `year` partitionKeyPosition 2. Default to -1."
        },
        classification: {
          type: "string",
          description: "Can be anything, like confidential, restricted, and public to more advanced categorization. Some companies like PayPal, use data classification indicating the class of data in the element; expected values are 1, 2, 3, 4, or 5.",
          examples: ["confidential", "restricted", "public"]
        },
        encryptedName: {
          type: "string",
          description: "The element name within the dataset that contains the encrypted element value. For example, unencrypted element `email_address` might have an encryptedName of `email_address_encrypt`."
        },
        transformSourceObjects: {
          type: "array",
          description: "List of objects in the data source used in the transformation.",
          items: {
            type: "string"
          }
        },
        transformLogic: {
          type: "string",
          description: "Logic used in the element transformation."
        },
        transformDescription: {
          type: "string",
          description: "Describes the transform logic in very simple terms."
        },
        examples: {
          type: "array",
          description: "List of sample element values.",
          items: {
            $ref: "#/$defs/AnyType"
          }
        },
        criticalDataElement: {
          type: "boolean",
          default: false,
          description: "True or false indicator; If element is considered a critical data element (CDE) then true else false."
        },
        quality: {
          $ref: "#/$defs/DataQualityChecks"
        }
      },
      allOf: [
        {
          $ref: "#/$defs/SchemaElement"
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "string"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                properties: {
                  minLength: {
                    type: "integer",
                    minimum: 0,
                    description: "Minimum length of the string."
                  },
                  maxLength: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum length of the string."
                  },
                  pattern: {
                    type: "string",
                    description: "Regular expression pattern to define valid value. Follows regular expression syntax from ECMA-262 (https://262.ecma-international.org/5.1/#sec-15.10.1)."
                  },
                  format: {
                    type: "string",
                    examples: ["password", "byte", "binary", "email", "uuid", "uri", "hostname", "ipv4", "ipv6"],
                    description: "Provides extra context about what format the string follows."
                  }
                },
                additionalProperties: false
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "date"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                properties: {
                  format: {
                    type: "string",
                    examples: ["yyyy-MM-dd", "yyyy-MM-dd HH:mm:ss", "HH:mm:ss"],
                    description: "Format of the date. Follows the format as prescribed by [JDK DateTimeFormatter](https://docs.oracle.com/javase/8/docs/api/java/time/format/DateTimeFormatter.html). For example, format 'yyyy-MM-dd'."
                  },
                  exclusiveMaximum: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all values are strictly less than the maximum value (values < maximum). Otherwise, less than or equal to the maximum value (values <= maximum)."
                  },
                  maximum: {
                    type: "string",
                    description: "All date values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMinimum: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all values are strictly greater than the minimum value (values > minimum). Otherwise, greater than or equal to the minimum value (values >= minimum)."
                  },
                  minimum: {
                    type: "string",
                    description: "All date values are greater than or equal to this value (values >= minimum)."
                  }
                },
                additionalProperties: false
              }
            }
          }
        },
        {
          if: {
            anyOf: [
              {
                properties: {
                  logicalType: {
                    const: "integer"
                  }
                }
              }
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                properties: {
                  multipleOf: {
                    type: "number",
                    exclusiveMinimum: 0,
                    description: "Values must be multiples of this number. For example, multiple of 5 has valid values 0, 5, 10, -5."
                  },
                  maximum: {
                    type: "number",
                    description: "All values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMaximum: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all values are strictly less than the maximum value (values < maximum). Otherwise, less than or equal to the maximum value (values <= maximum)."
                  },
                  minimum: {
                    type: "number",
                    description: "All values are greater than or equal to this value (values >= minimum)."
                  },
                  exclusiveMinimum: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all values are strictly greater than the minimum value (values > minimum). Otherwise, greater than or equal to the minimum value (values >= minimum)."
                  },
                  format: {
                    type: "string",
                    default: "i32",
                    description: "Format of the value in terms of how many bits of space it can use and whether it is signed or unsigned (follows the Rust integer types).",
                    enum: ["i8", "i16", "i32", "i64", "i128", "u8", "u16", "u32", "u64", "u128"]
                  }
                },
                additionalProperties: false
              }
            }
          }
        },
        {
          if: {
            anyOf: [
              {
                properties: {
                  logicalType: {
                    const: "number"
                  }
                }
              }
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                properties: {
                  multipleOf: {
                    type: "number",
                    exclusiveMinimum: 0,
                    description: "Values must be multiples of this number. For example, multiple of 5 has valid values 0, 5, 10, -5."
                  },
                  maximum: {
                    type: "number",
                    description: "All values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMaximum: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all values are strictly less than the maximum value (values < maximum). Otherwise, less than or equal to the maximum value (values <= maximum)."
                  },
                  minimum: {
                    type: "number",
                    description: "All values are greater than or equal to this value (values >= minimum)."
                  },
                  exclusiveMinimum: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all values are strictly greater than the minimum value (values > minimum). Otherwise, greater than or equal to the minimum value (values >= minimum)."
                  },
                  format: {
                    type: "string",
                    default: "i32",
                    description: "Format of the value in terms of how many bits of space it can use (follows the Rust float types).",
                    enum: ["f32", "f64"]
                  }
                },
                additionalProperties: false
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "object"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                properties: {
                  maxProperties: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum number of properties."
                  },
                  minProperties: {
                    type: "integer",
                    minimum: 0,
                    default: 0,
                    description: "Minimum number of properties."
                  },
                  required: {
                    type: "array",
                    items: {
                      type: "string"
                    },
                    minItems: 1,
                    uniqueItems: true,
                    description: "Property names that are required to exist in the object."
                  }
                },
                additionalProperties: false
              },
              properties: {
                type: "array",
                description: "A list of properties for the object.",
                items: {
                  $ref: "#/$defs/SchemaProperty"
                }
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "array"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                properties: {
                  maxItems: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum number of items."
                  },
                  minItems: {
                    type: "integer",
                    minimum: 0,
                    default: 0,
                    description: "Minimum number of items"
                  },
                  uniqueItems: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all items in the array are unique."
                  }
                },
                additionalProperties: false
              },
              items: {
                $ref: "#/$defs/SchemaItemProperty",
                description: "List of items in an array (only applicable when `logicalType: array`)."
              }
            }
          }
        }
      ]
    },
    SchemaProperty: {
      type: "object",
      $ref: "#/$defs/SchemaBaseProperty",
      required: ["name"],
      unevaluatedProperties: false
    },
    SchemaItemProperty: {
      type: "object",
      $ref: "#/$defs/SchemaBaseProperty",
      properties: {
        properties: {
          type: "array",
          description: "A list of properties for the object.",
          items: {
            $ref: "#/$defs/SchemaProperty"
          }
        }
      },
      unevaluatedProperties: false
    },
    Tags: {
      type: "array",
      description: "A list of tags that may be assigned to the elements (object or property); the tags keyword may appear at any level. Tags may be used to better categorize an element. For example, `finance`, `sensitive`, `employee_record`.",
      examples: ["finance", "sensitive", "employee_record"],
      items: {
        type: "string"
      }
    },
    DataQuality: {
      type: "object",
      properties: {
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        businessImpact: {
          type: "string",
          description: "Consequences of the rule failure.",
          examples: ["operational", "regulatory"]
        },
        customProperties: {
          type: "array",
          description: "Additional properties required for rule execution.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        description: {
          type: "string",
          description: "Describe the quality check to be completed."
        },
        dimension: {
          type: "string",
          description: "The key performance indicator (KPI) or dimension for data quality.",
          enum: ["accuracy", "completeness", "conformity", "consistency", "coverage", "timeliness", "uniqueness"]
        },
        method: {
          type: "string",
          examples: ["reconciliation"]
        },
        name: {
          type: "string",
          description: "Name of the data quality check."
        },
        schedule: {
          type: "string",
          description: "Rule execution schedule details.",
          examples: ["0 20 * * *"]
        },
        scheduler: {
          type: "string",
          description: "The name or type of scheduler used to start the data quality check.",
          examples: ["cron"]
        },
        severity: {
          type: "string",
          description: "The severance of the quality rule.",
          examples: ["info", "warning", "error"]
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        type: {
          type: "string",
          description: "The type of quality check. 'text' is human-readable text that describes the quality of the data. 'library' is a set of maintained predefined quality attributes such as row count or unique. 'sql' is an individual SQL query that returns a value that can be compared. 'custom' is quality attributes that are vendor-specific, such as Soda or Great Expectations.",
          enum: ["text", "library", "sql", "custom"],
          default: "library"
        },
        unit: {
          type: "string",
          description: "Unit the rule is using, popular values are `rows` or `percent`, but any value is allowed.",
          examples: ["rows", "percent"]
        }
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "library"
              }
            }
          },
          then: {
            $ref: "#/$defs/DataQualityLibrary"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/DataQualitySql"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "custom"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/DataQualityCustom"
          }
        }
      ]
    },
    DataQualityChecks: {
      type: "array",
      description: "Data quality rules with all the relevant information for rule setup and execution.",
      items: {
        $ref: "#/$defs/DataQuality"
      }
    },
    DataQualityLibrary: {
      type: "object",
      properties: {
        rule: {
          type: "string",
          description: "Define a data quality check based on the predefined rules as per ODCS.",
          examples: ["duplicateCount", "validValues", "rowCount"]
        },
        mustBe: {
          description: "Must be equal to the value to be valid. When using numbers, it is equivalent to '='."
        },
        mustNotBe: {
          description: "Must not be equal to the value to be valid. When using numbers, it is equivalent to '!='."
        },
        mustBeGreaterThan: {
          type: "number",
          description: "Must be greater than the value to be valid. It is equivalent to '>'."
        },
        mustBeGreaterOrEqualTo: {
          type: "number",
          description: "Must be greater than or equal to the value to be valid. It is equivalent to '>='."
        },
        mustBeLessThan: {
          type: "number",
          description: "Must be less than the value to be valid. It is equivalent to '<'."
        },
        mustBeLessOrEqualTo: {
          type: "number",
          description: "Must be less than or equal to the value to be valid. It is equivalent to '<='."
        },
        mustBeBetween: {
          type: "array",
          description: "Must be between the two numbers to be valid. Smallest number first in the array.",
          minItems: 2,
          maxItems: 2,
          uniqueItems: true,
          items: {
            type: "number"
          }
        },
        mustNotBeBetween: {
          type: "array",
          description: "Must not be between the two numbers to be valid. Smallest number first in the array.",
          minItems: 2,
          maxItems: 2,
          uniqueItems: true,
          items: {
            type: "number"
          }
        }
      },
      required: ["rule"]
    },
    DataQualitySql: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Query string that adheres to the dialect of the provided server.",
          examples: ["SELECT COUNT(*) FROM ${table} WHERE ${column} IS NOT NULL"]
        }
      },
      required: ["query"]
    },
    DataQualityCustom: {
      type: "object",
      properties: {
        engine: {
          type: "string",
          description: "Name of the engine which executes the data quality checks.",
          examples: ["soda", "great-expectations", "monte-carlo", "dbt"]
        },
        implementation: {
          oneOf: [
            {
              type: "string"
            },
            {
              type: "object"
            }
          ]
        }
      },
      required: ["engine", "implementation"]
    },
    AuthoritativeDefinitions: {
      type: "array",
      description: "List of links to sources that provide more details on the dataset; examples would be a link to an external definition, a training video, a git repo, data catalog, or another tool. Authoritative definitions follow the same structure in the standard.",
      items: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "URL to the authority."
          },
          type: {
            type: "string",
            description: "Type of definition for authority: v2.3 adds standard values: `businessDefinition`, `transformationImplementation`, `videoTutorial`, `tutorial`, and `implementation`.",
            examples: ["businessDefinition", "transformationImplementation", "videoTutorial", "tutorial", "implementation"]
          }
        },
        required: ["url", "type"]
      }
    },
    Support: {
      type: "array",
      description: "Top level for support channels.",
      items: {
        $ref: "#/$defs/SupportItem"
      }
    },
    SupportItem: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "Channel name or identifier."
        },
        url: {
          type: "string",
          description: "Access URL using normal [URL scheme](https://en.wikipedia.org/wiki/URL#Syntax) (https, mailto, etc.)."
        },
        description: {
          type: "string",
          description: "Description of the channel, free text."
        },
        tool: {
          type: "string",
          description: "Name of the tool, value can be `email`, `slack`, `teams`, `discord`, `ticket`, or `other`.",
          examples: ["email", "slack", "teams", "discord", "ticket", "other"]
        },
        scope: {
          type: "string",
          description: "Scope can be: `interactive`, `announcements`, `issues`.",
          examples: ["interactive", "announcements", "issues"]
        },
        invitationUrl: {
          type: "string",
          description: "Some tools uses invitation URL for requesting or subscribing. Follows the [URL scheme](https://en.wikipedia.org/wiki/URL#Syntax)."
        }
      },
      required: ["channel", "url"]
    },
    Pricing: {
      type: "object",
      properties: {
        priceAmount: {
          type: "number",
          description: "Subscription price per unit of measure in `priceUnit`."
        },
        priceCurrency: {
          type: "string",
          description: "Currency of the subscription price in `price.priceAmount`."
        },
        priceUnit: {
          type: "string",
          description: "The unit of measure for calculating cost. Examples megabyte, gigabyte."
        }
      }
    },
    Team: {
      type: "object",
      properties: {
        username: {
          type: "string",
          description: "The user's username or email.",
          examples: [
            "mail@example.com",
            "uid12345678"
          ]
        },
        name: {
          type: "string",
          description: "The user's name.",
          examples: [
            "Jane Doe"
          ]
        },
        description: {
          type: "string",
          description: "The user's description."
        },
        role: {
          type: "string",
          description: "The user's job role; Examples might be owner, data steward. There is no limit on the role."
        },
        dateIn: {
          type: "string",
          format: "date",
          description: "The date when the user joined the team."
        },
        dateOut: {
          type: "string",
          format: "date",
          description: "The date when the user ceased to be part of the team."
        },
        replacedByUsername: {
          type: "string",
          description: "The username of the user who replaced the previous user."
        }
      }
    },
    Role: {
      type: "object",
      properties: {
        role: {
          type: "string",
          description: "Name of the IAM role that provides access to the dataset."
        },
        description: {
          type: "string",
          description: "Description of the IAM role and its permissions."
        },
        access: {
          type: "string",
          description: "The type of access provided by the IAM role."
        },
        firstLevelApprovers: {
          type: "string",
          description: "The name(s) of the first-level approver(s) of the role."
        },
        secondLevelApprovers: {
          type: "string",
          description: "The name(s) of the second-level approver(s) of the role."
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      required: ["role"]
    },
    ServiceLevelAgreementProperty: {
      type: "object",
      properties: {
        property: {
          type: "string",
          description: "Specific property in SLA, check the periodic table. May requires units (more details to come)."
        },
        value: {
          anyOf: [
            {
              type: "string"
            },
            {
              type: "number"
            },
            {
              type: "integer"
            },
            {
              type: "boolean"
            },
            {
              type: "null"
            }
          ],
          description: "Agreement value. The label will change based on the property itself."
        },
        valueExt: {
          $ref: "#/$defs/AnyNonCollectionType",
          description: "Extended agreement value. The label will change based on the property itself."
        },
        unit: {
          type: "string",
          description: "**d**, day, days for days; **y**, yr, years for years, etc. Units use the ISO standard."
        },
        element: {
          type: "string",
          description: "Element(s) to check on. Multiple elements should be extremely rare and, if so, separated by commas."
        },
        driver: {
          type: "string",
          description: "Describes the importance of the SLA from the list of: `regulatory`, `analytics`, or `operational`.",
          examples: ["regulatory", "analytics", "operational"]
        }
      },
      required: ["property", "value"]
    },
    CustomProperties: {
      type: "array",
      description: "A list of key/value pairs for custom properties.",
      items: {
        $ref: "#/$defs/CustomProperty"
      }
    },
    CustomProperty: {
      type: "object",
      properties: {
        property: {
          type: "string",
          description: "The name of the key. Names should be in camel case–the same as if they were permanent properties in the contract."
        },
        value: {
          $ref: "#/$defs/AnyType",
          description: "The value of the key."
        }
      }
    },
    AnyType: {
      anyOf: [
        {
          type: "string"
        },
        {
          type: "number"
        },
        {
          type: "integer"
        },
        {
          type: "boolean"
        },
        {
          type: "null"
        },
        {
          type: "array"
        },
        {
          type: "object"
        }
      ]
    },
    AnyNonCollectionType: {
      anyOf: [
        {
          type: "string"
        },
        {
          type: "number"
        },
        {
          type: "integer"
        },
        {
          type: "boolean"
        },
        {
          type: "null"
        }
      ]
    }
  }
};
// schemas/official/odcs-v3.1.0.json
var odcs_v3_1_0_default = {
  $schema: "https://json-schema.org/draft/2019-09/schema",
  title: "Open Data Contract Standard (ODCS)",
  description: "An open data contract specification to establish agreement between data producers and consumers.",
  type: "object",
  properties: {
    version: {
      type: "string",
      description: "Current version of the data contract."
    },
    kind: {
      type: "string",
      default: "DataContract",
      description: "The kind of file this is. Valid value is `DataContract`.",
      enum: ["DataContract"]
    },
    apiVersion: {
      type: "string",
      default: "v3.1.0",
      description: "Version of the standard used to build data contract. Default value is v3.1.0.",
      enum: ["v3.1.0", "v3.0.2", "v3.0.1", "v3.0.0", "v2.2.2", "v2.2.1", "v2.2.0"]
    },
    id: {
      type: "string",
      description: "A unique identifier used to reduce the risk of dataset name collisions, such as a UUID."
    },
    name: {
      type: "string",
      description: "Name of the data contract."
    },
    tenant: {
      type: "string",
      description: "Indicates the property the data is primarily associated with. Value is case insensitive."
    },
    tags: {
      $ref: "#/$defs/Tags"
    },
    status: {
      type: "string",
      description: "Current status of the dataset.",
      examples: [
        "proposed",
        "draft",
        "active",
        "deprecated",
        "retired"
      ]
    },
    servers: {
      type: "array",
      description: "List of servers where the datasets reside.",
      items: {
        $ref: "#/$defs/Server"
      }
    },
    dataProduct: {
      type: "string",
      description: "The name of the data product. DEPRECATED since v3.1.0.",
      deprecated: true
    },
    description: {
      type: "object",
      description: "High level description of the dataset.",
      properties: {
        usage: {
          type: "string",
          description: "Intended usage of the dataset."
        },
        purpose: {
          type: "string",
          description: "Purpose of the dataset."
        },
        limitations: {
          type: "string",
          description: "Limitations of the dataset."
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      }
    },
    domain: {
      type: "string",
      description: "Name of the logical data domain.",
      examples: ["imdb_ds_aggregate", "receiver_profile_out", "transaction_profile_out"]
    },
    schema: {
      type: "array",
      description: "A list of elements within the schema to be cataloged.",
      items: {
        $ref: "#/$defs/SchemaObject"
      }
    },
    support: {
      $ref: "#/$defs/Support"
    },
    price: {
      $ref: "#/$defs/Pricing"
    },
    team: {
      oneOf: [
        {
          $ref: "#/$defs/Team",
          description: "Team information object with members array (v3.1.0+)."
        },
        {
          type: "array",
          description: "DEPRECATED: Array of team members. Use the Team object structure instead. This array format is maintained for backward compatibility with v3.0.2 and earlier versions and will be removed in ODCS 4.0.",
          deprecated: true,
          items: {
            $ref: "#/$defs/TeamMember"
          }
        }
      ]
    },
    roles: {
      type: "array",
      description: "A list of roles that will provide user access to the dataset.",
      items: {
        $ref: "#/$defs/Role"
      }
    },
    slaDefaultElement: {
      type: "string",
      description: "DEPRECATED SINCE 3.1. WILL BE REMOVED IN ODCS 4.0. Element (using the element path notation) to do the checks on.",
      deprecated: true
    },
    slaProperties: {
      type: "array",
      description: "A list of key/value pairs for SLA specific properties. There is no limit on the type of properties (more details to come).",
      items: {
        $ref: "#/$defs/ServiceLevelAgreementProperty"
      }
    },
    authoritativeDefinitions: {
      $ref: "#/$defs/AuthoritativeDefinitions"
    },
    customProperties: {
      $ref: "#/$defs/CustomProperties"
    },
    contractCreatedTs: {
      type: "string",
      format: "date-time",
      description: "Timestamp in UTC of when the data contract was created."
    }
  },
  required: ["version", "apiVersion", "kind", "id", "status"],
  additionalProperties: false,
  unevaluatedProperties: false,
  $defs: {
    ShorthandReference: {
      type: "string",
      description: "Shorthand notation using name fields (table_name.column_name)",
      pattern: "^[A-Za-z_][A-Za-z0-9_\\-]*(\\.[A-Za-z_][A-Za-z0-9_\\-]*)+$"
    },
    FullyQualifiedReference: {
      type: "string",
      description: "Fully qualified notation using id fields (section/id/properties/id), optionally prefixed with external file reference",
      pattern: "^(?:(?:https?:\\/\\/)?[A-Za-z0-9._\\-\\/]+\\.yaml#)?\\/?[A-Za-z_][A-Za-z0-9_]*\\/[^\\s.#/\\\\@!%&^]+(?:\\/[A-Za-z_][A-Za-z0-9_]*\\/[^\\s.#/\\\\@!%&^]+)*$"
    },
    StableId: {
      type: "string",
      description: "Stable technical identifier for references. Must be unique within its containing array. Per RFC-0026a an id cannot contain '.', '#', '/', '\\', '@', '!', '%', '&' or '^', nor whitespace.",
      pattern: "^[^\\s.#/\\\\@!%&^]+$"
    },
    Server: {
      type: "object",
      description: "Data source details of where data is physically stored.",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        server: {
          type: "string",
          description: "Identifier of the server."
        },
        type: {
          type: "string",
          description: "Type of the server.",
          enum: [
            "api",
            "athena",
            "azure",
            "bigquery",
            "clickhouse",
            "databricks",
            "denodo",
            "dremio",
            "duckdb",
            "glue",
            "cloudsql",
            "db2",
            "hive",
            "impala",
            "informix",
            "kafka",
            "kinesis",
            "local",
            "mysql",
            "oracle",
            "postgresql",
            "postgres",
            "presto",
            "pubsub",
            "redshift",
            "s3",
            "sftp",
            "snowflake",
            "sqlserver",
            "synapse",
            "trino",
            "vertica",
            "zen",
            "custom"
          ]
        },
        description: {
          type: "string",
          description: "Description of the server."
        },
        environment: {
          type: "string",
          description: "Environment of the server.",
          examples: ["prod", "preprod", "dev", "uat"]
        },
        roles: {
          type: "array",
          description: "List of roles that have access to the server.",
          items: {
            $ref: "#/$defs/Role"
          }
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "api"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ApiServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "athena"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/AthenaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "azure"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/AzureServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "bigquery"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/BigQueryServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "clickhouse"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ClickHouseServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "databricks"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DatabricksServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "denodo"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DenodoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "dremio"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DremioServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "duckdb"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DuckdbServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "glue"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/GlueServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "cloudsql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/GoogleCloudSqlServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "db2"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/IBMDB2Server"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "hive"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/HiveServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "impala"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ImpalaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "informix"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/InformixServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "zen"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ZenServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "custom"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/CustomServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "kafka"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/KafkaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "kinesis"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/KinesisServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "local"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/LocalServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "mysql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/MySqlServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "oracle"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/OracleServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "postgresql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PostgresServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "postgres"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PostgresServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "presto"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PrestoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "pubsub"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PubSubServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "redshift"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/RedshiftServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "s3"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/S3Server"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sftp"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SftpServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "snowflake"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SnowflakeServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sqlserver"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SqlserverServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "synapse"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SynapseServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "trino"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/TrinoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "vertica"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/VerticaServer"
          }
        }
      ],
      required: ["server", "type"],
      unevaluatedProperties: false
    },
    ServerSource: {
      ApiServer: {
        type: "object",
        title: "ApiServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "The url to the API.",
            examples: [
              "https://api.example.com/v1"
            ]
          }
        },
        required: [
          "location"
        ]
      },
      AthenaServer: {
        type: "object",
        title: "AthenaServer",
        properties: {
          stagingDir: {
            type: "string",
            format: "uri",
            description: "Amazon Athena automatically stores query results and metadata information for each query that runs in a query result location that you can specify in Amazon S3.",
            examples: [
              "s3://my_storage_account_name/my_container/path"
            ]
          },
          schema: {
            type: "string",
            description: "Identify the schema in the data source in which your tables exist."
          },
          catalog: {
            type: "string",
            description: "Identify the name of the Data Source, also referred to as a Catalog.",
            default: "awsdatacatalog"
          },
          regionName: {
            type: "string",
            description: "The region your AWS account uses.",
            examples: ["eu-west-1"]
          }
        },
        required: [
          "stagingDir",
          "schema"
        ]
      },
      AzureServer: {
        type: "object",
        title: "AzureServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "Fully qualified path to Azure Blob Storage or Azure Data Lake Storage (ADLS), supports globs.",
            examples: [
              "az://my_storage_account_name.blob.core.windows.net/my_container/path/*.parquet",
              "abfss://my_storage_account_name.dfs.core.windows.net/my_container_name/path/*.parquet"
            ]
          },
          format: {
            type: "string",
            examples: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          delimiter: {
            type: "string",
            examples: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location",
          "format"
        ]
      },
      BigQueryServer: {
        type: "object",
        title: "BigQueryServer",
        properties: {
          project: {
            type: "string",
            description: "The GCP project name."
          },
          dataset: {
            type: "string",
            description: "The GCP dataset name."
          }
        },
        required: [
          "project",
          "dataset"
        ]
      },
      ClickHouseServer: {
        type: "object",
        title: "ClickHouseServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the ClickHouse server."
          },
          port: {
            type: "integer",
            description: "The port to the ClickHouse server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      DatabricksServer: {
        type: "object",
        title: "DatabricksServer",
        properties: {
          host: {
            type: "string",
            description: "The Databricks host",
            examples: [
              "dbc-abcdefgh-1234.cloud.databricks.com"
            ]
          },
          catalog: {
            type: "string",
            description: "The name of the Hive or Unity catalog"
          },
          schema: {
            type: "string",
            description: "The schema name in the catalog"
          }
        },
        required: [
          "catalog",
          "schema"
        ]
      },
      DenodoServer: {
        type: "object",
        title: "DenodoServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Denodo server."
          },
          port: {
            type: "integer",
            description: "The port of the Denodo server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port"
        ]
      },
      DremioServer: {
        type: "object",
        title: "DremioServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Dremio server."
          },
          port: {
            type: "integer",
            description: "The port of the Dremio server."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port"
        ]
      },
      DuckdbServer: {
        type: "object",
        title: "DuckdbServer",
        properties: {
          database: {
            type: "string",
            description: "Path to duckdb database file."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "database"
        ]
      },
      GlueServer: {
        type: "object",
        title: "GlueServer",
        properties: {
          account: {
            type: "string",
            description: "The AWS Glue account",
            examples: [
              "1234-5678-9012"
            ]
          },
          database: {
            type: "string",
            description: "The AWS Glue database name",
            examples: [
              "my_database"
            ]
          },
          location: {
            type: "string",
            format: "uri",
            description: "The AWS S3 path. Must be in the form of a URL.",
            examples: [
              "s3://datacontract-example-orders-latest/data/{model}"
            ]
          },
          format: {
            type: "string",
            description: "The format of the files",
            examples: [
              "parquet",
              "csv",
              "json",
              "delta"
            ]
          }
        },
        required: [
          "account",
          "database"
        ]
      },
      GoogleCloudSqlServer: {
        type: "object",
        title: "GoogleCloudSqlServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Google Cloud Sql server."
          },
          port: {
            type: "integer",
            description: "The port of the Google Cloud Sql server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      },
      IBMDB2Server: {
        type: "object",
        title: "IBMDB2Server",
        properties: {
          host: {
            type: "string",
            description: "The host of the IBM DB2 server."
          },
          port: {
            type: "integer",
            description: "The port of the IBM DB2 server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      HiveServer: {
        type: "object",
        title: "HiveServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Hive server. "
          },
          port: {
            type: "integer",
            description: "The port to the Hive server. Defaults to 10000."
          },
          database: {
            type: "string",
            description: "The name of the Hive database."
          }
        },
        required: [
          "host",
          "database"
        ]
      },
      ImpalaServer: {
        type: "object",
        title: "ImpalaServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Impala server."
          },
          port: {
            type: "integer",
            description: "The port to the Impala server. Defaults to 21050."
          },
          database: {
            type: "string",
            description: "The name of the Impala database."
          }
        },
        required: [
          "host",
          "database"
        ]
      },
      InformixServer: {
        type: "object",
        title: "InformixServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Informix server. "
          },
          port: {
            type: "integer",
            description: "The port to the Informix server. Defaults to 9088."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "database"
        ]
      },
      ZenServer: {
        type: "object",
        title: "ZenServer",
        properties: {
          host: {
            type: "string",
            description: "Hostname or IP address of the Zen server."
          },
          port: {
            type: "integer",
            description: "Zen server SQL connections port. Defaults to 1583."
          },
          database: {
            type: "string",
            description: "Database name to connect to on the Zen server."
          }
        },
        required: ["host", "database"]
      },
      CustomServer: {
        type: "object",
        title: "CustomServer",
        properties: {
          account: {
            type: "string",
            description: "Account used by the server."
          },
          catalog: {
            type: "string",
            description: "Name of the catalog."
          },
          database: {
            type: "string",
            description: "Name of the database."
          },
          dataset: {
            type: "string",
            description: "Name of the dataset."
          },
          delimiter: {
            type: "string",
            description: "Delimiter."
          },
          endpointUrl: {
            type: "string",
            description: "Server endpoint.",
            format: "uri"
          },
          format: {
            type: "string",
            description: "File format."
          },
          host: {
            type: "string",
            description: "Host name or IP address."
          },
          location: {
            type: "string",
            description: "A URL to a location.",
            format: "uri"
          },
          path: {
            type: "string",
            description: "Relative or absolute path to the data file(s)."
          },
          port: {
            type: "integer",
            description: "Port to the server. No default value is assumed for custom servers."
          },
          project: {
            type: "string",
            description: "Project name."
          },
          region: {
            type: "string",
            description: "Cloud region."
          },
          regionName: {
            type: "string",
            description: "Region name."
          },
          schema: {
            type: "string",
            description: "Name of the schema."
          },
          serviceName: {
            type: "string",
            description: "Name of the service."
          },
          stagingDir: {
            type: "string",
            description: "Staging directory."
          },
          warehouse: {
            type: "string",
            description: "Name of the cluster or warehouse."
          },
          stream: {
            type: "string",
            description: "Name of the data stream."
          }
        }
      },
      KafkaServer: {
        type: "object",
        title: "KafkaServer",
        description: "Kafka Server",
        properties: {
          host: {
            type: "string",
            description: "The bootstrap server of the kafka cluster."
          },
          format: {
            type: "string",
            description: "The format of the messages.",
            examples: ["json", "avro", "protobuf", "xml"],
            default: "json"
          }
        },
        required: [
          "host"
        ]
      },
      KinesisServer: {
        type: "object",
        title: "KinesisDataStreamsServer",
        description: "Kinesis Data Streams Server",
        properties: {
          region: {
            type: "string",
            description: "AWS region.",
            examples: [
              "eu-west-1"
            ]
          },
          format: {
            type: "string",
            description: "The format of the record",
            examples: [
              "json",
              "avro",
              "protobuf"
            ]
          }
        }
      },
      LocalServer: {
        type: "object",
        title: "LocalServer",
        properties: {
          path: {
            type: "string",
            description: "The relative or absolute path to the data file(s).",
            examples: [
              "./folder/data.parquet",
              "./folder/*.parquet"
            ]
          },
          format: {
            type: "string",
            description: "The format of the file(s)",
            examples: [
              "json",
              "parquet",
              "delta",
              "csv"
            ]
          }
        },
        required: [
          "path",
          "format"
        ]
      },
      MySqlServer: {
        type: "object",
        title: "MySqlServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the MySql server."
          },
          port: {
            type: "integer",
            description: "The port of the MySql server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      OracleServer: {
        type: "object",
        title: "OracleServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the oracle server",
            examples: [
              "localhost"
            ]
          },
          port: {
            type: "integer",
            description: "The port to the oracle server.",
            examples: [
              1523
            ]
          },
          serviceName: {
            type: "string",
            description: "The name of the service.",
            examples: [
              "service"
            ]
          }
        },
        required: [
          "host",
          "port",
          "serviceName"
        ]
      },
      PostgresServer: {
        type: "object",
        title: "PostgresServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Postgres server"
          },
          port: {
            type: "integer",
            description: "The port to the Postgres server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      },
      PrestoServer: {
        type: "object",
        title: "PrestoServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Presto server",
            examples: [
              "localhost:8080"
            ]
          },
          catalog: {
            type: "string",
            description: "The name of the catalog.",
            examples: [
              "postgres"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema.",
            examples: [
              "public"
            ]
          }
        },
        required: [
          "host"
        ]
      },
      PubSubServer: {
        type: "object",
        title: "PubSubServer",
        properties: {
          project: {
            type: "string",
            description: "The GCP project name."
          }
        },
        required: [
          "project"
        ]
      },
      RedshiftServer: {
        type: "object",
        title: "RedshiftServer",
        properties: {
          host: {
            type: "string",
            description: "An optional string describing the server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          },
          region: {
            type: "string",
            description: "AWS region of Redshift server.",
            examples: ["us-east-1"]
          },
          account: {
            type: "string",
            description: "The account used by the server."
          }
        },
        required: [
          "database",
          "schema"
        ]
      },
      S3Server: {
        type: "object",
        title: "S3Server",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "S3 URL, starting with `s3://`",
            examples: [
              "s3://datacontract-example-orders-latest/data/{model}/*.json"
            ]
          },
          endpointUrl: {
            type: "string",
            format: "uri",
            description: "The server endpoint for S3-compatible servers.",
            examples: ["https://minio.example.com"]
          },
          format: {
            type: "string",
            examples: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          delimiter: {
            type: "string",
            examples: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location"
        ]
      },
      SftpServer: {
        type: "object",
        title: "SftpServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            pattern: "^sftp://.*",
            description: "SFTP URL, starting with `sftp://`",
            examples: [
              "sftp://123.123.12.123/{model}/*.json"
            ]
          },
          format: {
            type: "string",
            examples: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          delimiter: {
            type: "string",
            examples: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location"
        ]
      },
      SnowflakeServer: {
        type: "object",
        title: "SnowflakeServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Snowflake server"
          },
          port: {
            type: "integer",
            description: "The port to the Snowflake server."
          },
          account: {
            type: "string",
            description: "The Snowflake account used by the server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          },
          warehouse: {
            type: "string",
            description: "The name of the cluster of resources that is a Snowflake virtual warehouse."
          }
        },
        required: [
          "account",
          "database",
          "schema"
        ]
      },
      SqlserverServer: {
        type: "object",
        title: "SqlserverServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the database server",
            examples: [
              "localhost"
            ]
          },
          port: {
            type: "integer",
            description: "The port to the database server.",
            default: 1433,
            examples: [
              1433
            ]
          },
          database: {
            type: "string",
            description: "The name of the database.",
            examples: [
              "database"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database.",
            examples: [
              "dbo"
            ]
          }
        },
        required: [
          "host",
          "database",
          "schema"
        ]
      },
      SynapseServer: {
        type: "object",
        title: "SynapseServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Synapse server."
          },
          port: {
            type: "integer",
            description: "The port of the Synapse server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      TrinoServer: {
        type: "object",
        title: "TrinoServer",
        properties: {
          host: {
            type: "string",
            description: "The Trino host URL.",
            examples: [
              "localhost"
            ]
          },
          port: {
            type: "integer",
            description: "The Trino port."
          },
          catalog: {
            type: "string",
            description: "The name of the catalog.",
            examples: [
              "hive"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database.",
            examples: [
              "my_schema"
            ]
          }
        },
        required: [
          "host",
          "port",
          "catalog",
          "schema"
        ]
      },
      VerticaServer: {
        type: "object",
        title: "VerticaServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Vertica server."
          },
          port: {
            type: "integer",
            description: "The port of the Vertica server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      }
    },
    SchemaElement: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        name: {
          type: "string",
          description: "Name of the element."
        },
        physicalType: {
          type: "string",
          description: "The physical element data type in the data source.",
          examples: ["table", "view", "topic", "file"]
        },
        description: {
          type: "string",
          description: "Description of the element."
        },
        businessName: {
          type: "string",
          description: "The business name of the element."
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      }
    },
    SchemaObject: {
      type: "object",
      properties: {
        logicalType: {
          type: "string",
          description: "The logical element data type.",
          enum: ["object"]
        },
        physicalName: {
          type: "string",
          description: "Physical name.",
          examples: ["table_1_2_0"]
        },
        dataGranularityDescription: {
          type: "string",
          description: "Granular level of the data in the object.",
          examples: ["Aggregation by country"]
        },
        properties: {
          type: "array",
          description: "A list of properties for the object.",
          items: {
            $ref: "#/$defs/SchemaProperty"
          }
        },
        relationships: {
          type: "array",
          description: "A list of relationships to other properties. Each relationship must have 'from', 'to' and optionally 'type' field.",
          items: {
            $ref: "#/$defs/RelationshipSchemaLevel"
          }
        },
        quality: {
          $ref: "#/$defs/DataQualityChecks"
        }
      },
      allOf: [
        {
          $ref: "#/$defs/SchemaElement"
        }
      ],
      required: ["name"],
      unevaluatedProperties: false
    },
    SchemaBaseProperty: {
      type: "object",
      properties: {
        primaryKey: {
          type: "boolean",
          description: "Boolean value specifying whether the element is primary or not. Default is false."
        },
        primaryKeyPosition: {
          type: "integer",
          default: -1,
          description: "If element is a primary key, the position of the primary key element. Starts from 1. Example of `account_id, name` being primary key columns, `account_id` has primaryKeyPosition 1 and `name` primaryKeyPosition 2. Default to -1."
        },
        logicalType: {
          type: "string",
          description: "The logical element data type.",
          enum: ["string", "date", "timestamp", "time", "number", "integer", "object", "array", "boolean"]
        },
        logicalTypeOptions: {
          type: "object",
          description: "Additional optional metadata to describe the logical type."
        },
        physicalType: {
          type: "string",
          description: "The physical element data type in the data source. For example, VARCHAR(2), DOUBLE, INT."
        },
        physicalName: {
          type: "string",
          description: "Physical name.",
          examples: ["col_str_a"]
        },
        required: {
          type: "boolean",
          default: false,
          description: "Indicates if the element may contain Null values; possible values are true and false. Default is false."
        },
        unique: {
          type: "boolean",
          default: false,
          description: "Indicates if the element contains unique values; possible values are true and false. Default is false."
        },
        partitioned: {
          type: "boolean",
          default: false,
          description: "Indicates if the element is partitioned; possible values are true and false."
        },
        partitionKeyPosition: {
          type: "integer",
          default: -1,
          description: "If element is used for partitioning, the position of the partition element. Starts from 1. Example of `country, year` being partition columns, `country` has partitionKeyPosition 1 and `year` partitionKeyPosition 2. Default to -1."
        },
        classification: {
          type: "string",
          description: "Can be anything, like confidential, restricted, and public to more advanced categorization. Some companies like PayPal, use data classification indicating the class of data in the element; expected values are 1, 2, 3, 4, or 5.",
          examples: ["confidential", "restricted", "public"]
        },
        encryptedName: {
          type: "string",
          description: "The element name within the dataset that contains the encrypted element value. For example, unencrypted element `email_address` might have an encryptedName of `email_address_encrypt`."
        },
        transformSourceObjects: {
          type: "array",
          description: "List of objects in the data source used in the transformation.",
          items: {
            type: "string"
          }
        },
        transformLogic: {
          type: "string",
          description: "Logic used in the element transformation."
        },
        transformDescription: {
          type: "string",
          description: "Describes the transform logic in very simple terms."
        },
        examples: {
          type: "array",
          description: "List of sample element values.",
          items: {
            $ref: "#/$defs/AnyType"
          }
        },
        criticalDataElement: {
          type: "boolean",
          default: false,
          description: "True or false indicator; If element is considered a critical data element (CDE) then true else false."
        },
        relationships: {
          type: "array",
          description: "A list of relationships to other properties. When defined at property level, the 'from' field is implicit and should not be specified.",
          items: {
            $ref: "#/$defs/RelationshipPropertyLevel"
          }
        },
        quality: {
          $ref: "#/$defs/DataQualityChecks"
        }
      },
      allOf: [
        {
          $ref: "#/$defs/SchemaElement"
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "string"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  minLength: {
                    type: "integer",
                    minimum: 0,
                    description: "Minimum length of the string."
                  },
                  maxLength: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum length of the string."
                  },
                  pattern: {
                    type: "string",
                    description: "Regular expression pattern to define valid value. Follows regular expression syntax from ECMA-262 (https://262.ecma-international.org/5.1/#sec-15.10.1)."
                  },
                  format: {
                    type: "string",
                    examples: ["password", "byte", "binary", "email", "uuid", "uri", "hostname", "ipv4", "ipv6"],
                    description: "Provides extra context about what format the string follows."
                  }
                }
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "date"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  format: {
                    type: "string",
                    examples: ["yyyy-MM-dd", "yyyy-MM-dd HH:mm:ss", "HH:mm:ss"],
                    description: "Format of the date. Follows the format as prescribed by [JDK DateTimeFormatter](https://docs.oracle.com/javase/8/docs/api/java/time/format/DateTimeFormatter.html). For example, format 'yyyy-MM-dd'."
                  },
                  exclusiveMaximum: {
                    type: "string",
                    description: "All values must be strictly less than this value (values < exclusiveMaximum)."
                  },
                  maximum: {
                    type: "string",
                    description: "All date values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMinimum: {
                    type: "string",
                    description: "All values must be strictly greater than this value (values > exclusiveMinimum)."
                  },
                  minimum: {
                    type: "string",
                    description: "All date values are greater than or equal to this value (values >= minimum)."
                  }
                }
              }
            }
          }
        },
        {
          if: {
            anyOf: [
              {
                properties: {
                  logicalType: {
                    const: "timestamp"
                  }
                }
              },
              {
                properties: {
                  logicalType: {
                    const: "time"
                  }
                }
              }
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  format: {
                    type: "string",
                    examples: ["yyyy-MM-dd", "yyyy-MM-dd HH:mm:ss", "HH:mm:ss"],
                    description: "Format of the date. Follows the format as prescribed by [JDK DateTimeFormatter](https://docs.oracle.com/javase/8/docs/api/java/time/format/DateTimeFormatter.html). For example, format 'yyyy-MM-dd'."
                  },
                  exclusiveMaximum: {
                    type: "string",
                    description: "All values must be strictly less than this value (values < exclusiveMaximum)."
                  },
                  maximum: {
                    type: "string",
                    description: "All date values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMinimum: {
                    type: "string",
                    description: "All values must be strictly greater than this value (values > exclusiveMinimum)."
                  },
                  minimum: {
                    type: "string",
                    description: "All date values are greater than or equal to this value (values >= minimum)."
                  },
                  timezone: {
                    type: "boolean",
                    description: "Whether the timestamp defines the timezone or not. If true, timezone information is included in the timestamp."
                  },
                  defaultTimezone: {
                    type: "string",
                    description: "The default timezone of the timestamp. If timezone is not defined, the default timezone UTC is used.",
                    default: "Etc/UTC"
                  }
                }
              }
            }
          }
        },
        {
          if: {
            anyOf: [
              {
                properties: {
                  logicalType: {
                    const: "integer"
                  }
                }
              }
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  multipleOf: {
                    type: "number",
                    exclusiveMinimum: 0,
                    description: "Values must be multiples of this number. For example, multiple of 5 has valid values 0, 5, 10, -5."
                  },
                  maximum: {
                    type: "number",
                    description: "All values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMaximum: {
                    type: "number",
                    description: "All values must be strictly less than this value (values < exclusiveMaximum)."
                  },
                  minimum: {
                    type: "number",
                    description: "All values are greater than or equal to this value (values >= minimum)."
                  },
                  exclusiveMinimum: {
                    type: "number",
                    description: "All values must be strictly greater than this value (values > exclusiveMinimum)."
                  },
                  format: {
                    type: "string",
                    default: "i32",
                    description: "Format of the value in terms of how many bits of space it can use and whether it is signed or unsigned (follows the Rust integer types).",
                    enum: ["i8", "i16", "i32", "i64", "i128", "u8", "u16", "u32", "u64", "u128"]
                  }
                }
              }
            }
          }
        },
        {
          if: {
            anyOf: [
              {
                properties: {
                  logicalType: {
                    const: "number"
                  }
                }
              }
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  multipleOf: {
                    type: "number",
                    exclusiveMinimum: 0,
                    description: "Values must be multiples of this number. For example, multiple of 5 has valid values 0, 5, 10, -5."
                  },
                  maximum: {
                    type: "number",
                    description: "All values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMaximum: {
                    type: "number",
                    description: "All values must be strictly less than this value (values < exclusiveMaximum)."
                  },
                  minimum: {
                    type: "number",
                    description: "All values are greater than or equal to this value (values >= minimum)."
                  },
                  exclusiveMinimum: {
                    type: "number",
                    description: "All values must be strictly greater than this value (values > exclusiveMinimum)."
                  },
                  format: {
                    type: "string",
                    default: "i32",
                    description: "Format of the value in terms of how many bits of space it can use (follows the Rust float types).",
                    enum: ["f32", "f64"]
                  }
                }
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "object"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  maxProperties: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum number of properties."
                  },
                  minProperties: {
                    type: "integer",
                    minimum: 0,
                    default: 0,
                    description: "Minimum number of properties."
                  },
                  required: {
                    type: "array",
                    items: {
                      type: "string"
                    },
                    minItems: 1,
                    uniqueItems: true,
                    description: "Property names that are required to exist in the object."
                  }
                }
              },
              properties: {
                type: "array",
                description: "A list of properties for the object.",
                items: {
                  $ref: "#/$defs/SchemaProperty"
                }
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "array"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  maxItems: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum number of items."
                  },
                  minItems: {
                    type: "integer",
                    minimum: 0,
                    default: 0,
                    description: "Minimum number of items"
                  },
                  uniqueItems: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all items in the array are unique."
                  }
                }
              },
              items: {
                $ref: "#/$defs/SchemaItemProperty",
                description: "List of items in an array (only applicable when `logicalType: array`)."
              }
            }
          }
        }
      ],
      unevaluatedProperties: false
    },
    SchemaProperty: {
      type: "object",
      $ref: "#/$defs/SchemaBaseProperty",
      required: ["name"],
      unevaluatedProperties: false
    },
    SchemaItemProperty: {
      type: "object",
      $ref: "#/$defs/SchemaBaseProperty",
      properties: {
        properties: {
          type: "array",
          description: "A list of properties for the object.",
          items: {
            $ref: "#/$defs/SchemaProperty"
          }
        }
      },
      unevaluatedProperties: false
    },
    Tags: {
      type: "array",
      description: "A list of tags that may be assigned to the elements (object or property); the tags keyword may appear at any level. Tags may be used to better categorize an element. For example, `finance`, `sensitive`, `employee_record`.",
      examples: ["finance", "sensitive", "employee_record"],
      items: {
        type: "string"
      }
    },
    DataQuality: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        businessImpact: {
          type: "string",
          description: "Consequences of the rule failure.",
          examples: ["operational", "regulatory"]
        },
        customProperties: {
          type: "array",
          description: "Additional properties required for rule execution.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        description: {
          type: "string",
          description: "Describe the quality check to be completed."
        },
        dimension: {
          type: "string",
          description: "The key performance indicator (KPI) or dimension for data quality.",
          enum: ["accuracy", "completeness", "conformity", "consistency", "coverage", "timeliness", "uniqueness"]
        },
        method: {
          type: "string",
          examples: ["reconciliation"]
        },
        name: {
          type: "string",
          description: "Name of the data quality check."
        },
        schedule: {
          type: "string",
          description: "Rule execution schedule details.",
          examples: ["0 20 * * *"]
        },
        scheduler: {
          type: "string",
          description: "The name or type of scheduler used to start the data quality check.",
          examples: ["cron"]
        },
        severity: {
          type: "string",
          description: "The severance of the quality rule.",
          examples: ["info", "warning", "error"]
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        type: {
          type: "string",
          description: "The type of quality check. 'text' is human-readable text that describes the quality of the data. 'library' is a set of maintained predefined quality attributes such as row count or unique. 'sql' is an individual SQL query that returns a value that can be compared. 'custom' is quality attributes that are vendor-specific, such as Soda or Great Expectations.",
          enum: ["text", "library", "sql", "custom"],
          default: "library"
        },
        unit: {
          type: "string",
          description: "Unit the rule is using, popular values are `rows` or `percent`, but any value is allowed.",
          examples: ["rows", "percent"]
        }
      },
      allOf: [
        {
          if: {
            anyOf: [
              {
                properties: {
                  type: {
                    const: "library"
                  }
                },
                required: ["type"]
              },
              {
                properties: {
                  metric: {
                    type: "string"
                  }
                },
                required: ["metric"]
              }
            ]
          },
          then: {
            $ref: "#/$defs/DataQualityLibrary"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/DataQualitySql"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "custom"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/DataQualityCustom"
          }
        }
      ],
      unevaluatedProperties: false
    },
    DataQualityChecks: {
      type: "array",
      description: "Data quality rules with all the relevant information for rule setup and execution.",
      items: {
        $ref: "#/$defs/DataQuality"
      }
    },
    DataQualityOperators: {
      type: "object",
      description: "Common comparison operators for data quality checks.",
      anyOf: [
        {
          properties: {
            mustBe: {
              description: "Must be equal to the value to be valid. When using numbers, it is equivalent to '='."
            }
          },
          required: ["mustBe"]
        },
        {
          properties: {
            mustNotBe: {
              description: "Must not be equal to the value to be valid. When using numbers, it is equivalent to '!='."
            }
          },
          required: ["mustNotBe"]
        },
        {
          properties: {
            mustBeGreaterThan: {
              type: "number",
              description: "Must be greater than the value to be valid. It is equivalent to '>'."
            }
          },
          required: ["mustBeGreaterThan"]
        },
        {
          properties: {
            mustBeGreaterOrEqualTo: {
              type: "number",
              description: "Must be greater than or equal to the value to be valid. It is equivalent to '>='."
            }
          },
          required: ["mustBeGreaterOrEqualTo"]
        },
        {
          properties: {
            mustBeLessThan: {
              type: "number",
              description: "Must be less than the value to be valid. It is equivalent to '<'."
            }
          },
          required: ["mustBeLessThan"]
        },
        {
          properties: {
            mustBeLessOrEqualTo: {
              type: "number",
              description: "Must be less than or equal to the value to be valid. It is equivalent to '<='."
            }
          },
          required: ["mustBeLessOrEqualTo"]
        },
        {
          properties: {
            mustBeBetween: {
              type: "array",
              description: "Must be between the two numbers to be valid. Smallest number first in the array.",
              minItems: 2,
              maxItems: 2,
              uniqueItems: true,
              items: {
                type: "number"
              }
            }
          },
          required: ["mustBeBetween"]
        },
        {
          properties: {
            mustNotBeBetween: {
              type: "array",
              description: "Must not be between the two numbers to be valid. Smallest number first in the array.",
              minItems: 2,
              maxItems: 2,
              uniqueItems: true,
              items: {
                type: "number"
              }
            }
          },
          required: ["mustNotBeBetween"]
        }
      ]
    },
    DataQualityLibrary: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/DataQualityOperators"
        }
      ],
      properties: {
        metric: {
          type: "string",
          description: "Define a data quality check based on the predefined metrics as per ODCS.",
          enum: ["nullValues", "missingValues", "invalidValues", "duplicateValues", "rowCount"]
        },
        rule: {
          type: "string",
          deprecated: true,
          description: "Use metric instead"
        },
        arguments: {
          type: "object",
          description: "Additional arguments for the metric, if needed."
        }
      },
      required: ["metric"]
    },
    DataQualitySql: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/DataQualityOperators"
        }
      ],
      properties: {
        query: {
          type: "string",
          description: "Query string that adheres to the dialect of the provided server.",
          examples: ["SELECT COUNT(*) FROM ${table} WHERE ${column} IS NOT NULL"]
        }
      },
      required: ["query"]
    },
    DataQualityCustom: {
      type: "object",
      properties: {
        engine: {
          type: "string",
          description: "Name of the engine which executes the data quality checks.",
          examples: ["soda", "great-expectations", "monte-carlo", "dbt"]
        },
        implementation: {
          oneOf: [
            {
              type: "string"
            },
            {
              type: "object"
            }
          ]
        }
      },
      required: ["engine", "implementation"]
    },
    AuthoritativeDefinitions: {
      type: "array",
      description: "List of links to sources that provide more details on the dataset; examples would be a link to an external definition, a training video, a git repo, data catalog, or another tool. Authoritative definitions follow the same structure in the standard.",
      items: {
        type: "object",
        properties: {
          id: {
            $ref: "#/$defs/StableId"
          },
          url: {
            type: "string",
            description: "URL to the authority."
          },
          type: {
            type: "string",
            description: "Type of definition for authority: v2.3 adds standard values: `businessDefinition`, `transformationImplementation`, `videoTutorial`, `tutorial`, and `implementation`.",
            examples: ["businessDefinition", "transformationImplementation", "videoTutorial", "tutorial", "implementation"]
          },
          description: {
            type: "string",
            description: "Description of the authoritative definition for humans."
          }
        },
        required: ["url", "type"],
        additionalProperties: false
      }
    },
    Support: {
      type: "array",
      description: "Top level for support channels.",
      items: {
        $ref: "#/$defs/SupportItem"
      }
    },
    SupportItem: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        channel: {
          type: "string",
          description: "Channel name or identifier."
        },
        url: {
          type: "string",
          description: "Access URL using normal [URL scheme](https://en.wikipedia.org/wiki/URL#Syntax) (https, mailto, etc.)."
        },
        description: {
          type: "string",
          description: "Description of the channel, free text."
        },
        tool: {
          type: "string",
          description: "Name of the tool, value can be `email`, `slack`, `teams`, `discord`, `ticket`, `googlechat`, or `other`.",
          examples: ["email", "slack", "teams", "discord", "ticket", "googlechat", "other"]
        },
        scope: {
          type: "string",
          description: "Scope can be: `interactive`, `announcements`, `issues`, `notifications`.",
          examples: ["interactive", "announcements", "issues", "notifications"]
        },
        invitationUrl: {
          type: "string",
          description: "Some tools uses invitation URL for requesting or subscribing. Follows the [URL scheme](https://en.wikipedia.org/wiki/URL#Syntax)."
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      required: ["channel"],
      additionalProperties: false
    },
    Pricing: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        priceAmount: {
          type: "number",
          description: "Subscription price per unit of measure in `priceUnit`."
        },
        priceCurrency: {
          type: "string",
          description: "Currency of the subscription price in `price.priceAmount`."
        },
        priceUnit: {
          type: "string",
          description: "The unit of measure for calculating cost. Examples megabyte, gigabyte."
        }
      },
      additionalProperties: false
    },
    TeamMember: {
      type: "object",
      description: "Team member information.",
      additionalProperties: false,
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        username: {
          type: "string",
          description: "The user's username or email."
        },
        name: {
          type: "string",
          description: "The user's name."
        },
        description: {
          type: "string",
          description: "The user's description."
        },
        role: {
          type: "string",
          description: "The user's job role; Examples might be owner, data steward. There is no limit on the role."
        },
        dateIn: {
          type: "string",
          format: "date",
          description: "The date when the user joined the team."
        },
        dateOut: {
          type: "string",
          format: "date",
          description: "The date when the user ceased to be part of the team."
        },
        replacedByUsername: {
          type: "string",
          description: "The username of the user who replaced the previous user."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        }
      },
      required: ["username"]
    },
    Team: {
      type: "object",
      description: "Team information.",
      additionalProperties: false,
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        name: {
          type: "string",
          description: "Team name."
        },
        description: {
          type: "string",
          description: "Team description."
        },
        members: {
          type: "array",
          description: "List of members.",
          items: {
            $ref: "#/$defs/TeamMember"
          }
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        }
      }
    },
    Role: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        role: {
          type: "string",
          description: "Name of the IAM role that provides access to the dataset."
        },
        description: {
          type: "string",
          description: "Description of the IAM role and its permissions."
        },
        access: {
          type: "string",
          description: "The type of access provided by the IAM role."
        },
        firstLevelApprovers: {
          type: "string",
          description: "The name(s) of the first-level approver(s) of the role."
        },
        secondLevelApprovers: {
          type: "string",
          description: "The name(s) of the second-level approver(s) of the role."
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      required: ["role"],
      additionalProperties: false
    },
    ServiceLevelAgreementProperty: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        property: {
          type: "string",
          description: "Specific property in SLA, check the periodic table. May requires units (more details to come)."
        },
        value: {
          anyOf: [
            {
              type: "string"
            },
            {
              type: "number"
            },
            {
              type: "integer"
            },
            {
              type: "boolean"
            },
            {
              type: "null"
            }
          ],
          description: "Agreement value. The label will change based on the property itself."
        },
        valueExt: {
          $ref: "#/$defs/AnyNonCollectionType",
          description: "Extended agreement value. The label will change based on the property itself."
        },
        unit: {
          type: "string",
          description: "**d**, day, days for days; **y**, yr, years for years, etc. Units use the ISO standard."
        },
        element: {
          type: "string",
          description: "Element(s) to check on. Multiple elements should be extremely rare and, if so, separated by commas."
        },
        driver: {
          type: "string",
          description: "Describes the importance of the SLA from the list of: `regulatory`, `analytics`, or `operational`.",
          examples: ["regulatory", "analytics", "operational"]
        },
        description: {
          type: "string",
          description: "Description of the SLA for humans.",
          examples: ["99.9% of the time, data is available by 6 AM UTC"]
        },
        scheduler: {
          type: "string",
          description: "Name of the scheduler, can be cron or any tool your organization support.",
          examples: ["cron"]
        },
        schedule: {
          type: "string",
          description: "Configuration information for the scheduling tool, for cron a possible value is 0 20 * * *.",
          examples: ["0 20 * * *"]
        }
      },
      required: ["property", "value"],
      additionalProperties: false
    },
    CustomProperties: {
      type: "array",
      description: "A list of key/value pairs for custom properties.",
      items: {
        $ref: "#/$defs/CustomProperty"
      }
    },
    CustomProperty: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        property: {
          type: "string",
          description: "The name of the key. Names should be in camel case–the same as if they were permanent properties in the contract."
        },
        value: {
          $ref: "#/$defs/AnyType",
          description: "The value of the key."
        },
        description: {
          type: "string",
          description: "Description of the custom property."
        }
      },
      required: ["property", "value"],
      additionalProperties: false
    },
    AnyType: {
      anyOf: [
        {
          type: "string"
        },
        {
          type: "number"
        },
        {
          type: "integer"
        },
        {
          type: "boolean"
        },
        {
          type: "null"
        },
        {
          type: "array"
        },
        {
          type: "object"
        }
      ]
    },
    AnyNonCollectionType: {
      anyOf: [
        {
          type: "string"
        },
        {
          type: "number"
        },
        {
          type: "integer"
        },
        {
          type: "boolean"
        },
        {
          type: "null"
        }
      ]
    },
    RelationshipBase: {
      type: "object",
      description: "Base definition for relationships between properties, typically for foreign key constraints.",
      properties: {
        type: {
          type: "string",
          description: "The type of relationship. Defaults to 'foreignKey'.",
          default: "foreignKey",
          enum: ["foreignKey"]
        },
        from: {
          oneOf: [
            {
              anyOf: [
                {
                  $ref: "#/$defs/ShorthandReference"
                },
                {
                  $ref: "#/$defs/FullyQualifiedReference"
                }
              ],
              description: "Source property reference using fully qualified or shorthand notation."
            },
            {
              type: "array",
              description: "Array of source properties for composite keys.",
              items: {
                anyOf: [
                  {
                    $ref: "#/$defs/ShorthandReference"
                  },
                  {
                    $ref: "#/$defs/FullyQualifiedReference"
                  }
                ]
              },
              minItems: 1
            }
          ],
          description: "Source property or properties."
        },
        to: {
          oneOf: [
            {
              anyOf: [
                {
                  $ref: "#/$defs/ShorthandReference"
                },
                {
                  $ref: "#/$defs/FullyQualifiedReference"
                }
              ],
              description: "Target property reference using fully qualified or shorthand notation."
            },
            {
              type: "array",
              description: "Array of target properties for composite keys.",
              items: {
                anyOf: [
                  {
                    $ref: "#/$defs/ShorthandReference"
                  },
                  {
                    $ref: "#/$defs/FullyQualifiedReference"
                  }
                ]
              },
              minItems: 1
            }
          ],
          description: "Target property or properties to reference."
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      }
    },
    RelationshipSchemaLevel: {
      type: "object",
      description: "Relationship definition at schema level, requiring both 'from' and 'to' fields with matching types.",
      allOf: [
        {
          $ref: "#/$defs/RelationshipBase"
        },
        {
          required: ["from", "to"]
        },
        {
          oneOf: [
            {
              description: "Single-column relationship - both fields must be strings",
              properties: {
                from: {
                  type: "string"
                },
                to: {
                  type: "string"
                }
              }
            },
            {
              description: "Composite key relationship - both fields must be arrays with matching lengths",
              properties: {
                from: {
                  type: "array",
                  items: {
                    type: "string"
                  },
                  minItems: 1
                },
                to: {
                  type: "array",
                  items: {
                    type: "string"
                  },
                  minItems: 1
                }
              }
            }
          ]
        }
      ],
      unevaluatedProperties: false
    },
    RelationshipPropertyLevel: {
      type: "object",
      description: "Relationship definition at property level, where 'from' is implicitly the current property.",
      allOf: [
        {
          $ref: "#/$defs/RelationshipBase"
        },
        {
          type: "object",
          required: ["to"]
        },
        {
          not: {
            required: ["from"]
          },
          description: "The 'from' field must not be specified at property level as it is implicitly derived from the property context"
        }
      ],
      unevaluatedProperties: false
    },
    Relationship: {
      description: "Compatibility wrapper for relationship definitions.",
      oneOf: [
        {
          $ref: "#/$defs/RelationshipSchemaLevel"
        },
        {
          $ref: "#/$defs/RelationshipPropertyLevel"
        }
      ]
    }
  }
};
// schemas/official/odcs-v3.2.0.json
var odcs_v3_2_0_default = {
  $schema: "https://json-schema.org/draft/2019-09/schema",
  title: "Open Data Contract Standard (ODCS)",
  description: "An open data contract specification to establish agreement between data producers and consumers.",
  type: "object",
  properties: {
    version: {
      type: "string",
      description: "Current version of the data contract."
    },
    kind: {
      type: "string",
      default: "DataContract",
      description: "The kind of file this is. Valid value is `DataContract`.",
      enum: ["DataContract"]
    },
    apiVersion: {
      type: "string",
      default: "v3.2.0",
      description: "Version of the standard used to build data contract. Default value is v3.2.0.",
      enum: ["v3.2.0", "v3.1.0", "v3.0.2", "v3.0.1", "v3.0.0", "v2.2.2", "v2.2.1", "v2.2.0"]
    },
    id: {
      type: "string",
      description: "A unique identifier used to reduce the risk of dataset name collisions, such as a UUID."
    },
    name: {
      type: "string",
      description: "Name of the data contract."
    },
    tenant: {
      type: "string",
      description: "Indicates the property the data is primarily associated with. Value is case insensitive."
    },
    tags: {
      $ref: "#/$defs/Tags"
    },
    status: {
      type: "string",
      description: "Current status of the dataset.",
      examples: [
        "proposed",
        "draft",
        "active",
        "deprecated",
        "retired"
      ]
    },
    servers: {
      type: "array",
      description: "List of servers where the datasets reside.",
      items: {
        $ref: "#/$defs/Server"
      }
    },
    dataProduct: {
      type: "string",
      description: "The name of the data product. DEPRECATED since v3.1.0.",
      deprecated: true
    },
    description: {
      type: "object",
      description: "High level description of the dataset.",
      properties: {
        usage: {
          type: "string",
          description: "Intended usage of the dataset."
        },
        purpose: {
          type: "string",
          description: "Purpose of the dataset."
        },
        limitations: {
          type: "string",
          description: "Limitations of the dataset."
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      }
    },
    domain: {
      type: "string",
      description: "Name of the logical data domain.",
      examples: ["imdb_ds_aggregate", "receiver_profile_out", "transaction_profile_out"]
    },
    context: {
      $ref: "#/$defs/Context"
    },
    schema: {
      type: "array",
      description: "A list of elements within the schema to be cataloged.",
      items: {
        $ref: "#/$defs/SchemaObject"
      }
    },
    support: {
      $ref: "#/$defs/Support"
    },
    price: {
      $ref: "#/$defs/Pricing"
    },
    team: {
      oneOf: [
        {
          $ref: "#/$defs/Team",
          description: "Team information object with members array (v3.1.0+)."
        },
        {
          type: "array",
          description: "DEPRECATED: Array of team members. Use the Team object structure instead. This array format is maintained for backward compatibility with v3.0.2 and earlier versions and will be removed in ODCS 4.0.",
          deprecated: true,
          items: {
            $ref: "#/$defs/TeamMember"
          }
        }
      ]
    },
    roles: {
      type: "array",
      description: "A list of roles that will provide user access to the dataset.",
      items: {
        $ref: "#/$defs/Role"
      }
    },
    slaDefaultElement: {
      type: "string",
      description: "DEPRECATED SINCE 3.1. WILL BE REMOVED IN ODCS 4.0. Element (using the element path notation) to do the checks on.",
      deprecated: true
    },
    slaProperties: {
      type: "array",
      description: "A list of key/value pairs for SLA specific properties. There is no limit on the type of properties (more details to come).",
      items: {
        $ref: "#/$defs/ServiceLevelAgreementProperty"
      }
    },
    authoritativeDefinitions: {
      $ref: "#/$defs/AuthoritativeDefinitions"
    },
    customProperties: {
      $ref: "#/$defs/CustomProperties"
    },
    contractCreatedTs: {
      type: "string",
      format: "date-time",
      description: "Timestamp in UTC of when the data contract was created."
    }
  },
  required: ["version", "apiVersion", "kind", "id"],
  additionalProperties: false,
  unevaluatedProperties: false,
  $defs: {
    Context: {
      description: "AI and semantic context block (RFC-0038). Structured guidance for AI agents, LLMs, BI tools, and semantic layer platforms. Optional and additive.",
      oneOf: [
        {
          type: "string",
          description: "Shorthand: equivalent to providing instructions only."
        },
        {
          type: "object",
          properties: {
            instructions: {
              type: "string",
              description: "Natural language guidance for AI agents and tools on how to use this entity. Equivalent to a system prompt scoped to this level."
            },
            verifiedStatements: {
              type: "array",
              description: "Canonical questions (entries without `answer`) and verified Q&A pairs (entries with `answer`).",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "Stable identifier for the entry." },
                  question: { type: "string", description: "The canonical question." },
                  answer: { type: "string", description: "The expected response or result description." },
                  authoritativeDefinitions: { $ref: "#/$defs/AuthoritativeDefinitions" },
                  tags: { type: "array", items: { type: "string" } },
                  customProperties: { $ref: "#/$defs/CustomProperties" }
                },
                required: ["question"],
                additionalProperties: false
              }
            },
            constraints: {
              type: "array",
              description: "Negative guidance: what AI agents must NOT do with this entity.",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "Stable identifier for the constraint." },
                  constraint: { type: "string", description: "The constraint text (negative guidance for AI agents)." },
                  authoritativeDefinitions: { $ref: "#/$defs/AuthoritativeDefinitions" },
                  tags: { type: "array", items: { type: "string" } },
                  customProperties: { $ref: "#/$defs/CustomProperties" }
                },
                required: ["constraint"],
                additionalProperties: false
              }
            }
          },
          additionalProperties: false
        }
      ]
    },
    ShorthandReference: {
      type: "string",
      description: "Shorthand notation using name fields (table_name.column_name)",
      pattern: "^[A-Za-z_][A-Za-z0-9_\\-]*(\\.[A-Za-z_][A-Za-z0-9_\\-]*)+$"
    },
    FullyQualifiedReference: {
      type: "string",
      description: "Fully qualified notation using id fields (section/id/properties/id), optionally prefixed with external file reference",
      pattern: "^(?:(?:https?:\\/\\/)?[A-Za-z0-9._\\-\\/]+\\.ya?ml#)?\\/?[A-Za-z_][A-Za-z0-9_]*\\/[^\\s.#/\\\\@!%&^]+(?:\\/[A-Za-z_][A-Za-z0-9_]*\\/[^\\s.#/\\\\@!%&^]+)*$"
    },
    StableId: {
      type: "string",
      description: "Stable technical identifier for references. Must be unique within its containing array. Per RFC-0026a an id cannot contain '.', '#', '/', '\\', '@', '!', '%', '&' or '^', nor whitespace.",
      pattern: "^[^\\s.#/\\\\@!%&^]+$"
    },
    Port: {
      type: ["integer", "string"],
      description: "A network port: an integer, or a string, e.g. to hold a variable reference such as ${DB_PORT} resolved at runtime (RFC 0050)."
    },
    Server: {
      type: "object",
      description: "Data source details of where data is physically stored.",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        server: {
          type: "string",
          description: "Identifier of the server."
        },
        type: {
          type: "string",
          description: "Type of the server.",
          enum: [
            "api",
            "athena",
            "azure",
            "bigquery",
            "btrieve",
            "clickhouse",
            "databricks",
            "denodo",
            "dremio",
            "duckdb",
            "exasol",
            "fastobjects",
            "glue",
            "hana",
            "cloudsql",
            "db2",
            "hive",
            "iceberg",
            "impala",
            "informix",
            "ingres",
            "kafka",
            "kinesis",
            "local",
            "mysql",
            "oracle",
            "poet",
            "postgresql",
            "postgres",
            "presto",
            "pubsub",
            "redshift",
            "s3",
            "sftp",
            "snowflake",
            "sqlserver",
            "synapse",
            "teradata",
            "trino",
            "vectorwise",
            "versant",
            "vertica",
            "zen",
            "custom"
          ]
        },
        description: {
          type: "string",
          description: "Description of the server."
        },
        environment: {
          type: "string",
          description: "Environment of the server.",
          examples: ["prod", "preprod", "dev", "uat"]
        },
        roles: {
          type: "array",
          description: "List of roles that have access to the server.",
          items: {
            $ref: "#/$defs/Role"
          }
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      allOf: [
        {
          if: {
            properties: {
              type: {
                const: "api"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ApiServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "athena"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/AthenaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "azure"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/AzureServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "bigquery"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/BigQueryServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "btrieve"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ZenServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "clickhouse"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ClickHouseServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "databricks"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DatabricksServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "denodo"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DenodoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "dremio"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DremioServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "duckdb"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/DuckdbServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "exasol"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ExasolServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "fastobjects"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PoetServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "glue"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/GlueServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "cloudsql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/GoogleCloudSqlServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "db2"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/IBMDB2Server"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "hive"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/HiveServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "impala"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ImpalaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "informix"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/InformixServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "ingres"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/IngresServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "zen"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/ZenServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "custom"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/CustomServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "kafka"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/KafkaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "kinesis"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/KinesisServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "local"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/LocalServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "mysql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/MySqlServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "oracle"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/OracleServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "poet"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PoetServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "hana"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/HanaServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "iceberg"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/IcebergServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "postgresql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PostgresServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "postgres"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PostgresServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "presto"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PrestoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "pubsub"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/PubSubServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "redshift"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/RedshiftServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "s3"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/S3Server"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sftp"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SftpServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "snowflake"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SnowflakeServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sqlserver"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SqlserverServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "synapse"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/SynapseServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "teradata"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/TeradataServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "trino"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/TrinoServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "vectorwise"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/VectorwiseServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "versant"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/VersantServer"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "vertica"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/ServerSource/VerticaServer"
          }
        }
      ],
      required: ["server", "type"],
      unevaluatedProperties: false
    },
    ServerSource: {
      ApiServer: {
        type: "object",
        title: "AthenaServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "The url to the API.",
            examples: [
              "https://api.example.com/v1"
            ]
          }
        },
        required: [
          "location"
        ]
      },
      AthenaServer: {
        type: "object",
        title: "AthenaServer",
        properties: {
          stagingDir: {
            type: "string",
            format: "uri",
            description: "Amazon Athena automatically stores query results and metadata information for each query that runs in a query result location that you can specify in Amazon S3.",
            examples: [
              "s3://my_storage_account_name/my_container/path"
            ]
          },
          schema: {
            type: "string",
            description: "Identify the schema in the data source in which your tables exist."
          },
          catalog: {
            type: "string",
            description: "Identify the name of the Data Source, also referred to as a Catalog.",
            default: "awsdatacatalog"
          },
          regionName: {
            type: "string",
            description: "The region your AWS account uses.",
            examples: ["eu-west-1"]
          },
          workgroup: {
            type: "string",
            description: "The Athena workgroup to use. Workgroups can enforce query result location and other client-side settings via the 'Override client-side settings' option.",
            examples: ["primary"]
          }
        },
        required: [
          "schema"
        ]
      },
      AzureServer: {
        type: "object",
        title: "AzureServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "Fully qualified path to Azure Blob Storage or Azure Data Lake Storage (ADLS), supports globs.",
            examples: [
              "az://my_storage_account_name.blob.core.windows.net/my_container/path/*.parquet",
              "abfss://my_storage_account_name.dfs.core.windows.net/my_container_name/path/*.parquet"
            ]
          },
          format: {
            type: "string",
            examples: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          encoding: {
            type: "string",
            description: "The expected character encoding for data payloads exposed through this server, for example UTF-8, ISO-8859-1, ASCII or UTF-16.",
            examples: [
              "UTF-8",
              "ISO-8859-1",
              "ASCII",
              "UTF-16"
            ]
          },
          delimiter: {
            type: "string",
            examples: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location",
          "format"
        ]
      },
      BigQueryServer: {
        type: "object",
        title: "BigQueryServer",
        properties: {
          project: {
            type: "string",
            description: "The GCP project name."
          },
          dataset: {
            type: "string",
            description: "The GCP dataset name."
          }
        },
        required: [
          "project",
          "dataset"
        ]
      },
      ClickHouseServer: {
        type: "object",
        title: "ClickHouseServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the ClickHouse server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port to the ClickHouse server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      DatabricksServer: {
        type: "object",
        title: "DatabricksServer",
        properties: {
          host: {
            type: "string",
            description: "The Databricks host",
            examples: [
              "dbc-abcdefgh-1234.cloud.databricks.com"
            ]
          },
          catalog: {
            type: "string",
            description: "The name of the Hive or Unity catalog"
          },
          schema: {
            type: "string",
            description: "The schema name in the catalog"
          }
        },
        required: [
          "catalog",
          "schema"
        ]
      },
      DenodoServer: {
        type: "object",
        title: "DenodoServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Denodo server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port of the Denodo server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port"
        ]
      },
      DremioServer: {
        type: "object",
        title: "DremioServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Dremio server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port of the Dremio server."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port"
        ]
      },
      DuckdbServer: {
        type: "object",
        title: "DuckdbServer",
        properties: {
          database: {
            type: "string",
            description: "Path to duckdb database file."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "database"
        ]
      },
      ExasolServer: {
        type: "object",
        title: "ExasolServer",
        properties: {
          host: {
            type: "string",
            description: "Host of the Exasol server. May be a cluster connection range.",
            examples: [
              "exasol.acme.com",
              "n11..14.acme.com"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Port of the Exasol server.",
            default: 8563,
            examples: [
              8563
            ]
          },
          schema: {
            type: "string",
            description: "Name of the schema."
          }
        },
        required: [
          "host"
        ]
      },
      GlueServer: {
        type: "object",
        title: "GlueServer",
        properties: {
          account: {
            type: "string",
            description: "The AWS Glue account",
            examples: [
              "1234-5678-9012"
            ]
          },
          database: {
            type: "string",
            description: "The AWS Glue database name",
            examples: [
              "my_database"
            ]
          },
          location: {
            type: "string",
            format: "uri",
            description: "The AWS S3 path. Must be in the form of a URL.",
            examples: [
              "s3://datacontract-example-orders-latest/data/{model}"
            ]
          },
          format: {
            type: "string",
            description: "The format of the files",
            examples: [
              "parquet",
              "csv",
              "json",
              "delta"
            ]
          },
          encoding: {
            type: "string",
            description: "The expected character encoding for data payloads exposed through this server, for example UTF-8, ISO-8859-1, ASCII or UTF-16.",
            examples: [
              "UTF-8",
              "ISO-8859-1",
              "ASCII",
              "UTF-16"
            ]
          }
        },
        required: [
          "account",
          "database"
        ]
      },
      GoogleCloudSqlServer: {
        type: "object",
        title: "GoogleCloudSqlServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Google Cloud Sql server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port of the Google Cloud Sql server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      },
      IBMDB2Server: {
        type: "object",
        title: "IBMDB2Server",
        properties: {
          host: {
            type: "string",
            description: "The host of the IBM DB2 server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port of the IBM DB2 server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      HiveServer: {
        type: "object",
        title: "HiveServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Hive server. "
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port to the Hive server. Defaults to 10000."
          },
          database: {
            type: "string",
            description: "The name of the Hive database."
          }
        },
        required: [
          "host",
          "database"
        ]
      },
      ImpalaServer: {
        type: "object",
        title: "ImpalaServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Impala server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port to the Impala server. Defaults to 21050."
          },
          database: {
            type: "string",
            description: "The name of the Impala database."
          }
        },
        required: [
          "host",
          "database"
        ]
      },
      InformixServer: {
        type: "object",
        title: "InformixServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Informix server. "
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port to the Informix server. Defaults to 9088."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "database"
        ]
      },
      IngresServer: {
        type: "object",
        title: "IngresServer",
        properties: {
          database: {
            type: "string",
            description: "Database name to connect to on the Ingres instance.",
            examples: [
              "sales"
            ]
          },
          host: {
            type: "string",
            description: "Hostname or IP address of the Ingres server.",
            examples: [
              "ingres.acme.com"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Connection port for the Ingres Data Access Server (DAS) / SQL connections.",
            default: 21064,
            examples: [
              21064
            ]
          }
        },
        required: [
          "database",
          "host"
        ]
      },
      ZenServer: {
        type: "object",
        title: "ZenServer",
        properties: {
          host: {
            type: "string",
            description: "Hostname or IP address of the Zen server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Zen server SQL connections port. Defaults to 1583."
          },
          database: {
            type: "string",
            description: "Database name to connect to on the Zen server."
          }
        },
        required: ["host", "database"]
      },
      CustomServer: {
        type: "object",
        title: "CustomServer",
        properties: {
          account: {
            type: "string",
            description: "Account used by the server."
          },
          catalog: {
            type: "string",
            description: "Name of the catalog."
          },
          database: {
            type: "string",
            description: "Name of the database."
          },
          dataset: {
            type: "string",
            description: "Name of the dataset."
          },
          delimiter: {
            type: "string",
            description: "Delimiter."
          },
          endpointUrl: {
            type: "string",
            description: "Server endpoint.",
            format: "uri"
          },
          format: {
            type: "string",
            description: "File format."
          },
          encoding: {
            type: "string",
            description: "The expected character encoding for data payloads exposed through this server, for example UTF-8, ISO-8859-1, ASCII or UTF-16.",
            examples: [
              "UTF-8",
              "ISO-8859-1",
              "ASCII",
              "UTF-16"
            ]
          },
          host: {
            type: "string",
            description: "Host name or IP address."
          },
          location: {
            type: "string",
            description: "A URL to a location.",
            format: "uri"
          },
          path: {
            type: "string",
            description: "Relative or absolute path to the data file(s)."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Port to the server. No default value is assumed for custom servers."
          },
          project: {
            type: "string",
            description: "Project name."
          },
          region: {
            type: "string",
            description: "Cloud region."
          },
          regionName: {
            type: "string",
            description: "Region name."
          },
          schema: {
            type: "string",
            description: "Name of the schema."
          },
          serviceName: {
            type: "string",
            description: "Name of the service."
          },
          stagingDir: {
            type: "string",
            description: "Staging directory."
          },
          warehouse: {
            type: "string",
            description: "Name of the cluster or warehouse."
          },
          stream: {
            type: "string",
            description: "Name of the data stream."
          }
        }
      },
      KafkaServer: {
        type: "object",
        title: "KafkaServer",
        description: "Kafka Server",
        properties: {
          host: {
            type: "string",
            description: "The bootstrap server of the kafka cluster."
          },
          format: {
            type: "string",
            description: "The format of the messages.",
            examples: ["json", "avro", "protobuf", "xml"],
            default: "json"
          },
          encoding: {
            type: "string",
            description: "The expected character encoding for data payloads exposed through this server, for example UTF-8, ISO-8859-1, ASCII or UTF-16.",
            examples: [
              "UTF-8",
              "ISO-8859-1",
              "ASCII",
              "UTF-16"
            ]
          }
        },
        required: [
          "host"
        ]
      },
      KinesisServer: {
        type: "object",
        title: "KinesisDataStreamsServer",
        description: "Kinesis Data Streams Server",
        properties: {
          region: {
            type: "string",
            description: "AWS region.",
            examples: [
              "eu-west-1"
            ]
          },
          format: {
            type: "string",
            description: "The format of the record",
            examples: [
              "json",
              "avro",
              "protobuf"
            ]
          },
          encoding: {
            type: "string",
            description: "The expected character encoding for data payloads exposed through this server, for example UTF-8, ISO-8859-1, ASCII or UTF-16.",
            examples: [
              "UTF-8",
              "ISO-8859-1",
              "ASCII",
              "UTF-16"
            ]
          }
        }
      },
      LocalServer: {
        type: "object",
        title: "LocalServer",
        properties: {
          path: {
            type: "string",
            description: "The relative or absolute path to the data file(s).",
            examples: [
              "./folder/data.parquet",
              "./folder/*.parquet"
            ]
          },
          format: {
            type: "string",
            description: "The format of the file(s)",
            examples: [
              "json",
              "parquet",
              "delta",
              "csv"
            ]
          },
          encoding: {
            type: "string",
            description: "The expected character encoding for data payloads exposed through this server, for example UTF-8, ISO-8859-1, ASCII or UTF-16.",
            examples: [
              "UTF-8",
              "ISO-8859-1",
              "ASCII",
              "UTF-16"
            ]
          }
        },
        required: [
          "path",
          "format"
        ]
      },
      MySqlServer: {
        type: "object",
        title: "MySqlServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the MySql server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port of the MySql server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      OracleServer: {
        type: "object",
        title: "OracleServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the oracle server",
            examples: [
              "localhost"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port to the oracle server.",
            examples: [
              1523
            ]
          },
          serviceName: {
            type: "string",
            description: "The name of the service.",
            examples: [
              "service"
            ]
          }
        },
        required: [
          "host",
          "port",
          "serviceName"
        ]
      },
      PoetServer: {
        type: "object",
        title: "PoetServer",
        properties: {
          database: {
            type: "string",
            description: "Database name to connect to on the FastObjects instance.",
            examples: [
              "parts_catalog"
            ]
          },
          host: {
            type: "string",
            description: "Hostname or IP address of the FastObjects server. The literal LOCAL selects the in-process embedded engine.",
            default: "LOCAL",
            examples: [
              "LOCAL",
              "fastobjects02.acme.com"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Connection port for FastObjects connections.",
            default: 6001,
            examples: [
              6001
            ]
          }
        },
        required: [
          "database"
        ]
      },
      PostgresServer: {
        type: "object",
        title: "PostgresServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Postgres server"
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port to the Postgres server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      },
      HanaServer: {
        type: "object",
        title: "HanaServer",
        properties: {
          host: {
            type: "string",
            description: "Host of the HANA server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Port of the HANA server."
          },
          database: {
            type: "string",
            description: "Name of the database (tenant)."
          },
          schema: {
            type: "string",
            description: "Name of the schema."
          }
        },
        required: [
          "host"
        ]
      },
      IcebergServer: {
        type: "object",
        title: "IcebergServer",
        properties: {
          catalog: {
            type: "string",
            description: "Catalog name as registered in the query engine or catalog service.",
            examples: ["my_catalog"]
          },
          catalogUrl: {
            type: "string",
            format: "uri",
            description: "URL of the Iceberg compatible REST catalog service (Polaris, S3 Tables, Nessie, Unity Catalog, Glue, etc.)",
            examples: ["https://my-catalog-service.com"]
          },
          namespace: {
            type: "string",
            description: "Dot-separated namespace/schema path within the catalog (e.g. db.schema or just db)."
          },
          warehouse: {
            type: "string",
            description: "Logical catalog or base location for the catalog to use.",
            examples: ["s3://my-bucket/warehouse/sales/", "production", "development"]
          }
        },
        required: [
          "catalog",
          "catalogUrl"
        ]
      },
      PrestoServer: {
        type: "object",
        title: "PrestoServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Presto server",
            examples: [
              "localhost:8080"
            ]
          },
          catalog: {
            type: "string",
            description: "The name of the catalog.",
            examples: [
              "postgres"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema.",
            examples: [
              "public"
            ]
          }
        },
        required: [
          "host"
        ]
      },
      PubSubServer: {
        type: "object",
        title: "PubSubServer",
        properties: {
          project: {
            type: "string",
            description: "The GCP project name."
          }
        },
        required: [
          "project"
        ]
      },
      RedshiftServer: {
        type: "object",
        title: "RedshiftServer",
        properties: {
          host: {
            type: "string",
            description: "An optional string describing the server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          },
          region: {
            type: "string",
            description: "AWS region of Redshift server.",
            examples: ["us-east-1"]
          },
          account: {
            type: "string",
            description: "The account used by the server."
          }
        },
        required: [
          "database",
          "schema"
        ]
      },
      S3Server: {
        type: "object",
        title: "S3Server",
        properties: {
          location: {
            type: "string",
            format: "uri",
            description: "S3 URL, starting with `s3://`",
            examples: [
              "s3://datacontract-example-orders-latest/data/{model}/*.json"
            ]
          },
          endpointUrl: {
            type: "string",
            format: "uri",
            description: "The server endpoint for S3-compatible servers.",
            examples: ["https://minio.example.com"]
          },
          format: {
            type: "string",
            examples: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          encoding: {
            type: "string",
            description: "The expected character encoding for data payloads exposed through this server, for example UTF-8, ISO-8859-1, ASCII or UTF-16.",
            examples: [
              "UTF-8",
              "ISO-8859-1",
              "ASCII",
              "UTF-16"
            ]
          },
          delimiter: {
            type: "string",
            examples: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location"
        ]
      },
      SftpServer: {
        type: "object",
        title: "SftpServer",
        properties: {
          location: {
            type: "string",
            format: "uri",
            pattern: "^sftp://.*",
            description: "SFTP URL, starting with `sftp://`",
            examples: [
              "sftp://123.123.12.123/{model}/*.json"
            ]
          },
          format: {
            type: "string",
            examples: [
              "parquet",
              "delta",
              "json",
              "csv"
            ],
            description: "File format."
          },
          encoding: {
            type: "string",
            description: "The expected character encoding for data payloads exposed through this server, for example UTF-8, ISO-8859-1, ASCII or UTF-16.",
            examples: [
              "UTF-8",
              "ISO-8859-1",
              "ASCII",
              "UTF-16"
            ]
          },
          delimiter: {
            type: "string",
            examples: [
              "new_line",
              "array"
            ],
            description: "Only for format = json. How multiple json documents are delimited within one file"
          }
        },
        required: [
          "location"
        ]
      },
      SnowflakeServer: {
        type: "object",
        title: "SnowflakeServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the Snowflake server"
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port to the Snowflake server."
          },
          account: {
            type: "string",
            description: "The Snowflake account used by the server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          },
          warehouse: {
            type: "string",
            description: "The name of the cluster of resources that is a Snowflake virtual warehouse."
          }
        },
        required: [
          "account",
          "database",
          "schema"
        ]
      },
      SqlserverServer: {
        type: "object",
        title: "SqlserverServer",
        properties: {
          host: {
            type: "string",
            description: "The host to the database server",
            examples: [
              "localhost"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port to the database server.",
            default: 1433,
            examples: [
              1433
            ]
          },
          database: {
            type: "string",
            description: "The name of the database.",
            examples: [
              "database"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database.",
            examples: [
              "dbo"
            ]
          }
        },
        required: [
          "host",
          "database",
          "schema"
        ]
      },
      SynapseServer: {
        type: "object",
        title: "SynapseServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Synapse server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port of the Synapse server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          }
        },
        required: [
          "host",
          "port",
          "database"
        ]
      },
      TeradataServer: {
        type: "object",
        title: "TeradataServer",
        properties: {
          host: {
            type: "string",
            description: "Host of the Teradata server.",
            examples: [
              "teradata.acme.com"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Port of the Teradata server.",
            default: 1025,
            examples: [
              1025
            ]
          },
          database: {
            type: "string",
            description: "Name of the database."
          }
        },
        required: [
          "host"
        ]
      },
      TrinoServer: {
        type: "object",
        title: "TrinoServer",
        properties: {
          host: {
            type: "string",
            description: "The Trino host URL.",
            examples: [
              "localhost"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The Trino port."
          },
          catalog: {
            type: "string",
            description: "The name of the catalog.",
            examples: [
              "hive"
            ]
          },
          schema: {
            type: "string",
            description: "The name of the schema in the database.",
            examples: [
              "my_schema"
            ]
          }
        },
        required: [
          "host",
          "port",
          "catalog",
          "schema"
        ]
      },
      VectorwiseServer: {
        type: "object",
        title: "VectorwiseServer",
        properties: {
          database: {
            type: "string",
            description: "Database name to connect to on the Analytics Engine server.",
            examples: [
              "warehouse"
            ]
          },
          host: {
            type: "string",
            description: "Hostname or IP address of the Analytics Engine server.",
            examples: [
              "analytics.acme.com"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Connection port for the Data Access Server (DAS) / SQL connections.",
            default: 21064,
            examples: [
              21064
            ]
          }
        },
        required: [
          "database",
          "host"
        ]
      },
      VersantServer: {
        type: "object",
        title: "VersantServer",
        properties: {
          database: {
            type: "string",
            description: "Database name to connect to on the NoSQL Database instance.",
            examples: [
              "policies"
            ]
          },
          host: {
            type: "string",
            description: "Hostname or IP address of the NoSQL Database server.",
            default: "localhost",
            examples: [
              "nosql.acme.com"
            ]
          },
          port: {
            $ref: "#/$defs/Port",
            description: "Connection port for Actian NoSQL Database connections.",
            default: 5019,
            examples: [
              5019
            ]
          }
        },
        required: [
          "database"
        ]
      },
      VerticaServer: {
        type: "object",
        title: "VerticaServer",
        properties: {
          host: {
            type: "string",
            description: "The host of the Vertica server."
          },
          port: {
            $ref: "#/$defs/Port",
            description: "The port of the Vertica server."
          },
          database: {
            type: "string",
            description: "The name of the database."
          },
          schema: {
            type: "string",
            description: "The name of the schema."
          }
        },
        required: [
          "host",
          "port",
          "database",
          "schema"
        ]
      }
    },
    SchemaElement: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        name: {
          type: "string",
          description: "Name of the element."
        },
        physicalType: {
          type: "string",
          description: "The physical element data type in the data source.",
          examples: ["table", "view", "topic", "file"]
        },
        description: {
          type: "string",
          description: "Description of the element."
        },
        businessName: {
          type: "string",
          description: "The business name of the element."
        },
        deprecated: {
          type: "boolean",
          description: "Indicates this element is deprecated and should not be used in new implementations. Defaults to false.",
          default: false
        },
        synonyms: {
          $ref: "#/$defs/Synonyms"
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      }
    },
    SchemaObject: {
      type: "object",
      properties: {
        logicalType: {
          type: "string",
          description: "The logical element data type.",
          enum: ["object"]
        },
        physicalName: {
          type: "string",
          description: "Physical name.",
          examples: ["table_1_2_0"]
        },
        dataGranularityDescription: {
          type: "string",
          description: "Granular level of the data in the object.",
          examples: ["Aggregation by country"]
        },
        properties: {
          type: "array",
          description: "A list of properties for the object.",
          items: {
            $ref: "#/$defs/SchemaProperty"
          }
        },
        relationships: {
          type: "array",
          description: "A list of relationships to other properties. Each relationship must have 'from', 'to' and optionally 'type' field.",
          items: {
            $ref: "#/$defs/RelationshipSchemaLevel"
          }
        },
        quality: {
          $ref: "#/$defs/DataQualityChecks"
        },
        context: {
          $ref: "#/$defs/Context"
        }
      },
      allOf: [
        {
          $ref: "#/$defs/SchemaElement"
        }
      ],
      required: ["name"],
      unevaluatedProperties: false
    },
    SchemaBaseProperty: {
      type: "object",
      properties: {
        primaryKey: {
          type: "boolean",
          description: "Boolean value specifying whether the element is primary or not. Default is false."
        },
        primaryKeyPosition: {
          type: "integer",
          default: -1,
          description: "If element is a primary key, the position of the primary key element. Starts from 1. Example of `account_id, name` being primary key columns, `account_id` has primaryKeyPosition 1 and `name` primaryKeyPosition 2. Default to -1."
        },
        logicalType: {
          type: "string",
          description: "The logical element data type.",
          enum: ["string", "date", "timestamp", "time", "number", "integer", "object", "array", "boolean", "map", "vector"]
        },
        logicalTypeOptions: {
          type: "object",
          description: "Additional optional metadata to describe the logical type."
        },
        physicalType: {
          type: "string",
          description: "The physical element data type in the data source. For example, VARCHAR(2), DOUBLE, INT."
        },
        physicalName: {
          type: "string",
          description: "Physical name.",
          examples: ["col_str_a"]
        },
        required: {
          type: "boolean",
          default: false,
          description: "Indicates if the element may contain Null values; possible values are true and false. Default is false."
        },
        unique: {
          type: "boolean",
          default: false,
          description: "Indicates if the element contains unique values; possible values are true and false. Default is false."
        },
        semanticType: {
          type: "string",
          enum: ["column", "measure", "dimension"],
          default: "column",
          description: "The semantic role the property plays in the data model. `column` (the default) is a physical column in the underlying data store; `measure` is an aggregated value (e.g., `SUM(revenue)`) whose aggregation expression is held in `transformLogic`; `dimension` is a categorical attribute used for grouping and filtering. See RFC 0034."
        },
        partitioned: {
          type: "boolean",
          default: false,
          description: "Indicates if the element is partitioned; possible values are true and false."
        },
        partitionKeyPosition: {
          type: "integer",
          default: -1,
          description: "If element is used for partitioning, the position of the partition element. Starts from 1. Example of `country, year` being partition columns, `country` has partitionKeyPosition 1 and `year` partitionKeyPosition 2. Default to -1."
        },
        classification: {
          type: "string",
          description: "Can be anything, like confidential, restricted, and public to more advanced categorization. Some companies like PayPal, use data classification indicating the class of data in the element; expected values are 1, 2, 3, 4, or 5.",
          examples: ["confidential", "restricted", "public"]
        },
        encryptedName: {
          type: "string",
          description: "The element name within the dataset that contains the encrypted element value. For example, unencrypted element `email_address` might have an encryptedName of `email_address_encrypt`."
        },
        transformSourceObjects: {
          type: "array",
          description: "List of objects in the data source used in the transformation.",
          items: {
            type: "string"
          }
        },
        transformLogic: {
          type: "string",
          description: "Logic used in the element transformation."
        },
        transformDescription: {
          type: "string",
          description: "Describes the transform logic in very simple terms."
        },
        examples: {
          type: "array",
          description: "List of sample element values.",
          items: {
            $ref: "#/$defs/AnyType"
          }
        },
        enum: {
          type: "array",
          description: "Enumeration of allowed values for this property. Each entry is an object with at least a `value`. See RFC 0033.",
          minItems: 1,
          uniqueItems: true,
          items: {
            $ref: "#/$defs/EnumValue"
          }
        },
        criticalDataElement: {
          type: "boolean",
          default: false,
          description: "True or false indicator; If element is considered a critical data element (CDE) then true else false."
        },
        relationships: {
          type: "array",
          description: "A list of relationships to other properties. When defined at property level, the 'from' field is implicit and should not be specified.",
          items: {
            $ref: "#/$defs/RelationshipPropertyLevel"
          }
        },
        quality: {
          $ref: "#/$defs/DataQualityChecks"
        }
      },
      allOf: [
        {
          $ref: "#/$defs/SchemaElement"
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "string"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  minLength: {
                    type: "integer",
                    minimum: 0,
                    description: "Minimum length of the string."
                  },
                  maxLength: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum length of the string."
                  },
                  pattern: {
                    type: "string",
                    description: "Regular expression pattern to define valid value. Follows regular expression syntax from ECMA-262 (https://262.ecma-international.org/5.1/#sec-15.10.1)."
                  },
                  format: {
                    type: "string",
                    examples: ["password", "byte", "binary", "email", "uuid", "uri", "hostname", "ipv4", "ipv6"],
                    description: "Provides extra context about what format the string follows."
                  }
                }
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "date"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  format: {
                    type: "string",
                    examples: ["yyyy-MM-dd", "yyyy-MM-dd HH:mm:ss", "HH:mm:ss"],
                    description: "Format of the date. Follows the format as prescribed by [JDK DateTimeFormatter](https://docs.oracle.com/javase/8/docs/api/java/time/format/DateTimeFormatter.html). For example, format 'yyyy-MM-dd'."
                  },
                  exclusiveMaximum: {
                    type: "string",
                    description: "All values must be strictly less than this value (values < exclusiveMaximum)."
                  },
                  maximum: {
                    type: "string",
                    description: "All date values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMinimum: {
                    type: "string",
                    description: "All values must be strictly greater than this value (values > exclusiveMinimum)."
                  },
                  minimum: {
                    type: "string",
                    description: "All date values are greater than or equal to this value (values >= minimum)."
                  }
                }
              }
            }
          }
        },
        {
          if: {
            anyOf: [
              {
                properties: {
                  logicalType: {
                    const: "timestamp"
                  }
                }
              },
              {
                properties: {
                  logicalType: {
                    const: "time"
                  }
                }
              }
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  format: {
                    type: "string",
                    examples: ["yyyy-MM-dd", "yyyy-MM-dd HH:mm:ss", "HH:mm:ss"],
                    description: "Format of the date. Follows the format as prescribed by [JDK DateTimeFormatter](https://docs.oracle.com/javase/8/docs/api/java/time/format/DateTimeFormatter.html). For example, format 'yyyy-MM-dd'."
                  },
                  exclusiveMaximum: {
                    type: "string",
                    description: "All values must be strictly less than this value (values < exclusiveMaximum)."
                  },
                  maximum: {
                    type: "string",
                    description: "All date values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMinimum: {
                    type: "string",
                    description: "All values must be strictly greater than this value (values > exclusiveMinimum)."
                  },
                  minimum: {
                    type: "string",
                    description: "All date values are greater than or equal to this value (values >= minimum)."
                  },
                  timezone: {
                    type: "boolean",
                    description: "Whether the timestamp defines the timezone or not. If true, timezone information is included in the timestamp."
                  },
                  defaultTimezone: {
                    type: "string",
                    description: "The default timezone of the timestamp. If timezone is not defined, the default timezone UTC is used.",
                    default: "Etc/UTC"
                  }
                }
              }
            }
          }
        },
        {
          if: {
            anyOf: [
              {
                properties: {
                  logicalType: {
                    const: "integer"
                  }
                }
              }
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  multipleOf: {
                    type: "number",
                    exclusiveMinimum: 0,
                    description: "Values must be multiples of this number. For example, multiple of 5 has valid values 0, 5, 10, -5."
                  },
                  maximum: {
                    type: "number",
                    description: "All values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMaximum: {
                    type: "number",
                    description: "All values must be strictly less than this value (values < exclusiveMaximum)."
                  },
                  minimum: {
                    type: "number",
                    description: "All values are greater than or equal to this value (values >= minimum)."
                  },
                  exclusiveMinimum: {
                    type: "number",
                    description: "All values must be strictly greater than this value (values > exclusiveMinimum)."
                  },
                  format: {
                    type: "string",
                    default: "i32",
                    description: "Format of the value in terms of how many bits of space it can use and whether it is signed or unsigned (follows the Rust integer types).",
                    enum: ["i8", "i16", "i32", "i64", "i128", "u8", "u16", "u32", "u64", "u128"]
                  }
                }
              }
            }
          }
        },
        {
          if: {
            anyOf: [
              {
                properties: {
                  logicalType: {
                    const: "number"
                  }
                }
              }
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  multipleOf: {
                    type: "number",
                    exclusiveMinimum: 0,
                    description: "Values must be multiples of this number. For example, multiple of 5 has valid values 0, 5, 10, -5."
                  },
                  maximum: {
                    type: "number",
                    description: "All values are less than or equal to this value (values <= maximum)."
                  },
                  exclusiveMaximum: {
                    type: "number",
                    description: "All values must be strictly less than this value (values < exclusiveMaximum)."
                  },
                  minimum: {
                    type: "number",
                    description: "All values are greater than or equal to this value (values >= minimum)."
                  },
                  exclusiveMinimum: {
                    type: "number",
                    description: "All values must be strictly greater than this value (values > exclusiveMinimum)."
                  },
                  format: {
                    type: "string",
                    default: "i32",
                    description: "Format of the value in terms of how many bits of space it can use (follows the Rust float types).",
                    enum: ["f32", "f64"]
                  }
                }
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "object"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  maxProperties: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum number of properties."
                  },
                  minProperties: {
                    type: "integer",
                    minimum: 0,
                    default: 0,
                    description: "Minimum number of properties."
                  },
                  required: {
                    type: "array",
                    items: {
                      type: "string"
                    },
                    minItems: 1,
                    uniqueItems: true,
                    description: "Property names that are required to exist in the object."
                  }
                }
              },
              properties: {
                type: "array",
                description: "A list of properties for the object.",
                items: {
                  $ref: "#/$defs/SchemaProperty"
                }
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "array"
              }
            }
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  maxItems: {
                    type: "integer",
                    minimum: 0,
                    description: "Maximum number of items."
                  },
                  minItems: {
                    type: "integer",
                    minimum: 0,
                    default: 0,
                    description: "Minimum number of items"
                  },
                  uniqueItems: {
                    type: "boolean",
                    default: false,
                    description: "If set to true, all items in the array are unique."
                  }
                }
              },
              items: {
                $ref: "#/$defs/SchemaItemProperty",
                description: "List of items in an array (only applicable when `logicalType: array`)."
              }
            }
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "map"
              }
            },
            required: [
              "logicalType"
            ]
          },
          then: {
            properties: {
              map: {
                type: "object",
                description: "Key/value definition for a map (only applicable when `logicalType: map`). See RFC 0030.",
                additionalProperties: false,
                properties: {
                  key: {
                    $ref: "#/$defs/SchemaItemProperty",
                    description: "Definition of the map's key."
                  },
                  value: {
                    $ref: "#/$defs/SchemaItemProperty",
                    description: "Definition of the map's value."
                  }
                },
                required: ["key", "value"]
              }
            },
            required: ["map"]
          }
        },
        {
          if: {
            properties: {
              logicalType: {
                const: "vector"
              }
            },
            required: [
              "logicalType"
            ]
          },
          then: {
            properties: {
              logicalTypeOptions: {
                type: "object",
                additionalProperties: false,
                properties: {
                  dimensions: {
                    type: "integer",
                    minimum: 1,
                    description: "The fixed length of the vector. Positive integer (only applicable when `logicalType: vector`). See RFC 0042.",
                    examples: [384, 768, 1024, 1536, 3072]
                  },
                  elementType: {
                    type: "string",
                    enum: ["bfloat16", "binary", "float16", "float32", "float64", "int8", "uint8"],
                    default: "float32",
                    description: "Numeric type of each vector element. `binary` means each element is one bit (binary-quantized vectors)."
                  },
                  distanceMetric: {
                    type: "string",
                    enum: ["cosine", "dotProduct", "euclidean", "hamming", "manhattan"],
                    description: "Intended similarity metric. Advisory — the physical index may differ."
                  },
                  embeddingModel: {
                    type: "string",
                    description: "Identifier of the model used to produce the vectors.",
                    examples: ["openai/text-embedding-3-small", "cohere/embed-english-v3.0"]
                  },
                  embeddingModelVersion: {
                    type: "string",
                    description: "Version or revision of the embedding model, when the model identifier does not already carry one."
                  },
                  normalized: {
                    type: "boolean",
                    default: false,
                    description: "True if vectors are L2-normalized before storage, which makes cosine and dotProduct equivalent."
                  }
                },
                required: ["dimensions"]
              }
            }
          }
        }
      ],
      unevaluatedProperties: false
    },
    SchemaProperty: {
      type: "object",
      $ref: "#/$defs/SchemaBaseProperty",
      required: ["name"],
      unevaluatedProperties: false
    },
    SchemaItemProperty: {
      type: "object",
      $ref: "#/$defs/SchemaBaseProperty",
      properties: {
        properties: {
          type: "array",
          description: "A list of properties for the object.",
          items: {
            $ref: "#/$defs/SchemaProperty"
          }
        }
      },
      unevaluatedProperties: false
    },
    Tags: {
      type: "array",
      description: "A list of tags that may be assigned to the elements (object or property); the tags keyword may appear at any level. Tags may be used to better categorize an element. For example, `finance`, `sensitive`, `employee_record`.",
      examples: ["finance", "sensitive", "employee_record"],
      items: {
        type: "string"
      }
    },
    DataQuality: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        businessImpact: {
          type: "string",
          description: "Consequences of the rule failure.",
          examples: ["operational", "regulatory"]
        },
        customProperties: {
          type: "array",
          description: "Additional properties required for rule execution.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        description: {
          type: "string",
          description: "Describe the quality check to be completed."
        },
        dimension: {
          type: "string",
          description: "The key performance indicator (KPI) or dimension for data quality.",
          enum: ["accuracy", "completeness", "conformity", "consistency", "coverage", "timeliness", "uniqueness"]
        },
        method: {
          type: "string",
          examples: ["reconciliation"]
        },
        name: {
          type: "string",
          description: "Name of the data quality check."
        },
        schedule: {
          type: "string",
          description: "Rule execution schedule details.",
          examples: ["0 20 * * *"]
        },
        scheduler: {
          type: "string",
          description: "The name or type of scheduler used to start the data quality check.",
          examples: ["cron"]
        },
        severity: {
          type: "string",
          description: "The severance of the quality rule.",
          examples: ["info", "warning", "error"]
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        type: {
          type: "string",
          description: "The type of quality check. 'text' is human-readable text that describes the quality of the data. 'library' is a set of maintained predefined quality attributes such as row count or unique. 'sql' is an individual SQL query that returns a value that can be compared. 'custom' is quality attributes that are vendor-specific, such as Soda or Great Expectations.",
          enum: ["text", "library", "sql", "custom"],
          default: "library"
        },
        unit: {
          type: "string",
          description: "Unit the rule is using, popular values are `rows` or `percent`, but any value is allowed.",
          examples: ["rows", "percent"]
        }
      },
      allOf: [
        {
          if: {
            anyOf: [
              {
                properties: {
                  type: {
                    const: "library"
                  }
                },
                required: ["type"]
              },
              {
                properties: {
                  metric: {
                    type: "string"
                  }
                },
                required: ["metric"]
              }
            ]
          },
          then: {
            $ref: "#/$defs/DataQualityLibrary"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "sql"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/DataQualitySql"
          }
        },
        {
          if: {
            properties: {
              type: {
                const: "custom"
              }
            },
            required: ["type"]
          },
          then: {
            $ref: "#/$defs/DataQualityCustom"
          }
        }
      ],
      unevaluatedProperties: false
    },
    DataQualityChecks: {
      type: "array",
      description: "Data quality rules with all the relevant information for rule setup and execution.",
      items: {
        $ref: "#/$defs/DataQuality"
      }
    },
    DataQualityOperators: {
      type: "object",
      description: "Common comparison operators for data quality checks.",
      anyOf: [
        {
          properties: {
            mustBe: {
              description: "Must be equal to the value to be valid. When using numbers, it is equivalent to '='."
            }
          },
          required: ["mustBe"]
        },
        {
          properties: {
            mustNotBe: {
              description: "Must not be equal to the value to be valid. When using numbers, it is equivalent to '!='."
            }
          },
          required: ["mustNotBe"]
        },
        {
          properties: {
            mustBeGreaterThan: {
              type: "number",
              description: "Must be greater than the value to be valid. It is equivalent to '>'."
            }
          },
          required: ["mustBeGreaterThan"]
        },
        {
          properties: {
            mustBeGreaterOrEqualTo: {
              type: "number",
              description: "Must be greater than or equal to the value to be valid. It is equivalent to '>='."
            }
          },
          required: ["mustBeGreaterOrEqualTo"]
        },
        {
          properties: {
            mustBeLessThan: {
              type: "number",
              description: "Must be less than the value to be valid. It is equivalent to '<'."
            }
          },
          required: ["mustBeLessThan"]
        },
        {
          properties: {
            mustBeLessOrEqualTo: {
              type: "number",
              description: "Must be less than or equal to the value to be valid. It is equivalent to '<='."
            }
          },
          required: ["mustBeLessOrEqualTo"]
        },
        {
          properties: {
            mustBeBetween: {
              type: "array",
              description: "Must be between the two numbers to be valid. Smallest number first in the array.",
              minItems: 2,
              maxItems: 2,
              uniqueItems: true,
              items: {
                type: "number"
              }
            }
          },
          required: ["mustBeBetween"]
        },
        {
          properties: {
            mustNotBeBetween: {
              type: "array",
              description: "Must not be between the two numbers to be valid. Smallest number first in the array.",
              minItems: 2,
              maxItems: 2,
              uniqueItems: true,
              items: {
                type: "number"
              }
            }
          },
          required: ["mustNotBeBetween"]
        }
      ]
    },
    DataQualityLibrary: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/DataQualityOperators"
        }
      ],
      properties: {
        metric: {
          type: "string",
          description: "Define a data quality check based on the predefined metrics as per ODCS.",
          enum: ["nullValues", "missingValues", "invalidValues", "duplicateValues", "rowCount"]
        },
        rule: {
          type: "string",
          deprecated: true,
          description: "Use metric instead"
        },
        arguments: {
          type: "object",
          description: "Additional arguments for the metric, if needed."
        }
      },
      required: ["metric"]
    },
    DataQualitySql: {
      type: "object",
      allOf: [
        {
          $ref: "#/$defs/DataQualityOperators"
        }
      ],
      properties: {
        query: {
          type: "string",
          description: "Query string that adheres to the dialect of the provided server.",
          examples: ["SELECT COUNT(*) FROM ${table} WHERE ${column} IS NOT NULL"]
        }
      },
      required: ["query"]
    },
    DataQualityCustom: {
      type: "object",
      properties: {
        engine: {
          type: "string",
          description: "Name of the engine which executes the data quality checks.",
          examples: ["soda", "great-expectations", "monte-carlo", "dbt"]
        },
        implementation: {
          oneOf: [
            {
              type: "string"
            },
            {
              type: "object"
            }
          ]
        }
      },
      required: ["engine", "implementation"]
    },
    AuthoritativeDefinitions: {
      type: "array",
      description: "List of links to sources that provide more details on the dataset; examples would be a link to an external definition, a training video, a git repo, data catalog, or another tool. Authoritative definitions follow the same structure in the standard.",
      items: {
        type: "object",
        properties: {
          id: {
            $ref: "#/$defs/StableId"
          },
          url: {
            type: "string",
            description: "URL to the authority."
          },
          type: {
            type: "string",
            description: "Type of definition for authority. See the recommended values in the documentation.",
            examples: ["businessDefinition", "canonicalUrl", "glossary", "implementation", "ontology", "taxonomy", "transformationImplementation", "tutorial", "videoTutorial"]
          },
          description: {
            type: "string",
            description: "Description of the authoritative definition for humans."
          }
        },
        required: ["url", "type"],
        additionalProperties: false
      }
    },
    Support: {
      type: "array",
      description: "Top level for support channels.",
      items: {
        $ref: "#/$defs/SupportItem"
      }
    },
    SupportItem: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        channel: {
          type: "string",
          description: "Channel name or identifier."
        },
        url: {
          type: "string",
          description: "Access URL using normal [URL scheme](https://en.wikipedia.org/wiki/URL#Syntax) (https, mailto, etc.)."
        },
        description: {
          type: "string",
          description: "Description of the channel, free text."
        },
        tool: {
          type: "string",
          description: "Name of the tool, value can be `email`, `slack`, `teams`, `discord`, `ticket`, `googlechat`, or `other`.",
          examples: ["email", "slack", "teams", "discord", "ticket", "googlechat", "other"]
        },
        scope: {
          type: "string",
          description: "Scope can be: `interactive`, `announcements`, `issues`, `notifications`.",
          examples: ["interactive", "announcements", "issues", "notifications"]
        },
        invitationUrl: {
          type: "string",
          description: "Some tools uses invitation URL for requesting or subscribing. Follows the [URL scheme](https://en.wikipedia.org/wiki/URL#Syntax)."
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      required: ["channel"],
      additionalProperties: false
    },
    Pricing: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        priceAmount: {
          type: "number",
          description: "Subscription price per unit of measure in `priceUnit`."
        },
        priceCurrency: {
          type: "string",
          description: "Currency of the subscription price in `price.priceAmount`."
        },
        priceUnit: {
          type: "string",
          description: "The unit of measure for calculating cost. Examples megabyte, gigabyte."
        }
      },
      additionalProperties: false
    },
    TeamMember: {
      type: "object",
      description: "Team member information.",
      additionalProperties: false,
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        username: {
          type: "string",
          description: "The user's username or email."
        },
        name: {
          type: "string",
          description: "The user's name."
        },
        description: {
          type: "string",
          description: "The user's description."
        },
        role: {
          type: "string",
          description: "The user's job role; Examples might be owner, data steward. There is no limit on the role."
        },
        dateIn: {
          type: "string",
          format: "date",
          description: "The date when the user joined the team."
        },
        dateOut: {
          type: "string",
          format: "date",
          description: "The date when the user ceased to be part of the team."
        },
        replacedByUsername: {
          type: "string",
          description: "The username of the user who replaced the previous user."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        }
      },
      required: ["username"]
    },
    Team: {
      type: "object",
      description: "Team information.",
      additionalProperties: false,
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        name: {
          type: "string",
          description: "Team name."
        },
        description: {
          type: "string",
          description: "Team description."
        },
        members: {
          type: "array",
          description: "List of members.",
          items: {
            $ref: "#/$defs/TeamMember"
          }
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        }
      }
    },
    Role: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        role: {
          type: "string",
          description: "Name of the IAM role that provides access to the dataset."
        },
        description: {
          type: "string",
          description: "Description of the IAM role and its permissions."
        },
        access: {
          type: "string",
          description: "The type of access provided by the IAM role."
        },
        firstLevelApprovers: {
          type: "string",
          description: "The name(s) of the first-level approver(s) of the role."
        },
        secondLevelApprovers: {
          type: "string",
          description: "The name(s) of the second-level approver(s) of the role."
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      required: ["role"],
      additionalProperties: false
    },
    ServiceLevelAgreementProperty: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        property: {
          type: "string",
          description: "Specific property in SLA, check the periodic table. May requires units (more details to come)."
        },
        value: {
          anyOf: [
            {
              type: "string"
            },
            {
              type: "number"
            },
            {
              type: "integer"
            },
            {
              type: "boolean"
            },
            {
              type: "null"
            }
          ],
          description: "Agreement value. The label will change based on the property itself."
        },
        valueExt: {
          $ref: "#/$defs/AnyNonCollectionType",
          description: "Extended agreement value. The label will change based on the property itself."
        },
        unit: {
          type: "string",
          description: "**d**, day, days for days; **y**, yr, years for years, etc. Units use the ISO standard."
        },
        element: {
          type: "string",
          description: "Element(s) to check on. Multiple elements should be extremely rare and, if so, separated by commas."
        },
        driver: {
          type: "string",
          description: "Describes the importance of the SLA from the list of: `regulatory`, `analytics`, or `operational`.",
          examples: ["regulatory", "analytics", "operational"]
        },
        description: {
          type: "string",
          description: "Description of the SLA for humans.",
          examples: ["99.9% of the time, data is available by 6 AM UTC"]
        },
        scheduler: {
          type: "string",
          description: "Name of the scheduler, can be cron or any tool your organization support.",
          examples: ["cron"]
        },
        schedule: {
          type: "string",
          description: "Configuration information for the scheduling tool, for cron a possible value is 0 20 * * *.",
          examples: ["0 20 * * *"]
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        }
      },
      required: ["property", "value"],
      additionalProperties: false
    },
    CustomProperties: {
      type: "array",
      description: "A list of key/value pairs for custom properties.",
      items: {
        $ref: "#/$defs/CustomProperty"
      }
    },
    EnumValue: {
      type: "object",
      description: "An allowed value within a property's enumeration. See RFC 0033.",
      properties: {
        value: {
          $ref: "#/$defs/AnyNonCollectionType",
          description: "The allowed value. Required."
        },
        label: {
          type: "string",
          description: "Human-readable label for the value, suitable for UI display."
        },
        id: {
          $ref: "#/$defs/StableId"
        },
        description: {
          type: "string",
          description: "Optional description of what this enum value represents."
        },
        customProperties: {
          type: "array",
          description: "Custom properties attached to this enum value (e.g., translations).",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          $ref: "#/$defs/AuthoritativeDefinitions"
        },
        tags: {
          $ref: "#/$defs/Tags"
        }
      },
      required: ["value"],
      additionalProperties: false
    },
    Synonyms: {
      type: "array",
      description: "A list of alternative names for the object. See RFC 0041.",
      items: {
        $ref: "#/$defs/Synonym"
      }
    },
    Synonym: {
      type: "object",
      description: "An alternative name for a named object, helping catalogs, AI/LLM tools, and natural language interfaces resolve business vocabulary to the underlying object. See RFC 0041.",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        synonym: {
          type: "string",
          description: "The synonymous term."
        },
        description: {
          type: "string",
          description: "Short human-readable note about when or why this synonym is used."
        },
        locale: {
          type: "string",
          description: "BCP 47 language tag (e.g., `en-US`, `fr-FR`) when the synonym is language-specific."
        },
        source: {
          type: "string",
          description: "Origin of the synonym (e.g., `glossary`, `finance-team`, `legacy-system`)."
        },
        status: {
          type: "string",
          description: "Lifecycle status of the synonym (e.g., `active`, `deprecated`)."
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      },
      required: ["synonym"],
      additionalProperties: false
    },
    CustomProperty: {
      type: "object",
      properties: {
        id: {
          $ref: "#/$defs/StableId"
        },
        property: {
          type: "string",
          description: "The name of the key. Names should be in camel case–the same as if they were permanent properties in the contract."
        },
        value: {
          $ref: "#/$defs/AnyType",
          description: "The value of the key."
        },
        description: {
          type: "string",
          description: "Description of the custom property."
        },
        vendor: {
          type: "string",
          description: "Identifies the vendor, provider, or external system associated with this custom property. SHOULD be a stable, lowercase identifier matching ^[a-z0-9][a-z0-9-]*$ (e.g. confluent, zeenea, atlan, soda). Tools MUST preserve unknown vendor values.",
          examples: ["confluent", "zeenea", "atlan", "soda"]
        }
      },
      required: ["property", "value"],
      additionalProperties: false
    },
    AnyType: {
      anyOf: [
        {
          type: "string"
        },
        {
          type: "number"
        },
        {
          type: "integer"
        },
        {
          type: "boolean"
        },
        {
          type: "null"
        },
        {
          type: "array"
        },
        {
          type: "object"
        }
      ]
    },
    AnyNonCollectionType: {
      anyOf: [
        {
          type: "string"
        },
        {
          type: "number"
        },
        {
          type: "integer"
        },
        {
          type: "boolean"
        },
        {
          type: "null"
        }
      ]
    },
    RelationshipBase: {
      type: "object",
      description: "Base definition for relationships between properties, typically for foreign key constraints.",
      properties: {
        id: {
          type: "string",
          description: "Optional stable identifier for this relationship, unique within its containing relationships array. SHOULD remain stable across contract versions. Cannot contain: . # / \\ @ ! % & ^"
        },
        type: {
          type: "string",
          description: "The type of relationship. Defaults to 'foreignKey'.",
          default: "foreignKey",
          enum: ["foreignKey"]
        },
        from: {
          oneOf: [
            {
              anyOf: [
                {
                  $ref: "#/$defs/ShorthandReference"
                },
                {
                  $ref: "#/$defs/FullyQualifiedReference"
                }
              ],
              description: "Source property reference using fully qualified or shorthand notation."
            },
            {
              type: "array",
              description: "Array of source properties for composite keys.",
              items: {
                anyOf: [
                  {
                    $ref: "#/$defs/ShorthandReference"
                  },
                  {
                    $ref: "#/$defs/FullyQualifiedReference"
                  }
                ]
              },
              minItems: 1
            }
          ],
          description: "Source property or properties."
        },
        to: {
          oneOf: [
            {
              anyOf: [
                {
                  $ref: "#/$defs/ShorthandReference"
                },
                {
                  $ref: "#/$defs/FullyQualifiedReference"
                }
              ],
              description: "Target property reference using fully qualified or shorthand notation."
            },
            {
              type: "array",
              description: "Array of target properties for composite keys.",
              items: {
                anyOf: [
                  {
                    $ref: "#/$defs/ShorthandReference"
                  },
                  {
                    $ref: "#/$defs/FullyQualifiedReference"
                  }
                ]
              },
              minItems: 1
            }
          ],
          description: "Target property or properties to reference."
        },
        customProperties: {
          $ref: "#/$defs/CustomProperties"
        }
      }
    },
    RelationshipSchemaLevel: {
      type: "object",
      description: "Relationship definition at schema level, requiring both 'from' and 'to' fields with matching types.",
      allOf: [
        {
          $ref: "#/$defs/RelationshipBase"
        },
        {
          required: ["from", "to"]
        },
        {
          oneOf: [
            {
              description: "Single-column relationship - both fields must be strings",
              properties: {
                from: {
                  type: "string"
                },
                to: {
                  type: "string"
                }
              }
            },
            {
              description: "Composite key relationship - both fields must be arrays with matching lengths",
              properties: {
                from: {
                  type: "array",
                  items: {
                    type: "string"
                  },
                  minItems: 1
                },
                to: {
                  type: "array",
                  items: {
                    type: "string"
                  },
                  minItems: 1
                }
              }
            }
          ]
        }
      ],
      unevaluatedProperties: false
    },
    RelationshipPropertyLevel: {
      type: "object",
      description: "Relationship definition at property level, where 'from' is implicitly the current property.",
      allOf: [
        {
          $ref: "#/$defs/RelationshipBase"
        },
        {
          type: "object",
          required: ["to"]
        },
        {
          not: {
            required: ["from"]
          },
          description: "The 'from' field must not be specified at property level as it is implicitly derived from the property context"
        }
      ],
      unevaluatedProperties: false
    },
    Relationship: {
      description: "Compatibility wrapper for relationship definitions.",
      oneOf: [
        {
          $ref: "#/$defs/RelationshipSchemaLevel"
        },
        {
          $ref: "#/$defs/RelationshipPropertyLevel"
        }
      ]
    }
  }
};
// schemas/official/odps-bitol-v1.0.0.json
var odps_bitol_v1_0_0_default = {
  $schema: "https://json-schema.org/draft/2019-09/schema",
  title: "Open Data Product Standard (ODPS)",
  description: "An open data product standard descriptor to enable defining data products.",
  type: "object",
  required: ["apiVersion", "kind", "id", "status"],
  additionalProperties: false,
  properties: {
    apiVersion: {
      type: "string",
      default: "v1.0.0",
      description: "Version of the standard used to build data product. Default value is v1.0.0.",
      enum: ["v0.9.0", "v1.0.0"]
    },
    kind: {
      type: "string",
      default: "DataProduct",
      description: "The kind of file this is. Valid value is `DataProduct`.",
      enum: ["DataProduct"]
    },
    id: {
      type: "string",
      description: "A unique identifier used to reduce the risk of dataset name collisions, such as a UUID."
    },
    name: {
      type: "string",
      description: "Name of the data product."
    },
    version: {
      type: "string",
      description: "Current version of the data product. Not required, but highly recommended."
    },
    status: {
      type: "string",
      description: "Current status of the data product.",
      examples: ["proposed", "draft", "active", "deprecated", "retired"]
    },
    domain: {
      type: "string",
      description: "Business domain"
    },
    tenant: {
      type: "string",
      description: "Organization identifier"
    },
    authoritativeDefinitions: {
      type: "array",
      description: "List of links to sources that provide more details on the data contract.",
      items: {
        $ref: "#/$defs/AuthoritativeDefinition"
      }
    },
    description: {
      $ref: "#/$defs/Description"
    },
    customProperties: {
      type: "array",
      description: "A list of key/value pairs for custom properties.",
      items: {
        $ref: "#/$defs/CustomProperty"
      }
    },
    tags: {
      $ref: "#/$defs/Tags"
    },
    inputPorts: {
      type: "array",
      description: "List of objects describing an input port. You need at least one as a data product needs to get data somewhere.",
      items: {
        $ref: "#/$defs/InputPort"
      }
    },
    outputPorts: {
      type: "array",
      description: "List of objects describing an output port. You need at least one, as a data product without output is useless.",
      items: {
        $ref: "#/$defs/OutputPort"
      }
    },
    managementPorts: {
      type: "array",
      description: "Management ports define access points for managing the data product.",
      items: {
        $ref: "#/$defs/ManagementPort"
      }
    },
    support: {
      type: "array",
      description: "Support and communication channels.",
      items: {
        $ref: "#/$defs/Support"
      }
    },
    team: {
      $ref: "#/$defs/Team"
    },
    productCreatedTs: {
      type: "string",
      format: "date-time",
      description: "Timestamp in UTC of when the data product was created, using ISO 8601."
    }
  },
  $defs: {
    Tags: {
      type: "array",
      description: "A list of tags that may be assigned to the elements (object or property); the tags keyword may appear at any level. Tags may be used to better categorize an element. For example, `finance`, `sensitive`, `employee_record`.",
      examples: ["finance", "sensitive", "employee_record"],
      items: {
        type: "string"
      }
    },
    Description: {
      type: "object",
      description: "Object containing the descriptions.",
      additionalProperties: false,
      properties: {
        purpose: {
          type: "string",
          description: "Intended purpose for the provided data."
        },
        limitations: {
          type: "string",
          description: "Technical, compliance, and legal limitations for data use."
        },
        usage: {
          type: "string",
          description: "Recommended usage of the data."
        },
        authoritativeDefinitions: {
          type: "array",
          description: "List of links to sources that provide more details on the data contract.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        },
        customProperties: {
          type: "array",
          description: "A list of key/value pairs for custom properties.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        }
      }
    },
    CustomProperty: {
      type: "object",
      description: "A key/value pair for custom properties.",
      additionalProperties: false,
      properties: {
        property: {
          type: "string",
          description: "The name of the key. Names should be in camel case, the same as if they were permanent properties in the contract."
        },
        value: {
          description: "The value of the key."
        },
        description: {
          type: "string",
          description: "Optional description."
        }
      },
      required: ["property", "value"]
    },
    AuthoritativeDefinition: {
      type: "object",
      description: "A type/link pair for authoritative definitions.",
      additionalProperties: false,
      properties: {
        type: {
          type: "string",
          description: "Type of definition for authority.",
          examples: ["businessDefinition", "transformationImplementation", "videoTutorial", "tutorial", "implementation"]
        },
        url: {
          type: "string",
          format: "uri",
          description: "URL to the authority."
        },
        description: {
          type: "string",
          description: "Optional description."
        }
      },
      required: ["type", "url"]
    },
    InputPort: {
      type: "object",
      description: "An input port describing expectations.",
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description: "Name of the input port."
        },
        version: {
          type: "string",
          description: "Version of the input port."
        },
        contractId: {
          type: "string",
          description: "Contract ID for the input port."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["name", "version", "contractId"]
    },
    OutputPort: {
      type: "object",
      description: "An output port describing promises.",
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description: "Name of the output port."
        },
        description: {
          type: "string",
          description: "Human readable short description of the output port."
        },
        type: {
          type: "string",
          description: "There can be different types of output ports, each automated and handled differently. Here you can indicate the type."
        },
        version: {
          type: "string",
          description: "For each version, a different instance of the output port is listed. The combination of the name and version is the key."
        },
        contractId: {
          type: "string",
          description: "Contract ID for the output port."
        },
        sbom: {
          type: "array",
          description: "The SBOM can/should be at the version level.",
          items: {
            $ref: "#/$defs/SBOM"
          }
        },
        inputContracts: {
          type: "array",
          description: "Dependencies or input contracts.",
          items: {
            $ref: "#/$defs/InputContract"
          }
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["name", "version"]
    },
    SBOM: {
      type: "object",
      description: "Software Bill of Materials.",
      additionalProperties: false,
      properties: {
        type: {
          type: "string",
          default: "external",
          description: "Type of SBOM."
        },
        url: {
          type: "string",
          format: "uri",
          description: "URL to the SBOM."
        }
      },
      required: ["url"]
    },
    InputContract: {
      type: "object",
      description: "Input contract dependency.",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          description: "Contract ID or contractId."
        },
        version: {
          type: "string",
          description: "Version of the input contract."
        }
      },
      required: ["id", "version"]
    },
    ManagementPort: {
      type: "object",
      description: "Management port for managing the data product.",
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description: "Endpoint identifier or unique name."
        },
        content: {
          type: "string",
          description: "Content type.",
          examples: ["discoverability", "observability", "control", "dictionary"]
        },
        type: {
          type: "string",
          default: "rest",
          description: "Type: can be `rest` or `topic`. Default is `rest`.",
          examples: ["rest", "topic"]
        },
        url: {
          type: "string",
          format: "uri",
          description: "URL to access the endpoint."
        },
        channel: {
          type: "string",
          description: "Channel to communicate with the data product."
        },
        description: {
          type: "string",
          description: "Purpose and usage."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["name", "content"]
    },
    Support: {
      type: "object",
      description: "Support channel.",
      additionalProperties: false,
      properties: {
        channel: {
          type: "string",
          description: "Channel name or identifier."
        },
        url: {
          type: "string",
          format: "uri",
          description: "Access URL using normal URL scheme (https, mailto, etc.)."
        },
        description: {
          type: "string",
          description: "Description of the channel, free text."
        },
        tool: {
          type: "string",
          description: "Name of the tool.",
          examples: ["email", "slack", "teams", "discord", "ticket", "other"]
        },
        scope: {
          type: "string",
          description: "Scope can be: `interactive`, `announcements`, `issues`.",
          examples: ["interactive", "announcements", "issues"]
        },
        invitationUrl: {
          type: "string",
          format: "uri",
          description: "Some tools uses invitation URL for requesting or subscribing. Follows the URL scheme."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["channel", "url"]
    },
    TeamMember: {
      type: "object",
      description: "Team member information.",
      additionalProperties: false,
      properties: {
        username: {
          type: "string",
          description: "The user's username or email."
        },
        name: {
          type: "string",
          description: "The user's name."
        },
        description: {
          type: "string",
          description: "The user's description."
        },
        role: {
          type: "string",
          description: "The user's job role; Examples might be owner, data steward. There is no limit on the role."
        },
        dateIn: {
          type: "string",
          format: "date",
          description: "The date when the user joined the team."
        },
        dateOut: {
          type: "string",
          format: "date",
          description: "The date when the user ceased to be part of the team."
        },
        replacedByUsername: {
          type: "string",
          description: "The username of the user who replaced the previous user."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["username"]
    },
    Team: {
      type: "object",
      description: "Team information.",
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description: "Team name."
        },
        description: {
          type: "string",
          description: "Team description."
        },
        members: {
          type: "array",
          description: "List of members.",
          items: {
            $ref: "#/$defs/TeamMember"
          }
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      }
    }
  }
};
// schemas/official/odps-bitol-v1.1.0.json
var odps_bitol_v1_1_0_default = {
  $schema: "https://json-schema.org/draft/2019-09/schema",
  title: "Open Data Product Standard (ODPS)",
  description: "An open data product standard descriptor to enable defining data products.",
  type: "object",
  required: ["apiVersion", "kind", "id"],
  additionalProperties: false,
  properties: {
    apiVersion: {
      type: "string",
      default: "v1.1.0",
      description: "Version of the standard used to build data product. Default value is v1.1.0.",
      enum: ["v1.1.0", "v1.0.0", "v0.9.0"]
    },
    kind: {
      type: "string",
      default: "DataProduct",
      description: "The kind of file this is. Valid value is `DataProduct`.",
      enum: ["DataProduct"]
    },
    id: {
      type: "string",
      description: "A unique identifier used to reduce the risk of dataset name collisions, such as a UUID."
    },
    name: {
      type: "string",
      description: "Name of the data product."
    },
    deprecated: {
      type: "boolean",
      description: "Indicates this data product is deprecated and should not be used in new implementations. Defaults to false.",
      default: false
    },
    synonyms: {
      $ref: "#/$defs/Synonyms"
    },
    version: {
      type: "string",
      description: "Current version of the data product. Not required, but highly recommended."
    },
    status: {
      type: "string",
      description: "Current status of the data product.",
      examples: ["proposed", "draft", "active", "deprecated", "retired"]
    },
    domain: {
      type: "string",
      description: "Business domain"
    },
    type: {
      type: "string",
      description: "Architectural type of the data product. Common values: `sourceAligned`, `aggregate`, `consumerAligned`. Organizations may define custom types."
    },
    context: {
      $ref: "#/$defs/Context"
    },
    tenant: {
      type: "string",
      description: "Organization identifier"
    },
    authoritativeDefinitions: {
      type: "array",
      description: "List of links to sources that provide more details on the data contract.",
      items: {
        $ref: "#/$defs/AuthoritativeDefinition"
      }
    },
    description: {
      $ref: "#/$defs/Description"
    },
    customProperties: {
      type: "array",
      description: "A list of key/value pairs for custom properties.",
      items: {
        $ref: "#/$defs/CustomProperty"
      }
    },
    tags: {
      $ref: "#/$defs/Tags"
    },
    inputPorts: {
      type: "array",
      description: "List of objects describing an input port. You need at least one as a data product needs to get data somewhere.",
      items: {
        $ref: "#/$defs/InputPort"
      }
    },
    outputPorts: {
      type: "array",
      description: "List of objects describing an output port. You need at least one, as a data product without output is useless.",
      items: {
        $ref: "#/$defs/OutputPort"
      }
    },
    managementPorts: {
      type: "array",
      description: "Management ports define access points for managing the data product.",
      items: {
        $ref: "#/$defs/ManagementPort"
      }
    },
    support: {
      type: "array",
      description: "Support and communication channels.",
      items: {
        $ref: "#/$defs/Support"
      }
    },
    team: {
      $ref: "#/$defs/Team"
    },
    productCreatedTs: {
      type: "string",
      format: "date-time",
      description: "Timestamp in UTC of when the data product was created, using ISO 8601."
    }
  },
  $defs: {
    Tags: {
      type: "array",
      description: "A list of tags that may be assigned to the elements (object or property); the tags keyword may appear at any level. Tags may be used to better categorize an element. For example, `finance`, `sensitive`, `employee_record`.",
      examples: ["finance", "sensitive", "employee_record"],
      items: {
        type: "string"
      }
    },
    Description: {
      type: "object",
      description: "Object containing the descriptions.",
      additionalProperties: false,
      properties: {
        purpose: {
          type: "string",
          description: "Intended purpose for the provided data."
        },
        limitations: {
          type: "string",
          description: "Technical, compliance, and legal limitations for data use."
        },
        usage: {
          type: "string",
          description: "Recommended usage of the data."
        },
        authoritativeDefinitions: {
          type: "array",
          description: "List of links to sources that provide more details on the data contract.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        },
        customProperties: {
          type: "array",
          description: "A list of key/value pairs for custom properties.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        }
      }
    },
    CustomProperty: {
      type: "object",
      description: "A key/value pair for custom properties.",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          description: "A unique identifier for the element used to create stable, refactor-safe references. Recommended for elements that will be referenced."
        },
        property: {
          type: "string",
          description: "The name of the key. Names should be in camel case, the same as if they were permanent properties in the contract."
        },
        value: {
          description: "The value of the key."
        },
        description: {
          type: "string",
          description: "Optional description."
        },
        vendor: {
          type: "string",
          description: "Identifies the vendor, provider, or external system associated with this custom property. SHOULD be a stable, lowercase identifier matching ^[a-z0-9][a-z0-9-]*$ (e.g. confluent, zeenea, atlan, soda). Tools MUST preserve unknown vendor values.",
          examples: ["confluent", "zeenea", "atlan", "soda"]
        }
      },
      required: ["property", "value"]
    },
    Synonyms: {
      type: "array",
      description: "A list of alternative names for the object. See RFC 0041.",
      items: {
        $ref: "#/$defs/Synonym"
      }
    },
    Synonym: {
      type: "object",
      description: "An alternative name for a named object, helping catalogs, AI/LLM tools, and natural language interfaces resolve business vocabulary to the underlying object. See RFC 0041.",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          description: "A unique identifier for the synonym, useful when referencing or deduplicating synonyms across tools. Recommended for elements that will be referenced."
        },
        synonym: {
          type: "string",
          description: "The synonymous term."
        },
        description: {
          type: "string",
          description: "Short human-readable note about when or why this synonym is used."
        },
        locale: {
          type: "string",
          description: "BCP 47 language tag (e.g., `en-US`, `fr-FR`) when the synonym is language-specific."
        },
        source: {
          type: "string",
          description: "Origin of the synonym (e.g., `glossary`, `finance-team`, `legacy-system`)."
        },
        status: {
          type: "string",
          description: "Lifecycle status of the synonym (e.g., `active`, `deprecated`)."
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        }
      },
      required: ["synonym"]
    },
    AuthoritativeDefinition: {
      type: "object",
      description: "A type/link pair for authoritative definitions.",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          description: "A unique identifier for the element used to create stable, refactor-safe references. Recommended for elements that will be referenced."
        },
        type: {
          type: "string",
          description: "Type of definition for authority.",
          examples: ["businessDefinition", "canonicalUrl", "glossary", "implementation", "ontology", "taxonomy", "transformationImplementation", "tutorial", "videoTutorial"]
        },
        url: {
          type: "string",
          format: "uri",
          description: "URL to the authority."
        },
        description: {
          type: "string",
          description: "Optional description."
        }
      },
      required: ["type", "url"]
    },
    InputPort: {
      type: "object",
      description: "An input port describing expectations.",
      additionalProperties: false,
      properties: {
        deprecated: {
          type: "boolean",
          description: "Indicates this input port is deprecated and should not be used in new implementations. Defaults to false.",
          default: false
        },
        id: {
          type: "string",
          description: "A unique identifier for the element used to create stable, refactor-safe references. Recommended for elements that will be referenced."
        },
        name: {
          type: "string",
          description: "Name of the input port."
        },
        version: {
          type: "string",
          description: "Version of the input port."
        },
        contractId: {
          type: "string",
          description: "Contract ID for the input port."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["name"]
    },
    OutputPort: {
      type: "object",
      description: "An output port describing promises.",
      additionalProperties: false,
      properties: {
        deprecated: {
          type: "boolean",
          description: "Indicates this output port is deprecated and should not be used in new implementations. Defaults to false.",
          default: false
        },
        id: {
          type: "string",
          description: "A unique identifier for the element used to create stable, refactor-safe references. Recommended for elements that will be referenced."
        },
        name: {
          type: "string",
          description: "Name of the output port."
        },
        description: {
          type: "string",
          description: "Human readable short description of the output port."
        },
        type: {
          type: "string",
          description: "There can be different types of output ports, each automated and handled differently. Here you can indicate the type."
        },
        version: {
          type: "string",
          description: "For each version, a different instance of the output port is listed. The combination of the name and version is the key."
        },
        contractId: {
          type: "string",
          description: "Contract ID for the output port."
        },
        sbom: {
          type: "array",
          description: "The SBOM can/should be at the version level.",
          items: {
            $ref: "#/$defs/SBOM"
          }
        },
        inputContracts: {
          type: "array",
          description: "Dependencies or input contracts.",
          items: {
            $ref: "#/$defs/InputContract"
          }
        },
        synonyms: {
          $ref: "#/$defs/Synonyms"
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        },
        context: {
          $ref: "#/$defs/Context"
        }
      },
      required: ["name"]
    },
    SBOM: {
      type: "object",
      description: "Software Bill of Materials.",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          description: "A unique identifier for the element used to create stable, refactor-safe references. Recommended for elements that will be referenced."
        },
        type: {
          type: "string",
          default: "external",
          description: "Type of SBOM."
        },
        url: {
          type: "string",
          format: "uri",
          description: "URL to the SBOM."
        },
        tags: { $ref: "#/$defs/Tags" },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: { $ref: "#/$defs/CustomProperty" }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: { $ref: "#/$defs/AuthoritativeDefinition" }
        }
      }
    },
    InputContract: {
      type: "object",
      description: "Input contract dependency.",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          description: "Contract ID or contractId."
        },
        version: {
          type: "string",
          description: "Version of the input contract."
        }
      },
      required: ["id", "version"]
    },
    ManagementPort: {
      type: "object",
      description: "Management port for managing the data product.",
      additionalProperties: false,
      properties: {
        deprecated: {
          type: "boolean",
          description: "Indicates this management port is deprecated and should not be used in new implementations. Defaults to false.",
          default: false
        },
        id: {
          type: "string",
          description: "A unique identifier for the element used to create stable, refactor-safe references. Recommended for elements that will be referenced."
        },
        name: {
          type: "string",
          description: "Endpoint identifier or unique name."
        },
        content: {
          type: "string",
          description: "Content type.",
          examples: ["discoverability", "observability", "control", "dictionary"]
        },
        type: {
          type: "string",
          default: "rest",
          description: "Type: can be `rest` or `topic`. Default is `rest`.",
          examples: ["rest", "topic"]
        },
        url: {
          type: "string",
          format: "uri",
          description: "URL to access the endpoint."
        },
        channel: {
          type: "string",
          description: "Channel to communicate with the data product."
        },
        description: {
          type: "string",
          description: "Purpose and usage."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["name", "content"]
    },
    Support: {
      type: "object",
      description: "Support channel.",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          description: "A unique identifier for the element used to create stable, refactor-safe references. Recommended for elements that will be referenced."
        },
        channel: {
          type: "string",
          description: "Channel name or identifier."
        },
        url: {
          type: "string",
          format: "uri",
          description: "Access URL using normal URL scheme (https, mailto, etc.)."
        },
        description: {
          type: "string",
          description: "Description of the channel, free text."
        },
        tool: {
          type: "string",
          description: "Name of the tool.",
          examples: ["email", "slack", "teams", "discord", "ticket", "other"]
        },
        scope: {
          type: "string",
          description: "Scope can be: `interactive`, `announcements`, `issues`.",
          examples: ["interactive", "announcements", "issues"]
        },
        invitationUrl: {
          type: "string",
          format: "uri",
          description: "Some tools uses invitation URL for requesting or subscribing. Follows the URL scheme."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["channel", "url"]
    },
    TeamMember: {
      type: "object",
      description: "Team member information.",
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          description: "A unique identifier for the element used to create stable, refactor-safe references. Recommended for elements that will be referenced."
        },
        username: {
          type: "string",
          description: "The user's username or email."
        },
        name: {
          type: "string",
          description: "The user's name."
        },
        description: {
          type: "string",
          description: "The user's description."
        },
        role: {
          type: "string",
          description: "The user's job role; Examples might be owner, data steward. There is no limit on the role."
        },
        dateIn: {
          type: "string",
          format: "date",
          description: "The date when the user joined the team."
        },
        dateOut: {
          type: "string",
          format: "date",
          description: "The date when the user ceased to be part of the team."
        },
        replacedByUsername: {
          type: "string",
          description: "The username of the user who replaced the previous user."
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      },
      required: ["username"]
    },
    Context: {
      type: "object",
      description: "AI and semantic context block (RFC-0038). Provides structured guidance for AI agents, LLMs, BI tools, and semantic layer platforms. Optional and additive. Applicable at the data product (top level) and output port levels. Input ports refer to the linked ODCS contract's context instead.",
      additionalProperties: false,
      properties: {
        instructions: {
          type: "string",
          description: "Natural language guidance for AI agents and tools on how to use this entity. Equivalent to a system prompt scoped to this level."
        },
        verifiedStatements: {
          type: "array",
          description: "Canonical business questions, each with an optional curated answer. Entries with `answer` should be returned verbatim by AI agents when a query is semantically close; entries without `answer` serve as sample questions for text-to-SQL priming and disambiguation.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: {
                type: "string",
                description: "Stable identifier for the entry, useful when referencing or deduplicating verified statements across tools."
              },
              question: {
                type: "string",
                description: "The canonical question."
              },
              answer: {
                type: "string",
                description: "The expected response or result description. Optional — omit to signal an unanswered sample question."
              },
              authoritativeDefinitions: {
                type: "array",
                items: { $ref: "#/$defs/AuthoritativeDefinition" }
              },
              tags: { $ref: "#/$defs/Tags" },
              customProperties: {
                type: "array",
                items: { $ref: "#/$defs/CustomProperty" }
              }
            },
            required: ["question"]
          }
        },
        constraints: {
          type: "array",
          description: "Negative guidance: what AI agents must NOT do with this entity.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: {
                type: "string",
                description: "Stable identifier for the constraint."
              },
              constraint: {
                type: "string",
                description: "The constraint text (negative guidance for AI agents)."
              },
              authoritativeDefinitions: {
                type: "array",
                items: { $ref: "#/$defs/AuthoritativeDefinition" }
              },
              tags: { $ref: "#/$defs/Tags" },
              customProperties: {
                type: "array",
                items: { $ref: "#/$defs/CustomProperty" }
              }
            },
            required: ["constraint"]
          }
        }
      }
    },
    Team: {
      type: "object",
      description: "Team information.",
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description: "Team name."
        },
        description: {
          type: "string",
          description: "Team description."
        },
        members: {
          type: "array",
          description: "List of members.",
          items: {
            $ref: "#/$defs/TeamMember"
          }
        },
        tags: {
          $ref: "#/$defs/Tags"
        },
        customProperties: {
          type: "array",
          description: "Custom properties block.",
          items: {
            $ref: "#/$defs/CustomProperty"
          }
        },
        authoritativeDefinitions: {
          type: "array",
          description: "Authoritative definitions block.",
          items: {
            $ref: "#/$defs/AuthoritativeDefinition"
          }
        }
      }
    }
  }
};
// schemas/official/odps-odpi-v4.1.json
var odps_odpi_v4_1_default = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "ODPS schema",
  description: "Canonical JSON Schema for ODPS v4.1. source/schema/odps.yaml is a generated, equivalent YAML representation.",
  type: "object",
  properties: {
    schema: {
      type: "string",
      description: "Defines the URL of Schema. Used often for validation purposes.",
      format: "uri"
    },
    version: {
      type: [
        "string",
        "number"
      ],
      description: "Current ODPS version.",
      examples: [
        "v4.1",
        "dev"
      ]
    },
    product: {
      type: "object",
      properties: {
        details: {
          type: "object",
          description: "Root element to tie all together.",
          patternProperties: {
            "^[a-z]{2}$": {
              type: "object",
              description: "Language-specific detail block keyed by ISO 639-1 code.",
              properties: {
                name: {
                  type: "string",
                  description: "The name of the product."
                },
                productID: {
                  type: "string",
                  description: "Product identifier."
                },
                governanceProfile: {
                  type: "string",
                  description: "Indicates the governance maturity applied to the data product. The value describes the expected level of governance enforcement, automation, and operational control associated with the product.",
                  enum: [
                    "structured",
                    "enforced",
                    "automated",
                    "audit_ready"
                  ]
                },
                portfolioPriority: {
                  type: "string",
                  description: "Indicates the importance of the data product within the organization's data product portfolio. Helps organizations prioritize development, governance, and investment decisions across multiple data products.",
                  enum: [
                    "critical",
                    "high",
                    "medium",
                    "low"
                  ]
                },
                visibility: {
                  type: "string",
                  description: "The publicity level i.e. who can see this product.",
                  enum: [
                    "private",
                    "invitation",
                    "organisation",
                    "dataspace",
                    "public",
                    "internal"
                  ]
                },
                status: {
                  type: "string",
                  description: "The status of the product.",
                  enum: [
                    "announcement",
                    "draft",
                    "development",
                    "testing",
                    "acceptance",
                    "production",
                    "sunset",
                    "retired"
                  ]
                },
                type: {
                  type: "string",
                  description: "The type of the product.",
                  enum: [
                    "raw data",
                    "derived data",
                    "dataset",
                    "reports",
                    "analytic view",
                    "3D visualisation",
                    "algorithm",
                    "decision support",
                    "automated decision-making",
                    "data-enhanced product",
                    "data-driven service",
                    "data-enabled performance",
                    "bi-directional"
                  ]
                },
                created: {
                  type: "string",
                  format: "date",
                  description: "When product was created."
                },
                updated: {
                  type: "string",
                  format: "date",
                  description: "When product was last updated."
                },
                valueProposition: {
                  type: "string",
                  description: "This is the product's value proposition.",
                  maxLength: 512
                },
                description: {
                  type: "string",
                  description: "The description of the product."
                },
                productSeries: {
                  type: "string",
                  description: "A group of products in the product mix which are associated with each other and they can be obtained for the same type of customers or they are marketable for the same type of market place."
                },
                categories: {
                  type: "array",
                  description: "Categories."
                },
                standards: {
                  type: "array",
                  description: "Comma separated array of standards related e.g. to data content or quality, such as ISO 8000 or ISO 19131."
                },
                tags: {
                  type: "array",
                  description: "Tags"
                },
                productVersion: {
                  type: "string",
                  description: "The version of the data product.",
                  examples: [
                    "v1.0.1"
                  ]
                },
                versionNotes: {
                  type: "string",
                  description: "Additional information about the version."
                },
                issues: {
                  type: "string",
                  description: "There may be errors in the data product that require corrections. These issues will be briefly described to users, along with information about when the fixes will be implemented."
                },
                contentSample: {
                  type: "string",
                  format: "uri",
                  description: "Sample content of the data product, for example JSON/XML output. This sample should match the actual data product output and give the data consumer an idea what to expect. Obviously if the data product is pure service for example dashboard or algorithm, then consider providing preview version or alike"
                },
                logoURL: {
                  type: "string",
                  format: "uri",
                  description: "Valid URL of the logo."
                },
                outputFileFormats: {
                  type: "array",
                  description: "Output file formats for data product."
                },
                brandSlogan: {
                  type: "string",
                  description: "Brand related slogan."
                },
                useCases: {
                  type: "array",
                  description: "List of Use Cases.",
                  items: {
                    type: "object",
                    properties: {
                      useCase: {
                        type: "object",
                        properties: {
                          useCaseTitle: {
                            type: "string",
                            description: "Title of the usecase."
                          },
                          useCaseDescription: {
                            type: "string",
                            description: "Brief description of the usecase."
                          },
                          useCaseURL: {
                            type: "string",
                            format: "uri",
                            description: "Valid URL of the more detailed usecase description."
                          }
                        }
                      }
                    }
                  }
                },
                recommendedDataProducts: {
                  type: "array",
                  items: {
                    type: "string"
                  }
                }
              },
              required: [
                "name",
                "productID",
                "visibility",
                "status",
                "type"
              ]
            }
          }
        },
        contract: {
          type: "object",
          $ref: "#/$defs/Contract"
        },
        SLA: {
          type: "object",
          $ref: "#/$defs/Sla"
        },
        dataQuality: {
          type: "object",
          $ref: "#/$defs/DataQuality"
        },
        pricingPlans: {
          type: "object",
          $ref: "#/$defs/PricingPlans"
        },
        license: {
          type: "object",
          $ref: "#/$defs/License"
        },
        dataAccess: {
          type: "object",
          $ref: "#/$defs/DataAccess"
        },
        dataHolder: {
          type: "object",
          $ref: "#/$defs/DataHolder"
        },
        paymentGateways: {
          type: "object",
          $ref: "#/$defs/PaymentGateway"
        },
        productStrategy: {
          type: "object",
          $ref: "#/$defs/ProductStrategy"
        }
      }
    }
  },
  required: [
    "schema",
    "version",
    "product"
  ],
  additionalProperties: false,
  $defs: {
    Contract: {
      type: "object",
      description: "Binds together data contract details.",
      properties: {
        $ref: {
          type: "string",
          format: "uri",
          description: "Points to the contract content, local file or online. You can use this or then the other described approaches to define elements of the contract."
        },
        id: {
          type: "string",
          description: "UUID of the data contract"
        },
        type: {
          type: "string",
          description: "Defines the standard used in data contract.",
          enum: [
            "ODCS",
            "DCS"
          ]
        },
        contractVersion: {
          type: "string",
          description: "Version of the standard used to define the Data Contract. Type attribute defines the standard/specification."
        },
        contractURL: {
          type: "string",
          format: "uri",
          description: "URL pointing to data contract in data ontract management service or alike."
        },
        spec: {
          type: "object",
          description: "Inline YAML element to add data contract details instead of using URL."
        }
      }
    },
    Sla: {
      type: "object",
      properties: {
        declarative: {
          type: "object",
          description: "defines the dimensions and aimed/intended SLA levels in defined unit.",
          additionalProperties: {
            $ref: "#/$defs/SlaDefinition"
          }
        },
        executable: {
          type: "array",
          description: "Grouping element for SLA monitoring logic. Monitoring definitions are provided as code in the spec field for each dimension.",
          items: {
            $ref: "#/$defs/SlaDefinition"
          }
        }
      }
    },
    DataQuality: {
      type: "object",
      description: "Contains named declarative data-quality profiles and an optional executable monitoring-rule array.",
      properties: {
        declarative: {
          type: "object",
          description: "Captures target levels for defined quality dimensions.",
          additionalProperties: {
            $ref: "#/$defs/DQDefinition"
          }
        },
        executable: {
          type: "array",
          description: "Allows integration with supported Everything as Code tools.",
          items: {
            $ref: "#/$defs/DQDefinition"
          }
        }
      }
    },
    DataAccess: {
      type: "object",
      description: "Named data access definitions, commonly including default.",
      additionalProperties: {
        $ref: "#/$defs/DataAccessItem"
      }
    },
    PaymentGateway: {
      type: "object",
      description: "Named payment gateway definitions, commonly including default.",
      additionalProperties: {
        $ref: "#/$defs/PaymentGateways"
      }
    },
    ProductStrategy: {
      type: "object",
      description: "Connects the data product to business objectives and KPIs.",
      properties: {
        status: {
          type: "string",
          description: "Execution status of the product strategy.",
          enum: [
            "Planned",
            "Active",
            "At Risk",
            "Achieved",
            "Partially Achieved",
            "Cancelled",
            "Expired"
          ]
        },
        startDate: {
          type: "string",
          format: "date",
          description: "Date when the product strategy becomes active. Used for timeline and Gantt chart visualizations."
        },
        endDate: {
          type: "string",
          format: "date",
          description: "Date when the product strategy ends or is planned to end. Used for timeline and Gantt chart visualizations."
        },
        objectives: {
          type: "array",
          items: {
            type: "object",
            $ref: "#/$defs/Languages"
          },
          description: "Business objectives the product supports, written in natural language."
        },
        contributesToKPI: {
          type: "object",
          description: "Single higher-level business KPI (from SMART objectives) that this product is accountable for.",
          $ref: "#/$defs/KPI"
        },
        productKPIs: {
          type: "array",
          description: "KPIs measured at product level that influence contributesToKPI. Useful for contribution analysis and governance checks.",
          items: {
            type: "object",
            $ref: "#/$defs/KPI",
            required: [
              "id",
              "name",
              "unit",
              "target",
              "calculation"
            ]
          }
        },
        relatedKPIs: {
          type: "array",
          description: "Secondary/cross-unit KPIs to monitor side-effects and additional value (informational; not for prioritization).",
          items: {
            type: "object",
            $ref: "#/$defs/KPI"
          }
        },
        strategicAlignment: {
          type: "array",
          description: "Strategic initiatives, policies, or visions the product aligns with.",
          items: {
            type: "object",
            $ref: "#/$defs/Languages"
          }
        }
      },
      required: [
        "productKPIs",
        "contributesToKPI"
      ]
    },
    PricingPlans: {
      type: "object",
      properties: {
        declarative: {
          type: "object",
          patternProperties: {
            "^[a-z]{2}$": {
              type: "array",
              items: {
                $ref: "#/$defs/PricingPlan"
              }
            }
          }
        },
        executable: {
          type: "array",
          items: {
            $ref: "#/$defs/PricingPlan"
          }
        }
      }
    },
    SlaDefinition: {
      properties: {
        name: {
          type: "object",
          $ref: "#/$defs/Languages"
        },
        description: {
          type: "object",
          $ref: "#/$defs/Languages",
          description: "Description of the SLA package."
        },
        type: {
          type: "string",
          description: "Name of the monitoring system. Must support SLA-as-code."
        },
        spec: {
          type: "string",
          description: "Monitoring logic for the defined dimension. Can be inline YAML, plain string, or URL to code file."
        },
        reference: {
          type: "string",
          format: "uri",
          description: "Link to documentation about the monitoring system used."
        },
        support: {
          type: "object",
          description: "Describes how users can get help with usage, billing, or other issues.",
          properties: {
            phoneNumber: {
              type: "string",
              description: "The phone number for support "
            },
            phoneServiceHours: {
              type: "string",
              description: "Description of phone support hours."
            },
            email: {
              type: "string",
              format: "email",
              description: "Email address for support requests."
            },
            emailServiceHours: {
              type: "string",
              description: "Description of email support hours."
            },
            documentationURL: {
              type: "string",
              format: "uri",
              description: "Link to documentation describing the support process or SLA handling."
            }
          }
        },
        dimensions: {
          type: "array",
          items: {
            $ref: "#/$defs/SLADimension"
          }
        }
      }
    },
    DQDefinition: {
      properties: {
        displaytitle: {
          type: "object",
          description: "Dimension title to be shown in UIs.",
          $ref: "#/$defs/Languages"
        },
        description: {
          oneOf: [
            {
              type: "string"
            },
            {
              $ref: "#/$defs/Languages"
            }
          ],
          description: "Describe the dimension so that it can be used for example in info boxes in UI."
        },
        type: {
          type: "string",
          description: "Data Quality Monitoring as code system name. Use one of the predefined options only. With Custom type you can use your in-house solution.",
          enum: [
            "SodaCL",
            "Montecarlo",
            "DQOps",
            "Great Expectations",
            "OpenMetadata",
            "Custom"
          ]
        },
        version: {
          type: "string",
          description: "The version of DQ monitoring tool used."
        },
        reference: {
          type: "string",
          format: "uri",
          description: "Provide URL pointing to the reference documentation."
        },
        spec: {
          type: "object",
          description: "The structured content for a data-quality monitoring rule, expressed as an inline YAML object."
        },
        dimensions: {
          type: "array",
          items: {
            $ref: "#/$defs/DQDimension"
          }
        }
      }
    },
    SLADimension: {
      type: "object",
      description: "Defines the SLA dimension.",
      properties: {
        dimension: {
          type: "string",
          description: "Defines the SLA dimension.",
          enum: [
            "latency",
            "uptime",
            "responseTime",
            "errorRate",
            "endOfSupport",
            "endOfLife",
            "updateFrequency",
            "timeToDetect",
            "timeToNotify",
            "timeToRepair",
            "emailResponseTime"
          ]
        },
        objective: {
          type: [
            "string",
            "integer"
          ],
          description: "Target level to be achieved for the dimension."
        },
        weight: {
          type: "integer",
          description: "Relative importance of this SLA dimension for product-level scoring. User-editable integer (no decimals)."
        },
        unit: {
          type: "string",
          enum: [
            "percent",
            "milliseconds",
            "seconds",
            "minutes",
            "hours",
            "days",
            "weeks",
            "months",
            "years",
            "never",
            "date",
            "null"
          ],
          description: "Measurement unit for the SLA objective."
        },
        description: {
          type: "string",
          description: "the description of the SLA dimension"
        },
        displaytitle: {
          type: "object",
          description: "Dimension title to be shown in UIs.",
          $ref: "#/$defs/Languages"
        }
      }
    },
    DQDimension: {
      type: "object",
      description: "Defines the Data Quality dimension.",
      properties: {
        displaytitle: {
          type: "object",
          $ref: "#/$defs/Languages",
          description: "Dimension title to be shown in various UIs.."
        },
        dimension: {
          type: "string",
          description: "Defines the Data Quality dimension.",
          enum: [
            "accuracy",
            "completeness",
            "conformity",
            "consistency",
            "coverage",
            "timeliness",
            "validity",
            "uniqueness"
          ]
        },
        objective: {
          type: "integer",
          description: "Defines the target value for the data quality dimension."
        },
        weight: {
          type: "integer",
          description: "Relative importance of this Data Quality dimension when calculating the product's overall Data Quality score. User-editable integer (no decimals)."
        },
        unit: {
          type: "string",
          enum: [
            "percentage",
            "number"
          ]
        },
        description: {
          oneOf: [
            {
              type: "string"
            },
            {
              $ref: "#/$defs/Languages"
            }
          ],
          description: "Describe the dimension so that it can be used for example in info boxes in UI."
        }
      }
    },
    PricingPlan: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The name of the pricing plan."
        },
        priceCurrency: {
          type: "string",
          description: "The primary currency used in pricing. Platforms are assumed to use this as primary currency if currency conversions are used to display product pricing in different locations for various currencies. If the unit is revenue-sharing, then this attribute value MUST be percentage."
        },
        price: {
          type: [
            "string",
            "number"
          ],
          description: "he offer price of a product, or of a price component, or revenue-sharing percentage."
        },
        billingDuration: {
          type: "string",
          description: "Specifies for how long this price (or price component) will be billed.",
          enum: [
            "instant",
            "day",
            "week",
            "month",
            "year"
          ]
        },
        unit: {
          type: "string",
          description: "Read more about the Pricing plans from ODPS wiki",
          enum: [
            "One-time-payment",
            "Pay-per-use",
            "Recurring",
            "Revenue-sharing",
            "Data-volume",
            "Pay-what-you-want",
            "Freemium",
            "Open-data",
            "Value-based",
            "On-request",
            "Trial",
            "recurring"
          ]
        },
        maxTransactionQuantity: {
          type: "integer",
          description: "The maximum transaction quantity for the given billing duration. Use this to define for example monthly (or any other period) request limit to the data product. Note! If you want to set unlimited use, value must be 0 (zero)."
        },
        offering: {
          type: "array",
          description: "The element that contains pricing plan content as array of strings. Think of this as the list of what is included in the pricing plan and what you offer in return to the price asked. Use the language defined in the plan",
          items: {
            type: "string"
          }
        },
        minPrice: {
          type: "string",
          description: "he lowest price if the price is a range. If dynamic pricing is used with this product, this is the lowest price allowed. In dynamic pricing businesses are able to change prices based on algorithms that take into account competitor pricing, supply and demand, and other external factors in the market."
        },
        maxPrice: {
          type: "string",
          description: "The highest price if the price is a range. If dynamic pricing is used with this product, this is the highest price allowed."
        },
        valueAddedTaxIncluded: {
          type: "boolean",
          description: "Specifies whether the applicable value-added tax (VAT) is included in the price specification or not."
        },
        valueAddedTaxPercentage: {
          type: "integer",
          description: "Value Added Tax Percentage"
        },
        validFrom: {
          type: "string",
          format: "date-time",
          description: "The date when the item becomes valid."
        },
        validTo: {
          type: "string",
          format: "date-time",
          description: "The date after when the item is not valid."
        },
        additionalPrice: {
          type: "string",
          description: "This is used to define fees for usage which exceeds the defined max transaction quantity. This value is for each additional transaction."
        },
        maxDataQuantity: {
          type: "integer",
          description: "The maximum amount of data transferred during the billing duration. Unit is GB."
        },
        valueSimulator: {
          type: "string",
          format: "uri",
          description: "Intended to be used with value-based pricing plan. Provide url to value simulator in which customer can see the value in various cases. In the simulator customer might be able to input own variables to match their exact case and see the gained value."
        },
        notes: {
          type: "string",
          description: "Optional free-text explanatory note associated with the pricing plan. Often used for disclaimers, internal remarks, or elaborating on intent."
        },
        paymentGateway: {
          type: "object",
          description: "Reference to an available payment gateway definition."
        },
        dataQuality: {
          type: "object",
          description: "Reference to a defined data quality package."
        },
        SLA: {
          type: "object",
          description: "Reference to a defined SLA specification."
        },
        access: {
          type: "object",
          description: "Reference to a defined data access method."
        },
        type: {
          type: "string",
          enum: [
            "Stripe",
            "Checkout",
            "Custom"
          ],
          description: "Payment gateway system name."
        },
        version: {
          type: "string",
          description: "The version of the payment gateway tool used."
        },
        reference: {
          type: "string",
          format: "uri",
          description: "Provide URL pointing to the reference documentation"
        },
        spec: {
          type: "object",
          description: "The content the as code part for the pricing plan. Content is intended to be in a form that can be injected as is to type defined payment gateway system. Content depends of the system used and reference attribute is expected to provide more information."
        }
      }
    },
    License: {
      type: "object",
      properties: {
        scope: {
          type: "object",
          properties: {
            definition: {
              type: "string",
              maxLength: 512,
              description: "Background and purpose of the license."
            },
            restrictions: {
              type: "string",
              maxLength: 255,
              description: "Restrictions of the license."
            },
            geographicalArea: {
              type: "array",
              description: "License right restricted to the geographical area.",
              items: {
                type: "string"
              }
            },
            permanent: {
              type: "boolean",
              description: "License with no expiration date."
            },
            exclusive: {
              type: "boolean",
              description: "The exclusive license holder is given complete control over the use of the data product, and no other person or organization is allowed to use it during the term of the license agreement."
            },
            rights: {
              type: "array",
              items: {
                type: "string",
                enum: [
                  "Reproduction",
                  "Display",
                  "Distribution",
                  "Adaptation",
                  "Reselling",
                  "Transferring",
                  "Sublicensing"
                ]
              }
            }
          }
        },
        termination: {
          type: "object",
          description: "Licence termination and continuity related conditions.",
          properties: {
            noticePeriod: {
              type: "integer",
              description: "Days. The notice period is a particular time that an data product provider or consumer must give before ending the contract. This time window allows both sides to make the necessary preparations, guaranteeing an unhindered transfer."
            },
            terminationConditions: {
              type: "string",
              maxLength: 512,
              description: "Cancellation conditions of the license."
            },
            continuityConditions: {
              type: "string",
              maxLength: 512,
              description: "Continuity conditions of the license."
            }
          }
        },
        governance: {
          type: "object",
          description: "Governance is the approach taken to ensure that the agreed outcomes are being fulfilled.",
          properties: {
            ownership: {
              type: "string",
              maxLength: 512,
              description: "Data product licensing ownership."
            },
            audit: {
              type: "string",
              maxLength: 512,
              description: "License auditing terms."
            },
            warranties: {
              type: "string",
              maxLength: 512,
              description: "License warranties."
            },
            damages: {
              type: "string",
              maxLength: 512,
              description: "Damages refers to the sum of money (i.e. indemnifications) for a breach of some duty or violation of license right."
            },
            confidentiality: {
              type: "string",
              maxLength: 512,
              description: "Restrictions and requirements imposed on the Data User regarding e.g. the use and disclosure of the Data Holder's confidential information."
            },
            applicableLaws: {
              type: "string",
              maxLength: 512,
              description: "Applicable laws, i.e local acts, degrees or law."
            },
            forceMajeure: {
              type: "string",
              maxLength: 512,
              description: "Force majeure is a clause that is included in contracts to remove liability for unforeseeable and unavoidable catastrophes that interrupt the expected course of events and prevent participants from fulfilling obligations. These clauses generally cover both natural disasters and catastrophes created by humans."
            }
          }
        }
      }
    },
    DataAccessItem: {
      type: "object",
      properties: {
        name: {
          type: "object",
          $ref: "#/$defs/Languages",
          description: "Name for the access interface. Can be shown in UIs."
        },
        description: {
          type: "object",
          $ref: "#/$defs/Languages",
          description: "Description for the access interface. Supports user understanding."
        },
        outputPortType: {
          type: "string",
          examples: [
            "file",
            "API",
            "SQL",
            "AI",
            "gRPC",
            "sFTP"
          ],
          description: "Describes the technical method for delivering data."
        },
        format: {
          type: "string",
          enum: [
            "TOON",
            "JSON",
            "XML",
            "CSV",
            "Excel",
            "zip",
            "plain text",
            "GraphQL",
            "MCP"
          ],
          description: "Specifies the data format made available through this access channel."
        },
        authenticationMethod: {
          type: "string",
          enum: [
            "OAuth",
            "Token",
            "API key",
            "HTTP Basic",
            "none"
          ],
          description: "Security model required to access the data."
        },
        specification: {
          type: "string",
          enum: [
            "OAS",
            "RAML",
            "Slate",
            "MCP"
          ],
          description: "Defines the type of API or protocol specification used to describe access (e.g., OpenAPI, RAML, or a custom protocol like MCP)."
        },
        specsURL: {
          type: "string",
          format: "uri",
          description: "Points to the machine-readable technical documentation."
        },
        accessURL: {
          type: "string",
          format: "uri",
          description: "The direct access point to retrieve the data – can be for example an API endpoint or a file link."
        },
        documentationURL: {
          type: "string",
          format: "uri",
          description: "A human-readable documentation or guide for access setup, authentication steps, or onboarding."
        },
        hashType: {
          type: "string",
          examples: [
            "SHA-1",
            "SHA-2",
            "SHA-256",
            "MD5"
          ],
          description: "Defines hash algorithm used when providing file integrity verification."
        },
        checksum: {
          type: "string",
          description: "File hash/checksum value, useful for verifying data integrity after download."
        }
      }
    },
    DataHolder: {
      type: "object",
      patternProperties: {
        "^[a-z]{2}$": {
          $ref: "#/$defs/DataHolderDetails"
        }
      },
      minProperties: 1
    },
    DataHolderDetails: {
      type: "object",
      properties: {
        legalName: {
          type: "string",
          maxLength: 256,
          description: "The official name of the organization, e.g. the registered company name."
        },
        businessID: {
          type: "string",
          description: "The business identifier code of the company. Often this is given to the company by authorized public sector organization managing register of businesses."
        },
        contactName: {
          type: "string",
          description: "Contact person name."
        },
        email: {
          type: "string",
          format: "email",
          description: "Email to be used in contacting the organization."
        },
        taxID: {
          type: "string",
          description: "The Tax / Fiscal ID of the organization or person, e.g. the TIN in the US or the CIF/NIF in Spain."
        },
        vatID: {
          type: "string",
          description: "The Value-added Tax ID of the organization or person."
        },
        businessDomain: {
          type: "string",
          description: "In a data mesh architecture, data (or data product) ownership and management are distributed across self-contained business domains."
        },
        logoURL: {
          type: "string",
          format: "uri",
          description: "The URL pointing to organisation logo."
        },
        description: {
          type: "string",
          maxLength: 512,
          description: "The introduction to the organization. Often contains information of what the organisation does and focuses on."
        },
        URL: {
          type: "string",
          format: "uri",
          description: "The URL of the organization's website."
        },
        telephone: {
          type: "string",
          description: "The telephone number."
        },
        streetAddress: {
          type: "string",
          description: "The street address."
        },
        postalCode: {
          type: "string",
          description: "The postal code."
        },
        addressRegion: {
          type: "string",
          description: "The region in which the locality is, and which is in the country. For example, California or another appropriate first-level Administrative division"
        },
        addressLocality: {
          type: "string",
          description: "The locality in which the street address is, and which is in the region."
        },
        addressCountry: {
          type: "string",
          description: "The country."
        },
        aggregateRating: {
          type: "string",
          description: "The average rating based on multiple ratings or reviews."
        },
        ratingCount: {
          type: "integer",
          description: "The amount of ratigns and reviews used in calculating the aggregateRating."
        },
        slogan: {
          type: "string",
          maxLength: 256,
          description: "The slogan of the organization. This is often related to showing the brand."
        },
        parentOrganization: {
          type: "string",
          description: "The larger organization that this organization is a subOrganization of, if any."
        }
      },
      required: [
        "legalName"
      ]
    },
    PaymentGateways: {
      type: "object",
      properties: {
        description: {
          type: "object",
          $ref: "#/$defs/Languages",
          description: "Descriptions of the payment gateway."
        },
        type: {
          type: "string",
          enum: [
            "Stripe",
            "Axio",
            "Checkout",
            "Custom"
          ],
          description: "Defines the payment system or protocol used. Use predefined values. Custom allows custom or internal solutions."
        },
        version: {
          type: "string",
          examples: [
            "v1.0.0"
          ],
          description: "Indicates the version of the payment gateway specification, SDK, or integration logic."
        },
        reference: {
          type: "string",
          format: "uri",
          description: "Points to documentation or developer reference for the payment gateway system."
        },
        spec: {
          type: [
            "object",
            "string"
          ],
          description: "Contains the executable or declarative logic for the payment gateway integration. Can be inline YAML, stringified logic, or link to external file."
        }
      }
    },
    KPI: {
      type: "object",
      description: "Single higher-level business KPI (from SMART objectives) that this product is accountable for.",
      properties: {
        id: {
          type: "string",
          description: "Identifier of the business KPI (use shared IDs for roll-ups)."
        },
        name: {
          type: "string",
          description: "KPI name."
        },
        description: {
          type: "string",
          description: "Human-readable description."
        },
        unit: {
          type: "string",
          description: "Unit of measurement."
        },
        target: {
          type: [
            "number",
            "string"
          ],
          description: "Target value for the KPI."
        },
        direction: {
          type: "string",
          description: "Desired direction of movement.",
          enum: [
            "increase",
            "decrease",
            "at_least",
            "at_most",
            "equals"
          ]
        },
        timeframe: {
          type: "string",
          description: "When the target should be met."
        },
        frequency: {
          type: "string",
          description: "Measurement cadence (e.g., hourly, daily, monthly)."
        },
        owner: {
          type: "string",
          description: "Responsible role/team"
        },
        calculation: {
          type: "string",
          description: "Human-readable formula"
        }
      },
      required: [
        "id",
        "name",
        "unit",
        "target"
      ]
    },
    Languages: {
      type: "object",
      patternProperties: {
        "^[a-z]{2}$": {
          type: "string",
          description: "Localized string value keyed by ISO-639-1 two-letter language code (e.g., en, ar, fi)."
        }
      },
      minProperties: 1,
      additionalProperties: false,
      description: "Allows multilingual text fields where keys are ISO 639-1 language codes."
    }
  }
};

// src/data-product/json-schema.ts
var ANNOTATIONS = new Set(["$schema", "$id", "$comment", "$defs", "definitions", "title", "description", "examples", "default", "deprecated", "readOnly"]);
var KEYWORDS = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "properties",
  "patternProperties",
  "additionalProperties",
  "unevaluatedProperties",
  "required",
  "minProperties",
  "items",
  "contains",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum"
]);
var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var has = (o, key) => Object.prototype.hasOwnProperty.call(o, key);
function typeOf(value) {
  if (value === null || value === undefined)
    return "null";
  if (Array.isArray(value))
    return "array";
  if (typeof value === "number")
    return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}
var isType = (value, type) => typeOf(value) === type || type === "number" && typeOf(value) === "integer";
function sameValue(a, b) {
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (isObject(a)) {
    if (!isObject(b))
      return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => has(b, k) && sameValue(a[k], b[k]));
  }
  return Object.is(a, b);
}
function isDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match)
    return false;
  const [year, month, day] = match.slice(1).map(Number);
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}
var FORMATS = {
  date: isDate,
  "date-time": (t) => {
    const match = /^(\S{10})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):?(\d{2}))$/.exec(t);
    return !!match && isDate(match[1]) && Number(match[2]) < 24 && Number(match[3]) < 60 && Number(match[4]) <= 60;
  },
  email: (t) => /^[^\s@]+@[^\s@]+$/.test(t),
  uri: (t) => /^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|\\^`]*$/.test(t),
  "uri-reference": (t) => /^[^\s<>"{}|\\^`]*$/.test(t)
};
var show = (value) => {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};
var article = (type) => /^[aeio]/.test(type) ? `an ${type}` : `a ${type}`;
var errorsOf = (r) => r.issues.filter((i) => i.level === "error");

class SchemaValidator {
  root;
  subject;
  refs = new Map;
  constructor(root, subject = "the standard") {
    this.root = root;
    this.subject = subject;
    this.audit(root, "#", new Set);
  }
  audit(schema, at, seen) {
    if (typeof schema === "boolean" || seen.has(schema))
      return;
    seen.add(schema);
    if (!isObject(schema))
      throw new Error(`Not a schema: ${at}`);
    for (const [keyword, value] of Object.entries(schema)) {
      if (ANNOTATIONS.has(keyword))
        continue;
      if (!KEYWORDS.has(keyword))
        throw new Error(`JSON Schema keyword '${keyword}' at ${at} is not supported.`);
      const next = `${at}/${keyword}`;
      if (keyword === "$ref")
        this.audit(this.resolve(value), String(value), seen);
      else if (keyword === "format" && !FORMATS[value])
        throw new Error(`JSON Schema format '${value}' at ${at} is not supported.`);
      else if (keyword === "pattern")
        new RegExp(value, "u");
      else if (["properties", "patternProperties"].includes(keyword)) {
        for (const [name, child] of Object.entries(value))
          this.audit(child, `${next}/${name}`, seen);
      } else if (["allOf", "anyOf", "oneOf"].includes(keyword)) {
        for (const [i, child] of value.entries())
          this.audit(child, `${next}/${i}`, seen);
      } else if (["not", "if", "then", "else", "items", "contains", "additionalProperties", "unevaluatedProperties"].includes(keyword)) {
        this.audit(value, next, seen);
      }
    }
  }
  resolve(ref) {
    let target = this.refs.get(ref);
    if (target === undefined) {
      if (!ref.startsWith("#"))
        throw new Error(`Only references inside the schema are supported, not '${ref}'.`);
      let node = this.root;
      for (const part of ref.slice(1).split("/").filter(Boolean)) {
        const key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
        node = isObject(node) || Array.isArray(node) ? node[key] : undefined;
      }
      if (node === undefined)
        throw new Error(`The schema has a reference to '${ref}', which does not exist.`);
      target = node;
      this.refs.set(ref, target);
    }
    return target;
  }
  validate(value) {
    const seen = new Set;
    return this.run(this.root, value, []).issues.filter((issue) => {
      const key = JSON.stringify([issue.path, issue.message]);
      return seen.has(key) ? false : seen.add(key);
    });
  }
  run(schema, value, path) {
    const result = { issues: [], evaluated: new Set, attempted: new Set };
    if (schema === true)
      return result;
    if (schema === false) {
      result.issues.push({ path, level: "error", message: "is not allowed here" });
      return result;
    }
    const s = schema;
    const fail = (message, extra = {}) => result.issues.push({ path, level: "error", message, ...extra });
    const include = (other) => {
      result.issues.push(...other.issues);
      for (const name of other.attempted)
        result.attempted.add(name);
      if (errorsOf(other).length === 0)
        for (const name of other.evaluated)
          result.evaluated.add(name);
    };
    if (typeof s.$ref === "string")
      include(this.run(this.resolve(s.$ref), value, path));
    if (s.type !== undefined) {
      const types = [s.type].flat();
      if (!types.some((t) => isType(value, t))) {
        const expected = types.map(article).join(" or ");
        fail(`must be ${expected}, not ${value === null || value === undefined ? "empty" : show(value)}`, { expected: types.join("|") });
        return result;
      }
    }
    if (Array.isArray(s.enum) && !s.enum.some((e) => sameValue(e, value)))
      fail(`${show(value)} is not one of: ${s.enum.join(", ")}`);
    if ("const" in s && !sameValue(s.const, value))
      fail(`must be ${show(s.const)}`);
    if (typeof value === "string")
      this.checkString(s, value, path, result);
    if (typeof value === "number") {
      if (typeof s.minimum === "number" && value < s.minimum)
        fail(`${value} is less than ${s.minimum}`);
      if (typeof s.maximum === "number" && value > s.maximum)
        fail(`${value} is more than ${s.maximum}`);
      if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum)
        fail(`${value} must be more than ${s.exclusiveMinimum}`);
      if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum)
        fail(`${value} must be less than ${s.exclusiveMaximum}`);
    }
    if (Array.isArray(value))
      this.checkArray(s, value, path, result);
    const own = new Set;
    if (isObject(value))
      this.checkObject(s, value, path, result, own);
    for (const child of s.allOf ?? [])
      include(this.run(child, value, path));
    this.checkAlternatives(s, value, path, result, include);
    if (s.not !== undefined && errorsOf(this.run(s.not, value, path)).length === 0) {
      fail(isObject(value) ? "has a combination of fields that is not allowed" : `${show(value)} is not allowed`);
    }
    if (s.if !== undefined) {
      const condition = this.run(s.if, value, path);
      const holds = errorsOf(condition).length === 0;
      if (holds)
        for (const name of condition.evaluated)
          result.evaluated.add(name);
      const branch = holds ? s.then : s.else;
      if (branch !== undefined)
        include(this.run(branch, value, path));
    }
    if (s.unevaluatedProperties !== undefined && isObject(value)) {
      const hasErrors = errorsOf(result).length > 0;
      for (const name of Object.keys(value)) {
        if (result.evaluated.has(name))
          continue;
        if (hasErrors && result.attempted.has(name))
          continue;
        const outcome = this.run(s.unevaluatedProperties, value[name], [...path, name]);
        if (s.unevaluatedProperties === false)
          this.unknownField(name, path, result, [...result.attempted]);
        else
          result.issues.push(...outcome.issues);
        result.evaluated.add(name);
      }
    }
    return result;
  }
  unknownField(name, path, result, known) {
    const near = known.find((k) => isTypo(k, name));
    result.issues.push({
      path: [...path, name],
      level: "error",
      message: `'${name}' is not a field of ${this.subject} here${near ? `. Did you mean '${near}'?` : ""}`
    });
  }
  checkString(s, value, path, result) {
    const fail = (message) => result.issues.push({ path, level: "error", message });
    const length = [...value].length;
    if (typeof s.minLength === "number" && length < s.minLength)
      fail(`is shorter than ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && length > s.maxLength)
      fail(`has ${length} characters, more than the ${s.maxLength} allowed`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value))
      fail(`${show(value)} does not match the pattern ${s.pattern}`);
    if (typeof s.format === "string" && !value.includes("${") && !FORMATS[s.format](value)) {
      result.issues.push({ path, level: "warning", message: `${show(value)} is not a valid ${s.format}. Some tools reject it.` });
    }
  }
  checkArray(s, value, path, result) {
    const fail = (message) => result.issues.push({ path, level: "error", message });
    if (typeof s.minItems === "number" && value.length < s.minItems)
      fail(`needs at least ${s.minItems} item(s), and has ${value.length}`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems)
      fail(`may have at most ${s.maxItems} item(s), and has ${value.length}`);
    if (s.uniqueItems === true) {
      const repeated = value.findIndex((item, i) => value.slice(0, i).some((other) => sameValue(other, item)));
      if (repeated >= 0)
        result.issues.push({ path: [...path, repeated], level: "error", message: `${show(value[repeated])} is in the list twice` });
    }
    if (s.contains !== undefined && !value.some((item, i) => errorsOf(this.run(s.contains, item, [...path, i])).length === 0)) {
      fail(`has no item that fits ${show(s.contains)}`);
    }
    if (s.items !== undefined)
      for (const [i, item] of value.entries())
        result.issues.push(...this.run(s.items, item, [...path, i]).issues);
  }
  checkObject(s, value, path, result, own) {
    const missing = (s.required ?? []).filter((name) => !has(value, name));
    for (const name of missing)
      result.issues.push({ path, level: "error", message: `'${name}' is missing` });
    if (typeof s.minProperties === "number" && Object.keys(value).length < s.minProperties) {
      result.issues.push({ path, level: "error", message: `needs at least ${s.minProperties} field(s)` });
    }
    const properties = s.properties ?? {};
    const patterns = Object.entries(s.patternProperties ?? {});
    for (const name of Object.keys(properties))
      result.attempted.add(name);
    for (const [name, child] of Object.entries(value)) {
      const schemas = [
        ...has(properties, name) ? [properties[name]] : [],
        ...patterns.filter(([pattern]) => new RegExp(pattern, "u").test(name)).map(([, schema]) => schema)
      ];
      if (schemas.length > 0) {
        own.add(name);
        for (const schema of schemas)
          result.issues.push(...this.run(schema, child, [...path, name]).issues);
      } else if (s.additionalProperties === false) {
        own.add(name);
        this.unknownField(name, path, result, Object.keys(properties));
      } else if (s.additionalProperties !== undefined) {
        own.add(name);
        result.issues.push(...this.run(s.additionalProperties, child, [...path, name]).issues);
      }
    }
    for (const name of own) {
      result.evaluated.add(name);
      result.attempted.add(name);
    }
  }
  checkAlternatives(s, value, path, result, include) {
    for (const keyword of ["anyOf", "oneOf"]) {
      const branches = s[keyword];
      if (!branches)
        continue;
      const outcomes = branches.map((branch) => this.run(branch, value, path));
      const passing = outcomes.filter((o) => errorsOf(o).length === 0);
      if (passing.length === 0) {
        include({ ...this.closest(outcomes, path), evaluated: new Set });
      } else if (keyword === "oneOf" && passing.length > 1) {
        result.issues.push({ path, level: "error", message: "fits more than one of the allowed shapes, and must fit exactly one" });
      } else
        for (const outcome of passing)
          include(outcome);
      for (const outcome of outcomes)
        for (const name of outcome.attempted)
          result.attempted.add(name);
    }
  }
  closest(outcomes, path) {
    const attempted = new Set(outcomes.flatMap((o) => [...o.attempted]));
    const missing = outcomes.map((o) => o.issues.length === 1 ? /^'(.+)' is missing$/.exec(o.issues[0].message)?.[1] : undefined);
    if (missing.every((name) => name !== undefined)) {
      return { issues: [{ path, level: "error", message: `needs one of: ${[...new Set(missing)].join(", ")}` }], evaluated: new Set, attempted };
    }
    const types = outcomes.flatMap((o) => o.issues.length === 1 && o.issues[0].expected && o.issues[0].path.length === path.length ? [o.issues[0]] : []);
    if (types.length === outcomes.length) {
      const expected = [...new Set(types.flatMap((t) => t.expected.split("|")))];
      const got = /, not (.*)$/.exec(types[0].message)?.[1];
      return {
        issues: [{ path, level: "error", expected: expected.join("|"), message: `must be ${expected.map(article).join(" or ")}, not ${got}` }],
        evaluated: new Set,
        attempted
      };
    }
    const ranked = outcomes.filter((o) => !types.includes(errorsOf(o)[0])).sort((a, b) => errorsOf(a).length - errorsOf(b).length);
    return { ...ranked[0] ?? outcomes[0], attempted };
  }
}
function isTypo(a, b) {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  if (x === y)
    return true;
  if (Math.abs(x.length - y.length) > 1 || Math.min(x.length, y.length) < 4)
    return false;
  let i = 0;
  while (i < x.length && x[i] === y[i])
    i++;
  let j = 0;
  while (j < Math.min(x.length, y.length) - i && x[x.length - 1 - j] === y[y.length - 1 - j])
    j++;
  if (Math.max(x.length, y.length) - i - j <= 1)
    return true;
  return x.length === y.length && x.length - i - j === 2 && x[i] === y[i + 1] && x[i + 1] === y[i];
}

// src/data-product/standards.ts
var STANDARDS = {
  odcs: {
    name: "ODCS",
    newest: "v3.2.0",
    schemas: { "v3.0.0": odcs_v3_0_2_default, "v3.0.1": odcs_v3_0_2_default, "v3.0.2": odcs_v3_0_2_default, "v3.1.0": odcs_v3_1_0_default, "v3.2.0": odcs_v3_2_0_default }
  },
  "odps-bitol": {
    name: "Bitol ODPS",
    newest: "v1.1.0",
    schemas: { "v1.0.0": odps_bitol_v1_0_0_default, "v1.1.0": odps_bitol_v1_1_0_default }
  },
  "odps-odpi": {
    name: "ODPI ODPS",
    newest: "4.1",
    schemas: { "4.0": odps_odpi_v4_1_default, "4.1": odps_odpi_v4_1_default }
  }
};
var validators = new Map;
function validatorFor(schema) {
  let validator = validators.get(schema);
  if (!validator)
    validators.set(schema, validator = new SchemaValidator(schema));
  return validator;
}
var isNewer = (a, b) => {
  const [x, y] = [a, b].map((v) => (v.match(/\d+/g) ?? []).map(Number));
  for (let i = 0;i < 3; i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0))
      return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};
function withVersion(standard, version) {
  const { name, newest, schemas } = STANDARDS[standard];
  const label = `${name} ${version || "(no version)"}`;
  const schema = schemas[version];
  if (schema)
    return { standard, label, validator: validatorFor(schema) };
  const supported = Object.keys(schemas).join(", ");
  const advice = !version ? `Add the version. The newest is ${newest}.` : isNewer(version, newest) ? `This check knows versions up to ${newest}. Update it to check this file.` : `Move the file to ${newest}.`;
  return { standard, label, problem: `${label} is not supported (supported: ${supported}). ${advice}` };
}
function recognise(doc) {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    return;
  const d = doc;
  const apiVersion = typeof d.apiVersion === "string" ? d.apiVersion : "";
  if (d.kind === "DataContract")
    return withVersion("odcs", apiVersion);
  if (d.kind === "DataProduct")
    return withVersion("odps-bitol", apiVersion);
  if ("dataContractSpecification" in d) {
    return {
      standard: "odcs",
      label: "Data Contract Specification",
      problem: "This file follows the older Data Contract Specification, which ODCS replaced. Move it to ODCS v3.2.0."
    };
  }
  const product = d.product;
  if (typeof product === "object" && product !== null && "details" in product) {
    const raw = String(d.version ?? "").replace(/^v/, "");
    return withVersion("odps-odpi", /^\d+$/.test(raw) ? `${raw}.0` : raw);
  }
  return;
}

// src/data-product/yaml.ts
class YamlError extends Error {
  position;
  constructor(message, position) {
    super(message);
    this.position = position;
  }
}
var MAX_DEPTH = 100;
var MAX_NODES = 200000;
var INT = /^[-+]?[0-9]+$/;
var FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
function readPlain(text) {
  if (/^(?:~|null|Null|NULL|)$/.test(text))
    return null;
  if (/^(?:true|True|TRUE)$/.test(text))
    return true;
  if (/^(?:false|False|FALSE)$/.test(text))
    return false;
  if (INT.test(text) || FLOAT.test(text))
    return Number(text);
  if (/^0o[0-7]+$/.test(text) || /^0x[0-9a-fA-F]+$/.test(text))
    return Number(text);
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(text))
    return text.startsWith("-") ? -Infinity : Infinity;
  if (/^\.(?:nan|NaN|NAN)$/.test(text))
    return NaN;
  return text;
}
function yaml11Reading(text) {
  if (/^(?:yes|Yes|YES|on|On|ON)$/.test(text))
    return "true";
  if (/^(?:no|No|NO|off|Off|OFF)$/.test(text))
    return "false";
  if (/^[-+]?0[0-9]+$/.test(text))
    return /[89]/.test(text) ? `the text "${text}"` : `the octal number ${Number.parseInt(text, 8)}`;
  if (/^[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+$/.test(text)) {
    return `the number ${text.replaceAll("_", "").split(":").reduce((sum, part) => sum * 60 + Number(part), 0)}`;
  }
  if (/^[-+]?[1-9][0-9]*_[0-9_]*$/.test(text))
    return `the number ${text.replaceAll("_", "")}`;
  return;
}
var ESCAPES = {
  "0": "\x00",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: `
`,
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1B",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "",
  _: " ",
  L: "\u2028",
  P: "\u2029"
};
function foldLines(lines) {
  let out = lines[0];
  let breaks = 0;
  for (const line of lines.slice(1)) {
    if (line === "") {
      breaks++;
      continue;
    }
    out += breaks > 0 ? `
`.repeat(breaks) + line : ` ${line}`;
    breaks = 0;
  }
  return out;
}

class Reader {
  text;
  pos = 0;
  lineStarts = [0];
  anchors = new Map;
  depth = 0;
  constructor(text) {
    this.text = text;
    for (let i = 0;i < text.length; i++)
      if (text[i] === `
`)
        this.lineStarts.push(i + 1);
  }
  position(at) {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const mid = low + high + 1 >> 1;
      if (this.lineStarts[mid] <= at)
        low = mid;
      else
        high = mid - 1;
    }
    return { line: low + 1, column: at - this.lineStarts[low] + 1 };
  }
  fail(message, at = this.pos) {
    throw new YamlError(message, this.position(at));
  }
  peek() {
    return this.text[this.pos] ?? "";
  }
  column(at = this.pos) {
    return this.position(at).column - 1;
  }
  atBreak(at = this.pos) {
    return at >= this.text.length || this.text[at] === `
`;
  }
  atComment(at = this.pos) {
    return this.text[at] === "#" && (at === 0 || /[\s]/.test(this.text[at - 1]));
  }
  isSpace(at) {
    const c = this.text[at];
    return c === undefined || c === " " || c === "\t" || c === `
`;
  }
  atMarker(marker, at = this.pos) {
    return this.column(at) === 0 && this.text.startsWith(marker, at) && this.isSpace(at + 3);
  }
  skipSpaces() {
    while (this.peek() === " " || this.peek() === "\t")
      this.pos++;
  }
  skipToBreak() {
    while (!this.atBreak())
      this.pos++;
  }
  skipBlank(flow = false) {
    for (;; ) {
      const from = this.pos;
      this.skipSpaces();
      if (this.atComment())
        this.skipToBreak();
      if (this.pos >= this.text.length)
        return;
      if (this.peek() !== `
`) {
        const indent = this.text.slice(this.lineStarts[this.position(from).line - 1], this.pos);
        if (!flow && indent.trim() === "" && indent.includes("\t"))
          this.fail("A tab is used for indentation. Use spaces.");
        return;
      }
      this.pos++;
    }
  }
  endLine() {
    this.skipSpaces();
    if (this.atComment())
      this.skipToBreak();
    if (!this.atBreak()) {
      this.fail(this.peek() === ":" ? "A second ': ' on one line. Put the value in quotes." : `Unexpected text '${this.rest()}' after the value.`);
    }
  }
  rest() {
    const end = this.text.indexOf(`
`, this.pos);
    return this.text.slice(this.pos, Math.min(end < 0 ? this.text.length : end, this.pos + 30));
  }
  read() {
    this.skipBlank();
    if (this.peek() === "%")
      this.fail("YAML directives (%) are not supported.");
    if (this.atMarker("---")) {
      this.pos += 3;
      this.skipSpaces();
      if (!this.atBreak() && !this.atComment() && this.isKeyHere())
        this.fail("A key cannot stand on the line of '---'.");
    }
    this.skipBlank();
    if (this.pos >= this.text.length || this.atMarker("...") || this.atMarker("---")) {
      if (this.atMarker("---"))
        this.fail("More than one document in the file. Use one file for each contract or product.");
      return { kind: "scalar", at: 0, value: null, plain: "" };
    }
    const node = this.readBlock(-1);
    this.skipBlank();
    if (this.atMarker("...")) {
      this.pos += 3;
      this.skipBlank();
    }
    if (this.atMarker("---"))
      this.fail("More than one document in the file. Use one file for each contract or product.");
    if (this.pos < this.text.length)
      this.fail(`Unexpected '${this.rest()}'. Check the indentation.`);
    return node;
  }
  readProperties() {
    let anchor;
    let asString = false;
    for (;; ) {
      const match = /^(?:&([^\s,[\]{}]+)|(![^\s,[\]{}]*))(?=[\s,\]}]|$)/.exec(this.text.slice(this.pos, this.pos + 200));
      if (!match)
        return { anchor, asString };
      if (match[1])
        anchor = match[1];
      else if (match[2] === "!!str" || match[2] === "!")
        asString = true;
      else if (!/^!!(?:map|seq|int|float|bool|null)$/.test(match[2]))
        this.fail(`The tag '${match[2]}' is not supported.`);
      this.pos += match[0].length;
      this.skipSpaces();
    }
  }
  finish(node, props) {
    if ((props.anchor || props.asString) && [...this.anchors.values()].includes(node))
      this.fail("An alias cannot have an anchor or tag of its own.");
    if (props.asString && node.kind === "scalar" && node.plain !== undefined) {
      node.value = node.plain;
      node.plain = undefined;
    }
    if (props.anchor)
      this.anchors.set(props.anchor, node);
    return node;
  }
  readAlias() {
    const at = this.pos;
    const name = /^\*([^\s,[\]{}]+)/.exec(this.text.slice(at, at + 200))?.[1];
    const target = name && this.anchors.get(name);
    if (!target)
      this.fail(`Unknown alias '${this.rest()}'.`);
    this.pos += name.length + 1;
    return target;
  }
  readBlock(parentIndent, minIndent = parentIndent + 1) {
    if (++this.depth > MAX_DEPTH)
      this.fail(`More than ${MAX_DEPTH} levels of nesting.`);
    const start = this.pos;
    const props = this.readProperties();
    const hasProps = this.pos > start;
    if (hasProps && (this.atBreak() || this.atComment())) {
      this.skipBlank();
      const indent2 = this.column();
      const isList = this.peek() === "-" && this.isSpace(this.pos + 1);
      if (this.pos >= this.text.length || indent2 < (isList ? minIndent : parentIndent + 1)) {
        this.depth--;
        return this.finish({ kind: "scalar", at: start, value: null, plain: "" }, props);
      }
    }
    const indent = this.column();
    let node;
    if (this.peek() === "-" && this.isSpace(this.pos + 1)) {
      if (hasProps && this.position(start).line === this.position(this.pos).line)
        this.fail("A list cannot start on the line of an anchor or tag.");
      node = this.readBlockSeq(indent);
    } else if (this.peek() === "?" && this.isSpace(this.pos + 1)) {
      this.fail("Keys written with '? ' are not supported.");
    } else if (this.isKeyHere()) {
      if (hasProps && this.position(start).line === this.position(this.pos).line) {
        this.fail("An anchor or tag before a key is not supported. Put it after the colon.");
      }
      node = this.readBlockMap(indent);
    } else {
      node = this.readInline(parentIndent);
      this.endLine();
    }
    this.depth--;
    return this.finish(node, props);
  }
  isKeyHere() {
    const from = this.pos;
    const end = this.text.indexOf(`
`, from) < 0 ? this.text.length : this.text.indexOf(`
`, from);
    if (this.peek() === '"' || this.peek() === "'") {
      const quote = this.peek();
      let i = from + 1;
      for (;i < end; i++) {
        if (quote === '"' && this.text[i] === "\\")
          i++;
        else if (this.text[i] === quote) {
          if (quote === "'" && this.text[i + 1] === "'")
            i++;
          else
            break;
        }
      }
      return /^["'][ \t]*:(?:\s|$)/.test(this.text.slice(i, end + 1));
    }
    if (/[[\]{},#&*!|>%@`]/.test(this.peek()))
      return false;
    for (let i = from;i < end; i++) {
      if (this.text[i] === ":" && this.isSpace(i + 1))
        return true;
      if (this.atComment(i))
        return false;
    }
    return false;
  }
  readKey(flow) {
    const at = this.pos;
    if (this.peek() === '"' || this.peek() === "'")
      return { key: this.readQuoted(-1).value, at };
    if (/[&*!]/.test(this.peek()))
      this.fail("An anchor, alias or tag as a key is not supported.");
    if (/[[{]/.test(this.peek()))
      this.fail("A list or map as a key is not supported.");
    while (!this.atBreak()) {
      if (this.peek() === ":" && (this.isSpace(this.pos + 1) || flow && /[,[\]{}]/.test(this.text[this.pos + 1] ?? "")))
        break;
      if (flow && /[,[\]{}]/.test(this.peek()))
        break;
      if (this.atComment())
        break;
      this.pos++;
    }
    const key = this.text.slice(at, this.pos).trimEnd();
    if (!key)
      this.fail("A key is missing before the ':'.", at);
    return { key, at };
  }
  addEntry(map, key, at, node) {
    if (key === "<<") {
      const sources = node.kind === "seq" ? node.items : [node];
      for (const source of sources) {
        if (source.kind !== "map")
          this.fail("'<<' needs a map, or a list of maps.", at);
        for (const entry of source.entries)
          if (!map.entries.some((e) => e.key === entry.key))
            map.entries.push({ ...entry, merged: true });
      }
      return;
    }
    const existing = map.entries.findIndex((e) => e.key === key);
    if (existing >= 0) {
      const before = map.entries[existing];
      if (!before.merged) {
        this.fail(`The key '${key}' is already set in line ${this.position(before.at).line}. Tools disagree on which one counts.`, at);
      }
      map.entries.splice(existing, 1);
    }
    map.entries.push({ key, at, node });
  }
  readBlockMap(indent) {
    const map = { kind: "map", at: this.pos, entries: [] };
    for (;; ) {
      if (!this.isKeyHere())
        this.fail(`Expected 'key: value', found '${this.rest()}'.`);
      const { key, at } = this.readKey(false);
      this.skipSpaces();
      this.pos++;
      this.addEntry(map, key, at, this.readValueOf(indent));
      this.skipBlank();
      if (this.atEnd() || this.column() < indent)
        return map;
      if (this.column() > indent)
        this.fail(`'${this.rest()}' is indented more than the keys before it.`);
    }
  }
  atEnd() {
    return this.pos >= this.text.length || this.atMarker("---") || this.atMarker("...");
  }
  readValueOf(indent) {
    const colon = this.pos;
    this.skipSpaces();
    const start = this.pos;
    const props = this.readProperties();
    if (!this.atBreak() && !this.atComment()) {
      if (this.peek() === "-" && this.isSpace(this.pos + 1))
        this.fail("A list must start on the line below its key.");
      if (this.isKeyHere())
        this.fail("A second ': ' on one line. Put the value in quotes.");
      const node = this.readInline(indent);
      this.endLine();
      return this.finish(node, props);
    }
    this.skipBlank();
    const column = this.column();
    const isList = this.peek() === "-" && this.isSpace(this.pos + 1);
    if (this.atEnd() || column < indent || column === indent && !isList) {
      return this.finish({ kind: "scalar", at: Math.min(start, colon), value: null, plain: "" }, props);
    }
    return this.finish(this.readBlock(indent, isList ? indent : indent + 1), props);
  }
  readBlockSeq(indent) {
    const seq = { kind: "seq", at: this.pos, items: [] };
    for (;; ) {
      const dash = this.pos;
      this.pos++;
      this.skipSpaces();
      if (this.atBreak() || this.atComment()) {
        this.skipBlank();
        if (this.atEnd() || this.column() <= indent)
          seq.items.push({ kind: "scalar", at: dash, value: null, plain: "" });
        else
          seq.items.push(this.readBlock(indent));
      } else {
        if (this.text.slice(dash, this.pos).includes("\t") && (this.isKeyHere() || this.peek() === "-")) {
          this.fail("A tab is used for indentation. Use spaces.");
        }
        seq.items.push(this.readBlock(indent));
      }
      this.skipBlank();
      if (this.atEnd() || this.column() < indent)
        return seq;
      if (this.column() > indent)
        this.fail(`'${this.rest()}' is indented more than the list before it.`);
      if (!(this.peek() === "-" && this.isSpace(this.pos + 1)))
        return seq;
    }
  }
  readInline(parentIndent) {
    const c = this.peek();
    if (c === "[" || c === "{")
      return this.readFlow(parentIndent);
    if (c === '"' || c === "'")
      return this.readQuoted(parentIndent);
    if (c === "|" || c === ">")
      return this.readBlockScalar(parentIndent);
    if (c === "*")
      return this.readAlias();
    return this.readPlainScalar(parentIndent, false);
  }
  readPlainScalar(parentIndent, flow) {
    const at = this.pos;
    if (/[,[\]{}#&*!|>'"%@`]/.test(this.peek()) || /[-?:]/.test(this.peek()) && (this.isSpace(at + 1) || flow && /[,[\]{}]/.test(this.text[at + 1] ?? ""))) {
      this.fail(`A value cannot start with '${this.peek()}'. Put it in quotes.`);
    }
    const lines = [];
    for (;; ) {
      const from = this.pos;
      while (!this.atBreak() && !this.atComment()) {
        const next2 = this.text[this.pos + 1] ?? "";
        if (this.peek() === ":" && (this.isSpace(this.pos + 1) || flow && /[,[\]{}]/.test(next2)))
          break;
        if (flow && /[,[\]{}]/.test(this.peek()))
          break;
        this.pos++;
      }
      lines.push(this.text.slice(from, this.pos).trimEnd());
      if (!this.atBreak()) {
        if (!flow && this.peek() === ":") {
          if (lines.length > 1)
            this.fail("This line counts as part of the value above it, because it is indented more. Check the indentation.", from);
          this.fail("': ' inside a value. Put the value in quotes.");
        }
        break;
      }
      const end = this.pos;
      let blanks = 0;
      let next = this.pos;
      while (next < this.text.length) {
        next++;
        const lineStart = next;
        while (this.text[next] === " " || this.text[next] === "\t")
          next++;
        if (this.text[next] !== `
`) {
          if (next - lineStart <= parentIndent)
            next = this.text.length;
          break;
        }
        blanks++;
      }
      const stop = next >= this.text.length || this.text[next] === "#" || this.atMarker("---", next) || this.atMarker("...", next) || flow && /[,[\]{}]/.test(this.text[next]);
      if (stop) {
        this.pos = end;
        break;
      }
      for (let i = 0;i < blanks; i++)
        lines.push("");
      this.pos = next;
    }
    const plain = foldLines(lines);
    return { kind: "scalar", at, value: readPlain(plain), plain };
  }
  readQuoted(parentIndent) {
    const at = this.pos;
    const quote = this.peek();
    this.pos++;
    const lines = [];
    let line = "";
    let keep = 0;
    const close = () => {
      const trimmed = line.slice(keep).replace(/[ \t]+$/, "");
      return line.slice(0, keep) + trimmed;
    };
    for (;; ) {
      if (this.pos >= this.text.length)
        this.fail("The quote is never closed.", at);
      const c = this.peek();
      if (c === quote) {
        if (quote === "'" && this.text[this.pos + 1] === "'") {
          line += "'";
          this.pos += 2;
          continue;
        }
        this.pos++;
        lines.push(line);
        break;
      }
      if (c === `
`) {
        lines.push(close());
        line = "";
        keep = 0;
        this.nextQuotedLine(parentIndent, at);
        continue;
      }
      if (quote === '"' && c === "\\") {
        const next = this.text[this.pos + 1] ?? "";
        if (next === `
`) {
          this.pos++;
          this.nextQuotedLine(parentIndent, at);
          keep = line.length;
          continue;
        }
        const size = { x: 2, u: 4, U: 8 }[next];
        if (size) {
          const hex = this.text.slice(this.pos + 2, this.pos + 2 + size);
          const code = Number.parseInt(hex, 16);
          if (!new RegExp(`^[0-9a-fA-F]{${size}}$`).test(hex) || code > 1114111)
            this.fail(`Invalid escape '\\${next}${hex}'.`);
          line += String.fromCodePoint(code);
          this.pos += 2 + size;
        } else {
          if (!(next in ESCAPES))
            this.fail(`Invalid escape '\\${next}'. Use single quotes, or write '\\\\'.`);
          line += ESCAPES[next];
          this.pos += 2;
        }
        keep = line.length;
        continue;
      }
      line += c;
      this.pos++;
    }
    return { kind: "scalar", at, value: foldQuoted(lines) };
  }
  nextQuotedLine(parentIndent, start) {
    this.pos++;
    if (this.atMarker("---") || this.atMarker("..."))
      this.fail("The quote is never closed.", start);
    const from = this.pos;
    this.skipSpaces();
    if (!this.atBreak() && this.pos - from < parentIndent)
      this.fail("The quoted text is indented less than its key, or a quote is missing.");
  }
  readBlockScalar(parentIndent) {
    const at = this.pos;
    const header = /^([|>])(?:([1-9])([+-]?)|([+-])([1-9]?))?(?=[ \t\n]|$)/.exec(this.text.slice(at, at + 4)) ?? this.fail(`Invalid text block '${this.rest()}'.`);
    const folded = header[1] === ">";
    const chomp = header[3] || header[4] || "";
    const given = header[2] || header[5];
    this.pos += header[0].length;
    this.endLine();
    const base = Math.max(parentIndent, -1);
    let indent = given ? Math.max(base, 0) + Number(given) : -1;
    const lines = [];
    let blankIndent = 0;
    while (this.pos < this.text.length) {
      const lineStart = this.pos + 1;
      if (lineStart > this.text.length)
        break;
      let i = lineStart;
      while (this.text[i] === " ")
        i++;
      const end = this.text.indexOf(`
`, lineStart) < 0 ? this.text.length : this.text.indexOf(`
`, lineStart);
      const isBlank = i >= end;
      if (indent < 0 && !isBlank) {
        if (i - lineStart <= base)
          break;
        if (this.text[i] === "\t" && i - lineStart <= base)
          this.fail("A tab is used for indentation. Use spaces.", i);
        indent = i - lineStart;
        if (blankIndent > indent)
          this.fail("The first lines of the text block are indented more than its text.", i);
      }
      if (indent < 0 && isBlank)
        blankIndent = Math.max(blankIndent, i - lineStart);
      if (!isBlank && i - lineStart < indent)
        break;
      if (!isBlank && this.column(lineStart) === 0 && (this.atMarker("---", lineStart) || this.atMarker("...", lineStart)))
        break;
      if (lineStart >= this.text.length) {
        this.pos = this.text.length;
        break;
      }
      lines.push(isBlank && i - lineStart <= indent ? "" : indent < 0 ? "" : this.text.slice(lineStart + indent, end));
      this.pos = end;
    }
    let trailing = 0;
    while (lines.length > 0 && lines.at(-1) === "") {
      lines.pop();
      trailing++;
    }
    let value = folded ? foldBlock(lines) : lines.join(`
`);
    if (lines.length === 0)
      value = chomp === "+" ? `
`.repeat(trailing) : "";
    else if (chomp === "+")
      value += `
`.repeat(trailing + 1);
    else if (chomp === "")
      value += `
`;
    return { kind: "scalar", at, value };
  }
  readFlow(parentIndent) {
    if (++this.depth > MAX_DEPTH)
      this.fail(`More than ${MAX_DEPTH} levels of nesting.`);
    const at = this.pos;
    const isMap = this.text[at] === "{";
    const close = isMap ? "}" : "]";
    this.pos++;
    const map = { kind: "map", at, entries: [] };
    const seq = { kind: "seq", at, items: [] };
    const next = () => {
      this.skipBlank(true);
      if (this.pos >= this.text.length || this.atMarker("---") || this.atMarker("..."))
        this.fail(`'${isMap ? "{" : "["}' is never closed.`, at);
      const lineStart = this.lineStarts[this.position(this.pos).line - 1];
      if (lineStart > at && this.text.slice(lineStart, this.pos).trim() === "" && this.peek() !== close && this.column() <= parentIndent) {
        this.fail(`'${isMap ? "{" : "["}' in line ${this.position(at).line} is not closed.`);
      }
    };
    next();
    while (this.peek() !== close) {
      if (this.peek() === ",")
        this.fail("A value is missing before the ','.");
      if (isMap) {
        if (this.peek() === "?" && this.isSpace(this.pos + 1))
          this.fail("Keys written with '? ' are not supported.");
        const quoted = this.peek() === '"' || this.peek() === "'";
        const key = this.readKey(true);
        next();
        let node = { kind: "scalar", at: key.at, value: null, plain: "" };
        if (this.peek() === ":") {
          if (!quoted && !this.isSpace(this.pos + 1) && !/[,[\]{}]/.test(this.text[this.pos + 1] ?? ""))
            this.fail("A space is missing after the ':'.");
          this.pos++;
          next();
          if (this.peek() !== "," && this.peek() !== close)
            node = this.readFlowValue(parentIndent);
        }
        this.addEntry(map, key.key, key.at, node);
      } else {
        const item = this.readFlowValue(parentIndent);
        this.skipBlank(true);
        if (this.peek() === ":")
          this.fail("'key: value' inside [ ] is not supported. Write { key: value }.");
        seq.items.push(item);
      }
      next();
      if (this.peek() === ",") {
        this.pos++;
        next();
      } else if (this.peek() !== close)
        this.fail(`Expected ',' or '${close}', found '${this.rest()}'.`);
    }
    this.pos++;
    this.depth--;
    return isMap ? map : seq;
  }
  readFlowValue(parentIndent) {
    const props = this.readProperties();
    const c = this.peek();
    let node;
    if (c === "[" || c === "{")
      node = this.readFlow(parentIndent);
    else if (c === '"' || c === "'")
      node = this.readQuoted(parentIndent);
    else if (c === "*")
      node = this.readAlias();
    else if ((c === "," || c === "]" || c === "}") && (props.anchor || props.asString))
      node = { kind: "scalar", at: this.pos, value: null, plain: "" };
    else
      node = this.readPlainScalar(parentIndent, true);
    return this.finish(node, props);
  }
}
function foldQuoted(lines) {
  if (lines.length === 1)
    return lines[0];
  let out = lines[0];
  let breaks = 0;
  for (const [i, line] of lines.slice(1).entries()) {
    const isLast = i === lines.length - 2;
    if (line === "" && !isLast) {
      breaks++;
      continue;
    }
    out += breaks > 0 ? `
`.repeat(breaks) : " ";
    out += line;
    breaks = 0;
  }
  return out;
}
function foldBlock(lines) {
  let out = "";
  let breaks = 0;
  let previous;
  for (const line of lines) {
    if (line === "") {
      breaks++;
      continue;
    }
    const indented = (l) => /^[ \t]/.test(l);
    if (previous === undefined)
      out += `
`.repeat(breaks);
    else if (indented(line) || indented(previous))
      out += `
`.repeat(breaks + 1);
    else
      out += breaks > 0 ? `
`.repeat(breaks) : " ";
    out += line;
    previous = line;
    breaks = 0;
  }
  return out;
}
function parseYaml(source) {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, `
`);
  const reader = new Reader(text);
  const root = reader.read();
  const ambiguous = [];
  let nodes = 0;
  const toValue = (node, path) => {
    if (++nodes > MAX_NODES)
      throw new YamlError(`More than ${MAX_NODES} values, counting repeated aliases.`, reader.position(node.at));
    if (node.kind === "seq")
      return node.items.map((item, i) => toValue(item, [...path, i]));
    if (node.kind === "map") {
      const out = {};
      for (const { key, node: child } of node.entries) {
        Object.defineProperty(out, key, { value: toValue(child, [...path, key]), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    const readAs = node.plain === undefined ? undefined : yaml11Reading(node.plain);
    if (readAs)
      ambiguous.push({ path, text: node.plain, readAs });
    return node.value;
  };
  const find = (path) => {
    let node = root;
    let at = root.at;
    for (const segment of path) {
      if (node.kind === "map") {
        const entry = node.entries.find((e) => e.key === String(segment));
        if (!entry)
          return { at, node, complete: false };
        at = entry.at;
        node = entry.node;
      } else if (node.kind === "seq" && node.items[Number(segment)]) {
        node = node.items[Number(segment)];
        at = node.at;
      } else
        return { at, node, complete: false };
    }
    return { at, node, complete: true };
  };
  return {
    value: toValue(root, []),
    ambiguous,
    locate: (path) => reader.position(find(path).at),
    plainText: (path) => {
      const { node, complete } = find(path);
      return complete && node.kind === "scalar" ? node.plain : undefined;
    }
  };
}

// src/data-product/check.ts
var isContract = ({ doc }) => doc.kind === "DataContract" && typeof doc.id === "string";
var isProduct = (d) => d.product !== undefined;
var versionOf = ({ doc }) => doc.version === undefined || doc.version === null ? undefined : String(doc.version);
function contractsOf(source, port, documents) {
  const location = source.product.contract?.location;
  const file = location && !/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(location) ? path.resolve(path.dirname(source.file), location) : undefined;
  const found = documents.filter((d) => isContract(d) && (file ? d.file === file : d.doc.id === port.contractId));
  return found.some((d) => !d.foreign) ? found.filter((d) => !d.foreign) : found;
}
var SKIPPED_FOLDERS = new Set(["node_modules", "venv", "site-packages", "__pycache__", "dbt_packages", "target"]);
var NAMED_FILE = /\.(?:odcs|odps)\.(?:ya?ml|json)$/i;
var MAX_BYTES = 1e7;
function formatPath(segments) {
  return segments.map((s, i) => typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`).join("");
}
function findingAt(source, level, rule, at, message) {
  let node = source.yaml.value;
  const names = at.map((segment) => {
    node = node?.[segment];
    if (typeof segment === "string")
      return segment;
    const { name, property, server, username, id } = node ?? {};
    return { entry: [name, property, server, username, id].find((v) => typeof v === "string") ?? segment };
  });
  const place = names.map((s, i) => typeof s === "object" ? `[${s.entry}]` : i === 0 ? s : `.${s}`).join("");
  return { level, rule, file: source.shown, ...source.yaml.locate(at), path: formatPath(at), place, message };
}
function looksRelevant(file, content) {
  if (NAMED_FILE.test(file))
    return true;
  const kind = /^["']?kind["']?\s*:\s*["']?(?:DataContract|DataProduct)\b/m.test(content);
  if (kind)
    return !/^["']?apiVersion["']?\s*:\s*["']?[\w.-]+\//m.test(content);
  if (/^["']?dataContractSpecification["']?\s*:/m.test(content))
    return true;
  return /^["']?product["']?\s*:/m.test(content) && content.includes("opendataproducts");
}
var isSkill = (folder) => fs.existsSync(path.join(folder, "SKILL.md"));
function findFiles(target, excluded) {
  if (fs.statSync(target).isFile())
    return [target];
  return fs.readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1).flatMap((entry) => {
    const full = path.join(target, entry.name);
    if (excluded(full))
      return [];
    if (entry.isDirectory())
      return entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name) || isSkill(full) ? [] : findFiles(full, excluded);
    return entry.isFile() && (/\.ya?ml$/i.test(entry.name) || NAMED_FILE.test(entry.name)) ? [full] : [];
  });
}

class Checker {
  cwd;
  findings = [];
  files = [];
  documents = [];
  constructor(cwd) {
    this.cwd = cwd;
  }
  contracts(id) {
    return this.documents.filter((d) => isContract(d) && d.doc.id === id);
  }
  relative(file) {
    return (path.relative(this.cwd, file) || path.basename(file)).split(path.sep).join("/");
  }
  add(level, rule, source, at, message) {
    this.findings.push(findingAt(source, level, rule, at, message));
  }
  addAtLine(level, rule, file, position, message) {
    this.findings.push({ level, rule, file: this.relative(file), ...position, path: "", place: "", message });
  }
  load(file, named) {
    if (fs.statSync(file).size > MAX_BYTES) {
      if (named || NAMED_FILE.test(file))
        this.addAtLine("error", "unreadable", file, { line: 1, column: 1 }, "The file is larger than 10 MB.");
      return;
    }
    const content = fs.readFileSync(file, "utf8");
    if (!named && !looksRelevant(file, content))
      return;
    try {
      const yaml = parseYaml(content);
      for (const [i, line] of content.split(`
`).entries()) {
        const secrets = SECRET_PATTERNS.filter(({ regex }) => regex.test(line));
        for (const { label } of secrets) {
          this.addAtLine("error", "secret", file, { line: i + 1, column: 1 }, `This line holds a secret (${label}). Remove it, change the secret, and use \${VARIABLE} here.`);
        }
        const open = /\b(?:TODO|FIXME)\b[:\s]*(.*)/.exec(line);
        const what = secrets.length === 0 ? open?.[1].trim().replace(/["']$/, "").slice(0, 120) : "";
        if (open)
          this.addAtLine("warning", "todo", file, { line: i + 1, column: open.index + 1 }, what ? `Still open: ${what}` : "Still open.");
      }
      const doc = yaml.value ?? {};
      return { file, shown: this.relative(file), yaml, doc, product: readDataProduct(doc), foreign: false };
    } catch (err) {
      if (!(err instanceof YamlError))
        throw err;
      this.addAtLine("error", "yaml", file, err.position, err.message);
      return;
    }
  }
  addForeign(file) {
    const known = this.documents.find((d) => d.file === file);
    if (known)
      return known;
    const loaded = this.quietly(() => this.load(file, false));
    if (loaded)
      this.documents.push({ ...loaded, foreign: true });
    return loaded;
  }
  quietly(read) {
    const before = this.findings.length;
    try {
      return read();
    } finally {
      this.findings.length = before;
    }
  }
  checkFile(file, named) {
    const loaded = this.load(file, named);
    if (!loaded)
      return;
    const { yaml, doc } = loaded;
    const recognised = recognise(doc);
    if (!recognised) {
      this.add("error", "unknown-standard", loaded, [], "This is not an ODCS contract or an ODPS product. A contract has 'kind: DataContract', a product 'kind: DataProduct'.");
      return;
    }
    const { product } = loaded;
    const id = product ? product.id : typeof doc.id === "string" ? doc.id : undefined;
    this.files.push({ file: this.relative(file), standard: recognised.standard, label: recognised.label, id });
    if (recognised.problem)
      this.add("error", "version", loaded, "apiVersion" in doc ? ["apiVersion"] : ("version" in doc) ? ["version"] : [], recognised.problem);
    for (const issue of recognised.validator?.validate(doc) ?? []) {
      const plain = yaml.plainText(issue.path);
      const needsQuotes = plain && issue.expected?.split("|").includes("string");
      const noStatus = issue.path.length === 0 && issue.message === "'status' is missing" && recognised.standard !== "odps-odpi";
      const hint = noStatus ? ". It is proposed, draft, active, deprecated or retired" : recognised.standard === "odcs" ? odcsHint(formatPath(issue.path)) : "";
      const message = needsQuotes ? `must be text, but ${plain} without quotes is not. Write "${plain}"` : issue.message + hint;
      this.add(issue.level, issue.level === "error" ? "schema" : "format", loaded, issue.path, message);
    }
    for (const { path: at, text, readAs } of yaml.ambiguous) {
      this.add("warning", "yaml-ambiguous", loaded, at, `Some tools read ${text} without quotes as ${readAs}. Put it in quotes.`);
    }
    this.documents.push(loaded);
    if (!product) {
      this.checkNames(loaded);
      this.checkQualityRules(loaded);
    }
  }
  checkQualityRules(source) {
    const check = (holder, level) => {
      for (const { raw, index } of entriesOf(holder.raw.quality)) {
        const problem = whyRuleCannotRun(raw, level);
        if (problem)
          this.add("warning", "rule-cannot-run", source, [...holder.path, "quality", index], `No tool can run this rule: ${problem}`);
      }
    };
    for (const table of readTables(source.doc)) {
      check(table, "table");
      for (const column of table.columns)
        check(column, "column");
    }
  }
  checkNames(source) {
    const tables = readTables(source.doc);
    for (const [what, things] of [["Table '", tables], ...tables.map((t) => [`Column '${t.name}.`, t.columns])]) {
      const seen = new Set;
      for (const { name, path: at } of things) {
        if (seen.has(name))
          this.add("error", "duplicate-name", source, at, `${what}${name}' is there twice, so it is not clear which one counts.`);
        seen.add(name);
      }
    }
  }
  checkLinks() {
    const products = this.documents.filter(isProduct).filter((d) => !d.foreign);
    const linked = new Set(products.flatMap(({ product }) => [...product.outputPorts, ...product.inputs].map((link) => link.contractId)));
    const contracts = this.documents.filter((d) => isContract(d) && !d.foreign);
    for (const [i, copy] of contracts.entries()) {
      const id = copy.doc.id;
      const same = contracts.slice(0, i).find((c) => c.doc.id === id && versionOf(c) === versionOf(copy));
      if (!same)
        continue;
      const consequence = linked.has(id) ? "A product links to it, and it is not clear which one counts." : "A link to it would have two meanings.";
      this.add(linked.has(id) ? "error" : "warning", "duplicate-contract", copy, ["id"], `Contract '${id}' version ${versionOf(copy) ?? "(none)"} is also in ${same.shown}. ${consequence}`);
    }
    for (const source of products) {
      if (source.product.standard === "odps-bitol")
        this.checkBitolLinks(source);
      else
        this.checkOdpiLinks(source);
    }
  }
  checkBitolLinks(source) {
    const { outputPorts, inputs } = source.product;
    if (outputPorts.length === 0)
      this.add("warning", "no-output-port", source, [], "The product has no output port, so nobody can use it.");
    for (const [i, port] of outputPorts.entries()) {
      if (outputPorts.slice(0, i).some((p) => p.name === port.name && p.version === port.version)) {
        this.add("error", "duplicate-port", source, port.path, `Output port '${port.name}' version ${port.version ?? "(none)"} is there twice. Name and version together identify a port.`);
      }
      if (!port.contractId)
        this.add("warning", "port-without-contract", source, port.path, `Output port '${port.name}' has no contractId, so consumers cannot see what it promises.`);
      else if (this.contracts(port.contractId).length === 0) {
        this.add("error", "missing-contract", source, [...port.path, "contractId"], `No contract has the id '${port.contractId}'. If it is kept somewhere else, add that folder with --contracts.`);
      }
    }
    for (const input of inputs) {
      const found = input.contractId ? this.contracts(input.contractId) : [];
      if (input.contractId && found.length === 0) {
        this.add("warning", "missing-input-contract", source, input.path, `The input contract '${input.contractId}' was not found. If it is kept somewhere else, add that folder with --contracts.`);
      } else if (input.contractId && input.version && !found.some((c) => versionOf(c) === input.version)) {
        this.add("warning", "missing-input-contract", source, input.path, `Version ${input.version} of the input contract '${input.contractId}' was not found, only ${found.map(versionOf).join(", ")}.`);
      }
    }
  }
  checkOdpiLinks(source) {
    for (const { ref, at } of internalRefs(source.doc)) {
      if (!pointerExists(source.doc, ref))
        this.add("error", "broken-ref", source, at, `'${ref}' does not exist in this file.`);
    }
    const contract = source.product.contract;
    if (!contract?.location || contract.location.startsWith("#"))
      return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(contract.location)) {
      if (!contract.contractId || this.contracts(contract.contractId).length === 0) {
        this.add("warning", "missing-contract", source, contract.path, "The contract is behind a URL. This check does not use the network, so the link was not checked.");
      }
      return;
    }
    const file = path.resolve(path.dirname(source.file), contract.location);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      this.add("error", "missing-contract", source, contract.path, `The contract file '${contract.location}' does not exist.`);
      return;
    }
    const linked = this.addForeign(file);
    if (linked && contract.contractId && linked.doc.id !== contract.contractId) {
      this.add("error", "contract-id", source, ["product", "contract", "id"], `The product names contract '${contract.contractId}', but ${contract.location} has the id '${String(linked.doc.id)}'.`);
    }
  }
}
function whyRuleCannotRun(rule, level) {
  const args = asObject(rule.arguments);
  if (rule.type === "sql") {
    const wantsColumn = /\{(?:property|column|field)\}/.exec(String(rule.query ?? ""))?.[0];
    return level === "table" && wantsColumn ? `${wantsColumn} is the column that a rule belongs to, and this one is on a table. Move it to its column, or name the column in the query.` : undefined;
  }
  if (rule.type !== undefined && rule.type !== "library")
    return;
  const metric = String(rule.metric ?? "");
  if (level === "column" && metric === "rowCount")
    return "rowCount counts the rows of a table. Move it to the table.";
  if (level === "table" && ["nullValues", "missingValues", "invalidValues"].includes(metric)) {
    const column = typeof args.property === "string" ? `the column '${args.property}'` : "its column";
    return `${metric} counts values of one column. Move it to ${column} (properties[].quality).`;
  }
  if (level === "table" && metric === "duplicateValues" && !Array.isArray(args.properties)) {
    return "duplicateValues on a table needs the columns in arguments.properties. For one column, move it there.";
  }
  if (metric === "invalidValues" && args.validValues === undefined && args.pattern === undefined)
    return "invalidValues needs validValues or a pattern in its arguments.";
  return;
}
function odcsHint(at) {
  if (at === "quality")
    return ". Move each rule to the column it is about (schema[].properties[].quality), such as the one in arguments.property, or to its table (schema[].quality)";
  if (/\.quality\[\d+\]\.must\w+$/.test(at))
    return ". The rule compares nothing: it needs a 'metric', or 'type: sql' with a 'query'";
  if (/^servers\[\d+\]\.type$/.test(at))
    return ". For any other platform, use 'custom'";
  return "";
}
function internalRefs(node, at = []) {
  if (typeof node !== "object" || node === null)
    return [];
  const entries = Array.isArray(node) ? [...node.entries()] : Object.entries(node);
  return entries.flatMap(([key, value]) => key === "$ref" && typeof value === "string" ? value.startsWith("#/") ? [{ ref: value, at: [...at, key] }] : [] : internalRefs(value, [...at, key]));
}
function pointerExists(doc, pointer) {
  let node = doc;
  for (const part of pointer.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof node !== "object" || node === null || !Object.prototype.hasOwnProperty.call(node, key))
      return false;
    node = node[key];
  }
  return true;
}
function checkDataProducts(options) {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const full = (p) => path.resolve(cwd, p);
  for (const p of [...options.paths, ...options.contracts ?? []]) {
    if (!fs.existsSync(full(p)))
      throw new Error(`'${p}' does not exist.`);
  }
  const excludes = (options.exclude ?? []).map(full);
  const excluded = (file) => excludes.some((e) => file === e || file.startsWith(e + path.sep));
  const checker = new Checker(cwd);
  const targets = new Map;
  for (const target of options.paths.map(full)) {
    for (const file of findFiles(target, excluded))
      targets.set(file, targets.get(file) || file === target);
  }
  for (const [file, named] of targets)
    checker.checkFile(file, named);
  for (const folder of (options.contracts ?? []).map(full)) {
    for (const file of findFiles(folder, excluded))
      if (!targets.has(file))
        checker.addForeign(file);
  }
  checker.checkLinks();
  const findings = checker.findings.sort((a, b) => a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1);
  return { ok: !findings.some((f) => f.level === "error"), files: checker.files, findings, documents: checker.documents };
}

// src/odcs-quality.ts
var NON_BLOCKING = new Set(["info", "warning", "warn", "low", "minor", "trivial"]);
var SINGLE_LIMIT = {
  mustBe: ["==", (o, l) => o === l],
  mustNotBe: ["!=", (o, l) => o !== l],
  mustBeGreaterThan: [">", (o, l) => o > l],
  mustBeGreaterOrEqualTo: [">=", (o, l) => o >= l],
  mustBeLessThan: ["<", (o, l) => o < l],
  mustBeLessOrEqualTo: ["<=", (o, l) => o <= l]
};
var OLD_OPERATOR_NAMES = {
  mustBeNot: "mustNotBe",
  mustBeGreaterThanOrEqualTo: "mustBeGreaterOrEqualTo",
  mustBeLessThanOrEqualTo: "mustBeLessOrEqualTo"
};
function readBounds(raw) {
  const bounds = [];
  for (const [key, value] of Object.entries(raw)) {
    const name = OLD_OPERATOR_NAMES[key] ?? key;
    const single = SINGLE_LIMIT[name];
    if (single && (typeof value === "number" || typeof value === "boolean")) {
      const [symbol, compare] = single;
      bounds.push({ expected: `${symbol} ${value}`, holds: (o) => compare(o, Number(value)), limits: [Number(value)] });
    }
    if ((name === "mustBeBetween" || name === "mustNotBeBetween") && Array.isArray(value)) {
      const [low, high] = value;
      if (typeof low !== "number" || typeof high !== "number")
        continue;
      const inside = name === "mustBeBetween";
      bounds.push({
        expected: `${inside ? "" : "not "}between [${low}, ${high}]`,
        holds: (o) => (o >= low && o <= high) === inside,
        limits: [low, high]
      });
    }
  }
  return bounds;
}
var text = (v) => typeof v === "string" && v.trim() ? v.trim() : undefined;
function readRule(raw, scope) {
  const metric = text(raw.metric) ?? text(raw.rule);
  const type = text(raw.type) ?? "library";
  const query = text(raw.query);
  const severity = (text(raw.severity) ?? "error").toLowerCase();
  const place = [scope.table, scope.column].filter(Boolean).join(".");
  return {
    id: text(raw.id) ?? text(raw.name),
    type,
    metric,
    query,
    engine: text(raw.engine),
    arguments: raw.arguments && typeof raw.arguments === "object" ? raw.arguments : {},
    percent: /^(percent|%)$/i.test(text(raw.unit) ?? ""),
    severity: NON_BLOCKING.has(severity) ? severity === "info" ? "info" : "warning" : "error",
    bounds: readBounds(raw),
    label: text(raw.name) ?? text(raw.description) ?? (metric ? `${metric}(${place || String(raw.id ?? "contract")})` : query?.slice(0, 80) ?? String(raw.id ?? type)),
    scope
  };
}

// src/data-product/compare.ts
var show2 = (value) => {
  const text2 = typeof value === "string" ? `'${value}'` : JSON.stringify(value) ?? "nothing";
  return text2.length > 80 ? `${text2.slice(0, 77)}...` : text2;
};
var capital = (text2) => text2.charAt(0).toUpperCase() + text2.slice(1);
var same = (a, b) => sameValue(a ?? null, b ?? null);
var omit = (object, keys) => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
var changedKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => !same(a[key], b[key]));
function pair(before, after, keys) {
  const both = [];
  let gone = before;
  let added = after;
  for (const key of keys) {
    const rest = [...added];
    gone = gone.filter((old) => {
      const wanted = key(old);
      const at = wanted === undefined ? -1 : rest.findIndex((item) => key(item) === wanted);
      if (at < 0)
        return true;
      both.push([old, rest.splice(at, 1)[0]]);
      return false;
    });
    added = rest;
  }
  return { both, gone, added };
}
function limitOf(options, inclusive, exclusive, tighter) {
  const limits = [];
  for (const [key, isExclusive] of [[inclusive, false], [exclusive, true]]) {
    const value = options[key];
    if (value === undefined || value === null)
      continue;
    if (typeof value !== "number" && !(typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)))
      return "unknown";
    limits.push({ value, exclusive: isExclusive });
  }
  return limits.length === 2 && tighter(limits[1], limits[0]) ? limits[1] : limits[0];
}
var RANGES = [
  { low: ["minimum", "exclusiveMinimum"], high: ["maximum", "exclusiveMaximum"] },
  { low: ["minLength", ""], high: ["maxLength", ""] },
  { low: ["minItems", ""], high: ["maxItems", ""] },
  { low: ["minProperties", ""], high: ["maxProperties", ""] }
];
function compareOptions(before, after, what, path2) {
  const changes = [];
  const handled = [];
  for (const range of RANGES) {
    for (const [side, sign] of [["low", 1], ["high", -1]]) {
      const [inclusive, exclusive] = range[side];
      handled.push(inclusive, exclusive);
      const tighter = (a, b) => a.value === b.value ? a.exclusive && !b.exclusive : sign > 0 ? a.value > b.value : a.value < b.value;
      const [old, now] = [limitOf(before, inclusive, exclusive, tighter), limitOf(after, inclusive, exclusive, tighter)];
      if (sameValue(old ?? null, now ?? null) && old !== "unknown")
        continue;
      if ([inclusive, exclusive].every((key) => same(before[key], after[key])))
        continue;
      const unclear = old === "unknown" || now === "unknown" || old && now && typeof old.value !== typeof now.value;
      const loosened = !unclear && old !== undefined && (now === undefined || tighter(old, now));
      const text2 = (limit) => limit === undefined ? "nothing" : limit === "unknown" ? "another form" : `${limit.exclusive ? "exclusive " : ""}${limit.value}`;
      changes.push({
        kind: unclear ? "unclear" : loosened ? "breaking" : "compatible",
        message: `${what}: ${inclusive} changed from ${text2(old)} to ${text2(now)}.`,
        path: path2
      });
    }
  }
  if (!same(before.uniqueItems === true, after.uniqueItems === true)) {
    changes.push({ kind: before.uniqueItems === true ? "breaking" : "compatible", message: `${what}: items ${before.uniqueItems === true ? "can now be there twice" : "are now unique"}.`, path: path2 });
  }
  for (const key of changedKeys(omit(before, [...handled, "uniqueItems"]), omit(after, [...handled, "uniqueItems"]))) {
    changes.push({ kind: "unclear", message: `${what}: ${key} changed from ${show2(before[key])} to ${show2(after[key])}.`, path: path2 });
  }
  return changes;
}
function compareAllowedValues(before, after, what, path2) {
  const [old, now] = [before, after].map((values) => values && new Set(values.map((v) => JSON.stringify(v))));
  if (!old && !now)
    return [];
  if (!old)
    return [{ kind: "compatible", message: `${what} now has a list of allowed values.`, path: path2 }];
  if (!now)
    return [{ kind: "breaking", message: `${what} no longer has a list of allowed values.`, path: path2 }];
  const added = [...now].filter((v) => !old.has(v));
  const removed = [...old].filter((v) => !now.has(v));
  return [
    ...added.length > 0 ? [{ kind: "breaking", message: `${what} can now also be ${added.join(", ")}.`, path: path2 }] : [],
    ...removed.length > 0 ? [{ kind: "compatible", message: `${what} can no longer be ${removed.join(", ")}.`, path: path2 }] : []
  ];
}
function compareSourceObjects(before, after, what, path2) {
  const read = (value) => [...new Set(Array.isArray(value) ? value.map(String) : [])].sort();
  const [old, now] = [read(before), read(after)];
  if (sameValue(old, now))
    return [];
  if (old.length === 0)
    return [{ kind: "detail", message: `${what} now says what it is calculated from: ${now.join(", ")}.`, path: path2 }];
  if (now.length === 0)
    return [{ kind: "unclear", message: `${what} no longer says what it is calculated from. Before: ${old.join(", ")}.`, path: path2 }];
  return [{ kind: "unclear", message: `${what} is calculated from other objects: ${now.join(", ")}, before ${old.join(", ")}. Its values can mean something else.`, path: path2 }];
}
var typeText = (value) => asText(value)?.toUpperCase().replace(/\s+/g, "");
var enumValues = (raw) => Array.isArray(raw.enum) ? entriesOf(raw.enum).map((e) => e.raw.value) : undefined;
function compareColumn(old, now, before, after, table) {
  const changes = [];
  const what = `column '${table}.${now.name}'`;
  const [a, b] = [old.raw, now.raw];
  const add = (kind, message, field) => changes.push({ kind, message, path: field && field in b ? [...now.path, field] : now.path });
  const flag = (field, lost, gained) => {
    if (a[field] === true !== (b[field] === true))
      add(a[field] === true ? "breaking" : "compatible", `${what} ${a[field] === true ? lost : gained}.`, field);
  };
  if (localName(old) !== localName(now))
    add("unclear", `column '${table}.${old.name}' is now called '${now.name}' in the contract. In the data, its name is the same.`, "name");
  else if (old.physicalName !== now.physicalName)
    add("breaking", `${what} has another name in the data: '${now.physicalName}' instead of '${old.physicalName}'.`, "physicalName");
  for (const field of ["logicalType", "physicalType"]) {
    if (typeText(a[field]) === typeText(b[field]))
      continue;
    if (a[field] === undefined)
      add("compatible", `${what} now has the ${field} ${show2(b[field])}.`, field);
    else
      add("breaking", `${what}: ${field} changed from ${show2(a[field])} to ${show2(b[field])}.`, field);
  }
  flag("required", "can now be empty", "is never empty from now on");
  flag("unique", "no longer has unique values", "has unique values from now on");
  if (a.primaryKey === true !== (b.primaryKey === true)) {
    const [had, has2] = [before, after].map((columns) => columns.some((c) => c.raw.primaryKey === true));
    if (a.primaryKey === true)
      add("breaking", `${what} is no longer part of the primary key.`);
    else if (had && has2)
      add("breaking", `${what} is now part of the primary key, so the key without it is no longer unique.`, "primaryKey");
    else
      add("compatible", `${what} is now the primary key.`, "primaryKey");
  }
  changes.push(...compareAllowedValues(enumValues(a), enumValues(b), what, "enum" in b ? [...now.path, "enum"] : now.path));
  changes.push(...compareOptions(asObject(a.logicalTypeOptions), asObject(b.logicalTypeOptions), what, "logicalTypeOptions" in b ? [...now.path, "logicalTypeOptions"] : now.path));
  for (const [field, meaning] of [
    ["transformLogic", "is calculated in another way, so its values can mean something else"],
    ["semanticType", "has another role"]
  ]) {
    if (!same(a[field], b[field]))
      add("unclear", `${what} ${meaning}.`, field);
  }
  changes.push(...compareSourceObjects(a.transformSourceObjects, b.transformSourceObjects, what, "transformSourceObjects" in b ? [...now.path, "transformSourceObjects"] : now.path));
  if (a.classification === undefined && b.classification !== undefined)
    add("compatible", `${what} is now classified as ${show2(b.classification)}.`, "classification");
  else if (!same(a.classification, b.classification))
    add("unclear", `${what}: classification changed from ${show2(a.classification)} to ${show2(b.classification)}. That can change who may read it.`, "classification");
  if (a.deprecated !== true && b.deprecated === true)
    add("compatible", `${what} is now deprecated.`, "deprecated");
  if (!same(a.description, b.description))
    add("detail", `${what} has another description: ${show2(b.description)}, before ${show2(a.description)}.`, "description");
  changes.push(...compareRules(a, b, what, now.path), ...compareRelationships(a, b, what, now.path));
  const handled = [
    "name",
    "physicalName",
    "logicalType",
    "physicalType",
    "required",
    "unique",
    "primaryKey",
    "enum",
    "logicalTypeOptions",
    "transformSourceObjects",
    "transformLogic",
    "semanticType",
    "classification",
    "deprecated",
    "description",
    "quality",
    "relationships",
    "properties",
    "items",
    "map"
  ];
  const other = changedKeys(omit(a, handled), omit(b, handled));
  if (other.length > 0)
    add("detail", `${what}: other details changed (${other.join(", ")}).`);
  return changes;
}
var localName = (c) => c.parent ? c.name.slice(c.parent.name.length) : c.name;
function compareColumns(before, after, table, path2, parents = []) {
  const [old, now] = [before.filter((c) => c.parent === parents[0]), after.filter((c) => c.parent === parents[1])];
  const { both, gone, added } = pair(old, now, [localName, (c) => c.physicalName]);
  return [
    ...gone.map((c) => ({ kind: "breaking", message: `column '${table}.${c.name}' is gone.`, path: path2 })),
    ...added.map((c) => ({ kind: "compatible", message: `column '${table}.${c.name}' is new.`, path: c.path })),
    ...both.flatMap(([a, b]) => [...compareColumn(a, b, before, after, table), ...compareColumns(before, after, table, b.path, [a, b])])
  ];
}
var isGuarantee = ({ rule, raw }) => rule.severity === "error" && (rule.type === "custom" ? raw.implementation !== undefined : rule.bounds.length > 0 && (rule.type === "sql" ? rule.query : rule.metric) !== undefined);
function probes(rules) {
  const limits = [...new Set(rules.flatMap((r) => r.bounds.flatMap((b) => b.limits)))].sort((a, b) => a - b);
  const counts = rules.every((r) => r.type === "library" && !r.percent);
  if (counts)
    return limits.flatMap((l) => [Math.floor(l) - 1, Math.floor(l), Math.ceil(l), Math.ceil(l) + 1]).filter((n) => n >= 0);
  const between = limits.slice(1).map((l, i) => (l + limits[i]) / 2);
  const all = [...limits, ...between, limits[0] - 1, limits.at(-1) + 1];
  return rules.every((r) => r.type === "library") ? all.filter((n) => n >= 0 && n <= 100) : all;
}
function compareRules(before, after, what, path2) {
  const read = (raw) => entriesOf(raw.quality).map((e) => ({ rule: readRule(e.raw, { columns: new Map }), ...e }));
  const content = ({ rule, raw }) => JSON.stringify([rule.type, rule.metric, rule.query?.replace(/\s+/g, " "), rule.arguments, rule.percent, rule.engine, raw.implementation]);
  const { both, gone, added } = pair(read(before), read(after), [(r) => r.rule.id, content, ({ rule }) => `${rule.type} ${rule.metric}`]);
  const label = ({ rule }) => `the quality rule '${rule.id ?? rule.metric ?? rule.label}'`;
  const placeOf = (r) => [...path2, "quality", r.index];
  return [
    ...gone.map((r) => ({ kind: isGuarantee(r) ? "breaking" : "detail", message: `${what} no longer has ${label(r)}.`, path: path2 })),
    ...added.map((r) => ({ kind: isGuarantee(r) ? "compatible" : "detail", message: `${what} now has ${label(r)}.`, path: placeOf(r) })),
    ...both.flatMap(([old, now]) => {
      const at = placeOf(now);
      const [was, is] = [isGuarantee(old), isGuarantee(now)];
      if (was && !is)
        return [{ kind: "breaking", message: `${what}: ${label(now)} no longer has to hold.`, path: at }];
      if (!was && is)
        return [{ kind: "compatible", message: `${what}: ${label(now)} has to hold from now on.`, path: at }];
      if (!was)
        return same(old.raw, now.raw) ? [] : [{ kind: "detail", message: `${what}: ${label(now)} changed.`, path: at }];
      const [allowedBefore, allowedNow] = [old, now].map(({ rule }) => Array.isArray(rule.arguments.validValues) ? rule.arguments.validValues : undefined);
      if (allowedBefore && allowedNow && content({ ...old, rule: { ...old.rule, arguments: {} } }) === content({ ...now, rule: { ...now.rule, arguments: {} } })) {
        const values = compareAllowedValues(allowedBefore, allowedNow, what, at);
        if (values.length > 0)
          return values;
      }
      if (content(old) !== content(now))
        return [{ kind: "unclear", message: `${what}: ${label(now)} measures something else.`, path: at }];
      const allows = (r, n) => r.rule.bounds.every((b) => b.holds(n));
      const numbers = probes([old.rule, now.rule]);
      const loosened = numbers.some((n) => allows(now, n) && !allows(old, n));
      const tightened = numbers.some((n) => allows(old, n) && !allows(now, n));
      if (!loosened && !tightened)
        return [];
      const limits = ({ rule }) => rule.bounds.map((b) => b.expected).join(" and ");
      return [{ kind: loosened ? "breaking" : "compatible", message: `${what}: the limit of ${label(now)} changed from ${limits(old)} to ${limits(now)}.`, path: at }];
    })
  ];
}
function compareRelationships(before, after, what, path2) {
  const read = (raw) => entriesOf(raw.relationships).map((r) => JSON.stringify([r.raw.type ?? "foreignKey", r.raw.from ?? null, r.raw.to ?? null]));
  const { gone, added } = pair(read(before), read(after), [(r) => r]);
  const text2 = (r) => show2([JSON.parse(r)[2]].flat().join(", "));
  return [
    ...gone.map((r) => ({ kind: "breaking", message: `${what} no longer refers to ${text2(r)}.`, path: path2 })),
    ...added.map((r) => ({ kind: "compatible", message: `${what} now refers to ${text2(r)}.`, path: [...path2, "relationships"] }))
  ];
}
var MORE_IS_BETTER = {
  availability: true,
  throughput: true,
  retention: true,
  endofsupport: true,
  endoflife: true,
  latency: false,
  freshness: false,
  frequency: false,
  errorrate: false,
  timetodetect: false,
  timetonotify: false,
  timetorepair: false
};
var MINUTES = [
  [/^(?:ms|millis|milliseconds?)$/i, 1 / 60000],
  [/^(?:s|secs?|seconds?)$/i, 1 / 60],
  [/^(?:min|mins|minutes?)$/i, 1],
  [/^(?:h|hrs?|hours?)$/i, 60],
  [/^(?:d|days?)$/i, 1440],
  [/^(?:w|wks?|weeks?)$/i, 10080],
  [/^(?:mo|months?)$/i, 43830],
  [/^(?:y|yrs?|years?)$/i, 525960]
];
function comparable(old, now) {
  const [a, b] = [old, now].map(({ value, unit }) => {
    const time = MINUTES.find(([name]) => name.test(asText(unit) ?? ""))?.[1];
    const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(value) : NaN;
    const number = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : date;
    return { number: number * (time ?? 1), unit: time ? "time" : (asText(unit) ?? "").toLowerCase() };
  });
  return Number.isNaN(a.number) || Number.isNaN(b.number) || a.unit !== b.unit ? undefined : [a.number, b.number];
}
function compareServiceLevels(before, after) {
  const read = (doc) => entriesOf(doc.slaProperties);
  const name = ({ raw, index }) => asText(raw.property) ?? `#${index + 1}`;
  const { both, gone, added } = pair(read(before), read(after), [(e) => JSON.stringify([name(e), e.raw.element, e.raw.driver]), name]);
  const text2 = (raw) => [raw.value, raw.unit].filter((v) => v !== undefined).map((v) => asText(v) ?? show2(v)).join(" ");
  return [
    ...gone.map((e) => ({ kind: "breaking", message: `the service level '${name(e)}' (${text2(e.raw)}) is gone.`, path: ["slaProperties"] })),
    ...added.map((e) => ({ kind: "compatible", message: `the service level '${name(e)}' is new.`, path: ["slaProperties", e.index] })),
    ...both.flatMap(([old, now]) => {
      const facts = ["value", "valueExt", "unit", "element", "driver", "schedule", "scheduler"];
      if (facts.every((key) => same(old.raw[key], now.raw[key])))
        return [];
      const numbers = facts.slice(3).every((key) => same(old.raw[key], now.raw[key])) && same(old.raw.valueExt, now.raw.valueExt) ? comparable(old.raw, now.raw) : undefined;
      if (numbers && numbers[0] === numbers[1])
        return [];
      const better = MORE_IS_BETTER[name(now).toLowerCase().replace(/[^a-z]/g, "")];
      const kind = !numbers || better === undefined ? "unclear" : numbers[1] > numbers[0] === better ? "compatible" : "breaking";
      return [{ kind, message: `the service level '${name(now)}' changed from ${text2(old.raw)} to ${text2(now.raw)}.`, path: ["slaProperties", now.index] }];
    })
  ];
}
function compareServers(before, after) {
  const read = (doc) => entriesOf(doc.servers);
  const name = ({ raw, index }) => asText(raw.server) ?? `#${index + 1}`;
  const { both, gone, added } = pair(read(before), read(after), [name]);
  const kind = (raw) => raw.environment === undefined || /^(?:prd|prod|live)/i.test(String(raw.environment)) ? "breaking" : "detail";
  const words = ["id", "description", "roles", "customProperties"];
  return [
    ...gone.map((s) => ({ kind: kind(s.raw), message: `the server '${name(s)}' is gone.`, path: ["servers"] })),
    ...added.map((s) => ({ kind: "compatible", message: `the server '${name(s)}' is new.`, path: ["servers", s.index] })),
    ...both.flatMap(([old, now]) => {
      const keys = changedKeys(omit(old.raw, words), omit(now.raw, words));
      const text2 = keys.map((key) => `${key} from ${show2(old.raw[key])} to ${show2(now.raw[key])}`).join(", ");
      return keys.length > 0 ? [{ kind: kind(old.raw), message: `the data on server '${name(now)}' moved: ${text2}.`, path: ["servers", now.index] }] : [];
    })
  ];
}
function compareStatus(old, now) {
  if (old === now || now === undefined)
    return [];
  const kind = now === "retired" ? "breaking" : now === "active" || now === "production" ? "compatible" : "unclear";
  return [{ kind, message: `the status changed from ${old ?? "nothing"} to ${now}.${now === "deprecated" ? " Tell the consumers until when it works." : ""}`, path: ["status"] }];
}
function compareContracts(before, after) {
  const changes = compareStatus(asText(before.status), asText(after.status));
  const { both, gone, added } = pair(readTables(before), readTables(after), [(t) => t.name, (t) => t.physicalName]);
  changes.push(...gone.map((t) => ({ kind: "breaking", message: `table '${t.name}' is gone.`, path: ["schema"] })), ...added.map((t) => ({ kind: "compatible", message: `table '${t.name}' is new.`, path: t.path })));
  for (const [old, now] of both) {
    const what = `table '${now.name}'`;
    const add = (kind, message, field) => changes.push({ kind, message, path: field in now.raw ? [...now.path, field] : now.path });
    if (old.name !== now.name)
      add("unclear", `table '${old.name}' is now called '${now.name}' in the contract. In the data, its name is the same.`, "name");
    else if (old.physicalName !== now.physicalName)
      add("breaking", `${what} has another name in the data: '${now.physicalName}' instead of '${old.physicalName}'.`, "physicalName");
    if (!same(old.raw.dataGranularityDescription, now.raw.dataGranularityDescription)) {
      add("unclear", `${what}: what one row stands for changed from ${show2(old.raw.dataGranularityDescription)} to ${show2(now.raw.dataGranularityDescription)}.`, "dataGranularityDescription");
    }
    changes.push(...compareColumns(old.columns, now.columns, now.name, "properties" in now.raw ? [...now.path, "properties"] : now.path), ...compareRules(old.raw, now.raw, what, now.path), ...compareRelationships(old.raw, now.raw, what, now.path));
    const handled2 = ["name", "physicalName", "dataGranularityDescription", "properties", "quality", "relationships"];
    const other2 = changedKeys(omit(old.raw, handled2), omit(now.raw, handled2));
    if (other2.length > 0)
      changes.push({ kind: "detail", message: `${what}: other details changed (${other2.join(", ")}).`, path: now.path });
  }
  changes.push(...compareServiceLevels(before, after), ...compareServers(before, after));
  const limitations = (doc) => asObject(doc.description).limitations;
  if (!same(limitations(before), limitations(after))) {
    changes.push({ kind: "unclear", message: `the limitations changed from ${show2(limitations(before))} to ${show2(limitations(after))}.`, path: ["description"] });
  }
  for (const [key, meaning] of [["price", "the price"], ["roles", "the roles that give access"]]) {
    if (!same(before[key], after[key]))
      changes.push({ kind: "unclear", message: `${meaning} changed.`, path: [key] });
  }
  const handled = ["id", "version", "status", "schema", "slaProperties", "servers", "price", "roles", "description"];
  const other = changedKeys(omit(before, handled), omit(after, handled));
  if (!same(omit(asObject(before.description), ["limitations"]), omit(asObject(after.description), ["limitations"])))
    other.push("description");
  if (other.length > 0)
    changes.push({ kind: "detail", message: `other details changed (${other.join(", ")}).`, path: [] });
  return changes;
}
function raiseOf(before, after) {
  if (before === after)
    return "none";
  const [old, now] = [before, after].map((v) => /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(v ?? "")?.slice(1).map((n) => Number(n ?? 0)));
  if (!old || !now)
    return "major";
  const at = [0, 1, 2].find((i) => old[i] !== now[i]);
  if (at === undefined)
    return "minor";
  if (now[at] < old[at])
    return "lower";
  return at === 0 || at === 1 && old[0] === 0 ? "major" : "minor";
}
var nextMajor = (version) => {
  const [major, minor] = (/^v?(\d+)(?:\.(\d+))?/.exec(version ?? "") ?? []).slice(1).map(Number);
  return major === undefined ? "a new major version" : major === 0 ? `0.${(minor ?? 0) + 1}.0` : `${major + 1}.0.0`;
};
var promisesNothing = (status) => ["proposed", "draft", "retired", "announcement", "development", "testing"].includes(status ?? "");
function compareDocuments(before, after) {
  const findings = [];
  const affected = new Set;
  const own = after.filter((d) => !d.foreign);
  const add = (level, rule, source, path2, message) => findings.push(findingAt(source, level, rule, path2, capital(message)));
  const report = (what, source, changes, versions, status) => {
    const open = promisesNothing(status);
    const raises = versions.map(([old2, now2]) => raiseOf(old2, now2));
    const announced = raises.includes("major");
    for (const { kind, message, path: path2 } of changes) {
      const rule = kind === "detail" ? "compatible" : kind;
      const level = open || rule === "compatible" ? "note" : kind === "breaking" && !announced ? "error" : "warning";
      add(level, rule, source, path2, message);
    }
    if (open)
      return;
    const [old, now] = versions[0];
    const at = source.product?.standard === "odps-odpi" ? [] : ["version"];
    const breaking = changes.filter((c) => c.kind === "breaking").length;
    if (breaking > 0 && !announced) {
      add("error", "version-number", source, at, `${what} has ${breaking} breaking change(s), but its version ${old === now ? `is still ${old ?? "missing"}` : `went from ${old ?? "nothing"} to ${now ?? "nothing"}`}. Take them back, keep the old version next to the new one until its consumers have moved, or tell them and raise it to ${nextMajor(old)}.`);
    } else if (raises[0] === "lower")
      add("warning", "version-number", source, at, `${what}: the version went down, from ${old} to ${now}.`);
    else if (raises.every((r) => r === "none") && changes.some((c) => c.kind !== "detail")) {
      add("warning", "version-number", source, at, `${what} changed, and its version is still ${now ?? "missing"}.`);
    }
  };
  const reportContract = (old, now, ports = []) => {
    const changes = compareContracts(old.doc, now.doc);
    if (changes.some((c) => c.kind === "breaking" || c.kind === "unclear"))
      for (const { doc } of [old, now])
        affected.add(doc.id);
    report(`contract '${now.doc.id}'`, now, changes, [[versionOf(old), versionOf(now)], ...ports], asText(old.doc.status));
  };
  const id = (d) => d.doc.id;
  const contracts = pair(before.filter((d) => isContract(d) && !d.foreign), newestFirst(own.filter(isContract)), [(d) => `${id(d)} ${versionOf(d)}`, id]);
  for (const [old, now] of contracts.both)
    reportContract(old, now);
  const replaced = new Set;
  const productId = (d) => d.product?.id ?? d.shown;
  const products = pair(before.filter(isProduct).filter((d) => !d.foreign), own.filter(isProduct), [productId]);
  const gone = (what, source, status) => {
    const level = promisesNothing(status) ? "note" : status === "deprecated" || status === "sunset" ? "warning" : "error";
    add(level, "breaking", source, [], `${what} is gone.`);
  };
  for (const source of products.gone)
    gone(`product '${productId(source)}'`, source, source.product.status);
  for (const source of products.added)
    add("note", "compatible", source, [], `product '${productId(source)}' is new.`);
  for (const [old, now] of products.both) {
    const sameStandard = old.product.standard === now.product.standard;
    const changes = (sameStandard ? compareStatus(old.product.status, now.product.status) : []).map((c) => ({ ...c, path: now.product.standard === "odps-odpi" ? [] : c.path }));
    if (!sameStandard)
      changes.push({ kind: "detail", message: `it now follows ${now.product.standard === "odps-bitol" ? "Bitol's ODPS" : "ODPI's ODPS"}. Its status and the types of its ports were not compared.`, path: [] });
    if (old.product.visibility !== now.product.visibility) {
      changes.push({ kind: "unclear", message: `the visibility changed from ${old.product.visibility ?? "nothing"} to ${now.product.visibility ?? "nothing"}.`, path: [] });
    }
    const ports = pair(old.product.outputPorts, newestFirst(now.product.outputPorts), [(p) => `${p.name} ${p.version}`, (p) => p.name]);
    changes.push(...ports.gone.map((p) => ({ kind: "breaking", message: `output port '${p.name}'${p.version ? ` version ${p.version}` : ""} is gone.`, path: "outputPorts" in now.doc ? ["outputPorts"] : [] })), ...ports.added.map((p) => ({ kind: "compatible", message: `output port '${p.name}'${p.version ? ` version ${p.version}` : ""} is new.`, path: p.path })));
    for (const [a, b] of ports.both) {
      const what = `output port '${b.name}'`;
      const portRaise = raiseOf(a.version, b.version);
      const kind = portRaise === "major" && a.version ? "unclear" : "breaking";
      if (portRaise === "lower")
        changes.push({ kind: "unclear", message: `${what}: the version went down, from ${a.version} to ${b.version}.`, path: b.path });
      if (sameStandard && a.type !== undefined && a.type !== b.type)
        changes.push({ kind, message: `${what}: type changed from ${a.type} to ${b.type ?? "nothing"}.`, path: b.path });
      if (sameStandard && a.format !== undefined && a.format !== b.format)
        changes.push({ kind, message: `${what}: format changed from ${a.format} to ${b.format ?? "nothing"}.`, path: b.path });
      if (a.contractId === b.contractId)
        continue;
      if (!b.contractId) {
        changes.push({ kind: "breaking", message: `${what} no longer has a contract.`, path: b.path });
        continue;
      }
      if (!a.contractId) {
        changes.push({ kind: "compatible", message: `${what} now has a contract.`, path: b.path });
        continue;
      }
      const [was, is] = [contractsOf(old, a, before)[0], contractsOf(now, b, after)[0]];
      changes.push({ kind: was && is ? "compatible" : "unclear", message: `${what} now has the contract '${b.contractId}' instead of '${a.contractId}'.${was && is ? "" : " One of them was not found, so they were not compared."}`, path: b.path });
      if (was && is && !contracts.both.some(([x, y]) => x === was && y === is)) {
        if (!replaced.has(was))
          reportContract(was, is, [[a.version, b.version]]);
        replaced.add(was);
      }
    }
    const other = changedKeys(omit(old.doc, ["version"]), omit(now.doc, ["version"]));
    if (changes.length === 0 && other.length > 0)
      changes.push({ kind: "detail", message: `other details changed (${other.join(", ")}).`, path: [] });
    report(`product '${productId(now)}'`, now, changes, [[old.product.version, now.product.version]], old.product.status);
  }
  for (const source of contracts.gone) {
    if (replaced.has(source))
      continue;
    affected.add(id(source));
    const kept = own.some((d) => isContract(d) && id(d) === id(source));
    gone(`contract '${id(source)}'${kept ? ` version ${versionOf(source)}` : ""}`, source, asText(source.doc.status));
  }
  const taken = new Set([...replaced].map(id));
  for (const source of contracts.added)
    if (!taken.has(id(source)))
      add("note", "compatible", source, [], `contract '${id(source)}' version ${versionOf(source)} is new.`);
  const consumers = after.filter(isProduct).flatMap(({ product, shown }) => [...new Set(product.inputs.map((i) => i.contractId))].flatMap((contract) => contract && affected.has(contract) ? [{ contract, product: product.id ?? shown, file: shown }] : []));
  const rank = { error: 0, warning: 1, note: 2 };
  findings.sort((a, b) => a.file === b.file ? rank[a.level] - rank[b.level] || a.line - b.line : a.file < b.file ? -1 : 1);
  return { findings, consumers };
}
function newestFirst(items) {
  const version = (item) => ("doc" in item) ? versionOf(item) : item.version;
  return [...items].sort((a, b) => {
    const raise = raiseOf(version(a), version(b));
    return raise === "none" ? 0 : raise === "lower" ? -1 : 1;
  });
}

// src/data-product/git.ts
import { execFileSync } from "node:child_process";
import fs3 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";

// src/output-file.ts
import crypto from "node:crypto";
import fs2 from "node:fs";
import os from "node:os";
import path2 from "node:path";
function openOutputFile() {
  const file = path2.join(os.tmpdir(), `sdd-output-${crypto.randomUUID()}`);
  let fd;
  try {
    fd = fs2.openSync(file, "wx+", 384);
  } catch {
    return null;
  }
  fs2.rmSync(file, { force: true });
  return fd;
}
function readOutputFile(fd) {
  const output = Buffer.alloc(fs2.fstatSync(fd).size);
  let at = 0;
  for (let n = -1;n !== 0 && at < output.length; at += n)
    n = fs2.readSync(fd, output, at, output.length - at, at);
  return output.subarray(0, at);
}

// src/data-product/git.ts
class GitError extends Error {
}
function git(cwd, args, input) {
  const output = openOutputFile();
  try {
    const piped = execFileSync("git", args, { cwd, input, maxBuffer: 1 << 30, stdio: ["pipe", output ?? "pipe", "pipe"] });
    return output === null ? piped : readOutputFile(output);
  } finally {
    if (output !== null)
      fs3.closeSync(output);
  }
}
var line = (cwd, args) => git(cwd, args).toString("utf8").trim();
function readOldVersion(ref, target) {
  const cwd = fs3.statSync(target).isDirectory() ? target : path3.dirname(target);
  let root;
  try {
    root = fs3.realpathSync(line(cwd, ["rev-parse", "--show-toplevel"]));
  } catch (err) {
    if (err.code === "ENOENT")
      throw new GitError("--since needs Git, and it was not found.");
    throw new GitError("--since needs a Git repository.");
  }
  let commit;
  try {
    commit = line(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  } catch {
    throw new GitError(`Git does not know '${ref}' here. Fetch it first, or name another branch or commit.`);
  }
  let label = `${commit.slice(0, 7)} (${ref})`;
  try {
    commit = line(cwd, ["merge-base", commit, "HEAD"]);
    label = `${commit.slice(0, 7)}, where this branch left ${ref}`;
  } catch {}
  const inside = path3.relative(root, target).split(path3.sep).join("/");
  const incomplete = (what) => new GitError(`Git did not return ${what} completely. Run it again.`);
  const listing = git(root, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...inside ? [`:(literal)${inside}`] : []]).toString("utf8");
  if (listing !== "" && !listing.endsWith("\x00"))
    throw incomplete("the list of old files");
  const files = listing.split("\x00").flatMap((entry) => {
    const [, blob, name] = /^100\d{3} blob (\w+)\t(.+)$/s.exec(entry) ?? [];
    return blob && name && /\.(?:ya?ml|json)$/i.test(name) ? [{ blob, name }] : [];
  });
  const folder = fs3.realpathSync(fs3.mkdtempSync(path3.join(os2.tmpdir(), "data-product-")));
  const remove = () => fs3.rmSync(folder, { recursive: true, force: true });
  try {
    const answer = files.length > 0 ? git(root, ["cat-file", "--batch"], files.map((f) => `${f.blob}
`).join("")) : Buffer.alloc(0);
    let at = 0;
    for (const { blob, name } of files) {
      const start = answer.indexOf(10, at) + 1;
      const [found, , bytes] = answer.toString("utf8", at, start).trim().split(" ");
      const size = Number(bytes);
      if (found !== blob || answer[start + size] !== 10)
        throw incomplete(`the old version of ${name}`);
      at = start + size + 1;
      const full = path3.resolve(folder, name);
      if (!full.startsWith(folder + path3.sep))
        continue;
      fs3.mkdirSync(path3.dirname(full), { recursive: true });
      fs3.writeFileSync(full, answer.subarray(start, start + size));
    }
  } catch (err) {
    remove();
    throw err;
  }
  return { path: path3.join(folder, inside), label, remove };
}

// src/data-product/policy.ts
import fs4 from "node:fs";
import path4 from "node:path";
// schemas/data-product-policy.schema.json
var data_product_policy_schema_default = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Data product policy",
  description: "Rules of a company or team for its data products (ODPS) and data contracts (ODCS), on top of what the standards ask for.",
  type: "object",
  additionalProperties: false,
  required: ["apiVersion", "kind", "rules"],
  properties: {
    apiVersion: { enum: ["v1"] },
    kind: { enum: ["DataProductPolicy"] },
    name: { type: "string", minLength: 1, description: "Shown in the output, such as the company or team." },
    rules: { type: "array", minItems: 1, items: { $ref: "#/$defs/Rule" } },
    exceptions: { type: "array", items: { $ref: "#/$defs/Exception" } }
  },
  $defs: {
    Rule: {
      type: "object",
      additionalProperties: false,
      required: ["id", "for"],
      anyOf: [{ required: ["field"] }, { required: ["must"] }],
      properties: {
        id: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", description: "Reported as policy/<id>." },
        for: {
          enum: ["product", "port", "contract", "table", "column", "service-level", "server"],
          description: "What the rule looks at. It is applied to each of them."
        },
        when: {
          type: "object",
          minProperties: 1,
          description: "Fields and the value each must have for the rule to apply: a value, a list of values, or a JSON Schema."
        },
        field: {
          type: "string",
          minLength: 1,
          description: "The field to look at, such as classification, team.name or product.visibility. Without 'must', it has to be filled in."
        },
        must: {
          type: "object",
          minProperties: 1,
          description: "A JSON Schema for the value of the field, or for the whole thing when there is no 'field'."
        },
        optional: { type: "boolean", description: "A missing field is fine. Its value is still checked." },
        level: { enum: ["error", "warning"], default: "error" },
        why: { type: "string", minLength: 1, description: "Added to the message, for the person who has to fix it." }
      }
    },
    Exception: {
      type: "object",
      additionalProperties: false,
      required: ["rule", "in", "reason", "until"],
      properties: {
        rule: { type: "string", description: "The id of a rule in this file." },
        in: { type: "string", minLength: 1, description: "The id of the product or contract." },
        name: { type: "string", description: "One thing in it, such as the column orders.customer_id. Without it, the exception is for all of them." },
        reason: { type: "string", minLength: 1 },
        until: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", format: "date", description: "The last day of the exception." }
      }
    }
  }
};

// src/data-product/policy.ts
class PolicyError extends Error {
}
var REACH = {
  product: ["contract"],
  port: ["product", "contract"],
  contract: ["product", "port"],
  table: ["contract", "product", "port"],
  column: ["table", "contract", "product", "port"],
  "service-level": ["contract", "product", "port"],
  server: ["contract", "product", "port"]
};
var validatePolicy = new SchemaValidator(data_product_policy_schema_default, "a policy");
function readPolicy(content, file) {
  let yaml;
  try {
    yaml = parseYaml(content);
  } catch (err) {
    if (!(err instanceof YamlError))
      throw err;
    throw new PolicyError(`${file}:${err.position.line}: ${err.message}`);
  }
  const fail = (at, message) => {
    throw new PolicyError(`${file}:${yaml.locate(at).line}: ${at.length > 0 ? `${formatPath(at)}: ` : ""}${message}`);
  };
  const issue = validatePolicy.validate(yaml.value)[0];
  if (issue)
    fail(issue.path, issue.message);
  const compile = (schema, at) => {
    try {
      return new SchemaValidator(schema, "what the policy allows");
    } catch (err) {
      return fail(at, err.message);
    }
  };
  const doc = yaml.value;
  const ids = new Set;
  const rules = doc.rules.map((raw, i) => {
    const at = ["rules", i];
    const id = raw.id;
    if (ids.has(id))
      fail([...at, "id"], `there are two rules with the id '${id}'.`);
    ids.add(id);
    const kind = raw.for;
    const checkReach = (field, where) => {
      const first = field.split(".")[0];
      const allowed = REACH[kind];
      if (field.includes(".") && first in REACH && first !== kind && !allowed.includes(first)) {
        fail(where, `a rule for a ${kind} cannot look at the ${first}. It can look at: ${allowed.join(", ")}.`);
      }
      return field;
    };
    return {
      id,
      for: kind,
      when: Object.entries(asObject(raw.when)).map(([field, value]) => {
        const where = [...at, "when", field];
        const isSchema = typeof value === "object" && value !== null && !Array.isArray(value);
        return { field: checkReach(field, where), test: compile(isSchema ? value : { enum: [value].flat() }, where) };
      }),
      field: raw.field === undefined ? undefined : checkReach(raw.field, [...at, "field"]),
      must: raw.must === undefined ? undefined : compile(raw.must, [...at, "must"]),
      optional: raw.optional === true,
      level: raw.level ?? "error",
      why: raw.why
    };
  });
  const exceptions = doc.exceptions ?? [];
  for (const [i, { rule }] of exceptions.entries())
    if (!ids.has(rule))
      fail(["exceptions", i, "rule"], `there is no rule '${rule}' in this file.`);
  return { name: doc.name ?? file, rules, exceptions };
}
var POLICY_FILE = "data-product-policy.yaml";
function findRepository(folder) {
  for (let at = path4.resolve(folder);; at = path4.dirname(at)) {
    if (fs4.existsSync(path4.join(at, ".git")))
      return at;
    if (at === path4.dirname(at))
      return;
  }
}
function findPolicyFile(folder) {
  const root = findRepository(folder) ?? path4.resolve(folder);
  for (let at = path4.resolve(folder);; at = path4.dirname(at)) {
    const file = path4.join(at, POLICY_FILE);
    if (fs4.existsSync(file))
      return file;
    if (at === root)
      return;
  }
}
function loadPolicies(files, cwd) {
  const policies = [...new Set(files.map((file) => path4.resolve(cwd, file)))].map((file) => {
    const shown = path4.relative(cwd, file) || file;
    if (!fs4.statSync(file, { throwIfNoEntry: false })?.isFile())
      throw new PolicyError(`there is no file '${shown}'.`);
    return { file: shown, ...readPolicy(fs4.readFileSync(file, "utf8"), shown) };
  });
  const seen = new Map;
  for (const { file, rules } of policies) {
    for (const { id } of rules) {
      if (seen.has(id))
        throw new PolicyError(`the rule '${id}' is in ${seen.get(id)} and in ${file}. Give one of them another id.`);
      seen.set(id, file);
    }
  }
  return policies;
}
var nameOf = (entry) => entry.property ?? entry.name ?? entry.server ?? entry.role;
function step(node, word, path5) {
  if (Array.isArray(node)) {
    return entriesOf(node).filter(({ raw }) => [raw.property, raw.name, raw.server, raw.role].includes(word)).map(({ raw, index }) => ({ node: raw, path: [...path5, index] }));
  }
  const object = asObject(node);
  return Object.prototype.hasOwnProperty.call(object, word) ? [{ node: object[word], path: [...path5, word] }] : [];
}
function find(node, words, path5) {
  const entry = asObject(node);
  if ("property" in entry && "value" in entry && (words.length === 0 || !(words[0] in entry)))
    return find(entry.value, words, [...path5, "value"]);
  if (words.length === 0)
    return [{ value: node, path: path5 }];
  for (let n = words.length;n > 0; n--) {
    const next = step(node, words.slice(0, n).join("."), path5);
    if (next.length > 0)
      return next.flatMap((child) => find(child.node, words.slice(n), child.path));
  }
  return entry.customProperties === undefined ? [] : find(entry.customProperties, words, [...path5, "customProperties"]);
}
function lookUp(thing, field) {
  const words = field.split(".");
  const kind = words[0];
  if (words.length > 1 && kind !== thing.kind && REACH[thing.kind].includes(kind)) {
    return (thing.related[kind] ?? []).flatMap((other) => lookUp(other, words.slice(1).join("."))).map(({ value }) => ({ value }));
  }
  const derived = thing.derived[field] === undefined ? [] : [{ value: thing.derived[field], path: thing.path }];
  if (derived.length > 0 && thing.source.product?.standard === "odps-odpi")
    return derived;
  const found = find(thing.node, words, thing.path);
  return found.length > 0 ? found : derived;
}
var isEmpty = (value) => value === null || value === undefined || typeof value === "string" && /^\s*(?:$|(?:TODO|TBD|FIXME)\b)/.test(value) || typeof value === "object" && Object.keys(value).length === 0;
function readThings(documents) {
  const contracts = new Map;
  const things = [];
  const add = (thing) => {
    const full = { derived: {}, ...thing };
    things.push(full);
    return full;
  };
  for (const source of documents.filter(isContract)) {
    const name = asText(source.doc.id);
    const contract = add({ kind: "contract", name, source, node: source.doc, path: [], derived: { owner: ownerOf(source.doc) }, related: { product: [], port: [] } });
    contracts.set(source, contract);
    const inside = { ...contract.related, contract: [contract] };
    for (const table of readTables(source.doc)) {
      const parent = add({ kind: "table", name: table.name, source, node: table.raw, path: table.path, related: inside });
      for (const column of table.columns) {
        add({ kind: "column", name: `${table.name}.${column.name}`, source, node: column.raw, path: column.path, related: { ...inside, table: [parent] } });
      }
    }
    for (const [kind, key] of [["service-level", "slaProperties"], ["server", "servers"]]) {
      for (const { raw, index } of entriesOf(source.doc[key])) {
        add({ kind, name: asText(nameOf(raw)) ?? `#${index + 1}`, source, node: raw, path: [key, index], related: inside });
      }
    }
  }
  for (const source of documents.filter(isProduct)) {
    const { product, doc } = source;
    const thing = add({ kind: "product", name: product.id ?? source.shown, source, node: doc, path: [], derived: { ...product }, related: { contract: [] } });
    const link = (contract, port) => {
      for (const [kind, other] of [["product", thing], ["port", port]]) {
        if (other && !contract.related[kind].includes(other))
          contract.related[kind].push(other);
      }
      if (!thing.related.contract.includes(contract))
        thing.related.contract.push(contract);
    };
    for (const port of product.outputPorts) {
      const linked = contractsOf(source, port, documents).map((d) => contracts.get(d));
      const node = asObject(port.path.reduce((n, key) => n[key], doc));
      const portThing = add({ kind: "port", name: port.name, source, node, path: port.path, derived: { ...port }, related: { product: [thing], contract: linked } });
      for (const contract of linked)
        link(contract, portThing);
    }
    if (product.contract)
      for (const d of contractsOf(source, product.contract, documents))
        link(contracts.get(d));
  }
  return things;
}
function applyPolicies(policies, documents, today = new Date().toISOString().slice(0, 10)) {
  const result = { findings: [], excepted: 0, idle: [] };
  const things = readThings(documents).filter((t) => !t.source.foreign);
  for (const { rule, exceptions } of policies.flatMap((p) => p.rules.map((rule2) => ({ rule: rule2, exceptions: p.exceptions })))) {
    const applies = (thing) => thing.kind === rule.for && rule.when.every(({ field, test }) => lookUp(thing, field).some(({ value }) => !isEmpty(value) && test.validate(value).length === 0));
    const targets = things.filter(applies);
    if (targets.length === 0)
      result.idle.push(rule.id);
    for (const thing of targets) {
      const what = `${rule.for.charAt(0).toUpperCase()}${rule.for.slice(1)} '${thing.name}'`;
      const report = (path5, message) => {
        const id = thing.source.product?.id ?? thing.source.doc.id;
        const exception = exceptions.find((e) => e.rule === rule.id && e.in === id && (e.name === undefined || e.name === thing.name));
        if (exception && today <= exception.until) {
          result.excepted++;
          return;
        }
        const advice = [rule.why, exception && `The exception for it ended on ${exception.until}.`].filter(Boolean).join(" ");
        result.findings.push({ ...findingAt(thing.source, rule.level, `policy/${rule.id}`, path5, message), ...advice ? { advice } : {} });
      };
      const found = rule.field === undefined ? [{ value: thing.node, path: thing.path }] : lookUp(thing, rule.field);
      const filled = found.filter(({ value }) => !isEmpty(value));
      if (filled.length === 0) {
        if (!rule.optional)
          report(found[0]?.path ?? thing.path, `${what} has no ${rule.field}.`);
        continue;
      }
      for (const { value, path: path5 } of filled) {
        for (const issue of rule.must?.validate(value) ?? []) {
          const subject = [rule.field, formatPath(issue.path)].filter(Boolean).join(" ");
          report(path5 ? [...path5, ...issue.path] : thing.path, `${what}:${subject ? ` ${subject}` : ""} ${issue.message}.`);
        }
      }
    }
  }
  return result;
}

// src/data-product/sarif.ts
import path5 from "node:path";

// src/data-product/rules.ts
var RULES = {
  yaml: "The file cannot be read as YAML without guessing.",
  unreadable: "The file cannot be read.",
  secret: "The file holds a password, key or token.",
  "unknown-standard": "The file is neither an ODCS contract nor an ODPS product.",
  version: "The version of the standard is missing or not supported.",
  schema: "The file does not fit the official schema of its standard.",
  format: "A value is not a valid URI, date or email.",
  "yaml-ambiguous": "Tools read this value differently when it has no quotes.",
  todo: "Something is still marked as open.",
  "duplicate-name": "A table or column is there twice.",
  "rule-cannot-run": "A quality rule is written in a way that no tool can run it.",
  "duplicate-contract": "Two files are the same version of the same contract.",
  "duplicate-port": "An output port is there twice.",
  "no-output-port": "The product has no output port.",
  "port-without-contract": "An output port has no contract.",
  "missing-contract": "An output port links to a contract that was not found.",
  "missing-input-contract": "The product depends on a contract that was not found.",
  "contract-id": "The product and the contract file name different ids.",
  "broken-ref": "A reference inside the file leads nowhere.",
  breaking: "The new version no longer keeps a promise that consumers rely on.",
  unclear: "The change may affect consumers. A person has to judge it.",
  compatible: "The change does not affect consumers.",
  "version-number": "The version number does not fit the change."
};

// src/data-product/sarif.ts
function toSarif(findings, { name, cwd, root, policyRules }) {
  const shown = findings.filter((f) => f.level !== "note");
  const ids = [...new Set(shown.map((f) => f.rule))].sort();
  const uriOf = (file) => path5.relative(root, path5.resolve(cwd, file)).split(path5.sep).map(encodeURIComponent).join("/");
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "data-product",
            rules: ids.map((id) => {
              const text2 = RULES[id] ?? policyRules.get(id) ?? id;
              return { id, name: id, shortDescription: { text: text2 }, fullDescription: { text: text2 }, help: { text: text2 } };
            })
          }
        },
        automationDetails: { id: `data-product-${name}/` },
        columnKind: "utf16CodeUnits",
        results: shown.map((f) => ({
          ruleId: f.rule,
          ruleIndex: ids.indexOf(f.rule),
          level: f.level,
          message: { text: [f.place && `${f.place}:`, f.message, f.advice].filter(Boolean).join(" ") },
          locations: [{ physicalLocation: { artifactLocation: { uri: uriOf(f.file) }, region: { startLine: f.line, startColumn: f.column } } }]
        }))
      }
    ]
  };
}

// src/data-product/command.ts
var USAGE = `Checks data products (ODPS) and data contracts (ODCS), and compares two versions of them.

  data-product check [file or folder ...]   official schemas, links, and the policy of the company
                                            default: the current folder
  data-product compare --since <branch>     what this branch breaks for consumers, uncommitted changes too
  data-product compare <old> <new>          the same for two folders or two files

Both:
  --contracts <folder>    contracts and products of others, to resolve links and find consumers (repeat for more)
  --exclude <path>        leave a file or folder out (repeat for more)
  --strict                warnings fail too
  --json                  print the result as JSON
  --sarif <file>          also write the findings as SARIF, for code scanning

Only compare:
  --since <branch>        compare with the place where this branch left another one, such as origin/main

Only check:
  --policy <file>         a policy, in addition to ${POLICY_FILE} (repeat for more)
  --baseline <file>       ignore the findings recorded in this file, except secrets
  --update-baseline       write the current findings to the baseline file

${POLICY_FILE} in the current folder, or above it in the same repository, is always used.
Exit code: 0 no errors, 1 errors found, 2 nothing to check or a wrong command.
Standards: ODCS 3.0 to 3.2, Bitol ODPS 1.0 and 1.1, ODPI ODPS 4.0 and 4.1. No network, no environment variables.`;

class UsageError extends Error {
}
var FLAGS = { "--strict": "strict", "--json": "json", "--update-baseline": "updateBaseline" };
var VALUES = { "--sarif": "sarif", "--baseline": "baseline", "--since": "since" };
var LISTS = { "--contracts": "contracts", "--exclude": "exclude", "--policy": "policy" };
var ONLY_CHECK = ["--policy", "--baseline", "--update-baseline"];
var ONLY_COMPARE = ["--since"];
function readOptions(command, args) {
  const options = { paths: [], contracts: [], exclude: [], policy: [] };
  const rest = [...args];
  const value = (flag) => {
    const next = rest.shift();
    if (next === undefined || next.startsWith("--"))
      throw new UsageError(`${flag} needs a value.`);
    return next;
  };
  while (rest.length > 0) {
    const arg = rest.shift();
    if (command !== "check" && ONLY_CHECK.includes(arg))
      throw new UsageError(`${arg} is only for 'check'.`);
    if (command !== "compare" && ONLY_COMPARE.includes(arg))
      throw new UsageError(`${arg} is only for 'compare'.`);
    if (arg in FLAGS)
      options[FLAGS[arg]] = true;
    else if (arg in VALUES)
      options[VALUES[arg]] = value(arg);
    else if (arg in LISTS)
      options[LISTS[arg]].push(value(arg));
    else if (arg.startsWith("-"))
      throw new UsageError(`Unknown option '${arg}'.`);
    else
      options.paths.push(arg);
  }
  if (options.updateBaseline && !options.baseline)
    throw new UsageError("--update-baseline needs --baseline <file>.");
  return options;
}
var canBeKnown = (f) => f.rule !== "secret";
var known = ({ file, rule, place, message }) => ({ file, rule, place, message });
var keyOf = (k) => JSON.stringify(Object.values(known(k)));
function readBaseline(file) {
  try {
    const findings = JSON.parse(fs5.readFileSync(file, "utf8")).findings;
    if (Array.isArray(findings))
      return findings;
  } catch (err) {
    throw new UsageError(`The baseline '${file}' cannot be read: ${err.message}`);
  }
  throw new UsageError(`'${file}' is not a baseline file.`);
}
var printable = (text2) => text2.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
var count = (n, what) => `${n} ${what}(s)`;
var countLabels = (files) => {
  const counts = new Map;
  for (const { label } of files)
    counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, n]) => `${n} x ${label}`).join(", ") || "0 readable files";
};
function check(options, cwd) {
  const paths = options.paths.length > 0 ? options.paths : ["."];
  const repositoryPolicy = findPolicyFile(cwd);
  const policies = loadPolicies([...repositoryPolicy ? [repositoryPolicy] : [], ...options.policy], cwd);
  const result = checkDataProducts({ ...options, paths, cwd });
  const { findings: broken, excepted, idle } = applyPolicies(policies, result.documents);
  const all = [...result.findings, ...broken].sort((a, b) => a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1);
  const baseline = options.baseline && path6.resolve(cwd, options.baseline);
  if (baseline && options.updateBaseline) {
    const findings2 = all.filter(canBeKnown).map(known);
    fs5.writeFileSync(baseline, `${JSON.stringify({ findings: findings2 }, null, 2)}
`);
    return `Wrote ${count(findings2.length, "finding")} to ${options.baseline}. They are ignored from now on, until they are fixed or changed.`;
  }
  const old = baseline ? readBaseline(baseline) : [];
  const oldKeys = new Set(old.map(keyOf));
  const findings = all.filter((f) => !canBeKnown(f) || !oldKeys.has(keyOf(f)));
  const ignored = all.length - findings.length;
  const current = new Set(all.map(keyOf));
  const fixed = old.filter((k) => !current.has(keyOf(k))).length;
  const rules = policies.flatMap((p) => p.rules);
  const notes = [];
  if (policies.length > 0)
    notes.push(`Policy: ${policies.map((p) => `${p.name} (${count(p.rules.length, "rule")})`).join(", ")}.`);
  if (idle.length > 0 && result.documents.length > 0)
    notes.push(`These rules had nothing to look at: ${idle.join(", ")}.`);
  if (excepted > 0)
    notes.push(`${count(excepted, "finding")} fall under an exception in the policy.`);
  if (ignored > 0)
    notes.push(`${count(ignored, "known finding")} in ${options.baseline} were ignored.`);
  if (fixed > 0)
    notes.push(`${count(fixed, "finding")} in ${options.baseline} are fixed. Run with --update-baseline to remove them.`);
  return {
    findings,
    notes,
    scope: result.files.length > 0 || all.length > 0 ? countLabels(result.files) : undefined,
    details: { ignored, excepted, policies: policies.map((p) => p.name), files: result.files },
    policyRules: new Map(rules.map((r) => [`policy/${r.id}`, r.why ?? r.id]))
  };
}
var UNREADABLE = ["yaml", "unreadable", "unknown-standard"];
function compare(options, cwd) {
  const { since, paths } = options;
  if (paths.length !== 2 && !since)
    throw new UsageError("compare needs --since <branch>, or two folders or files: the old one and the new one.");
  if (paths.length > 1 && since)
    throw new UsageError("With --since, name one folder or file, or none for the current folder.");
  for (const p of paths)
    if (!fs5.existsSync(path6.resolve(cwd, p)))
      throw new UsageError(`'${p}' does not exist.`);
  const real = (p) => fs5.realpathSync(path6.resolve(cwd, p));
  if (since) {
    const after2 = real(paths[0] ?? ".");
    const old = readOldVersion(since, after2);
    try {
      return compareVersions(options, cwd, old.path, after2, old.label);
    } finally {
      old.remove();
    }
  }
  const [before, after] = paths.map(real);
  if (before === after)
    throw new UsageError("The old and the new version are the same path.");
  const isFolder = fs5.statSync(before).isDirectory();
  if (isFolder !== fs5.statSync(after).isDirectory())
    throw new UsageError("compare needs two folders or two files, not one of each.");
  if (isFolder && fs5.readdirSync(before).length === 0)
    throw new UsageError(`'${paths[0]}' is empty, so there is nothing to compare with.`);
  return compareVersions(options, cwd, before, after);
}
function compareVersions(options, cwd, before, after, label) {
  const excludes = options.exclude.map((p) => path6.resolve(cwd, p));
  const inOld = excludes.map((p) => path6.resolve(before, path6.relative(after, p)));
  const inside = (outer, inner) => inner.startsWith(outer + path6.sep) ? [inner] : [];
  const existed = fs5.existsSync(before);
  const oldRoot = existed && fs5.statSync(before).isDirectory() ? before : path6.dirname(before);
  const old = checkDataProducts({ paths: existed ? [before] : [], exclude: [...inOld, ...inside(before, after)], cwd: oldRoot });
  const now = checkDataProducts({ paths: [after], contracts: options.contracts, exclude: [...excludes, ...inside(after, before)], cwd });
  const { findings, consumers } = compareDocuments(old.documents, now.documents);
  const unreadable = (list2, which) => list2.filter((f) => UNREADABLE.includes(f.rule)).map((f) => ({ ...f, message: `${which} cannot be compared: ${f.message}` }));
  const byContract = new Map;
  for (const c of consumers)
    byContract.set(c.contract, [...byContract.get(c.contract) ?? [], c]);
  return {
    findings: [...unreadable(old.findings, "The old version"), ...unreadable(now.findings, "The new version"), ...findings],
    notes: [
      ...old.files.length === 0 ? ["The old version has no data product or data contract, so there was nothing to break."] : [],
      ...[...byContract].map(([contract, users]) => `Contract '${contract}' is used by ${users.map((u) => `${u.product} (${u.file})`).join(", ")}. They have to know about this change.`)
    ],
    scope: old.files.length > 0 || now.files.length > 0 ? `${countLabels(now.files)}, compared with ${countLabels(old.files)}${label ? ` at ${label}` : ""}` : undefined,
    details: { consumers }
  };
}
function runDataProductCli(args, print, cwd = process.cwd()) {
  const [command, ...rest] = args;
  if (!command || command === "help" || rest.includes("--help") || command === "--help") {
    print(USAGE);
    return command ? 0 : 2;
  }
  let options;
  let outcome;
  try {
    if (command !== "check" && command !== "compare")
      throw new UsageError(`Unknown command '${command}'.`);
    options = readOptions(command, rest);
    outcome = command === "check" ? check(options, cwd) : compare(options, cwd);
    if (typeof outcome === "string") {
      print(outcome);
      return 0;
    }
    if (options.sarif) {
      const report = toSarif(outcome.findings, { name: command, cwd, root: findRepository(cwd) ?? cwd, policyRules: outcome.policyRules ?? new Map });
      fs5.writeFileSync(path6.resolve(cwd, options.sarif), `${JSON.stringify(report, null, 2)}
`);
    }
  } catch (err) {
    const kind = err instanceof UsageError ? "Usage" : err instanceof PolicyError ? "Policy" : err instanceof GitError ? "Git" : "Error";
    print(`${kind}: ${printable(err.message)}${kind === "Usage" ? " See --help." : ""}`);
    return 2;
  }
  const { findings, notes, scope, details } = outcome;
  const errors = findings.filter((f) => f.level === "error").length;
  const warnings = findings.filter((f) => f.level === "warning").length;
  const failed = errors > 0 || options.strict === true && warnings > 0;
  const code = scope === undefined ? 2 : failed ? 1 : 0;
  if (options.json) {
    print(JSON.stringify({ ok: code === 0, errors, warnings, ...details, findings }, null, 2));
    return code;
  }
  for (const f of findings)
    print(printable(`${f.file}:${f.line}:${f.column} ${f.level} [${f.rule}]${f.path ? ` ${f.path}` : ""}: ${f.message}${f.advice ? ` ${f.advice}` : ""}`));
  if (scope === undefined) {
    print(`Error: no data product or data contract was found in ${printable(options.paths.join(", ") || ".")}. A contract has 'kind: DataContract', a product 'kind: DataProduct'.`);
    return code;
  }
  if (findings.length > 0)
    print("");
  print(`${failed ? "FAIL" : "PASS"}: ${count(errors, "error")}, ${count(warnings, "warning")} in ${printable(scope)}.`);
  for (const note of notes)
    print(printable(note));
  return code;
}

// src/data-product/cli.ts
process.exitCode = runDataProductCli(process.argv.slice(2), (line2) => console.log(line2));
