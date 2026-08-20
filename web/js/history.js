/**
 * Scan history (P1 #10) — what makes this a tool rather than a trick.
 *
 * A demo produces one answer and forgets it. An instrument keeps a log, and
 * the log is what a second person can look at afterwards. Stored locally in
 * SQLite on the phone; nothing syncs anywhere.
 */

import { api } from "./api.js";
import { h, raw, render, toast, relativeTime, emptyState, openSheet, closeSheet, $ } from "./ui.js";

export class HistoryPanel {
  constructor(panel) {
    this.panel = panel;
    this.scans = [];
  }

  async activate() {
    await this.refresh();
  }

  async refresh() {
    try {
      const result = await api.history(60);
      this.scans = result.scans || [];
      this.stats = result.stats;
    } catch (error) {
      this.scans = [];
      this.error = String(error.message || error);
    }
    this.render();
  }

  async remove(id) {
    await api.deleteScan(id);
    await this.refresh();
    toast("Deleted");
  }

  async clear() {
    if (!this.scans.length) return;
    await api.clearHistory();
    await this.refresh();
    toast("History cleared");
  }

  show(scan) {
    const payload = scan.payload || {};
    const body = payload.diagnosis || payload.explanation || {};
    const steps = body.checks || body.next_actions || [];
    openSheet(h`
      <div class="card__label">${scan.mode} · ${relativeTime(scan.created_at)}</div>
      <h2 class="card__title" style="margin-bottom:10px">${scan.title}</h2>
      <div class="wrap" style="margin-bottom:12px">
        <span class="tag">${scan.engine || "unknown engine"}</span>
        <span class="tag">${scan.confidence || "—"} confidence</span>
        ${raw(payload.descriptor?.canonical
          ? h`<span class="tag mono">${payload.descriptor.canonical}</span>` : "")}
      </div>
      ${raw(body.cause || body.meaning ? h`<p>${body.cause || body.meaning}</p>` : "")}
      ${raw(steps.length ? h`<ol class="steps">${raw(steps.map((s) => h`<li>${s}</li>`).join(""))}</ol>` : "")}
      ${raw(body.patch ? h`<pre class="patch">${body.patch}</pre>` : "")}
      ${raw(payload.consensus?.text
        ? h`<div class="divider"></div><div class="card__label">Captured text</div>
            <pre class="trace">${payload.consensus.text}</pre>
            <p class="tiny muted" style="margin:8px 0 0">
              ${payload.consensus.framesUsed} frames · ${Math.round((payload.consensus.meanAgreement || 0) * 100)}%
              agreement · ${payload.consensus.flagged || 0} flagged</p>`
        : "")}
      <div class="btn--row" style="margin-top:16px">
        <button class="btn btn--ghost" data-close>Close</button>
        <button class="btn" data-delete="${scan.id}">Delete</button>
      </div>`);
    const panel = $("#sheet-panel");
    panel.querySelector("[data-close]").addEventListener("click", closeSheet);
    panel.querySelector("[data-delete]").addEventListener("click", async () => {
      closeSheet();
      await this.remove(scan.id);
    });
  }

  render() {
    if (!this.scans.length) {
      render(this.panel, h`
        <div class="card card--outline">
          ${raw(emptyState("No scans yet",
            "Everything you scan is kept here on the phone — timestamped, with the evidence attached. Nothing is uploaded."))}
        </div>`);
      return;
    }

    render(this.panel, h`
      <div class="card card--lime card--tab">
        <div class="card__label">Scan history</div>
        <div class="metric">
          <span class="display">${this.scans.length}</span>
          <span class="metric__unit">on this device</span>
        </div>
        <p class="card__sub">
          ${this.stats?.by_mode?.screen || 0} screen · ${this.stats?.by_mode?.signal || 0} signal
        </p>
      </div>
      <div class="card card--bite">
        <div class="rows">
          ${raw(this.scans.map((scan) => h`
            <button class="row" data-scan="${scan.id}">
              <span class="led" style="color:${scan.mode === "signal" ? "#F7C6E0" : "#7FB2E8"}"></span>
              <div class="row__body">
                <div class="row__title">${scan.title}</div>
                <div class="row__sub">${relativeTime(scan.created_at)} · ${scan.engine || "—"}
                  ${scan.subtitle ? ` · ${scan.subtitle}` : ""}</div>
              </div>
            </button>`).join(""))}
        </div>
        <button class="btn btn--ghost" style="margin-top:12px" data-clear>Clear history</button>
      </div>`);

    this.panel.querySelectorAll("[data-scan]").forEach((element) => {
      element.addEventListener("click", () => {
        const scan = this.scans.find((item) => String(item.id) === element.dataset.scan);
        if (scan) this.show(scan);
      });
    });
    this.panel.querySelector("[data-clear]")?.addEventListener("click", () => this.clear());
  }
}
