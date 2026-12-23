import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, lockedAppendLineSync, resolveRepoStateDir } from "../factory/concurrency.ts";
import type { PlanLimit, TokenUsage, UsageBasis } from "../factory/types.ts";

/**
 * One row for every agent call that costs money, from the Factory, `sdd fix`, `evolve` and everything else that starts an
 * agent. Estimates, limits, reports and the UI all read this. It has no prompts and no answers.
 *
 * It lives in the repository's own state folder: all worktrees write to the same file and it outlasts them.
 */
export interface SpendRow {
  id: string;
  at: string;
  source: SpendSource;
  /** `project.id`, or `sdd-forge` for work on the framework itself. */
  project: string;
  /** What the money was spent for: an initiative, a fix, an idea of `evolve`. A limit applies to one of these. */
  initiative: string;
  run: string;
  stage: string;
  role: string;
  kind: CallKind;
  /** The piece of work that is built, reviewed and repaired until it passes: `planning`, `wave_3`, `final`. */
  loop: string;
  /** 1 for the first call of this kind in the loop. */
  attempt: number;
  task?: string;
  driver: string;
  model: string;
  effort: string;
  input: number;
  cache_write: number;
  cache_write_hour: number;
  cache_read: number;
  output: number;
  seconds: number;
  usd: number;
  basis: UsageBasis;
  /** `error`: no verdict on the work, for example a time limit or a missing tool. */
  outcome: "pass" | "fail" | "error";
  /** The guarded call this attempt belongs to. Retries after a rate limit share it. */
  effectId?: string;
  /** One start of the tool. Each of them costs money. */
  attemptId?: string;
  /** Starting history only: a test had put a mistake into the work on purpose, so the verdict says nothing about real work. */
  planted?: boolean;
}

export type SpendSource = "factory" | "fix" | "evolve" | "self-improve";
export type CallKind = "first" | "review" | "repair" | "repeat-review";

export const FRAMEWORK_PROJECT = "sdd-forge";

export const spendDir = (rootDir: string): string => path.join(resolveRepoStateDir(rootDir), "spend");

/** Appends one JSON line to a file in the spend folder. Losing a record must never lose the work it is about. */
export function appendSpendFile(rootDir: string, file: string, record: object): void {
  try {
    const dir = spendDir(rootDir);
    lockedAppendLineSync(path.join(dir, file), null, JSON.stringify(record), path.join(dir, `${file}.lock`));
  } catch (err) {
    console.error(`[SPEND] Could not write ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readJsonLines<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as T] : [];
      } catch {
        return []; // Cut off while it was written
      }
    });
}

export function recordCall(rootDir: string, row: Omit<SpendRow, "id" | "at">): SpendRow {
  const full: SpendRow = { id: crypto.randomUUID().slice(0, 13), at: new Date().toISOString(), ...row };
  appendSpendFile(rootDir, "calls.jsonl", full);
  return full;
}

/** Reads a file of the spend folder. A project that is not on disk, as in a report made from memory, has none. */
export function readSpendFile<T>(rootDir: string, file: string): T[] {
  try {
    return fs.existsSync(rootDir) ? readJsonLines<T>(path.join(spendDir(rootDir), file)) : [];
  } catch {
    return [];
  }
}

export const readSpend = (rootDir: string): SpendRow[] => readSpendFile<SpendRow>(rootDir, "calls.jsonl");

const CLAUDE_PLAN = "claude-plan.json";

/** Only the latest report matters. */
export function keepPlan(rootDir: string, plan: PlanLimit): void {
  try {
    atomicWriteFileSync(path.join(spendDir(rootDir), CLAUDE_PLAN), `${JSON.stringify(plan)}\n`);
  } catch {
    // Shown for convenience
  }
}
export const readPlan = (rootDir: string): PlanLimit | undefined => readSpendFile<PlanLimit>(rootDir, CLAUDE_PLAN).at(-1);

/** 147 measured calls and 50 whose cost is a guess, from runs in December 2026. Used until a repository has its own. */
export const starterHistory = (): SpendRow[] => readJsonLines<SpendRow>(path.join(import.meta.dir, "starter-history.jsonl"));

export const sameWork = (row: Pick<SpendRow, "project" | "initiative">, project: string, initiative: string): boolean =>
  row.project === project && row.initiative === initiative;

export const sumUsd = (rows: Array<{ usd: number }>): number => Math.round(rows.reduce((sum, r) => sum + r.usd, 0) * 1_000_000) / 1_000_000;

export const isMeasured = (row: SpendRow): boolean => row.basis === "reported" || row.basis === "calculated";

export function usageColumns(usage: TokenUsage): Pick<SpendRow, "input" | "cache_write" | "cache_write_hour" | "cache_read" | "output" | "usd" | "basis"> {
  return {
    input: usage.inputTokens,
    cache_write: usage.cacheWriteTokens ?? 0,
    cache_write_hour: usage.cacheWriteHourTokens ?? 0,
    cache_read: usage.cacheReadTokens ?? 0,
    output: usage.outputTokens,
    usd: usage.costUsd,
    basis: usage.basis ?? (usage.source === "cli" ? "calculated" : "guessed"),
  };
}
