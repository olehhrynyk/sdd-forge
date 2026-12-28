import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../../factory/concurrency.ts";
import { RunError } from "../../factory/problems.ts";
import { resolveConfinedNoSymlink, sha256Text } from "../spec.ts";
import type { GoalGroupEngine } from "../types.ts";
import type { FactoryEngineRunResult } from "./factory.ts";

/** Groups of these engines never commit code. What they leave is one document in the goal's state folder. */
export const isArtifactOnlyEngine = (engine: GoalGroupEngine): boolean => engine === "code-node" || engine === "poc";

/** The key in `artifactDigestsJson` for a group's own artifact, whether or not another group depends on it. The keys of edges have a ':', so none is the same. */
export const SELF_ARTIFACT_KEY = "__self__";

export type ArtifactFormat = "json" | "markdown";
export const DEFAULT_ARTIFACT_BYTES = 65_536;
export const MAX_ARTIFACT_BYTES = 262_144;
/** The largest size that an artifact may have. Whatever is asked for, the hard cap stays. */
export const artifactByteLimit = (asked?: number): number => Math.min(asked ?? DEFAULT_ARTIFACT_BYTES, MAX_ARTIFACT_BYTES);

export interface GroupArtifactMeta {
  schema_version: 1;
  runId: string;
  planRevision: number;
  groupId: string;
  engine: GoalGroupEngine;
  format: ArtifactFormat;
  /** Of the bytes on disk. */
  sha256: string;
  bytes: number;
  baseSha: string;
  baseTreeSha: string;
  groupHash: string;
  /** Digest of everything the artifact was made from. */
  inputIdentitySha: string;
  /** Of the container that made it. Left out: it was made on this computer. */
  isolationIdentity?: string;
  createdAt: string;
}

export interface SavedGroupArtifact {
  artifactPath: string;
  metaPath: string;
  sha256: string;
  bytes: number;
  format: ArtifactFormat;
}

/** What `code-node` and `poc` return. The three fields are there when the status is `READY_FOR_VERIFICATION`. */
export type ArtifactEngineRunResult = FactoryEngineRunResult & { artifactPath?: string; artifactSha256?: string; inputIdentitySha?: string };

const ARTIFACTS = "artifacts";
/** The meta file is a few hundred bytes. */
const MAX_META_BYTES = 16_384;

/** The same name for the same text, and another one for another text also when both have characters that no file name may have. */
function inName(text: string): string {
  const safe = text.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 100);
  return safe === text ? safe : `${safe}-${sha256Text(text).slice(0, 8)}`;
}

const stemOf = (runId: string, planRevision: number, groupId: string): string => `${inName(runId)}-r${planRevision}-${inName(groupId)}`;

export const artifactFilename = (runId: string, planRevision: number, groupId: string, format: ArtifactFormat): string =>
  `${stemOf(runId, planRevision, groupId)}.${format === "json" ? "json" : "md"}`;

/** Does not depend on the format, so a reader finds the format in it. */
export const artifactMetaFilename = (runId: string, planRevision: number, groupId: string): string => `${stemOf(runId, planRevision, groupId)}.meta.json`;

const confined = (stateDir: string, name: string): string => resolveConfinedNoSymlink(stateDir, `${ARTIFACTS}/${name}`, "group artifact");

// An OSC sequence without its end stays as text: it would take everything after it along
const ANSI_RE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
/** Not tab, line feed and carriage return. The last two ranges turn the direction of text around. */
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;
export const sanitizeArtifactText = (text: string): string => text.replace(/^﻿/, "").replace(ANSI_RE, "").replace(CONTROL_RE, "");

const refuse = (message: string): never => {
  throw new RunError("check-failed", message);
};

function writeArtifact(stateDir: string, content: string, meta: GroupArtifactMeta): SavedGroupArtifact {
  const { runId, planRevision, groupId, format, sha256, bytes } = meta;
  const artifactPath = confined(stateDir, artifactFilename(runId, planRevision, groupId, format));
  const metaPath = confined(stateDir, artifactMetaFilename(runId, planRevision, groupId));
  // The meta file last: after a crash in between the digests differ, and a reader refuses the artifact
  atomicWriteFileSync(artifactPath, content);
  atomicWriteFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  return { artifactPath, metaPath, sha256, bytes, format };
}

/** Throws a `RunError` when the content is too large, or no JSON although it should be. Nothing is cut off. */
export function saveGroupArtifact(opts: {
  stateDir: string;
  runId: string;
  planRevision: number;
  groupId: string;
  engine: GoalGroupEngine;
  format: ArtifactFormat;
  content: string;
  baseSha: string;
  baseTreeSha: string;
  groupHash: string;
  inputIdentitySha: string;
  isolationIdentity?: string;
  maxOutputBytes?: number;
}): SavedGroupArtifact {
  const { stateDir, content: raw, maxOutputBytes, ...facts } = opts;
  // Through bytes once, so that the digest is that of what a reader will find
  const data = Buffer.from(sanitizeArtifactText(raw), "utf8");
  const limit = artifactByteLimit(maxOutputBytes);
  if (data.length > limit) refuse(`The artifact of group '${opts.groupId}' has ${data.length} bytes, more than the ${limit} that are allowed.`);
  const content = data.toString("utf8");
  if (opts.format === "json") {
    try {
      JSON.parse(content);
    } catch (err) {
      refuse(`The artifact of group '${opts.groupId}' is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return writeArtifact(stateDir, content, { schema_version: 1, ...facts, sha256: sha256Text(content), bytes: data.length, createdAt: new Date().toISOString() });
}

function readRegularFile(file: string, maxBytes: number): Buffer {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return refuse(`'${path.basename(file)}' does not exist.`);
  if (!stat.isFile()) return refuse(`'${path.basename(file)}' is not a regular file.`);
  if (stat.size > maxBytes) return refuse(`'${path.basename(file)}' has ${stat.size} bytes, more than the ${maxBytes} that are allowed.`);
  return fs.readFileSync(file);
}

export type VerifiedGroupArtifact = { ok: true; content: string; meta: GroupArtifactMeta; artifactPath: string } | { ok: false; reason: string };

/** Reads an artifact only when it still is what was saved, for the same group, and made from what the caller expects. */
export function readVerifiedGroupArtifact(opts: {
  stateDir: string;
  runId: string;
  planRevision: number;
  groupId: string;
  expectedSha256?: string;
  expectedBaseTreeSha?: string;
  expectedInputIdentitySha?: string;
}): VerifiedGroupArtifact {
  const { stateDir, runId, planRevision, groupId } = opts;
  try {
    const parsed: unknown = JSON.parse(readRegularFile(confined(stateDir, artifactMetaFilename(runId, planRevision, groupId)), MAX_META_BYTES).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) return { ok: false, reason: "The meta file of the artifact is not an object." };
    const meta = parsed as GroupArtifactMeta;
    if (meta.schema_version !== 1 || (meta.format !== "json" && meta.format !== "markdown")) return { ok: false, reason: "The meta file of the artifact has an unknown format." };
    if (meta.runId !== runId || meta.planRevision !== planRevision || meta.groupId !== groupId) return { ok: false, reason: `The artifact belongs to group '${meta.groupId}' of run '${meta.runId}', revision ${meta.planRevision}.` };
    const artifactPath = confined(stateDir, artifactFilename(runId, planRevision, groupId, meta.format));
    const data = readRegularFile(artifactPath, MAX_ARTIFACT_BYTES);
    const sha256 = new Bun.CryptoHasher("sha256").update(data).digest("hex");
    const expected: Array<[what: string, found: string, wanted: string | undefined]> = [
      ["SHA-256 (meta file)", sha256, String(meta.sha256)],
      ["SHA-256", sha256, opts.expectedSha256],
      ["base tree", meta.baseTreeSha, opts.expectedBaseTreeSha],
      ["input identity", meta.inputIdentitySha, opts.expectedInputIdentitySha],
    ];
    const wrong = expected.find(([, found, wanted]) => wanted !== undefined && found !== wanted);
    if (wrong) return { ok: false, reason: `The ${wrong[0]} of the artifact is '${wrong[1]}', not the expected '${wrong[2]}'.` };
    return { ok: true, content: data.toString("utf8"), meta, artifactPath };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Takes a verified artifact along to another plan revision. The old one stays where it is. */
export function transferGroupArtifact(opts: {
  stateDir: string;
  runId: string;
  fromPlanRevision: number;
  toPlanRevision: number;
  groupId: string;
  expectedSha256: string;
  expectedBaseTreeSha?: string;
  expectedInputIdentitySha?: string;
}): ({ ok: true } & SavedGroupArtifact) | { ok: false; reason: string } {
  const { fromPlanRevision, toPlanRevision, ...rest } = opts;
  const source = readVerifiedGroupArtifact({ ...rest, planRevision: fromPlanRevision });
  if (!source.ok) return source;
  try {
    return { ok: true, ...writeArtifact(opts.stateDir, source.content, { ...source.meta, planRevision: toPlanRevision }) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

// --- The observer's hint ----------------------------------------------------------------------------------------------

const HINT_ENVELOPE = "SDD_OBSERVER_HINT_V1:";

/** One text for the `hint` column of the database. Without lenses it is the hint itself, as it always was. */
export function encodeObserverHint(hint: string | undefined, lenses: string[] = []): string | undefined {
  // An agent wrote the hint. One that looks like an envelope must not attach lenses by itself
  if (lenses.length === 0 && !hint?.startsWith(HINT_ENVELOPE)) return hint;
  return HINT_ENVELOPE + JSON.stringify({ hint: hint ?? "", lenses: [...new Set(lenses)] });
}

export function decodeObserverHint(raw: string | null | undefined): { hint?: string; lenses: string[] } {
  if (!raw) return { lenses: [] };
  if (!raw.startsWith(HINT_ENVELOPE)) return { hint: raw, lenses: [] };
  try {
    const { hint, lenses } = JSON.parse(raw.slice(HINT_ENVELOPE.length)) as { hint?: unknown; lenses?: unknown };
    if (typeof hint !== "string" || !Array.isArray(lenses) || lenses.some((id) => typeof id !== "string")) return { hint: raw, lenses: [] };
    return { ...(hint ? { hint } : {}), lenses: [...new Set(lenses as string[])] };
  } catch {
    return { hint: raw, lenses: [] };
  }
}
