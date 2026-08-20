/**
 * Temporal consensus OCR.
 *
 * A photograph of a screen is the worst case for OCR: moiré from beating the
 * pixel grid, specular glare, keystone from the angle, rolling-shutter banding.
 * One frame gives one noisy sample and no way to know which characters are
 * wrong.
 *
 * The insight is that the errors are largely uncorrelated across frames. Your
 * hand moves, so glare moves; sub-pixel translation shifts the moiré; the
 * rolling shutter lands on different rows. Recognise a burst, vote per
 * character position, and the true character is the modal one — while the
 * positions where frames disagreed are exactly the characters worth flagging.
 *
 * That second half is the point. This does not just improve accuracy, it
 * produces calibrated confidence: "17 of 20 frames agree" is a claim the UI
 * can show and a user can act on. Silently guessing wrong is what kills trust
 * in these tools.
 *
 * Pure functions, no DOM, no imports — so the whole thing runs under node in
 * tests/js/ against synthetic frame sets with known corruption.
 */

const LINE_BREAK = "\n";

/** Tokens below this cross-frame agreement are flagged for tap-to-correct. */
export const UNCERTAIN_BELOW = 0.7;

/**
 * @typedef {{text: string, confidence?: number}} FrameWord
 * @typedef {{words: FrameWord[], meanConfidence?: number}} FrameResult
 */

/**
 * Fuse per-frame OCR results into one consensus string with per-token evidence.
 *
 * @param {FrameResult[]} frames  one entry per captured frame
 * @param {{uncertainBelow?: number, minFrames?: number}} [options]
 */
export function fuseFrames(frames, options = {}) {
  const uncertainBelow = options.uncertainBelow ?? UNCERTAIN_BELOW;
  const usable = (frames || []).filter((f) => f && Array.isArray(f.words) && f.words.length);

  if (!usable.length) {
    return emptyResult(frames ? frames.length : 0);
  }
  if (usable.length === 1) {
    // One frame is a photograph, not a signal. Report it as such rather than
    // claiming agreement with nobody.
    const tokens = usable[0].words.map((word, index) => ({
      text: word.text,
      agreement: 0,
      votes: { [word.text]: 1 },
      frames: 1,
      uncertain: true,
      index,
      singleFrame: true,
    }));
    return {
      text: joinTokens(tokens),
      tokens,
      framesUsed: 1,
      framesTotal: frames.length,
      meanAgreement: 0,
      uncertainTokens: tokens.filter((t) => t.text !== LINE_BREAK),
      degraded: "only one frame produced text — no cross-frame evidence",
    };
  }

  const sequences = usable.map((frame) => toTokenSequence(frame));
  const anchorIndex = pickAnchor(sequences);
  const anchor = sequences[anchorIndex];

  // Column i of `columns` holds every frame's candidate for anchor token i.
  const columns = anchor.map(() => []);
  // Tokens other frames read that the anchor did not. Keyed by the anchor slot
  // they fall after, so a word the anchor lost to glare can be voted back in.
  const insertions = new Map();
  sequences.forEach((sequence, frameIndex) => {
    if (frameIndex === anchorIndex) {
      anchor.forEach((token, i) => columns[i].push(token));
      return;
    }
    const pairs = alignSequences(anchor, sequence, tokenSimilarity);
    let lastAnchor = -1;
    for (const [anchorPos, otherPos] of pairs) {
      if (anchorPos >= 0 && otherPos >= 0) {
        columns[anchorPos].push(sequence[otherPos]);
        lastAnchor = anchorPos;
      } else if (anchorPos >= 0) {
        lastAnchor = anchorPos;
      } else if (otherPos >= 0) {
        const slot = insertions.get(lastAnchor) || [];
        slot.push({ ...sequence[otherPos], frameIndex });
        insertions.set(lastAnchor, slot);
      }
    }
  });

  const tokens = [];
  const recovered = [];
  const dropped = [];
  // A token needs corroboration from a second frame to survive. Insertions
  // already had to clear a majority; anchor columns were exempt, which let a
  // damaged anchor's own artefacts through the one hole in the scheme. With
  // three or more frames to draw on, one frame alone is not evidence.
  const minSupport = usable.length >= 3 ? 2 : 1;
  const emitInsertions = (afterSlot) => {
    const candidates = insertions.get(afterSlot);
    if (!candidates) return;
    for (const group of clusterInsertions(candidates)) {
      // Only reinstate a token a clear majority of frames saw. Anything less is
      // one frame's hallucination, and inventing text is the one failure this
      // tool cannot afford.
      const seenIn = new Set(group.map((t) => t.frameIndex)).size;
      if (seenIn <= usable.length / 2) continue;
      const token = voteToken(group, usable.length, tokens.length);
      token.uncertain = token.text !== LINE_BREAK && token.agreement < uncertainBelow;
      token.recoveredFromFrames = seenIn;
      tokens.push(token);
      recovered.push(token.text);
    }
  };

  emitInsertions(-1);
  columns.forEach((candidates, index) => {
    if (candidates.length) {
      const anchorToken = anchor[index];
      if (candidates.length < minSupport && anchorToken.text !== LINE_BREAK) {
        dropped.push(anchorToken.text);
      } else {
        const token = voteToken(candidates, usable.length, tokens.length);
        token.uncertain = token.text !== LINE_BREAK && token.agreement < uncertainBelow;
        tokens.push(token);
      }
    }
    emitInsertions(index);
  });

  const scored = tokens.filter((t) => t.text !== LINE_BREAK);
  const meanAgreement = scored.length
    ? scored.reduce((sum, t) => sum + t.agreement, 0) / scored.length
    : 0;

  return {
    text: joinTokens(tokens),
    tokens,
    framesUsed: usable.length,
    framesTotal: frames.length,
    meanAgreement: round(meanAgreement, 3),
    uncertainTokens: scored.filter((t) => t.uncertain),
    anchorFrame: anchorIndex,
    recoveredTokens: recovered,
    droppedTokens: dropped,
  };
}

/** Apply a user's tap-to-correct edit and recompute the derived fields. */
export function applyCorrection(result, tokenIndex, replacement) {
  const tokens = result.tokens.map((token, index) =>
    index === tokenIndex
      ? { ...token, text: replacement, agreement: 1, uncertain: false, corrected: true }
      : token,
  );
  const scored = tokens.filter((t) => t.text !== LINE_BREAK);
  return {
    ...result,
    tokens,
    text: joinTokens(tokens),
    uncertainTokens: scored.filter((t) => t.uncertain),
    meanAgreement: scored.length
      ? round(scored.reduce((sum, t) => sum + t.agreement, 0) / scored.length, 3)
      : 0,
    corrections: (result.corrections || 0) + 1,
  };
}

// --- voting -----------------------------------------------------------------

/**
 * Decide one token from every frame's candidate for it.
 *
 * Exact agreement is the common case and is reported directly. Where frames
 * disagree, the vote drops to character level: the candidates are aligned
 * against the modal-length one and each column is decided separately, so a
 * single wrong character does not discard an otherwise-correct reading.
 * Votes are weighted by the recogniser's own per-word confidence — a frame
 * that was unsure counts for less, but still counts.
 */
export function voteToken(candidates, frameCount, index = 0) {
  const votes = new Map();
  for (const candidate of candidates) {
    const weight = confidenceWeight(candidate.confidence);
    votes.set(candidate.text, (votes.get(candidate.text) || 0) + weight);
  }
  const counts = {};
  for (const candidate of candidates) {
    counts[candidate.text] = (counts[candidate.text] || 0) + 1;
  }

  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
  const [topText, topWeight] = ranked[0];
  const totalWeight = [...votes.values()].reduce((a, b) => a + b, 0);
  const exactAgreement = topWeight / totalWeight;

  if (ranked.length === 1 || exactAgreement >= 0.999) {
    return {
      text: topText,
      agreement: round(candidates.length / frameCount, 3),
      votes: counts,
      frames: candidates.length,
      index,
      method: "unanimous",
    };
  }

  const perCharacter = voteCharacters(candidates);
  // The weakest character decides whether the token can be trusted. A mean
  // would hide exactly what this feature exists to surface: one contested
  // glyph inside an otherwise clean token is the character worth flagging,
  // and averaging it against nineteen unanimous ones erases it.
  const weakest = perCharacter.perChar.length ? Math.min(...perCharacter.perChar) : 0;
  // Character voting can reconstruct a string no single frame produced. That is
  // the intended behaviour — it is the modal reading — but it is worth marking,
  // because it means no frame saw this exact token.
  const reconstructed = !counts[perCharacter.text];
  return {
    text: perCharacter.text,
    agreement: round(weakest * (candidates.length / frameCount), 3),
    meanCharAgreement: round(perCharacter.agreement, 3),
    votes: counts,
    frames: candidates.length,
    index,
    method: reconstructed ? "reconstructed" : "character-vote",
    disagreements: perCharacter.disagreements,
    charAgreement: perCharacter.perChar,
  };
}

/** Character-position voting across candidate strings of differing length. */
export function voteCharacters(candidates) {
  const reference = modalLongest(candidates.map((c) => c.text));
  const columns = reference.split("").map((ch) => new Map([[ch, 0]]));

  for (const candidate of candidates) {
    const weight = confidenceWeight(candidate.confidence);
    const pairs = alignSequences(
      reference.split(""),
      candidate.text.split(""),
      (a, b) => (a === b ? 1 : 0),
      -0.6,
    );
    for (const [refPos, otherPos] of pairs) {
      if (refPos < 0) continue;
      const character = otherPos >= 0 ? candidate.text[otherPos] : "";
      const column = columns[refPos];
      column.set(character, (column.get(character) || 0) + weight);
    }
  }

  let text = "";
  const perChar = [];
  const disagreements = [];
  columns.forEach((column, position) => {
    const ranked = [...column.entries()].sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((sum, [, weight]) => sum + weight, 0) || 1;
    const [winner, weight] = ranked[0];
    const share = weight / total;
    if (winner) text += winner;
    perChar.push(round(share, 3));
    if (share < 0.999) {
      disagreements.push({
        position,
        chosen: winner,
        share: round(share, 3),
        alternatives: ranked.slice(1, 4).map(([ch, w]) => ({ char: ch, share: round(w / total, 3) })),
      });
    }
  });

  const agreement = perChar.length ? perChar.reduce((a, b) => a + b, 0) / perChar.length : 0;
  return { text, agreement, perChar, disagreements };
}

// --- sequence alignment -----------------------------------------------------

/**
 * Needleman–Wunsch global alignment, returning index pairs.
 *
 * Frames do not produce the same token count: glare swallows a word, a line
 * wraps differently, the recogniser splits "at" off "index". Voting position
 * by raw index would compare unrelated tokens and manufacture disagreement, so
 * alignment has to happen before any voting does. -1 in either slot marks an
 * insertion or deletion.
 */
export function alignSequences(a, b, similarity, gapPenalty = -0.5) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const score = new Float64Array(rows * cols);
  const back = new Uint8Array(rows * cols); // 1 diagonal, 2 up (gap in b), 3 left

  for (let i = 1; i < rows; i += 1) {
    score[i * cols] = i * gapPenalty;
    back[i * cols] = 2;
  }
  for (let j = 1; j < cols; j += 1) {
    score[j] = j * gapPenalty;
    back[j] = 3;
  }

  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const diagonal = score[(i - 1) * cols + (j - 1)] + similarity(a[i - 1], b[j - 1]);
      const up = score[(i - 1) * cols + j] + gapPenalty;
      const left = score[i * cols + (j - 1)] + gapPenalty;
      let best = diagonal;
      let move = 1;
      if (up > best) { best = up; move = 2; }
      if (left > best) { best = left; move = 3; }
      score[i * cols + j] = best;
      back[i * cols + j] = move;
    }
  }

  const pairs = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 || j > 0) {
    const move = i === 0 ? 3 : j === 0 ? 2 : back[i * cols + j];
    if (move === 1) { pairs.push([i - 1, j - 1]); i -= 1; j -= 1; }
    else if (move === 2) { pairs.push([i - 1, -1]); i -= 1; }
    else { pairs.push([-1, j - 1]); j -= 1; }
  }
  return pairs.reverse();
}

/** Similarity of two tokens in 0..1, from normalised edit distance. */
export function tokenSimilarity(a, b) {
  const left = typeof a === "string" ? a : a.text;
  const right = typeof b === "string" ? b : b.text;
  if (left === right) return 1;
  if (left === LINE_BREAK || right === LINE_BREAK) return -1; // never merge across lines
  const distance = editDistance(left, right);
  const longest = Math.max(left.length, right.length) || 1;
  const similarity = 1 - distance / longest;
  // Below roughly half-identical the tokens are different words, not one word
  // misread, and aligning them would pollute the character vote.
  return similarity < 0.45 ? -0.4 : similarity;
}

export function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = new Uint16Array(b.length + 1);
  let current = new Uint16Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length];
}

// --- helpers ----------------------------------------------------------------

function toTokenSequence(frame) {
  return frame.words
    .map((word) => {
      const raw = String(word.text ?? "");
      // Line breaks are tokens, not whitespace. They anchor the alignment: a
      // word cannot drift across a line boundary into another line's column.
      const text = raw === LINE_BREAK ? LINE_BREAK : raw.trim();
      return {
        text,
        confidence: typeof word.confidence === "number" ? word.confidence : 90,
        bbox: word.bbox,
      };
    })
    .filter((word) => word.text.length > 0);
}

/**
 * The anchor defines the consensus token positions, so it should be the most
 * typical frame rather than the best one: a frame that read more than the
 * others creates columns nobody else can vote in.
 */
function pickAnchor(sequences) {
  // Lean complete. Glare removes text far more often than it invents text, so
  // the frame near the top of the distribution is the best skeleton: a short
  // anchor silently deletes content, which is the failure that matters.
  //
  // Completeness is measured in *characters*, not tokens. Token count is the
  // obvious metric and it is actively wrong here — glare across the middle of a
  // word splits it in two and *raises* the token count, so counting tokens
  // reliably nominates the most damaged frame as the anchor and lets its
  // fragments into the result. Splitting a word barely changes its character
  // count; losing one does.
  const weight = (sequence) =>
    sequence.reduce((sum, word) => sum + (word.text === LINE_BREAK ? 0 : word.text.length), 0);
  const weights = sequences.map(weight).sort((x, y) => x - y);
  const target = weights[Math.min(weights.length - 1, Math.floor(weights.length * 0.75))];

  let bestIndex = 0;
  let bestScore = -Infinity;
  sequences.forEach((sequence, index) => {
    const shortfall = Math.abs(weight(sequence) - target) / Math.max(1, target);
    const confidence = sequence.reduce((sum, w) => sum + (w.confidence || 0), 0) /
      (sequence.length || 1);
    // Among frames of comparable completeness, take the one the recogniser was
    // most sure of — that is the frame least likely to be carrying artefacts.
    const score = confidence / 100 - shortfall * 3;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  });
  return bestIndex;
}

/** Group insertion candidates at one slot into distinct tokens by similarity. */
function clusterInsertions(candidates) {
  const groups = [];
  for (const candidate of candidates) {
    const group = groups.find((g) => tokenSimilarity(g[0].text, candidate.text) > 0.45);
    if (group) group.push(candidate);
    else groups.push([candidate]);
  }
  return groups;
}

function modalLongest(strings) {
  const counts = new Map();
  for (const value of strings) counts.set(value, (counts.get(value) || 0) + 1);
  let best = strings[0];
  let bestCount = -1;
  for (const [value, count] of counts) {
    if (count > bestCount || (count === bestCount && value.length > best.length)) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Tesseract reports 0–100 per word. Map it to a vote weight that never reaches
 * zero: a low-confidence frame is evidence, just weaker evidence, and zeroing
 * it would let two confident frames outvote fifteen unsure ones that agree.
 */
function confidenceWeight(confidence) {
  const value = typeof confidence === "number" ? confidence : 90;
  return 0.35 + 0.65 * Math.max(0, Math.min(100, value)) / 100;
}

function joinTokens(tokens) {
  let out = "";
  tokens.forEach((token, index) => {
    if (token.text === LINE_BREAK) {
      out += "\n";
      return;
    }
    const previous = tokens[index - 1];
    if (index > 0 && previous && previous.text !== LINE_BREAK) out += " ";
    out += token.text;
  });
  return out.trim();
}

function emptyResult(framesTotal) {
  return {
    text: "",
    tokens: [],
    framesUsed: 0,
    framesTotal,
    meanAgreement: 0,
    uncertainTokens: [],
    degraded: "no frame produced any text",
  };
}

function round(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

export const __testing = { toTokenSequence, pickAnchor, modalLongest, confidenceWeight, joinTokens, clusterInsertions };
