use std::collections::HashMap;
use std::convert::Infallible;
use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::stream;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Bytes;
use hyper::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT_ENCODING, ACCEPT_RANGES,
    ACCESS_CONTROL_ALLOW_CREDENTIALS, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE, ACCESS_CONTROL_REQUEST_METHOD,
    CONTENT_ENCODING, CONTENT_RANGE, ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH, IF_RANGE,
    LAST_MODIFIED, LOCATION, ORIGIN, RANGE, SET_COOKIE, VARY,
};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use multer::{Constraints, Multipart, SizeLimit};
use napi::bindgen_prelude::Buffer;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};

use crate::auth::{
    extract_header_credential, AuthConfig, AuthError, AuthUser, HeaderCredential,
};
use crate::hooks::{HookError, HookRuntime};
use crate::mime::{cache_control, get_mime_type};
use crate::proxy::{self, ProxyRoute};
use crate::router::{CorsConfig, MethodRouter, StaticMount};
use crate::security::{resolve_client_ip, RateLimiter, SecurityConfig, SecurityHeadersConfig};
use crate::session::{
    is_valid_token, now_millis, parse_cookies, parse_external_session, parse_session_update,
    random_token, session_clear_cookie, session_save_payload, session_set_cookie,
    validate_session_user, CsrfMode, SessionEntry, SessionStore, SessionUser,
};
use crate::types::{
    JsCsrfState, JsDispatchPayload, JsMultipart, JsMultipartField, JsMultipartFile, JsRequest,
    JsResponse, JsSessionState, JsUser, RouteMatch,
};
use crate::url::{decode_path, parse_query, parse_query_multi};

/**
 * Queue holding the raw bytes of the interim (1xx) responses pending to be flushed.
 */
type InterimQueue = Arc<Mutex<Vec<u8>>>;

/**
 * Maximum size of the request headers (including the request line).
 */
const MAX_HEADER_SIZE: usize = 64 * 1024;

/**
 * Maximum number of headers accepted in a single request.
 */
const MAX_HEADERS: usize = 100;

/**
 * Time allowed to a client to send the complete request headers.
 */
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);

/**
 * Attaches the configured browser security headers to a response.
 */
fn apply_security_headers(
    mut builder: hyper::http::response::Builder,
    headers: &SecurityHeadersConfig,
) -> hyper::http::response::Builder {
    if let Some(value) = &headers.content_security_policy {
        builder = builder.header("content-security-policy", value.as_str());
    }
    if let Some(value) = &headers.strict_transport_security {
        builder = builder.header("strict-transport-security", value.as_str());
    }
    if let Some(value) = &headers.frame_options {
        builder = builder.header("x-frame-options", value.as_str());
    }
    if let Some(value) = &headers.referrer_policy {
        builder = builder.header("referrer-policy", value.as_str());
    }
    if let Some(value) = &headers.x_content_type_options {
        builder = builder.header("x-content-type-options", value.as_str());
    }
    if let Some(value) = &headers.x_xss_protection {
        builder = builder.header("x-xss-protection", value.as_str());
    }
    builder
}

/**
 * CORS configuration and request origin, resolved once per request.
 */
#[derive(Clone, Debug, Default)]
struct CorsContext {
    config: CorsConfig,
    origin: Option<String>,
}

impl CorsContext {
    fn is_enabled(&self) -> bool {
        self.config.enabled
    }

    /**
     * Adds the CORS headers of a regular response (not a preflight).
     */
    fn apply(&self, mut builder: hyper::http::response::Builder) -> hyper::http::response::Builder {
        if let Some(origin) = self.config.allowed_origin(self.origin.as_deref()) {
            builder = builder.header(ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());

            if origin != "*" {
                builder = builder.header(VARY, "Origin");
            }

            if self.config.credentials {
                builder = builder.header(ACCESS_CONTROL_ALLOW_CREDENTIALS, "true");
            }
        }

        builder
    }
}

/**
 * Escapes a string so it can be safely embedded inside a JSON document.
 */
fn json_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/**
 * Converts a Unix timestamp into an ISO-8601 (UTC) representation.
 */
fn iso8601(timestamp: SystemTime) -> String {
    let duration = timestamp.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_seconds = duration.as_secs() as i64;
    let millis = duration.subsec_millis();

    let days = total_seconds.div_euclid(86_400);
    let seconds_of_day = total_seconds.rem_euclid(86_400);

    let (year, month, day) = civil_from_days(days);
    let hours = seconds_of_day / 3_600;
    let minutes = (seconds_of_day % 3_600) / 60;
    let seconds = seconds_of_day % 60;

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, month, day, hours, minutes, seconds, millis
    )
}

/**
 * Converts a count of days since the Unix epoch into a civil (year, month, day) date.
 */
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = shifted - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let mut year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_position = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_position + 2) / 5 + 1) as u32;
    let month = if month_position < 10 {
        month_position + 3
    } else {
        month_position - 9
    } as u32;
    if month <= 2 {
        year += 1;
    }
    (year, month, day)
}

/**
 * Builds the canonical error envelope shared with the JavaScript `HttpError` class.
 */
fn json_error_body(status: StatusCode, message: &str, path: Option<&str>) -> String {
    let title = status.canonical_reason().unwrap_or("Error");
    let mut body = format!(
        "{{\"error\":\"{}\",\"status\":{},\"message\":\"{}\",\"timestamp\":\"{}\"",
        json_escape(title),
        status.as_u16(),
        json_escape(message),
        json_escape(&iso8601(SystemTime::now()))
    );
    if let Some(path) = path {
        body.push_str(&format!(",\"path\":\"{}\"", json_escape(path)));
    }
    body.push('}');
    body
}

/**
 * Creates a JSON encoded error response using the same contract as `HttpError.toJSON()`.
 */
fn json_error_response(
    status: StatusCode,
    message: &str,
    path: Option<&str>,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
) -> Response<Full<Bytes>> {
    let mut builder = Response::builder()
        .status(status)
        .header("content-type", "application/json");

    builder = cors.apply(builder);
    builder = apply_security_headers(builder, security_headers);

    builder
        .body(Full::new(Bytes::from(json_error_body(status, message, path))))
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Full::new(Bytes::from("Internal Server Error")))
                .unwrap()
        })
}

/**
 * Validates that a header name/value pair can be safely serialized on the wire.
 */
fn is_serializable_header(name: &str, value: &str) -> bool {
    if name.is_empty() {
        return false;
    }

    // The value must not contain control characters (only the horizontal tab is
    // allowed), otherwise the response could be split or corrupted.
    if value
        .bytes()
        .any(|b| b < 0x20 && b != b'\t')
    {
        return false;
    }

    name.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#'
                    | b'$'
                    | b'%'
                    | b'&'
                    | b'\''
                    | b'*'
                    | b'+'
                    | b'-'
                    | b'.'
                    | b'^'
                    | b'_'
                    | b'`'
                    | b'|'
                    | b'~'
            )
    })
}

/**
 * Serializes an interim (1xx) response into its raw HTTP/1.1 representation.
 *
 * Hyper cannot express informational responses through the regular `Response` API,
 * therefore the bytes are produced here and flushed to the client before the final
 * response, exactly like a compliant HTTP/1.1 server does.
 */
fn serialize_interim_response(
    status: u16,
    headers: Option<&HashMap<String, String>>,
) -> Option<Vec<u8>> {
    let status_code = StatusCode::from_u16(status).ok().filter(|s| s.is_informational())?;

    let reason = status_code.canonical_reason().unwrap_or("Informational");
    let mut raw = format!("HTTP/1.1 {} {}\r\n", status_code.as_u16(), reason);

    if let Some(headers) = headers {
        for (name, value) in headers {
            if !is_serializable_header(name, value) {
                continue;
            }
            raw.push_str(name);
            raw.push_str(": ");
            raw.push_str(value);
            raw.push_str("\r\n");
        }
    }
    raw.push_str("\r\n");

    Some(raw.into_bytes())
}

/**
 * IO wrapper that flushes the queued interim responses before hyper writes anything else.
 *
 * The service layer queues the raw bytes of an informational response while it is
 * still running; this wrapper guarantees they reach the socket before the final
 * response, preserving the order expected by HTTP/1.1 clients.
 */
struct InterimIo {
    inner: TokioIo<TcpStream>,
    queue: InterimQueue,
    out_buf: Vec<u8>,
    out_pos: usize,
}

impl InterimIo {
    fn new(inner: TokioIo<TcpStream>, queue: InterimQueue) -> Self {
        Self {
            inner,
            queue,
            out_buf: Vec::new(),
            out_pos: 0,
        }
    }

    /**
     * Moves the next pending chunk of the interim queue into the write buffer.
     */
    fn pull_next_chunk(&mut self) -> bool {
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        if queue.is_empty() {
            return false;
        }
        self.out_buf = std::mem::take(&mut *queue);
        self.out_pos = 0;
        true
    }
}

impl hyper::rt::Read for InterimIo {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: hyper::rt::ReadBufCursor<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        hyper::rt::Read::poll_read(Pin::new(&mut this.inner), cx, buf)
    }
}

impl hyper::rt::Write for InterimIo {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let this = self.get_mut();

        loop {
            if this.out_pos >= this.out_buf.len() && !this.pull_next_chunk() {
                break;
            }

            let chunk = &this.out_buf[this.out_pos..];
            let result = hyper::rt::Write::poll_write(Pin::new(&mut this.inner), cx, chunk);

            match result {
                Poll::Ready(Ok(written)) => {
                    if written == 0 {
                        // The peer is no longer able to accept bytes: returning an error
                        // avoids an infinite loop in this polling method.
                        return Poll::Ready(Err(std::io::Error::new(
                            std::io::ErrorKind::WriteZero,
                            "failed to write the pending interim response",
                        )));
                    }

                    this.out_pos += written;
                    if this.out_pos >= this.out_buf.len() {
                        this.out_buf.clear();
                        this.out_pos = 0;
                    }
                }
                Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
                Poll::Pending => return Poll::Pending,
            }
        }

        hyper::rt::Write::poll_write(Pin::new(&mut this.inner), cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        hyper::rt::Write::poll_flush(Pin::new(&mut this.inner), cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        hyper::rt::Write::poll_shutdown(Pin::new(&mut this.inner), cx)
    }
}

/**
 * Whether a request path can be served by the static files, the proxy or the SPA
 * fallback.
 *
 * The path is percent-decoded before its components are inspected, so an encoded
 * dotfile (`/%2eenv`) cannot bypass the filter. Dotfiles and traversal components
 * are rejected on every platform, including the Windows separator (`\`).
 */
fn is_public_asset_path(path: &str) -> bool {
    let decoded = decode_path(path);

    if decoded.contains('\0') {
        return false;
    }

    for component in decoded.split(['/', '\\']) {
        // Covers `.`, `..` and every dotfile (`.env`, `.git`, ...).
        // `.well-known` is the only public exception (RFC 8615).
        if component.starts_with('.') && component != ".well-known" {
            return false;
        }
    }

    true
}

/**
 * Outcome of resolving a request against the static mounts.
 */
enum StaticResolution {
    /// The file that serves the request.
    File(PathBuf),
    /// A permanent redirect to the clean URL of an `.html` file.
    Redirect(String),
}

/**
 * The path of a request relative to the prefix of a mount.
 *
 * A non-root prefix only matches complete segments, so `/app` matches `/app`
 * and `/app/users` but not `/apple`.
 */
fn relative_in_mount<'a>(path: &'a str, prefix: &str) -> Option<&'a str> {
    if prefix == "/" {
        return Some(path.trim_start_matches('/'));
    }

    if path == prefix {
        return Some("");
    }

    path.strip_prefix(prefix)
        .filter(|rest| rest.starts_with('/'))
        .map(|rest| rest.trim_start_matches('/'))
}

/**
 * The mount that owns a path, preferring the longest matching prefix.
 */
fn match_static_mount<'a>(path: &str, mounts: &'a [StaticMount]) -> Option<&'a StaticMount> {
    let mut best: Option<&StaticMount> = None;

    for mount in mounts {
        if relative_in_mount(path, &mount.prefix).is_some()
            && best.is_none_or(|current| mount.prefix.len() > current.prefix.len())
        {
            best = Some(mount);
        }
    }

    best
}

/**
 * Resolves an exact file of a mount, or the `index.html` of a directory.
 *
 * The path is canonicalized and validated against the canonical root of the
 * mount, so traversal attempts and symlinks pointing outside are rejected.
 */
fn resolve_mount_path(dir: &Path, decoded: &str) -> Option<PathBuf> {
    let canon_dir = dir.canonicalize().ok()?;
    let candidate = if decoded.is_empty() {
        dir.join("index.html")
    } else {
        dir.join(decoded)
    };

    let canon = candidate.canonicalize().ok()?;

    if !canon.starts_with(&canon_dir) {
        return None;
    }

    if canon.is_file() {
        return Some(canon);
    }

    if canon.is_dir() {
        let index = canon.join("index.html").canonicalize().ok()?;

        if index.starts_with(&canon_dir) && index.is_file() {
            return Some(index);
        }
    }

    None
}

/**
 * Resolves a file of a mount without falling back to the index of a directory.
 */
fn resolve_mount_file(dir: &Path, decoded: &str) -> Option<PathBuf> {
    let canon_dir = dir.canonicalize().ok()?;
    let candidate = if decoded.is_empty() {
        dir.join("index.html")
    } else {
        dir.join(decoded)
    };
    let canon = candidate.canonicalize().ok()?;

    if canon.starts_with(&canon_dir) && canon.is_file() {
        Some(canon)
    } else {
        None
    }
}

/**
 * Whether a redirect target is a safe absolute path of a single slash.
 */
fn is_safe_redirect_target(target: &str) -> bool {
    target.starts_with('/')
        && !target.starts_with("//")
        && !target.bytes().any(|byte| {
            byte == b'\\' || byte == b'#' || !(0x21..=0x7e).contains(&byte)
        })
}

/**
 * Builds the safe `Location` of the clean URL of an `.html` request.
 *
 * Returns `None` when the path is not canonicalizable or would produce an
 * unsafe header value (protocol-relative paths, backslashes, control bytes).
 */
fn clean_redirect_location(path: &str, query: Option<&str>) -> Option<String> {
    let target = if let Some(base) = path.strip_suffix("/index.html") {
        if base.is_empty() {
            "/"
        } else {
            base
        }
    } else {
        let base = path.strip_suffix(".html")?;

        if base.is_empty() {
            return None;
        }

        base
    };

    if !is_safe_redirect_target(target) {
        return None;
    }

    let mut location = target.to_string();

    if let Some(query) = query {
        if !query.is_empty() {
            if !query.bytes().all(|byte| (0x21..=0x7e).contains(&byte)) {
                return None;
            }

            location.push('?');
            location.push_str(query);
        }
    }

    Some(location)
}

/**
 * Resolves a request against the mount that owns its path.
 *
 * Resolution order: clean URL redirect (`.html`/`index.html`), exact file or
 * directory index, and finally `<path>.html` when clean URLs are enabled.
 */
fn resolve_static_request(
    path: &str,
    query: Option<&str>,
    method: &str,
    mounts: &[StaticMount],
    clean_urls: bool,
) -> Option<StaticResolution> {
    let mount = match_static_mount(path, mounts)?;
    let raw_relative = relative_in_mount(path, &mount.prefix)?;
    let decoded = decode_path(raw_relative);

    if decoded.contains('\0') {
        return None;
    }

    let is_read = method == "GET" || method == "HEAD";
    let clean = mount.clean_urls.unwrap_or(clean_urls);

    if is_read && clean {
        if let Some(location) = clean_redirect_location(path, query) {
            if resolve_mount_file(&mount.dir, &decoded).is_some() {
                return Some(StaticResolution::Redirect(location));
            }
        }
    }

    if let Some(file) = resolve_mount_path(&mount.dir, &decoded) {
        return Some(StaticResolution::File(file));
    }

    if is_read && clean && !decoded.is_empty() && !decoded.ends_with('/') && !decoded.ends_with(".html")
    {
        let candidate = format!("{}.html", decoded);

        if let Some(file) = resolve_mount_file(&mount.dir, &candidate) {
            return Some(StaticResolution::File(file));
        }
    }

    None
}

/**
 * Builds the 301 response of a clean URL redirect, preserving the security and
 * CORS headers of the server.
 */
fn clean_redirect_response(
    location: &str,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
) -> Response<Full<Bytes>> {
    let mut builder = Response::builder()
        .status(StatusCode::MOVED_PERMANENTLY)
        .header(LOCATION, location);

    builder = cors.apply(builder);
    builder = apply_security_headers(builder, security_headers);

    builder
        .body(Full::new(Bytes::new()))
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Full::new(Bytes::new()))
                .unwrap()
        })
}

/**
 * Outcome of a static file lookup.
 */
enum StaticResponse {
    /// The file was read and its response is ready (200, 206, 304 or 416).
    Found(Response<Full<Bytes>>),
    /// The file does not exist or cannot be read.
    NotFound,
    /// The file exceeds the maximum size served by the static handler.
    TooLarge,
}

/**
 * A byte range requested by the client.
 */
enum ByteRange {
    /// The range was ignored, so the complete file is sent.
    Full,
    /// An inclusive range that can be served.
    Partial(u64, u64),
    /// The range cannot be satisfied.
    Unsatisfiable,
}

/**
 * Builds a validator that changes when the file changes, without reading it again.
 */
fn file_etag(metadata: &std::fs::Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();

    format!("\"{:x}-{:x}\"", metadata.len(), modified)
}

/**
 * Whether an `If-None-Match` header matches the validator of the file.
 */
fn etag_matches(header: &str, etag: &str) -> bool {
    header.split(',').any(|candidate| {
        let candidate = candidate.trim();
        candidate == "*"
            || candidate == etag
            || candidate
                .strip_prefix("W/")
                .map(|value| value == etag)
                .unwrap_or(false)
    })
}

/**
 * Parses a single `bytes=` range against the size of the file.
 *
 * Multiple ranges are ignored (the complete file is sent), because the static
 * handler does not build multipart/byteranges responses.
 */
fn parse_byte_range(header: &str, length: u64) -> ByteRange {
    let Some(spec) = header.trim().strip_prefix("bytes=") else {
        return ByteRange::Full;
    };

    if spec.contains(',') {
        return ByteRange::Full;
    }

    let Some((start, end)) = spec.split_once('-') else {
        return ByteRange::Full;
    };

    let start = start.trim();
    let end = end.trim();

    if start.is_empty() {
        let Ok(suffix) = end.parse::<u64>() else {
            return ByteRange::Full;
        };

        if suffix == 0 || length == 0 {
            return ByteRange::Unsatisfiable;
        }

        let suffix = suffix.min(length);
        return ByteRange::Partial(length - suffix, length - 1);
    }

    let Ok(start) = start.parse::<u64>() else {
        return ByteRange::Full;
    };

    if start >= length {
        return ByteRange::Unsatisfiable;
    }

    let end = if end.is_empty() {
        length - 1
    } else {
        match end.parse::<u64>() {
            Ok(end) => end.min(length - 1),
            Err(_) => return ByteRange::Full,
        }
    };

    if end < start {
        return ByteRange::Unsatisfiable;
    }

    ByteRange::Partial(start, end)
}

/**
 * Whether an `If-Range` header allows the range to be served.
 */
fn if_range_matches(header: &str, etag: &str, modified: Option<SystemTime>) -> bool {
    let header = header.trim();

    if header == etag {
        return true;
    }

    match (httpdate::parse_http_date(header), modified) {
        (Ok(date), Some(modified)) => {
            let date = date.duration_since(UNIX_EPOCH).map(|value| value.as_secs());
            let modified = modified.duration_since(UNIX_EPOCH).map(|value| value.as_secs());

            match (date, modified) {
                (Ok(date), Ok(modified)) => modified <= date,
                _ => false,
            }
        }
        _ => false,
    }
}

/**
 * Options of the static file handler.
 */
#[derive(Clone, Debug)]
pub struct StaticConfig {
    pub max_bytes: u64,
    pub precompressed: bool,
    pub compression_enabled: bool,
    pub compression_threshold: u64,
    pub compression_gzip: bool,
    pub compression_brotli: bool,
}

impl Default for StaticConfig {
    fn default() -> Self {
        Self {
            max_bytes: 32 * 1024 * 1024,
            precompressed: true,
            compression_enabled: false,
            compression_threshold: 1024,
            compression_gzip: true,
            compression_brotli: true,
        }
    }
}

/**
 * Cache policy applied to the static responses.
 */
#[derive(Clone, Copy)]
struct StaticCachePolicy {
    max_age: u32,
    immutable_max_age: u32,
}

/**
 * The content coding of a static file representation.
 */
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StaticEncoding {
    Identity,
    Brotli,
    Gzip,
}

impl StaticEncoding {
    fn header_value(self) -> Option<&'static str> {
        match self {
            Self::Identity => None,
            Self::Brotli => Some("br"),
            Self::Gzip => Some("gzip"),
        }
    }

    fn etag_suffix(self) -> Option<&'static str> {
        match self {
            Self::Identity => None,
            Self::Brotli => Some("br"),
            Self::Gzip => Some("gzip"),
        }
    }
}

/**
 * Builds the ETag of a representation, with an encoding suffix inside the quotes.
 */
fn representation_etag(metadata: &std::fs::Metadata, encoding: StaticEncoding) -> String {
    let base = file_etag(metadata);

    match encoding.etag_suffix() {
        Some(suffix) => format!("{}-{}\"", base.trim_end_matches('"'), suffix),
        None => base,
    }
}

/**
 * Reads the quality of an encoding from the `Accept-Encoding` header(s).
 */
fn accept_encoding_quality(
    request_headers: &hyper::HeaderMap,
    encoding: &str,
) -> f32 {
    let mut explicit: Option<f32> = None;
    let mut wildcard: Option<f32> = None;

    for value in request_headers.get_all(ACCEPT_ENCODING).iter() {
        let Ok(text) = value.to_str() else {
            continue;
        };

        for entry in text.split(',') {
            let entry = entry.trim();

            if entry.is_empty() {
                continue;
            }

            let mut pieces = entry.split(';');
            let raw_name = pieces.next().unwrap_or("").trim().to_ascii_lowercase();
            let name = if raw_name == "x-gzip" {
                "gzip".to_string()
            } else {
                raw_name
            };

            let mut quality = 1.0_f32;

            for param in pieces {
                let param = param.trim();

                if let Some((key, value)) = param.split_once('=') {
                    if key.trim().eq_ignore_ascii_case("q") {
                        quality = value
                            .trim()
                            .parse::<f32>()
                            .ok()
                            .filter(|quality| {
                                quality.is_finite() && *quality >= 0.0 && *quality <= 1.0
                            })
                            .unwrap_or(0.0);
                    }
                }
            }

            if name == "*" {
                wildcard = Some(wildcard.map_or(quality, |current| current.max(quality)));
            } else if name == encoding {
                explicit = Some(explicit.map_or(quality, |current| current.max(quality)));
            }
        }
    }

    explicit.or(wildcard).unwrap_or(0.0)
}

/**
 * Builds the path of the precompressed sibling of a static file.
 */
fn sibling_path(file_path: &Path, suffix: &str) -> PathBuf {
    let mut path = file_path.as_os_str().to_os_string();
    path.push(suffix);
    PathBuf::from(path)
}

/**
 * Finds and validates the precompressed sibling of a static file.
 */
fn precompressed_sibling(
    file_path: &Path,
    encoding: StaticEncoding,
) -> Option<(PathBuf, std::fs::Metadata)> {
    let suffix = match encoding {
        StaticEncoding::Brotli => ".br",
        StaticEncoding::Gzip => ".gz",
        StaticEncoding::Identity => return None,
    };

    let canonical = sibling_path(file_path, suffix).canonicalize().ok()?;

    if canonical.parent() != file_path.parent() {
        return None;
    }

    let metadata = std::fs::metadata(&canonical).ok()?;

    if metadata.is_file() {
        Some((canonical, metadata))
    } else {
        None
    }
}

/**
 * Compresses a static file representation on the fly.
 */
fn compress_static_data(encoding: StaticEncoding, data: &[u8]) -> Option<Vec<u8>> {
    match encoding {
        StaticEncoding::Gzip => {
            let mut encoder =
                flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            encoder.write_all(data).ok()?;
            encoder.finish().ok()
        }
        StaticEncoding::Brotli => {
            let mut writer = brotli::CompressorWriter::new(Vec::new(), 4096, 5, 22);
            writer.write_all(data).ok()?;
            Some(writer.into_inner())
        }
        StaticEncoding::Identity => None,
    }
}

/**
 * Chooses the dynamic encoding with the highest client preference (br wins ties).
 */
fn preferred_dynamic_encoding(brotli_quality: f32, gzip_quality: f32) -> Option<StaticEncoding> {
    match (brotli_quality > 0.0, gzip_quality > 0.0) {
        (true, true) => Some(if brotli_quality >= gzip_quality {
            StaticEncoding::Brotli
        } else {
            StaticEncoding::Gzip
        }),
        (true, false) => Some(StaticEncoding::Brotli),
        (false, true) => Some(StaticEncoding::Gzip),
        (false, false) => None,
    }
}

/**
 * Builds the response of a static file, with its MIME type, cache policy,
 * validators and (optionally) a partial range.
 */
async fn build_static_response(
    file_path: &Path,
    request_path: &str,
    request_headers: &hyper::HeaderMap,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
    cache_policy: StaticCachePolicy,
    static_config: &StaticConfig,
) -> StaticResponse {
    let Ok(base_path) = file_path.canonicalize() else {
        return StaticResponse::NotFound;
    };

    let Ok(base_metadata) = tokio::fs::metadata(&base_path).await else {
        return StaticResponse::NotFound;
    };

    if !base_metadata.is_file() {
        return StaticResponse::NotFound;
    }

    let brotli_quality = accept_encoding_quality(request_headers, "br");
    let gzip_quality = accept_encoding_quality(request_headers, "gzip");
    let vary_enabled = static_config.precompressed || static_config.compression_enabled;

    let mut representation: Option<(PathBuf, std::fs::Metadata, StaticEncoding)> = None;

    if static_config.precompressed {
        let mut candidates: Vec<(StaticEncoding, f32)> = Vec::new();

        if brotli_quality > 0.0 {
            candidates.push((StaticEncoding::Brotli, brotli_quality));
        }
        if gzip_quality > 0.0 {
            candidates.push((StaticEncoding::Gzip, gzip_quality));
        }

        // The sort is stable: br keeps the preference when the qualities tie.
        candidates.sort_by(|left, right| {
            right
                .1
                .partial_cmp(&left.1)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        for (candidate, _) in candidates {
            if let Some((path, metadata)) = precompressed_sibling(&base_path, candidate) {
                representation = Some((path, metadata, candidate));
                break;
            }
        }
    }

    let (chosen_path, metadata, mut encoding) = representation.unwrap_or_else(|| {
        (
            base_path.clone(),
            base_metadata,
            StaticEncoding::Identity,
        )
    });

    if metadata.len() > static_config.max_bytes {
        return StaticResponse::TooLarge;
    }

    let Ok(mut data) = tokio::fs::read(&chosen_path).await else {
        return StaticResponse::NotFound;
    };

    if encoding == StaticEncoding::Identity
        && static_config.compression_enabled
        && !request_headers.contains_key(RANGE)
        && (data.len() as u64) >= static_config.compression_threshold
    {
        let brotli_quality = if static_config.compression_brotli {
            brotli_quality
        } else {
            0.0
        };
        let gzip_quality = if static_config.compression_gzip {
            gzip_quality
        } else {
            0.0
        };

        if let Some(dynamic) = preferred_dynamic_encoding(brotli_quality, gzip_quality) {
            if let Some(compressed) = compress_static_data(dynamic, &data) {
                data = compressed;
                encoding = dynamic;
            }
        }
    }

    let length = data.len() as u64;
    let mime_type = get_mime_type(file_path);
    let file_name = file_path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let cache = cache_control(
        &file_name,
        cache_policy.max_age,
        cache_policy.immutable_max_age,
    );
    let etag = representation_etag(&metadata, encoding);
    let last_modified = metadata.modified().ok();
    let last_modified_header = last_modified.map(httpdate::fmt_http_date);

    // A conditional request is answered before the range: a 304 has no body.
    let not_modified = if let Some(header) = request_headers
        .get(IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
    {
        etag_matches(header, &etag)
    } else if let Some(header) = request_headers
        .get(IF_MODIFIED_SINCE)
        .and_then(|value| value.to_str().ok())
    {
        match (httpdate::parse_http_date(header), last_modified) {
            (Ok(date), Some(modified)) => {
                let date = date.duration_since(UNIX_EPOCH).map(|value| value.as_secs());
                let modified = modified.duration_since(UNIX_EPOCH).map(|value| value.as_secs());

                match (date, modified) {
                    (Ok(date), Ok(modified)) => modified <= date,
                    _ => false,
                }
            }
            _ => false,
        }
    } else {
        false
    };

    if not_modified {
        let mut builder = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(ETAG, etag);

        if let Some(last_modified) = &last_modified_header {
            builder = builder.header(LAST_MODIFIED, last_modified);
        }

        if let Some(content_encoding) = encoding.header_value() {
            builder = builder.header(CONTENT_ENCODING, content_encoding);
        }

        if vary_enabled {
            builder = builder.header(VARY, "Accept-Encoding");
        }

        builder = builder.header("cache-control", cache);
        builder = cors.apply(builder);
        builder = apply_security_headers(builder, security_headers);

        return match builder.body(Full::new(Bytes::new())) {
            Ok(response) => StaticResponse::Found(response),
            Err(_) => StaticResponse::NotFound,
        };
    }

    let range = request_headers
        .get(RANGE)
        .and_then(|value| value.to_str().ok())
        .map(|header| {
            let allowed = request_headers
                .get(IF_RANGE)
                .and_then(|value| value.to_str().ok())
                .map(|if_range| if_range_matches(if_range, &etag, last_modified))
                .unwrap_or(true);

            if allowed {
                parse_byte_range(header, length)
            } else {
                ByteRange::Full
            }
        })
        .unwrap_or(ByteRange::Full);

    if matches!(range, ByteRange::Unsatisfiable) {
        let mut response = json_error_response(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "The requested byte range cannot be satisfied.",
            Some(request_path),
            cors,
            security_headers,
        );
        response.headers_mut().insert(
            CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes */{}", length)).unwrap(),
        );
        response
            .headers_mut()
            .insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));

        if vary_enabled {
            response
                .headers_mut()
                .append(VARY, HeaderValue::from_static("Accept-Encoding"));
        }

        return StaticResponse::Found(response);
    }

    let mut builder = Response::builder()
        .header("content-type", mime_type)
        .header("cache-control", cache)
        .header(ETAG, etag)
        .header(ACCEPT_RANGES, "bytes");

    if let Some(content_encoding) = encoding.header_value() {
        builder = builder.header(CONTENT_ENCODING, content_encoding);
    }

    if vary_enabled {
        builder = builder.header(VARY, "Accept-Encoding");
    }

    if let Some(last_modified) = &last_modified_header {
        builder = builder.header(LAST_MODIFIED, last_modified);
    }

    let (status, body) = match range {
        ByteRange::Partial(start, end) => {
            builder = builder.header(
                CONTENT_RANGE,
                format!("bytes {}-{}/{}", start, end, length),
            );

            let start = start as usize;
            let end = end as usize;

            (
                StatusCode::PARTIAL_CONTENT,
                Bytes::copy_from_slice(&data[start..=end]),
            )
        }
        _ => (StatusCode::OK, Bytes::from(data)),
    };

    builder = builder.status(status);
    builder = cors.apply(builder);
    builder = apply_security_headers(builder, security_headers);

    match builder.body(Full::new(body)) {
        Ok(response) => StaticResponse::Found(response),
        Err(_) => StaticResponse::NotFound,
    }
}

/**
 * Builds the answer of a static file that exceeds the configured limit.
 */
fn static_file_too_large_response(
    path: &str,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
) -> Response<Full<Bytes>> {
    json_error_response(
        StatusCode::PAYLOAD_TOO_LARGE,
        "The requested file exceeds the maximum size allowed.",
        Some(path),
        cors,
        security_headers,
    )
}

/**
 * Builds the identity of the client for the rate limiter.
 *
 * The first configured header that is present identifies the client. The value is
 * hashed, so the raw credential is never stored and the size of the key is bounded
 * no matter how long the header is.
 */
fn identify_client(headers: &hyper::HeaderMap, key_by: &[String]) -> Option<String> {
    for header in key_by {
        let Some(value) = headers.get(header.as_str()).and_then(|value| value.to_str().ok()) else {
            continue;
        };

        if value.is_empty() {
            continue;
        }

        let digest = Sha256::digest(value.as_bytes());
        return Some(format!("{}:{}", header, hex_encode(&digest)));
    }

    None
}

/**
 * Encodes a digest as an hexadecimal string.
 */
fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);

    for byte in bytes {
        out.push(char::from_digit((byte >> 4) as u32, 16).unwrap_or('0'));
        out.push(char::from_digit((byte & 0x0f) as u32, 16).unwrap_or('0'));
    }

    out
}

/**
 * Context shared by the responses built by the proxy helpers.
 */
struct ResponseContext {
    path: String,
    cors: CorsContext,
    security_headers: SecurityHeadersConfig,
    proxy_headers: bool,
    tls: crate::tls::TlsConfig,
}

/**
 * Generates or sanitizes the `X-Request-Id` of a request.
 *
 * Only a conservative set of characters is accepted so the value is safe in
 * logs and headers; empty or fully invalid values are replaced by a generated id.
 */
fn resolve_request_id(headers: &hyper::HeaderMap) -> String {
    if let Some(value) = headers
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
    {
        let sanitized: String = value
            .chars()
            .filter(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-')
            })
            .take(128)
            .collect();

        if !sanitized.is_empty() {
            return sanitized;
        }
    }

    static REQUEST_ID_COUNTER: AtomicU64 = AtomicU64::new(0);

    let counter = REQUEST_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);

    format!("{}-{}-{}", std::process::id(), millis, counter)
}

/**
 * Writes one access log line to stderr.
 */
fn log_access(
    method: &str,
    path: &str,
    status: u16,
    elapsed: Duration,
    request_id: Option<&str>,
) {
    match request_id {
        Some(id) => eprintln!(
            "{} {} {} {:.2}ms request_id={}",
            method,
            path,
            status,
            elapsed.as_secs_f64() * 1000.0,
            id
        ),
        None => eprintln!(
            "{} {} {} {:.2}ms",
            method,
            path,
            status,
            elapsed.as_secs_f64() * 1000.0
        ),
    }
}

/**
 * Maps a failed JavaScript hook call to an HTTP response.
 */
fn hook_error_response(
    error: HookError,
    label: &str,
    path: &str,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
) -> Response<Full<Bytes>> {
    match error {
        HookError::Timeout => {
            eprintln!("[server] The {} hook timed out while serving {}", label, path);
            json_error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "A required service timed out while processing the request.",
                Some(path),
                cors,
                security_headers,
            )
        }
        HookError::Status(status, message) => {
            let status = StatusCode::from_u16(status)
                .ok()
                .filter(|status| !status.is_informational() && !status.is_success())
                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            json_error_response(status, &message, Some(path), cors, security_headers)
        }
        HookError::Failed(message) | HookError::Unavailable(message) => {
            eprintln!(
                "[server] The {} hook failed while serving {}: {}",
                label, path, message
            );
            json_error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "An internal server error occurred.",
                Some(path),
                cors,
                security_headers,
            )
        }
    }
}

/**
 * Reports an invalid value returned by a hook without leaking details to the client.
 */
fn invalid_hook_result_response(
    label: &str,
    path: &str,
    message: &str,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
) -> Response<Full<Bytes>> {
    eprintln!(
        "[server] The {} hook returned an invalid result while serving {}: {}",
        label, path, message
    );
    json_error_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        "An internal server error occurred.",
        Some(path),
        cors,
        security_headers,
    )
}

/**
 * Invokes `security.auth.provider` and validates its answer.
 */
#[allow(clippy::result_large_err)]
async fn invoke_auth_provider(
    hooks: &HookRuntime,
    timeout: Duration,
    payload: Value,
    path: &str,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
) -> Result<Option<AuthUser>, Response<Full<Bytes>>> {
    let value = hooks
        .invoke("auth.provider", payload, timeout)
        .await
        .map_err(|error| {
            hook_error_response(error, "authentication provider", path, cors, security_headers)
        })?;

    let user = validate_session_user(&value).map_err(|message| {
        invalid_hook_result_response(
            "authentication provider",
            path,
            &message,
            cors,
            security_headers,
        )
    })?;

    Ok(user.map(|user| AuthUser {
        name: user.name,
        permissions: user.permissions,
        authenticated: true,
    }))
}

/**
 * Refreshes (or revokes) an identity with `security.auth.resolveUser`.
 */
#[allow(clippy::result_large_err)]
async fn apply_resolve_user(
    hooks: &HookRuntime,
    timeout: Duration,
    user: AuthUser,
    source: &str,
    path: &str,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
) -> Result<AuthUser, Response<Full<Bytes>>> {
    let payload = json!({
        "user": {
            "name": user.name,
            "permissions": user.permissions,
        },
        "source": source,
    });

    let value = hooks
        .invoke("auth.resolveUser", payload, timeout)
        .await
        .map_err(|error| {
            hook_error_response(
                error,
                "authentication resolveUser",
                path,
                cors,
                security_headers,
            )
        })?;

    let resolved = validate_session_user(&value).map_err(|message| {
        invalid_hook_result_response(
            "authentication resolveUser",
            path,
            &message,
            cors,
            security_headers,
        )
    })?;

    match resolved {
        Some(user) => Ok(AuthUser {
            name: user.name,
            permissions: user.permissions,
            authenticated: true,
        }),
        None => Err(json_error_response(
            StatusCode::UNAUTHORIZED,
            "The credential is not valid.",
            Some(path),
            cors,
            security_headers,
        )),
    }
}

/**
 * Resolves the identity of a request from the credentials, the session or the
 * anonymous policy. The second value of the answer tells whether a header
 * credential authenticated the request (those requests are exempt from CSRF).
 */
#[allow(clippy::too_many_arguments)]
#[allow(clippy::result_large_err)]
async fn resolve_identity(
    headers: &HeaderMap,
    session_user: Option<SessionUser>,
    route_is_public: bool,
    auth: &AuthConfig,
    hooks: &HookRuntime,
    path: &str,
    cors: &CorsContext,
    security_headers: &SecurityHeadersConfig,
) -> Result<(AuthUser, bool), Response<Full<Bytes>>> {
    let unauthorized = |message: &str| {
        json_error_response(
            StatusCode::UNAUTHORIZED,
            message,
            Some(path),
            cors,
            security_headers,
        )
    };

    if !auth.enabled {
        let user = match session_user {
            Some(user) => {
                let user = AuthUser {
                    name: user.name,
                    permissions: user.permissions,
                    authenticated: true,
                };

                if auth.resolve_user {
                    apply_resolve_user(
                        hooks,
                        auth.hook_timeout,
                        user,
                        "session",
                        path,
                        cors,
                        security_headers,
                    )
                    .await?
                } else {
                    user
                }
            }
            None => AuthUser::default(),
        };

        return Ok((user, false));
    }

    let (mut user, source, from_header) =
        if let Some(credential) = extract_header_credential(headers) {
            match credential {
                HeaderCredential::ApiKey(key) => {
                    if let Some(user) = auth.verify_api_key(&key) {
                        (user, "apiKey", true)
                    } else if auth.provider {
                        let user = invoke_auth_provider(
                            hooks,
                            auth.hook_timeout,
                            json!({ "type": "apiKey", "apiKey": key }),
                            path,
                            cors,
                            security_headers,
                        )
                        .await?;

                        match user {
                            Some(user) => (user, "apiKey", true),
                            None => return Err(unauthorized("The credential is not valid.")),
                        }
                    } else {
                        return Err(unauthorized("The credential is not valid."));
                    }
                }
                HeaderCredential::Bearer {
                    token,
                    jwt_shaped: true,
                } => match auth.verify_jwt(&token) {
                    Ok(user) => (user, "jwt", true),
                    Err(AuthError::Expired) => {
                        return Err(unauthorized("The credential has expired."));
                    }
                    Err(AuthError::Invalid) => {
                        return Err(unauthorized("The credential is not valid."));
                    }
                },
                HeaderCredential::Bearer {
                    token,
                    jwt_shaped: false,
                } => {
                    if auth.provider {
                        let user = invoke_auth_provider(
                            hooks,
                            auth.hook_timeout,
                            json!({ "type": "bearer", "token": token }),
                            path,
                            cors,
                            security_headers,
                        )
                        .await?;

                        match user {
                            Some(user) => (user, "bearer", true),
                            None => return Err(unauthorized("The credential is not valid.")),
                        }
                    } else {
                        return Err(unauthorized("The credential is not valid."));
                    }
                }
            }
        } else if let Some(session_user) = session_user {
            (
                AuthUser {
                    name: session_user.name,
                    permissions: session_user.permissions,
                    authenticated: true,
                },
                "session",
                false,
            )
        } else if route_is_public || auth.allow_anonymous {
            (AuthUser::default(), "", false)
        } else {
            return Err(unauthorized("Authentication is required."));
        };

    if auth.resolve_user && !source.is_empty() {
        user = apply_resolve_user(
            hooks,
            auth.hook_timeout,
            user,
            source,
            path,
            cors,
            security_headers,
        )
        .await?;
    }

    Ok((user, from_header))
}

/**
 * Extracts the lowercase media type of a `Content-Type` header value.
 */
fn content_type_media_type(value: &str) -> String {
    value
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

/**
 * Parses a `multipart/form-data` request body with the configured size limits.
 */
async fn parse_multipart_body(
    content_type: &str,
    raw_body: Bytes,
    max_body_size: usize,
) -> Result<JsMultipart, String> {
    let boundary =
        multer::parse_boundary(content_type).map_err(|err| format!("invalid boundary: {}", err))?;
    let limit = max_body_size as u64;
    let constraints = Constraints::new().size_limit(
        SizeLimit::new()
            .whole_stream(limit)
            .per_field(limit),
    );
    let body_stream = stream::once(async move { Ok::<Bytes, Infallible>(raw_body) });
    let mut multipart = Multipart::with_constraints(body_stream, boundary, constraints);

    let mut fields = Vec::new();
    let mut files = Vec::new();

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|err| format!("invalid field: {}", err))?
    {
        let name = field.name().unwrap_or_default().to_string();
        let file_name = field.file_name().map(str::to_string);
        let field_content_type = field.content_type().map(|value| value.to_string());
        let data = field
            .bytes()
            .await
            .map_err(|err| format!("invalid field body: {}", err))?;

        match file_name {
            Some(filename) => {
                let size = data.len() as u32;
                files.push(JsMultipartFile {
                    field: name,
                    filename,
                    content_type: field_content_type,
                    data: Buffer::from(data.to_vec()),
                    size,
                });
            }
            None => {
                fields.push(JsMultipartField {
                    name,
                    value: String::from_utf8_lossy(&data).into_owned(),
                });
            }
        }
    }

    Ok(JsMultipart { fields, files })
}

/**
 * Reads the CSRF token from the body field of a parsed request.
 */
fn extract_csrf_body_field(
    content_type: &str,
    raw_body: &str,
    multipart: Option<&JsMultipart>,
    field: &str,
) -> Option<String> {
    let media_type = content_type_media_type(content_type);

    if media_type == "application/json" || media_type.ends_with("+json") {
        let value: Value = serde_json::from_str(raw_body).ok()?;
        return value.get(field)?.as_str().map(str::to_string);
    }

    if media_type == "application/x-www-form-urlencoded" {
        return parse_query(raw_body).get(field).cloned();
    }

    if media_type == "multipart/form-data" {
        return multipart
            .and_then(|payload| payload.fields.iter().find(|item| item.name == field))
            .map(|item| item.value.clone());
    }

    None
}

/**
 * Compares two CSRF tokens in constant time.
 */
fn csrf_tokens_match(provided: &str, expected: &str) -> bool {
    !provided.is_empty()
        && !expected.is_empty()
        && bool::from(provided.as_bytes().ct_eq(expected.as_bytes()))
}

/**
 * Persists the session update emitted by JavaScript and returns the session
 * cookie that must be attached to the response.
 */
#[allow(clippy::too_many_arguments)]
#[allow(clippy::result_large_err)]
async fn persist_session_update(
    serialized: &str,
    loaded: Option<&SessionEntry>,
    sec: &SecurityConfig,
    hooks: &HookRuntime,
    sessions: &SessionStore,
    now_ms: u64,
    path: &str,
    cors: &CorsContext,
) -> Result<Option<String>, Response<Full<Bytes>>> {
    let change = match parse_session_update(serialized, loaded, sec.session.max_age_ms, now_ms) {
        Ok(change) => change,
        Err(message) => {
            return Err(invalid_hook_result_response(
                "session update",
                path,
                &message,
                cors,
                &sec.headers,
            ));
        }
    };

    if let Some(destroy_id) = &change.destroy_id {
        if sec.session.external_store {
            if let Err(error) = hooks
                .invoke(
                    "session.destroy",
                    json!({ "id": destroy_id }),
                    sec.session.store_timeout,
                )
                .await
            {
                return Err(hook_error_response(
                    error,
                    "session store destroy",
                    path,
                    cors,
                    &sec.headers,
                ));
            }
        } else {
            sessions.destroy(destroy_id);
        }
    }

    let mut saved = None;

    if let Some(entry) = change.save {
        if sec.session.external_store {
            if let Err(error) = hooks
                .invoke(
                    "session.save",
                    session_save_payload(&entry),
                    sec.session.store_timeout,
                )
                .await
            {
                return Err(hook_error_response(
                    error,
                    "session store save",
                    path,
                    cors,
                    &sec.headers,
                ));
            }
        } else {
            sessions.save(entry.clone(), now_ms);
        }

        saved = Some(entry);
    }

    if change.set_cookie {
        return Ok(saved.as_ref().map(|entry| {
            session_set_cookie(&sec.session, &entry.id, entry.expires_at, now_ms)
        }));
    }

    if change.clear_cookie {
        return Ok(Some(session_clear_cookie(&sec.session)));
    }

    Ok(None)
}

/**
 * Builds the transient session used before a request touches the session.
 */
fn new_session_entry(sec: &SecurityConfig, now_ms: u64) -> SessionEntry {
    SessionEntry {
        id: random_token(),
        data: Map::new(),
        user: None,
        csrf_token: Some(random_token()),
        expires_at: now_ms + sec.session.max_age_ms,
        created_at: now_ms,
    }
}

/**
 * Forwards a request to the upstream server of a proxy route.
 */
async fn forward_to_upstream(
    upstream: proxy::Upstream,
    parts: hyper::http::request::Parts,
    body: Bytes,
    context: ResponseContext,
    client_ip: IpAddr,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    match proxy::forward(
        &upstream,
        &parts.method,
        &parts.uri,
        &parts.headers,
        body,
        proxy::ForwardOptions {
            tls: &context.tls,
            client_ip: Some(client_ip),
            proxy_headers: context.proxy_headers,
            proto: "http",
        },
    )
    .await
    {
        Ok(response) => Ok(response),
        Err(err) => {
            eprintln!("[server] The proxy request failed: {}", err);
            Ok(json_error_response(
                StatusCode::BAD_GATEWAY,
                "The upstream server is not available.",
                Some(&context.path),
                &context.cors,
                &context.security_headers,
            ))
        }
    }
}

/**
 * Options of the HTTP engine.
 */
pub struct ServerOptions {
    pub security: Arc<SecurityConfig>,
    pub proxy_routes: Arc<Vec<ProxyRoute>>,
    pub spa_fallback: Option<String>,
    pub clean_urls: bool,
    pub cache_max_age: u32,
    pub cache_immutable_max_age: u32,
    pub static_config: StaticConfig,
    pub hooks: Arc<HookRuntime>,
    pub sessions: Arc<SessionStore>,
}

/**
 * Control handle of a running server.
 */
pub struct ServerHandle {
    /// Connections accepted and not finished yet.
    pub active: Arc<AtomicUsize>,
    /// Notifies the accept loop and every connection that they must stop.
    pub shutdown: watch::Sender<bool>,
}

/**
 * Boots the multithreaded Tokio/Hyper HTTP engine with rate-limiting, size guards, and CORS fast-path.
 *
 * Returns the port that was actually bound, which differs from the requested one
 * when the caller asks for the port `0`.
 */
pub async fn start_server(
    addr: SocketAddr,
    router: Arc<RwLock<MethodRouter>>,
    pending_requests: Arc<Mutex<HashMap<u32, oneshot::Sender<JsResponse>>>>,
    next_request_id: Arc<AtomicU32>,
    options: ServerOptions,
) -> std::io::Result<(u16, ServerHandle)> {
    let security = options.security;
    let proxy_routes = options.proxy_routes;
    let spa_fallback = options.spa_fallback;
    let clean_urls = options.clean_urls;
    let cache_max_age = options.cache_max_age;
    let cache_immutable_max_age = options.cache_immutable_max_age;
    let static_config = options.static_config;
    let hooks = options.hooks;
    let sessions = options.sessions;
    let listener = TcpListener::bind(addr).await?;
    let bound_port = listener.local_addr()?.port();
    let rate_limiter = Arc::new(RateLimiter::new(
        security.rate_limit_max,
        security.rate_limit_window,
    ));
    let active = Arc::new(AtomicUsize::new(0));
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let active_ref = active.clone();

    tokio::spawn(async move {
        loop {
            if *shutdown_rx.borrow() {
                break;
            }

            let accepted = tokio::select! {
                _ = shutdown_rx.changed() => break,
                accepted = listener.accept() => accepted,
            };

            let (stream, peer_addr) = match accepted {
                Ok(conn) => conn,
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    continue;
                }
            };

            active_ref.fetch_add(1, Ordering::SeqCst);

            // Interim (1xx) responses are queued here and flushed by the IO wrapper
            // right before hyper encodes the final response.
            let interim_queue: InterimQueue = Arc::new(Mutex::new(Vec::new()));

            let io = InterimIo::new(TokioIo::new(stream), interim_queue.clone());
            let router_ref = router.clone();
            let pending_ref = pending_requests.clone();
            let next_id_ref = next_request_id.clone();
            let security_ref = security.clone();
            let limiter_ref = rate_limiter.clone();
            let proxy_ref = proxy_routes.clone();
            let spa_ref = spa_fallback.clone();
            let clean_urls_ref = clean_urls;
            let static_config_ref = static_config.clone();
            let hooks_ref = hooks.clone();
            let sessions_ref = sessions.clone();
            let peer_ip: IpAddr = peer_addr.ip();
            let mut connection_shutdown = shutdown_rx.clone();
            let connection_active = active_ref.clone();

            tokio::task::spawn(async move {
                let service = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let router = router_ref.clone();
                    let pending = pending_ref.clone();
                    let next_id = next_id_ref.clone();
                    let sec = security_ref.clone();
                    let limiter = limiter_ref.clone();
                    let interim_queue = interim_queue.clone();
                    let proxy_routes = proxy_ref.clone();
                    let spa_fallback = spa_ref.clone();
                    let clean_urls = clean_urls_ref;
                    let static_config = static_config_ref.clone();
                    let hooks = hooks_ref.clone();
                    let sessions = sessions_ref.clone();

                    async move {
                        let path = req.uri().path().to_string();
                        let method = req.method().to_string();
                        let started = Instant::now();
                        let request_log_id = if sec.request_id {
                            Some(resolve_request_id(req.headers()))
                        } else {
                            None
                        };

                        let response_result = async {
                        let (cors, static_routes) = {
                            let r = router.read().unwrap_or_else(|e| e.into_inner());
                            (
                                CorsContext {
                                    config: r.cors(),
                                    origin: req
                                        .headers()
                                        .get(ORIGIN)
                                        .and_then(|value| value.to_str().ok())
                                        .map(|value| value.to_string()),
                                },
                                r.get_static_routes(),
                            )
                        };

                        // The peer is only trusted when it is a known proxy: the address
                        // used by the rate limiter and the handlers is the one of the real
                        // client.
                        let client_ip = resolve_client_ip(peer_ip, req.headers(), &sec.trust_proxy);

                        // The allow and deny rules are applied before any other
                        // processing, so a rejected IP cannot reach routes, static
                        // files, the proxy or the SPA fallback.
                        if !sec.is_ip_allowed(&client_ip) {
                            return Ok::<_, hyper::Error>(json_error_response(
                                StatusCode::FORBIDDEN,
                                "The client IP address is not allowed to access this server.",
                                Some(&path),
                                &cors,
                                &sec.headers,
                            ));
                        }

                        // The client is identified by the first configured header that is
                        // present (an API key, for instance) or, when there is none, by its
                        // IP address. The identity is hashed so the raw credential is
                        // never kept in memory and the size of the key stays bounded.
                        let rate_limit_key = match identify_client(req.headers(), &sec.rate_limit_key_by) {
                            Some(identity) => identity,
                            None => format!("ip:{}", client_ip),
                        };

                        if sec.enable_rate_limit && !limiter.check(rate_limit_key) {
                            let retry_after = sec.rate_limit_window.as_secs().max(1);
                            let mut builder = Response::builder()
                                .status(StatusCode::TOO_MANY_REQUESTS)
                                .header("content-type", "application/json")
                                .header("retry-after", retry_after.to_string());

                            builder = cors.apply(builder);
                            builder = apply_security_headers(builder, &sec.headers);

                            return Ok::<_, hyper::Error>(builder
                                .body(Full::new(Bytes::from(json_error_body(
                                    StatusCode::TOO_MANY_REQUESTS,
                                    "Too many requests, please retry later.",
                                    None,
                                ))))
                                .unwrap());
                        }

                        // A preflight is only a real preflight when it asks about a
                        // method: a bare OPTIONS request still reaches the routes.
                        let is_preflight = cors.is_enabled()
                            && method == "OPTIONS"
                            && cors.origin.is_some()
                            && req.headers().contains_key(ACCESS_CONTROL_REQUEST_METHOD);

                        if is_preflight {
                            let mut builder = Response::builder().status(StatusCode::NO_CONTENT);

                            if let Some(origin) = cors.config.allowed_origin(cors.origin.as_deref()) {
                                builder = builder
                                    .header(ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone())
                                    .header(
                                        ACCESS_CONTROL_ALLOW_METHODS,
                                        cors.config.methods_header(),
                                    )
                                    .header(
                                        ACCESS_CONTROL_ALLOW_HEADERS,
                                        cors.config.headers_header(),
                                    )
                                    .header(
                                        ACCESS_CONTROL_MAX_AGE,
                                        cors.config.max_age_header().to_string(),
                                    );

                                if origin != "*" {
                                    builder = builder.header(VARY, "Origin");
                                }

                                if cors.config.credentials {
                                    builder = builder.header(ACCESS_CONTROL_ALLOW_CREDENTIALS, "true");
                                }
                            }

                            builder = apply_security_headers(builder, &sec.headers);
                            return Ok::<_, hyper::Error>(
                                builder.body(Full::new(Bytes::new())).unwrap(),
                            );
                        }

                        // The route is matched before the credentials are checked: a
                        // public route accepts an anonymous request, while a protected
                        // one keeps rejecting it.
                        let route_match = {
                            let r = router.read().unwrap_or_else(|e| e.into_inner());
                            r.match_route(&method, &path)
                        };

                        let route_is_public = match &route_match {
                            RouteMatch::Found(_, _, auth) => auth.public,
                            _ => false,
                        };

                        // Cookies are parsed once so they can feed the session, the
                        // CSRF validation and the JavaScript context.
                        let cookies = parse_cookies(req.headers());
                        let now_ms = now_millis();

                        // The session is loaded (or started as a transient one) when
                        // the session layer is enabled. It is only persisted after the
                        // handler explicitly updates it.
                        let loaded_session: Option<SessionEntry> = if sec.session.enabled {
                            let cookie_token = cookies
                                .get(&sec.session.name)
                                .map(|value| value.as_str())
                                .filter(|token| is_valid_token(token));

                            match cookie_token {
                                Some(token) if sec.session.external_store => {
                                    match hooks
                                        .invoke(
                                            "session.load",
                                            json!({ "id": token }),
                                            sec.session.store_timeout,
                                        )
                                        .await
                                    {
                                        Ok(value) => match parse_external_session(
                                            value, token, now_ms,
                                        ) {
                                            Ok(entry) => entry,
                                            Err(message) => {
                                                return Ok::<_, hyper::Error>(
                                                    invalid_hook_result_response(
                                                        "session store load",
                                                        &path,
                                                        &message,
                                                        &cors,
                                                        &sec.headers,
                                                    ),
                                                );
                                            }
                                        },
                                        Err(error) => {
                                            return Ok::<_, hyper::Error>(hook_error_response(
                                                error,
                                                "session store load",
                                                &path,
                                                &cors,
                                                &sec.headers,
                                            ));
                                        }
                                    }
                                }
                                Some(token) => sessions.load(token, now_ms),
                                None => None,
                            }
                        } else {
                            None
                        };

                        let session_entry = if sec.session.enabled {
                            Some(
                                loaded_session
                                    .clone()
                                    .unwrap_or_else(|| new_session_entry(&sec, now_ms)),
                            )
                        } else {
                            None
                        };

                        // The identity of the client is resolved before the request is
                        // consumed, so the handlers can use it and the permissions of the
                        // route can be checked.
                        let session_user = session_entry
                            .as_ref()
                            .and_then(|entry| entry.user.clone());

                        let (user, authenticated_by_header) = match resolve_identity(
                            req.headers(),
                            session_user,
                            route_is_public,
                            &sec.auth,
                            &hooks,
                            &path,
                            &cors,
                            &sec.headers,
                        )
                        .await
                        {
                            Ok(identity) => identity,
                            Err(response) => return Ok::<_, hyper::Error>(response),
                        };

                        // A protocol upgrade (WebSocket) is handled before the body is
                        // consumed, because the connection is handed over to the tunnel.
                        if proxy::is_upgrade_request(req.headers()) {
                            let mut request = req;

                            let Some(route) = proxy::match_route(&proxy_routes, &path) else {
                                return Ok::<_, hyper::Error>(json_error_response(
                                    StatusCode::NOT_IMPLEMENTED,
                                    "This server does not handle WebSocket connections.",
                                    Some(&path),
                                    &cors,
                                    &sec.headers,
                                ));
                            };

                            let upstream = route.upstream.clone();
                            let method = request.method().clone();
                            let uri = proxy::apply_rewrite(route, request.uri());
                            let headers = request.headers().clone();

                            let handshake = proxy::handshake(
                                &upstream,
                                &method,
                                &uri,
                                &headers,
                                proxy::ForwardOptions {
                                    tls: &sec.tls,
                                    client_ip: Some(client_ip),
                                    proxy_headers: sec.proxy_headers,
                                    proto: "http",
                                },
                            )
                            .await;

                            let (stream, buffer, head_end) = match handshake {
                                Ok(result) => result,
                                Err(err) => {
                                    eprintln!("[server] The upgrade failed: {}", err);
                                    return Ok::<_, hyper::Error>(json_error_response(
                                        StatusCode::BAD_GATEWAY,
                                        "Cannot connect to the upstream server.",
                                        Some(&path),
                                        &cors,
                                        &sec.headers,
                                    ));
                                }
                            };

                            let head = &buffer[..head_end];
                            let leftover = buffer[head_end..].to_vec();

                            let (status, upstream_headers) = match proxy::parse_head(head) {
                                Ok(result) => result,
                                Err(err) => {
                                    eprintln!("[server] Invalid upgrade response: {}", err);
                                    return Ok::<_, hyper::Error>(json_error_response(
                                        StatusCode::BAD_GATEWAY,
                                        "The upstream returned an invalid upgrade response.",
                                        Some(&path),
                                        &cors,
                                        &sec.headers,
                                    ));
                                }
                            };

                            let mut builder = Response::builder().status(status);
                            for (name, value) in upstream_headers.iter() {
                                builder = builder.header(name, value);
                            }

                            if status == StatusCode::SWITCHING_PROTOCOLS {
                                let response = builder.body(Full::new(Bytes::new())).unwrap();

                                // The request is kept alive until the tunnel finishes, so the
                                // connection is not released while it is in use.
                                tokio::spawn(async move {
                                    match hyper::upgrade::on(&mut request).await {
                                        Ok(upgraded) => {
                                            let client = TokioIo::new(upgraded);
                                            let _ = proxy::tunnel(client, stream, leftover).await;
                                        }
                                        Err(err) => {
                                            eprintln!("[server] The upgrade failed: {}", err);
                                        }
                                    }
                                });

                                return Ok::<_, hyper::Error>(response);
                            }

                            // The upstream refused the upgrade: its response is forwarded
                            // as it is, including the body.
                            let mut stream = stream;
                            let body = match proxy::read_body(
                                &mut stream,
                                &leftover,
                                &upstream_headers,
                                proxy::MAX_RESPONSE_SIZE,
                            )
                            .await
                            {
                                Ok(body) => body,
                                Err(err) => {
                                    eprintln!("[server] The upgrade response failed: {}", err);
                                    return Ok::<_, hyper::Error>(json_error_response(
                                        StatusCode::BAD_GATEWAY,
                                        "The upstream returned an invalid upgrade response.",
                                        Some(&path),
                                        &cors,
                                        &sec.headers,
                                    ));
                                }
                            };

                            return Ok::<_, hyper::Error>(
                                builder.body(Full::new(Bytes::from(body))).unwrap(),
                            );
                        }
                        let query: HashMap<String, String> = req
                            .uri()
                            .query()
                            .map(parse_query)
                            .unwrap_or_default();
                        let query_all = req.uri().query().map(parse_query_multi);

                        let headers: HashMap<String, String> = req
                            .headers()
                            .iter()
                            .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
                            .collect();
                        let content_type = headers.get("content-type").cloned().unwrap_or_default();
                        let raw_query = req.uri().query().map(|value| value.to_string());

                        let (parts, incoming_body) = req.into_parts();

                        let limited_body = Limited::new(incoming_body, sec.max_body_size);
                        let body_bytes = match limited_body.collect().await {
                            Ok(collected) => Some(collected.to_bytes()),
                            Err(_) => {
                                return Ok::<_, hyper::Error>(json_error_response(
                                    StatusCode::PAYLOAD_TOO_LARGE,
                                    "The request payload exceeds the maximum size allowed.",
                                    Some(&path),
                                    &cors,
                                    &sec.headers,
                                ));
                            }
                        };

                        let raw_body = body_bytes.unwrap_or_default();
                        let body = String::from_utf8(raw_body.to_vec()).ok();

                        match route_match {
                            RouteMatch::NotFound => {
                                // Traversal attempts and dotfiles are rejected before the
                                // static files, the proxy and the SPA fallback: an encoded
                                // dotfile must not be served by any of them.
                                if !is_public_asset_path(&path) {
                                    return Ok::<_, hyper::Error>(json_error_response(
                                        StatusCode::NOT_FOUND,
                                        "The requested resource could not be found on this server.",
                                        Some(&path),
                                        &cors,
                                        &sec.headers,
                                    ));
                                }

                                // The static files are served before the proxy, so the built
                                // assets take precedence over the development server.
                                let matched_mount = match_static_mount(&path, &static_routes);

                                if (method == "GET" || method == "HEAD")
                                    && matched_mount.is_some()
                                {
                                    if let Some(resolution) = resolve_static_request(
                                        &path,
                                        raw_query.as_deref(),
                                        &method,
                                        &static_routes,
                                        clean_urls,
                                    ) {
                                        match resolution {
                                            StaticResolution::Redirect(location) => {
                                                return Ok::<_, hyper::Error>(
                                                    clean_redirect_response(
                                                        &location,
                                                        &cors,
                                                        &sec.headers,
                                                    ),
                                                );
                                            }
                                            StaticResolution::File(file_path) => {
                                                match build_static_response(
                                                    &file_path,
                                                    &path,
                                                    &parts.headers,
                                                    &cors,
                                                    &sec.headers,
                                                    StaticCachePolicy {
                                                        max_age: cache_max_age,
                                                        immutable_max_age: cache_immutable_max_age,
                                                    },
                                                    &static_config,
                                                )
                                                .await
                                                {
                                                    StaticResponse::Found(response) => {
                                                        return Ok::<_, hyper::Error>(response);
                                                    }
                                                    StaticResponse::TooLarge => {
                                                        return Ok::<_, hyper::Error>(
                                                            static_file_too_large_response(
                                                                &path,
                                                                &cors,
                                                                &sec.headers,
                                                            ),
                                                        );
                                                    }
                                                    StaticResponse::NotFound => {}
                                                }
                                            }
                                        }
                                    }
                                }

                                // The request is delegated to another server (the Vite dev
                                // server, for instance).
                                if !proxy_routes.is_empty() {
                                    if let Some(route) = proxy::match_route(&proxy_routes, &path) {
                                        let upstream = route.upstream.clone();
                                        let mut parts = parts;
                                        parts.uri = proxy::apply_rewrite(route, &parts.uri);

                                        return forward_to_upstream(
                                            upstream,
                                            parts,
                                            raw_body,
                                            ResponseContext {
                                                path: path.clone(),
                                                cors: cors.clone(),
                                                security_headers: sec.headers.clone(),
                                                proxy_headers: sec.proxy_headers,
                                                tls: sec.tls.clone(),
                                            },
                                            client_ip,
                                        )
                                        .await;
                                    }
                                }

                                // Single page applications serve their entry point so the
                                // router of the frontend can take over. Each mount owns its
                                // fallback: a path under a nested mount never falls into the
                                // entry point of another mount.
                                let spa_fallback = match matched_mount {
                                    Some(mount) => match mount.spa.as_deref() {
                                        Some("") => None,
                                        Some(path) => Some(path.to_string()),
                                        None if mount.prefix == "/" => spa_fallback,
                                        None => None,
                                    },
                                    None => spa_fallback,
                                };

                                if let Some(fallback) = &spa_fallback {
                                    if method == "GET" || method == "HEAD" {
                                        let fallback_path = PathBuf::from(fallback);

                                        match build_static_response(
                                            &fallback_path,
                                            &path,
                                            &parts.headers,
                                            &cors,
                                            &sec.headers,
                                            StaticCachePolicy {
                                                max_age: cache_max_age,
                                                immutable_max_age: cache_immutable_max_age,
                                            },
                                            &static_config,
                                        )
                                        .await
                                        {
                                            StaticResponse::Found(response) => {
                                                return Ok::<_, hyper::Error>(response);
                                            }
                                            StaticResponse::TooLarge => {
                                                return Ok::<_, hyper::Error>(
                                                    static_file_too_large_response(
                                                        &path,
                                                        &cors,
                                                        &sec.headers,
                                                    ),
                                                );
                                            }
                                            StaticResponse::NotFound => {}
                                        }
                                    }
                                }

                                Ok::<_, hyper::Error>(json_error_response(
                                    StatusCode::NOT_FOUND,
                                    "The requested resource could not be found on this server.",
                                    Some(&path),
                                    &cors,
                                    &sec.headers,
                                ))
                            }
                            RouteMatch::MethodNotAllowed(allowed) => {
                                let mut builder = Response::builder()
                                    .status(StatusCode::METHOD_NOT_ALLOWED)
                                    .header("content-type", "application/json");

                                // The RFC requires the list of the methods that would work.
                                if !allowed.is_empty() {
                                    builder = builder.header("allow", allowed.join(", "));
                                }

                                builder = cors.apply(builder);
                                builder = apply_security_headers(builder, &sec.headers);

                                Ok::<_, hyper::Error>(
                                    builder
                                        .body(Full::new(Bytes::from(json_error_body(
                                            StatusCode::METHOD_NOT_ALLOWED,
                                            "The HTTP method is not allowed for the requested resource.",
                                            Some(&path),
                                        ))))
                                        .unwrap(),
                                )
                            }
                            RouteMatch::Found(tsfn, params, route_auth) => {
                                // The identity must have the permissions the route requires.
                                if !route_auth.allows(&user) {
                                    return Ok::<_, hyper::Error>(json_error_response(
                                        StatusCode::FORBIDDEN,
                                        "The identity does not have the permissions required by this route.",
                                        Some(&path),
                                        &cors,
                                        &sec.headers,
                                    ));
                                }

                                // The multipart payload is parsed only for matched routes
                                // (the proxy receives the raw bytes untouched).
                                let mut multipart: Option<JsMultipart> = None;

                                if content_type_media_type(&content_type) == "multipart/form-data" {
                                    match parse_multipart_body(
                                        &content_type,
                                        raw_body.clone(),
                                        sec.max_body_size,
                                    )
                                    .await
                                    {
                                        Ok(parsed) => multipart = Some(parsed),
                                        Err(err) => {
                                            eprintln!(
                                                "[server] Failed to parse the multipart payload ({}): {}",
                                                path, err
                                            );
                                            return Ok::<_, hyper::Error>(json_error_response(
                                                StatusCode::BAD_REQUEST,
                                                "The multipart/form-data payload is malformed.",
                                                Some(&path),
                                                &cors,
                                                &sec.headers,
                                            ));
                                        }
                                    }
                                }

                                // CSRF protects the unsafe methods that were not
                                // authenticated by a header credential. The header takes
                                // precedence over the body field, and a present but empty
                                // header is rejected without falling back to the body.
                                if sec.csrf.enabled
                                    && route_auth.csrf
                                    && !authenticated_by_header
                                    && matches!(method.as_str(), "POST" | "PUT" | "PATCH" | "DELETE")
                                {
                                    let expected = match sec.csrf.mode {
                                        CsrfMode::Session => session_entry
                                            .as_ref()
                                            .and_then(|entry| entry.csrf_token.clone()),
                                        CsrfMode::Cookie => {
                                            cookies.get(&sec.csrf.cookie_name).cloned()
                                        }
                                    };

                                    let provided = if let Some(value) =
                                        parts.headers.get(sec.csrf.header.as_str())
                                    {
                                        value
                                            .to_str()
                                            .ok()
                                            .map(str::trim)
                                            .filter(|text| !text.is_empty())
                                            .map(str::to_string)
                                    } else {
                                        extract_csrf_body_field(
                                            &content_type,
                                            body.as_deref().unwrap_or(""),
                                            multipart.as_ref(),
                                            &sec.csrf.field,
                                        )
                                    };

                                    let valid = match (provided.as_deref(), expected.as_deref()) {
                                        (Some(provided), Some(expected)) => {
                                            csrf_tokens_match(provided, expected)
                                        }
                                        _ => false,
                                    };

                                    if !valid {
                                        return Ok::<_, hyper::Error>(json_error_response(
                                            StatusCode::FORBIDDEN,
                                            "The CSRF token is missing or invalid.",
                                            Some(&path),
                                            &cors,
                                            &sec.headers,
                                        ));
                                    }
                                }

                                let session_state = session_entry.as_ref().map(|entry| {
                                    JsSessionState {
                                        id: entry.id.clone(),
                                        is_new: loaded_session.is_none(),
                                        data: serde_json::to_string(&entry.data)
                                            .unwrap_or_else(|_| "{}".to_string()),
                                        user: entry.user.as_ref().map(|user| JsUser {
                                            name: user.name.clone(),
                                            permissions: user.permissions.clone(),
                                        }),
                                        csrf_token: entry.csrf_token.clone(),
                                    }
                                });

                                let csrf_state = if sec.csrf.enabled {
                                    Some(JsCsrfState {
                                        mode: match sec.csrf.mode {
                                            CsrfMode::Session => "session".to_string(),
                                            CsrfMode::Cookie => "cookie".to_string(),
                                        },
                                        token: match sec.csrf.mode {
                                            CsrfMode::Session => session_entry
                                                .as_ref()
                                                .and_then(|entry| entry.csrf_token.clone()),
                                            CsrfMode::Cookie => {
                                                cookies.get(&sec.csrf.cookie_name).cloned()
                                            }
                                        },
                                        cookie_name: sec.csrf.cookie_name.clone(),
                                        cookie_path: sec.csrf.cookie.path.clone(),
                                        cookie_domain: sec.csrf.cookie.domain.clone(),
                                        cookie_http_only: sec.csrf.cookie.http_only,
                                        cookie_secure: sec.csrf.cookie.secure,
                                        cookie_same_site: sec.csrf.cookie.same_site.as_str().to_string(),
                                    })
                                } else {
                                    None
                                };

                                let request_id = next_id.fetch_add(1, Ordering::Relaxed);
                                let (tx, rx) = oneshot::channel::<JsResponse>();

                                {
                                    let mut map = pending.lock().unwrap_or_else(|e| e.into_inner());
                                    map.insert(request_id, tx);
                                }

                                let js_req = JsRequest {
                                    method: method.clone(),
                                    path: path.clone(),
                                    pathname: decode_path(&path),
                                    params,
                                    query,
                                    query_all,
                                    headers,
                                    body,
                                    cookies: Some(cookies),
                                    session: session_state,
                                    csrf: csrf_state,
                                    multipart,
                                    // The identity is only attached when it comes from a
                                    // verified credential.
                                    user: if user.authenticated {
                                        Some(JsUser {
                                            name: user.name.clone(),
                                            permissions: user.permissions.clone(),
                                        })
                                    } else {
                                        None
                                    },
                                };

                                let dispatch_status = tsfn.call(
                                    JsDispatchPayload {
                                        id: request_id,
                                        request: js_req,
                                    },
                                    ThreadsafeFunctionCallMode::NonBlocking,
                                );

                                if dispatch_status != napi::Status::Ok {
                                    let mut map = pending.lock().unwrap_or_else(|e| e.into_inner());
                                    map.remove(&request_id);

                                    eprintln!(
                                        "[server] Failed to dispatch to the JavaScript handler ({} {})",
                                        method, path
                                    );

                                    return Ok::<_, hyper::Error>(json_error_response(
                                        StatusCode::INTERNAL_SERVER_ERROR,
                                        "Failed to dispatch to JavaScript handler.",
                                        Some(&path),
                                        &cors,
                                        &sec.headers,
                                    ));
                                }

                                let response_result =
                                    tokio::time::timeout(Duration::from_secs(30), rx).await;

                                match response_result {
                                    Ok(Ok(js_res)) => {
                                        // Interim (1xx) responses are queued and flushed to the
                                        // socket before the final response is encoded.
                                        if let Some(interim) = &js_res.interim {
                                            if let Some(status) = interim.status {
                                                if let Some(raw) =
                                                    serialize_interim_response(status, interim.headers.as_ref())
                                                {
                                                    if sec.access_log {
                                                        log_access(
                                                            &method,
                                                            &path,
                                                            status,
                                                            started.elapsed(),
                                                            request_log_id.as_deref(),
                                                        );
                                                    }

                                                    let mut queue = interim_queue.lock().unwrap_or_else(|e| e.into_inner());
                                                    queue.extend_from_slice(&raw);
                                                }
                                            }
                                        }

                                        // The session update is persisted before the response
                                        // is built, so a store failure can still be reported
                                        // instead of committing the handler response.
                                        let session_cookie = if sec.session.enabled {
                                            match js_res.session.as_deref() {
                                                Some(serialized) => match persist_session_update(
                                                    serialized,
                                                    loaded_session.as_ref(),
                                                    &sec,
                                                    &hooks,
                                                    &sessions,
                                                    now_ms,
                                                    &path,
                                                    &cors,
                                                )
                                                .await
                                                {
                                                    Ok(cookie) => cookie,
                                                    Err(response) => {
                                                        return Ok::<_, hyper::Error>(response);
                                                    }
                                                },
                                                None => None,
                                            }
                                        } else {
                                            None
                                        };

                                        let status_code = js_res
                                            .status
                                            .and_then(|s| StatusCode::from_u16(s).ok())
                                            // A final response can never be informational.
                                            .filter(|s| !s.is_informational())
                                            .unwrap_or(StatusCode::OK);

                                        let mut resp_builder = Response::builder().status(status_code);

                                        resp_builder = cors.apply(resp_builder);

                                        resp_builder = apply_security_headers(
                                            resp_builder,
                                            &sec.headers,
                                        );

                                        if let Some(resp_headers) = js_res.headers {
                                            for (k, v) in resp_headers {
                                                if let (Ok(h_name), Ok(h_val)) = (
                                                    HeaderName::from_bytes(k.as_bytes()),
                                                    HeaderValue::from_str(&v),
                                                ) {
                                                    resp_builder = resp_builder.header(h_name, h_val);
                                                }
                                            }
                                        }

                                        let resp_body_bytes = if let Some(bin) = js_res.binary {
                                            Bytes::copy_from_slice(bin.as_ref())
                                        } else if let Some(text) = js_res.body {
                                            Bytes::from(text)
                                        } else {
                                            Bytes::new()
                                        };

                                        let mut response = resp_builder
                                            .body(Full::new(resp_body_bytes))
                                            .unwrap_or_else(|_| {
                                                Response::builder()
                                                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                                                    .body(Full::new(Bytes::from(
                                                        "Error constructing HTTP response",
                                                    )))
                                                    .unwrap()
                                            });

                                        {
                                            let response_headers = response.headers_mut();

                                            for cookie in js_res.cookies.unwrap_or_default() {
                                                if let Ok(value) = HeaderValue::from_str(&cookie) {
                                                    response_headers.append(SET_COOKIE, value);
                                                }
                                            }

                                            if let Some(cookie) = session_cookie {
                                                if let Ok(value) = HeaderValue::from_str(&cookie) {
                                                    response_headers.append(SET_COOKIE, value);
                                                }
                                            }
                                        }

                                        Ok::<_, hyper::Error>(response)
                                    }
                                    Ok(Err(_)) => {
                                        // The handler aborted without answering: the pending
                                        // entry must be released to avoid leaking memory.
                                        let mut map = pending.lock().unwrap_or_else(|e| e.into_inner());
                                        map.remove(&request_id);

                                        eprintln!(
                                            "[server] The handler aborted without sending a response ({} {})",
                                            method, path
                                        );

                                        Ok::<_, hyper::Error>(json_error_response(
                                            StatusCode::INTERNAL_SERVER_ERROR,
                                            "Handler aborted without sending response.",
                                            Some(&path),
                                            &cors,
                                            &sec.headers,
                                        ))
                                    }
                                    Err(_) => {
                                        let mut map = pending.lock().unwrap_or_else(|e| e.into_inner());
                                        map.remove(&request_id);

                                        Ok::<_, hyper::Error>(json_error_response(
                                            StatusCode::GATEWAY_TIMEOUT,
                                            "Gateway Timeout: handler took longer than 30s.",
                                            Some(&path),
                                            &cors,
                                            &sec.headers,
                                        ))
                                    }
                                }
                            }
                        }
                        }.await;

                        match response_result {
                            Ok(mut response) => {
                                if let Some(id) = &request_log_id {
                                    if let Ok(value) = HeaderValue::from_str(id) {
                                        response.headers_mut().insert(
                                            HeaderName::from_static("x-request-id"),
                                            value,
                                        );
                                    }
                                }

                                if sec.access_log {
                                    log_access(
                                        &method,
                                        &path,
                                        response.status().as_u16(),
                                        started.elapsed(),
                                        request_log_id.as_deref(),
                                    );
                                }

                                Ok::<_, hyper::Error>(response)
                            }
                            Err(error) => Err(error),
                        }
                    }
                });

                // The connection is hardened against slowloris and header flooding.
                let mut builder = http1::Builder::new();
                builder.timer(TokioTimer::new());
                builder.header_read_timeout(HEADER_READ_TIMEOUT);
                builder.max_header_size(MAX_HEADER_SIZE);
                builder.max_headers(MAX_HEADERS);

                // The upgrades are enabled so the WebSocket tunnels can be completed.
                let connection = builder.serve_connection(io, service).with_upgrades();
                tokio::pin!(connection);

                let mut shutting_down = false;

                loop {
                    tokio::select! {
                        result = &mut connection => {
                            let _ = result;
                            break;
                        }
                        _ = connection_shutdown.wait_for(|value| *value), if !shutting_down => {
                            shutting_down = true;
                            // The in-flight request is completed and the idle keep-alive
                            // connection is closed, so `close()` does not wait for it.
                            connection.as_mut().graceful_shutdown();
                        }
                    }
                }

                connection_active.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });

    Ok((
        bound_port,
        ServerHandle {
            active,
            shutdown: shutdown_tx,
        },
    ))
}
