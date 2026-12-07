# Agent Terminal

A GPU-accelerated terminal emulator built with [GPUI](https://github.com/zed-industries/zed) (Zed's UI framework) and [alacritty_terminal](https://github.com/alacritty/alacritty), designed as a standalone native desktop terminal (macOS and Windows) with first-class accessibility and input method support.

## Background

This project originated from a specific need: building a terminal emulator that treats **accessibility-driven input** as a first-class concern, rather than an afterthought. Traditional terminal emulators expose minimal accessibility semantics — most only forward raw key events to a PTY, leaving assistive technologies (Voice Control, screen readers, accessibility automation tools) unable to read or modify the current command line.

Agent Terminal takes a different approach:

- It maintains a **shadow input-line model** that mirrors what the user is typing in the shell
- It exposes this model to macOS Accessibility APIs as an `AXTextField`, allowing external tools to **read the current input**, **know the cursor position**, and **inject or replace text**
- It bridges bidirectionally between the native accessibility tree and the internal input state on every render frame
- It also exposes a **tmux-style HTTP control API** (single global server, all tabs addressable by stable id) so agents that prefer scripting over the AX bridge can list/create/close tabs, send raw input or named keystrokes (`Enter`, `C-c`, `Up`, `"text"`), capture screen and scrollback, and move the viewport — without needing accessibility permissions

The architecture draws from research into how Zed and Ghostty implement their terminal layers (documented in `research/terminal-implementation-research.md`), adopting the pattern of:

1. Reusing `alacritty_terminal` as the VT/ANSI state machine
2. Deriving a renderer-oriented `ScreenSnapshot` from terminal state
3. Painting through GPUI's canvas as a custom drawing surface

This is **not** intended to be a general-purpose terminal replacement. It is an exploration of what a terminal looks like when designed around agent-assisted and accessibility-first workflows.

## Architecture

```
┌─────────────────────────────────────────────────┐
│                   GPUI Window                    │
│  ┌─────────────────────────────────────────────┐│
│  │  TerminalTabs (tab bar + tab management)    ││
│  ├─────────────────────────────────────────────┤│
│  │  AgentTerminal (per-tab terminal instance)  ││
│  │  ┌─────────────┐  ┌──────────────────────┐ ││
│  │  │ PTY Session  │  │  alacritty_terminal  │ ││
│  │  │ (shell I/O)  │◄►│  Term<Listener>      │ ││
│  │  └─────────────┘  │  Processor            │ ││
│  │                    └──────────┬───────────┘ ││
│  │                               ▼             ││
│  │                    ┌──────────────────────┐ ││
│  │                    │   ScreenSnapshot     │ ││
│  │                    │   cells, cursor,     │ ││
│  │                    │   alt_screen, ...    │ ││
│  │                    └──────────┬───────────┘ ││
│  │                               ▼             ││
│  │  ┌─────────────┐  ┌──────────────────────┐ ││
│  │  │ input_line   │  │  GPUI canvas(...)    │ ││
│  │  │ (shadow      │  │  per-cell text       │ ││
│  │  │  model)      │  │  shaping + paint     │ ││
│  │  └──────┬───────┘  └──────────────────────┘ ││
│  │         ▼                                   ││
│  │  ┌──────────────────────┐                   ││
│  │  │  macOS AX Bridge     │                   ││
│  │  │  AXTextField on      │◄► VoiceControl /  ││
│  │  │  NSView              │   axcli / etc.    ││
│  │  └──────────────────────┘                   ││
│  └─────────────────────────────────────────────┘│
└─────────────────────────────────────────────────┘
```

### Key Components

| File | Responsibility |
|------|----------------|
| `input.rs` | Keyboard/mouse/IME/paste handling, input-line shadow model, AX override logic, selection and clipboard copy |
| `terminal.rs` | Core terminal state: PTY lifecycle, `Term` wiring, snapshot generation, cursor animation, scrollback dump, OSC 52 clipboard integration |
| `tabs.rs` | Multi-tab management, HTTP command handling, tab bar rendering and browser-client coordination |
| `api_server.rs` | HTTP/WebSocket listener (`axum` + `tokio`), request routing and response rendering for the tmux-style control API |
| `asr.rs` | Optional local SenseVoice recognition behind `POST /web/asr`; disabled when the model is absent or on Windows |
| `web_socket.rs` | Browser WebSocket data plane: attach snapshots, stream PTY output and accept input/control frames |
| `web_ui.rs` | Serves the xterm.js browser client; reads assets from disk in debug builds and embeds them in release builds |
| `web_ansi.rs` | Encodes `ScreenSnapshot` as an ANSI repaint (colour, cursor, alt screen and mouse mode) |
| `web_debug.rs` | Browser input-event and transmitted-byte log transport/storage |
| `snapshot_tab.rs` | Read-only snapshot tabs with scrollback, selection and copy |
| `render.rs` | GPUI `Render` implementation, per-cell canvas painting, cursor drawing and AX sync entry point |
| `api_keys.rs` | tmux-style key token parser (`Enter`, `C-c`, `"text"`, modifiers, F-keys) |
| `keyboard.rs` | Keystroke-to-terminal-byte encoding (special keys, Ctrl chords, Alt, modifiers) |
| `cli.rs` | CLI argument parsing via `clap`, including HTTP and WebSocket bind addresses |
| `platform.rs` | Platform-specific shell, font, path, menu and keyboard defaults |
| `text_utils.rs` | UTF-16 ↔ byte index conversion, word deletion and AX override heuristics |
| `color.rs` | ANSI → HSLA color mapping (named, indexed 256, dim/bright, spec RGB) |
| `tab_runtime.rs` | Per-tab counters, status and screen snapshot mirror shared with the HTTP API |
| `macos_ax.rs` | Native Objective-C bridge for accessibility value and selection-range updates |
| `main.rs` | Process entry: CLI parsing, HTTP/WebSocket bootstrap and GPUI app launch |
| `history_log.rs` | Per-tab raw PTY transcripts and metadata sidecars under `~/.rterminal/history` |
| `api_protocol.rs` | Wire types shared by HTTP/WebSocket layers and command handlers |
| `pty.rs` | PTY creation via `portable-pty` and the background reader thread |
| `input_log.rs` | Structured JSONL input event logger for debugging |

## Features

### Terminal Emulation
- Full VT/ANSI terminal emulation via `alacritty_terminal`
- ANSI color support: named, 256-color indexed palette, 24-bit true color
- Wide character rendering (CJK) with configurable ambiguous-width handling
- Cursor shapes: block, beam, underline, hidden (respects application cursor mode)
- Smooth cursor slide animation with optional trailing effect
- Alt screen buffer support (vim, less, htop, etc.)
- Scrollback history is available in normal terminal mode through mouse wheel scrolling
- Mouse reporting (click, motion, drag, scroll wheel) for terminal applications
- Bracketed paste mode
- Focus in/out events (`CSI I` / `CSI O`)
- Terminal title tracking via OSC sequences

### Input & Accessibility
- Full keyboard input: printable text, Ctrl/Alt/Shift chords, function keys, special keys
- macOS IME integration via `NSTextInputClient` (Chinese/Japanese/Korean input)
- Input-line shadow model synchronized to macOS Accessibility tree as `AXTextField`
- Bidirectional AX bridge: external tools can read and modify the current command line
- AX override guard window (250ms) to avoid conflict between local typing and external edits
- Paste support with `Cmd+V` / `Ctrl+Shift+V`
- Large paste guard: confirmation dialog for multi-line or high non-ASCII content
- `\n` → `\r` conversion in paste for correct behavior in tmux/vi

### Multi-Tab
- `Cmd+T` to open new tabs, `Cmd+W` to close
- `Ctrl+Tab` / `Cmd+Shift+]` / `Cmd+Shift+[` for tab navigation
- `Cmd+1` through `Cmd+0` for direct tab switching
- Snapshot tabs: `Cmd+Shift+S` captures a read-only, scrollable copy of the current terminal

### Appearance
- Custom transparent title bar with native traffic light controls
- Startup window centred at half the primary display's width and height (1000×520 fallback)
- Two themes: Default (dark) and Eye Care (green-tinted dark)
- Configurable font family and fallback fonts
- Font zoom with `Cmd+` / `Cmd-`
- Configurable double-width character overrides
- Option key behavior: Meta/Alt (default) or native macOS character input (`--no-option-as-meta`); macOS Alt+key sends ESC + the base key even when the OS layout reports a variant character (Option+D → `ESC d`, never `∂`). The web client does the same via xterm's `macOptionIsMeta`.

### HTTP Control API
A single global HTTP server (default `127.0.0.1:7878`, override with `--api-addr`) lets external agents drive any tab. Stable numeric tab ids, plus the alias `active` for the currently-focused tab. Startup requires a shared token supplied with `--web-token <TOKEN>` or `RTERMINAL_WEB_TOKEN`. The browser has an unlock overlay that exchanges it for an HttpOnly session cookie; API clients may send `X-Rterminal-Token: <TOKEN>` or `Authorization: Bearer <TOKEN>`. Static web assets remain public; every data/control endpoint and the WebSocket handshake require authentication.

- **Tab management**: `GET /tabs` (list + active), `POST /tabs` (create, returns id+title), `DELETE /tabs/:id`, `POST /tabs/:id/activate`. Creation runs directly in the API window-context callback rather than waiting for a repaint, so it also completes while the native window is not being redrawn (for example during screen lock).
- **Observation**: `GET /tabs/:id` (DTO with title, kind, cols/rows, cursor, status, counters, note, uptime), `GET /tabs/:id/screen` (current viewport as plain text), `GET /tabs/:id/screen.ansi` (full ANSI repaint with colours/cursor for the web client), `GET /tabs/:id/scrollback?lines=N` (history + viewport, trailing padding stripped)
- **Input**: `POST /tabs/:id/input` (raw bytes), `POST /tabs/:id/keys` (tmux-style tokens: `Enter`, `C-c`, `M-x`, `Up`, `F5`, `"literal text"`, ...)
- **Viewport scroll**: `POST /tabs/:id/scroll` with JSON `{"action":"up|down|page_up|page_down|top|bottom","lines":N}`
- **Size**: `POST /tabs/:id/resize` with JSON `{"cols":100,"rows":30,"sync_window":true}`. This always resizes the native PTY grid; `sync_window:true` additionally resizes the native window to fit that grid ("Browser size" mode), so neither side scrolls.
- **Legacy aliases**: `/debug/state`, `/debug/screen`, `/debug/input`, `/debug/replace-line`, `/debug/note` all route to the active tab

A consumer-side skill lives in `.claude/skills/driving-rterminal/` with the full grammar, error semantics, and common-workflow recipes. `tools/api-smoke.sh` provides a small create/write/read/close smoke test against a running instance.

### Browser Client (`xterm.js`)

Open **http://127.0.0.1:7878/web/** while the app is running. The page is served by the same HTTP server and has no external assets — xterm.js 5.5.0 (MIT, see `web/vendor/xterm-LICENSE`) is vendored. An SVG favicon, Apple touch icon and Web App manifest with 192/512 px icons are included for browser tabs and home-screen installation. Toolbar controls use inline Lucide SVG icons (ISC, `web/vendor/lucide-LICENSE`), so they share one visual style and need no external icon service.

For development, debug builds read these assets from `web/` on every request, so editing JS/CSS only needs a browser refresh instead of a full rebuild. Set `RTERMINAL_WEB_DIR` to override the location; otherwise the app searches `web/` next to the executable, its parents, and finally the current directory. Release builds still embed the assets into the binary, so a single exe works from any cwd.

HTML and unversioned resources use `Cache-Control: no-store`. Versioned JS, CSS, icons and vendored assets use a one-year `immutable` cache. The browser client is split into `core.js`, `debug.js`, `viewport.js`, `input.js`, `keyboard.js`, `client.js`, `asr.js`, and `app.js`. After changing any browser module or `web/style.css`, increment its `?v=` value in `web/index.html`; use `?v=5.5.0` for vendored xterm and `?v=1` for the current icons. This keeps refreshes fast without leaving stale code on iOS Chrome.

- The tab strip mirrors the native window's tab list (stable ids, titles, active tab). `+` / `×` / click create, close and activate real tabs. The Refresh button re-syncs the list and forces one full `screen.ansi` repaint of the active tab, which repairs a view left incomplete by lost WebSocket increments.
- While typing, keyboard focus stays on the active terminal's helper textarea or the bottom quick input instead of the action buttons: pointer presses on buttons/tabs are cancelled before they can take focus, the empty space between them in the top bar, key toolbar, on-screen keyboard and status bar is cancelled as well, `Tab` in the quick input hands the keyboard to the terminal instead of focusing a button, opening Help leaves focus where it was, and switching tabs or creating a tab hands focus to the terminal that becomes active. Editors, dialogs and the scrollback text are exempt. The unlock field is the one dialog exception.
- Each active tab attaches a WebSocket data stream on the **same port as the HTTP API** (default `127.0.0.1:7878`). The browser discovers the port through `GET /web/config` (its `ws_port` field now equals the HTTP port) and connects to `ws(s)://<same-host>:<port>/ws/tabs/:id?client=<id>`. The server immediately sends a full ANSI snapshot (`{"type":"snapshot",...}`), then streams raw PTY output as **binary frames**; `term.write(Uint8Array)` handles split UTF-8 sequences. Resize and heartbeat are JSON control frames on the same socket; the HTTP control plane (`/tabs`, `/resize`, `/scroll`, `/web/client`, `/web/debug`) is unchanged. HTTP snapshot polling at 100 ms remains a fallback after repeated connection failures. Only one browser client may own the web session — a second one gets HTTP 409 until it explicitly uses Steal. The gate is not limited to input: a non-owner page is refused with 409 on screen reads, scrollback, resize and tab activation while the owner is live; requests without `X-Rterminal-Client` (agents, curl) are never gated. The former dedicated WS port (`--ws-addr`, default `127.0.0.1:7879`) is deprecated and ignored.
- Keyboard input goes out as binary WebSocket frames on the same PTY the native window drives (`onData` is UTF-8 encoded, `onBinary` is forwarded byte-for-byte with its one-char-per-byte shape intact). `POST /tabs/:id/input` is still accepted as a fallback while reconnecting. The Bug-icon debug recorder adds `debug=1` to the socket URL so the server logs the exact bytes that reached the PTY alongside the HTTP trace.
- A tiny embedded font supplies the four Powerline separators (`U+E0B0/E0B2/E0B4/E0B6`) used by `oh-my-posh`, so prompts render as solid triangles instead of boxes even on phones/clients without a Nerd Font installed.
- On touch devices one-finger panning reaches a wider/taller PC grid, while pinch/double-tap zoom and page overscroll are disabled. The terminal is a fixed character grid, so zoom would desynchronise cells, selection and soft-keyboard detection. If a browser still zooms, the script ignores the zoomed `visualViewport` instead of treating it as a keyboard.
- The root element and body use `visualViewport.height`, not the larger layout height that includes iPad Chrome's browser chrome. `overflow: clip` and `touch-action` are backed by document-level gesture arbitration: an inner scroller may consume a drag only while it can move in that direction, so an exactly fitted pane cannot pass vertical scrolling to `HTML`. Keyboard close resets root scrolling and clears residual focus from non-terminal editors only: the terminal's helper textarea is never blurred, because a momentary full-height sample during the soft keyboard's open animation would otherwise tear down the Android IME connection and the keyboard would not reappear until another tap. Capture-phase diagnostics distinguish root, pane, xterm and staged-input scrolling.
- The view follows the live cursor on both axes after each keystroke. Once you pan/drag away it stops following until the next input, so history stays where you put it; programmatic repaints do not count as user scrolling.
- IME input is gated by real DOM flags, not string guessing: `compositionstart/update/end`, `InputEvent.isComposing` and `inputType=insertCompositionText` on xterm's hidden textarea. Pre-edit text (half-formed pinyin/CJK) is never sent to the PTY, and the full-screen ANSI repaint is deferred while a composition is active so it cannot cut off the composition view; the newest snapshot is painted once on `compositionend`. iOS often fires no composition events and reports `isComposing=false`, so the flags are tracked locally as a second gate, and tab switches clear a stale gate.
- Direct xterm text input follows one invariant: **the hidden textarea's `value` is the document, and the PTY is kept as an exact projection of it.** Every route that can carry text — `onData`, the raw `input` event, `compositionend` — calls the same idempotent reconciler with the same value, so listener order cannot change the outcome and no route can double-send.
  - `data` is not trustworthy. A captured iPad session contains both shapes for the same dictation: `data="测试一下"` (the whole sentence re-inserted after select-all) and `data="内容"` (only the new fragment), while `value` was always the post-insert text. xterm forwards `data` verbatim and never reads or clears `value` (verified in the vendored 5.5.0 source), so anything trusting `data` either duplicates or loses text.
  - **Ordering, measured not assumed:** xterm registers its `input` listener inside `term.open()`, the client adds its own afterwards. On the same target element capture does *not* win — listeners run in registration order — so `onData` always fires first, after the browser has already written `value`. An earlier design used a `beforeinput` flag to tell `onData` to stand down and let `input` do the sending; because `onData` ran first, every keystroke was dropped.
  - **Keys** are still transmitted by xterm from `data` (it encodes them correctly), then the field is cleared: WebKit inserts some keys into it even after xterm cancelled the default action, and an accumulating field is what replayed old spaces. The key marker is recorded by a **capture listener on the pane**, before xterm's own keydown handler, since xterm forwards some keys into `onData` synchronously. The keydown marker is the authority for "this was a key": a printable `onData` without one is an IME edit even when it carries a single character, so it is reconciled as part of the current utterance and the field and mirror are kept rather than closed (see Dictation). `beforeinput` is metadata for gating pre-edit composition; it is never used to classify a key.
  - **One keydown, one transmission.** The same physical key can reach `onData` more than once (xterm's keydown handler, then the `input` event the browser queues for it). Each keydown carries a sequence number; the sequence that already transmitted this text is remembered, so later emissions for *that* keydown are dropped. A new keydown increments the sequence, so a repeated character (`cd ..`, `--`) is always sent again even though the text is identical. This replaces an earlier replay guard that compared text alone and therefore swallowed the second `--` or `.`; an input-first platform (Android) is covered by the mirror: reconcile already sent the character, so the late keydown's `onData` is recognised as `dedupe-key`.
  - **Dictation** sends only the difference between `value` and what the PTY already holds for the utterance. Appends go out at once; a retraction or rewrite is held 600 ms and re-evaluated against the newest value on every event, so a recognition pass that catches back up costs nothing. The hold must always track the latest value — freezing it is what deleted characters the user had just re-dictated. Safari and Android dictation commit interim text as a plain `insertText` with no `keydown` (sometimes one character), then rewrite the same field with the settled sentence; keeping the document and the mirror across those edits means the rewrite is diffed normally, with no text-prefix guessing. `beforeinput.getTargetRanges()` is recorded in the debug stream so a replacement edit is distinguishable from an insertion from the log alone.
  - An empty field is a **buffer reset, not a retraction**. Platforms clear the textarea around commit, and treating `""` as "delete everything sent" silently ate text the user had already produced. Deleting the line itself comes through Backspace/Ctrl-U, which end the utterance explicitly.
  - `Enter`, `Backspace`, arrows and Ctrl chords never enter the document: they go straight to the PTY and end the utterance, because the cursor may no longer be at the end of the text.
  - A keydown whose `keyCode` is not 229 (not an IME placeholder) clears the composition flags. Without that, a `compositionend` that never arrives — switching IMEs, losing focus mid-composition — latches `composing` on and every later character is treated as pre-edit text and swallowed.
  - **Ctrl+C is recognised by the physical chord, not by `keyCode`.** Safari/macOS reports `keyCode` 13 (CR) for Ctrl+C, and xterm's `evaluateKeyboardEvent` switches on `keyCode` alone, so the interrupt was encoded as a carriage return — "run the line" instead of "stop it". A custom xterm key handler (`attachCustomKeyEventHandler`, `web/client.js`) matches bare `ctrlKey` with no other modifier and `code === "KeyC"` (or `key === "c"`/`"C"`), sends ETX directly, and returns `false` so xterm never encodes it; `keyCode` is never consulted. `tools/check-ctrl-keys.js` pins the Safari shape (13) and the well-behaved one (67) to `0x03`.
  - WebKit can hand spaces back as NO-BREAK SPACE (U+00A0), which is not a word separator in a shell and made commands fail silently while looking correct; the invisible variants are folded back to a plain space before anything is sent.
  - Pre-edit text (`inputType=insertCompositionText`, `isComposing`) never reaches the PTY.
- The direct-input reconciler uses `Array.from()` code points, never UTF-16 units, so surrogate pairs (emoji, CJK extension chars) are never split. `tools/replay-web-input.js` replays captured scenarios (`spaces`, `typing`, `keys`, `dictation`, `rewrite`, `mixed`, `commit`, `mods`, `ime`, `screen`, `screen-latch`, `screen-space`, `screen-mac`, `screen-shift`, `screen-caps`, `screen-arrows`, `mouse`) against a headless browser and prints the bytes that reached the PTY. `spaces` and `keys` drive **real** key events through CDP (`Input.dispatchKeyEvent`); synthesised DOM events skip the editor's own key handling and hide ordering bugs — an earlier harness passed every scenario while the real keyboard was completely dead.
- The status bar contains a staging input (`input any text`) and an **Input** action. Non-empty text is inserted at the active terminal cursor without an implicit Enter; an empty submission sends Enter. Backspace edits the staging field while it has content and sends DEL to the terminal once the field is empty. This field is the preferred path for speech recognition because nothing reaches the PTY until submission, while ordinary keyboard and IME input can still go directly through xterm.
- Arrow Up/Down in the staged field walk the last ten non-empty submissions from that field; Down past the newest entry restores the draft that was present before navigation. Long staged text scrolls left as the caret reaches the right edge, including history recall and speech append. Escape with the staged field focused is forwarded to the terminal as the ESC byte unless a dialog or scrollback owns it.
- The floating mic near the staging input is local push-to-talk. Drag its handle to move it within the visible page; its position is remembered on this browser. Focus the handle and use arrow keys to move it (Shift for finer steps). Hold the mic button, or hold **Right Command** while the staging field or the xterm terminal has focus (the terminal case focuses the staged field first), speak, then release. Recognised text is appended to the field (never submitted automatically). Losing page focus cancels an active or pending recording. Because a permission prompt swallows the modifier's keyup, the first microphone grant only primes the permission and is not recorded: a request slower than the pending timeout, or one that resolves before the grant is known, is dropped and the user holds again. The mic shows an audio-reactive green waveform while listening, yellow while waiting for permission, and a blue waveform while recognising. `POST /web/asr` accepts raw 16 kHz s16le mono PCM and runs SenseVoice via `sherpa-rs`; the model directory defaults to the one already used by picc (`~/.local/share/picc/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`) and can be overridden with `RTERMINAL_ASR_MODEL_DIR`. Nothing is downloaded: without `model.int8.onnx` and `tokens.txt` the backend silently reports `asr: false` in `/web/config` and the web client disables the mic with a warning. The hotkey is a preset (`meta-right` by default); `localStorage.rterminal.asrHotkey` can select other presets such as `control-right`, `alt-right`, `ctrl-alt-m`, or `ctrl-shift-m`. On Windows speech recognition is unavailable and the web client hides the mic control.
- The Command-icon toolbar toggle (top right, persisted in `localStorage`) reveals a row of keys phones cannot type. It sits between the terminal and the status bar, so with the soft keyboard open it floats right above it. Tapping a key goes through the same ordered input chain as typed characters; `pointerdown` uses `preventDefault()` so xterm's hidden textarea keeps focus and the keyboard stays open, and `blur()` drops the pressed state afterwards.
  - The middle strip scrolls horizontally, ordered `Esc`, `Tab`, then the sticky modifiers, then `⌫` and the Ctrl chords (`^C ^D ^Z ^A ^E ^U ^K ^L ^R`); the four arrow keys are pinned in a separate pad on the right.
  - `Shift`, `Ctrl`, `Alt` and `Win`/`Cmd` follow the same three-state model as a hardware keyboard and the platform on-screen keyboards: **one tap arms the next key** (blue), **a quick double tap locks it** (amber, inner ring) until released, and tapping a locked key releases it. A single tap on an already armed key cancels it after the double-tap window, so a mis-tap is never sticky. One-shot modifiers are spent at the single `sendInput()` choke point, after the key has been encoded: tap `Ctrl`, tap `a` → `0x01`, then plain `a` → `0x61`. Locked modifiers are not spent, so double-tap `Ctrl`, then `a a` gives `0x01 0x01`. They modify both toolbar keys and characters typed on the soft keyboard, so combinations like Ctrl+Arrow, Alt+letter, Shift+Tab and Ctrl+C work without a physical keyboard. Modifier numbering matches the native encoder (`1 + shift + 2·alt + 4·ctrl`, plus `8·meta`); hiding the toolbar clears all modifier state.
  - `⌫` and the arrow keys auto-repeat while held (400 ms initial delay, then one stroke every 45 ms). xterm only serialises input into bytes and physical-key repeat comes from the OS, so the toolbar emulates it in the browser — a mobile soft keyboard's own Backspace usually does not repeat. A plain tap still sends exactly one key. Repeat stops on release, on tab switch, and when the toolbar is hidden; Ctrl+⌫ sends BS (`0x08`) and Alt/Cmd+⌫ prefixes ESC, matching the native encoder.
- The **keyboard-mode button** (top right, persisted in `localStorage`) picks who provides the keys, so the two never fight over the same textarea:
  - **System keyboard** (Keyboard icon, default): the browser/OS keyboard is used, including IME and dictation; the compact Command-icon toolbar and its one-shot/locked modifiers are available here.
  - **Screen keyboard** (Keyboard icon, highlighted): a built-in full US layout (F1–F12, number row, editing keys, arrows, Ctrl/Alt/Win/Shift) becomes an extra grid row; the OS soft keyboard is deliberately not raised. A tap dispatches a native-shaped `keydown`/`keyup` at xterm's textarea with real modifier flags, so **xterm does the encoding** — there is no `value` reconciliation and no IME in this mode. Modifiers normally remain down only while touched. Holding one for one second latches it (amber) for the next non-modifier key, then releases it automatically; tapping a latched modifier cancels it. A physical key arriving releases held modifiers immediately.
  - The arrow pad is a standard inverted T: `↑` is centred above `↓`, with `← ↓ →` on the row below. The screen keyboard's home row has **Caps Lock on the left and Enter/return on the right**, as on a physical keyboard. Caps Lock is a real toggle (amber while locked): letters stay upper case until it is pressed again, and Shift temporarily inverts it. It only affects letters; digit/symbol keys use their Shift glyphs. Lock state is cleared when switching keyboard mode or layout.
  - Letter caps are lower case by default and switch to upper case under Shift (or under Caps Lock); digit/symbol keys show their shifted glyph in the corner and swap it into the main position under Shift. The cap and the emitted byte are always the same character — an upper-case letter also sends the `keypress(charCode)` that xterm waits for before emitting it.
  - Touch dragging scrolls the screen keyboard horizontally only after a 500 ms hold and an 8 px horizontal movement, reducing accidental pans during key presses. Text selection and the iOS long-press callout are disabled inside the keyboard.
  - The screen keyboard has its own **Win/Mac layout** toggle integrated above the right-hand navigation pads, with no separate header row (persisted in `localStorage`, defaulting to the host platform). Win uses `Ctrl Win Alt … Alt Win Ctrl`; Mac uses `⌃ ⌥ ⌘ … ⌘ ⌥ ⌃` and labels Enter as `return`. This is key-cap style only: `⌘` stays `metaKey`, `⌥` stays `altKey`, and both layouts go through the same native event dispatch — no second encoding path. Rebuilding the layout releases any held modifiers.
  - Switching to Screen keyboard hides the compact toolbar and clears its modifiers, so a latched Ctrl can never be applied twice. The mode switch is the only authority: no touch/pointer detection silently changes input behaviour. A hardware keyboard still works in either mode.

- Mouse reporting works in the web view too. The initial WebSocket snapshot is a **full repaint**, so xterm never sees the DECSET/DECRST that switched the native terminal into mouse mode; `web_ansi::encode_screen` mirrors the native mouse-mode bits (`?1000` / `?1002` / `?1003` / `?1006`) at its head. Live mouse-mode changes then arrive as ordinary PTY bytes over the stream. xterm generates the report from the real mouse event; both `onData` (SGR encoding) and `onBinary` (legacy X10/VT200/DRAG encoding) are forwarded through the same `sendInput()` choke point. A vertical swipe beginning in the right third of the terminal (excluding the outer 24 px) sends SGR wheel reports in mouse mode and scrolls local history otherwise; the left two-thirds remain available for selection and grid panning.
- The rightmost **Help** button opens an accessible overlay explaining input, size locking, touch gestures, keyboard modes and connection takeover. It closes from its close button, the backdrop or Escape.
- The **Scrollback** button dumps history plus the current screen into a readable overlay (opened at the terminal viewport). It closes from its close button, the toolbar button or Escape.
- The web grid **always mirrors the native PTY grid exactly** (`dto.cols × dto.rows`), so the ANSI repaint and the cursor never land on a differently sized buffer. The browser only scrolls or pads around that grid; it never picks its own cols/rows from CSS.
- The **size-mode button** (top right, persisted in `localStorage`) picks who is authoritative for the grid — the point is that the authoritative side never scrolls:
  - **PC size** (Proportions icon, default): the native window is authoritative. The browser mirrors its grid and never resizes the host PTY; if this viewport is smaller it scrolls, if larger it pads with tmux-style `.`.
  - **Browser size** (Proportions icon, highlighted): this viewport is authoritative. `POST /tabs/:id/resize` with `sync_window:true` adopts the browser's grid **and** resizes the native window to match, so the PC shows the same cells without scrolling either. Fullscreen or maximized mode is left first when necessary. Returning to PC size restores the pre-follow window size unless the user manually resized the native window during follow mode. Touch devices are included on both axes here.
  - Browser size initially auto-follows viewport changes. Its **Sync size** action (static Scan icon) captures the current grid once and locks it, even if captured while the soft keyboard is open; after the resize lands it forces one full `screen.ansi` repaint, so TUIs redraw for the new grid. Later rotation, resizing or keyboard dismissal only changes scrolling/dot padding; clicking Sync size again captures a new grid. The button is hidden in PC size mode.
  - The web **A− / A+** buttons change the browser font size by one pixel. In browser size mode a new cell size can change the grid; after that resize lands the view is repainted from one full `screen.ansi` snapshot, so TUIs redraw. In PC size mode the PTY grid is untouched and no repaint is needed.
  - In both modes the soft keyboard only changes what is visible: no automatic PTY or window resize is sent while it is up, the live bottom is scrolled above it, and closing it does not replay a transient resize. Switching back to PC size clears the Sync lock, drops the browser grid override and follows the window's current size again.
- The native title bar shows `● web 已连接` while a web client is attached. Heartbeats use `POST /web/client`; a stale client is dropped after 5 seconds. Only one external web client is supported, and a second one receives HTTP 409. The conflict UI offers an explicit **Steal** action: it replaces the owner, closes old WebSocket streams, and rejects subsequent browser input from the displaced client. Ordinary heartbeats and reconnects never force a takeover.
- Closing the last tab leaves an empty native window instead of quitting, so the HTTP/web service stays up; the web page shows a single `+` to create a new tab.
- "Scrollback" fetches `GET /tabs/:id/scrollback` into an overlay (xterm.js's own scrollback is only a local replay buffer).
- Only one instance runs at a time (tracked by `~/.rterminal/instance.lock`). A second launch prints the running PID and exits; it cannot start a second HTTP server even with a different `--api-addr`.

The token is supplied at launch and never stored in the repository. Keep the default loopback bind when possible; non-loopback binds still print a warning but remain reachable to anyone who knows the token. Prefer `RTERMINAL_WEB_TOKEN` over `--web-token` so the secret does not appear in process listings. `--no-history-log` disables persistent raw PTY transcripts when they are not needed.

### Logging & Tracing
- Input event tracing: `AGENT_TUI_INPUT_TRACE=1`
- Structured JSONL input logging: `--input-log-file <path>` (with optional `--input-log-raw`)
- Per-tab persistent PTY transcripts: raw `.ansi` output plus `.meta.json` under `~/.rterminal/history`
- **Browser input debug stream** (Bug button in the web client's top bar): while it is on, the page records every `keydown` / `keypress` / `composition*` / `beforeinput` (including `getTargetRanges()` and the pre-edit `value`) / `input` / `paste` / focus event, what xterm's `onData` delivered, whether the composition gate swallowed it, whether dedupe trimmed it, the exact bytes handed to the PTY, and the cursor line after each repaint. Batches go to `POST /web/debug` (every 400 ms, and via `sendBeacon` on `pagehide`), which appends them to `~/.rterminal/web-debug/web-debug.log`. Input requests made while recording also carry `X-Rterminal-Debug: 1`, so the server logs the bytes it actually received next to the client's view of them — that is what separates a browser-side duplication from a PTY/repaint one. Read it back with `GET /web/debug/log?lines=500`. The recorder is off by default; enable it with the Bug button (`localStorage.rterminal.debug=1`). The button turns red while it records, and it only ever appends to a local file.

## Usage

```bash
# Basic launch
cargo run

# With options
cargo run -- \
  --font-family "JetBrains Mono" \
  --font-fallback "Symbols Nerd Font Mono,Apple Symbols" \
  --theme eye-care \
  --force-vertical-cursor \
  --cursor-trail \
  --ambiguous-width double \
  --double-width-char "↑,↓,↕"

# Self-check (verify terminal core initializes correctly)
cargo run -- --self-check

# With input debugging
AGENT_TUI_INPUT_TRACE=1 cargo run -- --input-log-file /tmp/input.jsonl --input-log-raw

# Save per-tab raw PTY output transcripts to a custom directory
cargo run -- --history-log-dir /tmp/agent-terminal-history
```

### CLI Options

| Flag | Default | Description |
|------|---------|-------------|
| `--font-family <name>` | `Menlo` (macOS) / `Cascadia Mono` (Windows) | Terminal font family |
| `--font-fallback <name,...>` | — | Comma-separated fallback font families |
| `--double-width-char <char,...>` | — | Characters forced to double-width rendering |
| `--ambiguous-width <single\|double>` | `single` | Width for Unicode ambiguous-width characters |
| `--theme <default\|eye-care>` | `default` | Color theme |
| `--force-vertical-cursor` | off | Always use beam cursor regardless of app mode |
| `--cursor-trail` | off | Enable trailing glow effect on beam cursor (requires cursor slide; conflicts with `--no-cursor-slide`) |
| `--no-cursor-slide` | off | Disable smooth cursor movement animation |
| `--no-option-as-meta` | off | Treat Option key as native input instead of Meta/Alt |
| `--show-status-bar` | off | Show debug status bar at bottom |
| `--api-addr <host:port>` | `127.0.0.1:7878` | Bind address for the HTTP control API (use `:0` for an OS-assigned port; the actual port is logged on startup) |
| `--ws-addr <host:port>` | — | Deprecated and ignored: the WebSocket shares the HTTP port (default `127.0.0.1:7878`) |
| `--web-token <token>` | — | Shared token for web/API access; prefer `RTERMINAL_WEB_TOKEN` |
| `--input-log-file <path>` | — | Write structured input events to JSONL file |
| `--input-log-raw` | off | Include base64-encoded raw PTY bytes; requires `--input-log-file` |
| `--history-log-dir <dir>` | `~/.rterminal/history` | Write per-tab raw PTY output transcripts (`.ansi`) and metadata sidecars |
| `--no-history-log` | off | Disable per-tab raw PTY transcript logging |
| `--self-check` | — | Run startup self-check and exit |

## Tech Stack

- **UI Framework**: [GPUI](https://github.com/zed-industries/zed) — Zed's GPU-accelerated, Rust-native UI framework
- **Terminal Core**: [alacritty_terminal](https://github.com/andelf/alacritty/tree/rterminal-patches/alacritty_terminal) (fork with rterminal patches) — VT/ANSI parsing and terminal state machine
- **PTY**: [portable-pty](https://crates.io/crates/portable-pty) — Cross-platform PTY abstraction
- **macOS Interop** (macOS target only): [cocoa](https://crates.io/crates/cocoa) + [objc](https://crates.io/crates/objc) — Native Objective-C bridge for accessibility APIs
- **CLI**: [clap](https://crates.io/crates/clap) — Argument parsing
- **HTTP control**: [axum](https://crates.io/crates/axum) on [tokio](https://crates.io/crates/tokio) — Control API and browser client
- **Browser data stream**: axum's built-in WebSocket — PTY output and browser input, shared with the HTTP port

## Building

Requires Rust 1.100 or newer (using the stable toolchain selected in
`rust-toolchain.toml`) and the 2024 edition (`edition = "2024"` in `Cargo.toml`). GPUI ships
native backends for both macOS and Windows, so the project builds on either. All
platform-specific defaults (shell, font, home directory, key chords, menus) are
isolated in `src/platform.rs`; the macOS branches preserve the original behaviour.

```bash
cargo build
cargo test
cargo run -- --self-check
```

On Windows the default PTY shell is `powershell.exe`; set `RTERMINAL_SHELL` to
use `pwsh.exe`, Git Bash, or another shell. The `~/.rterminal/history` default
expands via `USERPROFILE` (falling back to `HOME`).

Powerline/Nerd Font prompts (for example `oh-my-posh`) emit Private Use Area
code points such as U+E0B0. Plain `Cascadia Mono` has no glyphs there, and the
`--font-fallback` list is empty by default, so DirectWrite falls back to a
missing-glyph box. Install a Nerd Font (or `Cascadia Code PL`) and select it
with `--font-family`, or list it via `--font-fallback`.

## Deployment

For local development, `http://localhost:7878/web/` is enough. For LAN or mobile access with microphone input, browsers require HTTPS. See [Web Speech Deployment](docs/WEB_SPEECH_DEPLOYMENT.md) for the recommended mkcert + nginx reverse-proxy setup, model directory, client CA trust steps, and troubleshooting.

## Known Limitations

- **Native accessibility bridge is macOS only** — the `AXTextField` input-line bridge in `src/macos_ax.rs` needs AppKit; on Windows it is a no-op, and the tmux-style HTTP control API is the supported way for agents to read/inject input
- **Per-cell text shaping** — rendering shapes each character individually rather than batching runs per line; functional but not optimal for performance
- **Input-line model drift** — the shadow `input_line` can desynchronize from the actual shell state in complex scenarios (tmux prefix sequences, shell history navigation, tab completion)
- **No search** — no find-in-terminal functionality
- **No hyperlink interaction** — OSC 8 hyperlinks are not yet clickable
- **No bold/italic font variants** — text style flags are parsed but not rendered with distinct font faces

## License

This project is currently private and unlicensed.
