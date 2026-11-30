// Regression probe for the Android soft-keyboard focus bounce.
//
// Chrome reports a full-height visual viewport in the middle of the soft
// keyboard's open animation. The keyboard-close branch used to blur whatever
// had focus, so that momentary sample tore down the Android IME connection and
// the terminal stopped accepting input until the user tapped again.
//
// Drives the real page code in headless Chrome with a stubbed HTTP API and a
// simulated soft keyboard (visual viewport shrink/restore). Never talks to a
// live rterminal instance.
//
//   node tools/check-android-ime.js
//
// Requires Chrome; override its path with RTERMINAL_CHROME.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const WEB = path.join(__dirname, "..", "web");
const CHROME = process.env.RTERMINAL_CHROME ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HTTP_PORT = 8905;
const CDP_PORT = 9462;
const TABS = {
  active: 1,
  tabs: [
    { id: 1, cols: 80, rows: 24, title: "one" },
    { id: 2, cols: 80, rows: 24, title: "two" }
  ]
};
const INPUTS = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const json = (body, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/web/config") return json({});
  if (url.pathname === "/web/client" || url.pathname === "/web/debug") return json({});
  if (url.pathname === "/web/owner") return json({ owner: null });
  if (url.pathname === "/tabs") return json(TABS);
  const activation = url.pathname.match(/^\/tabs\/(\d+)\/activate$/);
  if (activation && req.method === "POST") {
    TABS.active = Number(activation[1]);
    return json({});
  }
  const input = url.pathname.match(/^\/tabs\/(\d+)\/input$/);
  if (input && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      INPUTS.push(body);
      json({});
    });
    return;
  }
  if (/^\/tabs\/\d+\/screen\.ansi$/.test(url.pathname)) {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("0");
  }
  if (/^\/tabs\/\d+\/(activate|resize)$/.test(url.pathname)) return json({});
  if (/^\/tabs\/\d+\/screen$/.test(url.pathname)) return json({ screen: "" });
  if (url.pathname === "/web/" || url.pathname === "/web/index.html") {
    const html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(html);
  }
  if (url.pathname.startsWith("/web/")) {
    const file = path.join(WEB, url.pathname.slice("/web/".length));
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      const type = file.endsWith(".js") ? "text/javascript"
        : file.endsWith(".css") ? "text/css" : "application/octet-stream";
      res.writeHead(200, { "content-type": type });
      return res.end(fs.readFileSync(file));
    }
  }
  res.writeHead(404);
  res.end("not found");
});

async function main() {
  await new Promise((r) => server.listen(HTTP_PORT, "127.0.0.1", r));
  const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${CDP_PORT}`,
    "--user-data-dir=/tmp/rterm-android-ime-profile",
    "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "about:blank"
  ], { stdio: "ignore" });

  let ws;
  let nextId = 0;
  const pending = new Map();
  for (let i = 0; i < 100 && !ws; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.onopen = resolve;
          ws.onerror = reject;
        });
      }
    } catch {}
    if (!ws) await sleep(100);
  }
  if (!ws) throw new Error("headless Chrome CDP unavailable");
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true
    });
    if (result.result.exceptionDetails) {
      throw new Error(JSON.stringify(result.result.exceptionDetails));
    }
    return result.result.result.value;
  };

  // Mirrors the phone: a 390x844 viewport where the soft keyboard takes 224px.
  const FULL_HEIGHT = 844;
  const KEYBOARD_HEIGHT = 620;
  const setHeight = async (height) => {
    await send("Emulation.setDeviceMetricsOverride", {
      width: 390, height, deviceScaleFactor: 1, mobile: true
    });
    // scheduleFit debounces 80ms and the debug recorder 250ms.
    await sleep(450);
  };
  const viewportState = () => evaluate(`(() => {
    const el = document.activeElement;
    const editors = [...document.querySelectorAll(".xterm-helper-textarea, #staged-input")];
    const slot = el ? editors.indexOf(el) : -1;
    const focus = el
      ? el.tagName + (el.id ? "#" + el.id : "") + (slot >= 0 ? "@" + slot : "")
      : "null";
    return {
      vh: visualViewport.height, kb: keyboardInset,
      normal: normalViewportHeight, focus
    };
  })()`);

  await send("Emulation.setDeviceMetricsOverride", {
    width: 390, height: FULL_HEIGHT, deviceScaleFactor: 1, mobile: true
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/web/` });
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`document.querySelectorAll(".xterm-helper-textarea").length`) === 2) break;
    await sleep(100);
  }
  const panes = await evaluate(`document.querySelectorAll(".xterm-helper-textarea").length`);
  if (panes !== 2) throw new Error(`expected 2 terminals, got ${panes}`);
  await evaluate(`document.getElementById("auth-overlay").hidden = true`);

  // Focus the active terminal as a tap does.
  await evaluate(`document.querySelectorAll(".xterm-helper-textarea")[0].focus()`);
  let state = await viewportState();
  const focusOk = state.focus === "TEXTAREA@0";
  console.log(`focus: ${state.focus}`);
  console.log(focusOk ? "PASS: terminal holds focus" : "FAIL: terminal has no focus");

  // The soft keyboard opens: the visual viewport shrinks.
  await setHeight(KEYBOARD_HEIGHT);
  state = await viewportState();
  const openOk = state.kb >= 120 && state.focus === "TEXTAREA@0";
  console.log(`keyboard open: inset=${state.kb} vh=${state.vh} focus=${state.focus}`);
  console.log(openOk ? "PASS: keyboard open keeps terminal focus"
    : "FAIL: keyboard open lost terminal focus");

  // Chrome momentarily reports a full-height viewport while the keyboard is
  // still on its way up. This must not be treated as a real close.
  await setHeight(FULL_HEIGHT);
  state = await viewportState();
  const bounceOk = state.focus === "TEXTAREA@0";
  console.log(`open bounce: inset=${state.kb} vh=${state.vh} focus=${state.focus}`);
  console.log(bounceOk ? "PASS: keyboard bounce keeps terminal focus"
    : "FAIL: keyboard bounce blurred the terminal");

  // The keyboard comes back and typing must still reach the PTY.
  await setHeight(KEYBOARD_HEIGHT);
  await send("Input.insertText", { text: "你" });
  await sleep(500);
  const typed = INPUTS.some((body) => body.includes("你"));
  state = await viewportState();
  console.log(`typing: focus=${state.focus} inputs=${JSON.stringify(INPUTS)}`);
  console.log(typed ? "PASS: typing after the bounce reaches the PTY"
    : "FAIL: typing after the bounce was dropped");

  chrome.kill("SIGKILL");
  server.close();
  ws.close();
  if (!focusOk || !openOk || !bounceOk || !typed) process.exitCode = 1;
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
