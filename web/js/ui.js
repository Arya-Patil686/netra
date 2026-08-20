/**
 * Rendering helpers and the shared visual vocabulary.
 *
 * All HTML is built here through `h()` and escaped by default. The app renders
 * text that came off a camera and out of a language model — neither is
 * trusted input, and a stack trace containing markup should never become
 * markup.
 */

import { countTo, replay } from "./motion.js";

export const SEVERITY_TAG = {
  critical: "tag--critical",
  warning: "tag--warning",
  ok: "tag--ok",
  info: "tag--info",
  progress: "tag--progress",
};

export const SEVERITY_CARD = {
  critical: "card--coral",
  warning: "card--sun",
  ok: "card--mint",
  info: "card--sky",
  progress: "card--lime",
};

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Tagged template that escapes every interpolation unless wrapped in `raw`. */
export function h(strings, ...values) {
  return strings.reduce((out, chunk, index) => {
    if (index === 0) return chunk;
    const value = values[index - 1];
    const rendered = value?.__raw
      ? value.html
      : Array.isArray(value)
        ? value.map((item) => (item?.__raw ? item.html : escapeHtml(item))).join("")
        : escapeHtml(value);
    return out + rendered + chunk;
  }, "");
}

export function raw(html) {
  return { __raw: true, html };
}

export function $(selector, root = document) {
  return root.querySelector(selector);
}

export function $$(selector, root = document) {
  return [...root.querySelectorAll(selector)];
}

export function render(container, html, { animate = true } = {}) {
  container.innerHTML = html;
  if (animate) replay(container);
  return container;
}

let toastTimer = null;
export function toast(message, ms = 2400) {
  const element = $("#toast");
  if (!element) return;
  element.textContent = message;
  element.dataset.show = "true";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    element.dataset.show = "false";
  }, ms);
}

export function openSheet(html) {
  const sheet = $("#sheet");
  const panel = $("#sheet-panel");
  panel.innerHTML = `<div class="sheet__grip"></div>${html}`;
  sheet.hidden = false;
  return panel;
}

export function closeSheet() {
  $("#sheet").hidden = true;
}

// --- shared components -------------------------------------------------------

/**
 * The engine badge — which of the two answer paths produced this card.
 *
 * Shown on every result, always. A tool that silently falls back to a rule
 * table and lets you believe a model answered has told you a lie about its own
 * confidence, and the whole product is an argument for reporting uncertainty
 * rather than hiding it.
 */
export function engineTag(engine, stats) {
  if (engine === "model") {
    const rate = stats?.tokens_per_second ? ` · ${stats.tokens_per_second.toFixed(1)} tok/s` : "";
    return h`<span class="tag">local model${raw(rate)}</span>`;
  }
  return h`<span class="tag">rule engine · no model</span>`;
}

export function confidenceTag(confidence) {
  const map = { high: "tag--ok", medium: "tag--info", low: "tag--warning" };
  return h`<span class="tag ${map[confidence] || ""}">${confidence || "unknown"} confidence</span>`;
}

export function severityTag(severity) {
  return h`<span class="tag ${SEVERITY_TAG[severity] || ""}">${severity || "info"}</span>`;
}

export function stat(label, value, unit = "") {
  return h`
    <div class="stat">
      <div class="stat__k">${label}</div>
      <div class="stat__v">${value}${unit ? raw(`<small> ${escapeHtml(unit)}</small>`) : ""}</div>
    </div>`;
}

export function emptyState(title, body) {
  return h`<div class="empty"><h3>${title}</h3><p>${body}</p></div>`;
}

export function relativeTime(timestamp) {
  const seconds = Math.floor(Date.now() / 1000 - timestamp);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return new Date(timestamp * 1000).toLocaleDateString();
}

export function animateCounters(root) {
  $$("[data-count]", root).forEach((element) => {
    const value = Number(element.dataset.count);
    countTo(element, value, {
      decimals: Number(element.dataset.decimals || 0),
      suffix: element.dataset.suffix || "",
    });
  });
}
