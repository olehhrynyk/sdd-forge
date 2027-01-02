(function () {
  "use strict";

  let rawSnapshot = null;
  let currentSnapshot = null;
  let selectedProduct = null; // { projectId, initiativeId } | null
  let fleetQuery = "";
  let fleetBucket = "all"; // "all" | "needs_approval" | "blocked" | "healthy" | "has_spend"
  let fleetSort = "urgency"; // "urgency" | "spend" | "name"
  let activeTab = "overview";
  let selectedTimelineIdx = 0;
  let selectedStepIdx = 0;
  let playTimer = null;

  function parseProductHash() {
    const raw = String(window.location.hash || "");
    if (!raw.startsWith("#product=")) return null;
    const payload = raw.slice("#product=".length);
    const parts = payload.split("/");
    if (!parts[0]) return null;
    try {
      const projectId = decodeURIComponent(parts[0]);
      const initiativeId = parts[1] ? decodeURIComponent(parts.slice(1).join("/")) : "";
      return { projectId, initiativeId };
    } catch {
      return null;
    }
  }

  function productHash(sel) {
    if (!sel) return "";
    return "#product=" + encodeURIComponent(sel.projectId) + (sel.initiativeId ? "/" + encodeURIComponent(sel.initiativeId) : "");
  }

  function productLabel(sel) {
    return sel.initiativeId && sel.initiativeId !== sel.projectId ? sel.projectId + " / " + sel.initiativeId : sel.projectId;
  }

  // pushState (not replaceState) so browser Back returns from a product to the fleet.
  function writeProductHash(sel) {
    try {
      const targetHash = productHash(sel);
      if (window.location.hash !== targetHash) {
        window.history.pushState(null, "", window.location.pathname + window.location.search + targetHash);
      }
    } catch {
      // Ignore history restrictions in sandboxed views
    }
  }

  function switchToTab(tabName) {
    activeTab = tabName || "overview";
    document.querySelectorAll(".tab").forEach((b) => {
      const isAct = b.getAttribute("data-tab") === activeTab;
      b.classList.toggle("active", isAct);
      b.setAttribute("aria-selected", isAct ? "true" : "false");
    });
    document.querySelectorAll(".panel").forEach((p) => {
      p.classList.toggle("active", p.id === "panel-" + activeTab);
    });
  }

  function applySelection(sel, opts) {
    selectedProduct = sel;
    selectedTimelineIdx = 0;
    selectedStepIdx = 0;
    stopReplayTimer();
    if (!opts || !opts.keepTab) switchToTab("overview");
    if (rawSnapshot) renderAll(rawSnapshot);
    if (!opts || !opts.keepTab) window.scrollTo(0, 0);
  }

  function selectProduct(projectId, initiativeId, opts) {
    if (!projectId) return;
    const sel = { projectId, initiativeId: initiativeId || "" };
    writeProductHash(sel);
    applySelection(sel, opts);
  }

  function clearSelectedProduct(opts) {
    writeProductHash(null);
    applySelection(null, opts);
  }

  // A hand-written #product=<id> link has no initiative: pin it to that product's first one.
  function resolveSelection(snap, sel) {
    if (!sel || sel.initiativeId) return sel;
    const first = (snap.inbox || []).find((it) => it.projectId === sel.projectId);
    return first ? { projectId: first.projectId, initiativeId: first.initiativeId } : sel;
  }

  function buildScopedSnapshot(snap, sel) {
    if (!sel) return snap;
    const matchItem = (pId, iId) => {
      if (pId !== sel.projectId) return false;
      if (sel.initiativeId && iId && iId !== sel.initiativeId) return false;
      return true;
    };
    const inbox = (snap.inbox || []).filter((it) => matchItem(it.projectId, it.initiativeId));
    const matchedRelPaths = new Set(inbox.map((it) => it.projectRelPath).filter(Boolean));
    const timelines = (snap.timelines || []).filter((t) => matchItem(t.projectId, t.initiativeId));
    const runHistory = (snap.runHistory || []).filter((r) => matchItem(r.projectId, r.initiativeId));
    const prs = (snap.prs || []).filter((p) => matchItem(p.projectId, p.initiativeId));
    const boardGists = (snap.boardGists || []).filter((g) => g.projectId === sel.projectId);
    const governance = (snap.governance || []).filter((g) => matchItem(g.projectId, g.initiativeId));
    const activeRuns = (snap.activeRuns || []).filter((r) => matchItem(r.projectId, r.initiativeId));
    const supervisedRuns = (snap.supervisedRuns || []).filter((r) => matchItem(r.projectId, r.initiativeId));
    const qaReports = (snap.qaReports || []).filter(
      (q) => q.projectId === sel.projectId || (q.projectRelPath && matchedRelPaths.has(q.projectRelPath)),
    );
    const evidence = (snap.evidence || []).filter(
      (e) => e.projectId === sel.projectId || (e.projectRelPath && matchedRelPaths.has(e.projectRelPath)),
    );

    const nonStale = activeRuns.filter((r) => !r.stale);
    const activeWorkers = nonStale.reduce((sum, r) => sum + Object.keys(r.activeWorkers || {}).length, 0);
    // Totals come from the server-computed row: runHistory is capped, so re-summing it here would undercount.
    const item = inbox[0] || {};

    const spend = snap.spend && {
      ...snap.spend,
      scoped: true,
      running: snap.spend.running.filter((r) => matchItem(r.projectId, r.initiativeId)),
      summary: {
        ...snap.spend.summary,
        work: snap.spend.summary.work.filter((w) => matchItem(w.project, w.initiative)),
        accuracy: { ...snap.spend.summary.accuracy, checked: snap.spend.summary.accuracy.checked.filter((c) => matchItem(c.project, c.initiative)) },
      },
    };

    return {
      ...snap,
      spend,
      problems: (snap.problems || []).filter((p) => p.projectId === sel.projectId),
      // Of the whole project: a goal has initiatives of its own
      goals: (snap.goals || []).filter((g) => g.projectId === sel.projectId),
      toolRuns: (snap.toolRuns || []).filter((r) => r.projectId === sel.projectId),
      overview: {
        ...snap.overview,
        products: inbox.length > 0 ? 1 : 0,
        initiatives: inbox.length,
        activeRuns: nonStale.length,
        activeWorkers,
        staleRuns: activeRuns.length - nonStale.length,
        pendingGates: inbox.filter((i) => i.bucket === "needs_approval").length,
        blockedCount: inbox.filter((i) => i.bucket === "blocked").length,
        totalTokens: item.latestTokens || 0,
        totalCostUsd: item.latestCostUsd || 0,
        ledgerTokens: item.ledgerTokens || 0,
        ledgerCostUsd: item.ledgerCostUsd || 0,
        ledgerRuns: item.ledgerRuns || 0,
        estimatedRunSharePct: item.estimatedRunSharePct || 0,
      },
      inbox,
      timelines,
      runHistory,
      prs,
      boardGists,
      governance,
      activeRuns,
      supervisedRuns,
      qaReports,
      evidence,
    };
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "className") node.className = v;
        else if (k === "text") node.textContent = String(v);
        // CSSOM, not setAttribute: the page CSP (style-src 'self') drops style attributes.
        else if (k === "style") node.style.cssText = String(v);
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, String(v));
      }
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child === null || child === undefined) continue;
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtMs(ms) {
    if (!ms || ms < 0) return "0ms";
    if (ms < 1000) return Math.round(ms) + "ms";
    const s = ms / 1000;
    if (s < 60) return s.toFixed(1) + "s";
    const m = Math.floor(s / 60);
    return m + "m " + Math.round(s % 60) + "s";
  }

  function fmtTokens(n) {
    return (Number(n) || 0).toLocaleString("en-US");
  }

  function fmtTokensCompact(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + "M tokens";
    if (v >= 10_000) return (v / 1_000).toFixed(1) + "k tokens";
    if (v >= 1_000) return (v / 1_000).toFixed(2) + "k tokens";
    return v.toLocaleString("en-US") + " tokens";
  }

  function fmtUsd(n) {
    return "$" + (Number(n) || 0).toFixed(4);
  }

  function fmtUsdCompact(n) {
    const v = Number(n) || 0;
    if (v === 0) return "$0.00";
    if (v >= 1) return "$" + v.toFixed(2);
    return "$" + v.toFixed(4);
  }

  function ageSec(iso) {
    const t = Date.parse(iso || "");
    if (!Number.isFinite(t)) return "--";
    const diff = Math.max(0, Math.round((Date.now() - t) / 1000));
    return diff < 60 ? diff + "s ago" : Math.floor(diff / 60) + "m " + (diff % 60) + "s ago";
  }

  function verdictPill(v) {
    const up = String(v || "").toUpperCase();
    let cls = "pill";
    if (up === "PASS" || up === "DONE" || up === "MERGED" || up === "APPROVED" || up === "HEALTHY") cls += " pill-pass";
    else if (up === "FAIL" || up === "BLOCKED" || up === "STALLED" || up === "ENVIRONMENT_FAILURE" || up === "BUDGET_EXCEEDED") cls += " pill-fail";
    else if (up === "PAUSED" || up === "NEEDS_APPROVAL" || up === "PENDING" || up === "STALE" || up === "NO_UNDO" || up === "UNRELIABLE" || up === "ESTIMATED" || up === "MIXED") cls += " pill-warn";
    else cls += " pill-info";
    return el("span", { className: cls, text: up || "UNKNOWN" });
  }

  // Coloured by gate status, and in gate order (context.yaml order is not guaranteed).
  function gatePills(gates) {
    return (gates || [])
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }))
      .map((g) => {
        const pill = verdictPill(g.status);
        pill.textContent = (g.id + ": " + g.status).toUpperCase();
        return pill;
      });
  }

  function fmtRuns(n) {
    return n + (n === 1 ? " run" : " runs");
  }

  function copyCmdBox(cmd) {
    const btn = el("button", {
      className: "btn",
      text: "Copy CLI",
      onClick: () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(cmd).then(() => {
            btn.textContent = "Copied";
            setTimeout(() => { btn.textContent = "Copy CLI"; }, 1200);
          }).catch(() => {});
        }
      },
    });
    // Selecting or copying a command must not trigger the clickable row around it.
    return el("div", { className: "cmd-box", onClick: (ev) => ev.stopPropagation() }, [
      el("span", { className: "cmd-text", text: cmd }),
      btn,
    ]);
  }

  function renderKpis(snap) {
    const grid = document.getElementById("kpi-grid");
    clear(grid);
    const o = snap.overview;
    const scopedItem = selectedProduct ? snap.inbox[0] : null;
    const cards = [
      scopedItem
        ? { label: "Tasks Done", val: scopedItem.tasksDone + " / " + scopedItem.tasksTotal }
        : { label: "Products / Inits", val: o.products + " / " + o.initiatives },
      { label: "Active Workers", val: String(o.activeWorkers) },
      { label: "Pending Gates", val: String(o.pendingGates) },
      { label: "Blocked", val: String(o.blockedCount) },
      {
        label: "Latest Run Spend",
        val: fmtUsdCompact(o.totalCostUsd),
        sub: fmtTokensCompact(o.totalTokens),
        title: "Latest timeline snapshots: " + fmtUsd(o.totalCostUsd) + " (" + fmtTokens(o.totalTokens) + " tokens)",
      },
    ];
    if (typeof o.ledgerTokens === "number" && o.ledgerTokens > 0) {
      const estTag = o.estimatedRunSharePct > 20 ? " · " + o.estimatedRunSharePct + "% est" : "";
      const runTag = o.ledgerRuns > 0 ? " (" + fmtRuns(o.ledgerRuns) + ")" : "";
      cards.push({
        label: "All-Time Spend" + runTag,
        val: fmtUsdCompact(o.ledgerCostUsd),
        sub: fmtTokensCompact(o.ledgerTokens) + estTag,
        title: "Cumulative factory-runs.tsv ledger: " + fmtUsd(o.ledgerCostUsd) + " (" + fmtTokens(o.ledgerTokens) + " tokens)",
      });
    }
    for (const c of cards) {
      grid.appendChild(el("div", { className: "kpi-card", title: c.title || null }, [
        el("div", { className: "kpi-label", text: c.label }),
        el("div", { className: "kpi-value", text: c.val }),
        c.sub ? el("div", { className: "kpi-sub", text: c.sub }) : null,
      ]));
    }
    document.getElementById("tab-workers-count").textContent = String(o.activeWorkers);
    document.getElementById("tab-replay-count").textContent = String(snap.timelines.length);
    document.getElementById("tab-spend-count").textContent = String(((snap.spend || {}).running || []).length);
    document.getElementById("tab-goals-count").textContent = String((snap.goals || []).length);
    const needsYou = (snap.goals || []).flatMap((g) => g.board || []).filter((c) => c.column === "needs_you").length;
    const needsYouBadge = document.getElementById("tab-goals-needs-you");
    needsYouBadge.textContent = needsYou + " need you";
    needsYouBadge.hidden = needsYou === 0;
    document.getElementById("tab-problems-count").textContent = String(new Set((snap.problems || []).flatMap((p) => (p.summary ? p.summary.problems.map((x) => x.code) : []))).size);
  }

  function renderProductContextBar(fullSnap, scopedSnap) {
    const bar = document.getElementById("product-context-bar");
    const tabLabel = document.getElementById("tab-overview-label");
    if (tabLabel) {
      tabLabel.textContent = selectedProduct ? "Product Summary" : "Workspace Overview";
    }
    if (!bar) return;
    bar.hidden = !selectedProduct;
    clear(bar);
    if (!selectedProduct) return;

    const item = (scopedSnap.inbox || [])[0] || null;
    const backBtn = el("button", {
      className: "btn",
      text: "← All Products",
      onClick: () => clearSelectedProduct(),
    });
    const left = el("div", { className: "product-context-left" }, [
      backBtn,
      el("span", { className: "product-context-title", text: productLabel(selectedProduct) }),
      item ? verdictPill(item.bucket) : null,
      item ? el("span", { className: "mono muted", style: "font-size:12px", text: "stage=" + item.stage + " (" + item.status + ") · tasks=" + item.tasksDone + "/" + item.tasksTotal }) : null,
    ]);

    const switcher = el("select", {
      className: "ctrl-select",
      "aria-label": "Switch data product",
      onChange: (ev) => {
        const val = String(ev.target.value || "");
        if (!val) {
          clearSelectedProduct({ keepTab: true });
          return;
        }
        const [pId, iId] = val.split("::");
        selectProduct(pId, iId, { keepTab: true });
      },
    });
    switcher.appendChild(el("option", { value: "", text: "All Products (" + (fullSnap.inbox || []).length + ")" }));
    const curKey = selectedProduct.projectId + "::" + selectedProduct.initiativeId;
    for (const it of fullSnap.inbox || []) {
      const k = it.projectId + "::" + it.initiativeId;
      const opt = el("option", { value: k, text: productLabel(it) + " [" + it.bucket + "]" });
      if (k === curKey) opt.selected = true;
      switcher.appendChild(opt);
    }

    bar.appendChild(left);
    bar.appendChild(el("div", { style: "display:flex;align-items:center;gap:8px" }, [
      el("span", { className: "muted", style: "font-size:11px", text: "Scope:" }),
      switcher,
    ]));
  }

  function renderProductSummary(panel, scopedSnap) {
    const item = (scopedSnap.inbox || [])[0];
    if (!item) {
      panel.appendChild(
        el("div", { className: "card" }, [
          el("div", { className: "empty", text: "Selected data product is no longer present in this snapshot." }),
          el("div", { style: "text-align:center;margin-top:8px" }, [
            el("button", { className: "btn", text: "← Back to Workspace Overview", onClick: () => clearSelectedProduct() }),
          ]),
        ]),
      );
      return;
    }

    const gov = (scopedSnap.governance || [])[0] || null;
    const pctDone = item.tasksTotal > 0 ? Math.round((item.tasksDone / item.tasksTotal) * 100) : 0;

    const grid = el("div", { className: "product-grid" });

    // Card 1: Status, Progress & Quick Navigation
    const statusCard = el("div", { className: "card" }, [
      el("h2", { style: "margin:0", text: item.title || item.projectId }),
      el("div", {
        className: "muted mono",
        style: "margin-top:4px;font-size:12px",
        text: item.projectRelPath + " · initiative=" + item.initiativeId + " · stage=" + item.stage + " (" + item.status + ")",
      }),
      el("div", { style: "display:flex;gap:6px;flex-wrap:wrap;margin-top:8px" }, [
        item.pendingGateId ? verdictPill(item.pendingGateId) : null,
        item.undoTier ? verdictPill(item.undoTier) : null,
      ]),
      el("div", { style: "margin-top:10px" }, [
        el("div", { className: "row-between" }, [
          el("span", { className: "muted", style: "font-size:12px", text: "Task Progress" }),
          el("span", { className: "mono", style: "font-size:12px", text: item.tasksDone + "/" + item.tasksTotal + " (" + pctDone + "%)" }),
        ]),
        el("div", { className: "progress-bar" }, [
          el("div", { className: "progress-fill", style: "width:" + pctDone + "%" }),
        ]),
      ]),
      el("div", { className: "muted", style: "margin-top:6px", text: item.summary }),
      item.recommendedCommand ? copyCmdBox(item.recommendedCommand) : null,
      el("div", { className: "quick-nav" }, [
        el("button", { className: "btn btn-primary", text: "Control Plane", onClick: () => switchToTab("control") }),
        el("button", { className: "btn", text: "DAG Waves", onClick: () => switchToTab("dag") }),
        el("button", { className: "btn", text: "Spec & Diff", onClick: () => switchToTab("inspector") }),
        el("button", { className: "btn", text: "QA & Evidence", onClick: () => switchToTab("qa") }),
        el("button", { className: "btn", text: "Run Replay", onClick: () => switchToTab("replay") }),
        el("button", { className: "btn", text: "Problems", onClick: () => switchToTab("problems") }),
        el("button", { className: "btn", text: "Governance", onClick: () => switchToTab("governance") }),
      ]),
    ]);
    grid.appendChild(statusCard);

    // Card 2: Spend & Efficiency Meter
    const spendCard = el("div", { className: "card" }, [
      el("h2", { text: "Spend & Efficiency Meter" }),
      el("div", { className: "detail-grid" }, [
        el("div", { className: "detail-cell", title: fmtUsd(item.ledgerCostUsd) + " (" + fmtTokens(item.ledgerTokens) + " tokens)" }, [
          el("div", { className: "label", text: "All-Time Spend (" + fmtRuns(item.ledgerRuns) + ")" }),
          el("div", { className: "val", text: fmtUsdCompact(item.ledgerCostUsd) + " · " + fmtTokensCompact(item.ledgerTokens) }),
        ]),
        el("div", { className: "detail-cell", title: fmtUsd(item.latestCostUsd) + " (" + fmtTokens(item.latestTokens) + " tokens)" }, [
          el("div", { className: "label", text: "Latest Run Spend" }),
          el("div", { className: "val", text: fmtUsdCompact(item.latestCostUsd) + " · " + fmtTokensCompact(item.latestTokens) }),
        ]),
        gov
          ? el("div", { className: "detail-cell" }, [
              el("div", { className: "label", text: "Self-Recovery / Timeouts (product-wide)" }),
              el("div", {
                className: "val",
                text: gov.retroSummary.selfRecoveryRate + "% | s=" + gov.retroSummary.timeoutBreakdown.silence + ", w=" + gov.retroSummary.timeoutBreakdown.wall,
              }),
            ])
          : null,
      ]),
    ]);
    if (gov && gov.retroSummary.windowMeter) {
      const wm = gov.retroSummary.windowMeter;
      spendCard.appendChild(
        el("div", { style: "margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap" }, [
          verdictPill(wm.status === "compared" ? (wm.reliable ? "METER" : "UNRELIABLE") : "PENDING"),
          el("span", { className: "mono muted", style: "font-size:12px", text: wm.note }),
        ]),
      );
    }
    if (gov && gov.retroSummary.offloadCandidates && gov.retroSummary.offloadCandidates.length) {
      spendCard.appendChild(el("h3", { text: "Efficiency & Offload Signals" }));
      for (const rec of gov.retroSummary.offloadCandidates) {
        spendCard.appendChild(el("div", { className: "mono muted", style: "font-size:12px;margin-bottom:4px", text: rec }));
      }
    }
    grid.appendChild(spendCard);

    // Card 3: Gates, Open Issues & Open Questions
    const gatesCard = el("div", { className: "card" }, [
      el("h2", { text: "Gates, Open Issues & Questions" }),
    ]);
    if (!gov) {
      gatesCard.appendChild(el("div", { className: "empty", text: "No governance telemetry found for this product." }));
    } else {
      gatesCard.appendChild(el("div", { style: "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px" }, gatePills(gov.gates)));
      if (gov.openIssues.length) {
        gatesCard.appendChild(el("h3", { text: "Open Issues (" + gov.openIssues.length + ")" }));
        for (const iss of gov.openIssues.slice(0, 6)) {
          gatesCard.appendChild(
            el("div", { className: "mono", style: "font-size:12px;margin-bottom:4px", text: "[" + iss.severity + "/" + iss.axis + "] " + iss.id + ": " + iss.description }),
          );
        }
      }
      if (gov.openQuestions.length) {
        gatesCard.appendChild(el("h3", { text: "Open Questions (" + gov.openQuestions.length + ")" }));
        for (const q of gov.openQuestions.slice(0, 6)) {
          gatesCard.appendChild(el("div", { className: "mono", style: "font-size:12px;margin-bottom:4px", text: "[" + q.id + "] " + q.question }));
        }
      }
      if (!gov.openIssues.length && !gov.openQuestions.length) {
        gatesCard.appendChild(el("div", { className: "muted", style: "font-size:12px", text: "No open blocking issues or open questions." }));
      }
    }
    grid.appendChild(gatesCard);

    // Card 4: Recent Runs & PRs for this Product
    const histCard = el("div", { className: "card" }, [
      el("h2", { text: "Recent Runs & Pull Requests" }),
    ]);
    const recentRuns = (scopedSnap.runHistory || []).slice().reverse().slice(0, 6);
    if (!recentRuns.length) {
      histCard.appendChild(el("div", { className: "empty", text: "No runs recorded in factory-runs.tsv yet." }));
    } else {
      const tbody = el("tbody");
      for (const h of recentRuns) {
        const src = h.usageSource || "unknown";
        tbody.appendChild(
          el("tr", {}, [
            el("td", {}, [verdictPill(h.status)]),
            el("td", { className: "mono", text: h.steps + " / " + h.fixCycles }),
            el("td", { className: "mono", text: fmtUsdCompact(h.costUsd) + " · " + fmtTokensCompact(h.tokens) }),
            el("td", {}, [src === "estimated" || src === "mixed" ? verdictPill(src.toUpperCase()) : el("span", { className: "mono muted", text: src })]),
          ]),
        );
      }
      histCard.appendChild(
        el("table", {}, [
          el("thead", {}, [
            el("tr", {}, [
              el("th", { text: "Status" }),
              el("th", { text: "Steps / Fixes" }),
              el("th", { text: "Spend" }),
              el("th", { text: "Source" }),
            ]),
          ]),
          tbody,
        ]),
      );
    }
    if ((scopedSnap.prs || []).length) {
      histCard.appendChild(el("h3", { text: "Pull Requests (" + scopedSnap.prs.length + ")" }));
      for (const p of scopedSnap.prs.slice().reverse().slice(0, 4)) {
        histCard.appendChild(
          el("div", { className: "comment-row row-between" }, [
            el("span", { className: "mono", text: p.id + " (" + p.branch + " -> " + p.baseBranch + ")" }),
            el("div", { style: "display:flex;gap:6px" }, [
              verdictPill(p.status),
              p.attestationVerdict ? verdictPill(p.attestationVerdict) : null,
            ]),
          ]),
        );
      }
    }
    grid.appendChild(histCard);

    panel.appendChild(grid);
  }

  function renderOverview(snap) {
    const panel = document.getElementById("panel-overview");
    // Live SSE updates rebuild this panel; remember the caret so they never interrupt someone typing a search.
    const prevSearch = document.getElementById("fleet-search-input");
    const caret =
      prevSearch && document.activeElement === prevSearch ? [prevSearch.selectionStart, prevSearch.selectionEnd] : null;
    clear(panel);

    if (selectedProduct) {
      renderProductSummary(panel, snap);
      return;
    }

    const card = el("div", { className: "card" }, [
      el("div", { className: "row-between", style: "margin-bottom:10px" }, [
        el("h2", { style: "margin:0", text: "Workspace Fleet & Morning Inbox" }),
        el("span", { className: "muted", style: "font-size:12px", text: "Click any data product to drill into its summary & scoped tabs" }),
      ]),
    ]);

    const allItems = snap.inbox || [];
    if (!allItems.length) {
      card.appendChild(el("div", { className: "empty", text: "No Data Products or initiatives found in this workspace." }));
      panel.appendChild(card);
      return;
    }

    const counts = {
      all: allItems.length,
      needs_approval: allItems.filter((i) => i.bucket === "needs_approval").length,
      blocked: allItems.filter((i) => i.bucket === "blocked").length,
      healthy: allItems.filter((i) => i.bucket === "healthy").length,
      has_spend: allItems.filter((i) => (i.ledgerCostUsd || 0) > 0 || (i.latestCostUsd || 0) > 0).length,
    };

    const tableContainer = el("div");

    function renderFleetTable() {
      clear(tableContainer);
      const q = fleetQuery.trim().toLowerCase();
      const filtered = allItems.filter((item) => {
        if (fleetBucket === "has_spend") {
          if (!((item.ledgerCostUsd || 0) > 0 || (item.latestCostUsd || 0) > 0)) return false;
        } else if (fleetBucket !== "all" && item.bucket !== fleetBucket) {
          return false;
        }
        if (!q) return true;
        const hay = [
          item.projectId,
          item.initiativeId,
          item.title,
          item.projectRelPath,
          item.stage,
          item.status,
          item.bucket,
          item.pendingGateId || "",
          item.summary || "",
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      });

      const urgencyRank = { needs_approval: 0, blocked: 1, healthy: 2 };
      filtered.sort((a, b) => {
        if (fleetSort === "spend") {
          const sa = (a.ledgerCostUsd || 0) || (a.latestCostUsd || 0);
          const sb = (b.ledgerCostUsd || 0) || (b.latestCostUsd || 0);
          if (sb !== sa) return sb - sa;
        } else if (fleetSort === "name") {
          return (a.projectId + "/" + a.initiativeId).localeCompare(b.projectId + "/" + b.initiativeId);
        } else {
          const ra = urgencyRank[a.bucket] ?? 9;
          const rb = urgencyRank[b.bucket] ?? 9;
          if (ra !== rb) return ra - rb;
        }
        return (a.projectId + "/" + a.initiativeId).localeCompare(b.projectId + "/" + b.initiativeId);
      });

      if (!filtered.length) {
        tableContainer.appendChild(
          el("div", { className: "empty" }, [
            el("span", { text: "No data products match the current search/filter." }),
            el("button", {
              className: "btn",
              style: "margin-left:10px",
              text: "Clear filters",
              onClick: () => {
                fleetQuery = "";
                fleetBucket = "all";
                renderOverview(snap);
              },
            }),
          ]),
        );
        return;
      }

      const tbody = el("tbody");
      for (const item of filtered) {
        const actionCell = el("td");
        actionCell.appendChild(el("div", { className: "muted", text: item.summary }));
        if (item.recommendedCommand) {
          actionCell.appendChild(copyCmdBox(item.recommendedCommand));
        }
        const spendCell = el("td");
        if (item.ledgerRuns > 0) {
          const estTag = item.estimatedRunSharePct > 20 ? " · " + item.estimatedRunSharePct + "% est" : "";
          spendCell.title =
            "All-time ledger (" +
            item.ledgerRuns +
            " active runs): " +
            fmtUsd(item.ledgerCostUsd) +
            " (" +
            fmtTokens(item.ledgerTokens) +
            " tokens) | Latest run: " +
            fmtUsd(item.latestCostUsd) +
            " (" +
            fmtTokens(item.latestTokens) +
            " tokens)";
          spendCell.appendChild(
            el("div", { className: "mono" }, [
              el("strong", { text: fmtUsdCompact(item.ledgerCostUsd) }),
              el("span", { className: "muted", style: "font-size:11px;margin-left:5px", text: "(" + fmtRuns(item.ledgerRuns) + ")" }),
            ]),
          );
          spendCell.appendChild(
            el("div", {
              className: "muted mono",
              style: "font-size:11px",
              text: fmtTokensCompact(item.ledgerTokens) + estTag,
            }),
          );
        } else if (item.latestTokens > 0 || item.latestCostUsd > 0) {
          spendCell.title = "Latest run: " + fmtUsd(item.latestCostUsd) + " (" + fmtTokens(item.latestTokens) + " tokens)";
          spendCell.appendChild(el("div", { className: "mono" }, [el("strong", { text: fmtUsdCompact(item.latestCostUsd) })]));
          spendCell.appendChild(
            el("div", { className: "muted mono", style: "font-size:11px", text: fmtTokensCompact(item.latestTokens) }),
          );
        } else {
          spendCell.appendChild(el("span", { className: "muted", text: "--" }));
        }
        const tr = el(
          "tr",
          {
            className: "clickable-row",
            title: "Click to open " + item.projectId + " / " + item.initiativeId,
            onClick: (ev) => {
              // Let modified clicks open the link in a new tab, and let people select text in a row.
              if (ev.metaKey || ev.ctrlKey || ev.shiftKey || String(window.getSelection() || "")) return;
              ev.preventDefault();
              selectProduct(item.projectId, item.initiativeId);
            },
          },
          [
            el("td", {}, [
              el("div", { className: "mono" }, [el("strong", { text: item.projectId })]),
              el("div", { className: "muted mono", text: item.initiativeId }),
              el("a", {
                className: "open-link",
                href: productHash(item),
                "aria-label": "Open " + productLabel(item),
                text: "Open product →",
              }),
            ]),
            el("td", {}, [verdictPill(item.bucket)]),
            el("td", { className: "mono", text: item.stage + " (" + item.status + ")" }),
            el("td", {}, [
              item.pendingGateId ? verdictPill(item.pendingGateId) : el("span", { className: "muted", text: "--" }),
              item.undoTier ? el("div", { style: "margin-top:4px" }, [verdictPill(item.undoTier)]) : null,
            ]),
            el("td", { className: "mono", text: item.tasksDone + "/" + item.tasksTotal }),
            spendCell,
            actionCell,
          ],
        );
        tbody.appendChild(tr);
      }

      tableContainer.appendChild(
        el("table", {}, [
          el("thead", {}, [
            el("tr", {}, [
              el("th", { text: "Product / Initiative" }),
              el("th", { text: "Bucket" }),
              el("th", { text: "Stage" }),
              el("th", { text: "Gate / Undo" }),
              el("th", { text: "Tasks" }),
              el("th", { text: "Spend" }),
              el("th", { text: "Summary & Copy-Paste CLI Action" }),
            ]),
          ]),
          tbody,
        ]),
      );
    }

    const searchInput = el("input", {
      id: "fleet-search-input",
      className: "fleet-search-input",
      type: "search",
      placeholder: "Search products, stages, gates… ( / )",
      value: fleetQuery,
      "aria-label": "Search data products",
      onInput: (ev) => {
        fleetQuery = String(ev.target.value || "");
        renderFleetTable();
      },
    });
    const clearSearchBtn = el("button", {
      className: "btn",
      text: "Clear",
      onClick: () => {
        fleetQuery = "";
        searchInput.value = "";
        renderFleetTable();
        searchInput.focus();
      },
    });

    const chipDefs = [
      ["all", "All (" + counts.all + ")"],
      ["needs_approval", "Needs Approval (" + counts.needs_approval + ")"],
      ["blocked", "Blocked (" + counts.blocked + ")"],
      ["healthy", "Healthy (" + counts.healthy + ")"],
      ["has_spend", "Has Spend (" + counts.has_spend + ")"],
    ];
    const chipNodes = [];
    for (const [key, label] of chipDefs) {
      const chip = el("button", {
        className: "chip" + (fleetBucket === key ? " active" : ""),
        "aria-pressed": String(fleetBucket === key),
        text: label,
        onClick: () => {
          fleetBucket = key;
          for (const c of chipNodes) {
            c.node.classList.toggle("active", c.key === fleetBucket);
            c.node.setAttribute("aria-pressed", String(c.key === fleetBucket));
          }
          renderFleetTable();
        },
      });
      chipNodes.push({ key, node: chip });
    }

    const sortSel = el("select", {
      className: "ctrl-select",
      "aria-label": "Sort data products",
      onChange: (ev) => {
        fleetSort = String(ev.target.value || "urgency");
        renderFleetTable();
      },
    });
    for (const [val, label] of [
      ["urgency", "Sort: Urgency"],
      ["spend", "Sort: Spend ↓"],
      ["name", "Sort: Name A–Z"],
    ]) {
      const opt = el("option", { value: val, text: label });
      if (val === fleetSort) opt.selected = true;
      sortSel.appendChild(opt);
    }

    card.appendChild(
      el("div", { className: "fleet-toolbar" }, [
        el("div", { className: "fleet-search-wrap" }, [searchInput, clearSearchBtn]),
        el("div", { className: "chip-group" }, [...chipNodes.map((c) => c.node), sortSel]),
      ]),
    );
    card.appendChild(tableContainer);
    renderFleetTable();
    panel.appendChild(card);
    if (caret) {
      searchInput.focus({ preventScroll: true });
      searchInput.setSelectionRange(caret[0], caret[1]);
    }
  }

  function renderWorkers(snap) {
    const panel = document.getElementById("panel-workers");
    clear(panel);

    const activeCard = el("div", { className: "card" }, [
      el("h2", { text: "In-Flight Factory Runs & Live Watchdog Heartbeats" }),
    ]);

    if (!snap.activeRuns.length) {
      activeCard.appendChild(el("div", { className: "empty", text: "No active in-flight Factory workers right now." }));
    } else {
      for (const run of snap.activeRuns) {
        const header = el("div", { style: "display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px" }, [
          verdictPill(run.stale ? "STALE" : "RUNNING"),
          el("span", { className: "mono", text: run.projectId + " / " + (run.initiativeId || "default") }),
          el("span", { className: "muted mono", text: "run=" + run.runId + " pid=" + run.pid }),
          run.staleReason ? el("span", { className: "pill pill-warn", text: run.staleReason }) : null,
        ]);
        const block = el("div", { className: "card", style: "background:#0d1526;margin-bottom:10px" }, [header]);
        const workers = Object.values(run.activeWorkers || {});
        if (!workers.length) {
          block.appendChild(el("div", { className: "muted mono", text: "Orchestrator active at stage: " + run.currentStage + " (no worker subprocess currently dispatched)" }));
        } else {
          const tbody = el("tbody");
          for (const w of workers) {
            tbody.appendChild(el("tr", {}, [
              el("td", { className: "mono", text: w.role + (w.taskId ? " [" + w.taskId + "]" : "") }),
              el("td", { className: "mono", text: w.driver + " / " + w.model }),
              el("td", { className: "mono", text: w.action + (w.worktree ? " (" + w.worktree + ")" : "") }),
              el("td", { className: "mono", text: ageSec(w.startedAt) }),
              el("td", { className: "mono", text: ageSec(w.lastWorkerActivityAt) + (w.silenceTimeoutMs > 0 ? " / " + fmtMs(w.silenceTimeoutMs) : "") }),
              el("td", { className: "mono muted", text: ageSec(w.orchestratorHeartbeatAt) }),
            ]));
          }
          block.appendChild(el("table", {}, [
            el("thead", {}, [
              el("tr", {}, [
                el("th", { text: "Role / Task" }),
                el("th", { text: "Driver / Model" }),
                el("th", { text: "Stage / Worktree" }),
                el("th", { text: "Started" }),
                el("th", { text: "Worker Activity" }),
                el("th", { text: "Orch Heartbeat" }),
              ]),
            ]),
            tbody,
          ]));
        }
        activeCard.appendChild(block);
      }
    }
    panel.appendChild(activeCard);

    const slotCard = el("div", { className: "card" }, [
      el("h2", { text: "Cross-Process Concurrency Slot Leases" + (selectedProduct ? " (workspace-wide)" : "") }),
    ]);
    if (!snap.activeSlots.length) {
      slotCard.appendChild(el("div", { className: "empty", text: "No active cross-process slot leases." }));
    } else {
      const tbody = el("tbody");
      for (const s of snap.activeSlots) {
        tbody.appendChild(el("tr", {}, [
          el("td", { className: "mono", text: s.pool }),
          el("td", { className: "mono", text: s.owner }),
          el("td", { className: "mono", text: s.runId || "--" }),
          el("td", { className: "mono", text: String(s.pid) }),
          el("td", { className: "mono", text: ageSec(s.acquiredAt) }),
        ]));
      }
      slotCard.appendChild(el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "Pool" }),
            el("th", { text: "Owner" }),
            el("th", { text: "Run ID" }),
            el("th", { text: "PID" }),
            el("th", { text: "Acquired" }),
          ]),
        ]),
        tbody,
      ]));
    }
    panel.appendChild(slotCard);
  }

  function buildSparklineSvg(steps, activeIdx) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 600 90");
    svg.setAttribute("class", "spark-svg");
    if (!steps.length) return svg;

    const maxTok = Math.max(1, ...steps.map((s) => s.cumTokens || 0));
    const maxDur = Math.max(1, ...steps.map((s) => s.cumDurationMs || 0));
    const useTokens = maxTok > 1;
    const maxVal = useTokens ? maxTok : maxDur;
    const padX = 16;
    const padY = 12;
    const w = 600 - padX * 2;
    const h = 90 - padY * 2;

    const pts = steps.map((s, idx) => {
      const x = steps.length === 1 ? padX + w / 2 : padX + (idx / (steps.length - 1)) * w;
      const v = useTokens ? s.cumTokens : s.cumDurationMs;
      const y = padY + h - (v / maxVal) * h;
      return { x, y, s };
    });

    const poly = document.createElementNS(ns, "polyline");
    poly.setAttribute("fill", "none");
    poly.setAttribute("stroke", "#38bdf8");
    poly.setAttribute("stroke-width", "2");
    poly.setAttribute("points", pts.map((p) => p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" "));
    svg.appendChild(poly);

    pts.forEach((p, idx) => {
      const c = document.createElementNS(ns, "circle");
      c.setAttribute("cx", p.x.toFixed(1));
      c.setAttribute("cy", p.y.toFixed(1));
      c.setAttribute("r", idx === activeIdx ? "5.5" : "3");
      const up = String(p.s.verdict || "").toUpperCase();
      const fill = idx === activeIdx ? "#fbbf24" : up === "FAIL" || up === "BLOCKED" ? "#f87171" : "#34d399";
      c.setAttribute("fill", fill);
      svg.appendChild(c);
    });
    return svg;
  }

  function renderReplay(snap) {
    const panel = document.getElementById("panel-replay");
    clear(panel);

    const card = el("div", { className: "card" }, [
      el("h2", { text: "Deterministic Run Replay Scrubber" }),
    ]);

    if (!snap.timelines.length) {
      card.appendChild(el("div", { className: "empty", text: "No persisted factory-timeline*.json runs found yet." }));
      panel.appendChild(card);
      return;
    }

    if (selectedTimelineIdx >= snap.timelines.length) selectedTimelineIdx = 0;
    const tl = snap.timelines[selectedTimelineIdx];
    const steps = tl.steps || [];
    if (selectedStepIdx >= steps.length) selectedStepIdx = Math.max(0, steps.length - 1);

    const select = el("select", {
      onChange: (e) => {
        stopReplayTimer();
        selectedTimelineIdx = Number(e.target.value) || 0;
        selectedStepIdx = 0;
        renderReplay(currentSnapshot);
      },
    });
    snap.timelines.forEach((t, idx) => {
      const opt = el("option", {
        value: String(idx),
        text: t.projectId + " / " + t.initiativeId + " (" + t.steps.length + " steps, " + fmtUsd(t.totalCostUsd) + ")",
      });
      if (idx === selectedTimelineIdx) opt.selected = true;
      select.appendChild(opt);
    });

    const prevBtn = el("button", {
      className: "btn",
      text: "Prev",
      disabled: selectedStepIdx <= 0 ? "disabled" : null,
      onClick: () => {
        stopReplayTimer();
        if (selectedStepIdx > 0) { selectedStepIdx--; renderReplay(currentSnapshot); }
      },
    });
    const nextBtn = el("button", {
      className: "btn",
      text: "Next",
      disabled: selectedStepIdx >= steps.length - 1 ? "disabled" : null,
      onClick: () => {
        stopReplayTimer();
        if (selectedStepIdx < steps.length - 1) { selectedStepIdx++; renderReplay(currentSnapshot); }
      },
    });
    const playBtn = el("button", {
      className: "btn",
      text: playTimer ? "Pause" : "Play",
      onClick: () => {
        if (playTimer) {
          stopReplayTimer();
          renderReplay(currentSnapshot);
          return;
        }
        if (selectedStepIdx >= steps.length - 1) selectedStepIdx = 0;
        playTimer = setInterval(() => {
          if (!currentSnapshot) return stopReplayTimer();
          const curTl = currentSnapshot.timelines[selectedTimelineIdx];
          if (!curTl || selectedStepIdx >= curTl.steps.length - 1) {
            stopReplayTimer();
            renderReplay(currentSnapshot);
            return;
          }
          selectedStepIdx++;
          renderReplay(currentSnapshot);
        }, 900);
        renderReplay(currentSnapshot);
      },
    });

    const slider = el("input", {
      type: "range",
      min: "0",
      max: String(Math.max(0, steps.length - 1)),
      value: String(selectedStepIdx),
      onInput: (e) => {
        stopReplayTimer();
        selectedStepIdx = Number(e.target.value) || 0;
        renderReplay(currentSnapshot);
      },
    });

    card.appendChild(el("div", { className: "replay-controls" }, [
      select, prevBtn, playBtn, nextBtn, slider,
      el("span", { className: "mono muted", text: "Step " + (steps.length ? selectedStepIdx + 1 : 0) + "/" + steps.length }),
    ]));

    if (steps.length) {
      const sparkWrap = el("div", { className: "spark-wrap" }, [
        el("div", { className: "muted mono", style: "font-size:11px;margin-bottom:4px", text: "Cumulative Token / Duration Curve (click any step row below or drag slider)" }),
        buildSparklineSvg(steps, selectedStepIdx),
      ]);
      card.appendChild(sparkWrap);

      const cur = steps[selectedStepIdx];
      const details = el("div", { className: "detail-grid" }, [
        el("div", { className: "detail-cell" }, [el("div", { className: "label", text: "Action" }), el("div", { className: "val", text: cur.action })]),
        el("div", { className: "detail-cell" }, [el("div", { className: "label", text: "Role / Model" }), el("div", { className: "val", text: cur.role + " / " + cur.model })]),
        el("div", { className: "detail-cell" }, [el("div", { className: "label", text: "Verdict" }), el("div", { className: "val" }, [verdictPill(cur.verdict), cur.timeoutKind ? el("span", { style: "margin-left:6px" }, [verdictPill(cur.timeoutKind + "_timeout")]) : null])]),
        el("div", { className: "detail-cell" }, [el("div", { className: "label", text: "Step / Cumulative Time" }), el("div", { className: "val", text: fmtMs(cur.durationMs) + " / " + fmtMs(cur.cumDurationMs) })]),
        el("div", { className: "detail-cell" }, [el("div", { className: "label", text: "Step / Cumulative Tokens" }), el("div", { className: "val", text: fmtTokens(cur.tokens) + " / " + fmtTokens(cur.cumTokens) })]),
        el("div", { className: "detail-cell" }, [el("div", { className: "label", text: "Step / Cumulative Cost" }), el("div", { className: "val", text: fmtUsd(cur.costUsd) + " / " + fmtUsd(cur.cumCostUsd) })]),
      ]);
      card.appendChild(details);
      card.appendChild(el("pre", { className: "summary-pre", text: cur.summary || "(no summary)" }));

      const tbody = el("tbody");
      steps.forEach((s, idx) => {
        const tr = el("tr", {
          className: "clickable" + (idx === selectedStepIdx ? " selected-row" : ""),
          onClick: () => {
            stopReplayTimer();
            selectedStepIdx = idx;
            renderReplay(currentSnapshot);
          },
        }, [
          el("td", { className: "mono", text: "#" + s.step }),
          el("td", { className: "mono", text: s.action + (s.taskId ? " [" + s.taskId + "]" : "") }),
          el("td", { className: "mono", text: s.role + " / " + s.model }),
          el("td", {}, [verdictPill(s.verdict)]),
          el("td", { className: "mono", text: fmtMs(s.durationMs) }),
          el("td", { className: "mono", text: fmtTokens(s.tokens) }),
          el("td", { className: "mono", text: fmtUsd(s.costUsd) }),
        ]);
        tbody.appendChild(tr);
      });
      card.appendChild(el("h3", { text: "All Steps (" + tl.runId + (tl.truncatedSteps ? ", " + tl.truncatedSteps + " earlier step(s) capped" : "") + ")" }));
      card.appendChild(el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "Step" }),
            el("th", { text: "Action / Task" }),
            el("th", { text: "Role / Model" }),
            el("th", { text: "Verdict" }),
            el("th", { text: "Duration" }),
            el("th", { text: "Tokens" }),
            el("th", { text: "Cost" }),
          ]),
        ]),
        tbody,
      ]));
    }
    panel.appendChild(card);

    if (snap.runHistory.length) {
      const histCard = el("div", { className: "card" }, [
        el("h2", { text: "Recent Run Ledger (factory-runs.tsv)" }),
      ]);
      const hbody = el("tbody");
      for (const h of snap.runHistory.slice().reverse()) {
        const src = h.usageSource || "unknown";
        const srcNode =
          src === "estimated" || src === "mixed"
            ? verdictPill(src.toUpperCase())
            : el("span", { className: "mono muted", text: src });
        hbody.appendChild(el("tr", {}, [
          el("td", { className: "mono", text: h.projectId + "/" + h.initiativeId }),
          el("td", {}, [verdictPill(h.status)]),
          el("td", { className: "mono", text: h.driver + " (" + (h.rung || "default") + ")" }),
          el("td", { className: "mono", text: h.steps + " steps / " + h.fixCycles + " fixes" }),
          el("td", { className: "mono", text: fmtTokens(h.tokens) + " / " + fmtUsd(h.costUsd) }),
          el("td", {}, [srcNode]),
          el("td", { className: "muted", text: h.note }),
        ]));
      }
      histCard.appendChild(el("table", {}, [
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "Initiative" }),
            el("th", { text: "Status" }),
            el("th", { text: "Driver / Rung" }),
            el("th", { text: "Steps / Fixes" }),
            el("th", { text: "Tokens / Cost" }),
            el("th", { text: "Source" }),
            el("th", { text: "Note" }),
          ]),
        ]),
        hbody,
      ]));
      panel.appendChild(histCard);
    }
  }

  function renderGovernance(snap) {
    const panel = document.getElementById("panel-governance");
    clear(panel);

    const grid = el("div", { className: "grid-2" });

    // PRs & Attestations
    const prCard = el("div", { className: "card" }, [el("h2", { text: "Pull Requests & Verification Attestations" })]);
    if (!snap.prs.length) {
      prCard.appendChild(el("div", { className: "empty", text: "No local PR records found." }));
    } else {
      const tbody = el("tbody");
      for (const p of snap.prs) {
        tbody.appendChild(el("tr", {}, [
          el("td", { className: "mono", text: p.projectId + " " + p.id }),
          el("td", { className: "mono", text: p.branch + " -> " + p.baseBranch }),
          el("td", {}, [verdictPill(p.status)]),
          el("td", {}, [
            p.attestationVerdict ? verdictPill(p.attestationVerdict) : el("span", { className: "muted", text: "--" }),
            p.attestationHeadSha ? el("span", { className: "mono muted", style: "margin-left:6px", text: "@" + p.attestationHeadSha }) : null,
            p.undoTier ? el("div", { style: "margin-top:4px" }, [verdictPill(p.undoTier)]) : null,
          ]),
        ]));
      }
      prCard.appendChild(el("table", {}, [
        el("thead", {}, [el("tr", {}, [el("th", { text: "PR" }), el("th", { text: "Branch" }), el("th", { text: "Status" }), el("th", { text: "Attestation / Undo" })])]),
        tbody,
      ]));
    }
    grid.appendChild(prCard);

    // DeLM Shared Context Board
    const boardCard = el("div", { className: "card" }, [el("h2", { text: "DeLM Shared Context Board Gists (Bounded)" })]);
    if (!snap.boardGists.length) {
      boardCard.appendChild(el("div", { className: "empty", text: "No active shared context board gists." }));
    } else {
      const tbody = el("tbody");
      for (const g of snap.boardGists) {
        tbody.appendChild(el("tr", {}, [
          el("td", {}, [verdictPill(g.type), el("div", { className: "mono muted", text: g.id + (g.count > 1 ? " (x" + g.count + ")" : "") })]),
          el("td", { className: "mono", text: g.scope + (g.anchor ? " @" + g.anchor : "") }),
          el("td", {}, [
            el("div", { text: g.body }),
            g.evidence ? el("div", { className: "mono muted", text: "evidence=" + g.evidence }) : null,
          ]),
        ]));
      }
      boardCard.appendChild(el("table", {}, [
        el("thead", {}, [el("tr", {}, [el("th", { text: "Type" }), el("th", { text: "Scope / Anchor" }), el("th", { text: "Gist & Evidence" })])]),
        tbody,
      ]));
    }
    grid.appendChild(boardCard);

    // Gates, Open Questions & Retro Hotspots
    const govCard = el("div", { className: "card" }, [el("h2", { text: "Gates, Blockers & Retro Hotspots" })]);
    if (!snap.governance.length) {
      govCard.appendChild(el("div", { className: "empty", text: "No governance telemetry found." }));
    } else {
      for (const g of snap.governance) {
        const sub = el("div", { className: "card", style: "background:#0d1526;margin-bottom:10px" }, [
          el("div", { style: "display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap" }, [
            el("span", { className: "mono", text: g.projectId + " / " + g.initiativeId + " (" + g.stage + ")" }),
            el("span", { className: "mono muted", text: "recovery=" + g.retroSummary.selfRecoveryRate + "% | re-read=" + g.retroSummary.reReadSharePct + "% | timeouts(s=" + g.retroSummary.timeoutBreakdown.silence + ",w=" + g.retroSummary.timeoutBreakdown.wall + ")" }),
          ]),
        ]);
        sub.appendChild(el("div", { style: "display:flex;gap:6px;flex-wrap:wrap;margin-top:8px" }, gatePills(g.gates)));
        if (g.retroSummary.windowMeter) {
          const wm = g.retroSummary.windowMeter;
          const wmRow = el("div", { style: "margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap" }, [
            verdictPill(wm.status === "compared" ? (wm.reliable ? "METER" : "UNRELIABLE") : "PENDING"),
            el("span", { className: "mono muted", style: "font-size:12px", text: wm.note }),
          ]);
          sub.appendChild(wmRow);
        }
        if (g.retroSummary.offloadCandidates && g.retroSummary.offloadCandidates.length) {
          sub.appendChild(el("h3", { text: "Efficiency & Offload Signals (" + g.retroSummary.offloadCandidates.length + ")" }));
          for (const rec of g.retroSummary.offloadCandidates) {
            sub.appendChild(el("div", { className: "mono muted", style: "font-size:12px;margin-bottom:4px", text: rec }));
          }
        }
        if (g.openIssues.length) {
          sub.appendChild(el("h3", { text: "Open Issues (" + g.openIssues.length + ")" }));
          for (const iss of g.openIssues.slice(0, 5)) {
            sub.appendChild(el("div", { className: "mono", style: "font-size:12px;margin-bottom:4px", text: "[" + iss.severity + "/" + iss.axis + "] " + iss.id + ": " + iss.description }));
          }
        }
        if (g.openQuestions.length) {
          sub.appendChild(el("h3", { text: "Open Questions (" + g.openQuestions.length + ")" }));
          for (const q of g.openQuestions.slice(0, 5)) {
            sub.appendChild(el("div", { className: "mono", style: "font-size:12px;margin-bottom:4px", text: "[" + q.id + "] " + q.question }));
          }
        }
        govCard.appendChild(sub);
      }
    }
    grid.appendChild(govCard);

    // Arena & Improvement Specs
    const evoCard = el("div", { className: "card" }, [el("h2", { text: "Adversarial Arena & Improvement Specs" + (selectedProduct ? " (workspace-wide)" : "") })]);
    if (!snap.evolution.specs.length && !snap.evolution.arenaRuns.length) {
      evoCard.appendChild(el("div", { className: "empty", text: "No Arena runs or improvement specs found." }));
    } else {
      const tbody = el("tbody");
      for (const s of snap.evolution.specs.slice().reverse().slice(0, 12)) {
        tbody.appendChild(el("tr", {}, [
          el("td", { className: "mono", text: s.id }),
          el("td", {}, [verdictPill(s.bucket)]),
          el("td", { className: "mono", text: s.arenaScore ? s.arenaScore + "/25" : "--" }),
          el("td", { text: s.title }),
        ]));
      }
      evoCard.appendChild(el("table", {}, [
        el("thead", {}, [el("tr", {}, [el("th", { text: "ID" }), el("th", { text: "Bucket" }), el("th", { text: "Score" }), el("th", { text: "Title" })])]),
        tbody,
      ]));
    }
    grid.appendChild(evoCard);

    panel.appendChild(grid);
  }

  function stopReplayTimer() {
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
  }

  function renderAll(fullSnap) {
    rawSnapshot = fullSnap;
    selectedProduct = resolveSelection(fullSnap, selectedProduct);
    const snap = buildScopedSnapshot(fullSnap, selectedProduct);
    currentSnapshot = snap;
    document.getElementById("workspace-subtitle").textContent =
      "workspace=" + snap.workspaceName + " | hash=" + snap.hash + (selectedProduct ? " | scope=" + productLabel(selectedProduct) : "");
    document.getElementById("updated-at").textContent = "Updated " + snap.generatedAt;
    document.getElementById("privacy-notice").textContent = snap.privacyNotice;
    const modeBadge = document.getElementById("mode-badge");
    if (modeBadge) {
      const isCtrl = snap.mode === "control";
      modeBadge.textContent = isCtrl ? "CONTROL PLANE" : "READ-ONLY";
      modeBadge.className = "pill " + (isCtrl ? "pill-control" : "pill-readonly");
    }
    const qaCountEl = document.getElementById("tab-qa-count");
    if (qaCountEl) {
      const totalQa = (snap.qaReports || []).reduce((n, r) => n + (r.verifiedCount || 0), 0) + (snap.evidence || []).length;
      qaCountEl.textContent = String(totalQa);
    }
    renderProductContextBar(fullSnap, snap);
    renderKpis(snap);
    renderOverview(snap);
    renderWorkers(snap);
    renderReplay(snap);
    renderGovernance(snap);
    const mods = window.SddUiModules || {};
    const helpers = { el, clear, verdictPill, copyCmdBox, selectProduct, refreshSnapshot: fetchSnapshot };
    const ctrlPanel = document.getElementById("panel-control");
    if (ctrlPanel && typeof mods.renderControlPanel === "function") mods.renderControlPanel(ctrlPanel, snap, helpers);
    const dagPanel = document.getElementById("panel-dag");
    if (dagPanel && typeof mods.renderDagPanel === "function") mods.renderDagPanel(dagPanel, snap, helpers);
    const inspPanel = document.getElementById("panel-inspector");
    if (inspPanel && typeof mods.renderInspectorPanel === "function") mods.renderInspectorPanel(inspPanel, snap, helpers);
    const qaPanel = document.getElementById("panel-qa");
    if (qaPanel && typeof mods.renderQaReplayPanel === "function") mods.renderQaReplayPanel(qaPanel, snap, helpers);
    const spendPanel = document.getElementById("panel-spend");
    if (spendPanel && snap.spend && typeof mods.renderSpendPanel === "function") mods.renderSpendPanel(spendPanel, snap, helpers);
    const problemsPanel = document.getElementById("panel-problems");
    if (problemsPanel && typeof mods.renderProblemsPanel === "function") mods.renderProblemsPanel(problemsPanel, snap, helpers);
    const goalsPanel = document.getElementById("panel-goals");
    if (goalsPanel && typeof mods.renderGoalsPanel === "function") mods.renderGoalsPanel(goalsPanel, snap, { ...helpers, fmtMs });
  }

  function setupTabs() {
    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchToTab(btn.getAttribute("data-tab") || "overview");
      });
    });
    window.addEventListener("hashchange", () => applySelection(parseProductHash()));
    document.addEventListener("keydown", (ev) => {
      const tag = ev.target && ev.target.tagName ? ev.target.tagName.toUpperCase() : "";
      const isInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if (ev.key === "/" && !isInput && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        ev.preventDefault();
        if (selectedProduct) clearSelectedProduct();
        else switchToTab("overview");
        const inp = document.getElementById("fleet-search-input");
        if (inp) inp.focus();
      } else if (ev.key === "Escape" && selectedProduct && !isInput) {
        clearSelectedProduct();
      }
    });
  }

  function setConnState(state, label) {
    const dot = document.getElementById("conn-dot");
    const badge = document.getElementById("conn-badge");
    dot.className = "brand-dot " + state;
    badge.className = "pill " + (state === "live" ? "pill-live" : state === "err" ? "pill-fail" : "pill-info");
    badge.textContent = label;
  }

  function getCleanFilterQuery() {
    const params = new URLSearchParams(window.location.search);
    if (params.has("token")) {
      params.delete("token");
      const cleanQs = params.toString();
      const nextUrl = window.location.pathname + (cleanQs ? "?" + cleanQs : "") + window.location.hash;
      try {
        window.history.replaceState(null, "", nextUrl);
      } catch {
        // Ignore history restrictions in sandboxed views
      }
    }
    const qs = params.toString();
    return qs ? "?" + qs : "";
  }

  async function fetchSnapshot() {
    const res = await fetch("/api/snapshot" + getCleanFilterQuery(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    renderAll(data);
  }

  function boot() {
    selectedProduct = parseProductHash();
    setupTabs();
    if (window.__SDD_STATIC_SNAPSHOT__) {
      setConnState("static", "STATIC SNAPSHOT");
      renderAll(window.__SDD_STATIC_SNAPSHOT__);
      return;
    }
    const filterQuery = getCleanFilterQuery();
    fetchSnapshot()
      .then(() => {
        setConnState("live", "LIVE SSE");
        const es = new EventSource("/api/events" + filterQuery);
        es.addEventListener("revision", () => {
          setConnState("live", "LIVE SSE");
          fetchSnapshot().catch(() => {});
        });
        es.onerror = () => {
          setConnState("err", "RECONNECTING");
        };
      })
      .catch((err) => {
        setConnState("err", "AUTH / ERROR");
        document.getElementById("workspace-subtitle").textContent = "Failed to load snapshot: " + err.message;
      });
  }

  boot();
})();
