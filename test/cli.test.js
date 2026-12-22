import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Suite, request, startUpstream } from './helpers.js';
import { runCli } from '../dist/cli.js';

const suite = new Suite('CLI');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(root, 'bin', 'rupress.js');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'rupress-cli-'));

function writeFiles(base, files) {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(base, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks)
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function runSync(args, options = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? workspace,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true
  });

  if (result.error) {
    throw result.error;
  }

  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? ''
  };
}

function startCli(args, options = {}) {
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? workspace,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stdout = '';
  let stderr = '';
  let readySettled = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const timeout = setTimeout(() => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(
        new Error(`The CLI did not listen in time. stdout: ${stdout} stderr: ${stderr}`)
      );
    }
  }, 20000);

  const checkReady = () => {
    const match = stdout.match(
      /Rupress server listening on (http:\/\/\S+)\r?\nPress Ctrl\+C to stop\./
    );
    if (match && !readySettled) {
      readySettled = true;
      clearTimeout(timeout);
      resolveReady(match[1].replace(/\/$/, ''));
    }
  };

  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
    checkReady();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const exitPromise = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      if (!readySettled) {
        readySettled = true;
        clearTimeout(timeout);
        rejectReady(
          new Error(`The CLI exited before listening (code ${code}). stderr: ${stderr}`)
        );
      }
      resolve({ code, signal });
    });
  });

  child.once('error', (error) => {
    if (!readySettled) {
      readySettled = true;
      clearTimeout(timeout);
      rejectReady(error);
    }
  });

  return {
    child,
    ready,
    stdout: () => stdout,
    stderr: () => stderr,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // The process already exited.
          }
        }, 1500);
        try {
          child.kill('SIGTERM');
        } catch {
          // The process already exited.
        }
        await exitPromise;
        clearTimeout(timer);
      } else {
        await exitPromise;
      }
    }
  };
}

async function withServer(args, options, fn) {
  const proc = startCli(args, options);
  try {
    const url = await proc.ready;
    await fn(url, proc);
  } finally {
    await proc.stop();
  }
}

const viteDir = path.join(workspace, 'vite');
const bigJs = `console.log(${JSON.stringify('x'.repeat(3000))});`;
writeFiles(viteDir, {
  'index.html': '<!doctype html><div id="root">VITE-SPA</div>',
  'about.html': 'VITE ABOUT',
  'big.js': bigJs,
  'assets/index-a1B2c3D4.js': 'console.log("vite");',
  'manifest.webmanifest': '{"name":"Vite App"}',
  'captions.vtt': 'WEBVTT\n',
  'stream.m3u8': '#EXTM3U',
  '.env': 'SECRET=1'
});

writeFiles(path.join(workspace, 'webpack'), {
  'index.html': 'CRA-INDEX',
  'about.html': 'CRA ABOUT',
  'asset-manifest.json': '{}',
  'static/js/main.abc12345.js': 'console.log("cra");'
});

writeFiles(path.join(workspace, 'mpa'), {
  'index.html': 'MPA-INDEX',
  'about.html': 'MPA-ABOUT',
  'docs/index.html': 'MPA-DOCS'
});

writeFiles(path.join(workspace, 'next'), {
  'index.html': 'NEXT-EXPORT',
  'about.html': 'NEXT-ABOUT',
  '404.html': 'NEXT-404',
  '_next/static/chunks/app-1234abcd.js': 'console.log("next");'
});

writeFiles(path.join(workspace, 'mounts'), {
  'root/index.html': 'MOUNT-ROOT',
  'root/page.html': 'MOUNT-PAGE',
  'root/apple': 'APPLE-ROOT',
  'root/assets/index-abc12345.js': 'console.log("root asset");',
  'app/index.html': 'MOUNT-APP',
  'app/page.html': 'MOUNT-APP-PAGE',
  'app/asset.txt': 'MIX-ASSET',
  'docs/index.html': 'MOUNT-DOCS',
  'docs/guide.html': 'MOUNT-GUIDE',
  'custom/index.html': 'MOUNT-CUSTOM-INDEX',
  'custom/shell.html': 'MOUNT-CUSTOM-SHELL'
});

const autoDir = path.join(workspace, 'auto');
writeFiles(autoDir, {
  '.rupressrc.json': JSON.stringify({
    cleanUrls: false,
    cors: true,
    mounts: { '/': '.' }
  }),
  'index.html': 'AUTO-HOME',
  'about.html': 'AUTO-ABOUT'
});

writeFiles(path.join(workspace, 'config-site'), {
  'index.html': 'PUBLIC-CONFIG-HOME',
  'settings.json': '{}'
});

fs.writeFileSync(path.join(workspace, 'not-a-file-dir.txt'), 'not a directory');

const configsDir = path.join(workspace, 'configs');
writeFiles(configsDir, {
  'compression-off.json': JSON.stringify({ staticOptions: { compression: false } }),
  'compression-on.json': JSON.stringify({ staticOptions: { compression: { threshold: 1 } } }),
  'compression-high.json': JSON.stringify({
    staticOptions: { compression: { threshold: 100000 } }
  }),
  'closed.json': JSON.stringify({
    spa: true,
    mounts: { '/': { dir: 'mounts/root', spa: false } }
  }),
  'invalid.json': '{ "cleanUrls": ',
  'unknown.json': JSON.stringify({ port: 3000 }),
  'static-key.json': JSON.stringify({ static: './vite' }),
  'array.json': '[]',
  'spa-type.json': JSON.stringify({ spa: 42 }),
  'cors-type.json': JSON.stringify({ cors: [] }),
  'cache-type.json': JSON.stringify({ cache: [] }),
  'security-type.json': JSON.stringify({ security: 'no' }),
  'proxy-type.json': JSON.stringify({ proxy: 5 }),
  'static-options-type.json': JSON.stringify({ staticOptions: [] }),
  'clean-urls-type.json': JSON.stringify({ cleanUrls: 'yes' }),
  'mounts-type.json': JSON.stringify({ mounts: [] }),
  'mount-value.json': JSON.stringify({ mounts: { '/app': 42 } }),
  'mount-unknown.json': JSON.stringify({
    mounts: { '/app': { dir: 'mounts/app', bogus: true } }
  }),
  'mount-spa.json': JSON.stringify({
    mounts: { '/app': { dir: 'mounts/app', spa: 42 } }
  }),
  'mount-clean.json': JSON.stringify({
    mounts: { '/app': { dir: 'mounts/app', cleanUrls: 'yes' } }
  }),
  'duplicate-mounts.json': JSON.stringify({
    mounts: { '/app': 'mounts/app', 'app/': 'mounts/docs' }
  }),
  'missing-dir.json': JSON.stringify({ mounts: { '/app': 'not-there-dir' } })
});

suite.section('The help, the version and the usage errors');

await suite.test('The help text describes the command line options', () => {
  const result = runSync(['--help']);
  suite.equal(result.status, 0, 'Unexpected exit code');
  suite.equal(result.stderr, '', 'Unexpected stderr');
  suite.assert(result.stdout.includes('Usage: rupress'), 'The usage is missing');
  for (const option of ['--listen', '--single', '--no-clean-urls', '--mount', '--config']) {
    suite.assert(result.stdout.includes(option), `The help does not mention ${option}`);
  }
});

await suite.test('The version matches the package version', () => {
  const long = runSync(['--version']);
  suite.equal(long.status, 0, 'Unexpected --version exit code');
  suite.equal(long.stdout.trim(), packageJson.version, 'Unexpected version');
  suite.equal(long.stderr, '', 'Unexpected stderr');

  const short = runSync(['-v']);
  suite.equal(short.status, 0, 'Unexpected -v exit code');
  suite.equal(short.stdout.trim(), packageJson.version, 'Unexpected short version');
});

await suite.test('An unknown option is reported without a stack trace', () => {
  const result = runSync(['--bogus']);
  suite.equal(result.status, 1, 'Unexpected exit code');
  suite.equal(result.stdout, '', 'Unexpected stdout');
  suite.assert(
    result.stderr.startsWith('Error: Unknown option: --bogus'),
    `Unexpected stderr: ${result.stderr}`
  );
  suite.assert(!result.stderr.includes('    at '), 'A stack trace was printed without --debug');
});

await suite.test('A missing option value is reported', () => {
  const listen = runSync(['-l']);
  suite.equal(listen.status, 1, 'Unexpected exit code');
  suite.assert(listen.stderr.includes('Missing value for -l.'), `Unexpected stderr: ${listen.stderr}`);

  const config = runSync(['-c']);
  suite.equal(config.status, 1, 'Unexpected exit code');
  suite.assert(config.stderr.includes('Missing value for -c.'), `Unexpected stderr: ${config.stderr}`);
});

await suite.test('An invalid port is rejected on the command line and in the environment', () => {
  for (const value of ['abc', '70000', '-1', '3.5']) {
    const result = runSync(['vite', '-l', value]);
    suite.equal(result.status, 1, `The port ${value} was accepted`);
    suite.assert(result.stderr.includes('Invalid port'), `Unexpected stderr for ${value}: ${result.stderr}`);
  }

  const env = runSync(['vite'], { env: { PORT: 'abc' } });
  suite.equal(env.status, 1, 'The invalid PORT env was accepted');
  suite.assert(env.stderr.includes('Invalid PORT'), `Unexpected stderr: ${env.stderr}`);
});

await suite.test('An invalid host is rejected', () => {
  const result = runSync(['vite', '--host', 'not-an-ip']);
  suite.equal(result.status, 1, 'Unexpected exit code');
  suite.assert(result.stderr.includes('Invalid host'), `Unexpected stderr: ${result.stderr}`);
});

await suite.test('A missing directory is reported with a stack only in debug mode', () => {
  const plain = runSync(['no-such-directory-here', '-l', '0']);
  suite.equal(plain.status, 1, 'Unexpected exit code');
  suite.assert(plain.stderr.includes('Error: Static directory not found'), `Unexpected stderr: ${plain.stderr}`);
  suite.assert(!plain.stderr.includes('    at '), 'A stack trace was printed without --debug');

  const debug = runSync(['no-such-directory-here', '-l', '0', '--debug']);
  suite.equal(debug.status, 1, 'Unexpected exit code');
  suite.assert(debug.stderr.includes('    at '), 'The debug stack trace is missing');
});

await suite.test('A file or several directories are rejected', () => {
  const file = runSync(['not-a-file-dir.txt', '-l', '0']);
  suite.equal(file.status, 1, 'A file was accepted as a directory');
  suite.assert(file.stderr.includes('not a directory'), `Unexpected stderr: ${file.stderr}`);

  const extra = runSync(['vite', 'mpa', '-l', '0']);
  suite.equal(extra.status, 1, 'Two directories were accepted');
  suite.assert(extra.stderr.includes('Expected at most one directory'), `Unexpected stderr: ${extra.stderr}`);
});

await suite.test('An invalid --mount value is rejected', () => {
  for (const value of ['foo', '=mounts/app', '/app=']) {
    const result = runSync(['--mount', value, '-l', '0']);
    suite.equal(result.status, 1, `The mount "${value}" was accepted`);
    suite.assert(result.stderr.includes('Invalid --mount value'), `Unexpected stderr: ${result.stderr}`);
  }

  const prefix = runSync(['--mount', '/a//b=mounts/app', '-l', '0']);
  suite.equal(prefix.status, 1, 'The invalid prefix was accepted');
  suite.assert(prefix.stderr.includes('Invalid mount prefix'), `Unexpected stderr: ${prefix.stderr}`);

  const traversal = runSync(['--mount', '/a/../b=mounts/app', '-l', '0']);
  suite.equal(traversal.status, 1, 'The traversal prefix was accepted');

  const duplicate = runSync([
    '--mount', '/app=mounts/app', '--mount', 'app/=mounts/docs', '-l', '0'
  ]);
  suite.equal(duplicate.status, 1, 'The duplicated mount was accepted');
  suite.assert(duplicate.stderr.includes('Duplicate --mount prefix'), `Unexpected stderr: ${duplicate.stderr}`);

  const conflict = runSync(['vite', '--mount', '/=mounts/root', '-l', '0']);
  suite.equal(conflict.status, 1, 'The conflicting root mount was accepted');
  suite.assert(conflict.stderr.includes('both serve the root prefix'), `Unexpected stderr: ${conflict.stderr}`);

  const missing = runSync(['--mount', '/app=no-such-directory', '-l', '0']);
  suite.equal(missing.status, 1, 'The missing mount directory was accepted');
  suite.assert(missing.stderr.includes('Static directory not found'), `Unexpected stderr: ${missing.stderr}`);
});

await suite.test('The invalid configuration files are reported', () => {
  const cases = [
    ['configs/missing.json', 'Config file not found'],
    ['configs', 'Config path is not a file'],
    ['configs/invalid.json', 'Invalid JSON'],
    ['configs/unknown.json', 'Invalid config option "port"'],
    ['configs/static-key.json', 'Invalid config option "static"'],
    ['configs/array.json', 'expected a JSON object'],
    ['configs/spa-type.json', 'Invalid "spa"'],
    ['configs/cors-type.json', 'Invalid "cors"'],
    ['configs/cache-type.json', 'Invalid "cache"'],
    ['configs/security-type.json', 'Invalid "security"'],
    ['configs/proxy-type.json', 'Invalid "proxy"'],
    ['configs/static-options-type.json', 'Invalid "staticOptions"'],
    ['configs/clean-urls-type.json', 'Invalid "cleanUrls"'],
    ['configs/mounts-type.json', 'Invalid "mounts"'],
    ['configs/mount-value.json', 'Invalid mount "/app"'],
    ['configs/mount-unknown.json', 'unknown option "bogus"'],
    ['configs/mount-spa.json', '"spa" must be a boolean or a non-empty string'],
    ['configs/mount-clean.json', '"cleanUrls" must be a boolean'],
    ['configs/duplicate-mounts.json', 'Duplicate mount prefix "/app"'],
    ['configs/missing-dir.json', 'Static directory not found']
  ];

  for (const [file, expected] of cases) {
    const result = runSync(['-c', file, '-l', '0']);
    suite.equal(result.status, 1, `The invalid config "${file}" started a server`);
    suite.assert(
      result.stderr.includes(expected),
      `Unexpected stderr for "${file}": ${result.stderr}`
    );
    suite.equal(result.stdout, '', `Unexpected stdout for "${file}"`);
  }
});

await suite.test('A public config inside the served directory is rejected', () => {
  const result = runSync(['config-site', '-c', 'config-site/settings.json', '-l', '0']);
  suite.equal(result.status, 1, 'The public config was accepted');
  suite.assert(result.stderr.includes('publicly accessible'), `Unexpected stderr: ${result.stderr}`);
});

suite.section('Serving the frontend builds');

await suite.test('A Vite build is served with clean URLs, MIME types and compression', async () => {
  await withServer(['vite', '-l', '0', '-n'], {}, async (url, proc) => {
    suite.assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url), `Unexpected URL: ${url}`);
    suite.assert(
      proc.stdout().includes(`Rupress server listening on ${url}`),
      'The banner is missing the URL'
    );
    suite.assert(proc.stdout().includes('Press Ctrl+C to stop.'), 'The stop hint is missing');
    suite.equal(proc.stderr(), '', 'Unexpected stderr');

    const home = await request(`${url}/`);
    suite.equal(home.status, 200, 'Unexpected home status');
    suite.assert(home.text.includes('VITE-SPA'), 'Unexpected home body');
    suite.assert(home.headers.get('content-type').startsWith('text/html'), 'Unexpected HTML type');
    suite.equal(home.headers.get('cache-control'), 'no-cache', 'The entry point is cached');
    suite.equal(home.headers.get('x-content-type-options'), 'nosniff', 'Missing security header');
    suite.equal(home.headers.get('x-frame-options'), 'SAMEORIGIN', 'Missing frame option');

    const redirect = await request(`${url}/about.html?x=1`);
    suite.equal(redirect.status, 301, 'Unexpected redirect status');
    suite.equal(redirect.headers.get('location'), '/about?x=1', 'Unexpected redirect location');
    suite.equal(redirect.text, '', 'The redirect has a body');

    const about = await request(`${url}/about`);
    suite.equal(about.status, 200, 'The clean URL was not served');
    suite.equal(about.text, 'VITE ABOUT', 'Unexpected about body');

    const missing = await request(`${url}/missing`);
    suite.equal(missing.status, 404, 'The CLI enabled the SPA fallback automatically');
    suite.equal(missing.json?.status, 404, 'Unexpected error envelope');

    for (const hiddenPath of ['/.env', '/%2eenv', '/../secret.txt']) {
      const hidden = await request(`${url}${hiddenPath}`);
      suite.equal(hidden.status, 404, `Unexpected status for ${hiddenPath}`);
    }

    const asset = await request(`${url}/assets/index-a1B2c3D4.js`);
    suite.equal(asset.status, 200, 'Unexpected asset status');
    suite.equal(asset.text, 'console.log("vite");', 'Unexpected asset body');
    suite.assert(
      asset.headers.get('content-type').startsWith('application/javascript'),
      'Unexpected JavaScript type'
    );
    suite.equal(
      asset.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
      'The hashed asset does not use the immutable cache'
    );

    const mimeExpectations = [
      ['manifest.webmanifest', 'application/manifest+json'],
      ['captions.vtt', 'text/vtt; charset=utf-8'],
      ['stream.m3u8', 'application/vnd.apple.mpegurl']
    ];

    for (const [file, expected] of mimeExpectations) {
      const response = await request(`${url}/${file}`);
      suite.equal(response.status, 200, `Unexpected status for ${file}`);
      suite.equal(response.headers.get('content-type'), expected, `Unexpected type for ${file}`);
    }

    const gzip = await rawGet(`${url}/big.js`, { 'accept-encoding': 'gzip' });
    suite.equal(gzip.status, 200, 'Unexpected gzip status');
    suite.equal(gzip.headers['content-encoding'], 'gzip', 'The default gzip compression is missing');
    suite.assert(
      gzip.headers.vary?.toLowerCase().includes('accept-encoding'),
      'The Vary header is missing'
    );
    suite.equal(zlib.gunzipSync(gzip.body).toString(), bigJs, 'Unexpected gzip body');

    const brotli = await rawGet(`${url}/big.js`, { 'accept-encoding': 'br' });
    suite.equal(brotli.status, 200, 'Unexpected brotli status');
    suite.equal(brotli.headers['content-encoding'], 'br', 'The default brotli compression is missing');
    suite.equal(zlib.brotliDecompressSync(brotli.body).toString(), bigJs, 'Unexpected brotli body');

    const identity = await rawGet(`${url}/big.js`, { 'accept-encoding': 'identity' });
    suite.equal(identity.status, 200, 'Unexpected identity status');
    suite.equal(identity.headers['content-encoding'], undefined, 'An identity request was compressed');
    suite.equal(identity.body.toString(), bigJs, 'Unexpected identity body');
  });
});

await suite.test('--no-clean-urls disables the clean URLs and the .html redirects', async () => {
  await withServer(['vite', '-l', '0', '--no-clean-urls'], {}, async (url) => {
    const html = await request(`${url}/about.html`);
    suite.equal(html.status, 200, 'The .html file redirected');
    suite.equal(html.headers.get('location'), null, 'Unexpected location');
    suite.equal(html.text, 'VITE ABOUT', 'Unexpected body');

    const clean = await request(`${url}/about`);
    suite.equal(clean.status, 404, 'The clean URL was served');
  });
});

await suite.test('-s enables the SPA fallback for unknown GET and HEAD routes', async () => {
  await withServer(['mpa', '-l', '0', '-s'], {}, async (url) => {
    const home = await request(`${url}/`);
    suite.equal(home.text, 'MPA-INDEX', 'Unexpected home body');

    const about = await request(`${url}/about`);
    suite.equal(about.status, 200, 'Unexpected status for the .html clean URL');
    suite.equal(about.text, 'MPA-ABOUT', 'The .html file has priority over the fallback');

    const docs = await request(`${url}/docs`);
    suite.equal(docs.text, 'MPA-DOCS', 'Unexpected docs body');

    const route = await request(`${url}/client/route`);
    suite.equal(route.status, 200, 'The SPA fallback did not answer');
    suite.equal(route.text, 'MPA-INDEX', 'Unexpected fallback body');

    const post = await request(`${url}/client/route`, { method: 'POST' });
    suite.equal(post.status, 404, 'The SPA fallback answered a POST request');
  });
});

await suite.test('--single serves a webpack build with hashed assets', async () => {
  await withServer(['webpack', '-l', '0', '--single'], {}, async (url) => {
    const home = await request(`${url}/`);
    suite.equal(home.status, 200, 'Unexpected home status');
    suite.equal(home.text, 'CRA-INDEX', 'Unexpected home body');

    const asset = await request(`${url}/static/js/main.abc12345.js`);
    suite.equal(asset.status, 200, 'Unexpected asset status');
    suite.equal(
      asset.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
      'The webpack hashed asset does not use the immutable cache'
    );

    const route = await request(`${url}/client/settings`);
    suite.equal(route.text, 'CRA-INDEX', 'The SPA fallback did not answer');

    const about = await request(`${url}/about`);
    suite.equal(about.status, 200, 'Unexpected clean URL status');
    suite.equal(about.text, 'CRA ABOUT', 'Unexpected clean URL body');
  });
});

await suite.test('A Next static export is served as an MPA without a fallback', async () => {
  await withServer(['next', '-l', '0'], {}, async (url) => {
    const home = await request(`${url}/`);
    suite.equal(home.status, 200, 'Unexpected home status');
    suite.equal(home.text, 'NEXT-EXPORT', 'Unexpected home body');

    const about = await request(`${url}/about`);
    suite.equal(about.status, 200, 'Unexpected clean URL status');
    suite.equal(about.text, 'NEXT-ABOUT', 'Unexpected clean URL body');

    const redirect = await request(`${url}/about.html`);
    suite.equal(redirect.status, 301, 'Unexpected redirect status');
    suite.equal(redirect.headers.get('location'), '/about', 'Unexpected redirect location');

    const notFoundPage = await request(`${url}/404.html`);
    suite.equal(notFoundPage.status, 301, 'Unexpected 404 redirect status');
    suite.equal(notFoundPage.headers.get('location'), '/404', 'Unexpected 404 redirect location');

    const missing = await request(`${url}/missing`);
    suite.equal(missing.status, 404, 'The static export served a SPA fallback');

    const chunk = await request(`${url}/_next/static/chunks/app-1234abcd.js`);
    suite.equal(chunk.status, 200, 'Unexpected chunk status');
    suite.equal(
      chunk.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
      'The Next chunk is not immutable'
    );
  });
});

await suite.test('--cors enables the CORS headers and the preflight', async () => {
  await withServer(['vite', '-l', '0', '--cors'], {}, async (url) => {
    const simple = await request(`${url}/`, { headers: { origin: 'https://client.test' } });
    suite.equal(simple.headers.get('access-control-allow-origin'), '*', 'CORS is missing');

    const preflight = await request(`${url}/any`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://client.test',
        'access-control-request-method': 'GET'
      }
    });
    suite.equal(preflight.status, 204, 'Unexpected preflight status');
    suite.equal(preflight.headers.get('access-control-allow-origin'), '*', 'Preflight CORS is missing');
    suite.assert(preflight.headers.get('access-control-allow-methods'), 'Preflight methods are missing');

    const redirect = await request(`${url}/about.html`, {
      headers: { origin: 'https://client.test' }
    });
    suite.equal(redirect.status, 301, 'Unexpected redirect status');
    suite.equal(redirect.headers.get('access-control-allow-origin'), '*', 'Redirect CORS is missing');
  });
});

await suite.test('The compression configuration and the flags decide the encoding', async () => {
  await withServer(['vite', '-c', 'configs/compression-off.json', '-l', '0'], {}, async (url) => {
    const response = await rawGet(`${url}/big.js`, { 'accept-encoding': 'gzip' });
    suite.equal(response.status, 200, 'Unexpected status');
    suite.equal(response.headers['content-encoding'], undefined, 'The config false was ignored');
    suite.equal(response.body.toString(), bigJs, 'Unexpected body');
  });

  await withServer(['vite', '-c', 'configs/compression-on.json', '-l', '0'], {}, async (url) => {
    const response = await rawGet(`${url}/big.js`, { 'accept-encoding': 'gzip' });
    suite.equal(response.headers['content-encoding'], 'gzip', 'The config compression object was ignored');
  });

  await withServer(
    ['vite', '-c', 'configs/compression-on.json', '--no-compression', '-l', '0'],
    {},
    async (url) => {
      const response = await rawGet(`${url}/big.js`, { 'accept-encoding': 'gzip' });
      suite.equal(response.headers['content-encoding'], undefined, '--no-compression was ignored');
    }
  );

  await withServer(
    ['vite', '-c', 'configs/compression-high.json', '--compression', '-l', '0'],
    {},
    async (url) => {
      const response = await rawGet(`${url}/big.js`, { 'accept-encoding': 'gzip' });
      suite.equal(response.headers['content-encoding'], undefined, 'The configured threshold was lost');
    }
  );
});

await suite.test('--host normalizes localhost and PORT is used as fallback', async () => {
  await withServer(['vite', '-l', '0', '--host', 'localhost'], {}, async (url, proc) => {
    suite.assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url), `Unexpected URL: ${url}`);
    suite.assert(proc.stdout().includes(url), 'The normalized URL is missing from the banner');
    const response = await request(`${url}/`);
    suite.equal(response.status, 200, 'The server does not answer on localhost');
  });

  await withServer(['vite'], { env: { PORT: '0' } }, async (url) => {
    suite.assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url), `Unexpected URL from PORT: ${url}`);
    const response = await request(`${url}/`);
    suite.equal(response.status, 200, 'The server does not answer with PORT');
  });

  await withServer(['vite', '-l', '0'], { env: { PORT: 'not-a-port' } }, async (url) => {
    const response = await request(`${url}/`);
    suite.equal(response.status, 200, '--listen did not take precedence over PORT');
  });
});

await suite.test('An occupied port switches to the next one or fails with the flag', async () => {
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });

  const blockedPort = blocker.address().port;

  if (blockedPort >= 65535) {
    await new Promise((resolve) => blocker.close(resolve));
    return;
  }

  try {
    await withServer(['vite', '-l', String(blockedPort), '-n'], {}, async (url, proc) => {
      suite.assert(
        proc.stdout().includes(`Port ${blockedPort} is already in use, using `),
        `The port switch was not reported: ${proc.stdout()}`
      );
      suite.assert(!url.endsWith(`:${blockedPort}`), 'The occupied port was reported');
      const response = await request(`${url}/`);
      suite.equal(response.status, 200, 'The switched server does not answer');
    });

    for (const flag of ['-u', '--no-port-switching']) {
      const result = runSync(['vite', '-l', String(blockedPort), flag, '-n']);
      suite.equal(result.status, 1, `The occupied port did not fail with ${flag}`);
      suite.assert(
        result.stderr.includes(`Port ${blockedPort} is already in use on 127.0.0.1.`),
        `Unexpected stderr for ${flag}: ${result.stderr}`
      );
      suite.equal(result.stdout, '', `Unexpected stdout for ${flag}`);
    }
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

suite.section('The configuration files and the mounts');

await suite.test('The config in the working directory is discovered automatically', async () => {
  await withServer(['-l', '0'], { cwd: autoDir }, async (url) => {
    const home = await request(`${url}/`);
    suite.equal(home.status, 200, 'Unexpected home status');
    suite.equal(home.text, 'AUTO-HOME', 'Unexpected home body');

    const html = await request(`${url}/about.html`, {
      headers: { origin: 'https://client.test' }
    });
    suite.equal(html.status, 200, 'The configured cleanUrls false was ignored');
    suite.equal(html.headers.get('location'), null, 'Unexpected location');
    suite.equal(html.text, 'AUTO-ABOUT', 'Unexpected about body');
    suite.equal(html.headers.get('access-control-allow-origin'), '*', 'The configured CORS is missing');

    const clean = await request(`${url}/about`);
    suite.equal(clean.status, 404, 'The clean URL was served without a fallback');

    const config = await request(`${url}/.rupressrc.json`);
    suite.equal(config.status, 404, 'The dotfile config was served');

    const health = await request(`${url}/missing`);
    suite.equal(health.status, 404, 'No SPA fallback was configured');
  });
});

await suite.test('The CLI flags override the discovered config', async () => {
  await withServer(['-l', '0', '--clean-urls'], { cwd: autoDir }, async (url) => {
    const redirect = await request(`${url}/about.html`);
    suite.equal(redirect.status, 301, 'The --clean-urls flag was ignored');
    suite.equal(redirect.headers.get('location'), '/about', 'Unexpected location');

    const about = await request(`${url}/about`);
    suite.equal(about.status, 200, 'The clean URL was not served');
    suite.equal(about.text, 'AUTO-ABOUT', 'Unexpected about body');
  });
});

await suite.test('The positional directory overrides the configured root mount', async () => {
  await withServer([
    path.join(workspace, 'mpa'),
    '-l', '0', '--no-clean-urls'
  ], { cwd: autoDir }, async (url) => {
    const home = await request(`${url}/`);
    suite.equal(home.status, 200, 'Unexpected home status');
    suite.equal(home.text, 'MPA-INDEX', 'The positional directory did not override the config mount');

    const html = await request(`${url}/about.html`);
    suite.equal(html.status, 200, 'Unexpected about.html status');
    suite.equal(html.text, 'MPA-ABOUT', 'Unexpected about.html body');

    const clean = await request(`${url}/about`);
    suite.equal(clean.status, 404, 'The config cleanUrls false was overridden?');

    const docs = await request(`${url}/docs`);
    suite.equal(docs.status, 200, 'Unexpected docs status');
    suite.equal(docs.text, 'MPA-DOCS', 'Unexpected docs body');
  });
});

await suite.test('The full config serves the mounts, the proxy, CORS and caching', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url }));
  });

  writeFiles(configsDir, {
    'full.json': JSON.stringify({
      spa: true,
      cleanUrls: true,
      cors: { origins: ['https://cli.test'], credentials: true, maxAge: 120 },
      cache: { maxAge: 77, immutableMaxAge: 888 },
      staticOptions: { maxBytes: 2 * 1024 * 1024 },
      security: { headers: { frameOptions: 'DENY' } },
      proxy: { '/api': upstream.origin, '/mix': upstream.origin },
      mounts: {
        '/': 'mounts/root',
        '/app': { dir: 'mounts/app', spa: true, cleanUrls: true },
        '/docs': { dir: 'mounts/docs', cleanUrls: false },
        '/custom': { dir: 'mounts/custom', spa: 'shell.html' },
        '/mix': { dir: 'mounts/app', spa: true }
      }
    })
  });

  try {
    await withServer(['-c', 'configs/full.json', '-l', '0', '-n'], {}, async (url) => {
      const home = await request(`${url}/`);
      suite.equal(home.status, 200, 'Unexpected home status');
      suite.equal(home.text, 'MOUNT-ROOT', 'Unexpected home body');

      const fallback = await request(`${url}/missing`);
      suite.equal(fallback.status, 200, 'The configured SPA fallback did not answer');
      suite.equal(fallback.text, 'MOUNT-ROOT', 'Unexpected fallback body');

      const apple = await request(`${url}/apple`);
      suite.equal(apple.status, 200, 'Unexpected apple status');
      suite.equal(apple.text, 'APPLE-ROOT', 'The mount prefix captured a sibling path');
      suite.equal(apple.headers.get('cache-control'), 'public, max-age=77', 'Unexpected cache policy');

      const page = await request(`${url}/page`);
      suite.equal(page.status, 200, 'The configured clean URL was not served');
      suite.equal(page.text, 'MOUNT-PAGE', 'Unexpected clean URL body');

      const redirect = await request(`${url}/page.html?x=1`, {
        headers: { origin: 'https://cli.test' }
      });
      suite.equal(redirect.status, 301, 'Unexpected redirect status');
      suite.equal(redirect.headers.get('location'), '/page?x=1', 'Unexpected redirect location');
      suite.equal(
        redirect.headers.get('access-control-allow-origin'),
        'https://cli.test',
        'The configured CORS is missing on the redirect'
      );
      suite.equal(
        redirect.headers.get('access-control-allow-credentials'),
        'true',
        'The credentials header is missing'
      );
      suite.equal(redirect.headers.get('x-frame-options'), 'DENY', 'The configured security header is missing');

      const app = await request(`${url}/app`);
      suite.equal(app.status, 200, 'Unexpected app status');
      suite.equal(app.text, 'MOUNT-APP', 'Unexpected app body');

      const appMissing = await request(`${url}/app/missing`);
      suite.equal(appMissing.status, 200, 'The mount SPA fallback did not answer');
      suite.equal(appMissing.text, 'MOUNT-APP', 'Unexpected mount SPA body');

      const appPage = await request(`${url}/app/page`);
      suite.equal(appPage.status, 200, 'The mount clean URL did not answer');
      suite.equal(appPage.text, 'MOUNT-APP-PAGE', 'Unexpected mount clean URL body');

      const appRedirect = await request(`${url}/app/page.html`);
      suite.equal(appRedirect.status, 301, 'Unexpected mount redirect status');
      suite.equal(appRedirect.headers.get('location'), '/app/page', 'Unexpected mount redirect location');

      const docsHtml = await request(`${url}/docs/guide.html`);
      suite.equal(docsHtml.status, 200, 'The mount cleanUrls false was ignored');
      suite.equal(docsHtml.headers.get('location'), null, 'Unexpected docs location');
      suite.equal(docsHtml.text, 'MOUNT-GUIDE', 'Unexpected docs body');

      const docsClean = await request(`${url}/docs/guide`);
      suite.equal(docsClean.status, 404, 'The clean URL of the disabled mount was served');

      const docsMissing = await request(`${url}/docs/missing`);
      suite.equal(docsMissing.status, 404, 'The nested mount fell into the global SPA');

      const custom = await request(`${url}/custom/anything`);
      suite.equal(custom.status, 200, 'The custom mount SPA did not answer');
      suite.equal(custom.text, 'MOUNT-CUSTOM-SHELL', 'Unexpected custom SPA body');

      const asset = await request(`${url}/assets/index-abc12345.js`);
      suite.equal(asset.status, 200, 'Unexpected asset status');
      suite.equal(
        asset.headers.get('cache-control'),
        'public, max-age=888, immutable',
        'The configured immutable cache was ignored'
      );

      const allowed = await request(`${url}/`, {
        headers: { origin: 'https://cli.test' }
      });
      suite.equal(
        allowed.headers.get('access-control-allow-origin'),
        'https://cli.test',
        'The allowed origin was not echoed'
      );
      suite.equal(
        allowed.headers.get('access-control-allow-credentials'),
        'true',
        'The credentials header is missing'
      );
      suite.equal(allowed.headers.get('x-frame-options'), 'DENY', 'Missing configured frame option');
      suite.equal(allowed.headers.get('x-content-type-options'), 'nosniff', 'Missing nosniff');

      const denied = await request(`${url}/`, {
        headers: { origin: 'https://evil.test' }
      });
      suite.equal(denied.headers.get('access-control-allow-origin'), null, 'A foreign origin was allowed');

      const api = await request(`${url}/api/hello?x=1`);
      suite.equal(api.status, 200, 'Unexpected proxy status');
      suite.equal(api.json?.url, '/api/hello?x=1', 'The proxy did not forward the path and query');

      const staticMix = await request(`${url}/mix/asset.txt`);
      suite.equal(staticMix.status, 200, 'Unexpected mixed static status');
      suite.equal(staticMix.text, 'MIX-ASSET', 'The proxy answered instead of the static file');

      const proxyMix = await request(`${url}/mix/missing`);
      suite.equal(proxyMix.status, 200, 'Unexpected mixed proxy status');
      suite.equal(proxyMix.json?.url, '/mix/missing', 'The proxy did not answer before the SPA');
    });

    await withServer([
      '-c', 'configs/full.json',
      '--mount', '/app=mounts/docs',
      '--mount', '/extra=mounts/custom',
      '-l', '0', '-n'
    ], {}, async (url) => {
      const app = await request(`${url}/app`);
      suite.equal(app.status, 200, 'Unexpected overridden mount status');
      suite.equal(app.text, 'MOUNT-DOCS', 'The --mount flag did not override the config mount');

      const guide = await request(`${url}/app/guide`);
      suite.equal(guide.status, 200, 'Unexpected guide status');
      suite.equal(guide.text, 'MOUNT-GUIDE', 'The inherited clean URL did not answer');

      const missing = await request(`${url}/app/missing`);
      suite.equal(missing.status, 404, 'The replaced config mount kept its SPA option');

      const extra = await request(`${url}/extra`);
      suite.equal(extra.status, 200, 'Unexpected extra mount status');
      suite.equal(extra.text, 'MOUNT-CUSTOM-INDEX', 'The new mount did not answer');

      const extraMissing = await request(`${url}/extra/missing`);
      suite.equal(extraMissing.status, 404, 'The new nested mount fell into the root SPA');

      const rootHome = await request(`${url}/`);
      suite.equal(rootHome.text, 'MOUNT-ROOT', 'The root mount changed');
    });
  } finally {
    await upstream.close();
  }
});

await suite.test('A config can disable the root SPA explicitly', async () => {
  await withServer(['-c', 'configs/closed.json', '-l', '0'], {}, async (url) => {
    const home = await request(`${url}/`);
    suite.equal(home.status, 200, 'Unexpected home status');
    suite.equal(home.text, 'MOUNT-ROOT', 'Unexpected home body');

    const missing = await request(`${url}/missing`);
    suite.equal(missing.status, 404, 'The config mount spa false was ignored');
  });
});

await suite.test('Explicit mounts without a directory do not serve the current directory', async () => {
  await withServer(['--mount', '/docs=mounts/docs', '--mount', '/app=mounts/app', '-l', '0'], {}, async (url) => {
    const rootResponse = await request(`${url}/`);
    suite.equal(rootResponse.status, 404, 'The current directory was added as the root mount');

    const docs = await request(`${url}/docs`);
    suite.equal(docs.status, 200, 'Unexpected docs status');
    suite.equal(docs.text, 'MOUNT-DOCS', 'Unexpected docs body');

    const app = await request(`${url}/app`);
    suite.equal(app.status, 200, 'Unexpected app status');
    suite.equal(app.text, 'MOUNT-APP', 'Unexpected app body');

    const clean = await request(`${url}/app/page`);
    suite.equal(clean.status, 200, 'The default clean URLs did not apply');
    suite.equal(clean.text, 'MOUNT-APP-PAGE', 'Unexpected page body');

    const redirect = await request(`${url}/app/page.html`);
    suite.equal(redirect.status, 301, 'Unexpected redirect status');
    suite.equal(redirect.headers.get('location'), '/app/page', 'Unexpected redirect location');

    const missing = await request(`${url}/missing`);
    suite.equal(missing.status, 404, 'An unmounted path answered');
  });
});

await suite.test('A positional directory can be combined with --mount', async () => {
  await withServer(['mounts/root', '--mount', '/docs=mounts/docs', '-l', '0'], {}, async (url) => {
    const home = await request(`${url}/`);
    suite.equal(home.status, 200, 'Unexpected home status');
    suite.equal(home.text, 'MOUNT-ROOT', 'Unexpected home body');

    const apple = await request(`${url}/apple`);
    suite.equal(apple.status, 200, 'Unexpected apple status');
    suite.equal(apple.text, 'APPLE-ROOT', 'Unexpected apple body');

    const docs = await request(`${url}/docs`);
    suite.equal(docs.status, 200, 'Unexpected docs status');
    suite.equal(docs.text, 'MOUNT-DOCS', 'Unexpected docs body');
  });
});

suite.section('The runCli entry point');

function memoryWriter() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
      return true;
    },
    text: () => text
  };
}

await suite.test('runCli starts the server, reports it and closes cleanly', async () => {
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  let seenUrl = '';
  let body = '';
  let failure = null;

  const code = await runCli([path.join(workspace, 'vite'), '-l', '0', '-n'], {
    cwd: workspace,
    stdout,
    stderr,
    isTTY: false,
    onServer: async (server, shutdown) => {
      seenUrl = server.url;
      try {
        const response = await fetch(`${server.url}/about`);
        body = await response.text();
      } catch (error) {
        failure = error;
      } finally {
        shutdown();
      }
    }
  });

  suite.equal(code, 0, 'Unexpected exit code');
  suite.assert(!failure, `The request failed: ${failure?.message}`);
  suite.equal(body, 'VITE ABOUT', 'Unexpected body');
  suite.assert(
    stdout.text().includes(`Rupress server listening on ${seenUrl}`),
    'The banner is missing'
  );
  suite.assert(stdout.text().includes('Press Ctrl+C to stop.'), 'The stop hint is missing');
  suite.equal(stderr.text(), '', 'Unexpected stderr');
});

await suite.test('runCli resolves with 1 on usage and startup errors', async () => {
  const invalidStdout = memoryWriter();
  const invalidStderr = memoryWriter();
  const invalidCode = await runCli(['--unknown'], {
    cwd: workspace,
    stdout: invalidStdout,
    stderr: invalidStderr,
    isTTY: false
  });

  suite.equal(invalidCode, 1, 'Unexpected exit code for an unknown option');
  suite.equal(invalidStdout.text(), '', 'Unexpected stdout for an unknown option');
  suite.assert(
    invalidStderr.text().includes('Error: Unknown option: --unknown'),
    `Unexpected stderr: ${invalidStderr.text()}`
  );

  const startupStdout = memoryWriter();
  const startupStderr = memoryWriter();
  const startupCode = await runCli(['no-such-directory', '--debug'], {
    cwd: workspace,
    stdout: startupStdout,
    stderr: startupStderr,
    isTTY: false
  });

  suite.equal(startupCode, 1, 'Unexpected exit code for a missing directory');
  suite.equal(startupStdout.text(), '', 'Unexpected startup stdout');
  suite.assert(
    startupStderr.text().includes('Static directory not found'),
    `Unexpected startup stderr: ${startupStderr.text()}`
  );
  suite.assert(startupStderr.text().includes('    at '), 'The debug stack is missing');
});

fs.rmSync(workspace, { recursive: true, force: true });
suite.finish();
