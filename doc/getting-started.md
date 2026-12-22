# Getting started

## Requirements

- **Node.js 26** or newer.
- ES modules (`import`); the package does not expose a CommonJS entry point.
- A native addon for **Windows x64** or **Linux x64**, or a Rust toolchain to build it.

## Installation

The package is published on **npmjs**:

```bash
npm install @trixtylab/rupress
```

It is also available in **GitHub Packages**, which requires configuring the registry once:

```bash
# .npmrc (in your project or globally)
@trixtylab:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```bash
pnpm add '@trixtylab/rupress'
```

> GitHub Packages only accepts scoped packages and the scope must match the owner of the
> repository, which is why the package is published as `'@trixtylab/rupress'`.

The published package ships the native addon already compiled for **Windows x64** and
**Linux x64**, so **Rust is not needed to use it**. To build it from source you need the stable
Rust toolchain and the target of your platform:

```bash
rustup target add x86_64-pc-windows-msvc   # Windows
rustup target add x86_64-unknown-linux-gnu # Linux
```

## Your first server

```js
// server.mjs
import { serve } from "@trixtylab/rupress";

const server = await serve(3000, {
  "GET /": () => ({ status: "online" }),
  "GET /users/:id": ({ params }) => ({ userId: params.id }),
});

console.log(`Listening on ${server.url}`);
```

```bash
node server.mjs
```

```
Listening on http://127.0.0.1:3000
```

```bash
curl http://127.0.0.1:3000/users/42
# {"userId":"42"}
```

## Anatomy of a project

```
my-api/
├── package.json
├── server.mjs        # the entry point
├── routes/
│   └── users.mjs     # the routes
└── public/           # the static files (optional)
```

```js
// server.mjs
import { serve } from "@trixtylab/rupress";
import { userRoutes } from "./routes/users.mjs";

await serve(3000, {
  ...userRoutes,
  "GET /health": () => ({ ok: true }),
});
```

## The three ways to declare a route

### Verb and path

```js
await serve(3000, {
  "GET /users": () => ({ users: [] }),
  "POST /users": ({ body }) => ({ created: body }),
});
```

### One object per path (several verbs)

```js
await serve(3000, {
  "/users/:id": {
    GET: ({ params }) => ({ userId: params.id }),
    PUT: ({ params, body }) => ({ updated: params.id, body }),
    DELETE: ({ params }) => ({ deleted: params.id }),
  },
});
```

### One object per path with a field schema

```js
await serve(3000, {
  "/users/:id": {
    fields: {
      name: { type: "string", required: true },
      email: { type: "email", required: true },
    },
    GET: ({ params }) => ({ userId: params.id }),
    POST: ({ body }) => ({ created: body }),
  },
});
```

> When a route declares `fields`, the schema applies to the methods with a body (`POST`, `PUT`,
> `PATCH`). The `GET`/`DELETE` methods are not affected.
> See [Declarative validation](./validation.md).

## The request context

Every handler receives a single object:

```js
'GET /orders/:id': (ctx) => {
  ctx.method;      // 'GET'
  ctx.path;        // '/orders/42' (raw)
  ctx.pathname;    // '/orders/42' (decoded)
  ctx.params;      // { id: '42' }
  ctx.query;       // { page: '2', filter: 'active' }
  ctx.queryAll;    // { page: ['2'], filter: ['active'] }
  ctx.headers;     // { 'content-type': 'application/json', ... }
  ctx.cookies;     // { sid: '...' } parsed from the Cookie header
  ctx.body;        // the parsed body (object, string or null)
  ctx.rawBody;     // the body without parsing
  ctx.files;       // uploaded files of a multipart request ([] otherwise)
  ctx.session;     // the server-side Session, or null when sessions are disabled
  ctx.user;        // { name, permissions } when authenticated
  ctx.json();      // parses the body as JSON
  ctx.csrfToken(); // the CSRF token (issued lazily), or null when CSRF is disabled
}
```

- `params` and `query` are **percent-decoded** (`%20` becomes a space); `ctx.path` keeps the raw
  path and `ctx.pathname` exposes the decoded one.
- The body is parsed as JSON when `content-type` includes `application/json`, as a plain object
  for `application/x-www-form-urlencoded` and for the text fields of `multipart/form-data`
  (uploaded files are exposed in `ctx.files`); otherwise it is delivered as a string.
- The values of `query` and `params` arrive as **strings**; when you declare a type in the
  validation schema they are converted to that type.
- Handlers can write cookies with `ctx.setCookie(name, value, options)` and
  `ctx.clearCookie(name, options)` in addition to returning a response.

## Errors

```js
import { HttpError, notFound } from '@trixtylab/rupress';

'GET /users/:id': ({ params }) => {
  const user = findUser(params.id);
  if (!user) {
    throw notFound(`The user ${params.id} does not exist`, { id: params.id });
  }
  return user;
}
```

The errors thrown with `HttpError` are serialized with the same JSON envelope the server uses
for every other error:

```json
{
  "error": "Not Found",
  "status": 404,
  "message": "The user 42 does not exist",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "path": "/users/42",
  "details": { "id": "42" }
}
```

See [HTTP statuses](./http-statuses.md) for the complete registry.

## Authentication

```js
await serve(3000, {
  security: {
    auth: {
      apiKeys: {
        "key-alice": { name: "alice", permissions: ["posts:write"] },
      },
    },
  },

  "/posts": {
    auth: { permissions: ["posts:write"] },
    POST: ({ body, user }) => ({ created: body, by: user.name }),
  },
});
```

The credentials are verified in Rust, without a round trip to JavaScript. Database-backed API
keys and opaque bearer tokens can be validated with `security.auth.provider`, and
`security.auth.resolveUser(user, source)` refreshes or revokes an identity on every request.
JWT supports `HS256`, `RS256` and `ES256` and is intended for services, system jobs and
high-rank administrators. See [Authentication](./authentication.md).

## Sessions, cookies and CSRF

Browser users belong in server-side sessions, enabled with `security.session`:

```js
import { serve, noContent } from "@trixtylab/rupress";

await serve(3000, {
  security: { session: true }, // CSRF protection is enabled automatically (session mode)

  "POST /login": ({ body, session }) => {
    session.login({ name: body.name, permissions: ["posts:read"] });
    return { ok: true };
  },
  "GET /me": ({ session }) => session.user,
  "POST /logout": ({ session }) => {
    session.destroy();
    return noContent();
  },
});
```

- `ctx.session` is issued lazily: no cookie is sent until the handler mutates it.
  `session.login(user)` rotates the identifier and CSRF token, `session.regenerate()` starts a
  fresh session and `session.destroy()` (alias `session.logout()`) clears it. `get`, `set`,
  `delete` and `clear` manage its JSON data.
- `security.session.store` persists sessions in any database or Redis through
  `load`/`save`/`destroy` hooks; without it the in-memory store is used.
- CSRF validates `POST`, `PUT`, `PATCH` and `DELETE` using the `x-csrf-token` header or the
  `_csrf` body field. The token is issued by `ctx.csrfToken()`; requests authenticated by a
  header credential and routes with `csrf: false` are exempt.
- Without sessions, `security.csrf: true` uses double-submit cookie mode.

See [Security](./security.md) for every option and [API reference](./api.md) for the context API.

## The imperative API

When you prefer registering the routes by hand:

```js
import { App } from "@trixtylab/rupress";

const app = new App();

app.get("/health", () => ({ ok: true }));
app.post("/users", ({ body }) => ({ created: body }));

const port = await app.listen(3000, "127.0.0.1");
console.log(`Listening on port ${port}`);

await app.close(); // waits for the active connections and stops the server
```

## Next steps

- [API reference](./api.md) — every schema option.
- [HTTP statuses](./http-statuses.md) — the registry and the helpers.
- [Declarative validation](./validation.md) — delegate the validations to the server.
- [Authentication](./authentication.md) — API keys, JWT, database hooks and permissions.
- [React, Vite and SPAs](./frontend.md) — serve a complete frontend.
- [Security](./security.md) — limits, sessions, cookies, CSRF, multipart and error mapping.
- [Architecture](./architecture.md) — the Rust/JavaScript split and the hook bridge.
- [Development](./development.md) — build, tests and contributing.
- [Limitations](./limitations.md) — what the server does not cover.
