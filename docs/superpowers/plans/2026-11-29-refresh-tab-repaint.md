# Refresh tabs 强制重绘 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the `#refresh` button force one full ANSI snapshot of the active tab so an incomplete view after lost WebSocket events can be repaired.

**Architecture:** Extract the snapshot fetch/repaint block already inside `poll()` into `fetchSnapshot(tab)` in `web/client.js`; call it from both `poll()` and the Refresh click after `refresh()` finishes. No server change, no new endpoint; existing 401/409, IME deferral and ownership gates still apply.

**Tech Stack:** browser JS (no bundler), headless Chrome CDP regression script (Node built-ins only), Rust `cargo check`/`cargo test` for the AGENTS.md compile gate.

---

### Task 1: Write the failing browser regression test

**Files:**
- Create: `tools/check-refresh-repaint.js`

- [ ] **Step 1: Create the test file**

```js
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
  if (/^\/tabs\/1\/(input|activate|resize)$/.test(url.pathname)) return json({});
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

  chrome.kill("SIGKILL");
  server.close();
  ws.close();
  if (!repainted || !bystanderSafe) process.exitCode = 1;
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
```

- [ ] **Step 2: Run it and verify it fails for the right reason**

Run: `node tools/check-refresh-repaint.js`
Expected: first line `FAIL: no forced repaint (writes: ...)` — the current Refresh handler never requests `screen.ansi`; second line may PASS because no repaint happens at all. If the script errors on CDP startup, fix the harness before proceeding.

---

### Task 2: Extract `fetchSnapshot()` and force it from the Refresh button

**Files:**
- Modify: `web/client.js:378-402` (`poll()` block)
- Modify: `web/client.js:964` (Refresh click binding)
- Modify: `web/index.html:37` (`#refresh` title) and `web/index.html:123` (client `?v=`)

- [ ] **Step 1: Replace the `poll()` block with the extracted helper**

In `web/client.js`, replace the whole `async function poll(tab) { ... }` block with:

```js
async function fetchSnapshot(tab) {
  if (state.clientBlocked || state.active !== tab.id) return;
  try {
    const raw = await api(`/tabs/${tab.id}/screen.ansi`);
    if (state.active !== tab.id || !raw) return;
    const alt = raw[0] === "1";
    const ansi = raw.slice(1);
    if (isCompositionInput(tab)) {
      // Defer, do not drop: the PTY keeps running while the user composes.
      tab.pendingPaint = { alt, ansi };
    } else {
      paintSnapshot(tab, alt, ansi);
      clearError();
      statusEl.textContent = `tab ${tab.id} · ${tab.term.cols}×${tab.term.rows}`;
    }
  } catch (error) {
    report(error);
  }
}

async function poll(tab) {
  syncConnection();
  await fetchSnapshot(tab);
  if (state.clientBlocked || state.active !== tab.id) return;
  if (!tab.socket && tab.reconnectTimer === null) {
    tab.timer = setTimeout(() => poll(tab), 100);
  }
}
```

This preserves the 100 ms fallback polling loop; `fetchSnapshot()` owns the request, decode, IME deferral, paint and error reporting.

- [ ] **Step 2: Make the Refresh click force one snapshot after sync**

Replace the binding at `web/client.js` line 964 with:

```js
document.getElementById("refresh").addEventListener("click", () => {
  // Lost WS increments can leave the view incomplete. Re-sync the tab list,
  // then force one full ANSI snapshot of whatever tab is active now.
  Promise.resolve(refresh()).then(() => {
    const tab = currentTab();
    if (tab) fetchSnapshot(tab);
  });
});
```

`Promise.resolve()` is required because `refresh()` returns `undefined` when a sync is already in flight.

- [ ] **Step 3: Update the button hint and asset version**

In `web/index.html`, change the `#refresh` button's `title` from `Refresh tabs` to `Refresh tabs and repaint the current terminal`, and bump only the client script query to `?v=20261129-4`. Leave the other module versions alone.

- [ ] **Step 4: Run the regression test**

Run: `node tools/check-refresh-repaint.js`
Expected output: both `PASS: Refresh forced a full snapshot repaint` and `PASS: bystander page is not repainted`.

- [ ] **Step 5: Run the existing focus probe and the compile/test gate**

Run: `node tools/check-focus.js && node --check web/client.js && git diff --check`
Expected: all four focus checks PASS, no syntax or whitespace errors.

Run: `cargo check --quiet && cargo test --quiet`
Expected: 132 Rust tests pass, 0 failed.

- [ ] **Step 6: Commit**

```bash
git add web/client.js web/index.html tools/check-refresh-repaint.js
git commit -m "fix(web): repaint the active terminal when Refresh is clicked"
```

---

### Task 3: Document the manual recovery path

**Files:**
- Modify: `README.md:148` (web client behavior bullets)

- [ ] **Step 1: Add one sentence to the tab-strip bullet**

Change the existing bullet:

```md
- The tab strip mirrors the native window's tab list (stable ids, titles, active tab). `+` / `×` / click create, close and activate real tabs.
```

to:

```md
- The tab strip mirrors the native window's tab list (stable ids, titles, active tab). `+` / `×` / click create, close and activate real tabs. The Refresh button re-syncs the list and forces one full `screen.ansi` repaint of the active tab, which repairs a view left incomplete by lost WebSocket increments.
```

- [ ] **Step 2: Verify and commit**

Run: `git diff --check`
Expected: no output.

```bash
git add README.md
git commit -m "docs: describe Refresh tabs forced repaint"
```
