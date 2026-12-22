import { describe, expect, test } from "bun:test";
import { compileGitHubSpecKit, compileKiro, compileOpenSpec } from "../src/adapters/spec-engines.ts";
import { loadStarterFixtureProject } from "./helpers/fixture.ts";

/** What the spec documents say for a spec written like this. */
function documents(specMd: string) {
  const project = loadStarterFixtureProject();
  project.specMd = specMd;
  project.contextPath = ".sdd/initiatives/shop-7/context.yaml";
  Object.assign(project.context.initiative, { id: "shop-7", active_module: "shop-7" });
  const text = (files: Array<{ relativePath: string; content: string }>, name: string) => files.find((f) => f.relativePath.endsWith(name))!.content;
  const openSpec = compileOpenSpec(project);
  return { delta: text(openSpec, "specs/shop-7/spec.md"), proposal: text(openSpec, "proposal.md"), specKit: text(compileGitHubSpecKit(project), "specs/shop-7/spec.md"), kiro: text(compileKiro(project), "requirements.md") };
}

describe("Spec documents are made from the spec as agents write it", () => {
  const ways: Record<string, string> = {
    "plain bullets": "## Requirements\n\n- REQ-01: Half a cent is rounded up.\n- REQ-02: Refunds are subtracted in full.",
    "bold without a colon": "## Requirements\n- **REQ-01** Half a cent is rounded up.\n- **REQ-02** Refunds are subtracted in full.",
    "bold with the colon inside or outside": "## Requirements\n- **REQ-01:** Half a cent is rounded up.\n* **REQ-02**: Refunds are subtracted in full.",
    headings: "## Functional Requirements\n\n### REQ-01: Half a cent is rounded up.\n\n### REQ-02 — Refunds are subtracted in full.",
    "a numbered list": "## Requirements\n1. REQ-01 - Half a cent is rounded up.\n2. [ ] `REQ-02` Refunds are subtracted in full.",
    "a table": "## Requirements\n| Id | Rule |\n|---|---|\n| REQ-01 | Half a cent is rounded up. |\n| **REQ-02** | Refunds are subtracted in full. |",
    "no section of their own": "# Discount\n\n- REQ-01: Half a cent is rounded up.\n- REQ-02: Refunds are subtracted in full.",
  };
  for (const [way, spec] of Object.entries(ways)) {
    test(way, () => {
      const { delta, proposal, kiro } = documents(spec);
      expect(delta).toContain("### Requirement: REQ-01\nHalf a cent is rounded up.\n");
      expect(delta).toContain("### Requirement: REQ-02\nRefunds are subtracted in full.\n");
      expect(delta.match(/### Requirement:/g)).toHaveLength(2);
      expect(proposal).toContain("- Requirements added/modified: `REQ-01`, `REQ-02`");
      expect(kiro).toContain("Refunds are subtracted in full.");
    });
  }

  test("details below a requirement stay with it, and mentions elsewhere are not requirements", () => {
    const { delta } = documents(
      "## Assumptions\n- REQ-03 may come later.\n\n## Requirements\n- **REQ-01** The percentage is limited:\n  - below 0 throws\n  - above 100 throws\n- **REQ-02** Refunds stay.\n\n## Public Testing Seams\n- REQ-01 is seen in `total`.\n",
    );
    expect(delta).toContain("### Requirement: REQ-01\nThe percentage is limited:\n  - below 0 throws\n  - above 100 throws\n");
    expect(delta.match(/### Requirement: .*/g)).toEqual(["### Requirement: REQ-01", "### Requirement: REQ-02"]);
  });

  test("the text below a heading belongs to its requirement", () => {
    const { delta } = documents("## Requirements\n### REQ-01 Limits\n\nBelow 0 throws.\n\n- so does 101\n\n### Notes\nNothing.\n\n### REQ-02 Refunds\nThey stay.\n");
    expect(delta).toContain("### Requirement: REQ-01\nLimits\n\nBelow 0 throws.\n\n- so does 101\n\n#### Scenario");
    expect(delta).toContain("### Requirement: REQ-02\nRefunds\nThey stay.\n");
    expect(delta).not.toContain("Nothing.");
  });

  test("the last section is read to its end, and the state file is the initiative's own", () => {
    const { proposal, specKit } = documents("## Requirements\n- **REQ-01** Zero percent changes nothing.\n\n## Out of Scope\n- Discounts per line.\n- Zones and currencies.\n");
    for (const text of [proposal, specKit]) expect(text).toContain("- Discounts per line.\n- Zones and currencies.");
    expect(specKit).toContain("**REQ-01** Zero percent changes nothing.");
    expect(proposal).toContain("- Canonical state: `.sdd/initiatives/shop-7/context.yaml`");
  });
});
