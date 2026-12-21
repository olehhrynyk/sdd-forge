(function () {
  "use strict";
  window.SddUiModules = window.SddUiModules || {};

  let activeBlobUrl = null;
  let castTimer = null;

  function cleanupPlayer() {
    if (castTimer) {
      clearInterval(castTimer);
      castTimer = null;
    }
    if (activeBlobUrl) {
      URL.revokeObjectURL(activeBlobUrl);
      activeBlobUrl = null;
    }
  }

  window.SddUiModules.renderQaReplayPanel = function renderQaReplayPanel(panel, snap, helpers) {
    const { el, clear, verdictPill, copyCmdBox } = helpers;
    cleanupPlayer();
    clear(panel);

    const qaReports = snap.qaReports || [];
    const evidence = snap.evidence || [];
    const evById = new Map(evidence.map((e) => [e.id, e]));

    const viewerCard = el("div", { className: "card", style: "margin-bottom:14px" }, [
      el("h2", { text: "Safe Failure Replay & Video Viewer" }),
      el("div", {
        className: "muted",
        text: "Redacted .cast logs render via textContent (zero HTML execution); .webm videos load through authenticated Blob URLs; Playwright traces stay offline via CLI.",
      }),
    ]);
    const viewerBody = el("div", { style: "margin-top:10px" }, [
      el("div", { className: "empty", text: "Select an evidence artifact below to replay." }),
    ]);
    viewerCard.appendChild(viewerBody);
    panel.appendChild(viewerCard);

    async function openArtifact(evItem) {
      cleanupPlayer();
      clear(viewerBody);
      if (window.__SDD_STATIC_SNAPSHOT__) {
        viewerBody.appendChild(el("div", { className: "empty", text: "Artifact playback requires live `bun run ui` server." }));
        return;
      }

      viewerBody.appendChild(el("div", { className: "muted", text: "Loading " + evItem.label + "..." }));
      try {
        const res = await fetch("/api/evidence/" + evItem.id, { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        clear(viewerBody);

        if (evItem.kind === "cast") {
          const data = await res.json();
          const events = data.events || [];
          let cursor = events.length;
          const out = el("pre", { className: "code-box" });
          const scrub = el("input", {
            type: "range",
            min: "1",
            max: String(Math.max(1, events.length)),
            value: String(Math.max(1, events.length)),
            style: "flex:1",
          });
          const counter = el("span", { className: "mono muted" });
          const renderFrame = () => {
            const shown = Math.max(0, Math.min(events.length, cursor));
            out.textContent = events
              .slice(0, shown)
              .map((e) => "[" + Number(e.tSec || 0).toFixed(2) + "s] " + e.text)
              .join("\n");
            scrub.value = String(Math.max(1, shown));
            counter.textContent = shown + "/" + events.length;
          };
          const playBtn = el("button", {
            className: "btn btn-primary",
            text: "Play",
            onClick: () => {
              if (castTimer) {
                clearInterval(castTimer);
                castTimer = null;
                playBtn.textContent = "Play";
                return;
              }
              if (cursor >= events.length) cursor = 0;
              playBtn.textContent = "Pause";
              castTimer = setInterval(() => {
                cursor++;
                renderFrame();
                if (cursor >= events.length) {
                  clearInterval(castTimer);
                  castTimer = null;
                  playBtn.textContent = "Play";
                }
              }, 350);
            },
          });
          scrub.addEventListener("input", () => {
            if (castTimer) {
              clearInterval(castTimer);
              castTimer = null;
              playBtn.textContent = "Play";
            }
            cursor = Number(scrub.value);
            renderFrame();
          });
          viewerBody.appendChild(
            el("div", { className: "row-between", style: "margin-bottom:8px" }, [
              el("strong", { text: (data.header && data.header.title) || evItem.label }),
              verdictPill(evItem.redaction),
            ]),
          );
          viewerBody.appendChild(el("div", { className: "ctrl-bar" }, [playBtn, scrub, counter]));
          viewerBody.appendChild(out);
          renderFrame();
          return;
        }

        if (evItem.kind === "playwright-video") {
          const blob = await res.blob();
          activeBlobUrl = URL.createObjectURL(blob);
          const video = el("video", {
            controls: "true",
            src: activeBlobUrl,
            style: "width:100%;max-height:420px;border-radius:8px;background:#000;border:1px solid #30363d",
          });
          viewerBody.appendChild(
            el("div", { className: "warn-banner", text: "Privacy Notice: Browser video pixels cannot be mechanically redacted. Review locally only." }),
          );
          viewerBody.appendChild(video);
          return;
        }

        // playwright-trace metadata
        const data = await res.json();
        viewerBody.appendChild(
          el("div", {
            className: "warn-banner",
            text: "Playwright trace.zip is never rendered inline (contains raw DOM/network snapshots). Inspect locally via CLI:",
          }),
        );
        viewerBody.appendChild(copyCmdBox(data.cliHint || "npx playwright show-trace " + evItem.relPath));
      } catch (err) {
        clear(viewerBody);
        viewerBody.appendChild(el("div", { className: "empty", text: "Failed to load artifact: " + err.message }));
      }
    }

    // 1. Factory & QA Evidence Index
    const evCard = el("div", { className: "card", style: "margin-bottom:14px" }, [
      el("h2", { text: "Recorded Failure Artifacts (" + evidence.length + ")" }),
    ]);
    if (!evidence.length) {
      evCard.appendChild(
        el("div", {
          className: "empty",
          text: "No recorded failure replays yet. Run `bun run qa run -- --env local --record-trace` or inspect a STALLED Factory run.",
        }),
      );
    } else {
      const list = el("div", { className: "artifact-grid" });
      for (const item of evidence) {
        const btn = el("button", {
          className: "btn",
          text: item.kind === "playwright-video" ? "Watch Video" : item.kind === "playwright-trace" ? "Show CLI" : "Replay Cast",
          onClick: () => void openArtifact(item),
        });
        list.appendChild(
          el("div", { className: "artifact-item" }, [
            el("div", { className: "row-between" }, [
              el("strong", { className: "mono", text: item.label }),
              verdictPill(item.kind),
            ]),
            el("div", { className: "muted mono", style: "margin:4px 0", text: item.projectId + " · " + item.bytes + "B · " + item.redaction }),
            btn,
          ]),
        );
      }
      evCard.appendChild(list);
    }
    panel.appendChild(evCard);

    // 2. Black-Box QA Findings Reports
    const qaCard = el("div", { className: "card" }, [
      el("h2", { text: "Black-Box QA Findings Ledger (" + qaReports.length + " report(s))" }),
    ]);
    if (!qaReports.length) {
      qaCard.appendChild(el("div", { className: "empty", text: "No qa-findings.json reports found in workspace projects." }));
    } else {
      for (const rep of qaReports) {
        qaCard.appendChild(
          el("div", { className: "row-between", style: "margin:8px 0" }, [
            el("strong", { className: "mono", text: rep.projectId + " (env=" + rep.environment + ")" }),
            el("span", {
              className: "muted mono",
              text: rep.verifiedCount + " verified (" + rep.blockingCount + " blocking), " + rep.flakyCount + " flaky",
            }),
          ]),
        );
        for (const f of rep.findings || []) {
          const artBtns = (f.artifactIds || [])
            .map((id) => evById.get(id))
            .filter(Boolean)
            .map((a) =>
              el("button", {
                className: "btn",
                text: "Open " + a.kind,
                onClick: () => void openArtifact(a),
              }),
            );
          qaCard.appendChild(
            el("div", { className: "comment-row" }, [
              el("div", { className: "row-between" }, [
                el("strong", { className: "mono", text: f.id + " · " + f.title }),
                el("div", { style: "display:flex;gap:6px" }, [verdictPill(f.severity), verdictPill(f.status)]),
              ]),
              el("div", { className: "muted mono", style: "margin-top:4px", text: f.surface + "/" + f.adapter + " · " + f.target }),
              el("div", { className: "muted", style: "margin-top:4px", text: "Expected: " + f.expected + " | Actual: " + f.actual }),
              artBtns.length ? el("div", { className: "ctrl-bar", style: "margin-top:6px" }, artBtns) : null,
            ]),
          );
        }
      }
    }
    panel.appendChild(qaCard);
  };
})();
