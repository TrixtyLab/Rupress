# Architecture

rupress is an **HTTP engine written in Rust** with an **API written in JavaScript**. Each layer
does what it does best: Rust takes care of the socket, the routing and the protections;
JavaScript takes care of the logic of the application.

```
        JavaScript                        Rust (Tokio + Hyper)
  ┌──────────────────────┐        ┌──────────────────────────────────┐
  │  serve() / App       │        │  HTTP engine                     │
  │  http.js  (statuses) │ ─────▶ │  · Router (matchit)              │
  │  validation.js       │ N-API  │  · Rate limiter                  │
  │  hooks (auth/store)  │ ◀─────▶│  · Auth, sessions, CSRF          │
  │  cli.js (rupress)    │        │  · Multipart + body limits       │
  └──────────────────────┘        │  · Security headers              │
                                  │  · Static mounts + clean URLs    │
                                  │  · SPA fallback per mount        │
                                  │  · Proxy + WebSocket tunnel      │
                                  │  · TLS for the HTTPS proxy       │
                                  │  · Interim (1xx) responses       │
                                  └──────────────────────────────────┘
```

Static credentials (API keys, JWT), sessions, cookies, CSRF and multipart bodies are handled in
Rust. Optional JavaScript hooks (`security.auth.provider`, `resolveUser`, external session
store) are called across the same N-API boundary through a request/response bridge. The `rupress`
command line (`bin/rupress.js` → `cli.js`) is another JavaScript client of `serve()`: it parses
flags and the optional JSON config, assembles the schema, resolves the port and calls the same
engine. See [CLI](./cli.md).

---

## The split

### Rust (`src/server/`)

| File | Responsibility |
| --- | --- |
| `server.rs` | The engine: accept connections, apply the protections, resolve the routes, load sessions, validate CSRF, parse multipart, dispatch to the handler, resolve the static mounts (clean URLs, directory index, SPA per mount) and build the response. |
| `router.rs` | The method router (based on `matchit`), the fallback, the static mounts and the normalization of their prefixes. |
| `security.rs` | The fixed window rate limiter. |
| `auth.rs` | The API keys, the JWT verification and the permissions of the routes. |
| `session.rs` | The in-memory session store, session/CSRF options, cookie serialization and session update parsing. |
| `hooks.rs` | The async bridge to JavaScript hooks: request ids, timeouts, bounded pending calls and error mapping. |
| `proxy.rs` | The reverse proxy and the WebSocket tunnel. |
| `tls.rs` | The TLS client used by the HTTPS proxy. |
| `mime.rs` | The MIME types (including `.webmanifest`, `.vtt` and `.m3u8`) and the cache policy. |
| `url.rs` | The percent-encoding decoding. |
| `types.rs` | The contract between Rust and JavaScript (the N-API objects, including hook payloads). |
| `app.rs` | The application binding (`App`) and the configuration. |

### JavaScript (`src/js/`)

| File | Responsibility |
| --- | --- |
| `http.js` | The HTTP status system: registry, classes, factories and helpers. |
| `validation.js` | The declarative validation of the fields, the query and the parameters. |
| `index.js` | The server API: `serve()`, `App`, the validation of static mounts and clean URLs, the context, the hook dispatcher and the normalization of the responses (cookies, session updates, CSRF, multipart). |
| `cli.js` | The `rupress` command: flags, JSON config parsing, port probing, schema assembly, banner, clipboard and signal shutdown. |
| `index.d.ts` | The TypeScript types. |
| `errors.js` | A compatibility proxy that re-exports `http.js`. |

---

## The flow of a request

| Step | What happens |
| --- | --- |
| **Connection** | Tokio accepts the socket and a wrapper (`InterimIo`) is created, able to write the 1xx responses before the final one. |
| **IP rules** | `allowIps` / `denyIps` are checked against the resolved client address before anything else (`403`). |
| **Rate limit** | The quota of the client is checked (by IP or by credential). When it is exceeded, the answer is `429` with `Retry-After`. It runs before the authentication. |
| **CORS** | When it is enabled and the request is a preflight (`OPTIONS` + `Origin` + `Access-Control-Request-Method`), the preflight is answered (`204`) before the authentication. A bare `OPTIONS` still reaches the routes. |
| **Route match** | The path and method are matched before the credentials are resolved, so a `public` route or the `404`/static/proxy fallback can be known when choosing the authentication policy. |
| **Session load** | Cookies are parsed once. If sessions are enabled, the session cookie is loaded from the in-memory store or through `session.store.load`; otherwise a lazy transient session is created. Expired/invalid entries are ignored. |
| **Authentication** | The identity is resolved: a header credential (`x-api-key` or `Authorization`) is verified in Rust (static keys/JWT) or through `provider`; otherwise the session user is used; otherwise anonymous access is allowed only for `public`/`allowAnonymous`. `resolveUser` refreshes or revokes the identity. Invalid header credentials never fall back to the session. |
| **Upgrade** | When the request asks for a protocol upgrade and a proxy route handles it, the handshake is completed with the upstream and the connection is tunnelled. |
| **Body** | It is read with the `maxBodySize` limit; when it is exceeded, the answer is `413`. |
| **Route found** | Permissions are checked (`403`); `multipart/form-data` is parsed for this matched route (`400` malformed, `413` over the limit); CSRF validates unsafe methods unless the route opted out or a header credential authenticated the request (`403`); then the request is dispatched to JavaScript through a *threadsafe function*. |
| **Finalization** | The session update is persisted before the response is built (store failures can still answer `503`/`500`); pending cookies and the session cookie are appended as separate `Set-Cookie` headers; interim responses are queued before the final body. |
| **405** | When another method matches the path, the answer is `405` with `Allow`. It happens before the fallback and the static files. |
| **`notFound`** | When no route matches and the schema has a `notFound` hook, it is dispatched before the static files, the proxy and the SPA. |
| **Static files** | When there was no match (and no `notFound`), the longest matching mount on a segment boundary is selected. Dotfiles and traversal attempts answer `404` before this step (`.well-known` is the exception). Clean URLs answer `301` for an existing `.html` file and resolve `/path` to `path.html`; otherwise the exact file or the directory `index.html` is served. |
| **Proxy** | When there was no match and there is a proxy route, the request is delegated with the raw body bytes untouched. |
| **SPA** | When there was no match and the matched mount has an entry point (or the root mount inherits the global `spa` value), it is served. |
| **404** | When nothing matches, the standard JSON envelope is answered. |

---

## The 1xx (interim) responses

Hyper **cannot** return a `1xx` as the final response: it turns it into a `500`. That is the
correct behaviour of HTTP/1.1, where a `1xx` is always interim.

To support it, rupress solves it in two parts:

- The `InterimIo` wrapper keeps the bytes of the 1xx responses in a queue and writes them to
  the socket **before** hyper encodes the final response.
- The service returns the interim response in the `interim` field of the native object, and the
  engine serializes it raw (`HTTP/1.1 103 Early Hints\r\n...`).

```js
'GET /early-hints': () => new EarlyHints({ link: '</app.css>' }).withFinal(ok({ ready: true }))
```

---

## Authentication without a round trip

Static credentials are verified in Rust, so the request does not have to travel to JavaScript to
be authorized:

- The API key is indexed by its SHA-256 digest and compared in **constant time**, so the raw
  secret is never kept in memory and the lookup does not depend on the number of keys.
- The JWT is verified (signature, `exp`, `nbf`, `iss`, `aud`) with HMAC-SHA256 (`HS256`) or
  `ring` for the asymmetric `RS256` and `ES256` keys.
- The identity is attached to the request (`ctx.user`).

The permissions of the route travel with the handler registration, so the check is a simple
comparison when the route is resolved. When credentials live elsewhere, `provider`,
`resolveUser` and the optional session store are JavaScript hooks invoked from Rust through
the bridge described below.

---

## The hook bridge

Sessions can be persisted in any database and credentials can be validated against one through
JavaScript hooks without moving the HTTP engine out of Rust:

```
Rust (hook runtime)                    JavaScript (event loop)
  invoke(kind, payload, timeout)         dispatcher(request)
    ├─ allocate id                         ├─ run provider / resolveUser / store hook
    ├─ store a oneshot sender              ├─ { ok: true, value } or { ok: false, error, status? }
    ├─ TSFN call (non-blocking) ────────▶  └─ native.resolveHook(id, outcome)
    └─ await oneshot / timeout ◀──────────┘
```

- Each call gets a numeric id and a bounded entry in a pending map (`MAX_PENDING_HOOKS = 4096`);
  the queue of the dispatcher is bounded too.
- Arguments and results are serialized as JSON; `undefined` becomes `null`.
- The dispatcher never rejects: a thrown `HttpError` produces its status, other errors become a
  failure outcome, and a hook that never answers hits the timeout (`hookTimeout` or
  `storeTimeout`).
- The runtime maps an outcome to an HTTP answer: timeout → `503`, `HttpError` → its status,
  failure or invalid shape → generic `500` with a `stderr` log, and `null`/`undefined` for the
  auth hooks → `401`.

---

## The build pipeline

The project has **two sources of truth** separated: the Rust code and the JavaScript code.
`dist/` is a generated artifact.

```
src/js/*.js  ─┐
              ├─► scripts/build.js ─► dist/*.js  +  dist/{win,lin}.node  +  dist/index.d.ts
src/server/  ─┘         │
                        └─► cargo build (debug | release [--target <triple>])
```

`scripts/build.js` compiles the Rust crate with cargo (optionally for another target triple),
copies the library into a platform-specific binding (`win.node`, `lin.node`, ...) resolving the
name of the platform (`server.dll`, `libserver.so`), copies `src/js/*.js` and `src/js/*.d.ts` into
`dist/`, cleans the leftovers of previous builds (`*.old` and the old monolithic `index.node`)
and **verifies** that the output is complete: when something is missing the build fails.

The loader in `src/js/index.js` selects the binding that matches `process.platform` and
`process.arch`, so one published tarball contains the binaries of every supported platform
without ever trying to load a foreign one.

The `prepack` hook runs `build:js --require-all`, so the published package **always** includes
the native binaries of Windows and Linux, the JavaScript layer and the types. macOS builds are
currently disabled.

> **Why the code does not live in `dist/`**: `dist/` is the output folder. If the code were
> there, any build that regenerated it would take the whole implementation with it. With the
> source in `src/js/` and the copy in the build, the result is always reproducible.

---

## The JavaScript ↔ Rust boundary

The contract lives in `src/server/types.rs`:

```rust
#[napi(object)]
pub struct JsRequest {
    pub method: String,
    pub path: String,
    pub pathname: String,
    pub params: HashMap<String, String>,
    pub query: HashMap<String, String>,
    pub query_all: Option<HashMap<String, Vec<String>>>,
    pub headers: HashMap<String, String>,
    pub body: Option<String>,
    pub cookies: Option<HashMap<String, String>>,
    pub session: Option<JsSessionState>,
    pub csrf: Option<JsCsrfState>,
    pub multipart: Option<JsMultipart>,
    pub user: Option<JsUser>,
}

#[napi(object)]
pub struct JsResponse {
    pub status: Option<u16>,
    pub headers: Option<HashMap<String, String>>,
    pub cookies: Option<Vec<String>>,
    pub body: Option<String>,
    pub binary: Option<Buffer>,
    pub interim: Option<JsInterimResponse>,
    /// JSON-encoded session update emitted by the JavaScript session wrapper.
    pub session: Option<String>,
}
```

The handler is registered with a N-API *threadsafe function* with a **bounded queue** (1024
elements): when the Node.js event loop is blocked, the requests are rejected with a `500`
instead of growing the heap without limits. Cookies are sent as independent `set-cookie`
headers, and the session update is a JSON string validated in Rust (id/token format, data
object at most 64 KiB) before being persisted.

---

## Design decisions

| Decision | Reason |
| --- | --- |
| The status is a `u16` and not an enum | It allows any code of the HTTP registry, including the rarely used ones. |
| The errors share a JSON envelope | The client always receives the same shape, no matter where the error comes from. |
| The proxy goes **after** the routes | The API routes are never lost behind the dev server. |
| The static files are canonicalized | It is the correct way to block the traversal (it also works with symbolic links). |
| Mounts resolve by the longest prefix | Nested mounts keep working regardless of declaration order and a mount never captures sibling paths. |
| The dispatch queue is bounded | A blocked event loop must not be able to exhaust the memory. |
| The authentication runs in Rust | No round trip per request, and the comparison is constant time. |
| JavaScript hooks go through a bounded request/response bridge | Credentials and session stores can live in any database while the HTTP engine stays in Rust; ids, timeouts and a bounded pending map keep a blocked event loop from leaking memory. |
| Sessions are issued lazily and rotated on login | Anonymous visitors get no cookie, and fixing a session after login prevents session fixation. |
| CSRF is automatic with sessions and constant time | State-changing browser requests are protected without extra configuration; header-authenticated machine traffic stays stateless. |
| TLS uses `rustls` | Pure Rust: no OpenSSL dependency and the same behaviour on every platform. |
| The CLI is a JavaScript wrapper around `serve()` | Static builds reuse the exact engine and defaults of the API; JSON configuration needs no application runtime and adds no dependencies. |
