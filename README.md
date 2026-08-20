# NETRA

**Some information about a machine has no software path to you.** A router
blinking three times, pausing, then blinking twice is reporting a fault, and
nothing on your computer can read it. Neither can a photograph — the pattern
only exists across time.

NETRA points a phone camera at it and decodes it. It also reads error text off
screens you cannot copy from, using many frames instead of one so it can tell
you which characters it is unsure about. Everything runs on the device.

```
    ┌─────────────┐                    ┌──────────────────────┐
    │  status LED │ ── blinks ──▶      │  3-then-2-fast-red   │
    │  on a board │                    │  / pause-500ms       │  ──▶ "SD card
    └─────────────┘                    │  / repeat            │      not found"
                                       └──────────────────────┘
```

---

## Why this exists

Point a phone at a screen and OCR it, and you get one noisy sample with no
indication of what it got wrong. Photographing a display is the worst case for
recognition: moiré from beating against the pixel grid, specular glare,
keystone distortion, rolling-shutter banding. The failure mode that matters is
not that it is imperfect — it is that it is *confidently* imperfect.

And for a blinking LED, a still image contains **zero** bits of the relevant
information. Not less. Zero. Frequency, duty cycle and pulse grouping do not
exist in a single frame.

NETRA treats the camera as a sensor rather than a scanner: it fuses many frames
to produce OCR with calibrated confidence, and it decodes temporal light
patterns.

## The two things it does

**Signal mode** — point it at a status LED. It extracts a per-frame brightness
time series, decodes the blink pattern with classical DSP, normalises it into a
canonical descriptor like `3-then-2-fast-red / pause-500ms / repeat`, and
matches that against a pack of device profiles transcribed from vendor
documentation. When nothing matches, it shows you the descriptor anyway —
that string is what you search the vendor PDF for.

**Screen mode** — point it at an error on a display you cannot copy from: a
colleague's laptop, a screenshare, a serial console, a rack-mounted KVM, a
kiosk. It captures a burst of frames, recognises each one, and votes character
by character. Tokens the frames disagreed on are highlighted for one-tap
correction rather than silently guessed.

---

## How the consensus works

Recognise ~12 frames of the same text and the errors are largely
**uncorrelated between them**. Your hand moves, so the glare moves. Sub-pixel
translation shifts the moiré. The rolling shutter lands on different rows.

So: align the frames to each other (Needleman–Wunsch over tokens, because
frames do not produce the same token count), then vote per character position,
weighted by the recogniser's own per-word confidence.

The accuracy gain is real but secondary. The point is **calibrated
confidence** — the interface can say *"17 of 20 frames agree on this token,
3 disagreed here"* and show you exactly which characters are in doubt.

### Measured

`node tests/js/measure.mjs` reproduces this. Synthetic confusable-glyph
corruption (0↔O, 1↔l, 5↔S…) plus dropped words, 20 frames, edit distance from
ground truth — lower is better:

| corruption | best single frame | worst single frame | **consensus** |
|---:|---:|---:|---:|
| 5%  | 1  | 10 | **0** |
| 10% | 2  | 36 | **0** |
| 15% | 5  | 32 | **0** |
| 25% | 11 | 66 | **0** |
| 35% | 19 | 75 | **2** |

Consensus beats the *best* individual frame at every level, and the result is
frequently a string **no single frame produced** — it is the modal reading,
assembled character by character. Five frames is enough to reach zero at 15%
corruption; one frame has no cross-frame evidence at all and is reported as
such rather than being trusted.

## How the blink decoding works

Baseline removal (rolling low percentile), Otsu threshold taken at the
*midpoint of the argmax plateau*, Schmitt trigger to stop chatter, segment into
runs, discard the truncated first and last, detect grouping from the gap
distribution, find the shortest repeating cycle in the group counts, and name
the colour from the difference between lit and unlit samples so the room's
lighting cancels out.

### Measured

All 16 documented patterns in `web/tools/patterns.js` decode correctly from a
synthetic 30 fps capture, and the ESP32-CAM 3-then-2 code survives every
adverse condition tested:

| condition | result |
|---|---|
| 16 documented patterns (Genetec, Digital Check, ESP32-CAM, Raspberry Pi, Digi, gate controller) | **16/16** |
| dim LED, sensor noise, hand shake, exposure drift, 24 fps, 60 fps | **7/7** |

Undersampling is disclosed rather than hidden: above a quarter of the frame
rate NETRA reports that a higher true frequency would alias to the same
reading, because it would, and nothing in the samples can distinguish them.

---

## What has and has not been measured

This matters more than the numbers, so it gets its own section.

**Measured, and reproducible from this repo:**
- Everything in the two tables above — synthetic input with exactly known
  ground truth, via `node tests/js/measure.mjs`.
- OCR through the real Tesseract WASM engine on rendered screen images with
  synthetic glare: 5 frames, exact recovery of the ground truth string.
- 112 automated tests (58 Python, 54 JavaScript).

**Measured on one real Android device** — Xiaomi Redmi 13C 5G, MediaTek
Dimensity 6100+, 8 GB RAM, HyperOS / Android 15. A low-end phone; a current
flagship will differ substantially:

| | |
|---|---|
| llama.cpp builds under Termux, ARM64 | yes, 19 min at 4 jobs |
| Qwen3-1.7B-Q4_K_M loads and serves | yes, ~60 s load, 1056 MB file |
| Diagnosis JSON schema held | 3/3 runs, complete, zero repairs needed |
| Round trip, thinking disabled | ~26 s |
| Round trip, thinking enabled | ~92 s (why it is disabled by default) |
| Generation | 4–7 tokens/sec |
| Resident memory | 1.3–2.6 GB (budget for 2.6) |

**NOT measured. Do not assume these work:**
- **No real camera captures exist.** Every OCR and DSP figure above comes from
  synthetic input or rendered images. NETRA has never been pointed at a
  physical LED or a physical monitor and validated against the result. This is
  the single biggest gap.
- Performance on any device other than the one named above.
- Sustained thermal behaviour over a long session.
- iOS. NETRA runs in a browser, but nothing has been tested there.

If you run it on real hardware, `docs/CAPTURE-GUIDE.md` describes how to build
a labelled corpus, and `web/tools/` contains a programmable blink target and a
stack-trace target so your ground truth is exact rather than transcribed.

---

## Scope and honesty

**Profiled devices.** Six, transcribed from vendor documentation, each citing
its source: Genetec Synergis, Digital Check scanners, ESP32-CAM, Raspberry Pi
ACT boot codes, Digi International gateways, and a generic gate motor
controller. That is a small pack. **The format is the point** — see
[CONTRIBUTING.md](CONTRIBUTING.md).

**Unprofiled devices.** NETRA reports the measured descriptor, says plainly
that nothing matched, and hands the raw pattern to the model to reason about.
It does not guess a device name. A wrong device name is worse than none.

**What the model does versus what deterministic code does.** The vision work is
entirely classical CV and DSP — thresholding, alignment, voting, pulse
segmentation. All of it is deterministic and auditable. The local language
model only does *reasoning*: given an extracted trace, name the probable cause
and suggest a patch; given a decoded pattern, explain what the state means.

This split is not incidental. If a vision-language model did the reading,
"17 of 20 frames agree" would not be a measurement of anything. **The model
never sees an image.**

**The model is optional.** With no `llama-server` running, a rule engine
answers instead — and every result is tagged with which engine produced it.
A tool that silently degrades and lets you believe a model answered has lied
about its own confidence.

---

## Privacy

NETRA reads error messages and photographs hardware. Both are things people
have good reason not to send anywhere, so "runs locally" is enforced rather
than promised:

| Layer | Mechanism |
|---|---|
| Server binding | loopback interface only |
| Response headers | CSP pinning `connect-src` to `'self'` on every response |
| Page runtime | `fetch`, XHR, WebSocket, EventSource, `sendBeacon` wrapped; non-same-origin refused |
| Model client | non-loopback endpoints raise **before** a socket opens |
| Verification | live socket table from `/proc/net/tcp`, filtered to non-loopback |

The Privacy panel in the app shows the live outbound-request count and quotes
the CSP verbatim so you can check it against your browser's network tab. The
external request count is zero *by construction*, not by observation.

---

## Install

### Desktop (development)

No dependencies. Standard library Python, vanilla JavaScript, no build step.

```bash
git clone https://github.com/USER/netra.git && cd netra
python3 netra.py doctor
python3 netra.py serve
```

Open <http://127.0.0.1:8080>. The camera needs a secure context, which
`127.0.0.1` satisfies — a LAN address will not work.

### Android (Termux)

Install [Termux](https://f-droid.org/packages/com.termux/) and
[Termux:API](https://f-droid.org/packages/com.termux.api/) **from F-Droid**,
not the Play Store build.

```bash
pkg install -y git python termux-api
git clone https://github.com/USER/netra.git && cd netra
python3 netra.py serve
```

Then open `http://127.0.0.1:8080` in Chrome on the phone.

Note that `termux-api` is a *separate package* from the Termux:API *app*, and
you need both — without the package there is no `termux-wake-lock`, and
Android will suspend the server mid-request.

### Optional: the local model

```bash
./scripts/install-termux.sh     # builds llama.cpp, fetches a model
./scripts/run-llama.sh          # starts llama-server on 127.0.0.1:8081
```

Any OpenAI-compatible server on loopback works, including
[ollama](https://ollama.com) (`NETRA_LLAMA_URL=http://127.0.0.1:11434`).

Default model: **Qwen3-1.7B at Q4_K_M**. Fall back to Gemma 3 1B or Qwen3 0.6B
on a memory-constrained device — the pipeline is what matters, not the model.

### Check a device before trusting it

```bash
./scripts/device-check.sh
```

Reports the environment, builds llama.cpp, loads a model and puts NETRA's real
prompt through it, printing every timing with the hardware it came from.

---

## Architecture

`getUserMedia` requires a secure context, and Chrome treats `http://localhost`
as one. So a small HTTP server on `127.0.0.1` buys a full real-time camera
stream with no Android development at all.

```
┌────────────────────────────────────────────────────┐
│  Chrome  →  http://127.0.0.1:8080                  │
│  ┌──────────────────────────────────────────────┐  │
│  │ getUserMedia live stream                     │  │
│  │ requestVideoFrameCallback → real frame times │  │
│  │ Screen → burst → OCR (WASM) → voting         │  │
│  │ Signal → ROI luminance series → DSP          │  │
│  │ Privacy panel (wrapped fetch counter)        │  │
│  └──────────────────────────────────────────────┘  │
│                     ↓ loopback only                │
├────────────────────────────────────────────────────┤
│  Python stdlib server                              │
│  ┌──────────────────────────────────────────────┐  │
│  │ JSON + SSE API, CSP on every response        │  │
│  │ Device profile pack (YAML)                   │  │
│  │ Scan history (SQLite)                        │  │
│  │ llama-server client — loopback enforced      │  │
│  └──────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────┘
              ↓ file in a synced folder, or QR
        The machine where the code lives
```

Frame timing comes from `requestVideoFrameCallback` where available. That
matters: it reports the presentation time of each *actual camera frame*, so the
DSP measures the sensor's real sample rate rather than the compositor's paint
rate. Everything downstream inherits its accuracy from that.

### Layout

```
netra.py              CLI: serve, doctor, profiles, match
server/
  app.py              routing, static files, SSE, CSP
  profiles.py         profile pack loading and pattern matching
  yamlmini.py         dependency-free YAML subset parser
  llm.py              llama.cpp / OpenAI-compatible client, loopback-enforced
  traces.py           stack-trace structural analysis
  fallback.py         the rule engine (answers with no model)
  jsonish.py          recovers JSON from what small models emit
  qr.py               a complete QR encoder, for the no-network handoff
  handoff.py          export bundle + QR fallback
  platform.py         Termux/Android detection, RAM, thermal, wakelock
  egress.py           server-side network accounting
web/
  js/consensus.js     temporal consensus OCR
  js/signal.js        blink-pattern DSP
  js/camera.js        getUserMedia, frame timing, ROI cropping
  js/ocr.js           Tesseract WASM worker pool
  tools/              blink target + stack-trace target for building a corpus
  vendor/             Tesseract engine + English model, committed on purpose
profiles/             six devices, each citing its vendor source
tests/                58 Python, 54 JavaScript
```

Tesseract and its English model are **committed to the repository** rather than
fetched at runtime, because a fresh clone has to work with the radios off. That
costs ~15 MB of binary in git and is the deliberate trade.

## Tests

```bash
python3 -m unittest discover -s tests
node tests/js/run.mjs
node tests/js/measure.mjs      # reproduces the accuracy tables above
```

## License

MIT — see [LICENSE](LICENSE). Third-party components and their licenses are
listed in [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md). This project was
built with AI assistance; see [AI-DISCLOSURE.md](AI-DISCLOSURE.md).
