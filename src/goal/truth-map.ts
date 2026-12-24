import fs from "node:fs";
import { RunError } from "../factory/problems.ts";
import { resolveConfinedNoSymlink } from "./spec.ts";

/**
 * Optional, written by people and read-only for every agent: which screens, routes and selectors there are, which data
 * sources are authoritative, and which source wins when two disagree.
 */
export const TRUTH_MAP = ".sdd/truth-map.md";
/** More than this is not put into a prompt. The agent can read the rest in the file. */
const MAX_INLINE_BYTES = 16 * 1024;

/** The absolute path. Null when there is none. A symlink, or anything else that is no regular file, is an error and not "none". */
export function truthMapFile(baseDir: string): string | null {
  const file = resolveConfinedNoSymlink(baseDir, TRUTH_MAP, "truth map");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new RunError("check-failed", `${TRUTH_MAP} is not a regular file.`);
  return file;
}

/** For the `pointers` of a worker. Call it before the first worker starts: it throws when the file leads somewhere else. */
export const truthMapPointers = (baseDir: string): string[] => (truthMapFile(baseDir) ? [TRUTH_MAP] : []);

/** The text for a prompt, cut at the end of a line when it is long. Empty when there is none. */
export function readTruthMapInline(baseDir: string, maxBytes = MAX_INLINE_BYTES): string {
  const file = truthMapFile(baseDir);
  if (!file) return "";
  const content = fs.readFileSync(file);
  if (content.length <= maxBytes) return content.toString("utf8");
  const head = content.subarray(0, maxBytes);
  const lineEnd = head.lastIndexOf(0x0a);
  // Without a line end the cut can be inside a character, which decodes to a replacement character
  const shown = lineEnd > 0 ? head.subarray(0, lineEnd).toString("utf8") : head.toString("utf8").replace(/\ufffd+$/, "");
  return `${shown}\n\n[Cut here: ${Buffer.byteLength(shown)} of ${content.length} bytes. Read the rest in ${TRUTH_MAP}.]`;
}
