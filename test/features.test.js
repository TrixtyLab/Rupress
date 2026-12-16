import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Suite, request, postJson, startUpstream } from './helpers.js';

const suite = new Suite('Extensions');
const { serve, App, validateBody } = await import('../dist/index.js');

function writeFixture(dir, relative, content) {
  const target = path.join(dir, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

suite.section('The cache validators and the ranges');

const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rupress-features-'));
writeFixture(staticDir, 'index.html', 'ROOT INDEX');
writeFixture(staticDir, 'docs/index.html', 'DOCS INDEX');
writeFixture(staticDir, '.well-known/security.txt', 'Contact: mailto:security@example.com');
writeFixture(staticDir, 'nested/file.txt', '0123456789');
writeFixture(staticDir, 'big.txt', 'X'.repeat(4096));

const staticServer = await serve(0, {
  static: staticDir,
  staticOptions: { maxBytes: 1024 }
});

await suite.test('A static file exposes an ETag and a Last-Modified date', async () => {
  const response = await request(`${staticServer.url}/nested/file.txt`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.assert(response.headers.get('etag'), 'The ETag is missing');
  suite.assert(response.headers.get('last-modified'), 'The Last-Modified is missing');
  suite.equal(response.headers.get('accept-ranges'), 'bytes', 'The ranges are missing');
});

await suite.test('If-None-Match answers 304 without a body', async () => {
  const first = await request(`${staticServer.url}/nested/file.txt`);
  const etag = first.headers.get('etag');
  const second = await request(`${staticServer.url}/nested/file.txt`, {
    headers: { 'if-none-match': etag }
  });

  suite.equal(second.status, 304, 'Unexpected status');
  suite.equal(second.text, '', 'The 304 carries a body');
  suite.equal(second.headers.get('etag'), etag, 'The ETag changed');
});

await suite.test('If-Modified-Since answers 304', async () => {
  const first = await request(`${staticServer.url}/nested/file.txt`);
  const second = await request(`${staticServer.url}/nested/file.txt`, {
    headers: { 'if-modified-since': first.headers.get('last-modified') }
  });

  suite.equal(second.status, 304, 'Unexpected status');
});

await suite.test('A Range request answers 206 with the requested bytes', async () => {
  const response = await request(`${staticServer.url}/nested/file.txt`, {
    headers: { range: 'bytes=2-5' }
  });

  suite.equal(response.status, 206, 'Unexpected status');
  suite.equal(response.text, '2345', 'Unexpected body');
  suite.equal(response.headers.get('content-range'), 'bytes 2-5/10', 'Unexpected range');
});

await suite.test('A suffix range answers the last bytes', async () => {
  const response = await request(`${staticServer.url}/nested/file.txt`, {
    headers: { range: 'bytes=-3' }
  });

  suite.equal(response.status, 206, 'Unexpected status');
  suite.equal(response.text, '789', 'Unexpected body');
});

await suite.test('An unsatisfiable range answers 416', async () => {
  const response = await request(`${staticServer.url}/nested/file.txt`, {
    headers: { range: 'bytes=100-200' }
  });

  suite.equal(response.status, 416, 'Unexpected status');
  suite.equal(response.headers.get('content-range'), 'bytes */10', 'Unexpected range');
});

await suite.test('A stale If-Range answers the complete file', async () => {
  const response = await request(`${staticServer.url}/nested/file.txt`, {
    headers: { range: 'bytes=2-5', 'if-range': '"stale"' }
  });

  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.text, '0123456789', 'Unexpected body');
});

await suite.test('A directory serves its own index.html', async () => {
  const response = await request(`${staticServer.url}/docs`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.text, 'DOCS INDEX', 'Unexpected body');
});

await suite.test('The .well-known directory is public', async () => {
  const response = await request(`${staticServer.url}/.well-known/security.txt`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.assert(response.text.includes('security@example.com'), 'Unexpected body');
});

await suite.test('staticOptions.maxBytes limits the served files', async () => {
  const response = await request(`${staticServer.url}/big.txt`);
  suite.equal(response.status, 413, 'Unexpected status');
});

await suite.test('An invalid staticOptions.maxBytes is rejected', async () => {
  await suite.throws(
    () => serve(0, { staticOptions: { maxBytes: 0 } }),
    TypeError,
    'The invalid limit was accepted'
  );
  await suite.throws(
    () => serve(0, { staticOptions: { maxBytes: 2 ** 40 } }),
    TypeError,
    'The oversized limit was accepted'
  );
});

suite.section('The proxy rewrites and the forwarded address');

const upstream = await startUpstream((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ url: req.url, forwarded: req.headers['x-forwarded-for'] || null }));
});

const proxyServer = await serve(0, {
  proxy: {
    '/api': { target: upstream.origin, rewrite: '/v2' },
    '/strip': { upstream: upstream.origin, rewrite: '' }
  }
});

await suite.test('The rewrite replaces the matched prefix', async () => {
  const response = await request(`${proxyServer.url}/api/users?x=1`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.url, '/v2/users?x=1', 'Unexpected upstream URL');
});

await suite.test('An empty rewrite strips the prefix', async () => {
  const response = await request(`${proxyServer.url}/strip/abc`);
  suite.equal(response.json.url, '/abc', 'Unexpected upstream URL');
});

await suite.test('The forwarded address is set by the proxy', async () => {
  const response = await request(`${proxyServer.url}/api/who`, {
    headers: { 'x-forwarded-for': '9.9.9.9' }
  });
  suite.equal(response.json.forwarded, '127.0.0.1', 'The client address was not sanitized');
});

await suite.test('A rewrite on the catch-all route is rejected', async () => {
  await suite.throws(
    () => serve(0, { proxy: { '*': { target: upstream.origin, rewrite: '/x' } } }),
    TypeError,
    'The catch-all rewrite was accepted'
  );
});

await upstream.close();

suite.section('The configurable CORS');

const corsServer = await serve(0, {
  cors: {
    origins: ['https://ok.test'],
    methods: ['GET', 'POST'],
    headers: ['x-custom'],
    credentials: true,
    maxAge: 600
  },
  'GET /': () => ({ ok: true })
});

await suite.test('An allowed origin receives the CORS headers', async () => {
  const response = await request(`${corsServer.url}/`, {
    headers: { origin: 'https://ok.test' }
  });

  suite.equal(
    response.headers.get('access-control-allow-origin'),
    'https://ok.test',
    'Unexpected origin'
  );
  suite.equal(
    response.headers.get('access-control-allow-credentials'),
    'true',
    'The credentials are missing'
  );
  suite.equal(response.headers.get('vary'), 'Origin', 'The Vary header is missing');
});

await suite.test('A foreign origin receives no CORS headers', async () => {
  const response = await request(`${corsServer.url}/`, {
    headers: { origin: 'https://evil.test' }
  });

  suite.equal(response.headers.get('access-control-allow-origin'), null, 'The origin leaked');
});

await suite.test('The preflight uses the configured methods and headers', async () => {
  const response = await request(`${corsServer.url}/`, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://ok.test',
      'access-control-request-method': 'POST'
    }
  });

  suite.equal(response.status, 204, 'Unexpected status');
  suite.equal(response.headers.get('access-control-allow-methods'), 'GET, POST', 'Unexpected methods');
  suite.equal(response.headers.get('access-control-allow-headers'), 'x-custom', 'Unexpected headers');
  suite.equal(response.headers.get('access-control-max-age'), '600', 'Unexpected max age');
});

const wildcardCors = await serve(0, {
  cors: { credentials: true },
  'GET /': () => ({ ok: true })
});

await suite.test('The wildcard with credentials echoes the origin', async () => {
  const response = await request(`${wildcardCors.url}/`, {
    headers: { origin: 'https://client.test' }
  });

  suite.equal(
    response.headers.get('access-control-allow-origin'),
    'https://client.test',
    'The origin was not echoed'
  );
});

suite.section('The public routes');

const authServer = await serve(0, {
  security: {
    auth: {
      apiKeys: {
        secret: { name: 'alice', permissions: ['read'] }
      }
    }
  },
  '/public': {
    auth: { public: true },
    GET: ({ user }) => ({ scope: 'public', user })
  },
  '/private': {
    GET: () => ({ scope: 'private' })
  }
});

await suite.test('A public route accepts an anonymous request', async () => {
  const response = await request(`${authServer.url}/public`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.user, null, 'The anonymous identity should be null');
});

await suite.test('A public route still rejects an invalid credential', async () => {
  const response = await request(`${authServer.url}/public`, {
    headers: { 'x-api-key': 'forged' }
  });
  suite.equal(response.status, 401, 'Unexpected status');
});

await suite.test('A public route accepts a valid credential', async () => {
  const response = await request(`${authServer.url}/public`, {
    headers: { 'x-api-key': 'secret' }
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.user?.name, 'alice', 'The identity was not attached');
});

await suite.test('A private route rejects the anonymous request', async () => {
  const response = await request(`${authServer.url}/private`);
  suite.equal(response.status, 401, 'Unexpected status');
});

await suite.test('A private route accepts the valid credential', async () => {
  const response = await request(`${authServer.url}/private`, {
    headers: { 'x-api-key': 'secret' }
  });
  suite.equal(response.status, 200, 'Unexpected status');
});

suite.section('The hooks of the routes');

const hookOrder = [];
const hookServer = await serve(0, {
  before: (ctx) => {
    hookOrder.push('global-before');
    ctx.headers['x-global'] = 'yes';
  },
  after: (result) => ({ ...result, globalAfter: true }),
  '/hooked': {
    before: () => {
      hookOrder.push('route-before');
    },
    after: (result) => ({ ...result, routeAfter: true }),
    GET: (ctx) => ({
      order: [...hookOrder],
      global: ctx.headers['x-global'] ?? null
    })
  },
  '/blocked': {
    before: () => ({ status: 401, body: { blocked: true } }),
    GET: () => ({ reached: true })
  }
});

await suite.test('The global and route hooks run in order', async () => {
  hookOrder.length = 0;
  const response = await request(`${hookServer.url}/hooked`);

  suite.deepEqual(response.json.order, ['global-before', 'route-before'], 'Unexpected order');
  suite.equal(response.json.global, 'yes', 'The global hook did not modify the context');
  suite.equal(response.json.globalAfter, true, 'The global after hook did not run');
  suite.equal(response.json.routeAfter, true, 'The route after hook did not run');
});

await suite.test('A before hook can answer without running the handler', async () => {
  const response = await request(`${hookServer.url}/blocked`);
  suite.equal(response.status, 401, 'Unexpected status');
  suite.equal(response.json.blocked, true, 'Unexpected body');
  suite.equal(response.json.reached, undefined, 'The handler ran');
});

suite.section('The forms and the context');

const contextServer = await serve(0, {
  'POST /form': ({ body, queryAll, pathname }) => ({ body, queryAll, pathname }),
  '/encoded/:name': {
    GET: ({ path, pathname }) => ({ path, pathname })
  }
});

await suite.test('A URL-encoded form is parsed into an object', async () => {
  const response = await request(`${contextServer.url}/form?tag=a&tag=b`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'name=alice&role=admin&role=user'
  });

  suite.deepEqual(
    response.json.body,
    { name: 'alice', role: ['admin', 'user'] },
    'Unexpected body'
  );
  suite.deepEqual(response.json.queryAll, { tag: ['a', 'b'] }, 'Unexpected queryAll');
});

await suite.test('pathname is decoded and path keeps the raw value', async () => {
  const response = await request(`${contextServer.url}/encoded/hello%20world`);
  suite.equal(response.json.path, '/encoded/hello%20world', 'Unexpected path');
  suite.equal(response.json.pathname, '/encoded/hello world', 'Unexpected pathname');
});

suite.section('The App parity');

const app = new App();
app.before((ctx) => {
  ctx.headers['x-app-hook'] = 'on';
});
app.after((result) => ({ ...result, appAfter: true }));
app.static('/', staticDir);
app.staticOptions({ maxBytes: 1024 });
app.cache({ maxAge: 5, immutableMaxAge: 50 });
app.spa(true);
app.proxy({ '/upstream': { target: 'https://localhost:9999', rewrite: '/v1' } });
app.get('/api/app', (ctx) => ({ hook: ctx.headers['x-app-hook'] ?? null }));

const appPort = await app.listen(0, '127.0.0.1');
const appUrl = `http://127.0.0.1:${appPort}`;

const notFoundApp = new App();
notFoundApp.notFound(() => ({ status: 404, body: { custom: true } }));
notFoundApp.get('/api/known', () => ({ ok: true }));
const notFoundPort = await notFoundApp.listen(0, '127.0.0.1');

await suite.test('The App hooks and the routes work', async () => {
  const response = await request(`${appUrl}/api/app`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.json.hook, 'on', 'The hook did not run');
  suite.equal(response.json.appAfter, true, 'The after hook did not run');
});

await suite.test('The App serves the SPA fallback and the static files', async () => {
  const response = await request(`${appUrl}/client/route`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.text, 'ROOT INDEX', 'Unexpected body');
});

await suite.test('The App notFound handler answers the unknown routes', async () => {
  const response = await request(`http://127.0.0.1:${notFoundPort}/missing`, {
    method: 'POST'
  });
  suite.equal(response.status, 404, 'Unexpected status');
  suite.equal(response.json.custom, true, 'Unexpected body');
});

await suite.test('The App validates the static directory at registration', async () => {
  await suite.throws(
    () => new App().static('/', './this-directory-does-not-exist'),
    Error,
    'The missing directory was accepted'
  );
});

await suite.test('The App rejects an invalid static limit', async () => {
  await suite.throws(
    () => new App().staticOptions({ maxBytes: 0 }),
    TypeError,
    'The invalid limit was accepted'
  );
});

await suite.test('close() drains the server', async () => {
  const result = await app.close(5000);
  suite.deepEqual(result, { drained: true, active: 0 }, 'Unexpected close result');
  const again = await app.close(5000);
  suite.deepEqual(again, { drained: true, active: 0 }, 'Unexpected repeated close result');
  await notFoundApp.close(5000);
});

await suite.test('The instance returned by serve() can be closed', async () => {
  const disposable = await serve(0, { 'GET /': () => ({ ok: true }) });
  suite.equal(typeof disposable.close, 'function', 'The close method is missing');
  const result = await disposable.close(5000);
  suite.deepEqual(result, { drained: true, active: 0 }, 'Unexpected close result');
});

suite.section('The declarative validation');

const validationServer = await serve(0, {
  '/flags': {
    query: { code: { type: 'string', pattern: '^[a-z]+$', patternFlags: 'i' } },
    GET: ({ query }) => query
  },
  '/collected': {
    fields: {
      title: { type: 'string', required: true },
      age: { type: 'integer', min: 18 }
    },
    validation: { collectErrors: true },
    POST: ({ body }) => body
  }
});

await suite.test('patternFlags is applied to the pattern', async () => {
  const accepted = await request(`${validationServer.url}/flags?code=ABC`);
  suite.equal(accepted.status, 200, 'The flags were ignored');

  const rejected = await request(`${validationServer.url}/flags?code=123`);
  suite.equal(rejected.status, 422, 'Unexpected status');
});

await suite.test('An invalid patternFlags is rejected when the server starts', async () => {
  await suite.throws(
    () =>
      serve(0, {
        '/x': {
          query: { code: { type: 'string', pattern: 'x', patternFlags: '[' } },
          GET: () => ({})
        }
      }),
    TypeError,
    'The invalid flags were accepted'
  );

  await suite.throws(
    () =>
      serve(0, {
        '/x': {
          query: { code: { type: 'string', patternFlags: 'i' } },
          GET: () => ({})
        }
      }),
    TypeError,
    'The orphan flags were accepted'
  );
});

await suite.test('collectErrors reports every invalid field', async () => {
  const response = await postJson(`${validationServer.url}/collected`, { age: 10 });
  suite.equal(response.status, 422, 'Unexpected status');
  suite.assert(Array.isArray(response.json.details.errors), 'The errors are missing');

  const fields = response.json.details.errors.map((error) => error.field);
  suite.deepEqual(fields.sort(), ['age', 'title'], 'Unexpected fields');
});

await suite.test('The validation does not mutate the source', () => {
  const source = { page: '3', keep: true };
  const result = validateBody(
    { page: { type: 'integer' }, tag: { type: 'string', default: 'x' } },
    source
  );

  suite.deepEqual(source, { page: '3', keep: true }, 'The source was mutated');
  suite.deepEqual(result, { page: 3, keep: true, tag: 'x' }, 'Unexpected validated copy');
});

suite.section('The trusted proxies');

const trusted = await serve(0, {
  security: {
    rateLimit: { max: 1, windowSecs: 60 },
    trustProxy: '127.0.0.1'
  },
  'GET /': () => ({ ok: true })
});

await suite.test('A trusted proxy can describe the client', async () => {
  const first = await request(`${trusted.url}/`, { headers: { 'x-forwarded-for': '1.2.3.4' } });
  const second = await request(`${trusted.url}/`, { headers: { 'x-forwarded-for': '5.6.7.8' } });
  const third = await request(`${trusted.url}/`, { headers: { 'x-forwarded-for': '1.2.3.4' } });

  suite.equal(first.status, 200, 'Unexpected status');
  suite.equal(second.status, 200, 'The second client shared the quota');
  suite.equal(third.status, 429, 'The quota was not applied');
});

const untrusted = await serve(0, {
  security: { rateLimit: { max: 1, windowSecs: 60 } },
  'GET /': () => ({ ok: true })
});

await suite.test('An untrusted header does not change the identity', async () => {
  const first = await request(`${untrusted.url}/`, { headers: { 'x-forwarded-for': '1.2.3.4' } });
  const second = await request(`${untrusted.url}/`, { headers: { 'x-forwarded-for': '5.6.7.8' } });

  suite.equal(first.status, 200, 'Unexpected status');
  suite.equal(second.status, 429, 'A spoofed header bypassed the quota');
});

await suite.test('An invalid trustProxy entry is rejected', async () => {
  await suite.throws(
    () => serve(0, { security: { trustProxy: 'not-an-ip' } }),
    'The invalid proxy was accepted'
  );
});

await suite.test('An invalid TLS roots policy is rejected', async () => {
  await suite.throws(
    () => serve(0, { security: { tls: { roots: 'everything' } } }),
    TypeError,
    'The invalid policy was accepted'
  );
});

fs.rmSync(staticDir, { recursive: true, force: true });

suite.finish();
