/** Findings as SARIF 2.1.0, the format that GitHub code scanning and other CI platforms show next to the code. */
import path from "node:path";
import type { Finding } from "./check.ts";
import { RULES } from "./rules.ts";

export interface SarifOptions {
  /** `check` or `compare`. Reports with another name do not replace each other on GitHub. */
  name: string;
  /** The folder that the files of the findings are relative to. */
  cwd: string;
  /** The root of the repository. Platforms look files up from there. */
  root: string;
  /** What the rules of a policy are for, by rule id. */
  policyRules: Map<string, string>;
}

export function toSarif(findings: Finding[], { name, cwd, root, policyRules }: SarifOptions): object {
  // Notes ask for nothing, so they would only be noise next to the code.
  const shown = findings.filter((f) => f.level !== "note");
  const ids = [...new Set(shown.map((f) => f.rule))].sort();
  const uriOf = (file: string) => path.relative(root, path.resolve(cwd, file)).split(path.sep).map(encodeURIComponent).join("/");
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "data-product",
            rules: ids.map((id) => {
              const text = (RULES as Record<string, string>)[id] ?? policyRules.get(id) ?? id;
              return { id, name: id, shortDescription: { text }, fullDescription: { text }, help: { text } };
            }),
          },
        },
        automationDetails: { id: `data-product-${name}/` },
        columnKind: "utf16CodeUnits",
        results: shown.map((f) => ({
          ruleId: f.rule,
          ruleIndex: ids.indexOf(f.rule),
          level: f.level,
          message: { text: [f.place && `${f.place}:`, f.message, f.advice].filter(Boolean).join(" ") },
          locations: [{ physicalLocation: { artifactLocation: { uri: uriOf(f.file) }, region: { startLine: f.line, startColumn: f.column } } }],
        })),
      },
    ],
  };
}
