import { TRACES } from "/tools/traces.js";

const pre = document.getElementById("trace");
const stage = document.getElementById("stage");
const which = document.getElementById("which");
const label = document.getElementById("id");
let size = 0;      // 0 means auto-fit
let manual = null; // set once the operator presses A+ / A-

/**
 * Size the text so the longest line just fits the display.
 *
 * The corpus is filmed on whatever monitor is to hand, and glyph height in the
 * camera frame is the single biggest lever on OCR accuracy. Auto-fitting keeps
 * that constant across displays, so a difference between two shots is a
 * difference in the condition being tested rather than in how big the text
 * happened to be.
 */
function fitToStage(text) {
  const longest = Math.max(...text.split("\n").map((line) => line.length));
  const usable = stage.clientWidth - 24;
  // 0.6 em per character is the advance width of a monospace glyph.
  return Math.max(9, Math.min(96, Math.floor(usable / (longest * 0.6))));
}

for (const trace of TRACES) {
  const option = document.createElement("option");
  option.value = trace.id;
  option.textContent = `${trace.id} (${trace.language})`;
  which.appendChild(option);
}

function paint() {
  const trace = TRACES.find((t) => t.id === which.value) || TRACES[0];
  pre.textContent = trace.text;
  size = manual ?? fitToStage(trace.text);
  pre.style.fontSize = `${size}px`;
  label.textContent = `${trace.id} · ${size}px${manual ? "" : " (auto)"} · ${trace.text.length} chars`;
}

which.addEventListener("change", paint);
document.getElementById("theme").addEventListener("change", (event) => {
  document.body.dataset.theme = event.target.value;
});
document.getElementById("bigger").addEventListener("click", () => { manual = Math.min(96, size + 3); paint(); });
document.getElementById("smaller").addEventListener("click", () => { manual = Math.max(9, size - 3); paint(); });
window.addEventListener("resize", () => { if (manual === null) paint(); });
document.getElementById("full").addEventListener("click", () => document.documentElement.requestFullscreen?.());

document.body.dataset.theme = "dark";
paint();
