import fs from "node:fs";
import path from "node:path";
import { locateRepoStateDir, resolveGlobalStateDir } from "../factory/concurrency.ts";
import { RunError } from "../factory/problems.ts";
import { readHostSandboxPolicy } from "../goal/unattended-limits.ts";
import { ServiceHarnessError, substitutePort } from "../goal/service-harness.ts";
import { canonicalJson, sha256Text } from "../goal/spec.ts";
import type { ServiceHarnessSpec, VerificationKind } from "../goal/types.ts";
import { isProcessAliveWithIdentity } from "../process-identity.ts";
import { BoundedText, type CapturedRun, TOOL_RUN_CAPS } from "../run-evidence.ts";
import type { FactoryDriverId } from "../types.ts";
import { refuseResolverEnv, validateContainedEnv, validateHostEnvAllowlist } from "./credentials.ts";
import { loadRemoteNode, probeRemoteNode, reapRemoteContainers, type RemoteIdentity, remoteIdentityOf, type RemoteChild, type RemoteNodeTarget, startRemoteRun } from "./remote-node.ts";
import {
  containerUserArgs, ContainerNotRemovedError, type ContainerSandboxOptions, DEFAULT_PLAYWRIGHT_IMAGE, DEFAULT_WORKER_IMAGE, engineCouldNotStart, forceRemoveSandboxContainer, isImageId, missingImageText, type NetworkEnforcement,
  prepareContainerSandboxInvocation, probeSandboxCapabilities, proxyListenHost, reapOrphanedSandboxContainers, removeLeftSecrets, type SandboxConfig, type SandboxEngineMode,
  type SandboxRuntimeMode, SandboxUnavailableError, type SyncProbeRunner, writeEnvFile,
} from "./runner.ts";
import { amountOf, DIGEST_RE, type HostSandboxPolicy, IMAGE_RE, sandboxSettingProblem } from "./settings.ts";
import { removeLeftStages } from "./workspace-stage.ts";

export { ContainerNotRemovedError, reapOrphanedSandboxContainers, SandboxUnavailableError };

/**
 * The `contained` tier: every agent, test, check and command of the project runs in a container of Docker or Podman. Off by
 * default. Once anybody asks for it, it holds for the whole run: what cannot be done in a container is an error, and nothing
 * is ever done on this computer instead.
 */
export type IsolationTier = "host" | "contained";
type Engine = "docker" | "podman";

// --- Who asked for what -------------------------------------------------------------------------------------------------------

/** `--isolation`, `--sandbox`, `--sandbox-runtime`, `--sandbox-image` and `--remote-node`. */
export interface ContainmentRequest {
  isolation?: IsolationTier;
  sandbox?: SandboxEngineMode;
  sandboxRuntime?: SandboxRuntimeMode;
  sandboxImage?: string;
  /** The name of an entry in `remotes.yaml` of this computer. */
  remoteNode?: string;
}

export interface ContainmentSources {
  /** `require_contained` and `sandbox` of `unattended.yaml`. Left out: that file is read. */
  host?: HostSandboxPolicy;
  /** `factory.sandbox` of `.sdd/config.yaml`. */
  project?: SandboxConfig;
  /** `policy.isolation` of `goal.yaml`. */
  goal?: IsolationTier;
  /** `policy.remote_node` of `goal.yaml`. */
  goalRemoteNode?: string;
  cli?: ContainmentRequest;
  /** The project, so that no settings of the operator are read from inside of it. */
  rootDir?: string;
}

export interface ContainedPolicy {
  tier: IsolationTier;
  /** Left out: Docker, or else Podman. */
  engine?: Engine;
  runtime: SandboxRuntimeMode;
  image: string;
  playwrightImage: string;
  /** Somebody named it, so it has to be there. The default one is only missed by a browser check. */
  playwrightImageIsNamed: boolean;
  requireImageDigest: boolean;
  requireStrictNetwork: boolean;
  /** For agents. Nothing else has a network at all. */
  network: { mode: "none" | "egress-proxy"; allowDomains: string[] };
  passEnv: string[];
  /** Host-controlled allowlist from `unattended.yaml` (`sandbox.allow_host_env`) governing which host env vars project configs may inherit. */
  allowHostEnv: string[];
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  /** The computer whose engine runs all containers. Left out: this one. */
  remote?: RemoteNodeTarget;
}

/**
 * The strictest of all that was asked for. The computer comes first, then the project, the goal and the command line. Each one
 * may tighten what the ones before it said. Who tries to loosen it gets an error instead of the stricter setting, because
 * they expect something that does not happen. Whoever names a remote node asks for containers, too: there is nothing else there.
 */
export function resolveContainedPolicy(sources: ContainmentSources): ContainedPolicy {
  const { project = {}, goal, goalRemoteNode, cli = {} } = sources;
  const host = sources.host ?? readHostSandboxPolicy(sources.rootDir);
  const wrong = (message: string): never => {
    throw new RunError("settings", message);
  };
  if (typeof project !== "object" || project === null || Array.isArray(project)) wrong("factory.sandbox in .sdd/config.yaml must be a mapping.");
  const problem = sandboxSettingProblem(project as Record<string, unknown>);
  if (problem) wrong(`factory.sandbox in .sdd/config.yaml: ${problem}.`);
  if (Object.hasOwn(project, "allow_host_env")) wrong("factory.sandbox in .sdd/config.yaml cannot set allow_host_env; only this computer's unattended.yaml may authorize host environment inheritance.");
  if (Object.hasOwn(project, "remote_node")) wrong("factory.sandbox in .sdd/config.yaml cannot set remote_node. A goal can name one (policy.remote_node), and so can the command line and unattended.yaml of this computer.");
  if (cli.sandboxImage !== undefined && !IMAGE_RE.test(cli.sandboxImage)) wrong(`--sandbox-image '${cli.sandboxImage}' is not the name of an image.`);
  if (cli.isolation === "host" && cli.sandbox !== undefined && cli.sandbox !== "host") wrong(`--isolation host and --sandbox ${cli.sandbox} contradict each other.`);
  if (cli.isolation === "contained" && cli.sandbox === "host") wrong("--isolation contained and --sandbox host contradict each other.");
  if (cli.remoteNode !== undefined && (cli.isolation === "host" || cli.sandbox === "host")) wrong(`--remote-node ${cli.remoteNode} runs everything in containers of another computer, and ${cli.isolation === "host" ? "--isolation" : "--sandbox"} host contradicts that.`);

  const HOST = "unattended.yaml of this computer";
  const PROJECT = "factory.sandbox in .sdd/config.yaml";
  const CLI = "the command line";
  const engineOf = (mode: SandboxEngineMode | undefined): Engine | undefined => (mode === "host" ? undefined : mode);
  const tierOf = (mode: SandboxEngineMode | undefined): IsolationTier | undefined => (mode === undefined ? undefined : mode === "host" ? "host" : "contained");

  /** Goes through what the sources say, the most powerful one first. `accepts`: whether the next one is at least as strict. */
  const settle = <T>(what: string, said: Array<[source: string, value: T | undefined]>, accepts: (strict: T, next: T) => boolean): T | undefined => {
    let current: { source: string; value: T } | undefined;
    for (const [source, value] of said) {
      if (value === undefined) continue;
      if (current && !accepts(current.value, value)) wrong(`${source} asks for ${what} '${String(value)}', but ${current.source} requires '${String(current.value)}'. It may be made stricter there, and never looser.`);
      current = { source, value };
    }
    return current?.value;
  };
  const required = <T>(strictest: T) => (strict: T, next: T) => next === strict || strict !== strictest;
  const same = (strict: string, next: string) => strict === next;
  const sameImage = (strict: string, next: string) => next === strict || (next.startsWith(`${strict}@`) && DIGEST_RE.test(next));

  const viaRemote = (name: string | undefined): IsolationTier | undefined => (name === undefined ? undefined : "contained");
  const tier = settle<IsolationTier>("the isolation", [
    [HOST, host.requireContained ? "contained" : viaRemote(host.sandbox?.remote_node)], [PROJECT, tierOf(project.mode)], ["policy.isolation in goal.yaml", goal ?? viaRemote(goalRemoteNode)], [CLI, cli.isolation ?? tierOf(cli.sandbox) ?? viaRemote(cli.remoteNode)],
  ], required<IsolationTier>("contained")) ?? "host";
  if (tier === "host" && (cli.sandboxRuntime !== undefined || cli.sandboxImage !== undefined)) {
    wrong("--sandbox-runtime and --sandbox-image are for containers, and this run would have none. Add --isolation contained, or --sandbox <docker|podman>.");
  }
  // Another one is not stricter, it is another computer. So whoever comes later can only repeat it
  const remoteName = settle<string>("the remote node", [[HOST, host.sandbox?.remote_node], ["policy.remote_node in goal.yaml", goalRemoteNode], [CLI, cli.remoteNode]], same);
  const remote = remoteName === undefined ? undefined : loadRemoteNode(remoteName, sources.rootDir ?? null);
  const REMOTE = `remote node '${remoteName}' in remotes.yaml of this computer`;
  const engine = settle<Engine>("the engine", [[HOST, host.sandbox?.engine], [REMOTE, remote?.engine], [PROJECT, engineOf(project.mode)], [CLI, engineOf(cli.sandbox)]], same as (a: Engine, b: Engine) => boolean);
  const runtime = settle<SandboxRuntimeMode>("the runtime", [[HOST, host.sandbox?.runtime], [REMOTE, remote?.runtime === "runsc" ? "runsc" : undefined], [PROJECT, project.runtime], [CLI, cli.sandboxRuntime]], required<SandboxRuntimeMode>("runsc")) ?? "runc";
  const image = settle<string>("the image", [[HOST, host.sandbox?.image], [REMOTE, remote?.image], [PROJECT, project.image], [CLI, cli.sandboxImage]], sameImage) ?? DEFAULT_WORKER_IMAGE;
  const playwrightImage = settle<string>("the image for browser checks", [[HOST, host.sandbox?.playwright_image], [REMOTE, remote?.playwrightImage], [PROJECT, project.playwright_image]], sameImage);
  const flag = (name: "require_image_digest" | "require_strict_network") => settle<boolean>(name, [[HOST, host.sandbox?.[name]], [REMOTE, name === "require_image_digest" && remote?.requireImageDigest ? true : undefined], [PROJECT, project[name]]], required(true)) ?? false;
  const limit = <N extends "memory" | "cpus" | "pids_limit">(name: N) =>
    settle<NonNullable<SandboxConfig[N]>>(name, [[HOST, host.sandbox?.[name] as SandboxConfig[N]], [PROJECT, project[name]]].filter(([, value]) => value !== undefined) as Array<[string, NonNullable<SandboxConfig[N]>]>, (strict, next) => amountOf(name, next) <= amountOf(name, strict));
  const allowHostEnv = (host.sandbox?.allow_host_env ?? []).map((n) => n.trim()).filter(Boolean);
  validateContainedEnv(allowHostEnv, {}, "sandbox.allow_host_env in unattended.yaml");
  refuseResolverEnv(allowHostEnv, "sandbox.allow_host_env in unattended.yaml");
  const policy: ContainedPolicy = {
    tier, engine, runtime, image,
    playwrightImage: playwrightImage ?? DEFAULT_PLAYWRIGHT_IMAGE, playwrightImageIsNamed: playwrightImage !== undefined,
    requireImageDigest: flag("require_image_digest"), requireStrictNetwork: flag("require_strict_network"),
    network: { mode: project.network?.mode ?? "egress-proxy", allowDomains: project.network?.allow_domains ?? [] },
    passEnv: project.pass_env ?? [], allowHostEnv, memory: limit("memory"), cpus: limit("cpus"), pidsLimit: limit("pids_limit"),
    ...(remote ? { remote } : {}),
  };
  if (tier === "contained") {
    if (project.network?.allow_loopback_ports?.length) {
      wrong("factory.sandbox.network.allow_loopback_ports opens services of this computer to a container, and a file of the project must not do that in a contained run. Take it out: a check starts its service with 'service_harness', in its own container.");
    }
    validateHostEnvAllowlist(policy.passEnv, policy.allowHostEnv, "factory.sandbox.pass_env");
  }
  return policy;
}

// --- What is there ------------------------------------------------------------------------------------------------------------

/** Everything that a container is started with, found out once. The images are named by what they are and not by a tag. */
export interface ResolvedContainedPlan {
  tier: "contained";
  engine: Engine;
  runtime: SandboxRuntimeMode;
  image: string;
  inspectedImageId: string;
  playwrightImage: string;
  /** Null: it is not there, and `playwrightProblem` says why. Only a browser check needs it. */
  inspectedPlaywrightImageId: string | null;
  playwrightProblem?: string;
  platform: NodeJS.Platform;
  rootless: boolean;
  /** Where containers reach the egress filter. Null when no agent gets a network. */
  proxyHost: string | null;
  policy: ContainedPolicy;
  /** What the network of an agent is. Everything else has `none`. */
  agentNetworkEnforcement: NetworkEnforcement;
  /** The computer whose engine that is. Null: this one. */
  remote: RemoteNodeTarget | null;
  /** Digest of the tier, the engine, the runtime, the image and the computer. What was proven under another one has to be proven again. */
  identity: string;
}

export interface ContainedExecutionContext extends ResolvedContainedPlan {
  /** Where the egress filter writes down who was asked for. Never in a folder that a container has. */
  auditLogPath: string;
  labels?: { goal?: string; run?: string };
  /** Replaces the engine for questions, in tests. */
  probeRunner?: SyncProbeRunner;
  uid?: number;
  gid?: number;
}

export const HOST_IDENTITY = "host";

/** What two runs must have in common, so that one may believe what the other has proven. */
export function computeIsolationIdentity(of: { tier: "host" } | ({ tier: "contained"; engine: string; runtime: string; inspectedImageId: string } & Partial<RemoteIdentity>)): string {
  if (of.tier === "host") return HOST_IDENTITY;
  const { tier, engine, runtime, inspectedImageId: imageId, remoteNodeId, remoteHost, remotePort, knownHostsFingerprint } = of;
  return sha256Text(canonicalJson({ tier, engine, runtime, imageId, remoteNodeId, remoteHost, remotePort, knownHostsFingerprint }));
}
const whereOf = (remote: RemoteNodeTarget | null | undefined): Partial<RemoteIdentity> => (remote ? remoteIdentityOf(remote) : {});

export type ContainerImage = "worker" | "playwright";
/** A browser check needs the browsers, and everything else the tools of the project. */
export const imageForKind = (kind: VerificationKind): ContainerImage => (kind === "qa_browser" ? "playwright" : "worker");

export function isolationIdentityOf(contained: ResolvedContainedPlan | null | undefined, image: ContainerImage = "worker"): string {
  if (!contained) return HOST_IDENTITY;
  if (image === "worker") return contained.identity;
  const { engine, runtime, inspectedPlaywrightImageId } = contained;
  if (!inspectedPlaywrightImageId) throw new SandboxUnavailableError(contained.playwrightProblem ?? missingImageText(engine, contained.playwrightImage));
  return computeIsolationIdentity({ tier: "contained", engine, runtime, inspectedImageId: inspectedPlaywrightImageId, ...whereOf(contained.remote) });
}

/** These start their agent somewhere that this program does not confine, or have none of their own. */
const UNCONTAINED_DRIVERS: Partial<Record<FactoryDriverId, string>> = {
  openhands: "it talks to a server or starts a sandbox of its own, which sdd does not confine",
  "in-session": "the agent is the session that you talk to, and that runs on this computer",
};
export function assertContainedDriver(id: FactoryDriverId): void {
  const why = Object.hasOwn(UNCONTAINED_DRIVERS, id) ? UNCONTAINED_DRIVERS[id] : undefined;
  if (why) throw new SandboxUnavailableError(`The driver '${id}' cannot run contained: ${why}. Use claude-cli, codex-cli or antigravity-cli.`);
}
const USES_NETWORK: FactoryDriverId[] = ["claude-cli", "codex-cli", "antigravity-cli"];

export interface PreflightOptions {
  /** Its state folder has the log of the egress filter. */
  rootDir: string;
  /** Who may be asked to do something. Those that a test brought along do not belong here. */
  drivers?: FactoryDriverId[];
  /** A browser check will run, so its image has to be there. */
  needsPlaywright?: boolean;
  labels?: ContainedExecutionContext["labels"];
  probeRunner?: SyncProbeRunner;
  platform?: NodeJS.Platform;
  uid?: number;
  gid?: number;
  isAlive?: (pid: number, startTime: string | null) => boolean;
}

/** Outside of everything that a container is given. A folder without git keeps its state inside, so then it is in the global one. */
function auditLogPathFor(rootDir: string): string {
  const top = path.resolve(rootDir);
  const file = path.join(locateRepoStateDir(top), "sandbox-egress.jsonl");
  const rel = path.relative(top, file);
  const isInside = !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split(path.sep).includes(".git");
  return isInside ? path.join(resolveGlobalStateDir(), `sandbox-egress-${sha256Text(top).slice(0, 12)}.jsonl`) : file;
}

/**
 * Looks for everything that a contained run needs, before anything is counted, paid for or started, and removes what killed
 * runs left behind. Null for a run on this computer. Throws `SandboxUnavailableError` when something is missing.
 */
export function preflightContainedPlan(policy: ContainedPolicy, opts: PreflightOptions): ContainedExecutionContext | null {
  if (policy.tier === "host") return null;
  const { probeRunner, platform = process.platform, uid, gid } = opts;
  const unavailable = (message: string): never => {
    throw new SandboxUnavailableError(message);
  };
  for (const driver of opts.drivers ?? []) assertContainedDriver(driver);

  const undigested = (image: string) => policy.requireImageDigest && !DIGEST_RE.test(image) ? `require_image_digest is set, and the image '${image}' is not named with its digest (name@sha256:<64 hexadecimal digits>).` : null;
  const workerProblem = undigested(policy.image);
  if (workerProblem) unavailable(workerProblem);

  if (policy.remote) return preflightRemotePlan(policy, policy.remote, opts, unavailable, undigested);
  const { runtime, image } = policy;
  const cap = probeSandboxCapabilities({ preferredEngine: policy.engine, runtime, image, platform, probeRunner });
  const { engine } = cap;
  if (engine === "none") return unavailable(`Contained isolation was asked for, and nothing runs on this computer instead: ${policy.engine ?? "Docker or Podman"} is not available (${cap.warnings.join(" ") || "not installed"}).`);
  if (runtime === "runsc" && !cap.runscAvailable) unavailable(`The runtime 'runsc' (gVisor) was asked for and is not available (${cap.runscNote}).`);
  const { imageId } = cap;
  if (!imageId || !isImageId(imageId)) return unavailable(missingImageText(engine, image));
  const rootless = cap.rootless === true;
  containerUserArgs({ engine, platform, rootless, uid, gid }); // Throws for root

  const needsNetwork = policy.network.mode !== "none";
  if (needsNetwork && policy.requireStrictNetwork && opts.drivers?.some((driver) => USES_NETWORK.includes(driver))) {
    unavailable("require_strict_network is set, and the agents need a network to reach their model. The egress filter is only a setting that a program in the container may ignore (proxy-env-only), so it does not count as strict.");
  }

  // Not before the questions above: with a daemon that does not answer this would only wait once more
  reapOrphanedSandboxContainers(engine, { isAlive: opts.isAlive, probeRunner });
  removeLeftSecrets();
  removeLeftStages();

  const browser = ((): { id: string } | { problem: string } => {
    const problem = undigested(policy.playwrightImage);
    if (problem) return { problem };
    const seen = policy.playwrightImage === image ? imageId : probeSandboxCapabilities({ preferredEngine: engine, image: policy.playwrightImage, platform, probeRunner }).imageId;
    return seen ? { id: seen } : { problem: missingImageText(engine, policy.playwrightImage) };
  })();
  if ("problem" in browser && (policy.playwrightImageIsNamed || opts.needsPlaywright)) unavailable(browser.problem);

  return {
    tier: "contained", engine, runtime, image, inspectedImageId: imageId,
    playwrightImage: policy.playwrightImage, inspectedPlaywrightImageId: "id" in browser ? browser.id : null, ...("problem" in browser ? { playwrightProblem: browser.problem } : {}),
    platform, rootless, policy, remote: null,
    proxyHost: needsNetwork && !policy.requireStrictNetwork ? proxyListenHost(engine, platform, probeRunner) : null,
    agentNetworkEnforcement: needsNetwork ? "proxy-env-only" : "none",
    identity: computeIsolationIdentity({ tier: "contained", engine, runtime, inspectedImageId: imageId }),
    auditLogPath: auditLogPathFor(opts.rootDir),
    ...(opts.labels ? { labels: opts.labels } : {}), ...(probeRunner ? { probeRunner } : {}), ...(uid === undefined ? {} : { uid }), ...(gid === undefined ? {} : { gid }),
  };
}

/** The same for containers on another computer. Nothing of this one is asked about its engine. */
function preflightRemotePlan(policy: ContainedPolicy, node: RemoteNodeTarget, opts: PreflightOptions, unavailable: (message: string) => never, undigested: (image: string) => string | null): ContainedExecutionContext {
  const { runtime, image, playwrightImage } = policy;
  const needsNetwork = policy.network.mode !== "none";
  const agents = (opts.drivers ?? []).filter((driver) => USES_NETWORK.includes(driver));
  if (needsNetwork && policy.requireStrictNetwork && agents.length > 0) unavailable("require_strict_network is set, and the agents need a network to reach their model. The egress filter is only a setting that a program in the container may ignore (proxy-env-only), so it does not count as strict.");
  if (agents.length > 0 && !node.allowModelCredentials) {
    unavailable(`${agents.join(", ")} would need the key of its model on the remote node '${node.name}', and allow_model_credentials is not set for it in remotes.yaml. Whoever has that computer could read the key. Set it only when you trust that computer with it.`);
  }
  const { capabilities: cap, playwrightImageId, hasGit, userProblem } = probeRemoteNode(node, { runtime, image, playwrightImage });
  const where = `on the remote node '${node.name}'`;
  if (!cap.available) unavailable(`${node.engine} is not available ${where} (${cap.warnings.join(" ") || "not installed"}). Nothing runs here instead.`);
  if (runtime === "runsc" && !cap.runscAvailable) unavailable(`The runtime 'runsc' (gVisor) was asked for and is not available ${where} (${cap.runscNote}).`);
  if (!cap.imageId || !isImageId(cap.imageId)) return unavailable(`The sandbox image '${image}' is not ${where}, and sdd never pulls one by itself.`);
  if (userProblem) unavailable(`No container can be started ${where}: ${userProblem}`);
  if (agents.length > 0 && !hasGit) unavailable(`Agents need git ${where}, to see what has changed. Install it there.`);

  // Its own ones are looked after there. The copies and secrets here are those of this computer
  reapRemoteContainers(node, opts.isAlive ?? isProcessAliveWithIdentity);
  removeLeftSecrets();
  removeLeftStages();

  const browserProblem = undigested(playwrightImage) ?? (playwrightImageId && isImageId(playwrightImageId) ? null : `The image '${playwrightImage}' is not ${where}, and sdd never pulls one by itself.`);
  if (browserProblem && (policy.playwrightImageIsNamed || opts.needsPlaywright)) unavailable(browserProblem);
  const { engine } = node;
  return {
    tier: "contained", engine, runtime, image, inspectedImageId: cap.imageId, playwrightImage, inspectedPlaywrightImageId: browserProblem ? null : playwrightImageId, ...(browserProblem ? { playwrightProblem: browserProblem } : {}),
    platform: cap.platform, rootless: cap.rootless === true, policy, remote: node, proxyHost: null, agentNetworkEnforcement: needsNetwork ? "proxy-env-only" : "none",
    identity: computeIsolationIdentity({ tier: "contained", engine, runtime, inspectedImageId: cap.imageId, ...whereOf(node) }), auditLogPath: auditLogPathFor(opts.rootDir), ...(opts.labels ? { labels: opts.labels } : {}),
  };
}

/**
 * How well the work of a run is held back, said no better than it is. `brokered`: it is in containers without any network, and
 * whatever it learns from outside this program has asked for it, with credentials that no container gets. Agents with a
 * network are never that: their egress filter is only a setting (`proxy-env-only`).
 */
export function enforcementTierOf(contained: Pick<ResolvedContainedPlan, "agentNetworkEnforcement"> | null, asksResolvers = false): "host-unrestricted" | "contained" | "brokered" {
  if (!contained) return "host-unrestricted";
  return asksResolvers && contained.agentNetworkEnforcement === "none" ? "brokered" : "contained";
}

/** One line for a person who starts a run. */
export const describeContained = ({ engine, runtime, image, inspectedImageId, agentNetworkEnforcement, remote }: ResolvedContainedPlan): string =>
  `Contained: ${remote ? `on the remote node '${remote.name}' (${remote.host}:${remote.port}), ` : ""}${engine}/${runtime}, image ${image} (${inspectedImageId.slice(7, 19)}). Commands have no network (none). ${agentNetworkEnforcement === "none" ? "Agents have none either." : "Agents use an egress filter that a program may ignore (proxy-env-only)."}`;

/** For a driver, and for everything that still looks at the settings of the project. */
export const sandboxConfigOf = ({ engine, runtime, image, policy }: ResolvedContainedPlan): SandboxConfig => ({
  mode: engine, runtime, image, network: { mode: policy.network.mode, allow_domains: policy.network.allowDomains }, pass_env: policy.passEnv,
  ...(policy.memory ? { memory: policy.memory } : {}), ...(policy.cpus ? { cpus: policy.cpus } : {}), ...(policy.pidsLimit ? { pids_limit: policy.pidsLimit } : {}),
  require_strict_network: policy.requireStrictNetwork,
});

/** What every container of a run has in common. */
export function containerDefaults(contained: ContainedExecutionContext, image: ContainerImage = "worker"): Pick<ContainerSandboxOptions, "engine" | "runtime" | "image" | "imageId" | "platform" | "rootless" | "uid" | "gid" | "labels" | "memory" | "cpus" | "pidsLimit" | "requireStrictNetwork" | "probeRunner"> {
  isolationIdentityOf(contained, image); // Throws when the image for browser checks is missing
  // Whoever comes here is about to start a container with the engine of this computer
  if (contained.remote) throw new SandboxUnavailableError(`This run belongs on the remote node '${contained.remote.name}', so no container is started on this computer.`);
  const { engine, runtime, platform, rootless, uid, gid, labels, policy, probeRunner } = contained;
  return {
    engine, runtime, platform, rootless, uid, gid, labels, probeRunner, memory: policy.memory, cpus: policy.cpus, pidsLimit: policy.pidsLimit, requireStrictNetwork: policy.requireStrictNetwork,
    ...(image === "worker" ? { image: contained.image, imageId: contained.inspectedImageId } : { image: contained.playwrightImage, imageId: contained.inspectedPlaywrightImageId! }),
  };
}

// --- One command ----------------------------------------------------------------------------------------------------------------

export interface ContainedCommand {
  /** Started directly, without a shell. Paths of `mountDir` and `extraMounts` in it become those in the container. */
  argv: string[];
  /** Becomes `/work`. A copy that is thrown away (`withStandaloneScratch`, `stageContainerWorkspace`), never a checkout. */
  mountDir: string;
  /** In `mountDir`. */
  cwd?: string;
  readOnly?: boolean;
  image?: ContainerImage;
  /** What the files of the project want to have. Looked at strictly. `where` names them in an error. */
  env?: { values: Record<string, string>; where: string };
  /** What this program adds itself. */
  ownEnv?: Record<string, string>;
  extraMounts?: ContainerSandboxOptions["extraMounts"];
  timeoutMs: number;
  signal?: AbortSignal;
  /** With this, all of stdout is kept up to so many bytes, and a command that writes more is stopped. */
  maxStdoutBytes?: number;
  onOutput?: (text: string, from: "stdout" | "stderr") => void;
  onSpawn?: (pid: number) => void;
}

export interface ContainedRun extends CapturedRun {
  aborted: boolean;
  tooLong: boolean;
}

/** The longest folder first, so that one inside of another is not taken for it. */
export function pathMapper(mounts: Array<{ hostPath: string; containerPath: string }>): (text: string) => string {
  const spelled = mounts.flatMap(({ hostPath, containerPath }) => {
    const abs = path.resolve(hostPath);
    return [...new Set([abs, fs.existsSync(abs) ? fs.realpathSync(abs) : abs])].map((from) => [from, containerPath] as const);
  }).sort(([a], [b]) => b.length - a.length);
  return (text) => spelled.reduce((mapped, [from, to]) => mapped.replace(new RegExp(`${RegExp.escape(from)}(?![\\w.-])`, "g"), () => to), text);
}

const KILL_CLIENT_MS = 2_000;
const DRAIN_MS = 2_000;
interface EngineRun extends Pick<ContainedCommand, "timeoutMs" | "signal" | "maxStdoutBytes" | "onOutput" | "onSpawn"> {
  /** The engine's own program, or the connection to another computer where it is started. */
  args: string[] | RemoteChild;
  /** Ends whatever still runs in the container. False: nobody knows whether it did. */
  end: () => Promise<boolean>;
}

/** Runs a program of the engine to its end, and says whether the container has surely ended, too. */
async function runEngine({ args, end, ...o }: EngineRun): Promise<ContainedRun & { isOver: boolean }> {
  const proc = Array.isArray(args) ? Bun.spawn(args, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" }) : args;
  o.onSpawn?.(proc.pid);
  let ending: "timeout" | "abort" | "too-long" | null = null;
  let ended: Promise<boolean> | null = null;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const stop = (why: NonNullable<typeof ending>) => {
    if (ending) return;
    ending = why;
    ended = end();
    void ended.then(() => {
      killer = setTimeout(() => proc.kill("SIGKILL"), KILL_CLIENT_MS);
    });
  };
  const onAbort = () => stop("abort");
  const timer = setTimeout(() => stop("timeout"), o.timeoutMs);
  o.signal?.addEventListener("abort", onAbort, { once: true });
  if (o.signal?.aborted) onAbort();

  const kept = { stdout: new BoundedText(TOOL_RUN_CAPS.memoryChars), stderr: new BoundedText(TOOL_RUN_CAPS.memoryChars) };
  const all: Uint8Array[] = [];
  let bytes = 0;
  const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
  const read = async (from: "stdout" | "stderr") => {
    const reader = proc[from].getReader();
    readers.push(reader);
    const decoder = new TextDecoder();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      if (from === "stdout" && o.maxStdoutBytes !== undefined) {
        bytes += part.value.length;
        if (bytes <= o.maxStdoutBytes) all.push(part.value);
        else stop("too-long");
      }
      const text = decoder.decode(part.value, { stream: true });
      kept[from].append(text);
      if (text) o.onOutput?.(text, from);
    }
  };
  const drained = Promise.allSettled([read("stdout"), read("stderr")]);
  try {
    const exitCode = await proc.exited;
    clearTimeout(timer);
    await Promise.race([drained, Bun.sleep(DRAIN_MS)]);
    for (const reader of readers) reader.cancel().catch(() => {});
    // From 125 on it can be the engine that failed and not the command, and then the container may still run
    const isOver = await (ended ?? (exitCode >= 125 || ("signalCode" in proc && proc.signalCode) ? end() : true));
    const why = ending as "timeout" | "abort" | "too-long" | null;
    return {
      exitCode: why === "timeout" ? 124 : exitCode, signalCode: null, timedOut: why === "timeout", aborted: why === "abort", tooLong: why === "too-long", isOver,
      stdout: o.maxStdoutBytes === undefined ? kept.stdout.toString() : Buffer.concat(all).toString("utf8"), stderr: kept.stderr.toString(),
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(killer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}

function assertDisposable(mountDir: string): void {
  const git = fs.lstatSync(path.join(mountDir, ".git"), { throwIfNoEntry: false });
  if (git && !git.isDirectory()) throw new RunError("environment", `${mountDir} is a linked worktree, and its .git leads to the repository of a person. A container only gets a copy.`);
}

const engineFailed = (run: ContainedRun): boolean => engineCouldNotStart(run.exitCode, run.stderr);
const notRemoved = (engine: string, name: string, dir: string): ContainerNotRemovedError =>
  new ContainerNotRemovedError(`The container '${name}' could not be removed, so it may still run and write to ${dir}. Nothing of it was used, and the folder was kept. Look at it ('${engine} ps -a'), remove it ('${engine} rm -f ${name}'), and go on.`);

const OWN_ENV = { NO_COLOR: "1", CI: "1", XDG_CACHE_HOME: "/tmp/cache" };

function prepareCommand(contained: ContainedExecutionContext, command: Omit<ContainedCommand, "timeoutMs">, detach = false) {
  const { mountDir, cwd = mountDir, image = "worker", extraMounts = [], env } = command;
  assertDisposable(mountDir);
  if (env) validateContainedEnv([], env.values, env.where);
  const map = pathMapper([{ hostPath: mountDir, containerPath: "/work" }, ...extraMounts]);
  const mapped = (values: Record<string, string> = {}) => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, map(value)]));
  const rel = path.relative(fs.realpathSync(mountDir), fs.realpathSync(cwd));
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new RunError("environment", `${cwd} is not in ${mountDir}.`);
  const containerCwd = path.posix.join("/work", rel.split(path.sep).join("/"));
  const commandArgs = command.argv.map(map);
  const extraEnv = { ...OWN_ENV, ...mapped(command.ownEnv), ...mapped(env?.values) };
  const start = () =>
    prepareContainerSandboxInvocation({
      ...containerDefaults(contained, image), provider: "generic", networkMode: "none", hasOwnGit: true, detach,
      workDir: mountDir, workDirReadOnly: command.readOnly, containerCwd, extraMounts, commandArgs, extraEnv,
    });
  return { start, map, mapped, containerCwd, commandArgs, extraEnv };
}

/**
 * Runs a command of the project in a container without a network, and returns once the container is surely gone. Throws
 * `ContainerNotRemovedError` when nobody can tell: then `mountDir` must be neither read nor deleted.
 */
export async function runContainedCommand(contained: ContainedExecutionContext, command: ContainedCommand): Promise<ContainedRun> {
  if (contained.remote) return runRemoteCommand(contained, contained.remote, command);
  const inv = await prepareCommand(contained, command).start();
  try {
    const { isOver, ...run } = await runEngine({ ...command, args: inv.args, end: () => forceRemoveSandboxContainer(inv.engine, inv.containerName) });
    if (!isOver) throw notRemoved(inv.engine, inv.containerName, command.mountDir);
    if (engineFailed(run)) throw new SandboxUnavailableError(`${inv.engine} could not start the container: ${run.stderr.trim().slice(0, 500)}`);
    return run;
  } finally {
    await inv.cleanup();
  }
}

/** The same on another computer. What the command left there comes back into `mountDir` once the container is surely gone, and only when it has ended by itself. */
async function runRemoteCommand(contained: ContainedExecutionContext, node: RemoteNodeTarget, command: ContainedCommand): Promise<ContainedRun> {
  const { image = "worker", readOnly = false, extraMounts = [], mountDir, timeoutMs } = command;
  isolationIdentityOf(contained, image); // Throws when the image for browser checks is missing
  const { commandArgs, extraEnv, containerCwd } = prepareCommand(contained, command);
  const { policy, runtime, labels } = contained;
  const remote = startRemoteRun(node, {
    imageId: image === "worker" ? contained.inspectedImageId : contained.inspectedPlaywrightImageId!, runtime, mountDir, readOnly, extraMounts, argv: commandArgs, cwd: containerCwd,
    // As in a container of this computer: whatever else the image says, these two are folders that a command can write to
    env: { HOME: "/tmp", TMPDIR: "/tmp", ...extraEnv }, network: "none", allowDomains: [], memory: policy.memory, cpus: policy.cpus, pidsLimit: policy.pidsLimit, timeoutMs, labels,
  });
  const { isOver, ...run } = await runEngine({
    ...command, args: remote.child, timeoutMs: timeoutMs + node.connectTimeoutSec * 1_000 + REMOTE_TRANSFER_MS,
    end: () => {
      remote.child.kill("SIGTERM"); // Ends it when it still runs, and changes nothing when it does not
      return remote.confirmGone();
    },
  });
  if (!isOver || !(await remote.confirmGone())) {
    throw new ContainerNotRemovedError(`The container '${remote.containerName}' on the remote node '${node.name}' could not be removed, so it may still run there. Nothing of it was used, and ${mountDir} was kept. Look at it there ('${node.engine} ps -a'), remove it ('${node.engine} rm -f ${remote.containerName}'), and go on.`);
  }
  const wasStopped = run.timedOut || run.aborted || run.tooLong;
  const problem = remote.problem();
  if (!wasStopped && problem) throw new SandboxUnavailableError(problem);
  if (engineFailed(run)) throw new SandboxUnavailableError(`${node.engine} on the remote node '${node.name}' could not start the container: ${run.stderr.trim().slice(0, 500)}`);
  if (remote.endedBecause() === "timeout") return { ...run, exitCode: 124, timedOut: true };
  if (!wasStopped) remote.takeOver();
  return run;
}
/** The time of a command begins when its container does. This is for the way there and back. */
const REMOTE_TRANSFER_MS = 5 * 60_000;

// --- A service and the check of it ------------------------------------------------------------------------------------------------

/** A service and its check need one container that is there for several commands. A remote node has one for each, and nothing is started here instead. */
export const noServiceOn = (node: RemoteNodeTarget, where: string): string =>
  `${where} has a service_harness, which cannot run on the remote node '${node.name}', and is not started on this computer instead. Start the service in the command of the check, or run the goal without the remote node.`;

/** Nobody else is in the network of the container, so the port is always free. */
export const CONTAINED_SERVICE_PORT = 18_080;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const POLL_MS = 150;
const PROBE_TIMEOUT_MS = 5_000;
const NO_PROBE_PROGRAM = 97;
/** Looks at 127.0.0.1 from the inside, with what the image has. A redirect counts as an answer and is not followed. */
const PROBE_JS = `const net=require("node:net");const u=process.env.SDD_PROBE_URL?new URL(process.env.SDD_PROBE_URL):null;const s=net.connect({host:"127.0.0.1",port:Number(process.env.SDD_PROBE_PORT)});let h="";const end=(c)=>process.exit(c);setTimeout(()=>end(1),2000);s.on("error",()=>end(1));s.on("close",()=>end(1));s.on("connect",()=>{if(!u)end(0);s.write("GET "+u.pathname+u.search+" HTTP/1.1\\r\\nHost: "+u.host+"\\r\\nAccept: */*\\r\\nConnection: close\\r\\n\\r\\n")});s.on("data",(d)=>{h+=d;if(h.includes("\\n"))end(/^HTTP\\/1\\.[01] [23]\\d\\d\\b/.test(h)?0:1)});`;
const PROBE_SH = `if command -v bun >/dev/null 2>&1; then exec bun -e "$1"; fi
if command -v node >/dev/null 2>&1; then exec node -e "$1"; fi
if command -v curl >/dev/null 2>&1; then
  code=$(curl -s -o /dev/null -m 2 -w '%{http_code}' "\${SDD_PROBE_URL:-http://127.0.0.1:$SDD_PROBE_PORT/}"); end=$?
  if [ -z "$SDD_PROBE_URL" ]; then [ "$end" -ne 7 ]; exit $?; fi
  case "$code" in 2*|3*) exit 0 ;; *) exit 1 ;; esac
fi
exit ${NO_PROBE_PROGRAM}`;

export interface ContainedService {
  port: number;
  readinessUrl: string | null;
  logPath: string;
  /** Runs a command next to the service, in the same container. Read what it left only once the harness has ended. */
  run: (command: Pick<ContainedCommand, "argv" | "env" | "ownEnv" | "timeoutMs" | "onOutput">) => Promise<ContainedRun>;
}

/**
 * Runs `fn` while a service runs in a container of its own, and removes the container with everything in it, however `fn` ends.
 * The service and its check share the network of the container, which leads nowhere else. Throws `ServiceHarnessError` when the
 * service does not get ready, as the harness on this computer does.
 */
export async function withContainedServiceHarness<T>(
  contained: ContainedExecutionContext,
  opts: Pick<ContainedCommand, "mountDir" | "cwd" | "image" | "extraMounts"> & { spec: ServiceHarnessSpec; logPath: string; where: string; ownEnv?: Record<string, string>; env?: Record<string, string> },
  fn: (service: ContainedService) => Promise<T>,
): Promise<T> {
  if (contained.remote) throw new SandboxUnavailableError(noServiceOn(contained.remote, opts.where));
  const { spec, logPath, where, mountDir, cwd, image, extraMounts } = opts;
  const port = CONTAINED_SERVICE_PORT;
  const withPort = (values: Record<string, string> = {}) => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, substitutePort(value, port)]));
  const readinessUrl = spec.readiness_url ? substitutePort(spec.readiness_url, port) : null;
  const argv = spec.start_argv.map((arg) => substitutePort(arg, port));
  const portEnv = { [spec.port_env ?? "PORT"]: String(port), SDD_SERVICE_PORT: String(port) };
  const serviceEnv = { ...opts.env, ...withPort(spec.env_values) };
  const shared = { mountDir, cwd, image, extraMounts };
  const prepared = prepareCommand(contained, { ...shared, argv, env: { values: serviceEnv, where: `${where}.service_harness` }, ownEnv: { ...opts.ownEnv, ...portEnv } }, true);
  const inv = await prepared.start();
  const { engine, containerName } = inv;

  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  const logTail = (): string => {
    const tail = fs.readFileSync(logPath, "utf8").trim().slice(-500);
    return tail ? ` The end of its log:\n${tail}` : " Its log is empty.";
  };
  let logs: ReturnType<typeof Bun.spawn> | undefined;
  let removal: Promise<boolean> | undefined;
  const remove = () => (removal ??= forceRemoveSandboxContainer(engine, containerName));
  const name = `The service (${JSON.stringify(argv)})`;

  /** What a program of the image says in the container. The container itself stays, also when the time is up. */
  const exec = async (args: string[], env: Record<string, string>, o: Omit<EngineRun, "args" | "end">): Promise<ContainedRun> => {
    const file = writeEnvFile(env);
    try {
      // Without the rest of the container there is nothing to end one program with, so all of it goes
      return await runEngine({ ...o, args: [engine, "exec", "--env-file", file.file, "-w", prepared.containerCwd, containerName, ...args], end: remove });
    } finally {
      file.remove();
    }
  };
  const endedWith = async (): Promise<string | null> => {
    const seen = Bun.spawn([engine, "container", "inspect", "--format", "{{.State.Running}}|{{.State.ExitCode}}", containerName], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [running, code] = (await new Response(seen.stdout).text()).trim().split("|");
    return running === "true" ? null : `ended with exit code ${code || "unknown"}`;
  };

  try {
    const started = await runEngine({ args: inv.args, timeoutMs: PROBE_TIMEOUT_MS * 6, end: remove });
    if (engineFailed(started)) throw new SandboxUnavailableError(`${engine} could not start the container: ${started.stderr.trim().slice(0, 500)}`);
    if (started.exitCode !== 0) throw new ServiceHarnessError(`${name} could not be started: ${started.stderr.trim().slice(0, 500)}`, started.timedOut);
    logs = Bun.spawn([engine, "logs", "-f", containerName], { env: process.env, stdin: "ignore", stdout: logFd, stderr: logFd });

    const timeoutMs = spec.ready_timeout_ms ?? DEFAULT_READY_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const why = await endedWith();
      if (why) {
        await Promise.race([logs.exited, Bun.sleep(500)]);
        throw new ServiceHarnessError(`${name} ${why} before it was ready.${logTail()}`, false);
      }
      const leftMs = deadline - performance.now();
      if (leftMs <= 0) throw new ServiceHarnessError(`${name} was not ready after ${timeoutMs} ms.${logTail()}`, true);
      const probe = await exec(["sh", "-c", PROBE_SH, "sh", PROBE_JS], { SDD_PROBE_PORT: String(port), ...(readinessUrl ? { SDD_PROBE_URL: readinessUrl } : {}) }, { timeoutMs: Math.max(PROBE_TIMEOUT_MS, leftMs) });
      if (probe.exitCode === 0) break;
      if (probe.exitCode === NO_PROBE_PROGRAM || probe.exitCode === 126 || probe.exitCode === 127) throw new SandboxUnavailableError(`The image has no 'sh' with bun, node or curl, so nobody can tell when the service is ready. ${probe.stderr.trim().slice(0, 300)}`.trim());
      await Bun.sleep(POLL_MS);
    }

    const result = await fn({
      port, readinessUrl, logPath,
      run: (command) => {
        if (command.env) validateContainedEnv([], command.env.values, command.env.where);
        const env = { ...OWN_ENV, ...prepared.mapped(command.ownEnv), ...portEnv, ...prepared.mapped(command.env?.values) };
        // A program in a container has its settings too. Those of the service alone are not for the check
        const onlyService = Object.keys(serviceEnv).filter((key) => !Object.hasOwn(env, key));
        const args = command.argv.map(prepared.map);
        return exec(onlyService.length > 0 ? ["env", ...onlyService.flatMap((key) => ["-u", key]), ...args] : args, env, { timeoutMs: command.timeoutMs, onOutput: command.onOutput });
      },
    });
    const why = removal ? null : await endedWith(); // Removed already: the time was up
    if (why) throw new ServiceHarnessError(`${name} ${why} while the check was running.${logTail()}`, false);
    return result;
  } finally {
    const isOver = await remove();
    if (logs) {
      await Promise.race([logs.exited, Bun.sleep(1_000)]);
      logs.kill("SIGKILL");
    }
    fs.closeSync(logFd);
    await inv.cleanup();
    if (!isOver) throw notRemoved(engine, containerName, mountDir);
  }
}

