use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use crate::auth::RouteAuth;
use crate::types::{HandlerTsfn, RouteMatch};
use crate::url::decode_path;

pub const HTTP_METHODS: &[&str] = &["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"];

/**
 * Configuration of the CORS layer.
 *
 * An empty origin list means `*`. When credentials are enabled the origin is
 * echoed back, because the wildcard cannot be combined with credentials.
 */
#[derive(Clone, Debug, Default)]
pub struct CorsConfig {
    pub enabled: bool,
    pub origins: Vec<String>,
    pub methods: Vec<String>,
    pub headers: Vec<String>,
    pub credentials: bool,
    pub max_age: Option<u32>,
}

impl CorsConfig {
    /**
     * The `Access-Control-Allow-Origin` value for a request, if the origin is allowed.
     */
    pub fn allowed_origin(&self, request_origin: Option<&str>) -> Option<String> {
        if !self.enabled {
            return None;
        }

        let wildcard = self.origins.is_empty() || self.origins.iter().any(|origin| origin == "*");

        if wildcard {
            if self.credentials {
                return request_origin.map(|origin| origin.to_string());
            }
            return Some("*".to_string());
        }

        let origin = request_origin?;

        if self
            .origins
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(origin))
        {
            Some(origin.to_string())
        } else {
            None
        }
    }

    /**
     * The `Access-Control-Allow-Methods` value.
     */
    pub fn methods_header(&self) -> String {
        if self.methods.is_empty() {
            "GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS".to_string()
        } else {
            self.methods.join(", ")
        }
    }

    /**
     * The `Access-Control-Allow-Headers` value.
     */
    pub fn headers_header(&self) -> String {
        if self.headers.is_empty() {
            "*".to_string()
        } else {
            self.headers.join(", ")
        }
    }

    /**
     * The `Access-Control-Max-Age` value.
     */
    pub fn max_age_header(&self) -> u32 {
        self.max_age.unwrap_or(86_400)
    }
}

/**
 * Translates the Express-like parameter syntax (`:id`, `:rest*`) into the syntax
 * expected by matchit (`{id}`, `{*rest}`).
 *
 * Routes using the native matchit syntax (`{id}`) are kept untouched, so both
 * flavours can be mixed in the same project.
 */
fn normalize_path(path: &str) -> String {
    if !path.contains(':') {
        return path.to_string();
    }

    let chars: Vec<char> = path.chars().collect();
    let mut out = String::with_capacity(path.len());
    let mut index = 0;

    while index < chars.len() {
        if chars[index] != ':' {
            out.push(chars[index]);
            index += 1;
            continue;
        }

        let name_start = index + 1;
        let mut name_end = name_start;
        while name_end < chars.len() && (chars[name_end].is_ascii_alphanumeric() || chars[name_end] == '_') {
            name_end += 1;
        }

        if name_end == name_start {
            // Not a parameter (e.g. `http://`), keep the character as is.
            out.push(':');
            index += 1;
            continue;
        }

        let name: String = chars[name_start..name_end].iter().collect();
        let mut cursor = name_end;
        let catch_all = cursor < chars.len() && chars[cursor] == '*';

        if catch_all {
            cursor += 1;
            out.push_str(&format!("{{*{}}}", name));
        } else {
            out.push_str(&format!("{{{}}}", name));
        }

        index = cursor;
    }

    out
}

/**
 * A static directory served under a URL prefix.
 *
 * `spa` is the validated entry point served by the mount when no route or file
 * matches. `None` inherits the global fallback for the root mount and disables
 * the fallback for a nested mount; an empty string explicitly disables it.
 */
#[derive(Clone, Debug)]
pub struct StaticMount {
    pub prefix: String,
    pub dir: PathBuf,
    pub spa: Option<String>,
    pub clean_urls: Option<bool>,
}

/**
 * Normalizes and validates the prefix of a static mount.
 *
 * The prefix always starts with `/`, has no trailing slash (except `/`) and
 * rejects query strings, fragments, backslashes, control characters, empty
 * segments and traversal components.
 */
pub fn normalize_static_prefix(prefix: &str) -> std::result::Result<String, String> {
    if prefix.is_empty() {
        return Err("The static prefix cannot be empty.".to_string());
    }

    if prefix
        .bytes()
        .any(|byte| byte == b'?' || byte == b'#' || byte == b'\\' || byte < 0x20 || byte == 0x7f)
    {
        return Err(format!(
            "Invalid static prefix '{}': it cannot contain '?', '#', '\\' or control characters.",
            prefix
        ));
    }

    let mut normalized = if prefix.starts_with('/') {
        prefix.to_string()
    } else {
        format!("/{}", prefix)
    };

    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }

    if normalized == "/" {
        return Ok(normalized);
    }

    for segment in normalized.split('/').skip(1) {
        if segment.is_empty() {
            return Err(format!(
                "Invalid static prefix '{}': it cannot contain empty segments.",
                prefix
            ));
        }

        if segment == "." || segment == ".." {
            return Err(format!(
                "Invalid static prefix '{}': it cannot contain '.' or '..' segments.",
                prefix
            ));
        }
    }

    Ok(normalized)
}

/**
 * Method-aware radix tree router based on matchit, with fallback and static directory support.
 */
#[derive(Default)]
pub struct MethodRouter {
    routers: HashMap<String, matchit::Router<(Arc<HandlerTsfn>, RouteAuth)>>,
    fallback: Option<Arc<HandlerTsfn>>,
    static_routes: Vec<StaticMount>,
    cors: CorsConfig,
}

impl MethodRouter {
    pub fn new() -> Self {
        Self {
            routers: HashMap::new(),
            fallback: None,
            static_routes: Vec::new(),
            cors: CorsConfig::default(),
        }
    }

    pub fn set_cors(&mut self, config: CorsConfig) {
        self.cors = config;
    }

    pub fn cors(&self) -> CorsConfig {
        self.cors.clone()
    }

    pub fn add_static(
        &mut self,
        prefix: String,
        dir: PathBuf,
        spa: Option<String>,
        clean_urls: Option<bool>,
    ) -> std::result::Result<(), String> {
        let clean_prefix = normalize_static_prefix(&prefix)?;

        if self
            .static_routes
            .iter()
            .any(|mount| mount.prefix == clean_prefix)
        {
            return Err(format!(
                "A static mount for the prefix '{}' is already registered.",
                clean_prefix
            ));
        }

        self.static_routes.push(StaticMount {
            prefix: clean_prefix,
            dir,
            spa,
            clean_urls,
        });
        Ok(())
    }

    pub fn get_static_routes(&self) -> Vec<StaticMount> {
        self.static_routes.clone()
    }

    pub fn set_fallback(&mut self, handler: Arc<HandlerTsfn>) {
        self.fallback = Some(handler);
    }

    pub fn insert(
        &mut self,
        method: &str,
        path: &str,
        handler: Arc<HandlerTsfn>,
        auth: RouteAuth,
    ) -> Result<(), matchit::InsertError> {
        let method_upper = method.to_uppercase();
        let normalized_path = normalize_path(path);
        let entry = (handler, auth);

        if method_upper == "ALL" {
            for &m in HTTP_METHODS {
                let router = self.routers.entry(m.to_string()).or_default();
                router.insert(&normalized_path, entry.clone())?;
            }
            Ok(())
        } else {
            let router = self.routers.entry(method_upper).or_default();
            router.insert(&normalized_path, entry)
        }
    }

    pub fn match_route(&self, method: &str, path: &str) -> RouteMatch {
        let method_upper = method.to_uppercase();

        if let Some(matched) = self.find_route(&method_upper, path) {
            return matched;
        }

        // A HEAD request is answered by the GET route, as the RFC recommends and
        // as the usual frameworks do: the same headers, without the body.
        if method_upper == "HEAD" {
            if let Some(matched) = self.find_route("GET", path) {
                return matched;
            }
        }

        for (m, router) in &self.routers {
            if m != &method_upper && router.at(path).is_ok() {
                return RouteMatch::MethodNotAllowed(self.allowed_methods(path, &method_upper));
            }
        }

        if let Some(ref fallback) = self.fallback {
            return RouteMatch::Found(fallback.clone(), HashMap::new(), RouteAuth::default());
        }

        RouteMatch::NotFound
    }

    /**
     * Looks for a route of a method.
     */
    fn find_route(&self, method: &str, path: &str) -> Option<RouteMatch> {
        let router = self.routers.get(method)?;
        let matched = router.at(path).ok()?;

        let params = matched
            .params
            .iter()
            // Parameters are percent-decoded so handlers always receive the
            // real value sent by the client.
            .map(|(k, v)| (k.to_string(), decode_path(v)))
            .collect();
        let (handler, auth) = matched.value;

        Some(RouteMatch::Found(handler.clone(), params, auth.clone()))
    }

    /**
     * The methods that can serve a path, used by the `Allow` header of a 405.
     */
    fn allowed_methods(&self, path: &str, current: &str) -> Vec<String> {
        let mut allowed: Vec<String> = self
            .routers
            .iter()
            .filter(|(method, router)| method.as_str() != current && router.at(path).is_ok())
            .map(|(method, _)| method.clone())
            .collect();

        allowed.sort();
        allowed
    }
}
