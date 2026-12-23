---
name: rupress
description: 'Build HTTP servers, APIs and web apps with @trixtylab/rupress, a Rust (Tokio + Hyper) HTTP server with a declarative JavaScript API. Use when creating, extending, debugging or reviewing Rupress servers: routes and handlers, request context, declarative validation (fields/query/params), API keys/JWT/sessions/CSRF, static files, SPA fallback, Vite proxy, route groups, RPC, hooks, the App class or the rupress CLI.'
license: UnSetSoft Public License 1.0
compatibility: Requires Node.js 26+ and ESM. Prebuilt native addon for Windows x64 and Linux x64 (other targets require building from source with Rust).
metadata:
  author: TrixtyLab
  package: "@trixtylab/rupress"
---

# Rupress

Rupress is an HTTP/1.1 server written in Rust (Tokio + Hyper) with a declarative JavaScript API. The Rust engine owns sockets, routing, static files, proxying, authentication, sessions, CSRF, rate limiting and validation; JavaScript only runs your handlers. Routes are plain object keys: options and routes live in the same schema object passed to `serve()`.

## Non-negotiable facts

- **Node.js 26+**, **ESM only** (`import`, no `require`; the package has no CommonJS entry point).
- Published native addon exists for **Windows x64** and **Linux x64** only. Do not assume macOS/arm64 without building from source.
- HTTP/1.1 only: no HTTP/2, HTTP/3 or TLS listener; bodies are buffered in memory; no streaming/SSE; no WebSocket server API (only proxy tunnel).
- Install with `npm install @trixtylab/rupress` (or `pnpm add` / `yarn add`). Rust is not needed on published platforms.
- Invalid declarations (bad route keys, unknown options, bad field types, missing static directories, invalid IP/CIDR, invalid headers config, etc.) fail **at startup**. Read the error and fix the declaration.

## Documentation: always read the package's bundled `doc/`

The npm package ships its complete documentation in `doc/` (it is included in the published tarball). **Always consult the installed package's documentation before writing or changing code** — it is the single source of truth for options, defaults, behavior and limitations. Do not rely on memory or guess option names.

Locate the `doc/` directory from the project root (the package exports `./package.json`):

```bash
node -e "const p=require('node:path'); console.log(p.join(p.dirname(require.resolve('@trixtylab/rupress/package.json')), 'doc'))"
```

- Typical path: `node_modules/@trixtylab/rupress/doc/`. With pnpm or monorepos, use the resolved directory printed by the command (or find the package root where `@trixtylab/rupress` is installed).
- If `@trixtylab/rupress` is not installed yet, install it first (the workflow requires it anyway), then locate and read `doc/`.
- Start with `<doc>/README.md` for the index. Then open the files needed for the task with your file-reading tool.

| Task | Read this file from the installed package |
| --- | --- |
| First server, installation, project layout, request context overview, sessions overview, imperative `App` | `<doc>/getting-started.md` |
| `serve()` options, schema, `security`/CORS/static/proxy/sessions options, context, routing, hooks, groups, RPC, multipart, startup validation, `App` class, exports, TypeScript | `<doc>/api.md` |
| Declarative validation (`fields`, `query`, `params`), field options/types, coercion, arrays, validation errors, `collectErrors`, validation helpers | `<doc>/validation.md` |
| Authentication (API keys, JWT, `provider`/`resolveUser`, public routes, permissions, sessions as identity, rate limit by identity, auth errors) | `<doc>/authentication.md` |
| Security defaults and configuration: rate limiting, IP rules, headers, sessions/cookies/external stores, CSRF, multipart, hooks, logging | `<doc>/security.md` |
| Static files, SPA fallback, cache policy, precompressed/dynamic compression, clean URLs, mounts, Vite dev proxy, WebSocket tunnel, HTTPS upstreams | `<doc>/frontend.md` |
| `rupress` CLI: flags, framework recipes, JSON configuration, mounts, precedence, proxy config | `<doc>/cli.md` |
| HTTP statuses, response classes/helpers, response objects, error envelope, logging | `<doc>/http-statuses.md` |
| What Rupress does not do, and what to use instead | `<doc>/limitations.md` |
| Rust/JS architecture and build pipeline (for contributing to Rupress itself) | `<doc>/architecture.md`, `<doc>/development.md` |

Always check the installed package version (`@trixtylab/rupress/package.json`) when behavior may depend on it; trust the installed `doc/` over prior knowledge.

## Quick start

```js
// server.mjs
import { serve, created } from "@trixtylab/rupress";

const server = await serve(3000, {
  "GET /": () => ({ status: "online" }),
  "GET /users/:id": ({ params }) => ({ id: params.id, name: "Alice" }),
  "POST /users": ({ body }) => created({ id: 1, ...body }, "/users/1"),
});

console.log(`Listening on ${server.url}`);
```

`serve()` resolves to `{ port, host, url, native, close }`. With `port: 0` it resolves the OS-chosen port. `close(timeoutMs = 10000)` resolves `{ drained, active }`. `handleSignals: true` wires `SIGINT`/`SIGTERM` to `close()`.

## Core model

- `serve(portOrOptions, schema?)` or `serve({ port, host, ...options, ...routes })`. Schema keys are reserved options (`cors`, `static`, `staticOptions`, `cleanUrls`, `spa`, `cache`, `proxy`, `security`, `before`, `after`, `notFound`, `rpc`/`actions`, `handleSignals`, `port`, `host`) or routes (`"METHOD /path"`, `"/path"`).
- Route declarations: `"GET /users": handler`; `"/users": { GET: h, POST: h }`; `"/users/:id": { fields, query, params, auth, csrf, before, after, GET: h, PUT: h }`; single-line `"POST /users": { fields, handler }`. A plain function under a path key (`"/path": handler`) is **GET only**.
- Path params: `:id`, `{id}`, catch-all `:rest*` (must be last segment). `group(prefix, options, routes)` returns a spreadable map with common prefix, `auth`, `csrf` and hooks.
- Handler context: `{ method, path, pathname, params, query, queryAll, headers, body, rawBody, cookies, session, files, user, json(), csrfToken(), setCookie(), clearCookie() }`. `params`/`query` are decoded; values are strings unless a validation type converts them.
- Return a plain object/array/string → `200` JSON. Return a response descriptor only when **all** keys are from `status`, `body`, `headers`, `binary`, `interim` and `status` is numeric. Use status helpers (`ok`, `created(body, location)`, `accepted`, `noContent`, `redirect`, ...) or throw errors (`notFound`, `HttpError.Conflict`, ...).
- `App` is the imperative alternative: `new App()`, `app.get/post/put/delete/patch/head/options/all`, `app.group`, `app.static`, `app.spa`, `app.proxy`, `app.cors`, `app.security`, `app.listen(port, host)`, `app.close()`.
- Errors share one JSON envelope: `{ error, status, message, timestamp, path, details? }`.

## Workflow for creating an app

1. **Inspect the project**: read `package.json` (Node version, ESM/`type: module`, scripts, framework), existing entry points and frontend build output. Use `server.mjs` or add `"type": "module"` for `.js`.
2. **Install the dependency** with the project's package manager: `npm install @trixtylab/rupress`.
3. **Locate and read the package docs** using the command above: `<doc>/README.md` plus the files from the task table that match the request (at minimum `getting-started.md` and `api.md` for a new server; add `validation.md`, `authentication.md`, `security.md`, `frontend.md` or `cli.md` as needed). Follow the exact option names and semantics documented there.
4. **Choose the entry point**:
   - Static build / plain site with optional dev proxy → the `rupress` CLI (read `<doc>/cli.md`); it has no JS routes/auth/hooks.
   - API routes, hooks, auth, sessions, custom error handling or API + SPA → a JS entry point using `serve()`.
5. **Write the server**: start from the quick start; put route maps in separate modules (e.g. `routes/users.mjs`) and spread them into the schema. Use `port: Number(process.env.PORT ?? 3000)` (or `port: 0` in tests), `host: "0.0.0.0"` for containers, `handleSignals: true` in long-running processes. Add validation, auth/session, static/SPA or proxy behavior according to the docs you read.
6. **Verify**:
   - `node --check server.mjs` (or `tsc --noEmit` for TypeScript).
   - Start on an ephemeral port or briefly and smoke-test with `fetch`/`curl`: success path, validation failure (`422`), auth failure (`401`/`403`) when relevant, static/SPA route when relevant.
   - Confirm startup succeeds (Rupress rejects invalid schemas at listen time).
   - Call `close()` in tests and do not leave stray servers running.

## Guardrails and common mistakes

- **Read the package `doc/` before using non-trivial options** — especially `security`, sessions/CSRF, validation, static/proxy and the CLI. The docs list exact keys, defaults and startup-rejected values.
- **Do not use Express/Koa/Fastify idioms**: there is no `app.use`, middleware chain, `req`/`res`, `res.json()` or `next()`. Use `before`/`after` hooks, declarative options and `return`/`throw`.
- **ESM only**: no `require()` or `module.exports`. Use `.mjs` or set `"type": "module"`.
- **`{ status: ... }` trap**: a response descriptor requires numeric `status` and only response keys; otherwise the object is returned as JSON (`{ status: "online" }` is a JSON body).
- **`fields` vs `query`/`params`**: `fields` mirrors the body and only runs on `POST`/`PUT`/`PATCH`; `query`/`params` are flat and run on every method.
- **Auth is global**: enabling `security.auth` also protects static files, proxy routes, SPA fallback and `404`. Mark individual routes `auth: { public: true }` or set `allowAnonymous: true`; browser users belong in `security.session`, JWT is for services/system access. There are no query-string credentials.
- **CSRF with sessions**: automatic for unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`) via `x-csrf-token` header or `_csrf` field — including `POST /login` unless the route sets `csrf: false` or the client first gets a token from `ctx.csrfToken()` on a safe route.
- **`notFound` replaces fallback**: on the API, a configured `notFound` hook runs before static files, proxy and SPA fallback and answers instead of them; it does not run for `405`.
- **Static + SPA**: in the JS API, `spa` only works with `static` and defaults off; `cleanUrls` and dynamic compression default off. The CLI enables clean URLs and compression by default and requires `-s` for SPA fallback.
- **No streaming/SSE**: handlers return buffered bodies. No WebSocket server API; only proxy tunnel for upgrades.
- **Do not invent options or config**: unknown route/group/security/headers options fail at startup. Consult the package `doc/` files.
- **CLI is static-only**: it never loads JS config, routes, hooks, auth or sessions. Use `serve()` for application logic.
- **Don't rely on macOS/arm64 prebuilt binaries** and don't add Rust/build steps for supported platforms.
