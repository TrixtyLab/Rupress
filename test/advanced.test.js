import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Suite,
  request,
  postJson,
  startUpstream,
  buildJwt,
  now
} from './helpers.js';

const suite = new Suite('Advanced features');
const {
  serve,
  App,
  group,
  validateBody,
  validateRequest,
  collectFields,
  HttpError
} = await import('../dist/index.js');

const testDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(testDir, '..');
const tempDirs = [];
const runningServers = [];

function makeTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(dir, relative, content) {
  const target = path.join(dir, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function httpRequest(port, requestPath, options = {}) {
  const { method = 'GET', headers = {}, body } = options;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method,
        headers: { connection: 'close', ...headers },
        agent: false
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer,
            text: buffer.toString('utf8')
          });
        });
      }
    );

    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function signJwt(header, payload, key, options = {}) {
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const alg = header.alg;
  let signature;

  if (alg === 'RS256') {
    signature = crypto.sign('RSA-SHA256', Buffer.from(data), key);
  } else if (alg === 'ES256') {
    signature = crypto.sign('sha256', Buffer.from(data), {
      key,
      dsaEncoding: options.dsaEncoding || 'ieee-p1363'
    });
  } else if (alg === 'HS256') {
    signature = crypto.createHmac('sha256', key).update(data).digest();
  } else {
    throw new Error(`Unsupported test algorithm ${alg}`);
  }

  return `${data}.${signature.toString('base64url')}`;
}

function assertValidationError(error, expectedField) {
  suite.assert(error instanceof HttpError, 'Expected an HttpError');
  suite.equal(error.status, 422, 'Unexpected validation status');
  suite.equal(error.details?.field, expectedField, 'Unexpected error field');
}

suite.section('Array items and uniqueItems validation');

await suite.test('items validates each element and coerces its type', () => {
  const schema = {
    nums: { type: 'array', items: { type: 'integer' } },
    tags: { type: 'array', items: { type: 'string', minLength: 2 } }
  };
  const body = { nums: ['1', 2, '3'], tags: ['ab', 'cd'] };
  const result = validateBody(schema, body);

  suite.deepEqual(result, { nums: [1, 2, 3], tags: ['ab', 'cd'] }, 'Unexpected validated body');
  suite.deepEqual(body, { nums: ['1', 2, '3'], tags: ['ab', 'cd'] }, 'The input was mutated');
  suite.assert(result !== body && result.nums !== body.nums, 'The result shares arrays with the input');
  suite.equal(collectFields(schema).length, 2, 'Unexpected number of collected fields');
});

await suite.test('item errors carry the indexed field path', async () => {
  const schema = {
    tags: { type: 'array', items: { type: 'string', minLength: 2 } }
  };

  const error = await suite.throws(
    () => validateBody(schema, { tags: ['ok', 'x'] }),
    HttpError,
    'The invalid item was accepted'
  );

  assertValidationError(error, 'tags.1');
  suite.assert(error.message.includes('tags.1'), `Unexpected message: ${error.message}`);
});

await suite.test('item defaults and required items are applied', () => {
  const withDefault = validateBody(
    { nums: { type: 'array', items: { type: 'integer', default: 7 } } },
    { nums: [1, undefined, null, ''] }
  );
  suite.deepEqual(withDefault, { nums: [1, 7, 7, 7] }, 'Unexpected defaults');

  let thrown = null;
  try {
    validateBody(
      { list: { type: 'array', items: { type: 'string', required: true } } },
      { list: ['a', ''] }
    );
  } catch (error) {
    thrown = error;
  }
  assertValidationError(thrown, 'list.1');
  suite.equal(thrown.details.reason, 'required', 'Unexpected reason');
});

await suite.test('uniqueItems compares primitives and nested objects deeply', async () => {
  const objectSchema = {
    items: { type: 'array', items: { type: 'object' }, uniqueItems: true }
  };

  const error = await suite.throws(
    () => validateBody(objectSchema, { items: [{ a: 1, b: { c: 2 } }, { b: { c: 2 }, a: 1 }] }),
    HttpError,
    'Duplicate objects were accepted'
  );
  assertValidationError(error, 'items');
  suite.equal(error.details.reason, 'uniqueItems', 'Unexpected reason');

  suite.deepEqual(
    validateBody(objectSchema, { items: [{ a: 1 }, { b: 1 }, { c: 1 }] }).items,
    [{ a: 1 }, { b: 1 }, { c: 1 }],
    'Distinct items were rejected'
  );

  const primitiveSchema = {
    nums: { type: 'array', items: { type: 'integer' }, uniqueItems: true }
  };
  await suite.throws(
    () => validateBody(primitiveSchema, { nums: [1, 2, 1] }),
    HttpError,
    'Duplicate primitives were accepted'
  );
  suite.deepEqual(
    validateBody(primitiveSchema, { nums: [1, 2, 3] }),
    { nums: [1, 2, 3] },
    'Unique primitives were rejected'
  );
});

await suite.test('validateRequest coerces and applies defaults without mutating the sources', () => {
  const schemas = {
    fields: { rows: { type: 'array', items: { type: 'integer' } } },
    query: {
      page: { type: 'integer', default: 1 },
      active: { type: 'boolean' }
    },
    params: { id: { type: 'integer', required: true } }
  };
  const sources = {
    body: { rows: ['1', '2'] },
    query: { active: 'true' },
    params: { id: '42' }
  };
  const snapshot = JSON.parse(JSON.stringify(sources));
  const validated = validateRequest(schemas, sources);

  suite.deepEqual(validated.body, { rows: [1, 2] }, 'Unexpected body');
  suite.deepEqual(validated.query, { active: true, page: 1 }, 'Unexpected query');
  suite.deepEqual(validated.params, { id: 42 }, 'Unexpected params');
  suite.deepEqual(sources, snapshot, 'The sources were mutated');
  suite.assert(validated.body !== sources.body, 'The body was reused');
});

await suite.test('validateBody does not mutate frozen input objects', () => {
  const body = { profile: {} };
  Object.freeze(body.profile);
  Object.freeze(body);
  const result = validateBody(
    { profile: { age: { type: 'integer', default: 20 } } },
    body
  );
  suite.deepEqual(result, { profile: { age: 20 } }, 'Unexpected validated body');
  suite.deepEqual(body, { profile: {} }, 'The frozen input was mutated');
});

await suite.test('collectErrors reports item, array and field errors together', async () => {
  const schema = {
    tags: {
      type: 'array',
      items: { type: 'string', minLength: 2 },
      uniqueItems: true
    },
    email: { type: 'email', required: true }
  };

  const error = await suite.throws(
    () => validateBody(schema, { tags: ['ok', 'x', 'ok'], email: 'not-an-email' }, {
      collectErrors: true
    }),
    HttpError,
    'Invalid payload was accepted'
  );

  suite.equal(error.message, 'The request does not match the expected schema.', 'Unexpected message');
  const fields = error.details.errors.map((entry) => entry.field);
  suite.assert(fields.includes('tags.1'), `Missing indexed item error: ${fields}`);
  suite.assert(fields.includes('tags'), `Missing uniqueItems error: ${fields}`);
  suite.assert(fields.includes('email'), `Missing email error: ${fields}`);
  suite.equal(error.details.errors.length, 3, 'Unexpected number of collected errors');
});

await suite.test('Invalid array schemas are rejected at startup', async () => {
  await suite.throws(
    () => validateBody({ x: { type: 'string', items: { type: 'string' } } }, {}),
    TypeError,
    'items without array type was accepted'
  );
  await suite.throws(
    () => validateBody({ x: { type: 'string', uniqueItems: true } }, {}),
    TypeError,
    'uniqueItems without array type was accepted'
  );
  await suite.throws(
    () => validateBody({ x: { type: 'array', uniqueItems: 'yes' } }, {}),
    TypeError,
    'Non-boolean uniqueItems was accepted'
  );
  await suite.throws(
    () => validateBody({ x: { type: 'array', items: [] } }, {}),
    TypeError,
    'Array items definition was accepted'
  );
  await suite.throws(
    () => validateBody({ x: { type: 'array', items: { type: 'string', bogus: 1 } } }, {}),
    TypeError,
    'Unknown item option was accepted'
  );
  await suite.throws(
    () => serve(0, {
      '/x': {
        fields: { tags: { type: 'string', items: { type: 'string' } } },
        POST: () => ({})
      }
    }),
    TypeError,
    'serve accepted an invalid array schema'
  );
});

suite.section('IP allow and deny rules');

await suite.test('deny rules take precedence over allow rules', async () => {
  const server = await serve(0, {
    security: {
      rateLimit: false,
      allowIps: '127.0.0.1',
      denyIps: ['127.0.0.1']
    },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(server);

  const response = await request(`${server.url}/ok`);
  suite.equal(response.status, 403, 'The denied IP was accepted');
  suite.equal(response.headers.get('content-type'), 'application/json', 'Unexpected content type');
  suite.equal(response.json.error, 'Forbidden', 'Unexpected error title');
  suite.equal(response.json.status, 403, 'Unexpected status in envelope');
  suite.assert(
    response.json.message.includes('not allowed'),
    `Unexpected message: ${response.json.message}`
  );
  suite.equal(response.json.path, '/ok', 'Unexpected path in envelope');
  suite.assert(typeof response.json.timestamp === 'string', 'The envelope lacks a timestamp');
});

await suite.test('allowIps restricts access and an empty list imposes no restriction', async () => {
  const denied = await serve(0, {
    security: { rateLimit: false, allowIps: ['10.0.0.0/8'] },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(denied);

  const blocked = await request(`${denied.url}/ok`);
  suite.equal(blocked.status, 403, 'The IP outside the allow list was accepted');

  const allowed = await serve(0, {
    security: { rateLimit: false, allowIps: ['127.0.0.0/8'] },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(allowed);

  const ok = await request(`${allowed.url}/ok`);
  suite.equal(ok.status, 200, 'The allowed IP was rejected');
  suite.deepEqual(ok.json, { ok: true }, 'Unexpected body');

  const empty = await serve(0, {
    security: { rateLimit: false, allowIps: [] },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(empty);

  suite.equal((await request(`${empty.url}/ok`)).status, 200, 'Empty allowIps restricted access');
});

await suite.test('The real client IP is resolved through trusted proxies', async () => {
  const server = await serve(0, {
    security: {
      rateLimit: false,
      trustProxy: '127.0.0.1',
      allowIps: ['203.0.113.0/24']
    },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(server);

  const direct = await request(`${server.url}/ok`);
  suite.equal(direct.status, 403, 'The untrusted client address was accepted');

  const trusted = await request(`${server.url}/ok`, {
    headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.5' }
  });
  suite.equal(trusted.status, 200, 'The trusted forwarded address was rejected');

  const spoofed = await request(`${server.url}/ok`, {
    headers: { 'x-forwarded-for': '203.0.113.5, 198.51.100.7' }
  });
  suite.equal(spoofed.status, 403, 'A spoofed left-most address was trusted');

  const untrustedProxy = await serve(0, {
    security: { rateLimit: false, allowIps: ['203.0.113.0/24'] },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(untrustedProxy);

  const ignored = await request(`${untrustedProxy.url}/ok`, {
    headers: { 'x-forwarded-for': '203.0.113.5' }
  });
  suite.equal(ignored.status, 403, 'X-Forwarded-For was trusted without trustProxy');
});

await suite.test('A 403 covers routes, static, proxy, SPA and notFound without side effects', async () => {
  const staticDir = makeTemp('rupress-ip-static-');
  writeFixture(staticDir, 'file.txt', 'STATIC CONTENT');
  writeFixture(staticDir, 'index.html', '<html>SPA</html>');

  let upstreamHits = 0;
  let notFoundHits = 0;
  const upstream = await startUpstream((req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ upstream: true }));
  });

  const server = await serve(0, {
    security: { rateLimit: false, denyIps: '127.0.0.1' },
    static: staticDir,
    proxy: { '/proxy': upstream.origin },
    notFound: () => {
      notFoundHits += 1;
      return { notFound: true };
    },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(server);

  for (const [label, requestPath] of [
    ['route', '/ok'],
    ['static', '/file.txt'],
    ['proxy', '/proxy/users'],
    ['unmatched', '/missing']
  ]) {
    const response = await request(`${server.url}${requestPath}`);
    suite.equal(response.status, 403, `The ${label} request was not rejected`);
    suite.equal(response.json?.error, 'Forbidden', `Unexpected ${label} envelope`);
    suite.equal(response.json?.path, requestPath, `Unexpected ${label} path`);
    suite.assert(response.text.includes('Forbidden'), `Unexpected ${label} body`);
  }

  suite.equal(upstreamHits, 0, 'The proxy forwarded a denied request');
  suite.equal(notFoundHits, 0, 'The notFound handler ran for a denied request');

  const spaServer = await serve(0, {
    security: { rateLimit: false, denyIps: ['127.0.0.1'] },
    static: staticDir,
    spa: true
  });
  runningServers.push(spaServer);

  const spaResponse = await request(`${spaServer.url}/client/route`);
  suite.equal(spaResponse.status, 403, 'The SPA fallback was served to a denied IP');
  suite.equal(spaResponse.json.error, 'Forbidden', 'Unexpected SPA envelope');

  await upstream.close();
});

await suite.test('Invalid IP rules are rejected at startup', async () => {
  await suite.throws(
    () => serve(0, { security: { allowIps: 123 }, '/ok': () => ({}) }),
    TypeError,
    'A numeric allowIps was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { denyIps: ['127.0.0.1', 42] }, '/ok': () => ({}) }),
    TypeError,
    'A non-string deny rule was accepted'
  );

  const invalidAllow = await suite.throws(
    () => serve(0, { security: { allowIps: 'not-an-ip' }, '/ok': () => ({}) }),
    Error,
    'An invalid allowIps entry was accepted'
  );
  suite.assert(
    invalidAllow.message.includes('security.allowIps'),
    `Unexpected allowIps error: ${invalidAllow.message}`
  );

  const invalidDeny = await suite.throws(
    () => serve(0, { security: { denyIps: ['999.999.0.0/8'] }, '/ok': () => ({}) }),
    Error,
    'An invalid denyIps entry was accepted'
  );
  suite.assert(
    invalidDeny.message.includes('security.denyIps'),
    `Unexpected denyIps error: ${invalidDeny.message}`
  );
});

suite.section('Configurable browser security headers');

function headerSnapshot(response) {
  return {
    csp: response.headers.get('content-security-policy'),
    hsts: response.headers.get('strict-transport-security'),
    frame: response.headers.get('x-frame-options'),
    referrer: response.headers.get('referrer-policy'),
    contentType: response.headers.get('x-content-type-options'),
    xss: response.headers.get('x-xss-protection')
  };
}

const DEFAULT_HEADER_SNAPSHOT = {
  csp: null,
  hsts: null,
  frame: 'SAMEORIGIN',
  referrer: 'strict-origin-when-cross-origin',
  contentType: 'nosniff',
  xss: '0'
};

await suite.test('Omitted headers and headers: true keep the defaults', async () => {
  const staticDir = makeTemp('rupress-headers-static-');
  writeFixture(staticDir, 'app.js', 'console.log(1);');

  for (const security of [{ rateLimit: false }, { rateLimit: false, headers: true }]) {
    const server = await serve(0, {
      security,
      static: staticDir,
      '/ok': () => ({ ok: true })
    });
    runningServers.push(server);

    for (const requestPath of ['/ok', '/app.js', '/missing']) {
      const response = await request(`${server.url}${requestPath}`);
      suite.deepEqual(
        headerSnapshot(response),
        DEFAULT_HEADER_SNAPSHOT,
        `Unexpected headers for ${requestPath}`
      );
    }
  }
});

await suite.test('headers: false disables every security header including 403 and 404', async () => {
  const staticDir = makeTemp('rupress-headers-off-');
  writeFixture(staticDir, 'file.txt', 'FILE');

  const server = await serve(0, {
    security: { rateLimit: false, headers: false },
    static: staticDir,
    '/ok': () => ({ ok: true })
  });
  runningServers.push(server);

  for (const requestPath of ['/ok', '/file.txt', '/missing']) {
    const response = await request(`${server.url}${requestPath}`);
    suite.deepEqual(
      headerSnapshot(response),
      { csp: null, hsts: null, frame: null, referrer: null, contentType: null, xss: null },
      `Headers were sent for ${requestPath}`
    );
  }

  const denied = await serve(0, {
    security: { rateLimit: false, headers: false, denyIps: ['127.0.0.1'] },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(denied);

  const forbidden = await request(`${denied.url}/ok`);
  suite.equal(forbidden.status, 403, 'The request was not rejected');
  suite.equal(forbidden.headers.get('x-frame-options'), null, 'Headers were sent on 403');
  suite.equal(forbidden.headers.get('x-content-type-options'), null, 'Headers were sent on 403');
});

await suite.test('Header objects override supplied keys and omit false ones', async () => {
  const staticDir = makeTemp('rupress-headers-override-');
  writeFixture(staticDir, 'page.html', '<html></html>');

  const server = await serve(0, {
    security: {
      rateLimit: false,
      headers: {
        contentSecurityPolicy: "default-src 'self'",
        strictTransportSecurity: 'max-age=31536000',
        frameOptions: 'DENY',
        xXssProtection: false
      }
    },
    static: staticDir,
    '/ok': () => ({ ok: true })
  });
  runningServers.push(server);

  const expected = {
    csp: "default-src 'self'",
    hsts: 'max-age=31536000',
    frame: 'DENY',
    referrer: 'strict-origin-when-cross-origin',
    contentType: 'nosniff',
    xss: null
  };

  for (const requestPath of ['/ok', '/page.html', '/missing']) {
    const response = await request(`${server.url}${requestPath}`);
    suite.deepEqual(headerSnapshot(response), expected, `Unexpected headers on ${requestPath}`);
  }

  const minimal = await serve(0, {
    security: {
      rateLimit: false,
      headers: { referrerPolicy: false, xContentTypeOptions: false }
    },
    '/ok': () => ({ ok: true })
  });
  runningServers.push(minimal);

  const response = await request(`${minimal.url}/ok`);
  suite.deepEqual(
    headerSnapshot(response),
    { ...DEFAULT_HEADER_SNAPSHOT, referrer: null, contentType: null },
    'Unexpected headers for false overrides'
  );
});

await suite.test('App.security accepts header configuration and false', async () => {
  const app = new App();
  app.security({
    rateLimit: false,
    headers: { contentSecurityPolicy: "default-src 'none'" }
  });
  app.get('/ok', () => ({ ok: true }));
  const port = await app.listen(0, '127.0.0.1');
  runningServers.push({ close: () => app.close() });

  const response = await request(`http://127.0.0.1:${port}/ok`);
  suite.equal(headerSnapshot(response).csp, "default-src 'none'", 'Unexpected CSP');
  suite.equal(headerSnapshot(response).frame, 'SAMEORIGIN', 'Unexpected default frame option');
});

await suite.test('Invalid header configuration and values are rejected at startup', async () => {
  await suite.throws(
    () => serve(0, { security: { headers: 'all' }, '/ok': () => ({}) }),
    TypeError,
    'A string headers option was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { headers: [] }, '/ok': () => ({}) }),
    TypeError,
    'An array headers option was accepted'
  );
  const unknown = await suite.throws(
    () => serve(0, { security: { headers: { xPoweredBy: 'x' } }, '/ok': () => ({}) }),
    TypeError,
    'An unknown header option was accepted'
  );
  suite.assert(unknown.message.includes('xPoweredBy'), 'The unknown option is not named');

  await suite.throws(
    () => serve(0, { security: { headers: { frameOptions: 42 } }, '/ok': () => ({}) }),
    TypeError,
    'A numeric header value was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { headers: { frameOptions: true } }, '/ok': () => ({}) }),
    TypeError,
    'A boolean true header value was accepted'
  );

  const invalid = await suite.throws(
    () => serve(0, {
      security: { headers: { frameOptions: 'DENY\r\nX-Injected: yes' } },
      '/ok': () => ({})
    }),
    Error,
    'A header value with a newline was accepted'
  );
  suite.assert(
    invalid.message.includes('Invalid value for the security header'),
    `Unexpected header validation error: ${invalid.message}`
  );
});

suite.section('Proxy forwarding headers');

await suite.test('The proxy rebuilds sanitized forwarding headers and strips spoofed ones', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  });

  const server = await serve(0, {
    security: { rateLimit: false },
    proxy: { '/api': upstream.origin }
  });
  runningServers.push(server);

  const response = await httpRequest(server.port, '/api/who?x=1', {
    headers: {
      'x-forwarded-for': '9.9.9.9',
      'x-forwarded-host': 'evil.test',
      'x-forwarded-proto': 'https',
      forwarded: 'for=9.9.9.9; proto=https'
    }
  });
  suite.equal(response.status, 200, 'Unexpected proxy status');
  const echoed = JSON.parse(response.text);

  suite.equal(echoed.url, '/api/who?x=1', 'Unexpected upstream URL');
  suite.equal(echoed.headers['x-forwarded-for'], '127.0.0.1', 'Unexpected X-Forwarded-For');
  suite.equal(
    echoed.headers['x-forwarded-host'],
    `127.0.0.1:${server.port}`,
    'Unexpected X-Forwarded-Host'
  );
  suite.equal(echoed.headers['x-forwarded-proto'], 'http', 'Unexpected X-Forwarded-Proto');
  suite.equal(
    echoed.headers.forwarded,
    `for=127.0.0.1; host="127.0.0.1:${server.port}"; proto=http`,
    'Unexpected Forwarded header'
  );

  await upstream.close();
});

await suite.test('An unsafe Host is omitted from the forwarded headers', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ headers: req.headers }));
  });

  const server = await serve(0, {
    security: { rateLimit: false },
    proxy: { '/api': upstream.origin }
  });
  runningServers.push(server);

  const response = await httpRequest(server.port, '/api/who', {
    headers: { host: 'bad host with spaces' }
  });
  suite.equal(response.status, 200, 'Unexpected proxy status');
  const echoed = JSON.parse(response.text);

  suite.equal(echoed.headers['x-forwarded-host'], undefined, 'An unsafe Host was forwarded');
  suite.equal(echoed.headers['x-forwarded-proto'], 'http', 'Unexpected protocol');
  suite.equal(echoed.headers.forwarded, 'for=127.0.0.1; proto=http', 'Unexpected Forwarded header');

  await upstream.close();
});

await suite.test('proxyHeaders: false keeps only the rebuilt X-Forwarded-For', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ headers: req.headers }));
  });

  const server = await serve(0, {
    security: { rateLimit: false, proxyHeaders: false },
    proxy: { '/api': upstream.origin }
  });
  runningServers.push(server);

  const response = await httpRequest(server.port, '/api/who', {
    headers: {
      'x-forwarded-for': '9.9.9.9',
      'x-forwarded-host': 'evil.test',
      'x-forwarded-proto': 'https',
      forwarded: 'for=9.9.9.9; proto=https'
    }
  });
  const echoed = JSON.parse(response.text);

  suite.equal(echoed.headers['x-forwarded-for'], '127.0.0.1', 'Unexpected X-Forwarded-For');
  suite.equal(echoed.headers['x-forwarded-host'], undefined, 'X-Forwarded-Host was kept');
  suite.equal(echoed.headers['x-forwarded-proto'], undefined, 'X-Forwarded-Proto was kept');
  suite.equal(echoed.headers.forwarded, undefined, 'Forwarded was kept');

  await upstream.close();
});

await suite.test('trustProxy resolves the forwarded client address for proxy headers', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ headers: req.headers }));
  });

  const server = await serve(0, {
    security: { rateLimit: false, trustProxy: '127.0.0.1' },
    proxy: { '/api': upstream.origin }
  });
  runningServers.push(server);

  const response = await httpRequest(server.port, '/api/who', {
    headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.5' }
  });
  const echoed = JSON.parse(response.text);

  suite.equal(echoed.headers['x-forwarded-for'], '203.0.113.5', 'Unexpected resolved address');
  suite.assert(
    echoed.headers.forwarded.startsWith('for=203.0.113.5; host='),
    `Unexpected Forwarded header: ${echoed.headers.forwarded}`
  );

  await upstream.close();
});

await suite.test('proxyHeaders must be a boolean', async () => {
  await suite.throws(
    () => serve(0, { security: { proxyHeaders: 'yes' }, '/ok': () => ({}) }),
    TypeError,
    'A string proxyHeaders was accepted'
  );
});

await suite.test('WebSocket upgrades receive rebuilt forwarding headers', async () => {
  const upgradeSockets = new Set();
  let capturedHeaders = null;
  const wsUpstream = http.createServer();
  wsUpstream.on('upgrade', (req, socket) => {
    capturedHeaders = req.headers;
    upgradeSockets.add(socket);
    socket.on('close', () => upgradeSockets.delete(socket));
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: test\r\n\r\n'
    );
  });
  await new Promise((resolve) => wsUpstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = wsUpstream.address().port;

  const server = await serve(0, {
    security: { rateLimit: false },
    proxy: { '/ws': `http://127.0.0.1:${upstreamPort}` }
  });
  runningServers.push(server);

  await new Promise((resolve, reject) => {
    const socket = net.connect(server.port, '127.0.0.1');
    let received = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Timed out waiting for the upgrade response'));
    }, 4000);

    socket.on('connect', () => {
      socket.write(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nUpgrade: websocket\r\n` +
          'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\nX-Forwarded-For: 9.9.9.9\r\n' +
          'X-Forwarded-Host: evil.test\r\nX-Forwarded-Proto: https\r\n' +
          'Forwarded: for=9.9.9.9\r\n\r\n'
      );
    });
    socket.on('data', (chunk) => {
      received += chunk.toString();
      if (received.includes('101 Switching Protocols')) {
        clearTimeout(timer);
        socket.destroy();
        resolve();
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  suite.assert(capturedHeaders, 'The upstream did not receive the upgrade');
  suite.equal(capturedHeaders['x-forwarded-for'], '127.0.0.1', 'Unexpected X-Forwarded-For');
  suite.equal(
    capturedHeaders['x-forwarded-host'],
    `127.0.0.1:${server.port}`,
    'Unexpected X-Forwarded-Host'
  );
  suite.equal(capturedHeaders['x-forwarded-proto'], 'http', 'Unexpected X-Forwarded-Proto');
  suite.equal(
    capturedHeaders.forwarded,
    `for=127.0.0.1; host="127.0.0.1:${server.port}"; proto=http`,
    'Unexpected Forwarded header'
  );

  for (const socket of upgradeSockets) {
    socket.destroy();
  }
  await new Promise((resolve) => wsUpstream.close(resolve));
});

suite.section('Precompressed static files');

const preDir = makeTemp('rupress-precompressed-');
const preBase = 'The quick brown fox jumps over the lazy dog. '.repeat(120);
writeFixture(preDir, 'compressed.txt', preBase);
const preBrotli = zlib.brotliCompressSync(Buffer.from(preBase));
const preGzip = zlib.gzipSync(Buffer.from(preBase));
writeFixture(preDir, 'compressed.txt.br', preBrotli);
writeFixture(preDir, 'compressed.txt.gz', preGzip);
writeFixture(preDir, 'onlygz.txt', preBase);
writeFixture(preDir, 'onlygz.txt.gz', preGzip);
writeFixture(preDir, 'plain.txt', 'PLAIN CONTENT');
writeFixture(preDir, 'sibling.txt', 'BASE SIBLING CONTENT');
fs.mkdirSync(path.join(preDir, 'sibling.txt.br'));
writeFixture(preDir, 'cap.txt', 'small base file');
writeFixture(preDir, 'cap.txt.br', crypto.randomBytes(200));
writeFixture(preDir, 'range.txt', preBase);
writeFixture(preDir, 'range.txt.br', preBrotli);

const preServer = await serve(0, {
  security: { rateLimit: false },
  static: preDir
});
runningServers.push(preServer);

await suite.test('Precompressed siblings are selected by Accept-Encoding with validators', async () => {
  const identity = await httpRequest(preServer.port, '/compressed.txt');
  suite.equal(identity.status, 200, 'Unexpected identity status');
  suite.equal(identity.text, preBase, 'Unexpected identity body');
  suite.equal(identity.headers['content-encoding'], undefined, 'Unexpected identity encoding');
  suite.assert(identity.headers.vary?.includes('Accept-Encoding'), 'Missing identity Vary');
  suite.assert(/^"[0-9a-f]+-[0-9a-f]+"$/.test(identity.headers.etag), 'Unexpected identity ETag');

  const brotli = await httpRequest(preServer.port, '/compressed.txt', {
    headers: { 'accept-encoding': 'br' }
  });
  suite.equal(brotli.status, 200, 'Unexpected brotli status');
  suite.assert(brotli.buffer.equals(preBrotli), 'The .br bytes were not served verbatim');
  suite.equal(brotli.headers['content-encoding'], 'br', 'Unexpected brotli content-encoding');
  suite.assert(brotli.headers.vary?.includes('Accept-Encoding'), 'Missing brotli Vary');
  suite.assert(/^"[0-9a-f]+-[0-9a-f]+-br"$/.test(brotli.headers.etag), 'Unexpected brotli ETag');
  suite.assert(
    brotli.headers.etag !== identity.headers.etag,
    'The brotli representation reused the identity ETag'
  );

  const gzip = await httpRequest(preServer.port, '/compressed.txt', {
    headers: { 'accept-encoding': 'gzip' }
  });
  suite.equal(gzip.status, 200, 'Unexpected gzip status');
  suite.assert(gzip.buffer.equals(preGzip), 'The .gz bytes were not served verbatim');
  suite.equal(gzip.headers['content-encoding'], 'gzip', 'Unexpected gzip content-encoding');
  suite.assert(/^"[0-9a-f]+-[0-9a-f]+-gzip"$/.test(gzip.headers.etag), 'Unexpected gzip ETag');
  suite.assert(
    gzip.headers.etag !== identity.headers.etag &&
      gzip.headers.etag !== brotli.headers.etag,
    'The gzip representation reused another ETag'
  );

  const plain = await httpRequest(preServer.port, '/plain.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(plain.text, 'PLAIN CONTENT', 'Unexpected plain body');
  suite.equal(plain.headers['content-encoding'], undefined, 'A missing sibling added encoding');
  suite.assert(plain.headers.vary?.includes('Accept-Encoding'), 'Missing Vary on plain file');
});

await suite.test('Accept-Encoding qualities, aliases and wildcards are honored', async () => {
  const cases = [
    ['br;q=0.5, gzip;q=0.9', 'gzip', preGzip],
    ['gzip;q=0.5, br;q=0.9', 'br', preBrotli],
    ['gzip, br', 'br', preBrotli],
    ['*', 'br', preBrotli],
    ['x-gzip', 'gzip', preGzip],
    ['br;q=0, gzip', 'gzip', preGzip],
    ['identity', undefined, Buffer.from(preBase)]
  ];

  for (const [acceptEncoding, expectedEncoding, expectedBody] of cases) {
    const response = await httpRequest(preServer.port, '/compressed.txt', {
      headers: { 'accept-encoding': acceptEncoding }
    });
    suite.equal(response.status, 200, `Unexpected status for ${acceptEncoding}`);
    suite.equal(
      response.headers['content-encoding'],
      expectedEncoding,
      `Unexpected encoding for ${acceptEncoding}`
    );
    suite.assert(
      response.buffer.equals(expectedBody),
      `Unexpected bytes for ${acceptEncoding}`
    );
  }

  const fallback = await httpRequest(preServer.port, '/onlygz.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(fallback.headers['content-encoding'], 'gzip', 'Missing .br did not fall back to gzip');
  suite.assert(fallback.buffer.equals(preGzip), 'Unexpected fallback bytes');
});

await suite.test('Conditional requests and ranges use the chosen representation', async () => {
  const initial = await httpRequest(preServer.port, '/range.txt', {
    headers: { 'accept-encoding': 'br' }
  });
  const brotliTag = initial.headers.etag;
  const identity = await httpRequest(preServer.port, '/range.txt');
  const identityTag = identity.headers.etag;

  const notModified = await httpRequest(preServer.port, '/range.txt', {
    headers: { 'accept-encoding': 'br', 'if-none-match': brotliTag }
  });
  suite.equal(notModified.status, 304, 'Matching brotli ETag did not answer 304');
  suite.equal(notModified.buffer.length, 0, 'The 304 response has a body');
  suite.equal(notModified.headers.etag, brotliTag, 'Unexpected 304 ETag');
  suite.equal(notModified.headers['content-encoding'], 'br', 'Unexpected 304 encoding');
  suite.assert(notModified.headers.vary?.includes('Accept-Encoding'), 'Missing 304 Vary');

  const mismatch = await httpRequest(preServer.port, '/range.txt', {
    headers: { 'accept-encoding': 'br', 'if-none-match': identityTag }
  });
  suite.equal(mismatch.status, 200, 'The identity ETag matched the brotli representation');
  suite.assert(mismatch.buffer.equals(preBrotli), 'Unexpected mismatch body');

  const partial = await httpRequest(preServer.port, '/range.txt', {
    headers: { 'accept-encoding': 'br', range: 'bytes=0-9' }
  });
  suite.equal(partial.status, 206, 'Unexpected partial status');
  suite.equal(
    partial.headers['content-range'],
    `bytes 0-9/${preBrotli.length}`,
    'The range was not applied to the compressed bytes'
  );
  suite.assert(partial.buffer.equals(preBrotli.subarray(0, 10)), 'Unexpected partial body');
  suite.equal(partial.headers.etag, brotliTag, 'Unexpected partial ETag');

  const ifRangeMatch = await httpRequest(preServer.port, '/range.txt', {
    headers: { 'accept-encoding': 'br', range: 'bytes=0-4', 'if-range': brotliTag }
  });
  suite.equal(ifRangeMatch.status, 206, 'A matching If-Range did not serve the range');

  const ifRangeMismatch = await httpRequest(preServer.port, '/range.txt', {
    headers: { 'accept-encoding': 'br', range: 'bytes=0-4', 'if-range': identityTag }
  });
  suite.equal(ifRangeMismatch.status, 200, 'A mismatched If-Range still served a range');
  suite.assert(ifRangeMismatch.buffer.equals(preBrotli), 'Unexpected If-Range mismatch body');

  const unsatisfiable = await httpRequest(preServer.port, '/range.txt', {
    headers: { 'accept-encoding': 'br', range: 'bytes=999999-' }
  });
  suite.equal(unsatisfiable.status, 416, 'Unexpected unsatisfiable range status');
  suite.equal(
    unsatisfiable.headers['content-range'],
    `bytes */${preBrotli.length}`,
    'Unexpected unsatisfied Content-Range'
  );
  suite.assert(unsatisfiable.headers.vary?.includes('Accept-Encoding'), 'Missing 416 Vary');
});

await suite.test('The size cap applies to the chosen precompressed representation', async () => {
  const capServer = await serve(0, {
    security: { rateLimit: false },
    static: preDir,
    staticOptions: { maxBytes: 150 }
  });
  runningServers.push(capServer);

  const identity = await httpRequest(capServer.port, '/cap.txt');
  suite.equal(identity.status, 200, 'The small identity file should fit under the cap');

  const compressed = await httpRequest(capServer.port, '/cap.txt', {
    headers: { 'accept-encoding': 'br' }
  });
  suite.equal(compressed.status, 413, 'The oversized precompressed file was served');
  const payload = JSON.parse(compressed.text);
  suite.equal(payload.status, 413, 'Unexpected error status');
  suite.assert(payload.message.includes('exceeds'), `Unexpected message: ${payload.message}`);
  suite.equal(payload.path, '/cap.txt', 'Unexpected error path');
});

await suite.test('precompressed: false disables sibling lookup and Vary', async () => {
  const server = await serve(0, {
    security: { rateLimit: false },
    static: preDir,
    staticOptions: { precompressed: false }
  });
  runningServers.push(server);

  const response = await httpRequest(server.port, '/compressed.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(response.status, 200, 'Unexpected status');
  suite.equal(response.text, preBase, 'The precompressed sibling was served');
  suite.equal(response.headers['content-encoding'], undefined, 'Unexpected encoding');
  suite.equal(response.headers.vary, undefined, 'Vary was emitted without compression support');
});

await suite.test('Precompressed sibling directories and escaping links are ignored', async () => {
  const directory = await httpRequest(preServer.port, '/sibling.txt', {
    headers: { 'accept-encoding': 'br' }
  });
  suite.equal(directory.status, 200, 'Unexpected status for directory sibling');
  suite.equal(directory.text, 'BASE SIBLING CONTENT', 'The directory was treated as a sibling');
  suite.equal(directory.headers['content-encoding'], undefined, 'Unexpected encoding');

  const outside = makeTemp('rupress-outside-');
  const outsideFile = writeFixture(outside, 'secret.txt', 'OUTSIDE');
  let linked = false;
  try {
    fs.symlinkSync(outsideFile, path.join(preDir, 'sibling.txt.gz'));
    linked = true;
  } catch {
    linked = false;
  }

  if (linked) {
    const escaped = await httpRequest(preServer.port, '/sibling.txt', {
      headers: { 'accept-encoding': 'gzip' }
    });
    suite.equal(escaped.text, 'BASE SIBLING CONTENT', 'An escaping symlink was served');
    suite.equal(escaped.headers['content-encoding'], undefined, 'Unexpected encoding for symlink');
  }
});

await suite.test('Invalid precompressed options are rejected', async () => {
  await suite.throws(
    () => serve(0, { staticOptions: { precompressed: 'yes' }, '/ok': () => ({}) }),
    TypeError,
    'A string precompressed option was accepted'
  );
  await suite.throws(
    () => serve(0, { staticOptions: { unknown: true }, '/ok': () => ({}) }),
    TypeError,
    'An unknown static option was accepted'
  );
  await suite.throws(
    () => serve(0, { staticOptions: { maxBytes: 0 }, '/ok': () => ({}) }),
    TypeError,
    'A zero maxBytes option was accepted'
  );
});

suite.section('Dynamic static compression');

const dynDir = makeTemp('rupress-dynamic-');
const dynLarge = 'compressible text '.repeat(256);
writeFixture(dynDir, 'large.txt', dynLarge);
writeFixture(dynDir, 'below.txt', 'a'.repeat(1023));
writeFixture(dynDir, 'boundary.txt', 'b'.repeat(1024));
writeFixture(dynDir, 'above.txt', 'c'.repeat(2048));
writeFixture(dynDir, 'both.txt', 'BASE CONTENT '.repeat(300));
const bothBrotli = zlib.brotliCompressSync(Buffer.from('PRECOMPRESSED ONLY'));
writeFixture(dynDir, 'both.txt.br', bothBrotli);

const dynServer = await serve(0, {
  security: { rateLimit: false },
  static: dynDir,
  staticOptions: { compression: {} }
});
runningServers.push(dynServer);

await suite.test('Dynamic compression is disabled by default', async () => {
  for (const staticOptions of [undefined, { compression: false }]) {
    const server = await serve(0, {
      security: { rateLimit: false },
      static: dynDir,
      ...(staticOptions ? { staticOptions } : {})
    });
    runningServers.push(server);

    const response = await httpRequest(server.port, '/large.txt', {
      headers: { 'accept-encoding': 'gzip, br' }
    });
    suite.equal(response.status, 200, 'Unexpected status');
    suite.equal(response.text, dynLarge, 'The file was compressed by default');
    suite.equal(response.headers['content-encoding'], undefined, 'Unexpected encoding');
    suite.assert(/^"[0-9a-f]+-[0-9a-f]+"$/.test(response.headers.etag), 'Unexpected ETag');
  }
});

await suite.test('gzip and brotli compress large files with per-encoding ETags', async () => {
  const identity = await httpRequest(dynServer.port, '/large.txt');
  suite.equal(identity.text, dynLarge, 'Unexpected identity body');
  const identityTag = identity.headers.etag;

  const brotli = await httpRequest(dynServer.port, '/large.txt', {
    headers: { 'accept-encoding': 'gzip, br' }
  });
  suite.equal(brotli.status, 200, 'Unexpected brotli status');
  suite.equal(brotli.headers['content-encoding'], 'br', 'Brotli did not win the tie');
  suite.assert(brotli.headers.vary?.includes('Accept-Encoding'), 'Missing Vary');
  suite.equal(brotli.headers.etag, `${identityTag.slice(0, -1)}-br"`, 'Unexpected brotli ETag');
  suite.equal(zlib.brotliDecompressSync(brotli.buffer).toString(), dynLarge, 'Bad brotli body');
  suite.assert(brotli.buffer.length < Buffer.byteLength(dynLarge), 'Brotli did not shrink the data');

  const gzip = await httpRequest(dynServer.port, '/large.txt', {
    headers: { 'accept-encoding': 'gzip' }
  });
  suite.equal(gzip.status, 200, 'Unexpected gzip status');
  suite.equal(gzip.headers['content-encoding'], 'gzip', 'Unexpected gzip encoding');
  suite.assert(gzip.headers.vary?.includes('Accept-Encoding'), 'Missing gzip Vary');
  suite.equal(gzip.headers.etag, `${identityTag.slice(0, -1)}-gzip"`, 'Unexpected gzip ETag');
  suite.equal(zlib.gunzipSync(gzip.buffer).toString(), dynLarge, 'Bad gzip body');

  suite.equal(
    (await httpRequest(dynServer.port, '/large.txt', {
      headers: { 'accept-encoding': 'identity' }
    })).text,
    dynLarge,
    'Identity was unexpectedly compressed'
  );
});

await suite.test('Dynamic compression honors qualities, aliases and wildcards', async () => {
  const cases = [
    ['br;q=0.4, gzip;q=0.8', 'gzip'],
    ['gzip;q=0.4, br;q=0.8', 'br'],
    ['x-gzip', 'gzip'],
    ['*', 'br'],
    ['br;q=0, gzip;q=0', undefined]
  ];

  for (const [acceptEncoding, expectedEncoding] of cases) {
    const response = await httpRequest(dynServer.port, '/large.txt', {
      headers: { 'accept-encoding': acceptEncoding }
    });
    suite.equal(
      response.headers['content-encoding'],
      expectedEncoding,
      `Unexpected encoding for ${acceptEncoding}`
    );
  }
});

await suite.test('gzip and brotli can be disabled individually', async () => {
  const gzipOnly = await serve(0, {
    security: { rateLimit: false },
    static: dynDir,
    staticOptions: { compression: { brotli: false } }
  });
  runningServers.push(gzipOnly);

  const withGzip = await httpRequest(gzipOnly.port, '/large.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(withGzip.headers['content-encoding'], 'gzip', 'Brotli was not disabled');
  suite.equal(zlib.gunzipSync(withGzip.buffer).toString(), dynLarge, 'Bad gzip body');

  const withoutGzip = await httpRequest(gzipOnly.port, '/large.txt', {
    headers: { 'accept-encoding': 'br' }
  });
  suite.equal(
    withoutGzip.headers['content-encoding'],
    undefined,
    'A disabled brotli was still applied'
  );
  suite.equal(withoutGzip.text, dynLarge, 'Unexpected identity fallback');

  const brotliOnly = await serve(0, {
    security: { rateLimit: false },
    static: dynDir,
    staticOptions: { compression: { gzip: false } }
  });
  runningServers.push(brotliOnly);

  const withBrotli = await httpRequest(brotliOnly.port, '/large.txt', {
    headers: { 'accept-encoding': 'gzip, br' }
  });
  suite.equal(withBrotli.headers['content-encoding'], 'br', 'Gzip was not disabled');

  const withoutBrotli = await httpRequest(brotliOnly.port, '/large.txt', {
    headers: { 'accept-encoding': 'gzip' }
  });
  suite.equal(withoutBrotli.headers['content-encoding'], undefined, 'Disabled gzip was applied');
  suite.equal(withoutBrotli.text, dynLarge, 'Unexpected identity fallback');

  const none = await serve(0, {
    security: { rateLimit: false },
    static: dynDir,
    staticOptions: { compression: { gzip: false, brotli: false } }
  });
  runningServers.push(none);

  const plain = await httpRequest(none.port, '/large.txt', {
    headers: { 'accept-encoding': 'gzip, br' }
  });
  suite.equal(plain.headers['content-encoding'], undefined, 'Compression ran with both disabled');
});

await suite.test('The compression threshold defaults to 1024 and can be changed', async () => {
  const below = await httpRequest(dynServer.port, '/below.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(below.status, 200, 'Unexpected below-threshold status');
  suite.equal(below.headers['content-encoding'], undefined, 'A 1023-byte file was compressed');
  suite.equal(below.text, 'a'.repeat(1023), 'Unexpected below-threshold body');

  const boundary = await httpRequest(dynServer.port, '/boundary.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(boundary.headers['content-encoding'], 'br', 'A 1024-byte file was not compressed');
  suite.equal(zlib.brotliDecompressSync(boundary.buffer).toString(), 'b'.repeat(1024), 'Bad body');

  const custom = await serve(0, {
    security: { rateLimit: false },
    static: dynDir,
    staticOptions: { compression: { threshold: 2048 } }
  });
  runningServers.push(custom);

  const under = await httpRequest(custom.port, '/boundary.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(under.headers['content-encoding'], undefined, 'A file below the custom threshold was compressed');

  const exact = await httpRequest(custom.port, '/above.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(exact.headers['content-encoding'], 'br', 'A file at the custom threshold was not compressed');
  suite.equal(zlib.brotliDecompressSync(exact.buffer).toString(), 'c'.repeat(2048), 'Bad body');
});

await suite.test('Range requests disable dynamic compression', async () => {
  const response = await httpRequest(dynServer.port, '/large.txt', {
    headers: { 'accept-encoding': 'br, gzip', range: 'bytes=0-9' }
  });
  suite.equal(response.status, 206, 'Unexpected range status');
  suite.equal(response.headers['content-encoding'], undefined, 'A range was compressed');
  suite.equal(
    response.headers['content-range'],
    `bytes 0-9/${Buffer.byteLength(dynLarge)}`,
    'Unexpected Content-Range'
  );
  suite.equal(response.text, dynLarge.slice(0, 10), 'Unexpected ranged body');
});

await suite.test('Conditional requests use the per-encoding ETag dynamically', async () => {
  const initial = await httpRequest(dynServer.port, '/large.txt', {
    headers: { 'accept-encoding': 'br' }
  });
  const brotliTag = initial.headers.etag;

  const notModified = await httpRequest(dynServer.port, '/large.txt', {
    headers: { 'accept-encoding': 'br', 'if-none-match': brotliTag }
  });
  suite.equal(notModified.status, 304, 'The compressed ETag did not answer 304');
  suite.equal(notModified.buffer.length, 0, 'The 304 response has a body');
  suite.equal(notModified.headers.etag, brotliTag, 'Unexpected 304 ETag');
  suite.equal(notModified.headers['content-encoding'], 'br', 'Unexpected 304 encoding');
  suite.assert(notModified.headers.vary?.includes('Accept-Encoding'), 'Missing 304 Vary');

  const identityRequest = await httpRequest(dynServer.port, '/large.txt', {
    headers: { 'if-none-match': brotliTag }
  });
  suite.equal(identityRequest.status, 200, 'The compressed ETag matched the identity representation');
  suite.equal(identityRequest.text, dynLarge, 'Unexpected identity body');
});

await suite.test('Precompressed files take precedence over dynamic compression', async () => {
  const brotli = await httpRequest(dynServer.port, '/both.txt', {
    headers: { 'accept-encoding': 'br, gzip' }
  });
  suite.equal(brotli.headers['content-encoding'], 'br', 'Unexpected encoding');
  suite.assert(brotli.buffer.equals(bothBrotli), 'The precompressed .br file was not preferred');

  const gzip = await httpRequest(dynServer.port, '/both.txt', {
    headers: { 'accept-encoding': 'gzip' }
  });
  suite.equal(gzip.headers['content-encoding'], 'gzip', 'Dynamic gzip was not applied');
  suite.equal(
    zlib.gunzipSync(gzip.buffer).toString(),
    'BASE CONTENT '.repeat(300),
    'The dynamic gzip did not use the base file'
  );
});

await suite.test('Vary is emitted whenever compression support is enabled', async () => {
  const server = await serve(0, {
    security: { rateLimit: false },
    static: dynDir,
    staticOptions: { precompressed: false, compression: {} }
  });
  runningServers.push(server);

  const response = await httpRequest(server.port, '/large.txt', {
    headers: { 'accept-encoding': 'gzip' }
  });
  suite.assert(response.headers.vary?.includes('Accept-Encoding'), 'Missing Vary');

  const plain = await serve(0, {
    security: { rateLimit: false },
    static: dynDir,
    staticOptions: { precompressed: false, compression: false }
  });
  runningServers.push(plain);

  const identity = await httpRequest(plain.port, '/large.txt', {
    headers: { 'accept-encoding': 'gzip, br' }
  });
  suite.equal(identity.headers.vary, undefined, 'Vary was sent without encoding support');
});

await suite.test('Invalid compression options are rejected', async () => {
  for (const compression of [true, 'gzip', [], null]) {
    await suite.throws(
      () => serve(0, { staticOptions: { compression }, '/ok': () => ({}) }),
      TypeError,
      `Invalid compression option ${JSON.stringify(compression)} was accepted`
    );
  }

  await suite.throws(
    () => serve(0, { staticOptions: { compression: { unknown: 1 } }, '/ok': () => ({}) }),
    TypeError,
    'An unknown compression option was accepted'
  );
  await suite.throws(
    () => serve(0, { staticOptions: { compression: { threshold: -1 } }, '/ok': () => ({}) }),
    TypeError,
    'A negative threshold was accepted'
  );
  await suite.throws(
    () => serve(0, { staticOptions: { compression: { threshold: 1.5 } }, '/ok': () => ({}) }),
    TypeError,
    'A fractional threshold was accepted'
  );
  await suite.throws(
    () => serve(0, { staticOptions: { compression: { gzip: 'yes' } }, '/ok': () => ({}) }),
    TypeError,
    'A string gzip option was accepted'
  );
  await suite.throws(
    () => serve(0, { staticOptions: { compression: { brotli: 1 } }, '/ok': () => ({}) }),
    TypeError,
    'A numeric brotli option was accepted'
  );
});

suite.section('Opt-in signal handling');

function signalCounts() {
  return {
    sigint: process.listenerCount('SIGINT'),
    sigterm: process.listenerCount('SIGTERM')
  };
}

await suite.test('serve does not install signal handlers by default', async () => {
  const before = signalCounts();
  const server = await serve(0, { security: { rateLimit: false }, '/ok': () => ({ ok: true }) });
  const during = signalCounts();
  suite.equal(during.sigint, before.sigint, 'A SIGINT listener was installed by default');
  suite.equal(during.sigterm, before.sigterm, 'A SIGTERM listener was installed by default');

  const first = server.close();
  const second = server.close();
  suite.assert(first === second, 'close() did not return the same promise');
  const result = await first;
  suite.equal(result.drained, true, 'The server did not drain');
  suite.assert(server.close() === first, 'close() did not stay idempotent after resolving');

  const after = signalCounts();
  suite.equal(after.sigint, before.sigint, 'SIGINT listeners changed');
  suite.equal(after.sigterm, before.sigterm, 'SIGTERM listeners changed');
});

await suite.test('handleSignals: true wires signals and close removes the listeners', async () => {
  const before = signalCounts();
  const server = await serve(0, {
    security: { rateLimit: false },
    handleSignals: true,
    '/ok': () => ({ ok: true })
  });
  const during = signalCounts();
  suite.equal(during.sigint, before.sigint + 1, 'SIGINT listener was not installed');
  suite.equal(during.sigterm, before.sigterm + 1, 'SIGTERM listener was not installed');

  const first = server.close();
  const second = server.close();
  suite.assert(first === second, 'close() did not return the same promise');
  await first;

  const after = signalCounts();
  suite.equal(after.sigint, before.sigint, 'SIGINT listener was not removed');
  suite.equal(after.sigterm, before.sigterm, 'SIGTERM listener was not removed');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  await suite.test(`${signal} triggers an idempotent close and unregisters both signals`, async () => {
    const before = signalCounts();
    const server = await serve(0, {
      security: { rateLimit: false },
      handleSignals: true,
      '/ok': () => ({ ok: true })
    });

    const emitted = process.emit(signal);
    suite.equal(emitted, true, `No ${signal} listener handled the event`);

    const afterSignal = signalCounts();
    suite.equal(afterSignal.sigint, before.sigint, 'SIGINT listener survived the signal');
    suite.equal(afterSignal.sigterm, before.sigterm, 'SIGTERM listener survived the signal');

    const closing = server.close();
    const result = await closing;
    suite.equal(result.drained, true, 'The server did not drain after the signal');
    suite.assert(server.close() === closing, 'The signal close was not cached');

    let refused = false;
    try {
      await httpRequest(server.port, '/ok');
    } catch {
      refused = true;
    }
    suite.assert(refused, 'The server still accepted connections after the signal');
  });
}

await suite.test('The App class installs signal handlers on request and closes idempotently', async () => {
  const before = signalCounts();
  const app = new App();
  suite.equal(signalCounts().sigint, before.sigint, 'new App() installed SIGINT');

  suite.assert(app.handleSignals() === app, 'handleSignals() did not return this');
  suite.equal(signalCounts().sigint, before.sigint + 1, 'handleSignals() did not add SIGINT');
  suite.equal(signalCounts().sigterm, before.sigterm + 1, 'handleSignals() did not add SIGTERM');

  suite.assert(app.handleSignals(true) === app, 'handleSignals(true) did not return this');
  suite.equal(signalCounts().sigint, before.sigint + 1, 'handleSignals(true) duplicated listeners');

  app.handleSignals(false);
  suite.equal(signalCounts().sigint, before.sigint, 'handleSignals(false) did not remove SIGINT');
  suite.equal(signalCounts().sigterm, before.sigterm, 'handleSignals(false) did not remove SIGTERM');

  app.get('/ok', () => ({ ok: true }));
  const port = await app.listen(0, '127.0.0.1');
  app.handleSignals(true);

  const emitted = process.emit('SIGTERM');
  suite.equal(emitted, true, 'The App signal handler did not run');

  const first = app.close();
  const second = app.close();
  suite.assert(first === second, 'App.close() did not return the same promise');
  const result = await first;
  suite.equal(result.drained, true, 'The App did not drain');
  suite.equal(signalCounts().sigint, before.sigint, 'App signal listeners were not removed');

  let refused = false;
  try {
    await httpRequest(port, '/ok');
  } catch {
    refused = true;
  }
  suite.assert(refused, 'The App still accepted connections after SIGTERM');
});

await suite.test('The App constructor accepts boolean and object handleSignals options', async () => {
  const before = signalCounts();

  for (const options of [true, { handleSignals: true }]) {
    const app = new App(options);
    suite.equal(signalCounts().sigint, before.sigint + 1, 'The constructor did not add SIGINT');
    suite.equal(signalCounts().sigterm, before.sigterm + 1, 'The constructor did not add SIGTERM');
    await app.close();
    suite.equal(signalCounts().sigint, before.sigint, 'App.close() did not remove SIGINT');
    suite.equal(signalCounts().sigterm, before.sigterm, 'App.close() did not remove SIGTERM');
  }

  for (const options of [false, { handleSignals: false }, undefined, {}]) {
    const app = new App(options);
    suite.equal(signalCounts().sigint, before.sigint, 'The constructor added signals unexpectedly');
    await app.close();
  }
});

await suite.test('Invalid signal options are rejected', async () => {
  await suite.throws(
    () => serve(0, { handleSignals: 'yes', '/ok': () => ({}) }),
    TypeError,
    'A string handleSignals option was accepted'
  );
  await suite.throws(
    () => serve(0, { handleSignals: 1, '/ok': () => ({}) }),
    TypeError,
    'A numeric handleSignals option was accepted'
  );
  await suite.throws(
    () => new App('yes'),
    TypeError,
    'A string App constructor option was accepted'
  );
  await suite.throws(
    () => new App({ handleSignals: 'yes' }),
    TypeError,
    'A string App handleSignals option was accepted'
  );
  await suite.throws(
    () => new App().handleSignals('yes'),
    TypeError,
    'A string handleSignals argument was accepted'
  );
});

suite.section('Asymmetric JWT authentication');

const rsaPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaOtherPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ecPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const ecOtherPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

const rsaSpkiPem = rsaPair.publicKey.export({ type: 'spki', format: 'pem' });
const rsaPkcs1Pem = rsaPair.publicKey.export({ type: 'pkcs1', format: 'pem' });
const ecPem = ecPair.publicKey.export({ type: 'spki', format: 'pem' });
const rsaJwk = rsaPair.publicKey.export({ format: 'jwk' });
const ecJwk = ecPair.publicKey.export({ format: 'jwk' });

const jwtServer = await serve(0, {
  security: {
    rateLimit: false,
    auth: {
      jwt: {
        secret: 'shared-secret',
        algorithms: ['HS256', 'RS256', 'ES256'],
        publicKeys: [
          { pem: rsaSpkiPem, kid: 'rsa-spki', alg: 'RS256' },
          { pem: rsaPkcs1Pem, kid: 'rsa-pkcs1' },
          { kty: 'RSA', n: rsaJwk.n, e: rsaJwk.e, kid: 'rsa-jwk' },
          { pem: ecPem, kid: 'ec-pem', alg: 'ES256' },
          { kty: 'EC', crv: 'P-256', x: ecJwk.x, y: ecJwk.y, kid: 'ec-jwk' }
        ]
      }
    }
  },
  '/protected': {
    auth: { permissions: ['read'] },
    GET: ({ user }) => ({ name: user.name, permissions: user.permissions })
  },
  '/public': {
    auth: { public: true },
    GET: ({ user }) => ({ user })
  }
});
runningServers.push(jwtServer);

function jwtClaims(extra = {}) {
  return { sub: 'alice', permissions: ['read'], exp: now() + 3600, ...extra };
}

function bearer(token) {
  return { headers: { authorization: `Bearer ${token}` } };
}

await suite.test('RS256 tokens verify with SPKI, PKCS#1 and JWK keys and kid selection', async () => {
  const spkiToken = signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-spki' },
    jwtClaims(),
    rsaPair.privateKey
  );
  const spkiResponse = await request(`${jwtServer.url}/protected`, bearer(spkiToken));
  suite.equal(spkiResponse.status, 200, 'SPKI RS256 token was rejected');
  suite.deepEqual(spkiResponse.json, { name: 'alice', permissions: ['read'] }, 'Unexpected user');

  const pkcs1Response = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-pkcs1' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(pkcs1Response.status, 200, 'PKCS#1 RS256 token was rejected');

  const jwkResponse = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-jwk' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(jwkResponse.status, 200, 'JWK RS256 token was rejected');

  const noKid = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(noKid.status, 200, 'RS256 token without kid was rejected');

  const wrongKey = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-spki' },
    jwtClaims(),
    rsaOtherPair.privateKey
  )));
  suite.equal(wrongKey.status, 401, 'A token signed by another RSA key was accepted');

  const unknownKid = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'missing-kid' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(unknownKid.status, 401, 'An unknown kid was accepted');
});

await suite.test('ES256 tokens verify fixed and DER signatures and reject wrong keys', async () => {
  const fixed = signJwt(
    { alg: 'ES256', typ: 'JWT', kid: 'ec-pem' },
    jwtClaims(),
    ecPair.privateKey,
    { dsaEncoding: 'ieee-p1363' }
  );
  const fixedResponse = await request(`${jwtServer.url}/protected`, bearer(fixed));
  suite.equal(fixedResponse.status, 200, 'Fixed ES256 token was rejected');

  const der = signJwt(
    { alg: 'ES256', typ: 'JWT', kid: 'ec-jwk' },
    jwtClaims(),
    ecPair.privateKey,
    { dsaEncoding: 'der' }
  );
  const derResponse = await request(`${jwtServer.url}/protected`, bearer(der));
  suite.equal(derResponse.status, 200, 'DER ES256 token was rejected');

  const wrongKey = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'ES256', typ: 'JWT', kid: 'ec-pem' },
    jwtClaims(),
    ecOtherPair.privateKey
  )));
  suite.equal(wrongKey.status, 401, 'A token signed by another EC key was accepted');

  const mismatchedAlg = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'ES256', typ: 'JWT', kid: 'rsa-spki' },
    jwtClaims(),
    ecPair.privateKey
  )));
  suite.equal(mismatchedAlg.status, 401, 'A key of another algorithm accepted the token');
});

await suite.test('HS256 coexists with asymmetric algorithms and claims are enforced', async () => {
  const hs256 = buildJwt(jwtClaims(), 'shared-secret');
  const hsResponse = await request(`${jwtServer.url}/protected`, bearer(hs256));
  suite.equal(hsResponse.status, 200, 'HS256 token was rejected');

  const wrongSecret = await request(
    `${jwtServer.url}/protected`,
    bearer(buildJwt(jwtClaims(), 'wrong-secret'))
  );
  suite.equal(wrongSecret.status, 401, 'HS256 with a wrong secret was accepted');

  const wrongPermission = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-spki' },
    jwtClaims({ permissions: ['write'] }),
    rsaPair.privateKey
  )));
  suite.equal(wrongPermission.status, 403, 'A token without the permission was accepted');
  suite.equal(wrongPermission.json.error, 'Forbidden', 'Unexpected permission error');

  const expired = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-spki' },
    jwtClaims({ exp: now() - 30 }),
    rsaPair.privateKey
  )));
  suite.equal(expired.status, 401, 'An expired token was accepted');
  suite.assert(expired.json.message.includes('expired'), `Unexpected message: ${expired.json.message}`);

  const future = await request(`${jwtServer.url}/protected`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-spki' },
    jwtClaims({ nbf: now() + 3600 }),
    rsaPair.privateKey
  )));
  suite.equal(future.status, 401, 'A not-yet-valid token was accepted');

  const missing = await request(`${jwtServer.url}/protected`);
  suite.equal(missing.status, 401, 'A request without credentials was accepted');
  suite.equal(missing.json.error, 'Unauthorized', 'Unexpected missing-credentials envelope');
});

await suite.test('Public routes allow anonymous access but reject forged credentials', async () => {
  const anonymous = await request(`${jwtServer.url}/public`);
  suite.equal(anonymous.status, 200, 'The public route rejected an anonymous request');
  suite.deepEqual(anonymous.json, { user: null }, 'Unexpected anonymous user');

  const valid = await request(`${jwtServer.url}/public`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-spki' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(valid.status, 200, 'The public route rejected a valid token');
  suite.deepEqual(
    valid.json,
    { user: { name: 'alice', permissions: ['read'] } },
    'Unexpected authenticated user'
  );

  const forged = await request(`${jwtServer.url}/public`, {
    headers: { authorization: 'Bearer not-a-token' }
  });
  suite.equal(forged.status, 401, 'A public route accepted a forged credential');
});

await suite.test('jwks accepts the { keys } object and array forms', async () => {
  const objectServer = await serve(0, {
    security: {
      rateLimit: false,
      auth: {
        jwt: {
          algorithms: ['RS256', 'ES256'],
          jwks: {
            keys: [
              { ...rsaJwk, kid: 'jwk-rsa' },
              { ...ecJwk, kid: 'jwk-ec', alg: 'ES256' }
            ]
          }
        }
      }
    },
    '/who': { auth: { public: true }, GET: ({ user }) => ({ user }) }
  });
  runningServers.push(objectServer);

  const rsaResponse = await request(`${objectServer.url}/who`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'jwk-rsa' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(rsaResponse.status, 200, 'The RS256 JWKS key was rejected');

  const ecResponse = await request(`${objectServer.url}/who`, bearer(signJwt(
    { alg: 'ES256', typ: 'JWT', kid: 'jwk-ec' },
    jwtClaims(),
    ecPair.privateKey
  )));
  suite.equal(ecResponse.status, 200, 'The ES256 JWKS key was rejected');

  const arrayServer = await serve(0, {
    security: {
      rateLimit: false,
      auth: {
        jwt: {
          jwks: [{ ...rsaJwk, kid: 'array-rsa' }]
        }
      }
    },
    '/who': { auth: { public: true }, GET: ({ user }) => ({ user }) }
  });
  runningServers.push(arrayServer);

  const arrayResponse = await request(`${arrayServer.url}/who`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'array-rsa' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(arrayResponse.status, 200, 'The array-form JWKS key was rejected');
});

await suite.test('The algorithms allowlist restricts accepted tokens and infers defaults', async () => {
  const hsOnly = await serve(0, {
    security: {
      rateLimit: false,
      auth: {
        jwt: {
          secret: 'only-secret',
          algorithms: ['HS256'],
          publicKeys: [rsaSpkiPem]
        }
      }
    },
    '/who': { auth: { public: true }, GET: ({ user }) => ({ user }) }
  });
  runningServers.push(hsOnly);

  const hsResponse = await request(`${hsOnly.url}/who`, bearer(buildJwt(jwtClaims(), 'only-secret')));
  suite.equal(hsResponse.status, 200, 'An allowed HS256 token was rejected');

  const blockedRs = await request(`${hsOnly.url}/who`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(blockedRs.status, 401, 'RS256 was accepted outside the allowlist');

  const rsOnly = await serve(0, {
    security: {
      rateLimit: false,
      auth: {
        jwt: {
          algorithms: 'RS256',
          publicKeys: [rsaSpkiPem]
        }
      }
    },
    '/who': { auth: { public: true }, GET: ({ user }) => ({ user }) }
  });
  runningServers.push(rsOnly);

  const rsResponse = await request(`${rsOnly.url}/who`, bearer(signJwt(
    { alg: 'RS256', typ: 'JWT' },
    jwtClaims(),
    rsaPair.privateKey
  )));
  suite.equal(rsResponse.status, 200, 'The allowlisted RS256 token was rejected');

  const blockedHs = await request(`${rsOnly.url}/who`, bearer(buildJwt(jwtClaims(), 'anything')));
  suite.equal(blockedHs.status, 401, 'HS256 was accepted outside the allowlist');

  const inferred = await serve(0, {
    security: {
      rateLimit: false,
      auth: {
        jwt: {
          secret: 'inferred-secret',
          publicKeys: [{ pem: ecPem }]
        }
      }
    },
    '/who': { auth: { public: true }, GET: ({ user }) => ({ user }) }
  });
  runningServers.push(inferred);

  suite.equal(
    (await request(`${inferred.url}/who`, bearer(buildJwt(jwtClaims(), 'inferred-secret')))).status,
    200,
    'Inferred HS256 was rejected'
  );
  suite.equal(
    (await request(`${inferred.url}/who`, bearer(signJwt(
      { alg: 'ES256', typ: 'JWT' },
      jwtClaims(),
      ecPair.privateKey
    )))).status,
    200,
    'Inferred ES256 was rejected'
  );
  suite.equal(
    (await request(`${inferred.url}/who`, bearer(signJwt(
      { alg: 'RS256', typ: 'JWT' },
      jwtClaims(),
      rsaPair.privateKey
    )))).status,
    401,
    'An algorithm without a key was inferred'
  );
});

await suite.test('Remote jwksUri and malformed key shapes are rejected', async () => {
  const remote = await suite.throws(
    () => serve(0, {
      security: { auth: { jwt: { jwksUri: 'https://example.test/.well-known/jwks.json' } } },
      '/ok': () => ({})
    }),
    TypeError,
    'jwksUri was accepted'
  );
  suite.assert(remote.message.includes('jwksUri'), 'The error does not name jwksUri');
  suite.assert(remote.message.includes('not supported'), 'The error does not explain the limit');

  await suite.throws(
    () => serve(0, { security: { auth: { jwt: { publicKeys: [123] } } }, '/ok': () => ({}) }),
    TypeError,
    'A numeric public key entry was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { auth: { jwt: { publicKeys: [{ pem: 42 }] } } }, '/ok': () => ({}) }),
    TypeError,
    'A numeric pem value was accepted'
  );
  await suite.throws(
    () => serve(0, {
      security: { auth: { jwt: { publicKeys: [{ kty: 'RSA', n: 42 }] } } },
      '/ok': () => ({})
    }),
    TypeError,
    'A numeric JWK component was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { auth: { jwt: { jwks: { keys: 'nope' } } } }, '/ok': () => ({}) }),
    TypeError,
    'A string jwks.keys was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { auth: { jwt: { algorithms: [123] } } }, '/ok': () => ({}) }),
    TypeError,
    'A numeric algorithm entry was accepted'
  );
  await suite.throws(
    () => serve(0, { security: { auth: { jwt: { algorithms: ['   '] } } }, '/ok': () => ({}) }),
    TypeError,
    'A blank algorithm entry was accepted'
  );
});

await suite.test('Unsupported algorithms and missing key material are rejected at startup', async () => {
  const unsupported = await suite.throws(
    () => serve(0, {
      security: {
        auth: { jwt: { algorithms: ['RS512'], publicKeys: [rsaSpkiPem] } }
      },
      '/ok': () => ({})
    }),
    Error,
    'RS512 was accepted'
  );
  suite.assert(
    unsupported.message.includes('RS512') &&
      unsupported.message.includes('Unsupported JWT algorithm'),
    `Unexpected unsupported error: ${unsupported.message}`
  );

  const noSecret = await suite.throws(
    () => serve(0, {
      security: { auth: { jwt: { algorithms: ['HS256'] } } },
      '/ok': () => ({})
    }),
    Error,
    'HS256 without a secret was accepted'
  );
  suite.assert(
    noSecret.message.includes('HS256') && noSecret.message.includes('secret'),
    `Unexpected HS256 error: ${noSecret.message}`
  );

  const noRsa = await suite.throws(
    () => serve(0, {
      security: {
        auth: { jwt: { algorithms: ['RS256'], publicKeys: [ecPem] } }
      },
      '/ok': () => ({})
    }),
    Error,
    'RS256 without an RSA key was accepted'
  );
  suite.assert(
    noRsa.message.includes('RS256') && noRsa.message.includes('RSA public key'),
    `Unexpected RS256 error: ${noRsa.message}`
  );

  const noEc = await suite.throws(
    () => serve(0, {
      security: {
        auth: { jwt: { algorithms: ['ES256'], publicKeys: [rsaSpkiPem] } }
      },
      '/ok': () => ({})
    }),
    Error,
    'ES256 without an EC key was accepted'
  );
  suite.assert(
    noEc.message.includes('ES256') && noEc.message.includes('EC P-256 public key'),
    `Unexpected ES256 error: ${noEc.message}`
  );
});

await suite.test('Malformed PEM, JWK and mismatched key algorithms are rejected', async () => {
  const invalidPem = await suite.throws(
    () => serve(0, {
      security: { auth: { jwt: { publicKeys: ['not a pem'] } } },
      '/ok': () => ({})
    }),
    Error,
    'An invalid PEM was accepted'
  );
  suite.assert(
    invalidPem.message.includes('Invalid JWT public key') &&
      invalidPem.message.includes('BEGIN'),
    `Unexpected PEM error: ${invalidPem.message}`
  );

  const mismatch = await suite.throws(
    () => serve(0, {
      security: {
        auth: { jwt: { publicKeys: [{ pem: ecPem, alg: 'RS256' }] } }
      },
      '/ok': () => ({})
    }),
    Error,
    'A key with a mismatched alg was accepted'
  );
  suite.assert(
    mismatch.message.includes('does not match its key type'),
    `Unexpected key alg error: ${mismatch.message}`
  );

  const jwkMismatch = await suite.throws(
    () => serve(0, {
      security: {
        auth: {
          jwt: {
            publicKeys: [{ kty: 'EC', crv: 'P-256', x: ecJwk.x, y: ecJwk.y, alg: 'RS256' }]
          }
        }
      },
      '/ok': () => ({})
    }),
    Error,
    'An EC JWK with alg RS256 was accepted'
  );
  suite.assert(
    jwkMismatch.message.includes('does not match its key type'),
    `Unexpected JWK alg error: ${jwkMismatch.message}`
  );

  const rsaMissing = await suite.throws(
    () => serve(0, {
      security: { auth: { jwt: { publicKeys: [{ kty: 'RSA', n: rsaJwk.n }] } } },
      '/ok': () => ({})
    }),
    Error,
    'An RSA JWK without e was accepted'
  );
  suite.assert(
    rsaMissing.message.includes("missing its 'e'"),
    `Unexpected RSA JWK error: ${rsaMissing.message}`
  );

  const rsaInvalid = await suite.throws(
    () => serve(0, {
      security: { auth: { jwt: { publicKeys: [{ kty: 'RSA', n: '!!!', e: 'AQAB' }] } } },
      '/ok': () => ({})
    }),
    Error,
    'An RSA JWK with invalid base64 was accepted'
  );
  suite.assert(
    rsaInvalid.message.includes("Invalid RSA JWK 'n'"),
    `Unexpected RSA base64 error: ${rsaInvalid.message}`
  );

  const ecCurve = await suite.throws(
    () => serve(0, {
      security: {
        auth: { jwt: { publicKeys: [{ kty: 'EC', crv: 'P-384', x: ecJwk.x, y: ecJwk.y }] } }
      },
      '/ok': () => ({})
    }),
    Error,
    'An EC P-384 JWK was accepted'
  );
  suite.assert(
    ecCurve.message.includes('P-384') && ecCurve.message.includes('P-256'),
    `Unexpected curve error: ${ecCurve.message}`
  );

  const ecMissing = await suite.throws(
    () => serve(0, {
      security: {
        auth: { jwt: { publicKeys: [{ kty: 'EC', crv: 'P-256', x: ecJwk.x }] } }
      },
      '/ok': () => ({})
    }),
    Error,
    'An EC JWK without y was accepted'
  );
  suite.assert(
    ecMissing.message.includes("missing its 'y'"),
    `Unexpected EC JWK error: ${ecMissing.message}`
  );

  const unsupportedKty = await suite.throws(
    () => serve(0, {
      security: { auth: { jwt: { publicKeys: [{ kty: 'oct', k: 'abc' }] } } },
      '/ok': () => ({})
    }),
    Error,
    'An unsupported JWK key type was accepted'
  );
  suite.assert(
    unsupportedKty.message.includes('Unsupported JWK key type'),
    `Unexpected kty error: ${unsupportedKty.message}`
  );
});

suite.section('Access logs and request IDs');

const accessStaticDir = makeTemp('rupress-access-static-');
writeFixture(accessStaticDir, 'file.txt', 'STATIC OK');
const distUrl = JSON.stringify(
  await import('node:url').then(({ pathToFileURL }) =>
    pathToFileURL(path.join(rootDir, 'dist', 'index.js')).href
  )
);

function buildChildSource({ staticDir, accessLog, requestId }) {
  const securityParts = ['rateLimit: false'];
  if (accessLog !== undefined) securityParts.push(`accessLog: ${accessLog}`);
  if (requestId !== undefined) securityParts.push(`requestId: ${requestId}`);

  return `
import http from 'node:http';
import { serve, error } from ${distUrl};

const upstream = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ upstream: true }));
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamPort = upstream.address().port;

const server = await serve(0, {
  security: { ${securityParts.join(', ')} },
  static: ${JSON.stringify(staticDir)},
  proxy: { '/proxy': 'http://127.0.0.1:' + upstreamPort },
  '/ok': () => ({ ok: true }),
  'POST /echo': ({ body }) => ({ received: body }),
  '/boom': () => { throw new Error('boom'); },
  '/forbidden': () => { throw error(403, 'No access'); },
  '/interim': () => [
    { status: 103, headers: { link: '</style.css>; rel=preload' } },
    { status: 200, headers: { 'content-type': 'text/plain' }, body: 'ok' }
  ]
});

console.log('READY ' + server.port);

let closing = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (data) => {
  if (closing || !data.includes('close')) return;
  closing = true;
  try {
    await server.close();
    await new Promise((resolve) => upstream.close(resolve));
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
});
process.stdin.resume();
`;
}

async function runChildScenario(name, options, onReady) {
  const dir = makeTemp('rupress-child-');
  const script = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(script, buildChildSource(options));

  const child = spawn(process.execPath, [script], {
    cwd: rootDir,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdin.on('error', () => {});

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  let settled = false;
  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Child ${name} did not print READY in time: ${stderr}`));
    }, 10000);

    const check = () => {
      const match = stdout.match(/READY (\d+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };

    child.stdout.on('data', check);
    child.once('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
    child.once('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(`Child ${name} exited before READY (code=${code}, signal=${signal}): ${stderr}`)
        );
      }
    });
  });

  let failure = null;
  try {
    const port = await readyPromise;
    await onReady({ port, child });
  } catch (error) {
    failure = error;
  }

  if (child.exitCode === null && !child.killed) {
    try {
      child.stdin.write('close\n');
    } catch {
      // The child may have closed its stdin already.
    }

    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  if (failure) {
    throw failure;
  }
  if (child.exitCode !== 0) {
    throw new Error(`Child ${name} failed (code=${child.exitCode}): ${stderr}`);
  }
  return stderr;
}

const ACCESS_LINE = /^(GET|POST) (\/\S*) (\d{3}) (\d+\.\d{2})ms(?: request_id=(\S+))?$/;

function parseAccessLines(stderr, requireRequestId) {
  const entries = [];
  const lines = stderr.split(/\r?\n/).filter((line) => line.length > 0);

  for (const line of lines) {
    if (line.startsWith('[server]')) {
      continue;
    }
    const match = ACCESS_LINE.exec(line);
    if (!match) {
      continue;
    }
    if (requireRequestId && !match[5]) {
      throw new Error(`Access log line is missing request_id: ${line}`);
    }
    if (!requireRequestId && match[5]) {
      throw new Error(`Unexpected request_id in access log line: ${line}`);
    }
    entries.push({
      method: match[1],
      path: match[2],
      status: Number(match[3]),
      duration: Number(match[4]),
      requestId: match[5] || null,
      line
    });
  }

  return entries;
}

await suite.test('Access logs and request IDs cover routes, static, proxy, errors and 1xx', async () => {
  const records = [];

  const stderr = await runChildScenario(
    'access',
    { staticDir: accessStaticDir, accessLog: true, requestId: true },
    async ({ port, child }) => {
      const base = `http://127.0.0.1:${port}`;

      const expectResponse = async (record, options) => {
        const response = await request(`${base}${record.path}`, options);
        suite.equal(response.status, record.status, `Unexpected status for ${record.path}`);
        suite.equal(
          response.headers.get('x-request-id'),
          record.id,
          `Unexpected request id for ${record.path}`
        );
        return response;
      };

      const ok = { method: 'GET', path: '/ok', status: 200, id: 'okid1' };
      await expectResponse(ok, { headers: { 'x-request-id': 'ok/id:1' } });
      records.push(ok);

      const staticFile = { method: 'GET', path: '/file.txt', status: 200, id: 'static-1' };
      const staticResponse = await expectResponse(staticFile, {
        headers: { 'x-request-id': 'static-1' }
      });
      suite.equal(staticResponse.text, 'STATIC OK', 'Unexpected static body');
      records.push(staticFile);

      const echo = { method: 'POST', path: '/echo', status: 200, id: 'post1' };
      const echoResponse = await expectResponse(echo, {
        method: 'POST',
        headers: { 'x-request-id': 'post/1', 'content-type': 'application/json' },
        body: JSON.stringify({ value: 7 })
      });
      suite.deepEqual(echoResponse.json, { received: { value: 7 } }, 'Unexpected echo body');
      records.push(echo);

      const proxied = { method: 'GET', path: '/proxy/data', status: 200, id: 'proxy-1' };
      const proxyResponse = await expectResponse(proxied, {
        headers: { 'x-request-id': 'proxy-1' }
      });
      suite.deepEqual(proxyResponse.json, { upstream: true }, 'Unexpected proxy body');
      records.push(proxied);

      const missing = { method: 'GET', path: '/missing', status: 404, id: 'missing-1' };
      await expectResponse(missing, { headers: { 'x-request-id': 'missing-1' } });
      records.push(missing);

      const forbidden = { method: 'GET', path: '/forbidden', status: 403, id: 'forbidden-1' };
      await expectResponse(forbidden, { headers: { 'x-request-id': 'forbidden-1' } });
      records.push(forbidden);

      const boom = { method: 'GET', path: '/boom', status: 500, id: 'boom-1' };
      await expectResponse(boom, { headers: { 'x-request-id': 'boom-1' } });
      records.push(boom);

      const interim = { method: 'GET', path: '/interim', status: 200, id: 'interim-1' };
      const interimResponse = await expectResponse(interim, {
        headers: { 'x-request-id': 'interim-1' }
      });
      suite.equal(interimResponse.text, 'ok', 'Unexpected interim final body');
      records.push({ ...interim, status: 103 });
      records.push(interim);

      const sanitized = { method: 'GET', path: '/ok', status: 200, id: 'abcd' };
      await expectResponse(sanitized, { headers: { 'x-request-id': 'a/b:c d' } });
      records.push(sanitized);

      const cappedId = 'x'.repeat(128);
      const capped = { method: 'GET', path: '/ok', status: 200, id: cappedId };
      await expectResponse(capped, { headers: { 'x-request-id': 'x'.repeat(130) } });
      records.push(capped);

      const allowed = { method: 'GET', path: '/ok', status: 200, id: 'AZaz09._-' };
      await expectResponse(allowed, { headers: { 'x-request-id': 'AZaz09._-' } });
      records.push(allowed);

      const firstGenerated = await request(`${base}/ok`);
      const firstId = firstGenerated.headers.get('x-request-id');
      suite.assert(firstId && firstId.length > 0, 'A generated request id is missing');
      suite.assert(
        /^\d+-\d+-\d+$/.test(firstId),
        `Unexpected generated request id: ${firstId}`
      );
      if (typeof child.pid === 'number') {
        suite.assert(
          firstId.startsWith(`${child.pid}-`),
          `The generated id does not contain the process id: ${firstId}`
        );
      }
      records.push({ method: 'GET', path: '/ok', status: 200, id: firstId });

      const secondGenerated = await request(`${base}/ok`);
      const secondId = secondGenerated.headers.get('x-request-id');
      suite.assert(/^\d+-\d+-\d+$/.test(secondId), `Unexpected generated id: ${secondId}`);
      suite.assert(secondId !== firstId, 'Generated request ids were repeated');
      records.push({ method: 'GET', path: '/ok', status: 200, id: secondId });

      const invalidOnly = await request(`${base}/ok`, {
        headers: { 'x-request-id': '///  ' }
      });
      const invalidId = invalidOnly.headers.get('x-request-id');
      suite.assert(/^\d+-\d+-\d+$/.test(invalidId), `Invalid chars were not replaced: ${invalidId}`);
      suite.assert(invalidId !== secondId, 'An invalid header reused the previous id');
      records.push({ method: 'GET', path: '/ok', status: 200, id: invalidId });
    }
  );

  const entries = parseAccessLines(stderr, true);
  for (const record of records) {
    const found = entries.some(
      (entry) =>
        entry.method === record.method &&
        entry.path === record.path &&
        entry.status === record.status &&
        entry.requestId === record.id
    );
    suite.assert(
      found,
      `Missing access log for ${record.method} ${record.path} ${record.status} ${record.id}`
    );
  }

  const interimStatuses = entries
    .filter((entry) => entry.path === '/interim')
    .map((entry) => entry.status)
    .sort();
  suite.deepEqual(interimStatuses, [103, 200], 'The interim status was not logged');
  for (const entry of entries) {
    suite.assert(entry.duration >= 0, 'A negative duration was logged');
  }
});

await suite.test('accessLog alone logs lines without request_id and never sets the header', async () => {
  const stderr = await runChildScenario(
    'access-only',
    { staticDir: accessStaticDir, accessLog: true },
    async ({ port }) => {
      const base = `http://127.0.0.1:${port}`;
      const ok = await request(`${base}/ok`, {
        headers: { 'x-request-id': 'inbound-should-be-ignored' }
      });
      suite.equal(ok.status, 200, 'Unexpected route status');
      suite.equal(
        ok.headers.get('x-request-id'),
        null,
        'X-Request-Id was returned with requestId disabled'
      );

      const missing = await request(`${base}/missing`, {
        headers: { 'x-request-id': 'also-ignored' }
      });
      suite.equal(missing.status, 404, 'Unexpected 404 status');
      suite.equal(
        missing.headers.get('x-request-id'),
        null,
        'X-Request-Id was returned on 404 with requestId disabled'
      );
    }
  );

  const entries = parseAccessLines(stderr, false);
  suite.assert(
    entries.some((entry) => entry.path === '/ok' && entry.status === 200),
    'The route request was not logged'
  );
  suite.assert(
    entries.some((entry) => entry.path === '/missing' && entry.status === 404),
    'The 404 request was not logged'
  );
  for (const entry of entries) {
    suite.equal(entry.requestId, null, 'A request_id was logged with requestId disabled');
  }
});

await suite.test('requestId alone adds header and sanitizes but does not write access logs', async () => {
  const stderr = await runChildScenario(
    'request-id-only',
    { staticDir: accessStaticDir, requestId: true },
    async ({ port }) => {
      const base = `http://127.0.0.1:${port}`;
      const sanitized = await request(`${base}/ok`, {
        headers: { 'x-request-id': 'safe/id:with spaces' }
      });
      suite.equal(sanitized.status, 200, 'Unexpected route status');
      suite.equal(
        sanitized.headers.get('x-request-id'),
        'safeidwithspaces',
        'The inbound id was not sanitized'
      );

      const generated = await request(`${base}/missing`);
      const id = generated.headers.get('x-request-id');
      suite.assert(/^\d+-\d+-\d+$/.test(id), `Unexpected generated request id: ${id}`);
    }
  );

  const entries = parseAccessLines(stderr, false);
  suite.equal(entries.length, 0, 'Access log lines were written with accessLog disabled');
});

await suite.test('accessLog and requestId are both disabled by default or when false', async () => {
  for (const [name, extra] of [
    ['defaults', {}],
    ['explicit-off', { accessLog: false, requestId: false }]
  ]) {
    const stderr = await runChildScenario(
      name,
      { staticDir: accessStaticDir, ...extra },
      async ({ port }) => {
        const response = await request(`http://127.0.0.1:${port}/ok`, {
          headers: { 'x-request-id': 'ignored' }
        });
        suite.equal(response.status, 200, 'Unexpected status');
        suite.equal(
          response.headers.get('x-request-id'),
          null,
          'X-Request-Id was set when disabled'
        );
      }
    );

    const entries = parseAccessLines(stderr, false);
    suite.equal(entries.length, 0, `Access log lines were written for ${name}`);
  }
});

await suite.test('Invalid accessLog and requestId options are rejected', async () => {
  for (const option of ['accessLog', 'requestId']) {
    for (const value of ['yes', 1, [], {}]) {
      await suite.throws(
        () => serve(0, { security: { [option]: value }, '/ok': () => ({}) }),
        TypeError,
        `Invalid ${option} ${JSON.stringify(value)} was accepted`
      );
    }
  }
});

suite.section('Route groups');

await suite.test('group builds prefixed route maps for every declaration style', () => {
  const ping = () => ({ pong: true });
  const list = () => ({ list: true });
  const create = () => ({ created: true });
  const multiGet = () => ({ multi: 'get' });
  const multiPost = () => ({ multi: 'post' });
  const rpc = (input) => ({ sum: Number(input.a) + Number(input.b) });
  const fields = { name: { type: 'string', required: true } };

  const map = group('/api/', {
    '/ping': ping,
    'GET /items': list,
    'POST /items': { handler: create, fields },
    '/multi': { GET: multiGet, POST: multiPost, fields },
    'RPC /sum': rpc
  });

  suite.deepEqual(
    Object.keys(map).sort(),
    [
      'GET /api/items',
      'GET /api/multi',
      'GET /api/ping',
      'GET /api/sum',
      'POST /api/items',
      'POST /api/multi',
      'POST /api/sum'
    ],
    'Unexpected grouped route keys'
  );

  suite.equal(map['GET /api/ping'].handler, ping, 'The GET route handler was not preserved');
  suite.equal(map['GET /api/items'].handler, list, 'The method-prefixed handler was not preserved');
  suite.equal(map['POST /api/items'].handler, create, 'The POST handler was not preserved');
  suite.equal(map['POST /api/items'].fields, fields, 'The method fields were not preserved');
  suite.equal(map['GET /api/multi'].handler, multiGet, 'The shared object GET handler is wrong');
  suite.equal(map['POST /api/multi'].handler, multiPost, 'The shared object POST handler is wrong');
  suite.equal(map['GET /api/multi'].fields, fields, 'The shared fields were not copied');
  suite.equal(map['POST /api/multi'].fields, fields, 'The shared fields were not copied to POST');

  const getRpc = map['GET /api/sum'].handler({ method: 'GET', query: { a: '2', b: '3' } });
  suite.deepEqual(getRpc, { sum: 5 }, 'The RPC GET wrapper did not use the query');
  const postRpc = map['POST /api/sum'].handler({
    method: 'POST',
    body: { a: '4', b: '6' },
    query: { a: '0', b: '0' }
  });
  suite.deepEqual(postRpc, { sum: 10 }, 'The RPC POST wrapper did not use the body');

  const shorthand = group('/v1', { '/ping': ping });
  suite.deepEqual(Object.keys(shorthand), ['GET /v1/ping'], 'Unexpected shorthand keys');

  const nested = group('/v1', group('/api', { '/ping': ping }));
  suite.deepEqual(Object.keys(nested), ['GET /v1/api/ping'], 'Unexpected nested keys');

  const root = group('/', { '/root': ping });
  suite.deepEqual(Object.keys(root), ['GET /root'], 'Unexpected root-prefix keys');

  const threeArgs = group('/three', {}, { '/ping': ping });
  suite.deepEqual(Object.keys(threeArgs), ['GET /three/ping'], 'Unexpected three-argument keys');
});

await suite.test('Group auth merges permissions, anyOf constraints and public overrides', async () => {
  const server = await serve(0, {
    security: {
      rateLimit: false,
      auth: {
        apiKeys: {
          none: { name: 'none', permissions: [] },
          api: { name: 'api', permissions: ['api'] },
          admin: { name: 'admin', permissions: ['api', 'admin'] },
          writer: { name: 'writer', permissions: ['api', 'read', 'write'] },
          auditor: { name: 'auditor', permissions: ['api', 'audit'] },
          all: { name: 'all', permissions: ['api', 'admin', 'read', 'write', 'audit'] }
        }
      }
    },
    ...group('/api', { auth: { permissions: ['api'] } }, {
      '/open': ({ user }) => ({ scope: 'open', user: user.name }),
      '/admin': {
        auth: { permissions: ['admin'] },
        GET: ({ user }) => ({ scope: 'admin', user: user.name })
      },
      '/read': {
        auth: { anyOf: ['read', 'write'] },
        GET: ({ user }) => ({ scope: 'read', user: user.name })
      }
    }),
    ...group('/strict', { auth: { anyOf: ['read', 'write'] } }, {
      '/only': ({ user }) => ({ user: user.name }),
      '/audit': {
        auth: { anyOf: ['audit'] },
        GET: ({ user }) => ({ user: user.name })
      }
    }),
    ...group('/outer', { auth: { permissions: ['api'], anyOf: ['audit'] } }, {
      ...group('/inner', { auth: { anyOf: ['read', 'write'] } }, {
        '/deep': ({ user }) => ({ user: user.name })
      })
    }),
    ...group('/public', { auth: { public: true } }, {
      '/anon': ({ user }) => ({ user })
    }),
    ...group('/gated', { auth: { public: true } }, {
      '/closed': {
        auth: { public: false },
        GET: ({ user }) => ({ user })
      }
    }),
    ...group('/mixed', { auth: { public: false } }, {
      '/open': {
        auth: { public: true },
        GET: ({ user }) => ({ user })
      }
    })
  });
  runningServers.push(server);

  const call = (requestPath, key) =>
    request(`${server.url}${requestPath}`, key ? { headers: { 'x-api-key': key } } : {});

  suite.equal((await call('/api/open')).status, 401, 'Group permissions allowed anonymous access');
  suite.equal((await call('/api/open', 'none')).status, 403, 'A key without permissions was accepted');
  suite.equal((await call('/api/open', 'api')).status, 200, 'A key with the group permissions was rejected');
  suite.equal((await call('/api/admin', 'api')).status, 403, 'The route permissions were not merged');
  suite.equal((await call('/api/admin', 'admin')).status, 200, 'Merged group and route permissions were rejected');
  suite.equal((await call('/api/read', 'api')).status, 403, 'The route anyOf was not enforced');
  suite.equal((await call('/api/read', 'writer')).status, 200, 'A key satisfying the route anyOf was rejected');
  suite.equal((await call('/api/read', 'auditor')).status, 403, 'A key outside the route anyOf was accepted');

  suite.equal((await call('/strict/only', 'auditor')).status, 403, 'The group anyOf was not enforced');
  suite.equal((await call('/strict/only', 'writer')).status, 200, 'A key satisfying the group anyOf was rejected');
  suite.equal((await call('/strict/audit', 'writer')).status, 403, 'The route anyOf did not add a constraint');
  suite.equal((await call('/strict/audit', 'all')).status, 200, 'Both anyOf constraints together were rejected');

  suite.equal((await call('/outer/inner/deep', 'auditor')).status, 403, 'The nested group anyOf was skipped');
  suite.equal((await call('/outer/inner/deep', 'writer')).status, 403, 'The outer group anyOf was skipped');
  const deep = await call('/outer/inner/deep', 'all');
  suite.equal(deep.status, 200, 'A key satisfying every nested constraint was rejected');
  suite.deepEqual(deep.json, { user: 'all' }, 'Unexpected nested handler body');

  const anonymous = await call('/public/anon');
  suite.equal(anonymous.status, 200, 'A public group rejected an anonymous request');
  suite.deepEqual(anonymous.json, { user: null }, 'Unexpected anonymous identity');
  suite.equal((await call('/gated/closed')).status, 401, 'A route did not override public: true');
  suite.equal((await call('/mixed/open')).status, 200, 'A route did not override public: false');
});

await suite.test('Group hooks run in global, group and route order with arrays', async () => {
  const log = [];
  const server = await serve(0, {
    security: { rateLimit: false },
    before: (ctx) => {
      log.push(`global-before:${ctx.path}`);
    },
    after: (result) => {
      log.push('global-after');
      return { ...result, globalAfter: true };
    },
    ...group('/api', {
      before: [
        () => {
          log.push('group-before-1');
        },
        () => {
          log.push('group-before-2');
        }
      ],
      after: [
        (result) => {
          log.push('group-after-1');
          return { ...result, groupAfter1: true };
        },
        (result) => {
          log.push('group-after-2');
          return { ...result, groupAfter2: true };
        }
      ]
    }, {
      '/order': {
        before: () => {
          log.push('route-before');
        },
        after: (result) => {
          log.push('route-after');
          return { ...result, routeAfter: true };
        },
        GET: () => {
          log.push('handler');
          return { ok: true };
        }
      }
    })
  });
  runningServers.push(server);

  const response = await request(`${server.url}/api/order`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.deepEqual(
    response.json,
    { ok: true, routeAfter: true, groupAfter1: true, groupAfter2: true, globalAfter: true },
    'Unexpected hook-modified body'
  );
  suite.deepEqual(
    log,
    [
      'global-before:/api/order',
      'group-before-1',
      'group-before-2',
      'route-before',
      'handler',
      'route-after',
      'group-after-1',
      'group-after-2',
      'global-after'
    ],
    'Unexpected hook order'
  );
});

await suite.test('Nested groups nest hooks from outer to inner and back', async () => {
  const log = [];
  const server = await serve(0, {
    security: { rateLimit: false },
    ...group('/outer', {
      before: () => {
        log.push('outer-before');
      },
      after: (result) => {
        log.push('outer-after');
        return result;
      }
    }, {
      ...group('/inner', {
        before: () => {
          log.push('inner-before');
        },
        after: (result) => {
          log.push('inner-after');
          return result;
        }
      }, {
        '/deep': {
          before: () => {
            log.push('route-before');
          },
          after: (result) => {
            log.push('route-after');
            return result;
          },
          GET: () => {
            log.push('handler');
            return { ok: true };
          }
        }
      })
    })
  });
  runningServers.push(server);

  const response = await request(`${server.url}/outer/inner/deep`);
  suite.equal(response.status, 200, 'Unexpected status');
  suite.deepEqual(
    log,
    ['outer-before', 'inner-before', 'route-before', 'handler', 'route-after', 'inner-after', 'outer-after'],
    'Unexpected nested hook order'
  );
});

await suite.test('A group before hook can answer early and skip later hooks and the handler', async () => {
  const log = [];
  const server = await serve(0, {
    security: { rateLimit: false },
    before: () => {
      log.push('global-before');
    },
    after: () => {
      log.push('global-after');
    },
    ...group('/blocked', {
      before: [
        () => {
          log.push('group-before');
        },
        () => ({ blocked: true })
      ],
      after: () => {
        log.push('group-after');
      }
    }, {
      '/route': {
        before: () => {
          log.push('route-before');
        },
        after: () => {
          log.push('route-after');
        },
        GET: () => {
          log.push('handler');
          return { ok: true };
        }
      }
    })
  });
  runningServers.push(server);

  const response = await request(`${server.url}/blocked/route`);
  suite.equal(response.status, 200, 'Unexpected early status');
  suite.deepEqual(response.json, { blocked: true }, 'Unexpected early body');
  suite.deepEqual(log, ['global-before', 'group-before'], 'Later hooks ran after an early answer');
});

await suite.test('App.group registers grouped routes, chains and returns this', async () => {
  const app = new App();
  app.security({
    rateLimit: false,
    auth: { apiKeys: { key: { name: 'alice', permissions: ['api'] } } }
  });

  const ping = () => ({ pong: true });
  const same = app.group('/api', { auth: { permissions: ['api'] } }, {
    '/ping': ping,
    'POST /echo': {
      fields: { value: { type: 'integer', required: true } },
      handler: ({ body }) => ({ echo: body.value })
    }
  });
  suite.assert(same === app, 'App.group did not return this');
  suite.assert(
    app.group('/v1', { '/status': () => ({ ok: true }) }) === app,
    'The shorthand App.group did not return this'
  );
  suite.assert(
    app.group('/nested', group('/inner', { '/deep': ({ user }) => ({ user: user.name }) })) === app,
    'A nested App.group did not return this'
  );

  await suite.throws(
    () => app.group('api', { '/x': () => ({}) }),
    TypeError,
    'App.group accepted an invalid prefix'
  );
  await suite.throws(
    () => app.group('/api', { handleSignals: true }),
    TypeError,
    'App.group accepted a reserved key'
  );

  const port = await app.listen(0, '127.0.0.1');
  runningServers.push({ close: () => app.close() });
  const base = `http://127.0.0.1:${port}`;
  const key = { headers: { 'x-api-key': 'key' } };

  suite.equal((await request(`${base}/api/ping`)).status, 401, 'App.group lost the auth requirement');
  const pingResponse = await request(`${base}/api/ping`, key);
  suite.equal(pingResponse.status, 200, 'App.group rejected an authorized request');
  suite.deepEqual(pingResponse.json, { pong: true }, 'Unexpected App.group body');

  const echo = await postJson(`${base}/api/echo`, { value: '7' }, {
    headers: { 'content-type': 'application/json', 'x-api-key': 'key' }
  });
  suite.equal(echo.status, 200, 'The grouped POST route failed');
  suite.deepEqual(echo.json, { echo: 7 }, 'The grouped fields were not validated');

  suite.equal((await request(`${base}/v1/status`)).status, 401, 'The shorthand group lost auth');
  suite.equal((await request(`${base}/v1/status`, key)).status, 200, 'The shorthand group route failed');

  const deep = await request(`${base}/nested/inner/deep`, key);
  suite.equal(deep.status, 200, 'The nested App.group route failed');
  suite.deepEqual(deep.json, { user: 'alice' }, 'Unexpected nested App.group body');
});

await suite.test('group rejects reserved keys and invalid declarations', async () => {
  await suite.throws(
    () => group('api', { '/x': () => ({}) }),
    TypeError,
    'A prefix without "/" was accepted'
  );
  await suite.throws(
    () => group('', { '/x': () => ({}) }),
    TypeError,
    'An empty prefix was accepted'
  );
  await suite.throws(
    () => group(42, { '/x': () => ({}) }),
    TypeError,
    'A numeric prefix was accepted'
  );

  for (const routes of ['nope', [], null, 5]) {
    await suite.throws(
      () => group('/api', routes),
      TypeError,
      `Invalid routes ${JSON.stringify(routes)} were accepted`
    );
  }

  await suite.throws(
    () => group('/api', 'options', {}),
    TypeError,
    'A string group options value was accepted'
  );
  await suite.throws(
    () => group('/api', [], {}),
    TypeError,
    'An array group options value was accepted'
  );
  const unknownOption = await suite.throws(
    () => group('/api', { unknown: true }, {}),
    TypeError,
    'An unknown group option was accepted'
  );
  suite.assert(unknownOption.message.includes('unknown'), 'The unknown option is not named');

  await suite.throws(
    () => group('/api', { before: 'nope' }, {}),
    TypeError,
    'A non-function group before hook was accepted'
  );
  await suite.throws(
    () => group('/api', { after: [() => {}, 'nope'] }, {}),
    TypeError,
    'An invalid hook inside a group array was accepted'
  );
  await suite.throws(
    () => group('/api', { auth: 'nope' }, {}),
    TypeError,
    'A string group auth value was accepted'
  );
  await suite.throws(
    () => group('/api', { auth: [] }, {}),
    TypeError,
    'An array group auth value was accepted'
  );

  for (const key of ['port', 'host', 'security', 'staticOptions', 'handleSignals']) {
    const error = await suite.throws(
      () => group('/api', { [key]: 1 }),
      TypeError,
      `The reserved key ${key} was accepted inside a group`
    );
    suite.assert(error.message.includes(key), `The reserved key ${key} is not named`);
  }

  await suite.throws(
    () => group('/api', { users: () => ({}) }),
    TypeError,
    'A group route without a slash was accepted'
  );
  await suite.throws(
    () => group('/api', { 'FOO /x': () => ({}) }),
    TypeError,
    'An unknown HTTP method was accepted'
  );
  await suite.throws(
    () => group('/api', { 'GET x': () => ({}) }),
    TypeError,
    'A method route without a slash was accepted'
  );
  await suite.throws(
    () => group('/api', { 'GET /x': 5 }),
    TypeError,
    'A numeric method handler was accepted'
  );
  await suite.throws(
    () => group('/api', { 'GET /x': {} }),
    TypeError,
    'A method route without a handler was accepted'
  );
  await suite.throws(
    () => group('/api', { 'GET /x': { handler: () => ({}), unknown: 1 } }),
    TypeError,
    'An unknown method route option was accepted'
  );
  await suite.throws(
    () => group('/api', { 'RPC /x': 5 }),
    TypeError,
    'A non-function RPC handler was accepted'
  );
  await suite.throws(
    () => group('/api', { '/x': 5 }),
    TypeError,
    'A numeric path handler was accepted'
  );
  await suite.throws(
    () => group('/api', { '/x': { unknown: 1 } }),
    TypeError,
    'An unknown path route option was accepted'
  );
  await suite.throws(
    () => group('/api', { '/x': { fields: {} } }),
    TypeError,
    'A path route without a method was accepted'
  );
  await suite.throws(
    () => group('/api', { '/x': { GET: 5 } }),
    TypeError,
    'A non-function path method was accepted'
  );
  await suite.throws(
    () => group('/api', { '/x': { get: 5 } }),
    TypeError,
    'A non-function lowercase path method was accepted'
  );
});

for (const server of runningServers) {
  await server.close().catch(() => {});
}

for (const dir of tempDirs) {
  fs.rmSync(dir, { recursive: true, force: true });
}

suite.finish();
