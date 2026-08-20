/**
 * A test harness in fifty lines, because the alternative is a node_modules
 * directory on a phone.
 *
 * NETRA has no build step and no JavaScript dependencies. Adding a test runner
 * would make it the single heaviest dependency in the project, and it would
 * have to be installed at a venue over a network that may not exist.
 */

let failures = 0;
let passes = 0;
let currentSuite = "";

export function suite(name) {
  currentSuite = name;
  console.log(`\n${name}`);
}

export function test(name, fn) {
  try {
    fn();
    passes += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
    if (error.stack && process.env.NETRA_TEST_TRACE) console.log(error.stack);
  }
}

export function assert(condition, message = "assertion failed") {
  if (!condition) throw new Error(message);
}

export function equal(actual, expected, message = "") {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message}\n       expected ${b}\n       actual   ${a}`);
}

export function near(actual, expected, tolerance, message = "") {
  if (!(Math.abs(actual - expected) <= tolerance)) {
    throw new Error(`${message}\n       expected ${expected} ±${tolerance}, got ${actual}`);
  }
}

export function report() {
  const total = passes + failures;
  console.log(`\n${passes}/${total} passed${failures ? `, ${failures} FAILED` : ""}`);
  return failures === 0;
}

/** Deterministic PRNG, so a failing case can actually be reproduced. */
export function rng(seed) {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthesise a captured LED time series with known ground truth.
 *
 * `pattern` alternates on and off durations in milliseconds, so
 * [80,120,80,500] is two 80 ms flashes with a 120 ms gap and a 500 ms pause.
 */
export function synthesise({
  pattern, fps = 30, seconds = 4, color = [220, 40, 30], ambient = [30, 32, 35],
  noise = 4, drift = 10, jitter = 0.02, seed = 11,
}) {
  const random = rng(seed);
  const samples = [];
  const dt = 1000 / fps;
  const cycle = pattern.reduce((a, b) => a + b, 0);
  for (let t = 0; t < seconds * 1000; t += dt) {
    const phase = t % cycle;
    let on = false;
    let accumulated = 0;
    for (let i = 0; i < pattern.length; i += 1) {
      accumulated += pattern[i];
      if (phase < accumulated) { on = i % 2 === 0; break; }
    }
    const wander = drift * Math.sin((t / 2000) * Math.PI);
    samples.push({
      t: t + (random() - 0.5) * 2 * jitter * dt,
      r: ambient[0] + wander + (on ? color[0] : 0) + (random() - 0.5) * noise,
      g: ambient[1] + wander + (on ? color[1] : 0) + (random() - 0.5) * noise,
      b: ambient[2] + wander + (on ? color[2] : 0) + (random() - 0.5) * noise,
    });
  }
  return samples;
}

/**
 * Synthesise per-frame OCR output for one string, corrupted the way a camera
 * pointed at a screen actually corrupts it: confusable glyph substitutions and
 * whole words lost to glare — never random noise, which is the failure mode
 * OCR does not have.
 */
const CONFUSABLE = {
  O: "0", 0: "O", l: "1", 1: "l", I: "l", S: "5", 5: "S", B: "8", 8: "B",
  ",": ".", ".": ",", g: "9", e: "c", r: "n", u: "v", m: "rn", "(": "C",
};

export function corruptFrames(truth, { frames = 20, charRate = 0.15, dropRate = 0.02, seed = 7 } = {}) {
  const random = rng(seed);
  return Array.from({ length: frames }, () => {
    const words = [];
    for (const line of truth.split("\n")) {
      for (const word of line.split(/\s+/).filter(Boolean)) {
        if (random() < dropRate) continue;
        let out = "";
        for (const character of word) {
          out += random() < charRate && CONFUSABLE[character] ? CONFUSABLE[character] : character;
        }
        words.push({ text: out, confidence: out === word ? 92 : 55 + random() * 30 });
      }
      words.push({ text: "\n", confidence: 99 });
    }
    return { words };
  });
}
