/**
 * The blink patterns used to build the real-capture corpus.
 *
 * Shared by the blink target page and the test suite so the two cannot drift:
 * if a pattern here stops decoding to the ground truth it declares, the tests
 * fail rather than the corpus quietly becoming wrong.
 *
 * `ms` alternates on and off durations. `expect` is what signal.js must report
 * — the assertion for the corpus, never a hint to the decoder.
 */

export const PATTERNS = [
  { id: "genetec-major",   label: "Genetec — major failure (red 3 Hz)",
    ms: [110, 223], colour: "255,60,45",
    expect: { kind: "repeating", frequency_hz: 3.0, duty: 0.33 } },
  { id: "genetec-minor",   label: "Genetec — minor failure (red 1/s short)",
    ms: [90, 910], colour: "255,60,45",
    expect: { kind: "repeating", frequency_hz: 1.0, duty: 0.09 } },
  { id: "genetec-update",  label: "Genetec — update in progress (green 5 Hz)",
    ms: [100, 100], colour: "60,225,90",
    expect: { kind: "repeating", frequency_hz: 5.0, duty: 0.5 } },
  { id: "genetec-normal",  label: "Genetec — normal (green slow)",
    ms: [500, 500], colour: "60,225,90",
    expect: { kind: "repeating", frequency_hz: 1.0, duty: 0.5 } },
  { id: "dc-very-fast",    label: "Digital Check — Very Fast Blink (10 Hz)",
    ms: [50, 50], colour: "60,225,90",
    expect: { kind: "repeating", frequency_hz: 10.0, duty: 0.5 } },
  { id: "dc-blink",        label: "Digital Check — Blink (5 Hz)",
    ms: [100, 100], colour: "60,225,90",
    expect: { kind: "repeating", frequency_hz: 5.0, duty: 0.5 } },
  { id: "dc-slow",         label: "Digital Check — Slow Blink (~1.3 Hz)",
    ms: [380, 380], colour: "60,225,90",
    expect: { kind: "repeating", frequency_hz: 1.32, duty: 0.5 } },
  { id: "esp32-sd",        label: "ESP32-CAM — SD not found (3 then 2)",
    ms: [80,120,80,120,80,500, 80,120,80,500], colour: "255,60,45",
    expect: { kind: "grouped", groups: [3,2], gap_ms: 500 } },
  { id: "esp32-cam-init",  label: "ESP32-CAM — camera init failed (2 then 1)",
    ms: [80,120,80,500, 80,500], colour: "255,60,45",
    expect: { kind: "grouped", groups: [2,1], gap_ms: 500 } },
  { id: "pi-3",            label: "Raspberry Pi — 3 flashes (loader not found)",
    ms: [150,200,150,200,150,1500], colour: "60,225,90",
    expect: { kind: "grouped", groups: [3], gap_ms: 1500 } },
  { id: "pi-7",            label: "Raspberry Pi — 7 flashes (kernel not found)",
    ms: [150,200,150,200,150,200,150,200,150,200,150,200,150,1500], colour: "60,225,90",
    expect: { kind: "grouped", groups: [7], gap_ms: 1500 } },
  { id: "gate-no-mains",   label: "Gate board — no mains (2 per 2 s)",
    ms: [130,220,130,1500], colour: "255,60,45",
    expect: { kind: "grouped", groups: [2], gap_ms: 1500 } },
  // Digi documents this as "1 / 1 / 1". Groups of exactly one flash have no
  // intra-group gaps, so the signal carries nothing that could separate three
  // groups of one from one group of three — a property of the code, not a
  // limit of the decoder. The observable group vector is [3].
  { id: "digi-no-sim",     label: "Digi — no SIM (documented 1/1/1, observed [3])",
    ms: [150,350,150,350,150,1500], colour: "255,180,32",
    expect: { kind: "grouped", groups: [3], gap_ms: 1500 } },
  // 2 / 1 / 1 does have an intra-group gap, so the full triple survives.
  { id: "digi-link-up",    label: "Digi — cellular link up (2 / 1 / 1)",
    ms: [150,300,150,1200,150,1200,150,1200], colour: "60,225,90",
    expect: { kind: "grouped", groups: [2,1,1], gap_ms: 1200 } },
  { id: "unknown-device",  label: "UNKNOWN — not in the pack (magenta 2.1 Hz)",
    ms: [180, 296], colour: "255,90,200",
    expect: { kind: "repeating", frequency_hz: 2.1, resolution: "unknown" } },
  { id: "solid",           label: "Control — solid on (no pattern)",
    ms: [4000, 0], colour: "60,225,90", expect: { kind: "solid" } },
];
