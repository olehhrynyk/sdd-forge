(function () {
  "use strict";
  window.SddUiModules = window.SddUiModules || {};

  const KINDS = [
    { kind: "first", label: "First attempts", className: "spend-k1" },
    { kind: "review", label: "First reviews", className: "spend-k2" },
    { kind: "repair", label: "Repairs", className: "spend-k3" },
    { kind: "repeat-review", label: "Repeat reviews", className: "spend-k4" },
  ];

  const usd = (n) => "$" + (Number(n) || 0).toFixed(2);
  const day = (iso) => String(iso || "").slice(0, 16).replace("T", " ");

  function minutes(iso) {
    const m = Math.max(0, Math.round((Date.now() - Date.parse(iso || "")) / 60000));
    return Number.isFinite(m) ? (m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min") : "";
  }

  window.SddUiModules.renderSpendPanel = function renderSpendPanel(panel, snap, helpers) {
    const { el, clear } = helpers;
    const { running, summary, evolve, scoped } = snap.spend;
    clear(panel);

    const card = (title, children, note) =>
      el("div", { className: "card" }, [el("h2", { text: title }), note ? el("div", { className: "muted spend-note", text: note }) : null, ...children]);
    const empty = (text) => el("div", { className: "empty", text });
    /** Columns named in `numbers` are aligned right. */
    const table = (heads, rows, numbers) =>
      el("div", { className: "spend-scroll" }, [
        el("table", {}, [
          el("thead", {}, [el("tr", {}, heads.map((h, i) => el("th", { className: numbers.includes(i) ? "num" : null, text: h })))]),
          el("tbody", {}, rows.map((cells) => el("tr", {}, cells.map((c, i) => el("td", { className: numbers.includes(i) ? "num mono" : null }, [c]))))),
        ]),
      ]);

    // 1. Running now: spent against the limit, and where it is heading
    panel.appendChild(
      card(
        "Running now",
        running.length === 0
          ? [empty("Nothing is running.")]
          : running.map((r) => {
              const top = Math.max(r.limitUsd || 0, r.likelyTotalUsd || 0, r.spentUsd, 0.01);
              const width = (v) => Math.min(100, (v / top) * 100) + "%";
              const over = r.limitUsd && r.likelyTotalUsd > r.limitUsd;
              return el("div", { className: "spend-run" }, [
                el("div", { className: "row-between" }, [
                  el("div", {}, [
                    el("span", { className: "pill pill-info", text: r.kind }),
                    el("strong", { className: "spend-title", text: r.title || r.initiativeId || r.runId }),
                    el("span", { className: "muted", text: r.phase + ", " + minutes(r.startedAt) + (r.agents > 1 ? ", " + r.agents + " agents" : "") }),
                  ]),
                  el("div", { className: "mono" }, [
                    el("strong", { text: usd(r.spentUsd) }),
                    el("span", { className: "muted", text: r.limitUsd ? " of " + usd(r.limitUsd) + " limit" : " spent, no limit" }),
                  ]),
                ]),
                el("div", {
                  className: "spend-meter",
                  role: "img",
                  "aria-label": usd(r.spentUsd) + " spent" + (r.limitUsd ? " of " + usd(r.limitUsd) : "") + (r.likelyTotalUsd ? ", likely to end at " + usd(r.likelyTotalUsd) : ""),
                }, [
                  el("div", { className: "spend-meter-fill", style: "width:" + width(r.spentUsd) }),
                  r.likelyTotalUsd ? el("div", { className: "spend-mark", style: "left:" + width(r.likelyTotalUsd), title: "Likely end: " + usd(r.likelyTotalUsd) }) : null,
                  r.limitUsd && r.limitUsd < top ? el("div", { className: "spend-limit", style: "left:" + width(r.limitUsd), title: "Limit: " + usd(r.limitUsd) }) : null,
                ]),
                r.likelyTotalUsd
                  ? el("div", { className: over ? "spend-warn" : "muted", text: (over ? "⚠ " : "") + "Likely to end at " + usd(r.likelyTotalUsd) + (over ? ", above the limit. The run stops there and asks." : "") })
                  : null,
              ]);
            }),
      ),
    );

    const grid = el("div", { className: "grid-2" });
    panel.appendChild(grid);

    // 2. Last 30 days by source. One measure, so one colour
    if (!scoped) {
      const sources = summary.bySource.map((s) => ({ label: s.source, usd: s.usd, note: s.calls + " calls" }));
      for (const t of (summary.sessions || {}).byTool || []) sources.push({ label: "sessions: " + t.tool, usd: t.usd, note: t.requests + " requests", own: true });
      const most = Math.max(0.01, ...sources.map((s) => s.usd));
      const bars = el("div", { className: "spend-bars" }, sources.sort((a, b) => b.usd - a.usd).map((s) =>
        el("div", { className: "spend-bar-row", title: s.label + ": " + usd(s.usd) + ", " + s.note }, [
          el("div", { className: "spend-bar-label", text: s.label }),
          el("div", { className: "spend-bar-track" }, [el("div", { className: "spend-bar" + (s.own ? " spend-bar-own" : ""), style: "width:" + Math.max(0.5, (s.usd / most) * 100) + "%" })]),
          el("div", { className: "mono num", text: usd(s.usd) }),
        ]),
      ));
      const plans = (summary.plans || []).map((p) =>
        el("div", { className: "muted spend-plan", text: "Plan of " + p.tool + ": " + p.windows.map((w) => Math.round(w.usedPercent) + "% of the " + (w.minutes >= 1440 ? Math.round(w.minutes / 1440) + "-day" : Math.round(w.minutes / 60) + "-hour") + " limit used").join(", ") + " (" + day(p.at) + ")" }),
      );
      grid.appendChild(
        card(
          "Last " + summary.days + " days, by source",
          sources.length === 0 ? [empty("No agent calls recorded yet.")] : [bars, ...plans],
          "List prices. " + (summary.sessions ? "Sessions are your own, from the logs of the tools on this machine." : "Your own sessions are left out of exported files."),
        ),
      );

      // 3. Where it goes
      const parts = KINDS.map((k) => ({ ...k, ...(summary.byKind.find((b) => b.kind === k.kind) || { usd: 0, calls: 0, percent: 0 }) }));
      grid.appendChild(
        card(
          "Where it goes",
          summary.calls === 0
            ? [empty("No agent calls recorded yet.")]
            : [
                el("div", { className: "spend-stack" }, parts.filter((p) => p.percent > 0).map((p) => el("div", { className: p.className, style: "width:" + p.percent + "%", title: p.label + ": " + usd(p.usd) + " (" + p.percent + "%), " + p.calls + " calls" }))),
                el("div", { className: "spend-legend" }, parts.map((p) => el("div", {}, [el("i", { className: "spend-key " + p.className }), p.label + " ", el("strong", { className: "mono", text: p.percent + "%" }), el("span", { className: "muted mono", text: " " + usd(p.usd) })]))),
              ],
          "Repairs and repeat reviews are work that did not pass the first time." + (summary.measuredPercent < 100 && summary.calls > 0 ? " " + summary.measuredPercent + "% is measured, the rest are stopped or silent calls." : ""),
        ),
      );
    }

    // 4. Were the estimates right?
    const { accuracy } = summary;
    grid.appendChild(
      card(
        "Were the estimates right?",
        accuracy.checked.length === 0
          ? [empty("No finished initiative with an estimate yet.")]
          : [table(["Work", "Likely", "Limit", "Real", ""], accuracy.checked.slice().reverse().map((c) => [c.initiative, usd(c.likelyUsd), usd(c.limitUsd), usd(c.realUsd), el("span", { className: "pill " + (c.inside ? "pill-pass" : "pill-fail"), text: c.inside ? "✓ within" : "✕ above" })]), [1, 2, 3])],
        accuracy.finished > 0
          ? accuracy.inside + " of " + accuracy.finished + " finished initiatives stayed within the limit the estimate suggested." + (accuracy.correction !== 1 ? " New estimates are multiplied by " + accuracy.correction.toFixed(2) + "." : "")
          : "The first estimate of an initiative is compared with its real cost once it is done.",
      ),
    );

    // 5. Most expensive
    const about = new Map(evolve.map((e) => [e.run, e.title]));
    panel.appendChild(
      card(
        "Most expensive work",
        summary.work.length === 0
          ? [empty("No agent calls recorded yet.")]
          : [table(["Work", "Cost", "Limit", "Calls", "Repairs"], summary.work.slice(0, 8).map((w) => [el("span", {}, [el("strong", { text: about.get(w.initiative) || w.initiative }), el("span", { className: "muted", text: " " + w.source })]), usd(w.usd), w.limitUsd ? usd(w.limitUsd) : "–", String(w.calls), String(w.repairs)]), [1, 2, 3, 4])],
      ),
    );

    // 6. Evolve
    if (!scoped) {
      panel.appendChild(
        card(
          "Evolve",
          evolve.length === 0
            ? [empty("No evolve run recorded yet.")]
            : [table(["Date", "About", "Models", "Result", "Cost", "Limit"], evolve.slice().reverse().map((e) => [el("span", { className: "mono", text: day(e.at) }), el("span", {}, [el("strong", { text: e.title }), el("span", { className: "muted", text: " " + e.kind })]), el("span", { className: "mono", text: [...new Set(e.models)].join(" + ") }), e.result, usd(e.usd), e.limitUsd ? usd(e.limitUsd) : "–"]), [4, 5])],
          evolve.length > 0 ? "Total of these runs: " + usd(evolve.reduce((sum, e) => sum + e.usd, 0)) : null,
        ),
      );
    }
  };
})();
