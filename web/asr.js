"use strict";

// Push-to-talk speech input for the staged quick-input field.
//
// The model runs in the rterminal backend; this file only captures 16 kHz mono
// PCM and appends the recognised text to the staged field. Nothing is sent to
// the PTY until the user submits that field, so speech shares the same edit,
// retry and Enter semantics as typing or IME dictation.

const ASR_HOTKEY_PRESETS = Object.freeze({
  "meta-right": { code: "MetaRight", key: "Meta", modifierOnly: true, ctrl: false, alt: false, shift: false, meta: true, label: "Right Command" },
  "control-right": { code: "ControlRight", key: "Control", modifierOnly: true, ctrl: true, alt: false, shift: false, meta: false, label: "Right Control" },
  "alt-right": { code: "AltRight", key: "Alt", modifierOnly: true, ctrl: false, alt: true, shift: false, meta: false, label: "Right Option" },
  "ctrl-alt-m": { code: "KeyM", key: "m", modifierOnly: false, ctrl: true, alt: true, shift: false, meta: false, label: "Ctrl+Alt+M" },
  "ctrl-shift-m": { code: "KeyM", key: "m", modifierOnly: false, ctrl: true, alt: false, shift: true, meta: false, label: "Ctrl+Shift+M" }
});

const asrMicButton = document.getElementById("asr-mic");
const asrWarning = document.getElementById("asr-warning");

let asrEnabled = false;
let asrPreset = ASR_HOTKEY_PRESETS["meta-right"];
let asrHotkeyHeld = false;
let asrSuppressed = false;
let asrRecording = false;
let asrRequesting = false;
let asrSessionToken = 0;
let asrSource = null;

function asrBusy() {
  return asrRecording || asrRequesting;
}

function asrIsTerminalFocus() {
  const el = document.activeElement;
  return Boolean(el && el.classList && el.classList.contains("xterm-helper-textarea"));
}

function asrHotkeyTargetAllowed() {
  if (!helpOverlay.hidden || !scrollbackView.hidden || !authOverlay.hidden) return false;
  return document.activeElement === stagedInput || asrIsTerminalFocus();
}

let asrStream = null;
let asrContext = null;
let asrProcessor = null;
let asrSilent = null;
let asrChunks = [];
let asrBytes = 0;
// Smoothed input level that drives the waveform amplitude while recording.
let asrLevel = 0;
let asrPendingTimer = null;
// A microphone permission prompt swallows the modifier's keyup, so a gesture
// that triggered one can never be ended by a release. Two guards make that
// harmless: a pending request that takes longer than the timeout is treated as
// a prompt and cancelled, and a request that does resolve without a known
// grant is dropped instead of starting a recording nobody can stop.
let asrPermissionGranted = false;
const ASR_MAX_BYTES = 1024 * 1024;
const ASR_PERMISSION_TIMEOUT_MS = 1500;

function asrClearPendingTimer() {
  if (asrPendingTimer !== null) {
    clearTimeout(asrPendingTimer);
    asrPendingTimer = null;
  }
}

function asrSavedHotkey() {
  try {
    return localStorage.getItem("rterminal.asrHotkey") || "";
  } catch {
    return "";
  }
}

async function asrQueryPermission() {
  try {
    const status = await navigator.permissions.query({ name: "microphone" });
    return status.state;
  } catch {
    return "unknown";
  }
}

function initAsr(config) {
  const requested = asrSavedHotkey() || (config && config.asr_hotkey) || "meta-right";
  asrPreset = ASR_HOTKEY_PRESETS[requested] || ASR_HOTKEY_PRESETS["meta-right"];
  asrEnabled = Boolean(config && config.asr);
  asrMicButton.disabled = !asrEnabled;
  asrWarning.hidden = asrEnabled;
  if (!asrEnabled) {
    asrWarning.textContent = "Speech input unavailable";
    asrMicButton.title = "Speech recognition unavailable: SenseVoice model not found";
  } else {
    asrWarning.textContent = "";
    asrMicButton.title = `Hold ${asrPreset.label} while the quick input has focus, or hold this button`;
  }
  asrSetButtonState("idle");
  if (asrEnabled) {
    asrQueryPermission().then((state) => {
      if (state === "granted") asrPermissionGranted = true;
      if (state === "denied") {
        asrEnabled = false;
        asrMicButton.disabled = true;
        asrWarning.hidden = false;
        asrWarning.textContent = "Microphone permission denied";
        asrMicButton.title = "Microphone permission denied in browser settings";
      }
    });
  }
}

function asrSetButtonState(state) {
  asrMicButton.dataset.state = state;
  asrMicButton.setAttribute("aria-pressed", String(state === "recording"));
  if (state !== "recording") {
    asrLevel = 0;
    asrMicButton.style.removeProperty("--asr-level");
  }
  if (asrEnabled) {
    asrMicButton.title = state === "requesting"
      ? "Waiting for microphone permission..."
      : state === "recording"
        ? "Recording... release to recognise"
        : state === "processing"
          ? "Recognising..."
          : `Hold ${asrPreset.label} while the quick input has focus, or hold this button`;
  }
}

function asrPresetMatches(preset, event) {
  if (event.code !== preset.code) return false;
  return Boolean(event.ctrlKey) === preset.ctrl &&
    Boolean(event.altKey) === preset.alt &&
    Boolean(event.shiftKey) === preset.shift &&
    Boolean(event.metaKey) === preset.meta;
}

// On macOS a modifier key's keyup often arrives with metaKey/ctrlKey/altKey
// already false. Matching release by modifiers would leave push-to-talk stuck.
function asrPresetReleaseMatches(preset, event) {
  if (!preset.modifierOnly) return asrPresetMatches(preset, event);
  return event.code === preset.code || event.key === preset.key;
}

function asrCanStartFromHotkey() {
  return asrEnabled && webAuthorized && !state.clientBlocked &&
    asrHotkeyTargetAllowed() && !asrBusy();
}

function asrResample(input, inputRate) {
  if (inputRate === 16000) return input;
  const ratio = inputRate / 16000;
  const outLength = Math.floor(input.length / ratio);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, input.length - 1);
    const frac = pos - left;
    out[i] = input[left] * (1 - frac) + input[right] * frac;
  }
  return out;
}

function asrAppendPcm(float32) {
  const pcm = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const sample = Math.max(-1, Math.min(1, float32[i]));
    pcm[i] = Math.round(sample < 0 ? sample * 32768 : sample * 32767);
  }
  asrChunks.push(pcm);
  asrBytes += pcm.byteLength;
  if (asrBytes > ASR_MAX_BYTES) {
    asrCancel("too-long");
    report(new Error("recording too long"));
  }
}

function asrTeardownAudio() {
  if (asrProcessor) {
    asrProcessor.onaudioprocess = null;
    try { asrProcessor.disconnect(); } catch {}
  }
  if (asrSilent) {
    try { asrSilent.disconnect(); } catch {}
  }
  if (asrStream) {
    for (const track of asrStream.getTracks()) track.stop();
  }
  if (asrContext && asrContext.state !== "closed") {
    asrContext.close().catch(() => {});
  }
  asrProcessor = null;
  asrSilent = null;
  asrStream = null;
  asrContext = null;
}

async function asrStart(source) {
  if (!asrEnabled || asrBusy()) return;
  if (!webAuthorized || state.clientBlocked) return;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    report(new Error("Microphone needs HTTPS or localhost"));
    return;
  }

  asrRequesting = true;
  asrSource = source;
  asrChunks = [];
  asrBytes = 0;
  const token = ++asrSessionToken;
  asrSetButtonState("requesting");

  asrClearPendingTimer();
  asrPendingTimer = setTimeout(() => {
    asrPendingTimer = null;
    if (!asrRequesting || token !== asrSessionToken) return;
    asrCancel("permission");
    // The permission dialog swallowed the key release, so this attempt is
    // over. Say so instead of leaving a silent no-op.
    asrWarning.hidden = false;
    asrWarning.textContent = "Microphone permission needed — hold again";
  }, ASR_PERMISSION_TIMEOUT_MS);

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 16000,
        sampleRateExact: false,
        // Browser voice processing can smear consonants and make SenseVoice
        // hallucinate repeated tokens. Feed the ASR model the raw microphone.
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    });
    if (!asrRequesting || token !== asrSessionToken || document.hidden || !document.hasFocus()) {
      for (const track of stream.getTracks()) track.stop();
      asrCancel("focus");
      return;
    }
    asrClearPendingTimer();
    if (!asrPermissionGranted) {
      // The prompt just closed; its keyup is gone. Drop this attempt.
      asrPermissionGranted = true;
      for (const track of stream.getTracks()) track.stop();
      asrCancel("prime");
      asrWarning.hidden = false;
      asrWarning.textContent = "Microphone ready — hold again";
      return;
    }
    asrRequesting = false;
    asrRecording = true;
    asrWarning.hidden = true;
    asrSetButtonState("recording");

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    let context;
    try {
      context = new AudioContextClass({ sampleRate: 16000 });
    } catch {
      context = new AudioContextClass();
    }
    const mediaSource = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(4096, 1, 1);
    const silent = context.createGain();
    silent.gain.value = 0;

    processor.onaudioprocess = (event) => {
      if (!asrRecording) return;
      const input = event.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
      const rms = Math.sqrt(sum / Math.max(1, input.length));
      const target = Math.min(1, rms * 6);
      asrLevel = asrLevel * 0.7 + target * 0.3;
      asrMicButton.style.setProperty("--asr-level", asrLevel.toFixed(3));
      const rate = context.sampleRate || 16000;
      asrAppendPcm(asrResample(input, rate));
    };

    mediaSource.connect(processor);
    processor.connect(silent);
    silent.connect(context.destination);
    await context.resume();

    asrStream = stream;
    asrContext = context;
    asrProcessor = processor;
    asrSilent = silent;
  } catch (error) {
    asrCancel("error");
    report(error);
  }
}

function asrCancel(reason) {
  if (!asrRecording && !asrRequesting) return;
  asrClearPendingTimer();
  asrSessionToken++;
  const wasHotkey = asrSource === "hotkey";
  asrRecording = false;
  asrRequesting = false;
  asrSource = null;
  asrChunks = [];
  asrBytes = 0;
  if (wasHotkey) {
    asrHotkeyHeld = false;
    asrSuppressed = true;
  }
  asrTeardownAudio();
  asrSetButtonState("idle");
  if (reason === "error") report(new Error("Microphone unavailable"));
}

function asrAppendText(text) {
  const recognised = String(text || "").trim();
  if (!recognised) return;
  let addition = recognised;
  if (stagedInput.value && !/\s$/.test(stagedInput.value) && !/^\s/.test(addition)) {
    addition = " " + addition;
  }
  stagedInput.value += addition;
  stagedInput.focus();
  stagedInput.setSelectionRange(stagedInput.value.length, stagedInput.value.length);
  keepStagedCaretVisible();
}

async function asrFinish() {
  if (!asrRecording) return;
  asrClearPendingTimer();
  asrSessionToken++;
  asrRecording = false;
  const source = asrSource;
  asrSource = null;
  asrTeardownAudio();
  if (source === "hotkey") asrHotkeyHeld = false;
  if (asrSuppressed) {
    asrSuppressed = false;
    asrSetButtonState("idle");
    return;
  }
  if (!asrBytes) {
    asrSetButtonState("idle");
    return;
  }

  const pcm = new Uint8Array(asrBytes);
  let offset = 0;
  for (const chunk of asrChunks) {
    pcm.set(new Uint8Array(chunk.buffer), offset);
    offset += chunk.byteLength;
  }
  asrChunks = [];

  const seconds = asrBytes / 2 / 16000;
  console.debug("[asr] captured", { seconds, bytes: asrBytes });
  asrSetButtonState("processing");
  try {
    const result = await api("/web/asr?lang=auto&rate=16000&format=s16le", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: pcm
    });
    console.debug("[asr] result", result && result.text);
    window.__rtermLastAsr = { seconds, bytes: asrBytes, text: result && result.text };
    asrAppendText(result && result.text);
    clearError();
  } catch (error) {
    report(error);
  } finally {
    asrSuppressed = false;
    asrSetButtonState("idle");
  }
}

asrMicButton.addEventListener("pointerdown", (event) => {
  if (!asrEnabled || asrBusy()) return;
  if (event.button !== 0) return;
  event.preventDefault();
  try { asrMicButton.setPointerCapture(event.pointerId); } catch {}
  stagedInput.focus();
  asrStart("button");
});

asrMicButton.addEventListener("pointerup", (event) => {
  if (asrSource !== "button") return;
  event.preventDefault();
  if (asrRequesting) asrCancel("release");
  else asrFinish();
});

asrMicButton.addEventListener("pointercancel", () => {
  if (asrSource === "button") asrCancel("pointer");
});

asrMicButton.addEventListener("keydown", (event) => {
  if (event.key !== " " && event.key !== "Enter") return;
  if (asrBusy()) return;
  event.preventDefault();
  stagedInput.focus();
  asrStart("button");
});

asrMicButton.addEventListener("keyup", (event) => {
  if (event.key !== " " && event.key !== "Enter") return;
  if (asrSource !== "button") return;
  event.preventDefault();
  if (asrRequesting) asrCancel("release");
  else asrFinish();
});

document.addEventListener("keydown", (event) => {
  if (!asrRecording || asrSource !== "hotkey" || !asrHotkeyHeld) return;
  if (asrPresetMatches(asrPreset, event)) return;
  // A Ctrl/Cmd chord on top of the PTT key must reach the terminal/editor.
  asrCancel("interrupted");
  asrSuppressed = true;
}, true);

document.addEventListener("keyup", (event) => {
  if (!asrHotkeyHeld) return;
  if (!asrPresetReleaseMatches(asrPreset, event)) return;
  event.preventDefault();
  event.stopPropagation();
  asrHotkeyHeld = false;
  if (asrRequesting) {
    asrCancel("release");
    return;
  }
  if (asrSuppressed) {
    asrSuppressed = false;
    return;
  }
  asrFinish();
}, true);

document.addEventListener("keydown", (event) => {
  if (!asrCanStartFromHotkey() || event.repeat) return;
  if (!asrPresetMatches(asrPreset, event)) return;
  event.preventDefault();
  event.stopPropagation();
  if (asrIsTerminalFocus()) stagedInput.focus();
  asrHotkeyHeld = true;
  asrSuppressed = false;
  asrStart("hotkey");
}, true);

function asrLoseFocus() {
  if (asrBusy()) asrCancel("focus");
}
window.addEventListener("blur", asrLoseFocus);
window.addEventListener("pagehide", asrLoseFocus);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) asrLoseFocus();
});
