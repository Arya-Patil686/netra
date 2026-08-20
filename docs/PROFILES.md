# Writing a device profile

One YAML file per device, in `profiles/`. The format is the scaling story: the
vendor documentation already exists, scattered across thousands of PDFs. What is
missing is a machine-readable form of it.

Validate as you go:

```bash
python3 netra.py profiles                     # list the pack
python3 netra.py match '{"color":"red","kind":"grouped","groups":[3,2],"gap_ms":500}'
```

`netra.py doctor` fails loudly if any profile is malformed, so a typo cannot
reach a running instance silently.

## Structure

```yaml
id: esp32-cam                    # unique, kebab-case, matches the filename
name: ESP32-CAM Development Board
vendor: Espressif
category: embedded-dev-board
source: "ESP32-CAM status LED blink-code convention"   # cite it or omit it
source_verified: true
led:
  label: On-board status LED
  location: Beside the microSD slot
  colors: [red]
notes: >
  Anything a person reading the match should know. Shown in the UI and passed
  to the model as device context.

patterns:
  - state: sd-card-not-found     # short, unique within the device
    severity: critical           # critical | warning | info | ok | progress
    summary: SD card not found — 3 blinks, pause, 2 blinks
    match:
      kind: grouped
      groups: [3, 2]
      gap_ms: [380, 700]
    action: |
      Numbered, concrete steps. This is what a tired person reads at 2am, so
      lead with the cause that is actually most common rather than the most
      interesting one.
```

## Match fields

Every field is optional; declare the ones the documentation actually pins down.
Numeric fields take either a point value or a `[low, high]` window.

| Field | Meaning | Example |
|---|---|---|
| `color` | LED colour, or a list of acceptable ones | `red`, `[red, amber]`, `any` |
| `kind` | `repeating`, `grouped`, `solid`, `off`, `irregular` | `grouped` |
| `groups` | Pulses per group, in order | `[3, 2]` |
| `frequency_hz` | Blink rate | `[2.4, 3.6]` |
| `duty` | Fraction of the period lit, 0–1 | `[0.15, 0.65]` |
| `gap_ms` | Pause between groups | `[380, 700]` |
| `period_ms` | One full cycle | `[300, 420]` |

## How matching actually scores

Not a lookup. Real captures land *near* a documented pattern, never on it: a
board's "three blinks per second" measures as 2.87 Hz with a 0.34 duty cycle.
Each declared field contributes a graded sub-score; the sub-scores are weighted
by how diagnostic that field is, and four corrections are then applied.

- **Colour is a veto.** A red LED is never a green pattern, however well the
  timing agrees.
- **The weakest field drags the whole score down.** Genetec's major and minor
  faults differ *only* in rate — same colour, same kind, same duty window. A
  plain weighted average would let three agreeing fields carry the one that
  flatly disagrees, and the discriminating field is exactly the one that
  disagrees.
- **Pulse-count mismatches cannot be promoted to a confident match.** "3
  flashes" observed against a documented "4 flashes" are two different codes,
  not one noisy reading. The candidate stays ranked and visible, capped just
  below the match line.
- **Specificity breaks ties toward the specific.** A pattern that pins down
  colour, kind and rate and matches all three beats one that pins down rate
  alone and matches it. Without this, every slow green blink resolves to Digital
  Check's generic "Very Slow Blink" rate class instead of to the device that
  documents that exact state.

Three verdicts come out: `match` (≥ 0.62), `weak` (≥ 0.40), `reject`. When
nothing reaches `match`, the UI takes the unknown-device path — it shows the
measured descriptor, says plainly that nothing matched, and hands the raw
pattern to the model to reason about. **Do not pad the pack with guesses to
avoid that path.** A wrong device name is worse than no device name, and the
descriptor alone is genuinely useful: it is the string you search the vendor PDF
for.

## Sources

Every profile shipped cites where its patterns came from. If you cannot cite it,
say so in `notes` and set `source_verified: false`. A profile without a citation
is folklore, and a test enforces that each one has a `source`.
