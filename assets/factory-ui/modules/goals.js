(function () {
  "use strict";
  window.SddUiModules = window.SddUiModules || {};

  const usd = (n) => "$" + (Number(n) || 0).toFixed(2);
  const day = (iso) => String(iso || "").slice(0, 16).replace("T", " ");
  const words = (text) => String(text || "").replace(/_/g, " ");

  const GOOD = new Set(["VERIFIED", "HANDED_OFF", "MERGED", "DELIVERED", "PASS", "COMPLETED", "pass", "completed", "merged", "delivered"]);
  const BAD = new Set(["FAILED", "ENVIRONMENT_FAILURE", "BUDGET_EXCEEDED", "CANCELLED", "UNREADABLE", "FAIL", "failed", "fail", "timeout", "missing_binary", "empty_summary", "crashed"]);
  const WAITS = new Set(["PLAN_GATE", "PAUSED", "WAITING_FOR_HUMAN", "PAUSED_VENDOR_LIMIT", "INCONCLUSIVE", "UNKNOWN_EFFECT", "NOT_STARTED"]);
  const pillClass = (status) => "pill " + (GOOD.has(status) ? "pill-pass" : BAD.has(status) ? "pill-fail" : WAITS.has(status) ? "pill-warn" : "pill-info");

  /** Only an https address without a name and password in it becomes a link. */
  function safeUrl(raw) {
    try {
      const url = new URL(String(raw || ""));
      return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }

  window.SddUiModules.renderGoalsPanel = function renderGoalsPanel(panel, snap, helpers) {
    const { el, clear, copyCmdBox, fmtMs } = helpers;
    const goals = snap.goals || [];
    const runs = snap.toolRuns || [];
    clear(panel);

    const pill = (status, text) => el("span", { className: pillClass(status), text: text || words(status) });
    const empty = (text) => el("div", { className: "empty", text });
    const cell = (text, className) => el("td", { className: className || null, text: text === null || text === undefined || text === "" ? "–" : String(text) });
    const table = (heads, rows) =>
      el("div", { className: "spend-scroll" }, [
        el("table", {}, [el("thead", {}, [el("tr", {}, heads.map((text) => el("th", { text })))]), el("tbody", {}, rows)]),
      ]);
    const fact = (label, value) => el("div", { className: "detail-cell" }, [el("div", { className: "label", text: label }), el("div", { className: "val" }, Array.isArray(value) ? value : [String(value)])]);
    const list = (label, items, className) =>
      items && items.length > 0 ? el("div", { className: "goal-line" }, [el("strong", { text: label + ": " }), el("span", { className: className || null, text: items.join(", ") })]) : null;

    function pullRequest(g) {
      if (!g.prId && !g.prUrl) return el("td", { className: "muted", text: "–" });
      const name = g.prId ? "#" + String(g.prId).replace(/^#/, "") : "Pull request";
      const url = safeUrl(g.prUrl);
      return el("td", { className: "mono" }, [
        url ? el("a", { className: "goal-link", href: url, target: "_blank", rel: "noopener noreferrer", text: name }) : el("span", { text: name }),
        g.prBaseBranch ? el("div", { className: "muted", text: "into " + g.prBaseBranch }) : null,
      ]);
    }

    function spendOf(goal) {
      const said = usd(goal.spentUsd) + (goal.limitUsd !== null ? " of " + usd(goal.limitUsd) : ", no limit");
      return fact("Spent", [
        said,
        goal.limitUsd > 0 ? el("progress", { className: "goal-spend" + (goal.spentUsd >= goal.limitUsd ? " goal-spend-over" : ""), max: goal.limitUsd, value: Math.min(goal.spentUsd, goal.limitUsd), "aria-label": said }) : null,
      ].filter(Boolean));
    }

    function dossierOf(d) {
      return el("div", { className: "goal-dossier" }, [
        el("h3", { text: "Why it stopped" }),
        ...(d.clusters.length === 0 ? [el("div", { className: "muted", text: "Nothing failed: it waits for a decision." })] : []),
        ...d.clusters.map((c) =>
          el("div", { className: "goal-cluster" }, [
            el("span", { className: "pill pill-fail", text: c.category + " " + c.count + "×" }),
            el("span", { className: "pill", text: "layer: " + c.failureLayer }),
            el("span", { className: "pill", text: "preventable at: " + c.preventableAt }),
            el("span", { className: "muted", text: c.confidence === "exact" ? "certain" : "suspected" }),
            el("div", { text: c.summary }),
          ]),
        ),
        list("Passed", d.passedOutcomes),
        list("Remaining", d.remainingOutcomes),
        list("Not verified, so neither passed nor failed", d.unverifiedGaps),
        ...d.toolRuns.map((r) => el("div", { className: "goal-line" }, [pill(r.status), " ", el("span", { className: "mono", text: r.command || r.kind }), el("div", { className: "muted mono goal-path", text: "log: " + (r.logPath || "none") })])),
        d.nextActions.length > 0 ? el("h3", { text: "What to do next" }) : null,
        ...d.nextActions.map((command) => copyCmdBox(command)),
      ]);
    }

    function goalCard(goal) {
      const heading = el("h2", {}, [pill(goal.status), el("span", { text: goal.title || goal.goalId })]);
      const subtitle = el("div", { className: "muted mono spend-note", text: [goal.projectId, goal.goalId, goal.updatedAt ? "updated " + day(goal.updatedAt) + " UTC" : ""].filter(Boolean).join(" · ") });
      if (goal.status === "UNREADABLE") return el("div", { className: "card" }, [heading, subtitle, el("div", { className: "warn-banner", text: "Its database cannot be read" + (goal.unreadableReason ? ": " + goal.unreadableReason : ".") })]);
      if (goal.status === "NOT_STARTED") return el("div", { className: "card" }, [heading, subtitle, el("div", { className: "muted", text: "It has not been run yet." })]);
      return el("div", { className: "card" }, [
        heading,
        subtitle,
        el("div", { className: "detail-grid" }, [
          spendOf(goal),
          fact("Delivery", words(goal.deliveryMode) + (goal.deliveryPhase !== "none" ? ": " + words(goal.deliveryPhase) : "")),
          fact("Plan revision", goal.planRevision),
          fact("Base and candidate", goal.baseBranch + (goal.candidateSha ? " @ " + goal.candidateSha : ", no candidate yet")),
          fact("Repairs", goal.repairsUsed),
          fact("Waiting approvals", goal.pendingApprovalsCount),
          fact("Notes / observer / recordings", goal.steeringNotesCount + " / " + goal.observerEventsCount + " / " + goal.recordingsCount),
        ]),
        goal.problemCode || goal.problemDetail ? el("div", { className: "warn-banner", text: [goal.problemCode, goal.problemDetail].filter(Boolean).join(": ") }) : null,
        goal.outcomes.length > 0
          ? el("div", { className: "goal-outcomes" }, goal.outcomes.map((o) => el("span", { className: pillClass(o.verdict), title: o.summary || null, text: o.outcomeId + " " + o.verdict + " (" + (o.testsExecuted - o.testsFailed) + "/" + o.testsExecuted + ")" })))
          : el("div", { className: "muted", text: "No outcome is proven on the files as they are now." }),
        goal.groups.length > 0
          ? table(["Group", "Engine", "Status", "Delivery", "Pull request", "Repairs", "Problem"], goal.groups.map((g) =>
              el("tr", {}, [
                cell(g.groupId, "mono"), cell(g.engine), el("td", {}, [pill(g.status)]), cell(g.deliveryPhase === "none" ? "" : words(g.deliveryPhase)), pullRequest(g), cell(g.repairsUsed, "mono"),
                cell([g.deliveryProblemCode, g.deliveryProblemDetail].filter(Boolean).join(": "), "goal-path"),
              ]),
            ))
          : null,
        goal.dossier ? dossierOf(goal.dossier) : null,
      ]);
    }

    /** Of all projects, also when one is selected: a goal belongs to one, but the models and the skills are the same for all. */
    function scorecardStrip(s) {
      return el("div", { className: "card" }, [
        el("h2", { text: "Scorecard" }),
        el("div", { className: "muted spend-note", text: "All goals of this workspace in the last " + (Number(s.days) || 0) + " days. More: sdd goal scorecard" }),
        el("div", { className: "detail-grid" }, [
          fact("Cost per delivered outcome", s.costPerDeliveredOutcomeUsd === null ? "–" : usd(s.costPerDeliveredOutcomeUsd)),
          fact("Delivered runs / outcomes", (Number(s.deliveredRuns) || 0) + " / " + (Number(s.deliveredOutcomes) || 0)),
          fact("Abandoned calls and repairs", usd(s.abandonedOrRetrySpendUsd)),
          fact("Corrections per delivered run", s.humanInterventionsPerDeliveredRun === null ? "–" : (Number(s.humanInterventionsPerDeliveredRun) || 0).toFixed(2)),
          fact("Clean deliveries in a row", (Number(s.cleanStreak) || 0) + (s.cleanStreak > 0 ? " (at most " + (Number(s.upperFailureBound95) * 100).toFixed(1) + "% fail, 95% sure)" : "")),
          fact("Checkers without a finding", Number(s.lowRoiRolesCount) || 0),
          fact("Skills to try without", Number(s.ablationSuggestionsCount) || 0),
        ]),
        s.legacyHistoryUnavailable ? el("div", { className: "muted", text: "Some goals were run before deliveries were written down. What they delivered is not counted." }) : null,
      ]);
    }

    if (snap.goalScorecard && goals.length > 0) panel.appendChild(scorecardStrip(snap.goalScorecard));
    if (goals.length === 0) panel.appendChild(el("div", { className: "card" }, [el("h2", { text: "Goals" }), empty("No goal yet. “sdd goal init” makes one.")]));
    for (const goal of goals) panel.appendChild(goalCard(goal));

    const counts = (r) => (r.counts ? r.counts.passed + " pass, " + r.counts.failed + " fail, " + r.counts.skipped + " skip" : "");
    const showsProject = new Set(runs.map((r) => r.projectId)).size > 1;
    panel.appendChild(
      el("div", { className: "card" }, [
        el("h2", { text: "Recent test and tool runs" }),
        el("div", { className: "muted spend-note", text: "Written down before each run starts and when it ends. “empty summary” is a test runner that ended without an error and yet ran no test." }),
        runs.length === 0
          ? empty("Nothing has run yet.")
          : table(["Status", "What", "Started (UTC)", "Took", "Tests", "Log"], runs.map((r) =>
              el("tr", {}, [
                el("td", {}, [pill(r.status)]),
                el("td", {}, [
                  el("span", { className: "mono goal-path", text: r.command || r.kind }),
                  el("div", { className: "muted", text: [showsProject ? r.projectId : "", r.kind, r.goalId ? "goal " + r.goalId : ""].filter(Boolean).join(" · ") }),
                  r.status !== "pass" && r.summary ? el("div", { text: r.summary }) : null,
                ]),
                cell(day(r.startedAt), "mono"),
                cell(r.durationMs === null ? "" : fmtMs(r.durationMs), "mono"),
                cell(counts(r), "mono"),
                cell(r.logPath, "mono goal-path"),
              ]),
            )),
      ]),
    );
  };
})();
