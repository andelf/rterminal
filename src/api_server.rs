use crate::api_protocol::{
    ApiCommand, ApiReply, ReplyBody, ResizeRequest, RouteOutcome, ScrollAction, ScrollRequest,
    TabSelector, WebClientRequest, oneshot,
};
use async_channel::Sender;
use axum::Router;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use std::sync::OnceLock;
use std::thread;

// Set once by `start_api_server`. The instance lock guarantees production sets
// it exactly once; tests never assert /web/config, so a parallel test winning
// the race is benign.
static WS_PORT: OnceLock<u16> = OnceLock::new();

#[derive(Debug)]
pub(crate) struct RouteError {
    pub(crate) status: u16,
    pub(crate) message: String,
}

#[cfg(test)]
pub(crate) fn parse_request(
    method: &str,
    path: &str,
    query: &str,
    body: Vec<u8>,
) -> Result<RouteOutcome, RouteError> {
    parse_request_with_client(method, path, query, body, None)
}

fn parse_request_with_client(
    method: &str,
    path: &str,
    query: &str,
    body: Vec<u8>,
    browser_client: Option<String>,
) -> Result<RouteOutcome, RouteError> {
    if let Some(outcome) = crate::web_ui::static_response(path) {
        return Ok(outcome);
    }

    if path == "/web/config" {
        return Ok(RouteOutcome::Immediate {
            status: 200,
            content_type: "application/json; charset=utf-8",
            body: format!(
                "{{\"ws_port\":{},\"asr\":{},\"asr_supported\":{},\"asr_hotkey\":\"{}\"}}",
                WS_PORT.get().copied().unwrap_or(7878),
                crate::asr::enabled(),
                cfg!(all(feature = "asr", not(windows))),
                crate::asr::DEFAULT_HOTKEY_ID
            ),
        });
    }

    let (tx, rx) = oneshot();
    let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();

    let cmd = match (method, segments.as_slice()) {
        // /tabs management
        ("GET", ["tabs"]) => ApiCommand::ListTabs { reply: tx },
        ("POST", ["tabs"]) => ApiCommand::CreateTab { reply: tx },
        ("DELETE", ["tabs", sel]) => ApiCommand::CloseTab {
            id: parse_selector(sel)?,
            reply: tx,
        },
        ("POST", ["tabs", sel, "activate"]) => ApiCommand::ActivateTab {
            id: parse_selector(sel)?,
            client: browser_client,
            reply: tx,
        },
        ("GET", ["tabs", sel]) => ApiCommand::GetTab {
            id: parse_selector(sel)?,
            reply: tx,
        },
        ("GET", ["tabs", sel, "screen"]) => ApiCommand::GetScreen {
            id: parse_selector(sel)?,
            client: browser_client,
            reply: tx,
        },
        ("GET", ["tabs", sel, "screen.ansi"]) => ApiCommand::GetScreenAnsi {
            id: parse_selector(sel)?,
            client: browser_client,
            reply: tx,
        },
        // Ownership gate for the built-in page. It is asked before the page
        // renders anything, so a client that is not allowed to see the terminal
        // never has to receive a screen in order to find that out.
        ("GET", ["web", "owner"]) => ApiCommand::QueryWebOwner { reply: tx },
        ("POST", ["tabs", sel, "resize"]) => {
            let req: ResizeRequest = serde_json::from_slice(&body).map_err(|err| RouteError {
                status: 400,
                message: format!(
                    "invalid resize body (expected JSON {{cols, rows, sync_window?}}): {err}"
                ),
            })?;
            if !(20..=300).contains(&req.cols) || !(5..=200).contains(&req.rows) {
                return Err(RouteError {
                    status: 400,
                    message: format!(
                        "resize out of range: cols={} rows={} (want cols 20..=300, rows 5..=200)",
                        req.cols, req.rows
                    ),
                });
            }
            ApiCommand::ResizeTab {
                id: parse_selector(sel)?,
                cols: req.cols,
                rows: req.rows,
                sync_window: req.sync_window,
                client: browser_client,
                reply: tx,
            }
        }
        ("GET", ["tabs", sel, "scrollback"]) => ApiCommand::GetScrollback {
            id: parse_selector(sel)?,
            lines: parse_lines_query(query)?,
            client: browser_client,
            reply: tx,
        },
        ("POST", ["tabs", sel, "scroll"]) => ApiCommand::ScrollDisplay {
            id: parse_selector(sel)?,
            action: parse_scroll_body(&body)?,
            client: browser_client,
            reply: tx,
        },
        ("POST", ["tabs", sel, "input"]) => {
            let id = parse_selector(sel)?;
            match browser_client {
                Some(client) => ApiCommand::WebInput {
                    id,
                    client,
                    bytes: body,
                    reply: tx,
                },
                None => ApiCommand::WriteInput {
                    id,
                    bytes: body,
                    reply: tx,
                },
            }
        }
        ("POST", ["web", "client"]) => {
            let req: WebClientRequest =
                serde_json::from_slice(&body).map_err(|err| RouteError {
                    status: 400,
                    message: format!("invalid web client body: {err}"),
                })?;
            if req.id.is_empty() || req.id.len() > 128 {
                return Err(RouteError {
                    status: 400,
                    message: "web client id must be 1..128 characters".to_string(),
                });
            }
            ApiCommand::WebClient {
                id: req.id,
                connected: req.connected,
                cols: req.cols,
                rows: req.rows,
                browser_size: req.browser_size,
                force: req.force,
                reply: tx,
            }
        }
        ("POST", ["tabs", sel, "keys"]) => ApiCommand::SendKeys {
            id: parse_selector(sel)?,
            body: String::from_utf8(body).map_err(|_| RouteError {
                status: 400,
                message: "keys body must be utf-8".to_string(),
            })?,
            reply: tx,
        },

        // Web-client debug transport. The browser streams its raw input events
        // here; we only append to a local file, so this needs neither the GUI
        // thread nor any reply.
        ("POST", ["web", "debug"]) => {
            crate::web_debug::append_client(&String::from_utf8_lossy(&body));
            return Ok(RouteOutcome::Immediate {
                status: 204,
                content_type: "text/plain; charset=utf-8",
                body: String::new(),
            });
        }
        ("GET", ["web", "debug"]) | ("GET", ["web", "debug", "log"]) => {
            return Ok(RouteOutcome::Immediate {
                status: 200,
                content_type: "text/plain; charset=utf-8",
                body: crate::web_debug::tail(parse_lines_query(query)?.unwrap_or(400)),
            });
        }

        // legacy /debug aliases
        ("GET", ["debug"]) => {
            return Ok(RouteOutcome::Immediate {
                status: 200,
                content_type: "text/plain; charset=utf-8",
                body: legacy_help_text(),
            });
        }
        ("GET", ["debug", "state"]) => ApiCommand::GetTab {
            id: TabSelector::Active,
            reply: tx,
        },
        ("GET", ["debug", "screen"]) => ApiCommand::GetScreen {
            id: TabSelector::Active,
            client: browser_client,
            reply: tx,
        },
        ("POST", ["debug", "input"]) => ApiCommand::WriteInput {
            id: TabSelector::Active,
            bytes: body,
            reply: tx,
        },
        ("POST", ["debug", "replace-line"]) => ApiCommand::ReplaceLine {
            id: TabSelector::Active,
            bytes: body,
            reply: tx,
        },
        ("POST", ["debug", "note"]) => {
            let raw = String::from_utf8(body).map_err(|_| RouteError {
                status: 400,
                message: "note body must be utf-8".to_string(),
            })?;
            let trimmed = raw.trim();
            let note = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
            ApiCommand::SetNote {
                id: TabSelector::Active,
                note,
                reply: tx,
            }
        }

        _ => {
            return Err(RouteError {
                status: 404,
                message: format!("no route for {method} {path}"),
            });
        }
    };

    Ok(RouteOutcome::Command(cmd, rx))
}

fn parse_selector(s: &str) -> Result<TabSelector, RouteError> {
    if s == "active" {
        return Ok(TabSelector::Active);
    }
    s.parse::<u64>()
        .map(TabSelector::Id)
        .map_err(|_| RouteError {
            status: 400,
            message: format!("invalid tab selector: {s}"),
        })
}

fn parse_lines_query(query: &str) -> Result<Option<usize>, RouteError> {
    for pair in query.split('&').filter(|s| !s.is_empty()) {
        let mut it = pair.splitn(2, '=');
        let key = it.next().unwrap_or("");
        let val = it.next().unwrap_or("");
        if key == "lines" {
            return val.parse::<usize>().map(Some).map_err(|_| RouteError {
                status: 400,
                message: format!("invalid `lines` value: {val}"),
            });
        }
    }
    Ok(None)
}

fn parse_scroll_body(body: &[u8]) -> Result<ScrollAction, RouteError> {
    let req: ScrollRequest = serde_json::from_slice(body).map_err(|err| RouteError {
        status: 400,
        message: format!("invalid scroll body (expected JSON {{action, lines?}}): {err}"),
    })?;
    let lines = req.lines.unwrap_or(1);
    match req.action.as_str() {
        "up" => Ok(ScrollAction::Up(lines)),
        "down" => Ok(ScrollAction::Down(lines)),
        "page_up" => Ok(ScrollAction::PageUp),
        "page_down" => Ok(ScrollAction::PageDown),
        "top" => Ok(ScrollAction::Top),
        "bottom" => Ok(ScrollAction::Bottom),
        other => Err(RouteError {
            status: 400,
            message: format!(
                "unknown scroll action: {other} (want up|down|page_up|page_down|top|bottom)"
            ),
        }),
    }
}

fn legacy_help_text() -> String {
    [
        "available endpoints:",
        "  GET    /tabs",
        "  POST   /tabs",
        "  DELETE /tabs/:id",
        "  POST   /tabs/:id/activate",
        "  GET    /tabs/:id",
        "  GET    /tabs/:id/screen",
        "  GET    /tabs/:id/screen.ansi     (ANSI repaint for the built-in web UI)",
        "  GET    /tabs/:id/scrollback    (?lines=N, default all up to 10000)",
        "  POST   /tabs/:id/resize        (JSON: {cols, rows, sync_window?})",
        "  POST   /tabs/:id/scroll        (JSON: {action,lines?})",
        "  POST   /tabs/:id/input         (raw body)",
        "  POST   /tabs/:id/keys          (tmux key tokens)",
        "web UI:",
        "  GET    /web/                   (xterm.js client with mirrored tabs)",
        "  GET    /web/config             (shared port, ASR availability)",
        "  POST   /web/asr                (raw 16 kHz s16le mono PCM -> JSON text)",
        "  POST   /web/client             (connect/heartbeat/disconnect, one client at a time)",
        "  POST   /web/debug              (browser input event stream, appended to a log file)",
        "  GET    /web/debug/log          (?lines=N, default 400)",
        "legacy:",
        "  GET    /debug                  (this page)",
        "  GET    /debug/state            -> /tabs/active",
        "  GET    /debug/screen           -> /tabs/active/screen",
        "  POST   /debug/input            -> /tabs/active/input",
        "  POST   /debug/replace-line     active tab only",
        "  POST   /debug/note             active tab only",
        "",
    ]
    .join("\n")
}

pub(crate) fn start_api_server(addr: &str, cmd_tx: Sender<ApiCommand>) -> std::io::Result<()> {
    let listener = std::net::TcpListener::bind(addr).map_err(|err| {
        std::io::Error::new(std::io::ErrorKind::AddrInUse, format!("bind {addr}: {err}"))
    })?;
    let local_addr = listener.local_addr()?;
    let _ = WS_PORT.set(local_addr.port());
    let addr_display = local_addr.to_string();
    thread::Builder::new()
        .name("agent-web".to_string())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");
            runtime.block_on(async move {
                // from_std requires a non-blocking socket; tokio re-arms
                // readiness through its own poller.
                listener.set_nonblocking(true).expect("nonblocking listener");
                let listener =
                    tokio::net::TcpListener::from_std(listener).expect("tokio listener");
                eprintln!("agent api listening on http://{addr_display}");
                eprintln!("web ui available at http://{addr_display}/web/");
                eprintln!("web debug log: {}", crate::web_debug::path_display());
                axum::serve(listener, build_router(cmd_tx))
                    .await
                    .expect("axum serve");
            });
        })?;
    Ok(())
}

fn build_router(cmd_tx: Sender<ApiCommand>) -> Router {
    Router::new()
        .route("/web/auth", post(web_auth))
        .route(
            "/web/asr",
            post(crate::asr::recognize).layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .route("/ws/tabs/{path}", get(crate::web_socket::ws_stream))
        .fallback(api_fallback)
        .layer(middleware::from_fn(auth_middleware))
        .with_state(cmd_tx)
}

async fn auth_middleware(req: axum::extract::Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    if crate::web_ui::is_public_path(&path) || path == "/web/auth" {
        return next.run(req).await;
    }
    let headers = req
        .headers()
        .iter()
        .filter_map(|(name, value)| Some((name.as_str(), value.to_str().ok()?)));
    if crate::auth::authorized_by(headers) {
        next.run(req).await
    } else {
        axum_error(401, "unauthorized")
    }
}

async fn web_auth(body: axum::body::Bytes) -> Response {
    let token = serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|value| {
            value
                .get("token")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let response = if !crate::auth::token_matches(&token) {
        axum_error(401, "invalid token")
    } else {
        let mut response = axum_text(200, "application/json; charset=utf-8", r#"{"ok":true}"#);
        if let Ok(value) = header::HeaderValue::from_str(&crate::auth::auth_cookie_header()) {
            response.headers_mut().append(header::SET_COOKIE, value);
        }
        response
    };
    apply_cache_control(response, "/web/auth", "")
}

async fn api_fallback(
    State(cmd_tx): State<Sender<ApiCommand>>,
    method: axum::http::Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let path = uri.path().to_string();
    let query = uri.query().unwrap_or("").to_string();
    let browser_client = headers
        .get("x-rterminal-client")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    // Opt-in byte trace: the browser sets this header while its debug
    // recorder is on, so we can see exactly what reached the PTY.
    let trace_headers = headers
        .iter()
        .filter_map(|(name, value)| Some((name.as_str(), value.to_str().ok()?)));
    if crate::web_debug::wants_input_trace(trace_headers) && path.contains("/input") {
        crate::web_debug::append_input(&path, &body);
    }
    let response = match parse_request_with_client(
        method.as_str(),
        &path,
        &query,
        body.to_vec(),
        browser_client,
    ) {
        Ok(RouteOutcome::Immediate {
            status,
            content_type,
            body,
        }) => axum_text(status, content_type, body),
        Ok(RouteOutcome::ImmediateBinary {
            status,
            content_type,
            body,
        }) => axum_text(status, content_type, body),
        Ok(RouteOutcome::Command(cmd, rx)) => match cmd_tx.send(cmd).await {
            Ok(()) => match rx.recv().await {
                Ok(reply) => render_reply(reply),
                Err(_) => axum_error(504, "command channel closed"),
            },
            Err(_) => axum_error(503, "command channel closed"),
        },
        Err(err) => axum_error(err.status, &err.message),
    };
    apply_cache_control(response, &path, &query)
}

fn apply_cache_control(mut response: Response, path: &str, query: &str) -> Response {
    if let Ok(value) = header::HeaderValue::from_str(cache_policy(path, query)) {
        response.headers_mut().insert(header::CACHE_CONTROL, value);
    }
    response
}

fn cache_policy(path: &str, query: &str) -> &'static str {
    let versioned_static = matches!(
        path,
        "/web/core.js"
            | "/web/debug.js"
            | "/web/viewport.js"
            | "/web/input.js"
            | "/web/keyboard.js"
            | "/web/client.js"
            | "/web/asr.js"
            | "/web/app.js"
            | "/web/style.css"
            | "/web/icons/icon.svg"
            | "/web/icons/icon-192.png"
            | "/web/icons/icon-512.png"
            | "/web/icons/apple-touch-icon.png"
            | "/favicon.svg"
    ) || path.starts_with("/web/vendor/");
    if versioned_static && query.split('&').any(|part| part.starts_with("v=")) {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    }
}

fn axum_text(status: u16, content_type: &str, body: impl Into<Vec<u8>>) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .body(axum::body::Body::from(body.into()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn axum_error(status: u16, message: &str) -> Response {
    let body = serde_json::json!({ "error": message }).to_string();
    axum_text(status, "application/json; charset=utf-8", body)
}

fn render_reply(reply: ApiReply) -> Response {
    match reply {
        ApiReply::Ok { status, body } => match body {
            ReplyBody::Json(value) => axum_text(
                status,
                "application/json; charset=utf-8",
                serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string()),
            ),
            ReplyBody::Text(text) => axum_text(status, "text/plain; charset=utf-8", text),
        },
        ApiReply::Err { status, error } => axum_error(status, &error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(method: &str, path: &str, body: &[u8]) -> Result<ApiCommand, RouteError> {
        route_q(method, path, "", body)
    }

    fn route_q(
        method: &str,
        path: &str,
        query: &str,
        body: &[u8],
    ) -> Result<ApiCommand, RouteError> {
        match parse_request(method, path, query, body.to_vec())? {
            RouteOutcome::Command(cmd, _rx) => Ok(cmd),
            RouteOutcome::Immediate { .. } | RouteOutcome::ImmediateBinary { .. } => {
                panic!("expected command, got immediate response")
            }
        }
    }

    #[test]
    fn cache_policy_requires_a_version_for_long_lived_assets() {
        assert_eq!(
            cache_policy("/web/app.js", "v=20261125-1"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            cache_policy("/web/vendor/xterm.min.js", "v=5.5.0"),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(cache_policy("/web/app.js", ""), "no-store");
        assert_eq!(cache_policy("/web/", ""), "no-store");
        assert_eq!(cache_policy("/web/config", ""), "no-store");
    }

    #[test]
    fn get_tabs_routes_to_list() {
        assert!(matches!(
            route("GET", "/tabs", b"").unwrap(),
            ApiCommand::ListTabs { .. }
        ));
    }

    #[test]
    fn post_tabs_routes_to_create() {
        assert!(matches!(
            route("POST", "/tabs", b"").unwrap(),
            ApiCommand::CreateTab { .. }
        ));
    }

    #[test]
    fn delete_tab_by_id_routes_to_close() {
        match route("DELETE", "/tabs/7", b"").unwrap() {
            ApiCommand::CloseTab { id, .. } => assert_eq!(id, TabSelector::Id(7)),
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn active_selector_resolves_to_active_variant() {
        match route("GET", "/tabs/active", b"").unwrap() {
            ApiCommand::GetTab { id, .. } => assert_eq!(id, TabSelector::Active),
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn post_activate_routes() {
        assert!(matches!(
            route("POST", "/tabs/3/activate", b"").unwrap(),
            ApiCommand::ActivateTab { .. }
        ));
    }

    #[test]
    fn get_screen_routes() {
        assert!(matches!(
            route("GET", "/tabs/3/screen", b"").unwrap(),
            ApiCommand::GetScreen { .. }
        ));
    }

    #[test]
    fn get_screen_ansi_routes() {
        assert!(matches!(
            route("GET", "/tabs/3/screen.ansi", b"").unwrap(),
            ApiCommand::GetScreenAnsi { .. }
        ));
    }

    #[test]
    fn browser_client_header_reaches_state_changing_routes() {
        // Screen reads, resizes and scrolls all consult the header so the UI
        // thread can refuse a bystander page. Losing it on any one of these
        // routes would let a second iPad reshape the owner's terminal.
        let client = parse_request_with_client(
            "GET",
            "/tabs/1/screen.ansi",
            "",
            Vec::new(),
            Some("page-b".to_string()),
        )
        .expect("screen route");
        let RouteOutcome::Command(ApiCommand::GetScreenAnsi { client: seen, .. }, _) = client
        else {
            panic!("unexpected route: {client:?}");
        };
        assert_eq!(seen.as_deref(), Some("page-b"));

        let resize = parse_request_with_client(
            "POST",
            "/tabs/1/resize",
            "",
            br#"{"cols":120,"rows":30}"#.to_vec(),
            Some("page-b".to_string()),
        )
        .expect("resize route");
        let RouteOutcome::Command(ApiCommand::ResizeTab { client: seen, .. }, _) = resize else {
            panic!("unexpected route: {resize:?}");
        };
        assert_eq!(seen.as_deref(), Some("page-b"));

        let activate = parse_request_with_client(
            "POST",
            "/tabs/1/activate",
            "",
            Vec::new(),
            Some("page-b".to_string()),
        )
        .expect("activate route");
        let RouteOutcome::Command(ApiCommand::ActivateTab { client: seen, .. }, _) = activate else {
            panic!("unexpected route: {activate:?}");
        };
        assert_eq!(seen.as_deref(), Some("page-b"));
    }

    #[test]
    fn requests_without_a_client_header_are_never_gated() {
        // Agents and curl call the same endpoints with only the token. They
        // must keep working while a browser is attached.
        for (method, path) in [
            ("GET", "/tabs/1/screen.ansi"),
            ("GET", "/tabs/1/screen"),
            ("POST", "/tabs/1/activate"),
        ] {
            let outcome = parse_request(method, path, "", Vec::new()).expect("route");
            let RouteOutcome::Command(cmd, _) = outcome else {
                panic!("expected command for {method} {path}");
            };
            let client = match cmd {
                ApiCommand::GetScreenAnsi { client, .. }
                | ApiCommand::GetScreen { client, .. }
                | ApiCommand::ActivateTab { client, .. }
                | ApiCommand::ResizeTab { client, .. }
                | ApiCommand::ScrollDisplay { client, .. }
                | ApiCommand::GetScrollback { client, .. } => client,
                other => panic!("unexpected command: {other:?}"),
            };
            assert!(client.is_none(), "{method} {path} invented a client id");
        }
    }

    #[test]
    fn post_resize_routes_with_bounds() {
        match route("POST", "/tabs/3/resize", br#"{"cols":120,"rows":30}"#).unwrap() {
            ApiCommand::ResizeTab { id, cols, rows, .. } => {
                assert_eq!(id, TabSelector::Id(3));
                assert_eq!(cols, 120);
                assert_eq!(rows, 30);
            }
            other => panic!("unexpected variant: {other:?}"),
        }
        let err = route("POST", "/tabs/3/resize", br#"{"cols":1,"rows":30}"#).unwrap_err();
        assert_eq!(err.status, 400);
    }

    #[test]
    fn browser_input_carries_client_ownership() {
        match parse_request_with_client(
            "POST",
            "/tabs/3/input",
            "",
            b"abc".to_vec(),
            Some("browser-a".to_string()),
        )
        .unwrap()
        {
            RouteOutcome::Command(
                ApiCommand::WebInput {
                    id: TabSelector::Id(3),
                    client,
                    bytes,
                    ..
                },
                _,
            ) => {
                assert_eq!(client, "browser-a");
                assert_eq!(bytes, b"abc");
            }
            other => panic!("unexpected route: {other:?}"),
        }
    }

    #[test]
    fn web_client_force_flag_is_routed() {
        match route(
            "POST",
            "/web/client",
            br#"{"id":"browser-b","connected":true,"force":true}"#,
        )
        .unwrap()
        {
            ApiCommand::WebClient {
                id, force: true, ..
            } => assert_eq!(id, "browser-b"),
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn post_input_carries_body_bytes() {
        match route("POST", "/tabs/3/input", b"echo hi\n").unwrap() {
            ApiCommand::WriteInput { bytes, id, .. } => {
                assert_eq!(bytes, b"echo hi\n");
                assert_eq!(id, TabSelector::Id(3));
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn post_keys_carries_body_string() {
        match route("POST", "/tabs/3/keys", b"Enter").unwrap() {
            ApiCommand::SendKeys { body, .. } => assert_eq!(body, "Enter"),
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn legacy_debug_state_maps_to_get_active() {
        match route("GET", "/debug/state", b"").unwrap() {
            ApiCommand::GetTab { id, .. } => assert_eq!(id, TabSelector::Active),
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn legacy_debug_screen_maps_to_get_screen_active() {
        match route("GET", "/debug/screen", b"").unwrap() {
            ApiCommand::GetScreen { id, .. } => assert_eq!(id, TabSelector::Active),
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn legacy_debug_input_maps_to_input_active() {
        match route("POST", "/debug/input", b"abc").unwrap() {
            ApiCommand::WriteInput { id, bytes, .. } => {
                assert_eq!(id, TabSelector::Active);
                assert_eq!(bytes, b"abc");
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn legacy_debug_replace_line_maps_to_replace() {
        match route("POST", "/debug/replace-line", b"hi").unwrap() {
            ApiCommand::ReplaceLine { id, bytes, .. } => {
                assert_eq!(id, TabSelector::Active);
                assert_eq!(bytes, b"hi");
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn legacy_debug_note_maps_to_set_note() {
        match route("POST", "/debug/note", b"hello").unwrap() {
            ApiCommand::SetNote { id, note, .. } => {
                assert_eq!(id, TabSelector::Active);
                assert_eq!(note.as_deref(), Some("hello"));
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn empty_note_body_clears_note() {
        match route("POST", "/debug/note", b"   ").unwrap() {
            ApiCommand::SetNote { note, .. } => assert!(note.is_none()),
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn legacy_debug_root_is_immediate_text() {
        match parse_request("GET", "/debug", "", Vec::new()).unwrap() {
            RouteOutcome::Immediate { status, body, .. } => {
                assert_eq!(status, 200);
                assert!(body.contains("/tabs"));
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
    }

    #[test]
    fn unknown_path_returns_404() {
        let err = parse_request("GET", "/nope", "", Vec::new()).unwrap_err();
        assert_eq!(err.status, 404);
    }

    #[test]
    fn bad_id_returns_400() {
        let err = parse_request("GET", "/tabs/notanumber", "", Vec::new()).unwrap_err();
        assert_eq!(err.status, 400);
    }

    #[test]
    fn get_scrollback_routes() {
        match route("GET", "/tabs/3/scrollback", b"").unwrap() {
            ApiCommand::GetScrollback { id, lines, .. } => {
                assert_eq!(id, TabSelector::Id(3));
                assert_eq!(lines, None);
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn get_scrollback_with_lines_query() {
        match route_q("GET", "/tabs/active/scrollback", "lines=200", b"").unwrap() {
            ApiCommand::GetScrollback { id, lines, .. } => {
                assert_eq!(id, TabSelector::Active);
                assert_eq!(lines, Some(200));
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn get_scrollback_rejects_non_numeric_lines() {
        let err = route_q("GET", "/tabs/1/scrollback", "lines=abc", b"").unwrap_err();
        assert_eq!(err.status, 400);
    }

    #[test]
    fn post_scroll_up_with_lines() {
        match route("POST", "/tabs/2/scroll", br#"{"action":"up","lines":5}"#).unwrap() {
            ApiCommand::ScrollDisplay { id, action, .. } => {
                assert_eq!(id, TabSelector::Id(2));
                assert_eq!(action, crate::api_protocol::ScrollAction::Up(5));
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn post_scroll_top_no_lines() {
        match route("POST", "/tabs/active/scroll", br#"{"action":"top"}"#).unwrap() {
            ApiCommand::ScrollDisplay { action, .. } => {
                assert_eq!(action, crate::api_protocol::ScrollAction::Top);
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn post_scroll_unknown_action_rejected() {
        let err = route("POST", "/tabs/1/scroll", br#"{"action":"sideways"}"#).unwrap_err();
        assert_eq!(err.status, 400);
    }

    #[test]
    fn post_scroll_missing_action_rejected() {
        let err = route("POST", "/tabs/1/scroll", br#"{"lines":5}"#).unwrap_err();
        assert_eq!(err.status, 400);
    }

    use crate::api_protocol::{ApiReply, ReplyBody};
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::time::Duration;

    fn reserve_local_addr() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        drop(listener);
        addr.to_string()
    }

    fn wait_for_server(addr: &str) {
        for _ in 0..40 {
            if TcpStream::connect(addr).is_ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("server did not start: {addr}");
    }

    fn send_http(addr: &str, request: &str) -> String {
        let mut stream = TcpStream::connect(addr).expect("connect");
        stream.write_all(request.as_bytes()).expect("write");
        // No write half-close here: hyper treats a read-side EOF as an
        // aborted request and never answers. The requests below all use
        // `Connection: close`, so the server closes the stream itself and
        // read_to_string still terminates.
        let mut response = String::new();
        stream.read_to_string(&mut response).expect("read");
        response
    }

    #[test]
    fn server_round_trip_get_tabs_via_fake_handler() {
        let _ = crate::auth::configure("test-token".to_string());
        let addr = reserve_local_addr();
        let (cmd_tx, cmd_rx) = async_channel::unbounded::<ApiCommand>();

        std::thread::spawn(move || {
            while let Ok(cmd) = cmd_rx.recv_blocking() {
                if let ApiCommand::ListTabs { reply } = cmd {
                    let body = serde_json::json!({
                        "active": 1,
                        "tabs": [{"id":1,"title":"zsh","kind":"terminal","cols":80,"rows":24}],
                    });
                    let _ = reply.send_blocking(ApiReply::Ok {
                        status: 200,
                        body: ReplyBody::Json(body),
                    });
                }
            }
        });

        start_api_server(&addr, cmd_tx).expect("server starts");
        wait_for_server(&addr);

        let response = send_http(
            &addr,
            &format!(
                "GET /tabs HTTP/1.1\r\nHost: {addr}\r\nX-Rterminal-Token: test-token\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(response.contains("200 OK"), "response: {response}");
        assert!(response.contains("\"active\":1"), "response: {response}");
    }

    #[test]
    fn server_returns_404_for_unknown_route() {
        let _ = crate::auth::configure("test-token".to_string());
        let addr = reserve_local_addr();
        let (cmd_tx, _cmd_rx) = async_channel::unbounded::<ApiCommand>();
        start_api_server(&addr, cmd_tx).expect("server starts");
        wait_for_server(&addr);

        let response = send_http(
            &addr,
            &format!(
                "GET /nope HTTP/1.1\r\nHost: {addr}\r\nX-Rterminal-Token: test-token\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(response.contains("404"), "response: {response}");
    }

    #[test]
    fn server_rejects_unauthenticated_api_requests() {
        let _ = crate::auth::configure("test-token".to_string());
        let addr = reserve_local_addr();
        let (cmd_tx, _cmd_rx) = async_channel::unbounded::<ApiCommand>();
        start_api_server(&addr, cmd_tx).expect("server starts");
        wait_for_server(&addr);

        let response = send_http(
            &addr,
            &format!("GET /tabs HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"),
        );
        assert!(
            response.contains("401 Unauthorized"),
            "response: {response}"
        );
    }

    #[test]
    fn server_serves_immediate_help_for_debug_root() {
        let _ = crate::auth::configure("test-token".to_string());
        let addr = reserve_local_addr();
        let (cmd_tx, _cmd_rx) = async_channel::unbounded::<ApiCommand>();
        start_api_server(&addr, cmd_tx).expect("server starts");
        wait_for_server(&addr);

        let response = send_http(
            &addr,
            &format!(
                "GET /debug HTTP/1.1\r\nHost: {addr}\r\nX-Rterminal-Token: test-token\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(response.contains("200 OK"), "response: {response}");
        assert!(response.contains("/tabs"), "response: {response}");
    }

    #[tokio::test]
    async fn ws_round_trip_snapshot_input_and_output() {
        let _ = crate::auth::configure("test-token".to_string());
        let addr = reserve_local_addr();
        let (cmd_tx, cmd_rx) = async_channel::unbounded::<ApiCommand>();

        // Fake tab: replies to attach with a snapshot, then feeds PTY bytes
        // through the stream channel.
        std::thread::spawn(move || {
            while let Ok(cmd) = cmd_rx.recv_blocking() {
                match cmd {
                    ApiCommand::WebStreamAttach { reply, stream, .. } => {
                        let (bytes_tx, bytes_rx) = async_channel::unbounded::<Vec<u8>>();
                        let _ = stream.send_blocking(bytes_rx);
                        let _ = reply.send_blocking(ApiReply::Ok {
                            status: 200,
                            body: ReplyBody::Json(serde_json::json!({"screen": "hi"})),
                        });
                        std::thread::spawn(move || {
                            // Give the client time to attach before output.
                            std::thread::sleep(Duration::from_millis(100));
                            let _ = bytes_tx.send_blocking(b"pty out".to_vec());
                            // Keep the stream channel open: dropping the
                            // sender would make the server treat the PTY as
                            // gone and end the WebSocket connection.
                            std::mem::forget(bytes_tx);
                        });
                    }
                    ApiCommand::WebInput { reply, .. } => {
                        let _ = reply.send_blocking(ApiReply::Ok {
                            status: 200,
                            body: ReplyBody::Json(serde_json::json!({})),
                        });
                    }
                    _ => {}
                }
            }
        });

        start_api_server(&addr, cmd_tx).expect("server starts");
        wait_for_server(&addr);

        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut request = format!("ws://{addr}/ws/tabs/3?client=test")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("x-rterminal-token", "test-token".parse().unwrap());
        let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();

        use tokio_tungstenite::tungstenite::Message;
        // First frame: the snapshot.
        let snapshot = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(
            snapshot.to_text().unwrap().contains("\"screen\":\"hi\""),
            "snapshot: {snapshot}"
        );
        // PTY bytes arrive as a binary frame.
        let output = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(output.is_binary(), "expected binary frame: {output}");
        // Client -> PTY input round trip: server answers, connection stays up.
        ws.send(Message::Binary(b"abc".to_vec().into()))
            .await
            .unwrap();
        ws.send(Message::text(r#"{"type":"heartbeat"}"#))
            .await
            .unwrap();
        // Give the server a moment to process; then the connection should
        // still be open (recv returns pending/timeout, not a close frame).
        let result = tokio::time::timeout(Duration::from_millis(300), ws.next()).await;
        match result {
            Err(_elapsed) => {} // no message within 300ms: connection alive, good
            Ok(Some(Ok(msg))) => panic!("unexpected message: {msg}"),
            Ok(Some(Err(err))) => panic!("ws error: {err}"),
            Ok(None) => panic!("connection closed unexpectedly"),
        }
    }
}
