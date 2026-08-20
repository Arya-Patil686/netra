import { PATTERNS } from "/tools/patterns.js";


const dot = document.getElementById("dot");
const select = document.getElementById("pattern");
const colourSelect = document.getElementById("colour");
const truth = document.getElementById("truth");
let running = false;
let timer = null;

for (const p of PATTERNS) {
  const option = document.createElement("option");
  option.value = p.id;
  option.textContent = p.label;
  select.appendChild(option);
}

function current() {
  return PATTERNS.find((p) => p.id === select.value) || PATTERNS[0];
}

function showTruth() {
  const p = current();
  truth.textContent = `${p.id}  ms=[${p.ms.join(",")}]  expect=${JSON.stringify(p.expect)}`;
}

/**
 * Drive the lamp off wall-clock deadlines rather than by chaining setTimeout
 * delays. Timer callbacks are late by a few milliseconds every time, and
 * chaining them lets that error accumulate — over a ten second capture the
 * pattern drifts far enough to change the measured frequency, which would put
 * the error in the ground truth rather than in the decoder under test.
 */
function start() {
  const p = current();
  const rgb = colourSelect.value;
  const cycle = p.ms.reduce((a, b) => a + b, 0);
  const t0 = performance.now();
  running = true;

  const tick = () => {
    if (!running) return;
    const phase = (performance.now() - t0) % cycle;
    let accumulated = 0;
    let on = false;
    for (let i = 0; i < p.ms.length; i += 1) {
      accumulated += p.ms[i];
      if (phase < accumulated) { on = i % 2 === 0; break; }
    }
    dot.style.background = on ? `rgb(${rgb})` : "#000";
    dot.style.boxShadow = on ? `0 0 90px 20px rgba(${rgb},0.55)` : "none";
    timer = requestAnimationFrame(tick);
  };
  tick();
}

function stop() {
  running = false;
  cancelAnimationFrame(timer);
  dot.style.background = "#000";
  dot.style.boxShadow = "none";
}

document.getElementById("toggle").addEventListener("click", (event) => {
  if (running) { stop(); event.target.textContent = "Start"; }
  else { start(); event.target.textContent = "Stop"; }
});
document.getElementById("full").addEventListener("click", () => {
  document.documentElement.requestFullscreen?.();
});
select.addEventListener("change", () => { showTruth(); if (running) { stop(); start(); } });
colourSelect.addEventListener("change", () => { if (running) { stop(); start(); } });
showTruth();

// Exposed so the corpus manifest can be generated from the same source of truth.
window.NETRA_PATTERNS = PATTERNS;
