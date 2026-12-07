//! Local speech recognition for the built-in web client.
//!
//! The browser captures 16 kHz mono PCM while the user holds the mic hotkey and
//! POSTs it here on release. Recognition itself runs in `sherpa-rs` inside a
//! blocking task so the axum runtime is never stalled by ONNX inference.
//!
//! The feature is intentionally silent: when it is not compiled in, or when the
//! SenseVoice model files are missing, [`enabled`] just returns false. The web
//! client reads that from `/web/config` and disables its mic button. No download
//! is attempted and no startup warning is printed.
//!
//! `sherpa-rs` is a non-Windows dependency, so on Windows the `asr` feature is
//! enabled but resolves to nothing and every path below falls back to the
//! "not available" implementation.

use axum::body::Body;
use axum::extract::Query;
use axum::http::{StatusCode, header};
use axum::response::Response;

/// Hotkey preset reported to the web client. The client may override it
/// locally; keeping the default here leaves room for other presets later.
pub(crate) const DEFAULT_HOTKEY_ID: &str = "meta-right";

#[cfg(all(feature = "asr", not(windows)))]
const SENSEVOICE_MODEL_DIR: &str = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";
#[cfg(all(feature = "asr", not(windows)))]
const MAX_AUDIO_BYTES: usize = 1024 * 1024; // ~32 s of 16 kHz s16le mono.

#[cfg(not(all(feature = "asr", not(windows))))]
pub(crate) fn enabled() -> bool {
    false
}

#[cfg(all(feature = "asr", not(windows)))]
pub(crate) fn enabled() -> bool {
    let dir = model_dir();
    dir.join("model.int8.onnx").is_file() && dir.join("tokens.txt").is_file()
}

#[cfg(all(feature = "asr", not(windows)))]
fn model_dir() -> std::path::PathBuf {
    if let Some(dir) = std::env::var_os("RTERMINAL_ASR_MODEL_DIR") {
        return std::path::PathBuf::from(dir);
    }
    let base = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    base.join(".local/share/picc").join(SENSEVOICE_MODEL_DIR)
}

#[derive(Debug, serde::Deserialize)]
#[cfg_attr(not(all(feature = "asr", not(windows))), allow(dead_code))]
pub(crate) struct AsrQuery {
    #[serde(default = "default_lang")]
    lang: String,
    #[serde(default = "default_rate")]
    rate: u32,
    #[serde(default = "default_format")]
    format: String,
}

fn default_lang() -> String {
    "auto".to_string()
}
fn default_rate() -> u32 {
    16000
}
fn default_format() -> String {
    "s16le".to_string()
}

fn json_response(status: StatusCode, value: serde_json::Value) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(value.to_string()))
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Body::empty())
                .unwrap()
        })
}

#[cfg(not(all(feature = "asr", not(windows))))]
pub(crate) async fn recognize(
    Query(_query): Query<AsrQuery>,
    _body: axum::body::Bytes,
) -> Response {
    json_response(
        StatusCode::SERVICE_UNAVAILABLE,
        serde_json::json!({"error": "speech recognition is not available"}),
    )
}

#[cfg(all(feature = "asr", not(windows)))]
mod imp {
    use super::*;
    use sherpa_rs::sense_voice::{SenseVoiceConfig, SenseVoiceRecognizer};
    use std::sync::{Arc, Mutex, OnceLock};

    static RECOGNIZER: OnceLock<Result<Arc<Mutex<SenseVoiceRecognizer>>, String>> = OnceLock::new();

    fn recognizer() -> Result<Arc<Mutex<SenseVoiceRecognizer>>, String> {
        RECOGNIZER
            .get_or_init(|| {
                let dir = model_dir();
                let model = dir.join("model.int8.onnx");
                let tokens = dir.join("tokens.txt");
                if !model.is_file() || !tokens.is_file() {
                    return Err("SenseVoice model files not found".to_string());
                }
                let config = SenseVoiceConfig {
                    model: model.to_string_lossy().into_owned(),
                    tokens: tokens.to_string_lossy().into_owned(),
                    language: "auto".to_string(),
                    use_itn: true,
                    ..Default::default()
                };
                SenseVoiceRecognizer::new(config)
                    .map(|r| Arc::new(Mutex::new(r)))
                    .map_err(|err| format!("failed to load SenseVoice: {err}"))
            })
            .clone()
    }

    #[allow(clippy::unused_async)]
    pub(crate) async fn recognize(
        Query(query): Query<AsrQuery>,
        body: axum::body::Bytes,
    ) -> Response {
        if !enabled() {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                serde_json::json!({"error": "speech recognition is not available"}),
            );
        }
        if query.rate != 16000 {
            return json_response(
                StatusCode::BAD_REQUEST,
                serde_json::json!({"error": "rate must be 16000"}),
            );
        }
        if query.format != "s16le" {
            return json_response(
                StatusCode::BAD_REQUEST,
                serde_json::json!({"error": "format must be s16le"}),
            );
        }
        if body.len() > MAX_AUDIO_BYTES {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                serde_json::json!({"error": "audio too long"}),
            );
        }
        const LANGS: &[&str] = &["auto", "zh", "en", "ja", "ko", "yue"];
        if !LANGS.contains(&query.lang.as_str()) {
            return json_response(
                StatusCode::BAD_REQUEST,
                serde_json::json!({"error": "unsupported language"}),
            );
        }

        let samples: Vec<f32> = body
            .chunks_exact(2)
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32768.0)
            .collect();
        let rec = match recognizer() {
            Ok(rec) => rec,
            Err(err) => {
                return json_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    serde_json::json!({"error": err}),
                );
            }
        };
        let text = match tokio::task::spawn_blocking(move || {
            let mut guard = rec
                .lock()
                .map_err(|_| "recognizer lock poisoned".to_string())?;
            let result = guard.transcribe(16000, &samples);
            Ok::<String, String>(result.text)
        })
        .await
        {
            Ok(Ok(text)) => text,
            Ok(Err(err)) => {
                let message = if err.is_empty() {
                    "recognition failed".to_string()
                } else {
                    err
                };
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({"error": message}),
                );
            }
            Err(err) => {
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({"error": err.to_string()}),
                );
            }
        };

        json_response(StatusCode::OK, serde_json::json!({"text": text}))
    }
}

#[cfg(all(feature = "asr", not(windows)))]
pub(crate) use imp::recognize;
