# Contributing

The most valuable thing you can add is **a device profile**.

NETRA's decoder is generic — it will measure any blinking LED and produce a
pattern descriptor. What it cannot do is know what your router means by two
amber flashes every two seconds. That knowledge exists, scattered across
thousands of vendor PDFs, and none of it is machine-readable. One YAML file per
device is the whole scaling story.

---

## Adding your device

### 1. Point NETRA at it and write down what it says

Run signal mode against the LED. Even with no matching profile you get a
descriptor:

```
3-then-2-fast-red / pause-500ms / repeat
```

That is your `groups: [3, 2]`, roughly 500 ms between groups, red.

You can also do this without the app:

```bash
python3 netra.py match '{"color":"red","kind":"grouped","groups":[3,2],"gap_ms":500}'
```

### 2. Find what the vendor says it means

The manual, a support page, a service bulletin, a firmware source file. **Write
down where you found it** — the `source` field is required, and a test enforces
that every profile has one. A profile without a citation is folklore.

### 3. Write the file

Create `profiles/<vendor>-<device>.yaml`:

```yaml
id: acme-router-9000            # unique, kebab-case, matches the filename
name: Acme Router 9000
vendor: Acme
category: networking
source: "Acme Router 9000 service manual, table 4-2 (LED indicators)"
source_verified: true
led:
  label: Status LED
  location: Front panel, right of the power jack
  colors: [red, green]
notes: >
  Anything someone reading a match should know. Shown in the interface and
  passed to the model as device context.

patterns:
  - state: no-wan-link          # short, kebab-case, unique within the device
    severity: critical          # critical | warning | info | ok | progress
    summary: No WAN link — 2 red flashes every 2 seconds
    match:
      color: red
      kind: grouped
      groups: [2]
      gap_ms: [1500, 2600]
    action: |
      Concrete, ordered steps. This is what a tired person reads at 2am, so
      lead with the cause that is actually most common rather than the most
      interesting one.
```

### 4. Check it

```bash
python3 netra.py profiles                    # lists the pack; fails loudly on a bad file
python3 netra.py match '{"color":"red","kind":"grouped","groups":[2],"gap_ms":2000}'
python3 -m unittest discover -s tests
```

There is a test that feeds every documented pattern back in as an ideal
observation and requires it to match its own device. If your pattern collides
with an existing one, that test will tell you.

### 5. Optional but appreciated: add it to the blink target

`web/tools/patterns.js` drives a page that emits patterns on screen with exact
timings, so people can test the decoder without owning the hardware. Adding
yours there means the test suite verifies it decodes correctly forever after.

---

## Match fields

Declare only the fields the documentation actually pins down. Numeric fields
take either a point value or a `[low, high]` window.

| Field | Meaning | Example |
|---|---|---|
| `color` | LED colour, a list of acceptable ones, or `any` | `red`, `[red, amber]` |
| `kind` | `repeating`, `grouped`, `solid`, `off`, `irregular` | `grouped` |
| `groups` | Pulses per group, in order | `[3, 2]` |
| `frequency_hz` | Blink rate | `[2.4, 3.6]` |
| `duty` | Fraction of the period lit, 0–1 | `[0.15, 0.65]` |
| `gap_ms` | Pause between groups | `[380, 700]` |
| `period_ms` | One full cycle | `[300, 420]` |

## Two things worth knowing before you write a pattern

**Groups of exactly one flash are not distinguishable.** A vendor code written
as "1 / 1 / 1" has no short gaps at all, so it is indistinguishable from a
single group of three. That is a property of the signal, not a limitation of
the decoder. Write the group vector that is actually *observable* and keep the
vendor's notation in the `summary`. `profiles/digi-transport.yaml` does this
and explains why.

**Do not pad the pack to avoid the unknown path.** When nothing matches, NETRA
shows the measured descriptor and says plainly that it does not know. That is
a good outcome. A speculative profile that produces a confident wrong device
name is much worse than no profile, and it is hard to detect afterwards.

---

## Other contributions

**Bug reports** are most useful with the pattern descriptor or the consensus
output attached — both are visible in the interface and both are plain text.

**Real-capture validation** is the biggest open gap in this project. Every
accuracy figure in the README comes from synthetic input; nothing has been
validated against physical hardware through a real lens.
`docs/CAPTURE-GUIDE.md` explains how to build a labelled corpus. Results,
positive or negative, are genuinely wanted — including results that show the
consensus approach not helping.

**Code.** No build step, no dependencies, and it should stay that way. The
Python server is standard library only; the frontend is vanilla ES modules.
Run both suites before opening a pull request:

```bash
python3 -m unittest discover -s tests
node tests/js/run.mjs
```

If you add a third-party component, add it to `THIRD-PARTY-LICENSES.md` in the
same commit.
