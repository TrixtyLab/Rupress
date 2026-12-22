use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use hyper::header::HeaderMap;
use ipnet::IpNet;

use crate::auth::AuthConfig;
use crate::session::{CsrfConfig, SessionConfig};
use crate::tls::TlsConfig;

/**
 * The proxies that are allowed to describe the client with `X-Forwarded-For`.
 */
#[derive(Clone, Debug, Default)]
pub enum TrustProxy {
    /// The header is ignored and the peer address is used (default).
    #[default]
    Disabled,
    /// Every proxy is trusted. It warns when the server starts.
    All,
    /// Only the listed addresses and CIDR ranges are trusted.
    Networks(Vec<IpNet>),
}

impl TrustProxy {
    /**
     * Parses the list exposed by JavaScript. `*` trusts every proxy.
     */
    pub fn from_list(entries: &[String]) -> Result<Self, String> {
        if entries.iter().any(|entry| entry.trim() == "*") {
            return Ok(Self::All);
        }

        let mut networks = Vec::with_capacity(entries.len());

        for entry in entries {
            let entry = entry.trim();

            if entry.is_empty() {
                continue;
            }

            let network = if let Ok(network) = entry.parse::<IpNet>() {
                network
            } else if let Ok(address) = entry.parse::<IpAddr>() {
                IpNet::from(address)
            } else {
                return Err(format!(
                    "Invalid trustProxy entry '{}': expected an IP address or a CIDR range.",
                    entry
                ));
            };

            networks.push(network);
        }

        if networks.is_empty() {
            Ok(Self::Disabled)
        } else {
            Ok(Self::Networks(networks))
        }
    }

    /**
     * Whether an address belongs to a trusted proxy.
     */
    fn matches(&self, address: &IpAddr) -> bool {
        match self {
            Self::Disabled => false,
            Self::All => true,
            Self::Networks(networks) => networks.iter().any(|network| network.contains(address)),
        }
    }
}

/**
 * Browser security headers sent by the server.
 *
 * A missing header is not sent; `SecurityHeadersConfig::default()` keeps the
 * historical defaults.
 */
#[derive(Clone, Debug)]
pub struct SecurityHeadersConfig {
    pub content_security_policy: Option<String>,
    pub strict_transport_security: Option<String>,
    pub frame_options: Option<String>,
    pub referrer_policy: Option<String>,
    pub x_content_type_options: Option<String>,
    pub x_xss_protection: Option<String>,
}

impl Default for SecurityHeadersConfig {
    fn default() -> Self {
        Self {
            content_security_policy: None,
            strict_transport_security: None,
            frame_options: Some("SAMEORIGIN".to_string()),
            referrer_policy: Some("strict-origin-when-cross-origin".to_string()),
            x_content_type_options: Some("nosniff".to_string()),
            x_xss_protection: Some("0".to_string()),
        }
    }
}

/**
 * Parses a list of IP addresses and CIDR ranges from the JavaScript options.
 */
pub fn parse_ip_rules(entries: &[String], option: &str) -> Result<Vec<IpNet>, String> {
    let mut networks = Vec::with_capacity(entries.len());

    for entry in entries {
        let entry = entry.trim();

        if entry.is_empty() {
            continue;
        }

        let network = if let Ok(network) = entry.parse::<IpNet>() {
            network
        } else if let Ok(address) = entry.parse::<IpAddr>() {
            IpNet::from(address)
        } else {
            return Err(format!(
                "Invalid {} entry '{}': expected an IP address or a CIDR range.",
                option, entry
            ));
        };

        networks.push(network);
    }

    Ok(networks)
}

/**
 * Security configuration for DDoS, body size limits, and browser protection headers.
 */
#[derive(Clone, Debug)]
pub struct SecurityConfig {
    pub enable_rate_limit: bool,
    pub rate_limit_max: u32,
    pub rate_limit_window: Duration,
    /// Headers that identify the client. When one of them is present, the rate limit
    /// is applied to its value instead of the IP address, so the users behind the
    /// same NAT do not share the quota.
    pub rate_limit_key_by: Vec<String>,
    pub max_body_size: usize,
    pub headers: SecurityHeadersConfig,
    pub auth: AuthConfig,
    pub session: SessionConfig,
    pub csrf: CsrfConfig,
    pub tls: TlsConfig,
    pub trust_proxy: TrustProxy,
    /// When present, only the listed addresses and CIDR ranges are allowed.
    pub allow_ips: Option<Vec<IpNet>>,
    /// The listed addresses and CIDR ranges are always rejected.
    pub deny_ips: Vec<IpNet>,
    pub proxy_headers: bool,
    pub access_log: bool,
    pub request_id: bool,
}

impl SecurityConfig {
    /**
     * Checks the allow and deny rules for a resolved client address.
     */
    pub fn is_ip_allowed(&self, address: &IpAddr) -> bool {
        if self.deny_ips.iter().any(|network| network.contains(address)) {
            return false;
        }

        if let Some(allow) = &self.allow_ips {
            return allow.iter().any(|network| network.contains(address));
        }

        true
    }
}

impl Default for SecurityConfig {
    fn default() -> Self {
        Self {
            enable_rate_limit: true,
            rate_limit_max: 100,
            rate_limit_window: Duration::from_secs(10),
            rate_limit_key_by: Vec::new(),
            max_body_size: 10 * 1024 * 1024,
            headers: SecurityHeadersConfig::default(),
            auth: AuthConfig::default(),
            session: SessionConfig::default(),
            csrf: CsrfConfig::default(),
            tls: TlsConfig::default(),
            trust_proxy: TrustProxy::Disabled,
            allow_ips: None,
            deny_ips: Vec::new(),
            proxy_headers: true,
            access_log: false,
            request_id: false,
        }
    }
}

/**
 * Parses one entry of `X-Forwarded-For`, accepting an optional port.
 */
fn parse_forwarded_ip(value: &str) -> Option<IpAddr> {
    let value = value.trim().trim_matches('"');

    if value.is_empty() {
        return None;
    }

    if let Ok(address) = value.parse::<IpAddr>() {
        return Some(address);
    }

    // IPv6 literal with a port: `[::1]:1234`.
    if let Some(rest) = value.strip_prefix('[') {
        if let Some((host, _)) = rest.split_once(']') {
            return host.parse().ok();
        }
    }

    // IPv4 with a port: `203.0.113.7:5678`.
    if let Some((host, port)) = value.rsplit_once(':') {
        if !port.is_empty() && port.chars().all(|character| character.is_ascii_digit()) {
            if let Ok(address) = host.parse::<IpAddr>() {
                if address.is_ipv4() {
                    return Some(address);
                }
            }
        }
    }

    None
}

/**
 * Resolves the address of the client, honoring the trusted proxies.
 *
 * The chain is walked from right to left: every hop is only taken when the
 * address that forwarded it is trusted, so a client cannot forge its address by
 * prepending entries to `X-Forwarded-For`. The first untrusted address wins.
 */
pub fn resolve_client_ip(peer: IpAddr, headers: &HeaderMap, trust: &TrustProxy) -> IpAddr {
    if matches!(trust, TrustProxy::Disabled) {
        return peer;
    }

    let mut entries: Vec<&str> = Vec::new();

    for value in headers.get_all("x-forwarded-for").iter() {
        match value.to_str() {
            Ok(text) => entries.extend(text.split(',')),
            // A header that is not valid text cannot be trusted at all.
            Err(_) => return peer,
        }
    }

    let mut current = peer;

    for entry in entries.iter().rev() {
        if !trust.matches(&current) {
            break;
        }

        match parse_forwarded_ip(entry) {
            Some(address) => current = address,
            None => break,
        }
    }

    current
}

/**
 * Internal state of the rate limiter.
 */
#[derive(Debug)]
struct LimiterState {
    records: HashMap<String, (u32, Instant)>,
    last_cleanup: Instant,
}

/**
 * Maximum number of clients tracked by the rate limiter.
 *
 * The map is bounded so a distributed attack (many different source addresses)
 * cannot exhaust the memory of the process.
 */
const MAX_TRACKED_CLIENTS: usize = 100_000;

/**
 * In-memory fixed-window rate limiter designed to mitigate HTTP flood attacks.
 *
 * The bookkeeping map is pruned at most once per window, so the cost of a request
 * stays constant instead of growing with the number of tracked clients.
 */
pub struct RateLimiter {
    state: Mutex<LimiterState>,
    max_requests: u32,
    window: Duration,
}

impl RateLimiter {
    pub fn new(max_requests: u32, window: Duration) -> Self {
        Self {
            state: Mutex::new(LimiterState {
                records: HashMap::new(),
                last_cleanup: Instant::now(),
            }),
            max_requests,
            window,
        }
    }

    pub fn check(&self, key: String) -> bool {
        let mut state = match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };

        let now = Instant::now();

        // Prune the expired entries at most once per window to keep the cost bounded.
        if now.duration_since(state.last_cleanup) >= self.window {
            let retention = self.window * 2;
            state
                .records
                .retain(|_, (_, start)| now.duration_since(*start) < retention);
            state.last_cleanup = now;
        }

        // Hard limit on the tracked clients: the least recently seen buckets are
        // evicted instead of growing the map without limits.
        if state.records.len() >= MAX_TRACKED_CLIENTS {
            let retention = self.window * 2;
            state
                .records
                .retain(|_, (_, start)| now.duration_since(*start) < retention);

            if state.records.len() >= MAX_TRACKED_CLIENTS {
                let mut ages: Vec<(String, Instant)> = state
                    .records
                    .iter()
                    .map(|(key, (_, start))| (key.clone(), *start))
                    .collect();
                ages.sort_by_key(|(_, start)| *start);

                // A tenth of the map is released in one pass, so the eviction cost
                // is amortized instead of paid by every request once it is full.
                let release = (MAX_TRACKED_CLIENTS / 10).max(1);
                for (key, _) in ages.into_iter().take(release) {
                    state.records.remove(&key);
                }
            }

            state.last_cleanup = now;
        }

        let entry = state.records.entry(key).or_insert((0, now));
        if now.duration_since(entry.1) >= self.window {
            entry.0 = 1;
            entry.1 = now;
            true
        } else if entry.0 >= self.max_requests {
            false
        } else {
            entry.0 += 1;
            true
        }
    }
}
