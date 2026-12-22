(function () {
  "use strict";
  window.SddUiModules = window.SddUiModules || {};

  let lastSelectedInspKey = "";
  let lastSubView = "spec";

  window.SddUiModules.renderInspectorPanel = function renderInspectorPanel(panel, snap, helpers) {
    const { el, clear, verdictPill } = helpers;
    clear(panel);

    const card = el("div", { className: "card" }, [
      el("h2", { text: "Spec, Diff & Pull Request Inspector" }),
    ]);

    const projects = snap.inbox || [];
    if (!projects.length || window.__SDD_STATIC_SNAPSHOT__) {
      card.appendChild(
        el("div", {
          className: "empty",
          text: window.__SDD_STATIC_SNAPSHOT__
            ? "The Spec/Diff/PR inspector needs the live UI, not an exported file."
            : "No initiatives discovered in this workspace.",
        }),
      );
      panel.appendChild(card);
      return;
    }

    const select = el("select", { className: "ctrl-select", "aria-label": "Select initiative to inspect" });
    for (const item of projects) {
      const key = item.projectId + "::" + item.initiativeId;
      const opt = el("option", {
        value: key,
        text: item.projectId + " / " + item.initiativeId,
      });
      if (key === lastSelectedInspKey) opt.selected = true;
      select.appendChild(opt);
    }
    if (lastSelectedInspKey && Array.from(select.options).some((o) => o.value === lastSelectedInspKey)) {
      select.value = lastSelectedInspKey;
    }

    let subView = lastSubView;
    const output = el("div", { style: "margin-top:12px" });

    async function loadSubView() {
      const [projectId, initiativeId] = String(select.value || "").split("::");
      clear(output);
      output.appendChild(el("div", { className: "muted", text: "Loading " + subView + "..." }));
      try {
        const qs = new URLSearchParams();
        if (projectId) qs.set("project", projectId);
        if (initiativeId) qs.set("initiative", initiativeId);
        const res = await fetch("/api/inspect/" + subView + "?" + qs.toString(), { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        clear(output);

        if (subView === "spec") {
          output.appendChild(el("h3", { text: "Spec (" + (data.specPath || "spec.md") + ")" }));
          output.appendChild(el("pre", { className: "code-box", text: data.specMd || "(empty)" }));
          output.appendChild(el("h3", { style: "margin-top:12px", text: "Design (" + (data.designPath || "design.md") + ")" }));
          output.appendChild(el("pre", { className: "code-box", text: data.designMd || "(empty)" }));
        } else if (subView === "diff") {
          output.appendChild(el("h3", { text: "Working Tree Diff Stat" }));
          output.appendChild(el("pre", { className: "code-box", text: data.diffStat || "(clean working tree)" }));
          output.appendChild(el("h3", { style: "margin-top:12px", text: "Redacted Diff (bounded)" }));
          output.appendChild(el("pre", { className: "code-box", text: data.diff || "(no unstaged diff)" }));
        } else {
          const prs = data.pullRequests || [];
          if (!prs.length) {
            output.appendChild(el("div", { className: "empty", text: "No pull requests recorded for this project." }));
            return;
          }
          for (const pr of prs) {
            const box = el("div", { className: "card", style: "margin-bottom:10px" }, [
              el("div", { className: "row-between" }, [
                el("strong", { text: pr.id + " · " + pr.title }),
                verdictPill(pr.status),
              ]),
              el("div", { className: "muted mono", style: "margin-top:4px", text: pr.branch + " -> " + pr.baseBranch }),
            ]);
            for (const c of pr.comments || []) {
              box.appendChild(
                el("div", { className: "comment-row" }, [
                  el("div", { className: "row-between" }, [
                    el("span", { className: "mono", text: c.author + " (" + c.stage + ")" }),
                    verdictPill(c.verdict),
                  ]),
                  el("div", { className: "muted", style: "margin-top:4px;white-space:pre-wrap", text: c.body }),
                ]),
              );
            }
            output.appendChild(box);
          }
        }
      } catch (err) {
        clear(output);
        output.appendChild(el("div", { className: "empty", text: "Inspector error: " + err.message }));
      }
    }

    const subButtons = ["spec", "diff", "pr"].map((kind) =>
      el("button", {
        className: "btn" + (kind === subView ? " btn-primary" : ""),
        text: kind.toUpperCase(),
        onClick: (ev) => {
          subView = kind;
          lastSubView = kind;
          for (const b of subButtons) b.classList.remove("btn-primary");
          ev.currentTarget.classList.add("btn-primary");
          void loadSubView();
        },
      }),
    );

    select.addEventListener("change", () => {
      lastSelectedInspKey = String(select.value || "");
      void loadSubView();
    });
    card.appendChild(el("div", { className: "ctrl-bar" }, [select, ...subButtons]));
    card.appendChild(output);
    panel.appendChild(card);
    void loadSubView();
  };
})();
