/**
 * Camera access and frame extraction.
 *
 * This module is why NETRA is a page served from 127.0.0.1 rather than a
 * Termux script. `getUserMedia` needs a secure context, and Chrome counts
 * http://localhost as one — so a local HTTP server buys a full real-time
 * camera stream with no Android development at all. Termux's own camera
 * access is one-shot still capture through a companion app; burst capture and
 * blink decoding both need a stream, and it cannot provide one.
 *
 * Frame timing comes from `requestVideoFrameCallback` where the browser has
 * it. That matters more than it looks: it reports the presentation time of
 * each actual camera frame, so the DSP measures the sensor's real sample rate
 * instead of the compositor's paint rate, and never samples the same frame
 * twice at 60 Hz. Everything downstream — frequency, duty cycle, the Nyquist
 * check — inherits its accuracy from here.
 */

export class Camera {
  constructor(videoElement) {
    this.video = videoElement;
    this.stream = null;
    this.track = null;
    this.canvas = document.createElement("canvas");
    this.context = this.canvas.getContext("2d", { willReadFrequently: true });
    this.usingFrameCallback = false;
  }

  get running() {
    return Boolean(this.stream);
  }

  async start({ facingMode = "environment", width = 1280, height = 960 } = {}) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new CameraError(
        "This browser exposes no camera API. Open the page over http://127.0.0.1 in Chrome — " +
          "a file:// page or a non-loopback host will not qualify as a secure context.",
        "unsupported",
      );
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: width },
          height: { ideal: height },
          frameRate: { ideal: 30, max: 60 },
        },
        audio: false,
      });
    } catch (error) {
      throw new CameraError(describeCameraError(error), error.name);
    }
    this.track = this.stream.getVideoTracks()[0];
    this.video.srcObject = this.stream;
    this.video.setAttribute("playsinline", "");
    this.video.muted = true;
    await this.video.play();
    await waitForDimensions(this.video);
    this.usingFrameCallback = typeof this.video.requestVideoFrameCallback === "function";
    return this.settings();
  }

  stop() {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.track = null;
    this.video.srcObject = null;
  }

  settings() {
    const settings = this.track?.getSettings?.() || {};
    return {
      width: settings.width || this.video.videoWidth,
      height: settings.height || this.video.videoHeight,
      frameRate: settings.frameRate || null,
      facingMode: settings.facingMode || "",
      deviceLabel: this.track?.label || "",
      frameCallback: this.usingFrameCallback,
    };
  }

  capabilities() {
    return this.track?.getCapabilities?.() || {};
  }

  /** The torch is the difference between reading a trace and reading glare. */
  async setTorch(on) {
    if (!("torch" in this.capabilities())) return false;
    try {
      await this.track.applyConstraints({ advanced: [{ torch: Boolean(on) }] });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Lock exposure and focus for the duration of a capture.
   *
   * Auto-exposure is actively hostile to both modes. In signal mode it chases
   * the LED, compressing the very contrast the decode depends on; in screen
   * mode a mid-burst refocus makes half the frames unusable. Locking is
   * best-effort — most Android cameras expose only some of these.
   */
  async lockForCapture() {
    const capabilities = this.capabilities();
    const advanced = [];
    if (capabilities.exposureMode?.includes("manual")) advanced.push({ exposureMode: "manual" });
    else if (capabilities.exposureMode?.includes("continuous")) advanced.push({ exposureMode: "continuous" });
    if (capabilities.focusMode?.includes("manual")) advanced.push({ focusMode: "manual" });
    if (capabilities.whiteBalanceMode?.includes("manual")) advanced.push({ whiteBalanceMode: "manual" });
    if (!advanced.length) return false;
    try {
      await this.track.applyConstraints({ advanced });
      return true;
    } catch {
      return false;
    }
  }

  /** Copy the current video frame into the working canvas at `scale`. */
  grab(scale = 1) {
    const width = Math.round(this.video.videoWidth * scale);
    const height = Math.round(this.video.videoHeight * scale);
    if (!width || !height) return null;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.context.drawImage(this.video, 0, 0, width, height);
    return this.canvas;
  }

  /**
   * Crop a normalised region (0..1) into a new canvas, upscaled and contrast
   * stretched for the recogniser.
   *
   * Tesseract wants tall, high-contrast glyphs. A trace photographed from a
   * metre away lands at maybe 12 pixels of cap height, which it reads badly;
   * upscaling before recognition is worth several points of accuracy and costs
   * a few milliseconds.
   */
  cropForOcr(roi, targetHeight = 640, maxPixels = 1.2e6) {
    const source = this.grab(1);
    if (!source) return null;
    const sx = Math.max(0, Math.round(roi.x * source.width));
    const sy = Math.max(0, Math.round(roi.y * source.height));
    const sw = Math.min(source.width - sx, Math.round(roi.width * source.width));
    const sh = Math.min(source.height - sy, Math.round(roi.height * source.height));
    if (sw < 8 || sh < 8) return null;

    // Upscaling buys accuracy on small glyphs and costs recognition time
    // quadratically. Tesseract wants roughly 30-40 px of cap height and gains
    // nothing above that, so the crop is scaled toward a useful height and then
    // capped by total area — otherwise a wide ROI on a whole screen produces a
    // multi-megapixel image and a burst that takes half a minute.
    let scale = Math.min(3.5, Math.max(1, targetHeight / sh));
    if (sw * sh * scale * scale > maxPixels) {
      scale = Math.sqrt(maxPixels / (sw * sh));
    }
    const out = document.createElement("canvas");
    out.width = Math.max(8, Math.round(sw * scale));
    out.height = Math.max(8, Math.round(sh * scale));
    const context = out.getContext("2d", { willReadFrequently: true });
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(source, sx, sy, sw, sh, 0, 0, out.width, out.height);
    stretchContrast(context, out.width, out.height);
    return out;
  }

  /** Mean colour of a normalised ROI in the current frame. */
  sampleRegion(roi) {
    const source = this.grab(0.4);
    if (!source) return null;
    const sx = Math.max(0, Math.floor(roi.x * source.width));
    const sy = Math.max(0, Math.floor(roi.y * source.height));
    const sw = Math.max(1, Math.min(source.width - sx, Math.floor(roi.width * source.width)));
    const sh = Math.max(1, Math.min(source.height - sy, Math.floor(roi.height * source.height)));
    const { data } = this.context.getImageData(sx, sy, sw, sh);
    let r = 0;
    let g = 0;
    let b = 0;
    let peak = 0;
    const pixels = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      peak = Math.max(peak, data[i], data[i + 1], data[i + 2]);
    }
    return { r: r / pixels, g: g / pixels, b: b / pixels, peak };
  }

  /**
   * Run `onFrame` once per real camera frame until `stop()` is called.
   * Returns a handle with `stop()`.
   */
  eachFrame(onFrame) {
    let active = true;
    if (this.usingFrameCallback) {
      const step = (now, metadata) => {
        if (!active) return;
        onFrame(metadata.mediaTime * 1000 || now, metadata);
        this.video.requestVideoFrameCallback(step);
      };
      this.video.requestVideoFrameCallback(step);
    } else {
      const step = (now) => {
        if (!active) return;
        onFrame(now, null);
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }
    return { stop() { active = false; } };
  }

  /**
   * Collect ROI colour samples for `durationMs` — signal mode's capture.
   * One sample per camera frame, timestamped by the frame itself.
   */
  recordRegion(roi, durationMs, onProgress) {
    return new Promise((resolve) => {
      const samples = [];
      const started = performance.now();
      const handle = this.eachFrame((frameTime) => {
        const colour = this.sampleRegion(roi);
        if (colour) samples.push({ t: frameTime, ...colour });
        const elapsed = performance.now() - started;
        onProgress?.(Math.min(1, elapsed / durationMs), samples.length);
        if (elapsed >= durationMs) {
          handle.stop();
          resolve(samples);
        }
      });
    });
  }

  /**
   * Capture a burst of `count` ROI crops — screen mode's capture.
   *
   * Spread across roughly 1.5 seconds rather than taken as fast as possible.
   * The whole method depends on the frames being *different*: hand tremor is
   * what moves the glare and shifts the moiré between them. Frames grabbed
   * back to back in 50 ms are near-identical, and voting over identical
   * frames tells you nothing you did not already know from one.
   */
  async captureBurst(roi, count = 16, spreadMs = 1500, onProgress) {
    const frames = [];
    const interval = spreadMs / count;
    for (let i = 0; i < count; i += 1) {
      const frame = this.cropForOcr(roi);
      if (frame) frames.push(frame);
      onProgress?.((i + 1) / count, frames.length);
      if (i < count - 1) await sleep(interval);
    }
    return frames;
  }
}

export class CameraError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = "CameraError";
    this.kind = kind;
  }
}

/**
 * Linear contrast stretch on the luminance channel, ignoring the tails.
 *
 * A photographed screen is low contrast and off-grey — backlight plus room
 * light plus whatever the auto-exposure decided. Mapping the 2nd..98th
 * percentile onto full range fixes that without the halo artefacts adaptive
 * thresholding leaves around glyph edges, which Tesseract reads as punctuation.
 */
function stretchContrast(context, width, height) {
  const image = context.getImageData(0, 0, width, height);
  const { data } = image;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) {
    const luma = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    histogram[luma] += 1;
  }
  const total = data.length / 4;
  const lowCut = total * 0.02;
  const highCut = total * 0.98;
  let cumulative = 0;
  let low = 0;
  let high = 255;
  for (let i = 0; i < 256; i += 1) {
    cumulative += histogram[i];
    if (cumulative >= lowCut) { low = i; break; }
  }
  cumulative = 0;
  for (let i = 0; i < 256; i += 1) {
    cumulative += histogram[i];
    if (cumulative >= highCut) { high = i; break; }
  }
  if (high - low < 24) return; // already flat; stretching would amplify noise

  const scale = 255 / (high - low);
  const lookup = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) {
    lookup[i] = Math.max(0, Math.min(255, Math.round((i - low) * scale)));
  }
  for (let i = 0; i < data.length; i += 4) {
    const luma = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    const value = lookup[luma];
    data[i] = value;
    data[i + 1] = value;
    data[i + 2] = value;
  }
  context.putImageData(image, 0, 0);
}

function describeCameraError(error) {
  switch (error.name) {
    case "NotAllowedError":
      return "Camera permission was refused. Grant it in Chrome's site settings for 127.0.0.1, then reload.";
    case "NotFoundError":
      return "No camera was found on this device.";
    case "NotReadableError":
      return "The camera is held by another app. Close it and try again.";
    case "OverconstrainedError":
      return "No camera matches the requested resolution. Try the front camera.";
    case "SecurityError":
      return "This page is not a secure context. Serve it from http://127.0.0.1, not a LAN address.";
    default:
      return `Camera failed to start: ${error.message || error.name}`;
  }
}

function waitForDimensions(video) {
  if (video.videoWidth) return Promise.resolve();
  return new Promise((resolve) => {
    video.addEventListener("loadedmetadata", resolve, { once: true });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
