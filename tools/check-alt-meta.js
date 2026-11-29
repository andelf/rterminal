// Regression probe: on macOS the browser's Option key must act as Meta/Alt —
// Alt+D sends ESC+d, never the variant character (∂) macOS would type. Drives
// the real page in headless Chrome with a stubbed HTTP API and dispatches real
// key events through CDP, so xterm's own keyboard encoding is what is tested.
//
//   node tools/check-alt-meta.js
// Requires Chrome; override with RTERMINAL_CHROME.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const WEB = path.join(__dirname, "..", "web");
const CHROME = process.env.RTERMINAL_CHROME ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HTTP_PORT = 8902;
const CDP_PORT = 9457;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Bytes captured from POST /tabs/1/input bodies (the WebSocket-less fallback).
const inputs = [];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const json = (body, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/web/config") return json({});
  if (url.pathname === "/web/client") return json({});
  if (url.pathname === "/web/debug") return json({});
  if (url.pathname === "/web/owner") return json({ owner: null });
  if (url.pathname === "/tabs") return json({ active: 1, tabs: [{ id: 1, cols: 80, rows: 24, title: "one" }] });
  if (url.pathname === "/tabs/1/screen.ansi") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("0READY");
  }
  if (url.pathname === "/tabs/1/input" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => inputs.push(Buffer.concat(chunks)));
    return json({});
  }
  if (/^\/tabs\/1\/(activate|resize)$/.test(url.pathname)) return json({});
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
    "--user-data-dir=/tmp/rterm-alt-meta-profile",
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
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
      }
    } catch {}
    if (!ws) await sleep(100);
  }
  if (!ws) throw new Error("headless Chrome CDP unavailable");
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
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
    if (result.result.exceptionDetails) throw new Error(JSON.stringify(result.result.exceptionDetails));
    return result.result.result.value;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/web/` });
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`!!document.querySelector(".xterm-helper-textarea")`) === true) break;
    await sleep(100);
  }
  await evaluate(`document.getElementById("auth-overlay").hidden = true`);
  await evaluate(`(() => {
    const pane = [...document.querySelectorAll(".pane")].find((p) => !p.hidden);
    const field = (pane || document).querySelector(".xterm-helper-textarea");
    if (field) field.focus();
    return !!field;
  })()`);
  await sleep(300);

  // Press and release one key with Alt held, exactly as macOS delivers it:
  // keydown/keyup carry the Alt flag; the keypress would carry the variant
  // character as text (Option+D → ∂, Option+S → ß).
  const altKey = async (key, code, vk, variantText) => {
    const base = {
      key, code,
      windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      modifiers: 1 // Alt
    };
    await send("Input.dispatchKeyEvent", { ...base, type: "rawKeyDown" });
    if (variantText) {
      await send("Input.dispatchKeyEvent", { ...base, type: "char", text: variantText });
    }
    await send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    await sleep(200);
  };

  const taken = () => inputs.length;
  const since = (mark) => Buffer.concat(inputs.slice(mark));

  // Alt+D: the terminal must receive ESC d (1b 64). The char event with the
  // variant text simulates the keypress macOS would deliver — with Meta
  // behaviour xterm cancels the key at keydown, so the variant never reaches
  // onData.
  inputs.length = 0;
  await altKey("d", "KeyD", 68, "∂");
  const altD = since(0);
  const altDOk = altD.equals(Buffer.from([0x1b, 0x64]));
  console.log(altDOk ? "PASS: Alt+D sends ESC d"
    : `FAIL: Alt+D sent ${altD.toString("hex") || "(nothing)"}`);

  // Alt+Backspace: ESC DEL (1b 7f) — the word-delete chord.
  inputs.length = 0;
  await altKey("Backspace", "Backspace", 8);
  const altBs = since(0);
  const altBsOk = altBs.equals(Buffer.from([0x1b, 0x7f]));
  console.log(altBsOk ? "PASS: Alt+Backspace sends ESC DEL"
    : `FAIL: Alt+Backspace sent ${altBs.toString("hex") || "(nothing)"}`);

  // Alt+ArrowLeft: ESC + the arrow sequence (word jump in most shells).
  inputs.length = 0;
  const leftBase = {
    key: "ArrowLeft", code: "ArrowLeft",
    windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37, modifiers: 1
  };
  await send("Input.dispatchKeyEvent", { ...leftBase, type: "rawKeyDown" });
  await send("Input.dispatchKeyEvent", { ...leftBase, type: "keyUp" });
  await sleep(200);
  const altLeft = since(0);
  const altLeftOk = altLeft.equals(Buffer.from("\x1b[D")) ||
    altLeft.equals(Buffer.from("\x1bb"));
  console.log(altLeftOk ? "PASS: Alt+Left sends an Alt arrow sequence"
    : `FAIL: Alt+Left sent ${altLeft.toString("hex") || "(nothing)"}`);

  // Plain D afterwards must still be a plain byte: the Alt press must not
  // latch anything.
  inputs.length = 0;
  const plainBase = {
    key: "d", code: "KeyD",
    windowsVirtualKeyCode: 68, nativeVirtualKeyCode: 68, modifiers: 0
  };
  await send("Input.dispatchKeyEvent", { ...plainBase, type: "keyDown", text: "d", unmodifiedText: "d" });
  await send("Input.dispatchKeyEvent", { ...plainBase, type: "keyUp" });
  await sleep(200);
  const plainD = since(0);
  const plainDOk = plainD.equals(Buffer.from("d"));
  console.log(plainDOk ? "PASS: plain D after Alt is unaffected"
    : `FAIL: plain D sent ${plainD.toString("hex") || "(nothing)"}`);

  chrome.kill("SIGKILL");
  server.close();
  ws.close();
  if (!altDOk || !altBsOk || !altLeftOk || !plainDOk) process.exitCode = 1;
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
