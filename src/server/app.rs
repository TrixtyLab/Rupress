use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;

use crate::auth::{parse_jwt_key, ApiKey, AuthConfig, RouteAuth};
use crate::hooks::HookRuntime;
use crate::proxy::{parse_upstream, ProxyRoute};
use crate::router::{CorsConfig, MethodRouter};
use crate::security::{parse_ip_rules, SecurityConfig, SecurityHeadersConfig, TrustProxy};
use crate::server::{start_server, ServerHandle, ServerOptions, StaticConfig};
use crate::session::{CsrfConfig, CsrfMode, SessionConfig, SessionStore};
use crate::tls::TlsRootPolicy;
use crate::types::{
    HandlerTsfn, HookTsfn, JsCloseResult, JsCorsOptions, JsHookOutcome, JsProxyRoute, JsResponse,
    JsSecurityOptions, JsStaticMountOptions, JsStaticOptions,
};

/**
 * Maximum number of dispatches queued towards the JavaScript event loop per route.
 *
 * A bounded queue prevents an unresponsive event loop from growing the heap
 * without limits; the requests are rejected with a 500 instead.
 */
const MAX_PENDING_DISPATCHES: usize = 1024;

impl Default for App {
    fn default() -> Self {
        Self::new()
    }
}

/**
 * Builds the authentication configuration from the options of JavaScript.
 */
fn build_auth_config(auth: crate::types::JsAuthConfig) -> std::result::Result<AuthConfig, String> {
    let api_keys = auth
        .api_keys
        .unwrap_or_default()
        .into_iter()
        .map(|(key, value)| {
            (
                // Only the digest of the credential is kept in memory.
                Sha256::digest(key.as_bytes()).to_vec(),
                ApiKey {
                    name: value.name,
                    permissions: value.permissions.unwrap_or_default(),
                },
            )
        })
        .collect();

    let mut jwt_keys = Vec::new();

    for (index, key) in auth.jwt_keys.unwrap_or_default().into_iter().enumerate() {
        let parsed = parse_jwt_key(key)
            .map_err(|err| format!("Invalid JWT public key #{}: {}", index + 1, err))?;
        jwt_keys.push(parsed);
    }

    let mut config = AuthConfig {
        enabled: true,
        api_keys,
        jwt_secret: auth.jwt_secret,
        jwt_algorithms: auth.jwt_algorithms.unwrap_or_default(),
        jwt_keys,
        jwt_issuer: auth.jwt_issuer,
        jwt_audience: auth.jwt_audience,
        allow_anonymous: auth.allow_anonymous.unwrap_or(false),
        provider: auth.provider.unwrap_or(false),
        resolve_user: auth.resolve_user.unwrap_or(false),
        hook_timeout: Duration::from_millis(u64::from(auth.hook_timeout_ms.unwrap_or(5_000).max(1))),
    };

    config.finalize_jwt_config()?;

    Ok(config)
}

/**
 * Verifies that every configured security header value can be serialized.
 */
fn validate_security_headers(headers: &SecurityHeadersConfig) -> std::result::Result<(), String> {
    let values = [
        ("content-security-policy", &headers.content_security_policy),
        ("strict-transport-security", &headers.strict_transport_security),
        ("x-frame-options", &headers.frame_options),
        ("referrer-policy", &headers.referrer_policy),
        ("x-content-type-options", &headers.x_content_type_options),
        ("x-xss-protection", &headers.x_xss_protection),
    ];

    for (name, value) in values {
        if let Some(value) = value {
            hyper::header::HeaderValue::from_str(value).map_err(|_| {
                format!("Invalid value for the security header '{}'.", name)
            })?;
        }
    }

    Ok(())
}

/**
 * Main application binding connecting Node.js and the Tokio/Hyper engine.
 */
#[napi]
pub struct App {
    router: Arc<RwLock<MethodRouter>>,
    pending_requests: Arc<Mutex<HashMap<u32, oneshot::Sender<JsResponse>>>>,
    next_request_id: Arc<AtomicU32>,
    security: Arc<RwLock<SecurityConfig>>,
    proxy_routes: Vec<ProxyRoute>,
    spa_fallback: Option<String>,
    clean_urls: bool,
    cache_max_age: u32,
    cache_immutable_max_age: u32,
    static_config: StaticConfig,
    hook_dispatcher: Option<Arc<HookTsfn>>,
    pending_hooks: Arc<Mutex<HashMap<u32, oneshot::Sender<JsHookOutcome>>>>,
    next_hook_id: Arc<AtomicU32>,
    server: tokio::sync::Mutex<Option<ServerHandle>>,
}

#[napi]
impl App {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            router: Arc::new(RwLock::new(MethodRouter::new())),
            pending_requests: Arc::new(Mutex::new(HashMap::new())),
            next_request_id: Arc::new(AtomicU32::new(1)),
            security: Arc::new(RwLock::new(SecurityConfig::default())),
            proxy_routes: Vec::new(),
            spa_fallback: None,
            clean_urls: false,
            cache_max_age: 3600,
            cache_immutable_max_age: 31_536_000,
            static_config: StaticConfig::default(),
            hook_dispatcher: None,
            pending_hooks: Arc::new(Mutex::new(HashMap::new())),
            next_hook_id: Arc::new(AtomicU32::new(1)),
            server: tokio::sync::Mutex::new(None),
        }
    }

    #[napi]
    pub fn set_security(&mut self, options: JsSecurityOptions) -> Result<()> {
        let mut sec = self.security.write().map_err(|e| {
            Error::from_reason(format!("Failed to acquire security lock: {}", e))
        })?;

        if let Some(enabled) = options.enable_rate_limit {
            sec.enable_rate_limit = enabled;
        }
        if let Some(max) = options.rate_limit_max {
            sec.rate_limit_max = max;
        }
        if let Some(window_secs) = options.rate_limit_window_secs {
            sec.rate_limit_window = Duration::from_secs(window_secs as u64);
        }
        if let Some(headers) = options.rate_limit_key_by {
            sec.rate_limit_key_by = headers
                .into_iter()
                .map(|name| name.trim().to_ascii_lowercase())
                .filter(|name| !name.is_empty())
                .collect();
        }
        if let Some(max_body) = options.max_body_size_bytes {
            sec.max_body_size = max_body as usize;
        }
        if let Some(headers) = options.headers {
            let headers = SecurityHeadersConfig {
                content_security_policy: headers.content_security_policy,
                strict_transport_security: headers.strict_transport_security,
                frame_options: headers.frame_options,
                referrer_policy: headers.referrer_policy,
                x_content_type_options: headers.x_content_type_options,
                x_xss_protection: headers.x_xss_protection,
            };

            validate_security_headers(&headers).map_err(Error::from_reason)?;
            sec.headers = headers;
        }
        if let Some(allow_ips) = options.allow_ips {
            let networks =
                parse_ip_rules(&allow_ips, "security.allowIps").map_err(Error::from_reason)?;
            sec.allow_ips = if networks.is_empty() {
                None
            } else {
                Some(networks)
            };
        }
        if let Some(deny_ips) = options.deny_ips {
            sec.deny_ips =
                parse_ip_rules(&deny_ips, "security.denyIps").map_err(Error::from_reason)?;
        }
        if let Some(auth) = options.auth {
            sec.auth = build_auth_config(auth).map_err(Error::from_reason)?;
        }
        if let Some(session) = options.session {
            sec.session = SessionConfig::from_js(session).map_err(Error::from_reason)?;
        }
        if let Some(csrf) = options.csrf {
            sec.csrf = CsrfConfig::from_js(csrf).map_err(Error::from_reason)?;
        } else if options.disable_csrf == Some(true) {
            sec.csrf = CsrfConfig::default();
        }
        if sec.session.enabled && !sec.csrf.enabled && options.disable_csrf != Some(true) {
            sec.csrf = CsrfConfig {
                enabled: true,
                mode: CsrfMode::Session,
                ..CsrfConfig::default()
            };
        }
        if sec.csrf.enabled && sec.csrf.mode == CsrfMode::Session && !sec.session.enabled {
            return Err(Error::from_reason(
                "Invalid \"security.csrf\": the session mode requires security.session.",
            ));
        }
        if let Some(tls) = options.tls {
            sec.tls.insecure = tls.insecure.unwrap_or(false);
            sec.tls.ca = tls.ca;

            if let Some(roots) = tls.roots {
                sec.tls.roots = TlsRootPolicy::parse(&roots).map_err(Error::from_reason)?;
            }

            sec.tls.reset_cache();
        }
        if let Some(trust_proxy) = options.trust_proxy {
            sec.trust_proxy = TrustProxy::from_list(&trust_proxy).map_err(Error::from_reason)?;
        }
        if let Some(proxy_headers) = options.proxy_headers {
            sec.proxy_headers = proxy_headers;
        }
        if let Some(access_log) = options.access_log {
            sec.access_log = access_log;
        }
        if let Some(request_id) = options.request_id {
            sec.request_id = request_id;
        }

        Ok(())
    }

    /**
     * Registers the routes that are delegated to another server (a Vite dev server,
     * for instance). The `*` prefix acts as the fallback of the unmatched paths.
     */
    #[napi]
    pub fn set_proxy(&mut self, routes: Vec<JsProxyRoute>) -> Result<()> {
        let mut parsed = Vec::with_capacity(routes.len());

        for route in routes {
            let upstream = parse_upstream(&route.upstream)
                .map_err(|err| Error::from_reason(format!("Invalid proxy route: {}", err)))?;

            if let Some(rewrite) = &route.rewrite {
                if route.prefix == "*" {
                    return Err(Error::from_reason(
                        "The catch-all proxy route cannot use a rewrite: there is no prefix to replace.",
                    ));
                }

                if (!rewrite.is_empty() && !rewrite.starts_with('/'))
                    || rewrite.contains('?')
                    || rewrite.contains('#')
                {
                    return Err(Error::from_reason(format!(
                        "Invalid rewrite '{}' for the proxy route '{}': expected an empty path or one starting with '/'.",
                        rewrite, route.prefix
                    )));
                }
            }

            parsed.push(ProxyRoute {
                prefix: route.prefix,
                upstream,
                rewrite: route.rewrite,
            });
        }

        self.proxy_routes = parsed;

        Ok(())
    }

    /**
     * Sets the file served when no route matches (the `index.html` of a SPA).
     */
    #[napi]
    pub fn set_spa_fallback(&mut self, path: String) -> Result<()> {
        self.spa_fallback = Some(path);
        Ok(())
    }

    /**
     * Enables or disables the clean URLs of the static files.
     */
    #[napi]
    pub fn set_clean_urls(&mut self, enabled: bool) -> Result<()> {
        self.clean_urls = enabled;
        Ok(())
    }

    /**
     * Sets the cache policy of the static files.
     */
    #[napi]
    pub fn set_cache_policy(&mut self, max_age: Option<u32>, immutable_max_age: Option<u32>) -> Result<()> {
        if let Some(max_age) = max_age {
            self.cache_max_age = max_age;
        }
        if let Some(immutable_max_age) = immutable_max_age {
            self.cache_immutable_max_age = immutable_max_age;
        }
        Ok(())
    }

    /**
     * Registers the JavaScript function that runs the asynchronous hooks
     * (`auth.provider`, `auth.resolveUser` and the external session store).
     */
    #[napi]
    pub fn set_hook_dispatcher(&mut self, dispatcher: JsFunction) -> Result<()> {
        let tsfn: HookTsfn =
            dispatcher.create_threadsafe_function(4096, |ctx| Ok(vec![ctx.value]))?;
        self.hook_dispatcher = Some(Arc::new(tsfn));
        Ok(())
    }

    /**
     * Delivers the outcome of a hook call to the pending HTTP request.
     */
    #[napi]
    pub fn resolve_hook(&self, id: u32, outcome: JsHookOutcome) -> Result<()> {
        let mut pending = self.pending_hooks.lock().map_err(|e| {
            Error::from_reason(format!("Failed to acquire hooks lock: {}", e))
        })?;

        if let Some(tx) = pending.remove(&id) {
            let _ = tx.send(outcome);
        }

        Ok(())
    }

    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn register_route(
        &mut self,
        method: String,
        path: String,
        handler: JsFunction,
        permissions: Option<Vec<String>>,
        any_of: Option<Vec<String>>,
        public: Option<bool>,
        any_of_groups: Option<Vec<Vec<String>>>,
        csrf: Option<bool>,
    ) -> Result<()> {
        // The queue is bounded: if the JavaScript event loop is blocked, the pending
        // dispatches are rejected instead of growing the heap without limits.
        let tsfn: HandlerTsfn = handler.create_threadsafe_function(MAX_PENDING_DISPATCHES, |ctx| {
            Ok(vec![ctx.value])
        })?;

        let mut router = self.router.write().map_err(|e| {
            Error::from_reason(format!("Failed to acquire router lock: {}", e))
        })?;

        router
            .insert(
                &method,
                &path,
                Arc::new(tsfn),
                RouteAuth {
                    permissions: permissions.unwrap_or_default(),
                    any_of: any_of.unwrap_or_default(),
                    any_of_groups: any_of_groups.unwrap_or_default(),
                    public: public.unwrap_or(false),
                    csrf: csrf.unwrap_or(true),
                },
            )
            .map_err(|e| Error::from_reason(format!("Failed to register route '{} {}': {}", method, path, e)))?;

        Ok(())
    }

    #[napi]
    pub fn get(&mut self, path: String, handler: JsFunction, permissions: Option<Vec<String>>, any_of: Option<Vec<String>>, public: Option<bool>) -> Result<()> {
        self.register_route("GET".to_string(), path, handler, permissions, any_of, public, None, None)
    }

    #[napi]
    pub fn post(&mut self, path: String, handler: JsFunction, permissions: Option<Vec<String>>, any_of: Option<Vec<String>>, public: Option<bool>) -> Result<()> {
        self.register_route("POST".to_string(), path, handler, permissions, any_of, public, None, None)
    }

    #[napi]
    pub fn put(&mut self, path: String, handler: JsFunction, permissions: Option<Vec<String>>, any_of: Option<Vec<String>>, public: Option<bool>) -> Result<()> {
        self.register_route("PUT".to_string(), path, handler, permissions, any_of, public, None, None)
    }

    #[napi]
    pub fn delete(&mut self, path: String, handler: JsFunction, permissions: Option<Vec<String>>, any_of: Option<Vec<String>>, public: Option<bool>) -> Result<()> {
        self.register_route("DELETE".to_string(), path, handler, permissions, any_of, public, None, None)
    }

    #[napi]
    pub fn patch(&mut self, path: String, handler: JsFunction, permissions: Option<Vec<String>>, any_of: Option<Vec<String>>, public: Option<bool>) -> Result<()> {
        self.register_route("PATCH".to_string(), path, handler, permissions, any_of, public, None, None)
    }

    #[napi]
    pub fn all(&mut self, path: String, handler: JsFunction, permissions: Option<Vec<String>>, any_of: Option<Vec<String>>, public: Option<bool>) -> Result<()> {
        self.register_route("ALL".to_string(), path, handler, permissions, any_of, public, None, None)
    }

    #[napi]
    pub fn add_static(
        &mut self,
        prefix: String,
        dir: String,
        options: Option<JsStaticMountOptions>,
    ) -> Result<()> {
        let path = std::path::PathBuf::from(dir);
        let options = options.unwrap_or_default();
        let mut router = self.router.write().map_err(|e| {
            Error::from_reason(format!("Failed to acquire router lock: {}", e))
        })?;
        router
            .add_static(prefix, path, options.spa, options.clean_urls)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn set_cors(&mut self, enabled: bool, options: Option<JsCorsOptions>) -> Result<()> {
        let mut config = CorsConfig {
            enabled,
            ..CorsConfig::default()
        };

        if let Some(options) = options {
            if let Some(origins) = options.origins {
                config.origins = origins
                    .into_iter()
                    .map(|origin| origin.trim().to_string())
                    .filter(|origin| !origin.is_empty())
                    .collect();
            }

            if let Some(methods) = options.methods {
                config.methods = methods
                    .into_iter()
                    .map(|method| method.trim().to_ascii_uppercase())
                    .filter(|method| !method.is_empty())
                    .collect();
            }

            if let Some(headers) = options.headers {
                config.headers = headers
                    .into_iter()
                    .map(|header| header.trim().to_ascii_lowercase())
                    .filter(|header| !header.is_empty())
                    .collect();
            }

            config.credentials = options.credentials.unwrap_or(false);
            config.max_age = options.max_age;
        }

        let mut router = self.router.write().map_err(|e| {
            Error::from_reason(format!("Failed to acquire router lock: {}", e))
        })?;
        router.set_cors(config);
        Ok(())
    }

    /**
     * Sets the maximum size of a file served by the static handler.
     */
    #[napi]
    pub fn set_static_limit(&mut self, max_bytes: u32) -> Result<()> {
        if max_bytes == 0 {
            return Err(Error::from_reason(
                "The static size limit must be greater than zero.",
            ));
        }

        self.static_config.max_bytes = u64::from(max_bytes);
        Ok(())
    }

    /**
     * Updates the options of the static file handler.
     */
    #[napi]
    pub fn set_static_options(&mut self, options: JsStaticOptions) -> Result<()> {
        if let Some(max_bytes) = options.max_bytes {
            if max_bytes == 0 {
                return Err(Error::from_reason(
                    "The static size limit must be greater than zero.",
                ));
            }

            self.static_config.max_bytes = u64::from(max_bytes);
        }

        if let Some(precompressed) = options.precompressed {
            self.static_config.precompressed = precompressed;
        }
        if let Some(enabled) = options.compression_enabled {
            self.static_config.compression_enabled = enabled;
        }
        if let Some(threshold) = options.compression_threshold {
            self.static_config.compression_threshold = u64::from(threshold);
        }
        if let Some(gzip) = options.compression_gzip {
            self.static_config.compression_gzip = gzip;
        }
        if let Some(brotli) = options.compression_brotli {
            self.static_config.compression_brotli = brotli;
        }

        Ok(())
    }

    #[napi]
    pub fn set_fallback(&mut self, handler: JsFunction) -> Result<()> {
        let tsfn: HandlerTsfn =
            handler.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?;

        let mut router = self.router.write().map_err(|e| {
            Error::from_reason(format!("Failed to acquire router lock: {}", e))
        })?;

        router.set_fallback(Arc::new(tsfn));
        Ok(())
    }

    #[napi]
    pub fn respond(&self, id: u32, response: JsResponse) -> Result<()> {
        let mut map = self.pending_requests.lock().map_err(|e| {
            Error::from_reason(format!("Failed to acquire requests lock: {}", e))
        })?;

        if let Some(tx) = map.remove(&id) {
            let _ = tx.send(response);
        }

        Ok(())
    }

    /// Starts the HTTP engine and resolves with the port that was actually bound.
    ///
    /// When the requested port is `0` the operating system picks a free one, so the
    /// real value is returned to the caller.
    #[napi]
    pub async fn listen(&self, port: u16, host: Option<String>) -> Result<u16> {
        let host_str = host.unwrap_or_else(|| "127.0.0.1".to_string());

        // IPv6 addresses must be wrapped in brackets to build a valid socket address.
        let addr: SocketAddr = if host_str.contains(':') {
            format!("[{}]:{}", host_str, port)
        } else {
            format!("{}:{}", host_str, port)
        }
        .parse()
        .map_err(|e| Error::from_reason(format!("Invalid socket address {}:{}: {}", host_str, port, e)))?;

        let sec_config = self.security.read().map_err(|e| {
            Error::from_reason(format!("Failed to read security configuration: {}", e))
        })?.clone();

        let mut slot = self.server.lock().await;

        if slot.is_some() {
            return Err(Error::from_reason(
                "The server is already listening. Call close() before listening again.",
            ));
        }

        let hooks = Arc::new(HookRuntime::new(
            self.hook_dispatcher.clone(),
            self.pending_hooks.clone(),
            self.next_hook_id.clone(),
        ));
        let sessions = Arc::new(SessionStore::new(sec_config.session.max_sessions));

        let (bound_port, handle) = start_server(
            addr,
            self.router.clone(),
            self.pending_requests.clone(),
            self.next_request_id.clone(),
            ServerOptions {
                security: Arc::new(sec_config),
                proxy_routes: Arc::new(self.proxy_routes.clone()),
                spa_fallback: self.spa_fallback.clone(),
                clean_urls: self.clean_urls,
                cache_max_age: self.cache_max_age,
                cache_immutable_max_age: self.cache_immutable_max_age,
                static_config: self.static_config.clone(),
                hooks,
                sessions,
            },
        )
        .await
        .map_err(|e| Error::from_reason(format!("Failed to bind server on {}: {}", addr, e)))?;

        *slot = Some(handle);

        Ok(bound_port)
    }

    /**
     * Stops accepting connections and waits for the active ones to finish.
     *
     * `timeoutMs` defaults to 10000. It resolves with `{ drained, active }`,
     * where `drained` is false when the timeout expired with connections open.
     */
    #[napi]
    pub async fn close(&self, timeout_ms: Option<u32>) -> Result<JsCloseResult> {
        let handle = {
            let mut slot = self.server.lock().await;
            slot.take()
        };

        let Some(handle) = handle else {
            return Ok(JsCloseResult {
                drained: true,
                active: 0,
            });
        };

        let _ = handle.shutdown.send(true);

        let timeout = Duration::from_millis(u64::from(timeout_ms.unwrap_or(10_000)));
        let deadline = tokio::time::Instant::now() + timeout;

        loop {
            let active = handle.active.load(Ordering::SeqCst);

            if active == 0 {
                return Ok(JsCloseResult {
                    drained: true,
                    active: 0,
                });
            }

            if tokio::time::Instant::now() >= deadline {
                return Ok(JsCloseResult {
                    drained: false,
                    active: active as u32,
                });
            }

            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}
