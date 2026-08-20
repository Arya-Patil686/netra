/**
 * Region-of-interest selection over the camera preview.
 *
 * Both modes need a bounded region and they need very different ones: screen
 * mode wants a wide crop around a block of text, signal mode wants a small box
 * over a single LED. So each mode keeps its own region, and switching modes
 * restores the one that belongs to it rather than making the user redraw.
 *
 * Coordinates are normalised 0..1 against the video frame, never pixels — the
 * preview element and the sensor are different sizes, and the crop happens
 * against the sensor.
 */

const DEFAULTS = {
  screen: { x: 0.08, y: 0.30, width: 0.84, height: 0.34 },
  signal: { x: 0.40, y: 0.42, width: 0.20, height: 0.16 },
};

const MIN_SIZE = 0.03;

export class RoiPicker {
  constructor(stage, overlay) {
    this.stage = stage;
    this.overlay = overlay;
    this.regions = { ...DEFAULTS };
    this.mode = "screen";
    this.dragging = null;
    this.element = null;
    this.onChange = null;
    this.#bind();
  }

  setMode(mode) {
    this.mode = mode;
    this.paint();
  }

  get() {
    return this.regions[this.mode];
  }

  reset() {
    this.regions[this.mode] = { ...DEFAULTS[this.mode] };
    this.paint();
  }

  #bind() {
    const start = (event) => {
      const point = this.#point(event);
      if (!point) return;
      this.dragging = { x0: point.x, y0: point.y, x1: point.x, y1: point.y };
      this.stage.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    };
    const move = (event) => {
      if (!this.dragging) return;
      const point = this.#point(event);
      if (!point) return;
      this.dragging.x1 = point.x;
      this.dragging.y1 = point.y;
      this.paint(this.#fromDrag());
      event.preventDefault();
    };
    const end = () => {
      if (!this.dragging) return;
      const region = this.#fromDrag();
      this.dragging = null;
      // A tap rather than a drag: treat it as "centre the current box here"
      // instead of collapsing the region to nothing.
      if (region.width < MIN_SIZE || region.height < MIN_SIZE) {
        this.paint();
        return;
      }
      this.regions[this.mode] = region;
      this.paint();
      this.onChange?.(region);
    };

    this.stage.addEventListener("pointerdown", start);
    this.stage.addEventListener("pointermove", move);
    this.stage.addEventListener("pointerup", end);
    this.stage.addEventListener("pointercancel", end);
  }

  #point(event) {
    const box = this.stage.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    return {
      x: clamp01((event.clientX - box.left) / box.width),
      y: clamp01((event.clientY - box.top) / box.height),
    };
  }

  #fromDrag() {
    const { x0, y0, x1, y1 } = this.dragging;
    return {
      x: Math.min(x0, x1),
      y: Math.min(y0, y1),
      width: Math.abs(x1 - x0),
      height: Math.abs(y1 - y0),
    };
  }

  paint(region = this.get()) {
    if (!this.element) {
      this.element = document.createElement("div");
      this.element.className = "roi";
      this.overlay.appendChild(this.element);
    }
    this.element.style.left = `${region.x * 100}%`;
    this.element.style.top = `${region.y * 100}%`;
    this.element.style.width = `${region.width * 100}%`;
    this.element.style.height = `${region.height * 100}%`;
  }
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}
