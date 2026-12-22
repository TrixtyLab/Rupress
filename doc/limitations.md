# Limitations

Rupress is deliberately small: an HTTP/1.1 server for APIs, static frontends and development
proxies. This page lists what it **does not** do, so you can decide when another tool belongs in
front of it or next to it.

---

## Transport and lifecycle

- **HTTP/1.1 only.** There is no HTTP/2, HTTP/3 or TLS listener. Client-facing TLS belongs in a
  reverse proxy (Caddy, nginx, a load balancer); the built-in TLS client is only used for HTTPS
  proxy upstreams.
- **Process signals are opt-in.** `close()` (on the `serve()` instance and on `App`) stops the
  listener and drains the active connections with a timeout. Signal handling is disabled by
  default: set `handleSignals: true` on `serve()` (or `new App({ handleSignals: true })`, or call
  `app.handleSignals()`) to wire `SIGINT` and `SIGTERM` to the same idempotent `close()`. The
  listeners are removed when the server closes or a signal arrives; registering them does not
  install a custom shutdown timeout or call `process.exit()`.
- **Access logs and request IDs are opt-in, with no metrics or tracing.** With
  `security.accessLog: true` each response (including `1xx` interim responses and errors) writes
  one `METHOD PATH STATUS DURATIONms` line to `stderr`; `security.requestId: true` accepts or
  generates `X-Request-Id` and includes it in the log. There are no structured logs, sampling,
  Prometheus endpoints or OpenTelemetry integration.
- **No streaming.** Request and response bodies are buffered in memory (see below), so
  Server-Sent Events and responses produced over time are not supported.

## Request bodies and uploads

- The body is buffered before the handler runs, with a default limit of **10 MB**
  (`security.maxBodySize`). Larger bodies answer `413`. There is no streaming or backpressure.
- JSON, `application/x-www-form-urlencoded` and `multipart/form-data` are parsed. A malformed
  JSON body is delivered as a string. A multipart body is parsed only for matched routes (proxy
  routes receive the raw bytes untouched): its text fields become `ctx.body`, its files are
  exposed in `ctx.files` as `Buffer`s, and a malformed payload answers `400` while a payload over
  `security.maxBodySize` answers `413`. Multipart parsing is buffered in memory within that
  limit; there is no streaming upload or disk storage, and text fields are decoded as UTF-8
  lossily. XML and binary form parsing are not implemented.
- The `fields` schema only runs on `POST`, `PUT` and `PATCH`.

## Static files and SPAs

- Every file is read into memory. The default limit is **32 MB** (`staticOptions.maxBytes`); the
  files above it answer `413`. The limit is independent of `security.maxBodySize`.
- `Range` (`206 Partial Content`, `416` when unsatisfiable, conditional `If-Range`), `ETag`
  (`If-None-Match`), `Last-Modified` (`If-Modified-Since`) and `304 Not Modified` are supported.
- **Compression is limited to static files.** Precompressed sibling files (`.br` and `.gz`) are
  served by default when the client sends `Accept-Encoding`; dynamic compression is opt-in with
  `staticOptions.compression` (gzip and Brotli, default threshold 1024 bytes). There is no zstd or
  deflate, no dynamic compression of route/proxy responses and no streaming compression; compressed
  output is buffered in memory. `Range` requests never use dynamic compression, and a sibling file
  always wins over recompressing the identity file.
- **Clean URLs** are opt-in in the API (`cleanUrls: true`) and enabled by default in the CLI:
  only existing `.html` files redirect on `GET`/`HEAD`, and extensionless paths resolve to
  `<path>.html`. There is no configurable trailing slash policy, no custom `redirects`/`rewrites`
  and no per-glob headers.
- **Static mounts** accept only `dir`, `spa` and `cleanUrls`. Cache, compression, CORS and
  security settings remain global, and the longest matching prefix on a segment boundary owns the
  request. A non-root mount without `spa` has no fallback; only the root mount inherits the global
  `spa` setting.
- The root `/` and every subdirectory resolve to their own `index.html` (`/docs` →
  `docs/index.html`). There is no directory listing.
- **Dotfiles are blocked** in the static files, the proxy and the SPA fallback, including `.env`
  and `.git`. The check runs on the decoded path, so `/%2eenv` is rejected too. `.well-known` is
  the only exception (the discovery documents are public). Without a `notFound` hook the path
  answers `404`; the hook still runs for it (it has the same precedence as for any other
  unmatched path).
- The SPA fallback only applies to `GET` and `HEAD`. Other methods keep the `404`.
- The `notFound` hook runs **before** the static files, the proxy and the SPA fallback, for every
  method. When it is configured it answers instead of them, including for existing files, dotfiles
  and traversal-shaped paths. A `405` is decided before the fallback, so `notFound` does not run
  for a wrong method.
- Symbolic links are allowed only when their canonical target stays inside the static root.

## Proxy and WebSocket

- Proxy routes are **prefixes**, with an optional `rewrite` that replaces the matched prefix and
  keeps the rest of the path and the query. There are no path parameters or regex rewrite rules.
- Request and response bodies are fully buffered. Proxy responses have a **32 MiB cap**; a larger
  upstream response answers `502`.
- The upstream connection has a 5 s connect timeout and a 30 s read timeout. There are no
  retries, circuit breakers or connection pooling.
- The upstream connection is HTTP/1.1. HTTP/2 upstreams are not supported.
- The proxy rebuilds the forwarding headers with the resolved client and request information:
  `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded`. Incoming values of
  those headers are stripped and can never be spoofed. `security.proxyHeaders: false` keeps the
  rebuilt `X-Forwarded-For` but omits the extra forwarding headers, and an unsafe `Host` is left
  out. `security.trustProxy` decides whether the incoming `X-Forwarded-For` is trusted (it is
  ignored by default).
- TLS upstreams are verified with the **Mozilla roots bundled by `webpki-roots`** by default.
  `security.tls.roots` selects `'bundled'`, `'system'` or `'both'`; `security.tls.ca` adds custom
  certificates on top of the selected roots. `security.tls.insecure` disables verification and is
  for development only.
- WebSocket is only **tunnelled** when an upgrade request matches a proxy route. There is no
  WebSocket server API, no message handling and no per-connection hook. Without a matching proxy
  route the server answers `501`.

## Authentication

- Authentication is **global**, but a route can opt out with `auth: { public: true }`: anonymous
  requests are accepted while a forged or expired credential is still rejected. `allowAnonymous`
  is global too.
- Credentials are read from headers (`x-api-key` and `Authorization: Bearer <token>`) or from
  the session cookie when sessions are enabled. There are no query-string credentials or custom
  extractors beyond the `provider` / `resolveUser` hooks.
- API keys are hashed at startup and looked up in O(1), so a large number of keys does not slow
  the verification. Database-backed API keys and opaque bearer tokens can be validated through
  `security.auth.provider`, and `security.auth.resolveUser` can refresh or revoke any identity
  (including session users) on every request; both hooks use JavaScript callbacks with a
  timeout, so they add an event-loop round trip when enabled.
- JWT supports **HS256**, **RS256** and **ES256**. Asymmetric keys are configured statically with
  `jwt.publicKeys` or `jwt.jwks` as PEM (`SPKI` or `PKCS#1` RSA) or JWK (`RSA` or `EC` P-256) with
  an optional `kid`; `jwt.algorithms` narrows the accepted algorithms. There is no remote JWKS
  endpoint (`jwksUri` is rejected), no automatic key rotation, no built-in revocation list and
  no refresh flow. Other algorithms such as RS512, PS256 or ES384 are not implemented. `exp`,
  `nbf`, `iss` and `aud` are verified. JWT is intended for services, system jobs and high-rank
  administrators, not as a browser session mechanism.
- Sessions have no built-in login flow or UI: `session.login(user)` rotates the session and
  attaches an already verified identity. The default store is in memory and per process (bounded
  by `maxSessions`); for multiple instances or persistence, provide `security.session.store`
  hooks backed by your own database or Redis. Session data must be JSON and at most 64 KiB;
  expiry is absolute and the session cookie is not refreshed on same-id updates. Cookies are not
  signed or encrypted.
- CSRF protection covers `POST`, `PUT`, `PATCH` and `DELETE` with one global header (`x-csrf-token`)
  and body field (`_csrf`); header-authenticated requests and routes or groups with
  `csrf: false` are exempt. Session mode stores the token in the session (rotated on
  `login`/`regenerate`); cookie mode is a double-submit cookie that the client must read to send
  the token. There is no per-route token source or HMAC-signed token format.

## Rate limiting

- The limiter is a **fixed window in memory, per process**. Several instances each have their own
  quota; a shared limiter belongs at the edge.
- It runs **before authentication and before the CORS preflight**, so invalid credentials and
  preflight requests also consume quota.
- With `keyBy`, the raw header value is hashed and used as the bucket. Rotating the header (even an
  invalid API key) creates a new bucket and bypasses the quota. Use it together with the
  authentication layer, assuming the limiter runs first and therefore cannot validate the key.
- `X-Forwarded-For` is only honoured when `security.trustProxy` lists the peer (or is `true`).
  Otherwise clients behind a NAT or a reverse proxy share the IP bucket and a forged header is
  ignored.
- The client map is bounded: the expired entries are evicted when the limit is reached, so a
  flood of unique identities does not grow the memory without bound.

## Declarative validation

- Validation stops at the **first error** by default; `validation.collectErrors` reports every
  invalid field at once in `details.errors`.
- `query` and `params` schemas are flat. Arrays are split by commas (`?tags=a,b,c`) and the
  elements can be validated with `items` and `uniqueItems`, just like body arrays.
- String values are converted to the declared type in every source. A JSON body normally already
  carries its types, so the conversion mostly matters for `query` and `params`.
- The request is **not mutated**: the validated copies are returned and assigned to the context.
- `required` treats `undefined`, `null` and `''` as missing, so an empty string cannot satisfy a
  required string field.
- `pattern` is a JavaScript regular expression; `patternFlags` adds its flags. `enum` is compared
  with `includes`.
- There is no JSON Schema, union, `oneOf`, discriminated union or conditional validation.

## Routing, hooks and RPC

- `before`, `after` and `notFound` exist globally, per route and per group (`group()` and
  `App.group()`). A group prefixes its routes and merges `auth` (`permissions`, `anyOf`,
  `public`) and hooks: global → group → route on the way in, and the reverse on the way back.
  Groups cannot declare reserved schema options such as `security`, `proxy` or `static` inside
  their route map, and there is no host-based or wildcard mounting. `before` short-circuits when
  it returns a value; `after` wraps the result.
- The `405 Method Not Allowed` is answered before the static files, the proxy and the SPA, and the
  `notFound` hook does not run for it. The `Allow` header lists the registered methods.
- A plain function under a path key (`'/path': handler`) is registered for **`GET` only**. Use the
  verb keys (`'/path': { GET, POST }`) or `'VERB /path'` for the other methods.
- Duplicate query keys keep the last value in `ctx.query` (`?a=1&a=2` → `'2'`); `ctx.queryAll`
  keeps every value.
- `ctx.path` is the **raw** request path (still percent-encoded); `ctx.pathname` is the decoded
  one. `ctx.params` and `ctx.query` are decoded.
- RPC actions are exposed only as `GET /rpc/<name>` and `POST /rpc/<name>`.
- Route parameters support `:name`, `:name*` and `{name}`; a catch-all must be the last segment.

## Imperative API

`new App()` covers routes, `group()`, static files, `staticOptions`, `spa`, `cleanUrls`, `cache`,
`proxy`, `cors`, `security`, `notFound`, `before`, `after`, `handleSignals()`, `listen()` and
`close()`. `app.static(prefix, dir, { spa, cleanUrls })` validates the directory and options at
registration time.

## CORS and browser protections

- `cors: true` keeps the permissive defaults (`*`, every method, every header, one day of max
  age). `cors: { origins, methods, headers, credentials, maxAge }` restricts the layer; with
  credentials the origin of the request is echoed, because `*` cannot be combined with
  credentials.
- The preflight is answered before authentication but after the rate limit.
- CSRF protection is automatic with sessions (and opt-in with `security.csrf: true` in cookie
  mode). It covers the unsafe methods and leaves safe methods, header-authenticated requests and
  routes with `csrf: false` exempt; see above for its limits.
- `security.headers: false` disables every browser security header, and an object overrides
  individual values or omits them with `false`; `Content-Security-Policy` and
  `Strict-Transport-Security` are only sent when configured. The default browser headers are
  `X-Content-Type-Options`, `X-Frame-Options`, `X-XSS-Protection` and `Referrer-Policy`.
- IP access rules are configured with `security.allowIps` and `security.denyIps` (IPs or CIDR
  ranges; deny wins over allow) and are evaluated against the resolved client IP. There is no
  per-route IP policy and no dynamic firewall or fail2ban integration.

## Command line interface

- `rupress` is a **JavaScript wrapper over `serve()`** for built static files: it validates the flags
  and optional JSON config (`.rupressrc.json` or `-c`), builds the static schema and starts the
  same engine. It never loads JavaScript configuration and cannot register routes, hooks,
  authentication or sessions; use `serve()` for those.
- There is **no SPA auto-detection**: `-s` / `--single` is required to serve the entry point for
  unknown routes, so multi-page sites and static exports keep answering `404`.
- There is **no SSR, ISR, framework runtime, bundling or HMR**. Only the output directory is
  served; during development, explicit `proxy` routes can forward missing paths and WebSocket
  upgrades to the framework dev server (see [CLI](./cli.md)).
- No directory listing, `rewrites`, `redirects`, `trailingSlash`, render-single mode or per-glob
  headers. Flat headers come from `security.headers`, and per-mount `spa`/`cleanUrls` are the only
  mount-level overrides.
- When the requested port is occupied, the CLI probes the following ports up to `65535` unless
  `-u` / `--no-port-switching` is passed. Clipboard copy is best-effort, only on an interactive
  terminal and skipped with `-n` / `--no-clipboard`.

## Platform and packaging

- The published package ships native bindings for **Windows x64** and **Linux x64** only. macOS
  builds are disabled; arm64 variants can be built from source with `--target` but are not part of
  the published artifacts.
- The package is **ESM only**: there is no CommonJS entry point.
- **Node.js 26 or newer** is required.
- The CLI entry point (`bin/rupress.js`) and its implementation (`dist/cli.js`) are plain
  JavaScript; no runtime dependencies or framework packages are installed.
- Structured logging, persistence, clustering, hot reload and JavaScript configuration files are
  left to the application.
