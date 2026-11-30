"use strict";

// Built-in xterm.js client for rterminal's HTTP control API.
// Tabs here are a mirror of the native tab list: switching/creating/closing
// all go through the same stable tab ids the native window uses.

const tabStrip = document.getElementById("tabs");
const actionsMenu = document.getElementById("actions");
const toolsToggle = document.getElementById("tools-toggle");
const panes = document.getElementById("panes");
const statusEl = document.getElementById("status");
const statusBar = document.querySelector(".statusbar");
const connectionBadge = document.getElementById("connection-badge");
const connectionLabel = document.getElementById("connection-label");
const stealClientButton = document.getElementById("steal-client");
const stagedInputForm = document.getElementById("staged-input-form");
const stagedInput = document.getElementById("staged-input");
const scrollbackView = document.getElementById("scrollback-view");
const emptyState = document.getElementById("empty-state");
const sizeModeButton = document.getElementById("size-mode");
const syncSizeButton = document.getElementById("sync-size");
const keyboardModeButton = document.getElementById("keyboard-mode");
const screenKeyboard = document.getElementById("screen-keyboard");
const skLayoutHolder = document.getElementById("sk-layout");
const skLayoutToggle = document.getElementById("sk-layout-toggle");
const toolbarToggle = document.getElementById("toggle-toolbar");
const keyToolbar = document.getElementById("key-toolbar");
const keyScroll = document.getElementById("key-scroll");
const keyNav = document.getElementById("key-nav");
const debugButton = document.getElementById("debug");
const authOverlay = document.getElementById("auth-overlay");
const authForm = document.getElementById("auth-form");
const authToken = document.getElementById("auth-token");
const authError = document.getElementById("auth-error");
const helpButton = document.getElementById("help-button");
const helpOverlay = document.getElementById("help-overlay");
const helpCloseButton = document.getElementById("help-close");

function savedSizeMode() {
  // "pc" (default): the native window decides the grid; this view mirrors it
  // and pads/scrolls around it. "browser": this viewport decides the grid and
  // the native window is resized to match, so neither side scrolls.
  try {
    return localStorage.getItem("rterminal.sizeMode") === "browser"
      ? "browser"
      : "pc";
  } catch {
    return "pc";
  }
}

function savedToolbar() {
  try {
    return localStorage.getItem("rterminal.toolbar") === "1";
  } catch {
    // Off by default: the top bar stays minimal until the user asks for it.
    return false;
  }
}

const FONT_SIZE_DEFAULT = 14;
const FONT_SIZE_MIN = 6;
const FONT_SIZE_MAX = 32;

function clampFontSize(size) {
  if (size === null || size === undefined || size === "") return FONT_SIZE_DEFAULT;
  const value = Math.round(Number(size));
  if (!Number.isFinite(value)) return FONT_SIZE_DEFAULT;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, value));
}

function savedFontSize() {
  // A per-device reading preference: the iPad and a desktop can differ.
  try {
    return clampFontSize(localStorage.getItem("rterminal.fontSize"));
  } catch {
    return FONT_SIZE_DEFAULT;
  }
}

function savedKeyboardMode() {
  // "system" (default) keeps the browser's own keyboard, IME and dictation.
  // "screen" uses the built-in keyboard and deliberately does not focus
  // xterm's helper textarea, so the OS soft keyboard stays out of the way.
  try {
    return localStorage.getItem("rterminal.keyboardMode") === "screen"
      ? "screen"
      : "system";
  } catch {
    return "system";
  }
}

function savedScreenLayout() {
  // The built-in keyboard can mimic either a PC or an Apple key cap layout.
  // Start from the host platform, but remember an explicit choice forever.
  try {
    const saved = localStorage.getItem("rterminal.screenLayout");
    if (saved === "win" || saved === "mac") return saved;
  } catch {}
  const platform = navigator.platform || "";
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? "mac" : "win";
}

const state = {
  tabs: new Map(),
  active: null,
  refreshing: false,
  sizeMode: savedSizeMode(),
  // Browser-size mode starts in auto-follow. Sync size takes one explicit
  // snapshot and then holds that grid until the next click or PC-size mode.
  sizeLocked: false,
  keyboardMode: savedKeyboardMode(),
  screenLayout: savedScreenLayout(),
  showToolbar: savedToolbar(),
  fontSize: savedFontSize(),
  // Toolbar modifiers have three states, matching a hardware keyboard and
  // the platform on-screen keyboards: off / one-shot (applies to the next
  // input only) / locked (double tap, applies until explicitly released).
  mods: { shift: "off", ctrl: "off", alt: "off", meta: "off" },
  webConnected: false,
  clientBlocked: false,
  // WebSocket data plane shares the HTTP port; 0 = same-origin.
  // /web/config may still fill this in as an explicit override.
  wsPort: 0
};
function applySizeModeUi() {
  const browser = state.sizeMode === "browser";
  sizeModeButton.setAttribute("aria-label", browser
    ? `Browser size ${state.sizeLocked ? "locked" : "auto-follow"}; switch to PC size`
    : "PC size active; switch to browser size");
  sizeModeButton.setAttribute("aria-pressed", String(browser));
  syncSizeButton.hidden = !browser;
  syncSizeButton.setAttribute("aria-label", state.sizeLocked
    ? "Browser size locked; sync latest size and lock again"
    : "Sync current browser size and lock it");
  syncSizeButton.title = state.sizeLocked
    ? "Size is locked. Click to sync the latest browser grid and keep it locked again."
    : "Sync the current browser grid once and keep it fixed until the next click.";
}
applySizeModeUi();
toolbarToggle.setAttribute("aria-pressed", String(state.showToolbar));

// Every control other than the terminal and the quick input field is an
// action, never an editor. A button that takes focus swallows the hardware
// keyboard's next keystrokes and dismisses the OS keyboard, so the terminal
// looks dead until it is tapped again. Cancelling pointerdown suppresses the
// focus change; native click and keyboard activation keep working. Dialogs are
// exempt from the pointer gate, and Help no longer moves focus to its close
// button; only the unlock field needs to hold focus while a dialog is open.
// iOS/Chrome can drop the compatibility click after a cancelled pointerdown,
// so a touch tap is completed explicitly on pointerup; the trusted click that
// may still follow is swallowed to keep it to a single activation.
const focusKeptPresses = new Map();
const focusKeptClicks = new WeakMap();
const TAP_SLOP_PX = 10;

function focusKeptControl(target) {
  if (!(target instanceof Element)) return null;
  const control = target.closest("button, .tab");
  if (!control || control.closest("[role='dialog']")) return null;
  return control;
}

// The top bar, key toolbar, on-screen keyboard and status bar are mostly empty
// space between their controls. A pointerdown there moves focus to BODY and
// dismisses the OS keyboard even though the user only tapped a gap, so the
// terminal looks dead until it is tapped again. Keep the current focus for
// those blanks; real editors, dialogs and the scrollback text stay untouched.
function focusKeptChrome(target) {
  if (!(target instanceof Element)) return null;
  if (target.closest("input, textarea, select, [contenteditable='true'], [role='dialog']")) {
    return null;
  }
  return target.closest(".topbar, .statusbar, .key-toolbar, .screen-keyboard");
}

document.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const control = focusKeptControl(event.target);
  if (!control) {
    // Empty chrome space: cancel only the default focus change. Click and
    // pointerdown listeners (outside-click menu closing) still run.
    if (focusKeptChrome(event.target)) event.preventDefault();
    return;
  }
  const touch = event.pointerType === "touch";
  focusKeptPresses.set(event.pointerId, {
    control,
    touch,
    x: event.clientX,
    y: event.clientY
  });
  if (touch) focusKeptClicks.set(control, performance.now() + 500);
  event.preventDefault();
}, true);

document.addEventListener("pointerup", (event) => {
  const press = focusKeptPresses.get(event.pointerId);
  focusKeptPresses.delete(event.pointerId);
  if (!press || !press.touch) return;
  // A finger that travelled was scrolling or panning a strip, not tapping.
  const dx = event.clientX - press.x;
  const dy = event.clientY - press.y;
  if (dx * dx + dy * dy > TAP_SLOP_PX * TAP_SLOP_PX) return;
  if (!press.control.isConnected) return;
  event.preventDefault();
  press.control.click();
}, true);

document.addEventListener("pointercancel", (event) => {
  focusKeptPresses.delete(event.pointerId);
}, true);

document.addEventListener("click", (event) => {
  const control = focusKeptControl(event.target);
  if (!control) return;
  if (event.isTrusted && performance.now() < (focusKeptClicks.get(control) || 0)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);

// Closing help returns focus where it came from — the terminal or the quick
// input field. A header button must not hold focus afterwards, or the next
// hardware keystroke (including Enter) would activate that button instead of
// reaching the terminal. With no editor to return to, nothing is focused.
let helpReturnFocus = null;

function closeHelp() {
  helpOverlay.hidden = true;
  const back = helpReturnFocus;
  helpReturnFocus = null;
  if (back && back.isConnected &&
      (back.tagName === "INPUT" || back.tagName === "TEXTAREA")) {
    back.focus({ preventScroll: true });
  } else {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  }
}
helpButton.addEventListener("click", () => {
  const active = document.activeElement;
  helpReturnFocus = active instanceof HTMLElement ? active : null;
  helpOverlay.hidden = false;
  // Keep the editor focused. A button that takes focus here swallows the next
  // hardware keystroke; Escape closes the overlay from any focused element.
});
helpCloseButton.addEventListener("click", closeHelp);
helpOverlay.addEventListener("click", (event) => {
  if (event.target === helpOverlay) closeHelp();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !helpOverlay.hidden) {
    event.preventDefault();
    closeHelp();
  }
});

// Phones keep a stable layout viewport while the on-screen keyboard shrinks
// only the visual viewport. Treat that as a viewport pan, not a terminal
// resize: the PTY grid and the native window stay put, and the live bottom is
// scrolled into the visible strip instead.
const visualViewport = window.visualViewport;
let normalViewportHeight = visualViewport
  ? visualViewport.height || window.innerHeight
  : window.innerHeight;
let keyboardInset = 0;
let keyboardTimer = null;

const clientId = (() => {
  try {
    let id = sessionStorage.getItem("rterminal.webClientId");
    if (!id) {
      id =
        typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random()}`;
      sessionStorage.setItem("rterminal.webClientId", id);
    }
    return id;
  } catch {
    return `${Date.now()}-${Math.random()}`;
  }
})();

async function notifyClient(connected, force = false) {
  const tab = currentTab();
  const body = JSON.stringify({
    id: clientId,
    connected,
    cols: tab ? tab.term.cols : 80,
    rows: tab ? tab.term.rows : 24,
    browser_size: state.sizeMode === "browser",
    force
  });
  try {
    const response = await fetch("/web/client", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: connected
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 200);
      throw new Error(`${response.status} ${detail}`);
    }
    state.webConnected = connected;
    if (connected) state.clientBlocked = false;
    stealClientButton.hidden = true;
    syncConnection();
    return true;
  } catch (error) {
    if (connected && /409|already connected/.test(String(error))) {
      statusEl.textContent = "Another web client is connected";
      stealClientButton.hidden = false;
      const active = currentTab();
      if (active) stopPolling(active);
      // Stay read-only until the user explicitly presses Steal. Retrying on a
      // timer made two browsers trade ownership back and forth: whichever had
      // been idle past the server's stale window looked abandoned, so each
      // retry seized the PTY and the other side went blank.
      state.clientBlocked = true;
    } else if (connected) {
      report(error);
    }
  }
  return false;
}

stealClientButton.addEventListener("click", async () => {
  stealClientButton.disabled = true;
  try {
    if (await notifyClient(true, true)) {
      // Invalidate every old socket/reconnect before attaching the new owner.
      for (const tab of state.tabs.values()) stopPolling(tab);
      await refresh();
      const active = currentTab();
      if (active) startStream(active);
    }
  } finally {
    stealClientButton.disabled = false;
  }
});

window.addEventListener("beforeunload", () => {
  const body = JSON.stringify({
    id: clientId,
    connected: false,
    browser_size: state.sizeMode === "browser"
  });
  navigator.sendBeacon("/web/client", new Blob([body], { type: "application/json" }));
});

function report(error) {
  const message = error instanceof Error ? error.message : String(error);
  statusEl.textContent = `⚠ ${message}`;
  statusBar.classList.add("error");
  console.error(error);
}

function clearError() {
  statusBar.classList.remove("error");
}

// Transport indicator. WS is the live PTY data plane; HTTP is the degraded
// snapshot-poll path where every keystroke is a separate POST.
const CONNECTION_MODES = {
  ws: { label: "WS", title: "WebSocket PTY stream active; keystrokes go over the socket" },
  reconnect: { label: "Retry", title: "WebSocket dropped; retrying" },
  http: { label: "HTTP", title: "HTTP polling fallback: full snapshot every 100ms, one POST per keystroke" },
  blocked: { label: "Blocked", title: "Another web client owns this terminal" },
  connecting: { label: "Connecting", title: "Establishing the live stream" },
  idle: { label: "Idle", title: "No terminal tabs" },
  offline: { label: "Offline", title: "Cannot reach the rterminal server" }
};

function setConnection(mode) {
  const info = CONNECTION_MODES[mode] || CONNECTION_MODES.connecting;
  if (connectionBadge.dataset.mode !== mode) connectionBadge.dataset.mode = mode;
  if (connectionLabel.textContent !== info.label) connectionLabel.textContent = info.label;
  connectionBadge.title = info.title;
  connectionBadge.setAttribute("aria-label", `Connection: ${info.label}. ${info.title}`);
}

function syncConnection() {
  if (state.clientBlocked) return setConnection("blocked");
  const tab = currentTab();
  if (!tab) return setConnection("idle");
  if (tab.socket && tab.socket.readyState === WebSocket.OPEN) return setConnection("ws");
  if (tab.reconnectTimer !== null || tab.wsFailures > 0) return setConnection("reconnect");
  if (tab.timer !== null) return setConnection("http");
  setConnection("connecting");
}

// When the measured header cannot hold the whole tool row and the tabs, the
// row becomes a popup so the tabs keep the width.
function closeToolsMenu() {
  actionsMenu.classList.remove("open");
  toolsToggle.setAttribute("aria-expanded", "false");
}

toolsToggle.addEventListener("click", () => {
  const open = !actionsMenu.classList.contains("open");
  actionsMenu.classList.toggle("open", open);
  toolsToggle.setAttribute("aria-expanded", String(open));
});

actionsMenu.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest("button")) closeToolsMenu();
});

document.addEventListener("pointerdown", (event) => {
  if (!actionsMenu.classList.contains("open")) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target && target.closest("#actions, #tools-toggle")) return;
  closeToolsMenu();
});

// The tool row folds into the "…" trigger as soon as it would squeeze the tab
// strip below the width its tabs need. A viewport breakpoint cannot know that:
// the tool row has a fixed width, the tabs do not. Re-measure on header resize
// and on tab changes so the fold is timely, and expanding closes the menu.
const topbar = document.querySelector("header.topbar");
const newTabButton = document.getElementById("new-tab");
let fitFrame = null;

// The expanded row's width has to be measured even while it is folded away.
// Force it back into one flex row off-screen and restore the inline style in
// the same task, so the temporary layout is never painted.
function expandedToolsWidth() {
  const previous = actionsMenu.getAttribute("style");
  actionsMenu.style.cssText =
    "position:absolute;left:-9999px;right:auto;top:0;display:flex;visibility:hidden;" +
    "pointer-events:none;flex-wrap:nowrap;width:max-content;max-width:none;" +
    "padding:0;border:0;box-shadow:none";
  const width = actionsMenu.scrollWidth;
  if (previous === null) actionsMenu.removeAttribute("style");
  else actionsMenu.setAttribute("style", previous);
  return width;
}

// The width the tabs want, independent of how much the strip is currently
// given: clone the strip off-screen at max-content so flex shrinking does not
// report an already-squeezed width as the requirement.
function tabContentWidth() {
  if (!tabStrip.firstElementChild) return 0;
  const clone = tabStrip.cloneNode(true);
  clone.removeAttribute("id");
  clone.style.cssText =
    "position:absolute;left:-9999px;top:0;width:max-content;max-width:none;" +
    "overflow:visible;visibility:hidden;pointer-events:none";
  topbar.appendChild(clone);
  const width = clone.scrollWidth;
  clone.remove();
  return width;
}

function updateHeaderFit() {
  fitFrame = null;
  const style = getComputedStyle(topbar);
  // The header can be laid out wider than the viewport while its contents
  // overflow, so the viewport is the budget — not the header's own width,
  // which would grow with the very content this is trying to fold.
  const budget = document.documentElement.clientWidth
    - parseFloat(style.paddingLeft)
    - parseFloat(style.paddingRight);
  const gap = parseFloat(style.columnGap || style.gap) || 0;
  const needed = newTabButton.offsetWidth + expandedToolsWidth()
    + tabContentWidth() + gap * 2;
  const compact = budget < needed;
  topbar.classList.toggle("compact-tools", compact);
  if (!compact) closeToolsMenu();
}

function scheduleHeaderFit() {
  if (fitFrame !== null) return;
  fitFrame = requestAnimationFrame(updateHeaderFit);
}

if (typeof ResizeObserver === "function") {
  new ResizeObserver(scheduleHeaderFit).observe(topbar);
} else {
  window.addEventListener("resize", scheduleHeaderFit);
}
new MutationObserver(scheduleHeaderFit).observe(tabStrip, {
  childList: true,
  characterData: true,
  subtree: true
});
// The sync-size button appears only in browser-size mode; the row gets wider.
new MutationObserver(scheduleHeaderFit).observe(actionsMenu, {
  attributes: true,
  attributeFilter: ["hidden"],
  subtree: true
});
scheduleHeaderFit();

// ---------------------------------------------------------------------------
// Input debug recorder
// ---------------------------------------------------------------------------
// IME and dictation problems only reproduce on a real phone, where there is no
// devtools console. While this recorder is on, every relevant DOM event and
// every byte we hand to the PTY stream to `POST /web/debug`, which appends it
// to `~/.rterminal/web-debug/web-debug.log` (also readable through
// `GET /web/debug/log`). Nothing is summarised locally: the log is the ground
// truth for what the browser actually reported.

let webAuthorized = false;
