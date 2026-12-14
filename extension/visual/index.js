// Service-worker side of the agent presence overlay (see ../overlay.js).
//
// The coupling to background.js is these calls (plus configure/off/forgetTab):
//   activity(tabId)            an agent action touched this tab -> glow on
//   pointer(tabId, params)     a CDP mouse event was dispatched -> move cursor
//   approach(tabId, x, y)      before a lone jump: glide there, wait to land
//   withHidden(tabId, fn)      run a screenshot with the overlay hidden
//
// Everything is best-effort. A tab that cannot host a content script
// (chrome://, the Web Store, a PDF viewer) simply shows nothing; no call here
// may ever fail or meaningfully delay the action it decorates.

const IDLE_MS = 20000; // glow lingers this long after the last agent action
const MAX_GLIDE_MS = 450;
const MOVE_THROTTLE_MS = 16;
const INJECT_RETRY_MS = 3000;

let isEnabled = async () => true;

/** background.js supplies the config lookup so this module stays config-agnostic. */
export function configure({ enabled }) {
  if (enabled) isEnabled = enabled;
}

const injectFailedAt = new Map(); // tabId -> ts of last failed injection
const lastActive = new Map(); // tabId -> ts of the last agent action
const lastPos = new Map(); // tabId -> { x, y } last point the agent drew
const pressed = new Map(); // tabId -> true while a button is held (drag)
const moveQueue = new Map(); // tabId -> { x, y, timer, last }

async function send(tabId, msg, { inject = true } = {}) {
  const payload = { __ocic_overlay: true, ttl: IDLE_MS, ...msg };
  try {
    return await chrome.tabs.sendMessage(tabId, payload, { frameId: 0 });
  } catch {
    if (!inject) return null;
    const failed = injectFailedAt.get(tabId);
    if (failed && Date.now() - failed < INJECT_RETRY_MS) return null;
    try {
      // Tabs that were open before the extension (re)loaded have no content
      // scripts yet; inject on first need.
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: ["overlay.js"]
      });
      injectFailedAt.delete(tabId);
      return await chrome.tabs.sendMessage(tabId, payload, { frameId: 0 });
    } catch {
      injectFailedAt.set(tabId, Date.now());
      return null;
    }
  }
}

function validTab(tabId) {
  return typeof tabId === "number" && tabId >= 0;
}

export async function activity(tabId) {
  if (!validTab(tabId) || !(await isEnabled(tabId))) return;
  lastActive.set(tabId, Date.now());
  send(tabId, { op: "active" }).catch(() => {});
}

// A click that navigates (or navigate itself) replaces the document, and the
// new one starts with no overlay. While the tab is still inside its idle
// window, light it again and put the cursor back where the agent left it.
// "loading" reaches the new document early when its overlay is already
// listening (document_start); "complete" covers the rest, injecting if needed.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== "loading" && info.status !== "complete") return;
  const at = lastActive.get(tabId);
  if (!at) return;
  const ttl = IDLE_MS - (Date.now() - at);
  if (ttl < 1000) return;
  const pos = lastPos.get(tabId) || {};
  send(tabId, { op: "active", ttl, x: pos.x, y: pos.y }, { inject: info.status === "complete" })
    .catch(() => {});
});

/**
 * Mirror one dispatched CDP mouse event onto the overlay. Fire-and-forget:
 * the dispatch has already happened, this only draws it. Moves are coalesced
 * to one per frame (trailing edge, so the last sample always lands) because a
 * humanized path emits one every ~8ms.
 */
export async function pointer(tabId, params) {
  if (!validTab(tabId) || !params) return;
  const { type, x, y } = params;
  // Press state is tracked before any await: approach() for the drag's next
  // step runs right behind this call and must already see the button held.
  if (type === "mousePressed") pressed.set(tabId, true);
  if (type === "mouseReleased") pressed.delete(tabId);
  if (typeof x !== "number" || typeof y !== "number") return;
  if (!(await isEnabled(tabId))) return;
  lastPos.set(tabId, { x, y });

  if (type === "mousePressed") {
    flushMove(tabId);
    send(tabId, { op: "down", x, y, button: params.button }).catch(() => {});
    return;
  }
  if (type === "mouseReleased") {
    flushMove(tabId);
    send(tabId, { op: "up", x, y, button: params.button }).catch(() => {});
    return;
  }
  if (type === "mouseMoved" || type === "mouseWheel") {
    let q = moveQueue.get(tabId);
    if (!q) moveQueue.set(tabId, (q = { x, y, timer: null, last: 0, pending: false }));
    q.x = x;
    q.y = y;
    q.pending = true;
    const since = Date.now() - q.last;
    if (since >= MOVE_THROTTLE_MS && !q.timer) {
      flushMove(tabId);
    } else if (!q.timer) {
      q.timer = setTimeout(() => flushMove(tabId), MOVE_THROTTLE_MS - Math.min(since, MOVE_THROTTLE_MS));
    }
  }
}

function flushMove(tabId) {
  const q = moveQueue.get(tabId);
  if (!q) return;
  clearTimeout(q.timer);
  q.timer = null;
  if (!q.pending) return;
  q.pending = false;
  q.last = Date.now();
  send(tabId, { op: "move", x: q.x, y: q.y, fast: true }, { inject: false }).catch(() => {});
}

/**
 * Glide the cursor to (x, y) and resolve when it has arrived, so the click
 * that follows is seen landing rather than happening ahead of the cursor.
 * Skipped mid-drag (the drag's own steps are the motion) and capped so a
 * slow or absent overlay can never stall an action.
 */
export async function approach(tabId, x, y) {
  if (!validTab(tabId) || pressed.get(tabId) || !(await isEnabled(tabId))) return;
  flushMove(tabId);
  lastPos.set(tabId, { x, y });
  const res = await Promise.race([
    send(tabId, { op: "move", x, y, fast: false }),
    new Promise((r) => setTimeout(() => r(null), 300))
  ]);
  const ms = res && typeof res.ms === "number" ? Math.min(res.ms, MAX_GLIDE_MS) : 0;
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}

/**
 * Run fn (a screenshot) with the overlay hidden, so the model never sees its
 * own cursor or the glow and nothing it draws can cover page content. The
 * hide is acknowledged only after it has painted.
 */
export async function withHidden(tabId, fn) {
  if (!validTab(tabId) || !(await isEnabled(tabId))) return fn();
  const hidden = await Promise.race([
    send(tabId, { op: "suspend" }, { inject: false }),
    new Promise((r) => setTimeout(() => r(null), 250))
  ]);
  try {
    return await fn();
  } finally {
    if (hidden) send(tabId, { op: "resume" }, { inject: false }).catch(() => {});
  }
}

export function forgetTab(tabId) {
  injectFailedAt.delete(tabId);
  lastActive.delete(tabId);
  lastPos.delete(tabId);
  pressed.delete(tabId);
  const q = moveQueue.get(tabId);
  if (q) clearTimeout(q.timer);
  moveQueue.delete(tabId);
}

/** Turn the overlay off in a tab right away (e.g. the setting was disabled). */
export function off(tabId) {
  if (!validTab(tabId)) return;
  lastActive.delete(tabId);
  send(tabId, { op: "off" }, { inject: false }).catch(() => {});
}
