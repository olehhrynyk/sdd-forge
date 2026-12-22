/**
 * Stands in for `gh` when no real GitHub is wanted: pull requests on top of the bare repository that `origin` points to.
 * Refuses what GitHub refuses, in the same words. State: `github.json` next to the bare repository.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FakePullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
  headRefName: string;
  baseRefName: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  mergeCommit: { oid: string } | null;
  comments: Array<{ body: string }>;
}

export interface FakeGitHub {
  /** As with a branch rule: the base branch only accepts reviewed pull requests. */
  protected?: boolean;
  /** Required checks are still running: `--auto` is accepted, but nothing is merged yet. */
  checking?: boolean;
  pulls: FakePullRequest[];
}

const run = (command: string[], cwd?: string) => {
  const proc = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  return { ok: proc.exitCode === 0, out: proc.stdout.toString().trim(), err: proc.stderr.toString().trim() };
};
const git = (cwd: string | undefined, ...args: string[]) => run(["git", ...args], cwd);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const stateFile = (bare: string) => path.join(path.dirname(bare), "github.json");
export function changeGitHub(bare: string, change: Partial<FakeGitHub>): void {
  fs.writeFileSync(stateFile(bare), JSON.stringify({ ...readGitHub(bare), ...change }, null, 2));
}
export function readGitHub(bare: string): FakeGitHub {
  return fs.existsSync(stateFile(bare)) ? (JSON.parse(fs.readFileSync(stateFile(bare), "utf8")) as FakeGitHub) : { pulls: [] };
}

/** What the "Merge pull request" button does. */
export function mergeOnGitHub(bare: string, number: number, how: "--merge" | "--squash" | "--rebase" = "--merge"): void {
  const hub = readGitHub(bare);
  const pull = hub.pulls.find((p) => p.number === number)!;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "fake-gh-"));
  const as = ["-c", "user.name=GitHub", "-c", "user.email=noreply@github.invalid"];
  try {
    git(undefined, "clone", "-q", "--branch", pull.baseRefName, bare, work);
    const from = `origin/${pull.headRefName}`;
    const title = `${pull.title} (#${pull.number})`;
    const done =
      how === "--squash"
        ? git(work, ...as, "merge", "--squash", from).ok && git(work, ...as, "commit", "-qm", title).ok
        : how === "--rebase"
          ? git(work, ...as, "rebase", "HEAD", from).ok && git(work, "checkout", "-qB", pull.baseRefName).ok
          : git(work, ...as, "merge", "--no-ff", "-m", `Merge pull request #${pull.number}\n\n${pull.title}`, from).ok;
    if (!done || !git(work, "push", "-q", "origin", pull.baseRefName).ok) fail(`X Pull request #${number} is not mergeable: the merge commit cannot be cleanly created.`);
    pull.state = "MERGED";
    pull.mergeCommit = { oid: git(work, "rev-parse", "HEAD").out };
    fs.writeFileSync(stateFile(bare), JSON.stringify(hub, null, 2));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function main([topic, action, ...args]: string[]): void {
  if (topic === "auth") return;
  if (topic !== "pr") fail(`fake gh: unknown command ${topic}`);
  const bare = git(undefined, "remote", "get-url", "origin").out;
  if (!bare) fail("no git remotes found");
  const hub = readGitHub(bare);
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const save = () => fs.writeFileSync(stateFile(bare), JSON.stringify(hub, null, 2));

  if (action === "create") {
    const head = option("--head")!;
    const base = option("--base")!;
    if (!git(bare, "rev-parse", "--verify", `refs/heads/${head}`).ok) fail(`pull request create failed: GraphQL: Head sha can't be blank, Head ref must be a branch (createPullRequest)`);
    if (git(bare, "rev-list", "--count", `${base}..${head}`).out === "0") fail(`pull request create failed: GraphQL: No commits between ${base} and ${head} (createPullRequest)`);
    if (hub.pulls.some((p) => p.headRefName === head && p.state === "OPEN")) fail(`a pull request for branch "${head}" into branch "${base}" already exists`);
    const number = hub.pulls.length + 1;
    const url = `https://github.invalid/ann/shop/pull/${number}`;
    hub.pulls.push({ number, url, title: option("--title")!, body: option("--body")!, headRefName: head, baseRefName: base, state: "OPEN", mergeCommit: null, comments: [] });
    save();
    console.log(url);
    return;
  }

  const pull = hub.pulls.findLast((p) => p.headRefName === args[0] || String(p.number) === args[0]);
  if (!pull) fail(`no pull requests found for branch "${args[0]}"`);
  if (action === "view") {
    const fields = option("--json")!.split(",");
    console.log(JSON.stringify(Object.fromEntries(fields.map((f) => [f, pull[f as keyof FakePullRequest]]))));
  } else if (action === "comment") {
    pull.comments.push({ body: option("--body")! });
    save();
  } else if (action === "merge") {
    if (pull.state === "MERGED") return console.error(`! Pull request ann/shop#${pull.number} was already merged`);
    if (hub.protected) fail(`X Pull request ann/shop#${pull.number} is not mergeable: the base branch policy prohibits the merge.`);
    if (hub.checking && args.includes("--auto")) return;
    mergeOnGitHub(bare, pull.number, args.find((a) => ["--merge", "--squash", "--rebase"].includes(a)) as "--merge");
  } else if (action === "close") {
    pull.state = "CLOSED";
    save();
  } else fail(`fake gh: unknown command pr ${action}`);
}

if (import.meta.main) main(process.argv.slice(2));
