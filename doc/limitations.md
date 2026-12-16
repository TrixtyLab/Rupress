# Limitations

Rupress is deliberately small: an HTTP/1.1 server for APIs, static frontends and development
proxies. This page lists what it **does not** do, so you can decide when another tool belongs in
front of it or next to it.

---

## Transport and lifecycle

- **HTTP/1.1 only.** There is no HTTP/2, HTTP/3 or TLS listener. Client-facing TLS belongs in a
  reverse proxy (Caddy, nginx, a load balancer); the built-in TLS client is only used for HTTPS
  proxy upstreams.
- **No signal handling.** `close()` (on the `serve()` instance and on `App`) stops the listener
  and drains the active connections with a timeout, but the process signals are not wired: call
  it from your own `SIGTERM`/`SIGINT` handler.
- **No access logs, metrics or tracing.** Only application errors and 5xx responses are written
  to `stderr`; there are no request IDs, timings or Prometheus endpoint.
- **No streaming.** Request and response bodies are buffered in memory (see below), so
  Server-Sent Events and responses produced over time are not supported.

## Request bodies and uploads

- The body is buffered before the handler runs, with a default limit of **10 MB**
  (`security.maxBodySize`). Larger bodies answer `413`. There is no streaming or backpressure.
- JSON and `application/x-www-form-urlencoded` are parsed. A malformed JSON body is delivered as
  a string. Multipart, XML and binary form parsing are not implemented.
- The `fields` schema only runs on `POST`, `PUT` and `PATCH`.

## Static files and SPAs

- Every file is read into memory. The default limit is **32 MB** (`staticOptions.maxBytes`); the
  files above it answer `413`. The limit is independent of `security.maxBodySize`.
- `Range` (`206 Partial Content`, `416` when unsatisfiable, conditional `If-Range`), `ETag`
  (`If-None-Match`), `Last-Modified` (`If-Modified-Since`) and `304 Not Modified` are supported.
  There is no gzip/brotli compression.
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
- `X-Forwarded-For` is rebuilt with the resolved client address and the hop-by-hop headers are
  stripped; the forwarded headers are not configurable. `security.trustProxy` decides whether the
  incoming `X-Forwarded-For` is trusted (it is ignored by default).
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
- Credentials are read from headers only: `x-api-key` and `Authorization: Bearer <jwt>`. There are
  no cookies, sessions, query-string credentials or custom extractors.
- API keys are hashed at startup and looked up in O(1), so a large number of keys does not slow
  the verification.
- JWT only supports **HS256** (HMAC-SHA256). There is no RS256/ES256, no `kid`/JWKS, no automatic
  key rotation, no revocation list and no refresh flow. `exp`, `nbf`, `iss` and `aud` are verified.
- There is no session store, CSRF protection or login flow.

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
- `query` and `params` schemas are flat. Arrays are split by commas (`?tags=a,b,c`) and there is no
  schema for the items of an array.
- String values are converted to the declared type in every source. A JSON body normally already
  carries its types, so the conversion mostly matters for `query` and `params`.
- The request is **not mutated**: the validated copies are returned and assigned to the context.
- `required` treats `undefined`, `null` and `''` as missing, so an empty string cannot satisfy a
  required string field.
- `pattern` is a JavaScript regular expression; `patternFlags` adds its flags. `enum` is compared
  with `includes`.
- There is no JSON Schema, union, `oneOf`, discriminated union or conditional validation.

## Routing, hooks and RPC

- `before`, `after` and `notFound` exist globally **and per route** (`before`/`after` inside a
  route definition). There are no route groups or mounting. `before` short-circuits when it
  returns a value; `after` wraps the result.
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

`new App()` covers routes, static files, `staticOptions`, `spa`, `cache`, `proxy`, `cors`,
`security`, `notFound`, `before`, `after`, `listen()` and `close()`. `app.static()` validates that
the directory exists at registration time.

## CORS and browser protections

- `cors: true` keeps the permissive defaults (`*`, every method, every header, one day of max
  age). `cors: { origins, methods, headers, credentials, maxAge }` restricts the layer; with
  credentials the origin of the request is echoed, because `*` cannot be combined with
  credentials.
- The preflight is answered before authentication but after the rate limit.
- There is no CSRF protection, no HSTS, no Content-Security-Policy and no IP allowlist. The default
  browser headers are only `X-Content-Type-Options`, `X-Frame-Options`, `X-XSS-Protection` and
  `Referrer-Policy`.

## Platform and packaging

- The published package ships native bindings for **Windows x64** and **Linux x64** only. macOS
  builds are disabled; arm64 variants can be built from source with `--target` but are not part of
  the published artifacts.
- The package is **ESM only**: there is no CommonJS entry point.
- **Node.js 26 or newer** is required.
- Logging, persistence, clustering, hot reload and configuration files are left to the
  application.
