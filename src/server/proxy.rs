use std::io;
use std::net::IpAddr;
use std::time::Duration;

use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Bytes;
use hyper::header::{HeaderMap, HeaderValue, CONNECTION, HOST, TRANSFER_ENCODING, UPGRADE};
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::tls::{TlsConfig, TlsStream};

/**
 * Time allowed to open the TCP connection and perform the TLS handshake.
 */
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/**
 * Time allowed to send a request and read the complete response from the upstream.
 */
pub const IO_TIMEOUT: Duration = Duration::from_secs(30);

/**
 * Maximum size of a buffered upstream response.
 *
 * The proxy buffers the response in memory, so an unbounded upstream could
 * exhaust the heap of the process.
 */
pub const MAX_RESPONSE_SIZE: usize = 32 * 1024 * 1024;

/**
 * Upstream server of a proxy route.
 */
#[derive(Clone, Debug)]
pub struct Upstream {
    pub host: String,
    pub port: u16,
    /// Whether the connection must be encrypted with TLS.
    pub tls: bool,
}

impl Upstream {
    /// Builds the `Host` header value of the upstream.
    pub fn authority(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    /// The name used to verify the certificate of the upstream.
    pub fn server_name(&self) -> &str {
        &self.host
    }
}

/**
 * A proxy route: a path prefix and the upstream that serves it.
 */
#[derive(Clone, Debug)]
pub struct ProxyRoute {
    pub prefix: String,
    pub upstream: Upstream,
    /// Replaces the matched prefix before forwarding the request.
    pub rewrite: Option<String>,
}

/**
 * Rewrites the path of a request according to the route.
 *
 * The rewrite replaces the matched prefix and keeps the rest of the path and the
 * query string untouched. A route without a rewrite forwards the original URI.
 */
pub fn apply_rewrite(route: &ProxyRoute, uri: &Uri) -> Uri {
    let Some(rewrite) = &route.rewrite else {
        return uri.clone();
    };

    if route.prefix == "*" {
        return uri.clone();
    }

    let path = uri.path();
    let remainder = if path == route.prefix {
        ""
    } else {
        &path[route.prefix.len()..]
    };

    let mut rewritten = format!("{}{}", rewrite, remainder);

    if rewritten.is_empty() {
        rewritten.push('/');
    }

    if !rewritten.starts_with('/') {
        rewritten.insert(0, '/');
    }

    let path_and_query = match uri.query() {
        Some(query) => format!("{}?{}", rewritten, query),
        None => rewritten,
    };

    path_and_query
        .parse::<Uri>()
        .unwrap_or_else(|_| uri.clone())
}

/**
 * Parses an upstream URL such as `http://localhost:5173` or `https://api.example.com`.
 */
pub fn parse_upstream(url: &str) -> Result<Upstream, String> {
    let trimmed = url.trim();

    let (tls, rest) = if let Some(rest) = trimmed.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err(format!(
            "Invalid upstream URL '{}': it must start with http:// or https://.",
            url
        ));
    };

    let authority = rest.split(['/', '?']).next().unwrap_or("").trim();

    if authority.is_empty() {
        return Err(format!("Invalid upstream URL '{}': the host is missing.", url));
    }

    let default_port = if tls { 443 } else { 80 };

    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        // IPv6 literal: [::1]:5173
        let (host, tail) = rest
            .split_once(']')
            .ok_or_else(|| format!("Invalid upstream URL '{}': malformed IPv6 host.", url))?;
        let port = tail
            .strip_prefix(':')
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(default_port);
        (host.to_string(), port)
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) => {
                let parsed = port
                    .parse::<u16>()
                    .map_err(|_| format!("Invalid upstream URL '{}': invalid port.", url))?;
                (host.to_string(), parsed)
            }
            None => (authority.to_string(), default_port),
        }
    };

    Ok(Upstream { host, port, tls })
}

/**
 * Finds the route that serves a path, preferring the longest matching prefix.
 *
 * The prefix only matches on a path boundary, so `/api` does not capture `/apixyz`.
 * The `*` prefix acts as the fallback of the unmatched paths.
 */
pub fn match_route<'a>(routes: &'a [ProxyRoute], path: &str) -> Option<&'a ProxyRoute> {
    let mut best: Option<&ProxyRoute> = None;

    for route in routes {
        if route.prefix == "*" {
            if best.is_none() {
                best = Some(route);
            }
            continue;
        }

        let matches = path == route.prefix
            || (path.starts_with(&route.prefix)
                && path[route.prefix.len()..].starts_with('/'));

        if !matches {
            continue;
        }

        let is_better = match best {
            Some(current) => {
                current.prefix == "*" || route.prefix.len() > current.prefix.len()
            }
            None => true,
        };

        if is_better {
            best = Some(route);
        }
    }

    best
}

/**
 * Checks whether a request asks for a protocol upgrade (WebSocket).
 */
pub fn is_upgrade_request(headers: &HeaderMap) -> bool {
    let has_upgrade = headers
        .get(UPGRADE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_ascii_lowercase().contains("websocket"))
        .unwrap_or(false);

    let has_connection = headers
        .get(CONNECTION)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_ascii_lowercase().contains("upgrade"))
        .unwrap_or(false);

    has_upgrade && has_connection
}

/**
 * Removes the headers that must not be forwarded.
 */
fn strip_hop_by_hop(headers: &HeaderMap) -> HeaderMap {
    let mut forwarded = HeaderMap::new();

    for (name, value) in headers.iter() {
        if name == HOST
            || name == CONNECTION
            || name == TRANSFER_ENCODING
            // The length is calculated again with the real body of the request.
            || name == hyper::header::CONTENT_LENGTH
        {
            continue;
        }
        // The forwarding information is set by the proxy, never by the client.
        if name.as_str().eq_ignore_ascii_case("forwarded")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-for")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-host")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-proto")
        {
            continue;
        }
        forwarded.append(name.clone(), value.clone());
    }

    forwarded
}

/**
 * Extracts a host value that can safely be echoed in a forwarded header.
 */
fn sanitized_host(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(HOST)?.to_str().ok()?.trim();

    if value.is_empty() || value.len() > 255 {
        return None;
    }

    let valid = value.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b':' | b'[' | b']' | b'_')
    });

    if valid {
        Some(value.to_string())
    } else {
        None
    }
}

/**
 * The protocol of the connection used by the client: this listener is plain HTTP.
 */
fn sanitized_proto(proto: &str) -> &'static str {
    if proto.eq_ignore_ascii_case("https") {
        "https"
    } else {
        "http"
    }
}

/**
 * Builds an RFC 7239 `Forwarded` value from the original request metadata.
 */
fn forwarded_header_value(
    host: Option<&str>,
    proto: &str,
    client_ip: Option<IpAddr>,
) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(3);

    if let Some(ip) = client_ip {
        match ip {
            IpAddr::V4(address) => parts.push(format!("for={}", address)),
            IpAddr::V6(address) => parts.push(format!("for=\"[{}]\"", address)),
        }
    }

    if let Some(host) = host {
        parts.push(format!("host=\"{}\"", host));
    }

    parts.push(format!("proto={}", sanitized_proto(proto)));
    parts.join("; ")
}

/**
 * The transport used to talk with the upstream: plain TCP or TLS.
 */
pub trait UpstreamTransport: AsyncRead + AsyncWrite + Unpin + Send {}

impl<T: AsyncRead + AsyncWrite + Unpin + Send> UpstreamTransport for T {}

pub type UpstreamIo = Box<dyn UpstreamTransport>;

/**
 * Opens the connection with the upstream, negotiating TLS when it is required.
 */
async fn connect_upstream(
    upstream: &Upstream,
    tls_config: &TlsConfig,
) -> Result<UpstreamIo, String> {
    let connect = async {
        let socket = TcpStream::connect(upstream.authority()).await.map_err(|err| {
            format!(
                "Cannot connect to the upstream {}: {}",
                upstream.authority(),
                err
            )
        })?;

        if upstream.tls {
            let tls = TlsStream::connect(socket, upstream.server_name(), tls_config)
                .await
                .map_err(|err| {
                    format!(
                        "The TLS handshake with {} failed: {}",
                        upstream.authority(),
                        err
                    )
                })?;

            Ok(Box::new(tls) as UpstreamIo)
        } else {
            Ok(Box::new(socket) as UpstreamIo)
        }
    };

    timeout(CONNECT_TIMEOUT, connect)
        .await
        .map_err(|_| {
            format!(
                "The connection with the upstream {} timed out.",
                upstream.authority()
            )
        })?
}

/**
 * Options shared by the HTTP and upgrade forwarding paths.
 */
pub struct ForwardOptions<'a> {
    pub tls: &'a TlsConfig,
    pub client_ip: Option<IpAddr>,
    pub proxy_headers: bool,
    pub proto: &'a str,
}

/**
 * Forwards a regular HTTP request to the upstream server.
 */
pub async fn forward(
    upstream: &Upstream,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    body: Bytes,
    options: ForwardOptions<'_>,
) -> Result<Response<Full<Bytes>>, String> {
    let original_host = sanitized_host(headers);
    let io = TokioIo::new(connect_upstream(upstream, options.tls).await?);

    let (mut sender, connection) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|err| format!("Handshake with the upstream failed: {}", err))?;

    tokio::spawn(async move {
        let _ = connection.await;
    });

    let mut builder = Request::builder()
        .method(method.clone())
        .uri(uri.clone())
        .header(HOST, upstream.authority());

    for (name, value) in strip_hop_by_hop(headers).iter() {
        builder = builder.header(name, value);
    }

    // The address of the client is forwarded to the upstream, replacing the value
    // that the client could have sent: it must not be forgeable.
    if let Some(ip) = options.client_ip {
        builder = builder.header("x-forwarded-for", ip.to_string());
    }

    if options.proxy_headers {
        if let Some(host) = &original_host {
            builder = builder.header("x-forwarded-host", host.as_str());
        }

        builder = builder.header("x-forwarded-proto", sanitized_proto(options.proto));
        builder = builder.header(
            "forwarded",
            forwarded_header_value(
                original_host.as_deref(),
                options.proto,
                options.client_ip,
            ),
        );
    }

    let request = builder
        .body(Full::new(body))
        .map_err(|err| format!("Cannot build the upstream request: {}", err))?;

    let response = timeout(IO_TIMEOUT, sender.send_request(request))
        .await
        .map_err(|_| "The upstream did not answer before the timeout.".to_string())?
        .map_err(|err| format!("The upstream request failed: {}", err))?;

    let (parts, body) = response.into_parts();

    // A declared length larger than the cap is rejected before any byte is read.
    if let Some(length) = parts
        .headers
        .get(hyper::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
    {
        if length > MAX_RESPONSE_SIZE {
            return Err(format!(
                "The upstream response exceeds the maximum size allowed ({} bytes).",
                MAX_RESPONSE_SIZE
            ));
        }
    }

    let limited = Limited::new(body, MAX_RESPONSE_SIZE);
    let bytes = timeout(IO_TIMEOUT, limited.collect())
        .await
        .map_err(|_| "The upstream response timed out.".to_string())?
        .map_err(|err| {
            format!(
                "Cannot read the upstream response (it may exceed the {} byte limit): {}",
                MAX_RESPONSE_SIZE, err
            )
        })?
        .to_bytes();

    let mut response = Response::from_parts(parts, Full::new(bytes));

    // The hop-by-hop headers belong to the connection with the upstream and must
    // not be forwarded to the client. The length is recalculated by hyper.
    response.headers_mut().remove(hyper::header::CONTENT_LENGTH);
    response.headers_mut().remove(TRANSFER_ENCODING);
    response.headers_mut().remove(hyper::header::CONNECTION);
    response.headers_mut().remove(hyper::header::PROXY_AUTHENTICATE);
    response.headers_mut().remove(hyper::header::PROXY_AUTHORIZATION);

    if let Ok(keep_alive) = hyper::header::HeaderName::from_bytes(b"keep-alive") {
        response.headers_mut().remove(keep_alive);
    }

    Ok(response)
}

/**
 * Performs the WebSocket handshake against the upstream server.
 *
 * Returns the connection and the raw bytes of the response, so the caller can
 * forward the handshake to the client and tunnel the rest of the stream.
 */
pub async fn handshake(
    upstream: &Upstream,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    options: ForwardOptions<'_>,
) -> Result<(UpstreamIo, Vec<u8>, usize), String> {
    let original_host = sanitized_host(headers);
    let mut stream = connect_upstream(upstream, options.tls).await?;

    let path = uri
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    let mut request = format!("{} {} HTTP/1.1\r\n", method.as_str(), path);
    request.push_str(&format!("Host: {}\r\n", upstream.authority()));

    for (name, value) in headers.iter() {
        if name == HOST
            || name == CONNECTION
            || name == TRANSFER_ENCODING
            || name == UPGRADE
            || name == hyper::header::CONTENT_LENGTH
            // The forwarding information is set by the proxy, never by the client.
            || name.as_str().eq_ignore_ascii_case("forwarded")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-for")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-host")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-proto")
        {
            continue;
        }
        request.push_str(&format!(
            "{}: {}\r\n",
            name.as_str(),
            value.to_str().unwrap_or_default()
        ));
    }

    if let Some(ip) = options.client_ip {
        request.push_str(&format!("X-Forwarded-For: {}\r\n", ip));
    }

    if options.proxy_headers {
        if let Some(host) = &original_host {
            request.push_str(&format!("X-Forwarded-Host: {}\r\n", host));
        }

        request.push_str(&format!(
            "X-Forwarded-Proto: {}\r\n",
            sanitized_proto(options.proto)
        ));
        request.push_str(&format!(
            "Forwarded: {}\r\n",
            forwarded_header_value(original_host.as_deref(), options.proto, options.client_ip)
        ));
    }

    request.push_str("Connection: Upgrade\r\n");
    request.push_str("Upgrade: websocket\r\n");
    request.push_str("\r\n");

    timeout(IO_TIMEOUT, async {
        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|err| format!("Cannot send the upgrade request: {}", err))?;
        stream
            .flush()
            .await
            .map_err(|err| format!("Cannot flush the upgrade request: {}", err))
    })
    .await
    .map_err(|_| "The upgrade request timed out.".to_string())??;

    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];

    let read_head = async {
        loop {
            let read = stream
                .read(&mut chunk)
                .await
                .map_err(|err| format!("Cannot read the upgrade response: {}", err))?;

            if read == 0 {
                return Err(
                    "The upstream closed the connection during the handshake.".to_string(),
                );
            }

            buffer.extend_from_slice(&chunk[..read]);

            if let Some(position) = find_head_end(&buffer) {
                return Ok(position);
            }

            if buffer.len() > 64 * 1024 {
                return Err("The upgrade response is too large.".to_string());
            }
        }
    };

    let head_end = timeout(IO_TIMEOUT, read_head)
        .await
        .map_err(|_| "The upgrade response timed out.".to_string())??;

    Ok((stream, buffer, head_end))
}

/**
 * Reads the body of a response that is not an upgrade, according to its
 * `Content-Length`.
 *
 * The bytes already read from the stream are the first ones of the body.
 */
pub async fn read_body(
    stream: &mut UpstreamIo,
    leftover: &[u8],
    headers: &HeaderMap,
    max_size: usize,
) -> Result<Vec<u8>, String> {
    let expected = headers
        .get(hyper::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);

    if expected > max_size {
        return Err(format!(
            "The upstream response exceeds the maximum size allowed ({} bytes).",
            max_size
        ));
    }

    let mut body = leftover.to_vec();

    if body.len() >= expected {
        body.truncate(expected);
        return Ok(body);
    }

    let mut buffer = vec![0u8; expected - body.len()];

    if let Ok(read) = stream.read(&mut buffer).await {
        body.extend_from_slice(&buffer[..read]);
    }

    body.truncate(expected);
    Ok(body)
}

/**
 * Finds the end of the HTTP head (`\r\n\r\n`) inside a buffer.
 *
 * It returns the position **after** the marker, so the bytes that follow are the
 * beginning of the body and not the end of the head.
 */
fn find_head_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|position| position + 4)
}

/**
 * Parses the status code and the headers of a raw HTTP response head.
 */
pub fn parse_head(head: &[u8]) -> Result<(StatusCode, HeaderMap), String> {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");

    let status_line = lines
        .next()
        .ok_or_else(|| "The upstream response is empty.".to_string())?;

    let mut parts = status_line.split_whitespace();
    let _version = parts.next();
    let code: u16 = parts
        .next()
        .and_then(|value| value.parse().ok())
        .ok_or_else(|| format!("Invalid upstream status line: {}", status_line))?;

    let mut headers = HeaderMap::new();

    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim();
            let value = value.trim();
            if let (Ok(name), Ok(value)) = (
                hyper::header::HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(value),
            ) {
                headers.append(name, value);
            }
        }
    }

    Ok((StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY), headers))
}

/**
 * Size of the buffers used to pump the bytes between both sides of the tunnel.
 */
const TUNNEL_BUFFER_SIZE: usize = 16 * 1024;

/**
 * Tunnels the bytes between the client and the upstream server.
 *
 * The leftover bytes already read from the upstream are sent first, so no frame is
 * lost between the handshake and the tunnel.
 */
pub async fn tunnel<T, U>(
    mut client: T,
    mut upstream: U,
    leftover: Vec<u8>,
) -> io::Result<()>
where
    T: AsyncRead + AsyncWrite + Unpin,
    U: AsyncRead + AsyncWrite + Unpin,
{
    // The buffers need capacity: reading into an empty buffer would be reported
    // as the end of the stream.
    let mut to_client = vec![0u8; TUNNEL_BUFFER_SIZE];
    let mut to_upstream = vec![0u8; TUNNEL_BUFFER_SIZE];

    if !leftover.is_empty() {
        client.write_all(&leftover).await?;
        client.flush().await?;
    }

    loop {
        tokio::select! {
            read = client.read(&mut to_upstream) => {
                let count = read?;
                if count == 0 {
                    break;
                }
                upstream.write_all(&to_upstream[..count]).await?;
                upstream.flush().await?;
            }
            read = upstream.read(&mut to_client) => {
                let count = read?;
                if count == 0 {
                    break;
                }
                client.write_all(&to_client[..count]).await?;
                client.flush().await?;
            }
        }
    }

    Ok(())
}
