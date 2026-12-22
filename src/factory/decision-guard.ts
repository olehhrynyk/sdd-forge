import fs from "node:fs";
import type { SddContext, SddGate } from "../types.ts";
import { atomicWriteFileSync } from "./concurrency.ts";
import { KNOWN_GATE_IDS } from "./state-machine.ts";

/** Set for every agent the Factory starts, so that `sdd` can tell it from a person. */
export const AGENT_ROLE_ENV = "SDD_FACTORY_ROLE";

/** Fields that decide what reviewers of a small fix see and whether a person has to approve it. */
const FIX_FIELDS = ["change_tier", "needs_person", "base_commit"] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const asksForPerson = (gate?: SddGate) => gate?.mode === "human" && ["pending", "rejected"].includes(gate.status);

function readState(file: string): SddContext | null {
  try {
    const state = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as SddContext | null;
    return state?.gates && state.initiative ? state : null;
  } catch {
    return null; // Missing or broken: whoever loads the project next reports it
  }
}

/**
 * Remembers who has to approve what. Call the result when the agent is done: it puts back what the agent changed and
 * names it. An agent may ask for a person, never remove one.
 */
export function keepDecisions(stateFile: string): () => string[] {
  const before = readState(stateFile);
  return () => {
    const after = before && readState(stateFile);
    if (!after) return [];
    const restored: string[] = [];
    for (const id of KNOWN_GATE_IDS) {
      if (same(before.gates[id], after.gates[id]) || asksForPerson(after.gates[id])) continue;
      if (before.gates[id]) after.gates[id] = before.gates[id];
      else delete after.gates[id];
      restored.push(id);
    }
    if (before.initiative.change_tier === "fix" || after.initiative.change_tier === "fix") {
      for (const field of FIX_FIELDS) {
        if (same(before.initiative[field], after.initiative[field])) continue;
        Object.assign(after.initiative, { [field]: before.initiative[field] });
        restored.push(field);
      }
    }
    if (restored.length > 0) atomicWriteFileSync(stateFile, Bun.YAML.stringify(after, null, 2));
    return restored;
  };
}

/** What an agent must leave to the person or to the Factory that started it, or null when it may run the command. */
export function refuseAgent(command: string, subcommand: string | undefined, env: Record<string, string | undefined> = process.env): string | null {
  const role = env[AGENT_ROLE_ENV];
  const decides =
    command === "fix" ||
    (command === "factory" && ["run", "resume", "batch", "answer"].includes(subcommand ?? "")) ||
    (command === "pr" && subcommand === "merge");
  if (!role || !decides) return null;
  return `Not available to you: the Factory started you as its ${role}. It keeps the record, runs the tests and reviews, and asks a person to approve. Finish your part and report what you did.`;
}
