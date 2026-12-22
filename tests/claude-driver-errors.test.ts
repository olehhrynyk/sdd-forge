import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCliDriver } from "../src/factory/drivers/index.ts";

const NOTE = '[claude-code:unrecognized_model] {"model":"claude-opus-5-6","query_source":"sdk"}';
const savedBin = process.env.SDD_CLAUDE_BIN;
const dirs: string[] = [];
afterEach(() => {
  if (savedBin === undefined) delete process.env.SDD_CLAUDE_BIN;
  else process.env.SDD_CLAUDE_BIN = savedBin;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Runs the driver against a stand-in for Claude Code that prints this and ends with this exit code. */
async function dispatch(stdout: string, stderr: string, exitCode: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-errors-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "out"), stdout);
  fs.writeFileSync(path.join(dir, "err"), stderr);
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, `#!/bin/sh\ncat "${dir}/out"\ncat "${dir}/err" >&2\nexit ${exitCode}\n`, { mode: 0o755 });
  process.env.SDD_CLAUDE_BIN = bin;
  return new ClaudeCliDriver().dispatch({
    runId: "r", role: "implementer", stage: "s", model: "claude-opus-5-6", effort: "low", cwd: dir,
    workerPreamblePath: "w", pointers: [], objective: "o", timeoutMs: 10_000, accessMode: "readonly",
  });
}

describe("Why a Claude agent failed", () => {
  test("the reason wins over the note that every call with a newer model prints", async () => {
    const limit = "You've hit your usage limit. It resets at 3am.";
    const res = await dispatch(JSON.stringify({ type: "result", is_error: true, result: limit }), NOTE, 1);
    expect(res).toMatchObject({ ok: false, error: limit, failureKind: "environment" });
  });

  test("other text on stderr is still reported, without the note", async () => {
    const res = await dispatch("", `${NOTE}\nError: cannot read settings`, 1);
    expect(res.error).toBe("Error: cannot read settings");
  });

  test("the note alone is no reason", async () => {
    expect((await dispatch("", NOTE, 137)).error).toBe("claude exited 137");
  });

  test("a successful call is not affected", async () => {
    expect(await dispatch(JSON.stringify({ result: "done" }), NOTE, 0)).toMatchObject({ ok: true, summary: "done", error: undefined });
  });
});
