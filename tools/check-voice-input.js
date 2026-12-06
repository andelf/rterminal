// Regression probe for voice input that arrives in chunks.
//
// Android dictation can commit the first recognised character as a one-character
// insertText and then deliver the rest of the utterance (or re-insert the whole
// sentence) in a later event. The first chunk must not reset the utterance
// mirror, otherwise the second event resends that first character.
//
// Drives the real page code in headless Chrome with a stubbed HTTP API.
//
//   node tools/check-voice-input.js
//
// Requires Chrome; override its path with RTERMINAL_CHROME.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const WEB = path.join(__dirname, "..", "web");
const CHROME = process.env.RTERMINAL_CHROME ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HTTP_PORT = 8906;
const CDP_PORT = 9463;
const TABS = {
  active: 1,
  tabs: [{ id: 1, cols: 80, rows: 24, title: "one" }]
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
    "--user-data-dir=/tmp/rterm-voice-input-profile",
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

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/web/` });
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`document.querySelectorAll(".xterm-helper-textarea").length`) === 1) break;
    await sleep(100);
  }
  const panes = await evaluate(`document.querySelectorAll(".xterm-helper-textarea").length`);
  if (panes !== 1) throw new Error(`expected 1 terminal, got ${panes}`);
  await evaluate(`document.getElementById("auth-overlay").hidden = true`);
  const floating = await evaluate(`(async () => {
    await new Promise(requestAnimationFrame);
    const panel = document.getElementById("asr-float");
    const handle = document.getElementById("asr-drag");
    const mic = document.getElementById("asr-mic");
    const help = document.getElementById("help-overlay");
    const before = panel.getBoundingClientRect();
    handle.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 12, button: 0, clientX: before.left, clientY: before.top, bubbles: true }));
    handle.dispatchEvent(new PointerEvent("pointermove", { pointerId: 12, clientX: -1000, clientY: -1000, bubbles: true }));
    handle.dispatchEvent(new PointerEvent("pointerup", { pointerId: 12, bubbles: true }));
    const edge = panel.getBoundingClientRect();
    const stored = localStorage.getItem("rterminal.asrPosition.v1");
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    const moved = panel.getBoundingClientRect();
    help.hidden = false;
    await Promise.resolve();
    const modalBlocked = panel.inert;
    help.hidden = true;
    await Promise.resolve();
    return { edge: { left: edge.left, top: edge.top }, moved: moved.left - edge.left,
      stored: Boolean(stored), idle: mic.dataset.state, modalBlocked, restored: !panel.inert };
  })()`);
  if (floating.edge.left < 0 || floating.edge.top < 0 || floating.moved !== 10 ||
      !floating.stored || floating.idle !== "idle" || !floating.modalBlocked || !floating.restored) {
    throw new Error(`floating voice control: ${JSON.stringify(floating)}`);
  }
  await evaluate(`document.querySelector(".xterm-helper-textarea").focus()`);

  // Dictation replaces the whole field on each settle (select-all + insert),
  // so simulate that shape instead of appending at the caret.
  const dictate = async (text, wait) => {
    await evaluate(`(() => {
      const el = document.querySelector(".xterm-helper-textarea");
      el.setSelectionRange(0, el.value.length);
    })()`);
    await send("Input.insertText", { text });
    await sleep(wait);
  };

  // First chunk: dictation commits one character. The page sends it right away
  // so the user sees progress, then the browser (or xterm) clears the field.
  await dictate("你", 300);

  // Second chunk: the rest of the utterance, or the whole sentence re-inserted
  // after a select-all replace. Only the missing tail may reach the PTY.
  await dictate("你好世界", 400);

  // A third settle: recognition extends the same sentence again.
  await dictate("你好世界吗", 400);

  // An IME may also append a new fragment instead of replacing the sentence.
  await evaluate(`(() => {
    const el = document.querySelector(".xterm-helper-textarea");
    el.setSelectionRange(el.value.length, el.value.length);
  })()`);
  await send("Input.insertText", { text: "！" });
  await sleep(300);

  const joined = INPUTS.join("");

  // Normal keys must still be sent one by one, including a repeated character.
  const typeKey = async (text, code, vk) => {
    for (const type of ["keyDown", "keyUp"]) {
      await send("Input.dispatchKeyEvent", {
        type, key: text, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        ...(type === "keyDown" ? { text, unmodifiedText: text } : {})
      });
    }
    await sleep(120);
  };
  const beforeKeys = INPUTS.length;
  await typeKey("a", "KeyA", 65);
  await typeKey("a", "KeyA", 65);
  await typeKey("b", "KeyB", 66);
  await sleep(300);
  const keys = INPUTS.slice(beforeKeys).join("");

  // A repeated printable key right after a key whose beforeinput lands late
  // (Safari emits it after onData) must not be mistaken for a replay.
  const beforeCd = INPUTS.length;
  for (const [key, code, vk] of [
    ["c", "KeyC", 67], ["d", "KeyD", 68], [" ", "Space", 32],
    [".", "Period", 190], [".", "Period", 190]
  ]) {
    await typeKey(key, code, vk);
  }
  await sleep(300);
  const cd = INPUTS.slice(beforeCd).join("");

  // Same shape for a doubled dash: a keyword, a space, then the same
  // punctuation key twice.
  const beforeDash = INPUTS.length;
  for (const [key, code, vk] of [
    ["e", "KeyE", 69], ["c", "KeyC", 67], ["h", "KeyH", 72], ["o", "KeyO", 79],
    [" ", "Space", 32], ["-", "Minus", 189], ["-", "Minus", 189]
  ]) {
    await typeKey(key, code, vk);
  }
  await sleep(300);
  const dash = INPUTS.slice(beforeDash).join("");

  const voiceOk = joined === "你好世界吗！";
  const keysOk = keys === "aab";
  const cdOk = cd === "cd ..";
  const dashOk = dash === "echo --";
  console.log(`voice PTY input: ${JSON.stringify(joined)}`);
  console.log(voiceOk ? "PASS: chunked voice input is not duplicated"
    : "FAIL: chunked voice input duplicated text");
  console.log(`typed PTY input: ${JSON.stringify(keys)}`);
  console.log(keysOk ? "PASS: normal keys still arrive individually"
    : "FAIL: normal key input was altered");
  console.log(`repeated-key PTY input: ${JSON.stringify(cd)}`);
  console.log(cdOk ? "PASS: repeated key is not deduped as a replay"
    : "FAIL: repeated key was dropped");
  console.log(`repeated-dash PTY input: ${JSON.stringify(dash)}`);
  console.log(dashOk ? "PASS: doubled dash is not deduped as a replay"
    : "FAIL: doubled dash was dropped");

  chrome.kill("SIGKILL");
  server.close();
  ws.close();
  if (!voiceOk || !keysOk || !cdOk || !dashOk) process.exitCode = 1;
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
