# Capture guide — building the real-capture corpus

Everything NETRA claims has so far been measured against synthetic input. This
is the shot list that replaces that with real optics. Work through it in one
sitting; it takes about 40 minutes.

You need: the iPhone, a laptop or monitor to display targets, and one real
device with a status LED (a router, a charger, a dev board — anything that
blinks).

---

## Before you shoot — three settings that matter

**1. Set the iPhone to H.264, not HEVC.**
`Settings → Camera → Formats → Most Compatible`

Not optional. HEVC in a `.MOV` will not reliably decode in the browser, and the
ingest path decodes these files in the same browser engine that runs the live
pipeline. If the files won't play, none of this is measurable.

**2. Turn off anything that post-processes the image.**
`Settings → Camera →` turn **off** *HDR Video*, *Enhanced Stabilisation*,
*Lens Correction*, and *Macro Control*. HDR video rewrites luminance frame by
frame, which is precisely the signal the blink decoder reads.

**3. Formats per target.**

| Target | Format | Why |
|---|---|---|
| Stack traces (OCR) | **1080p / 30 fps** | Matches the phone's capture rate; 4K just makes crops slower without helping |
| Status LEDs (DSP) | **1080p / 60 fps** | Lets me decimate to 30 and check the decoder behaves identically at both |

**Shoot handheld. Do not use a tripod.** Hand tremor is the mechanism that makes
cross-frame consensus work — it moves the glare and shifts the moiré between
frames. A tripod removes the very thing under test. Just hold it normally.

---

## Part A — OCR corpus

Open the trace target on the laptop and go fullscreen:

```
http://127.0.0.1:8080/tools/trace-target.html
```

Leave it on **`python-connection`, IDE dark, 26px** unless a shot says otherwise.
**6 seconds per shot.** Name files as given — the filename is how the ingest
command finds the ground truth.

| # | Filename | Setup |
|---|---|---|
| A1 | `ocr_baseline.mov` | Straight on, ~40 cm, trace fills most of the frame. This is the control everything else is compared against. |
| A2 | `ocr_angle15.mov` | Same, from 15° off-axis (either side) |
| A3 | `ocr_angle30.mov` | Same, from 30° |
| A4 | `ocr_angle45.mov` | Same, from 45° — expect this one to be bad, that is the point |
| A5 | `ocr_glare.mov` | Straight on, with a lamp or ceiling light reflecting off the screen into the lens |
| A6 | `ocr_dim.mov` | Room lights off, screen brightness ~25% |
| A7 | `ocr_bright.mov` | Room lights full, screen brightness 100%, ideally some daylight |
| A8 | `ocr_moire.mov` | Close — 15–20 cm — so the pixel grid beats against the sensor. Look for the shimmer on the phone screen before recording |
| A9 | `ocr_shake.mov` | Baseline distance, but deliberately unsteady — walk your hands around a little |
| A10 | `ocr_far.mov` | Back off to ~1.2 m, trace small in frame |
| A11 | `ocr_terminal.mov` | Switch target to **terminal green** theme, baseline distance |
| A12 | `ocr_light.mov` | Switch to **IDE light** theme, baseline distance |
| A13 | `ocr_glyphs.mov` | Switch trace to **`glyph-torture`**, baseline distance. Deliberately full of 0/O, 1/l/I, 5/S |
| A14 | `ocr_small.mov` | Back to `python-connection`, press **A−** four times (14px), baseline distance |
| A15 | `ocr_real_ide.mov` | **Your own editor or terminal**, showing any real error. Send me the exact text separately — this is the authenticity check |

---

## Part B — LED corpus

Open the blink target and go fullscreen:

```
http://127.0.0.1:8080/tools/blink-target.html
```

Press **Start**. The line above the buttons prints the pattern id and its exact
ground truth — that is what your capture is scored against.

**8 seconds per shot** (long patterns need three repetitions). Frame so the
glowing dot is roughly a fifth of the frame — like a real status LED at arm's
length, not filling the screen.

| # | Filename | Pattern in the dropdown | Distance |
|---|---|---|---|
| B1 | `led_esp32_sd.mov` | ESP32-CAM — SD not found (3 then 2) | 40 cm |
| B2 | `led_pi3.mov` | Raspberry Pi — 3 flashes | 40 cm |
| B3 | `led_genetec_major.mov` | Genetec — major failure (red 3 Hz) | 40 cm |
| B4 | `led_dc_veryfast.mov` | Digital Check — Very Fast Blink (10 Hz) | 40 cm |
| B5 | `led_gate.mov` | Gate board — no mains (2 per 2 s) | 40 cm |
| B6 | `led_digi.mov` | Digi — cellular link up (2 / 1 / 1) | 40 cm |
| B7 | `led_unknown.mov` | **UNKNOWN — not in the pack** | 40 cm |
| B8 | `led_solid.mov` | Control — solid on | 40 cm |
| B9 | `led_far.mov` | ESP32-CAM — SD not found | **2 m** |
| B10 | `led_angle45.mov` | ESP32-CAM — SD not found | 40 cm, **45° off-axis** |
| B11 | `led_bright.mov` | ESP32-CAM — SD not found | 40 cm, **room lights full on** |
| B12 | `led_dim.mov` | ESP32-CAM — SD not found | 40 cm, **room dark** |
| B13 | `led_shake.mov` | ESP32-CAM — SD not found | 40 cm, deliberately unsteady |

### Part B2 — a real LED (this is the one that matters most)

The screen shots above cover every documented pattern, but a screen is not an
LED: no bloom, no saturation, and a refresh rate of its own that can beat
against the camera. Film one piece of real hardware.

| # | Filename | What |
|---|---|---|
| B14 | `led_real_near.mov` | Any real blinking LED — router, modem, dev board, charging light — at ~30 cm |
| B15 | `led_real_far.mov` | The same LED at ~1.5 m |
| B16 | `led_real_exposure.mov` | The same LED at ~30 cm with a bright lamp in frame, so the phone's auto-exposure has something to fight over |

For B14–B16, tell me what the device is and what its light appears to be doing
in plain words ("two quick orange flashes then a pause, about every two
seconds"). I will compare that against the decode.

---

## Handing the files over

Put everything in one folder and give me the path. AirDrop to the Mac is fine.
Keep the filenames exactly as listed.

Alongside them, a plain text note with:

- for **A15**: the exact error text that was on screen, copied not retyped
- for **B14–B16**: what the device is and what you observe the LED doing

## What I will report back

For each OCR condition: **consensus accuracy against best-single-frame
accuracy**, as character error rate versus the known ground truth. That
comparison is the core technical claim, and if it does not hold on real
captures I will say so plainly rather than reporting the average that flatters
it.

For each LED pattern: whether the decode matched the declared ground truth,
the measured frequency and duty against the true values, and whether the
unknown device correctly refused to match anything.
