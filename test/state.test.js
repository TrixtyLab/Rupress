import { DatabaseSync } from 'node:sqlite';
import { Suite, request, startUpstream, buildJwt, now } from './helpers.js';
import { serve, HttpError, group } from '../dist/index.js';

const suite = new Suite('State, sessions, CSRF, hooks and multipart');

/**
 * Extracts the value of a cookie from the `Set-Cookie` headers of a response.
 */
function setCookieValue(response, name) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);

  for (const value of values) {
    const first = value.split(';')[0];
    const index = first.indexOf('=');
    if (first.slice(0, index) === name) {
      return first.slice(index + 1);
    }
  }

  return null;
}

function findSetCookie(response, name) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);

  return values.find((value) => value.startsWith(`${name}=`)) || null;
}

function appendSetCookies(response) {
  return typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
}

suite.section('Session lifecycle');

const sessionServer = await serve(0, {
  security: { session: true },
  'GET /lazy': (ctx) => ({ isNew: ctx.session.isNew, id: ctx.session.id }),
  'GET /touch': (ctx) => {
    const count = (ctx.session.get('count', 0) || 0) + 1;
    ctx.session.set('count', count);
    return { count, id: ctx.session.id };
  },
  'GET /token': (ctx) => ({ token: ctx.csrfToken(), id: ctx.session.id }),
  'GET /state': (ctx) => ({
    id: ctx.session.id,
    isNew: ctx.session.isNew,
    count: ctx.session.get('count', 0),
    theme: ctx.session.get('theme', null),
    user: ctx.session.user
  }),
  'POST /update': (ctx) => {
    ctx.session.set('theme', ctx.body?.theme ?? null);
    return { ok: true };
  },
  'POST /delete-key': (ctx) => {
    const deleted = ctx.session.delete(ctx.body?.key || 'theme');
    return { deleted, has: ctx.session.get(ctx.body?.key || 'theme') };
  },
  'POST /clear': (ctx) => {
    ctx.session.clear();
    return { ok: true };
  },
  'POST /login': (ctx) => {
    ctx.session.set('kept', true);
    ctx.session.login(ctx.body?.user || { name: 'alice', permissions: ['user'] });
    return { id: ctx.session.id, user: ctx.session.user };
  },
  'POST /logout': (ctx) => {
    ctx.session.logout();
    return { ok: true };
  },
  'POST /regenerate': (ctx) => {
    ctx.session.regenerate();
    ctx.session.set('fresh', true);
    return { id: ctx.session.id };
  },
  'POST /destroy-then-set': (ctx) => {
    ctx.session.destroy();
    ctx.session.set('after', 'destroy');
    return { id: ctx.session.id };
  }
});

let lazyResponse = null;

await suite.test('A session is not issued until it is touched', async () => {
  lazyResponse = await request(`${sessionServer.url}/lazy`);
  suite.equal(lazyResponse.status, 200, 'Unexpected status');
  suite.equal(lazyResponse.json.isNew, true, 'The session was not new');
  suite.equal(findSetCookie(lazyResponse, 'sid'), null, 'An untouched session emitted a cookie');
});

await suite.test('Mutating the session saves it and sets an HttpOnly cookie', async () => {
  const response = await request(`${sessionServer.url}/touch`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.count, 1, 'Unexpected count');
  const cookie = findSetCookie(response, 'sid');
  suite.assert(cookie, 'The session cookie was not set');
  suite.assert(cookie.includes('HttpOnly'), 'The session cookie is not HttpOnly');
  suite.assert(cookie.includes('SameSite=Lax'), 'Unexpected SameSite');
  suite.assert(cookie.startsWith(`sid=${response.json.id}`), 'The cookie value does not match the session');
  suite.assert(!response.json.id || response.json.id !== lazyResponse.json.id, 'The lazy response shared an id');
});

await suite.test('The session is loaded and updated without refreshing the cookie on the same id', async () => {
  const first = await request(`${sessionServer.url}/touch`);
  const sid = setCookieValue(first, 'sid');

  const second = await request(`${sessionServer.url}/touch`, {
    headers: { cookie: `sid=${sid}` }
  });
  suite.equal(second.status, 200, 'Unexpected status');
  suite.equal(second.json.count, 2, 'The session data was not loaded');
  suite.equal(second.json.id, sid, 'The session identifier changed on a same-id update');
  suite.equal(findSetCookie(second, 'sid'), null, 'A same-id update refreshed the cookie');
});

await suite.test('An unknown or invalid session cookie starts a new session', async () => {
  const response = await request(`${sessionServer.url}/lazy`, {
    headers: { cookie: 'sid=does-not-exist' }
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.isNew, true, 'An unknown cookie loaded a session');
  suite.assert(response.json.id !== 'does-not-exist', 'The client provided id was reused');
});

await suite.test('The session is destroyed and the cookie cleared on logout', async () => {
  const tokenResponse = await request(`${sessionServer.url}/token`);
  const sid = setCookieValue(tokenResponse, 'sid');
  const token = tokenResponse.json.token;

  const login = await request(`${sessionServer.url}/login`, {
    method: 'POST',
    headers: {
      cookie: `sid=${sid}`,
      'content-type': 'application/json',
      'x-csrf-token': token
    },
    body: JSON.stringify({ user: { name: 'alice', permissions: ['user'] } })
  });
  suite.equal(login.status, 200, 'The login failed');
  const newSid = setCookieValue(login, 'sid');
  suite.assert(newSid && newSid !== sid, 'The session id was not rotated on login');

  const state = await request(`${sessionServer.url}/state`, {
    headers: { cookie: `sid=${newSid}` }
  });
  suite.equal(state.json.user?.name, 'alice', 'The session user is not exposed');
  suite.equal(state.json.count, 0, 'The login did not preserve the data');

  const logout = await request(`${sessionServer.url}/logout`, {
    method: 'POST',
    headers: { cookie: `sid=${newSid}` }
  });
  suite.equal(logout.status, 403, 'Logout without CSRF was not rejected');

  // The rotated CSRF token is returned by the token endpoint once a session exists.
  const tokenAgain = await request(`${sessionServer.url}/token`, {
    headers: { cookie: `sid=${newSid}` }
  });
  const nextToken = tokenAgain.json.token;
  const logoutWithToken = await request(`${sessionServer.url}/logout`, {
    method: 'POST',
    headers: { cookie: `sid=${newSid}`, 'x-csrf-token': nextToken }
  });
  suite.equal(logoutWithToken.status, 200, 'The logout failed');
  const cleared = findSetCookie(logoutWithToken, 'sid');
  suite.assert(cleared, 'The session cookie was not cleared');
  suite.assert(cleared.includes('Max-Age=0'), 'The cleared cookie has no Max-Age=0');
  suite.equal(setCookieValue(logoutWithToken, 'sid'), '', 'The cleared cookie has a value');

  const afterLogout = await request(`${sessionServer.url}/state`, {
    headers: { cookie: `sid=${newSid}` }
  });
  suite.equal(afterLogout.json.isNew, true, 'The destroyed session was still loaded');
  suite.equal(afterLogout.json.user, null, 'The destroyed session kept its user');
});

await suite.test('Data can be written, deleted and cleared', async () => {
  const tokenResponse = await request(`${sessionServer.url}/token`);
  const sid = setCookieValue(tokenResponse, 'sid');
  const token = tokenResponse.json.token;
  const headers = { cookie: `sid=${sid}`, 'x-csrf-token': token };

  const update = await request(`${sessionServer.url}/update`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ theme: 'dark' })
  });
  suite.equal(update.status, 200, 'The update failed');

  const state = await request(`${sessionServer.url}/state`, { headers: { cookie: `sid=${sid}` } });
  suite.equal(state.json.count, 0, 'Unexpected count');
  suite.equal(state.json.theme, 'dark', 'The value was not persisted');

  const deleted = await request(`${sessionServer.url}/delete-key`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'theme' })
  });
  suite.equal(deleted.json.deleted, true, 'The key was not deleted');
  suite.equal(deleted.json.has, undefined, 'The key is still present');

  const afterDelete = await request(`${sessionServer.url}/state`, { headers: { cookie: `sid=${sid}` } });
  suite.equal(afterDelete.json.theme, null, 'The deleted key is still persisted');

  const clear = await request(`${sessionServer.url}/clear`, {
    method: 'POST',
    headers
  });
  suite.equal(clear.status, 200, 'The clear failed');
});

await suite.test('Regenerating rotates the id and destroys the previous session', async () => {
  const tokenResponse = await request(`${sessionServer.url}/token`);
  const sid = setCookieValue(tokenResponse, 'sid');
  const token = tokenResponse.json.token;

  const regenerated = await request(`${sessionServer.url}/regenerate`, {
    method: 'POST',
    headers: { cookie: `sid=${sid}`, 'x-csrf-token': token }
  });
  suite.equal(regenerated.status, 200, 'Regeneration failed');
  const nextSid = setCookieValue(regenerated, 'sid');
  suite.assert(nextSid && nextSid === regenerated.json.id && nextSid !== sid, 'The id was not rotated');

  const old = await request(`${sessionServer.url}/state`, { headers: { cookie: `sid=${sid}` } });
  suite.equal(old.json.isNew, true, 'The previous session is still alive');
  suite.equal(old.json.count, 0, 'The previous session kept data');
});

await suite.test('Mutating a destroyed session creates a fresh rotated session', async () => {
  const tokenResponse = await request(`${sessionServer.url}/token`);
  const sid = setCookieValue(tokenResponse, 'sid');
  const token = tokenResponse.json.token;

  const response = await request(`${sessionServer.url}/destroy-then-set`, {
    method: 'POST',
    headers: { cookie: `sid=${sid}`, 'x-csrf-token': token }
  });
  suite.equal(response.status, 200, 'Unexpected status');
  const nextSid = setCookieValue(response, 'sid');
  suite.assert(nextSid && nextSid === response.json.id && nextSid !== sid, 'The session was not rotated');

  const old = await request(`${sessionServer.url}/state`, { headers: { cookie: `sid=${sid}` } });
  suite.equal(old.json.isNew, true, 'The destroyed session is still loaded');
});

await suite.test('Session data larger than the limit is rejected with a generic error', async () => {
  const big = await serve(0, {
    security: { session: true },
    'GET /big': (ctx) => {
      ctx.session.set('big', 'x'.repeat(70 * 1024));
      return { ok: true };
    }
  });

  const response = await request(`${big.url}/big`);
  suite.equal(response.status, 500, 'Unexpected status');
  suite.equal(response.json.message, 'An internal server error occurred.', 'Unexpected message');
});

suite.section('CSRF protection in session mode');

const csrfServer = await serve(0, {
  security: {
    session: true,
    auth: {
      apiKeys: { 'key-admin': { name: 'admin', permissions: ['all'] } },
      allowAnonymous: true
    }
  },
  'GET /token': (ctx) => {
    const token = ctx.csrfToken();
    return { token, again: ctx.csrfToken(), id: ctx.session.id };
  },
  'POST /json': (ctx) => ({ body: ctx.body }),
  'POST /form': (ctx) => ({ body: ctx.body }),
  'POST /multipart': (ctx) => ({ body: ctx.body, files: ctx.files.length }),
  'PUT /put': () => ({ ok: true }),
  'PATCH /patch': () => ({ ok: true }),
  'DELETE /delete': () => ({ ok: true }),
  'GET /get': () => ({ ok: true }),
  '/disabled': {
    csrf: false,
    POST: () => ({ ok: true })
  },
  ...group('/grouped', { csrf: false }, {
    '/open': { POST: () => ({ ok: true }) }
  }),
  ...group('/grouped-strict', { csrf: false }, {
    '/locked': { csrf: true, POST: () => ({ ok: true }) }
  })
});

let csrfCookie = null;
let csrfToken = null;

await suite.test('A GET returns a stable token and persists the session', async () => {
  const response = await request(`${csrfServer.url}/token`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.assert(typeof response.json.token === 'string' && response.json.token.length > 0, 'No token');
  suite.equal(response.json.again, response.json.token, 'The token changed within a request');
  csrfCookie = setCookieValue(response, 'sid');
  csrfToken = response.json.token;
  suite.assert(csrfCookie, 'The CSRF token did not persist the session');
});

await suite.test('POST without a token is rejected', async () => {
  const response = await request(`${csrfServer.url}/json`, {
    method: 'POST',
    headers: { cookie: `sid=${csrfCookie}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ok: true })
  });
  suite.equal(response.status, 403, 'Unexpected status');
  suite.equal(response.json.message, 'The CSRF token is missing or invalid.', 'Unexpected message');
});

await suite.test('The header token is accepted', async () => {
  const response = await request(`${csrfServer.url}/json`, {
    method: 'POST',
    headers: {
      cookie: `sid=${csrfCookie}`,
      'content-type': 'application/json',
      'x-csrf-token': csrfToken
    },
    body: JSON.stringify({ ok: true })
  });
  suite.equal(response.status, 200, 'Unexpected status');
});

await suite.test('A wrong token is rejected', async () => {
  const response = await request(`${csrfServer.url}/json`, {
    method: 'POST',
    headers: {
      cookie: `sid=${csrfCookie}`,
      'content-type': 'application/json',
      'x-csrf-token': 'wrong'
    },
    body: JSON.stringify({ ok: true })
  });
  suite.equal(response.status, 403, 'Unexpected status');
});

await suite.test('The token can be sent as a JSON field', async () => {
  const response = await request(`${csrfServer.url}/json`, {
    method: 'POST',
    headers: { cookie: `sid=${csrfCookie}`, 'content-type': 'application/json' },
    body: JSON.stringify({ _csrf: csrfToken, value: 1 })
  });
  suite.equal(response.status, 200, 'Unexpected status');
});

await suite.test('The token can be sent as a urlencoded field', async () => {
  const response = await request(`${csrfServer.url}/form`, {
    method: 'POST',
    headers: {
      cookie: `sid=${csrfCookie}`,
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({ _csrf: csrfToken, value: 'a b' }).toString()
  });
  suite.equal(response.status, 200, 'Unexpected status');
});

await suite.test('The token can be sent as a multipart field', async () => {
  const form = new FormData();
  form.set('_csrf', csrfToken);
  form.set('title', 'hello');
  form.set('file', new Blob(['file-content'], { type: 'text/plain' }), 'note.txt');

  const response = await request(`${csrfServer.url}/multipart`, {
    method: 'POST',
    headers: { cookie: `sid=${csrfCookie}` },
    body: form
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.body.title, 'hello', 'The text field was not parsed');
  suite.equal(response.json.body._csrf, csrfToken, 'The multipart CSRF field was not parsed');
  suite.equal(response.json.files, 1, 'The file was not parsed');
});

await suite.test('An empty header rejects the request even with a valid body field', async () => {
  const response = await request(`${csrfServer.url}/json`, {
    method: 'POST',
    headers: {
      cookie: `sid=${csrfCookie}`,
      'content-type': 'application/json',
      'x-csrf-token': ''
    },
    body: JSON.stringify({ _csrf: csrfToken })
  });
  suite.equal(response.status, 403, 'Unexpected status');
});

await suite.test('Unsafe methods are protected and safe methods are not', async () => {
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const response = await request(`${csrfServer.url}/${method.toLowerCase()}`, {
      method,
      headers: { cookie: `sid=${csrfCookie}` }
    });
    suite.equal(response.status, 403, `${method} was not protected`);
  }

  const get = await request(`${csrfServer.url}/get`, {
    headers: { cookie: `sid=${csrfCookie}` }
  });
  suite.equal(get.status, 200, 'GET was blocked');
});

await suite.test('A route can opt out of CSRF protection', async () => {
  const response = await request(`${csrfServer.url}/disabled`, {
    method: 'POST',
    headers: { cookie: `sid=${csrfCookie}` }
  });
  suite.equal(response.status, 200, 'The opt-out did not work');
});

await suite.test('A group can opt out and a route can re-enable CSRF', async () => {
  const open = await request(`${csrfServer.url}/grouped/open`, {
    method: 'POST',
    headers: { cookie: `sid=${csrfCookie}` }
  });
  suite.equal(open.status, 200, 'The group opt-out did not work');

  const locked = await request(`${csrfServer.url}/grouped-strict/locked`, {
    method: 'POST',
    headers: { cookie: `sid=${csrfCookie}` }
  });
  suite.equal(locked.status, 403, 'The route did not override the group opt-out');
});

await suite.test('A request authenticated by a header is exempt', async () => {
  const response = await request(`${csrfServer.url}/json`, {
    method: 'POST',
    headers: {
      'x-api-key': 'key-admin',
      'content-type': 'application/json'
    },
    body: JSON.stringify({ ok: true })
  });
  suite.equal(response.status, 200, 'A header-authenticated request was blocked');
});

await suite.test('A request with an invalid header credential does not fall back to the session', async () => {
  const response = await request(`${csrfServer.url}/json`, {
    method: 'POST',
    headers: {
      'x-api-key': 'unknown',
      cookie: `sid=${csrfCookie}`,
      'x-csrf-token': csrfToken,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ ok: true })
  });
  suite.equal(response.status, 401, 'Unexpected status');
});

await suite.test('The CSRF protection can be disabled globally even with sessions', async () => {
  const disabled = await serve(0, {
    security: { session: true, csrf: false },
    'POST /open': (ctx) => {
      ctx.session.set('seen', true);
      return { token: ctx.csrfToken() };
    }
  });

  const response = await request(`${disabled.url}/open`, { method: 'POST' });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.token, null, 'A token was exposed when CSRF is disabled');
  suite.assert(setCookieValue(response, 'sid'), 'The session cookie was not set');
});

suite.section('CSRF protection in cookie mode');

let cookieModeToken = null;

const cookieCsrfServer = await serve(0, {
  security: {
    csrf: {
      header: 'X-Custom-CSRF',
      field: 'csrf_field',
      cookie: {
        name: 'custom_csrf',
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        path: '/',
        domain: 'example.com'
      }
    }
  },
  'GET /token': (ctx) => ({ token: ctx.csrfToken(), again: ctx.csrfToken() }),
  'POST /action': () => ({ ok: true }),
  'POST /json': (ctx) => ({ body: ctx.body })
});

await suite.test('The cookie mode issues the configured cookie lazily', async () => {
  const response = await request(`${cookieCsrfServer.url}/token`);
  suite.equal(response.status, 200, 'Unexpected status');
  cookieModeToken = response.json.token;
  suite.equal(response.json.again, cookieModeToken, 'The token changed');
  const cookie = findSetCookie(response, 'custom_csrf');
  suite.assert(cookie, 'The CSRF cookie was not set');
  suite.assert(cookie.includes(`custom_csrf=${cookieModeToken}`), 'Unexpected cookie value');
  suite.assert(cookie.includes('HttpOnly'), 'Missing HttpOnly');
  suite.assert(cookie.includes('Secure'), 'Missing Secure');
  suite.assert(cookie.includes('SameSite=Strict'), 'Missing SameSite');
  suite.assert(cookie.includes('Domain=example.com'), 'Missing Domain');
  suite.assert(cookie.includes('Path=/'), 'Missing Path');
});

await suite.test('The cookie token must match the header', async () => {
  const missing = await request(`${cookieCsrfServer.url}/action`, {
    method: 'POST',
    headers: { cookie: `custom_csrf=${cookieModeToken}` }
  });
  suite.equal(missing.status, 403, 'A missing token was accepted');

  const valid = await request(`${cookieCsrfServer.url}/action`, {
    method: 'POST',
    headers: {
      cookie: `custom_csrf=${cookieModeToken}`,
      'x-custom-csrf': cookieModeToken
    }
  });
  suite.equal(valid.status, 200, 'The matching token was rejected');

  const body = await request(`${cookieCsrfServer.url}/json`, {
    method: 'POST',
    headers: {
      cookie: `custom_csrf=${cookieModeToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ csrf_field: cookieModeToken })
  });
  suite.equal(body.status, 200, 'The body field token was rejected');
});

await suite.test('A matching header without the cookie is rejected', async () => {
  const response = await request(`${cookieCsrfServer.url}/action`, {
    method: 'POST',
    headers: { 'x-custom-csrf': cookieModeToken }
  });
  suite.equal(response.status, 403, 'The token was accepted without the cookie');
});

suite.section('External session store');

function createSqliteStore() {
  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL, user TEXT, csrf_token TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)'
  );
  const calls = { load: 0, save: 0, destroy: 0 };

  return {
    db,
    calls,
    store: {
      load({ id }) {
        calls.load += 1;
        const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
        if (!row) return null;
        return {
          data: JSON.parse(row.data),
          user: row.user ? JSON.parse(row.user) : null,
          csrfToken: row.csrf_token,
          expiresAt: Number(row.expires_at),
          createdAt: Number(row.created_at)
        };
      },
      save(entry) {
        calls.save += 1;
        db.prepare(
          'INSERT OR REPLACE INTO sessions (id, data, user, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(
          entry.id,
          JSON.stringify(entry.data),
          entry.user ? JSON.stringify(entry.user) : null,
          entry.csrfToken,
          entry.expiresAt,
          entry.createdAt
        );
      },
      destroy({ id }) {
        calls.destroy += 1;
        db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      }
    }
  };
}

const sqlite = createSqliteStore();
const externalServer = await serve(0, {
  security: {
    session: {
      store: sqlite.store,
      storeTimeout: 1000,
      cookie: { sameSite: 'Strict', secure: false, httpOnly: true, path: '/' }
    }
  },
  'GET /token': (ctx) => ({ token: ctx.csrfToken(), id: ctx.session.id }),
  'POST /login': (ctx) => {
    ctx.session.login({ name: 'bob', permissions: ['db'] });
    return { id: ctx.session.id };
  },
  'POST /logout': (ctx) => {
    ctx.session.destroy();
    return { ok: true };
  },
  'GET /state': (ctx) => ({
    id: ctx.session.id,
    isNew: ctx.session.isNew,
    user: ctx.session.user,
    csrf: ctx.csrfToken()
  })
});

await suite.test('Sessions are persisted in the external store', async () => {
  const tokenResponse = await request(`${externalServer.url}/token`);
  suite.equal(tokenResponse.status, 200, 'Unexpected status');
  const sid = setCookieValue(tokenResponse, 'sid');
  const token = tokenResponse.json.token;
  suite.assert(sid && token, 'No session cookie or CSRF token');

  const rows = sqlite.db.prepare('SELECT id, user FROM sessions').all();
  suite.equal(rows.length, 1, 'The session was not saved in the database');
  suite.equal(sqlite.calls.save >= 1, true, 'The save hook was not called');

  const state = await request(`${externalServer.url}/state`, {
    headers: { cookie: `sid=${sid}` }
  });
  suite.equal(state.status, 200, 'The session could not be loaded from the store');
  suite.equal(state.json.id, sid, 'Unexpected session id');
  suite.equal(state.json.isNew, false, 'The loaded session was marked as new');
  suite.assert(sqlite.calls.load >= 1, 'The load hook was not called');
});

await suite.test('Rotating a session deletes the old row and inserts the new one', async () => {
  const tokenResponse = await request(`${externalServer.url}/token`);
  const sid = setCookieValue(tokenResponse, 'sid');
  const token = tokenResponse.json.token;

  const login = await request(`${externalServer.url}/login`, {
    method: 'POST',
    headers: { cookie: `sid=${sid}`, 'x-csrf-token': token }
  });
  suite.equal(login.status, 200, 'Login failed');
  const nextSid = setCookieValue(login, 'sid');
  suite.assert(nextSid && nextSid !== sid, 'The id was not rotated');

  const oldRow = sqlite.db.prepare('SELECT id FROM sessions WHERE id = ?').get(sid);
  suite.equal(oldRow, undefined, 'The old session row was not destroyed');
  const newRow = sqlite.db.prepare('SELECT id, user FROM sessions WHERE id = ?').get(nextSid);
  suite.assert(newRow, 'The new session row was not saved');
  suite.equal(JSON.parse(newRow.user).name, 'bob', 'The session user was not saved');
});

await suite.test('Destroying a session deletes its row and clears the cookie', async () => {
  const tokenResponse = await request(`${externalServer.url}/token`);
  const sid = setCookieValue(tokenResponse, 'sid');
  const token = tokenResponse.json.token;

  const logout = await request(`${externalServer.url}/logout`, {
    method: 'POST',
    headers: { cookie: `sid=${sid}`, 'x-csrf-token': token }
  });
  suite.equal(logout.status, 200, 'Logout failed');
  const row = sqlite.db.prepare('SELECT id FROM sessions WHERE id = ?').get(sid);
  suite.equal(row, undefined, 'The destroyed row is still stored');
});

await suite.test('An external store without destroy is accepted', async () => {
  let saved = null;
  const minimal = await serve(0, {
    security: {
      session: {
        store: {
          load({ id }) {
            return saved && saved.id === id ? saved : null;
          },
          save(entry) {
            saved = entry;
          }
        }
      }
    },
    'GET /token': (ctx) => ({ token: ctx.csrfToken() }),
    'POST /rotate': (ctx) => {
      ctx.session.login({ name: 'carol', permissions: [] });
      return { ok: true };
    }
  });

  const tokenResponse = await request(`${minimal.url}/token`);
  const sid = setCookieValue(tokenResponse, 'sid');
  const token = tokenResponse.json.token;
  const rotate = await request(`${minimal.url}/rotate`, {
    method: 'POST',
    headers: { cookie: `sid=${sid}`, 'x-csrf-token': token }
  });
  suite.equal(rotate.status, 200, 'The rotation failed without a destroy hook');
  suite.assert(setCookieValue(rotate, 'sid'), 'No new cookie after rotation');
});

await suite.test('A store timeout answers 503', async () => {
  const slow = await serve(0, {
    security: {
      session: {
        storeTimeout: 50,
        store: {
          load() {
            return new Promise(() => {});
          },
          save() {}
        }
      }
    },
    'GET /x': () => ({ ok: true })
  });

  const response = await request(`${slow.url}/x`, { headers: { cookie: 'sid=some-token' } });
  suite.equal(response.status, 503, 'Unexpected status');
  suite.equal(response.json.error, 'Service Unavailable', 'Unexpected error');
});

await suite.test('An invalid store result answers a generic 500', async () => {
  const invalid = await serve(0, {
    security: {
      session: {
        store: {
          load() {
            return { bad: true };
          },
          save() {}
        }
      }
    },
    'GET /x': () => ({ ok: true })
  });

  const response = await request(`${invalid.url}/x`, { headers: { cookie: 'sid=some-token' } });
  suite.equal(response.status, 500, 'Unexpected status');
  suite.equal(response.json.message, 'An internal server error occurred.', 'Unexpected message');
});

await suite.test('An HttpError thrown by a store hook keeps its status', async () => {
  const blocked = await serve(0, {
    security: {
      session: {
        store: {
          load() {
            throw new HttpError(403, 'Store blocked');
          },
          save() {}
        }
      }
    },
    'GET /x': () => ({ ok: true })
  });

  const response = await request(`${blocked.url}/x`, { headers: { cookie: 'sid=some-token' } });
  suite.equal(response.status, 403, 'Unexpected status');
  suite.equal(response.json.message, 'Store blocked', 'Unexpected message');
});

await suite.test('The database store rejects an expired row', async () => {
  const expiring = createSqliteStore();
  const server = await serve(0, {
    security: { session: { store: expiring.store } },
    'GET /token': (ctx) => ({ token: ctx.csrfToken(), id: ctx.session.id }),
    'GET /state': (ctx) => ({ isNew: ctx.session.isNew, id: ctx.session.id })
  });

  const tokenResponse = await request(`${server.url}/token`);
  const sid = setCookieValue(tokenResponse, 'sid');
  expiring.db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 10_000, sid);

  const state = await request(`${server.url}/state`, { headers: { cookie: `sid=${sid}` } });
  suite.equal(state.status, 200, 'Unexpected status');
  suite.equal(state.json.isNew, true, 'The expired session was loaded');
});

suite.section('Cookies API');

const cookieServer = await serve(0, {
  'GET /set': (ctx) => {
    ctx.setCookie('alpha', 'one', { httpOnly: true, sameSite: 'lax', maxAge: 120 });
    ctx.setCookie('beta', 'two', { path: '/app', domain: 'example.com', secure: true });
    ctx.setCookie('plain', 'value');
    ctx.clearCookie('gamma', { path: '/app' });
    return { cookies: ctx.cookies };
  }
});

await suite.test('A handler can set multiple cookies and clear one', async () => {
  const response = await request(`${cookieServer.url}/set`, {
    headers: { cookie: 'alpha=one; beta=two; alpha=ignored; broken; =empty; spaced = value' }
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.deepEqual(
    response.json.cookies,
    { alpha: 'one', beta: 'two', spaced: 'value' },
    'Unexpected parsed cookies'
  );

  const cookies = appendSetCookies(response);
  suite.equal(cookies.length, 4, 'Unexpected number of Set-Cookie headers');

  const alpha = cookies.find((value) => value.startsWith('alpha=one'));
  suite.assert(alpha, 'Missing alpha cookie');
  suite.assert(alpha.includes('Path=/'), 'Missing default path');
  suite.assert(alpha.includes('Max-Age=120'), 'Missing Max-Age');
  suite.assert(alpha.includes('HttpOnly'), 'Missing HttpOnly');
  suite.assert(alpha.includes('SameSite=Lax'), 'Missing SameSite');

  const beta = cookies.find((value) => value.startsWith('beta=two'));
  suite.assert(beta, 'Missing beta cookie');
  suite.assert(beta.includes('Path=/app'), 'Missing path');
  suite.assert(beta.includes('Domain=example.com'), 'Missing domain');
  suite.assert(beta.includes('Secure'), 'Missing Secure');
  suite.assert(!beta.includes('HttpOnly'), 'Unexpected HttpOnly');

  suite.assert(cookies.includes('plain=value; Path=/'), 'Unexpected plain cookie');

  const gamma = cookies.find((value) => value.startsWith('gamma='));
  suite.assert(gamma, 'Missing cleared cookie');
  suite.assert(gamma.includes('Max-Age=0'), 'Missing Max-Age=0');
  suite.assert(gamma.includes('Expires=Thu, 01 Jan 1970 00:00:00 GMT'), 'Missing epoch expiration');
  suite.assert(gamma.includes('Path=/app'), 'Missing cleared path');
});

suite.section('Session cookie options and error responses');

const customSessionServer = await serve(0, {
  security: {
    session: {
      name: 'session_id',
      maxAge: 3600,
      cookie: {
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        path: '/',
        domain: 'example.com'
      }
    },
    csrf: false
  },
  'GET /start': (ctx) => {
    ctx.session.set('started', true);
    return { id: ctx.session.id };
  }
});

await suite.test('The session cookie uses the configured name and attributes', async () => {
  const response = await request(`${customSessionServer.url}/start`);
  suite.equal(response.status, 200, 'Unexpected status');
  const cookie = findSetCookie(response, 'session_id');
  suite.assert(cookie, 'The custom session cookie was not set');
  suite.assert(cookie.startsWith(`session_id=${response.json.id}`), 'Unexpected cookie value');
  suite.assert(cookie.includes('Path=/'), 'Missing Path');
  suite.assert(cookie.includes('Domain=example.com'), 'Missing Domain');
  suite.assert(cookie.includes('HttpOnly'), 'Missing HttpOnly');
  suite.assert(cookie.includes('Secure'), 'Missing Secure');
  suite.assert(cookie.includes('SameSite=Strict'), 'Missing SameSite');
  const maxAge = Number((cookie.match(/Max-Age=(\d+)/) || [])[1]);
  suite.assert(maxAge > 3500 && maxAge <= 3600, `Unexpected Max-Age: ${maxAge}`);
  suite.assert(cookie.includes('Expires='), 'Missing Expires');
});

const errorSessionServer = await serve(0, {
  security: { session: true, csrf: false },
  'POST /http-error': (ctx) => {
    ctx.session.set('attempt', 'http');
    ctx.setCookie('notice', 'kept', { httpOnly: true });
    throw new HttpError(422, 'The input is invalid.');
  },
  'POST /unexpected': (ctx) => {
    ctx.session.set('attempt', 'crash');
    throw new Error('boom');
  },
  'GET /read': (ctx) => ({ attempt: ctx.session.get('attempt', null) })
});

await suite.test('A thrown HttpError still persists the session and pending cookies', async () => {
  const response = await request(`${errorSessionServer.url}/http-error`, { method: 'POST' });
  suite.equal(response.status, 422, 'Unexpected status');
  suite.equal(response.json.message, 'The input is invalid.', 'Unexpected message');
  const sid = setCookieValue(response, 'sid');
  suite.assert(sid, 'The session cookie was lost');
  const notice = findSetCookie(response, 'notice');
  suite.assert(notice && notice.includes('HttpOnly'), 'The pending cookie was lost');

  const state = await request(`${errorSessionServer.url}/read`, {
    headers: { cookie: `sid=${sid}` }
  });
  suite.equal(state.json.attempt, 'http', 'The session update was not saved');
});

await suite.test('An unexpected error still persists the session', async () => {
  const response = await request(`${errorSessionServer.url}/unexpected`, { method: 'POST' });
  suite.equal(response.status, 500, 'Unexpected status');
  suite.equal(response.json.message, 'boom', 'Unexpected message');
  const sid = setCookieValue(response, 'sid');
  suite.assert(sid, 'The session cookie was lost');

  const state = await request(`${errorSessionServer.url}/read`, {
    headers: { cookie: `sid=${sid}` }
  });
  suite.equal(state.json.attempt, 'crash', 'The session update was not saved');
});

suite.section('Multipart/form-data');

const multipartServer = await serve(0, {
  security: { maxBodySize: 64 * 1024 },
  'POST /upload': (ctx) => ({
    body: ctx.body,
    files: ctx.files.map((file) => ({
      field: file.field,
      filename: file.filename,
      contentType: file.contentType,
      size: file.size,
      isBuffer: Buffer.isBuffer(file.data),
      text: file.data.toString('utf8')
    })),
    rawType: typeof ctx.rawBody
  })
});

await suite.test('Text fields, repeated fields and files are parsed', async () => {
  const form = new FormData();
  form.append('title', 'hello');
  form.append('tag', 'a');
  form.append('tag', 'b');
  form.append('file', new Blob(['file-content'], { type: 'text/plain' }), 'note.txt');

  const response = await request(`${multipartServer.url}/upload`, { method: 'POST', body: form });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.body.title, 'hello', 'Unexpected text field');
  suite.deepEqual(response.json.body.tag, ['a', 'b'], 'Repeated fields were not preserved');
  suite.equal(response.json.files.length, 1, 'Unexpected number of files');

  const file = response.json.files[0];
  suite.equal(file.field, 'file', 'Unexpected field name');
  suite.equal(file.filename, 'note.txt', 'Unexpected filename');
  suite.assert(/^text\/plain/.test(file.contentType || ''), `Unexpected content type: ${file.contentType}`);
  suite.equal(file.size, 'file-content'.length, 'Unexpected file size');
  suite.equal(file.isBuffer, true, 'The file data is not a Buffer');
  suite.equal(file.text, 'file-content', 'Unexpected file content');
});

await suite.test('A malformed multipart payload answers 400', async () => {
  const noBoundary = await request(`${multipartServer.url}/upload`, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data' },
    body: 'payload'
  });
  suite.equal(noBoundary.status, 400, `Unexpected status: ${noBoundary.status}`);
  suite.equal(
    noBoundary.json.message,
    'The multipart/form-data payload is malformed.',
    'Unexpected message'
  );

  const truncated = await request(`${multipartServer.url}/upload`, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=ZZZ' },
    body: 'this is not a multipart body'
  });
  suite.equal(truncated.status, 400, `Unexpected status: ${truncated.status}`);
  suite.equal(
    truncated.json.message,
    'The multipart/form-data payload is malformed.',
    'Unexpected message'
  );
});

await suite.test('A multipart payload over the body size limit answers 413', async () => {
  const small = await serve(0, {
    security: { maxBodySize: 64 },
    'POST /upload': (ctx) => ({ body: ctx.body })
  });
  const form = new FormData();
  form.append('data', 'x'.repeat(2048));
  const response = await request(`${small.url}/upload`, { method: 'POST', body: form });
  suite.equal(response.status, 413, `Unexpected status: ${response.status}`);
  suite.equal(
    response.json.message,
    'The request payload exceeds the maximum size allowed.',
    'Unexpected message'
  );
});

await suite.test('The proxy forwards multipart bytes untouched', async () => {
  let received = null;
  const upstream = await startUpstream((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received = {
        base64: body.toString('base64'),
        type: req.headers['content-type'],
        length: body.length
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const proxyServer = await serve(0, {
    security: { rateLimit: false },
    proxy: { '/up': upstream.origin }
  });

  const payload = Buffer.concat([
    Buffer.from(
      '--XYZ\r\nContent-Disposition: form-data; name="bin"; filename="a.bin"\r\n' +
        'Content-Type: application/octet-stream\r\n\r\n'
    ),
    Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x41]),
    Buffer.from('\r\n--XYZ--\r\n')
  ]);

  const response = await request(`${proxyServer.url}/up/upload`, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=XYZ' },
    body: payload
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.assert(received, 'The upstream did not receive the request');
  suite.equal(received.length, payload.length, 'The body length changed');
  suite.equal(received.base64, payload.toString('base64'), 'The raw bytes changed');
  suite.equal(received.type, 'multipart/form-data; boundary=XYZ', 'Unexpected content type');
  await upstream.close();
});

suite.section('Authentication hooks and identity resolution');

const providerLog = { calls: [], resolved: [] };

const hookAuthServer = await serve(0, {
  security: {
    rateLimit: false,
    auth: {
      apiKeys: { 'static-key': { name: 'static-user', permissions: ['static'] } },
      jwt: { secret: 'provider-secret' },
      hookTimeout: 100,
      provider(credential) {
        providerLog.calls.push(credential);

        if (credential.type === 'apiKey') {
          const key = credential.apiKey;
          if (key === 'db-key') return { name: 'db-user', permissions: ['db'] };
          if (key === 'revoked-key') return { name: 'revoked', permissions: ['db'] };
          if (key === 'blocked-key') return { name: 'blocked', permissions: ['db'] };
          if (key === 'invalid-key') return { name: 42, permissions: [] };
          if (key === 'http-error-key') throw new HttpError(403, 'Provider denied the key.');
          if (key === 'crash-key') throw new Error('provider exploded');
          return null;
        }

        if (credential.type === 'bearer') {
          if (credential.token === 'opaque-token') {
            return { name: 'bearer-user', permissions: ['bearer'] };
          }
          if (credential.token === 'revoked-bearer') {
            return { name: 'revoked', permissions: ['bearer'] };
          }
          return null;
        }

        return null;
      },
      resolveUser(user, source) {
        providerLog.resolved.push({
          name: user.name,
          permissions: [...user.permissions],
          source
        });

        if (user.name === 'revoked') return null;
        if (user.name === 'blocked') throw new HttpError(403, 'Resolve denied the user.');
        if (user.name === 'db-user') {
          return { name: 'db-user', permissions: ['db', 'refreshed'] };
        }
        return user;
      }
    }
  },
  'GET /who': (ctx) => ({ user: ctx.user }),
  '/refreshed': {
    auth: { permissions: ['refreshed'] },
    GET: (ctx) => ({ user: ctx.user })
  }
});

await suite.test('A static API key takes precedence over the provider', async () => {
  providerLog.calls.length = 0;
  providerLog.resolved.length = 0;

  const response = await request(`${hookAuthServer.url}/who`, {
    headers: { 'x-api-key': 'static-key' }
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.user.name, 'static-user', 'Unexpected user');
  suite.deepEqual(response.json.user.permissions, ['static'], 'Unexpected permissions');
  suite.equal(providerLog.calls.length, 0, 'The provider was called for a static key');
  suite.equal(providerLog.resolved.length, 1, 'resolveUser was not called');
  suite.equal(providerLog.resolved[0].source, 'apiKey', 'Unexpected source');
});

await suite.test('The provider validates database API keys', async () => {
  providerLog.calls.length = 0;
  providerLog.resolved.length = 0;

  const response = await request(`${hookAuthServer.url}/who`, {
    headers: { 'x-api-key': 'db-key' }
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.user.name, 'db-user', 'Unexpected user');
  suite.deepEqual(response.json.user.permissions, ['db', 'refreshed'], 'Unexpected permissions');
  suite.deepEqual(providerLog.calls[0], { type: 'apiKey', apiKey: 'db-key' }, 'Unexpected payload');
  suite.deepEqual(
    providerLog.resolved[0],
    { name: 'db-user', permissions: ['db'], source: 'apiKey' },
    'Unexpected resolveUser payload'
  );

  const refreshed = await request(`${hookAuthServer.url}/refreshed`, {
    headers: { 'x-api-key': 'db-key' }
  });
  suite.equal(refreshed.status, 200, 'The refreshed permission was not enforced');
});

await suite.test('The provider validates opaque bearer tokens', async () => {
  providerLog.calls.length = 0;
  providerLog.resolved.length = 0;

  const response = await request(`${hookAuthServer.url}/who`, {
    headers: { authorization: 'Bearer opaque-token' }
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.user.name, 'bearer-user', 'Unexpected user');
  suite.deepEqual(response.json.user.permissions, ['bearer'], 'Unexpected permissions');
  suite.deepEqual(
    providerLog.calls[0],
    { type: 'bearer', token: 'opaque-token' },
    'Unexpected provider payload'
  );
  suite.equal(providerLog.resolved[0].source, 'bearer', 'Unexpected source');
});

await suite.test('JWT-shaped tokens are verified statically without provider fallback', async () => {
  providerLog.calls.length = 0;
  providerLog.resolved.length = 0;

  const invalid = await request(`${hookAuthServer.url}/who`, {
    headers: { authorization: 'Bearer a.b.c' }
  });
  suite.equal(invalid.status, 401, 'An invalid JWT-shaped token was accepted');
  suite.equal(invalid.json.message, 'The credential is not valid.', 'Unexpected message');

  const expired = buildJwt({ sub: 'jwt-user', exp: now() - 10, permissions: ['jwt'] }, 'provider-secret');
  const expiredResponse = await request(`${hookAuthServer.url}/who`, {
    headers: { authorization: `Bearer ${expired}` }
  });
  suite.equal(expiredResponse.status, 401, 'An expired token was accepted');
  suite.equal(expiredResponse.json.message, 'The credential has expired.', 'Unexpected message');

  const valid = buildJwt({ sub: 'jwt-user', exp: now() + 300, permissions: ['jwt'] }, 'provider-secret');
  const validResponse = await request(`${hookAuthServer.url}/who`, {
    headers: { authorization: `Bearer ${valid}` }
  });
  suite.equal(validResponse.status, 200, 'A valid JWT was rejected');
  suite.equal(validResponse.json.user.name, 'jwt-user', 'Unexpected JWT user');
  suite.deepEqual(validResponse.json.user.permissions, ['jwt'], 'Unexpected JWT permissions');
  suite.equal(providerLog.calls.length, 0, 'The provider was called for a JWT-shaped token');
  suite.equal(providerLog.resolved[0].source, 'jwt', 'Unexpected JWT source');
});

await suite.test('Unknown credentials are rejected', async () => {
  const unknownKey = await request(`${hookAuthServer.url}/who`, {
    headers: { 'x-api-key': 'unknown-key' }
  });
  suite.equal(unknownKey.status, 401, 'Unexpected status');
  suite.equal(unknownKey.json.message, 'The credential is not valid.', 'Unexpected message');

  const unknownBearer = await request(`${hookAuthServer.url}/who`, {
    headers: { authorization: 'Bearer unknown-token' }
  });
  suite.equal(unknownBearer.status, 401, 'Unexpected status');
  suite.equal(unknownBearer.json.message, 'The credential is not valid.', 'Unexpected message');
});

await suite.test('Provider and resolveUser errors keep their status or fail closed', async () => {
  const httpError = await request(`${hookAuthServer.url}/who`, {
    headers: { 'x-api-key': 'http-error-key' }
  });
  suite.equal(httpError.status, 403, 'Unexpected status');
  suite.equal(httpError.json.message, 'Provider denied the key.', 'Unexpected message');

  const crash = await request(`${hookAuthServer.url}/who`, {
    headers: { 'x-api-key': 'crash-key' }
  });
  suite.equal(crash.status, 500, 'Unexpected status');
  suite.equal(
    crash.json.message,
    'An internal server error occurred.',
    'Unexpected message'
  );

  const invalid = await request(`${hookAuthServer.url}/who`, {
    headers: { 'x-api-key': 'invalid-key' }
  });
  suite.equal(invalid.status, 500, 'Invalid provider output was accepted');
  suite.equal(invalid.json.message, 'An internal server error occurred.', 'Unexpected message');

  const revoked = await request(`${hookAuthServer.url}/who`, {
    headers: { 'x-api-key': 'revoked-key' }
  });
  suite.equal(revoked.status, 401, 'resolveUser did not revoke the key');
  suite.equal(revoked.json.message, 'The credential is not valid.', 'Unexpected message');

  const blocked = await request(`${hookAuthServer.url}/who`, {
    headers: { 'x-api-key': 'blocked-key' }
  });
  suite.equal(blocked.status, 403, 'Unexpected status');
  suite.equal(blocked.json.message, 'Resolve denied the user.', 'Unexpected message');

  const revokedBearer = await request(`${hookAuthServer.url}/who`, {
    headers: { authorization: 'Bearer revoked-bearer' }
  });
  suite.equal(revokedBearer.status, 401, 'resolveUser did not revoke the bearer');
});

await suite.test('A provider hook timeout answers 503', async () => {
  const slow = await serve(0, {
    security: {
      rateLimit: false,
      auth: {
        hookTimeout: 40,
        provider: () => new Promise(() => {})
      }
    },
    'GET /x': () => ({ ok: true })
  });

  const response = await request(`${slow.url}/x`, { headers: { 'x-api-key': 'anything' } });
  suite.equal(response.status, 503, `Unexpected status: ${response.status}`);
  suite.equal(
    response.json.message,
    'A required service timed out while processing the request.',
    'Unexpected message'
  );
});

await suite.test('No warning is printed when the provider supplies the credentials', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));

  try {
    const quiet = await serve(0, {
      security: { auth: { provider: () => null } },
      'GET /x': () => ({ ok: true })
    });
    await request(`${quiet.url}/x`, { headers: { 'x-api-key': 'missing' } });
  } finally {
    console.warn = originalWarn;
  }

  suite.equal(warnings.length, 0, `Unexpected warnings: ${warnings.join(' | ')}`);
});

const sessionAuthLog = [];

const sessionAuthServer = await serve(0, {
  security: {
    rateLimit: false,
    session: { cookie: { secure: false } },
    csrf: false,
    auth: {
      apiKeys: { 'unused-key': { name: 'unused', permissions: [] } },
      resolveUser(user, source) {
        sessionAuthLog.push({
          name: user.name,
          permissions: [...user.permissions],
          source
        });

        if (user.name === 'dead-session') return null;
        if (user.name === 'session-user') {
          return { name: 'session-user', permissions: ['session', 'fresh'] };
        }
        return user;
      }
    }
  },
  '/login': {
    auth: { public: true },
    POST: (ctx) => {
      ctx.session.login({
        name: ctx.body?.name || 'session-user',
        permissions: ['session']
      });
      return { ok: true };
    }
  },
  'GET /who': (ctx) => ({ user: ctx.user }),
  '/fresh': {
    auth: { permissions: ['fresh'] },
    GET: (ctx) => ({ user: ctx.user })
  }
});

await suite.test('The auth layer accepts and refreshes a session user', async () => {
  const login = await request(`${sessionAuthServer.url}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({})
  });
  suite.equal(login.status, 200, `Login failed: ${login.status}`);
  const sid = setCookieValue(login, 'sid');
  suite.assert(sid, 'No session cookie after login');

  sessionAuthLog.length = 0;

  const who = await request(`${sessionAuthServer.url}/who`, {
    headers: { cookie: `sid=${sid}` }
  });
  suite.equal(who.status, 200, `Unexpected status: ${who.status}`);
  suite.equal(who.json.user.name, 'session-user', 'Unexpected user');
  suite.deepEqual(who.json.user.permissions, ['session', 'fresh'], 'Unexpected permissions');
  suite.equal(sessionAuthLog.length, 1, 'resolveUser was not called');
  suite.equal(sessionAuthLog[0].source, 'session', 'Unexpected source');
  suite.deepEqual(sessionAuthLog[0].permissions, ['session'], 'Unexpected stored permissions');

  const fresh = await request(`${sessionAuthServer.url}/fresh`, {
    headers: { cookie: `sid=${sid}` }
  });
  suite.equal(fresh.status, 200, 'The refreshed permission did not grant access');
});

await suite.test('Without a header or session the auth layer rejects the request', async () => {
  const response = await request(`${sessionAuthServer.url}/who`);
  suite.equal(response.status, 401, 'Unexpected status');
  suite.equal(response.json.message, 'Authentication is required.', 'Unexpected message');
});

await suite.test('resolveUser can revoke a session user', async () => {
  const login = await request(`${sessionAuthServer.url}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'dead-session' })
  });
  const sid = setCookieValue(login, 'sid');

  const response = await request(`${sessionAuthServer.url}/who`, {
    headers: { cookie: `sid=${sid}` }
  });
  suite.equal(response.status, 401, 'Unexpected status');
  suite.equal(response.json.message, 'The credential is not valid.', 'Unexpected message');
});

await suite.test('The session identity is exposed when the auth layer is disabled', async () => {
  const plain = await serve(0, {
    security: { session: { cookie: { secure: false } }, csrf: false },
    'POST /login': (ctx) => {
      ctx.session.login({ name: 'plain-user', permissions: ['plain'] });
      return { ok: true };
    },
    'GET /who': (ctx) => ({ user: ctx.user })
  });

  const login = await request(`${plain.url}/login`, { method: 'POST' });
  const sid = setCookieValue(login, 'sid');
  const who = await request(`${plain.url}/who`, { headers: { cookie: `sid=${sid}` } });
  suite.equal(who.status, 200, 'Unexpected status');
  suite.equal(who.json.user.name, 'plain-user', 'Unexpected user');
  suite.deepEqual(who.json.user.permissions, ['plain'], 'Unexpected permissions');

  const anonymous = await request(`${plain.url}/who`);
  suite.equal(anonymous.json.user, null, 'Anonymous request exposed a user');
});

suite.section('Route and group CSRF options');

await suite.test('Invalid hook, session and CSRF configuration is rejected', async () => {
  await suite.throws(
    () => serve(0, { security: { auth: { provider: 'nope' } }, 'GET /': () => ({}) }),
    TypeError,
    'A non-function provider was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { auth: { resolveUser: 1 } }, 'GET /': () => ({}) }),
    TypeError,
    'A non-function resolveUser was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { auth: { provider: () => null, hookTimeout: 0 } }, 'GET /': () => ({}) }),
    TypeError,
    'A zero hookTimeout was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { auth: { provider: () => null, hookTimeout: 1.5 } }, 'GET /': () => ({}) }),
    TypeError,
    'A non-integer hookTimeout was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { csrf: { cookie: { sameSite: 'weird' } } }, 'GET /': () => ({}) }),
    TypeError,
    'An invalid CSRF cookie sameSite was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { csrf: { cookie: { name: '' } } }, 'GET /': () => ({}) }),
    TypeError,
    'An empty CSRF cookie name was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { session: { cookie: { sameSite: 'weird' } } }, 'GET /': () => ({}) }),
    TypeError,
    'An invalid session cookie sameSite was accepted'
  );

  const badPath = await suite.throws(
    () => serve(0, { security: { session: { cookie: { path: 'relative' } } }, 'GET /': () => ({}) }),
    Error,
    'A relative session cookie path was accepted'
  );
  suite.assert(
    String(badPath.message).includes('security.session.cookie.path'),
    `Unexpected error: ${badPath.message}`
  );
});

await suite.test('Invalid CSRF and session options are rejected', async () => {
  await suite.throws(() => serve(0, { security: { session: 'yes' } }), TypeError, 'Invalid session accepted');
  await suite.throws(
    () => serve(0, { security: { session: { store: {} } } }),
    TypeError,
    'A store without hooks was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { csrf: { mode: 'session' } } }),
    TypeError,
    'Session CSRF without sessions was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { session: true }, 'POST /x': { csrf: 'no', handler: () => ({}) } }),
    TypeError,
    'A non-boolean route csrf was accepted'
  );
  await suite.throws(
    () => group('/x', { csrf: 'no' }, { '/a': () => ({}) }),
    TypeError,
    'A non-boolean group csrf was accepted'
  );
});

await suite.finish();
