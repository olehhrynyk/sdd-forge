(function () {
  "use strict";
  window.SddUiModules = window.SddUiModules || {};

  function getControlToken() {
    return typeof window.__SDD_CONTROL_TOKEN__ === "string" && window.__SDD_CONTROL_TOKEN__.length > 0
      ? window.__SDD_CONTROL_TOKEN__
      : null;
  }

  async function postControl(path, payload) {
    const token = getControlToken();
    if (!token) {
      throw new Error("Control capability token unavailable (reopen the terminal bootstrap URL started with `bun run ui -- --control`).");
    }
    const res = await fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-SDD-CSRF": token,
      },
      body: JSON.stringify(payload || {}),
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || "HTTP " + res.status);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  let lastSelectedCtrlKey = "";

  window.SddUiModules.renderControlPanel = function renderControlPanel(panel, snap, helpers) {
    const { el, clear, verdictPill, refreshSnapshot } = helpers;
    clear(panel);

    const isControl = snap.mode === "control" && Boolean(getControlToken());
    const banner = el("div", { className: isControl ? "ok-banner" : "warn-banner" }, [
      el("strong", { text: isControl ? "Control Plane Active (--control): " : "Read-Only Mode: " }),
      el("span", {
        text: isControl
          ? "Actions use memory-only X-SDD-CSRF capability, exact bound Origin/Host, compare-and-swap SHA gate approvals, and audit logging to .sdd/audit/ui-actions.jsonl."
          : "Start with `bun run ui -- --control` (and open the printed one-time bootstrap URL) to enable interactive Gate approvals and Run controls.",
      }),
    ]);
    panel.appendChild(banner);

    const toast = el("div", { className: "ctrl-toast", style: "display:none" });
    panel.appendChild(toast);
    const showToast = (msg, isErr) => {
      toast.style.display = "block";
      toast.className = "ctrl-toast " + (isErr ? "ctrl-toast-err" : "ctrl-toast-ok");
      toast.textContent = msg;
    };

    const projects = snap.inbox || [];
    if (!projects.length || window.__SDD_STATIC_SNAPSHOT__) {
      panel.appendChild(el("div", { className: "empty", text: "No active initiatives available for control." }));
      return;
    }

    // 1. Run Lifecycle Controls
    const runCard = el("div", { className: "card", style: "margin-bottom:14px" }, [
      el("h2", { text: "Factory Run Controls" }),
    ]);
    const projSel = el("select", { className: "ctrl-select", "aria-label": "Target initiative" });
    for (const item of projects) {
      const key = item.projectId + "::" + item.initiativeId;
      const opt = el("option", {
        value: key,
        text: item.projectId + " / " + item.initiativeId + " (" + item.stage + ")",
      });
      if (key === lastSelectedCtrlKey) opt.selected = true;
      projSel.appendChild(opt);
    }
    if (lastSelectedCtrlKey && Array.from(projSel.options).some((o) => o.value === lastSelectedCtrlKey)) {
      projSel.value = lastSelectedCtrlKey;
    }
    const presetSel = el("select", { className: "ctrl-select", "aria-label": "Factory preset" });
    for (const p of ["", "safe", "balanced", "fast", "draft", "investigate", "autopilot"]) {
      presetSel.appendChild(el("option", { value: p, text: p ? "preset: " + p : "default preset" }));
    }
    const maxCostInput = el("input", {
      className: "ctrl-input",
      type: "number",
      step: "0.5",
      min: "0.5",
      placeholder: "Max $ (opt)",
      style: "width:110px",
    });

    const selectedTarget = () => {
      const [projectId, initiativeId] = String(projSel.value || "").split("::");
      const maxCostUsd = maxCostInput.value ? Number(maxCostInput.value) : undefined;
      return { projectId, initiativeId, preset: presetSel.value || undefined, maxCostUsd };
    };

    const startBtn = el("button", {
      className: "btn btn-primary",
      text: "Start Run",
      disabled: isControl ? null : "true",
      onClick: async () => {
        try {
          const res = await postControl("/api/runs/start", selectedTarget());
          showToast("Started run " + res.run.runId + " (pid=" + res.run.pid + ")", false);
          void refreshSnapshot();
        } catch (err) {
          showToast("Start failed: " + err.message, true);
        }
      },
    });
    const resumeBtn = el("button", {
      className: "btn",
      text: "Resume Run",
      disabled: isControl ? null : "true",
      onClick: async () => {
        try {
          const res = await postControl("/api/runs/resume", selectedTarget());
          showToast("Resumed run " + res.run.runId + " (pid=" + res.run.pid + ")", false);
          void refreshSnapshot();
        } catch (err) {
          showToast("Resume failed: " + err.message, true);
        }
      },
    });
    const pauseBtn = el("button", {
      className: "btn",
      text: "Request Pause",
      disabled: isControl ? null : "true",
      onClick: async () => {
        try {
          const res = await postControl("/api/runs/pause", selectedTarget());
          showToast(res.message || "Cooperative pause requested.", false);
          void refreshSnapshot();
        } catch (err) {
          showToast("Pause failed: " + err.message, true);
        }
      },
    });

    runCard.appendChild(el("div", { className: "ctrl-bar" }, [projSel, presetSel, maxCostInput, startBtn, resumeBtn, pauseBtn]));

    // Supervised runs table
    const supRuns = snap.supervisedRuns || [];
    if (supRuns.length) {
      const ul = el("div", { style: "margin-top:10px" });
      for (const r of supRuns.slice().reverse().slice(0, 8)) {
        const cancelBtn =
          r.status === "running" && isControl
            ? el("button", {
                className: "btn btn-danger",
                text: "Cancel",
                onClick: async () => {
                  const typed = window.prompt("Type CANCEL to terminate run " + r.runId + " (pid=" + r.pid + "):");
                  if (typed !== "CANCEL") return;
                  try {
                    await postControl("/api/runs/" + encodeURIComponent(r.runId) + "/cancel", { confirmCancel: true });
                    showToast("Cancelled run " + r.runId, false);
                    void refreshSnapshot();
                  } catch (err) {
                    showToast("Cancel failed: " + err.message, true);
                  }
                },
              })
            : null;
        ul.appendChild(
          el("div", { className: "comment-row row-between" }, [
            el("span", { className: "mono", text: r.runId + " · " + r.projectId + " (" + r.command + ", pid=" + r.pid + ")" }),
            el("div", { style: "display:flex;gap:8px;align-items:center" }, [verdictPill(r.status), cancelBtn]),
          ]),
        );
      }
      runCard.appendChild(ul);
    }
    panel.appendChild(runCard);

    // 2. Compare-and-Swap Gate 1-6 Decision Panel
    const gatesCard = el("div", { className: "card" }, [
      el("h2", { text: "Gate 1–6 Decisions (Compare-and-Swap Artifact SHA)" }),
    ]);
    const gatesBody = el("div", { style: "margin-top:10px" }, [el("div", { className: "muted", text: "Loading gate manifests..." })]);
    gatesCard.appendChild(gatesBody);
    panel.appendChild(gatesCard);

    async function loadGates() {
      const t = selectedTarget();
      clear(gatesBody);
      try {
        const qs = new URLSearchParams();
        if (t.projectId) qs.set("project", t.projectId);
        if (t.initiativeId) qs.set("initiative", t.initiativeId);
        const res = await fetch("/api/gates?" + qs.toString(), { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        for (const g of data.gates || []) {
          const notesInput = el("input", {
            className: "ctrl-input",
            placeholder: "Approval note or rejection reason",
            style: "flex:1;min-width:180px",
          });
          const approveBtn = el("button", {
            className: "btn btn-primary",
            text: "Approve",
            disabled: isControl ? null : "true",
            onClick: async () => {
              let confirmGate6 = false;
              if (g.gateId === "gate_6_promote") {
                const typed = window.prompt("Gate 6 Promotion may merge/promote changes. Type APPROVE GATE 6 to confirm:");
                if (typed !== "APPROVE GATE 6") return;
                confirmGate6 = true;
              }
              try {
                await postControl("/api/gates/" + encodeURIComponent(g.gateId) + "/decision", {
                  projectId: data.projectId,
                  initiativeId: data.initiativeId,
                  decision: "approve",
                  expectedArtifactSha: g.currentArtifactSha,
                  notes: notesInput.value || "Approved via Control Plane UI",
                  confirmGate6,
                });
                showToast("Approved " + g.gateId + " (sha=" + g.currentArtifactSha + ")", false);
                void loadGates();
                void refreshSnapshot();
              } catch (err) {
                showToast(err.status === 409 ? "DRIFT DETECTED (409): " + err.message : "Approve failed: " + err.message, true);
                if (err.status === 409) void loadGates();
              }
            },
          });
          const rejectBtn = el("button", {
            className: "btn btn-danger",
            text: "Reject",
            disabled: isControl ? null : "true",
            onClick: async () => {
              const reason = (notesInput.value || "").trim() || (window.prompt("Reason for rejecting " + g.gateId + ":") || "").trim();
              if (!reason) {
                showToast("Rejection requires a non-empty reason.", true);
                return;
              }
              try {
                await postControl("/api/gates/" + encodeURIComponent(g.gateId) + "/decision", {
                  projectId: data.projectId,
                  initiativeId: data.initiativeId,
                  decision: "reject",
                  expectedArtifactSha: g.currentArtifactSha,
                  reason,
                });
                showToast("Rejected " + g.gateId + " (" + reason + ")", false);
                void loadGates();
                void refreshSnapshot();
              } catch (err) {
                showToast("Reject failed: " + err.message, true);
              }
            },
          });

          gatesBody.appendChild(
            el("div", { className: "comment-row" }, [
              el("div", { className: "row-between" }, [
                el("strong", { className: "mono", text: g.gateId + " (mode=" + g.mode + ")" }),
                el("div", { style: "display:flex;gap:6px;align-items:center" }, [
                  g.pendingAgeLabel ? el("span", { className: "muted mono", style: "font-size:11px", text: "waiting " + g.pendingAgeLabel }) : null,
                  g.drifted ? verdictPill("STALE") : null,
                  verdictPill(g.status),
                ]),
              ]),
              el("div", {
                className: "muted mono",
                style: "margin:4px 0",
                text: "Current SHA: " + g.currentArtifactSha + (g.recordedArtifactSha ? " | Recorded: " + g.recordedArtifactSha : ""),
              }),
              g.invalidatedReason ? el("div", { className: "muted", text: "Note: " + g.invalidatedReason }) : null,
              el("div", { className: "ctrl-bar", style: "margin-top:6px" }, [notesInput, approveBtn, rejectBtn]),
            ]),
          );
        }
      } catch (err) {
        gatesBody.appendChild(el("div", { className: "empty", text: "Failed to load gates: " + err.message }));
      }
    }

    projSel.addEventListener("change", () => {
      lastSelectedCtrlKey = String(projSel.value || "");
      void loadGates();
    });
    void loadGates();
  };
})();
