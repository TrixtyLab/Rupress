use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hyper::header::HeaderMap;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::types::{JsCsrfOptions, JsSessionOptions};

/**
 * Maximum size of the session data serialized as JSON.
 */
pub const MAX_SESSION_DATA_BYTES: usize = 64 * 1024;

pub const DEFAULT_SESSION_NAME: &str = "sid";
pub const DEFAULT_SESSION_MAX_AGE_SECS: u32 = 86_400;
pub const DEFAULT_MAX_SESSIONS: u32 = 10_000;
pub const DEFAULT_STORE_TIMEOUT_MS: u32 = 5_000;
pub const DEFAULT_CSRF_HEADER: &str = "x-csrf-token";
pub const DEFAULT_CSRF_FIELD: &str = "_csrf";
pub const DEFAULT_CSRF_COOKIE: &str = "csrf_token";

/**
 * Generates an opaque random token (32 bytes encoded as base64url).
 *
 * The OS random source is used, so session identifiers and CSRF tokens cannot
 * be predicted from previous values.
 */
pub fn random_token() -> String {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 32];
    rng.fill(&mut bytes)
        .expect("the operating system random source is not available");
    URL_SAFE_NO_PAD.encode(bytes)
}

/**
 * The current time in milliseconds since the Unix epoch.
 */
pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

/**
 * Whether a value only uses the token characters accepted for identifiers,
 * cookie names and CSRF tokens.
 */
pub fn is_valid_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/**
 * Whether a string is a valid HTTP header name.
 */
pub fn is_valid_header_name(name: &str) -> bool {
    let bytes = name.as_bytes();

    !bytes.is_empty()
        && bytes.iter().all(|byte| {
            byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(byte)
        })
}

/**
 * The `SameSite` attribute of a cookie.
 */
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SameSite {
    Strict,
    Lax,
    None,
}

impl SameSite {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "strict" => Some(Self::Strict),
            "lax" => Some(Self::Lax),
            "none" => Some(Self::None),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Strict => "Strict",
            Self::Lax => "Lax",
            Self::None => "None",
        }
    }
}

fn parse_same_site(value: &str, label: &str) -> Result<SameSite, String> {
    SameSite::parse(value).ok_or_else(|| {
        format!(
            "Invalid {}: expected 'Strict', 'Lax' or 'None'.",
            label
        )
    })
}

fn validate_cookie_path(value: String, label: &str) -> Result<String, String> {
    if !value.starts_with('/')
        || value
            .bytes()
            .any(|byte| byte < 0x20 || byte == b';' || byte == b',' || byte == 0x7f)
    {
        return Err(format!(
            "Invalid {}: expected a path starting with '/' without control characters or separators.",
            label
        ));
    }

    Ok(value)
}

fn validate_cookie_domain(value: Option<String>, label: &str) -> Result<Option<String>, String> {
    match value {
        None => Ok(None),
        Some(domain) => {
            if domain.is_empty()
                || domain.len() > 253
                || !domain
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
            {
                return Err(format!("Invalid {}: expected a valid domain name.", label));
            }

            Ok(Some(domain))
        }
    }
}

fn validate_cookie_name(name: &str, label: &str) -> Result<(), String> {
    if !is_valid_token(name) {
        return Err(format!("Invalid {}: expected a valid cookie name.", label));
    }

    Ok(())
}

/**
 * Configuration shared by every cookie emitted by the server.
 */
#[derive(Clone, Debug)]
pub struct CookieConfig {
    pub http_only: bool,
    pub secure: bool,
    pub same_site: SameSite,
    pub path: String,
    pub domain: Option<String>,
}

/**
 * Configuration of the sessions.
 */
#[derive(Clone, Debug)]
pub struct SessionConfig {
    pub enabled: bool,
    pub name: String,
    pub max_age_ms: u64,
    pub max_sessions: usize,
    pub external_store: bool,
    pub store_timeout: Duration,
    pub cookie: CookieConfig,
}

impl Default for SessionConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            name: DEFAULT_SESSION_NAME.to_string(),
            max_age_ms: u64::from(DEFAULT_SESSION_MAX_AGE_SECS) * 1000,
            max_sessions: DEFAULT_MAX_SESSIONS as usize,
            external_store: false,
            store_timeout: Duration::from_millis(u64::from(DEFAULT_STORE_TIMEOUT_MS)),
            cookie: CookieConfig {
                http_only: true,
                secure: false,
                same_site: SameSite::Lax,
                path: "/".to_string(),
                domain: None,
            },
        }
    }
}

impl SessionConfig {
    /**
     * Validates the session options exposed by JavaScript.
     */
    pub fn from_js(options: JsSessionOptions) -> Result<Self, String> {
        let name = if options.name.is_empty() {
            DEFAULT_SESSION_NAME.to_string()
        } else {
            options.name
        };
        validate_cookie_name(&name, "security.session.name")?;

        let max_age = options.max_age.unwrap_or(DEFAULT_SESSION_MAX_AGE_SECS);
        if max_age == 0 {
            return Err(
                "Invalid \"security.session.maxAge\": expected a positive integer.".to_string(),
            );
        }

        let max_sessions = options.max_sessions.unwrap_or(DEFAULT_MAX_SESSIONS);
        if max_sessions == 0 {
            return Err(
                "Invalid \"security.session.maxSessions\": expected a positive integer."
                    .to_string(),
            );
        }

        let store_timeout_ms = options.store_timeout_ms.unwrap_or(DEFAULT_STORE_TIMEOUT_MS);
        if store_timeout_ms == 0 {
            return Err(
                "Invalid \"security.session.storeTimeoutMs\": expected a positive integer."
                    .to_string(),
            );
        }

        let cookie_js = options.cookie.unwrap_or_default();
        let cookie = CookieConfig {
            http_only: cookie_js.http_only.unwrap_or(true),
            secure: cookie_js.secure.unwrap_or(false),
            same_site: parse_same_site(
                cookie_js.same_site.as_deref().unwrap_or("Lax"),
                "security.session.cookie.sameSite",
            )?,
            path: validate_cookie_path(
                cookie_js.path.unwrap_or_else(|| "/".to_string()),
                "security.session.cookie.path",
            )?,
            domain: validate_cookie_domain(
                cookie_js.domain,
                "security.session.cookie.domain",
            )?,
        };

        Ok(Self {
            enabled: true,
            name,
            max_age_ms: u64::from(max_age) * 1000,
            max_sessions: max_sessions as usize,
            external_store: options.external_store.unwrap_or(false),
            store_timeout: Duration::from_millis(u64::from(store_timeout_ms)),
            cookie,
        })
    }
}

/**
 * The source of the CSRF token.
 */
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CsrfMode {
    /// The token is stored inside the server-side session.
    Session,
    /// The token is stored in a cookie and compared against the request.
    Cookie,
}

/**
 * Configuration of the CSRF protection.
 */
#[derive(Clone, Debug)]
pub struct CsrfConfig {
    pub enabled: bool,
    pub mode: CsrfMode,
    pub header: String,
    pub field: String,
    pub cookie_name: String,
    pub cookie: CookieConfig,
}

impl Default for CsrfConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: CsrfMode::Cookie,
            header: DEFAULT_CSRF_HEADER.to_string(),
            field: DEFAULT_CSRF_FIELD.to_string(),
            cookie_name: DEFAULT_CSRF_COOKIE.to_string(),
            cookie: CookieConfig {
                http_only: false,
                secure: false,
                same_site: SameSite::Lax,
                path: "/".to_string(),
                domain: None,
            },
        }
    }
}

impl CsrfConfig {
    /**
     * Validates the CSRF options exposed by JavaScript.
     */
    pub fn from_js(options: JsCsrfOptions) -> Result<Self, String> {
        let mode = match options.mode.as_str() {
            "session" => CsrfMode::Session,
            "cookie" => CsrfMode::Cookie,
            other => {
                return Err(format!(
                    "Invalid \"security.csrf.mode\": unknown mode '{}'.",
                    other
                ))
            }
        };

        let header = options.header.trim().to_ascii_lowercase();
        if !is_valid_header_name(&header) {
            return Err(
                "Invalid \"security.csrf.header\": expected a valid header name.".to_string(),
            );
        }

        let field = options.field;
        if field.is_empty() || field.len() > 256 {
            return Err(
                "Invalid \"security.csrf.field\": expected a non-empty string.".to_string(),
            );
        }

        validate_cookie_name(&options.cookie_name, "security.csrf.cookieName")?;

        let cookie_js = options.cookie.unwrap_or_default();
        let cookie = CookieConfig {
            http_only: cookie_js.http_only.unwrap_or(false),
            secure: cookie_js.secure.unwrap_or(false),
            same_site: parse_same_site(
                cookie_js.same_site.as_deref().unwrap_or("Lax"),
                "security.csrf.cookie.sameSite",
            )?,
            path: validate_cookie_path(
                cookie_js.path.unwrap_or_else(|| "/".to_string()),
                "security.csrf.cookie.path",
            )?,
            domain: validate_cookie_domain(cookie_js.domain, "security.csrf.cookie.domain")?,
        };

        Ok(Self {
            enabled: true,
            mode,
            header,
            field,
            cookie_name: options.cookie_name,
            cookie,
        })
    }
}

/**
 * The user attached to a session (or returned by an authentication hook).
 */
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionUser {
    pub name: String,
    #[serde(default)]
    pub permissions: Vec<String>,
}

/**
 * A server-side session.
 */
#[derive(Clone, Debug)]
pub struct SessionEntry {
    pub id: String,
    pub data: Map<String, Value>,
    pub user: Option<SessionUser>,
    pub csrf_token: Option<String>,
    pub expires_at: u64,
    pub created_at: u64,
}

impl SessionEntry {
    pub fn is_expired(&self, now_ms: u64) -> bool {
        now_ms >= self.expires_at
    }
}

/**
 * The default in-memory session store.
 */
pub struct SessionStore {
    entries: Mutex<HashMap<String, SessionEntry>>,
    max_sessions: usize,
}

impl SessionStore {
    pub fn new(max_sessions: usize) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            max_sessions: max_sessions.max(1),
        }
    }

    /**
     * Loads a session, dropping it when it has expired.
     */
    pub fn load(&self, id: &str, now_ms: u64) -> Option<SessionEntry> {
        let mut entries = self.entries.lock().unwrap_or_else(|err| err.into_inner());
        let entry = entries.get(id)?;

        if entry.is_expired(now_ms) {
            entries.remove(id);
            return None;
        }

        Some(entry.clone())
    }

    /**
     * Saves a session. Expired entries are removed first and, when the store is
     * still at capacity, the session that expires first is evicted.
     */
    pub fn save(&self, entry: SessionEntry, now_ms: u64) {
        let mut entries = self.entries.lock().unwrap_or_else(|err| err.into_inner());

        if entries.len() >= self.max_sessions {
            entries.retain(|_, existing| !existing.is_expired(now_ms));

            if entries.len() >= self.max_sessions {
                if let Some(oldest) = entries
                    .iter()
                    .min_by_key(|(_, existing)| existing.expires_at)
                    .map(|(id, _)| id.clone())
                {
                    entries.remove(&oldest);
                }
            }
        }

        entries.insert(entry.id.clone(), entry);
    }

    pub fn destroy(&self, id: &str) {
        let mut entries = self.entries.lock().unwrap_or_else(|err| err.into_inner());
        entries.remove(id);
    }
}

/**
 * Parses the raw `Cookie` headers. The first value of a duplicated name wins.
 */
pub fn parse_cookies(headers: &HeaderMap) -> HashMap<String, String> {
    let mut cookies = HashMap::new();

    for value in headers.get_all("cookie").iter() {
        let Ok(text) = value.to_str() else {
            continue;
        };

        for pair in text.split(';') {
            let pair = pair.trim();

            if pair.is_empty() {
                continue;
            }

            let Some((name, value)) = pair.split_once('=') else {
                continue;
            };

            let name = name.trim();
            let value = value.trim();

            if name.is_empty() || !is_valid_token(name) || value.len() > 4096 {
                continue;
            }

            cookies
                .entry(name.to_string())
                .or_insert_with(|| value.to_string());
        }
    }

    cookies
}

/**
 * Serializes a single `Set-Cookie` header.
 */
pub fn serialize_set_cookie(
    name: &str,
    value: &str,
    cookie: &CookieConfig,
    max_age: Option<u64>,
    expires_unix: Option<u64>,
) -> String {
    let mut out = format!("{}={}", name, value);

    out.push_str("; Path=");
    out.push_str(&cookie.path);

    if let Some(domain) = &cookie.domain {
        out.push_str("; Domain=");
        out.push_str(domain);
    }

    if let Some(max_age) = max_age {
        out.push_str("; Max-Age=");
        out.push_str(&max_age.to_string());
    }

    if let Some(epoch) = expires_unix {
        let time = UNIX_EPOCH + Duration::from_secs(epoch);
        out.push_str("; Expires=");
        out.push_str(&httpdate::fmt_http_date(time));
    }

    if cookie.http_only {
        out.push_str("; HttpOnly");
    }

    if cookie.secure {
        out.push_str("; Secure");
    }

    out.push_str("; SameSite=");
    out.push_str(cookie.same_site.as_str());

    out
}

/**
 * Builds the cookie header of a saved session. The remaining lifetime of the
 * session is used, so the cookie never outlives the absolute expiration.
 */
pub fn session_set_cookie(
    config: &SessionConfig,
    id: &str,
    expires_at_ms: u64,
    now_ms: u64,
) -> String {
    let remaining_ms = expires_at_ms.saturating_sub(now_ms);
    let max_age = remaining_ms.div_ceil(1000);
    let expires_unix = expires_at_ms.div_ceil(1000);

    serialize_set_cookie(
        &config.name,
        id,
        &config.cookie,
        Some(max_age),
        Some(expires_unix),
    )
}

/**
 * Builds the cookie header that removes the session cookie.
 */
pub fn session_clear_cookie(config: &SessionConfig) -> String {
    serialize_set_cookie(&config.name, "", &config.cookie, Some(0), Some(0))
}

/**
 * Validates the user shape returned by the authentication hooks and stored in
 * a session.
 */
pub fn validate_session_user(value: &Value) -> Result<Option<SessionUser>, String> {
    match value {
        Value::Null => Ok(None),
        Value::Object(map) => {
            let name = map
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| "The user must include a string 'name'.".to_string())?;

            let permissions = match map.get("permissions") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|item| {
                        item.as_str().map(str::to_string).ok_or_else(|| {
                            "The user 'permissions' must be an array of strings.".to_string()
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                _ => {
                    return Err(
                        "The user 'permissions' must be an array of strings.".to_string(),
                    )
                }
            };

            Ok(Some(SessionUser {
                name: name.to_string(),
                permissions,
            }))
        }
        _ => Err("The user must be an object or null.".to_string()),
    }
}

fn validate_session_data(map: &Map<String, Value>) -> Result<(), String> {
    let serialized = serde_json::to_vec(map)
        .map_err(|err| format!("The session data cannot be serialized: {}", err))?;

    if serialized.len() > MAX_SESSION_DATA_BYTES {
        return Err(format!(
            "The session data exceeds the maximum allowed size of {} bytes.",
            MAX_SESSION_DATA_BYTES
        ));
    }

    Ok(())
}

fn validate_csrf_token(value: Option<&Value>) -> Result<Option<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(token)) => {
            if !is_valid_token(token) {
                return Err("Invalid CSRF token in the session update.".to_string());
            }

            Ok(Some(token.clone()))
        }
        Some(_) => Err("Invalid CSRF token in the session update.".to_string()),
    }
}

fn validate_session_id(id: &str) -> Result<String, String> {
    if !is_valid_token(id) {
        return Err("Invalid session identifier in the session update.".to_string());
    }

    Ok(id.to_string())
}

/**
 * The persistence work requested by the JavaScript layer.
 */
#[derive(Debug, Default)]
pub struct SessionChange {
    /// The previous identifier that must be destroyed (rotation or logout).
    pub destroy_id: Option<String>,
    /// The session that must be saved.
    pub save: Option<SessionEntry>,
    /// Whether the session cookie must be emitted.
    pub set_cookie: bool,
    /// Whether the session cookie must be cleared.
    pub clear_cookie: bool,
}

#[derive(Deserialize)]
struct SessionUpdateWire {
    #[serde(default)]
    destroy: bool,
    #[serde(default)]
    save: bool,
    id: Option<String>,
    data: Option<Value>,
    user: Option<Value>,
    #[serde(rename = "csrfToken")]
    csrf_token: Option<Value>,
}

fn build_entry(
    id: String,
    wire: &SessionUpdateWire,
    expires_at: u64,
    created_at: u64,
) -> Result<SessionEntry, String> {
    let data = match wire.data.as_ref() {
        Some(Value::Object(map)) => {
            validate_session_data(map)?;
            map.clone()
        }
        _ => return Err("The session data must be a JSON object.".to_string()),
    };

    let user = match wire.user.as_ref() {
        Some(value) => validate_session_user(value)?,
        None => None,
    };

    let csrf_token = validate_csrf_token(wire.csrf_token.as_ref())?;

    Ok(SessionEntry {
        id,
        data,
        user,
        csrf_token,
        expires_at,
        created_at,
    })
}

/**
 * Validates the session update emitted by JavaScript and plans the
 * persistence work, respecting the absolute expiration of the session.
 */
pub fn parse_session_update(
    serialized: &str,
    loaded: Option<&SessionEntry>,
    max_age_ms: u64,
    now_ms: u64,
) -> Result<SessionChange, String> {
    let wire: SessionUpdateWire = serde_json::from_str(serialized)
        .map_err(|err| format!("Invalid session update: {}", err))?;

    if !wire.destroy && !wire.save {
        return Ok(SessionChange::default());
    }

    if wire.destroy {
        let destroy_id = loaded.map(|entry| entry.id.clone());

        if !wire.save {
            return Ok(SessionChange {
                destroy_id,
                save: None,
                set_cookie: false,
                clear_cookie: true,
            });
        }

        let id = match wire.id.as_deref() {
            Some(value) if !value.is_empty() => validate_session_id(value)?,
            _ => random_token(),
        };
        let id = if loaded.map(|entry| entry.id == id).unwrap_or(false) {
            random_token()
        } else {
            id
        };
        let entry = build_entry(id, &wire, now_ms + max_age_ms, now_ms)?;

        return Ok(SessionChange {
            destroy_id,
            save: Some(entry),
            set_cookie: true,
            clear_cookie: false,
        });
    }

    let requested_id = match wire.id.as_deref() {
        Some(value) if !value.is_empty() => Some(validate_session_id(value)?),
        _ => None,
    };

    let (id, destroy_id, expires_at, created_at, set_cookie) = match loaded {
        Some(previous) => {
            let id = requested_id.unwrap_or_else(|| previous.id.clone());

            if id == previous.id {
                (
                    id,
                    None,
                    previous.expires_at,
                    previous.created_at,
                    false,
                )
            } else {
                (
                    id,
                    Some(previous.id.clone()),
                    now_ms + max_age_ms,
                    previous.created_at,
                    true,
                )
            }
        }
        None => (
            requested_id.unwrap_or_else(random_token),
            None,
            now_ms + max_age_ms,
            now_ms,
            true,
        ),
    };

    let entry = build_entry(id, &wire, expires_at, created_at)?;

    Ok(SessionChange {
        destroy_id,
        save: Some(entry),
        set_cookie,
        clear_cookie: false,
    })
}

/**
 * Validates the value returned by the external `session.store.load` hook.
 */
pub fn parse_external_session(
    value: Value,
    id: &str,
    now_ms: u64,
) -> Result<Option<SessionEntry>, String> {
    match value {
        Value::Null => Ok(None),
        Value::Object(map) => {
            let data = match map.get("data") {
                Some(Value::Object(data)) => {
                    validate_session_data(data)?;
                    data.clone()
                }
                None | Some(Value::Null) => Map::new(),
                _ => {
                    return Err(
                        "The session store 'data' must be a JSON object.".to_string(),
                    )
                }
            };

            let user = match map.get("user") {
                Some(value) => validate_session_user(value)?,
                None => None,
            };

            let csrf_token = match map.get("csrfToken") {
                Some(value) => validate_csrf_token(Some(value))?,
                None => None,
            };

            let expires_at = map
                .get("expiresAt")
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    "The session store must return a numeric 'expiresAt' in milliseconds."
                        .to_string()
                })?;

            let created_at = match map.get("createdAt") {
                Some(value) => value.as_u64().ok_or_else(|| {
                    "The session store 'createdAt' must be a number in milliseconds."
                        .to_string()
                })?,
                None => now_ms,
            };

            if expires_at <= now_ms {
                return Ok(None);
            }

            Ok(Some(SessionEntry {
                id: id.to_string(),
                data,
                user,
                csrf_token,
                expires_at,
                created_at,
            }))
        }
        _ => Err("The session store must return an object or null.".to_string()),
    }
}

/**
 * Builds the arguments passed to the external `session.store.save` hook.
 */
pub fn session_save_payload(entry: &SessionEntry) -> Value {
    json!({
        "id": entry.id,
        "data": Value::Object(entry.data.clone()),
        "user": entry
            .user
            .as_ref()
            .map(|user| json!({ "name": user.name, "permissions": user.permissions }))
            .unwrap_or(Value::Null),
        "csrfToken": entry.csrf_token,
        "expiresAt": entry.expires_at,
        "createdAt": entry.created_at,
    })
}
