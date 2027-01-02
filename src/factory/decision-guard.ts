import fs from "node:fs";
import path from "node:path";
import type { SddContext, SddGate } from "../types.ts";
import { atomicWriteFileSync } from "./concurrency.ts";
import { KNOWN_GATE_IDS } from "./state-machine.ts";

/** Set for every agent the Factory starts, so that `sdd` can tell it from a person. */
export const AGENT_ROLE_ENV = "SDD_FACTORY_ROLE";
/** The initiative such an agent works on. */
export const INITIATIVE_ENV = "SDD_INITIATIVE";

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
    // The Factory runs the tests and compares the data itself. "They passed" from an agent would also mean that nobody has to approve the merge
    for (const check of ["test_runner", "final_verification", "data_reconcile"]) {
      if (same(before.checks?.[check], after.checks?.[check])) continue;
      after.checks = { ...after.checks };
      if (before.checks?.[check]) after.checks[check] = before.checks[check];
      else delete after.checks[check];
      restored.push(`checks.${check}`);
    }
    if (before.initiative.change_tier === "fix" || after.initiative.change_tier === "fix") {
      for (const field of FIX_FIELDS) {
        if (same(before.initiative[field], after.initiative[field])) continue;
        Object.assign(after.initiative, { [field]: before.initiative[field] });
        restored.push(field);
      }
    }
    // In every other initiative an agent may ask for a person too, but not take that back
    else if (before.initiative.needs_person && !same(before.initiative.needs_person, after.initiative.needs_person)) {
      after.initiative.needs_person = before.initiative.needs_person;
      restored.push("needs_person");
    }
    if (restored.length > 0) atomicWriteFileSync(stateFile, Bun.YAML.stringify(after, null, 2));
    return restored;
  };
}

/** Remembers the state of the other initiatives in a worktree. Call the result to put back and name what an agent changed there. */
export function keepOtherInitiatives(rootDir: string, stateFile: string): () => string[] {
  const before = new Map<string, string>();
  for (const file of [".sdd/context.yaml", ...new Bun.Glob(".sdd/initiatives/*/context.yaml").scanSync({ cwd: rootDir, dot: true })]) {
    const full = path.join(rootDir, file);
    if (file !== stateFile && fs.existsSync(full)) before.set(file, fs.readFileSync(full, "utf8"));
  }
  return () =>
    [...before].flatMap(([file, content]) => {
      const full = path.join(rootDir, file);
      if (fs.existsSync(full) && fs.readFileSync(full, "utf8") === content) return [];
      atomicWriteFileSync(full, content);
      return [file];
    });
}

/** What an agent must leave to the person or to the Factory that started it, or null when it may run the command. `writesForPerson`: with its options it writes a file that a person decides by. */
export function refuseAgent(command: string, subcommand: string | undefined, env: Record<string, string | undefined> = process.env, writesForPerson = false): string | null {
  const role = env[AGENT_ROLE_ENV];
  const decides =
    writesForPerson ||
    command === "fix" ||
    (command === "factory" && ["run", "resume", "batch", "answer"].includes(subcommand ?? "")) ||
    (command === "goal" && ["init", "plan", "run", "resume", "approve", "reopen", "learn", "respond", "steer", "wake", "watch", "resolve"].includes(subcommand ?? "")) ||
    (command === "reconcile" && ["approve", "details"].includes(subcommand ?? "")) ||
    (command === "pr" && subcommand === "merge");
  if (!role || !decides) return null;
  return `Not available to you: the Factory started you as its ${role}. It keeps the record, runs the tests and reviews, and asks a person to approve. Finish your part and report what you did.`;
}
