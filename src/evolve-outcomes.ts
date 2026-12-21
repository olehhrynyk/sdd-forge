import fs from "node:fs";
import path from "node:path";
import { readIncidents } from "./factory/incidents.ts";
import { readTrustOutcomes } from "./factory/trust-ledger.ts";
import type { ImprovementSpecSummary } from "./evolve.ts";

export type OutcomeVerdict = "helped" | "no-effect" | "regressed" | "unclear";

export interface ImprovementOutcomeEvaluation {
  id: string;
  slug: string;
  title: string;
  adoptedAt: string | null;
  mergeSha: string | null;
  verdict: OutcomeVerdict;
  reason: string;
  exposedPostRuns: number;
  preRuns: number;
  minExposedRuns: number;
  sourceFingerprints: string[];
  postFingerprintHits: number;
  postFingerprintDistinctRuns: number;
  trustRevertsOrDefects: number;
  recommendedAction: "keep" | "monitor" | "review_for_deprecation";
  deprecationProposalPath?: string;
}

export interface ImprovementOutcomeReport {
  generatedAt: string;
  frameworkRoot: string;
  projectRoot: string;
  evaluatedCount: number;
  counts: Record<OutcomeVerdict, number>;
  outcomes: ImprovementOutcomeEvaluation[];
}

interface ParsedRunLogRow {
  timestamp: string;
  timestampMs: number;
  runId: string;
  initiative: string;
  status: string;
  fixCycles: number;
}

function readFactoryRunLogRows(projectRoot: string): ParsedRunLogRow[] {
  const runsPath = path.join(projectRoot, ".sdd/audit/factory-runs.tsv");
  if (!fs.existsSync(runsPath)) return [];
  const rawLines = fs.readFileSync(runsPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
  if (rawLines.length <= 1) return [];
  const header = rawLines[0].split("\t").map((c) => c.trim().toLowerCase());
  const idxTs = header.indexOf("timestamp") >= 0 ? header.indexOf("timestamp") : 0;
  const idxRunId = header.indexOf("run_id") >= 0 ? header.indexOf("run_id") : 1;
  const idxInit = header.indexOf("initiative") >= 0 ? header.indexOf("initiative") : 2;
  const idxStatus = header.indexOf("status") >= 0 ? header.indexOf("status") : 3;
  const idxFix = header.indexOf("fix_cycles") >= 0 ? header.indexOf("fix_cycles") : 7;

  const rows: ParsedRunLogRow[] = [];
  for (const line of rawLines.slice(1)) {
    const cols = line.split("\t");
    const ts = (cols[idxTs] ?? "").trim();
    const tsMs = Date.parse(ts);
    if (!Number.isFinite(tsMs)) continue;
    const status = (cols[idxStatus] ?? "").trim();
    const fixCycles = Number(cols[idxFix] ?? 0);
    rows.push({
      timestamp: ts,
      timestampMs: tsMs,
      runId: (cols[idxRunId] ?? "").trim(),
      initiative: (cols[idxInit] ?? "").trim(),
      status,
      fixCycles: Number.isFinite(fixCycles) ? fixCycles : 0,
    });
  }
  return rows;
}

/**
 * Evaluates adopted improvement specs against post-adoption exposed runs, incident recurrence,
 * and trust ledger outcomes. Strictly advisory: never auto-reverts Git, mutates trust state,
 * or demotes autonomy rungs. Defaults to `unclear` when comparable exposed evidence is missing.
 */
export function evaluateImprovementOutcomes(opts: {
  frameworkRoot: string;
  projectRoot?: string;
  specs: ImprovementSpecSummary[];
  specId?: string;
  minExposedRuns?: number;
  proposeDeprecation?: boolean;
  nextSpecId?: () => string;
}): ImprovementOutcomeReport {
  const fwRoot = path.resolve(opts.frameworkRoot);
  const projectRoot = path.resolve(opts.projectRoot ?? fwRoot);

  const adoptedSpecs = opts.specs.filter((s) => {
    if (opts.specId) {
      return s.id.toLowerCase() === opts.specId.trim().toLowerCase() || s.slug.toLowerCase() === opts.specId.trim().toLowerCase();
    }
    return s.bucket === "adopted";
  });

  const trustEntries = readTrustOutcomes(projectRoot);
  const runRows = readFactoryRunLogRows(projectRoot);
  const incidents = readIncidents(projectRoot);

  const existingSupersedes = new Set(
    opts.specs
      .filter((s) => s.bucket === "proposals" && s.changeKind === "deprecate" && s.supersedes)
      .map((s) => s.supersedes!.toUpperCase()),
  );

  const outcomes: ImprovementOutcomeEvaluation[] = [];
  const counts: Record<OutcomeVerdict, number> = {
    helped: 0,
    "no-effect": 0,
    regressed: 0,
    unclear: 0,
  };

  for (const spec of adoptedSpecs) {
    const minExposedRuns = Math.max(
      1,
      Math.floor(opts.minExposedRuns ?? spec.successMetric?.min_runs ?? 3),
    );
    const matchingTrust = trustEntries.filter(
      (t) => t.initiative_id.toLowerCase() === spec.id.toLowerCase() || (spec.mergeSha && t.commit_sha === spec.mergeSha),
    );
    const mergedTrust = matchingTrust.find((t) => t.outcome === "merged");
    const adoptedAt = spec.adoptedAt ?? mergedTrust?.timestamp ?? null;
    const mergeSha = spec.mergeSha ?? mergedTrust?.commit_sha ?? null;
    const trustRevertsOrDefects = matchingTrust.filter(
      (t) => t.outcome === "reverted" || t.outcome === "escaped_defect",
    ).length;

    const sourceFingerprints = spec.sourceFingerprints ?? [];
    const adoptedMs = adoptedAt ? Date.parse(adoptedAt) : NaN;

    // Exclude NO_CHANGE runs: elapsed days with zero actual executions provide zero evidence.
    const activeRuns = runRows.filter((r) => r.status !== "NO_CHANGE");
    const preRuns = Number.isFinite(adoptedMs) ? activeRuns.filter((r) => r.timestampMs < adoptedMs) : [];
    const postRuns = Number.isFinite(adoptedMs) ? activeRuns.filter((r) => r.timestampMs >= adoptedMs) : [];

    let postFpHits = 0;
    let postFpDistinctRuns = 0;
    if (sourceFingerprints.length > 0 && Number.isFinite(adoptedMs)) {
      const fpSet = new Set(sourceFingerprints);
      const matched = incidents.filter((inc) => {
        const ms = Date.parse(inc.timestamp);
        return fpSet.has(inc.fp) && Number.isFinite(ms) && ms >= adoptedMs;
      });
      postFpHits = matched.length;
      postFpDistinctRuns = new Set(matched.map((m) => m.run_id.trim() || "unknown-run")).size;
    }

    let verdict: OutcomeVerdict = "unclear";
    let reason = "";
    let recommendedAction: ImprovementOutcomeEvaluation["recommendedAction"] = "monitor";

    if (trustRevertsOrDefects > 0) {
      verdict = "regressed";
      reason = `${trustRevertsOrDefects} trust-ledger revert/escaped-defect event(s) tied to ${spec.id}.`;
      recommendedAction = "review_for_deprecation";
    } else if (!adoptedAt || !Number.isFinite(adoptedMs)) {
      verdict = "unclear";
      reason = "Missing adoption timestamp (`adopted_at` frontmatter or merged trust-ledger entry); cannot compare pre/post runs.";
      recommendedAction = "monitor";
    } else if (postRuns.length < minExposedRuns) {
      verdict = "unclear";
      reason = `Insufficient exposed post-adoption runs (${postRuns.length}/${minExposedRuns} active runs since ${adoptedAt}).`;
      recommendedAction = "monitor";
    } else if (sourceFingerprints.length > 0) {
      if (postFpHits === 0) {
        verdict = "helped";
        reason = `None of the ${sourceFingerprints.length} source incident fingerprint(s) recurred across ${postRuns.length} exposed post-adoption run(s).`;
        recommendedAction = "keep";
      } else if (postFpDistinctRuns >= 2) {
        verdict = "no-effect";
        reason = `Source incident fingerprint(s) recurred in ${postFpDistinctRuns} distinct post-adoption runs (${postFpHits} events across ${postRuns.length} runs).`;
        recommendedAction = "review_for_deprecation";
      } else {
        verdict = "unclear";
        reason = `Source fingerprint appeared once after adoption (${postFpHits} event across ${postRuns.length} runs); gather more exposed runs before judging.`;
        recommendedAction = "monitor";
      }
    } else if (spec.successMetric?.kind === "retro_metric" && preRuns.length >= minExposedRuns) {
      const preAvgFix = preRuns.reduce((s, r) => s + r.fixCycles, 0) / preRuns.length;
      const postAvgFix = postRuns.reduce((s, r) => s + r.fixCycles, 0) / postRuns.length;
      if (preAvgFix > 0 && postAvgFix <= preAvgFix * 0.8) {
        verdict = "helped";
        reason = `Mean fix_cycles improved from ${preAvgFix.toFixed(2)} (${preRuns.length} pre-runs) to ${postAvgFix.toFixed(2)} (${postRuns.length} post-runs).`;
        recommendedAction = "keep";
      } else if (postAvgFix > Math.max(0.5, preAvgFix * 1.2)) {
        verdict = "regressed";
        reason = `Mean fix_cycles worsened from ${preAvgFix.toFixed(2)} (${preRuns.length} pre-runs) to ${postAvgFix.toFixed(2)} (${postRuns.length} post-runs).`;
        recommendedAction = "review_for_deprecation";
      } else {
        verdict = "no-effect";
        reason = `Mean fix_cycles stayed flat (${preAvgFix.toFixed(2)} -> ${postAvgFix.toFixed(2)} across ${postRuns.length} post-runs).`;
        recommendedAction = "review_for_deprecation";
      }
    } else {
      verdict = "unclear";
      reason = `No source_fingerprints or comparable pre/post success_metric baseline (${preRuns.length} pre, ${postRuns.length} post exposed runs).`;
      recommendedAction = "monitor";
    }

    let deprecationProposalPath: string | undefined;
    if (
      opts.proposeDeprecation &&
      recommendedAction === "review_for_deprecation" &&
      !existingSupersedes.has(spec.id.toUpperCase())
    ) {
      const newId = opts.nextSpecId ? opts.nextSpecId() : `${spec.id}-DEP`;
      const slug = `deprecate-${spec.slug}`.slice(0, 64);
      const relPath = `improvements/proposals/${newId}-${slug}.md`;
      const fullPath = path.join(fwRoot, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      const content = `---
id: ${newId}
slug: ${slug}
title: ${JSON.stringify(`Review / Deprecate ${spec.id}: ${spec.title}`)}
origin: outcome-check
layer: ${spec.layer}
status: proposed
change_kind: deprecate
supersedes: ${JSON.stringify(spec.id)}
verification_profile: full
created_at: ${JSON.stringify(new Date().toISOString())}
---

# ${newId}: Review / Deprecate ${spec.id} (${spec.title})

> **Human-Reviewable Advisory Proposal** generated by \`evolve outcomes --propose-deprecate\`. Never auto-reverts Git or mutates trust calibration.

## Outcome Evidence
- **Target Spec:** \`${spec.id}\` (\`${spec.filePath}\`)
- **Adopted At:** ${adoptedAt ?? "unknown"}
- **Verdict:** \`${verdict}\`
- **Exposed Post-Adoption Runs:** ${postRuns.length} (min required: ${minExposedRuns})
- **Summary:** ${reason}

## Next Step
Inspect the linked runs/incidents and either keep \`${spec.id}\` (reject this proposal) or remove/simplify it via \`bun run evolve apply ${newId}\`.
`;
      fs.writeFileSync(fullPath, content, "utf8");
      existingSupersedes.add(spec.id.toUpperCase());
      deprecationProposalPath = relPath;
    }

    counts[verdict]++;
    outcomes.push({
      id: spec.id,
      slug: spec.slug,
      title: spec.title,
      adoptedAt,
      mergeSha,
      verdict,
      reason,
      exposedPostRuns: postRuns.length,
      preRuns: preRuns.length,
      minExposedRuns,
      sourceFingerprints,
      postFingerprintHits: postFpHits,
      postFingerprintDistinctRuns: postFpDistinctRuns,
      trustRevertsOrDefects,
      recommendedAction,
      deprecationProposalPath,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    frameworkRoot: fwRoot,
    projectRoot,
    evaluatedCount: outcomes.length,
    counts,
    outcomes,
  };
}
