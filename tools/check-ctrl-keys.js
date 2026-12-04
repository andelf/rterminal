// Regression probe: Ctrl+C must send ETX (0x03) on every platform, whatever
// keyCode the browser reports. Safari/macOS reports keyCode 13 (CR) for
// Ctrl+C; xterm's evaluateKeyboardEvent switches on keyCode alone and turns
// that into Enter, so ^C silently became "run the line". The client must
// recognise the chord by its physical identity (ctrlKey + code + key) before
// xterm encodes it.
//
//   node tools/check-ctrl-keys.js
//
// Requires Chrome; override its path with RTERMINAL_CHROME.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const WEB = path.join(__dirname, "..", "web");
const CHROME = process.env.RTERMINAL_CHROME ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HTTP_PORT = 8907;
const CDP_PORT = 9464;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  if (url.pathname === "/tabs") {
    return json({ active: 1, tabs: [{ id: 1, cols: 80, rows: 24, title: "one" }] });
  }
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
    "--user-data-dir=/tmp/rterm-ctrl-keys-profile",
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
  await Promise.all([send("Page.enable"), send("Runtime.enable")]);
  await send("Page.navigate", { url: `http://127.0.0.1:${HTTP_PORT}/web/` });
  let panes = 0;
  for (let i = 0; i < 100 && panes !== 1; i++) {
    panes = await evaluate(`document.querySelectorAll(".xterm-helper-textarea").length`);
    if (panes !== 1) await sleep(100);
  }
  if (panes !== 1) throw new Error(`expected 1 terminal, got ${panes}`);
  await evaluate(`(() => {
    document.getElementById("auth-overlay").hidden = true;
    document.querySelector(".xterm-helper-textarea").focus();
  })()`);


  const since = (index) => Buffer.concat(inputs.slice(index));
  const clear = () => { inputs.length = 0; };

  // CDP's dispatchKeyEvent takes windowsVirtualKeyCode/nativeVirtualKeyCode,
  // which become event.keyCode. Safari reports 13 for Ctrl+C.
  const chord = async (vk) => {
    const base = {
      key: "c", code: "KeyC", modifiers: 2,
      windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk
    };
    await send("Input.dispatchKeyEvent", { ...base, type: "rawKeyDown" });
    await send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    await sleep(300);
  };
  const pass = (label, ok, bytes) => {
    console.log(ok ? `PASS: ${label}` : `FAIL: ${label} (got ${bytes})`);
    return ok;
  };
  const only = (buf, byte) => buf.length === 1 && buf[0] === byte;

  // Safari/macOS: keyCode 13 for Ctrl+C must still be an interrupt.
  clear();
  await chord(13);
  const misreported = since(0);
  const ok1 = pass("Ctrl+C with keyCode 13 sends ETX", only(misreported, 3),
    misreported.toString("hex") || "(nothing)");

  // A well-behaved browser: keyCode 67, xterm's own encoding.
  clear();
  await chord(67);
  const normal = since(0);
  const ok2 = pass("Ctrl+C with keyCode 67 sends ETX", only(normal, 3),
    normal.toString("hex") || "(nothing)");

  chrome.kill("SIGKILL");
  server.close();
  ws.close();
  if (!ok1 || !ok2) process.exitCode = 1;
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
