import { AsyncLocalStorage } from "node:async_hooks";
import { runExactly } from "../run-command.ts";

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
/** `-c diff.external=` does not switch it off: git then tries to start a program without a name. Pass `--no-ext-diff --no-textconv`. */
const DIFF_VERBS = new Set(["diff", "diff-tree", "diff-index", "log", "show"]);
const TEXTCONV_ONLY_VERBS = new Set(["grep", "blame"]);
const OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/**
 * Queries git config (without invoking any filters or hooks) for custom external filters, merge drivers,
 * and diff textconv/command entries, returning `-c` overrides that neutralize every single one of them.
 */
function dynamicExternalDriverOverrides(cwd?: string, gitPrefixArgs: readonly string[] = []): string[] {
  // Not through a pipe: an answer that is lost there would leave every filter on
  const proc = runExactly(["git", ...gitPrefixArgs, ...SAFE_GIT_CONFIG_FLAGS, "config", "--list", "--null"], { cwd, stdin: "ignore" });
  if (proc.exitCode !== 0) return [];
  const raw = proc.stdout.toString("utf8");
  const filters = new Set<string>();
  const merges = new Set<string>();
  const diffs = new Set<string>();
  for (const entry of raw.split("\0")) {
    const nl = entry.indexOf("\n");
    const key = (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase();
    const fMatch = /^filter\.(.+)\.(?:clean|smudge|process|required)$/.exec(key);
    if (fMatch && fMatch[1] !== "lfs") filters.add(fMatch[1]);
    const mMatch = /^merge\.(.+)\.driver$/.exec(key);
    if (mMatch) merges.add(mMatch[1]);
    const dMatch = /^diff\.(.+)\.(?:textconv|command)$/.exec(key);
    if (dMatch) diffs.add(dMatch[1]);
  }
  const overrides: string[] = [];
  for (const name of filters) {
    overrides.push("-c", `filter.${name}.clean=`, "-c", `filter.${name}.smudge=`, "-c", `filter.${name}.process=`, "-c", `filter.${name}.required=false`);
  }
  for (const name of merges) {
    overrides.push("-c", `merge.${name}.driver=false`);
  }
  for (const name of diffs) {
    overrides.push("-c", `diff.${name}.textconv=`, "-c", `diff.${name}.command=`);
  }
  return overrides;
}

/** The arguments of a git command (without `git`) with the settings above. */
export function withSafeGitFlags(args: readonly string[], cwd?: string): string[] {
  let at = 0;
  const gitPrefixArgs: string[] = [];
  while (at < args.length && args[at].startsWith("-")) {
    if (OPTIONS_WITH_VALUE.has(args[at])) {
      if (["-C", "--git-dir", "--work-tree"].includes(args[at]) && at + 1 < args.length) {
        gitPrefixArgs.push(args[at], args[at + 1]);
      }
      at += 2;
    } else {
      if (args[at].startsWith("--git-dir=") || args[at].startsWith("--work-tree=")) {
        gitPrefixArgs.push(args[at]);
      }
      at += 1;
    }
  }
  const verb = args[at];
  const baseFlags = NETWORK_VERBS.has(verb) ? SAFE_GIT_CONFIG_FLAGS.flatMap((flag, i) => (i % 2 === 0 && SAFE_GIT_CONFIG_FLAGS[i + 1] !== "core.sshCommand=false" ? [flag, SAFE_GIT_CONFIG_FLAGS[i + 1]] : [])) : SAFE_GIT_CONFIG_FLAGS;
  const dynamicFlags = verb && verb !== "config" && verb !== "init" ? dynamicExternalDriverOverrides(cwd, gitPrefixArgs) : [];
  const verbFlags = DIFF_VERBS.has(verb) ? ["--no-ext-diff", "--no-textconv"] : TEXTCONV_ONLY_VERBS.has(verb) ? ["--no-textconv"] : [];
  // Ours last, because the last setting of a name counts
  return [...args.slice(0, at), ...baseFlags, ...dynamicFlags, ...args.slice(at, at + 1), ...verbFlags, ...args.slice(at + 1)];
}
