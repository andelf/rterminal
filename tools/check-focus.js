// Regression probe for the web client's focus baseline: only the active
// terminal's helper textarea or the bottom quick-input may hold focus.
// Drives real page code in headless Chrome with a stubbed HTTP API.
//
//   node tools/check-focus.js
//
// Requires Chrome; override its path with RTERMINAL_CHROME.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const WEB = path.join(__dirname, "..", "web");
const CHROME = process.env.RTERMINAL_CHROME ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HTTP_PORT = 8899;
const CDP_PORT = 9444;
const TABS = {
  active: 1,
  tabs: [
    { id: 1, cols: 80, rows: 24, title: "one" },
    { id: 2, cols: 80, rows: 24, title: "two" }
  ]
};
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
  if (url.pathname === "/tabs") {
    if (req.method !== "POST") return json(TABS);
    const dto = {
      id: TABS.tabs.length + 1, cols: 80, rows: 24, title: `tab ${TABS.tabs.length + 1}`
    };
    TABS.tabs.push(dto);
    TABS.active = dto.id;
    return json(dto, 201);
  }
  const activation = url.pathname.match(/^\/tabs\/(\d+)\/activate$/);
  if (activation && req.method === "POST") {
    TABS.active = Number(activation[1]);
    return json({});
  }
  if (/^\/tabs\/\d+\/screen\.ansi$/.test(url.pathname)) {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("0");
  }
  if (/^\/tabs\/\d+\/(input|activate|resize)$/.test(url.pathname)) return json({});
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
    "--user-data-dir=/tmp/rterm-focus-check-profile",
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
    if (result.result.exceptionDetails) throw new Error(JSON.stringify(result.result.exceptionDetails));
    return result.result.result.value;
  };
  const active = () => evaluate(`(() => {
    const el = document.activeElement;
    if (!el) return "null";
    const editors = [...document.querySelectorAll(".xterm-helper-textarea, #staged-input")];
    const slot = editors.indexOf(el);
    return el.tagName + (el.id ? "#" + el.id : "") + (slot >= 0 ? "@" + slot : "");
  })()`);
  const tap = async (selector) => {
    const box = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!box) throw new Error(`missing ${selector}`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", {
        type, x: box.x, y: box.y, button: "left", clickCount: 1
      });
    }
    await sleep(200);
  };
  const tapAt = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", {
        type, x, y, button: "left", clickCount: 1
      });
    }
    await sleep(200);
  };
  const pressKey = async (key, code, vk) => {
    for (const type of ["keyDown", "keyUp"]) {
      await send("Input.dispatchKeyEvent", {
        type, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk
      });
    }
    await sleep(100);
  };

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

  // Focus the first terminal as typing would, then switch tabs via the strip.
  await evaluate(`document.querySelectorAll(".xterm-helper-textarea")[0].focus()`);
  const before = await active();
  await evaluate(`document.activeElement.blur()`);
  await tap("#tabs .tab:nth-child(2)");
  const after = await active();

  const ok = before === "TEXTAREA@0" && after === "TEXTAREA@1";
  console.log(`focus before tab switch: ${before}`);
  console.log(`focus after tab switch:  ${after}`);
  console.log(ok ? "PASS: tab switch keeps keyboard focus in the new terminal"
    : "FAIL: tab switch lost terminal focus");

  // Tab from the quick input must not hand focus to its submit button.
  await evaluate(`document.getElementById("staged-input").focus()`);
  await pressKey("Tab", "Tab", 9);
  const afterTab = await active();
  const tabOk = afterTab === "INPUT#staged-input@2";
  console.log(`focus after Tab from quick input: ${afterTab}`);
  console.log(tabOk ? "PASS: Tab keeps focus in the quick input"
    : "FAIL: Tab moved focus off the quick input");

  // Opening Help must not hand focus to its close button either.
  await evaluate(`document.getElementById("staged-input").focus()`);
  await tap("#help-button");
  const afterHelp = await active();
  const helpVisible = await evaluate(`!document.getElementById("help-overlay").hidden`);
  const helpOk = afterHelp === "INPUT#staged-input@2" && helpVisible;
  console.log(`focus after opening Help: ${afterHelp} (overlay ${helpVisible})`);
  console.log(helpOk ? "PASS: Help leaves focus in the quick input"
    : "FAIL: Help moved focus to a button");

  // Empty space between controls is not an editor either: tapping it must not
  // move focus to BODY and dismiss the OS keyboard.
  await pressKey("Escape", "Escape", 27);
  const stripSpot = await evaluate(`(() => {
    const strip = document.getElementById("tabs");
    const r = strip.getBoundingClientRect();
    for (let f = 0.9; f >= 0.5; f -= 0.05) {
      const x = r.left + r.width * f;
      const y = r.top + r.height / 2;
      const el = document.elementFromPoint(x, y);
      if (el && !el.closest("button, .tab, input, textarea")) {
        return { x, y, hit: el.id || String(el.className) || el.tagName };
      }
    }
    return null;
  })()`);
  if (!stripSpot) throw new Error("no empty tabstrip spot");
  await evaluate(`document.querySelector(".pane:not([hidden]) .xterm-helper-textarea").focus()`);
  const beforeTopBlank = await active();
  await tapAt(stripSpot.x, stripSpot.y);
  const afterTopBlank = await active();
  const topBlankOk = beforeTopBlank.startsWith("TEXTAREA") && afterTopBlank === beforeTopBlank;
  console.log(`top blank (${stripSpot.hit}): ${beforeTopBlank} -> ${afterTopBlank}`);
  console.log(topBlankOk ? "PASS: empty top bar keeps terminal focus"
    : "FAIL: empty top bar moved terminal focus");

  await evaluate(`document.querySelector(".pane:not([hidden]) .xterm-helper-textarea").focus()`);
  const beforeBottomBlank = await active();
  await tap("#status");
  const afterBottomBlank = await active();
  const bottomBlankOk = beforeBottomBlank.startsWith("TEXTAREA") && afterBottomBlank === beforeBottomBlank;
  console.log(`bottom blank: ${beforeBottomBlank} -> ${afterBottomBlank}`);
  console.log(bottomBlankOk ? "PASS: empty status bar keeps terminal focus"
    : "FAIL: empty status bar moved terminal focus");

  await evaluate(`document.getElementById("staged-input").focus()`);
  await tap("#status");
  const afterBottomInput = await active();
  const bottomInputOk = afterBottomInput === "INPUT#staged-input@2";
  console.log(`bottom blank with quick input: ${afterBottomInput}`);
  console.log(bottomInputOk ? "PASS: empty status bar keeps quick-input focus"
    : "FAIL: empty status bar moved quick-input focus");

  // Creating a tab must leave the new terminal ready for typing without a tap.
  await pressKey("Escape", "Escape", 27);
  await evaluate(`document.querySelector(".pane:not([hidden]) .xterm-helper-textarea").focus()`);
  // Safari/iPad can blur the helper textarea when a button's pointerdown is
  // cancelled; the hand-off must not depend on the DOM still saying so when
  // the async POST /tabs completes.
  await evaluate(`document.activeElement.blur()`);
  await tap("#new-tab");
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`document.querySelectorAll(".xterm-helper-textarea").length`) === 3) break;
    await sleep(100);
  }
  await sleep(200);
  const afterNew = await active();
  const newOk = afterNew === "TEXTAREA@2";
  console.log(`focus after creating a tab: ${afterNew}`);
  console.log(newOk ? "PASS: new terminal takes focus" : "FAIL: new terminal has no focus");

  chrome.kill("SIGKILL");
  server.close();
  ws.close();
  if (!ok || !tabOk || !helpOk || !topBlankOk || !bottomBlankOk || !bottomInputOk || !newOk) {
    process.exitCode = 1;
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
