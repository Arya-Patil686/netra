/**
 * OCR: Tesseract compiled to WebAssembly, served from this device.
 *
 * Everything is vendored under /vendor — the engine, the SIMD core, and the
 * English model. No CDN, no `langPath` pointing at the internet. If any of it
 * were fetched remotely, the tool would stop working the moment you turned the
 * radios off — and the guarantee it makes about not touching the network would
 * be false.
 *
 * A burst is 12–20 frames and each recognition is tens of milliseconds, so the
 * work is spread across a small pool of workers. The pool is sized off
 * `hardwareConcurrency` but capped: the phone is also decoding 30 fps of video
 * and running a language model, and saturating the big cores makes the preview
 * stutter, which is what the room notices.
 */

// Absolute, not root-relative. Tesseract spawns its worker from a blob URL and
// calls importScripts(workerPath) inside it; a "/vendor/..." path resolved
// against a blob: base is not a valid URL, and the worker dies on creation
// with a SyntaxError that names the path but not the reason.
const VENDOR = new URL("/vendor", location.origin).href;

export class OcrEngine {
  constructor({ workers } = {}) {
    this.poolSize = workers || Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 1));
    this.workers = [];
    this.ready = null;
    this.loadMs = 0;
  }

  /** Load the engine. Idempotent — repeated calls await the same load. */
  init(onProgress) {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const started = performance.now();
      if (!window.Tesseract) {
        await loadScript(`${VENDOR}/tesseract/tesseract.min.js`);
      }
      const created = [];
      for (let i = 0; i < this.poolSize; i += 1) {
        created.push(this.#createWorker(i === 0 ? onProgress : undefined));
      }
      this.workers = await Promise.all(created);
      this.loadMs = performance.now() - started;
      return this.workers.length;
    })();
    return this.ready;
  }

  async #createWorker(onProgress) {
    const worker = await window.Tesseract.createWorker("eng", 1, {
      workerPath: `${VENDOR}/tesseract/worker.min.js`,
      corePath: `${VENDOR}/tesseract-core`,
      langPath: `${VENDOR}/tessdata`,
      gzip: true,
      cacheMethod: "none",
      logger: onProgress ? (message) => onProgress(message) : undefined,
    });
    await worker.setParameters({
      // Uniform block: the ROI is a cropped rectangle of text, not a page with
      // columns, and layout analysis on a crop invents structure that is not
      // there and drops lines it decides are noise.
      tessedit_pageseg_mode: "6",
      preserve_interword_spaces: "1",
    });
    return worker;
  }

  get workerCount() {
    return this.workers.length;
  }

  /**
   * Recognise every frame in a burst, in parallel across the pool.
   * Returns one `{ words }` per frame, in capture order, for the consensus
   * stage to fuse.
   */
  async recognizeBurst(frames, onProgress) {
    await this.init();
    const results = new Array(frames.length);
    let completed = 0;
    let next = 0;

    const runWorker = async (worker) => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= frames.length) return;
        try {
          results[index] = await this.#recognizeOne(worker, frames[index]);
        } catch (error) {
          results[index] = { words: [], error: String(error) };
        }
        completed += 1;
        onProgress?.(completed / frames.length, completed);
      }
    };

    await Promise.all(this.workers.map(runWorker));
    return results;
  }

  async #recognizeOne(worker, canvas) {
    const { data } = await worker.recognize(canvas, {}, { blocks: true, text: true });
    return { words: extractWords(data), rawText: data.text || "", confidence: data.confidence };
  }

  async terminate() {
    await Promise.all(this.workers.map((worker) => worker.terminate()));
    this.workers = [];
    this.ready = null;
  }
}

/**
 * Flatten Tesseract's block/paragraph/line/word tree into a flat token list
 * with explicit "\n" tokens at line ends.
 *
 * The line breaks are load-bearing. Consensus alignment treats them as tokens
 * that never match anything else, which stops a word on line 4 from being
 * aligned against a similar word on line 5 when a frame drops a line.
 */
export function extractWords(data) {
  const words = [];
  const lines = collectLines(data);
  for (const line of lines) {
    for (const word of line.words || []) {
      const text = (word.text || "").trim();
      if (!text) continue;
      words.push({
        text,
        confidence: typeof word.confidence === "number" ? word.confidence : 90,
        bbox: word.bbox,
      });
    }
    words.push({ text: "\n", confidence: 99 });
  }
  if (!words.length && data.text) {
    // Some builds return only flat text when block output is unavailable.
    for (const line of data.text.split("\n")) {
      for (const token of line.split(/\s+/).filter(Boolean)) {
        words.push({ text: token, confidence: data.confidence ?? 80 });
      }
      words.push({ text: "\n", confidence: 99 });
    }
  }
  while (words.length && words[words.length - 1].text === "\n") words.pop();
  return words;
}

function collectLines(data) {
  if (Array.isArray(data.lines) && data.lines.length) return data.lines;
  const lines = [];
  for (const block of data.blocks || []) {
    for (const paragraph of block.paragraphs || []) {
      for (const line of paragraph.lines || []) lines.push(line);
    }
  }
  return lines;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`could not load ${src}`));
    document.head.appendChild(script);
  });
}
