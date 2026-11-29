// Regression probe: Refresh tabs must force one full snapshot repaint even
// when the WebSocket stream is healthy, and must not repaint a bystander.
// Drives the real page in headless Chrome with a stubbed HTTP API.
//
//   node tools/check-refresh-repaint.js
// Requires Chrome; override with RTERMINAL_CHROME.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const WEB = path.join(__dirname, "..", "web");
const CHROME = process.env.RTERMINAL_CHROME ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HTTP_PORT = 8900;
const CDP_PORT = 9455;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let screenText = "BEFORE_REFRESH";
let blocked = false;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const json = (body, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/web/config") return json({});
  if (url.pathname === "/web/client") {
    if (blocked && req.method === "POST") {
      return json({ error: "another web client owns this terminal" }, 409);
    }
    return json({});
  }
  if (url.pathname === "/web/debug") return json({});
  if (url.pathname === "/web/owner") return json({ owner: blocked ? "other" : null });
  if (url.pathname === "/tabs") return json({ active: 1, tabs: [{ id: 1, cols: 80, rows: 24, title: "one" }] });
  if (url.pathname === "/tabs/1/screen.ansi") {
    if (blocked) return json({ error: "another web client owns this terminal" }, 409);
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end(`0${screenText}`);
  }
  if (/^\/tabs\/1\/(activate)$/.test(url.pathname)) return json({});
  if (url.pathname === "/tabs/1/resize") {
    // A slow resize proves size changes wait for the grid change before
    // asking for a snapshot; the snapshot token flips only once the resize
    // lands.
    setTimeout(() => {
      screenText = "AFTER_RESIZE";
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }, 300);
    return;
  }
  if (/^\/tabs\/1\/(input)$/.test(url.pathname)) return json({});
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
    "--user-data-dir=/tmp/rterm-refresh-repaint-profile",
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
  const tap = async (selector) => {
    const box = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!box) throw new Error(`missing ${selector}`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
    }
    await sleep(400);
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/web/` });
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`!!document.querySelector(".xterm-helper-textarea")`) === true) break;
    await sleep(100);
  }
  await evaluate(`document.getElementById("auth-overlay").hidden = true`);
  // Record what xterm actually receives, not just what the stub returned.
  await evaluate(`(() => {
    window.__writes = [];
    const original = Terminal.prototype.write;
    Terminal.prototype.write = function (data, ...rest) {
      window.__writes.push(String(data));
      return original.call(this, data, ...rest);
    };
  })()`);

  screenText = "AFTER_REFRESH";
  await evaluate(`window.__writes = []`);
  await tap("#refresh");
  const written = await evaluate(`window.__writes.join("|")`);
  const repainted = written.includes("AFTER_REFRESH");
  console.log(repainted ? "PASS: Refresh forced a full snapshot repaint"
    : `FAIL: no forced repaint (writes: ${written})`);

  blocked = true;
  screenText = "BLOCKED_REFRESH";
  await evaluate(`window.__writes = []`);
  await tap("#refresh");
  const blockedWrites = await evaluate(`window.__writes.join("|")`);
  const bystanderSafe = !blockedWrites.includes("BLOCKED_REFRESH");
  console.log(bystanderSafe ? "PASS: bystander page is not repainted"
    : `FAIL: bystander repainted (writes: ${blockedWrites})`);

  // Back to owner for the Sync size scenario: switch to Browser size, then
  // Sync size must wait for the resize to land before pulling the snapshot.
  blocked = false;
  screenText = "BEFORE_RESIZE";
  await tap("#size-mode");
  const syncVisible = await evaluate(`!document.getElementById("sync-size").hidden`);
  if (!syncVisible) throw new Error("sync-size button did not appear in browser mode");
  await evaluate(`window.__writes = []`);
  await tap("#sync-size");
  await sleep(700);
  const syncWrites = await evaluate(`window.__writes.join("|")`);
  const synced = syncWrites.includes("AFTER_RESIZE") && !syncWrites.includes("BEFORE_RESIZE");
  console.log(synced ? "PASS: Sync size repaints after the resize lands"
    : `FAIL: Sync size snapshot order wrong (writes: ${syncWrites})`);

  // A font change in browser mode may change the grid; the repaint must also
  // wait for that resize. PC size mode never resizes, so no repaint at all.
  screenText = "BEFORE_FONT";
  await tap("#size-mode");
  await evaluate(`window.__writes = []`);
  await tap("#font-larger");
  await sleep(700);
  const fontPcWrites = await evaluate(`window.__writes.join("|")`);
  const pcQuiet = !fontPcWrites.includes("AFTER_RESIZE") && !fontPcWrites.includes("BEFORE_FONT");
  console.log(pcQuiet ? "PASS: PC-size font change does not repaint"
    : `FAIL: PC-size font change repainted (writes: ${fontPcWrites})`);

  await tap("#size-mode");
  await evaluate(`window.__writes = []`);
  await tap("#font-larger");
  await sleep(700);
  const fontBrowserWrites = await evaluate(`window.__writes.join("|")`);
  const fontSynced = fontBrowserWrites.includes("AFTER_RESIZE") && !fontBrowserWrites.includes("BEFORE_FONT");
  console.log(fontSynced ? "PASS: browser-size font change repaints after resize"
    : `FAIL: font change snapshot order wrong (writes: ${fontBrowserWrites})`);

  chrome.kill("SIGKILL");
  server.close();
  ws.close();
  if (!repainted || !bystanderSafe || !synced || !pcQuiet || !fontSynced) process.exitCode = 1;
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
