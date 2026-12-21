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
| **Header injection** | The names are normalized to lowercase and the values with control characters are discarded. | Enabled |
| **Response integrity** | The statuses are validated (only 100–599) and every error uses the same JSON envelope. | Enabled |
| **Memory** | The queue of dispatches towards the event loop is bounded and the pending requests are always released. | Enabled |
| **Authentication** | API keys and JWT (`HS256`, `RS256`, `ES256`) verified in Rust, in constant time. | Disabled |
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
      apiKeys: { 'key-alice': { name: 'alice', permissions: ['posts:read'] } }
    }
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
expired one is still rejected. See [Authentication](./authentication.md) for the API keys, the
JWT and the permissions.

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
- There is no session or cookie support: the authentication layer is designed for APIs and
  machine to machine traffic.
- Asymmetric JWT keys are static (`jwt.publicKeys` or `jwt.jwks`): there is no remote JWKS
  endpoint (`jwksUri` is rejected) and no automatic key rotation.
- The access log is a single line per response written to `stderr`; there are no structured
  fields, sampling or log rotation.
- The TLS of the proxy verifies the certificates against the **Mozilla roots bundled by
  `webpki-roots`** by default. `security.tls.roots` selects the trust store: `'bundled'`
  (default), `'system'` (the operating system store, useful behind a corporate proxy) or
  `'both'`. When the system roots cannot be loaded, the startup fails instead of silently
  falling back. `security.tls.ca` adds private CAs; `insecure` disables the verification and
  must never be used in production.

See [Limitations](./limitations.md) for the complete list.
