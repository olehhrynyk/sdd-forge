(function () {
  "use strict";
  window.SddUiModules = window.SddUiModules || {};

  function svgEl(tag, attrs) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      }
    }
    return node;
  }

  function statusColor(status) {
    const s = String(status || "").toLowerCase();
    if (s === "done" || s === "completed" || s === "pass") return { fill: "#132f21", stroke: "#3fb950", text: "#7ee787" };
    if (s === "in_progress" || s === "running") return { fill: "#0c2d6b", stroke: "#58a6ff", text: "#79c0ff" };
    if (s === "blocked" || s === "failed" || s === "fail") return { fill: "#490202", stroke: "#f85149", text: "#ffa198" };
    return { fill: "#161b22", stroke: "#30363d", text: "#c9d1d9" };
  }

  let lastSelectedDagKey = "";

  window.SddUiModules.renderDagPanel = function renderDagPanel(panel, snap, helpers) {
    const { el, clear, verdictPill } = helpers;
    clear(panel);

    const projects = snap.inbox || [];
    const headerCard = el("div", { className: "card" }, [
      el("h2", { text: "Execution DAG & Task Waves" }),
    ]);

    if (!projects.length || window.__SDD_STATIC_SNAPSHOT__) {
      headerCard.appendChild(
        el("div", {
          className: "empty",
          text: window.__SDD_STATIC_SNAPSHOT__
            ? "Interactive DAG explorer requires live server (`bun run ui`)."
            : "No initiatives discovered in this workspace.",
        }),
      );
      panel.appendChild(headerCard);
      return;
    }

    const select = el("select", { className: "ctrl-select", "aria-label": "Select initiative for DAG" });
    for (const item of projects) {
      const key = item.projectId + "::" + item.initiativeId;
      const opt = el("option", {
        value: key,
        text: item.projectId + " / " + item.initiativeId + " (" + item.stage + ")",
      });
      if (key === lastSelectedDagKey) opt.selected = true;
      select.appendChild(opt);
    }
    if (lastSelectedDagKey && Array.from(select.options).some((o) => o.value === lastSelectedDagKey)) {
      select.value = lastSelectedDagKey;
    }

    const graphContainer = el("div", { className: "dag-canvas-wrap" }, [
      el("div", { className: "muted", text: "Loading DAG waves..." }),
    ]);
    const detailBox = el("div", { className: "card", style: "margin-top:12px" }, [
      el("div", { className: "muted", text: "Click any task node to inspect its seam, dependencies, and output paths." }),
    ]);

    async function loadDag() {
      const [projectId, initiativeId] = String(select.value || "").split("::");
      clear(graphContainer);
      graphContainer.appendChild(el("div", { className: "muted", text: "Loading DAG..." }));
      try {
        const qs = new URLSearchParams();
        if (projectId) qs.set("project", projectId);
        if (initiativeId) qs.set("initiative", initiativeId);
        const res = await fetch("/api/dag?" + qs.toString(), { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        drawDag(data);
      } catch (err) {
        clear(graphContainer);
        graphContainer.appendChild(el("div", { className: "empty", text: "Failed to load DAG: " + err.message }));
      }
    }

    function drawDag(data) {
      clear(graphContainer);
      const waves = data.waves || [];
      if (!waves.length) {
        graphContainer.appendChild(el("div", { className: "empty", text: "No tasks planned for this initiative yet." }));
        return;
      }

      const colW = 230;
      const rowH = 82;
      const nodeW = 190;
      const nodeH = 58;
      const padX = 24;
      const padY = 44;
      const maxRows = Math.max(1, ...waves.map((w) => (w.tasks || []).length));
      const width = Math.max(480, padX * 2 + waves.length * colW);
      const height = Math.max(180, padY + maxRows * rowH + 24);

      const svg = svgEl("svg", {
        viewBox: "0 0 " + width + " " + height,
        width: String(width),
        height: String(height),
        class: "dag-svg",
      });

      const posMap = new Map();
      waves.forEach((w, wi) => {
        const x = padX + wi * colW;
        const label = svgEl("text", { x: x + 4, y: 24, fill: "#8b949e", "font-size": "12", "font-weight": "600" });
        label.textContent = "Wave " + w.waveIndex;
        svg.appendChild(label);

        (w.tasks || []).forEach((t, ti) => {
          const y = padY + ti * rowH;
          posMap.set(t.id, { x, y, task: t });
        });
      });

      // Draw curved dependency edges first
      for (const edge of data.edges || []) {
        const from = posMap.get(edge.from);
        const to = posMap.get(edge.to);
        if (!from || !to) continue;
        const x1 = from.x + nodeW;
        const y1 = from.y + nodeH / 2;
        const x2 = to.x;
        const y2 = to.y + nodeH / 2;
        const midX = Math.round((x1 + x2) / 2);
        const pathEl = svgEl("path", {
          d: "M " + x1 + " " + y1 + " C " + midX + " " + y1 + ", " + midX + " " + y2 + ", " + x2 + " " + y2,
          fill: "none",
          stroke: "#484f58",
          "stroke-width": "1.6",
        });
        svg.appendChild(pathEl);
      }

      // Draw task nodes
      for (const [id, info] of posMap.entries()) {
        const colors = statusColor(info.task.status);
        const g = svgEl("g", { class: "dag-node", style: "cursor:pointer" });
        const rect = svgEl("rect", {
          x: info.x,
          y: info.y,
          width: nodeW,
          height: nodeH,
          rx: 8,
          fill: colors.fill,
          stroke: colors.stroke,
          "stroke-width": "1.5",
        });
        const tId = svgEl("text", {
          x: info.x + 10,
          y: info.y + 20,
          fill: colors.text,
          "font-size": "12",
          "font-weight": "700",
        });
        tId.textContent = id + " · " + String(info.task.status || "pending").toUpperCase();

        const titleStr = String(info.task.title || "");
        const tTitle = svgEl("text", {
          x: info.x + 10,
          y: info.y + 40,
          fill: "#c9d1d9",
          "font-size": "11",
        });
        tTitle.textContent = titleStr.length > 26 ? titleStr.slice(0, 24) + "…" : titleStr;

        g.appendChild(rect);
        g.appendChild(tId);
        g.appendChild(tTitle);
        g.addEventListener("click", () => {
          clear(detailBox);
          detailBox.appendChild(
            el("div", { className: "row-between" }, [
              el("strong", { className: "mono", text: info.task.id + " — " + info.task.title }),
              verdictPill(info.task.status),
            ]),
          );
          if (info.task.seam) {
            detailBox.appendChild(el("div", { className: "muted", style: "margin-top:6px", text: "Seam: " + info.task.seam }));
          }
          detailBox.appendChild(
            el("div", {
              className: "muted mono",
              style: "margin-top:4px",
              text: "Blocked by: " + ((info.task.blockedBy || []).join(", ") || "none"),
            }),
          );
          if ((info.task.outputPaths || []).length) {
            detailBox.appendChild(
              el("div", {
                className: "muted mono",
                style: "margin-top:4px",
                text: "Outputs: " + info.task.outputPaths.join(", "),
              }),
            );
          }
        });
        svg.appendChild(g);
      }

      graphContainer.appendChild(svg);
    }

    select.addEventListener("change", () => {
      lastSelectedDagKey = String(select.value || "");
      void loadDag();
    });
    const refreshBtn = el("button", { className: "btn", text: "Refresh DAG", onClick: () => void loadDag() });
    headerCard.appendChild(el("div", { className: "ctrl-bar" }, [select, refreshBtn]));
    headerCard.appendChild(graphContainer);
    panel.appendChild(headerCard);
    panel.appendChild(detailBox);
    void loadDag();
  };
})();
