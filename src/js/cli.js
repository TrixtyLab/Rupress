import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { serve } from './index.js';

/**
 * Error caused by invalid command line usage, configuration or startup.
 */
export class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliError';
  }
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(
  fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')
).version;

const CONFIG_KEYS = new Set([
  'spa',
  'cors',
  'cache',
  'staticOptions',
  'security',
  'proxy',
  'cleanUrls',
  'mounts'
]);

const HELP_TEXT = `Usage: rupress [directory] [options]

Serves a static directory over HTTP.

Arguments:
  directory                  Directory to serve (default: . or the configured mounts)

Options:
  -l, --listen <port>        Port to listen on (default: PORT or 3000)
      --host <host>          Interface to bind (default: 127.0.0.1)
  -s, --single               Serve the SPA fallback (index.html) for unknown routes
      --clean-urls           Redirect .html files and serve clean URLs (default)
      --no-clean-urls        Disable clean URLs
      --mount <prefix>=<dir> Serve a directory under a URL prefix (repeatable)
      --cors                 Enable permissive CORS
      --compression          Compress static files on the fly (default)
      --no-compression       Disable dynamic compression
  -c, --config <path>        Path to a JSON configuration file (default: .rupressrc.json)
  -n, --no-clipboard         Do not copy the URL to the clipboard
  -u, --no-port-switching    Fail when the port is already in use
  -d, --debug                Print stack traces of errors
  -h, --help                 Show this help
  -v, --version              Show the version

Framework builds:
  Vite / React SPA:   rupress ./dist -s
  Vite multipage:     rupress ./dist
  Next.js static:     rupress ./out
`;

/**
 * Parses the command line arguments.
 */
function parseArgs(argv) {
  const parsed = {
    directory: null,
    listen: undefined,
    host: undefined,
    single: false,
    cors: false,
    compression: undefined,
    cleanUrls: undefined,
    mounts: [],
    configPath: undefined,
    noClipboard: false,
    noPortSwitching: false,
    debug: false,
    help: false,
    version: false
  };

  const positionals = [];
  let endOfFlags = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (endOfFlags || !argument.startsWith('-') || argument === '-') {
      positionals.push(argument);
      continue;
    }

    if (argument === '--') {
      endOfFlags = true;
      continue;
    }

    let name = argument;
    let inlineValue;

    if (argument.startsWith('--')) {
      const equals = argument.indexOf('=');
      if (equals !== -1) {
        name = argument.slice(0, equals);
        inlineValue = argument.slice(equals + 1);
      }
    } else if (argument.length > 2) {
      const shortName = argument.slice(0, 2);
      if (shortName === '-l' || shortName === '-c') {
        name = shortName;
        inlineValue = argument.slice(2);
        if (inlineValue.startsWith('=')) {
          inlineValue = inlineValue.slice(1);
        }
      }
    }

    const takeValue = () => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      if (index + 1 >= argv.length) {
        throw new CliError(`Missing value for ${name}.`);
      }
      index += 1;
      return argv[index];
    };

    switch (name) {
      case '-h':
      case '--help':
        parsed.help = true;
        break;
      case '-v':
      case '--version':
        parsed.version = true;
        break;
      case '-l':
      case '--listen':
        parsed.listen = takeValue();
        break;
      case '--host':
        parsed.host = takeValue();
        break;
      case '-s':
      case '--single':
        parsed.single = true;
        break;
      case '--cors':
        parsed.cors = true;
        break;
      case '--compression':
        parsed.compression = true;
        break;
      case '--no-compression':
        parsed.compression = false;
        break;
      case '--clean-urls':
        parsed.cleanUrls = true;
        break;
      case '--no-clean-urls':
        parsed.cleanUrls = false;
        break;
      case '--mount':
        parsed.mounts.push(takeValue());
        break;
      case '-c':
      case '--config':
        parsed.configPath = takeValue();
        break;
      case '-n':
      case '--no-clipboard':
        parsed.noClipboard = true;
        break;
      case '-u':
      case '--no-port-switching':
        parsed.noPortSwitching = true;
        break;
      case '-d':
      case '--debug':
        parsed.debug = true;
        break;
      default:
        throw new CliError(`Unknown option: ${argument}`);
    }
  }

  if (positionals.length > 1) {
    throw new CliError(
      `Expected at most one directory, received ${positionals.length}: ${positionals.join(', ')}`
    );
  }

  if (positionals.length === 1) {
    parsed.directory = positionals[0];
  }

  return parsed;
}

/**
 * Parses a port number.
 */
function parsePort(value, source) {
  const text = String(value).trim();

  if (!/^\d+$/.test(text)) {
    throw new CliError(
      `Invalid ${source} "${value}": expected an integer between 0 and 65535.`
    );
  }

  const port = Number(text);

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliError(
      `Invalid ${source} "${value}": expected an integer between 0 and 65535.`
    );
  }

  return port;
}

/**
 * Normalizes the host address accepted by the `--host` option.
 */
function normalizeHost(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CliError('Invalid host: expected an IPv4 or IPv6 address.');
  }

  let host = value.trim();

  if (host.toLowerCase() === 'localhost') {
    return '127.0.0.1';
  }

  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }

  if (net.isIP(host) === 0) {
    throw new CliError(
      `Invalid host "${value}": expected an IPv4 or IPv6 address.`
    );
  }

  return host;
}

/**
 * Normalizes and validates a mount prefix for the CLI configuration.
 */
function normalizeMountPrefix(prefix) {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new CliError('Invalid mount prefix: expected a non-empty string.');
  }

  if (
    prefix.includes('?') ||
    prefix.includes('#') ||
    prefix.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(prefix)
  ) {
    throw new CliError(
      `Invalid mount prefix "${prefix}": it cannot contain "?", "#", "\\" or control characters.`
    );
  }

  let normalized = prefix.startsWith('/') ? prefix : `/${prefix}`;

  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }

  if (normalized === '/') {
    return normalized;
  }

  for (const segment of normalized.split('/').slice(1)) {
    if (segment === '') {
      throw new CliError(
        `Invalid mount prefix "${prefix}": it cannot contain empty segments.`
      );
    }
    if (segment === '.' || segment === '..') {
      throw new CliError(
        `Invalid mount prefix "${prefix}": it cannot contain "." or ".." segments.`
      );
    }
  }

  return normalized;
}

/**
 * Loads the JSON configuration file, either the explicit path or the one
 * discovered in the working directory.
 */
function loadConfig(explicitPath, cwd) {
  let configPath;

  if (explicitPath !== undefined) {
    configPath = path.resolve(cwd, explicitPath);

    if (!fs.existsSync(configPath)) {
      throw new CliError(`Config file not found: ${explicitPath}`);
    }
  } else {
    const candidate = path.join(cwd, '.rupressrc.json');

    if (!fs.existsSync(candidate)) {
      return { config: null, path: null };
    }

    configPath = candidate;
  }

  let stat;

  try {
    stat = fs.statSync(configPath);
  } catch (error) {
    throw new CliError(`Cannot read config file "${configPath}": ${error.message}`);
  }

  if (!stat.isFile()) {
    throw new CliError(`Config path is not a file: ${configPath}`);
  }

  let data;

  try {
    data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new CliError(`Invalid JSON in config file "${configPath}": ${error.message}`);
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CliError(`Invalid config file "${configPath}": expected a JSON object.`);
  }

  for (const key of Object.keys(data)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new CliError(
        `Invalid config option "${key}" in "${configPath}". Allowed options: ${Array.from(CONFIG_KEYS).join(', ')}.`
      );
    }
  }

  if (data.spa !== undefined && typeof data.spa !== 'boolean' && typeof data.spa !== 'string') {
    throw new CliError('Invalid "spa" in the config: expected a boolean or a string.');
  }

  if (
    data.cors !== undefined &&
    typeof data.cors !== 'boolean' &&
    (typeof data.cors !== 'object' || data.cors === null || Array.isArray(data.cors))
  ) {
    throw new CliError('Invalid "cors" in the config: expected a boolean or an object.');
  }

  for (const key of ['cache', 'staticOptions', 'security', 'proxy']) {
    if (
      data[key] !== undefined &&
      (typeof data[key] !== 'object' || data[key] === null || Array.isArray(data[key]))
    ) {
      throw new CliError(`Invalid "${key}" in the config: expected an object.`);
    }
  }

  if (data.cleanUrls !== undefined && typeof data.cleanUrls !== 'boolean') {
    throw new CliError('Invalid "cleanUrls" in the config: expected a boolean.');
  }

  return { config: data, path: configPath };
}

/**
 * Builds the schema and startup options from the arguments and the config.
 */
function resolveServeArguments(parsed, config, configPath, cwd, env) {
  let port;

  if (parsed.listen !== undefined) {
    port = parsePort(parsed.listen, 'port');
  } else if (env.PORT !== undefined && String(env.PORT).trim() !== '') {
    port = parsePort(env.PORT, 'PORT');
  } else {
    port = 3000;
  }

  const host = parsed.host !== undefined ? normalizeHost(parsed.host) : '127.0.0.1';
  const mounts = new Map();
  const configMounts = config?.mounts;

  if (configMounts !== undefined) {
    if (
      typeof configMounts !== 'object' ||
      configMounts === null ||
      Array.isArray(configMounts)
    ) {
      throw new CliError(
        'Invalid "mounts" in the config: expected an object mapping prefixes to directories.'
      );
    }

    for (const [rawPrefix, value] of Object.entries(configMounts)) {
      const prefix = normalizeMountPrefix(rawPrefix);

      if (mounts.has(prefix)) {
        throw new CliError(`Duplicate mount prefix "${prefix}" in the config.`);
      }

      let dir;
      let spa;
      let cleanUrls;

      if (typeof value === 'string') {
        dir = value;
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const allowed = new Set(['dir', 'spa', 'cleanUrls']);

        for (const name of Object.keys(value)) {
          if (!allowed.has(name)) {
            throw new CliError(
              `Invalid mount "${rawPrefix}" in the config: unknown option "${name}".`
            );
          }
        }

        if (typeof value.dir !== 'string' || value.dir.length === 0) {
          throw new CliError(
            `Invalid mount "${rawPrefix}" in the config: "dir" must be a non-empty string.`
          );
        }

        dir = value.dir;
        spa = value.spa;
        cleanUrls = value.cleanUrls;

        if (
          spa !== undefined &&
          typeof spa !== 'boolean' &&
          (typeof spa !== 'string' || spa.length === 0)
        ) {
          throw new CliError(
            `Invalid mount "${rawPrefix}" in the config: "spa" must be a boolean or a non-empty string.`
          );
        }

        if (cleanUrls !== undefined && typeof cleanUrls !== 'boolean') {
          throw new CliError(
            `Invalid mount "${rawPrefix}" in the config: "cleanUrls" must be a boolean.`
          );
        }
      } else {
        throw new CliError(
          `Invalid mount "${rawPrefix}" in the config: expected a directory path or an object with "dir".`
        );
      }

      mounts.set(prefix, {
        rawDir: dir,
        dir: path.resolve(cwd, dir),
        spa,
        cleanUrls
      });
    }
  }

  const cliMountsSeen = new Set();

  for (const value of parsed.mounts) {
    const equals = value.indexOf('=');

    if (equals <= 0 || equals === value.length - 1) {
      throw new CliError(
        `Invalid --mount value "${value}": expected <prefix>=<directory>.`
      );
    }

    const prefix = normalizeMountPrefix(value.slice(0, equals));
    const dir = value.slice(equals + 1);

    if (cliMountsSeen.has(prefix)) {
      throw new CliError(`Duplicate --mount prefix "${prefix}".`);
    }

    cliMountsSeen.add(prefix);
    mounts.set(prefix, {
      rawDir: dir,
      dir: path.resolve(cwd, dir),
      spa: undefined,
      cleanUrls: undefined
    });
  }

  if (parsed.directory !== null) {
    if (cliMountsSeen.has('/')) {
      throw new CliError(
        'The directory argument and --mount / both serve the root prefix.'
      );
    }

    mounts.set('/', {
      rawDir: parsed.directory,
      dir: path.resolve(cwd, parsed.directory),
      spa: undefined,
      cleanUrls: undefined
    });
  }

  if (mounts.size === 0) {
    mounts.set('/', {
      rawDir: '.',
      dir: cwd,
      spa: undefined,
      cleanUrls: undefined
    });
  }

  for (const mount of mounts.values()) {
    let stat;

    try {
      stat = fs.statSync(mount.dir);
    } catch {
      throw new CliError(`Static directory not found: ${mount.rawDir}`);
    }

    if (!stat.isDirectory()) {
      throw new CliError(`Static directory is not a directory: ${mount.rawDir}`);
    }
  }

  if (configPath) {
    const configReal = fs.realpathSync(configPath);

    for (const mount of mounts.values()) {
      const rootReal = fs.realpathSync(mount.dir);
      const relative = path.relative(rootReal, configReal);

      if (
        relative !== '' &&
        relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      ) {
        const hidden = relative
          .split(path.sep)
          .some((segment) => segment.startsWith('.'));

        if (!hidden) {
          throw new CliError(
            `The config file "${path.relative(cwd, configPath) || configPath}" is inside the served directory "${mount.rawDir}" and would be publicly accessible. Rename it to a dotfile (for example .rupressrc.json) or move it out of the served directory.`
          );
        }
      }
    }
  }

  const mountEntries = Array.from(mounts.entries());
  let staticOption;
  const singleEntry = mountEntries[0];

  if (
    mountEntries.length === 1 &&
    singleEntry[0] === '/' &&
    singleEntry[1].spa === undefined &&
    singleEntry[1].cleanUrls === undefined
  ) {
    staticOption = singleEntry[1].dir;
  } else {
    const map = {};

    for (const [prefix, mount] of mountEntries) {
      if (mount.spa === undefined && mount.cleanUrls === undefined) {
        map[prefix] = mount.dir;
      } else {
        const entry = { dir: mount.dir };

        if (mount.spa !== undefined) {
          entry.spa = mount.spa;
        }
        if (mount.cleanUrls !== undefined) {
          entry.cleanUrls = mount.cleanUrls;
        }

        map[prefix] = entry;
      }
    }

    staticOption = map;
  }

  const schema = {
    static: staticOption
  };

  if (parsed.single) {
    schema.spa = true;
  } else if (config?.spa !== undefined) {
    schema.spa = config.spa;
  }

  if (parsed.cors) {
    schema.cors = true;
  } else if (config?.cors !== undefined) {
    schema.cors = config.cors;
  }

  if (config?.cache !== undefined) {
    schema.cache = config.cache;
  }

  if (config?.security !== undefined) {
    schema.security = config.security;
  }

  if (config?.proxy !== undefined) {
    schema.proxy = config.proxy;
  }

  if (parsed.cleanUrls !== undefined) {
    schema.cleanUrls = parsed.cleanUrls;
  } else if (config?.cleanUrls !== undefined) {
    schema.cleanUrls = config.cleanUrls;
  } else {
    schema.cleanUrls = true;
  }

  const staticOptions = { ...(config?.staticOptions || {}) };
  const configuredCompression = staticOptions.compression;

  if (parsed.compression === false) {
    staticOptions.compression = false;
  } else if (parsed.compression === true) {
    staticOptions.compression =
      configuredCompression &&
      typeof configuredCompression === 'object' &&
      !Array.isArray(configuredCompression)
        ? configuredCompression
        : {};
  } else if (configuredCompression === undefined) {
    staticOptions.compression = {};
  }

  schema.staticOptions = staticOptions;
  schema.host = host;

  return { port, host, schema };
}

/**
 * Checks whether the port can be bound on the host.
 */
function probePort(host, port) {
  return new Promise((resolve, reject) => {
    const tester = net.createServer();

    tester.unref();
    tester.once('error', (error) => {
      tester.removeAllListeners();
      if (error && error.code === 'EADDRINUSE') {
        resolve(false);
      } else {
        reject(error);
      }
    });
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen({ host, port, exclusive: true });
  });
}

/**
 * Selects the port of the server, switching to the next available one when the
 * requested port is in use and port switching is enabled.
 */
async function choosePort(host, requestedPort, allowSwitching) {
  if (requestedPort === 0) {
    return { port: 0, switchedFrom: null };
  }

  let port = requestedPort;

  while (port <= 65535) {
    let available;

    try {
      available = await probePort(host, port);
    } catch (error) {
      throw new CliError(`Cannot listen on ${host}:${port}: ${error.message}`);
    }

    if (available) {
      return {
        port,
        switchedFrom: port === requestedPort ? null : requestedPort
      };
    }

    if (!allowSwitching) {
      throw new CliError(`Port ${requestedPort} is already in use on ${host}.`);
    }

    port += 1;
  }

  throw new CliError(
    `No available port was found on ${host} starting at ${requestedPort}.`
  );
}

/**
 * Copies a value to the system clipboard, ignoring every failure.
 */
function copyToClipboard(text) {
  try {
    const platform = process.platform;
    const candidates =
      platform === 'win32'
        ? [['clip', []]]
        : platform === 'darwin'
          ? [['pbcopy', []]]
          : [
              ['wl-copy', []],
              ['xclip', ['-selection', 'clipboard']],
              ['xsel', ['--clipboard', '--input']]
            ];

    for (const [command, args] of candidates) {
      const result = spawnSync(command, args, {
        input: text,
        timeout: 1000,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore']
      });

      if (!result.error && result.status === 0) {
        return true;
      }
    }
  } catch {
    // Clipboard access is strictly best effort.
  }

  return false;
}

/**
 * Reports an error to stderr.
 */
function reportError(error, debug, stderr) {
  const message = error instanceof Error ? error.message : String(error);
  stderr.write(`Error: ${message}\n`);

  if (debug && error instanceof Error && error.stack) {
    stderr.write(`${error.stack}\n`);
  }
}

/**
 * Waits for a shutdown signal and closes the server gracefully.
 */
function waitForShutdown(server, parsed, options) {
  return new Promise((resolve) => {
    let finished = false;
    let keepAlive = null;

    if (options.keepAlive) {
      keepAlive = setInterval(() => {}, 1 << 30);
    }

    const cleanup = () => {
      if (keepAlive) {
        clearInterval(keepAlive);
        keepAlive = null;
      }

      if (options.installSignals) {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    };

    const shutdown = () => {
      if (finished) {
        return;
      }

      finished = true;

      server.close().then(
        () => {
          cleanup();
          resolve(0);
        },
        (error) => {
          cleanup();
          reportError(error, parsed.debug, options.stderr);
          resolve(1);
        }
      );
    };

    function onSignal() {
      shutdown();
    }

    if (options.installSignals) {
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
    }

    if (typeof options.onServer === 'function') {
      options.onServer(server, shutdown);
    }
  });
}

/**
 * Runs the command line interface.
 *
 * Resolves with the process exit code when the server is closed or the
 * arguments are invalid.
 */
export async function runCli(argv = process.argv.slice(2), context = {}) {
  const cwd = context.cwd ?? process.cwd();
  const env = context.env ?? process.env;
  const stdout = context.stdout ?? process.stdout;
  const stderr = context.stderr ?? process.stderr;
  const installSignals = context.installSignals !== false;
  const keepAlive = context.keepAlive !== false;
  const isTTY = context.isTTY ?? Boolean(stdout.isTTY);

  let parsed;

  try {
    parsed = parseArgs(argv);
  } catch (error) {
    reportError(error, false, stderr);
    return 1;
  }

  if (parsed.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  if (parsed.version) {
    stdout.write(`${VERSION}\n`);
    return 0;
  }

  try {
    const configResult = loadConfig(parsed.configPath, cwd);
    const resolved = resolveServeArguments(
      parsed,
      configResult.config,
      configResult.path,
      cwd,
      env
    );
    const selected = await choosePort(
      resolved.host,
      resolved.port,
      !parsed.noPortSwitching
    );

    let server;

    try {
      server = await serve(selected.port, resolved.schema);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CliError(message);
    }

    if (selected.switchedFrom !== null) {
      stdout.write(
        `Port ${selected.switchedFrom} is already in use, using ${selected.port} instead.\n`
      );
    }

    stdout.write(`Rupress server listening on ${server.url}\n`);
    stdout.write('Press Ctrl+C to stop.\n');

    if (!parsed.noClipboard && isTTY) {
      copyToClipboard(server.url);
    }

    return await waitForShutdown(server, parsed, {
      installSignals,
      keepAlive,
      stderr,
      onServer: context.onServer
    });
  } catch (error) {
    reportError(error, parsed.debug, stderr);
    return 1;
  }
}
