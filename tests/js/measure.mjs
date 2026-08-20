/**
 * Reproduces the accuracy figures quoted in the README.
 *
 *   node tests/js/measure.mjs
 *
 * Everything here runs on synthetic input with exactly known ground truth.
 * That is a real measurement of the algorithms and it is *not* a measurement
 * of the tool in the field — see the README's "What has and has not been
 * measured" section, which says so in the same words.
 */

import { fuseFrames, editDistance } from "../../web/js/consensus.js";
import { decode } from "../../web/js/signal.js";
import { synthesise, corruptFrames } from "./harness.mjs";
import { PATTERNS } from "../../web/tools/patterns.js";

const TRACE = `Traceback (most recent call last):
File "/app/services/payment.py", line 147, in charge
response = gateway.submit(payload, timeout=30)
ConnectionRefusedError: [Errno 111] Connection refused`;

const flatten = (frame) =>
  frame.words.map((w) => w.text).join(" ").replace(/ ?\n ?/g, "\n").trim();

console.log("\nTEMPORAL CONSENSUS OCR — edit distance from ground truth");
console.log("(synthetic confusable-glyph corruption; lower is better)\n");
console.log("  corruption   frames   best single   worst single   consensus   flagged");
console.log("  " + "-".repeat(68));

const ocrRows = [];
for (const [rate, drop] of [[0.05, 0.01], [0.10, 0.02], [0.15, 0.03], [0.25, 0.05], [0.35, 0.08]]) {
  const frames = corruptFrames(TRACE, { frames: 20, charRate: rate, dropRate: drop, seed: 3 });
  const result = fuseFrames(frames);
  const singles = frames.map((f) => editDistance(flatten(f), TRACE));
  const best = Math.min(...singles);
  const worst = Math.max(...singles);
  const fused = editDistance(result.text, TRACE);
  ocrRows.push({ rate, best, worst, fused });
  console.log(
    `  ${String(Math.round(rate * 100) + "%").padStart(8)}   ` +
    `${String(20).padStart(6)}   ${String(best).padStart(11)}   ` +
    `${String(worst).padStart(12)}   ${String(fused).padStart(9)}   ` +
    `${String(result.uncertainTokens.length).padStart(7)}`);
}

console.log("\n  Frame count at 15% corruption:\n");
for (const n of [1, 3, 5, 10, 20, 30]) {
  const frames = corruptFrames(TRACE, { frames: n, charRate: 0.15, dropRate: 0.03, seed: 3 });
  const result = fuseFrames(frames);
  const singles = frames.map((f) => editDistance(flatten(f), TRACE));
  console.log(`    ${String(n).padStart(2)} frames  best single ${String(Math.min(...singles)).padStart(2)}` +
              `   consensus ${String(editDistance(result.text, TRACE)).padStart(2)}` +
              `   agreement ${result.meanAgreement.toFixed(3)}`);
}

console.log("\n\nBLINK DSP — decode against declared ground truth, 30 fps capture\n");
const COLOURS = {
  "255,60,45": [220, 45, 32], "60,225,90": [45, 215, 75], "255,180,32": [240, 170, 28],
  "70,155,255": [60, 145, 240], "255,255,255": [235, 235, 235], "255,90,200": [240, 80, 190],
};
let pass = 0;
for (const p of PATTERNS) {
  const cycle = p.ms.reduce((a, b) => a + b, 0);
  const d = decode(synthesise({
    pattern: p.ms, seconds: Math.max(6, (cycle / 1000) * 3), fps: 30,
    color: COLOURS[p.colour], noise: 5, drift: 8,
  }));
  const e = p.expect;
  const errs = [];
  if (e.kind && d.kind !== e.kind) errs.push("kind");
  if (e.groups && JSON.stringify(d.groups) !== JSON.stringify(e.groups)) errs.push("groups");
  if (e.frequency_hz && Math.abs(d.frequency_hz - e.frequency_hz) / e.frequency_hz > 0.15) errs.push("freq");
  if (e.duty && Math.abs(d.duty - e.duty) > 0.12) errs.push("duty");
  if (e.gap_ms && Math.abs(d.gap_ms - e.gap_ms) > e.gap_ms * 0.35) errs.push("gap");
  if (!errs.length) pass += 1;
  console.log(`  ${errs.length ? "FAIL" : "ok  "}  ${p.id.padEnd(18)} ${d.canonical}`);
}
console.log(`\n  ${pass}/${PATTERNS.length} patterns decoded correctly`);

console.log("\n\nDSP ROBUSTNESS — ESP32-CAM 3-then-2 code under adverse conditions\n");
for (const [label, over] of [
  ["clean", {}], ["dim LED", { color: [70, 18, 14] }], ["sensor noise", { noise: 26 }],
  ["hand shake", { jitter: 0.35 }], ["exposure drift", { drift: 45 }],
  ["24 fps", { fps: 24 }], ["60 fps", { fps: 60 }],
]) {
  const d = decode(synthesise({
    pattern: [80, 120, 80, 120, 80, 500, 80, 120, 80, 500],
    seconds: 6, color: [230, 50, 40], ...over,
  }));
  const ok = JSON.stringify(d.groups) === "[3,2]";
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label.padEnd(16)} groups=${JSON.stringify(d.groups ?? null)}` +
              `  confidence=${d.confidence}`);
}
console.log();
