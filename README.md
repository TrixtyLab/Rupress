<p align="center">
  <img src="https://raw.githubusercontent.com/TrixtyLab/Rupress/master/assets/logo.png" alt="Rupress" width="120" />
</p>

# Rupress

A Node.js HTTP server written in **Rust** (Tokio + Hyper) with a declarative **JavaScript** API, a complete HTTP status system and first-class support for **React**, **Vite** and single page applications.

[![npm version](https://img.shields.io/npm/v/@trixtylab/rupress?label=npm)](https://www.npmjs.com/package/@trixtylab/rupress)
[![Build status](https://github.com/TrixtyLab/Rupress/actions/workflows/build.yml/badge.svg?branch=master)](https://github.com/TrixtyLab/Rupress/actions/workflows/build.yml)
![Node.js 26+](https://img.shields.io/badge/node-%3E%3D26-brightgreen)
[![License: UPL 1.0](https://img.shields.io/badge/license-UPL%201.0-blue)](https://github.com/TrixtyLab/Rupress/blob/master/LICENSE.md)

---

Rupress moves the network layer to Rust and keeps the application layer in JavaScript. Tokio and Hyper own the sockets, routing, static files, proxying, authentication, sessions and rate limiting; your code only runs the handlers. Routes are plain object keys: validation, permissions and response helpers are part of the same declaration, so there is no middleware chain to assemble.

## Highlights

- **Rust engine**: Tokio + Hyper handle the HTTP connection, limits, rate limiting, static files, proxy, WebSocket tunnel, auth, sessions, CSRF and multipart parsing.
- **Declarative API**: routes, validation, permissions, RPC actions and hooks are ordinary object keys; invalid declarations fail at startup.
- **Complete HTTP**: 62 status codes across the five categories, typed classes, response helpers and true interim (`1xx`) responses.
- **Authentication and sessions**: static API keys and JWT (`HS256`, `RS256`, `ES256`) verified in Rust, optional database-backed `provider` / `resolveUser` hooks, server-side sessions with cookies and automatic CSRF protection.
- **Frontend ready**: static files with hash-aware caching and precompression, SPA fallback, Vite dev-server proxy, WebSocket tunnelling and HTTPS upstreams.
- **Command line**: the `rupress` CLI serves built Vite, React, Next, Nuxt, Astro and SvelteKit static output with clean URLs, compression and JSON config.
- **Typed**: TypeScript declarations for the server, routes, context, sessions and status system ship with the package.

## Requirements

- **Node.js 26** or newer.
- **ESM only**: use `import`; the package does not expose a CommonJS entry point.
- **Native addon**: prebuilt for **Windows x64** and **Linux x64**.
- **Rust**: only needed to build the code from source.

## Installation

```bash
npm install @trixtylab/rupress
```

Or with pnpm or Yarn:

```bash
pnpm add @trixtylab/rupress
yarn add @trixtylab/rupress
```

The published package ships the native addon, the JavaScript layer and the type declarations, so Rust is not required on platforms with a prebuilt binary.

### Installing from GitHub Packages

The package is also published to GitHub Packages. Configure the registry once:

```ini
# .npmrc
@trixtylab:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```bash
pnpm add @trixtylab/rupress
```

The token only needs the `read:packages` scope. GitHub Packages requires scoped packages, and the scope must match the owner of the repository (`@trixtylab`).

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

curl http://127.0.0.1:3000/users/42
# {"id":"42","name":"Alice"}
```

The object passed to `serve()` mixes **options** (`cors`, `static`, `security`, ...) and **routes** (`"METHOD /path"` keys). `serve()` resolves once the socket is bound and returns `{ port, host, url, native, close }`. Use `port: 0` to let the operating system choose a free port and `host: '0.0.0.0'` to accept connections from outside the machine.

## Command line

Serve a production build without writing a server entry point:

```bash
npm install -g @trixtylab/rupress   # or: pnpm add -g @trixtylab/rupress
rupress ./dist                      # clean URLs and compression enabled by default
rupress ./dist -s                   # single page app: unknown routes serve index.html
rupress ./dist --mount /docs=./docs/build
```

Without installing globally, use `npx @trixtylab/rupress ./dist` (or
`pnpm dlx @trixtylab/rupress ./dist`). Inside a project that depends on the package,
`npx @trixtylab/rupress ./dist` and `pnpm exec rupress ./dist` resolve the local `rupress` binary.

The CLI is a thin JavaScript wrapper around `serve()`. It reads an optional JSON
configuration file (`.rupressrc.json` or `-c`), never runs JavaScript configuration, and
supports static mounts, a proxy for development servers, CORS, cache and security options.
See the [CLI guide](https://github.com/TrixtyLab/Rupress/blob/master/doc/cli.md) for the
flags, framework recipes and configuration reference.

## AI agent skill

The repository ships a standard [Agent Skill](https://agentskills.io) in
[`skills/rupress`](https://github.com/TrixtyLab/Rupress/blob/master/skills/rupress/SKILL.md) so
coding agents can build servers and apps with Rupress. The skill instructs the agent to read the
full documentation bundled inside the installed npm package (`doc/`) as the source of truth.

```bash
# Install from this repository into a project (OpenCode, Claude Code, Codex, Cursor, ...)
npx skills add TrixtyLab/Rupress --skill rupress
```

See the [skill guide](https://github.com/TrixtyLab/Rupress/blob/master/doc/skills.md) for details.

## Documentation

The full documentation lives in [`doc/`](https://github.com/TrixtyLab/Rupress/blob/master/doc/README.md):

| Document                                                                                     | Contents                                                                                                      |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [Getting started](https://github.com/TrixtyLab/Rupress/blob/master/doc/getting-started.md)   | Installation, the first server, request context and sessions.                                                 |
| [API reference](https://github.com/TrixtyLab/Rupress/blob/master/doc/api.md)                 | `serve()`, the schema options, `App`, request context, sessions, hooks, multipart, route groups and types.    |
| [HTTP statuses](https://github.com/TrixtyLab/Rupress/blob/master/doc/http-statuses.md)       | The five categories, the complete registry, response classes and helpers.                                     |
| [Declarative validation](https://github.com/TrixtyLab/Rupress/blob/master/doc/validation.md) | `fields`, `query` and `params`: types, constraints, coercion, arrays and custom errors.                       |
| [Authentication](https://github.com/TrixtyLab/Rupress/blob/master/doc/authentication.md)     | API keys, JWT (`HS256`, `RS256`, `ES256`), database hooks, sessions as identity source and route permissions. |
| [React, Vite and SPAs](https://github.com/TrixtyLab/Rupress/blob/master/doc/frontend.md)     | Static files, SPA fallback, mounts, clean URLs, caching, compression, proxy and WebSocket tunnel.             |
| [CLI](https://github.com/TrixtyLab/Rupress/blob/master/doc/cli.md)                           | `rupress` command, flags, JSON config, ports, mounts and framework build recipes.                             |
| [Security](https://github.com/TrixtyLab/Rupress/blob/master/doc/security.md)                 | Protections and defaults: limits, IP rules, trusted proxies, sessions, cookies, CSRF, multipart and hooks.    |
| [Architecture](https://github.com/TrixtyLab/Rupress/blob/master/doc/architecture.md)         | The Rust/JavaScript split, request flow, hook bridge and build pipeline.                                      |
| [Development](https://github.com/TrixtyLab/Rupress/blob/master/doc/development.md)           | Building, cross-compilation, test suites, checks and publishing.                                              |
| [Limitations](https://github.com/TrixtyLab/Rupress/blob/master/doc/limitations.md)           | What the server does not do, and what to use instead.                                                         |

## Development

```bash
pnpm install
pnpm build      # compile the native addon in debug mode and assemble dist/
pnpm test       # run all 13 suites
pnpm dev        # start the example server
```

The tests start real servers on ephemeral ports. The TLS tests need OpenSSL; set `OPENSSL_PATH` when the binary is not on the default path. Cross-compilation, the publishing workflows and the clippy gate are documented in [Development](https://github.com/TrixtyLab/Rupress/blob/master/doc/development.md).

## Contributing

- Open an [issue](https://github.com/TrixtyLab/Rupress/issues) describing the expected and the current behaviour.
- Create a branch and add a test that covers the change.
- Run `pnpm test` and `cargo clippy --manifest-path ./src/server/Cargo.toml --all-targets -- -D warnings`.
- Update the documentation in [`doc/`](https://github.com/TrixtyLab/Rupress/blob/master/doc/README.md) when the public API changes.

## License

[UnSetSoft Public License (UPL) 1.0](https://github.com/TrixtyLab/Rupress/blob/master/LICENSE.md) © 2026 jmaxdev.

---

[npm](https://www.npmjs.com/package/@trixtylab/rupress) · [GitHub](https://github.com/TrixtyLab/Rupress) · [Issues](https://github.com/TrixtyLab/Rupress/issues) · [Documentation](https://github.com/TrixtyLab/Rupress/blob/master/doc/README.md) · [License](https://github.com/TrixtyLab/Rupress/blob/master/LICENSE.md)
