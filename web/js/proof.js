/**
 * The privacy panel.
 *
 * NETRA reads error messages and photographs hardware. Plenty of people have
 * good reason not to send either anywhere, and "runs locally" is a claim every
 * tool makes. This screen exists so you do not have to take it on trust.
 *
 * Everything here is verifiable by someone holding the device, rather than
 * asserted by the app about itself:
 *
 *   - the outbound request counter is a live instrument wrapping fetch, XHR,
 *     WebSocket, EventSource and sendBeacon, incrementing as they use the app
 *   - the CSP is quoted verbatim from the response headers, and can be checked
 *     against the Network tab
 *   - the socket table is `ss -tn` output from the phone, filtered to
 *     established non-loopback connections, refreshed live
 *   - the model figures are measured on this device on the last request, not
 *     quoted from a benchmark
 */

import { api, getEgress, onEgressChange } from "./api.js";
import { h, raw, render, $, animateCounters, toast } from "./ui.js";

export class ProofPanel {
  constructor(panel) {
    this.panel = panel;
    this.data = null;
    this.timer = null;
    onEgressChange(() => this.paintCounters());
  }

  async activate() {
    await this.refresh();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.refresh(), 4000);
  }

  deactivate() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async refresh() {
    try {
      this.data = await api.proof();
    } catch (error) {
      this.data = { error: String(error.message || error) };
    }
    this.render();
  }

  paintCounters() {
    const egress = getEgress();
    const external = $("#egress-external");
    if (external) external.textContent = String(egress.external);
    const local = $("#egress-local");
    if (local) local.textContent = String(egress.local);
  }

  render() {
    const egress = getEgress();
    const data = this.data || {};
    const model = data.model || {};
    const sockets = data.sockets || {};
    const online = navigator.onLine;

    render(this.panel, h`
      <div class="card ${egress.external === 0 ? "card--mint" : "card--coral"} card--tab">
        <div class="card__label">Outbound network calls, this session</div>
        <h2 class="display" id="egress-external">${egress.external}</h2>
        <p class="card__sub">
          Counted in the page by wrapping fetch, XMLHttpRequest, WebSocket, EventSource and
          sendBeacon. <span id="egress-local">${egress.local}</span> local calls to 127.0.0.1
          have been made — those are this page talking to the server on the same phone.
        </p>
        ${raw(egress.blocked
          ? h`<p class="tiny" style="margin:8px 0 0"><b>${egress.blocked}</b> outbound attempt(s) were
               refused by the client guard.</p>`
          : "")}
      </div>

      <div class="card card--bite">
        <div class="card__label">Enforcement, not just observation</div>
        ${raw((data.enforcement || []).map((line) => h`
          <div class="check"><span class="check__mark">✓</span><span>${line}</span></div>`).join(""))}
        <div class="check">
          <span class="check__mark ${online ? "check__mark--no" : ""}">${online ? "!" : "✓"}</span>
          <span>
            ${online
              ? "This device currently reports a network connection. Turn on airplane mode: nothing here changes, because nothing here uses it."
              : "This device reports no network connection. Everything on screen is running locally."}
          </span>
        </div>
        <div class="divider"></div>
        <div class="card__label">Content-Security-Policy on every response</div>
        <pre class="patch" style="font-size:11px;white-space:pre-wrap">${data.csp || "…"}</pre>
      </div>

      <div class="card card--sky">
        <div class="card__label">Local model</div>
        ${raw(model.available
          ? h`<h2 class="card__title" style="word-break:break-word">${model.model}</h2>
              <div class="stat-row">
                <div class="stat"><div class="stat__k">Quant</div>
                  <div class="stat__v">${model.quantisation || "—"}</div></div>
                <div class="stat"><div class="stat__k">Params</div>
                  <div class="stat__v">${model.parameters || "—"}</div></div>
                <div class="stat"><div class="stat__k">Context</div>
                  <div class="stat__v">${model.context || "—"}</div></div>
              </div>
              <p class="tiny" style="margin:12px 0 0;opacity:.75">
                Served by llama.cpp at ${data.model_endpoint}. The client refuses any endpoint that
                is not loopback before it opens a socket, so this cannot silently become a cloud call.
              </p>`
          : h`<h2 class="card__title">No model loaded</h2>
              <p class="card__sub">
                llama-server is not answering at ${data.model_endpoint || "127.0.0.1:8081"}.
                Diagnoses are coming from the rule engine, and every card says so.
              </p>`)}
      </div>

      <div class="card">
        <div class="row-between" style="margin-bottom:10px">
          <div class="card__label" style="margin:0">Socket table on this phone</div>
          <span class="tag">${sockets.command || "unavailable"}</span>
        </div>
        ${raw(sockets.available
          ? h`<div class="metric">
                <span class="display display--sm">${sockets.external_count ?? 0}</span>
                <span class="metric__unit">established non-loopback connections</span>
              </div>
              ${raw((sockets.established_external || []).length
                ? h`<pre class="patch" style="font-size:11px">${sockets.established_external.join("\n")}</pre>`
                : h`<p class="tiny muted" style="margin:8px 0 0">
                      Nothing established outside this device. Refreshed every four seconds — watch it
                      while you use the app.</p>`)}`
          : h`<p class="tiny muted" style="margin:0">
                ${sockets.reason || "Neither ss nor netstat is installed, so this check cannot run here."}
              </p>`)}
      </div>

      <div class="card card--outline">
        <div class="card__label">Recent requests</div>
        <div class="rows">
          ${raw((egress.log.slice(0, 6)).map((entry) => h`
            <div class="row" style="cursor:default">
              <span class="led" style="color:${entry.local ? "#3FD97E" : "#FF5A44"}"></span>
              <div class="row__body">
                <div class="row__sub mono">${entry.url}</div>
              </div>
              <div class="tag">${entry.kind}</div>
            </div>`).join("") || h`<p class="tiny muted" style="margin:0">No requests yet.</p>`)}
        </div>
        <p class="tiny muted" style="margin:12px 0 0">
          Every request this page has made, in order. Cross-check it against your browser's
          network tab — they should agree, and both should show only 127.0.0.1.
        </p>
      </div>
    `);
    animateCounters(this.panel);
  }
}
