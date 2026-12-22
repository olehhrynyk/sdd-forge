import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Tests keep locks and worktrees out of the home folder of whoever runs them (see bunfig.toml). */
if (!process.env.SDD_GLOBAL_STATE_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-test-state-"));
  process.env.SDD_GLOBAL_STATE_DIR = dir;
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
