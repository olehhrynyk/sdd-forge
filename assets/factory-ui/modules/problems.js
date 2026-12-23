(function () {
  "use strict";
  window.SddUiModules = window.SddUiModules || {};

  /** Which problems are unfolded. Kept here, because every update draws the panel anew. */
  const unfolded = new Set();

  const day = (iso) => String(iso || "").slice(0, 16).replace("T", " ");
  const plural = (n, one) => n + " " + one + (n === 1 ? "" : "s");

  window.SddUiModules.renderProblemsPanel = function renderProblemsPanel(panel, snap, helpers) {
    const { el, clear, copyCmdBox, selectProduct } = helpers;
    clear(panel);

    const card = (title, children, note) =>
      el("div", { className: "card" }, [el("h2", { text: title }), note ? el("div", { className: "muted spend-note", text: note }) : null, ...children]);
    const empty = (text) => el("div", { className: "empty", text });
    const table = (heads, rows) =>
      el("div", { className: "spend-scroll" }, [
        el("table", {}, [el("thead", {}, [el("tr", {}, heads.map((text) => el("th", { text })))]), el("tbody", {}, rows)]),
      ]);
    const cell = (...children) => el("td", {}, children);

    const products = snap.problems || [];
    if (products.length === 0) {
      panel.appendChild(card("Problems", [empty("No project found.")]));
      return;
    }
    if (products.length > 1) {
      const times = (p) => (p.summary ? p.summary.problems.reduce((sum, x) => sum + x.count, 0) : 0);
      panel.appendChild(
        card(
          "Problems by project",
          [
            table(
              ["Project", "Runs", "What went wrong most often", "Merges"],
              products
                .slice()
                .sort((a, b) => times(b) - times(a))
                .map((p) => {
                  const name = el("button", { className: "btn", text: p.projectId, onClick: () => selectProduct(p.projectId, "", { keepTab: true }) });
                  if (!p.summary) return el("tr", {}, [cell(name), el("td", { colspan: "3", className: "muted", text: "The settings of this project cannot be read." })]);
                  const { runs, problems, merges, mergesUndone } = p.summary;
                  const most = problems.slice(0, 3).map((x) => x.code + " " + x.count).join(", ") + (problems.length > 3 ? ", and " + (problems.length - 3) + " more" : "");
                  return el("tr", {}, [
                    cell(name),
                    el("td", { className: "mono", text: String(runs) }),
                    el("td", { className: problems.length > 0 ? "mono" : "muted", text: most || "Nothing recorded" }),
                    el("td", { className: "mono", text: merges + (mergesUndone > 0 ? " (" + mergesUndone + " undone)" : "") }),
                  ]);
                }),
            ),
          ],
          "The last " + plural((products.find((p) => p.summary) || { summary: { days: 30 } }).summary.days, "day") + ". The number is in how many runs it happened. Open a project for the details.",
        ),
      );
      return;
    }

    const product = products[0];
    const s = product.summary;
    if (!s) {
      panel.appendChild(card("Problems", [empty("The settings of this project cannot be read, so there is no summary."), copyCmdBox(product.command)]));
      return;
    }
    const draw = () => renderProblemsPanel(panel, snap, helpers);
    const period = plural(s.days, "day");

    // 1. What went wrong
    const trend = (p) =>
      p.before === 0
        ? el("span", { className: "pill pill-info", text: "new" })
        : el("span", { className: "pill " + (p.count > p.before ? "pill-warn" : p.count < p.before ? "pill-pass" : ""), text: p.count > p.before ? "▲ more" : p.count < p.before ? "▼ fewer" : "= same" });
    const rows = s.problems.flatMap((p) => {
      const key = product.projectId + " " + p.code;
      const records = product.records && product.records[p.code];
      const isOpen = Boolean(records) && unfolded.has(key);
      const row = el("tr", {}, [
        cell(
          el("strong", { className: "mono", text: p.code }),
          el("div", { className: "muted", text: p.about }),
          records
            ? el("button", {
                className: "btn problem-toggle",
                "aria-expanded": String(isOpen),
                text: isOpen ? "Hide records" : "Show records",
                onClick: () => {
                  if (isOpen) unfolded.delete(key);
                  else unfolded.add(key);
                  draw();
                },
              })
            : null,
        ),
        el("td", { className: "mono", text: String(p.count) }),
        el("td", { className: "mono" }, [p.before + " ", trend(p)]),
        el("td", { className: p.stages.length > 0 ? "" : "muted", text: p.stages.map((x) => x.stage + " " + x.count).join(", ") || "–" }),
        el("td", { className: "mono", text: day(p.last) }),
      ]);
      if (!isOpen) return [row];
      const details = el("td", { colspan: "5" }, [
        el("div", { className: "muted spend-note", text: (records.total > records.latest.length ? "The latest " + records.latest.length + " of " + records.total + " records. " : "") + "Only for you: these texts can name files, tables and people." }),
        ...records.latest.map((r) =>
          el("div", { className: "problem-record" }, [
            el("div", { className: "muted mono", text: [day(r.at), r.stage, r.initiativeId, r.runId].filter(Boolean).join(" · ") }),
            el("div", { text: r.text }),
          ]),
        ),
      ]);
      return [row, el("tr", {}, [details])];
    });
    panel.appendChild(
      card(
        "What went wrong",
        [s.problems.length === 0 ? empty(s.runs === 0 ? "No run in this time." : "Nothing that was recorded.") : table(["Problem", "Runs", "Before", "Stage", "Last time (UTC)"], rows)],
        "The last " + period + ", " + plural(s.runs, "run") + ", all initiatives of this project. “Runs” is in how many runs it happened, “Before” the same for the " + period + " before." +
          (product.records ? "" : " The text of each record is only shown in the dashboard on the computer it was made on."),
      ),
    );

    // 2. Merges
    const held = s.merges - s.mergesUndone;
    panel.appendChild(card(
      "Merges",
      s.merges === 0
        ? [empty("No merge in this time.")]
        : [
            el("div", { className: "spend-stack", role: "img", "aria-label": held + " still there, " + s.mergesUndone + " undone" }, [
              held > 0 ? el("div", { className: "spend-k2", style: "width:" + (held / s.merges) * 100 + "%" }) : null,
              s.mergesUndone > 0 ? el("div", { className: "spend-k3", style: "width:" + (s.mergesUndone / s.merges) * 100 + "%" }) : null,
            ]),
            el("div", { className: "spend-legend" }, [
              el("div", {}, [el("i", { className: "spend-key spend-k2" }), "Still there ", el("strong", { className: "mono", text: String(held) })]),
              el("div", {}, [el("i", { className: "spend-key spend-k3" }), "Undone ", el("strong", { className: "mono", text: String(s.mergesUndone) })]),
            ]),
          ],
      "Undone merges are looked for when a run starts and by the command of the summary, not by this page. Only git revert is noticed.",
    ));

    // 3. To pass on
    const text = el("pre", { className: "summary-pre problem-text", text: product.text });
    const copy = el("button", {
      className: "btn",
      text: "Copy",
      onClick: () => {
        const select = () => {
          window.getSelection().selectAllChildren(text);
          copy.textContent = "Selected: copy it with the keyboard";
        };
        // A page opened from a file may not use the clipboard
        if (!navigator.clipboard) return select();
        navigator.clipboard.writeText(product.text).then(() => {
          copy.textContent = "Copied";
          setTimeout(() => { copy.textContent = "Copy"; }, 1200);
        }, select);
      },
    });
    panel.appendChild(card(
      "Summary to pass on",
      [text, el("div", { className: "problem-copy" }, [copy]), copyCmdBox(product.command)],
      "For whoever helps you with SDD Forge. Nothing is sent: you copy it and decide who gets it. The command does the same in a terminal, with --days for another time.",
    ));
  };
})();
