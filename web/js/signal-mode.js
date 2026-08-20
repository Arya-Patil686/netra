/**
 * Signal mode — read a device's status LED, get its state and the next action.
 *
 * The screen leads with the measurement, not the conclusion. The waveform, the
 * measured frequency, the pulse groups and the canonical descriptor are all
 * shown before any device name appears, because the descriptor is useful even
 * when nothing matches: it is the string you type into a vendor PDF. A tool
 * that only ever says "Device X, state Y" is worthless the first time you point
 * it at hardware it has never seen, which is most hardware.
 */

import { decode } from "./signal.js";
import { api, streamEvents } from "./api.js";
import {
  h, raw, render, $, toast, engineTag, confidenceTag, severityTag,
  SEVERITY_CARD, animateCounters, openSheet, closeSheet,
} from "./ui.js";
import { drawPath, haptic, setRingProgress } from "./motion.js";
import { showHandoffSheet } from "./screen-mode.js";

const CAPTURE_MS = 4000;

export class SignalMode {
  constructor({ camera, roi, panel, onSaved }) {
    this.camera = camera;
    this.roi = roi;
    this.panel = panel;
    this.onSaved = onSaved;
    this.state = "idle";
    this.descriptor = null;
    this.candidates = [];
    this.explanation = null;
    this.stats = null;
    this.deviceFilter = null;
    this.streamText = "";
    this.liveHandle = null;
    this.liveSamples = [];
    this.abort = null;
  }

  reset() {
    this.abort?.abort();
    this.state = "idle";
    this.descriptor = null;
    this.candidates = [];
    this.explanation = null;
    this.stats = null;
    this.streamText = "";
    this.render();
  }

  /**
   * A rolling two-second preview of the ROI's brightness, running while the
   * user aims.
   *
   * Aiming a 40-pixel box at a 3 mm LED from half a metre away is genuinely
   * hard, and a still preview gives no feedback about whether the box is on the
   * light or beside it. A live trace does: if the line is flat, move.
   */
  startLivePreview() {
    this.stopLivePreview();
    this.liveSamples = [];
    this.liveHandle = this.camera.eachFrame((time) => {
      const region = this.roi.get();
      if (!region) return;
      const colour = this.camera.sampleRegion(region);
      if (!colour) return;
      this.liveSamples.push({ t: time, ...colour });
      const cutoff = time - 2000;
      while (this.liveSamples.length && this.liveSamples[0].t < cutoff) this.liveSamples.shift();
      this.paintLive();
    });
  }

  stopLivePreview() {
    this.liveHandle?.stop();
    this.liveHandle = null;
  }

  paintLive() {
    const path = $("#live-wave");
    if (!path || this.liveSamples.length < 3) return;
    const values = this.liveSamples.map((s) => 0.2126 * s.r + 0.7152 * s.g + 0.0722 * s.b);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = Math.max(6, max - min);
    const points = values.map((value, index) => {
      const x = (index / (values.length - 1)) * 300;
      const y = 46 - ((value - min) / span) * 40;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    path.setAttribute("points", points.join(" "));
    const amplitude = $("#live-amplitude");
    if (amplitude) {
      amplitude.textContent = span > 12 ? "signal" : "flat — move the box onto the LED";
      amplitude.style.opacity = span > 12 ? "1" : "0.55";
    }
  }

  // -- capture ---------------------------------------------------------------

  async capture(shutter) {
    if (this.state === "capturing") return;
    const region = this.roi.get();
    if (!region) {
      toast("Draw a small box over the LED first");
      return;
    }
    haptic(18);
    this.stopLivePreview();
    this.state = "capturing";
    this.descriptor = null;
    this.explanation = null;
    this.streamText = "";
    this.render();

    const ring = shutter?.querySelector("rect");
    shutter?.setAttribute("data-capturing", "true");
    await this.camera.lockForCapture();

    const samples = await this.camera.recordRegion(region, CAPTURE_MS, (fraction, count) => {
      setRingProgress(ring, fraction);
      const element = $("#signal-progress");
      if (element) element.textContent = `${(fraction * CAPTURE_MS / 1000).toFixed(1)}s · ${count} frames`;
    });

    shutter?.setAttribute("data-capturing", "false");
    setRingProgress(ring, 0);

    this.descriptor = decode(samples);
    haptic([12, 40, 12]);

    if (this.descriptor.failed) {
      this.state = "done";
      this.render();
      this.startLivePreview();
      return;
    }

    this.state = "matching";
    this.render();
    await this.explain();
    this.startLivePreview();
  }

  async explain() {
    this.abort?.abort();
    this.abort = new AbortController();
    const payload = { descriptor: this.descriptor, device_id: this.deviceFilter };
    try {
      await streamEvents("/api/signal/explain", payload, (event) => {
        if (event.event === "rules") {
          this.candidates = event.data.candidates || [];
          this.resolution = event.data.resolution;
          this.explanation = event.data.result;
          this.render();
        } else if (event.event === "token") {
          this.streamText += event.data.text;
          const element = $("#token-stream");
          if (element) element.textContent = this.streamText.slice(-420);
        } else if (event.event === "result") {
          this.explanation = event.data.result;
          this.candidates = event.data.candidates || this.candidates;
          this.resolution = event.data.resolution || this.resolution;
          this.stats = event.data.stats;
          this.reason = event.data.reason;
          this.state = "done";
          this.streamText = "";
          this.render();
        }
      }, this.abort.signal);
    } catch (error) {
      if (error.name !== "AbortError") toast(`Explanation failed: ${error.message}`);
      this.state = "done";
      this.render();
    }
  }

  async handoff() {
    if (!this.explanation) return;
    try {
      const result = await api.handoff({
        mode: "signal",
        title: `${this.explanation.device || "Device"} — ${this.explanation.state || "state"}`,
        result: this.explanation,
        descriptor: this.descriptor,
      });
      showHandoffSheet(result);
    } catch (error) {
      toast(`Handoff failed: ${error.message}`);
    }
  }

  async save() {
    if (!this.explanation) return;
    try {
      await api.saveScan({
        mode: "signal",
        title: `${this.explanation.device || "Unidentified device"} — ${this.explanation.state || ""}`,
        subtitle: this.descriptor?.canonical || "",
        engine: this.explanation.engine || "",
        confidence: this.explanation.confidence || "",
        severity: this.explanation.severity || "",
        payload: { explanation: this.explanation, descriptor: this.descriptor,
                   candidates: this.candidates.slice(0, 3) },
      });
      toast("Saved to history");
      this.onSaved?.();
    } catch (error) {
      toast(`Could not save: ${error.message}`);
    }
  }

  // -- rendering -------------------------------------------------------------

  render() {
    render(this.panel, this.markup(), { animate: this.state === "done" || this.state === "idle" });
    animateCounters(this.panel);
    const path = this.panel.querySelector("#decoded-wave");
    if (path) drawPath(path);
    this.panel.querySelector("[data-action='handoff']")?.addEventListener("click", () => this.handoff());
    this.panel.querySelector("[data-action='save']")?.addEventListener("click", () => this.save());
    this.panel.querySelector("[data-action='again']")?.addEventListener("click", () => this.reset());
    this.panel.querySelectorAll("[data-candidate]").forEach((element) => {
      element.addEventListener("click", () => this.showCandidate(Number(element.dataset.candidate)));
    });
  }

  markup() {
    if (this.state === "idle" && !this.descriptor) {
      return [this.livePreviewCard(), this.introCard()].join("");
    }
    return [
      this.captureCard(),
      this.descriptorCard(),
      this.matchCard(),
      this.explanationCard(),
      this.actionsCard(),
    ].filter(Boolean).join("");
  }

  livePreviewCard() {
    return h`
      <div class="card card--pink card--tab">
        <div class="card__head">
          <div>
            <div class="card__label">Live signal</div>
            <h2 class="card__title">Put the box on the LED</h2>
          </div>
          <span class="tag" id="live-amplitude">waiting</span>
        </div>
        <svg class="wave" viewBox="0 0 300 56" preserveAspectRatio="none">
          <polyline id="live-wave" class="wave__line" points="" />
        </svg>
        <p class="tiny" style="margin:8px 0 0;opacity:.7">
          This is the brightness of whatever is inside the box, right now. If the line is flat, the
          box is not on the light. Capture takes ${CAPTURE_MS / 1000} seconds — long enough to see a
          slow code repeat.
        </p>
      </div>`;
  }

  introCard() {
    return h`
      <div class="card card--bite">
        <div class="card__label">What this reads</div>
        <p style="margin:0 0 10px">
          Status LEDs encode machine state in blink patterns, and the decoding tables live in vendor
          PDFs nobody has open when they need them. There is no software path to this information:
          the device is not reporting its state to anything. It is just blinking.
        </p>
        <p class="tiny muted" style="margin:0">
          A still photograph contains none of this. Frequency, duty cycle and pulse grouping only
          exist across time, which is why this needs a video signal and not a picture.
        </p>
      </div>`;
  }

  captureCard() {
    if (this.state !== "capturing" && this.state !== "matching") return "";
    return h`
      <div class="card card--lime working">
        <div class="card__label">${this.state === "capturing" ? "Recording the light" : "Matching profiles"}</div>
        <h2 class="display display--sm" id="signal-progress">0.0s</h2>
        ${this.state === "matching"
          ? raw(h`<pre class="tokenstream thinking" id="token-stream"></pre>`)
          : ""}
      </div>`;
  }

  descriptorCard() {
    const descriptor = this.descriptor;
    if (!descriptor) return "";
    if (descriptor.failed) {
      return h`
        <div class="card card--coral">
          <div class="card__label">Could not decode</div>
          <h2 class="card__title">${descriptor.notes?.[0] || "No usable signal"}</h2>
          <button class="btn btn--ghost" style="margin-top:12px" data-action="again">Try again</button>
        </div>`;
    }

    const isBlink = descriptor.kind === "repeating" || descriptor.kind === "grouped";
    return h`
      <div class="card card--pink card--tab">
        <div class="card__label">Measured pattern</div>
        <h2 class="display display--sm mono" style="font-size:clamp(20px,6.5vw,30px);
            letter-spacing:-0.03em;word-break:break-word">${descriptor.canonical}</h2>

        ${raw(descriptor.series ? this.waveformSvg(descriptor.series) : "")}

        <div class="stat-row">
          <div class="stat">
            <div class="stat__k">Rate</div>
            <div class="stat__v">
              ${raw(isBlink
                ? h`<span class="counter" data-count="${descriptor.frequency_hz}" data-decimals="2">0</span><small> Hz</small>`
                : h`—`)}
            </div>
          </div>
          <div class="stat">
            <div class="stat__k">Duty</div>
            <div class="stat__v">
              ${raw(isBlink
                ? h`<span class="counter" data-count="${Math.round(descriptor.duty * 100)}" data-suffix="%">0%</span>`
                : h`—`)}
            </div>
          </div>
          <div class="stat">
            <div class="stat__k">Colour</div>
            <div class="stat__v" style="display:flex;align-items:center;gap:7px;font-size:17px">
              <span class="led" style="color:${ledColour(descriptor.color)}"></span>${descriptor.color}
            </div>
          </div>
        </div>

        <div class="stat-row">
          ${raw(descriptor.groups
            ? h`<div class="stat"><div class="stat__k">Groups</div>
                 <div class="stat__v">${descriptor.groups.join(" · ")}</div></div>`
            : h`<div class="stat"><div class="stat__k">Pulses</div>
                 <div class="stat__v">${descriptor.pulse_count ?? "—"}</div></div>`)}
          <div class="stat">
            <div class="stat__k">Capture</div>
            <div class="stat__v">${descriptor.samples}<small> fr @ ${descriptor.fps}fps</small></div>
          </div>
          <div class="stat">
            <div class="stat__k">Decode</div>
            <div class="stat__v">
              <span class="counter" data-count="${Math.round(descriptor.confidence * 100)}" data-suffix="%">0%</span>
            </div>
          </div>
        </div>

        ${raw((descriptor.notes || []).length
          ? h`<div class="divider" style="background:rgba(11,17,26,.14)"></div>
              ${raw(descriptor.notes.map((note) => h`<p class="tiny" style="margin:0 0 6px;opacity:.78">${note}</p>`).join(""))}`
          : "")}
      </div>`;
  }

  /**
   * The captured waveform, with the thresholded state drawn behind the trace.
   * Showing both is the point: the reader can see that the decoder's idea of
   * "on" lines up with the peaks, rather than taking the pulse count on faith.
   */
  waveformSvg(series) {
    const points = series.points;
    if (!points || points.length < 2) return "";
    const span = Math.max(1, series.max - series.min);
    const width = 300;
    const height = 60;
    const path = points.map((point, index) => {
      const x = (index / (points.length - 1)) * width;
      const y = height - 6 - ((point.v - series.min) / span) * (height - 12);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");

    const bands = [];
    let start = null;
    points.forEach((point, index) => {
      if (point.s === 1 && start === null) start = index;
      if ((point.s === 0 || index === points.length - 1) && start !== null) {
        const x1 = (start / (points.length - 1)) * width;
        const x2 = (index / (points.length - 1)) * width;
        bands.push(`<rect class="wave__state" x="${x1.toFixed(1)}" y="0"
                     width="${Math.max(1.2, x2 - x1).toFixed(1)}" height="${height}" rx="1.5"/>`);
        start = null;
      }
    });

    return h`
      <svg class="wave" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none"
           style="margin-top:12px;height:78px">
        ${raw(bands.join(""))}
        <polyline id="decoded-wave" class="wave__line" points="${path}" />
      </svg>`;
  }

  matchCard() {
    if (!this.descriptor || this.descriptor.failed || !this.candidates.length) return "";
    const top = this.candidates[0];
    const matched = top.verdict === "match";
    return h`
      <div class="card card--bite">
        <div class="card__head">
          <div>
            <div class="card__label">Profile match</div>
            <h2 class="card__title">
              ${matched ? top.device_name : "No device profile matched"}
            </h2>
          </div>
          ${raw(matched
            ? h`<span class="row__score">${Math.round(top.score * 100)}%</span>`
            : h`<span class="tag tag--warning">unknown</span>`)}
        </div>
        ${raw(matched
          ? ""
          : h`<p class="card__sub" style="margin-bottom:10px">
                Nothing in the pack scores above threshold. The measurement above is still exact —
                search the vendor documentation for the descriptor, and add a profile when you find
                it. One YAML file per device.</p>`)}
        <div class="rows">
          ${raw(this.candidates.slice(0, matched ? 3 : 2).map((candidate, index) => h`
            <button class="row" data-candidate="${index}">
              <span class="led" style="color:${severityColour(candidate.severity)}"></span>
              <div class="row__body">
                <div class="row__title">${candidate.summary}</div>
                <div class="row__sub">${candidate.device_name} · ${candidate.verdict}</div>
              </div>
              <div class="row__score">${Math.round(candidate.score * 100)}</div>
            </button>`).join(""))}
        </div>
        ${raw(this.resolution === "ambiguous"
          ? h`<p class="tiny" style="margin:10px 0 0;opacity:.7">
                The top two candidates score close together. Capture again for longer, or pick the
                device explicitly if you know it.</p>`
          : "")}
      </div>`;
  }

  showCandidate(index) {
    const candidate = this.candidates[index];
    if (!candidate) return;
    openSheet(h`
      <div class="card__label">${candidate.device_name}</div>
      <h2 class="card__title" style="margin-bottom:8px">${candidate.summary}</h2>
      <div class="wrap" style="margin-bottom:12px">
        ${raw(severityTag(candidate.severity))}
        <span class="tag">score ${Math.round(candidate.score * 100)}%</span>
        <span class="tag">${candidate.verdict}</span>
      </div>
      ${raw(candidate.action
        ? h`<p style="white-space:pre-wrap;margin:0 0 14px">${candidate.action}</p>` : "")}
      <div class="card__label">Why it scored this way</div>
      <div class="rows">
        ${raw((candidate.evidence || []).map((item) => h`
          <div class="row" style="cursor:default">
            <div class="row__body">
              <div class="row__title mono">${item.field}</div>
              <div class="row__sub">
                measured ${JSON.stringify(item.observed)} · documented ${JSON.stringify(item.expected)}
                ${item.note ? ` · ${item.note}` : ""}
              </div>
            </div>
            <div class="row__score">${item.score === null ? "—" : Math.round(item.score * 100)}</div>
          </div>`).join(""))}
      </div>
      ${raw(candidate.docs ? h`<p class="tiny muted" style="margin:12px 0 0">Source: ${candidate.docs}</p>` : "")}
      <button class="btn btn--ghost" style="margin-top:14px" data-close>Close</button>`);
    $("#sheet-panel").querySelector("[data-close]").addEventListener("click", closeSheet);
  }

  explanationCard() {
    if (!this.explanation) return "";
    const explanation = this.explanation;
    const tone = SEVERITY_CARD[explanation.severity] || "card--sky";
    return h`
      <div class="card ${tone}">
        <div class="card__head">
          <div>
            <div class="card__label">State</div>
            <h2 class="card__title">${explanation.state || "unknown"}</h2>
          </div>
          ${raw(severityTag(explanation.severity))}
        </div>
        <div class="wrap" style="margin-bottom:10px">
          ${raw(engineTag(explanation.engine, this.stats))}
          ${raw(confidenceTag(explanation.confidence))}
        </div>
        ${raw(explanation.meaning ? h`<p style="margin:0 0 6px">${explanation.meaning}</p>` : "")}
        ${raw((explanation.next_actions || []).length
          ? h`<ol class="steps">${raw(explanation.next_actions.map((step) => h`<li>${step}</li>`).join(""))}</ol>`
          : "")}
        ${raw((explanation.caveats || []).length
          ? h`<div class="divider" style="background:rgba(11,17,26,.14)"></div>
              ${raw(explanation.caveats.map((caveat) => h`<p class="tiny" style="margin:0 0 4px;opacity:.78">${caveat}</p>`).join(""))}`
          : "")}
        ${raw(this.reason ? h`<p class="tiny" style="margin:10px 0 0;opacity:.7">${this.reason}</p>` : "")}
      </div>`;
  }

  actionsCard() {
    if (this.state !== "done" || !this.explanation) return "";
    return h`
      <div class="card card--outline">
        <div class="btn--row">
          <button class="btn" data-action="handoff">Send to laptop</button>
          <button class="btn btn--ghost" data-action="save">Save</button>
        </div>
        <button class="btn btn--ghost" style="margin-top:9px" data-action="again">Read another</button>
      </div>`;
  }
}

function ledColour(name) {
  return {
    red: "#FF5A44", green: "#3FD97E", amber: "#FFB020", orange: "#FF8A3D",
    yellow: "#FFD84D", blue: "#4D9BFF", cyan: "#4DE0E8", white: "#FFFFFF",
    magenta: "#FF5AC8", none: "#33404F", unknown: "#7A8797",
  }[name] || "#7A8797";
}

function severityColour(severity) {
  return {
    critical: "#FF5A44", warning: "#FFB020", ok: "#3FD97E",
    info: "#4D9BFF", progress: "#C9F24D",
  }[severity] || "#7A8797";
}
