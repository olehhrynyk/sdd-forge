import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { discoverySignals, personalData } from "../src/discovery.ts";
import { buildApprovalPackage, resolveEffectiveAutonomyRung } from "../src/factory/reliability.ts";
import { loadProject, resolveEffectiveGates } from "../src/loader.ts";
import type { SddContext } from "../src/types.ts";
import { createTempStarterRepo, REPO_ROOT } from "./helpers/fixture.ts";

type Discovery = NonNullable<SddContext["discovery"]>;
const pii = (discovery: Discovery) => personalData({ discovery });
const on = (discovery: Discovery) => Object.entries(discoverySignals({ discovery })).filter(([, yes]) => yes).map(([name]) => name.split(" ")[0]);

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Personal data in what agents found out", () => {
  test("is found in a text as well as in an object", () => {
    expect(pii({ entities: [{ name: "raw.customers", pii_candidates: ["customer_email"] }] })).toEqual({ columns: ["customer_email"], found: true });
    expect(pii({ entities: ["raw_customers (4 rows; no enforced PK; PII: customer_email, customer_phone)"] })).toEqual({ columns: ["customer_email", "customer_phone"], found: true });
    // Names that no pattern knows
    expect(pii({ entities: ["patients (PII: diagnosis and insurance_no; grain patient_id)"] }).columns).toEqual(["diagnosis", "insurance_no"]);
    expect(pii({ entities: [{ name: "users", columns: ["id", "home_address"] }] }).columns).toEqual(["home_address"]);
    expect(pii({ entities: ["orders"], pii_candidates: ["orders.buyer_email"] }).columns).toEqual(["buyer_email"]);
    expect(pii({ entities: ["orders"], risks: ["Raw PII (customer_phone) must be dropped before the mart"] }).columns).toEqual(["customer_phone"]);
  });

  test("a text that only says there is some counts as well: when in doubt, a person is asked", () => {
    expect(pii({ entities: ["patients (contains PII)"] })).toEqual({ columns: [], found: true });
  });

  test("is not found where a text says there is none, or only a safe form of it", () => {
    for (const entity of ["weather_daily (public, PII none)", "weather_daily (PII: none)", "events, zero PII", "events (non-PII)", "mart (customer_email_hash, segment)", "mobile app events"]) {
      expect({ entity, ...pii({ entities: [entity] }) }).toEqual({ entity, columns: [], found: false });
    }
    expect(pii({ entities: [{ name: "raw.orders", pii_candidates: [] }], risks: ["Logs must not leak PII"] })).toEqual({ columns: [], found: false });
    expect(pii({})).toEqual({ columns: [], found: false });
  });

  test("the two real products: one has it, one says that it has none", () => {
    const context = (product: string) => loadProject(path.join(REPO_ROOT, "data-products", product)).context;
    expect(personalData(context("commerce/customer-orders"))).toEqual({ columns: ["customer_email", "customer_phone"], found: true });
    expect(personalData(context("weather/lviv-weather-forecast"))).toEqual({ columns: [], found: false });
  });
});

describe("What makes a person approve", () => {
  test("the other conditions are read from texts too, and similar words do not count", () => {
    expect(on({ risks: ["Renaming net_revenue is a breaking change"] })).toEqual(["breaking_contract_change"]);
    expect(on({ risks: [{ id: "R-1", description: "OAuth scopes change" }] })).toEqual(["auth_boundary_changed"]);
    expect(on({ risks: ["Unauthorized access to the mart", "Public visibility of the port"] })).toEqual(["auth_boundary_changed", "public_visibility"]);
    expect(on({ entities: ["mart_orders (target, visibility: public)"] })).toEqual(["public_visibility"]);
    expect(on({ risks: ["Snapshots need deterministic tie-breaking", "The authoritative source is unclear", "The author left"] })).toEqual([]);
  });

  test("gates, autopilot and the summary for the approver no longer depend on how the agent wrote it", () => {
    const dir = createTempStarterRepo("sdd-discovery-");
    dirs.push(dir);
    const project = loadProject(dir);
    project.config.governance = { ...project.config.governance, profile: "fast", gate_overrides: {} };
    const gate = () => resolveEffectiveGates(project.config, project.context, project.activePacks).gate_2_requirements;
    const entity = { name: "raw_customers", pii_candidates: ["customer_email"] };
    for (const entities of [[entity], ["raw_customers (PII: customer_email)"]]) {
      project.context.discovery = { entities, risks: ["Duplicate snapshots"] };
      expect(gate()).toMatchObject({ mode: "human", requiredApprovers: expect.arrayContaining(["data_steward"]) });
      expect(resolveEffectiveAutonomyRung(dir, project, "autopilot")).toMatchObject({ effective: "draft", steppedDownReason: expect.stringContaining("pii_candidates=1") });
    }
    expect(JSON.stringify(buildApprovalPackage(dir, project, { gateId: "gate_2_requirements", stage: "requirements", escalatedBy: [], requiredApprovers: [] }))).toContain("Risk: Duplicate snapshots");
    project.context.discovery = { entities: ["weather_daily (PII: none)"] };
    expect(gate()!.mode).toBe("auto");
  });
});
