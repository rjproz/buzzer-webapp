//! Room store, presence, rounds and ranking — Rust port of app/src/rooms.js
//! and app/src/time.js.

use std::collections::HashMap;

pub const CODE_LENGTH: usize = 6;
pub const MAX_PLAYERS: usize = 100;
pub const MAX_ROOMS: usize = 500;
pub const PLAYER_GRACE_MS: i64 = 5 * 60 * 1000;
pub const HOST_GRACE_MS: i64 = 30 * 60 * 1000;
pub const MAX_NAME_LENGTH: usize = 24;
pub const MAX_CLOCK_SAMPLES: usize = 9;

#[derive(Debug, Clone)]
pub struct AppError {
    pub code: &'static str,
    pub message: &'static str,
    pub fatal: bool,
}

impl AppError {
    pub fn new(code: &'static str, message: &'static str, fatal: bool) -> Self {
        AppError { code, message, fatal }
    }
    pub fn fatal(code: &'static str, message: &'static str) -> Self {
        AppError { code, message, fatal: true }
    }
    pub fn normal(code: &'static str, message: &'static str) -> Self {
        AppError { code, message, fatal: false }
    }
}

// ---- JS value helpers -----------------------------------------------------

/// `String(value ?? '')` for a JSON value.
pub fn js_string(value: Option<&serde_json::Value>) -> String {
    match value {
        None | Some(serde_json::Value::Null) => String::new(),
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => js_number_to_string(n.as_f64().unwrap_or(f64::NAN)),
        Some(serde_json::Value::Bool(b)) => b.to_string(),
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .map(|v| match v {
                serde_json::Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(serde_json::Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn js_number_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n == f64::INFINITY {
        return "Infinity".to_string();
    }
    if n == f64::NEG_INFINITY {
        return "-Infinity".to_string();
    }
    if n == 0.0 {
        return "0".to_string();
    }
    if n.fract() == 0.0 && n.abs() < 1e21 {
        if n.abs() < 9.0e15 {
            return format!("{}", n as i64);
        }
    }
    format!("{n}")
}

/// JS `Number(value)` for a JSON value.
pub fn js_number(value: Option<&serde_json::Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(serde_json::Value::Null) => 0.0,
        Some(serde_json::Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(serde_json::Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(serde_json::Value::String(s)) => js_parse_number(s),
        Some(serde_json::Value::Array(_)) => {
            let s = js_string(value);
            if s.is_empty() {
                0.0
            } else {
                js_parse_number(&s)
            }
        }
        Some(serde_json::Value::Object(_)) => f64::NAN,
    }
}

fn js_parse_number(raw: &str) -> f64 {
    let s = raw.trim();
    if s.is_empty() {
        return 0.0;
    }
    if s == "Infinity" || s == "+Infinity" {
        return f64::INFINITY;
    }
    if s == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        return u128::from_str_radix(hex, 16).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if let Some(bin) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
        return u128::from_str_radix(bin, 2).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if let Some(oct) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
        return u128::from_str_radix(oct, 8).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    s.parse::<f64>().unwrap_or(f64::NAN)
}

/// Serialize a number the way `JSON.stringify` does (no trailing `.0` on
/// whole numbers, very large/small values in JS notation).
pub fn js_number_value(n: f64) -> serde_json::Value {
    if !n.is_finite() {
        return serde_json::Value::Null;
    }
    if n == 0.0 {
        return serde_json::Value::from(0);
    }
    if n.fract() == 0.0 && n.abs() < 9.007199254740992e15 {
        return serde_json::Value::from(n as i64);
    }
    if n.fract() == 0.0 && n.abs() < 1e21 {
        // Integral but beyond i64: print via u64/f64.
        if n > 0.0 && n < u64::MAX as f64 {
            return serde_json::Value::from(n as u64);
        }
    }
    serde_json::Number::from_f64(n)
        .map(serde_json::Value::Number)
        .unwrap_or(serde_json::Value::Null)
}

// ---- Clock sync (time.js) -------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub struct ClockSample {
    pub rtt: f64,
    pub offset: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct BestClock {
    pub offset: f64,
    pub rtt: f64,
}

pub fn clock_sample(t1: f64, t2: f64, t3: f64, t4: f64) -> Option<ClockSample> {
    if !(t1.is_finite() && t2.is_finite() && t3.is_finite() && t4.is_finite()) {
        return None;
    }
    let rtt = (t4 - t1) - (t3 - t2);
    if rtt < 0.0 || rtt > 10_000.0 {
        return None;
    }
    let offset = ((t1 - t2) + (t4 - t3)) / 2.0;
    if !offset.is_finite() {
        return None;
    }
    Some(ClockSample { rtt, offset })
}

pub fn add_clock_sample(samples: &[ClockSample], sample: ClockSample) -> Vec<ClockSample> {
    let mut next = samples.to_vec();
    next.push(sample);
    if next.len() > MAX_CLOCK_SAMPLES {
        let keep = next.len() - MAX_CLOCK_SAMPLES;
        next.drain(0..keep);
    }
    next
}

pub fn best_clock(samples: &[ClockSample]) -> Option<BestClock> {
    if samples.is_empty() {
        return None;
    }
    let mut lowest = samples.to_vec();
    // Stable sort by rtt (JS Array.prototype.sort is stable).
    lowest.sort_by(|a, b| a.rtt.partial_cmp(&b.rtt).unwrap_or(std::cmp::Ordering::Equal));
    let take = lowest.len().min(3);
    let mut offsets: Vec<f64> = lowest[0..take].iter().map(|s| s.offset).collect();
    offsets.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let offset = offsets[offsets.len() / 2];
    Some(BestClock {
        offset,
        rtt: lowest[0].rtt,
    })
}

pub fn corrected_click(click_at: f64, offset: Option<f64>) -> Option<f64> {
    let offset = offset?;
    if !click_at.is_finite() || !offset.is_finite() {
        return None;
    }
    let click_server = click_at + offset;
    if !click_server.is_finite() {
        return None;
    }
    Some(click_server)
}

// ---- Codes / names --------------------------------------------------------

pub fn normalize_code(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_digit()).take(CODE_LENGTH).collect()
}

pub fn is_valid_code(code: &str) -> bool {
    code.len() == CODE_LENGTH && code.chars().all(|c| c.is_ascii_digit())
}

pub fn sanitize_name(name: &str) -> String {
    // Strip C0 controls and DEL, collapse JS whitespace runs to a single space,
    // trim and take the first MAX_NAME_LENGTH UTF-16-ish units.
    let mut collapsed = String::with_capacity(name.len());
    let mut in_space = false;
    for ch in name.chars() {
        let code = ch as u32;
        if code <= 0x1f || code == 0x7f {
            continue;
        }
        if ch.is_whitespace() || code == 0xfeff || code == 0x00a0 || code == 0x2028 || code == 0x2029 {
            if !in_space {
                collapsed.push(' ');
                in_space = true;
            }
            continue;
        }
        in_space = false;
        collapsed.push(ch);
    }
    let trimmed = collapsed.trim();
    trimmed.chars().take(MAX_NAME_LENGTH).collect()
}

/// Approximate `String.prototype.localeCompare` for the generated ids
/// (base64url alphabet): case-insensitive primary order with lowercase first
/// on ties, then code-point order.
pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    let la: String = a.chars().flat_map(|c| c.to_lowercase()).collect();
    let lb: String = b.chars().flat_map(|c| c.to_lowercase()).collect();
    match la.cmp(&lb) {
        std::cmp::Ordering::Equal => {
            // lowercase letters sort before uppercase in en-US collation
            let rank = |c: char| -> i32 {
                if c.is_ascii_lowercase() {
                    0
                } else if c.is_ascii_uppercase() {
                    1
                } else {
                    2
                }
            };
            let ca: Vec<char> = a.chars().collect();
            let cb: Vec<char> = b.chars().collect();
            for (x, y) in ca.iter().zip(cb.iter()) {
                let (rx, ry) = (rank(*x), rank(*y));
                if rx != ry {
                    return rx.cmp(&ry);
                }
            }
            a.cmp(b)
        }
        other => other,
    }
}

// ---- Room -----------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct Player {
    pub id: String,
    pub client_id: String,
    pub name: String,
    pub connected: bool,
    pub joined_at: i64,
    pub last_seen: i64,
}

#[derive(Debug, Clone)]
pub struct Buzz {
    pub player_id: String,
    pub name: String,
    pub click_server: f64,
    pub received_at: i64,
    pub tz: String,
}

pub struct JoinResult {
    pub player_id: String,
    pub resumed: bool,
}

pub enum BuzzError {
    Locked,
    StaleRound,
    AlreadyBuzzed,
    ClockSyncing,
}

impl BuzzError {
    pub fn reason(&self) -> &'static str {
        match self {
            BuzzError::Locked => "locked",
            BuzzError::StaleRound => "stale-round",
            BuzzError::AlreadyBuzzed => "already-buzzed",
            BuzzError::ClockSyncing => "clock-syncing",
        }
    }
}

pub struct BuzzAccepted {
    pub buzz: Buzz,
    pub rank: usize,
    pub since_first_ms: f64,
}

pub struct Room {
    pub code: String,
    pub host_client_id: String,
    pub host_connected: bool,
    pub host_last_seen: i64,
    pub created_at: i64,
    pub last_activity: i64,
    pub ended: bool,
    pub round_id: i64,
    pub locked: bool,
    pub players: Vec<Player>,
    pub players_by_client: HashMap<String, String>,
    pub buzzes: Vec<Buzz>,
    pub connections: i64,
}

impl Room {
    pub fn new(code: String, host_client_id: String, now: i64) -> Self {
        Room {
            code,
            host_client_id,
            host_connected: true,
            host_last_seen: now,
            created_at: now,
            last_activity: now,
            ended: false,
            round_id: 0,
            locked: true,
            players: Vec::new(),
            players_by_client: HashMap::new(),
            buzzes: Vec::new(),
            connections: 0,
        }
    }

    pub fn touch(&mut self, now: i64) {
        self.last_activity = now;
    }

    pub fn attach(&mut self, now: i64) {
        self.connections += 1;
        self.touch(now);
    }

    pub fn detach(&mut self, now: i64) {
        self.connections = (self.connections - 1).max(0);
        self.touch(now);
    }

    pub fn is_host(&self, client_id: &str) -> bool {
        !client_id.is_empty() && self.host_client_id == client_id
    }

    pub fn player(&self, id: &str) -> Option<&Player> {
        self.players.iter().find(|p| p.id == id)
    }

    pub fn player_mut(&mut self, id: &str) -> Option<&mut Player> {
        self.players.iter_mut().find(|p| p.id == id)
    }

    fn unique_name(&self, name: &str, exclude_player_id: Option<&str>) -> String {
        let base = if name.is_empty() { "Player" } else { name };
        let taken: Vec<String> = self
            .players
            .iter()
            .filter(|p| Some(p.id.as_str()) != exclude_player_id)
            .map(|p| p.name.to_lowercase())
            .collect();
        if !taken.iter().any(|n| *n == base.to_lowercase()) {
            return base.to_string();
        }
        for n in 2..1000 {
            let candidate = format!("{base} ({n})");
            if !taken.iter().any(|t| *t == candidate.to_lowercase()) {
                return candidate;
            }
        }
        format!("{base} ({})", crate::random_int(1000, 9999))
    }

    pub fn join(&mut self, name: &str, client_id: &str, now: i64) -> Result<JoinResult, AppError> {
        if self.ended {
            return Err(AppError::fatal("session-ended", "This session has ended."));
        }
        if client_id.is_empty() {
            return Err(AppError::fatal("no-cookie", "Cookies are required to join."));
        }
        let clean_name = sanitize_name(name);
        if clean_name.is_empty() {
            return Err(AppError::fatal(
                "invalid-name",
                "Enter a name with at least one character.",
            ));
        }

        if let Some(existing_id) = self.players_by_client.get(client_id).cloned() {
            if self.player(&existing_id).is_some() {
                let new_name = self.unique_name(&clean_name, Some(&existing_id));
                if let Some(player) = self.player_mut(&existing_id) {
                    player.connected = true;
                    player.last_seen = now;
                    player.name = new_name.clone();
                }
                for buzz in self.buzzes.iter_mut() {
                    if buzz.player_id == existing_id {
                        buzz.name = new_name.clone();
                    }
                }
                self.touch(now);
                return Ok(JoinResult {
                    player_id: existing_id,
                    resumed: true,
                });
            }
            self.players_by_client.remove(client_id);
        }

        if self.players.len() >= MAX_PLAYERS {
            return Err(AppError::fatal("session-full", "This session is full."));
        }

        let id = crate::random_id_bytes(8);
        let name = self.unique_name(&clean_name, None);
        self.players.push(Player {
            id: id.clone(),
            client_id: client_id.to_string(),
            name,
            connected: true,
            joined_at: now,
            last_seen: now,
        });
        self.players_by_client.insert(client_id.to_string(), id.clone());
        self.touch(now);
        Ok(JoinResult {
            player_id: id,
            resumed: false,
        })
    }

    pub fn resume_player(&mut self, client_id: &str, now: i64) -> Option<String> {
        if client_id.is_empty() {
            return None;
        }
        let player_id = self.players_by_client.get(client_id).cloned()?;
        if self.player(&player_id).is_none() {
            self.players_by_client.remove(client_id);
            return None;
        }
        if let Some(player) = self.player_mut(&player_id) {
            player.connected = true;
            player.last_seen = now;
        }
        self.touch(now);
        Some(player_id)
    }

    pub fn remove_player(&mut self, player_id: &str) -> Option<Player> {
        let index = self.players.iter().position(|p| p.id == player_id)?;
        let player = self.players.remove(index);
        if self.players_by_client.get(&player.client_id) == Some(&player_id.to_string()) {
            self.players_by_client.remove(&player.client_id);
        }
        self.buzzes.retain(|b| b.player_id != player_id);
        self.touch(crate::now_ms());
        Some(player)
    }

    pub fn mark_player_disconnected(&mut self, player_id: &str, now: i64) {
        if let Some(player) = self.player_mut(player_id) {
            player.connected = false;
            player.last_seen = now;
        }
        self.touch(now);
    }

    pub fn new_round(&mut self, now: i64) -> i64 {
        self.round_id += 1;
        self.buzzes.clear();
        self.locked = true;
        self.touch(now);
        self.round_id
    }

    pub fn unlock(&mut self, now: i64) {
        self.locked = false;
        self.touch(now);
    }

    pub fn lock(&mut self, now: i64) {
        self.locked = true;
        self.touch(now);
    }

    fn has_buzzed(&self, player_id: &str) -> bool {
        self.buzzes.iter().any(|b| b.player_id == player_id)
    }

    pub fn add_buzz(
        &mut self,
        player_id: &str,
        click_at: f64,
        tz: &str,
        offset: Option<f64>,
        round_id: Option<f64>,
        now: i64,
    ) -> Result<BuzzAccepted, BuzzError> {
        if self.locked {
            return Err(BuzzError::Locked);
        }
        if let Some(round_id) = round_id {
            if round_id != self.round_id as f64 {
                return Err(BuzzError::StaleRound);
            }
        }
        if self.has_buzzed(player_id) {
            return Err(BuzzError::AlreadyBuzzed);
        }
        let click_server = match corrected_click(click_at, offset) {
            Some(v) => v,
            None => return Err(BuzzError::ClockSyncing),
        };
        let name = self
            .player(player_id)
            .map(|p| p.name.clone())
            .unwrap_or_default();
        let buzz = Buzz {
            player_id: player_id.to_string(),
            name,
            click_server,
            received_at: now,
            tz: if tz.is_empty() { "UTC".to_string() } else { tz.to_string() },
        };
        self.buzzes.push(buzz.clone());
        self.sort_buzzes();
        if let Some(player) = self.player_mut(player_id) {
            player.last_seen = now;
        }
        self.touch(now);

        let first_click = self.buzzes[0].click_server;
        let rank = self
            .buzzes
            .iter()
            .position(|b| b.player_id == buzz.player_id)
            .map(|i| i + 1)
            .unwrap_or(1);
        Ok(BuzzAccepted {
            since_first_ms: (buzz.click_server - first_click).max(0.0),
            buzz,
            rank,
        })
    }

    pub fn sort_buzzes(&mut self) {
        self.buzzes.sort_by(|a, b| {
            a.click_server
                .partial_cmp(&b.click_server)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| locale_compare(&a.player_id, &b.player_id))
        });
    }

    pub fn ranking(&mut self) -> Vec<(Buzz, usize, f64)> {
        self.sort_buzzes();
        let first_click = self.buzzes.first().map(|b| b.click_server);
        self.buzzes
            .iter()
            .enumerate()
            .map(|(i, b)| {
                let since_first = match first_click {
                    None => 0.0,
                    Some(f) => (b.click_server - f).max(0.0),
                };
                (b.clone(), i + 1, since_first)
            })
            .collect()
    }

    pub fn prune_players(&mut self, now: i64, grace_ms: i64) -> Vec<Player> {
        let removed: Vec<Player> = self
            .players
            .iter()
            .filter(|p| !p.connected && now - p.last_seen > grace_ms)
            .cloned()
            .collect();
        for p in &removed {
            self.remove_player(&p.id);
        }
        removed
    }

    pub fn snapshot(&mut self, now: i64) -> serde_json::Value {
        use serde_json::{json, Map, Value};
        let players: Vec<Value> = self
            .players
            .iter()
            .map(|p| {
                json!({
                    "id": p.id,
                    "name": p.name,
                    "connected": p.connected,
                    "joinedAt": p.joined_at
                })
            })
            .collect();
        let buzzes: Vec<Value> = self
            .ranking()
            .into_iter()
            .map(|(b, rank, since)| {
                let mut m = Map::new();
                m.insert("playerId".into(), Value::String(b.player_id));
                m.insert("name".into(), Value::String(b.name));
                m.insert("clickServer".into(), js_number_value(b.click_server));
                m.insert("receivedAt".into(), Value::from(b.received_at));
                m.insert("tz".into(), Value::String(b.tz));
                m.insert("rank".into(), Value::from(rank));
                m.insert("sinceFirstMs".into(), js_number_value(since));
                Value::Object(m)
            })
            .collect();
        let mut m = Map::new();
        m.insert("code".into(), Value::String(self.code.clone()));
        m.insert("locked".into(), Value::Bool(self.locked));
        m.insert("roundId".into(), Value::from(self.round_id));
        m.insert("hostConnected".into(), Value::Bool(self.host_connected));
        m.insert("players".into(), Value::Array(players));
        m.insert("buzzes".into(), Value::Array(buzzes));
        m.insert("serverTime".into(), Value::from(now));
        Value::Object(m)
    }
}

// ---- RoomStore ------------------------------------------------------------

pub struct RoomStore {
    pub max_rooms: usize,
    pub rooms: HashMap<String, Room>,
}

pub struct Hosted {
    pub code: String,
    pub created: bool,
}

pub struct SweepResult {
    pub removed: Vec<String>,
    pub changed: Vec<String>,
}

impl Default for RoomStore {
    fn default() -> Self {
        Self::new(MAX_ROOMS)
    }
}

impl RoomStore {
    pub fn new(max_rooms: usize) -> Self {
        RoomStore {
            max_rooms,
            rooms: HashMap::new(),
        }
    }

    pub fn hosted(&mut self, code: &str, client_id: &str, now: i64) -> Result<Hosted, AppError> {
        let normalized = normalize_code(code);
        if !is_valid_code(&normalized) {
            return Err(AppError::fatal("invalid-code", "Room codes must be exactly 6 digits."));
        }
        if let Some(existing) = self.rooms.get_mut(&normalized) {
            if existing.ended {
                return Err(AppError::fatal("session-ended", "This session ended."));
            }
            if !existing.is_host(client_id) {
                return Err(AppError::fatal(
                    "code-taken",
                    "That room code is already hosted by someone else. Pick another code.",
                ));
            }
            existing.host_connected = true;
            existing.host_last_seen = now;
            existing.touch(now);
            return Ok(Hosted {
                code: normalized,
                created: false,
            });
        }
        if self.rooms.len() >= self.max_rooms {
            return Err(AppError::fatal(
                "server-full",
                "The server is at capacity. Try again shortly.",
            ));
        }
        self.rooms
            .insert(normalized.clone(), Room::new(normalized.clone(), client_id.to_string(), now));
        Ok(Hosted {
            code: normalized,
            created: true,
        })
    }

    pub fn get(&self, code: &str) -> Option<&Room> {
        self.rooms.get(&normalize_code(code))
    }

    pub fn get_mut(&mut self, code: &str) -> Option<&mut Room> {
        self.rooms.get_mut(&normalize_code(code))
    }

    pub fn delete(&mut self, code: &str) -> Option<Room> {
        let normalized = normalize_code(code);
        if let Some(room) = self.rooms.get_mut(&normalized) {
            room.ended = true;
        }
        self.rooms.remove(&normalized)
    }

    pub fn sweep(&mut self, now: i64, player_grace_ms: i64, host_grace_ms: i64) -> SweepResult {
        let codes: Vec<String> = self.rooms.keys().cloned().collect();
        let mut removed = Vec::new();
        let mut changed = Vec::new();
        for code in codes {
            let (removed_players, host_expired) = match self.rooms.get_mut(&code) {
                Some(room) => {
                    let rp = room.prune_players(now, player_grace_ms);
                    let expired = !room.host_connected && now - room.host_last_seen > host_grace_ms;
                    (rp.len(), expired)
                }
                None => continue,
            };
            if removed_players > 0 {
                changed.push(code.clone());
            }
            if host_expired {
                if let Some(room) = self.rooms.get_mut(&code) {
                    room.ended = true;
                }
                self.rooms.remove(&code);
                removed.push(code);
            }
        }
        SweepResult { removed, changed }
    }

    pub fn size(&self) -> usize {
        self.rooms.len()
    }
}
