# Security

rupress applies the following protections **automatically**, without configuring anything. Most
of them are tunable; the header limits, the slowloris timeout and the capacity of the rate
limiter are fixed.

---

## Summary

| Protection | Detail | Default |
| --- | --- | --- |
| **Request limit** | Fixed window per client. The `429` answer includes `Retry-After` with the real window and the standard JSON envelope. | 100 requests / 10 s |
| **Maximum body** | The body of the request is cut when it exceeds the limit; the answer is `413`. | 10 MB |
| **Headers** | Maximum number of headers and maximum size per request; when exceeded it answers `431` and closes the connection. | 100 headers / 64 KB |
| **Slowloris** | The client has a limited time to send the complete headers; otherwise the connection is closed. | 15 s |
| **Path traversal** | The decoded path is checked before the static files, the proxy and the SPA; the static files are also resolved with canonical paths validated against the root directory. | Enabled |
| **Hidden files** | The decoded components starting with `.` are not served by the static files, the proxy or the SPA (`.env`, `.git`, `%2eenv`…). Without a `notFound` hook they answer `404`; the hook still runs for them. | Enabled |
| **Static file size** | The files bigger than the limit are rejected with `413` instead of exhausting the memory. | 32 MB (`staticOptions.maxBytes`) |
| **Clean URL redirects** | `.html` files redirect on `GET`/`HEAD` only when the file exists; `Location` is a safe single-slash path, dotfiles and traversal never redirect, and the response carries the CORS and security headers. | When `cleanUrls` is enabled |
| **Header injection** | The names are normalized to lowercase and the values with control characters are discarded. | Enabled |
| **Response integrity** | The statuses are validated (only 100–599) and every error uses the same JSON envelope. | Enabled |
| **Memory** | The queue of dispatches towards the event loop is bounded and the pending requests are always released. | Enabled |
| **Authentication** | API keys and JWT (`HS256`, `RS256`, `ES256`) verified in Rust, in constant time, with optional database-backed `provider`/`resolveUser` hooks. | Disabled |
| **Sessions** | Server-side sessions with an `HttpOnly` cookie (`sid`), lazy issuance and rotation on `login`/`regenerate`; in-memory or external store hooks. | Disabled |
| **CSRF** | Constant-time token validation on unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`); enabled automatically with sessions (session mode) or opt-in in cookie mode. | With sessions |
| **CORS** | Opt in: disabled by default; `cors: true` uses the permissive defaults and an object restricts origins, methods, headers and credentials. | Disabled |
| **Browser headers** | `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`… configurable or disabled with `security.headers`. | Enabled |
| **IP rules** | `allowIps` and `denyIps` accept addresses and CIDR ranges; deny wins over allow. | Disabled |
| **Proxy headers** | Rebuilds `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded`; incoming forwarding headers are stripped. | Enabled |
| **Access log** | One `METHOD PATH STATUS DURATIONms` line per response to `stderr`. | Disabled |
| **Request ID** | Accepts (sanitized) or generates `X-Request-Id`, echoes it and includes it in the access log. | Disabled |
| **Local listening** | The server binds to `127.0.0.1` unless another interface is given. | `127.0.0.1` |

---

## Configuration

```js
await serve(3000, {
  security: {
    rateLimit: { max: 100, windowSecs: 10, keyBy: 'x-api-key' },
    maxBodySize: 10 * 1024 * 1024,
    headers: {
      contentSecurityPolicy: "default-src 'self'",
      frameOptions: false
    },
    allowIps: ['127.0.0.1', '10.0.0.0/8'],
    denyIps: '203.0.113.0/24',
    proxyHeaders: true,
    accessLog: true,
    requestId: true,
    auth: {
      apiKeys: { 'key-alice': { name: 'alice', permissions: ['posts:read'] } },
      allowAnonymous: false
    },
    session: { maxAge: 86400, cookie: { secure: true } },
    csrf: true
  }
});
```

| `security` option | Type | Default | Description |
| --- | --- | --- | --- |
| `rateLimit` | `boolean \| object` | enabled | `false` disables it; `{ max, windowSecs, keyBy }` tunes the limit, the window and the identity of the client. |
| `maxBodySize` | `number` | `10485760` | Maximum size of the request body (in bytes). |
| `headers` | `boolean \| object` | `true` | Adds the browser security headers: `true` keeps the defaults, `false` disables every header and an object overrides individual values (`false` omits one). See below. |
| `allowIps` | `string \| string[]` | — | Addresses and CIDR ranges allowed to access the server (an empty list imposes no restriction). |
| `denyIps` | `string \| string[]` | — | Addresses and CIDR ranges rejected with `403`; deny wins over allow. |
| `proxyHeaders` | `boolean` | `true` | Adds `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded` when proxying, and strips incoming forwarding headers. |
| `accessLog` | `boolean` | `false` | Writes one line per response to `stderr` (`METHOD PATH STATUS DURATIONms`). |
| `requestId` | `boolean` | `false` | Sanitizes or generates `X-Request-Id`, echoes it in the response and includes it in the access log. |
| `auth` | `object` | — | The authentication layer. See [Authentication](./authentication.md). |
| `session` | `boolean \| object` | disabled | Enables server-side sessions. `true` keeps the defaults; an object tunes `name`, `maxAge`, `maxSessions`, `store`, `storeTimeout` and `cookie`. |
| `csrf` | `boolean \| object` | auto with sessions | CSRF protection. Enabled automatically with sessions (session mode); `true` enables cookie mode without sessions; `false` disables it globally; an object tunes `mode`, `header`, `field` and `cookie`. |
| `tls` | `object` | — | The TLS options of the proxy (`ca`, `insecure`, `roots`). |
| `trustProxy` | `boolean \| string \| string[]` | `false` | Proxies allowed to set the client address with `X-Forwarded-For` (see below). |

Disabling the request limit (development only):

```js
security: { rateLimit: false }
```

The header limits (100 headers / 64 KB), the 15 s header timeout and the 100 000 clients tracked
by the limiter are fixed; they cannot be changed from the schema.

---

## The trusted proxies

The address of the client is the one of the TCP peer. Behind a reverse proxy (nginx, Cloudflare
Tunnel, an ingress controller…) that peer is the proxy itself, so every request would share the
same identity. `trustProxy` tells the engine which peers may describe the client with
`X-Forwarded-For`:

```js
security: {
  trustProxy: ['127.0.0.1', '10.0.0.0/8']; // addresses and CIDR ranges
}
```

- `false` (default): the header is ignored, so it cannot be forged.
- `true`: every proxy is trusted. The engine prints a warning at startup; use it only behind a
  proxy you control.
- The list is resolved from right to left: the rightmost address that is **not** a trusted proxy
  is the client, so a header injected by the client is discarded.
- The resolved address is used by the IP rules, the rate limiter, the handlers and the proxy
  forwarding. The outgoing `X-Forwarded-For` is always rebuilt with that address, never copied
  verbatim.

---

## IP allow and deny rules

```js
security: {
  allowIps: ['192.168.0.0/16', '2001:db8::/32'],
  denyIps: '192.168.10.5'
}
```

- Both options accept a single string or an array of IPv4/IPv6 addresses and CIDR ranges. The
  rules are parsed at startup: an invalid address or prefix fails the startup instead of being
  silently ignored.
- The client address is the one resolved with `trustProxy` (the TCP peer when it is not
  configured).
- **Deny wins over allow**: an address matching `denyIps` is rejected even if it matches
  `allowIps`. An empty `allowIps` list imposes no restriction.
- The check runs before the rate limiter, CORS, authentication, the routes, the static files, the
  proxy, the SPA fallback and the `notFound` hook, so a rejected client cannot reach a handler or
  produce side effects.
- The answer is the standard `403` JSON envelope, with the same CORS and security headers as the
  rest of the responses:

```
HTTP/1.1 403 Forbidden
Content-Type: application/json

{"error":"Forbidden","status":403,"message":"The client IP address is not allowed to access this server.","timestamp":"..."}
```

---

## Browser security headers

Every response carries these headers by default:

| Header                 | Default value                      |
| ---------------------- | ---------------------------------- |
| `X-Content-Type-Options` | `nosniff`                        |
| `X-Frame-Options`      | `SAMEORIGIN`                       |
| `X-XSS-Protection`     | `0`                                |
| `Referrer-Policy`      | `strict-origin-when-cross-origin`  |

`Content-Security-Policy` and `Strict-Transport-Security` are **not** sent unless configured.

`security.headers` accepts:

- `true` or omitted: the defaults above.
- `false`: disables every one of them, including on error responses such as `403` and `404`.
- An object: starts from the defaults and overrides only the supplied keys. A string sets the
  header and `false` omits it.

```js
security: {
  headers: {
    contentSecurityPolicy: "default-src 'self'; img-src 'self' data:",
    strictTransportSecurity: 'max-age=31536000; includeSubDomains',
    frameOptions: 'DENY',
    referrerPolicy: false
  }
}
```

The available keys are `contentSecurityPolicy`, `strictTransportSecurity`, `frameOptions`,
`referrerPolicy`, `xContentTypeOptions` and `xXssProtection`. An unknown key or a value that is
not a string or `false` fails the startup. The resolved headers are attached to the application
responses, the static files and the generated responses (CORS preflight, `403`, `404`, `405`,
`413`, `429`, `5xx`…).

---

## Proxy forwarding headers

When a request is delegated to a proxy upstream, the incoming forwarding headers are stripped and
rebuilt from the real connection, so the client cannot spoof them:

| Header              | Value                                                                 |
| ------------------- | --------------------------------------------------------------------- |
| `X-Forwarded-For`   | The resolved client address (always rebuilt, even with `proxyHeaders: false`). |
| `X-Forwarded-Host`  | The sanitized original `Host` header (omitted when it is unsafe).      |
| `X-Forwarded-Proto` | The protocol of the incoming connection (sanitized to `http` or `https`; this listener serves plain HTTP). |
| `Forwarded`         | RFC 7239 value: `for=<ip>; host="<host>"; proto=<proto>` (parts omitted when unavailable). |

`security.proxyHeaders` defaults to `true`. Setting it to `false` keeps the rebuilt
`X-Forwarded-For` and omits `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded`. Incoming
`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` headers are never
forwarded. The same headers are rebuilt for WebSocket upgrades.

---

## The rate limiter

- It is a **fixed window per client**. The address of the client is used by default; when
  `trustProxy` is not configured the socket address is used, so `X-Forwarded-For` cannot be
  forged.
- With `keyBy` the quota is applied to a credential instead of the IP, so the users behind the
  same NAT do not share it. The credential is **hashed** before being used as the key: the raw
  value is never kept in memory and the size of the key is bounded.
- The `429` answer includes `Retry-After` with the real configured window:

```
HTTP/1.1 429 Too Many Requests
Retry-After: 10
Content-Type: application/json

{"error":"Too Many Requests","status":429,"message":"Too many requests, please retry later.","timestamp":"..."}
```

- The map of clients is **bounded**: it is pruned once per window, the entries that expired are
  evicted when the limit is reached and a violent attack cannot exhaust the memory of the process.

---

## Slowloris protection

A slow client that opens the connection and never sends the complete request would keep a
connection open forever. The engine closes the connection when the headers are not complete
after 15 seconds:

```
$ nc 127.0.0.1 3000
> GET / HTTP/1.1
< (15 seconds later) the connection is closed
```

---

## Header flooding

Sending too many headers, or a huge one, produces a `431` and the connection is closed:

```
$ curl -H "X-Big: $(python -c 'print("a"*100000)')" http://127.0.0.1:3000
HTTP/1.1 431 Request Header Fields Too Large
```

---

## Static files

- The path is **decoded** and **canonicalized** before touching the disk.
- The result is validated against the root directory: `../`, `%2e%2e` and the symbolic links
  pointing outside are rejected with `404`.
- The hidden files are not served. The `.well-known` directory is the only exception, so the
  standard discovery documents (`/.well-known/security.txt`…) are reachable.
- A directory serves its own `index.html` (nested `index.html` included).
- The files bigger than the limit are rejected with `413`; the default is 32 MB and
  `staticOptions.maxBytes` changes it.
- **Clean URL redirects** are built only from an existing `.html` file inside the mount and
  apply only to `GET` and `HEAD`. The `Location` value must be a single-slash absolute path:
  protocol-relative targets (`//`), backslashes, `#`, control characters and non-ASCII bytes are
  never emitted, and an unsafe query string cancels the redirect. Dotfiles and traversal paths
  never redirect, and the `301` response carries the configured CORS and security headers.
- Each static mount validates its paths against its own canonical directory, and the longest
  matching prefix on a segment boundary owns the request. A mount `spa` entry point is resolved
  only inside its mount directory.

```
GET /../secret.txt          -> 404
GET /%2e%2e/secret.txt      -> 404
GET /..%2fsecret.txt        -> 404
GET /.env                   -> 404
```

---

## Header injection

The headers returned by the application are normalized:

- The name is lowercased, so `Content-Type` and `content-type` cannot be sent twice.
- The values with control characters (CR, LF, NUL…) are discarded.
- The statuses are validated: only the codes between 100 and 599 are accepted.

```js
'GET /evil': () => ({
  status: 200,
  headers: { 'X-Injected': 'value\r\nX-Evil: yes' },   // -> discarded
  body: 'ok'
});
```

---

## Authentication

The credentials are verified in Rust, in constant time, before the request reaches the
handler. The API keys are stored as SHA-256 digests, so the raw secrets are never kept in
memory. The JWT supports `HS256` (shared secret) and the asymmetric `RS256` and `ES256` with
static public keys. A route (or a group) can opt out of the global layer with
`auth: { public: true }`; the requests without credentials are accepted, but a forged or
expired one is still rejected. Database-backed API keys and opaque bearer tokens are validated
through `security.auth.provider`, and `security.auth.resolveUser(user, source)` refreshes or
revokes any resolved identity on every request; see [Authentication](./authentication.md).

JWT is meant for services, system jobs and high-rank administrators. Regular browser users
belong in server-side sessions (below), which are revocable and protected by CSRF.

---

## Sessions and cookies

`security.session` enables server-side sessions attached to an opaque random cookie (`sid` by
default):

```js
await serve(3000, {
  security: {
    session: {
      name: 'sid',               // session cookie name
      maxAge: 86400,             // absolute lifetime in seconds
      maxSessions: 10000,        // capacity of the built-in in-memory store
      storeTimeout: 5000,        // timeout of the external store hooks, ms
      cookie: {
        httpOnly: true,
        secure: false,           // set true behind TLS
        sameSite: 'Lax',         // Strict | Lax | None
        path: '/',
        domain: undefined
      }
    }
  }
});
```

| `session` option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | `'sid'` | Name of the session cookie (valid cookie token). |
| `maxAge` | `number` | `86400` | Absolute session lifetime, in seconds (positive integer). |
| `maxSessions` | `number` | `10000` | Maximum sessions kept by the in-memory store before evicting. |
| `store` | `object` | — | External store hooks `{ load, save, destroy? }`; omitting it uses the in-memory store. |
| `storeTimeout` | `number` | `5000` | Timeout of the external store hooks, in milliseconds. |
| `cookie` | `object` | see above | `httpOnly` (`true`), `secure` (`false`), `sameSite` (`'Lax'`), `path` (`'/'`), `domain`. |

The session exposed to handlers (`ctx.session`) is lazy: reading it or exposing the existing
session emits no cookie and no update. The first mutation marks it to be saved; a brand-new
session is then issued with a random identifier and cookie. When a session expires or its
cookie holds an unknown/invalid identifier, an empty transient session is created (still lazy).
Expired rows loaded from an external store are rejected and treated as no session.

```js
await serve(3000, {
  'POST /login': ({ session, body }) => {
    // Rotates the identifier and CSRF token, keeps the data.
    session.login({ name: body.name, permissions: ['posts:read'] });
    return { ok: true };
  },
  'POST /theme': ({ session, body }) => {
    session.set('theme', body.theme);
    return { theme: session.get('theme') };
  },
  'POST /logout': ({ session }) => {
    session.destroy(); // alias logout(); clears the cookie and deletes the row
    return noContent();
  },
});
```

- `login(user)` rotates the identifier and CSRF token, attaches `{ name, permissions }` (also
  accessible as `session.user`) and keeps the data. `regenerate()` starts a fresh identifier,
  CSRF token and empty data. Both renew the absolute expiration.
- `destroy()` (alias `logout()`) deletes the session and answers with an expired cookie; any
  later mutation in the same request starts a fresh session instead of resurrecting the old id.
- Same-id updates preserve `createdAt` and the original expiration and do not refresh the
  cookie. A rotated session emits a new cookie with the full lifetime.
- Session data must serialize to JSON within **64 KiB**; larger updates fail the request with a
  generic `500`.
- Pending cookies and the session update are finalized on every handler outcome, including a
  thrown `HttpError` or an unexpected `500`, so a login that sets data before failing still
  persists what the handler changed.

### External session stores

`security.session.store` accepts synchronous or async functions, so any database or ORM works
without shipping database drivers in Rupress:

```js
security: {
  session: {
    store: {
      async load({ id }) {
        const row = await db.sessions.find(id);
        return row && row.expiresAt > Date.now()
          ? { id: row.id, data: JSON.parse(row.data), user: row.user,
              csrfToken: row.csrfToken, expiresAt: row.expiresAt, createdAt: row.createdAt }
          : null;
      },
      async save(entry) {
        await db.sessions.upsert({
          id: entry.id, data: JSON.stringify(entry.data), user: entry.user,
          csrfToken: entry.csrfToken, expiresAt: entry.expiresAt, createdAt: entry.createdAt,
        });
      },
      async destroy({ id }) {
        await db.sessions.delete(id);
      },
    },
  },
}
```

- Entries have the shape `{ id, data, user, csrfToken, expiresAt, createdAt }`; `expiresAt`
  and `createdAt` are milliseconds since the Unix epoch.
- `load` may return `null`/`undefined` for an unknown session. `save` persists the entry (an
  upsert). `destroy` is optional and is called for the old identifier on rotation and logout;
  when omitted, deletion is skipped silently.
- Hook failures follow the shared mapping: timeout → `503`; a thrown `HttpError` keeps its
  status; other errors or an invalid returned entry → generic `500` and a `stderr` log.
- The hooks receive at most 4096 pending calls; the timeout is `storeTimeout`.

### Cookies

- `ctx.cookies` exposes the parsed `Cookie` header (`{ name: 'value' }`, first value wins).
- `ctx.setCookie(name, value, options)` appends a `Set-Cookie` header. Options: `path` (default
  `'/'`), `domain`, `maxAge` (seconds), `expires`, `httpOnly`, `secure`, `sameSite`
  (`'Strict' | 'Lax' | 'None'`). `ctx.clearCookie(name, options)` sends an empty value with
  `Max-Age=0` and an expired date.
- Multiple cookies are sent as separate `Set-Cookie` headers, on success and on error responses
  alike. Names, paths and values are validated (control characters and `;` are rejected) and
  the headers are escaped/validated again in Rust before being written.
- Cookies are **not signed or encrypted** by the framework. Session identifiers are random
  opaque tokens, never user data; store only a lookup key in a cookie.

---

## CSRF protection

CSRF protection is enabled **automatically** when `security.session` is enabled and validates
the unsafe methods `POST`, `PUT`, `PATCH` and `DELETE`. The token is compared in constant time
against the server-side copy:

| `csrf` option | Type | Default | Description |
| --- | --- | --- | --- |
| `csrf` | `boolean \| object` | auto with sessions | `false` disables it globally (even with sessions); `true` enables it; an object tunes the fields below. |
| `mode` | `'session' \| 'cookie'` | `'session'` with sessions, `'cookie'` otherwise | Where the expected token is stored. `'session'` requires `security.session`. |
| `header` | `string` | `'x-csrf-token'` | Header carrying the token. |
| `field` | `string` | `'_csrf'` | Body field carrying the token (JSON top-level key, URL-encoded form or multipart field). |
| `cookie.name` | `string` | `'csrf_token'` | Name of the CSRF cookie in cookie mode. |
| `cookie.httpOnly` / `secure` / `sameSite` / `path` / `domain` | — | `false` / `false` / `'Lax'` / `'/'` / — | Attributes of the CSRF cookie. |

- **Session mode** stores the token in the session; it is created on demand by
  `ctx.csrfToken()` and persisted with the session.
- **Cookie mode** (used when `security.csrf: true` without sessions) uses double-submit: the
  cookie carries the token and the request must send the same value in the header or body
  field. `ctx.csrfToken()` issues the cookie lazily.
- Extraction order: the configured header first — if it is present, it is authoritative and an
  empty header is rejected without falling back to the body — then the configured body field of
  a JSON body (top-level string), a URL-encoded form or a parsed multipart form.
- Exemptions: safe methods (`GET`, `HEAD`, `OPTIONS`), requests authenticated by a header
  credential (`x-api-key` or `Authorization`), and routes or groups with `csrf: false` (a route
  value overrides its group). A rejected request answers `403` with
  `"The CSRF token is missing or invalid."`.

```js
await serve(3000, {
  security: { session: true }, // csrf: session mode enabled automatically

  'GET /form': (ctx) => ({ csrf: ctx.csrfToken() }), // issues and persists the token
  'POST /submit': ({ body }) => body,                      // needs x-csrf-token or body._csrf
  'POST /webhooks': { csrf: false, handler: ({ body }) => body }, // opted out
});
```

---

## Multipart forms

`multipart/form-data` is parsed only for **matched routes**, after permissions are checked;
proxy routes and static/frontend fallbacks forward or handle the raw bytes untouched.

- Text fields are merged into `ctx.body` (a repeated field becomes an array).
- Files are exposed in `ctx.files` as `{ field, filename, contentType, data, size }` where
  `data` is a `Buffer`; binary content is preserved byte for byte.
- `ctx.rawBody` remains the original raw body string (or `null` when it is not valid UTF-8).
- The body size limit (`security.maxBodySize`, default 10 MB) applies to the whole stream and to
  each field. A payload over the limit answers `413`; a malformed boundary or payload answers
  `400` with `"The multipart/form-data payload is malformed."`.
- Parsing is buffered in memory (like every other body): there is no streaming upload and no
  file size separate from the request limit.

---

## JavaScript hooks and the Rust bridge

Authentication providers, identity resolution and external session stores are JavaScript
functions invoked from Rust. Because the HTTP engine runs outside the JS event loop, each call
goes through a *threadsafe function* + `oneshot` bridge with a request id and a timeout:

| Hook | Payload | Success value | On `null` / `undefined` |
| --- | --- | --- | --- |
| `security.auth.provider` | `{ type: 'apiKey', apiKey }` or `{ type: 'bearer', token }` | `{ name, permissions }` | `401` invalid credential |
| `security.auth.resolveUser` | `(user, source)` | `{ name, permissions }` | `401` invalid credential |
| `security.session.store.load` | `{ id }` | session entry or `null` | no session |
| `security.session.store.save` | session entry | ignored | — |
| `security.session.store.destroy` | `{ id }` | ignored | ignored |

- The dispatcher never rejects: it replies with `{ ok: true, value }` or
  `{ ok: false, error, status? }`. `undefined` is serialized as `null`.
- Timeout (`security.auth.hookTimeout` default 5000 ms, `security.session.storeTimeout` default
  5000 ms) answers `503` with `"A required service timed out while processing the request."`.
- A thrown `HttpError` keeps its status; any other exception, missing hook or invalid shape
  answers a generic `500` and logs the details to `stderr`. Malformed session updates and
  invalid store entries are rejected the same way.
- At most 4096 hook calls may be waiting at once, so a blocked event loop cannot grow the
  queue without bound.

---

## Access log and request IDs

Both are opt-in and written to `stderr`.

```js
security: {
  accessLog: true,
  requestId: true
}
```

With `accessLog: true` every response writes one line with the method, the raw path, the status
and the duration in milliseconds:

```
GET /users 200 1.23ms
GET /missing 404 0.42ms request_id=1234-1790000000000-2
```

- Interim `1xx` responses are logged when they are serialized, followed by the final response.
- Static files, proxy responses and the generated errors (`403`, `404`, `429`, `5xx`…) are
  logged too.
- When `requestId` is also enabled the line ends with `request_id=<id>`.

With `requestId: true` the server resolves an `X-Request-Id` for every request:

- An incoming `X-Request-Id` is sanitized: only ASCII letters, digits, `.`, `_` and `-` are
  kept, up to 128 characters. If nothing valid remains, a new id is generated.
- A generated id has the form `<pid>-<unix-millis>-<counter>`.
- The resolved id is echoed in the `X-Request-Id` response header (including errors and static
  files), so the client and the logs can correlate a request.

Both options are disabled by default: without `requestId` there is no `X-Request-Id` header and
the access log has no id suffix.

---

## Error logging

The errors are reported through `stderr`:

- The **unexpected** errors (an unhandled exception) with their full stack trace.
- The **5xx** errors with their message.
- The **4xx** errors are not reported: they are expected answers for the client.

This makes it possible to detect problems in production without filling the log with noise.

---

## Known limitations

- The rate limiter is in memory and per process, and it runs **before authentication**: an
  invalid credential still gets its own bucket when `keyBy` is used.
- The rate limiter does not distinguish the users behind the same NAT when `keyBy` is not
  configured: they share the quota of their IP.
- IP rules are global: there is no per-route IP policy and the rules are only read at startup.
- `security.headers: false` disables every browser security header, and `Content-Security-Policy`
  and `Strict-Transport-Security` are only sent when configured. The proxy does not add browser
  security headers to the responses it forwards from the upstream.
- Sessions use an in-memory store by default (bounded by `maxSessions` and per process). A
  multi-instance deployment needs `security.session.store` backed by a shared database or
  Redis; Rupress does not ship database drivers. Session data is capped at 64 KiB and is only
  saved when the handler mutates the session; expiry is absolute and the cookie is not
  refreshed on same-id updates. Cookies are not signed or encrypted: session identifiers are
  opaque random tokens, and no user data should be stored in them.
- JWT asymmetric keys are static (`jwt.publicKeys` or `jwt.jwks`): there is no remote JWKS
  endpoint (`jwksUri` is rejected), no automatic key rotation and no token revocation list —
  use short-lived tokens and/or `security.auth.resolveUser` to revoke identities. JWT is
  intended for services, system jobs and administrators, not as a browser session mechanism.
- Multipart bodies are buffered in memory under `security.maxBodySize`; there is no streaming
  parser, disk-backed upload or per-file limit separate from the request limit.
- CSRF uses one global header/field configuration and protects the unsafe methods unless a
  route opts out with `csrf: false`; requests authenticated by a header credential are exempt,
  and cookie mode requires the token to be readable by the client page (double submit).
- The access log is a single line per response written to `stderr`; there are no structured
  fields, sampling or log rotation.
- The TLS of the proxy verifies the certificates against the **Mozilla roots bundled by
  `webpki-roots`** by default. `security.tls.roots` selects the trust store: `'bundled'`
  (default), `'system'` (the operating system store, useful behind a corporate proxy) or
  `'both'`. When the system roots cannot be loaded, the startup fails instead of silently
  falling back. `security.tls.ca` adds private CAs; `insecure` disables the verification and
  must never be used in production.

See [Limitations](./limitations.md) for the complete list.
