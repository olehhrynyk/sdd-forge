import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What this program itself may still start on this computer while a run is `contained`. The code of the project runs in
 * containers then, but git and a few helpers run here, on files that a container has changed. The scope follows every call,
 * also through `await`, so a function deep down does not have to be told.
 */
const scope = new AsyncLocalStorage<boolean>();

/** Whether this is a part of a contained run. */
export const isContainedRun = (): boolean => scope.getStore() === true;

/** Runs `work` as a part of a contained run. Inside of one, `false` changes nothing: nobody gets out again. */
export const inContainedRun = <T>(contained: boolean, work: () => T): T => (contained ? scope.run(true, work) : work());

/**
 * Git without programs that files of the project can name or change: hooks (`core.hooksPath=.husky` is in the tree), the file
 * system monitor, the `ext::` transport and Git LFS, whose server `.lfsconfig` names. LFS files stay pointers then, and
 * `required` has to go with the filters, or git stops at the first one.
 */
export const SAFE_GIT_CONFIG_FLAGS: readonly string[] = [
  "core.hooksPath=/dev/null", "core.fsmonitor=false", "core.sshCommand=false", "protocol.ext.allow=never",
  "filter.lfs.smudge=", "filter.lfs.clean=", "filter.lfs.process=", "filter.lfs.required=false",
].flatMap((setting) => ["-c", setting]);

/** Commands that reach another computer. `core.sshCommand` is a setting of the person, and no container can write to it. */
const NETWORK_VERBS = new Set(["fetch", "push", "pull", "clone", "ls-remote", "remote"]);
/** `-c diff.external=` does not switch it off: git then tries to start a program without a name. */
const DIFF_VERBS = new Set(["diff", "diff-tree", "diff-index", "log", "show"]);
const OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/** The arguments of a git command (without `git`) with the settings above. */
export function withSafeGitFlags(args: readonly string[]): string[] {
  let at = 0;
  while (at < args.length && args[at].startsWith("-")) at += OPTIONS_WITH_VALUE.has(args[at]) ? 2 : 1;
  const verb = args[at];
  const flags = NETWORK_VERBS.has(verb) ? SAFE_GIT_CONFIG_FLAGS.flatMap((flag, i) => (i % 2 === 0 && SAFE_GIT_CONFIG_FLAGS[i + 1] !== "core.sshCommand=false" ? [flag, SAFE_GIT_CONFIG_FLAGS[i + 1]] : [])) : SAFE_GIT_CONFIG_FLAGS;
  // Ours last, because the last setting of a name counts
  return [...args.slice(0, at), ...flags, ...args.slice(at, at + 1), ...(DIFF_VERBS.has(verb) ? ["--no-ext-diff"] : []), ...args.slice(at + 1)];
}
