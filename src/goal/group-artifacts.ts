import { RunError } from "../factory/problems.ts";
import { type ContainedExecutionContext, isolationIdentityOf } from "../sandbox/contained.ts";
import { isArtifactOnlyEngine, readVerifiedGroupArtifact, SELF_ARTIFACT_KEY, transferGroupArtifact, type VerifiedGroupArtifact } from "./engines/artifacts.ts";
import { codeNodeInputIdentity, computeCodeNodeEnvDigest } from "./engines/code-node.ts";
import { pocInputIdentity, type UpstreamArtifact } from "./engines/poc.ts";
import { artifactDigestsOf, type GoalStore } from "./store.ts";
import type { GoalGroupRecord, GoalGroupSpec, GoalRunRecord } from "./types.ts";

/**
 * What the coordinator and Mode A share about the groups that only leave an artifact (`code-node`, `poc`): when one that was
 * made before still counts, and how the groups after it get it. The database says which bytes were made. What is in the
 * goal's state folder counts only while it is exactly that.
 */

type RunKey = Pick<GoalRunRecord, "runId" | "planRevision">;

/** Where the commands of a goal run now. Null and left out: on this computer. */
export type WhereItRuns = ContainedExecutionContext | null | undefined;

/** Digest of what the group would work with now, on a commit with this tree. */
export const artifactInputIdentity = (group: GoalGroupSpec, groupHash: string, baseTreeSha: string, contained: WhereItRuns): string =>
  group.engine === "code-node"
    ? codeNodeInputIdentity(baseTreeSha, computeCodeNodeEnvDigest(group.code_node?.allow_env, group.code_node?.env_values), groupHash, isolationIdentityOf(contained))
    : pocInputIdentity(baseTreeSha, groupHash, isolationIdentityOf(contained));

/** The artifact of a group that is completed under the plan of `row`, read anew each time. */
export function savedArtifactOf(store: GoalStore, row: GoalGroupRecord | null | undefined): VerifiedGroupArtifact {
  if (row?.status !== "completed" || !isArtifactOnlyEngine(row.engine)) return { ok: false, reason: "The group has not left one yet." };
  const expectedSha256 = artifactDigestsOf(row)?.[SELF_ARTIFACT_KEY];
  if (!expectedSha256) return { ok: false, reason: "The goal's database does not say what it was." };
  return readVerifiedGroupArtifact({ stateDir: store.stateDir, runId: row.runId, planRevision: row.planRevision, groupId: row.groupId, expectedSha256 });
}

/** The same, and also whether it was made from what the group would work with now: that tree, that definition and the environment as it is. */
export function currentArtifactOf(store: GoalStore, group: GoalGroupSpec, row: GoalGroupRecord | null | undefined, contained: WhereItRuns): VerifiedGroupArtifact {
  const artifact = savedArtifactOf(store, row);
  if (!artifact.ok || !row) return artifact;
  const { baseTreeSha, inputIdentitySha } = artifact.meta;
  if (baseTreeSha === row.treeSha && inputIdentitySha === artifactInputIdentity(group, row.groupHash, baseTreeSha, contained)) return artifact;
  return { ok: false, reason: "It was made from something else than the group would work with now." };
}

/** The same for who cannot go on without it. */
export function requireArtifactOf(store: GoalStore, { runId, planRevision }: RunKey, groupId: string): Extract<VerifiedGroupArtifact, { ok: true }> {
  const artifact = savedArtifactOf(store, store.getGroup(runId, planRevision, groupId));
  if (!artifact.ok) throw new RunError("check-failed", `The artifact of group '${groupId}' cannot be used: ${artifact.reason} Resume to have it made again.`);
  return artifact;
}

/** What a group is given to read of the groups before it, each artifact once. Throws when one is not there or is not what was made. */
export function upstreamArtifactsOf(store: GoalStore, run: RunKey, group: GoalGroupSpec, groups: GoalGroupSpec[]): UpstreamArtifact[] {
  const refs = new Map<string, string[]>();
  for (const { from, ref, reason } of group.depends_on ?? []) {
    const producer = groups.find((g) => g.id === from);
    if (reason === "artifact" && producer && isArtifactOnlyEngine(producer.engine)) refs.set(from, [...(refs.get(from) ?? []), ref]);
  }
  return [...refs].map(([groupId, names]) => ({ groupId, ref: [...new Set(names)].join(", "), content: requireArtifactOf(store, run, groupId).content }));
}

/**
 * Whether what `prior` left is what the group would leave now: the same bytes, made from the same tree, the same values of
 * the environment and the same definition. An artifact of an earlier revision of the plan is taken along to the one of `run`.
 */
export function reuseArtifact(store: GoalStore, run: RunKey, group: GoalGroupSpec, prior: GoalGroupRecord, baseTreeSha: string, contained: WhereItRuns): { ok: true } | { ok: false; reason: string } {
  const expectedSha256 = artifactDigestsOf(prior)?.[SELF_ARTIFACT_KEY];
  if (!expectedSha256) return { ok: false, reason: "The goal's database does not say what it was." };
  const expected = {
    stateDir: store.stateDir, runId: run.runId, groupId: group.id, expectedSha256, expectedBaseTreeSha: baseTreeSha, expectedInputIdentitySha: artifactInputIdentity(group, prior.groupHash, baseTreeSha, contained),
  };
  return prior.planRevision === run.planRevision
    ? readVerifiedGroupArtifact({ ...expected, planRevision: run.planRevision })
    : transferGroupArtifact({ ...expected, fromPlanRevision: prior.planRevision, toPlanRevision: run.planRevision });
}
