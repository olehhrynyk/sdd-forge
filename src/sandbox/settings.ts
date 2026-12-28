import type { SandboxConfig, SandboxRuntimeMode } from "./runner.ts";

/** The settings of containers as they are in files: `factory.sandbox` of a project, and `sandbox` in `unattended.yaml` of a computer. */

/** What a computer requires of every project on it. */
export interface HostSandboxPolicy {
  requireContained?: boolean;
  sandbox?: { engine?: "docker" | "podman"; runtime?: SandboxRuntimeMode; allow_host_env?: string[]; /** Of an entry in `remotes.yaml`. */ remote_node?: string } & Pick<SandboxConfig, "image" | "playwright_image" | "require_image_digest" | "require_strict_network" | "memory" | "cpus" | "pids_limit">;
}
/** Of `HostSandboxPolicy.sandbox`. Another one in the file is an error. */
export const HOST_SANDBOX_KEYS = ["engine", "runtime", "image", "playwright_image", "require_image_digest", "require_strict_network", "memory", "cpus", "pids_limit", "allow_host_env", "remote_node"];

/** A logical name. An address in its place would let a file of a project choose a computer. */
export const REMOTE_NODE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export const DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
export const IMAGE_RE = /^[a-z0-9][\w.\-/:]*(?:@sha256:[0-9a-f]{64})?$/i;
const BYTES_PER: Record<string, number> = { "": 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

export function amountOf(name: "memory" | "cpus" | "pids_limit", value: unknown): number {
  const [, amount, unit = ""] = (name === "memory" ? /^(\d+(?:\.\d+)?)([bkmg]?)$/i : /^(\d+(?:\.\d+)?)$/).exec(String(value)) ?? [];
  return amount === undefined ? Number.NaN : Number(amount) * (BYTES_PER[unit.toLowerCase()] ?? Number.NaN);
}

/** What is wrong with the `sandbox` settings of a file, or null. The files are written by hand, so their types are only a hope. */
export function sandboxSettingProblem(settings: Record<string, unknown>): string | null {
  const oneOf = (name: string, values: readonly string[]) => (settings[name] === undefined || values.includes(settings[name] as string) ? null : `${name} must be ${values.join(" or ")}, not ${JSON.stringify(settings[name])}`);
  const isTexts = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string");
  const network = settings.network as SandboxConfig["network"] | undefined;
  const problems = [
    oneOf("mode", ["host", "docker", "podman"]),
    oneOf("engine", ["docker", "podman"]),
    oneOf("runtime", ["runc", "runsc"]),
    ...["image", "playwright_image"].map((name) => (settings[name] === undefined || (typeof settings[name] === "string" && IMAGE_RE.test(settings[name])) ? null : `${name} must be the name of an image, not ${JSON.stringify(settings[name])}`)),
    ...["require_image_digest", "require_strict_network"].map((name) => (settings[name] === undefined || typeof settings[name] === "boolean" ? null : `${name} must be true or false, not ${JSON.stringify(settings[name])}`)),
    settings.memory === undefined || (typeof settings.memory === "string" && amountOf("memory", settings.memory) >= 6 * 1024 ** 2) ? null : `memory must be a text such as "4g", not ${JSON.stringify(settings.memory)}`,
    settings.cpus === undefined || (typeof settings.cpus === "string" && amountOf("cpus", settings.cpus) > 0) ? null : `cpus must be a text such as "2", not ${JSON.stringify(settings.cpus)}`,
    settings.pids_limit === undefined || (Number.isInteger(settings.pids_limit) && Number(settings.pids_limit) >= 32 && Number(settings.pids_limit) <= 2048) ? null : `pids_limit must be a whole number from 32 to 2048, not ${JSON.stringify(settings.pids_limit)}`,
    settings.pass_env === undefined || isTexts(settings.pass_env) ? null : "pass_env must be a list of names",
    settings.remote_node === undefined || (typeof settings.remote_node === "string" && REMOTE_NODE_NAME_RE.test(settings.remote_node)) ? null : `remote_node must be the name of an entry in remotes.yaml, not ${JSON.stringify(settings.remote_node)}`,
    settings.allow_host_env === undefined || isTexts(settings.allow_host_env) ? null : "allow_host_env must be a list of names",
    network === undefined || (typeof network === "object" && network !== null && [undefined, "none", "egress-proxy"].includes(network.mode) && (network.allow_domains === undefined || isTexts(network.allow_domains)) && (network.allow_loopback_ports === undefined || Array.isArray(network.allow_loopback_ports)))
      ? null
      : "network must have mode (none or egress-proxy) and allow_domains (a list of names)",
  ];
  return problems.find((problem) => problem !== null) ?? null;
}
