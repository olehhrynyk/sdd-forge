// One scout with stand-ins for the agents. tests/evolve-branches.test.ts starts several at once as real processes.
import { runEvolutionScout } from "../../../src/evolve.ts";
import type { WorkerDriver } from "../../../src/factory/types.ts";

const [root, name] = process.argv.slice(2);
const scores = { real_impact: 5, novelty_vs_codebase: 5, simplicity_fit: 5, pillar_alignment: 5, evidence_strength: 5 };
const answer = (id: WorkerDriver["id"], out: unknown): WorkerDriver => ({
  id,
  async dispatch() {
    await Bun.sleep(300); // Long enough for the runs to overlap
    const text = JSON.stringify(out);
    return { ok: true, summary: text, rawOutput: text, durationMs: 1 };
  },
});

const events: string[] = [];
const res = await runEvolutionScout({
  frameworkRoot: root,
  offline: true,
  sourcesPath: "none.yaml",
  advocateDriver: answer("mock", {
    candidates: [{ title: `Idea ${name}`, slug: `idea-${name}`, scope: "framework", layer: "Loop", problem: "p", evidence: "e", design: "d", fix_level: 1, scores }],
  }),
  skepticDriver: answer("mock", { reviews: [{ candidate_slug: `idea-${name}`, veto: false, critique: "ok", scores }] }),
  onEvent: (msg) => events.push(msg),
});
console.log(JSON.stringify({ winner: res.winners[0], log: res.arenaLogPath, events }));
