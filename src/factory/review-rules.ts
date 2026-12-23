/**
 * Which inputs a reviewer may block for. Without this, a strict model rejects correct work for anything the code or the
 * spec would accept, and finds one more of those in every round.
 */
export const INPUTS_THAT_COUNT =
  "An input counts when the request, the requirements, the code with its comments or its tests show that it occurs, even if nobody named that exact value. One that the code or the spec merely happens to accept is a warning, and so is a value that nobody would enter and that is chosen only to make a calculation fail.";

/** The Factory checks and records by itself. An author who is told to repair that record can only write into it by hand. */
export const RECORD_IS_KEPT_BY_FACTORY =
  "The Factory runs `sdd check` and `sdd compile` itself and writes `checks` and the audit trail in `.sdd/`. What is missing, short or out of date there is not an issue: judge the work, not its record.";

/**
 * For whoever repairs a finding in code. In a large run, 10 of 31 blocking findings were repairs that settled only a part of
 * an earlier one. Often the test that came with the repair could not notice.
 */
export const SETTLE_COMPLETELY =
  "Settle each finding completely, not only the example it names. If no test fails because of it yet, first write one that fails for exactly what the finding says and that would also fail after half a repair; then repair the code until it passes.";

/** Not for a small fix, which changes as little as possible. */
export const REPAIR_IT_ELSEWHERE = "Then look for the same mistake in every other file you may change, and repair it there too.";
