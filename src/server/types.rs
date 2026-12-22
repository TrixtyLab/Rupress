use napi::bindgen_prelude::Buffer;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction};
use napi_derive::napi;
use std::collections::HashMap;
use std::sync::Arc;

/**
 * Normalized HTTP request object passed to JavaScript route handlers.
 */
#[napi(object)]
#[derive(Clone, Debug)]
pub struct JsRequest {
    pub method: String,
    pub path: String,
    /// The percent-decoded path, without the query string.
    pub pathname: String,
    pub params: HashMap<String, String>,
    pub query: HashMap<String, String>,
    /// Every value of every query key, so repeated keys are not lost.
    pub query_all: Option<HashMap<String, Vec<String>>>,
    pub headers: HashMap<String, String>,
    pub body: Option<String>,
    /// Parsed `Cookie` header values (raw, first value wins).
    pub cookies: Option<HashMap<String, String>>,
    /// The session of the request, when sessions are enabled.
    pub session: Option<JsSessionState>,
    /// The CSRF state of the request, when CSRF protection is enabled.
    pub csrf: Option<JsCsrfState>,
    /// The text fields and files of a multipart request.
    pub multipart: Option<JsMultipart>,
    /// The identity of the client, when the authentication layer is enabled.
    pub user: Option<JsUser>,
}

/**
 * The state of a session exposed to JavaScript.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsSessionState {
    pub id: String,
    pub is_new: bool,
    /// The application data serialized as a JSON object.
    pub data: String,
    pub user: Option<JsUser>,
    pub csrf_token: Option<String>,
}

/**
 * The CSRF state exposed to JavaScript.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsCsrfState {
    /// `session` or `cookie`.
    pub mode: String,
    /// The token already present in the session or the cookie.
    pub token: Option<String>,
    pub cookie_name: String,
    pub cookie_path: String,
    pub cookie_domain: Option<String>,
    pub cookie_http_only: bool,
    pub cookie_secure: bool,
    pub cookie_same_site: String,
}

/**
 * A text field of a multipart request.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsMultipartField {
    pub name: String,
    pub value: String,
}

/**
 * A file uploaded through a multipart request.
 */
#[napi(object)]
#[derive(Clone)]
pub struct JsMultipartFile {
    pub field: String,
    pub filename: String,
    pub content_type: Option<String>,
    pub data: Buffer,
    pub size: u32,
}

impl std::fmt::Debug for JsMultipartFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsMultipartFile")
            .field("field", &self.field)
            .field("filename", &self.filename)
            .field("content_type", &self.content_type)
            .field("size", &self.size)
            .finish()
    }
}

/**
 * The parsed body of a multipart request.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsMultipart {
    pub fields: Vec<JsMultipartField>,
    pub files: Vec<JsMultipartFile>,
}

/**
 * Interim (1xx) response written directly to the socket before the final response.
 *
 * Hyper is unable to emit 1xx status codes as a regular response, so the engine
 * serializes them by hand and then continues with the final response.
 */
#[napi(object)]
#[derive(Clone, Default)]
pub struct JsInterimResponse {
    pub status: Option<u16>,
    pub headers: Option<HashMap<String, String>>,
}

/**
 * Response structure returned from JavaScript back to the Rust HTTP engine.
 */
#[napi(object)]
#[derive(Clone, Default)]
pub struct JsResponse {
    pub status: Option<u16>,
    pub headers: Option<HashMap<String, String>>,
    /// Independent `Set-Cookie` headers.
    pub cookies: Option<Vec<String>>,
    pub body: Option<String>,
    pub binary: Option<Buffer>,
    pub interim: Option<JsInterimResponse>,
    /// The session update serialized as JSON, when the handler changed it.
    pub session: Option<String>,
}

/**
 * Proxy route exposed by the JavaScript layer.
 */
#[napi(object)]
#[derive(Clone, Debug)]
pub struct JsProxyRoute {
    pub prefix: String,
    pub upstream: String,
    /// Replaces the matched prefix before forwarding the request.
    pub rewrite: Option<String>,
}

/**
 * Options of the CORS layer exposed to JavaScript.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsCorsOptions {
    /// Allowed origins. An empty list (or `*`) allows every origin.
    pub origins: Option<Vec<String>>,
    pub methods: Option<Vec<String>>,
    pub headers: Option<Vec<String>>,
    pub credentials: Option<bool>,
    pub max_age: Option<u32>,
}

/**
 * Payload dispatched across threads to the Node.js event loop.
 */
#[napi(object)]
#[derive(Clone)]
pub struct JsDispatchPayload {
    pub id: u32,
    pub request: JsRequest,
}

/**
 * Configuration of the TLS connections opened by the proxy.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsTlsConfig {
    /// Disables the verification of the certificate (development only).
    pub insecure: Option<bool>,
    /// Additional certificates to trust, in PEM format.
    pub ca: Option<String>,
    /// `bundled` (default), `system` or `both`.
    pub roots: Option<String>,
}

/**
 * Browser security headers configured by JavaScript.
 *
 * A missing value means the header is not sent; the JavaScript layer resolves
 * the defaults before the options reach the native layer.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsSecurityHeaders {
    pub content_security_policy: Option<String>,
    pub strict_transport_security: Option<String>,
    pub frame_options: Option<String>,
    pub referrer_policy: Option<String>,
    pub x_content_type_options: Option<String>,
    pub x_xss_protection: Option<String>,
}

/**
 * Options of the session cookie and the session store.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsSessionCookieOptions {
    pub http_only: Option<bool>,
    pub secure: Option<bool>,
    pub same_site: Option<String>,
    pub path: Option<String>,
    pub domain: Option<String>,
}

/**
 * Options of the server-side sessions.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsSessionOptions {
    pub name: String,
    pub max_age: Option<u32>,
    pub max_sessions: Option<u32>,
    /// Whether an external `session.store` hook is registered.
    pub external_store: Option<bool>,
    pub store_timeout_ms: Option<u32>,
    pub cookie: Option<JsSessionCookieOptions>,
}

/**
 * Options of the CSRF cookie.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsCsrfCookieOptions {
    pub http_only: Option<bool>,
    pub secure: Option<bool>,
    pub same_site: Option<String>,
    pub path: Option<String>,
    pub domain: Option<String>,
}

/**
 * Options of the CSRF protection.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsCsrfOptions {
    /// `session` or `cookie`.
    pub mode: String,
    pub header: String,
    pub field: String,
    pub cookie_name: String,
    pub cookie: Option<JsCsrfCookieOptions>,
}

/**
 * Security configuration options exposed to JavaScript.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsSecurityOptions {
    pub enable_rate_limit: Option<bool>,
    pub rate_limit_max: Option<u32>,
    pub rate_limit_window_secs: Option<u32>,
    /// Headers that identify the client (an API key, for instance). When one of them
    /// is present, the rate limit is applied to it instead of the IP address.
    pub rate_limit_key_by: Option<Vec<String>>,
    pub max_body_size_bytes: Option<u32>,
    pub headers: Option<JsSecurityHeaders>,
    pub auth: Option<JsAuthConfig>,
    pub session: Option<JsSessionOptions>,
    pub csrf: Option<JsCsrfOptions>,
    /// Explicitly disables the CSRF protection, even when sessions are enabled.
    pub disable_csrf: Option<bool>,
    pub tls: Option<JsTlsConfig>,
    /// `['*']` trusts every proxy; otherwise the addresses and CIDR ranges that
    /// are allowed to describe the client with `X-Forwarded-For`.
    pub trust_proxy: Option<Vec<String>>,
    /// Addresses and CIDR ranges explicitly allowed, or denied, by the server.
    pub allow_ips: Option<Vec<String>>,
    pub deny_ips: Option<Vec<String>>,
    /// Adds `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded` to the proxy
    /// requests. Default: true.
    pub proxy_headers: Option<bool>,
    /// Writes one line per response to stderr. Default: false.
    pub access_log: Option<bool>,
    /// Accepts or generates `X-Request-Id` and adds it to the response and the log.
    pub request_id: Option<bool>,
}

/**
 * Options of the static file handler resolved by JavaScript.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsStaticOptions {
    pub max_bytes: Option<u32>,
    pub precompressed: Option<bool>,
    pub compression_enabled: Option<bool>,
    pub compression_threshold: Option<u32>,
    pub compression_gzip: Option<bool>,
    pub compression_brotli: Option<bool>,
}

/**
 * Options of one static mount exposed to JavaScript.
 *
 * `spa` is the already resolved entry point file. An empty string explicitly
 * disables the fallback; `None` inherits the global fallback on the root mount.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsStaticMountOptions {
    pub spa: Option<String>,
    pub clean_urls: Option<bool>,
}

/**
 * Outcome of a graceful shutdown.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsCloseResult {
    /// Whether every connection finished before the timeout.
    pub drained: bool,
    /// Connections still active when the timeout expired.
    pub active: u32,
}

/**
 * An API key accepted by the server.
 */
#[napi(object)]
#[derive(Clone, Debug)]
pub struct JsApiKey {
    pub name: String,
    pub permissions: Option<Vec<String>>,
}

/**
 * A static public key (PEM or JWK) accepted for verifying JSON Web Tokens.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsJwtKey {
    pub kid: Option<String>,
    pub pem: Option<String>,
    pub kty: Option<String>,
    pub alg: Option<String>,
    pub crv: Option<String>,
    pub n: Option<String>,
    pub e: Option<String>,
    pub x: Option<String>,
    pub y: Option<String>,
}

/**
 * Configuration of the authentication layer.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsAuthConfig {
    pub api_keys: Option<std::collections::HashMap<String, JsApiKey>>,
    pub jwt_secret: Option<String>,
    pub jwt_issuer: Option<String>,
    pub jwt_audience: Option<String>,
    pub jwt_algorithms: Option<Vec<String>>,
    pub jwt_keys: Option<Vec<JsJwtKey>>,
    pub allow_anonymous: Option<bool>,
    /// Whether the asynchronous `provider` hook is registered.
    pub provider: Option<bool>,
    /// Whether the asynchronous `resolveUser` hook is registered.
    pub resolve_user: Option<bool>,
    pub hook_timeout_ms: Option<u32>,
}

/**
 * The identity of the client, available in the request context.
 */
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct JsUser {
    pub name: String,
    pub permissions: Vec<String>,
}

pub type HandlerTsfn = ThreadsafeFunction<JsDispatchPayload, ErrorStrategy::Fatal>;

/**
 * Payload sent to the JavaScript hook dispatcher.
 */
#[napi(object)]
#[derive(Clone)]
pub struct JsHookPayload {
    pub id: u32,
    pub kind: String,
    /// The hook arguments serialized as JSON.
    pub payload: String,
}

/**
 * Result of a JavaScript hook.
 */
#[napi(object)]
#[derive(Clone, Default)]
pub struct JsHookOutcome {
    pub ok: Option<bool>,
    /// The hook result serialized as JSON.
    pub value: Option<String>,
    pub error: Option<String>,
    /// The HTTP status chosen by an `HttpError` thrown inside the hook.
    pub status: Option<u16>,
}

pub type HookTsfn = ThreadsafeFunction<JsHookPayload, ErrorStrategy::Fatal>;

pub enum RouteMatch {
    Found(Arc<HandlerTsfn>, HashMap<String, String>, crate::auth::RouteAuth),
    /// The path exists but not with this method. It carries the methods that would work.
    MethodNotAllowed(Vec<String>),
    NotFound,
}
