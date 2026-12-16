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
| `static`          | `string \| object`  | —             | Directory (or `prefix → directory` map) of static files.             |
| `staticOptions`   | `object`            | —             | Limits of the static handler (`maxBytes`, default 32 MiB).           |
| `spa`             | `boolean \| string` | —             | Serves the entry point when no route matches.                        |
| `cache`           | `object`            | —             | Cache policy of the static files.                                    |
| `proxy`           | `object`            | —             | Routes delegated to another server (`prefix → URL` map, see below).  |
| `security`        | `object`            | see below     | Limits and protections.                                              |
| `before`          | `function`          | —             | Runs before every handler.                                           |
| `after`           | `function`          | —             | Runs after the handler, with its result.                             |
| `notFound`        | `function`          | —             | Runs when no route matches, before static/proxy/SPA.                 |
| `rpc` / `actions` | `object`            | —             | RPC actions (`name → handler` map).                                  |
| `_*`              | `function`          | —             | Any other key is a route.                                            |

```js
await serve(3000, {
  cors: true,
  security: {
    rateLimit: { max: 100, windowSecs: 10, keyBy: "x-api-key" },
    maxBodySize: 10 * 1024 * 1024,
    headers: true,
    auth: {
      apiKeys: { "key-alice": { name: "alice", permissions: ["posts:write"] } },
      jwt: { secret: process.env.JWT_SECRET },
      allowAnonymous: false,
    },
    tls: { ca: readFileSync("./ca.pem", "utf8") },
  },
});
```

| `security` option | Type                | Default            | Description                                                          |
| ----------------- | ------------------- | ------------------ | -------------------------------------------------------------------- |
| `rateLimit`       | `boolean \| object` | enabled            | `false` disables it; `{ max, windowSecs, keyBy }` tunes it.          |
| `maxBodySize`     | `number`            | `10485760` (10 MB) | Maximum size of the request body.                                    |
| `headers`         | `boolean`           | `true`             | Adds the browser security headers.                                   |
| `auth`            | `object`            | —                  | The authentication layer. See [Authentication](./authentication.md). |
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

### The static limit

Static files are buffered in memory, so the handler rejects the files above a limit. The default is
32 MiB; `staticOptions.maxBytes` changes it (the `security.maxBodySize` limit only applies to the
request body):

```js
await serve(3000, {
  static: "./dist",
  staticOptions: { maxBytes: 8 * 1024 * 1024 },
});
```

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
proxy adds (and replaces) `X-Forwarded-For` with the client address and buffers the upstream
response with a 32 MiB cap, a 5 s connect timeout and a 30 s read timeout.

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

A `before` hook that returns a value answers the request without running the handler.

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

app.static("/assets", "./public"); // validates the directory at registration
app.staticOptions({ maxBytes: 8 * 1024 * 1024 });
app.spa(); // or spa("./dist/index.html")
app.cache({ maxAge: 3600, immutableMaxAge: 31536000 });
app.proxy({ "/api": { target: "http://localhost:8080", rewrite: "/v1" } });
app.cors(true); // or cors({ origins: ["https://app.example.com"], credentials: true })
app.security({ rateLimit: { max: 50, windowSecs: 60 } });

app.before((ctx) => {
  ctx.headers["x-start"] = String(Date.now());
});
app.after((result) => ({ ...result, from: "app" }));
app.notFound(() => ({ status: 404, body: { error: "Not found" } }));

const port = await app.listen(3000, "127.0.0.1");
```

Every registration method returns `this` so they can be chained:

```js
app
  .get("/health", () => ({ ok: true }))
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
| `body`      | `any`            | The parsed body (object if it is JSON or a URL-encoded form, string if it is not, `null` when there is none). |
| `rawBody`   | `string \| null` | The body without parsing.                                                               |
| `user`      | `object \| null` | The identity of the client: `{ name, permissions }`.                                    |
| `json()`    | `any`            | Parses the body as JSON.                                                                |

`ctx.body` is an accessor: you can read it and assign it (`ctx.body = { ...ctx.body, extra: 1 }`).
A URL-encoded form is parsed into a plain object; a repeated key becomes an array.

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
