/**
 * Tests for the two algorithms NETRA's claims rest on.
 *
 * Both are pure functions over synthetic inputs whose ground truth is known
 * exactly, which is the only way to test either of them without a camera and a
 * blinking device on the desk. The synthetic corruption models the real
 * failure modes — confusable glyphs and dropped words for OCR, quantised
 * sampling and exposure drift for the DSP — rather than uniform noise, which
 * neither system actually suffers from.
 */

import { suite, test, assert, equal, near, report, synthesise, corruptFrames } from "./harness.mjs";
import {
  fuseFrames, applyCorrection, voteCharacters, alignSequences, editDistance, tokenSimilarity,
} from "../../web/js/consensus.js";
import {
  decode, detectGroups, modalCycle, otsuThreshold, hysteresisThreshold, toRuns,
  classifyColor, classStats, median,
} from "../../web/js/signal.js";
import { PATTERNS } from "../../web/tools/patterns.js";

const TRACE = `Traceback (most recent call last):
File "/app/services/payment.py", line 147, in charge
response = gateway.submit(payload, timeout=30)
ConnectionRefusedError: [Errno 111] Connection refused`;

// --- consensus ---------------------------------------------------------------

suite("consensus: alignment primitives");

test("edit distance is symmetric and correct", () => {
  equal(editDistance("kitten", "sitting"), 3);
  equal(editDistance("", "abc"), 3);
  equal(editDistance("same", "same"), 0);
});

test("similar tokens align, dissimilar ones are kept apart", () => {
  assert(tokenSimilarity("charge", "chargc") > 0.7, "one substitution should score high");
  assert(tokenSimilarity("charge", "payload") < 0, "different words must not align");
  assert(tokenSimilarity("\n", "charge") < 0, "line breaks never align with words");
});

test("alignment inserts gaps rather than shifting every later token", () => {
  const a = ["one", "two", "three", "four"];
  const b = ["one", "three", "four"];
  const pairs = alignSequences(a, b, tokenSimilarity);
  const matched = pairs.filter(([x, y]) => x >= 0 && y >= 0).map(([x, y]) => [a[x], b[y]]);
  equal(matched, [["one", "one"], ["three", "three"], ["four", "four"]]);
});

suite("consensus: voting");

test("character voting recovers a string no frame produced", () => {
  const result = voteCharacters([
    { text: "ConnectionRefused", confidence: 80 },
    { text: "ConncctionRefused", confidence: 80 },
    { text: "ConnectionRcfused", confidence: 80 },
    { text: "ConnectionRefvsed", confidence: 80 },
  ]);
  equal(result.text, "ConnectionRefused");
  assert(result.disagreements.length >= 2, "disagreeing positions should be reported");
});

test("a unanimous burst reports full agreement and flags nothing", () => {
  const frames = corruptFrames(TRACE, { frames: 12, charRate: 0, dropRate: 0 });
  const result = fuseFrames(frames);
  equal(result.text, TRACE);
  equal(result.uncertainTokens.length, 0);
  near(result.meanAgreement, 1, 0.001);
});

test("consensus beats every single frame it was built from", () => {
  const frames = corruptFrames(TRACE, { frames: 20, charRate: 0.15, dropRate: 0.03, seed: 3 });
  const result = fuseFrames(frames);
  const singles = frames.map((frame) =>
    editDistance(frame.words.map((w) => w.text).join(" ").replace(/ \n ?/g, "\n").trim(), TRACE));
  const best = Math.min(...singles);
  const fused = editDistance(result.text, TRACE);
  assert(fused <= best, `consensus (${fused}) should beat the best single frame (${best})`);
  assert(fused === 0, `expected exact recovery, got distance ${fused}`);
});

test("degrading the input degrades the reported confidence, not silently the output", () => {
  const clean = fuseFrames(corruptFrames(TRACE, { frames: 20, charRate: 0.05, seed: 5 }));
  const noisy = fuseFrames(corruptFrames(TRACE, { frames: 20, charRate: 0.35, seed: 5 }));
  assert(noisy.meanAgreement < clean.meanAgreement,
    "a noisier burst must report lower agreement");
  assert(noisy.uncertainTokens.length > clean.uncertainTokens.length,
    "a noisier burst must flag more tokens for review");
});

test("a word the anchor frame lost is recovered by majority vote", () => {
  // Every frame reads the token except the first, which is also the longest and
  // therefore the frame most likely to be chosen as the anchor.
  const frames = corruptFrames("alpha beta gamma delta", { frames: 9, charRate: 0, dropRate: 0 });
  frames[0].words = frames[0].words.filter((w) => w.text !== "gamma");
  const result = fuseFrames(frames);
  assert(result.text.includes("gamma"), `expected 'gamma' to survive, got: ${result.text}`);
});

test("a token only one frame hallucinated is not admitted", () => {
  const frames = corruptFrames("alpha beta gamma", { frames: 10, charRate: 0, dropRate: 0 });
  frames[4].words.splice(1, 0, { text: "SPURIOUS", confidence: 95 });
  const result = fuseFrames(frames);
  assert(!result.text.includes("SPURIOUS"), `one frame must not invent text: ${result.text}`);
});

test("one frame is reported as having no cross-frame evidence", () => {
  const result = fuseFrames(corruptFrames("hello world", { frames: 1, charRate: 0 }));
  equal(result.framesUsed, 1);
  assert(result.degraded, "a single frame must be labelled degraded");
  assert(result.uncertainTokens.length > 0, "nothing from one frame can be called certain");
});

test("empty input degrades without throwing", () => {
  const result = fuseFrames([]);
  equal(result.text, "");
  assert(result.degraded);
});

test("a correction pins the token and re-derives the summary", () => {
  const frames = corruptFrames(TRACE, { frames: 16, charRate: 0.3, seed: 11 });
  const result = fuseFrames(frames);
  const index = result.tokens.findIndex((t) => t.uncertain);
  assert(index >= 0, "this fixture should produce at least one flagged token");
  const fixed = applyCorrection(result, index, "CORRECTED");
  equal(fixed.tokens[index].text, "CORRECTED");
  equal(fixed.tokens[index].uncertain, false);
  assert(fixed.text.includes("CORRECTED"));
  assert(fixed.uncertainTokens.length < result.uncertainTokens.length);
});

// --- signal ------------------------------------------------------------------

suite("signal: primitives");

test("Otsu centres the threshold in the gap between two clusters", () => {
  const values = [...Array(60).fill(0), ...Array(30).fill(80)].map((v, i) => v + (i % 3) * 0.5);
  const threshold = otsuThreshold(values);
  assert(threshold > 15 && threshold < 70,
    `threshold ${threshold} should sit between the clusters, not on one`);
});

test("hysteresis rejects chatter around the threshold", () => {
  // A signal that crosses a single threshold repeatedly but never travels far.
  const values = [0, 51, 49, 52, 48, 51, 0, 0, 100, 100, 0, 0];
  const plain = values.map((v) => (v > 50 ? 1 : 0));
  const states = hysteresisThreshold(values, 50, 20);
  const transitions = (series) => series.filter((v, i) => i > 0 && v !== series[i - 1]).length;
  assert(transitions(states) < transitions(plain),
    "hysteresis must produce fewer transitions than a bare threshold");
});

test("runs carry real durations from the timestamps", () => {
  const runs = toRuns([0, 0, 1, 1, 1, 0], [0, 33, 66, 99, 132, 165]);
  equal(runs.map((r) => r.state), [0, 1, 0]);
  // The lit run starts at the first lit frame (66 ms) and ends at the first
  // dark one (165 ms) — the duration is the span, not the frame count.
  equal(runs[1].start, 66);
  equal(runs[1].end, 165);
  equal(runs[1].duration, 99);
});

test("colour is named from the lit-minus-unlit difference, not the lit value", () => {
  // A red LED under a strong blue ambient: the lit sample is purple, and only
  // subtracting the ambient recovers the LED's own colour.
  equal(classifyColor({ r: 210, g: 40, b: 160 }, { r: 20, g: 18, b: 150 }), "red");
  equal(classifyColor({ r: 40, g: 200, b: 60 }, { r: 30, g: 32, b: 35 }), "green");
  equal(classifyColor({ r: 32, g: 34, b: 36 }, { r: 30, g: 32, b: 35 }), "unknown");
});

test("class separation distinguishes a square wave from noise at any duty", () => {
  const square = [...Array(40).fill(0), ...Array(40).fill(70)];
  const noise = Array.from({ length: 80 }, (_, i) => (i % 5) - 2);
  assert(classStats(square, otsuThreshold(square)).separation > 20, "square wave is well separated");
  assert(classStats(noise, otsuThreshold(noise)).separation < 4, "noise is not");
});

test("modalCycle finds the shortest repeating code", () => {
  equal(modalCycle([3, 2, 3, 2, 3, 2]), [3, 2]);
  equal(modalCycle([3, 3, 3, 3]), [3]);
  equal(modalCycle([3, 2]), [3, 2]);
  equal(modalCycle([7]), [7]);
});

suite("signal: decoding documented patterns");

const CASES = [
  ["Genetec major failure — red at 3 Hz",
   { pattern: [110, 223], color: [220, 40, 30] },
   { kind: "repeating", color: "red", frequency: 3 }],
  ["Genetec normal — green at 1 Hz",
   { pattern: [500, 500], color: [40, 210, 70] },
   { kind: "repeating", color: "green", frequency: 1 }],
  ["Digital Check Very Fast Blink — 10 Hz, at two thirds of Nyquist",
   { pattern: [50, 50], color: [40, 200, 60] },
   { kind: "repeating", color: "green", frequency: 10 }],
  ["ESP32-CAM SD card missing — 3 blinks, pause, 2 blinks",
   { pattern: [80, 120, 80, 120, 80, 500, 80, 120, 80, 500], seconds: 6, color: [230, 50, 40] },
   { kind: "grouped", groups: [3, 2] }],
  ["Raspberry Pi ACT — 3 flashes then a long pause",
   { pattern: [150, 200, 150, 200, 150, 1500], seconds: 7, color: [50, 220, 80] },
   { kind: "grouped", groups: [3] }],
  ["Gate controller no mains — 2 flashes every 2 s",
   { pattern: [130, 220, 130, 1500], seconds: 7, color: [225, 45, 35] },
   { kind: "grouped", groups: [2] }],
  ["Steady light is reported as solid, not as a pattern",
   { pattern: [3000, 0], color: [40, 200, 60] }, { kind: "solid" }],
  ["A dark region is reported as off",
   { pattern: [0, 3000], color: [40, 200, 60] }, { kind: "off" }],
];

for (const [name, options, expected] of CASES) {
  test(name, () => {
    const descriptor = decode(synthesise(options));
    equal(descriptor.kind, expected.kind, "kind");
    if (expected.color) equal(descriptor.color, expected.color, "colour");
    if (expected.groups) equal(descriptor.groups, expected.groups, "pulse groups");
    if (expected.frequency) {
      near(descriptor.frequency_hz, expected.frequency, expected.frequency * 0.12, "frequency");
    }
    assert(descriptor.canonical && descriptor.canonical.length > 0, "canonical descriptor missing");
  });
}

suite("signal: robustness and honesty");

const HARD = [
  ["a dim LED", { color: [70, 18, 14] }],
  ["sensor noise", { noise: 26 }],
  ["an unsteady hand", { jitter: 0.35 }],
  ["auto-exposure drift", { drift: 45 }],
  ["a 24 fps capture", { fps: 24 }],
  ["a 60 fps capture", { fps: 60 }],
];

for (const [label, override] of HARD) {
  test(`the 3-then-2 code survives ${label}`, () => {
    const descriptor = decode(synthesise({
      pattern: [80, 120, 80, 120, 80, 500, 80, 120, 80, 500],
      seconds: 6, color: [230, 50, 40], ...override,
    }));
    equal(descriptor.groups, [3, 2], `groups under ${label}`);
  });
}

test("duty cycle is not distorted by frame quantisation", () => {
  for (const [on, off] of [[110, 223], [500, 500], [50, 50], [100, 900]]) {
    const descriptor = decode(synthesise({ pattern: [on, off], seconds: 8 }));
    near(descriptor.duty, on / (on + off), 0.07, `duty for ${on}/${off}`);
  }
});

test("a plain 10 Hz blink is not mistaken for a grouped code", () => {
  // Off-times of one and two frames differ by a factor of two purely from
  // sampling, which a naive ratio test reads as group structure.
  const descriptor = decode(synthesise({ pattern: [50, 50], seconds: 6 }));
  equal(descriptor.kind, "repeating");
  assert(!descriptor.groups, "quantisation must not manufacture pulse groups");
});

test("undersampling is disclosed rather than reported as a clean number", () => {
  const descriptor = decode(synthesise({ pattern: [55, 55], fps: 30, seconds: 6 }));
  assert((descriptor.notes || []).some((note) => /alias/i.test(note)),
    `expected an aliasing caveat, got: ${JSON.stringify(descriptor.notes)}`);
});

test("confidence rises with evidence and falls with noise", () => {
  const brief = decode(synthesise({ pattern: [110, 223], seconds: 1.2 }));
  const long = decode(synthesise({ pattern: [110, 223], seconds: 8 }));
  const noisy = decode(synthesise({ pattern: [110, 223], seconds: 8, color: [40, 12, 9], noise: 30 }));
  assert(long.confidence > brief.confidence, "more cycles should raise confidence");
  assert(noisy.confidence < long.confidence, "a poor signal should lower confidence");
  assert(long.confidence <= 0.98, "confidence must never reach certainty");
});

test("too few frames fails loudly instead of guessing", () => {
  const descriptor = decode(synthesise({ pattern: [110, 223], seconds: 0.15 }));
  assert(descriptor.failed, "a capture this short cannot be decoded");
  assert(descriptor.notes.length > 0, "and must say why");
});

test("malformed samples are discarded, not propagated as NaN", () => {
  const samples = synthesise({ pattern: [110, 223], seconds: 4 });
  samples[10] = { t: NaN, r: 1, g: 2, b: 3 };
  samples[20] = { t: 700, r: NaN, g: 2, b: 3 };
  const descriptor = decode(samples);
  assert(Number.isFinite(descriptor.frequency_hz), "frequency must stay finite");
  assert(Number.isFinite(descriptor.confidence), "confidence must stay finite");
});

suite("blink target: every corpus pattern decodes to its declared truth");

// The blink target is what the real-capture corpus is filmed against, so its
// ground truth has to be right or every accuracy number derived from it is
// wrong. Driving the same table through the decoder keeps the two honest.
const TARGET_COLOURS = {
  "255,60,45": [220, 45, 32], "60,225,90": [45, 215, 75], "255,180,32": [240, 170, 28],
  "70,155,255": [60, 145, 240], "255,255,255": [235, 235, 235], "255,90,200": [240, 80, 190],
};

for (const pattern of PATTERNS) {
  test(pattern.id, () => {
    const cycleMs = pattern.ms.reduce((a, b) => a + b, 0);
    const descriptor = decode(synthesise({
      pattern: pattern.ms,
      seconds: Math.max(6, (cycleMs / 1000) * 3),
      fps: 30,
      color: TARGET_COLOURS[pattern.colour],
      noise: 5,
      drift: 8,
    }));
    const expected = pattern.expect;
    if (expected.kind) equal(descriptor.kind, expected.kind, "kind");
    if (expected.groups) equal(descriptor.groups, expected.groups, "groups");
    if (expected.frequency_hz) {
      near(descriptor.frequency_hz, expected.frequency_hz, expected.frequency_hz * 0.15, "frequency");
    }
    if (expected.duty) near(descriptor.duty, expected.duty, 0.12, "duty");
    if (expected.gap_ms) near(descriptor.gap_ms, expected.gap_ms, expected.gap_ms * 0.35, "gap");
  });
}

process.exit(report() ? 0 : 1);
