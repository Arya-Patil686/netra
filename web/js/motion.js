/**
 * Motion helpers.
 *
 * Kept in one place so timings stay consistent, and so every one of them can
 * be disabled by a single check of `prefers-reduced-motion` — which on a phone
 * that has been running inference for twenty hours is a performance setting as
 * much as an accessibility one.
 */

export const reducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Animate a number to its new value instead of snapping.
 *
 * Used for tokens/sec, agreement percentages and frame counts. A figure that
 * counts up reads as something being measured; the same figure appearing
 * fully-formed reads as something being asserted. This app's whole argument is
 * that it measures, so the numbers move.
 */
export function countTo(element, value, { decimals = 0, suffix = "", duration = 700 } = {}) {
  const target = Number(value) || 0;
  const from = Number(element.dataset.value ?? 0);
  element.dataset.value = String(target);
  if (reducedMotion() || from === target) {
    element.textContent = target.toFixed(decimals) + suffix;
    return;
  }
  const started = performance.now();
  const step = (now) => {
    const progress = Math.min(1, (now - started) / duration);
    const eased = 1 - (1 - progress) ** 3;
    element.textContent = (from + (target - from) * eased).toFixed(decimals) + suffix;
    if (progress < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Slide the bottom-nav indicator to sit under the active tab. */
export function moveIndicator(indicator, target) {
  if (!indicator || !target) return;
  const parent = indicator.parentElement.getBoundingClientRect();
  const box = target.getBoundingClientRect();
  indicator.style.width = `${box.width}px`;
  indicator.style.transform = `translateX(${box.left - parent.left}px)`;
}

/**
 * Re-run the staggered entrance on a container whose contents just changed.
 *
 * Skipped while the document is hidden. A backgrounded tab pauses CSS
 * animations at time zero, and an entrance animation paused at time zero is
 * indistinguishable from content that failed to render — so when nothing can
 * animate, the class is simply not applied and the cards appear as they are.
 */
export function replay(container) {
  if (!container || reducedMotion() || document.hidden) {
    container?.classList.remove("enter");
    return;
  }
  container.classList.remove("enter");
  void container.offsetWidth; // force reflow so the animation restarts
  container.classList.add("enter");
}

/** Drive the capture progress ring around the shutter button. */
export function setRingProgress(svgRect, fraction) {
  if (!svgRect) return;
  const length = svgRect.getTotalLength?.() || 1000;
  svgRect.style.setProperty("--ring-length", String(length));
  svgRect.style.strokeDasharray = String(length);
  svgRect.style.strokeDashoffset = String(length * (1 - Math.max(0, Math.min(1, fraction))));
}

/** Animate an SVG path drawing itself left to right. */
export function drawPath(path) {
  if (!path) return;
  if (reducedMotion()) {
    path.style.strokeDasharray = "none";
    return;
  }
  const length = path.getTotalLength();
  path.style.setProperty("--line-length", String(length));
  path.classList.add("wave__line--draw");
}

/** A short tactile confirmation, where the device supports it. */
export function haptic(pattern = 12) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* vibration is a nicety; never let it break a capture */
  }
}
