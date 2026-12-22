# Command line interface

The `rupress` command serves a built static directory over HTTP. It is a thin
JavaScript wrapper around the public `serve()` API: it validates the arguments,
builds the schema and calls `serve()`, so the static files, cache policy, clean
URLs, compression, proxy, CORS and security headers are the same engine
documented in the [API reference](./api.md) and the
[frontend guide](./frontend.md).

The CLI only serves files and optional proxy routes. It does **not** execute an
application, load JavaScript configuration or register route handlers; use
`serve()` from JavaScript when you need API routes, hooks or authentication.

---

## Quick start

```bash
npm install @trixtylab/rupress
npx @trixtylab/rupress ./dist
```

Or with pnpm:

```bash
pnpm add @trixtylab/rupress
pnpm exec @trixtylab/rupress ./dist
```

```
Rupress server listening on http://127.0.0.1:3000
Press Ctrl+C to stop.
```

Defaults of the CLI, compared with the API:

| Behaviour    | CLI default                           | API default (`serve()`)  |
| ------------ | ------------------------------------- | ------------------------ |
| Directory    | `.` (or the configured mounts)        | none                     |
| Host         | `127.0.0.1`                           | `127.0.0.1`              |
| Port         | `3000`, then `$PORT`, then `--listen` | depends on the call      |
| Clean URLs   | **enabled**                           | **disabled**             |
| Compression  | **enabled** (`threshold: 1024`)       | **disabled**             |
| SPA fallback | off unless `-s` / `--single`          | off unless `spa` is set  |
| CORS         | off unless `--cors`                   | off unless `cors` is set |

The CLI defaults are meant for previewing production builds. Set
`--no-clean-urls` or `--no-compression` to turn those two defaults off.

---

## Usage

```
rupress [directory] [options]
```

| Option                    | Description                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `[directory]`             | Directory to serve from `/` (default: `.` when no mounts are configured).                                                    |
| `-l, --listen <port>`     | Port to bind, from `0` to `65535`. `0` lets the operating system pick a free port. Takes priority over `$PORT` and `3000`.   |
| `--host <host>`           | IPv4 or IPv6 interface to bind. Default `127.0.0.1`; `localhost` is normalized to `127.0.0.1` and IPv6 brackets are removed. |
| `-s, --single`            | Serve the SPA entry point (`index.html`) for unknown GET/HEAD routes.                                                        |
| `--clean-urls`            | Redirect `.html` files to clean URLs and serve extensionless `.html` files (default).                                        |
| `--no-clean-urls`         | Disable clean URLs.                                                                                                          |
| `--compression`           | Compress static files dynamically (default). Keeps the `staticOptions.compression` object of the config.                     |
| `--no-compression`        | Disable dynamic compression.                                                                                                 |
| `--mount <prefix>=<dir>`  | Serve a directory under a URL prefix. Repeatable. Multiple prefixes within the same invocation must be distinct.             |
| `-c, --config <path>`     | Read a JSON configuration file. Without `-c`, `.rupressrc.json` in the current directory is used when present.               |
| `--cors`                  | Enable permissive CORS (`*`, every usual method and header).                                                                 |
| `-n, --no-clipboard`      | Do not copy the URL to the system clipboard.                                                                                 |
| `-u, --no-port-switching` | Fail with exit code `1` instead of switching ports when the requested port is occupied.                                      |
| `-d, --debug`             | Print the stack trace of errors to `stderr`.                                                                                 |
| `-h, --help`              | Print the usage help and exit.                                                                                               |
| `-v, --version`           | Print the package version and exit.                                                                                          |

### Port selection

The port is resolved in this order:

1. `--listen` / `-l`.
2. The `PORT` environment variable, when it is set and not empty.
3. `3000`.

A port already in use on the selected host is skipped by probing with Node's
`net` module: the CLI tries the next port up to `65535` and prints
`Port <old> is already in use, using <new> instead.` before the banner. Pass
`--no-port-switching` / `-u` to fail instead:

```
Error: Port 3000 is already in use on 127.0.0.1.
```

Other socket errors are fatal.

### Shutdown and signals

The CLI keeps running until it receives `SIGINT` (`Ctrl+C`) or `SIGTERM`, then
calls the graceful `close()` of the server and exits with code `0`. Startup and
usage errors are written to `stderr` as `Error: ...` and exit with code `1`;
`--debug` adds the stack trace.

When the output is an interactive terminal, the URL is copied to the system
clipboard on a best-effort basis (Windows `clip`, macOS `pbcopy`, Linux
`wl-copy`, `xclip` or `xsel`). Clipboard failures never prevent startup. Use
`-n` / `--no-clipboard` to skip it.

---

## Static builds and frameworks

Run the production build of the framework, then point the CLI at its output
directory. `-s` is always explicit: it is not detected automatically, so
multi-page sites and static exports do not accidentally answer every unknown
route with `index.html`.

| Framework                                         | Build command         | Output directory                                    | Typical command                           |
| ------------------------------------------------- | --------------------- | --------------------------------------------------- | ----------------------------------------- |
| Vite (React, Vue, Svelte, Solid), client-side SPA | `vite build`          | `dist`                                              | `rupress ./dist -s`                       |
| Vite multi-page app                               | `vite build`          | `dist`                                              | `rupress ./dist`                          |
| Create React App                                  | `react-scripts build` | `build`                                             | `rupress ./build -s`                      |
| Angular                                           | `ng build`            | `dist/<project>/browser` (v17+) or `dist/<project>` | `rupress ./dist/<project>/browser -s`     |
| Astro                                             | `astro build`         | `dist`                                              | `rupress ./dist`                          |
| Next.js static export (`output: 'export'`)        | `next build`          | `out`                                               | `rupress ./out`                           |
| Nuxt generate                                     | `nuxt generate`       | `dist` (Nuxt 2) or `.output/public` (Nuxt 3)        | `rupress ./.output/public`                |
| SvelteKit with `adapter-static`                   | `vite build`          | `build`                                             | `rupress ./build` or `rupress ./build -s` |
| Plain HTML/CSS/JS site                            | -                     | any directory                                       | `rupress ./public`                        |

- For **SPAs** whose router handles client-side paths (React Router, Vue
  Router, Angular Router, SvelteKit SPA fallback), add `-s` / `--single` so
  `/settings/profile` receives `index.html`.
- For **multi-page and prerendered sites** (Vite MPA, Astro, Next static
  export, Nuxt generate, a plain site), omit `-s` so unknown paths keep
  answering `404`.
- Hashed assets in the style of Vite (`assets/index-a1B2c3D4.js`) and webpack
  (`static/js/main.abc12345.js`) automatically receive
  `Cache-Control: public, max-age=31536000, immutable`; `index.html` is sent
  with `no-cache`; the rest uses the cache max age (3600 seconds by default).
- Clean URLs are enabled by default in the CLI, so `about.html` redirects to
  `/about` and `/about` serves `about.html`. This works for static exports that
  emit one `.html` file per route. Use `--no-clean-urls` if the site relies on
  the literal `.html` paths.
- Missing framework assets (the usual SPA case) can be proxied to the
  framework's development server while keeping the built assets local; see
  [Proxy to a development server](#proxy-to-a-development-server).

---

## Clean URLs

In the CLI, clean URLs are enabled by default (unlike the API, where
`cleanUrls` defaults to `false`). They apply to `GET` and `HEAD` requests only:

| Request             | Result                                                                         |
| ------------------- | ------------------------------------------------------------------------------ |
| `/about.html`       | `301` to `/about` when `about.html` exists. Query strings are preserved.       |
| `/about.html?tab=1` | `301` to `/about?tab=1`.                                                       |
| `/index.html`       | `301` to `/`.                                                                  |
| `/app/index.html`   | `301` to `/app`.                                                               |
| `/docs/index.html`  | `301` to `/docs`.                                                              |
| `/about`            | Serves `about.html` when it exists; otherwise continues to the fallback chain. |
| `/missing.html`     | No redirect; `404` (or the proxy/SPA fallback when configured).                |
| `POST /about.html`  | No redirect; the normal method/route handling answers.                         |

The redirect is answered before proxy and SPA fallback and carries the
configured CORS and security headers. `notFound` (API only), authentication,
rate limiting and IP rules keep their priority. A mount can override clean URLs
with its own `cleanUrls` boolean in the JSON config; without an override it
inherits the global CLI setting (default `true`).

Set `--no-clean-urls` to disable both the redirects and the extensionless
`.html` lookup:

```bash
rupress ./dist --no-clean-urls
```

---

## Compression and static options

The CLI enables dynamic compression by default by setting
`staticOptions.compression = {}` (gzip and Brotli, threshold 1024 bytes). The
engine still honours precompressed sibling files (`.br`/`.gz`) by default:

```bash
rupress ./dist                          # precompressed siblings + dynamic compression
rupress ./dist --no-compression         # precompressed siblings only
rupress ./dist --compression            # enable, keeping the configured compression object
```

- `--no-compression` forces `staticOptions.compression = false`.
- `--compression` with a config that has a `compression` object keeps that
  object (for example a raised `threshold` or one encoding disabled) instead of
  replacing it with `{}`.
- A config with `staticOptions.compression: false` stays disabled when no
  compression flag is passed.

Other static options (`maxBytes`, `precompressed`, `compression.threshold`,
`compression.gzip`, `compression.brotli`) are configured in the JSON file:

```json
{
  "staticOptions": {
    "maxBytes": 16777216,
    "precompressed": true,
    "compression": { "threshold": 2048, "gzip": true, "brotli": true }
  }
}
```

Files larger than `maxBytes` (32 MiB by default) answer `413`. See
[Static files: limits and delivery](./api.md#static-files-limits-and-delivery)
for the complete semantics.

---

## Static mounts

Mounts serve several directories under URL prefixes. Use `--mount` on the
command line (repeatable) or the `mounts` object in the JSON config:

```bash
rupress ./site \
  --mount /app=./app/dist \
  --mount /docs=./docs/build
```

```json
{
  "mounts": {
    "/": "./site",
    "/app": { "dir": "./app/dist", "spa": true, "cleanUrls": true },
    "/docs": { "dir": "./docs/build", "cleanUrls": false }
  }
}
```

- Prefixes are normalized to start with `/` and have no trailing slash (except
  `/`): `app` and `/app/` both become `/app`. Empty prefixes, `?`, `#`,
  backslashes, control characters, empty internal segments and `.`/`..`
  segments are rejected. Duplicate normalized prefixes within the same level
  are an error.
- Matching uses the **longest prefix on a segment boundary**, independent of
  declaration order. `/app/admin` wins over `/app` for `/app/admin/page`;
  `/app` does not match `/apple`.
- Directories in the config and in `--mount` are resolved against the current
  working directory.
- A mount entry is either a directory string or an object with `dir` and the
  optional `spa` and `cleanUrls`:
  - `spa: true` uses `<dir>/index.html`.
  - `spa: "shell.html"` uses a path relative to that mount; the path must stay
    inside the mount directory (absolute paths, `..` escapes and backslashes
    are rejected).
  - `spa: false` disables the fallback for that mount.
  - A non-root mount without its own `spa` has **no** fallback: an unknown path
    under `/app` never falls into another mount's entry point or the global
    SPA. The root mount inherits the global `spa` option when its own is
    omitted.
  - `cleanUrls` overrides the global setting for that mount.
- If any mount is configured and no `[directory]` argument is given, the
  current directory is **not** added automatically: only the configured mounts
  are served (`/` answers `404` unless a `/` mount exists). With no mounts at
  all, `.` is served from `/`.
- Precedence is flags and positional arguments over config over defaults.
  Repeated `--mount` / positional prefix collisions within the same level are
  errors; a flag or positional directory overrides the same prefix from the
  config. `rupress ./site --mount /=./other` is rejected because both target
  the root prefix.

Mounts are documented with the rest of the static engine in the
[frontend guide](./frontend.md#several-directories).

---

## JSON configuration

Use `.rupressrc.json` in the working directory (discovered automatically) or
pass another file with `-c` / `--config`:

```bash
rupress -c ./config/rupress.json ./dist
```

```json
{
  "spa": true,
  "cleanUrls": true,
  "cors": false,
  "cache": { "maxAge": 3600, "immutableMaxAge": 31536000 },
  "staticOptions": {
    "maxBytes": 33554432,
    "compression": { "threshold": 1024 }
  },
  "security": {
    "rateLimit": { "max": 600, "windowSecs": 60 },
    "headers": { "frameOptions": "DENY" }
  },
  "proxy": {
    "/api": "http://127.0.0.1:8080"
  },
  "mounts": {
    "/": "./dist",
    "/app": { "dir": "./app/dist", "spa": true }
  }
}
```

The configuration is **JSON only**. Allowed top-level keys are:

| Key             | Type                | Purpose                                                                                         |
| --------------- | ------------------- | ----------------------------------------------------------------------------------------------- |
| `spa`           | `boolean \| string` | Global SPA fallback (`true` uses the root `index.html`; a string is an explicit entry file).    |
| `cors`          | `boolean \| object` | CORS layer; `true` or an object with `origins`, `methods`, `headers`, `credentials`, `maxAge`.  |
| `cache`         | `object`            | Static cache policy (`maxAge`, `immutableMaxAge`).                                              |
| `staticOptions` | `object`            | Static delivery (`maxBytes`, `precompressed`, `compression`).                                   |
| `security`      | `object`            | Limits, headers, rate limit, IP rules and proxy header options (see [Security](./security.md)). |
| `proxy`         | `object`            | Prefix-to-upstream proxy routes, including `{ target, rewrite }`.                               |
| `cleanUrls`     | `boolean`           | Global clean URLs setting (CLI default `true`).                                                 |
| `mounts`        | `object`            | Prefix-to-mount map (`"/prefix": "dir"` or `{ dir, spa?, cleanUrls? }`).                        |

Anything else — including `static`, `port`, `host`, `handleSignals`, routes,
handlers, hooks, providers and JavaScript configuration — is rejected with exit
code `1`. Port and host come from the flags/environment. For routes, hooks,
authentication or any server-side code, write a JavaScript entry point using
the `serve()` API instead.

### Keep the config out of the served files

The CLI refuses to start when the configuration file is inside a served
directory and is not hidden by a dotfile path segment. A config such as
`./dist/config.json` would be downloadable by clients:

```
Error: The config file "dist/config.json" is inside the served directory "dist" and would be publicly accessible. Rename it to a dotfile (for example .rupressrc.json) or move it out of the served directory.
```

Prefer keeping the config outside the build directory (for example
`./rupress.json` next to `./dist`, passed with `-c`). A hidden
`.rupressrc.json` inside a served root is allowed by the dotfile rule, but
keeping it outside the build output avoids it being served or copied by tools.

### Precedence

1. Command-line flags and the `[directory]` argument.
2. Values from the JSON config.
3. CLI defaults.

Examples: `--clean-urls` / `--no-clean-urls` overrides `cleanUrls` from the
config; `--cors` enables CORS even when the config omits it; `--mount` replaces
the same prefix of the config; a positional directory replaces the config's
`/` mount while keeping its other mounts and settings; `--no-compression`
overrides a config compression object.

---

## Proxy to a development server

During frontend development the built assets and the dev server can share one
origin through the JSON config's `proxy` routes (there is no proxy flag on the
CLI):

```json
{
  "mounts": { "/": "./dist" },
  "proxy": {
    "/@vite": "http://localhost:5173",
    "/@id": "http://localhost:5173",
    "/src": "http://localhost:5173",
    "*": "http://localhost:5173"
  }
}
```

```bash
rupress -c ./rupress.dev.json
```

Static files are tried first, then proxy routes (including WebSocket upgrades),
then the SPA fallback. Routes of the public `serve()` API always have priority
over static files, proxy and SPA when you add handlers in JavaScript. See the
[frontend guide](./frontend.md#development-proxy-to-the-vite-dev-server) for
rewrites, forwarding headers, HTTPS upstreams and the WebSocket tunnel.

---

## What the CLI does not do

- No SSR, ISR, server components, image optimisation or framework runtime: only
  the built static files are served. Next.js static export is supported; a
  Next.js server build is not.
- No auto-detection of SPAs: pass `-s` / `--single` explicitly.
- No directory listing, `rewrites`, `redirects`, `trailingSlash` setting,
  automatic render-single mode or per-glob headers. Flat headers come from
  `security.headers`, and proxy prefix rewrites are available in `proxy`.
- No JavaScript config, route handlers, hooks, authentication or sessions in
  the CLI; use the `serve()` API from [the API reference](./api.md) for those.
- No HMR server: proxy the framework's dev server as shown above.

See [Limitations](./limitations.md) for the full list of engine limits.
