#!/usr/bin/env node
// GENERATED STANDALONE SKILL BUNDLE (IMP-022) — DO NOT HAND-EDIT.
// Rebuild & verify with: bun run qa:bundle && bun run qa:bundle:check
// source-sha256: 879754fd1f8987821bc2b944ba0c746b5f51ea57743110791b85132001025d5b
// body-sha256: 1e2e398520ce5ff4d75724ca3a2abb003fbc62606ba51181c08089f1e9167ea5
// bun-version: 1.3.14
// src/data-product/cli.ts
import fs2 from "node:fs";
import path2 from "node:path";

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

// src/data-product/product.ts
var obj = (v) => typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
var list = (v) => Array.isArray(v) ? v.map(obj) : [];
var text = (v) => v === undefined || v === null || typeof v === "object" ? undefined : String(v);
function customProperty(holder, name) {
  return text(list(obj(holder).customProperties).find((p) => p.property === name)?.value);
}
function readBitol(doc) {
  const outputs = list(doc.outputPorts);
  const members = list(obj(doc.team).members);
  const description = obj(doc.description);
  return {
    standard: "odps-bitol",
    specVersion: text(doc.apiVersion) ?? "",
    id: text(doc.id),
    name: text(doc.name),
    description: [description.purpose, description.usage].map(text).filter(Boolean).join(" ") || undefined,
    status: text(doc.status),
    visibility: customProperty(doc, "visibility"),
    owner: text(members.find((m) => /owner/i.test(text(m.role) ?? ""))?.username) ?? text(obj(doc.team).name),
    outputPorts: outputs.map((port, i) => ({
      name: text(port.name) ?? `#${i + 1}`,
      version: text(port.version),
      type: text(port.type),
      format: customProperty(port, "format"),
      contractId: text(port.contractId),
      path: ["outputPorts", i]
    })),
    inputs: [
      ...list(doc.inputPorts).map((port, i) => ({ contractId: text(port.contractId), path: ["inputPorts", i, "contractId"] })),
      ...outputs.flatMap((port, i) => list(port.inputContracts).map((input, j) => ({
        contractId: text(input.id),
        version: text(input.version),
        path: ["outputPorts", i, "inputContracts", j]
      })))
    ]
  };
}
function readOdpi(doc) {
  const product = obj(doc.product);
  const languages = obj(product.details);
  const language = "en" in languages ? "en" : Object.keys(languages)[0];
  const details = obj(language && languages[language]);
  const holder = obj(product.dataHolder);
  const contract = obj(product.contract);
  const location = text(contract.contractURL) ?? text(contract.$ref);
  return {
    standard: "odps-odpi",
    specVersion: text(doc.version) ?? "",
    id: text(details.productID),
    name: text(details.name),
    description: text(details.description),
    status: text(details.status),
    visibility: text(details.visibility),
    owner: text(holder.owner) ?? text(holder.organization) ?? text(obj(Object.values(holder)[0]).legalName),
    outputPorts: Object.entries(obj(product.dataAccess)).map(([name, port]) => ({
      name,
      type: text(obj(port).outputPortType),
      format: text(obj(port).format),
      contractId: text(contract.id),
      path: ["product", "dataAccess", name]
    })),
    inputs: [],
    ...product.contract ? { contract: { contractId: text(contract.id), location, path: ["product", "contract", ...contract.contractURL ? ["contractURL"] : []] } } : {}
  };
}
function readDataProduct(doc) {
  const d = obj(doc);
  if (d.kind === "DataProduct")
    return readBitol(d);
  if ("details" in obj(d.product))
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
function isDate(text2) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text2);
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
  const text2 = JSON.stringify(value) ?? "nothing";
  return text2.length > 60 ? `${text2.slice(0, 57)}...` : text2;
};
var article = (type) => /^[aeio]/.test(type) ? `an ${type}` : `a ${type}`;
var errorsOf = (r) => r.issues.filter((i) => i.level === "error");

class SchemaValidator {
  root;
  refs = new Map;
  constructor(root) {
    this.root = root;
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
      else if (["properties", "patternProperties"].includes(keyword)) {
        for (const [name, child] of Object.entries(value))
          this.audit(child, `${next}/${name}`, seen);
      } else if (["allOf", "anyOf", "oneOf"].includes(keyword)) {
        for (const [i, child] of value.entries())
          this.audit(child, `${next}/${i}`, seen);
      } else if (["not", "if", "then", "else", "items", "additionalProperties", "unevaluatedProperties"].includes(keyword)) {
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
    if (s.not !== undefined && errorsOf(this.run(s.not, value, path)).length === 0)
      fail("has a combination of fields that is not allowed");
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
      message: `'${name}' is not a field of the standard here${near ? `. Did you mean '${near}'?` : ""}`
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
function readPlain(text2) {
  if (/^(?:~|null|Null|NULL|)$/.test(text2))
    return null;
  if (/^(?:true|True|TRUE)$/.test(text2))
    return true;
  if (/^(?:false|False|FALSE)$/.test(text2))
    return false;
  if (INT.test(text2) || FLOAT.test(text2))
    return Number(text2);
  if (/^0o[0-7]+$/.test(text2) || /^0x[0-9a-fA-F]+$/.test(text2))
    return Number(text2);
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(text2))
    return text2.startsWith("-") ? -Infinity : Infinity;
  if (/^\.(?:nan|NaN|NAN)$/.test(text2))
    return NaN;
  return text2;
}
function yaml11Reading(text2) {
  if (/^(?:yes|Yes|YES|on|On|ON)$/.test(text2))
    return "true";
  if (/^(?:no|No|NO|off|Off|OFF)$/.test(text2))
    return "false";
  if (/^[-+]?0[0-9]+$/.test(text2))
    return /[89]/.test(text2) ? `the text "${text2}"` : `the octal number ${Number.parseInt(text2, 8)}`;
  if (/^[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+$/.test(text2)) {
    return `the number ${text2.replaceAll("_", "").split(":").reduce((sum, part) => sum * 60 + Number(part), 0)}`;
  }
  if (/^[-+]?[1-9][0-9]*_[0-9_]*$/.test(text2))
    return `the number ${text2.replaceAll("_", "")}`;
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
  constructor(text2) {
    this.text = text2;
    for (let i = 0;i < text2.length; i++)
      if (text2[i] === `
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
  const text2 = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, `
`);
  const reader = new Reader(text2);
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
var SKIPPED_FOLDERS = new Set(["node_modules", "venv", "site-packages", "__pycache__", "dbt_packages", "target"]);
var NAMED_FILE = /\.(?:odcs|odps)\.(?:ya?ml|json)$/i;
var MAX_BYTES = 1e7;
function formatPath(segments) {
  return segments.map((s, i) => typeof s === "number" ? `[${s}]` : i === 0 ? s : `.${s}`).join("");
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
function findFiles(target, excluded) {
  if (fs.statSync(target).isFile())
    return [target];
  return fs.readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1).flatMap((entry) => {
    const full = path.join(target, entry.name);
    if (excluded(full))
      return [];
    if (entry.isDirectory())
      return entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name) ? [] : findFiles(full, excluded);
    return entry.isFile() && (/\.ya?ml$/i.test(entry.name) || NAMED_FILE.test(entry.name)) ? [full] : [];
  });
}

class Checker {
  cwd;
  findings = [];
  files = [];
  contracts = new Map;
  products = [];
  constructor(cwd) {
    this.cwd = cwd;
  }
  relative(file) {
    return (path.relative(this.cwd, file) || path.basename(file)).split(path.sep).join("/");
  }
  add(level, rule, source, at, message) {
    const position = Array.isArray(at) ? source.yaml?.locate(at) ?? { line: 1, column: 1 } : at;
    this.findings.push({ level, rule, file: this.relative(source.file), ...position, path: Array.isArray(at) ? formatPath(at) : "", message });
  }
  load(file, named) {
    if (fs.statSync(file).size > MAX_BYTES) {
      if (named || NAMED_FILE.test(file))
        this.add("error", "unreadable", { file }, { line: 1, column: 1 }, "The file is larger than 10 MB.");
      return;
    }
    const content = fs.readFileSync(file, "utf8");
    if (!named && !looksRelevant(file, content))
      return;
    try {
      const yaml = parseYaml(content);
      for (const [i, line] of content.split(`
`).entries()) {
        for (const { label, regex } of SECRET_PATTERNS) {
          if (regex.test(line))
            this.add("error", "secret", { file }, { line: i + 1, column: 1 }, `This line holds a secret (${label}). Remove it, change the secret, and use \${VARIABLE} here.`);
        }
      }
      return { file, yaml, doc: yaml.value ?? {} };
    } catch (err) {
      if (!(err instanceof YamlError))
        throw err;
      this.add("error", "yaml", { file }, err.position, err.message);
      return;
    }
  }
  indexContract({ doc, file }) {
    if (doc.kind !== "DataContract" || typeof doc.id !== "string")
      return;
    const known = this.contracts.get(doc.id) ?? [];
    if (!known.some((c) => c.file === file))
      this.contracts.set(doc.id, [...known, { file, version: doc.version === undefined ? undefined : String(doc.version) }]);
  }
  knownContracts() {
    return [...this.contracts].flatMap(([id, copies]) => copies.map((copy) => ({ id, ...copy })));
  }
  addForeignContracts(file) {
    const loaded = this.quietly(() => this.load(file, false));
    if (loaded)
      this.indexContract(loaded);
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
    const product = readDataProduct(doc);
    const id = product ? product.id : typeof doc.id === "string" ? doc.id : undefined;
    this.files.push({ file: this.relative(file), standard: recognised.standard, label: recognised.label, id });
    if (recognised.problem)
      this.add("error", "version", loaded, "apiVersion" in doc ? ["apiVersion"] : ("version" in doc) ? ["version"] : [], recognised.problem);
    for (const issue of recognised.validator?.validate(doc) ?? []) {
      const plain = yaml.plainText(issue.path);
      const needsQuotes = plain && issue.expected?.split("|").includes("string");
      const hint = recognised.standard === "odcs" ? odcsHint(formatPath(issue.path)) : "";
      const message = needsQuotes ? `must be text, but ${plain} without quotes is not. Write "${plain}"` : issue.message + hint;
      this.add(issue.level, issue.level === "error" ? "schema" : "format", loaded, issue.path, message);
    }
    for (const { path: at, text: text2, readAs } of yaml.ambiguous) {
      this.add("warning", "yaml-ambiguous", loaded, at, `Some tools read ${text2} without quotes as ${readAs}. Put it in quotes.`);
    }
    this.indexContract(loaded);
    if (product)
      this.products.push({ ...loaded, product });
  }
  checkLinks() {
    const linked = new Set(this.products.flatMap(({ product }) => [...product.outputPorts, ...product.inputs].map((link) => link.contractId)));
    for (const [id, copies] of this.contracts) {
      for (const [i, copy] of copies.entries()) {
        const same = copies.slice(0, i).find((c) => c.version === copy.version);
        if (same && this.files.some((f) => f.file === this.relative(copy.file))) {
          const source = this.quietly(() => this.load(copy.file, true));
          const consequence = linked.has(id) ? "A product links to it, and it is not clear which one counts." : "A link to it would have two meanings.";
          this.add(linked.has(id) ? "error" : "warning", "duplicate-contract", source, ["id"], `Contract '${id}' version ${copy.version ?? "(none)"} is also in ${this.relative(same.file)}. ${consequence}`);
        }
      }
    }
    for (const source of this.products) {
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
      else if (!this.contracts.has(port.contractId)) {
        this.add("error", "missing-contract", source, [...port.path, "contractId"], `No contract has the id '${port.contractId}'. If it is kept somewhere else, add that folder with --contracts.`);
      }
    }
    for (const input of inputs) {
      const found = input.contractId && this.contracts.get(input.contractId);
      if (input.contractId && !found) {
        this.add("warning", "missing-input-contract", source, input.path, `The input contract '${input.contractId}' was not found. If it is kept somewhere else, add that folder with --contracts.`);
      } else if (found && input.version && !found.some((c) => c.version === input.version)) {
        this.add("warning", "missing-input-contract", source, input.path, `Version ${input.version} of the input contract '${input.contractId}' was not found, only ${found.map((c) => c.version).join(", ")}.`);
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
      if (!contract.contractId || !this.contracts.has(contract.contractId)) {
        this.add("warning", "missing-contract", source, contract.path, "The contract is behind a URL. This check does not use the network, so the link was not checked.");
      }
      return;
    }
    const file = path.resolve(path.dirname(source.file), contract.location);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      this.add("error", "missing-contract", source, contract.path, `The contract file '${contract.location}' does not exist.`);
      return;
    }
    const linked = this.quietly(() => this.load(file, true));
    if (linked && contract.contractId && linked.doc.id !== contract.contractId) {
      this.add("error", "contract-id", source, ["product", "contract", "id"], `The product names contract '${contract.contractId}', but ${contract.location} has the id '${String(linked.doc.id)}'.`);
    }
  }
}
function odcsHint(at) {
  if (at === "quality")
    return ". Rules belong to a table (schema[].quality) or a column (schema[].properties[].quality)";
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
    for (const file of findFiles(folder, () => false))
      if (!targets.has(file))
        checker.addForeignContracts(file);
  }
  checker.checkLinks();
  const findings = checker.findings.sort((a, b) => a.file === b.file ? a.line - b.line || a.column - b.column : a.file < b.file ? -1 : 1);
  return { ok: !findings.some((f) => f.level === "error"), files: checker.files, findings, contracts: checker.knownContracts() };
}

// src/data-product/cli.ts
var USAGE = `Checks data products (ODPS) and data contracts (ODCS) against the official schemas, and the links between them.

  data-product check [file or folder ...]   default: the current folder

  --contracts <folder>    contracts of others, only used to resolve links (repeat for more)
  --exclude <path>        leave a file or folder out (repeat for more)
  --strict                warnings fail too
  --json                  print the result as JSON
  --baseline <file>       ignore the findings recorded in this file, except secrets
  --update-baseline       write the current findings to the baseline file

Exit code: 0 no errors, 1 errors found, 2 nothing to check or a wrong command.
Standards: ODCS 3.0 to 3.2, Bitol ODPS 1.0 and 1.1, ODPI ODPS 4.0 and 4.1. No network, no environment variables.`;

class UsageError extends Error {
}
function readOptions(args) {
  const options = { paths: [], contracts: [], exclude: [], strict: false, json: false, updateBaseline: false };
  const rest = [...args];
  const value = (flag) => {
    const next = rest.shift();
    if (next === undefined || next.startsWith("--"))
      throw new UsageError(`${flag} needs a value.`);
    return next;
  };
  while (rest.length > 0) {
    const arg = rest.shift();
    if (arg === "--contracts")
      options.contracts.push(value(arg));
    else if (arg === "--exclude")
      options.exclude.push(value(arg));
    else if (arg === "--baseline")
      options.baseline = value(arg);
    else if (arg === "--strict")
      options.strict = true;
    else if (arg === "--json")
      options.json = true;
    else if (arg === "--update-baseline")
      options.updateBaseline = true;
    else if (arg.startsWith("-"))
      throw new UsageError(`Unknown option '${arg}'.`);
    else
      options.paths.push(arg);
  }
  if (options.paths.length === 0)
    options.paths.push(".");
  if (options.updateBaseline && !options.baseline)
    throw new UsageError("--update-baseline needs --baseline <file>.");
  return options;
}
var canBeKnown = (f) => f.rule !== "secret";
var keyOf = ({ file, rule, path: at, message }) => JSON.stringify([file, rule, at, message]);
function readBaseline(file) {
  try {
    const known = JSON.parse(fs2.readFileSync(file, "utf8")).findings;
    if (Array.isArray(known))
      return known;
  } catch (err) {
    throw new UsageError(`The baseline '${file}' cannot be read: ${err.message}`);
  }
  throw new UsageError(`'${file}' is not a baseline file.`);
}
var printable = (text2) => text2.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
function runDataProductCli(args, print, cwd = process.cwd()) {
  const [command, ...rest] = args;
  if (!command || command === "help" || rest.includes("--help") || command === "--help") {
    print(USAGE);
    return command ? 0 : 2;
  }
  let options;
  let result;
  let known = [];
  try {
    if (command !== "check")
      throw new UsageError(`Unknown command '${command}'.`);
    options = readOptions(rest);
    result = checkDataProducts({ ...options, cwd });
    const baseline = options.baseline && path2.resolve(cwd, options.baseline);
    if (baseline && options.updateBaseline) {
      const findings2 = result.findings.filter(canBeKnown).map(({ file, rule, path: at, message }) => ({ file, rule, path: at, message }));
      fs2.writeFileSync(baseline, `${JSON.stringify({ findings: findings2 }, null, 2)}
`);
      print(`Wrote ${findings2.length} finding(s) to ${options.baseline}. They are ignored from now on, until they are fixed or changed.`);
      return 0;
    }
    if (baseline)
      known = readBaseline(baseline);
  } catch (err) {
    print(`${err instanceof UsageError ? "Usage" : "Error"}: ${printable(err.message)}${err instanceof UsageError ? " See --help." : ""}`);
    return 2;
  }
  const knownKeys = new Set(known.map(keyOf));
  const current = new Set(result.findings.map(keyOf));
  const findings = result.findings.filter((f) => !canBeKnown(f) || !knownKeys.has(keyOf(f)));
  const errors = findings.filter((f) => f.level === "error").length;
  const warnings = findings.length - errors;
  const nothing = result.files.length === 0 && result.findings.length === 0;
  const failed = errors > 0 || options.strict && warnings > 0;
  if (options.json) {
    print(JSON.stringify({ ok: !failed && !nothing, errors, warnings, ignored: result.findings.length - findings.length, files: result.files, findings }, null, 2));
    return nothing ? 2 : failed ? 1 : 0;
  }
  for (const f of findings)
    print(printable(`${f.file}:${f.line}:${f.column} ${f.level} [${f.rule}]${f.path ? ` ${f.path}` : ""}: ${f.message}`));
  if (nothing) {
    print(`Error: no data product or data contract was found in ${printable(options.paths.join(", "))}. A contract has 'kind: DataContract', a product 'kind: DataProduct'.`);
    return 2;
  }
  const counts = new Map;
  for (const { label } of result.files)
    counts.set(label, (counts.get(label) ?? 0) + 1);
  if (findings.length > 0)
    print("");
  print(`${failed ? "FAIL" : "PASS"}: ${errors} error(s), ${warnings} warning(s) in ${printable([...counts].map(([label, n]) => `${n} x ${label}`).join(", ")) || "0 readable files"}.`);
  const ignored = result.findings.length - findings.length;
  if (ignored > 0)
    print(`${ignored} known finding(s) in ${options.baseline} were ignored.`);
  const fixed = known.filter((k) => !current.has(keyOf(k))).length;
  if (fixed > 0)
    print(`${fixed} finding(s) in ${options.baseline} are fixed. Run with --update-baseline to remove them.`);
  return failed ? 1 : 0;
}
process.exitCode = runDataProductCli(process.argv.slice(2), (line) => console.log(line));
export {
  runDataProductCli
};
