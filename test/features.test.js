import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Suite, request, postJson, startUpstream } from './helpers.js';

const suite = new Suite('Extensions');
const { serve, App, validateBody } = await import('../dist/index.js');

const cleanDirs = [];

function makeTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rupress-tree-'));
  cleanDirs.push(dir);

  for (const [relative, content] of Object.entries(files)) {
    writeFixture(dir, relative, content);
  }

  return dir;
}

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

suite.section('The clean URLs and the MIME types');

const cleanDir = makeTree({
  'index.html': 'HOME',
  'about.html': 'ABOUT',
  'page.html': 'PAGE',
  'docs/index.html': 'DOCS',
  'manifest.webmanifest': '{"name":"Rupress"}',
  'captions.vtt': 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello',
  'stream.m3u8': '#EXTM3U\n#EXT-X-VERSION:3',
  '.env': 'SECRET=1'
});

const defaultCleanServer = await serve(0, { static: cleanDir });

await suite.test('Clean URLs are disabled by default', async () => {
  const html = await request(`${defaultCleanServer.url}/about.html`);
  suite.equal(html.status, 200, 'The HTML file was not served');
  suite.equal(html.text, 'ABOUT', 'Unexpected body');

  const clean = await request(`${defaultCleanServer.url}/about`);
  suite.equal(clean.status, 404, 'The clean URL was served by default');
});

await defaultCleanServer.close(5000);

const cleanServer = await serve(0, { static: cleanDir, cleanUrls: true, cors: true });

await suite.test('An extensionless path serves the matching .html file', async () => {
  const response = await request(`${cleanServer.url}/about`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.text, 'ABOUT', 'Unexpected body');
});

await suite.test('An .html file redirects to its clean URL', async () => {
  const response = await request(`${cleanServer.url}/about.html`);
  suite.equal(response.status, 301, 'Unexpected status');
  suite.equal(response.headers.get('location'), '/about', 'Unexpected location');
  suite.equal(response.text, '', 'The redirect carries a body');
});

await suite.test('The query string is preserved by the redirect', async () => {
  const response = await request(`${cleanServer.url}/about.html?ref=nav&x=1`);
  suite.equal(response.status, 301, 'Unexpected status');
  suite.equal(response.headers.get('location'), '/about?ref=nav&x=1', 'Unexpected location');
});

await suite.test('index.html redirects to the directory URL', async () => {
  const root = await request(`${cleanServer.url}/index.html`);
  suite.equal(root.status, 301, 'Unexpected status');
  suite.equal(root.headers.get('location'), '/', 'Unexpected location');

  const docs = await request(`${cleanServer.url}/docs/index.html`);
  suite.equal(docs.status, 301, 'Unexpected status');
  suite.equal(docs.headers.get('location'), '/docs', 'Unexpected location');

  const directory = await request(`${cleanServer.url}/docs`);
  suite.equal(directory.status, 200, 'Unexpected status');
  suite.equal(directory.text, 'DOCS', 'Unexpected body');
});

await suite.test('A HEAD request receives the redirect without a body', async () => {
  const response = await request(`${cleanServer.url}/about.html`, { method: 'HEAD' });
  suite.equal(response.status, 301, 'Unexpected status');
  suite.equal(response.headers.get('location'), '/about', 'Unexpected location');
  suite.equal(response.text, '', 'The HEAD redirect carries a body');
});

await suite.test('Only existing files redirect and other methods keep the 404', async () => {
  const missingHtml = await request(`${cleanServer.url}/missing.html`);
  suite.equal(missingHtml.status, 404, 'A missing file redirected');
  suite.equal(missingHtml.headers.get('location'), null, 'A missing file set a location');

  const missing = await request(`${cleanServer.url}/missing`);
  suite.equal(missing.status, 404, 'A missing clean URL answered');

  const post = await request(`${cleanServer.url}/about.html`, { method: 'POST' });
  suite.equal(post.status, 404, 'A POST request redirected');
  suite.equal(post.headers.get('location'), null, 'A POST request set a location');
});

await suite.test('The redirects carry the CORS and security headers', async () => {
  const response = await request(`${cleanServer.url}/about.html`, {
    headers: { origin: 'https://client.test' }
  });

  suite.equal(response.status, 301, 'Unexpected status');
  suite.equal(response.headers.get('location'), '/about', 'Unexpected location');
  suite.equal(response.headers.get('access-control-allow-origin'), '*', 'CORS is missing');
  suite.equal(response.headers.get('x-content-type-options'), 'nosniff', 'Security header is missing');
  suite.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN', 'Frame option is missing');
});

await suite.test('Clean URLs still protect the dotfiles and the traversal', async () => {
  for (const pathname of ['/.env', '/%2eenv', '/..%2fsecret.html', '/%2e%2e/secret.html']) {
    const response = await request(`${cleanServer.url}${pathname}`);
    suite.equal(response.status, 404, `Unexpected status for ${pathname}`);
    suite.assert(!response.text.includes('SECRET'), `The file leaked at ${pathname}`);
  }
});

await suite.test('The manifest, captions and HLS playlist have MIME types', async () => {
  const manifest = await request(`${cleanServer.url}/manifest.webmanifest`);
  suite.equal(manifest.status, 200, 'Unexpected status for the manifest');
  suite.equal(manifest.headers.get('content-type'), 'application/manifest+json', 'Unexpected manifest type');

  const captions = await request(`${cleanServer.url}/captions.vtt`);
  suite.equal(captions.status, 200, 'Unexpected status for the captions');
  suite.equal(captions.headers.get('content-type'), 'text/vtt; charset=utf-8', 'Unexpected captions type');

  const playlist = await request(`${cleanServer.url}/stream.m3u8`);
  suite.equal(playlist.status, 200, 'Unexpected status for the playlist');
  suite.equal(
    playlist.headers.get('content-type'),
    'application/vnd.apple.mpegurl',
    'Unexpected playlist type'
  );
});

await cleanServer.close(5000);

await suite.test('The App enables clean URLs with cleanUrls()', async () => {
  const app = new App();
  const chained = app.static('/', cleanDir).cleanUrls(true);
  suite.assert(chained === app, 'cleanUrls() did not return the instance');

  const port = await app.listen(0, '127.0.0.1');

  try {
    const redirect = await request(`http://127.0.0.1:${port}/about.html`);
    suite.equal(redirect.status, 301, 'Unexpected status');
    suite.equal(redirect.headers.get('location'), '/about', 'Unexpected location');

    const clean = await request(`http://127.0.0.1:${port}/about`);
    suite.equal(clean.status, 200, 'Unexpected status');
    suite.equal(clean.text, 'ABOUT', 'Unexpected body');
  } finally {
    await app.close(5000);
  }
});

suite.section('The per-mount clean URLs');

const perMountCleanDir = makeTree({
  'root/index.html': 'ROOT INDEX',
  'root/page.html': 'ROOT PAGE',
  'app/index.html': 'APP INDEX',
  'app/about.html': 'APP ABOUT',
  'docs/index.html': 'DOCS INDEX',
  'docs/guide.html': 'DOCS GUIDE'
});

const perMountClean = await serve(0, {
  static: {
    '/': path.join(perMountCleanDir, 'root'),
    '/app': { dir: path.join(perMountCleanDir, 'app'), cleanUrls: true },
    '/docs': { dir: path.join(perMountCleanDir, 'docs'), cleanUrls: false }
  },
  cleanUrls: true
});

await suite.test('A mount inherits the global clean URLs setting', async () => {
  const redirect = await request(`${perMountClean.url}/page.html`);
  suite.equal(redirect.status, 301, 'Unexpected status');
  suite.equal(redirect.headers.get('location'), '/page', 'Unexpected location');

  const page = await request(`${perMountClean.url}/page`);
  suite.equal(page.status, 200, 'Unexpected status');
  suite.equal(page.text, 'ROOT PAGE', 'Unexpected body');
});

await suite.test('A mount can enable clean URLs for its own paths', async () => {
  const redirect = await request(`${perMountClean.url}/app/about.html`);
  suite.equal(redirect.status, 301, 'Unexpected status');
  suite.equal(redirect.headers.get('location'), '/app/about', 'Unexpected location');

  const about = await request(`${perMountClean.url}/app/about`);
  suite.equal(about.status, 200, 'Unexpected status');
  suite.equal(about.text, 'APP ABOUT', 'Unexpected body');

  const index = await request(`${perMountClean.url}/app/index.html`);
  suite.equal(index.status, 301, 'Unexpected status');
  suite.equal(index.headers.get('location'), '/app', 'Unexpected location');
});

await suite.test('A mount can disable clean URLs over a global true', async () => {
  const html = await request(`${perMountClean.url}/docs/guide.html`);
  suite.equal(html.status, 200, 'Unexpected status');
  suite.equal(html.headers.get('location'), null, 'The disabled mount redirected');
  suite.equal(html.text, 'DOCS GUIDE', 'Unexpected body');

  const clean = await request(`${perMountClean.url}/docs/guide`);
  suite.equal(clean.status, 404, 'The clean URL of the disabled mount was served');
});

await perMountClean.close(5000);

suite.section('The static mounts');

const mountsTree = makeTree({
  'root/index.html': 'ROOT INDEX',
  'root/apple': 'APPLE ROOT',
  'root/asset.txt': 'ROOT ASSET',
  'app/index.html': 'APP INDEX',
  'app/page.html': 'APP PAGE',
  'app/assets/app.js': 'APP ASSET',
  'admin/index.html': 'ADMIN INDEX',
  'docs/index.html': 'DOCS INDEX',
  'docs/guide.html': 'DOCS GUIDE'
});

const mountedServer = await serve(0, {
  static: {
    '/app': path.join(mountsTree, 'app'),
    '/app/admin': path.join(mountsTree, 'admin'),
    'docs/': { dir: path.join(mountsTree, 'docs') },
    '/': path.join(mountsTree, 'root')
  },
  spa: true
});

await suite.test('Each mount serves its files under its prefix', async () => {
  const root = await request(`${mountedServer.url}/`);
  suite.equal(root.status, 200, 'Unexpected root status');
  suite.equal(root.text, 'ROOT INDEX', 'Unexpected root body');

  const appIndex = await request(`${mountedServer.url}/app`);
  suite.equal(appIndex.status, 200, 'Unexpected app status');
  suite.equal(appIndex.text, 'APP INDEX', 'Unexpected app body');

  const slash = await request(`${mountedServer.url}/app/`);
  suite.equal(slash.status, 200, 'Unexpected trailing slash status');
  suite.equal(slash.text, 'APP INDEX', 'Unexpected trailing slash body');

  const page = await request(`${mountedServer.url}/app/page.html`);
  suite.equal(page.status, 200, 'Unexpected page status');
  suite.equal(page.text, 'APP PAGE', 'Unexpected page body');

  const asset = await request(`${mountedServer.url}/app/assets/app.js`);
  suite.equal(asset.status, 200, 'Unexpected asset status');
  suite.equal(asset.text, 'APP ASSET', 'Unexpected asset body');

  const docs = await request(`${mountedServer.url}/docs`);
  suite.equal(docs.status, 200, 'The trailing slash of the prefix was not normalized');
  suite.equal(docs.text, 'DOCS INDEX', 'Unexpected docs body');

  const guide = await request(`${mountedServer.url}/docs/guide.html`);
  suite.equal(guide.text, 'DOCS GUIDE', 'Unexpected guide body');
});

await suite.test('The longest matching prefix wins regardless of the order', async () => {
  const admin = await request(`${mountedServer.url}/app/admin`);
  suite.equal(admin.status, 200, 'Unexpected admin status');
  suite.equal(admin.text, 'ADMIN INDEX', 'Unexpected admin body');

  const adminSlash = await request(`${mountedServer.url}/app/admin/`);
  suite.equal(adminSlash.text, 'ADMIN INDEX', 'Unexpected admin body with slash');
});

await suite.test('A prefix only matches on a segment boundary', async () => {
  const apple = await request(`${mountedServer.url}/apple`);
  suite.equal(apple.status, 200, 'Unexpected apple status');
  suite.equal(apple.text, 'APPLE ROOT', 'The /app mount captured a sibling path');

  const appxyz = await request(`${mountedServer.url}/appxyz`);
  suite.equal(appxyz.status, 200, 'Unexpected appxyz status');
  suite.equal(appxyz.text, 'ROOT INDEX', 'The root SPA did not answer appxyz');
});

await suite.test('A nested mount without spa does not fall into another SPA', async () => {
  for (const pathname of ['/app/missing', '/app/admin/missing', '/docs/missing']) {
    const response = await request(`${mountedServer.url}${pathname}`);
    suite.equal(response.status, 404, `Unexpected status for ${pathname}`);
    suite.assert(!response.text.includes('INDEX'), `Another entry point answered ${pathname}`);
  }

  const rootMissing = await request(`${mountedServer.url}/missing`);
  suite.equal(rootMissing.status, 200, 'The global SPA did not answer');
  suite.equal(rootMissing.text, 'ROOT INDEX', 'Unexpected SPA body');
});

await mountedServer.close(5000);

const explicitSpaTree = makeTree({
  'root/index.html': 'ROOT SPA',
  'app/index.html': 'APP SPA',
  'app/client.html': 'APP CLIENT',
  'app/plain.html': 'APP PLAIN',
  'docs/index.html': 'DOCS SPA',
  'custom/index.html': 'CUSTOM INDEX',
  'custom/shell.html': 'CUSTOM SHELL'
});

const explicitSpaServer = await serve(0, {
  static: {
    '/': { dir: path.join(explicitSpaTree, 'root'), spa: true },
    '/app': { dir: path.join(explicitSpaTree, 'app'), spa: true },
    '/docs': { dir: path.join(explicitSpaTree, 'docs'), spa: false },
    '/custom': { dir: path.join(explicitSpaTree, 'custom'), spa: 'shell.html' }
  }
});

await suite.test('Each mount has its own SPA entry point', async () => {
  const root = await request(`${explicitSpaServer.url}/unknown`);
  suite.equal(root.status, 200, 'Unexpected root SPA status');
  suite.equal(root.text, 'ROOT SPA', 'Unexpected root SPA body');

  const app = await request(`${explicitSpaServer.url}/app/unknown/route`);
  suite.equal(app.status, 200, 'Unexpected app SPA status');
  suite.equal(app.text, 'APP SPA', 'Unexpected app SPA body');

  const other = await request(`${explicitSpaServer.url}/other`);
  suite.equal(other.text, 'ROOT SPA', 'An unmounted path did not reach the root SPA');
});

await suite.test('A mount can disable the SPA fallback', async () => {
  const response = await request(`${explicitSpaServer.url}/docs/unknown`);
  suite.equal(response.status, 404, 'The disabled mount served an entry point');
  suite.assert(!response.text.includes('DOCS SPA'), 'The docs entry point answered');
});

await suite.test('A mount can serve a custom SPA entry point', async () => {
  const response = await request(`${explicitSpaServer.url}/custom/client/route`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.text, 'CUSTOM SHELL', 'Unexpected custom entry point');
});

await suite.test('The root mount can disable the global SPA fallback', async () => {
  const server = await serve(0, {
    static: {
      '/': { dir: path.join(explicitSpaTree, 'root'), spa: false },
      '/app': { dir: path.join(explicitSpaTree, 'app'), spa: true }
    },
    spa: true
  });

  try {
    const rootMissing = await request(`${server.url}/missing`);
    suite.equal(rootMissing.status, 404, 'The disabled root served the global SPA');

    const appMissing = await request(`${server.url}/app/missing`);
    suite.equal(appMissing.status, 200, 'The app mount did not serve its SPA');
    suite.equal(appMissing.text, 'APP SPA', 'Unexpected app SPA body');
  } finally {
    await server.close(5000);
  }
});

await explicitSpaServer.close(5000);

await suite.test('The App registers mounts with their own options', async () => {
  const app = new App();
  app.static('/', path.join(explicitSpaTree, 'root'), { spa: false });
  app.static('/app', path.join(explicitSpaTree, 'app'), { spa: true, cleanUrls: true });

  const port = await app.listen(0, '127.0.0.1');

  try {
    const missing = await request(`http://127.0.0.1:${port}/missing`);
    suite.equal(missing.status, 404, 'The root mount served a fallback');

    const appMissing = await request(`http://127.0.0.1:${port}/app/missing`);
    suite.equal(appMissing.status, 200, 'The app mount did not serve its SPA');
    suite.equal(appMissing.text, 'APP SPA', 'Unexpected app SPA body');

    const clean = await request(`http://127.0.0.1:${port}/app/plain`);
    suite.equal(clean.status, 200, 'The mount clean URL was not served');
    suite.equal(clean.text, 'APP PLAIN', 'Unexpected clean URL body');

    const redirect = await request(`http://127.0.0.1:${port}/app/plain.html`);
    suite.equal(redirect.status, 301, 'Unexpected redirect status');
    suite.equal(redirect.headers.get('location'), '/app/plain', 'Unexpected redirect location');
  } finally {
    await app.close(5000);
  }
});

await suite.test('The static files take precedence over the proxy and the proxy over the SPA', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ upstream: req.url }));
  });

  const mixed = await serve(0, {
    static: {
      '/app': { dir: path.join(mountsTree, 'app'), spa: true },
      '/': path.join(mountsTree, 'root')
    },
    proxy: { '/app': upstream.origin }
  });

  try {
    const file = await request(`${mixed.url}/app/page.html`);
    suite.equal(file.status, 200, 'Unexpected file status');
    suite.equal(file.text, 'APP PAGE', 'The proxy answered instead of the static file');

    const proxied = await request(`${mixed.url}/app/missing`);
    suite.equal(proxied.status, 200, 'Unexpected proxy status');
    suite.equal(proxied.json.upstream, '/app/missing', 'The proxy did not answer before the SPA');
  } finally {
    await mixed.close(5000);
    await upstream.close();
  }
});

for (const dir of cleanDirs) {
  fs.rmSync(dir, { recursive: true, force: true });
}

fs.rmSync(staticDir, { recursive: true, force: true });

suite.finish();
