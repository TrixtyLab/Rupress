# Development

## Requirements

- **Node.js 26** or newer.
- **pnpm**. The `devEngines` configuration of the repository requires it; npm still works to
  consume the published package.
- **Rust** with the stable toolchain and the target of the platform:

```bash
rustup target add x86_64-pc-windows-msvc   # Windows
rustup target add x86_64-unknown-linux-gnu # Linux
```

---

## Getting started

```bash
pnpm install
pnpm build          # compiles the native addon in debug mode
pnpm dev            # starts the example server
```

The example server (`test/index.js`) listens on `http://127.0.0.1:3000` and shows the main
features: routes with parameters, declarative validation, interim (1xx) responses, HTTP errors
and RPC.

---

## Scripts

| Script               | Description                                                        |
| -------------------- | ------------------------------------------------------------------ |
| `pnpm build`         | Compiles the native addon (debug profile) and generates `dist/`.   |
| `pnpm build:release` | Compiles the native addon (release profile) and generates `dist/`. |
| `pnpm build:js`      | Copies the JavaScript layer into `dist` without compiling.         |
| `pnpm dev`           | Starts the example server.                                         |
| `pnpm test`          | Runs the whole test suite.                                         |
| `pnpm test:cli`      | Runs the command line suite.                                       |

### Cross compilation

The build script accepts a target triple:

```bash
node ./scripts/build.js --release --target x86_64-unknown-linux-gnu
node ./scripts/build.js --release --target aarch64-unknown-linux-gnu
node ./scripts/build.js --release --target aarch64-pc-windows-msvc
```

The name of the library is resolved from the target (`server.dll`, `libserver.so`) and the result
is copied to a platform-specific binding:

| Platform | Architecture | Output                |
| -------- | ------------ | --------------------- |
| Windows  | x64          | `dist/win.node`       |
| Windows  | arm64        | `dist/win-arm64.node` |
| Linux    | x64          | `dist/lin.node`       |
| Linux    | arm64        | `dist/lin-arm64.node` |

The JavaScript loader (`src/js/index.js`) resolves the file that matches
`process.platform` and `process.arch` at runtime, so a single package can contain several
bindings. `pnpm build:js` copies only the JavaScript layer, and
`pnpm build:js --require-all` (the `prepack` hook) also verifies that `win.node` and `lin.node`
are present. macOS builds are currently disabled.

The `.github/workflows/build.yml` workflow compiles and tests the project on **Windows and
Linux**, and merges the binaries of both platforms into a single package.

---

## The test suite

```bash
pnpm test                 # every suite
pnpm test:protocol        # one suite
```

The runner (`test/run.js`) executes every suite and summarizes the result:

```
Suites: 13/13 passed
Tests:  <n> passed, 0 failed
```

The runner prints the exact number of tests; it grows as the suite is extended.

| File                         | Covers                                                                                                                                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/api.test.js`           | The public exports, the hierarchy of the status classes, the metadata of the package, the build output and the type declarations.                                                                                              |
| `test/config.test.js`        | The detection of the misconfigurations: invalid ports, invalid routes (including nested verbs, unknown options and unknown field types), duplicated routes, missing directories, invalid schemas, invalid upstreams, the documentation links and the warnings of the configuration. |
| `test/protocol.test.js`      | The HTTP protocol: the methods, CORS, the bodies, the chunked encoding, `100-continue`, the MIME types, the malformed requests and the limits of the connection.                                                                  |
| `test/auth.test.js`          | The complete matrix of the authentication: API keys, JWT (including the `alg: none` attack, the tampered payload and the expired tokens), the permissions of the routes and the anonymous access.                                 |
| `test/validation.test.js`    | The complete matrix of the declarative validation: every type, the required fields, the defaults, the constraints, the nested schemas, the custom messages and the delegated statuses.                                            |
| `test/http_statuses.test.js` | The five HTTP categories, the registry, the helpers and the routing with parameters.                                                                                                                                              |
| `test/regressions.test.js`   | The regressions: the decoding of the query and the parameters, the static files and the traversal blocking, the normalization of the headers, the invalid status, the ephemeral port, the rate limit and the startup validations. |
| `test/frontend.test.js`      | The SPA fallback, the cache policy, the dotfile blocking, the 32 MB static limit, the proxy to a dev server and the WebSocket tunnel.                                                                                             |
| `test/features.test.js`      | The extensions: `ETag`/`304`/`Last-Modified`, `Range`/`206`/`416`, the nested `index.html`, `.well-known`, the configurable static limit, the proxy rewrites and timeouts, `X-Forwarded-For`, the configurable CORS, the public routes, the per-route hooks, the URL-encoded forms, `pathname`/`queryAll`, the `App` parity and `close()`, `patternFlags`, `collectErrors`, the non-mutating validation, `trustProxy`, clean URLs, per-mount clean URLs, the additional MIME types, static mounts with per-mount SPA options and static/proxy/SPA precedence. |
| `test/security.test.js`      | The API keys, the route permissions, the rate limit per key and the HTTPS proxy.                                                                                                                                                  |
| `test/advanced.test.js`      | The newer features: array `items`/`uniqueItems` and non-mutating validation, IP allow/deny rules with `trustProxy`, configurable security headers, proxy forwarding headers, precompressed files and dynamic static compression, opt-in signal handling, asymmetric JWT (`RS256`/`ES256`, allowlist, `publicKeys`/`jwks`, `jwksUri` rejection), access logs, request IDs and route groups. |
| `test/state.test.js`         | The stateful features: session lifecycle and persistence (in-memory and external store hooks with `node:sqlite`), session cookies and cookie options, CSRF protection in session and cookie modes (header and body fields, route/group opt-out, header-authenticated exemptions), cookies API, multipart parsing and proxy pass-through, `security.auth.provider` and `resolveUser` hooks, session identities and configuration validation. |
| `test/cli.test.js`           | The `rupress` command: help and version, usage errors, option and JSON config validation, default discovery of `.rupressrc.json`, CLI/config precedence, port selection and switching, signals and shutdown, framework builds (Vite, CRA, Next static export, MPA), clean URLs, `-s`/`--single`, CORS, compression, static mounts, proxy and `runCli()`. |

Every suite starts real servers on **ephemeral ports** and uses `fetch` and `node:http` as
clients, so they verify the observable behaviour and not the internal implementation.

The TLS tests need `openssl` to generate a certificate authority; set `OPENSSL_PATH` to point
to the binary. When it is not available those tests are skipped:

```bash
OPENSSL_PATH=/usr/bin/openssl pnpm test
```

---

## Structure

```
.
├── bin/                   # CLI entry point (rupress.js)
├── doc/                   # This documentation
├── scripts/build.js       # Build pipeline (Rust + JavaScript)
├── src/
│   ├── js/                # JavaScript code (source of truth), including cli.js
│   └── server/            # Rust code
├── test/                  # Tests and the example server
└── dist/                  # Generated artifact
```

### The workflow

- Edit the code in `src/js/` or `src/server/`.
- Run `pnpm build` to recompile the native addon (only when you touched Rust).
- Run `pnpm test` to verify.
- Run `cargo clippy --manifest-path ./src/server/Cargo.toml --all-targets -- -D warnings` before
  opening a pull request; CI runs the same gate.

> The new authentication and session hooks are plain JavaScript functions; they can be async
> and must resolve to JSON-serializable values (`undefined` is treated as `null`).

> `dist/` is **not** versioned: it is always regenerated with `pnpm build`. If you edit
> JavaScript and want to try it without recompiling, you can import it directly from `src/js/`.

---

## Style

- **JavaScript**: two spaces, semicolons, single quotes. The comments explain the _why_, not the
  _what_.
- **Rust**: the standard `cargo fmt` format.
- The error messages and the comments of the code are written in English, like the
  documentation.

---

## Checks

```bash
cargo clippy --manifest-path ./src/server/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path ./src/server/Cargo.toml      # formats the code
pnpm test
```

---

## Publishing

The package is published in **GitHub Packages** and **npmjs** by the `Publish` workflow
(`.github/workflows/publish.yml`), which runs on every `v*` tag and can also be triggered
manually:

```bash
git tag v1.0.0
git push origin v1.0.0
```

The workflow builds the addon on **Windows and Linux**, merges the binaries into a single
`dist/`, runs the tests and publishes the package with a provenance attestation. The npmjs
release is staged and only becomes installable after a maintainer approves it with 2FA. The
registry, the scope and the permissions are declared in the workflow.

> GitHub Packages only accepts scoped packages, so the name of the package is
> `'@trixtylab/rupress'` and the scope must match the owner of the repository.

### Deprecating the old versions

The npm release is staged, so it only becomes installable after it is approved with 2FA. For
that reason the deprecation is a separate manual workflow, `.github/workflows/deprecate.yml`,
which is run after approving the staged version:

- `version`: the newest version to keep; every npmjs version below it is deprecated. If it is
  omitted, the latest published version (`dist-tags.latest`) is used.
- `message`: the warning shown when installing a deprecated version. It defaults to
  `This version is deprecated. Upgrade to <version> or newer.`

The workflow refuses prerelease versions and checks that the given version is already published
on npmjs, so it cannot deprecate the old releases before the new one is available. It requires
the `NPM_TOKEN` secret and only applies to npmjs, because GitHub Packages does not implement
`npm deprecate`.

It is started manually from the Actions tab, or with the GitHub CLI:

```bash
gh workflow run Deprecate -f version=1.0.7
```

If npm answers `404 Not Found - PUT`, it could not authenticate the write. The `NPM_TOKEN`
must belong to a maintainer of the package and have read/write access to it. A package
configured with **Require two-factor authentication and disallow tokens** cannot be modified
with a token, no matter which token is used; in that case the deprecation has to be done
manually from npmjs.com with 2FA. The workflow prints the authenticated npm user and the
maintainers of the package before trying.

The same call can be made locally:

```bash
npm deprecate "@trixtylab/rupress@<1.0.7" \
  "This version is deprecated. Upgrade to 1.0.7 or newer." \
  --registry https://registry.npmjs.org
```

To publish a tarball locally, the platform binaries must be present in `dist/`:

```bash
pnpm build:release                                          # current platform
pnpm build:js --require-all                                 # assemble + verify
pnpm pack --pack-destination ./release
```

The `prepack` hook runs the JavaScript assembly and fails when `win.node` or `lin.node` is
missing, so an incomplete package cannot be published by accident.

To publish to another registry, the registry can be overridden:

```bash
pnpm publish --registry https://registry.npmjs.org --access public
```

---

## Debugging

### The native addon does not load

```
Native addon not found for win32-x64. Expected "win.node" next to the JavaScript layer.
Run "pnpm build" (or "pnpm build:release") to compile it.
```

Build the project: `pnpm build`. The generated name depends on the platform: `win.node` on
Windows and `lin.node` on Linux (with `-arm64` when compiling for that architecture).

### `EBUSY` while recompiling

The previous binary is still loaded by a running process. Close the server (or the process that
uses it) and compile again; the build replaces the file anyway.

### The console does not show the errors

The errors are written to `stderr`, not to `stdout`. If you are only capturing `stdout` you
will not see them. Use `2>&1` or look at the error channel of the process.

---

## Contributing

- Open an issue describing the expected and the current behaviour.
- Create a branch.
- Add or adjust the test that covers the change.
- Run `pnpm test` and `cargo clippy`.
- Update the documentation in `/doc` when the public API changes.

---

## Links

- [Documentation](./README.md)
- [Project README](../README.md)
