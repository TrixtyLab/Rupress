# React, Vite and single page applications

rupress comes with everything needed to serve a modern frontend, both in **development** and in
**production**.

---

## Production: static files and SPA fallback

```js
import { serve } from "@trixtylab/rupress";

await serve(3000, {
  static: "./dist", // the Vite build
  spa: true, // the routes of the React router serve index.html
  cache: { maxAge: 3600, immutableMaxAge: 31536000 },

  "GET /api/users": () => ({ users: [] }),
});
```

### The SPA fallback

With `spa: true`, any path that does not match a rule serves the `index.html` of the root
static directory. That way the router of the frontend (React Router, Vue Router, TanStack…)
resolves the path in the browser.

```js
// GET /users/42  ->  200 with the index.html
```

The file can also be given explicitly:

```js
spa: "./dist/index.html";
```

> The fallback only applies to `GET` and `HEAD`. A `POST` to an unknown path still answers
> `404`. Dotfiles and traversal attempts answer `404` too: they never receive the `index.html`.
> A configured `notFound` hook runs before the fallback and replaces it.

### The cache policy

| File                                       | `Cache-Control`                                    |
| ------------------------------------------ | -------------------------------------------------- |
| `index.html`                               | `no-cache` — the new version is always downloaded. |
| Hashed assets (`assets/index-a1B2c3D4.js`) | `public, max-age=31536000, immutable`.             |
| Everything else                            | `public, max-age=3600` (configurable).             |

The hash is detected in the style of **Vite/Rollup** (`name-hash.ext`) and of **webpack**
(`name.hash.ext`).

```js
cache: {
  maxAge: 3600,          // the rest of the files
  immutableMaxAge: 31536000  // the hashed assets
}
```

Every static response carries an `ETag` and a `Last-Modified` date, and the conditional requests
(`If-None-Match`, `If-Modified-Since`) are answered with `304 Not Modified` without sending the
file again. `Range` requests are answered with `206 Partial Content` (or `416` when the range
cannot be satisfied), conditionally on `If-Range`.

### Precompressed files and compression

Precompressed siblings are served **by default** (`staticOptions.precompressed: true`): when
the build produces `app.js.br` or `app.js.gz` next to `app.js` and the client sends a matching
`Accept-Encoding`, the server serves the sibling with `Content-Encoding: br`/`gzip`,
`Vary: Accept-Encoding` and an encoding-specific ETag. Brotli wins when the accepted qualities
tie. Validators, `Range`/`If-Range` and the size limit apply to the chosen representation, so a
precompressed file has its own size cap and byte ranges.

Dynamic compression is **opt-in** and disabled by default. Enable it with `staticOptions.compression`:

```js
await serve(3000, {
  static: "./dist",
  spa: true,
  staticOptions: {
    precompressed: true, // default
    compression: { threshold: 1024, gzip: true, brotli: true },
  },
});
```

- `compression: false` (default) or omitted disables dynamic compression; any object enables it.
- `threshold` is the minimum file size in bytes (default `1024`); `gzip` and `brotli` default to
  `true` and can disable one of the encodings.
- The client's `Accept-Encoding` decides the encoding; the response carries `Content-Encoding`,
  `Vary: Accept-Encoding` and an encoding-specific ETag so caches never mix representations.
- A precompressed sibling always wins over recompressing the identity file, and `Range`
  requests are never compressed dynamically.

### Nested directories and `.well-known`

A directory serves its own `index.html` (`/docs` answers `docs/index.html`). The `.well-known`
directory is the only hidden directory that is public, so the standard discovery documents work
without exposing `.env` or `.git`.

Common frontend formats have built-in MIME types, including `.js`/`.mjs`
(`application/javascript; charset=utf-8`), `.webmanifest` (`application/manifest+json`), `.vtt`
(`text/vtt; charset=utf-8`) and `.m3u8` (`application/vnd.apple.mpegurl`).

### Clean URLs

Clean URLs are **disabled by default** in the API and enabled by default in the [CLI](./cli.md).
Enable them with `cleanUrls: true`:

```js
await serve(3000, {
  static: "./dist",
  cleanUrls: true,
});
```

They apply only to `GET` and `HEAD`:

| Request                | Result when clean URLs are enabled                                          |
| ---------------------- | --------------------------------------------------------------------------- |
| `/about.html`          | `301` to `/about` when `about.html` exists.                                 |
| `/about.html?tab=1`    | `301` to `/about?tab=1` (the query string is preserved).                    |
| `/index.html`          | `301` to `/`.                                                               |
| `/app/index.html`      | `301` to `/app`.                                                            |
| `/about`               | Serves `about.html` after exact files and directory indexes.                |
| `/missing.html`        | No redirect: continues to the proxy, the SPA fallback or `404`.             |
| `POST /about.html`     | No redirect: the normal method handling applies.                            |

The redirect is answered before the proxy and the SPA fallback, carries the CORS and security
headers, and only points to a safe single-slash path (protocol-relative `//`, backslashes, `#`,
control characters and non-ASCII are never reflected). A mount can override the global setting
with its own `cleanUrls` boolean.

### Several directories and mounts

`static` accepts a map from URL prefix to directory or to a mount options object:

```js
await serve(3000, {
  static: {
    "/": { dir: "./dist", spa: true }, // SPA entry point from ./dist/index.html
    "/app": { dir: "./app/dist", spa: "shell.html", cleanUrls: true },
    "/docs": "./docs/build", // no fallback
    "/admin": { dir: "./admin/dist", spa: false, cleanUrls: false },
  },
});
```

Each mount entry is a directory path or an object with:

| Option       | Type                | Description                                                                         |
| ------------ | ------------------- | ----------------------------------------------------------------------------------- |
| `dir`        | `string`            | Directory served under the prefix (required).                                       |
| `spa`        | `boolean \| string` | `true` uses `<mount>/index.html`; a relative path (for example `"shell.html"`) uses that file inside the mount; `false` disables the fallback. The path cannot escape the mount directory. |
| `cleanUrls`  | `boolean`           | Overrides the global `cleanUrls` setting for the paths of this mount.               |

- Prefixes are normalized: a leading `/` is added and the trailing `/` is removed (except `/`).
  Empty prefixes, `?`, `#`, `\`, control characters, empty segments and `.`/`..` segments are
  rejected. Duplicate normalized prefixes fail at startup.
- The **longest matching prefix on a segment boundary** owns the request, regardless of the
  declaration order: `/app/admin` wins over `/app`, and `/app` does not capture `/apple`.
- A non-root mount without its own `spa` has **no** fallback; unknown paths under `/app` never
  fall into another mount's entry point or the global SPA. The root mount (`"/"`) inherits the
  global `spa` option when its own is omitted. The fallback only answers `GET` and `HEAD`.
- Lookup order is unchanged: static files first, then proxy routes, then the SPA fallback of the
  matched mount.
- For the imperative API, `app.static(prefix, dir, { spa, cleanUrls })` registers a mount and
  `app.cleanUrls(enabled)` toggles the global setting.

```js
await serve(3000, {
  static: {
    "/assets": "./dist/assets",
    "/images": "./public/images",
  },
  spa: "./dist/index.html",
});
```

The [CLI](./cli.md) exposes the same mounts through `--mount` and the `mounts` JSON key; see the
[CLI guide](./cli.md) for framework recipes (Vite, CRA, Next static export, Nuxt, Astro,
SvelteKit) and the defaults it changes.

---

## Development: proxy to the Vite dev server

```js
await serve(3000, {
  proxy: {
    "/@vite": "http://localhost:5173",
    "/@id": "http://localhost:5173",
    "/src": "http://localhost:5173",
    "*": "http://localhost:5173", // everything else goes to the dev server
  },

  "GET /api/users": () => ({ users: [] }),
});
```

The `*` prefix acts as the **fallback** for the paths that are not handled. A route can also be
an object with a `rewrite`, which replaces the matched prefix while keeping the rest of the path
and the query string:

```js
proxy: {
  "/api": { target: "http://localhost:8080", rewrite: "/v2" }, // /api/users -> /v2/users
  "/static": { target: "https://cdn.example.com", rewrite: "" }, // strips the prefix
  "*": "http://localhost:5173", // a rewrite is not allowed here
}
```

The proxy strips the forwarding headers sent by the client and rebuilds them: `X-Forwarded-For`
with the resolved client address and, by default (`security.proxyHeaders: true`),
`X-Forwarded-Host` and `X-Forwarded-Proto` plus the RFC 7239 `Forwarded` header from the original
host and protocol. None of them is forgeable. Setting `security.proxyHeaders: false` keeps the
rebuilt `X-Forwarded-For` and omits the other three. The `Host` header is rewritten with the
upstream, and the hop-by-hop headers (`Connection`, `Transfer-Encoding`, `Content-Length`…) are
never forwarded. The upstream response is buffered with a 32 MiB cap, a 5 s connect timeout and
a 30 s read timeout.

The request body is forwarded **untouched**, including `multipart/form-data`: multipart parsing
only happens for matched application routes.

### The resolution order

| Order  | Source                                        | Answered by         |
| ------ | --------------------------------------------- | ------------------- |
| First  | Application routes                            | your handlers       |
| Second | `notFound` hook (when configured)             | your handler        |
| Third  | Static files (mounts, clean URLs)             | the build folder    |
| Fourth | Proxy                                         | the Vite dev server |
| Fifth  | SPA fallback of the matched mount             | the entry point     |
| Last   | Nothing                                       | 404                 |

The API routes always win, so the proxy never interferes with the backend. The `notFound` hook
replaces the static files, the proxy and the SPA fallback when it is configured, and a `405` is
answered before the fallback chain (so `notFound` does not run for a wrong method).

### The other way around (the usual option)

The inverse setup also works, and it is the one Vite uses by default: the dev server runs on
`5173` and proxies the API calls to `3000`.

```js
// vite.config.js
export default {
  server: {
    proxy: {
      "/api": "http://localhost:3000",
    },
  },
};
```

In that case **nothing has to be configured** in rupress: the server only exposes the API.

---

## HTTPS upstreams

The proxy speaks TLS with the upstreams that use `https://`:

```js
proxy: {
  '*': 'https://api.example.com'
}
```

The certificate is verified against the **Mozilla roots bundled by `webpki-roots`** by default.
`security.tls.roots` selects the trust store: `'bundled'` (default), `'system'` (the operating
system store, useful behind a corporate proxy) or `'both'`. When the upstream uses a private
certificate, add it explicitly (`ca` is added on top of the selected roots):

```js
await serve(3000, {
  security: {
    tls: { ca: readFileSync("./ca.pem", "utf8") },
  },
  proxy: { "*": "https://internal.example.com" },
});
```

For a local development server with a self signed certificate the verification can be
disabled (**development only**):

```js
security: {
  tls: {
    insecure: true
  }
}
```

---

## WebSocket: the Vite HMR

The requests that ask for a protocol _upgrade_ are **tunnelled** to the upstream, so the HMR
(Hot Module Replacement) works through the Rust server:

```
browser  ──WebSocket──▶  rupress  ──WebSocket──▶  Vite dev server
```

The handshake is completed against the upstream and its answer is forwarded to the client, so
the connection behaves exactly as if the upstream had answered. The rebuilt forwarding headers
(`X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded`) are sent with the
upgrade request too.

```js
await serve(3000, {
  proxy: {
    "/@vite": "http://localhost:5173", // includes the HMR WebSocket
    "*": "http://localhost:5173",
  },
});
```

If the request is an upgrade but no proxy route handles it, the server answers
`501 Not Implemented`.

---

## Complete example: API and frontend

```js
// server.mjs
import { serve, HttpError } from "@trixtylab/rupress";

const isProduction = process.env.NODE_ENV === "production";

await serve(3000, {
  cors: true,

  // The API always has priority
  "GET /api/products": ({ query }) => {
    const page = Number(query.page ?? 1);
    return { products: [], page };
  },

  "POST /api/products": ({ body }) => ({ created: body }),

  // The frontend
  ...(isProduction
    ? { static: "./dist", spa: true }
    : { proxy: { "*": "http://localhost:5173" } }),
});
```

In production, `vite build` generates `dist/` and rupress serves it. In development, Vite
serves the frontend and rupress only exposes the API.

---

## Recommended Vite configuration

```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:3000",
    },
  },
  build: {
    outDir: "dist",
  },
});
```

---

## Security notes

- The static files are served through their **canonical** path and validated against the root
  directory: the traversal attempts (`../`, `%2e%2e`) and the symbolic links pointing outside
  are rejected with `404`. Each mount is validated against its own canonical directory.
- Clean URL redirects only apply to existing `.html` files on `GET`/`HEAD` and build their
  `Location` from a safe single-slash path; dotfiles and traversal paths never redirect, and the
  redirect carries the configured CORS and security headers.
- The hidden files (`.env`, `.git`…) are **not** served by the static files, the proxy or the
  SPA, including their encoded forms (`/%2eenv`). Without a `notFound` hook they answer `404`;
  the hook still runs for them. They never fall back to the SPA. `.well-known` is the only
  exception.
- The files bigger than the static limit are rejected with `413` (they are served from memory,
  to avoid exhausting the heap). The default is 32 MB; `staticOptions.maxBytes` changes it
  (`security.maxBodySize` only limits the request body), and it applies to the selected
  representation when a precompressed sibling or dynamic compression is used.
- The browser security headers are attached to the static and SPA responses; `security.headers`
  configures or disables them (see [Security](./security.md)).
- When `security.auth` is enabled, static files, proxy routes and the SPA fallback are protected
  too: a valid header credential or session user is needed unless `allowAnonymous: true`.
  Sessions, cookies and CSRF are documented in [Security](./security.md).

See [Limitations](./limitations.md) for the rest of the static and SPA constraints.
