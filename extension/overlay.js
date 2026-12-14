// Agent presence overlay: a virtual cursor plus a soft glow around the
// viewport while an agent is driving this tab.
//
// Why this exists: CDP input (Input.dispatchMouseEvent) never moves the OS
// pointer, so a person watching the tab sees elements react with no visible
// cause. This draws where the agent is pointing and frames the tab while it is
// in control — the same affordance the official extension gives.
//
// Design constraints, each load-bearing:
//   - Purely visual. Every element is pointer-events:none, so hit-testing
//     (elementFromPoint, the click itself) passes straight through it.
//   - Invisible to the agent. The host hangs off <html>, outside <body>, which
//     is where read_page / find / get_page_text start walking; its shadow root
//     is closed; and the background hides it around every screenshot so the
//     model never sees its own cursor or the glow in an image.
//   - Driven only by explicit messages from the service worker. Listening to
//     page mouse events instead would make the cursor follow the person's real
//     mouse too, since CDP events are indistinguishable from real ones here.
//   - Self-expiring. The glow carries a TTL renewed by each agent action, so a
//     dead service worker can never leave a tab framed forever.
//
// Top frame only: CDP mouse coordinates are top-level viewport CSS pixels,
// which is exactly the space a position:fixed element in the top frame uses.

(() => {
  if (window.top !== window) return;
  if (window.__ocicOverlay) return; // manifest injection + executeScript fallback
  window.__ocicOverlay = true;

  // The blue of the "MCP" tab group chip (chrome.tabGroups color "blue" as
  // Chrome paints it, #A8BCFF), so the overlay reads as part of that group.
  // It is pale, so lines that must stand out on a white page (cursor outline,
  // ripple ring) use a deeper shade of the same hue.
  const ACCENT = "168, 188, 255"; // #A8BCFF
  const ACCENT_DEEP = "70, 104, 222"; // #4668DE
  const TIP_X = 3;
  const TIP_Y = 2;
  const HOST_TAG = "ocic-agent-overlay";

  let host = null;
  let root = null; // closed shadow root
  let frameEl = null;
  let cursorEl = null;
  let rippleLayer = null;

  let cursor = null; // { x, y } once the agent has pointed somewhere
  let active = false;
  let activeTimer = null;
  let suspendCount = 0;
  let suspendTimer = null;

  const CSS = `
    :host { all: initial; }
    .frame {
      position: fixed; inset: 0;
      pointer-events: none;
      z-index: 2147483646;
      opacity: 0;
      transition: opacity 260ms ease;
      box-shadow:
        inset 0 0 0 2px rgba(${ACCENT}, 0.95),
        inset 0 0 18px 4px rgba(${ACCENT}, 0.55),
        inset 0 0 60px 10px rgba(${ACCENT}, 0.25);
    }
    .frame.on {
      opacity: 1;
      animation: ocic-breathe 2.4s ease-in-out infinite;
    }
    @keyframes ocic-breathe {
      0%, 100% { opacity: 0.75; }
      50%      { opacity: 1; }
    }
    .cursor {
      position: fixed; left: 0; top: 0;
      width: 26px; height: 26px;
      pointer-events: none;
      z-index: 2147483647;
      opacity: 0;
      transform: translate3d(-100px, -100px, 0);
      transition: opacity 200ms ease;
      will-change: transform;
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.35));
    }
    .cursor.on { opacity: 1; }
    .cursor svg {
      display: block; width: 100%; height: 100%;
      transform-origin: 3px 2px;
      transition: transform 90ms ease;
    }
    .cursor.down svg { transform: scale(0.82); }
    .ripples { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; }
    .ripple {
      position: fixed;
      width: 34px; height: 34px;
      margin: -17px 0 0 -17px;
      border-radius: 50%;
      border: 2px solid rgba(${ACCENT_DEEP}, 0.85);
      background: rgba(${ACCENT}, 0.35);
      pointer-events: none;
      animation: ocic-ripple 520ms ease-out forwards;
    }
    @keyframes ocic-ripple {
      from { transform: scale(0.35); opacity: 1; }
      to   { transform: scale(1.6);  opacity: 0; }
    }
  `;

  // Arrow pointer with its tip at (TIP_X, TIP_Y) in the SVG; place() shifts
  // the element by that much so the tip sits exactly on the dispatched point.
  const CURSOR_SVG = `
    <svg viewBox="0 0 26 26" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M3 2 L3 21 L8.2 16.4 L11.6 24 L15 22.5 L11.7 15 L19 15 Z"
            fill="rgb(${ACCENT})" stroke="rgb(${ACCENT_DEEP})" stroke-width="1.6"
            stroke-linejoin="round"/>
    </svg>`;

  function ensureDom() {
    if (host && host.isConnected) return true;
    const parent = document.documentElement;
    if (!parent) return false;
    host = document.createElement(HOST_TAG);
    host.setAttribute("aria-hidden", "true");
    // Zero-size, fixed, inert: the host itself occupies no layout and no hit
    // area; only its shadow children paint.
    host.style.cssText =
      "all:initial;position:fixed;left:0;top:0;width:0;height:0;" +
      "pointer-events:none;z-index:2147483647;";
    root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = CSS;
    frameEl = document.createElement("div");
    frameEl.className = "frame";
    rippleLayer = document.createElement("div");
    rippleLayer.className = "ripples";
    cursorEl = document.createElement("div");
    cursorEl.className = "cursor";
    cursorEl.innerHTML = CURSOR_SVG;
    root.append(style, frameEl, rippleLayer, cursorEl);
    parent.appendChild(host);
    applySuspended();
    return true;
  }

  // Pages that rebuild <html> children (some SPAs, document.open) can drop the
  // host; put it back the next time it is needed rather than watching for it.
  function dom() {
    return ensureDom();
  }

  function applySuspended() {
    if (host) host.style.display = suspendCount > 0 ? "none" : "";
  }

  function setActive(ttl) {
    if (!dom()) return;
    active = true;
    frameEl.classList.add("on");
    if (cursor) cursorEl.classList.add("on");
    clearTimeout(activeTimer);
    activeTimer = setTimeout(deactivate, Math.max(1000, ttl || 20000));
  }

  function deactivate() {
    active = false;
    clearTimeout(activeTimer);
    if (!frameEl) return;
    frameEl.classList.remove("on");
    cursorEl.classList.remove("on", "down");
  }

  function place(x, y) {
    cursorEl.style.transform = `translate3d(${x - TIP_X}px, ${y - TIP_Y}px, 0)`;
  }

  // A new document in a tab the agent is still working in: put the cursor
  // back where the agent left it, without the entrance glide.
  function restore(x, y) {
    if (!dom() || cursor || typeof x !== "number" || typeof y !== "number") return;
    cursorEl.style.transition = "opacity 200ms ease";
    place(x, y);
    cursor = { x, y };
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  // Move the cursor. `fast` is a dense stream (humanized path, drag, the
  // mirror of each dispatched event) where each sample is only a few px from
  // the last: follow it nearly 1:1. A lone
  // move is a jump the agent made in one step: glide there so the eye can
  // follow, and report how long the glide takes so the caller can let it land
  // before clicking.
  function moveTo(x, y, fast) {
    if (!dom()) return 0;
    let ms;
    if (!cursor) {
      // First appearance: enter from a short distance away instead of
      // popping into existence on the target.
      const sx = clamp(x + 90, 0, innerWidth - 4);
      const sy = clamp(y + 70, 0, innerHeight - 4);
      cursorEl.style.transition = "opacity 200ms ease";
      place(sx, sy);
      void cursorEl.offsetWidth; // commit the start position before gliding
      cursor = { x: sx, y: sy };
    }
    const dist = Math.hypot(x - cursor.x, y - cursor.y);
    if (fast) {
      ms = dist < 1 ? 0 : 40;
      cursorEl.style.transition = `transform ${ms}ms linear, opacity 200ms ease`;
    } else {
      ms = dist < 1 ? 0 : Math.round(clamp(150 + dist * 0.35, 150, 420));
      cursorEl.style.transition =
        `transform ${ms}ms cubic-bezier(0.22, 0.8, 0.24, 1), opacity 200ms ease`;
    }
    place(x, y);
    cursorEl.classList.add("on");
    cursor = { x, y };
    return ms;
  }

  function ripple(x, y) {
    if (!dom()) return;
    const r = document.createElement("div");
    r.className = "ripple";
    r.style.left = `${x}px`;
    r.style.top = `${y}px`;
    rippleLayer.appendChild(r);
    setTimeout(() => r.remove(), 600);
  }

  function suspend() {
    suspendCount++;
    applySuspended();
    // A resume that never arrives (worker evicted mid-screenshot) must not
    // leave the overlay hidden for good.
    clearTimeout(suspendTimer);
    suspendTimer = setTimeout(() => {
      suspendCount = 0;
      applySuspended();
    }, 4000);
  }

  function resume() {
    suspendCount = Math.max(0, suspendCount - 1);
    if (suspendCount === 0) clearTimeout(suspendTimer);
    applySuspended();
  }

  // Resolve once the hidden state has actually been painted, so a capture
  // issued right after cannot catch the overlay. rAF does not run in hidden
  // tabs, hence the timer fallback.
  function afterPaint() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 60);
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.__ocic_overlay !== true) return;
    switch (msg.op) {
      case "active":
        restore(msg.x, msg.y);
        setActive(msg.ttl);
        sendResponse({ ok: true });
        return;
      case "off":
        deactivate();
        sendResponse({ ok: true });
        return;
      case "move": {
        const ms = moveTo(msg.x, msg.y, !!msg.fast);
        if (!active) setActive(msg.ttl);
        sendResponse({ ok: true, ms });
        return;
      }
      case "down":
        moveTo(msg.x, msg.y, true);
        if (!active) setActive(msg.ttl);
        cursorEl.classList.add("down");
        ripple(msg.x, msg.y);
        sendResponse({ ok: true });
        return;
      case "up":
        moveTo(msg.x, msg.y, true);
        cursorEl.classList.remove("down");
        sendResponse({ ok: true });
        return;
      case "suspend":
        suspend();
        afterPaint().then(() => sendResponse({ ok: true }));
        return true; // async response
      case "resume":
        resume();
        sendResponse({ ok: true });
        return;
      case "ping":
        sendResponse({ ok: true });
        return;
    }
  });
})();
