mod rooms;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Request, State as AxumState};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::serve::ListenerExt;
use axum::Router;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde_json::{Map, Value};
use sha1::{Digest, Sha1};
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::time::MissedTickBehavior;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Message, Utf8Bytes};
use tokio_tungstenite::WebSocketStream;

use rooms::*;

const MAX_MESSAGE_BYTES: usize = 16 * 1024;
const COOKIE_NAME: &str = "buzzer_uid";
const COOKIE_MAX_AGE: i64 = 60 * 60 * 24 * 365;
const MAX_JOIN_ATTEMPTS: u32 = 300;

static START: OnceLock<Instant> = OnceLock::new();

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    rand::thread_rng().fill(&mut buf[..]);
    buf
}

pub fn random_id_bytes(n: usize) -> String {
    URL_SAFE_NO_PAD.encode(random_bytes(n))
}

/// `randomId()` in rooms.js: 32 bytes, base64url, no padding.
pub fn random_id() -> String {
    random_id_bytes(32)
}

pub fn random_int(min: i64, max: i64) -> i64 {
    if max <= min {
        return min;
    }
    rand::thread_rng().gen_range(min..max)
}

// ---- HTML / URL helpers ---------------------------------------------------

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn csp_header(nonce: Option<&str>) -> String {
    let script_src = match nonce {
        Some(n) => format!("script-src 'self' 'nonce-{n}'"),
        None => "script-src 'self'".to_string(),
    };
    format!(
        "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self'; {script_src}; base-uri 'self'; form-action 'self'"
    )
}

fn security_headers(nonce: Option<&str>) -> Vec<(&'static str, String)> {
    vec![
        ("X-Content-Type-Options", "nosniff".to_string()),
        ("Referrer-Policy", "no-referrer".to_string()),
        ("Content-Security-Policy", csp_header(nonce)),
    ]
}

fn percent_decode_strict(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn percent_decode_lossy(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_single_dot(seg: &str) -> bool {
    seg == "." || seg.eq_ignore_ascii_case("%2e")
}

fn is_double_dot(seg: &str) -> bool {
    matches!(
        seg.to_ascii_lowercase().as_str(),
        ".." | ".%2e" | "%2e." | "%2e%2e"
    )
}

/// `pathnameOf(requestUrl)`: WHATWG URL pathname resolution + decodeURIComponent.
fn pathname_of(request_url: &str) -> Option<String> {
    let mut raw = request_url;
    if let Some(idx) = raw.find('#') {
        raw = &raw[..idx];
    }
    let path_part = match raw.find('?') {
        Some(idx) => &raw[..idx],
        None => raw,
    };
    // Absolute-form request target.
    let owned_path: String;
    let mut path_str = path_part;
    if let Some(rest) = path_part
        .strip_prefix("http://")
        .or_else(|| path_part.strip_prefix("https://"))
    {
        let (_, p) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        path_str = p;
    } else if let Some(rest) = path_part.strip_prefix("//") {
        path_str = match rest.find('/') {
            Some(i) => &rest[i..],
            None => "/",
        };
    }
    if !path_str.starts_with('/') {
        if path_str.is_empty() {
            path_str = "/";
        } else {
            owned_path = format!("/{path_str}");
            path_str = &owned_path;
        }
    }
    // Resolve dot segments (WHATWG URL).
    let trailing_slash = path_str.ends_with('/') || path_str.ends_with("/.") || path_str.ends_with("/..");
    let mut segments: Vec<String> = Vec::new();
    for seg in path_str.split('/') {
        if seg.is_empty() || is_single_dot(seg) {
            continue;
        }
        if is_double_dot(seg) {
            segments.pop();
            continue;
        }
        segments.push(seg.to_string());
    }
    let mut normalized = format!("/{}", segments.join("/"));
    if trailing_slash && !normalized.ends_with('/') {
        normalized.push('/');
    }
    if normalized.is_empty() {
        normalized.push('/');
    }
    percent_decode_strict(&normalized)
}

/// `path.posix.normalize` for absolute paths.
fn posix_normalize(input: &str) -> String {
    let trailing_slash = input.ends_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for seg in input.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    let mut out = format!("/{}", segments.join("/"));
    if trailing_slash && !out.ends_with('/') {
        out.push('/');
    }
    out
}

/// `path.extname` for POSIX paths.
fn extname(p: &str) -> &str {
    let base = p.rsplit('/').next().unwrap_or(p);
    if base == "." || base == ".." {
        return "";
    }
    match base.rfind('.') {
        Some(0) | None => "",
        Some(idx) => &base[idx..],
    }
}

fn normalize_base_path(value: &str) -> Option<String> {
    let mut raw = value.trim().to_string();
    if raw.is_empty() {
        return None;
    }
    if raw.contains("://") || raw.contains('?') || raw.contains('#') {
        return None;
    }
    if !raw.starts_with('/') {
        let first_segment = raw.split('/').next().unwrap_or("");
        if first_segment.contains('.') {
            return None;
        }
        raw = format!("/{raw}");
    }
    // Replace leading run of slashes with one slash.
    let stripped = raw.trim_start_matches('/');
    raw = format!("/{stripped}");
    if raw.is_empty() {
        raw = "/".to_string();
    }
    let mut normalized = posix_normalize(&raw);
    if !normalized.starts_with('/') {
        normalized = format!("/{normalized}");
    }
    if !normalized.ends_with('/') {
        normalized.push('/');
    }
    Some(normalized)
}

fn base_path_from_pathname(pathname: &str) -> String {
    if pathname.ends_with(".html") {
        let sliced = match pathname.rfind('/') {
            Some(idx) => &pathname[..=idx],
            None => "",
        };
        if sliced.is_empty() {
            "/".to_string()
        } else {
            sliced.to_string()
        }
    } else if pathname.ends_with('/') {
        if pathname.is_empty() {
            "/".to_string()
        } else {
            pathname.to_string()
        }
    } else {
        match pathname.rfind('/') {
            Some(idx) if idx > 0 => pathname[..=idx].to_string(),
            _ => "/".to_string(),
        }
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

fn first_comma_trimmed(value: &str) -> &str {
    value.split(',').next().unwrap_or("").trim()
}

/// Normalise `scheme://host` into an origin, mirroring `new URL(...).origin`.
fn origin_from(protocol: &str, host: &str) -> String {
    let fallback = format!("{protocol}://localhost");
    let host = host.trim_matches(|c: char| c <= ' ');
    if host.is_empty() {
        return fallback;
    }
    // Strip userinfo if present.
    let authority = host.rsplit('@').next().unwrap_or(host);
    if authority
        .chars()
        .any(|c| c <= ' ' || matches!(c, '/' | '\\' | '?' | '#' | '<' | '>' | '"' | '{' | '}' | '|' | '^' | '`'))
    {
        return fallback;
    }
    let (hostname, port) = if authority.starts_with('[') {
        match authority.find(']') {
            Some(end) => {
                let h = &authority[..=end];
                let rest = &authority[end + 1..];
                if let Some(p) = rest.strip_prefix(':') {
                    (h.to_string(), Some(p.to_string()))
                } else if rest.is_empty() {
                    (h.to_string(), None)
                } else {
                    return fallback;
                }
            }
            None => return fallback,
        }
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        (h.to_string(), Some(p.to_string()))
    } else {
        (authority.to_string(), None)
    };
    if hostname.is_empty() || hostname.contains(':') && !hostname.starts_with('[') {
        return fallback;
    }
    let port = match port {
        Some(p) => {
            if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
                return fallback;
            }
            match p.parse::<u32>() {
                Ok(n) if n <= 65535 => Some(n),
                _ => return fallback,
            }
        }
        None => None,
    };
    let default_port = if protocol == "https" { 443 } else { 80 };
    let hostname = hostname.to_lowercase();
    match port {
        Some(p) if p != default_port => format!("{protocol}://{hostname}:{p}"),
        _ => format!("{protocol}://{hostname}"),
    }
}

fn request_origin(headers: &HeaderMap) -> String {
    let forwarded_proto = first_comma_trimmed(header_str(headers, "x-forwarded-proto")).to_lowercase();
    let protocol = if forwarded_proto == "https" || forwarded_proto == "http" {
        forwarded_proto.as_str()
    } else {
        "http"
    };
    let forwarded_host = first_comma_trimmed(header_str(headers, "x-forwarded-host"));
    let host_header = header_str(headers, "host");
    let host = if !forwarded_host.is_empty() {
        forwarded_host
    } else if !host_header.is_empty() {
        host_header
    } else {
        "localhost"
    };
    origin_from(protocol, host)
}

struct BaseUrl {
    locked: bool,
}

fn base_url_for_request(headers: &HeaderMap, pathname: &str) -> (String, BaseUrl) {
    let origin = request_origin(headers);
    let mut base_path: Option<String> = None;
    let mut locked = false;
    let forwarded_prefix = first_comma_trimmed(header_str(headers, "x-forwarded-prefix"));
    if !forwarded_prefix.is_empty() {
        if let Some(normalized) = normalize_base_path(forwarded_prefix) {
            base_path = Some(normalized);
            locked = true;
        }
    }
    let base_path = base_path.unwrap_or_else(|| base_path_from_pathname(pathname));
    let site_url = format!("{origin}{base_path}");
    (site_url, BaseUrl { locked })
}

// ---- Cookies --------------------------------------------------------------

fn cookie_value(header: &str, name: &str) -> Option<String> {
    if header.is_empty() {
        return None;
    }
    let mut found: Option<String> = None;
    for part in header.split(';') {
        let sep = match part.find('=') {
            Some(i) => i,
            None => continue,
        };
        let key = part[..sep].trim();
        if key != name {
            continue;
        }
        let raw_val = part[sep + 1..].trim();
        // Last matching cookie wins. Try decodeURIComponent; on failure keep raw.
        let value = if raw_val.contains('%') {
            percent_decode_strict(raw_val).unwrap_or_else(|| raw_val.to_string())
        } else {
            raw_val.to_string()
        };
        found = Some(value);
    }
    found
}

fn is_valid_client_id(value: &str) -> bool {
    let len = value.len();
    (16..=100).contains(&len)
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn client_id_from_headers(headers: &HeaderMap) -> Option<String> {
    let value = cookie_value(header_str(headers, "cookie"), COOKIE_NAME)?;
    if is_valid_client_id(&value) {
        Some(value)
    } else {
        None
    }
}

fn cookie_for(headers: &HeaderMap, client_id: &str) -> String {
    let forwarded_proto = first_comma_trimmed(header_str(headers, "x-forwarded-proto")).to_lowercase();
    let secure = forwarded_proto == "https";
    format!(
        "{COOKIE_NAME}={client_id}; Path=/; HttpOnly; SameSite=Lax; Max-Age={COOKIE_MAX_AGE}{}",
        if secure { "; Secure" } else { "" }
    )
}

// ---- HTTP response helpers ------------------------------------------------

fn resp(
    status: StatusCode,
    headers: Vec<(&str, String)>,
    body: Bytes,
    head_only: bool,
    explicit_length: bool,
) -> Response {
    let mut builder = Response::builder().status(status);
    for (name, value) in headers {
        builder = builder.header(name, value);
    }
    if explicit_length {
        builder = builder.header(header::CONTENT_LENGTH, body.len().to_string());
    }
    let body = if head_only { Body::empty() } else { Body::from(body) };
    builder
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn with_security(nonce: Option<&str>, extra: Vec<(&'static str, String)>) -> Vec<(&'static str, String)> {
    let mut out = security_headers(nonce);
    out.extend(extra);
    out
}

// ---- Static file resolution ----------------------------------------------

async fn resolve_static_file(
    public_dir: &Path,
    pathname: &str,
) -> Option<(PathBuf, std::fs::Metadata)> {
    let normalized = if pathname == "/" {
        "/index.html".to_string()
    } else {
        posix_normalize(pathname)
    };
    let parts: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    let mut candidates: Vec<String> = vec![normalized.clone()];
    for i in 1..parts.len() {
        candidates.push(format!("/{}", parts[i..].join("/")));
    }
    for candidate in &candidates {
        let rel = candidate.trim_start_matches('/');
        let file = public_dir.join(rel);
        if file == public_dir {
            continue;
        }
        if let Ok(meta) = tokio::fs::metadata(&file).await {
            if meta.is_file() {
                return Some((file, meta));
            }
        }
    }
    if extname(&normalized).is_empty() {
        let index = public_dir.join("index.html");
        if let Ok(meta) = tokio::fs::metadata(&index).await {
            if meta.is_file() {
                return Some((index, meta));
            }
        }
    }
    None
}

fn mime_for(file: &Path) -> &'static str {
    let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("");
    if ext.eq_ignore_ascii_case("html") {
        "text/html; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("css") {
        "text/css; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("js") || ext.eq_ignore_ascii_case("mjs") {
        "text/javascript; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("json") {
        "application/json; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("webmanifest") {
        "application/manifest+json; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("xml") {
        "application/xml; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("svg") {
        "image/svg+xml"
    } else if ext.eq_ignore_ascii_case("png") {
        "image/png"
    } else if ext.eq_ignore_ascii_case("ico") {
        "image/x-icon"
    } else if ext.eq_ignore_ascii_case("txt") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

// ---- App state ------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Role {
    Host,
    Player,
}

impl Role {
    fn as_str(&self) -> &'static str {
        match self {
            Role::Host => "host",
            Role::Player => "player",
        }
    }
}

struct Meta {
    ip: String,
    client_id: String,
    role: Option<Role>,
    room_code: Option<String>,
    player_id: Option<String>,
    sync_seq: u64,
    pending_sync: Vec<(String, i64)>,
    samples: Vec<ClockSample>,
    clock: Option<BestClock>,
    clock_at: i64,
    is_alive: bool,
    last_buzz_at: i64,
    superseded: bool,
    kicked: bool,
}

impl Meta {
    fn new(ip: String, client_id: String) -> Self {
        Meta {
            ip,
            client_id,
            role: None,
            room_code: None,
            player_id: None,
            sync_seq: 0,
            pending_sync: Vec::new(),
            samples: Vec::new(),
            clock: None,
            clock_at: 0,
            is_alive: true,
            last_buzz_at: 0,
            superseded: false,
            kicked: false,
        }
    }
}

enum OutMsg {
    Text(Utf8Bytes),
    Ping,
    Close(u16, String),
    Terminate,
}

struct Conn {
    tx: UnboundedSender<OutMsg>,
    meta: Meta,
}

struct RateEntry {
    count: u32,
    reset: i64,
}

struct State {
    store: RoomStore,
    conns: HashMap<u64, Conn>,
    join_attempts: HashMap<String, RateEntry>,
    next_conn_id: u64,
}

type Shared = Arc<Mutex<State>>;

struct CachedStatic {
    modified: Option<SystemTime>,
    len: u64,
    data: Bytes,
}

/// Immutable per-process config plus the static-file cache. Kept outside the
/// room-state mutex so HTTP requests and WebSocket upgrades never contend on it.
#[derive(Clone)]
struct AppCtx {
    shared: Shared,
    public_dir: Arc<PathBuf>,
    index_template: Arc<str>,
    allowed_origins: Arc<[String]>,
    allow_any_origin: bool,
    ws_path: Arc<str>,
    static_cache: Arc<Mutex<HashMap<PathBuf, CachedStatic>>>,
}

const STATIC_CACHE_MAX_ENTRIES: usize = 256;

impl State {
    fn send_value(&self, conn_id: u64, payload: &Value) {
        if let Some(conn) = self.conns.get(&conn_id) {
            let _ = conn.tx.send(OutMsg::Text(payload.to_string().into()));
        }
    }

    fn send_raw(&self, conn_id: u64, raw: &Utf8Bytes) {
        if let Some(conn) = self.conns.get(&conn_id) {
            let _ = conn.tx.send(OutMsg::Text(raw.clone()));
        }
    }

    fn close_conn(&self, conn_id: u64, code: u16, reason: &str) {
        if let Some(conn) = self.conns.get(&conn_id) {
            let _ = conn.tx.send(OutMsg::Close(code, reason.to_string()));
        }
    }

    fn broadcast_state(&mut self, code: &str) {
        let now = now_ms();
        let snapshot = match self.store.get_mut(code) {
            Some(room) if !room.ended => room.snapshot(now),
            _ => return,
        };
        let mut obj = Map::new();
        obj.insert("type".into(), Value::String("state".into()));
        if let Value::Object(fields) = snapshot {
            for (k, v) in fields {
                obj.insert(k, v);
            }
        }
        let raw: Utf8Bytes = Value::Object(obj).to_string().into();
        let targets: Vec<u64> = self
            .conns
            .iter()
            .filter(|(_, c)| c.meta.room_code.as_deref() == Some(code))
            .map(|(id, _)| *id)
            .collect();
        for id in targets {
            self.send_raw(id, &raw);
        }
    }

    fn welcome(&mut self, conn_id: u64, code: &str, role: Role, player_id: Option<&str>, now: i64) -> Value {
        let snapshot = self
            .store
            .get_mut(code)
            .map(|room| room.snapshot(now))
            .unwrap_or(Value::Null);
        let mut obj = Map::new();
        obj.insert("type".into(), Value::String("welcome".into()));
        obj.insert("protocol".into(), Value::from(1));
        obj.insert("role".into(), Value::String(role.as_str().into()));
        obj.insert("code".into(), Value::String(code.to_string()));
        obj.insert(
            "playerId".into(),
            match player_id {
                Some(p) => Value::String(p.to_string()),
                None => Value::Null,
            },
        );
        obj.insert("state".into(), snapshot);
        obj.insert("serverTime".into(), Value::from(now));
        let _ = conn_id;
        Value::Object(obj)
    }

    fn request_clock(&mut self, conn_id: u64) {
        let now = now_ms();
        let conn = match self.conns.get_mut(&conn_id) {
            Some(c) => c,
            None => return,
        };
        conn.meta.sync_seq += 1;
        let id = conn.meta.sync_seq.to_string();
        conn.meta.pending_sync.push((id.clone(), now));
        if conn.meta.pending_sync.len() > 20 {
            conn.meta.pending_sync.remove(0);
        }
        let mut obj = Map::new();
        obj.insert("type".into(), Value::String("timesync".into()));
        obj.insert("id".into(), Value::String(id));
        obj.insert("t1".into(), Value::from(now));
        let _ = conn.tx.send(OutMsg::Text(Value::Object(obj).to_string().into()));
    }

    fn supersede(&mut self, room_code: &str, role: Role, player_id: Option<&str>, keep: u64) {
        let targets: Vec<u64> = self
            .conns
            .iter()
            .filter(|(id, c)| {
                **id != keep
                    && c.meta.room_code.as_deref() == Some(room_code)
                    && c.meta.role == Some(role)
                    && (role != Role::Player || c.meta.player_id.as_deref() == player_id)
            })
            .map(|(id, _)| *id)
            .collect();
        if targets.is_empty() {
            return;
        }
        let payload: Utf8Bytes = {
            let mut obj = Map::new();
            obj.insert("type".into(), Value::String("superseded".into()));
            obj.insert(
                "message".into(),
                Value::String("This session was opened in another tab or device.".into()),
            );
            Value::Object(obj).to_string().into()
        };
        let reason = "superseded";
        for id in targets {
            if let Some(conn) = self.conns.get_mut(&id) {
                conn.meta.superseded = true;
                let _ = conn.tx.send(OutMsg::Text(payload.clone()));
                let _ = conn.tx.send(OutMsg::Close(4001, reason.into()));
            }
        }
    }

    fn check_auth_rate(&mut self, conn_id: u64) -> Result<(), AppError> {
        let now = now_ms();
        let key = self
            .conns
            .get(&conn_id)
            .map(|c| c.meta.ip.as_str())
            .filter(|ip| !ip.is_empty())
            .unwrap_or("unknown");
        let entry = if let Some(entry) = self.join_attempts.get_mut(key) {
            entry
        } else {
            self.join_attempts.entry(key.to_string()).or_insert(RateEntry {
                count: 0,
                reset: now + 60_000,
            })
        };
        if now > entry.reset {
            entry.count = 0;
            entry.reset = now + 60_000;
        }
        entry.count += 1;
        if entry.count > MAX_JOIN_ATTEMPTS {
            return Err(AppError::fatal(
                "rate-limited",
                "Too many attempts. Wait a minute.",
            ));
        }
        Ok(())
    }

    fn require_room(&mut self, conn_id: u64) -> Result<String, AppError> {
        let code = match self.conns.get(&conn_id).and_then(|c| c.meta.room_code.clone()) {
            Some(c) if !c.is_empty() => c,
            _ => return Err(AppError::fatal("not-joined", "Join a session first.")),
        };
        match self.store.get(&code) {
            Some(room) if !room.ended => Ok(code),
            _ => Err(AppError::fatal("session-ended", "This session has ended.")),
        }
    }

    fn require_host(&self, conn_id: u64) -> Result<(), AppError> {
        let role = self.conns.get(&conn_id).and_then(|c| c.meta.role);
        if role != Some(Role::Host) {
            return Err(AppError::normal("not-host", "Only the host can do that."));
        }
        Ok(())
    }

    fn bind_socket(
        &mut self,
        conn_id: u64,
        room_code: &str,
        role: Role,
        player_id: Option<String>,
        now: i64,
    ) -> Result<(), AppError> {
        if self
            .conns
            .get(&conn_id)
            .and_then(|c| c.meta.room_code.as_ref())
            .is_some()
        {
            return Err(AppError::fatal(
                "already-in-room",
                "This connection is already in a session.",
            ));
        }
        if let Some(conn) = self.conns.get_mut(&conn_id) {
            conn.meta.role = Some(role);
            conn.meta.room_code = Some(room_code.to_string());
            conn.meta.player_id = player_id.clone();
        }
        if let Some(room) = self.store.get_mut(room_code) {
            room.attach(now);
            if role == Role::Host {
                room.host_connected = true;
                room.host_last_seen = now;
            } else if let Some(pid) = player_id.as_deref() {
                if let Some(player) = room.player_mut(pid) {
                    player.connected = true;
                    player.last_seen = now;
                }
            }
        }
        Ok(())
    }

    // ---- Message handlers ------------------------------------------------

    fn handle_host(&mut self, conn_id: u64, message: &Map<String, Value>) -> Result<(), AppError> {
        if self
            .conns
            .get(&conn_id)
            .and_then(|c| c.meta.room_code.as_ref())
            .is_some()
        {
            return Err(AppError::fatal(
                "already-in-room",
                "This connection is already in a session.",
            ));
        }
        self.check_auth_rate(conn_id)?;
        let code = normalize_code(&js_string(message.get("code")));
        if !is_valid_code(&code) {
            return Err(AppError::fatal(
                "invalid-code",
                "Room codes must be exactly 6 digits.",
            ));
        }
        let client_id = self
            .conns
            .get(&conn_id)
            .map(|c| c.meta.client_id.clone())
            .unwrap_or_default();
        let now = now_ms();
        let hosted = self.store.hosted(&code, &client_id, now)?;
        let room_code = hosted.code;
        self.supersede(&room_code, Role::Host, None, conn_id);
        self.bind_socket(conn_id, &room_code, Role::Host, None, now)?;
        let welcome = self.welcome(conn_id, &room_code, Role::Host, None, now);
        self.send_value(conn_id, &welcome);
        self.broadcast_state(&room_code);
        Ok(())
    }

    fn handle_join(&mut self, conn_id: u64, message: &Map<String, Value>) -> Result<(), AppError> {
        if self
            .conns
            .get(&conn_id)
            .and_then(|c| c.meta.room_code.as_ref())
            .is_some()
        {
            return Err(AppError::fatal(
                "already-in-room",
                "This connection is already in a session.",
            ));
        }
        self.check_auth_rate(conn_id)?;
        let code = normalize_code(&js_string(message.get("code")));
        if !is_valid_code(&code) {
            return Err(AppError::fatal(
                "invalid-code",
                "Room codes must be exactly 6 digits.",
            ));
        }
        let exists = self.store.get(&code).map(|r| !r.ended).unwrap_or(false);
        if !exists {
            return Err(AppError::fatal("room-not-found", "No room with that code exists."));
        }
        let client_id = self
            .conns
            .get(&conn_id)
            .map(|c| c.meta.client_id.clone())
            .unwrap_or_default();
        let name = js_string(message.get("name"));
        let now = now_ms();
        let joined = match self.store.get_mut(&code) {
            Some(room) => room.join(&name, &client_id, now)?,
            None => return Err(AppError::fatal("room-not-found", "No room with that code exists.")),
        };
        let player_id = joined.player_id;
        self.supersede(&code, Role::Player, Some(&player_id), conn_id);
        self.bind_socket(conn_id, &code, Role::Player, Some(player_id.clone()), now)?;
        let welcome = self.welcome(conn_id, &code, Role::Player, Some(&player_id), now);
        self.send_value(conn_id, &welcome);
        self.broadcast_state(&code);
        Ok(())
    }

    fn handle_resume(&mut self, conn_id: u64, message: &Map<String, Value>) -> Result<(), AppError> {
        if self
            .conns
            .get(&conn_id)
            .and_then(|c| c.meta.room_code.as_ref())
            .is_some()
        {
            return Err(AppError::fatal(
                "already-in-room",
                "This connection is already in a session.",
            ));
        }
        self.check_auth_rate(conn_id)?;
        let code = normalize_code(&js_string(message.get("code")));
        if !is_valid_code(&code) {
            return Err(AppError::fatal(
                "invalid-code",
                "Room codes must be exactly 6 digits.",
            ));
        }
        let exists = self.store.get(&code).map(|r| !r.ended).unwrap_or(false);
        if !exists {
            return Err(AppError::fatal("room-not-found", "This room is no longer available."));
        }
        let role = if message.get("role").and_then(|v| v.as_str()) == Some("host") {
            Role::Host
        } else {
            Role::Player
        };
        let client_id = self
            .conns
            .get(&conn_id)
            .map(|c| c.meta.client_id.clone())
            .unwrap_or_default();
        let now = now_ms();
        if role == Role::Host {
            let is_host = self.store.get(&code).map(|r| r.is_host(&client_id)).unwrap_or(false);
            if !is_host {
                return Err(AppError::fatal(
                    "not-host",
                    "This browser is not the host of that room.",
                ));
            }
            self.supersede(&code, Role::Host, None, conn_id);
            self.bind_socket(conn_id, &code, Role::Host, None, now)?;
            let welcome = self.welcome(conn_id, &code, Role::Host, None, now);
            self.send_value(conn_id, &welcome);
        } else {
            let player_id = self
                .store
                .get_mut(&code)
                .and_then(|room| room.resume_player(&client_id, now));
            let player_id = match player_id {
                Some(p) => p,
                None => {
                    return Err(AppError::fatal(
                        "player-not-found",
                        "No saved seat in that room. Join again.",
                    ))
                }
            };
            self.supersede(&code, Role::Player, Some(&player_id), conn_id);
            self.bind_socket(conn_id, &code, Role::Player, Some(player_id.clone()), now)?;
            let welcome = self.welcome(conn_id, &code, Role::Player, Some(&player_id), now);
            self.send_value(conn_id, &welcome);
        }
        self.broadcast_state(&code);
        Ok(())
    }

    fn handle_buzz(&mut self, conn_id: u64, message: &Map<String, Value>) -> Result<(), AppError> {
        let code = self.require_room(conn_id)?;
        let (role, player_id) = match self.conns.get(&conn_id) {
            Some(c) => (c.meta.role, c.meta.player_id.clone()),
            None => (None, None),
        };
        if role != Some(Role::Player) || player_id.is_none() {
            return Err(AppError::normal("not-player", "Only players can buzz."));
        }
        let player_id = player_id.unwrap_or_default();
        let now = now_ms();
        let (offset, clock_at) = match self.conns.get(&conn_id) {
            Some(c) => (c.meta.clock.map(|cl| cl.offset), c.meta.clock_at),
            None => (None, 0),
        };
        let clock_age = now - clock_at;
        let offset_ok = offset.map(|o| o.is_finite()).unwrap_or(false);
        if !offset_ok || clock_age > 90_000 {
            self.send_value(
                conn_id,
                &buzz_rejected(
                    "clock-syncing",
                    "Clock sync is still in progress. Try again in a moment.",
                ),
            );
            self.request_clock(conn_id);
            return Ok(());
        }
        let last_buzz = self
            .conns
            .get(&conn_id)
            .map(|c| c.meta.last_buzz_at)
            .unwrap_or(0);
        if now - last_buzz < 200 {
            self.send_value(conn_id, &buzz_rejected("rate-limited", "Slow down a little."));
            return Ok(());
        }
        if let Some(conn) = self.conns.get_mut(&conn_id) {
            conn.meta.last_buzz_at = now;
        }
        let player_exists = self
            .store
            .get(&code)
            .map(|room| room.player(&player_id).is_some())
            .unwrap_or(false);
        if !player_exists {
            self.send_value(
                conn_id,
                &buzz_rejected("not-in-room", "You are no longer in this session."),
            );
            return Ok(());
        }
        let tz = match message.get("tz").and_then(|v| v.as_str()) {
            Some(s) if s.len() <= 64 => std::borrow::Cow::Borrowed(s),
            Some(s) => std::borrow::Cow::Owned(s.chars().take(64).collect()),
            None => std::borrow::Cow::Borrowed("UTC"),
        };
        let click_at = js_number(message.get("clickAt"));
        let round_id = message.get("roundId").map(|v| js_number(Some(v)));
        let result = match self.store.get_mut(&code) {
            Some(room) => {
                room.add_buzz(&player_id, click_at, &tz, offset, round_id, now)
            }
            None => {
                self.send_value(
                    conn_id,
                    &buzz_rejected("not-in-room", "You are no longer in this session."),
                );
                return Ok(());
            }
        };
        match result {
            Err(err) => {
                let message_text = match err.reason() {
                    "locked" => "The buzzers are locked. Wait for the host.",
                    "already-buzzed" => "You already buzzed this round.",
                    "stale-round" => "A new round started. Try again.",
                    "clock-syncing" => "Clock sync is still in progress. Try again in a moment.",
                    _ => "Buzz rejected.",
                };
                self.send_value(conn_id, &buzz_rejected(err.reason(), message_text));
            }
            Ok(accepted) => {
                let mut obj = Map::new();
                obj.insert("type".into(), Value::String("buzzAccepted".into()));
                obj.insert("rank".into(), Value::from(accepted.rank));
                obj.insert("clickServer".into(), js_number_value(accepted.buzz.click_server));
                obj.insert("sinceFirstMs".into(), js_number_value(accepted.since_first_ms));
                obj.insert("serverTime".into(), Value::from(now));
                self.send_value(conn_id, &Value::Object(obj));
                self.broadcast_state(&code);
            }
        }
        Ok(())
    }

    fn handle_host_action(
        &mut self,
        conn_id: u64,
        message: &Map<String, Value>,
    ) -> Result<(), AppError> {
        let code = self.require_room(conn_id)?;
        self.require_host(conn_id)?;
        let now = now_ms();
        if let Some(room) = self.store.get_mut(&code) {
            room.host_last_seen = now;
        }
        let action = message.get("action").and_then(|v| v.as_str()).unwrap_or("");
        match action {
            "lock" => {
                if let Some(room) = self.store.get_mut(&code) {
                    room.lock(now);
                }
            }
            "unlock" => {
                if let Some(room) = self.store.get_mut(&code) {
                    room.unlock(now);
                }
            }
            "newRound" => {
                if let Some(room) = self.store.get_mut(&code) {
                    room.new_round(now);
                }
            }
            "kick" => {
                let player_id = match message.get("playerId").and_then(|v| v.as_str()) {
                    Some(s) => s.to_string(),
                    None => String::new(),
                };
                let exists = self
                    .store
                    .get(&code)
                    .map(|r| r.player(&player_id).is_some())
                    .unwrap_or(false);
                if !exists {
                    return Err(AppError::normal("not-found", "That player is no longer here."));
                }
                if let Some(room) = self.store.get_mut(&code) {
                    room.remove_player(&player_id);
                }
                let targets: Vec<u64> = self
                    .conns
                    .iter()
                    .filter(|(_, c)| {
                        c.meta.room_code.as_deref() == Some(code.as_str())
                            && c.meta.player_id.as_deref() == Some(player_id.as_str())
                    })
                    .map(|(id, _)| *id)
                    .collect();
                if !targets.is_empty() {
                    let payload: Utf8Bytes = {
                        let mut obj = Map::new();
                        obj.insert("type".into(), Value::String("kicked".into()));
                        obj.insert(
                            "message".into(),
                            Value::String("The host removed you from the session.".into()),
                        );
                        Value::Object(obj).to_string().into()
                    };
                    for id in targets {
                        if let Some(conn) = self.conns.get_mut(&id) {
                            conn.meta.kicked = true;
                            let _ = conn.tx.send(OutMsg::Text(payload.clone()));
                            let _ = conn.tx.send(OutMsg::Close(4002, "kicked".into()));
                        }
                    }
                }
            }
            "end" => {
                let raw = Utf8Bytes::from_static("{\"type\":\"ended\",\"reason\":\"host-ended\"}");
                let targets: Vec<u64> = self
                    .conns
                    .iter()
                    .filter(|(_, c)| c.meta.room_code.as_deref() == Some(code.as_str()))
                    .map(|(id, _)| *id)
                    .collect();
                for id in targets {
                    self.send_raw(id, &raw);
                    self.close_conn(id, 4003, "session ended");
                }
                self.store.delete(&code);
                return Ok(());
            }
            _ => return Err(AppError::normal("bad-action", "Unknown host action.")),
        }
        self.broadcast_state(&code);
        Ok(())
    }

    fn handle_clock(&mut self, conn_id: u64, message: &Map<String, Value>) {
        let id = match message.get("id").and_then(|v| v.as_str()) {
            Some(s) => s.to_string(),
            None => return,
        };
        let t1 = {
            let conn = match self.conns.get_mut(&conn_id) {
                Some(c) => c,
                None => return,
            };
            let pos = conn.meta.pending_sync.iter().position(|(k, _)| *k == id);
            match pos {
                Some(idx) => conn.meta.pending_sync.remove(idx).1,
                None => return,
            }
        };
        let t4 = now_ms();
        let t2 = js_number(message.get("t2"));
        let t3 = js_number(message.get("t3"));
        let sample = match clock_sample(t1 as f64, t2, t3, t4 as f64) {
            Some(s) => s,
            None => return,
        };
        let (samples_len, rtt_rounded) = {
            let conn = match self.conns.get_mut(&conn_id) {
                Some(c) => c,
                None => return,
            };
            add_clock_sample(&mut conn.meta.samples, sample);
            conn.meta.clock = best_clock(&conn.meta.samples);
            conn.meta.clock_at = t4;
            (conn.meta.samples.len(), (sample.rtt + 0.5).floor() as i64)
        };
        let mut obj = Map::new();
        obj.insert("type".into(), Value::String("clock".into()));
        obj.insert("rtt".into(), Value::from(rtt_rounded));
        obj.insert("samples".into(), Value::from(samples_len));
        self.send_value(conn_id, &Value::Object(obj));
    }

    fn handle_message(&mut self, conn_id: u64, message: &Map<String, Value>) -> Result<(), AppError> {
        let msg_type = message.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match msg_type {
            "ping" => {
                let mut obj = Map::new();
                obj.insert("type".into(), Value::String("pong".into()));
                obj.insert("serverTime".into(), Value::from(now_ms()));
                self.send_value(conn_id, &Value::Object(obj));
                Ok(())
            }
            "timesync" => {
                self.handle_clock(conn_id, message);
                Ok(())
            }
            "clock-sync" => {
                self.request_clock(conn_id);
                Ok(())
            }
            "host" => self.handle_host(conn_id, message),
            "join" => self.handle_join(conn_id, message),
            "resume" => self.handle_resume(conn_id, message),
            "buzz" => self.handle_buzz(conn_id, message),
            "hostAction" => self.handle_host_action(conn_id, message),
            _ => Err(AppError::normal("bad-type", "Unknown message type.")),
        }
    }

    fn handle_text(&mut self, conn_id: u64, text: &str) {
        let parsed: Result<Value, _> = serde_json::from_str(text);
        let value = match parsed {
            Ok(v) => v,
            Err(_) => {
                self.send_value(conn_id, &error_message("bad-json", "Invalid message.", None));
                return;
            }
        };
        let is_valid_object = value.is_object()
            && value
                .get("type")
                .map(|t| t.is_string())
                .unwrap_or(false);
        if !is_valid_object {
            self.send_value(conn_id, &error_message("bad-message", "Invalid message.", None));
            return;
        }
        let map = value.as_object().unwrap();
        match self.handle_message(conn_id, map) {
            Ok(()) => {}
            Err(err) => {
                self.send_value(
                    conn_id,
                    &error_message(err.code, err.message, Some(err.fatal)),
                );
            }
        }
    }

    fn on_close(&mut self, conn_id: u64) {
        let meta = match self.conns.remove(&conn_id) {
            Some(c) => c.meta,
            None => return,
        };
        let code = match meta.room_code.clone() {
            Some(c) if !c.is_empty() => c,
            _ => return,
        };
        let now = now_ms();
        let mut broadcast = false;
        if let Some(room) = self.store.get_mut(&code) {
            room.detach(now);
            if !meta.superseded && !meta.kicked {
                if meta.role == Some(Role::Host) {
                    room.host_connected = false;
                    room.host_last_seen = now;
                } else if let Some(pid) = meta.player_id.as_deref() {
                    room.mark_player_disconnected(pid, now);
                }
            }
            broadcast = true;
        }
        if broadcast {
            self.broadcast_state(&code);
        }
    }
}

fn buzz_rejected(reason: &str, message: &str) -> Value {
    let mut obj = Map::new();
    obj.insert("type".into(), Value::String("buzzRejected".into()));
    obj.insert("reason".into(), Value::String(reason.into()));
    obj.insert("message".into(), Value::String(message.into()));
    Value::Object(obj)
}

fn error_message(code: &str, message: &str, fatal: Option<bool>) -> Value {
    let mut obj = Map::new();
    obj.insert("type".into(), Value::String("error".into()));
    obj.insert("code".into(), Value::String(code.into()));
    obj.insert("message".into(), Value::String(message.into()));
    if let Some(fatal) = fatal {
        obj.insert("fatal".into(), Value::Bool(fatal));
    }
    Value::Object(obj)
}

// ---- HTTP handler ---------------------------------------------------------

fn base_name(pathname: &str) -> &str {
    pathname.rsplit('/').next().unwrap_or("")
}

fn query_param_present(raw_url: &str, name: &str) -> bool {
    let q = match raw_url.find('?') {
        Some(i) => &raw_url[i + 1..],
        None => return false,
    };
    let q = q.split('#').next().unwrap_or(q);
    for part in q.split('&') {
        let raw_key = part.split('=').next().unwrap_or(part);
        if raw_key == name {
            return true;
        }
        if raw_key.contains('+') || raw_key.contains('%') {
            let replaced = raw_key.replace('+', " ");
            if percent_decode_lossy(&replaced) == name {
                return true;
            }
        }
    }
    false
}

fn origin_allowed(allowed_origins: &[String], headers: &HeaderMap, origin: Option<&str>) -> bool {
    let origin = match origin {
        Some(o) if !o.is_empty() => o,
        _ => return true,
    };
    if !allowed_origins.is_empty() {
        return allowed_origins.iter().any(|o| o == origin);
    }
    let origin_host = match parse_origin_host(origin) {
        Some(h) => h,
        None => return false,
    };
    let forwarded = first_comma_trimmed(header_str(headers, "x-forwarded-host"));
    let request_host = if !forwarded.is_empty() {
        forwarded
    } else {
        header_str(headers, "host")
    };
    if request_host.is_empty() {
        return false;
    }
    fn strip_default_port(h: &str) -> &str {
        if let Some(p) = h.strip_suffix(":80") {
            p
        } else if let Some(p) = h.strip_suffix(":443") {
            p
        } else {
            h
        }
    }
    strip_default_port(origin_host) == strip_default_port(request_host)
}

fn parse_origin_host(origin: &str) -> Option<&str> {
    let rest = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
        .or_else(|| origin.strip_prefix("ws://"))
        .or_else(|| origin.strip_prefix("wss://"))?;
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return None;
    }
    Some(authority)
}

fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    let upgrade = headers
        .get("upgrade")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    upgrade
        && header_str(headers, "connection")
            .split(',')
            .any(|p| p.trim().eq_ignore_ascii_case("upgrade"))
}

async fn handle(
    AxumState(ctx): AxumState<AppCtx>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    let raw_url = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| req.uri().path().to_string());
    let is_head = req.method() == Method::HEAD;
    let method_allowed = req.method() == Method::GET || is_head;

    // ---- WebSocket upgrade ------------------------------------------------
    if is_websocket_upgrade(req.headers()) {
        let pathname = match pathname_of(&raw_url) {
            Some(p) => p,
            None => {
                return resp(
                    StatusCode::BAD_REQUEST,
                    vec![("Connection", "close".into())],
                    Bytes::new(),
                    false,
                    false,
                )
            }
        };
        if !ctx.ws_path.is_empty() && pathname != &*ctx.ws_path && !pathname.ends_with(&*ctx.ws_path)
        {
            return resp(
                StatusCode::NOT_FOUND,
                vec![("Connection", "close".into())],
                Bytes::new(),
                false,
                false,
            );
        }
        if !ctx.allow_any_origin {
            let origin = req.headers().get("origin").and_then(|v| v.to_str().ok());
            if !origin_allowed(&ctx.allowed_origins, req.headers(), origin) {
                return resp(
                    StatusCode::FORBIDDEN,
                    vec![("Connection", "close".into())],
                    Bytes::new(),
                    false,
                    false,
                );
            }
        }
        let client_id = client_id_from_headers(req.headers())
            .unwrap_or_else(|| format!("guest_{}", random_id()));
        let key = header_str(req.headers(), "sec-websocket-key").to_string();
        if key.is_empty() {
            return resp(
                StatusCode::BAD_REQUEST,
                vec![("Connection", "close".into())],
                Bytes::new(),
                false,
                false,
            );
        }
        let mut hasher = Sha1::new();
        hasher.update(key.as_bytes());
        hasher.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
        let accept = STANDARD.encode(hasher.finalize());

        let ip = addr.ip().to_string();
        let mut req = req;
        let on_upgrade = hyper::upgrade::on(&mut req);
        let shared = ctx.shared.clone();
        tokio::spawn(async move {
            if let Ok(upgraded) = on_upgrade.await {
                let config = WebSocketConfig::default()
                    .max_message_size(Some(MAX_MESSAGE_BYTES))
                    .max_frame_size(Some(MAX_MESSAGE_BYTES));
                let ws = WebSocketStream::from_raw_socket(
                    hyper_util::rt::TokioIo::new(upgraded),
                    tokio_tungstenite::tungstenite::protocol::Role::Server,
                    Some(config),
                )
                .await;
                run_connection(shared, ws, ip, client_id).await;
            }
        });

        return Response::builder()
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header("Sec-WebSocket-Accept", accept)
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }

    // ---- Plain HTTP -------------------------------------------------------
    let headers = req.headers();
    if !method_allowed {
        return resp(
            StatusCode::METHOD_NOT_ALLOWED,
            with_security(None, vec![("Allow", "GET, HEAD".into())]),
            Bytes::new(),
            false,
            false,
        );
    }
    let head_only = is_head;
    let pathname = match pathname_of(&raw_url) {
        Some(p) => p,
        None => {
            return resp(
                StatusCode::BAD_REQUEST,
                with_security(
                    None,
                    vec![("Content-Type", "text/plain; charset=utf-8".into())],
                ),
                Bytes::from_static(b"Bad request"),
                head_only,
                false,
            )
        }
    };

    if pathname == "/healthz" {
        let store_size = ctx.shared.lock().unwrap().store.size();
        let uptime = START
            .get()
            .map(|s| s.elapsed().as_secs_f64())
            .unwrap_or(0.0);
        let mut obj = Map::new();
        obj.insert("ok".into(), Value::Bool(true));
        obj.insert("rooms".into(), Value::from(store_size));
        obj.insert("uptimeSeconds".into(), Value::from((uptime + 0.5).floor() as i64));
        let body = Value::Object(obj).to_string();
        return resp(
            StatusCode::OK,
            with_security(
                None,
                vec![
                    ("Content-Type", "application/json; charset=utf-8".into()),
                    ("Cache-Control", "no-store".into()),
                ],
            ),
            Bytes::from(body),
            head_only,
            true,
        );
    }

    // ensureClientCookie
    let mut extra_headers: Vec<(&'static str, String)> = Vec::new();
    if client_id_from_headers(headers).is_none() {
        let client_id = random_id();
        extra_headers.push(("Set-Cookie", cookie_for(headers, &client_id)));
    }

    let base_name = base_name(&pathname);
    if base_name == "robots.txt" {
        let (site_url, _) = base_url_for_request(headers, &pathname);
        let body = format!(
            "User-agent: *\nAllow: /\nDisallow: /*?code=\n\nSitemap: {site_url}sitemap.xml\n"
        );
        let mut extra = extra_headers;
        extra.push(("Content-Type", "text/plain; charset=utf-8".into()));
        extra.push(("Cache-Control", "no-store".into()));
        return resp(
            StatusCode::OK,
            with_security(None, extra),
            Bytes::from(body),
            head_only,
            true,
        );
    }
    if base_name == "sitemap.xml" {
        let (site_url, _) = base_url_for_request(headers, &pathname);
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n  <url>\n    <loc>{}</loc>\n    <changefreq>monthly</changefreq>\n    <priority>1.0</priority>\n  </url>\n</urlset>\n",
            escape_html(&site_url)
        );
        let mut extra = extra_headers;
        extra.push(("Content-Type", "application/xml; charset=utf-8".into()));
        extra.push(("Cache-Control", "no-store".into()));
        return resp(
            StatusCode::OK,
            with_security(None, extra),
            Bytes::from(body),
            head_only,
            true,
        );
    }

    // Redirect extension-less paths to a trailing slash.
    if pathname != "/" && !pathname.ends_with('/') && extname(&pathname).is_empty() {
        let suffix = match raw_url.find('?') {
            Some(i) => &raw_url[i..],
            None => "",
        };
        let mut extra = extra_headers;
        extra.push(("Location", format!("{pathname}/{suffix}")));
        return resp(
            StatusCode::PERMANENT_REDIRECT,
            with_security(None, extra),
            Bytes::new(),
            false,
            false,
        );
    }

    let (file, meta) = match resolve_static_file(ctx.public_dir.as_path(), &pathname).await {
        Some(f) => f,
        None => {
            let mut extra = extra_headers;
            extra.push(("Content-Type", "text/plain; charset=utf-8".into()));
            return resp(
                StatusCode::NOT_FOUND,
                with_security(None, extra),
                Bytes::from_static(b"Not found"),
                head_only,
                false,
            );
        }
    };

    if extname(&file.to_string_lossy()).eq_ignore_ascii_case(".html") {
        let index_template: &str = &ctx.index_template;
        if index_template.is_empty() {
            let mut extra = extra_headers;
            extra.push(("Content-Type", "text/plain; charset=utf-8".into()));
            return resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                with_security(None, extra),
                Bytes::from_static(b"index.html unavailable"),
                head_only,
                false,
            );
        }
        let (site_url, base) = base_url_for_request(headers, &pathname);
        let nonce = random_id_bytes(16);
        let has_code = query_param_present(&raw_url, "code");
        let robots_content = if has_code {
            "noindex, nofollow"
        } else {
            "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1"
        };
        let site_url_json = serde_json::to_string(&site_url)
            .unwrap_or_else(|_| "\"\"".to_string());
        let site_url_json = &site_url_json[1..site_url_json.len().saturating_sub(1)];
        let html = index_template
            .replace("__BASE_HREF__", &escape_html(&site_url))
            .replace("__BASE_LOCKED__", if base.locked { "1" } else { "0" })
            .replace("__SITE_URL_JSON__", site_url_json)
            .replace("__SITE_URL__", &escape_html(&site_url))
            .replace("__CSP_NONCE__", &nonce)
            .replace("__ROBOTS_CONTENT__", robots_content);
        let mut extra = extra_headers;
        extra.push(("Content-Type", "text/html; charset=utf-8".into()));
        extra.push(("Cache-Control", "no-store".into()));
        if has_code {
            extra.push(("X-Robots-Tag", "noindex, nofollow".into()));
        }
        return resp(
            StatusCode::OK,
            with_security(Some(&nonce), extra),
            Bytes::from(html),
            head_only,
            true,
        );
    }

    let modified = meta.modified().ok();
    let len = meta.len();
    let cached = {
        let cache = ctx.static_cache.lock().unwrap();
        cache.get(&file).and_then(|entry| {
            if entry.len == len && entry.modified == modified {
                Some(entry.data.clone())
            } else {
                None
            }
        })
    };
    let data = match cached {
        Some(d) => d,
        None => match tokio::fs::read(&file).await {
            Ok(d) => {
                let data = Bytes::from(d);
                let mut cache = ctx.static_cache.lock().unwrap();
                if cache.len() >= STATIC_CACHE_MAX_ENTRIES {
                    cache.clear();
                }
                cache.insert(
                    file.clone(),
                    CachedStatic {
                        modified,
                        len,
                        data: data.clone(),
                    },
                );
                data
            }
            Err(_) => {
                let mut extra = extra_headers;
                extra.push(("Content-Type", "text/plain; charset=utf-8".into()));
                return resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    extra,
                    Bytes::from_static(b"Read error"),
                    head_only,
                    false,
                );
            }
        },
    };
    let mut extra = extra_headers;
    extra.push(("Content-Type", mime_for(&file).to_string()));
    extra.push(("Cache-Control", "no-store".into()));
    resp(
        StatusCode::OK,
        with_security(None, extra),
        data,
        head_only,
        true,
    )
}

// ---- WebSocket connection -------------------------------------------------

async fn run_connection(
    shared: Shared,
    ws: WebSocketStream<hyper_util::rt::TokioIo<hyper::upgrade::Upgraded>>,
    ip: String,
    client_id: String,
) {
    let (mut sink, mut stream) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<OutMsg>();
    let conn_id = {
        let mut st = shared.lock().unwrap();
        st.next_conn_id += 1;
        let id = st.next_conn_id;
        st.conns.insert(
            id,
            Conn {
                tx,
                meta: Meta::new(ip, client_id),
            },
        );
        // hello
        let mut obj = Map::new();
        obj.insert("type".into(), Value::String("hello".into()));
        obj.insert("protocol".into(), Value::from(1));
        obj.insert("serverTime".into(), Value::from(now_ms()));
        st.send_value(id, &Value::Object(obj));
        st.request_clock(id);
        id
    };

    // Follow-up clock sync requests at +250ms and +800ms.
    for delay_ms in [250u64, 800u64] {
        let shared_clone = shared.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let mut st = shared_clone.lock().unwrap();
            st.request_clock(conn_id);
        });
    }

    loop {
        tokio::select! {
            out = rx.recv() => {
                match out {
                    Some(OutMsg::Text(text)) => {
                        if sink.send(Message::text(text)).await.is_err() {
                            break;
                        }
                    }
                    Some(OutMsg::Ping) => {
                        if sink.send(Message::Ping(Bytes::new())).await.is_err() {
                            break;
                        }
                    }
                    Some(OutMsg::Close(code, reason)) => {
                        let frame = CloseFrame {
                            code: CloseCode::from(code),
                            reason: reason.into(),
                        };
                        let _ = sink.send(Message::Close(Some(frame))).await;
                        let _ = sink.flush().await;
                        break;
                    }
                    Some(OutMsg::Terminate) => {
                        break;
                    }
                    None => break,
                }
            }
            frame = stream.next() => {
                match frame {
                    Some(Ok(Message::Text(text))) => {
                        let mut st = shared.lock().unwrap();
                        st.handle_text(conn_id, &text);
                    }
                    Some(Ok(Message::Binary(data))) => {
                        let text = String::from_utf8_lossy(&data).into_owned();
                        let mut st = shared.lock().unwrap();
                        st.handle_text(conn_id, &text);
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = sink.send(Message::Pong(payload)).await;
                    }
                    Some(Ok(Message::Pong(_))) => {
                        let mut st = shared.lock().unwrap();
                        if let Some(conn) = st.conns.get_mut(&conn_id) {
                            conn.meta.is_alive = true;
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        let _ = sink.send(Message::Close(frame)).await;
                        let _ = sink.flush().await;
                        break;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                    None => break,
                }
            }
        }
    }

    {
        let mut st = shared.lock().unwrap();
        st.on_close(conn_id);
    }
}

fn spawn_timers(shared: Shared) {
    // Heartbeat: ping every 30s, terminate unresponsive clients.
    let heartbeat_shared = shared.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        interval.tick().await; // first tick is immediate; skip it
        loop {
            interval.tick().await;
            let mut st = heartbeat_shared.lock().unwrap();
            let ids: Vec<u64> = st.conns.keys().copied().collect();
            for id in ids {
                let alive = match st.conns.get(&id) {
                    Some(c) => c.meta.is_alive,
                    None => continue,
                };
                if !alive {
                    if let Some(c) = st.conns.get(&id) {
                        let _ = c.tx.send(OutMsg::Terminate);
                    }
                    continue;
                }
                if let Some(c) = st.conns.get_mut(&id) {
                    c.meta.is_alive = false;
                }
                if let Some(c) = st.conns.get(&id) {
                    let _ = c.tx.send(OutMsg::Ping);
                }
                st.request_clock(id);
            }
        }
    });

    // Sweeper: expire absent hosts/players every 30s.
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            let mut st = shared.lock().unwrap();
            let now = now_ms();
            let result = st.store.sweep(now, PLAYER_GRACE_MS, HOST_GRACE_MS);
            let raw = Utf8Bytes::from_static("{\"type\":\"ended\",\"reason\":\"expired\"}");
            for code in &result.removed {
                let targets: Vec<u64> = st
                    .conns
                    .iter()
                    .filter(|(_, c)| c.meta.room_code.as_deref() == Some(code.as_str()))
                    .map(|(id, _)| *id)
                    .collect();
                for id in targets {
                    st.send_raw(id, &raw);
                    st.close_conn(id, 4003, "session expired");
                }
            }
            for code in &result.changed {
                if st.store.rooms.contains_key(code) {
                    st.broadcast_state(code);
                }
            }
            st.join_attempts.retain(|_, entry| now <= entry.reset);
        }
    });
}

#[tokio::main]
async fn main() {
    let _ = START.set(Instant::now());
    let host = std::env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(6101);
    let public_dir = std::env::var("PUBLIC_DIR").unwrap_or_else(|_| "public".to_string());
    let public_dir = Arc::new(PathBuf::from(public_dir));
    let index_template: Arc<str> =
        std::fs::read_to_string(public_dir.join("index.html")).unwrap_or_default().into();
    let allowed_origins: Arc<[String]> = std::env::var("ALLOWED_ORIGINS")
        .unwrap_or_default()
        .split(',')
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .into();
    let allow_any_origin = matches!(
        std::env::var("ALLOW_ANY_ORIGIN")
            .unwrap_or_default()
            .to_lowercase()
            .as_str(),
        "1" | "true" | "yes"
    );
    let configured_ws_path = std::env::var("WS_PATH").unwrap_or_default().trim().to_string();
    let ws_path: Arc<str> = if configured_ws_path.is_empty() {
        String::new()
    } else if configured_ws_path.starts_with('/') {
        configured_ws_path
    } else {
        format!("/{configured_ws_path}")
    }
    .into();

    let state: Shared = Arc::new(Mutex::new(State {
        store: RoomStore::default(),
        conns: HashMap::new(),
        join_attempts: HashMap::new(),
        next_conn_id: 0,
    }));

    spawn_timers(state.clone());

    let ctx = AppCtx {
        shared: state,
        public_dir,
        index_template,
        allowed_origins,
        allow_any_origin,
        ws_path,
        static_cache: Arc::new(Mutex::new(HashMap::new())),
    };

    let app = Router::new().fallback(handle).with_state(ctx);

    let addr_str = format!("{host}:{port}");
    let addr: SocketAddr = match tokio::net::lookup_host(&addr_str)
        .await
        .ok()
        .and_then(|mut it| it.next())
    {
        Some(a) => a,
        None => {
            eprintln!("Failed to start Buzzer: invalid address {addr_str}");
            std::process::exit(1);
        }
    };
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(error) => {
            eprintln!("Failed to start Buzzer: {error}");
            std::process::exit(1);
        }
    };
    let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    println!("Buzzer listening on http://{host}:{actual_port}");
    let listener = listener.tap_io(|stream| {
        let _ = stream.set_nodelay(true);
    });

    let shutdown = async {
        let ctrl_c = async {
            let _ = tokio::signal::ctrl_c().await;
        };
        #[cfg(unix)]
        let terminate = async {
            if let Ok(mut sig) =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            {
                sig.recv().await;
            }
        };
        #[cfg(not(unix))]
        let terminate = std::future::pending::<()>();
        tokio::select! {
            _ = ctrl_c => { println!("Received SIGINT, shutting down..."); }
            _ = terminate => { println!("Received SIGTERM, shutting down..."); }
        }
    };

    if let Err(error) = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
    {
        eprintln!("Failed to start Buzzer: {error}");
        std::process::exit(1);
    }
}
