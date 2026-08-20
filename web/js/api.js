/**
 * The API client, and the network instrumentation behind the proof panel.
 *
 * NETRA reads error messages off screens and photographs hardware. Both are
 * things people have good reason not to send anywhere, so "nothing leaves this
 * device" needs to be checkable rather than promised.
 *
 * Before anything else runs, `installEgressMonitor` replaces every way a
 * page can reach the network — fetch, XHR, WebSocket, EventSource, sendBeacon —
 * with a wrapper that classifies the destination and counts it. Same-origin
 * calls to 127.0.0.1 are counted as local; anything else is counted as
 * external, reported in red, and refused rather than sent.
 *
 * The counter is a running tally you can watch while using the app, backed by a
 * CSP from the server that makes an outbound request impossible in the first
 * place. Belt and braces, on purpose: the CSP is the guarantee, the counter is
 * the evidence.
 */

const egress = {
  local: 0,
  external: 0,
  blocked: 0,
  log: [],
  listeners: new Set(),
};

export function getEgress() {
  return { local: egress.local, external: egress.external, blocked: egress.blocked, log: [...egress.log] };
}

export function onEgressChange(listener) {
  egress.listeners.add(listener);
  return () => egress.listeners.delete(listener);
}

function record(kind, url, blocked = false) {
  const isLocal = isSameOrigin(url);
  if (isLocal) egress.local += 1;
  else egress.external += 1;
  if (blocked) egress.blocked += 1;
  egress.log.unshift({ kind, url: String(url).slice(0, 120), local: isLocal, blocked, at: Date.now() });
  egress.log.length = Math.min(egress.log.length, 40);
  egress.listeners.forEach((listener) => listener(getEgress()));
}

function isSameOrigin(url) {
  try {
    const resolved = new URL(String(url), location.href);
    return resolved.origin === location.origin;
  } catch {
    return false;
  }
}

/** Must run before any application code makes a request. */
export function installEgressMonitor() {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    if (!isSameOrigin(url)) {
      record("fetch", url, true);
      return Promise.reject(new Error(`NETRA blocked an outbound request to ${url}`));
    }
    record("fetch", url);
    return nativeFetch(input, init);
  };

  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
    if (!isSameOrigin(url)) {
      record("xhr", url, true);
      throw new Error(`NETRA blocked an outbound XHR to ${url}`);
    }
    record("xhr", url);
    return nativeOpen.call(this, method, url, ...rest);
  };

  const NativeWebSocket = window.WebSocket;
  window.WebSocket = function BlockedWebSocket(url, protocols) {
    if (!isSameOrigin(url)) {
      record("websocket", url, true);
      throw new Error(`NETRA blocked an outbound WebSocket to ${url}`);
    }
    record("websocket", url);
    return new NativeWebSocket(url, protocols);
  };
  window.WebSocket.prototype = NativeWebSocket.prototype;

  if (navigator.sendBeacon) {
    const nativeBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, data) => {
      if (!isSameOrigin(url)) {
        record("beacon", url, true);
        return false;
      }
      record("beacon", url);
      return nativeBeacon(url, data);
    };
  }

  const NativeEventSource = window.EventSource;
  if (NativeEventSource) {
    window.EventSource = function GuardedEventSource(url, config) {
      if (!isSameOrigin(url)) {
        record("eventsource", url, true);
        throw new Error(`NETRA blocked an outbound EventSource to ${url}`);
      }
      record("eventsource", url);
      return new NativeEventSource(url, config);
    };
    window.EventSource.prototype = NativeEventSource.prototype;
  }
}

// --- API calls ---------------------------------------------------------------

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError(`bad JSON from ${path}`, response.status);
  }
  if (!response.ok) throw new ApiError(payload.error || `${path} failed`, response.status);
  return payload;
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export const api = {
  health: () => request("/api/health"),
  proof: () => request("/api/proof"),
  profiles: () => request("/api/profiles"),
  profile: (id) => request(`/api/profiles/${encodeURIComponent(id)}`),
  matchSignal: (body) => request("/api/signal/match", { method: "POST", body: JSON.stringify(body) }),
  analyseScreen: (body) => request("/api/screen/analyse", { method: "POST", body: JSON.stringify(body) }),
  history: (limit = 50) => request(`/api/history?limit=${limit}`),
  saveScan: (body) => request("/api/history", { method: "POST", body: JSON.stringify(body) }),
  deleteScan: (id) => request(`/api/history/${id}`, { method: "DELETE" }),
  clearHistory: () => request("/api/history", { method: "DELETE" }),
  handoff: (body) => request("/api/handoff", { method: "POST", body: JSON.stringify(body) }),
};

/**
 * POST and consume a server-sent event stream.
 *
 * `EventSource` cannot POST, and both model endpoints need a body, so the
 * stream is read off `fetch` directly. Events arrive as {event, data} and are
 * handed to `onEvent` as they land — which is the point, since the first token
 * appearing is what tells the user the model is alive.
 */
export async function streamEvents(path, body, onEvent, signal) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok || !response.body) {
    throw new ApiError(`stream failed: ${response.status}`, response.status);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = parseEventBlock(block);
      if (event) onEvent(event);
      boundary = buffer.indexOf("\n\n");
    }
  }
}

function parseEventBlock(block) {
  let name = "message";
  const dataLines = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) name = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }
  if (!dataLines.length) return null;
  try {
    return { event: name, data: JSON.parse(dataLines.join("\n")) };
  } catch {
    return { event: name, data: { raw: dataLines.join("\n") } };
  }
}
