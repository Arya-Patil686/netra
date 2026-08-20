# Architecture

Notes on the decisions that were not obvious, and what they cost.

## Why a PWA on loopback

Three candidate paths existed. Two were wrong.

**Native Android app — rejected.** Compose plus CameraX plus JNI bindings to
llama.cpp, learned from zero in thirty hours, is not a plan.

**Termux camera — rejected, and this is the one that would have killed the
build.** Termux's camera access is one-shot still capture through a companion
app, not a stream. It is documented to produce zero-byte files when called from
a script rather than by hand, and black frames on some device and version
combinations. Real-time access is a long-standing unimplemented request; even
the NDK camera API fails from a Termux shell, opening a session that never
delivers an image. **Burst capture and blink decoding both require a stream.**

**PWA in Chrome talking to Termux over loopback — chosen.** `getUserMedia`
requires a secure context, and `http://localhost` and `http://127.0.0.1` qualify
as secure origins. So serving the page from a tiny HTTP server inside Termux
buys a full real-time camera stream with no Android development at all.

The side effect is the best part: **the development environment is the phone.**
Edit in Termux over a Bluetooth keyboard, refresh Chrome. There is no build step
to run and no laptop in the loop.

## Frame timing

`requestVideoFrameCallback` where the browser has it, `requestAnimationFrame`
otherwise. This matters more than it looks. rVFC reports the presentation time
of each *actual camera frame*, so:

- the sample rate measured is the sensor's, not the compositor's
- the same frame is never sampled twice on a 60 Hz display fed by a 30 fps camera
- the Nyquist check is against a real number

Everything downstream in the DSP inherits its accuracy from this one choice.

## The two algorithms

Both live in `web/js/` as pure functions with no DOM access and no imports,
which is what makes them testable under Node against synthetic inputs with known
ground truth. That constraint was worth keeping.

### Temporal consensus (`consensus.js`)

1. Tokenise each frame's OCR output, with explicit `"\n"` tokens. Line breaks
   are load-bearing: they anchor the alignment so a word on line 4 cannot be
   matched against a similar word on line 5.
2. Pick an anchor frame, leaning *long* — glare removes tokens far more often
   than it invents them, so a frame near the top of the length distribution is
   the most complete skeleton. Overshooting is cheap; a short anchor silently
   deletes text.
3. Align every other frame to the anchor with Needleman–Wunsch, similarity from
   normalised edit distance. Alignment must happen before voting: frames do not
   produce the same token count, and voting by raw index would compare unrelated
   tokens and manufacture disagreement.
4. Vote per column. Exact agreement is the common case. Otherwise drop to
   character-level voting against the modal-length candidate, weighted by the
   recogniser's own per-word confidence — a low-confidence frame is weaker
   evidence, never zero evidence.
5. Recover insertions: tokens other frames read that the anchor missed are voted
   back in, but only with a clear majority. Inventing text is the one failure
   this tool cannot afford.

**Token agreement is the weakest character's share, not the mean.** A mean hides
exactly what the feature exists to surface — one contested glyph in an otherwise
clean token, averaged against nineteen unanimous ones, disappears.

### Blink decoding (`signal.js`)

1. Remove the ambient baseline with a rolling low percentile over a long-ish
   window. Not a median: inside a burst of flashes a median rises with them and
   flattens the burst, destroying the grouped codes.
2. Threshold with Otsu, taking the **midpoint of the argmax plateau**. A clean
   two-level signal leaves an empty gap between clusters where every threshold
   scores identically; taking the first parks it against the top of the
   off-cluster, where noise crosses it constantly and one pulse reads as three.
3. Apply a Schmitt trigger rather than a bare threshold, for the same reason.
4. Segment into runs, discarding the first and last — they are truncated by when
   capture started and stopped, so their durations measure nothing.
5. Detect grouping from the gap distribution, requiring a real separation and a
   recurring long gap. A ratio test alone is not enough: at 30 fps an off-time
   of one frame and one of two frames differ by a factor of two purely from
   sampling, which would render a plain 10 Hz blink as groups of four.
6. Find the shortest repeating cycle in the group counts, so `[3,2,3,2,3,2]`
   reports as `[3,2]`.
7. Name the colour from the **difference** between lit and unlit samples. Using
   the lit colour alone reads the room as much as the LED.

**Deciding "is this blinking at all" needs a statistic independent of rate.**
Spread about the median fails at a 50% duty cycle, where it measures amplitude
rather than noise. Differences between consecutive frames fail near Nyquist,
where consecutive frames are usually in *different* states. Both mistake signal
for noise at opposite ends of the range. What survives is the separation between
the two clusters relative to the spread within them — Fisher's criterion, which
depends on the shape of the distribution and not at all on sample order.

**Duty cycle comes from the proportion of frames in each state**, not from the
ratio of two medians. At 30 fps a 50 ms pulse is one or two frames long and its
median is whichever occurred more often — a coin flip that lands the duty cycle
anywhere from 0.17 to 0.66.

## Honest degradation

Two answer paths, and the UI always names which one spoke.

`server/fallback.py` is a rule engine over the structural trace parse. It exists
for the case where `llama-server` is not up, it answers in milliseconds, and it
is shown *immediately* while the model is still reading its context — so the
screen is never empty, and the card upgrades in place when the model finishes.

Every result carries `engine: "model"` or `engine: "rules"` and the interface
prints it. A tool that silently falls back and lets you believe a model answered
has lied about its own confidence.

`server/jsonish.py` exists because a 1.5B model at Q4 follows a JSON instruction
*most* of the time. It repairs code fences, trailing commas, single quotes and
unterminated objects — and reports every repair it applied rather than hiding it.

## The offline guarantee

Layered, because the counter alone is only evidence and the CSP alone is only a
promise.

| Layer | Mechanism |
|---|---|
| Server binding | loopback interface only |
| Response headers | CSP pinning `connect-src` to `'self'` on every response |
| Page runtime | `fetch`, XHR, WebSocket, EventSource, `sendBeacon` wrapped; non-same-origin refused |
| Model client | non-loopback endpoints raise before a socket opens |
| Verification | live `ss -tn` socket table, filtered to established non-loopback |

The model client's refusal is what makes the claim structural rather than
observational: the external request count is zero *by construction*.

## Dependencies

None, deliberately, on both sides.

The Python server is standard library only — including a YAML subset parser
(`yamlmini.py`) and a complete QR encoder (`qr.py`), because requiring a
`pip install` on a phone with no network is a poor trade. The frontend is
vanilla ES modules
with no build step. Tesseract's engine and English model are **committed to the
repository** rather than fetched, because a fresh clone has to work with the
radios off.

The two things this costs: ~15 MB of vendored binary in git, and a QR encoder
that had to be validated against a reference implementation rather than trusted.
Both were worth it.
