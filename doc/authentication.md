# Authentication

rupress ships with an authentication and authorization layer that runs **in Rust**: static API
keys and JWTs are verified before the request reaches the handler, and the identity is delivered
in the request context. When credentials live in a database or an opaque token needs custom
validation, an async JavaScript hook (`provider`, `resolveUser`) bridges the gap without
moving the credential check into every handler. Browser users can be authenticated with
server-side [sessions](./security.md#sessions-and-cookies) instead.

---

## API keys

```js
await serve(3000, {
  security: {
    auth: {
      apiKeys: {
        "key-alice": { name: "alice", permissions: ["posts:read"] },
        "key-admin": { name: "admin", permissions: ["admin", "posts:read"] },
      },
    },
  },

  "GET /profile": ({ user }) => ({
    name: user.name,
    permissions: user.permissions,
  }),
});
```

The client sends the key in the `X-API-Key` header:

```bash
curl http://127.0.0.1:3000/profile -H 'x-api-key: key-alice'
```

```json
{ "name": "alice", "permissions": ["posts:read"] }
```

A key can also be declared with just its name:

```js
apiKeys: {
  'key-alice': 'alice'
}
```

The comparison is done in **constant time**, so it cannot be timed to guess a key. The keys are
indexed by their SHA-256 digest, so the raw secrets are never kept in memory and the lookup is
O(1) regardless of how many keys are declared.

### Database-backed credentials (`provider`)

`security.auth.provider` validates credentials stored outside the configuration (a database,
a secrets manager, an identity service) through an async (or synchronous) JavaScript hook:

```js
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

await serve(3000, {
  security: {
    auth: {
      provider: async (credential) => {
        if (credential.type === "apiKey") {
          const row = await db.findApiKeyByHash(sha256(credential.apiKey));
          return row ? { name: row.owner, permissions: row.permissions } : null;
        }
        // credential.type === "bearer": opaque token (three-part JWTs never reach here)
        const session = await db.findServiceToken(credential.token);
        return session ? { name: session.name, permissions: session.permissions } : null;
      },
    },
  },
});
```

The hook receives:

| Credential               | Payload                                    | When it is called |
| ------------------------ | ------------------------------------------ | ----------------- |
| `x-api-key`              | `{ type: "apiKey", apiKey }`               | Only when the key is not in the static `apiKeys`. |
| Opaque bearer token      | `{ type: "bearer", token }`                | When `Authorization: Bearer <token>` does not have the shape of a JWT. |
| JWT-shaped bearer token  | —                                          | Never: a token with exactly three non-empty dot-separated segments is always verified statically in Rust. |

- Static `apiKeys` take precedence over the provider, so they remain useful for bootstrap keys
  and backward compatibility.
- A JWT-shaped token is verified against `jwt.secret` / `jwt.publicKeys` / `jwt.jwks`. If it is
  invalid or expired, the answer is `401`; the provider is never used as a fallback.
- Returning `null` or `undefined` rejects the request with `401`
  (`"The credential is not valid."`).
- Invalid header credentials never fall back to the session cookie.
- The hook applies to every request (including static files, proxy routes and the `404`) once
  `security.auth` is enabled, because the layer is global.

### Refreshing or revoking identities (`resolveUser`)

`security.auth.resolveUser(user, source)` runs after a credential or a session user has been
accepted, on **every** request that resolves a non-anonymous identity:

```js
auth: {
  provider: loadUserFromDatabase,
  async resolveUser(user, source) {
    const current = await db.findUser(user.name);
    if (!current || current.disabled) return null; // revoke access
    return { name: current.name, permissions: current.permissions };
  },
}
```

- `source` is `"apiKey"`, `"bearer"`, `"jwt"` or `"session"`.
- Returning `null` or `undefined` rejects the request with `401`
  (`"The credential is not valid."`), which is how a session or a static API key can be revoked.
- Returning a user object replaces the identity (name and permissions) used by the route
  permissions and by `ctx.user`.

### Hook timeout and errors

Both hooks share `security.auth.hookTimeout` (milliseconds, default `5000`, positive integer):

| Outcome | HTTP response |
| --- | --- |
| Hook exceeds `hookTimeout` | `503` with `"A required service timed out while processing the request."` |
| Hook returns `null` / `undefined` | `401` with `"The credential is not valid."` |
| Hook throws an `HttpError` | Its status and message are preserved. |
| Hook throws anything else or returns an invalid shape | `500` with a generic message; details are logged to `stderr`. |

### Requests without credentials

By default every request needs a credential. The layer is **global**: it also protects the static
files, the proxy routes, the SPA fallback and the default `404`. The CORS preflight is answered
before the authentication check. To allow anonymous access:

```js
auth: {
  apiKeys: { 'key-alice': { name: 'alice' } },
  allowAnonymous: true
}
```

The anonymous requests reach the handlers with `ctx.user === null`.

### Public routes

`allowAnonymous` opens the **whole** server. A single route can opt out of the global layer
instead:

```js
'/health': {
  auth: { public: true },
  GET: () => ({ ok: true })
}
```

The requests without credentials are accepted (with `ctx.user === null`), but a forged or
expired credential is still rejected with `401`: the route never ignores a credential that was
sent. A route with `public: true` can also declare `permissions`; a valid identity that lacks
them still gets `403`.

---

## JSON Web Tokens

Three algorithms are supported: the symmetric **HS256** and the asymmetric **RS256** and
**ES256**. The server only verifies tokens; signing belongs to your identity provider or login
service.

### HS256 (shared secret)

```js
await serve(3000, {
  security: {
    auth: {
      jwt: {
        secret: process.env.JWT_SECRET,
        issuer: "https://auth.example.com",
        audience: "@trixtylab/rupress",
      },
    },
  },
});
```

### RS256 and ES256 (public keys)

Asymmetric tokens are verified against **static** public keys configured in `publicKeys` or
`jwks`. The keys can be PEM (`SPKI` or `PKCS#1` RSA) or JWK (`RSA` or `EC` P-256):

```js
await serve(3000, {
  security: {
    auth: {
      jwt: {
        algorithms: ["RS256"],
        publicKeys: [
          { kid: "2026-01", pem: readFileSync("./keys/rsa-public.pem", "utf8") },
          {
            kty: "EC",
            crv: "P-256",
            kid: "ec-1",
            x: "...",
            y: "..."
          }
        ],
        issuer: "https://auth.example.com",
        audience: "@trixtylab/rupress",
      },
    },
  },
});
```

| Option | Type | Description |
| --- | --- | --- |
| `secret` | `string` | Shared secret for `HS256`. |
| `algorithms` | `string \| string[]` | Allowlist of accepted algorithms (`HS256`, `RS256`, `ES256`). Any other value fails the startup. |
| `publicKeys` | `string \| object \| array` | Static public keys. A string is a PEM; an object is either `{ pem, kid?, alg? }` or a JWK; an array mixes both. |
| `jwks` | `object \| array` | Static JSON Web Key Set: either `{ keys: [ ... ] }` or an array of JWKs with the same shape as `publicKeys`. |
| `issuer` / `audience` | `string` | Expected `iss` / `aud` claims; checked when configured. |
| `jwksUri` | — | **Not supported**: setting it fails the startup with a `TypeError`. |

**Key formats**

- **PEM**: `PUBLIC KEY` (SPKI, RSA or P-256) or `RSA PUBLIC KEY` (PKCS#1). Private keys and
  other labels are rejected.
- **RSA JWK**: `{ kty: "RSA", n, e, kid?, alg? }`. Only `RS256` is supported.
- **EC JWK**: `{ kty: "EC", crv: "P-256", x, y, kid?, alg? }`. Only `ES256` is supported.
- An optional `kid` matches the `kid` header of the token: when the token carries one, only keys
  with the same `kid` are tried; tokens without `kid` may use any compatible key.
- An optional `alg` restricts the key to `RS256` or `ES256`. Declaring an algorithm that does not
  match the key type fails the startup.

**Algorithm allowlist**

- When `algorithms` is omitted it defaults to `["HS256"]` if only a `secret` is configured, and
  to the algorithms of the supplied public keys (`RSA` → `RS256`, `EC P-256` → `ES256`) when keys
  are configured. With both, all of them are inferred.
- A token whose `alg` header is not in the allowlist is rejected: the token can never choose its
  own verification method, and `alg: "none"` is never accepted.
- The key must also be compatible with the algorithm (an RSA key only verifies `RS256`, an EC
  P-256 key only `ES256`). A mismatch is rejected.

The `Bearer` scheme is case insensitive, as the RFC requires (`bearer`, `Bearer` and `BEARER`
are equivalent). A request without the scheme is treated as a raw token.

```bash
curl http://127.0.0.1:3000/profile -H 'authorization: Bearer <token>'
```

The token is validated completely:

- The signature is verified in constant time (`HS256`) or with `ring` (`RS256`/`ES256`).
- The `alg` header must be in the allowlist described above.
- The `exp` (expiration) and `nbf` (not before) claims are honoured.
- The `iss` and `aud` claims are checked when they are configured.

The identity is taken from the claims:

| Claim         | Effect                                                 |
| ------------- | ------------------------------------------------------ |
| `sub`         | The name of the identity (`ctx.user.name`).            |
| `permissions` | The permissions of the identity (an array of strings). |

```json
{
  "sub": "alice",
  "permissions": ["posts:read"],
  "exp": 1790000000
}
```

> **JWT is for system access.** Use JSON Web Tokens for services, system jobs, CLI tools and
> high-rank administrators, not for regular browser users. Browser sessions belong in
> [server-side sessions](./security.md#sessions-and-cookies), which are revocable and ship with
> CSRF protection.

---

## Sessions as an identity source

When `security.session` is enabled, the user attached to the session with `session.login(user)`
authenticates the request without a header credential. The session cookie identifies the
session; Rust loads it (from memory or the external store) before resolving the identity.

The precedence is:

1. A header credential (`x-api-key` or `Authorization`), verified statically or through
   `provider` / `jwt`. An invalid header credential is rejected with `401` and never falls back
   to the session.
2. A valid session user.
3. Anonymous access, only when the route is `public` or `auth.allowAnonymous` is `true`.
4. Otherwise `401` (`"Authentication is required."`).

When `security.auth` is not configured, header credentials are ignored, but an authenticated
session user is still exposed as `ctx.user` (and goes through `resolveUser` if configured).
Route permissions are always enforced against the resolved identity, whether it came from a
header or a session.

`resolveUser` also runs for session users (`source: "session"`), so returning `null` revokes the
session identity on the next request; the session cookie itself remains until `session.destroy()`
or expiration.

---

## Permissions

A route declares the permissions it requires:

```js
'/admin': {
  auth: { permissions: ['admin'] },
  GET: ({ user }) => ({ secret: true, by: user.name })
},

'/editor': {
  auth: { anyOf: ['posts:write', 'editor'] },
  POST: ({ body }) => ({ saved: true })
}
```

| Option        | Meaning                                          |
| ------------- | ------------------------------------------------ |
| `permissions` | The identity must have **all** of them.          |
| `anyOf`       | The identity must have **at least one** of them. |

Route groups merge this configuration: `permissions` are combined (all of them are required),
each `anyOf` declared by a group or by the route is an additional constraint, and a route's
`public` overrides the group's `public`. See [Route groups](./api.md#route-groups).

When the identity does not satisfy the requirements, the server answers `403 Forbidden`:

```json
{
  "error": "Forbidden",
  "status": 403,
  "message": "The identity does not have the permissions required by this route.",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "path": "/admin"
}
```

---

## The identity in the context

```js
'GET /me': ({ user }) => user
```

```json
{ "name": "alice", "permissions": ["posts:read"] }
```

When the authentication layer is disabled, `ctx.user` is `null`.

---

## Errors

| Situation                | Status             | Message                                                              |
| ------------------------ | ------------------ | -------------------------------------------------------------------- |
| No credentials           | `401 Unauthorized` | `Authentication is required.`                                        |
| Unknown API key / provider rejected | `401 Unauthorized` | `The credential is not valid.`                             |
| Invalid or expired token | `401 Unauthorized` | `The credential is not valid.` / `The credential has expired.`       |
| `resolveUser` returned null | `401 Unauthorized` | `The credential is not valid.`                                     |
| Hook timed out           | `503 Service Unavailable` | `A required service timed out while processing the request.`   |
| Hook failed / invalid result | `500 Internal Server Error` | Generic message; details are logged to `stderr`.        |
| Missing permissions      | `403 Forbidden`    | `The identity does not have the permissions required by this route.` |

A `403` is also answered by CSRF validation (`"The CSRF token is missing or invalid."`) before
the handler runs; see [Security](./security.md#csrf-protection).

---

## The rate limit per identity

The rate limiter can be applied **per credential** instead of per IP, so the users behind the
same NAT do not share the quota:

```js
await serve(3000, {
  security: {
    rateLimit: { max: 100, windowSecs: 10, keyBy: "x-api-key" },
  },
});
```

The first header of `keyBy` that is present identifies the client; when none is present the IP
address is used. Several headers can be listed, in order of preference:

```js
rateLimit: { max: 100, windowSecs: 10, keyBy: ['x-api-key', 'authorization'] }
```

The credential is **hashed** before being used as the key of the limiter, so the raw secret is
never kept in memory and the size of the key is bounded no matter how long the header is.

> The rate limit runs **before** authentication, so an invalid key still gets its own bucket:
> rotating the header mints a new quota. `keyBy` reduces the sharing between legitimate users
> behind the same NAT; it does not replace a limiter at the edge.

---

## Imperative API

```js
app.post("/users", ({ body, user }) => ({ created: body, by: user.name }), {
  auth: { permissions: ["users:write"] },
});
```

Groups work the same way and register their routes immediately:

```js
app.group(
  "/api",
  { auth: { permissions: ["api"], anyOf: ["read", "write"] } },
  {
    "/profile": ({ user }) => user,
  }
);
```

---

## Notes

- The API keys and the JWT signing material live in the configuration of the process: rotate them
  with the usual secret management of your platform. Asymmetric public keys are static; there is
  no remote JWKS (`jwksUri` is rejected) and no automatic rotation.
- The API keys are hashed at startup, so adding thousands of them does not slow the lookup.
  The JWT secret is compared in constant time.
- Browser sessions are supported through `security.session` (server-side, with CSRF
  protection); see [Security](./security.md#sessions-and-cookies).
- Credentials are read from the `x-api-key` and `Authorization` headers, or from the session
  cookie when sessions are enabled. There is no query-string credential, no JWT revocation list
  (use `resolveUser` with `provider`/sessions instead) and no refresh-token flow.
