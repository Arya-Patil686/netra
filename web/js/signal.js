/**
 * Temporal signal decoding: reading a blink pattern off a status LED.
 *
 * The same thesis as consensus OCR, applied to a different signal. Lock a
 * region of interest on a status LED, take its mean colour once per frame, and
 * what you have is a 1-D time series. From there it is classical DSP: detrend,
 * threshold with hysteresis, segment into pulses and gaps, count pulses per
 * group, and normalise into a canonical pattern descriptor.
 *
 * A still image contains zero bits of this information. Not "less" — zero.
 * That is what makes "impossible for a laptop, impossible for Lens" a literal
 * statement about information content rather than a marketing line.
 *
 * Capture is 30 fps, so the Nyquist limit is 15 Hz. The fastest documented
 * blink code in the wild is 10 Hz (Digital Check's "Very Fast Blink"), which
 * leaves real but finite headroom — so the decoder measures its own sample
 * rate and refuses to report a frequency it cannot support.
 *
 * Pure functions, no DOM. tests/js/ drives it with synthetic signals whose
 * ground truth is known exactly.
 */

/** Below this fraction of the sample rate a frequency estimate is trustworthy. */
export const NYQUIST_SAFETY = 0.4;

/** A gap this many times the typical off-time delimits a group of pulses. */
export const GROUP_GAP_RATIO = 1.8;

/**
 * @typedef {{t: number, r: number, g: number, b: number}} Sample
 */

/**
 * Decode a captured ROI time series into a pattern descriptor.
 *
 * @param {Sample[]} samples  mean ROI colour per frame, t in milliseconds
 * @returns {object} descriptor consumed by the profile matcher
 */
export function decode(samples) {
  const clean = (samples || []).filter(
    (s) => s && Number.isFinite(s.t) && Number.isFinite(s.r) && Number.isFinite(s.g) && Number.isFinite(s.b),
  );
  if (clean.length < 8) {
    return failure("too few frames to decode — hold steady for at least a second", clean.length);
  }

  const duration = clean[clean.length - 1].t - clean[0].t;
  const fps = duration > 0 ? ((clean.length - 1) / duration) * 1000 : 0;
  const luma = clean.map((s) => 0.2126 * s.r + 0.7152 * s.g + 0.0722 * s.b);

  // Remove the ambient baseline before thresholding. Auto-exposure hunts, the
  // hand drifts, and the ambient level walks over a multi-second capture.
  //
  // The baseline is a low percentile over a long window, not a median over a
  // short one. A median tracks whichever state the LED spends most of its time
  // in, so inside a burst of flashes it rises with them and the burst flattens
  // out — precisely destroying the grouped codes this has to read. The 15th
  // percentile follows the dark floor instead, and a window of a couple of
  // seconds is slow enough to sit still across one pattern cycle while still
  // following genuine exposure drift.
  // The window only has to be locally self-consistent, not land exactly on the
  // dark level: Otsu finds the split afterwards either way. So it is sized by
  // how fast auto-exposure drifts rather than by the pattern period, and a
  // quarter-percentile over a shorter window beats a lower one over a longer
  // window, which carries its own drift range into the estimate.
  const baselineWindow = Math.max(9, Math.min(clean.length, Math.round(fps * 1.2))) | 1;
  const trend = movingPercentile(luma, baselineWindow, 0.25);
  const detrended = luma.map((value, i) => value - trend[i]);

  // Deciding "is this blinking at all" needs a statistic that does not depend
  // on the blink rate. Spread about the median fails at a 50% duty cycle, where
  // it measures the amplitude rather than the noise; differences between
  // consecutive frames fail near Nyquist, where consecutive frames are usually
  // in *different* states. Both mistake the signal for noise, at opposite ends
  // of the range this tool has to cover.
  //
  // What separates a blinking LED from a steady one at any rate is that its
  // samples form two well-separated clusters. So split at the Otsu threshold
  // and measure the distance between the clusters against the spread within
  // them — Fisher's criterion, which cares about the shape of the distribution
  // and not at all about the order the samples arrived in.
  const threshold = otsuThreshold(detrended);
  const { amplitude, separation, spread } = classStats(detrended, threshold);
  const contrast = amplitude;
  const snr = separation;

  // No modulation: the LED is on solidly, off, or the ROI missed it.
  if (amplitude < 6 || separation < 4) {
    const mean = average(luma);
    const kind = mean > 60 ? "solid" : "off";
    return {
      ...base(clean, fps, duration),
      kind,
      color: kind === "solid" ? classifyColor(meanColor(clean), meanColor([])) : "none",
      canonical: kind === "solid" ? "solid" : "off",
      confidence: round(Math.min(0.9, 0.4 + snr / 12), 3),
      notes: [
        kind === "solid"
          ? "steady light, no temporal pattern present"
          : "no light detected in the region of interest",
        ...(kind === "solid"
          ? [
              `a light blinking faster than ${(fps * 0.5).toFixed(0)} Hz cannot be distinguished ` +
                `from a steady one at ${fps.toFixed(0)} fps — if you can see it flicker, the capture cannot`,
            ]
          : []),
      ],
    };
  }

  const states = hysteresisThreshold(detrended, threshold, Math.max(amplitude * 0.15, spread * 0.8));
  const runs = toRuns(states, clean.map((s) => s.t));

  // The first and last runs are cut off by when capture started and stopped,
  // so their durations are not measurements of anything.
  const interior = runs.length >= 3 ? runs.slice(1, -1) : runs;
  const onRuns = interior.filter((r) => r.state === 1);
  const offRuns = interior.filter((r) => r.state === 0);

  if (onRuns.length < 2) {
    return {
      ...base(clean, fps, duration),
      kind: "irregular",
      color: classifyColor(meanColor(pick(clean, states, 1)), meanColor(pick(clean, states, 0))),
      canonical: "single transition observed",
      confidence: 0.25,
      notes: ["only one pulse fell inside the capture window — hold the camera longer"],
    };
  }

  const onColor = meanColor(pick(clean, states, 1));
  const offColor = meanColor(pick(clean, states, 0));
  const color = classifyColor(onColor, offColor);

  const grouping = detectGroups(onRuns, offRuns, fps > 0 ? 1000 / fps : 0);
  // Sub-frame debias. A run is measured from the first frame that saw the LED
  // lit to the first that saw it dark, so both edges are rounded up to the next
  // sample and every on-time reads about half a frame long — which at 30 fps is
  // 17 ms, enough to push a 50 ms pulse's duty cycle from 0.50 to 0.66 and out
  // of a documented window. The error is equal and opposite on the off-time, so
  // the period is unaffected and only the duty cycle needs correcting.
  const frameInterval = fps > 0 ? 1000 / fps : 0;
  const rawOn = median(onRuns.map((r) => r.duration));
  const rawOff = median(grouping.intraGaps.length ? grouping.intraGaps : offRuns.map((r) => r.duration));
  const onMedian = Math.max(frameInterval * 0.5, rawOn - frameInterval * 0.5);
  const offMedian = Math.max(frameInterval * 0.5, rawOff + frameInterval * 0.5);
  const period = rawOn + rawOff;

  // Duty from the proportion of frames in each state rather than from the
  // ratio of the two medians. With a 50 ms pulse at 30 fps a run is one or two
  // frames long and its median is whichever of those happened to occur more
  // often — a coin flip that lands the duty cycle anywhere from 0.17 to 0.66.
  // Counting frames averages the quantisation away across the whole capture.
  // Long inter-group gaps are excluded so a grouped code reports the duty of
  // its pulses rather than of the pause.
  const gapCutoff = grouping.grouped ? (rawOff + grouping.gap) / 2 : Infinity;
  let onFrames = 0;
  let offFrames = 0;
  for (const run of interior) {
    if (run.state === 1) onFrames += run.frames;
    else if (run.duration <= gapCutoff) offFrames += run.frames;
  }
  const frequency = period > 0 ? 1000 / period : 0;
  const duty = onFrames + offFrames > 0 ? onFrames / (onFrames + offFrames) : 0;

  const periods = [];
  for (let i = 0; i < onRuns.length - 1; i += 1) {
    periods.push(onRuns[i + 1].start - onRuns[i].start);
  }
  const jitter = periods.length ? coefficientOfVariation(periods) : 1;

  const notes = [];
  const nyquistLimit = fps * NYQUIST_SAFETY;
  if (frequency > nyquistLimit) {
    notes.push(
      `measured ${frequency.toFixed(1)} Hz against a ${fps.toFixed(0)} fps capture — above the ` +
        `${nyquistLimit.toFixed(1)} Hz this sample rate can resolve, so the rate may be aliased`,
    );
  } else if (frequency > fps * 0.25) {
    // Undersampling does not fail loudly; it returns a clean, plausible, wrong
    // number. A true rate of (fps − f) folds down to exactly the f measured
    // here, and nothing in the samples can distinguish the two. Saying so is
    // the difference between a measurement and a guess.
    notes.push(
      `${frequency.toFixed(1)} Hz measured at ${fps.toFixed(0)} fps — a true rate of ` +
        `${(fps - frequency).toFixed(1)} Hz would alias to this same reading, so treat the ` +
        `rate as one of two possibilities`,
    );
  }
  if (snr < 4) notes.push("low contrast between on and off — move closer or shade the LED");
  if (jitter > 0.35 && !grouping.grouped) notes.push("timing is irregular; this may not be a fixed code");

  const kind = grouping.grouped ? "grouped" : jitter > 0.45 ? "irregular" : "repeating";
  const descriptor = {
    ...base(clean, fps, duration),
    kind,
    color,
    frequency_hz: round(frequency, 2),
    period_ms: Math.round(period),
    duty: round(duty, 3),
    pulse_count: onRuns.length,
    on_ms: Math.round(onMedian),
    off_ms: Math.round(offMedian),
    snr: round(snr, 1),
    jitter: round(jitter, 3),
    notes,
  };
  if (grouping.grouped) {
    descriptor.groups = grouping.groups;
    descriptor.gap_ms = Math.round(grouping.gap);
    descriptor.repetitions = grouping.repetitions;
  }
  descriptor.confidence = scoreConfidence({ snr, jitter, cycles: onRuns.length, frequency, fps, grouping });
  descriptor.canonical = canonicalString(descriptor);
  descriptor.series = summariseSeries(clean, detrended, states);
  return descriptor;
}

// --- grouping ---------------------------------------------------------------

/**
 * Decide whether the pulses fall into repeating groups, and if so, how many
 * pulses each group holds.
 *
 * Vendors encode counts this way — three flashes, pause, two flashes — so the
 * gap distribution is bimodal: short gaps inside a group, long gaps between
 * them. Split on the largest ratio step in the sorted gaps and require a clear
 * separation before claiming grouping, because forcing a group structure onto
 * a plain repeating blink would invent a code that is not there.
 */
export function detectGroups(onRuns, offRuns, frameInterval = 0) {
  const gaps = offRuns.map((r) => r.duration).filter((d) => d > 0);
  if (gaps.length < 3) {
    return { grouped: false, intraGaps: gaps, groups: [], gap: 0, repetitions: 0 };
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  let splitIndex = -1;
  let bestRatio = GROUP_GAP_RATIO;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const ratio = sorted[i + 1] / Math.max(sorted[i], 1);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      splitIndex = i;
    }
  }
  if (splitIndex < 0) {
    return { grouped: false, intraGaps: gaps, groups: [], gap: 0, repetitions: 0 };
  }

  // A ratio alone is not enough. At 30 fps an off-time of one frame and one of
  // two frames differ by a factor of two purely from sampling, so a plain 10 Hz
  // blink would present as groups of four. Demand that the split also exceed
  // the quantisation floor, and that the long gap recur — one long gap is where
  // the capture happened to start, not evidence of a code.
  const separation = sorted[splitIndex + 1] - sorted[splitIndex];
  if (separation < frameInterval * 2.5) {
    return { grouped: false, intraGaps: gaps, groups: [], gap: 0, repetitions: 0 };
  }

  const boundary = (sorted[splitIndex] + sorted[splitIndex + 1]) / 2;
  const intraGaps = gaps.filter((g) => g <= boundary);
  const longGaps = gaps.filter((g) => g > boundary);
  if (longGaps.length < 2 && !(longGaps.length === 1 && intraGaps.length >= 2)) {
    return { grouped: false, intraGaps: gaps, groups: [], gap: 0, repetitions: 0 };
  }

  // Walk the pulse train, breaking a group at every long gap.
  const counts = [];
  let current = 1;
  for (let i = 0; i < offRuns.length; i += 1) {
    const gap = offRuns[i].duration;
    const nextPulseExists = i + 1 < onRuns.length;
    if (gap > boundary) {
      counts.push(current);
      current = nextPulseExists ? 1 : 0;
    } else if (nextPulseExists) {
      current += 1;
    }
  }
  if (current > 0) counts.push(current);

  const complete = counts.length >= 3 ? counts.slice(0, -1) : counts;
  const groups = modalCycle(complete);
  return {
    grouped: groups.length > 0,
    groups,
    gap: median(longGaps),
    intraGaps: intraGaps.length ? intraGaps : gaps,
    repetitions: groups.length ? Math.floor(complete.length / groups.length) : 0,
    observedCounts: complete,
  };
}

/**
 * Find the repeating cycle in a sequence of group counts.
 *
 * ESP32-CAM's "3 blinks, pause, 2 blinks" arrives as [3,2,3,2,3,2]; the code is
 * [3,2], not the whole observation. Try each cycle length and take the shortest
 * that explains the sequence, falling back to the modal single count.
 */
export function modalCycle(counts) {
  const clean = counts.filter((c) => c > 0);
  if (!clean.length) return [];
  if (clean.length === 1) return [clean[0]];

  // Cycle lengths up to the full observation: when only one repetition fell
  // inside the capture window, the code is the whole sequence. Shortest first,
  // so [3,3,3] resolves to [3] rather than to itself.
  for (let length = 1; length <= clean.length; length += 1) {
    const candidate = clean.slice(0, length);
    let matches = 0;
    let compared = 0;
    for (let i = 0; i < clean.length; i += 1) {
      compared += 1;
      if (clean[i] === candidate[i % length]) matches += 1;
    }
    if (matches / compared >= 0.8) return candidate;
  }

  const frequencies = new Map();
  for (const count of clean) frequencies.set(count, (frequencies.get(count) || 0) + 1);
  const [best] = [...frequencies.entries()].sort((a, b) => b[1] - a[1])[0];
  return [best];
}

// --- thresholding -----------------------------------------------------------

/** Otsu's method: the threshold that minimises intra-class variance. */
export function otsuThreshold(values) {
  // Histogram over a robust range. A single outlier frame — a hand shadow, an
  // autofocus hunt — otherwise stretches the axis and squeezes both real
  // clusters into a handful of bins.
  const sorted = [...values].sort((a, b) => a - b);
  const min = sorted[Math.floor(sorted.length * 0.01)];
  const max = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.99))];
  if (max - min < 1e-9) return min;
  const bins = 64;
  const histogram = new Array(bins).fill(0);
  for (const value of values) {
    const scaled = Math.floor(((value - min) / (max - min)) * bins);
    histogram[Math.max(0, Math.min(bins - 1, scaled))] += 1;
  }
  const total = values.length;
  let sum = 0;
  for (let i = 0; i < bins; i += 1) sum += i * histogram[i];

  let sumBackground = 0;
  let weightBackground = 0;
  let bestVariance = -1;
  let firstBestBin = 0;
  let lastBestBin = 0;
  for (let i = 0; i < bins; i += 1) {
    weightBackground += histogram[i];
    if (weightBackground === 0) continue;
    const weightForeground = total - weightBackground;
    if (weightForeground === 0) break;
    sumBackground += i * histogram[i];
    const meanBackground = sumBackground / weightBackground;
    const meanForeground = (sum - sumBackground) / weightForeground;
    const variance = weightBackground * weightForeground *
      (meanBackground - meanForeground) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      firstBestBin = i;
      lastBestBin = i;
    } else if (variance === bestVariance) {
      lastBestBin = i;
    }
  }
  // A clean two-level signal leaves an empty gap between its clusters, and
  // every threshold inside that gap scores identically. Taking the first such
  // bin would park the threshold hard against the top of the off-cluster,
  // where sensor noise crosses it constantly and one pulse reads as three.
  // The midpoint of the plateau sits in the middle of the gap instead.
  const bestBin = (firstBestBin + lastBestBin) / 2;
  return min + ((bestBin + 0.5) / bins) * (max - min);
}

/**
 * Schmitt trigger. A single threshold chatters on every sample that lands near
 * it, which turns one pulse into three and destroys the pulse count — the one
 * number the whole decode depends on.
 */
export function hysteresisThreshold(values, threshold, margin) {
  const high = threshold + margin;
  const low = threshold - margin;
  const states = new Array(values.length);
  let state = values[0] > threshold ? 1 : 0;
  for (let i = 0; i < values.length; i += 1) {
    if (state === 0 && values[i] > high) state = 1;
    else if (state === 1 && values[i] < low) state = 0;
    states[i] = state;
  }
  return states;
}

/** Contiguous same-state runs with real timestamps. */
export function toRuns(states, times) {
  const runs = [];
  let start = 0;
  for (let i = 1; i <= states.length; i += 1) {
    if (i === states.length || states[i] !== states[start]) {
      const startTime = times[start];
      const endTime = i < times.length ? times[i] : times[times.length - 1];
      runs.push({
        state: states[start],
        start: startTime,
        end: endTime,
        duration: endTime - startTime,
        frames: i - start,
      });
      start = i;
    }
  }
  return runs;
}

// --- colour -----------------------------------------------------------------

/**
 * Name the LED's colour from the difference between its lit and unlit samples.
 *
 * Using the lit colour alone reads the ambient light as much as the LED — a red
 * LED under warm office lighting and an amber one under daylight measure almost
 * the same. Subtracting the off-state cancels the ambient and leaves the LED's
 * own emission.
 */
export function classifyColor(onColor, offColor) {
  const r = Math.max(0, onColor.r - (offColor.r || 0));
  const g = Math.max(0, onColor.g - (offColor.g || 0));
  const b = Math.max(0, onColor.b - (offColor.b || 0));
  const max = Math.max(r, g, b);
  if (max < 6) return "unknown";

  const total = r + g + b || 1;
  const [rn, gn, bn] = [r / total, g / total, b / total];
  const saturation = (max - Math.min(r, g, b)) / max;
  if (saturation < 0.22) return "white";
  if (rn > 0.5 && gn < 0.32 && bn < 0.3) return "red";
  if (gn > 0.45 && rn < 0.38) return bn > 0.3 ? "cyan" : "green";
  if (bn > 0.45) return rn > 0.3 ? "magenta" : "blue";
  if (rn > 0.38 && gn > 0.3 && bn < 0.25) return rn - gn > 0.14 ? "orange" : "amber";
  if (rn > 0.4 && gn > 0.4) return "yellow";
  return "unknown";
}

// --- confidence and presentation -------------------------------------------

function scoreConfidence({ snr, jitter, cycles, frequency, fps, grouping }) {
  // Four independent ways this decode can be wrong. Combined as a weighted
  // geometric mean so that any one of them being bad drags the result down —
  // an arithmetic mean would let strong contrast paper over a capture that saw
  // two and a half cycles — while a clean capture still scores like one, which
  // a plain product of four sub-scores never does.
  const contrast = clamp((snr - 2.5) / 9, 0.02, 1);
  const stability = clamp(1 - jitter / (grouping.grouped ? 0.9 : 0.5), 0.02, 1);
  const evidence = clamp((cycles - 1.5) / 6, 0.02, 1);
  const sampling = fps > 0 ? clamp(1 - frequency / (fps * NYQUIST_SAFETY), 0.05, 1) : 0.2;
  const score = contrast ** 0.32 * stability ** 0.26 * evidence ** 0.2 * sampling ** 0.22;
  return round(clamp(score, 0, 0.98), 3);
}

/**
 * The human-readable pattern name, e.g. `3-fast-red / pause-500ms / repeat`.
 * This string is what a person types into a vendor PDF search, so it is worth
 * showing even when — especially when — no profile matched.
 */
export function canonicalString(descriptor) {
  const color = descriptor.color && descriptor.color !== "unknown" ? descriptor.color : "";
  if (descriptor.kind === "solid") return `solid-${color || "light"}`;
  if (descriptor.kind === "off") return "off";
  const speed = speedWord(descriptor.frequency_hz);
  if (descriptor.kind === "grouped" && descriptor.groups?.length) {
    const groups = descriptor.groups.join("-then-");
    return `${groups}-${speed}${color ? `-${color}` : ""} / pause-${roundTo(descriptor.gap_ms, 50)}ms / repeat`;
  }
  return `${speed}-${color || "blink"} / ${descriptor.frequency_hz}Hz / duty-${Math.round(descriptor.duty * 100)}%`;
}

function speedWord(frequency) {
  if (frequency >= 8) return "very-fast";
  if (frequency >= 3.5) return "fast";
  if (frequency >= 1.5) return "medium";
  if (frequency >= 0.7) return "slow";
  return "very-slow";
}

function summariseSeries(samples, detrended, states) {
  // A capped, plottable version of the signal for the waveform in the UI.
  const limit = 220;
  const step = Math.max(1, Math.ceil(samples.length / limit));
  const points = [];
  for (let i = 0; i < samples.length; i += step) {
    points.push({
      t: Math.round(samples[i].t - samples[0].t),
      v: round(detrended[i], 2),
      s: states[i],
    });
  }
  const values = points.map((p) => p.v);
  return { points, min: Math.min(...values), max: Math.max(...values) };
}

function base(samples, fps, duration) {
  return {
    samples: samples.length,
    fps: round(fps, 1),
    duration_ms: Math.round(duration),
    decoded_at: Date.now(),
  };
}

function failure(reason, sampleCount) {
  return {
    kind: "irregular",
    color: "unknown",
    canonical: "undecodable",
    confidence: 0,
    samples: sampleCount,
    fps: 0,
    notes: [reason],
    failed: true,
  };
}

// --- small numeric helpers --------------------------------------------------

/** Rolling percentile — the baseline estimator, and `movingMedian` at p=0.5. */
export function movingPercentile(values, window, percentile) {
  const half = Math.floor(window / 2);
  const out = new Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    const from = Math.max(0, i - half);
    const to = Math.min(values.length, i + half + 1);
    const slice = values.slice(from, to).sort((a, b) => a - b);
    const position = Math.min(slice.length - 1, Math.max(0, Math.round(percentile * (slice.length - 1))));
    out[i] = slice[position];
  }
  return out;
}

export function movingMedian(values, window) {
  const half = Math.floor(window / 2);
  const out = new Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    const from = Math.max(0, i - half);
    const to = Math.min(values.length, i + half + 1);
    out[i] = median(values.slice(from, to));
  }
  return out;
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Split at `threshold` and describe the two clusters: how far apart their means
 * are (`amplitude`), the pooled within-cluster standard deviation (`spread`),
 * and their ratio (`separation`, Fisher's criterion).
 */
export function classStats(values, threshold) {
  const low = values.filter((v) => v <= threshold);
  const high = values.filter((v) => v > threshold);
  if (!low.length || !high.length) {
    return { amplitude: 0, separation: 0, spread: 0, lowMean: 0, highMean: 0 };
  }
  const lowMean = average(low);
  const highMean = average(high);
  const pooledVariance =
    (low.reduce((sum, v) => sum + (v - lowMean) ** 2, 0) +
      high.reduce((sum, v) => sum + (v - highMean) ** 2, 0)) /
    Math.max(1, values.length - 2);
  const spread = Math.sqrt(pooledVariance);
  const amplitude = highMean - lowMean;
  return {
    amplitude,
    spread,
    separation: spread > 1e-6 ? amplitude / spread : amplitude > 0 ? 99 : 0,
    lowMean,
    highMean,
  };
}

function coefficientOfVariation(values) {
  const mean = average(values);
  if (!mean) return 1;
  const variance = average(values.map((v) => (v - mean) ** 2));
  return Math.sqrt(variance) / Math.abs(mean);
}

function average(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

function pick(samples, states, wanted) {
  return samples.filter((_, i) => states[i] === wanted);
}

function meanColor(samples) {
  if (!samples.length) return { r: 0, g: 0, b: 0 };
  return {
    r: average(samples.map((s) => s.r)),
    g: average(samples.map((s) => s.g)),
    b: average(samples.map((s) => s.b)),
  };
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function round(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function roundTo(value, step) {
  return Math.round(value / step) * step;
}
