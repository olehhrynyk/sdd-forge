import fs from "node:fs";
import path from "node:path";
import { readableGoals, readProjectGoals } from "../goal/scorecard.ts";
import { PREVENTABLE_AT, type PreventableAt, ROOT_CAUSE_CATEGORIES, type RootCauseCategory } from "../goal/types.ts";
import { GARDEN_RULES_DIR, type RuleHit } from "./garden-rules.ts";
import { refuseAgentWrite, writeConfinedFileAtomic } from "./safe-write.ts";

/**
 * `sdd factory garden --propose-rules`: what reviewers found again and again in the goals of a project becomes a draft of a
 * rule, which a person completes. A finding is text of an agent or of the project. None of it gets into a draft: that has
 * only words of the lists in types.ts, numbers, and a hash.
 */

/** Never read as rules: those are in `GARDEN_RULES_DIR`. */
export const GARDEN_PROPOSALS_DIR = ".sdd/audit/garden-rule-proposals";
const MIN_RUNS = 2;
/** From this many files on, a rule that is there already is broken by habit. Then it takes one cleanup, and no second rule. */
const CLEANUP_FROM_FILES = 3;
const CLEANUP_MAX_FILES = 20;
const MAX_PROPOSALS = 20;

export interface RuleProposal {
  ruleId: string;
  rootCauseCategory: RootCauseCategory;
  preventableAt: PreventableAt;
  fingerprint: string;
  runs: number;
  findings: number;
  path: string;
  /** False: it was there already, and somebody may have begun to fill it in. */
  written: boolean;
}
export interface CleanupSuggestion {
  ruleId: string;
  files: number;
  task: string;
}

const FINGERPRINT_RE = /^[0-9a-f]{16,64}$/;

/** The kinds of findings that more than one run had. */
function recurringFindings(rootDir: string, projectId: string): Array<Omit<RuleProposal, "path" | "written">> {
  const classes = new Map<string, { rootCauseCategory: RootCauseCategory; preventableAt: PreventableAt; fingerprint: string; runs: Set<string>; findings: number }>();
  for (const { goalId, read } of readableGoals(readProjectGoals(rootDir, projectId))) {
    for (const finding of read.provisionalFindings) {
      const rootCauseCategory = ROOT_CAUSE_CATEGORIES.find((word) => word === finding.rootCauseCategory);
      const preventableAt = PREVENTABLE_AT.find((word) => word === finding.preventableAt);
      const fingerprint = [finding.rootCauseFingerprint, finding.fingerprint].find((hash) => typeof hash === "string" && FINGERPRINT_RE.test(hash));
      if (!rootCauseCategory || !preventableAt || !fingerprint) continue; // Nobody can tell what it is about, and it may be somebody's text
      const key = [rootCauseCategory, preventableAt, fingerprint].join("|");
      const known = classes.get(key) ?? { rootCauseCategory, preventableAt, fingerprint, runs: new Set<string>(), findings: 0 };
      known.runs.add(JSON.stringify([goalId, finding.runId]));
      known.findings++;
      classes.set(key, known);
    }
  }
  return [...classes.values()]
    .filter(({ runs }) => runs.size >= MIN_RUNS)
    .map(({ runs, ...found }) => ({ ...found, runs: runs.size, ruleId: `recurring-${found.rootCauseCategory}-${found.preventableAt}-${found.fingerprint.slice(0, 16)}` }))
    .sort((a, b) => b.runs - a.runs || b.findings - a.findings || a.ruleId.localeCompare(b.ruleId))
    .slice(0, MAX_PROPOSALS);
}

const draftOf = ({ ruleId, rootCauseCategory, preventableAt, fingerprint, runs, findings }: Omit<RuleProposal, "path" | "written">): string => `# A draft by 'sdd factory garden --propose-rules'. It does nothing until a person completes it:
#   1. See what it is about: sdd goal dossier <goal>, and the findings with this root cause.
#   2. Fill in 'match' with exactly one of these:
#        match: { regex: 'console\\.log', in: code }        # in: code | comments | raw
#        match: { ast_grep: { language: typescript, pattern: 'console.log($A)' } }
#   3. Say in 'message' and 'fix' what is wrong and what to do, and narrow 'paths'.
#   4. Set 'status: active', and move the file to ${GARDEN_RULES_DIR}/${ruleId}.yaml. To rename it, change 'id' too.
# If no pattern can find it, delete this file.
#
# Counted in the databases of goals. Text of findings was left out on purpose.
#   root cause: ${rootCauseCategory}
#   preventable at: ${preventableAt}
#   fingerprint: ${fingerprint}
#   runs: ${runs}
#   findings: ${findings}
version: 1
id: ${ruleId}
status: draft
severity: medium
message: "Recurring review finding: ${rootCauseCategory}, preventable at ${preventableAt}"
fix: "Say here what to do instead."
paths: ["src/**/*"]
match: {}
`;

const PROPOSALS_GITIGNORE_MARKER = "# Drafts of 'sdd factory garden --propose-rules' are for the person on this computer\n";

/** Writes one draft for each kind of finding that came back in another run. Reads the databases of the goals, and changes nothing there. */
export function proposeGardenRules(rootDir: string, projectId: string, env: Record<string, string | undefined> = process.env): RuleProposal[] {
  const label = "--propose-rules";
  refuseAgentWrite(label, env);
  const found = recurringFindings(rootDir, projectId);
  if (found.length > 0) {
    writeConfinedFileAtomic({
      rootDir,
      relPath: `${GARDEN_PROPOSALS_DIR}/.gitignore`,
      content: `${PROPOSALS_GITIGNORE_MARKER}*\n`,
      label,
      forbidAgent: true,
      ownMarker: PROPOSALS_GITIGNORE_MARKER,
      env,
    });
  }
  return found.map((proposal) => {
    const name = `${proposal.ruleId}.yaml`;
    const isThere = fs.lstatSync(path.join(rootDir, GARDEN_PROPOSALS_DIR, name), { throwIfNoEntry: false }) !== undefined;
    return {
      ...proposal,
      path: isThere
        ? `${GARDEN_PROPOSALS_DIR}/${name}`
        : writeConfinedFileAtomic({
            rootDir,
            relPath: `${GARDEN_PROPOSALS_DIR}/${name}`,
            content: draftOf(proposal),
            label,
            forbidAgent: true,
            createOnly: true,
            env,
          }),
      written: !isThere,
    };
  });
}

/** One bounded task for each rule that many files break. */
export function suggestCleanups(hits: RuleHit[]): CleanupSuggestion[] {
  return [...Map.groupBy(hits, (hit) => hit.ruleId)]
    .map(([ruleId, of]) => ({ ruleId, files: new Set(of.map((hit) => hit.rel)).size }))
    .filter(({ files }) => files >= CLEANUP_FROM_FILES)
    .sort((a, b) => b.files - a.files || a.ruleId.localeCompare(b.ruleId))
    .map(({ ruleId, files }) => ({ ruleId, files, task: `Clean up '${ruleId}' in one change of at most ${Math.min(files, CLEANUP_MAX_FILES)} file(s). The rule is there already, so no new one is needed.` }));
}
