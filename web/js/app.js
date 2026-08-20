/**
 * Application shell: navigation, camera lifecycle, and wiring the modes.
 *
 * The egress monitor is installed on the very first line of execution, before
 * anything else can make a request. If it were installed later, the counter on
 * the proof panel would be missing whatever happened before it — and a proof
 * with a gap in it is not a proof.
 */

import { installEgressMonitor, api } from "./api.js";
import { Camera, CameraError } from "./camera.js";
import { OcrEngine } from "./ocr.js";
import { RoiPicker } from "./roi.js";
import { ScreenMode } from "./screen-mode.js";
import { SignalMode } from "./signal-mode.js";
import { HistoryPanel } from "./history.js";
import { ProofPanel } from "./proof.js";
import { $, $$, toast, closeSheet } from "./ui.js";
import { moveIndicator, haptic } from "./motion.js";

installEgressMonitor();

const CAPTURE_MODES = new Set(["screen", "signal"]);

class App {
  constructor() {
    this.mode = "screen";
    this.camera = new Camera($("#video"));
    this.ocr = new OcrEngine();
    this.roi = new RoiPicker($("#stage"), $("#overlay"));
    this.panels = {
      screen: $("#panel-screen"),
      signal: $("#panel-signal"),
      history: $("#panel-history"),
      proof: $("#panel-proof"),
    };
    this.screen = new ScreenMode({
      camera: this.camera, ocr: this.ocr, roi: this.roi,
      panel: this.panels.screen, onSaved: () => this.history.refresh(),
    });
    this.signal = new SignalMode({
      camera: this.camera, roi: this.roi,
      panel: this.panels.signal, onSaved: () => this.history.refresh(),
    });
    this.history = new HistoryPanel(this.panels.history);
    this.proof = new ProofPanel(this.panels.proof);
  }

  async boot() {
    this.#bindNavigation();
    this.#bindControls();
    this.roi.paint();
    this.screen.render();
    this.signal.render();
    this.setMode("screen", { animate: false });
    await this.#checkHealth();
    this.#registerServiceWorker();
  }

  // -- navigation ------------------------------------------------------------

  #bindNavigation() {
    $$(".nav__item").forEach((button) => {
      button.addEventListener("click", () => this.setMode(button.dataset.mode));
    });
    window.addEventListener("resize", () => this.#positionIndicator());
    $("#sheet").addEventListener("click", (event) => {
      if (event.target.id === "sheet") closeSheet();
    });
  }

  setMode(mode, { animate = true } = {}) {
    this.mode = mode;
    haptic(8);

    Object.entries(this.panels).forEach(([name, panel]) => {
      panel.hidden = name !== mode;
    });
    $("#stage-host").hidden = !CAPTURE_MODES.has(mode);
    $$(".nav__item").forEach((button) => {
      button.setAttribute("aria-selected", String(button.dataset.mode === mode));
    });
    this.#positionIndicator();

    if (CAPTURE_MODES.has(mode)) {
      this.roi.setMode(mode);
      $("#badge-mode").textContent = mode;
      $("#shutter-title").textContent =
        mode === "screen" ? "Scan an error" : "Read a status light";
      $("#capture").textContent = this.camera.running
        ? (mode === "screen" ? "Scan" : "Record 4s")
        : "Start camera";
      $("#stage-hint").textContent = mode === "screen"
        ? "Drag a box around the error text. Tight crops read best."
        : "Drag a small box over the LED. Watch the live trace below.";
    }

    // The live preview costs a frame callback and a canvas read per frame.
    // It runs only while signal mode is actually on screen.
    if (mode === "signal" && this.camera.running) this.signal.startLivePreview();
    else this.signal.stopLivePreview();

    if (mode === "proof") this.proof.activate();
    else this.proof.deactivate();
    if (mode === "history") this.history.activate();

    const scroll = $("#scroll");
    if (animate) {
      scroll.dataset.active = "false";
      void scroll.offsetWidth;
      scroll.dataset.active = "true";
    }
    scroll.scrollTop = 0;
  }

  #positionIndicator() {
    const active = $$(".nav__item").find(
      (button) => button.getAttribute("aria-selected") === "true",
    );
    moveIndicator($("#nav-indicator"), active);
  }

  // -- controls --------------------------------------------------------------

  #bindControls() {
    $("#capture").addEventListener("click", () => this.#onCapture());
    $("#roi-reset").addEventListener("click", () => {
      this.roi.reset();
      toast("Box reset");
    });
    $("#theme-toggle").addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      localStorage.setItem("netra-theme", next);
    });
    const saved = localStorage.getItem("netra-theme");
    if (saved) document.documentElement.dataset.theme = saved;

    this.roi.onChange = () => {
      if (this.mode === "signal" && this.camera.running) this.signal.startLivePreview();
    };

    // Stop the camera while backgrounded. Android will suspend the stream
    // anyway, and holding it keeps the sensor warm — which matters when the
    // thermal budget is the difference between 12 and 6 tokens per second.
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.signal.stopLivePreview();
      else if (this.mode === "signal" && this.camera.running) this.signal.startLivePreview();
    });
  }

  async #onCapture() {
    if (!this.camera.running) {
      await this.#startCamera();
      return;
    }
    const shutter = $("#shutter");
    if (this.mode === "screen") await this.screen.scan(shutter);
    else await this.signal.capture(shutter);
  }

  async #startCamera() {
    const button = $("#capture");
    button.disabled = true;
    button.textContent = "Starting…";
    try {
      const settings = await this.camera.start();
      $("#badge-live").textContent = `live · ${settings.width}×${settings.height}`;
      $("#badge-live").classList.add("breathing");
      button.textContent = this.mode === "screen" ? "Scan" : "Record 4s";
      if (this.mode === "signal") this.signal.startLivePreview();

      // Warm the OCR engine now rather than at the first scan. Loading four
      // megabytes of WASM and language data takes a couple of seconds, and
      // spending them here is invisible while spending them mid-scan is not.
      this.ocr.init().then(
        (workers) => console.info(`[netra] OCR ready: ${workers} worker(s) in ${this.ocr.loadMs | 0}ms`),
        (error) => toast(`OCR engine failed to load: ${error.message}`),
      );
    } catch (error) {
      button.textContent = "Start camera";
      const message = error instanceof CameraError ? error.message : String(error);
      toast(message, 6000);
      $("#stage-hint").textContent = message;
    } finally {
      button.disabled = false;
    }
  }

  // -- startup checks --------------------------------------------------------

  async #checkHealth() {
    const chip = $("#status-chip");
    try {
      const health = await api.health();
      const model = health.model || {};
      chip.textContent = model.available
        ? `${model.parameters || "model"} ${model.quantisation || ""}`.trim()
        : "rule engine";
      chip.classList.add(model.available ? "tag--ok" : "tag--info");
      console.info("[netra] health", health);
    } catch (error) {
      chip.textContent = "server unreachable";
      chip.classList.add("tag--critical");
    }
  }

  #registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* the app works without it; the worker only makes reloads instant */
    });
  }
}

const app = new App();
app.boot();
window.netra = app; // a handle for poking at state from the Chrome console
