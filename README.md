<p align="center">
  <img src="./assets/logo.png" alt="Rupress" width="104" />
</p>

<h1 align="center">Rupress</h1>

<p align="center">
  A Node.js HTTP server written in <strong>Rust</strong> (Tokio + Hyper) with a declarative
  <strong>JavaScript</strong> API, a complete HTTP status system and first-class support for
  <strong>React</strong>, <strong>Vite</strong> and single page applications.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@trixtylab/rupress"><img src="https://img.shields.io/npm/v/@trixtylab/rupress?label=npm" alt="npm version" /></a>
  <a href="https://github.com/TrixtyLab/Rupress/actions/workflows/build.yml"><img src="https://github.com/TrixtyLab/Rupress/actions/workflows/build.yml/badge.svg?branch=master" alt="Build status" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D26-brightgreen" alt="Node.js 26+" />
  <a href="./LICENSE.md"><img src="https://img.shields.io/badge/license-UPL%201.0-blue" alt="License: UPL 1.0" /></a>
</p>

---

Rupress moves the network layer to Rust and keeps the application layer in JavaScript. Tokio and
Hyper own the sockets, routing, static files, proxying, authentication and rate limiting; your
code only runs the handlers.

Routes are plain object keys. Validation, permissions and response helpers are part of the same
declaration, so there is no middleware chain to assemble.

> The examples use ESM and assume `import { serve } from '@trixtylab/rupress';` unless the
> snippet imports something else.

## Contents

- [Why Rupress](#why-rupress)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Routing](#routing)
- [Request context](#request-context)
- [Responses and errors](#responses-and-errors)
- [Declarative validation](#declarative-validation)
- [Authentication and permissions](#authentication-and-permissions)
- [Static files, SPA and Vite](#static-files-spa-and-vite)
- [RPC and hooks](#rpc-and-hooks)
- [Imperative API](#imperative-api)
- [TypeScript](#typescript)
- [Security defaults](#security-defaults)
- [Platform support](#platform-support)
- [Documentation](#documentation)
- [Development](#development)
- [Project layout](#project-layout)
- [Contributing](#contributing)
- [License](#license)

## Why Rupress

| Capability          | Description                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Rust engine**     | Tokio + Hyper own the sockets, routing, static files, proxy, auth and rate limiting. JavaScript only runs the application layer.              |
| **Declarative API** | Routes, request validation, permissions and RPC actions are plain object keys. Invalid route declarations fail at startup.                    |
| **Complete HTTP**   | 62 status codes across the five categories, typed classes, response helpers and true interim `1xx` responses.                                 |
| **Safe by default** | Rate limiting, body and header limits, slowloris protection, path traversal blocking and browser security headers are enabled out of the box. |
| **Frontend ready**  | Static files, SPA fallback, hash-aware caching, a Vite dev-server proxy, WebSocket tunnelling and HTTPS upstreams.                            |
| **Typed**           | TypeScript declarations for the server, routes, context and status system ship with the package.                                              |

## Requirements

| Requirement      | Details                                                                     |
| ---------------- | --------------------------------------------------------------------------- |
| **Node.js**      | 26 or newer.                                                                |
| **Modules**      | ESM only: use `import`. The package does not expose a CommonJS entry point. |
| **Native addon** | Prebuilt for **Windows x64** and **Linux x64**.                             |
| **Rust**         | Only needed to build the addon from source.                                 |

## Installation

```bash
npm install @trixtylab/rupress
```

Or with your package manager of choice:

```bash
pnpm add @trixtylab/rupress
yarn add @trixtylab/rupress
```

The published package ships the native addon, the JavaScript layer and the type declarations,
so **Rust is not required** on platforms with a prebuilt binary.

<details>
<summary>Installing from GitHub Packages</summary>

The package is also published to GitHub Packages. Configure the registry once:

```ini
# .npmrc
@trixtylab:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```bash
pnpm add @trixtylab/rupress
```

The token only needs the `read:packages` scope. GitHub Packages requires scoped packages, and
the scope must match the owner of the repository (`@trixtylab`).

</details>

## Quick start

```js
// server.mjs
import { serve, created } from "@trixtylab/rupress";

const server = await serve(3000, {
  "GET /": () => ({ status: "online" }),

  "GET /users/:id": ({ params }) => ({
    id: params.id,
    name: "Alice",
  }),

  "POST /users": ({ body }) => created({ id: 1, ...body }, "/users/1"),
});

console.log(`Listening on ${server.url}`);
```

```bash
node server.mjs
# Listening on http://127.0.0.1:3000
```

```bash
curl http://127.0.0.1:3000/users/42
# {"id":"42","name":"Alice"}
```

The object passed to `serve()` mixes **options** (`cors`, `static`, `security`, ...) and
**routes** (`"METHOD /path"` keys). `serve()` resolves once the socket is bound and returns
`{ port, host, url, native }`. Use `port: 0` to let the operating system choose a free port, and
`host: '0.0.0.0'` to accept connections from outside the machine.

## Routing

Routes can be declared in several ways:

- `"GET /users"` — one handler for one method.
- `"/users/:id": { GET, PUT, DELETE }` — several methods for one path.
- `"/users/:id": { fields, query, params, auth, GET, POST }` — a path with a contract.
- `"/users/:id"` with a function — shorthand for `GET`.
- `"ALL /path"` — every method.
- `rpc: { name }` / `actions: { name }` — actions exposed at `GET|POST /rpc/<name>`.

```js
import { serve, created, noContent } from "@trixtylab/rupress";

await serve(3000, {
  // Method + path.
  "GET /users": () => ({ users: [] }),
  "POST /users": ({ body }) => created(body, "/users/1"),

  // Path parameters, in Express or matchit syntax.
  "GET /users/:id": ({ params }) => ({ id: params.id }),
  "GET /teams/{teamId}": ({ params }) => ({ team: params.teamId }),

  // Catch-all: the parameter must be the last segment.
  "GET /files/:path*": ({ params }) => ({ path: params.path }),

  // Several verbs on the same path.
  "/posts/:id": {
    GET: ({ params }) => ({ id: params.id }),
    DELETE: () => noContent(),
  },
});
```

- Parameters are percent-decoded before they reach the handler.
- `HEAD` is answered by the `GET` route automatically, without a body.
- A known path with an unsupported method answers `405 Method Not Allowed` with `Allow`.
- If nothing matches (and no `notFound` hook is configured), the server looks for a static file,
  then a proxy route, then the SPA fallback, and finally answers `404`.

## Request context

Every handler receives one object:

| Property    | Description                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------ |
| `method`    | The HTTP verb in uppercase (`'GET'`, `'POST'`, ...).                                             |
| `path`      | The request path as received (percent-encoded), without the query string.                        |
| `pathname`  | The percent-decoded path, without the query string.                                              |
| `params`    | The route parameters, decoded.                                                                   |
| `query`     | The query string, decoded. Values are strings until a validation schema coerces them.            |
| `queryAll`  | Every value of every query key (`{ tag: ['a', 'b'] }`), so repeated keys are not lost.           |
| `headers`   | The request headers, with lowercase names.                                                       |
| `body`      | The parsed body: an object when the content type is JSON or a URL-encoded form, a string otherwise, `null` when empty. |
| `rawBody`   | The body without parsing, or `null`.                                                             |
| `user`      | The authenticated identity (`{ name, permissions }`), or `null`.                                 |
| `json()`    | Parses the body as JSON on demand.                                                               |

`ctx.body` is an accessor: you can read it and assign it
(`ctx.body = { ...ctx.body, extra: 1 }`). Parsing is lazy, so handlers that never touch the body
do not pay for it. A URL-encoded form is decoded into a plain object; a repeated key becomes an
array.

## Responses and errors

A handler can return:

| Return value                                 | Result                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------- |
| Plain object or array                        | `200` with `application/json`.                                          |
| `string`                                     | `200` with `text/plain; charset=utf-8`.                                 |
| `Buffer` / `Uint8Array`                      | `200` with `application/octet-stream`.                                  |
| Web `Response`                               | Status, headers and body copied from the Web API response.              |
| `{ status, headers, body, binary, interim }` | Full control over the response.                                         |
| `HttpResponse` / `HttpError`                 | The declared status and headers; errors use the standard JSON envelope. |

```js
import {
  serve,
  ok,
  created,
  noContent,
  redirect,
  notFound,
  EarlyHints,
} from "@trixtylab/rupress";

await serve(3000, {
  "GET /health": () => ok({ ready: true }),
  "POST /users": ({ body }) => created(body, "/users/1"),
  "DELETE /users/:id": () => noContent(),
  "GET /old-docs": () => redirect("/docs", 308),

  "GET /users/:id": ({ params }) => {
    throw notFound(`User ${params.id} was not found`, { id: params.id });
  },

  // A 103 is flushed to the client before the final response.
  "GET /early-hints": () =>
    new EarlyHints({ link: "</app.css>; rel=preload; as=style" }).withFinal(
      ok({ ready: true }),
    ),
});
```

Errors thrown by a handler are serialized with the same JSON envelope, no matter where they
come from:

```json
{
  "error": "Not Found",
  "status": 404,
  "message": "User 42 was not found",
  "timestamp": "2026-12-15T00:00:00.000Z",
  "path": "/users/42",
  "details": { "id": "42" }
}
```

- `4xx` errors are expected client answers and are not logged.
- `5xx` errors and unexpected exceptions are written to `stderr`; exceptions include the stack trace.
- Every code has a class, and the common answers have shortcuts: `HttpError.NotFound`,
  `notFound`, `badRequest`, `created`, `noContent`, `redirect.permanent`, and so on.

## Declarative validation

A route can describe the body, the query string and the path parameters. Rupress validates the
request before the handler runs and answers `422 Unprocessable Content` when it does not match.

```js
await serve(3000, {
  "/posts/:id": {
    // Body: only for POST, PUT and PATCH. Nested exactly like the payload.
    fields: {
      title: { type: "string", required: true, minLength: 3, maxLength: 120 },
      tags: { type: "array", default: [] },
    },

    // Query string: flat, validated on every method.
    query: {
      page: { type: "integer", default: 1 },
      sort: { type: "string", enum: ["asc", "desc"], default: "asc" },
    },

    // Path parameters: flat, validated on every method.
    params: {
      id: { type: "integer", required: true },
    },

    POST: ({ params, query, body }) => ({
      postId: params.id, // a number, not a string
      page: query.page, // a number, not a string
      title: body.title,
      tags: body.tags,
    }),
  },
});
```

- `fields` validates the body only on `POST`, `PUT` and `PATCH`. `query` and `params` apply to
  every method.
- Query and parameter values are coerced to the declared type. Arrays are split by commas:
  `?tags=a,b,c` becomes `['a', 'b', 'c']`.
- Available types: `string`, `number`, `integer`, `boolean`, `array`, `object`, `email`, `url`,
  `uuid` and `date`.
- Constraints: `min` / `max`, `minLength` / `maxLength`, `pattern`, `enum`, `minItems` /
  `maxItems`, plus `default`, `message` and `status`.
- A field can delegate its own error status: `status: 401`, `status: 400`, `status: 500`. The
  route default can be changed with `validation: { status: 400 }`.

## Authentication and permissions

Authentication runs in Rust before the request reaches JavaScript. API keys and JWTs are
verified in constant time, and route permissions are delivered with the route registration.

```js
await serve(3000, {
  security: {
    auth: {
      apiKeys: {
        "key-alice": { name: "alice", permissions: ["posts:write"] },
        "key-reader": "reader",
      },
      jwt: {
        secret: process.env.JWT_SECRET,
        issuer: "https://auth.example.com",
        audience: "@trixtylab/rupress",
      },
      // allowAnonymous: true,
    },
  },

  "/posts": {
    auth: { permissions: ["posts:write"] },
    POST: ({ body, user }) => ({ ...body, author: user.name }),
  },

  "/editor": {
    auth: { anyOf: ["posts:write", "editor"] },
    POST: ({ body }) => body,
  },
});
```

```bash
curl -X POST http://127.0.0.1:3000/posts \
  -H 'x-api-key: key-alice' \
  -H 'content-type: application/json' \
  -d '{"title":"Hello"}'
```

- API keys are sent in `x-api-key`. JWTs are sent as `authorization: Bearer <token>`.
- JWT verification supports **HS256** only. It checks `exp` and `nbf` when present, and `iss` /
  `aud` when configured. The identity comes from `sub` and `permissions`.
- `permissions` requires **all** listed permissions; `anyOf` requires **at least one**.
- Once `security.auth` is configured, every request needs a credential unless
  `allowAnonymous: true`. Anonymous requests reach the handler with `ctx.user === null`.
- A single route can opt out of the global layer with `auth: { public: true }`. A forged or
  expired credential is still rejected.
- Missing or invalid credentials answer `401`; insufficient permissions answer `403`.

## Static files, SPA and Vite

The same server can expose an API and serve a React, Vue, Svelte or Vite build.

```js
import { serve } from "@trixtylab/rupress";

const production = process.env.NODE_ENV === "production";

await serve(3000, {
  cors: true,

  // Production: serve the Vite build and let the frontend router handle the paths.
  ...(production
    ? {
        static: "./dist",
        spa: true,
        cache: { maxAge: 3600, immutableMaxAge: 31_536_000 },
      }
    : {
        // Development: delegate everything else to the Vite dev server.
        proxy: { "*": "http://localhost:5173" },
      }),

  // The API always wins over the static files and the proxy.
  "GET /api/health": () => ({ ok: true }),
});
```

The resolution order is:

| Order | Source                            | Example                         |
| ----- | --------------------------------- | ------------------------------- |
| 1     | Application routes                | `GET /api/users`                |
| 2     | `notFound` hook (when configured) | your handler                    |
| 3     | Static files                      | `dist/assets/index-a1B2c3D4.js` |
| 4     | Proxy                             | the Vite dev server             |
| 5     | SPA fallback                      | `index.html`                    |
| 6     | 404                               | the standard JSON envelope      |

A `405` is answered before this chain, so `notFound` does not run for a wrong method.

The cache policy is hash-aware:

| File                                                     | `Cache-Control`                       |
| -------------------------------------------------------- | ------------------------------------- |
| `index.html`                                             | `no-cache`                            |
| Hashed assets (`index-a1B2c3D4.js`, `index.a1B2c3D4.js`) | `public, max-age=31536000, immutable` |
| Everything else                                          | `public, max-age=3600` (configurable) |

- `spa: true` uses the `index.html` of the root static directory. It only applies to `GET` and
  `HEAD`; an unknown `POST` still answers `404`.
- Several directories can be mapped at once:
  `static: { '/assets': './dist/assets', '/images': './public/images' }`.
- Static files carry `ETag` and `Last-Modified`; `If-None-Match`/`If-Modified-Since` answer `304`
  and `Range` answers `206`/`416`. A directory serves its own `index.html`, and `.well-known` is
  the only public hidden directory.
- The size limit of the static files is 32 MB by default and `staticOptions.maxBytes` changes it.
- A proxy route can add `rewrite` to replace the matched prefix:
  `proxy: { '/api': { target: 'http://localhost:8080', rewrite: '/v2' } }`. The query is kept.
- The proxy rewrites `Host`, rebuilds `X-Forwarded-For` with the real client address and never
  forwards hop-by-hop headers. The upstream response has a 32 MiB cap, a 5 s connect timeout and
  a 30 s read timeout.
- Protocol upgrades are tunnelled to the upstream, so the Vite HMR WebSocket works through the
  server.
- HTTPS upstreams are supported with `rustls`, verified against the Mozilla roots bundled by
  `webpki-roots` by default. `security.tls.roots` selects `'bundled'`, `'system'` or `'both'`;
  trust a private CA with `security: { tls: { ca: readFileSync('./ca.pem', 'utf8') } }`; disable
  verification only in development with `security: { tls: { insecure: true } }`.

## RPC and hooks

RPC actions are exposed at `GET /rpc/<name>` and `POST /rpc/<name>`. On `GET` the input is the
query string; on `POST` it is the body.

```js
await serve(3000, {
  rpc: {
    sum: ({ a, b }) => ({ result: Number(a) + Number(b) }),

    createUser: {
      fields: { name: { type: "string", required: true } },
      handler: ({ name }) => ({ created: name }),
    },
  },
});
```

Three global hooks cover the request lifecycle. A route can also declare its own `before` and
`after`, which run after the global `before` and before the global `after`:

```js
import { serve, HttpError, notFound } from "@trixtylab/rupress";

await serve(3000, {
  // Runs before validation and the handler. Return a value to answer early.
  before(ctx) {
    if (ctx.path.startsWith("/admin") && !ctx.headers.authorization) {
      throw HttpError.Unauthorized("Missing authorization header");
    }
  },

  // Runs after a successful handler. Return a value to replace the result,
  // or undefined to keep it untouched.
  after(result) {
    const isPlainObject =
      result !== null &&
      typeof result === "object" &&
      Object.getPrototypeOf(result) === Object.prototype;

    return isPlainObject
      ? { ...result, servedAt: new Date().toISOString() }
      : result;
  },

  // Runs when no route matches.
  notFound(ctx) {
    throw notFound(`No route for ${ctx.path}`);
  },
});
```

> `notFound` answers before the static files, the proxy and the SPA fallback. Leave it unset when
> `spa: true` should render the frontend for unknown paths.

## Imperative API

`App` registers routes by hand and returns `this` from every method, so calls can be chained.
`listen()` resolves with the port that was actually bound and `close()` drains the server and
resolves with `{ drained, active }`.

```js
import { App, created } from "@trixtylab/rupress";

const app = new App();

app
  .get("/health", () => ({ ok: true }))
  .post("/users", ({ body }) => created(body, "/users/1"), {
    fields: { name: { type: "string", required: true } },
    auth: { permissions: ["users:write"] },
  })
  .static("/assets", "./dist/assets")
  .spa()
  .cache({ maxAge: 3600, immutableMaxAge: 31536000 })
  .proxy({ "/api": { target: "http://localhost:8080", rewrite: "/v2" } })
  .before((ctx) => {
    ctx.headers["x-start"] = String(Date.now());
  });

const port = await app.listen(3000, "127.0.0.1");
console.log(`Listening on ${port}`);

process.on("SIGTERM", () => {
  void app.close(10000);
});
```

`serve()` returns an instance with the same `close()` method, so both APIs shut down the same
way.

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
`SecurityOptions`, `AuthOptions`, `CorsOptions`, `StaticOptions`, `ProxyRoutes`, `CloseResult`,
`FieldOptions`, `HttpStatus` and every response class are exported.

## Security defaults

Rupress applies the following protections automatically. Most of them can be tuned; the header
limits, the slowloris timeout and the 100 000 clients tracked by the rate limiter are fixed.

| Protection              | Default                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------- |
| **Rate limit**          | 100 requests per 10 s per client IP, `429` with `Retry-After`.                      |
| **Rate-limit identity** | `keyBy` headers (hashed) or the client IP. `X-Forwarded-For` is ignored unless `trustProxy` is configured. |
| **Request body**        | 10 MB, `413`.                                                                       |
| **Request headers**     | 100 headers / 64 KB, `431`.                                                         |
| **Header read timeout** | 15 s, closes slowloris connections.                                                 |
| **Static files**        | 32 MB per file (`staticOptions.maxBytes`), `413`.                                   |
| **Path traversal**      | Canonical paths validated against the root.                                         |
| **Hidden files**        | Decoded dotfiles never reach static/proxy/SPA; `404` unless `notFound` handles them. |
| **Header injection**    | Header names are lowercased and control characters are discarded.                   |
| **Response status**     | Validated to 100–599 before reaching the native layer.                              |
| **Browser headers**     | `x-content-type-options`, `x-frame-options`, `x-xss-protection`, `referrer-policy`. |
| **CORS**                | Disabled unless `cors: true`.                                                       |
| **Authentication**      | Disabled until `security.auth` is configured.                                       |
| **Listening interface** | `127.0.0.1` unless another host is given.                                           |

```js
import { readFileSync } from "node:fs";

await serve(3000, {
  security: {
    rateLimit: {
      max: 100,
      windowSecs: 10,
      keyBy: ["x-api-key", "authorization"],
    },
    maxBodySize: 10 * 1024 * 1024,
    headers: true,
    tls: { ca: readFileSync("./ca.pem", "utf8") },
    // rateLimit: false, // development only
  },
});
```

Deployment notes:

- Rupress listens over **HTTP**. TLS termination for clients belongs in front of it (Caddy,
  nginx, a cloud load balancer). The built-in TLS client is for HTTPS proxy upstreams.
- The rate limiter is **in-memory and per process**. A multi-instance deployment needs a shared
  limiter at the edge.
- Authentication is stateless (API keys or JWT). There are no sessions or cookies; the layer is
  designed for APIs and machine-to-machine traffic.

## Platform support

| Platform                            | Published package | Notes                                                                                                                                             |
| ----------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Windows x64**                     | `win.node`        | Supported.                                                                                                                                        |
| **Linux x64**                       | `lin.node`        | Supported.                                                                                                                                        |
| **Windows arm64** / **Linux arm64** | —                 | Not prebuilt; can be built from source with `--target` when the toolchain is available. The loader looks for `win-arm64.node` / `lin-arm64.node`. |
| **macOS arm64 / x64**               | —                 | Not shipped; macOS builds are currently disabled.                                                                                                 |

The loader in `index.js` selects the native binding that matches `process.platform` and
`process.arch`, so a package can contain several binaries without ever loading a foreign one.

## Documentation

The full documentation lives in [`/doc`](./doc/README.md):

| Document                                      | Contents                                                      |
| --------------------------------------------- | ------------------------------------------------------------- |
| [Getting started](./doc/getting-started.md)   | Installation, the first server and the layout of a project.   |
| [API reference](./doc/api.md)                 | `serve()`, `App`, the schema options and the request context. |
| [HTTP statuses](./doc/http-statuses.md)       | The five categories, the registry and the helpers.            |
| [Declarative validation](./doc/validation.md) | `fields`, `query` and `params`.                               |
| [Authentication](./doc/authentication.md)     | API keys, JWT and route permissions.                          |
| [React, Vite and SPAs](./doc/frontend.md)     | Static files, fallback, caching, proxy and WebSocket.         |
| [Security](./doc/security.md)                 | The protections, their defaults and the tunable limits.        |
| [Architecture](./doc/architecture.md)         | How the work is split between Rust and JavaScript.            |
| [Development](./doc/development.md)           | Building, testing, cross-compilation and publishing.          |
| [Limitations](./doc/limitations.md)           | What the server does not do, and what to use instead.         |

## Development

```bash
pnpm install
pnpm build      # compile the native addon and assemble dist/
pnpm test       # run every suite
pnpm dev        # start the example server
```

| Script               | Description                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `pnpm build`         | Compiles the native addon (debug profile) and assembles `dist/`.                                                    |
| `pnpm build:release` | Compiles the native addon (release profile) and assembles `dist/`.                                                  |
| `pnpm build:js`      | Assembles the JavaScript layer into `dist/` without compiling.                                                      |
| `pnpm dev`           | Starts the example server from `test/index.js`.                                                                     |
| `pnpm test`          | Runs all 9 suites. The TLS tests need OpenSSL.                                                                      |
| `pnpm test:<suite>`  | Runs one suite: `http`, `api`, `config`, `protocol`, `auth`, `validation`, `regressions`, `frontend` or `security`. |

The tests start real servers on ephemeral ports and use `fetch` and `node:http` as clients. The
TLS tests need OpenSSL; set `OPENSSL_PATH` when the binary is not on the default path. See
[Development](./doc/development.md) for cross-compilation, publishing and debugging.

## Project layout

```
.
├── .github/workflows/     # Build, publish and deprecation workflows
├── assets/                # Logo and documentation assets
├── doc/                   # Full documentation
├── scripts/
│   └── build.js           # Rust + JavaScript build pipeline
├── src/
│   ├── js/                # JavaScript layer (source of truth)
│   │   ├── index.js       #   serve(), App, context and response normalization
│   │   ├── http.js        #   HTTP status registry, classes and helpers
│   │   ├── validation.js  #   Declarative validation engine
│   │   ├── errors.js      #   Compatibility re-export of http.js
│   │   └── index.d.ts     #   TypeScript declarations
│   └── server/            # Rust crate (N-API cdylib)
│       ├── app.rs         #   Native App binding and configuration
│       ├── server.rs      #   HTTP engine: limits, CORS, 1xx, static, proxy, SPA
│       ├── router.rs      #   Method-aware radix router (matchit)
│       ├── auth.rs        #   API keys, JWT and permissions
│       ├── proxy.rs       #   Reverse proxy and WebSocket tunnel
│       ├── tls.rs         #   TLS client for HTTPS upstreams
│       ├── security.rs    #   Fixed-window rate limiter
│       ├── url.rs         #   Percent-encoding helpers
│       ├── mime.rs        #   MIME types and cache policy
│       └── types.rs       #   Rust <-> JavaScript contract
├── test/                  # Test suites and the example server
├── index.js               # Package entry point (re-exports dist/)
├── Cargo.toml             # Rust workspace
└── dist/                  # Generated artifact (not versioned)
```

## Contributing

- Open an issue describing the expected and the current behaviour.
- Create a branch and add a test that covers the change.
- Run `pnpm test` and `cargo clippy --manifest-path ./src/server/Cargo.toml`.
- Update the documentation when the public API changes.

See [Development](./doc/development.md) for the complete workflow.

## License

[UnSetSoft Public License (UPL) 1.0](./LICENSE.md) © 2026 jmaxdev.

---

<p align="center">
  <a href="https://www.npmjs.com/package/@trixtylab/rupress">npm</a> ·
  <a href="https://github.com/TrixtyLab/Rupress">GitHub</a> ·
  <a href="https://github.com/TrixtyLab/Rupress/issues">Issues</a> ·
  <a href="./doc/README.md">Documentation</a>
</p>
