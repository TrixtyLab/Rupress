# API reference

## `serve(optionsOrPort, schema?)`

Starts the server and resolves with the binding information.

```js
const server = await serve(3000, {
  /* routes */
});
```

```js
const server = await serve({
  port: 3000,
  host: "127.0.0.1",
  "GET /": () => ({ ok: true }),
});
```

| Parameter       | Type               | Description                                                                        |
| --------------- | ------------------ | ---------------------------------------------------------------------------------- |
| `optionsOrPort` | `number \| object` | The port, or an object with `port` and `host` plus the rest of the schema.         |
| `schema`        | `object`           | The routes and the options. Optional when the first argument is already an object. |

**Resolves with:**

| Property | Type     | Description                                                                                 |
| -------- | -------- | ------------------------------------------------------------------------------------------- |
| `port`   | `number` | The port actually bound (with `port: 0` it returns the one chosen by the operating system). |
| `host`   | `string` | The interface used.                                                                         |
| `url`    | `string` | The base URL (`http://host:port`).                                                          |
| `native` | `object` | The native instance, in case you need low level access.                                     |
| `close`  | `function` | Stops the server and resolves with `{ drained, active }`. Takes an optional timeout in milliseconds (default `10000`). |

### Schema options

| Option            | Type                | Default       | Description                                                          |
| ----------------- | ------------------- | ------------- | -------------------------------------------------------------------- |
| `port`            | `number`            | `3000`        | The port to listen on.                                               |
| `host`            | `string`            | `'127.0.0.1'` | The interface to listen on. IPv6 is supported (`'::1'`).             |
| `cors`            | `boolean \| object` | `false`       | Enables CORS and answers the `OPTIONS` preflight.                    |
| `static`          | `string \| object`  | —             | Directory (or `prefix → directory` / `StaticMountOptions` map) of static files. |
| `staticOptions`   | `object`            | —             | Delivery of the static handler (`maxBytes`, `precompressed`, `compression`; see below). |
| `cleanUrls`       | `boolean`           | `false`       | Redirects `.html` files to clean URLs and serves extensionless `.html` files. |
| `spa`             | `boolean \| string` | —             | Serves the entry point when no route matches.                        |
| `cache`           | `object`            | —             | Cache policy of the static files.                                    |
| `proxy`           | `object`            | —             | Routes delegated to another server (`prefix → URL` map, see below).  |
| `security`        | `object`            | see below     | Limits and protections.                                              |
| `before`          | `function`          | —             | Runs before every handler.                                           |
| `after`           | `function`          | —             | Runs after the handler, with its result.                             |
| `notFound`        | `function`          | —             | Runs when no route matches, before static/proxy/SPA.                 |
| `rpc` / `actions` | `object`            | —             | RPC actions (`name → handler` map).                                  |
| `handleSignals`   | `boolean`           | `false`       | Installs `SIGINT`/`SIGTERM` handlers that call `close()`.            |
| `_*`              | `function`          | —             | Any other key is a route (or a spread `group()` map).                |

```js
await serve(3000, {
  cors: true,
  security: {
    rateLimit: { max: 100, windowSecs: 10, keyBy: "x-api-key" },
    maxBodySize: 10 * 1024 * 1024,
    headers: {
      contentSecurityPolicy: "default-src 'self'",
      frameOptions: "DENY",
    },
    allowIps: ["127.0.0.1", "10.0.0.0/8"],
    denyIps: "203.0.113.0/24",
    proxyHeaders: true,
    accessLog: true,
    requestId: true,
    auth: {
      apiKeys: { "key-alice": { name: "alice", permissions: ["posts:write"] } },
      jwt: {
        algorithms: ["RS256"],
        publicKeys: readFileSync("./public.pem", "utf8"),
      },
      allowAnonymous: false,
    },
    session: { maxAge: 86400, cookie: { secure: true } },
    csrf: true,
    tls: { ca: readFileSync("./ca.pem", "utf8") },
  },
});
```

| `security` option | Type                | Default            | Description                                                          |
| ----------------- | ------------------- | ------------------ | -------------------------------------------------------------------- |
| `rateLimit`       | `boolean \| object` | enabled            | `false` disables it; `{ max, windowSecs, keyBy }` tunes it.          |
| `maxBodySize`     | `number`            | `10485760` (10 MB) | Maximum size of the request body.                                    |
| `headers`         | `boolean \| object` | `true`             | Browser security headers: `true` keeps the defaults, `false` disables all, an object overrides supplied keys (a string sets the value, `false` omits the header). |
| `allowIps`        | `string \| string[]` | —                 | IP addresses and CIDR ranges allowed to access the server.           |
| `denyIps`         | `string \| string[]` | —                 | IP addresses and CIDR ranges rejected with `403`; deny wins over allow. |
| `proxyHeaders`    | `boolean`           | `true`             | Adds `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded` when proxying and strips incoming forwarding headers. |
| `accessLog`       | `boolean`           | `false`            | Writes one `METHOD PATH STATUS DURATIONms` line per response to `stderr`. |
| `requestId`       | `boolean`           | `false`            | Sanitizes or generates `X-Request-Id`, echoes it and logs it.        |
| `auth`            | `object`            | —                  | The authentication layer (API keys, JWT, database hooks, anonymous access). See [Authentication](./authentication.md). |
| `session`         | `boolean \| object` | disabled           | Enables server-side sessions (`name`, `maxAge`, `maxSessions`, `store`, `storeTimeout`, `cookie`). `true` uses the defaults. |
| `csrf`            | `boolean \| object` | auto with sessions | CSRF protection. Enabled automatically with sessions; `true` enables cookie mode without sessions; `false` disables it globally; an object tunes `mode`, `header`, `field` and `cookie`. |
| `tls`             | `object`            | —                  | The TLS options of the proxy (`ca`, `insecure`, `roots`).            |
| `trustProxy`      | `boolean \| string \| string[]` | `false` | Proxies allowed to set the client address with `X-Forwarded-For`.    |

### CORS

`cors: true` keeps the permissive defaults: `Access-Control-Allow-Origin: *`, every usual
method, every header and a max age of one day. An object restricts the layer:

```js
await serve(3000, {
  cors: {
    origins: ["https://app.example.com"], // empty or "*" allows every origin
    methods: ["GET", "POST"],
    headers: ["content-type", "authorization"],
    credentials: true, // echoes the origin, because "*" cannot be combined with credentials
    maxAge: 600,
  },
});
```

A preflight is only answered when the request is `OPTIONS`, carries an `Origin` and an
`Access-Control-Request-Method` header. A bare `OPTIONS` still reaches the routes. The preflight
runs before the authentication check, after the rate limit.

### Sessions, cookies and CSRF

```js
await serve(3000, {
  security: {
    session: {
      name: "sid",                        // cookie name
      maxAge: 86400,                      // absolute lifetime, seconds
      maxSessions: 10000,                 // in-memory store capacity
      storeTimeout: 5000,                 // external store hook timeout, ms
      cookie: { httpOnly: true, secure: true, sameSite: "Lax", path: "/", domain: undefined },
      store: {                            // optional external store (sync or async)
        async load({ id }) { /* entry | null */ },
        async save(entry) { /* upsert */ },
        async destroy({ id }) { /* delete */ },
      },
    },
    csrf: {
      mode: "session",                    // 'session' (needs sessions) | 'cookie'
      header: "x-csrf-token",
      field: "_csrf",
      cookie: { name: "csrf_token", httpOnly: false, secure: false, sameSite: "Lax" },
    },
  },
});
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `session.name` | `string` | `'sid'` | Session cookie name. |
| `session.maxAge` | `number` | `86400` | Absolute session lifetime in seconds. |
| `session.maxSessions` | `number` | `10000` | Capacity of the in-memory store. |
| `session.store` | `SessionStore` | in-memory | `{ load({ id }), save(entry), destroy?({ id }) }`, sync or async. Entries are `{ id, data, user, csrfToken, expiresAt, createdAt }` (timestamps in ms). |
| `session.storeTimeout` | `number` | `5000` | External store hook timeout in milliseconds. |
| `session.cookie` | `object` | `httpOnly: true`, `secure: false`, `sameSite: 'Lax'`, `path: '/'` | Cookie attributes of the session (`httpOnly`, `secure`, `sameSite`, `path`, `domain`). |
| `csrf.mode` | `'session' \| 'cookie'` | `'session'` with sessions, `'cookie'` otherwise | Where the expected CSRF token lives. `'session'` requires sessions. |
| `csrf.header` / `csrf.field` | `string` | `'x-csrf-token'` / `'_csrf'` | Header and body field that carry the token. |
| `csrf.cookie` | `object` | name `'csrf_token'`, `httpOnly: false`, `secure: false`, `sameSite: 'Lax'`, `path: '/'` | CSRF cookie options (cookie mode). |

- The session (`ctx.session`) is issued lazily on the first mutation and persists on every
  handler outcome. `session.login(user)` rotates the id and CSRF token, keeps the data and sets
  `session.user`; `session.regenerate()` starts a fresh session; `session.destroy()` (alias
  `logout()`) deletes it and clears the cookie; `get`, `set`, `delete` and `clear` manage the
  data (JSON, at most 64 KiB).
- CSRF validates `POST`, `PUT`, `PATCH` and `DELETE` unless the request is authenticated by a
  header credential or the route/group declares `csrf: false`. The header takes precedence over
  the body field; a missing or wrong token answers `403` (`"The CSRF token is missing or invalid."`).
  Session mode is enabled automatically with sessions; `security.csrf: false` disables it.
- `ctx.csrfToken()` returns the token, creating it (and its cookie in cookie mode) on demand;
  it returns `null` when CSRF is disabled.
- `ctx.cookies` contains the parsed `Cookie` header. `ctx.setCookie(name, value, options)` and
  `ctx.clearCookie(name, options)` add `Set-Cookie` headers; options are `path` (default `'/'`),
  `domain`, `maxAge` (seconds), `expires`, `httpOnly`, `secure` and `sameSite`.
- External store failures map to `503` on timeout, preserve the status of a thrown `HttpError`
  and answer a generic `500` for other errors or invalid entries. See
  [Security](./security.md#sessions-and-cookies).

### Authentication hooks

`security.auth.provider` and `security.auth.resolveUser` are optional async JavaScript hooks
used when credentials live in a database or identities need refreshing/revocation;
`security.auth.hookTimeout` (ms, default `5000`) bounds both.

```js
security: {
  auth: {
    hookTimeout: 5000,
    async provider(credential) {
      // credential: { type: 'apiKey', apiKey } | { type: 'bearer', token }
      return loadUser(credential); // { name, permissions } or null
    },
    async resolveUser(user, source) {
      // source: 'apiKey' | 'bearer' | 'jwt' | 'session'
      return refreshUser(user); // { name, permissions } or null to reject with 401
    },
  },
}
```

- Static `apiKeys` are checked first, then `provider`. JWT-shaped bearer tokens (three non-empty
  dot-separated segments) are always verified statically in Rust and never delegated to
  `provider`; opaque bearer tokens are delegated.
- Returning `null`/`undefined` from either hook rejects with `401`; invalid header credentials
  never fall back to the session.
- When sessions are enabled, a valid session user authenticates the request after header
  credentials. `resolveUser` runs for every resolved non-anonymous identity, including session
  users (`source: 'session'`). See [Authentication](./authentication.md#sessions-as-an-identity-source).

### Static files: limits and delivery

Static files are buffered in memory, so the handler rejects the files above a limit. The default is
32 MiB; `staticOptions.maxBytes` changes it (the `security.maxBodySize` limit only applies to the
request body):

```js
await serve(3000, {
  static: "./dist",
  staticOptions: { maxBytes: 8 * 1024 * 1024 },
});
```

`staticOptions` also controls how the static files are encoded:

| Option                 | Type                | Default | Description |
| ---------------------- | ------------------- | ------- | ----------- |
| `maxBytes`             | `number`            | 32 MiB  | Maximum size of a served file. |
| `precompressed`        | `boolean`           | `true`  | Serves a sibling `.br` or `.gz` file when the client accepts that encoding. |
| `compression`          | `false \| object`   | `false` | Compresses static files on the fly: `{ threshold, gzip, brotli }`. |

- **Precompressed siblings** (enabled by default): for `app.js`, `app.js.br` and `app.js.gz` are
  valid representations. The server picks the accepted one with the highest `q` value (`br` wins
  ties), sets `Content-Encoding` and `Vary: Accept-Encoding`, and uses an encoding-specific ETag
  (`"<size>-<mtime>-br"` or `-gzip`). Validators, `Range`/`If-Range` and the size limit apply to
  the chosen representation. Set `precompressed: false` to serve only the identity file.
- **Dynamic compression** (`compression: { threshold?, gzip?, brotli? }`, or `{}`): disabled by
  default. `threshold` is the minimum file size in bytes (default `1024`), and `gzip`/`brotli`
  default to `true`. It respects `Accept-Encoding`, adds `Content-Encoding` and
  `Vary: Accept-Encoding` and uses an encoding-specific ETag. A precompressed sibling always
  wins over recompressing the identity file; `Range` requests are never compressed dynamically.

```js
await serve(3000, {
  static: "./dist",
  staticOptions: {
    precompressed: true,
    compression: { threshold: 2048, brotli: true, gzip: true },
  },
});
```

### Clean URLs

Clean URLs are disabled by default (`cleanUrls: false`). With `cleanUrls: true`, `GET` and `HEAD`
requests for existing `.html` files answer `301` to the extensionless URL (`/about.html` →
`/about`, `/index.html` → `/`, `/app/index.html` → `/app`) preserving the query string, and an
extensionless path resolves to `<path>.html` after the exact file and the directory `index.html`.
Missing `.html` files and other methods are not redirected. The redirects carry the configured
CORS and security headers and only emit a safe single-slash `Location`. A mount can override the
global setting with its own `cleanUrls` boolean.

### Static mounts

The `static` object maps URL prefixes to directories or to mount options objects:

```js
await serve(3000, {
  static: {
    "/": { dir: "./dist", spa: true },
    "/app": { dir: "./app/dist", spa: "shell.html", cleanUrls: true },
    "/docs": "./docs/build",
  },
});
```

| Option       | Type                | Description                                                                                   |
| ------------ | ------------------- | --------------------------------------------------------------------------------------------- |
| `dir`        | `string`            | Directory served under the prefix (required when the value is an object).                     |
| `spa`        | `boolean \| string` | `true` uses `<dir>/index.html`; a non-empty relative path uses that file inside the mount directory; `false` disables the fallback. |
| `cleanUrls`  | `boolean`           | Overrides the global `cleanUrls` for this mount; inherits the global value when omitted.      |

- Prefixes always start with `/`, lose the trailing slash (except `/`) and reject empty prefixes,
  `?`, `#`, `\`, control characters, empty segments and `.`/`..` segments. Duplicate normalized
  prefixes are rejected.
- The longest matching prefix on a segment boundary wins, independent of declaration order
  (`/app/admin` takes precedence over `/app`; `/app` never matches `/apple`).
- A non-root mount without `spa` has no fallback and never falls into another mount's entry
  point or the global SPA. The root mount (`/`) inherits the global `spa` value when its own `spa`
  is omitted; `spa: false` disables it explicitly.
- The `spa` path must stay inside the mount directory (absolute paths, `..` escapes and
  backslashes are rejected).
- Static files are still resolved before proxy routes and the SPA fallback.

In the [App](#the-app-class) class, `app.static(prefix, dir, { spa, cleanUrls })` registers a
mount with the same rules and `app.cleanUrls(enabled = true)` toggles the global setting.

### The proxy routes

A route can be a plain URL or an object with `target` and `rewrite`:

```js
await serve(3000, {
  proxy: {
    // https://backend.example.com/users -> https://api.example.com/v2/users
    "/users": { target: "https://api.example.com", rewrite: "/v2" },
    // https://backend.example.com/static/logo.png -> https://cdn.example.com/logo.png
    "/static": { target: "https://cdn.example.com", rewrite: "" },
    "*": "http://localhost:5173", // fallback; it cannot use a rewrite
  },
});
```

The rewrite replaces the matched prefix and keeps the rest of the path and the query string. The
proxy strips incoming forwarding headers and rebuilds them: `X-Forwarded-For` with the resolved
client address, and (with `security.proxyHeaders`, enabled by default) `X-Forwarded-Host`,
`X-Forwarded-Proto` and `Forwarded` from the original host and protocol. When the upstream fails,
the answer is `502` with the standard JSON envelope. The upstream response is buffered with a
32 MiB cap, a 5 s connect timeout and a 30 s read timeout.

### The hooks

```js
await serve(3000, {
  // Before the handler: if it returns something, that is the response.
  before({ method, path, headers }) {
    if (path.startsWith("/admin") && !headers["authorization"]) {
      throw HttpError.Unauthorized("Missing the authorization header");
    }
  },

  // After the handler: if it returns something, it replaces the result.
  after(result, ctx) {
    return { ...result, servedAt: Date.now() };
  },

  // When no route matches. It runs before the static files, the proxy and the SPA
  // fallback, and it does not run for a 405.
  notFound({ path }) {
    throw HttpError.NotFound(`No route for ${path}`);
  },
});
```

A route can declare its own hooks. The global `before` runs first, then the route one; on the way
back, the result passes through the route `after` and then through the global one:

```js
await serve(3000, {
  before: (ctx) => {
    ctx.headers["x-start"] = String(Date.now());
  },
  after: (result) => ({ ...result, ok: true }),

  "/posts": {
    before: (ctx) => {
      if (!ctx.user) {
        return { status: 401, body: { error: "Unauthorized" } };
      }
    },
    after: (result) => ({ ...result, from: "posts" }),
    GET: () => [{ id: 1 }],
  },
});
```

A `before` hook that returns a value answers the request without running the handler. Hooks can
also be arrays; they run in declaration order.

### Multipart form data

A `multipart/form-data` request to a matched route is parsed before the handler runs (proxy
routes receive the raw bytes untouched):

```js
await serve(3000, {
  "POST /upload": ({ body, files, rawBody }) => ({
    title: body.title,                 // text fields; repeated fields become arrays
    file: files[0]?.filename,
    contentType: files[0]?.contentType,
    size: files[0]?.size,              // files[0].data is a Buffer
  }),
});
```

- `ctx.body` contains the text fields of the form (repeated names become arrays).
- `ctx.files` contains `{ field, filename, contentType, data, size }` for each upload.
- `ctx.rawBody` keeps the raw request body (string, or `null` when it is not valid UTF-8).
- A malformed body or boundary answers `400`; exceeding `security.maxBodySize` answers `413`.
- The multipart payload is buffered in memory within `security.maxBodySize`.

### Route groups

`group(prefix, options, routes)` (or its shorthand `group(prefix, routes)`) builds a route map
with a common prefix, shared `auth` and shared hooks. The returned object is meant to be spread
into the schema:

```js
import { serve, group } from "@trixtylab/rupress";

await serve(3000, {
  ...group("/api", { auth: { permissions: ["api"] } }, {
    "/health": () => ({ ok: true }),          // GET /api/health
    "POST /users": { handler: ({ body }) => body, fields: { name: { type: "string", required: true } } },
    "/items": {                                 // shared fields/query/params/auth/hooks + verbs
      fields: { title: { type: "string", required: true } },
      GET: () => [],
      POST: ({ body }) => body,
    },
    "RPC /sum": ({ a, b }) => ({ sum: Number(a) + Number(b) }),
  }),
});
```

- The prefix must start with `/`. Method-prefixed routes (`GET /x`), path routes (`/x` shorthand
  for `GET`), path objects with several verbs and `RPC /x` routes are accepted.
- Group `auth` supports `permissions`, `anyOf` and `public`:
  - `permissions` are merged with the route ones (the identity must have all of them).
  - Every `anyOf` declared by a group or by the route is an **additional** constraint: the
    identity must satisfy at least one permission of each `anyOf`.
  - A route `public` overrides the group `public`; otherwise the group value applies.
- A group can share `csrf: false` (or `true`); a route `csrf` value overrides the group one.
- Hooks run global → outer group → inner group → route on the way in, and in reverse order on
  the way back. A group `before` hook that returns a value short-circuits the later hooks and
  the handler.
- Nested groups are created by spreading an inner `group()` inside the routes of an outer one.
- The reserved schema options (`port`, `host`, `security`, `staticOptions`, `handleSignals`…)
  cannot be declared inside a group, unknown group options are rejected, and an invalid prefix
  or route fails immediately when `group()` is called.

### Validations at startup

The declaration of the routes is checked when the server starts, so a typo fails fast
instead of being silently ignored:

```
Error: Invalid route "INVALID /x": "INVALID" is not a valid HTTP method (GET, POST, ...).
Error: Invalid route "GET x": the path must start with "/".
Error: Invalid route "/x": the handler must be a function or an object.
Error: Invalid route "users": the path must start with "/" (the reserved options are: ...).
Error: Invalid route "POST /x": unknown option "POST". Allowed options: ...
Error: Unknown type "strng" for the field "title". Available types: ...
```

The same applies to the options: an invalid port, a missing static directory or a proxy route
without an upstream are reported before the server starts listening.

## The `App` class

```js
import { App } from "@trixtylab/rupress";

const app = new App();

app.get("/path", handler);
app.post("/path", handler);
app.put("/path", handler);
app.delete("/path", handler);
app.patch("/path", handler);
app.head("/path", handler);
app.options("/path", handler);
app.all("/path", handler); // every verb
app.group("/api", { auth: { permissions: ["api"] } }, { "/users": () => users });

app.static("/assets", "./public"); // validates the directory at registration
app.static("/app", "./app/dist", { spa: true, cleanUrls: true });
app.staticOptions({ maxBytes: 8 * 1024 * 1024, precompressed: true });
app.spa(); // or spa("./dist/index.html")
app.cleanUrls(true); // or cleanUrls(false)
app.cache({ maxAge: 3600, immutableMaxAge: 31536000 });
app.proxy({ "/api": { target: "http://localhost:8080", rewrite: "/v1" } });
app.cors(true); // or cors({ origins: ["https://app.example.com"], credentials: true })
app.security({ rateLimit: { max: 50, windowSecs: 60 } });
app.handleSignals(); // optional: SIGINT/SIGTERM call close()

app.before((ctx) => {
  ctx.headers["x-start"] = String(Date.now());
});
app.after((result) => ({ ...result, from: "app" }));
app.notFound(() => ({ status: 404, body: { error: "Not found" } }));

const port = await app.listen(3000, "127.0.0.1");
```

Every registration method (including `group`) returns `this` so they can be chained:

```js
app
  .get("/health", () => ({ ok: true }))
  .group("/api", { auth: { permissions: ["api"] } }, { "/users": () => [] })
  .post("/users", ({ body }) => ({ created: body }));
```

`listen()` resolves with the port actually bound, so it works with `port = 0`. `close(timeoutMs)`
stops the server, waits for the active connections and resolves with `{ drained, active }`; the
default timeout is 10 seconds:

```js
const result = await app.close(5000);
// { drained: true, active: 0 }
```

The instance returned by `serve()` exposes the same `close()` method.

### Signals

Signal handling is **opt-in** and disabled by default:

```js
const app = new App({ handleSignals: true }); // or new App(true)
// or later:
app.handleSignals();      // enables SIGINT/SIGTERM
app.handleSignals(false); // removes the listeners
```

The same is available in `serve()` with `handleSignals: true`. When enabled, `SIGINT` and
`SIGTERM` call the same idempotent `close()` and the listeners are removed as soon as a signal
arrives or `close()` is called manually. The handler does not call `process.exit()`; the process
exits when its event loop drains.

### Validation and permissions in the imperative API

```js
app.post("/users", ({ body }) => body, {
  fields: { email: { type: "email", required: true } },
  auth: { permissions: ["users:write"] },
  before: (ctx) => {
    /* runs after the global hooks, before the handler */
  },
  after: (result) => result,
});
```

A route can also be marked as public when the global authentication layer is enabled. Anonymous
requests are accepted, but a forged or expired credential is still rejected:

```js
app.get("/health", () => ({ ok: true }), { auth: { public: true } });
```

`RouteOptions` also accepts `csrf: false` to exempt a route from CSRF validation, and `app`
methods accept the same `fields`, `query`, `params`, `validation`, `auth`, `before` and `after`
options as the declarative schema.

## The request context

| Property    | Type             | Description                                                                             |
| ----------- | ---------------- | --------------------------------------------------------------------------------------- |
| `method`    | `string`         | The verb in uppercase (`'GET'`, `'POST'`…).                                             |
| `path`      | `string`         | The raw request path (still percent-encoded, without the query).                        |
| `pathname`  | `string`         | The percent-decoded path, without the query string.                                     |
| `params`    | `object`         | The route parameters, decoded.                                                          |
| `query`     | `object`         | The query string, decoded; a repeated key keeps its last value.                         |
| `queryAll`  | `object`         | Every value of every query key (`{ tag: ['a', 'b'] }`), so repeated keys are not lost.  |
| `headers`   | `object`         | The headers, in lowercase.                                                              |
| `body`      | `any`            | The parsed body (object for JSON, URL-encoded or multipart text fields; string otherwise; `null` when there is none). |
| `rawBody`   | `string \| null` | The body without parsing.                                                               |
| `cookies`   | `object`         | The parsed `Cookie` header (`{ name: 'value' }`).                                       |
| `session`   | `Session \| null` | The server-side session when `security.session` is enabled.                            |
| `files`     | `MultipartFile[]` | Uploaded files from a `multipart/form-data` request (`field`, `filename`, `contentType`, `data`, `size`). |
| `user`      | `object \| null` | The identity of the client: `{ name, permissions }`.                                    |
| `json()`    | `any`            | Parses the body as JSON.                                                                |
| `csrfToken()` | `string \| null` | Returns (and lazily issues) the CSRF token; `null` when CSRF is disabled.             |
| `setCookie()` | `void`         | `setCookie(name, value, options?)` appends a `Set-Cookie` header.                       |
| `clearCookie()` | `void`       | `clearCookie(name, options?)` appends an expired `Set-Cookie` header.                   |

`ctx.body` is an accessor: you can read it and assign it (`ctx.body = { ...ctx.body, extra: 1 }`).
A URL-encoded form is parsed into a plain object; a repeated key becomes an array. A multipart
form exposes its text fields in `ctx.body` and its files in `ctx.files`.

## Routing

### Parameters

Both syntaxes are accepted; the router normalizes them internally:

```js
'/users/:id': ({ params }) => params.id          // Express style
'/users/{id}': ({ params }) => params.id          // matchit style
'/files/:path*': ({ params }) => params.path      // catch-all
```

A catch-all must be the last segment of the path.

### Several verbs

```js
'/posts/:id': {
  GET: ({ params }) => ({ postId: params.id }),
  POST: async ({ params, body }) => ({ saved: true, postId: params.id })
}
```

### RPC

```js
await serve(3000, {
  rpc: {
    calculateSum: ({ a, b }) => ({ result: Number(a) + Number(b) }),
  },
});
```

The RPC actions are available at `POST /rpc/<name>` and `GET /rpc/<name>`. On `GET` the input
is the query string; on `POST`, the body.

```js
await serve(3000, {
  rpc: {
    // With a field schema:
    createUser: {
      fields: { name: { type: "string", required: true } },
      handler: ({ name }) => ({ created: name }),
    },
  },
});
```

## Errors

```js
import {
  HttpError,
  HttpClientError,
  HttpServerError,
  error,
} from "@trixtylab/rupress";

throw HttpError.NotFound("Not found");
throw new HttpClientError(409, "Conflict", { current: 3 });
throw error(422, "Invalid payload");
```

They all share the same JSON envelope. See [HTTP statuses](./http-statuses.md).

## Exports

```js
import {
  // Server
  serve,
  App,
  group,
  // Statuses
  HttpStatus,
  HTTP_STATUS_CODES,
  HTTP_STATUS_CATEGORIES,
  statusCategory,
  statusText,
  HttpResponse,
  HttpInfo,
  HttpSuccess,
  HttpRedirect,
  HttpError,
  HttpClientError,
  HttpServerError,
  // Helpers
  info,
  ok,
  created,
  accepted,
  noContent,
  success,
  redirect,
  error,
  clientError,
  serverError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  methodNotAllowed,
  conflict,
  gone,
  unprocessableContent,
  tooManyRequests,
  internalServerError,
  notImplemented,
  badGateway,
  serviceUnavailable,
  gatewayTimeout,
  // Validation
  validateBody,
  validateRequest,
  collectFields,
  isFieldDescriptor,
} from "@trixtylab/rupress";
```

The modules are also available separately:

```js
import { HttpError } from "@trixtylab/rupress/http";
import { HttpError } from "@trixtylab/rupress/errors";
```

## TypeScript

The package includes its own declarations; no `@types` package is needed.

```ts
import {
  serve,
  type RequestContext,
  type ServerSchema,
} from "@trixtylab/rupress";

const schema: ServerSchema = {
  "GET /health": () => ({ ok: true }),
  "GET /users/:id": (ctx: RequestContext) => ({ id: ctx.params.id }),
};

const server = await serve(3000, schema);
```

`RequestContext`, `RouteHandler`, `RouteOptions`, `ServerSchema`, `ServerInstance`,
`SecurityOptions`, `AuthOptions`, `CorsOptions`, `StaticOptions`, `StaticMountOptions`,
`ProxyRoutes`, `CloseResult`, `FieldOptions`, `HttpStatus`, `Session`, `SessionOptions`,
`SessionStore`, `CsrfOptions`, `CookieOptions`, `AuthProvider`, `ResolveUserHook` and
`MultipartFile`, plus every response class, are exported from `dist/index.d.ts`.
