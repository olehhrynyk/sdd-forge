import type { ContainerOwner, SandboxCapabilitiesReport, SandboxRuntimeMode } from "./runner.ts";

/**
 * What this program and `assets/sandbox/sdd-remote-helper.ts` on another computer say to each other, over the input and output
 * of one ssh connection. A request is one line of JSON, and for `run` an archive after it. The answer consists of frames: a
 * line of JSON, and as many bytes after it as its `n` says. Nothing of a request is ever in the command line of ssh, so
 * there is no shell that could take a part of it for a command. Whoever reads looks at everything strictly.
 */

export const REMOTE_PROTOCOL = 1;
export const MAX_REQUEST_LINE = 8 * 1024 * 1024;
export const MAX_FRAME_LINE = 1024 * 1024;
/** Of one frame with output. */
export const MAX_OUTPUT_FRAME = 256 * 1024;
/** Of the list of symlinks, and of the log of the egress filter. */
export const MAX_SIDE_BYTES = 8 * 1024 * 1024;
export const MAX_REMOTE_ENTRIES = 300_000;
/** An archive is larger than what is in it: a header for each file, and its end filled up. */
export const archiveLimit = (maxBytes: number): number => maxBytes + (MAX_REMOTE_ENTRIES + 2) * 1024;

type Engine = "docker" | "podman";
interface EngineRequest {
  v: typeof REMOTE_PROTOCOL;
  engine: Engine;
}
export interface RemoteProbeRequest extends EngineRequest {
  action: "probe";
  runtime: SandboxRuntimeMode;
  image: string;
  playwrightImage: string | null;
  /** Programs that the image should have. */
  programs: string[];
}
export interface RemoteRunRequest extends EngineRequest {
  action: "run";
  runtime: SandboxRuntimeMode;
  imageId: string;
  /** Of the container, and of the folder for it in `stageRoot`. */
  name: string;
  stageRoot: string;
  owner: ContainerOwner;
  labels: { goal?: string; run?: string };
  argv: string[];
  cwd: string;
  readOnly: boolean;
  /** Written to a file that only one user can read there, and deleted afterwards. */
  env: Record<string, string>;
  network: "none" | "egress-proxy";
  allowDomains: string[];
  memory: string | null;
  cpus: string | null;
  pidsLimit: number | null;
  timeoutMs: number;
  /** `m0`, `m1`, ... in the archive, and where each is in the container. */
  mounts: Array<{ to: string; readOnly: boolean }>;
  /** Files in `work` that are newer than what the work began from. Older versions of the others are in `base` of the archive. */
  addedSinceBase: string[];
  maxTransferBytes: number;
  payloadBytes: number;
}
export interface RemoteRemoveRequest extends EngineRequest {
  action: "exec-remove";
  name: string;
  stageRoot: string;
}
export interface RemoteReapRequest extends EngineRequest {
  action: "reap";
  stageRoot: string;
  /** Left out: only says what is there. Whether the program that started a container still lives, only its own computer knows. */
  remove?: string[];
}
export type RemoteRequest = RemoteProbeRequest | RemoteRunRequest | RemoteRemoveRequest | RemoteReapRequest;

export interface RemoteProbeAnswer {
  t: "probe";
  v: number;
  capabilities: SandboxCapabilitiesReport;
  playwrightImageId: string | null;
  /** By the name of the program. */
  programs: Record<string, { ok: boolean; said: string }>;
  hasGit: boolean;
  /** Why no container can be started as the user of the connection. */
  userProblem: string | null;
}
export interface RemoteLeftover {
  name: string;
  owner: ContainerOwner;
}
export type RemoteFrame =
  | RemoteProbeAnswer
  | { t: "removed"; names: string[] }
  | { t: "left"; containers: RemoteLeftover[] }
  | { t: "started" }
  | { t: "out"; s: "stdout" | "stderr"; n: number }
  /** `removed`: the container is surely gone. Without that nothing of it is sent. */
  | { t: "exit"; code: number; why: "exit" | "timeout" | "abort"; removed: boolean }
  | { t: "links"; n: number }
  | { t: "audit"; n: number }
  | { t: "tree"; n: number }
  /** The command left something that cannot be sent back, so nothing is. */
  | { t: "refused"; reason: string }
  /** Nothing was started. */
  | { t: "error"; message: string }
  | { t: "end" };

export function encodeFrame(frame: RemoteFrame, bytes?: Uint8Array): Buffer {
  const line = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
  return bytes ? Buffer.concat([line, bytes]) : line;
}

/** Cuts a stream into frames. Throws for one that nobody has agreed on, and then nothing after it can be believed. */
export class FrameReader {
  private rest: Buffer[] = [];
  private bytes = 0;
  private pending: (RemoteFrame & { n: number }) | null = null;

  constructor(private readonly maxTreeBytes: number, private readonly onFrame: (frame: RemoteFrame, data: Buffer) => void) {}

  push(chunk: Uint8Array): void {
    this.rest.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    this.bytes += chunk.byteLength;
    for (;;) {
      if (this.pending) {
        if (this.bytes < this.pending.n) return;
        const frame = this.pending;
        this.pending = null;
        this.onFrame(frame, this.take(frame.n));
        continue;
      }
      const all = this.whole();
      const end = all.indexOf(0x0a);
      if (end > MAX_FRAME_LINE || (end === -1 && all.length > MAX_FRAME_LINE)) throw new Error("it sent a line that is too long");
      if (end === -1) return;
      const frame = this.parse(this.take(end + 1).toString("utf8"));
      if ("n" in frame) this.pending = frame;
      else this.onFrame(frame, Buffer.alloc(0));
    }
  }
  private whole(): Buffer {
    if (this.rest.length !== 1) this.rest = [Buffer.concat(this.rest)];
    return this.rest[0];
  }
  private take(count: number): Buffer {
    const all = this.whole();
    this.rest = [all.subarray(count)];
    this.bytes -= count;
    return all.subarray(0, count);
  }
  private parse(line: string): RemoteFrame {
    const limits: Record<string, number> = { out: MAX_OUTPUT_FRAME, links: MAX_SIDE_BYTES, audit: MAX_SIDE_BYTES, tree: this.maxTreeBytes };
    let frame: { t?: unknown; n?: unknown } | null = null;
    try {
      frame = JSON.parse(line) as { t?: unknown; n?: unknown } | null;
    } catch {
      // Reported below
    }
    const type = typeof frame === "object" && frame !== null && typeof frame.t === "string" ? frame.t : null;
    if (type === null || !["probe", "removed", "left", "started", "out", "exit", "links", "audit", "tree", "refused", "error", "end"].includes(type)) throw new Error(`it sent something that is no answer (${line.slice(0, 200).trim()})`);
    if (Object.hasOwn(limits, type)) {
      const n = frame!.n;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > limits[type]) throw new Error(`it wants to send ${String(n)} bytes of '${type}', more than are allowed`);
    } else if (frame!.n !== undefined) throw new Error(`it sent '${type}' with a length`);
    return frame as RemoteFrame;
  }
}

// --- What the helper accepts ------------------------------------------------------------------------------------------------------

/** `/var/tmp/sdd-remote`. Without anything that a shell or an engine could read in another way. */
export const REMOTE_PATH_RE = /^\/[a-zA-Z0-9._/-]+$/;
export const isRemotePath = (value: unknown): value is string =>
  typeof value === "string" && REMOTE_PATH_RE.test(value) && !value.split("/").slice(1).some((part) => part === "" || part === "." || part === "..");
const CONTAINER_NAME_RE = /^sdd-sbx-[a-z0-9-]{1,100}$/;
const PROGRAM_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DAY_MS = 86_400_000;
const MAX_TRANSFER = 4 * 1024 ** 3;

/** Reads a request as strictly as if anybody could have sent it. */
export function parseRemoteRequest(line: string): RemoteRequest {
  const wrong = (what: string): never => {
    throw new Error(`The request is not valid: ${what}.`);
  };
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const isText = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");
  const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
  const isWhole = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
  const need = (ok: boolean, what: string): void => void (ok || wrong(what));
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return wrong("it is no JSON");
  }
  if (!isRecord(raw)) return wrong("it is no object");
  const known: Record<RemoteRequest["action"], string[]> = {
    probe: ["runtime", "image", "playwrightImage", "programs"],
    run: ["runtime", "imageId", "name", "stageRoot", "owner", "labels", "argv", "cwd", "readOnly", "env", "network", "allowDomains", "memory", "cpus", "pidsLimit", "timeoutMs", "mounts", "addedSinceBase", "maxTransferBytes", "payloadBytes"],
    "exec-remove": ["name", "stageRoot"],
    reap: ["stageRoot", "remove"],
  };
  const { v, action, engine } = raw;
  need(v === REMOTE_PROTOCOL, `it speaks version ${String(v)} of the protocol, and this helper ${REMOTE_PROTOCOL}. Install the helper of the same sdd`);
  if (typeof action !== "string" || !Object.hasOwn(known, action)) return wrong("action must be probe, run, exec-remove or reap");
  const fields = ["v", "action", "engine", ...known[action as RemoteRequest["action"]]];
  const other = Object.keys(raw).find((key) => !fields.includes(key));
  need(other === undefined, `'${other}' is unknown`);
  need(engine === "docker" || engine === "podman", "engine must be docker or podman");
  const isName = (value: unknown): value is string => typeof value === "string" && CONTAINER_NAME_RE.test(value);
  if (action !== "probe") need(isRemotePath(raw.stageRoot), "stageRoot is no safe path");
  if (action === "probe" || action === "run") need(raw.runtime === "runc" || raw.runtime === "runsc", "runtime must be runc or runsc");
  if (action === "run" || action === "exec-remove") need(isName(raw.name), "name is not that of a container of sdd");
  if (action === "reap") need(raw.remove === undefined || (Array.isArray(raw.remove) && raw.remove.every(isName)), "remove must have names of containers of sdd");
  if (action === "probe") {
    const isImage = (value: unknown) => typeof value === "string" && /^[a-z0-9][\w.\-/:@]*$/i.test(value);
    need(isImage(raw.image) && (raw.playwrightImage === null || isImage(raw.playwrightImage)), "image must be the name of an image");
    need(isTexts(raw.programs) && raw.programs.every((program) => PROGRAM_RE.test(program)), "programs must be names of programs");
  }
  if (action !== "run") return raw as unknown as RemoteRequest;

  const { owner, labels, env, mounts } = raw;
  need(typeof raw.imageId === "string" && /^sha256:[0-9a-f]{64}$/.test(raw.imageId), "imageId must be the id of an image");
  need(isRecord(owner) && isWhole(owner.pid, 1, 2 ** 31) && isText(owner.startTime) && isText(owner.host) && !/[\r\n]/.test(`${owner.startTime}${owner.host}`), "owner must name a program");
  need(isRecord(labels) && Object.entries(labels).every(([key, value]) => ["goal", "run"].includes(key) && isText(value) && !/[\r\n]/.test(value)), "labels has something else than goal and run");
  need(isTexts(raw.argv) && raw.argv.length > 0 && raw.argv[0] !== "", "argv must have a program");
  need(typeof raw.cwd === "string" && (raw.cwd === "/work" || raw.cwd.startsWith("/work/")) && !raw.cwd.split("/").includes("..") && !/[\0\r\n]/.test(raw.cwd), "cwd must be in /work");
  need(typeof raw.readOnly === "boolean", "readOnly must be true or false");
  need(isRecord(env) && Object.entries(env).every(([name, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && isText(value) && !/[\r\n]/.test(value)), "env has something that is no variable of one line");
  need(raw.network === "none" || raw.network === "egress-proxy", "network must be none or egress-proxy");
  need(isTexts(raw.allowDomains) && raw.allowDomains.every((domain) => /^[a-z0-9.*:_-]+$/i.test(domain)), "allowDomains must be names of domains");
  need(raw.memory === null || (typeof raw.memory === "string" && /^\d+(?:\.\d+)?[bkmg]?$/i.test(raw.memory)), "memory must be an amount such as 4g");
  need(raw.cpus === null || (typeof raw.cpus === "string" && /^\d+(?:\.\d+)?$/.test(raw.cpus)), "cpus must be a number such as 2");
  need(raw.pidsLimit === null || isWhole(raw.pidsLimit, 32, 2048), "pidsLimit must be from 32 to 2048");
  need(isWhole(raw.timeoutMs, 1, 7 * DAY_MS), "timeoutMs must be up to a week");
  need(Array.isArray(mounts) && mounts.length <= 4 && mounts.every((m) => isRecord(m) && typeof m.to === "string" && /^\/run\/[a-z0-9-]+$/.test(m.to) && typeof m.readOnly === "boolean"), "mounts must go to /run/<name>");
  need(isTexts(raw.addedSinceBase), "addedSinceBase must be paths");
  need(isWhole(raw.maxTransferBytes, 1, MAX_TRANSFER), "maxTransferBytes is too large");
  need(isWhole(raw.payloadBytes, 1024, archiveLimit(raw.maxTransferBytes as number)), "payloadBytes is more than maxTransferBytes allows");
  return raw as unknown as RemoteRunRequest;
}
