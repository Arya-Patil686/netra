/**
 * Screen mode — read an error off a display, get a diagnosis and a patch.
 *
 * The flow is: burst capture → per-frame OCR → cross-frame consensus →
 * structural parse → model reasoning. The consensus step is what this screen
 * is built around, so the UI leads with the evidence rather than the answer:
 * how many frames agreed, which tokens they disagreed on, and a one-tap
 * correction for each. The diagnosis is below that, because a diagnosis built
 * on a misread token is worse than no diagnosis, and the user is the only one
 * who can see the actual screen.
 */

import { fuseFrames, applyCorrection } from "./consensus.js";
import { api, streamEvents } from "./api.js";
import {
  h, raw, render, $, toast, openSheet, closeSheet, engineTag,
  confidenceTag, escapeHtml, animateCounters,
} from "./ui.js";
import { setRingProgress, haptic, countTo } from "./motion.js";

// Twelve frames over a second and a half. The spread matters more than the
// count: the method depends on the frames differing, and hand tremor is what
// makes them differ. Frames grabbed back to back in 50 ms are near-identical,
// and voting over identical frames tells you nothing one frame would not.
const BURST_FRAMES = 12;
const BURST_SPREAD_MS = 1500;

export class ScreenMode {
  constructor({ camera, ocr, roi, panel, onSaved }) {
    this.camera = camera;
    this.ocr = ocr;
    this.roi = roi;
    this.panel = panel;
    this.onSaved = onSaved;
    this.state = "idle";
    this.consensus = null;
    this.diagnosis = null;
    this.analysis = null;
    this.stats = null;
    this.streamText = "";
    this.abort = null;
  }

  reset() {
    this.abort?.abort();
    this.state = "idle";
    this.consensus = null;
    this.diagnosis = null;
    this.analysis = null;
    this.stats = null;
    this.streamText = "";
    this.render();
  }

  // -- capture ---------------------------------------------------------------

  async scan(shutter) {
    if (this.state !== "idle" && this.state !== "done") return;
    const region = this.roi.get();
    if (!region) {
      toast("Draw a box around the error first");
      return;
    }

    haptic(18);
    this.consensus = null;
    this.diagnosis = null;
    this.streamText = "";
    const ring = shutter?.querySelector("rect");
    shutter?.setAttribute("data-capturing", "true");

    try {
      this.state = "capturing";
      this.render();
      await this.camera.lockForCapture();

      const frames = await this.camera.captureBurst(
        region, BURST_FRAMES, BURST_SPREAD_MS,
        (fraction, count) => {
          setRingProgress(ring, fraction * 0.5);
          this.setProgress(`capturing frame ${count} of ${BURST_FRAMES}`, fraction * 0.5);
        },
      );
      if (!frames.length) throw new Error("no frames captured");

      this.state = "recognising";
      this.render();
      const results = await this.ocr.recognizeBurst(frames, (fraction, count) => {
        setRingProgress(ring, 0.5 + fraction * 0.5);
        this.setProgress(`reading frame ${count} of ${frames.length}`, 0.5 + fraction * 0.5);
      });

      this.consensus = fuseFrames(results);
      haptic([12, 40, 12]);
      if (!this.consensus.text.trim()) {
        this.state = "done";
        this.render();
        toast("No text found — move closer or steady the phone");
        return;
      }

      this.state = "diagnosing";
      this.render();
      await this.diagnose();
    } catch (error) {
      this.state = "done";
      this.render();
      toast(String(error.message || error));
    } finally {
      shutter?.setAttribute("data-capturing", "false");
      setRingProgress(ring, 0);
    }
  }

  /**
   * Ask the server for a diagnosis, showing the rule-engine answer the instant
   * it arrives and replacing it with the model's when that finishes.
   *
   * Time-to-first-token on a 3B model is seconds. Waiting on it with an empty
   * screen would read as a hang, and the rule engine's answer is genuinely
   * useful on its own — so the card is populated immediately and upgraded in
   * place, with the badge saying which engine is currently speaking.
   */
  async diagnose() {
    this.abort?.abort();
    this.abort = new AbortController();
    const payload = {
      text: this.consensus.text,
      consensus: {
        frames_used: this.consensus.framesUsed,
        mean_agreement: this.consensus.meanAgreement,
        uncertain_tokens: this.consensus.uncertainTokens.map((token) => ({
          text: token.text, agreement: token.agreement,
        })),
      },
    };

    try {
      await streamEvents("/api/screen/diagnose", payload, (event) => {
        if (event.event === "rules") {
          this.diagnosis = event.data.result;
          this.analysis = event.data.analysis;
          this.render();
        } else if (event.event === "token") {
          this.streamText += event.data.text;
          this.paintStream();
        } else if (event.event === "result") {
          this.diagnosis = event.data.result;
          this.stats = event.data.stats;
          this.reason = event.data.reason;
          this.state = "done";
          this.streamText = "";
          this.render();
        }
      }, this.abort.signal);
    } catch (error) {
      if (error.name !== "AbortError") toast(`Diagnosis failed: ${error.message}`);
      this.state = "done";
      this.render();
    }
  }

  setProgress(label, fraction) {
    const element = $("#screen-progress");
    if (element) element.textContent = label;
    const bar = $("#screen-progress-bar");
    if (bar) bar.style.transform = `scaleX(${fraction})`;
  }

  paintStream() {
    const element = $("#token-stream");
    if (element) {
      element.textContent = this.streamText.slice(-420);
      element.scrollTop = element.scrollHeight;
    }
  }

  // -- corrections -----------------------------------------------------------

  /** Tap a flagged token to see what each frame read and pick the right one. */
  openCorrection(index) {
    const token = this.consensus.tokens[index];
    if (!token) return;
    const options = Object.entries(token.votes || {}).sort((a, b) => b[1] - a[1]);
    const total = options.reduce((sum, [, count]) => sum + count, 0) || 1;

    openSheet(h`
      <div class="card__label">Frames disagreed here</div>
      <h2 class="card__title" style="margin-bottom:4px">${token.text}</h2>
      <p class="tiny muted" style="margin:0 0 14px">
        ${Math.round(token.agreement * 100)}% agreement across ${token.frames} frames.
        ${token.method === "reconstructed"
          ? "This reading was assembled character by character — no single frame produced it."
          : "Pick what the screen actually says, or type it."}
      </p>
      <div class="rows">
        ${raw(options.map(([text, count]) => h`
          <button class="row" data-correct="${text}">
            <div class="row__body">
              <div class="row__title mono">${text}</div>
              <div class="row__sub">${count} of ${token.frames} frames</div>
            </div>
            <div class="row__score">${Math.round((count / total) * 100)}%</div>
          </button>`).join(""))}
      </div>
      <div class="divider"></div>
      <input id="manual-fix" class="trace" style="width:100%;padding:12px"
             value="${token.text}" autocomplete="off" spellcheck="false" />
      <div class="btn--row" style="margin-top:10px">
        <button class="btn btn--ghost" data-close>Cancel</button>
        <button class="btn" data-manual>Use this</button>
      </div>
    `);

    const panel = $("#sheet-panel");
    panel.querySelectorAll("[data-correct]").forEach((button) => {
      button.addEventListener("click", () => this.applyFix(index, button.dataset.correct));
    });
    panel.querySelector("[data-manual]").addEventListener("click", () => {
      this.applyFix(index, panel.querySelector("#manual-fix").value);
    });
    panel.querySelector("[data-close]").addEventListener("click", closeSheet);
  }

  applyFix(index, replacement) {
    this.consensus = applyCorrection(this.consensus, index, replacement);
    closeSheet();
    haptic(10);
    this.render();
    toast("Corrected — re-running the diagnosis");
    this.state = "diagnosing";
    this.diagnose();
  }

  // -- handoff ---------------------------------------------------------------

  async handoff() {
    if (!this.diagnosis) return;
    const title = this.diagnosis.summary || this.diagnosis.error_class || "NETRA scan";
    try {
      const result = await api.handoff({
        mode: "screen",
        title,
        result: this.diagnosis,
        source_text: this.consensus?.text || "",
      });
      showHandoffSheet(result);
    } catch (error) {
      toast(`Handoff failed: ${error.message}`);
    }
  }

  async save() {
    if (!this.diagnosis) return;
    try {
      await api.saveScan({
        mode: "screen",
        title: this.diagnosis.summary || this.diagnosis.error_class || "Screen scan",
        subtitle: this.diagnosis.location || this.diagnosis.language || "",
        engine: this.diagnosis.engine || "",
        confidence: this.diagnosis.confidence || "",
        payload: { diagnosis: this.diagnosis, consensus: summariseConsensus(this.consensus) },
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

    this.panel.querySelectorAll("[data-token]").forEach((element) => {
      element.addEventListener("click", () => this.openCorrection(Number(element.dataset.token)));
    });
    this.panel.querySelector("[data-action='handoff']")?.addEventListener("click", () => this.handoff());
    this.panel.querySelector("[data-action='save']")?.addEventListener("click", () => this.save());
    this.panel.querySelector("[data-action='again']")?.addEventListener("click", () => this.reset());
    if (this.streamText) this.paintStream();
  }

  markup() {
    if (this.state === "idle" && !this.consensus) {
      return h`
        <div class="card card--sky card--tab">
          <div class="card__label">Screen mode</div>
          <h2 class="card__title">Point at an error. Hold still for a second and a half.</h2>
          <p class="card__sub">
            NETRA takes ${BURST_FRAMES} frames, reads each one, and votes character by character.
            Your hand moving is what makes that work — glare and moiré land differently in every
            frame, so the errors do not agree with each other and the truth does.
          </p>
        </div>
        <div class="card card--bite">
          <div class="card__label">How to hold it</div>
          <ul class="steps">
            <li>Drag a box around just the error text — a tight crop reads far better than a whole screen.</li>
            <li>Get close enough that the text fills the box. Distance costs more accuracy than angle does.</li>
            <li>Tilt slightly off-perpendicular to throw the reflection off to one side.</li>
          </ul>
        </div>`;
    }

    return [
      this.progressCard(),
      this.consensusCard(),
      this.diagnosisCard(),
      this.actionsCard(),
    ].filter(Boolean).join("");
  }

  progressCard() {
    if (this.state === "idle" || this.state === "done") return "";
    const labels = {
      capturing: "Capturing burst",
      recognising: "Reading each frame",
      diagnosing: "Reasoning locally",
    };
    return h`
      <div class="card card--lime working">
        <div class="card__label">${labels[this.state] || "Working"}</div>
        <h2 class="display display--sm" id="screen-progress">starting…</h2>
        <div style="height:5px;border-radius:99px;background:rgba(11,17,26,.15);overflow:hidden;margin-top:12px">
          <div id="screen-progress-bar" style="height:100%;background:var(--on-accent);
               transform:scaleX(0);transform-origin:left;transition:transform 140ms linear"></div>
        </div>
        ${this.state === "diagnosing"
          ? raw(h`<pre class="tokenstream thinking" id="token-stream"></pre>`)
          : ""}
      </div>`;
    }

  consensusCard() {
    if (!this.consensus) return "";
    const percent = Math.round(this.consensus.meanAgreement * 100);
    const flagged = this.consensus.uncertainTokens.length;
    return h`
      <div class="card card--mint card--tab">
        <div class="card__head">
          <div>
            <div class="card__label">Cross-frame consensus</div>
            <div class="metric">
              <span class="display display--sm counter" data-count="${percent}"
                    data-suffix="%">0%</span>
            </div>
            <p class="card__sub" style="margin-top:2px">
              agreement across ${this.consensus.framesUsed} frames
            </p>
          </div>
          <div style="text-align:right">
            ${raw(flagged
              ? h`<span class="tag tag--warning">${flagged} flagged</span>`
              : h`<span class="tag tag--ok">all agree</span>`)}
          </div>
        </div>

        <div class="trace">${raw(this.traceHtml())}</div>

        <p class="tiny" style="margin:10px 0 0;opacity:.72">
          ${raw(flagged
            ? h`Highlighted characters are where the frames did not agree. Tap one to see what each
                frame read and correct it — the diagnosis re-runs on the corrected text.`
            : h`Every frame produced the same reading. Nothing needed a guess.`)}
        </p>
        ${raw(this.consensus.recoveredTokens?.length
          ? h`<p class="tiny" style="margin:8px 0 0;opacity:.62">
                ${this.consensus.recoveredTokens.length} token(s) were missing from the clearest frame
                and recovered by majority vote from the others.</p>`
          : "")}
        ${raw(this.voteBars())}
      </div>`;
  }

  traceHtml() {
    return this.consensus.tokens.map((token, index) => {
      if (token.text === "\n") return "\n";
      const classes = token.corrected ? "tok tok--fixed" : token.uncertain ? "tok tok--flag" : "tok";
      const attributes = token.uncertain && !token.corrected ? ` data-token="${index}"` : "";
      const prefix = index > 0 && this.consensus.tokens[index - 1].text !== "\n" ? " " : "";
      return `${prefix}<span class="${classes}"${attributes}>${escapeHtml(token.text)}</span>`;
    }).join("");
  }

  /** The three least-agreed tokens, with their competing readings. */
  voteBars() {
    const worst = [...this.consensus.uncertainTokens]
      .sort((a, b) => a.agreement - b.agreement)
      .slice(0, 3);
    if (!worst.length) return "";
    return h`
      <div class="divider" style="background:rgba(11,17,26,.12)"></div>
      <div class="card__label">Where the frames disagreed</div>
      <div class="votes">
        ${raw(worst.map((token) => {
          const options = Object.entries(token.votes || {}).sort((a, b) => b[1] - a[1]).slice(0, 3);
          const total = Object.values(token.votes || {}).reduce((a, b) => a + b, 0) || 1;
          return options.map(([text, count]) => h`
            <div class="vote">
              <div class="vote__bar">
                <div class="vote__fill" style="width:${Math.round((count / total) * 100)}%"></div>
                <div class="vote__text">${text}</div>
              </div>
              <div class="vote__count">${count}/${total}</div>
            </div>`).join("");
        }).join(""))}
      </div>`;
  }

  diagnosisCard() {
    if (!this.diagnosis) return "";
    const diagnosis = this.diagnosis;
    const steps = diagnosis.checks || diagnosis.next_actions || [];
    return h`
      <div class="card card--bite">
        <div class="card__head">
          <div>
            <div class="card__label">Diagnosis</div>
            <h2 class="card__title">${diagnosis.summary || diagnosis.error_class || "Result"}</h2>
          </div>
        </div>
        <div class="wrap" style="margin-bottom:12px">
          ${raw(engineTag(diagnosis.engine, this.stats))}
          ${raw(confidenceTag(diagnosis.confidence))}
          ${raw(diagnosis.language ? h`<span class="tag">${diagnosis.language}</span>` : "")}
          ${raw(diagnosis.framework ? h`<span class="tag">${diagnosis.framework}</span>` : "")}
          ${raw(diagnosis.location ? h`<span class="tag">${diagnosis.location}</span>` : "")}
        </div>
        ${raw(diagnosis.cause ? h`<p style="margin:0 0 4px">${diagnosis.cause}</p>` : "")}
        ${raw(steps.length ? h`<ol class="steps">${raw(steps.map((step) => h`<li>${step}</li>`).join(""))}</ol>` : "")}
        ${raw(diagnosis.patch ? h`<pre class="patch">${diagnosis.patch}</pre>` : "")}
        ${raw(this.reason ? h`<p class="tiny muted" style="margin:12px 0 0">${this.reason}</p>` : "")}
        ${raw(this.consensus?.uncertainTokens.length
          ? h`<p class="tiny muted" style="margin:10px 0 0">
                ${this.consensus.uncertainTokens.length} token(s) in the source were uncertain.
                If this diagnosis looks wrong, correct them above and it will re-run.</p>`
          : "")}
      </div>`;
  }

  actionsCard() {
    if (this.state !== "done" || !this.diagnosis) return "";
    return h`
      <div class="card card--outline">
        <div class="btn--row">
          <button class="btn" data-action="handoff">Send to laptop</button>
          <button class="btn btn--ghost" data-action="save">Save</button>
        </div>
        <button class="btn btn--ghost" style="margin-top:9px" data-action="again">Scan another</button>
      </div>`;
  }
}

/** Shared by both modes: the written files and the QR fallback. */
export function showHandoffSheet(result) {
  const files = result.office_kit || {};
  const qr = result.qr || {};
  openSheet(h`
    <div class="card__label">Export</div>
    <h2 class="card__title" style="margin-bottom:12px">Get it onto the machine with the code</h2>

    <div class="card card--mint" style="margin-bottom:9px">
      <div class="card__label">Written to disk</div>
      ${raw(files.error
        ? h`<p class="card__sub">Could not write the bundle: ${files.error}</p>`
        : h`<p class="card__sub" style="margin-bottom:8px">
              Written to <span class="mono">${files.directory || ""}</span>
            </p>
            <div class="rows">
              ${raw((files.files || []).map((file) => h`
                <div class="row" style="background:rgba(11,17,26,.08)">
                  <div class="row__body"><div class="row__sub mono">${file}</div></div>
                </div>`).join(""))}
            </div>
            <p class="tiny" style="margin:10px 0 0;opacity:.7">
              An ordinary directory. Whatever already syncs it — Syncthing, a mounted share,
              <span class="mono">adb pull</span> — moves the file. Nothing here uses the network.
            </p>`)}
    </div>

    <div class="card card--outline">
      <div class="card__label">QR fallback</div>
      ${raw(qr.error
        ? h`<p class="card__sub">${qr.error}</p>`
        : h`<div style="background:#fff;padding:12px;border-radius:var(--r-md);margin:8px 0">
              ${raw(qr.svg || "")}
            </div>
            <p class="tiny muted" style="margin:0">
              Version ${qr.version} · ${qr.bytes} bytes · error correction ${qr.ec_level}.
              Point another device's camera at it when there is no shared folder.
              ${raw(qr.dropped?.length
                ? h`Trimmed to fit: ${qr.dropped.join(", ")}.`
                : "")}
            </p>`)}
    </div>
    <button class="btn btn--ghost" style="margin-top:12px" data-close>Close</button>
  `);
  $("#sheet-panel").querySelector("[data-close]").addEventListener("click", closeSheet);
}

function summariseConsensus(consensus) {
  if (!consensus) return null;
  return {
    text: consensus.text,
    framesUsed: consensus.framesUsed,
    meanAgreement: consensus.meanAgreement,
    flagged: consensus.uncertainTokens.length,
  };
}
