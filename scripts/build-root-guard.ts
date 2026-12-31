#!/usr/bin/env bun
/**
 * The write guard for sessions opened at the root of this repository, where people and agents extend the framework.
 * `sdd compile` only writes into projects, and the root is none. The guard is the one every product with
 * `governance.protect_checkout` gets. With it comes the hook of the live observer, which is off until a person turns it on.
 *
 *   bun run guard          writes it
 *   bun run guard:check    fails when it is out of date
 */
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_EDIT_TOOLS, CLAUDE_READ_TOOLS, CLAUDE_STOP_PATH, CLAUDE_WORKTREES, claudeHook, claudeStopHooks, CODEX_GUARD_PATH, codexHooksConfig, renderPreToolUseHook, renderStopObserveHook } from "../src/adapters/runtimes.ts";

const CLAUDE_GUARD_PATH = ".claude/hooks/sdd-pre-tool-use.sh";

export function rootGuardFiles(): Record<string, string> {
  const guarded = (matcher: string) => ({ matcher, hooks: [{ type: "command", command: claudeHook(CLAUDE_GUARD_PATH) }] });
  return {
    ".claude/settings.json": `${JSON.stringify({ hooks: { PreToolUse: [guarded(CLAUDE_EDIT_TOOLS), guarded(CLAUDE_READ_TOOLS)], Stop: claudeStopHooks(CLAUDE_STOP_PATH) }, ...CLAUDE_WORKTREES }, null, 2)}\n`,
    [CLAUDE_GUARD_PATH]: renderPreToolUseHook({ id: "claude-code" }, true),
    [CLAUDE_STOP_PATH]: renderStopObserveHook("bun --no-env-file src/cli.ts"),
    ".codex/hooks.json": codexHooksConfig(),
    [CODEX_GUARD_PATH]: renderPreToolUseHook({ id: "codex" }, true),
  };
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..");
  const outdated = Object.entries(rootGuardFiles()).filter(([file, content]) => {
    const full = path.join(root, file);
    return !fs.existsSync(full) || fs.readFileSync(full, "utf8") !== content;
  });
  if (process.argv.includes("--check")) {
    for (const [file] of outdated) console.error(`Out of date: ${file}. Run: bun run guard`);
    if (outdated.length === 0) console.log("PASS: The write guard at the root is up to date.");
    process.exit(outdated.length > 0 ? 1 : 0);
  }
  for (const [file, content] of outdated) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content, { mode: file.endsWith(".sh") ? 0o755 : 0o644 });
    console.log(`Wrote ${file}`);
  }
}
