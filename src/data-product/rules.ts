/** Every rule a finding can have, with one line for people who meet it in a report. */
export const RULES = {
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
  "version-number": "The version number does not fit the change.",
} as const;

/** Rules of a policy are `policy/<id>`. */
export type RuleId = keyof typeof RULES | `policy/${string}`;
