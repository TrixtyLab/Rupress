import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { validateRequest, collectFields } from './validation.js';
import {
  HttpResponse,
  HttpError,
  HttpRedirect,
  HttpSuccess,
  HttpInfo,
  HttpClientError,
  HttpServerError,
  HttpStatus,
  HTTP_STATUS_CODES,
  info,
  ok,
  created,
  accepted,
  noContent,
  redirect,
  error,
  success,
  clientError,
  serverError,
  statusCategory,
  statusText,
  Continue,
  SwitchingProtocols,
  Processing,
  EarlyHints,
  Ok,
  Created,
  Accepted,
  NonAuthoritativeInformation,
  NoContent,
  ResetContent,
  PartialContent,
  MultiStatus,
  AlreadyReported,
  IMUsed,
  MultipleChoices,
  MovedPermanently,
  Found,
  SeeOther,
  NotModified,
  UseProxy,
  TemporaryRedirect,
  PermanentRedirect,
  BadRequest,
  Unauthorized,
  PaymentRequired,
  Forbidden,
  NotFound,
  MethodNotAllowed,
  NotAcceptable,
  ProxyAuthenticationRequired,
  RequestTimeout,
  Conflict,
  Gone,
  LengthRequired,
  PreconditionFailed,
  PayloadTooLarge,
  UriTooLong,
  UnsupportedMediaType,
  RangeNotSatisfiable,
  ExpectationFailed,
  Teapot,
  MisdirectedRequest,
  UnprocessableContent,
  Locked,
  FailedDependency,
  TooEarly,
  UpgradeRequired,
  PreconditionRequired,
  TooManyRequests,
  RequestHeaderFieldsTooLarge,
  UnavailableForLegalReasons,
  InternalServerError,
  NotImplemented,
  BadGateway,
  ServiceUnavailable,
  GatewayTimeout,
  HttpVersionNotSupported,
  VariantAlsoNegotiates,
  InsufficientStorage,
  LoopDetected,
  NotExtended,
  NetworkAuthenticationRequired
} from './http.js';

export * from './http.js';
export { validateBody, validateRequest, collectFields, isFieldDescriptor } from './validation.js';

const require = createRequire(import.meta.url);

/**
 * The prefix of the native binding of every platform recognized by the loader.
 *
 * Published packages ship `win.node` and `lin.node`; `mac.node` and the
 * `-arm64` variants come from source builds. The loader below picks the file
 * that matches the runtime, so installing the package on Windows never tries
 * to load the Linux or macOS build.
 */
const BINDING_PREFIX = {
  win32: 'win',
  linux: 'lin',
  darwin: 'mac'
};

/**
 * The architecture covered by the unprefixed binding of every platform.
 *
 * Published packages ship `win.node` and `lin.node` for x64. A source build on
 * macOS produces `mac.node` for Apple Silicon and `mac-x64.node` for Intel;
 * the unprefixed name is the fallback for the main architecture of the
 * platform.
 */
const PRIMARY_ARCH = {
  win32: 'x64',
  linux: 'x64',
  darwin: 'arm64'
};

/**
 * The names of the native bindings to try, from the most specific one to the
 * fallback of the platform.
 */
function bindingNames() {
  const prefix = BINDING_PREFIX[process.platform];

  if (!prefix) {
    return [];
  }

  const specific = `${prefix}-${process.arch}.node`;
  const primary = `${prefix}.node`;

  return process.arch === PRIMARY_ARCH[process.platform] ? [primary] : [specific, primary];
}

/**
 * Resolves the compiled native addon.
 *
 * The JavaScript sources live in `src/js` and are copied into `dist` by the build
 * script, therefore the addon may live either next to this file (when it runs from
 * `dist`) or inside the build output directory (when the sources run directly).
 */
function loadAddon() {
  const names = bindingNames();

  if (names.length === 0) {
    throw new Error(
      `Rupress does not ship a native addon for ${process.platform}-${process.arch}.`
    );
  }

  for (const name of names) {
    for (const candidate of [`./${name}`, `../../dist/${name}`, `../dist/${name}`]) {
      try {
        return require(candidate);
      } catch (err) {
        // Only a missing file is retried with the next candidate: any other failure
        // (incompatible ABI, corrupted binary, ...) must surface to the caller.
        if (err?.code !== 'MODULE_NOT_FOUND') {
          throw new Error(
            `The native addon "${name}" could not be loaded on ` +
              `${process.platform}-${process.arch}: ${err.message}`,
            { cause: err }
          );
        }
      }
    }
  }

  throw new Error(
    `Native addon not found for ${process.platform}-${process.arch}. ` +
      `Expected "${names[0]}" next to the JavaScript layer. ` +
      'Run "pnpm build" (or "pnpm build:release") to compile it.'
  );
}

const addon = loadAddon();

/**
 * Safely parses JSON request body on demand to prevent memory bloat in V8.
 *
 * URL-encoded forms are decoded into a plain object, so the handlers do not have
 * to parse them. A repeated key becomes an array, preserving every value.
 */
function parseBody(rawBody, headers) {
  if (!rawBody) return null;
  const contentType = headers['content-type'] || headers['Content-Type'] || '';

  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(rawBody);
    } catch {
      return rawBody;
    }
  }

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const result = {};

    for (const [key, value] of new URLSearchParams(rawBody)) {
      if (Object.hasOwn(result, key)) {
        result[key] = Array.isArray(result[key]) ? [...result[key], value] : [result[key], value];
      } else {
        result[key] = value;
      }
    }

    return result;
  }

  return rawBody;
}

/**
 * Builds a lazy request context to minimize garbage collection pressure.
 */
function createContext(rawReq) {
  let parsedBody = undefined;
  let parsedJson = undefined;
  const query = rawReq.query || {};
  const queryAll = rawReq.queryAll ||
    Object.fromEntries(Object.entries(query).map(([key, value]) => [key, [value]]));

  const ctx = {
    method: rawReq.method,
    path: rawReq.path,
    /** The percent-decoded path, without the query string. */
    pathname: rawReq.pathname || rawReq.path,
    params: rawReq.params || {},
    query,
    /** Every value of every query key, so repeated keys are not lost. */
    queryAll,
    headers: rawReq.headers || {},
    user: rawReq.user || null,

    get rawBody() {
      return rawReq.body || null;
    },

    get body() {
      if (parsedBody === undefined) {
        parsedBody = parseBody(rawReq.body, rawReq.headers);
      }
      return parsedBody;
    },

    set body(val) {
      parsedBody = val;
    },

    json() {
      if (parsedJson === undefined) {
        if (parsedBody && typeof parsedBody === 'object') {
          parsedJson = parsedBody;
        } else {
          parsedJson = JSON.parse(rawReq.body || '{}');
        }
      }
      return parsedJson;
    }
  };

  return ctx;
}

/**
 * Validates a status code before it reaches the native layer.
 *
 * A missing status means `200 OK`; a status that is present but invalid is
 * reported as a `500` so the client never receives a malformed status line.
 */
function normalizeStatus(status) {
  if (status === undefined || status === null) {
    return 200;
  }

  const code = Number(status);
  if (!Number.isInteger(code) || code < 100 || code > 599) {
    return 500;
  }
  return code;
}

/**
 * Normalizes the headers of a response.
 *
 * The names are lowercased (so `Content-Type` and `content-type` can never be sent
 * twice) and the entries with an invalid name or with control characters in the
 * value are discarded, avoiding malformed responses.
 *
 * When a name is repeated in different cases, the first one wins.
 */
function normalizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') {
    return {};
  }

  const normalized = {};

  for (const [name, value] of Object.entries(headers)) {
    if (typeof name !== 'string') continue;

    const key = name.toLowerCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(key)) continue;
    if (key in normalized) continue;

    const text = String(value);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000a-\u001f]/.test(text)) continue;

    normalized[key] = text;
  }

  return normalized;
}

/**
 * Checks whether a header is already defined, ignoring the case of its name.
 *
 * @param {object} headers Headers of the response.
 * @param {string} name Name of the header.
 * @returns {boolean}
 */
function hasHeader(headers, name) {
  if (!headers || typeof headers !== 'object') {
    return false;
  }

  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/**
 * Formats a clean native response object for the Rust N-API layer, ensuring
 * optional string and buffer properties are only set when present to avoid type errors.
 */
function formatNativeResponse(status, headers = {}, bodyStr = undefined, binary = undefined, interim = undefined) {
  const resp = {
    status: normalizeStatus(status),
    headers: normalizeHeaders(headers)
  };
  if (typeof bodyStr === 'string') {
    resp.body = bodyStr;
  }
  if (Buffer.isBuffer(binary)) {
    resp.binary = binary;
  } else if (binary instanceof Uint8Array) {
    resp.binary = Buffer.from(binary.buffer, binary.byteOffset, binary.byteLength);
  }
  if (interim) {
    resp.interim = interim;
  }
  return resp;
}

/**
 * Builds the native payload of an interim (1xx) response.
 */
function formatInterimResponse(response) {
  if (!response || typeof response !== 'object') {
    return null;
  }

  const status = Number(response.status);
  if (!Number.isFinite(status) || status < 100 || status > 199) {
    return null;
  }
  return {
    status,
    headers: normalizeHeaders(response.headers)
  };
}

/**
 * Checks whether a status code belongs to the informational category.
 */
function isInformational(status) {
  const code = Number(status);
  return Number.isFinite(code) && code >= 100 && code <= 199;
}

/**
 * Keys that describe an HTTP response.
 */
const RESPONSE_KEYS = new Set(['status', 'body', 'headers', 'binary', 'interim']);

/**
 * Checks whether a plain object describes an HTTP response.
 *
 * The object must only contain response keys, so a data object such as
 * `{ status: 'online' }` or `{ saved: true, body: ... }` is serialized as the body
 * of the response instead of being rejected as an invalid status.
 */
function isResponseDescriptor(res) {
  const keys = Object.keys(res);

  if (keys.length === 0) {
    return false;
  }

  if (!keys.every((key) => RESPONSE_KEYS.has(key))) {
    return false;
  }

  // A numeric status always describes the response (even if it is out of range,
  // which is reported as a 500). A textual status is a regular data property.
  if ('status' in res) {
    return typeof res.status === 'number';
  }

  return true;
}

/**
 * Reports an unexpected failure in the console, including the stack trace.
 */
function reportUnexpectedError(err, path) {
  const message = String(err?.message || err || 'An unexpected error occurred');
  console.error(`[server] Unhandled error while serving ${path}: ${message}`);

  if (err?.stack) {
    console.error(err.stack);
  }
}

/**
 * Reports a server error raised by the application.
 */
function reportServerError(status, title, message, path) {
  console.error(`[server] ${status} ${title} while serving ${path}: ${message}`);
}

/**
 * Normalizes any handler return value into the binary transport layout expected by Rust,
 * supporting HttpErrors, HttpRedirects, HttpResponses, zero-copy buffers, Web API Responses, and serialized objects.
 */
async function normalizeResponse(res, path = null) {
  // `[interim, final]` allows sending an informational response followed by a final one.
  if (Array.isArray(res) && res.length === 2) {
    const interim = formatInterimResponse(res[0]);
    if (interim) {
      const final = await normalizeResponse(res[1], path);
      final.interim = interim;
      return final;
    }
    // Not an interim/final pair: the array is serialized as a regular body below.
  }

  if (res instanceof HttpError) {
    return formatNativeResponse(
      res.status,
      { 'content-type': 'application/json', ...res.headers },
      JSON.stringify(res.toJSON(path))
    );
  }

  if (res instanceof HttpRedirect) {
    const headers = { ...res.headers };
    if (res.location && !headers['location']) {
      headers['location'] = res.location;
    }
    const bodyStr = res.body !== null && res.body !== undefined
      ? (typeof res.body === 'string' ? res.body : JSON.stringify(res.body))
      : undefined;
    return formatNativeResponse(res.status, headers, bodyStr);
  }

  // Informational responses are interim: they are flushed before the final response.
  if (res instanceof HttpInfo) {
    const interim = formatInterimResponse(res);
    const final = res.final !== null && res.final !== undefined
      ? await normalizeResponse(res.final, path)
      : formatNativeResponse(200, {}, undefined);

    if (interim) {
      final.interim = interim;
    }
    return final;
  }

  if (res instanceof HttpResponse) {
    const isBin = Buffer.isBuffer(res.body) || res.body instanceof Uint8Array;
    const binData = isBin ? res.body : undefined;
    let bodyStr = undefined;
    const headers = { ...res.headers };

    if (!isBin) {
      if (typeof res.body === 'string') {
        bodyStr = res.body;
        if (!hasHeader(headers, 'content-type')) {
          headers['content-type'] = 'text/plain; charset=utf-8';
        }
      } else if (res.body !== null && res.body !== undefined) {
        bodyStr = JSON.stringify(res.body);
        if (!hasHeader(headers, 'content-type')) {
          headers['content-type'] = 'application/json';
        }
      }
    } else {
      if (!hasHeader(headers, 'content-type')) {
        headers['content-type'] = 'application/octet-stream';
      }
    }

    return formatNativeResponse(res.status, headers, bodyStr, binData);
  }

  if (Buffer.isBuffer(res) || res instanceof Uint8Array) {
    return formatNativeResponse(
      200,
      { 'content-type': 'application/octet-stream' },
      undefined,
      res
    );
  }

  if (typeof Response !== 'undefined' && res instanceof Response) {
    const status = res.status;
    const headers = {};
    if (res.headers && typeof res.headers.forEach === 'function') {
      res.headers.forEach((value, key) => {
        headers[key] = value;
      });
    }
    const body = await res.text();
    return formatNativeResponse(status, headers, body);
  }

  if (res !== null && typeof res === 'object') {
    if (isResponseDescriptor(res)) {
      const isBin = Buffer.isBuffer(res.binary) || res.binary instanceof Uint8Array;
      const binData = isBin ? res.binary : undefined;
      const bodyStr = typeof res.body === 'string'
        ? res.body
        : (res.body !== undefined && res.body !== null ? JSON.stringify(res.body) : undefined);
      const native = formatNativeResponse(res.status, res.headers, bodyStr, binData);

      const interim = formatInterimResponse(res.interim || {});
      if (interim) {
        native.interim = interim;
      } else if (isInformational(res.status)) {
        // A plain object carrying a 1xx status is treated as an interim response.
        const plainInterim = formatInterimResponse(res);
        if (plainInterim) {
          native.interim = plainInterim;
          native.status = 200;
          native.headers = {};
          delete native.body;
          delete native.binary;
        }
      }
      return native;
    }
    return formatNativeResponse(
      200,
      { 'content-type': 'application/json' },
      JSON.stringify(res)
    );
  }

  return formatNativeResponse(
    200,
    { 'content-type': 'text/plain; charset=utf-8' },
    String(res ?? '')
  );
}

const RESERVED_SCHEMA_KEYS = new Set([
  'port',
  'host',
  'before',
  'after',
  'notFound',
  'rpc',
  'actions',
  'static',
  'staticOptions',
  'spa',
  'cache',
  'proxy',
  'cors',
  'security',
  'handleSignals'
]);

/**
 * HTTP methods that carry a request body, and therefore validate the `fields` schema.
 */
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/**
 * Extracts the declarative schemas of a route definition.
 *
 * - `fields` describes the body (only for the methods that carry one).
 * - `query` describes the query string.
 * - `params` describes the path parameters.
 *
 * @param {object} definition Route definition.
 * @returns {{ schemas: object, options: object }|null} The validation descriptor.
 */
function extractValidation(definition) {
  if (!definition || typeof definition !== 'object') {
    return null;
  }

  const schemas = {};

  if (definition.fields) {
    schemas.fields = definition.fields;
  }
  if (definition.query) {
    schemas.query = definition.query;
  }
  if (definition.params) {
    schemas.params = definition.params;
  }

  if (Object.keys(schemas).length === 0) {
    return null;
  }

  // The schemas are validated when the server starts, so a typo is reported
  // instead of failing on the first request.
  for (const [source, schema] of Object.entries(schemas)) {
    try {
      collectFields(schema);
    } catch (error) {
      throw new TypeError(`Invalid "${source}" schema: ${error.message}`);
    }
  }

  const options = definition.validation;

  if (options !== undefined) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Invalid "validation" option: expected an object.');
    }

    if (
      options.status !== undefined &&
      (!Number.isInteger(options.status) || options.status < 400 || options.status > 599)
    ) {
      throw new TypeError(
        'Invalid "validation.status": expected an integer between 400 and 599.'
      );
    }

    if (options.collectErrors !== undefined && typeof options.collectErrors !== 'boolean') {
      throw new TypeError('Invalid "validation.collectErrors": expected a boolean.');
    }
  }

  return { schemas, options };
}

/**
 * Normalizes a hook option into an array of functions.
 *
 * @param {Function|Function[]|undefined} value Hook or hooks.
 * @param {string} key Key of the declaration.
 * @param {string} name Name of the hook.
 * @returns {Function[]|undefined} The normalized hooks.
 */
function normalizeHookList(value, key, name) {
  if (value === undefined) {
    return undefined;
  }

  const hooks = Array.isArray(value) ? value : [value];

  for (const hook of hooks) {
    if (typeof hook !== 'function') {
      throw new TypeError(
        `Invalid route "${key}": the "${name}" hook must be a function or an array of functions.`
      );
    }
  }

  return hooks;
}

/**
 * Extracts the hooks of a route definition.
 *
 * @param {string} key Key of the declaration.
 * @param {object} definition Route definition.
 * @returns {{ before?: Function[], after?: Function[] }} The hooks.
 */
function extractRouteHooks(key, definition) {
  if (!definition || typeof definition !== 'object') {
    return {};
  }

  return {
    before: normalizeHookList(definition.before, key, 'before'),
    after: normalizeHookList(definition.after, key, 'after')
  };
}

/**
 * Validates the port used to bind the server.
 *
 * @param {number} port Requested port.
 * @returns {number} The validated port.
 */
function validatePort(port) {
  const value = Number(port);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new TypeError(`Invalid port: ${port}. It must be an integer between 0 and 65535.`);
  }
  return value;
}

/**
 * Verifies that the directory used for the static files exists.
 */
function validateStaticDirectory(directory) {
  try {
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
      throw new Error(`Static directory not found: ${directory}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Static directory not found')) {
      throw err;
    }
    throw new Error(`Static directory is not accessible: ${directory}`);
  }
}

/**
 * Resolves the file served when no route matches (the entry point of a SPA).
 *
 * @param {boolean|string} spa Value of the `spa` option.
 * @param {Array<{ prefix: string, dir: string }>} staticRoots Static directories.
 * @returns {string} Path of the entry point.
 */
function resolveSpaFallback(spa, staticRoots) {
  if (typeof spa === 'string') {
    return spa;
  }

  const root = staticRoots.find((entry) => entry.prefix === '/') || staticRoots[0];

  if (!root) {
    throw new Error('The "spa" option needs a static directory to serve the entry point.');
  }

  return path.join(root.dir, 'index.html');
}

/**
 * The HTTP verbs that can be used to declare a route.
 */
const ROUTE_METHODS = new Set([
  'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'ALL', 'RPC'
]);

/**
 * The verbs accepted inside a path object (`'/path': { GET, POST }`).
 *
 * `RPC` is excluded because it is only meaningful as a prefix of the key.
 */
const ROUTE_OBJECT_METHODS = new Set(
  Array.from(ROUTE_METHODS).filter((method) => method !== 'RPC')
);

/**
 * The keys accepted besides the verbs of a path object.
 */
const PATH_ROUTE_KEYS = new Set([
  'fields',
  'query',
  'params',
  'validation',
  'auth',
  'before',
  'after'
]);

/**
 * The keys accepted by a method-prefixed object (`'GET /path': { handler }`).
 */
const METHOD_ROUTE_KEYS = new Set([...PATH_ROUTE_KEYS, 'handler']);

/**
 * Throws when a route definition carries an option that is not part of the API.
 *
 * @param {string} key Key of the declaration.
 * @param {object} definition Route definition.
 * @param {Set<string>} allowed Allowed options.
 */
function assertKnownKeys(key, definition, allowed) {
  for (const name of Object.keys(definition)) {
    if (!allowed.has(name)) {
      throw new TypeError(
        `Invalid route "${key}": unknown option "${name}". ` +
          `Allowed options: ${Array.from(allowed).join(', ')}.`
      );
    }
  }
}

/**
 * Validates the declaration of a route.
 *
 * @param {string} key Key of the schema.
 * @param {string} verb The verb of the declaration.
 * @param {string} path The path of the declaration.
 */
function validateRoute(key, verb, path) {
  if (!ROUTE_METHODS.has(verb)) {
    throw new TypeError(
      `Invalid route "${key}": "${verb}" is not a valid HTTP method ` +
        `(${Array.from(ROUTE_METHODS).join(', ')}).`
    );
  }

  if (!path.startsWith('/')) {
    throw new TypeError(`Invalid route "${key}": the path must start with "/".`);
  }
}

/**
 * Default browser security headers.
 */
const DEFAULT_SECURITY_HEADERS = {
  contentSecurityPolicy: undefined,
  strictTransportSecurity: undefined,
  frameOptions: 'SAMEORIGIN',
  referrerPolicy: 'strict-origin-when-cross-origin',
  xContentTypeOptions: 'nosniff',
  xXssProtection: '0'
};

const SECURITY_HEADER_KEYS = Object.keys(DEFAULT_SECURITY_HEADERS);

/**
 * Translates the `security.headers` option into the resolved native shape.
 *
 * @param {boolean|object|undefined} headers Public option.
 * @returns {object} Every header resolved (absent headers are `undefined`).
 */
function translateSecurityHeaders(headers) {
  if (headers === undefined || headers === true) {
    return { ...DEFAULT_SECURITY_HEADERS };
  }

  if (headers === false) {
    const disabled = {};
    for (const name of SECURITY_HEADER_KEYS) {
      disabled[name] = undefined;
    }
    return disabled;
  }

  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new TypeError(
      'Invalid "security.headers": expected a boolean or an object of header values.'
    );
  }

  const resolved = { ...DEFAULT_SECURITY_HEADERS };

  for (const [name, value] of Object.entries(headers)) {
    if (!Object.hasOwn(DEFAULT_SECURITY_HEADERS, name)) {
      throw new TypeError(
        `Invalid "security.headers": unknown option "${name}". ` +
          `Allowed options: ${SECURITY_HEADER_KEYS.join(', ')}.`
      );
    }

    if (value === false) {
      resolved[name] = undefined;
    } else if (typeof value === 'string') {
      resolved[name] = value;
    } else if (value !== undefined) {
      throw new TypeError(
        `Invalid "security.headers.${name}": expected a string or false.`
      );
    }
  }

  return resolved;
}

/**
 * Validates a boolean security option and resolves its default.
 */
function translateSecurityBoolean(value, name, defaultValue) {
  if (value === undefined) {
    return defaultValue;
  }

  if (typeof value !== 'boolean') {
    throw new TypeError(`Invalid "security.${name}": expected a boolean.`);
  }

  return value;
}

/**
 * Validates the `allowIps` / `denyIps` options.
 *
 * @param {string|string[]|undefined} value Public option.
 * @param {string} name Name of the option.
 * @returns {string[]|undefined} The list of rules.
 */
function translateIpRules(value, name) {
  if (value === undefined) {
    return undefined;
  }

  const entries = Array.isArray(value) ? value : [value];
  const rules = [];

  for (const entry of entries) {
    if (typeof entry !== 'string') {
      throw new TypeError(
        `Invalid "security.${name}": expected an IP address/CIDR string or an array of them.`
      );
    }
    rules.push(entry);
  }

  return rules;
}

/**
 * Translates the public security options into the shape expected by the native layer.
 *
 * @param {object} security Public security options.
 * @returns {object} Native security options.
 */
function translateSecurityOptions(security) {
  if (!security || typeof security !== 'object') {
    return {};
  }

  const rateLimit = security.rateLimit;
  const isRateLimitObject = rateLimit && typeof rateLimit === 'object';

  if (security.tls && typeof security.tls === 'object' && security.tls.insecure === true) {
    console.warn(
      '[server] WARNING: the TLS verification of the proxy is disabled. ' +
        'Never use this setting in production.'
    );
  }

  return {
    enableRateLimit: rateLimit !== false,
    rateLimitMax: isRateLimitObject ? rateLimit.max : undefined,
    rateLimitWindowSecs: isRateLimitObject ? rateLimit.windowSecs : undefined,
    rateLimitKeyBy: isRateLimitObject ? toArray(rateLimit.keyBy) : undefined,
    maxBodySizeBytes: security.maxBodySize,
    headers: translateSecurityHeaders(security.headers),
    allowIps: translateIpRules(security.allowIps, 'allowIps'),
    denyIps: translateIpRules(security.denyIps, 'denyIps'),
    proxyHeaders: translateSecurityBoolean(security.proxyHeaders, 'proxyHeaders', true),
    accessLog: translateSecurityBoolean(security.accessLog, 'accessLog', false),
    requestId: translateSecurityBoolean(security.requestId, 'requestId', false),
    auth: translateAuthOptions(security.auth),
    tls: translateTlsOptions(security.tls),
    trustProxy: translateTrustProxy(security.trustProxy)
  };
}

/**
 * Joins the prefix of a route group and the path of a route.
 *
 * @param {string} prefix Prefix of the group.
 * @param {string} routePath Path of the route.
 * @returns {string} The joined path.
 */
function joinGroupPath(prefix, routePath) {
  const base = prefix === '/' ? '' : prefix.replace(/\/+$/, '');
  const suffix = routePath.startsWith('/') ? routePath : `/${routePath}`;
  return base + suffix || '/';
}

/**
 * Validates and normalizes the options of a route group.
 */
function normalizeGroupOptions(options) {
  if (options === undefined || options === null) {
    return {};
  }

  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Invalid route group options: expected an object.');
  }

  const allowed = new Set(['before', 'after', 'auth']);

  for (const name of Object.keys(options)) {
    if (!allowed.has(name)) {
      throw new TypeError(
        `Invalid route group option "${name}". Allowed options: before, after, auth.`
      );
    }
  }

  const normalized = {};

  if (options.before !== undefined) {
    normalized.before = normalizeHookList(options.before, 'route group', 'before');
  }
  if (options.after !== undefined) {
    normalized.after = normalizeHookList(options.after, 'route group', 'after');
  }
  if (options.auth !== undefined) {
    if (!options.auth || typeof options.auth !== 'object' || Array.isArray(options.auth)) {
      throw new TypeError('Invalid route group "auth": expected an object.');
    }
    normalized.auth = options.auth;
  }

  return normalized;
}

/**
 * Merges the auth and hooks of a route group into a route definition.
 */
function mergeGroupDefinition(definition, groupOptions, key) {
  const merged = { ...definition };
  const existingGroups = Array.isArray(definition[ANY_OF_GROUPS])
    ? definition[ANY_OF_GROUPS].map((group) => [...group])
    : [];
  const routeAuth =
    definition.auth && typeof definition.auth === 'object' && !Array.isArray(definition.auth)
      ? definition.auth
      : {};
  const groupAuth =
    groupOptions.auth && typeof groupOptions.auth === 'object' ? groupOptions.auth : {};
  const auth = { ...routeAuth };

  const groupPermissions = toArray(groupAuth.permissions) || [];
  const routePermissions = toArray(routeAuth.permissions) || [];
  const permissions = [];

  for (const permission of [...groupPermissions, ...routePermissions]) {
    if (!permissions.includes(permission)) {
      permissions.push(permission);
    }
  }

  if (permissions.length > 0) {
    auth.permissions = permissions;
  }

  if (routeAuth.public !== undefined) {
    auth.public = routeAuth.public;
  } else if (groupAuth.public !== undefined) {
    auth.public = groupAuth.public;
  }

  if (Object.keys(auth).length > 0) {
    merged.auth = auth;
  } else {
    delete merged.auth;
  }

  const groups = [...existingGroups];

  if (groupAuth.anyOf !== undefined) {
    const anyOf = toArray(groupAuth.anyOf);
    if (anyOf && anyOf.length > 0) {
      groups.push(anyOf);
    }
  }

  if (groups.length > 0) {
    merged[ANY_OF_GROUPS] = groups;
  }

  const routeBefore = normalizeHookList(definition.before, key, 'before') || [];
  const routeAfter = normalizeHookList(definition.after, key, 'after') || [];
  const before = [...(groupOptions.before || []), ...routeBefore];
  const after = [...routeAfter, ...(groupOptions.after || [])];

  if (before.length > 0) {
    merged.before = before;
  }
  if (after.length > 0) {
    merged.after = after;
  }

  return merged;
}

/**
 * Groups routes under a common prefix with shared auth and hooks.
 *
 * The returned route map is meant to be spread into the schema of `serve()`:
 *
 * ```js
 * serve(0, {
 *   ...group('/api', { auth: { permissions: ['api'] } }, {
 *     '/users': () => users
 *   })
 * });
 * ```
 *
 * @param {string} prefix Prefix of every route, starting with "/".
 * @param {object} [options] Shared auth and hooks of the group.
 * @param {object} routes Routes of the group.
 * @returns {object} The prefixed route map.
 */
export function group(prefix, options, routes) {
  if (typeof prefix !== 'string' || !prefix.startsWith('/')) {
    throw new TypeError('Invalid route group prefix: expected a string starting with "/".');
  }

  let groupOptionsInput = options;
  let routeMap = routes;

  if (routeMap === undefined) {
    routeMap = groupOptionsInput;
    groupOptionsInput = undefined;
  }

  if (!routeMap || typeof routeMap !== 'object' || Array.isArray(routeMap)) {
    throw new TypeError('Invalid route group: expected an object of routes.');
  }

  const groupOptions = normalizeGroupOptions(groupOptionsInput);
  const result = {};

  for (const [key, value] of Object.entries(routeMap)) {
    if (RESERVED_SCHEMA_KEYS.has(key)) {
      throw new TypeError(
        `Invalid route group: the reserved option "${key}" cannot be declared inside a group.`
      );
    }

    if (key.includes(' ')) {
      const [verb, ...pathSegments] = key.trim().split(/\s+/);
      const routePath = pathSegments.join(' ');
      const method = verb.toUpperCase();

      validateRoute(key, method, routePath);

      if (method === 'RPC') {
        if (typeof value !== 'function') {
          throw new TypeError(`Invalid route "${key}": RPC routes need a function handler.`);
        }

        const prefixed = joinGroupPath(prefix, routePath);
        const wrapped = (ctx) => {
          const input = ctx.method === 'GET' ? ctx.query : (ctx.body ?? ctx.query ?? {});
          return value(input, ctx);
        };

        for (const rpcMethod of ['POST', 'GET']) {
          const definition = mergeGroupDefinition(
            { handler: wrapped },
            groupOptions,
            `${rpcMethod} ${prefixed}`
          );
          result[`${rpcMethod} ${prefixed}`] = definition;
        }
        continue;
      }

      const prefixed = joinGroupPath(prefix, routePath);
      let definition;

      if (typeof value === 'function') {
        definition = { handler: value };
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        assertKnownKeys(key, value, METHOD_ROUTE_KEYS);

        if (typeof value.handler !== 'function') {
          throw new TypeError(
            `Invalid route "${key}": the "handler" option must be a function.`
          );
        }
        definition = { ...value };
      } else {
        throw new TypeError(
          `Invalid route "${key}": the handler must be a function or an object with a handler.`
        );
      }

      result[`${method} ${prefixed}`] = mergeGroupDefinition(
        definition,
        groupOptions,
        `${method} ${prefixed}`
      );
    } else if (key.startsWith('/')) {
      validateRoute(key, 'GET', key);

      if (typeof value === 'function') {
        const prefixed = joinGroupPath(prefix, key);
        result[`GET ${prefixed}`] = mergeGroupDefinition(
          { handler: value },
          groupOptions,
          `GET ${prefixed}`
        );
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const name of Object.keys(value)) {
          if (!PATH_ROUTE_KEYS.has(name) && !ROUTE_OBJECT_METHODS.has(name.toUpperCase())) {
            throw new TypeError(
              `Invalid route "${key}": unknown option "${name}". Allowed options: ` +
                `${Array.from(PATH_ROUTE_KEYS).join(', ')} and the HTTP methods ` +
                `(${Array.from(ROUTE_OBJECT_METHODS).join(', ')}).`
            );
          }
        }

        const shared = {};
        for (const name of ['fields', 'query', 'params', 'validation', 'auth', 'before', 'after']) {
          if (Object.hasOwn(value, name)) {
            shared[name] = value[name];
          }
        }

        const prefixed = joinGroupPath(prefix, key);
        let registered = 0;

        for (const [subVerb, subHandler] of Object.entries(value)) {
          const method = subVerb.toUpperCase();

          if (!ROUTE_OBJECT_METHODS.has(method)) {
            continue;
          }
          if (typeof subHandler !== 'function') {
            throw new TypeError(
              `Invalid route "${key}": the method "${subVerb}" must have a function handler.`
            );
          }

          result[`${method} ${prefixed}`] = mergeGroupDefinition(
            { ...shared, handler: subHandler },
            groupOptions,
            `${method} ${prefixed}`
          );
          registered += 1;
        }

        if (registered === 0) {
          throw new TypeError(
            `Invalid route "${key}": declare at least one HTTP method ` +
              `(${Array.from(ROUTE_OBJECT_METHODS).join(', ')}).`
          );
        }
      } else {
        throw new TypeError(`Invalid route "${key}": the handler must be a function or an object.`);
      }
    } else {
      throw new TypeError(
        `Invalid route "${key}": the path must start with "/" ` +
          `(the reserved options are: ${Array.from(RESERVED_SCHEMA_KEYS).join(', ')}).`
      );
    }
  }

  return result;
}

/**
 * Installs one-shot SIGINT/SIGTERM handlers that close the server.
 *
 * @param {Function} close Closes the server.
 * @returns {Function} Removes the signal listeners.
 */
function installSignalHandlers(close) {
  let active = true;

  const cleanup = () => {
    if (!active) return;
    active = false;
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  };

  const onSignal = () => {
    if (!active) return;
    cleanup();
    try {
      Promise.resolve(close()).catch((err) => {
        console.error(`[server] Failed to close during shutdown: ${err?.message || err}`);
      });
    } catch (err) {
      console.error(`[server] Failed to close during shutdown: ${err?.message || err}`);
    }
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  return cleanup;
}

/**
 * Translates the `trustProxy` option into the list expected by the native layer.
 *
 * @param {boolean|string|string[]|undefined} trustProxy Public option.
 * @returns {string[]|undefined} Trusted proxies.
 */
function translateTrustProxy(trustProxy) {
  if (trustProxy === undefined || trustProxy === null || trustProxy === false) {
    return undefined;
  }

  if (trustProxy === true) {
    console.warn(
      '[server] WARNING: trustProxy accepts the client address from any proxy. ' +
        'Only enable it behind a proxy you control.'
    );
    return ['*'];
  }

  return toArray(trustProxy);
}

/**
 * Translates the public TLS options into the native shape.
 *
 * @param {object} tls Public TLS options.
 * @returns {object|undefined} Native TLS options.
 */
function translateTlsOptions(tls) {
  if (!tls || typeof tls !== 'object') {
    return undefined;
  }

  const roots = tls.roots;

  if (roots !== undefined && !['bundled', 'system', 'both'].includes(roots)) {
    throw new TypeError(
      `Invalid "security.tls.roots": "${roots}". Expected "bundled", "system" or "both".`
    );
  }

  return {
    insecure: tls.insecure === true,
    ca: tls.ca,
    roots
  };
}

/**
 * Normalizes one JWT public key entry (PEM or JWK).
 */
function normalizeJwtKey(entry, label) {
  if (typeof entry === 'string') {
    if (entry.trim().length === 0) {
      throw new TypeError(`Invalid ${label}: the PEM string must not be empty.`);
    }
    return { pem: entry };
  }

  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError(`Invalid ${label}: expected a PEM string or a public key object.`);
  }

  if (entry.pem !== undefined) {
    if (typeof entry.pem !== 'string') {
      throw new TypeError(`Invalid ${label}: "pem" must be a string.`);
    }

    const key = { pem: entry.pem };
    for (const field of ['kid', 'alg']) {
      if (entry[field] !== undefined) {
        if (typeof entry[field] !== 'string') {
          throw new TypeError(`Invalid ${label}: "${field}" must be a string.`);
        }
        key[field] = entry[field];
      }
    }
    return key;
  }

  if (typeof entry.kty !== 'string') {
    throw new TypeError(`Invalid ${label}: expected a PEM or a JWK with "kty".`);
  }

  const key = { kty: entry.kty };
  for (const field of ['kid', 'alg', 'crv', 'n', 'e', 'x', 'y']) {
    if (entry[field] !== undefined) {
      if (typeof entry[field] !== 'string') {
        throw new TypeError(`Invalid ${label}: "${field}" must be a string.`);
      }
      key[field] = entry[field];
    }
  }
  return key;
}

/**
 * Translates `publicKeys` and `jwks` into the native key list.
 */
function translateJwtKeys(jwt) {
  const keys = [];
  const publicKeys = jwt.publicKeys;

  if (publicKeys !== undefined) {
    const entries = Array.isArray(publicKeys) ? publicKeys : [publicKeys];
    entries.forEach((entry, index) => {
      keys.push(normalizeJwtKey(entry, `"security.auth.jwt.publicKeys[${index}]"`));
    });
  }

  if (jwt.jwks !== undefined) {
    const list = Array.isArray(jwt.jwks)
      ? jwt.jwks
      : (jwt.jwks && typeof jwt.jwks === 'object' && Array.isArray(jwt.jwks.keys)
          ? jwt.jwks.keys
          : null);

    if (!list) {
      throw new TypeError(
        'Invalid "security.auth.jwt.jwks": expected an array of keys or an object with a "keys" array.'
      );
    }

    list.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new TypeError(
          `Invalid "security.auth.jwt.jwks.keys[${index}]": expected a JWK object.`
        );
      }
      keys.push(normalizeJwtKey(entry, `"security.auth.jwt.jwks.keys[${index}]"`));
    });
  }

  return keys;
}

/**
 * Translates the `security.auth.jwt.algorithms` option.
 */
function translateJwtAlgorithms(algorithms) {
  if (algorithms === undefined) {
    return undefined;
  }

  const entries = Array.isArray(algorithms) ? algorithms : [algorithms];
  const result = [];

  for (const algorithm of entries) {
    if (typeof algorithm !== 'string' || algorithm.trim().length === 0) {
      throw new TypeError(
        'Invalid "security.auth.jwt.algorithms": expected an algorithm name or an array of names.'
      );
    }
    result.push(algorithm.trim());
  }

  return result;
}

/**
 * Translates the public authentication options into the native shape.
 *
 * @param {object} auth Public authentication options.
 * @returns {object|undefined} Native authentication options.
 */
function translateAuthOptions(auth) {
  if (!auth || typeof auth !== 'object') {
    return undefined;
  }

  const apiKeys = {};

  for (const [key, value] of Object.entries(auth.apiKeys || {})) {
    if (typeof value === 'string') {
      apiKeys[key] = { name: value };
    } else if (value && typeof value === 'object') {
      apiKeys[key] = {
        name: value.name ?? key,
        permissions: toArray(value.permissions)
      };
    }
  }

  const jwt = auth.jwt && typeof auth.jwt === 'object' ? auth.jwt : undefined;
  const allowAnonymous = auth.allowAnonymous === true;

  if (jwt?.jwksUri !== undefined) {
    throw new TypeError(
      'Invalid "security.auth.jwt.jwksUri": remote JWKS endpoints are not supported. ' +
        'Use "publicKeys" or "jwks".'
    );
  }

  const jwtKeys = jwt ? translateJwtKeys(jwt) : [];
  const jwtAlgorithms = jwt ? translateJwtAlgorithms(jwt.algorithms) : undefined;

  if (
    Object.keys(apiKeys).length === 0 &&
    !jwt?.secret &&
    jwtKeys.length === 0 &&
    !allowAnonymous
  ) {
    console.warn(
      '[server] WARNING: the authentication layer is enabled but no credential is configured ' +
        '(apiKeys, jwt.secret, jwt.publicKeys or jwt.jwks). Every request will be answered with 401.'
    );
  }

  return {
    apiKeys: Object.keys(apiKeys).length > 0 ? apiKeys : undefined,
    jwtSecret: jwt?.secret,
    jwtIssuer: jwt?.issuer,
    jwtAudience: jwt?.audience,
    jwtAlgorithms,
    jwtKeys: jwtKeys.length > 0 ? jwtKeys : undefined,
    allowAnonymous
  };
}

/**
 * Normalizes a value into an array, discarding the empty entries.
 *
 * @param {any} value Value to normalize.
 * @returns {string[]|undefined} The array, or undefined when there is nothing.
 */
function toArray(value) {
  if (value === undefined || value === null) {
    return undefined;
  }

  const items = Array.isArray(value) ? value : [value];
  const filtered = items
    .filter((item) => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());

  return filtered.length > 0 ? filtered : undefined;
}

const ANY_OF_GROUPS = Symbol('rupress.anyOfGroups');

/**
 * Extracts the permissions that a route requires.
 *
 * @param {object} definition Route definition.
 * @returns {{ permissions: string[]|undefined, anyOf: string[]|undefined, anyOfGroups: string[][]|undefined, public: boolean }} The permissions.
 */
function extractRouteAuth(definition) {
  const auth = definition && typeof definition.auth === 'object' ? definition.auth : {};
  const groups = definition && Array.isArray(definition[ANY_OF_GROUPS])
    ? definition[ANY_OF_GROUPS]
        .map((group) => toArray(group))
        .filter((group) => group && group.length > 0)
    : undefined;

  return {
    permissions: toArray(auth.permissions),
    anyOf: toArray(auth.anyOf),
    anyOfGroups: groups && groups.length > 0 ? groups : undefined,
    public: auth.public === true
  };
}

/**
 * Builds the JSON payload used for unexpected failures.
 */
function internalErrorPayload(err, path) {
  return {
    error: 'Internal Server Error',
    status: 500,
    message: String(err?.message || err || 'An unexpected error occurred'),
    path,
    timestamp: new Date().toISOString()
  };
}

/**
 * Translates the public CORS options into the native shape.
 *
 * `true` keeps the permissive default; an object restricts the origins, the
 * methods, the headers and the credentials of the cross-origin requests.
 *
 * @param {boolean|object|undefined} cors Public option.
 * @returns {{ enabled: boolean, options?: object }} Native configuration.
 */
function translateCorsOptions(cors) {
  if (cors === undefined || cors === null || cors === false) {
    return { enabled: false };
  }

  if (cors === true) {
    return { enabled: true };
  }

  if (typeof cors !== 'object' || Array.isArray(cors)) {
    throw new TypeError('Invalid "cors" option: expected a boolean or an object.');
  }

  if (cors.credentials !== undefined && typeof cors.credentials !== 'boolean') {
    throw new TypeError('Invalid "cors.credentials": expected a boolean.');
  }

  if (
    cors.maxAge !== undefined &&
    (!Number.isInteger(cors.maxAge) || cors.maxAge < 0)
  ) {
    throw new TypeError('Invalid "cors.maxAge": expected a non-negative integer.');
  }

  return {
    enabled: true,
    options: {
      origins: toArray(cors.origins ?? cors.origin),
      methods: toArray(cors.methods),
      headers: toArray(cors.headers),
      credentials: cors.credentials === true,
      maxAge: cors.maxAge
    }
  };
}

/**
 * Validates the `staticOptions` of the schema.
 *
 * @param {object|undefined} options Public options.
 * @returns {object|undefined} The native static options.
 */
function translateStaticOptions(options) {
  if (options === undefined || options === null) {
    return undefined;
  }

  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Invalid "staticOptions": expected an object.');
  }

  const allowed = new Set(['maxBytes', 'precompressed', 'compression']);

  for (const name of Object.keys(options)) {
    if (!allowed.has(name)) {
      throw new TypeError(`Invalid "staticOptions": unknown option "${name}".`);
    }
  }

  const resolved = {
    maxBytes: options.maxBytes,
    precompressed: true,
    compressionEnabled: false,
    compressionThreshold: 1024,
    compressionGzip: true,
    compressionBrotli: true
  };

  if (options.maxBytes !== undefined) {
    const maxBytes = options.maxBytes;

    if (!Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > 0xffffffff) {
      throw new TypeError(
        'Invalid "staticOptions.maxBytes": expected an integer between 1 and 4294967295.'
      );
    }

    resolved.maxBytes = maxBytes;
  }

  if (options.precompressed !== undefined) {
    if (typeof options.precompressed !== 'boolean') {
      throw new TypeError('Invalid "staticOptions.precompressed": expected a boolean.');
    }

    resolved.precompressed = options.precompressed;
  }

  const compression = options.compression;

  if (compression !== undefined && compression !== false) {
    if (typeof compression !== 'object' || compression === null || Array.isArray(compression)) {
      throw new TypeError(
        'Invalid "staticOptions.compression": expected false or an object.'
      );
    }

    const allowedCompression = new Set(['threshold', 'gzip', 'brotli']);

    for (const name of Object.keys(compression)) {
      if (!allowedCompression.has(name)) {
        throw new TypeError(
          `Invalid "staticOptions.compression": unknown option "${name}".`
        );
      }
    }

    resolved.compressionEnabled = true;

    if (compression.threshold !== undefined) {
      if (
        !Number.isInteger(compression.threshold) ||
        compression.threshold < 0 ||
        compression.threshold > 0xffffffff
      ) {
        throw new TypeError(
          'Invalid "staticOptions.compression.threshold": expected an integer between 0 and 4294967295.'
        );
      }

      resolved.compressionThreshold = compression.threshold;
    }

    for (const [name, field] of [
      ['gzip', 'compressionGzip'],
      ['brotli', 'compressionBrotli']
    ]) {
      if (compression[name] !== undefined) {
        if (typeof compression[name] !== 'boolean') {
          throw new TypeError(
            `Invalid "staticOptions.compression.${name}": expected a boolean.`
          );
        }

        resolved[field] = compression[name];
      }
    }
  }

  return resolved;
}

/**
 * Validates the cache policy of the static files.
 *
 * @param {object} cache Public options.
 * @returns {{ maxAge?: number, immutableMaxAge?: number }} The native arguments.
 */
function translateCacheOptions(cache) {
  if (!cache || typeof cache !== 'object' || Array.isArray(cache)) {
    throw new TypeError('Invalid "cache" option: expected an object.');
  }

  const result = {};

  for (const [name, value] of Object.entries(cache)) {
    if (name !== 'maxAge' && name !== 'immutableMaxAge') {
      throw new TypeError(`Invalid "cache" option: unknown option "${name}".`);
    }

    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new TypeError(`Invalid "cache.${name}": expected a non-negative integer.`);
    }

    result[name] = value;
  }

  return result;
}

/**
 * Translates the proxy routes into the shape expected by the native layer.
 *
 * A route can be a plain upstream URL or an object with `target` and `rewrite`.
 * The rewrite replaces the matched prefix, so `''` strips it.
 *
 * @param {object} proxy Public routes.
 * @returns {Array<{ prefix: string, upstream: string, rewrite?: string }>}
 */
function translateProxyRoutes(proxy) {
  const routes = [];

  for (const [prefix, value] of Object.entries(proxy)) {
    if (typeof value === 'string') {
      if (value.length === 0) {
        throw new TypeError(`The proxy route "${prefix}" must point to an upstream URL.`);
      }

      routes.push({ prefix, upstream: value });
      continue;
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError(
        `The proxy route "${prefix}" must be an upstream URL or an object with "target".`
      );
    }

    const upstream = value.target ?? value.upstream;

    if (typeof upstream !== 'string' || upstream.length === 0) {
      throw new TypeError(`The proxy route "${prefix}" must point to an upstream URL.`);
    }

    if (value.rewrite !== undefined) {
      if (typeof value.rewrite !== 'string') {
        throw new TypeError(`The rewrite of the proxy route "${prefix}" must be a string.`);
      }

      if (prefix === '*') {
        throw new TypeError(
          `The catch-all proxy route cannot use a rewrite: there is no prefix to replace.`
        );
      }

      if (
        (value.rewrite !== '' && !value.rewrite.startsWith('/')) ||
        value.rewrite.includes('?') ||
        value.rewrite.includes('#')
      ) {
        throw new TypeError(
          `Invalid rewrite "${value.rewrite}" for the proxy route "${prefix}": ` +
            `expected an empty path or one starting with "/".`
        );
      }
    }

    routes.push({ prefix, upstream, rewrite: value.rewrite });
  }

  return routes;
}

/**
 * Builds the dispatcher shared by `serve()` and `App`.
 *
 * It runs the global and the route hooks, validates the request and normalizes
 * whatever the handler returns.
 *
 * @param {object} native Native application.
 * @param {Function} handler Route handler.
 * @param {object|null} validation Declarative validation descriptor.
 * @param {object} [options] Hooks of the route.
 * @returns {Function} The dispatcher called by the native layer.
 */
function buildDispatcher(native, handler, validation, options = {}) {
  const flattenHooks = (value) => {
    if (Array.isArray(value)) return value;
    return typeof value === 'function' ? [value] : [];
  };
  const beforeHooks = [
    ...flattenHooks(options.before),
    ...flattenHooks(options.routeBefore)
  ];
  const afterHooks = [
    ...flattenHooks(options.routeAfter),
    ...flattenHooks(options.after)
  ];

  return async (payload) => {
    const { id, request } = payload;
    const ctx = createContext(request);

    try {
      for (const hook of beforeHooks) {
        const early = await hook(ctx);

        if (early !== undefined && early !== null) {
          native.respond(id, await normalizeResponse(early, ctx.path));
          return;
        }
      }

      // The declarative schemas are validated before the handler runs, so the
      // application only receives requests that match the declared contract.
      // The validated values are assigned back to the context; the request itself
      // is never mutated.
      if (validation?.schemas) {
        const schemas = BODY_METHODS.has(ctx.method)
          ? validation.schemas
          : { ...validation.schemas, fields: undefined };

        const validated = validateRequest(
          schemas,
          { body: ctx.body, query: ctx.query, params: ctx.params },
          validation.options
        );

        ctx.body = validated.body;
        ctx.query = validated.query;
        ctx.params = validated.params;
      }

      let result = await handler(ctx);

      for (const hook of afterHooks) {
        const modified = await hook(result, ctx);

        if (modified !== undefined) {
          result = modified;
        }
      }

      native.respond(id, await normalizeResponse(result, ctx.path));
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status >= 500) {
          reportServerError(err.status, err.title, err.message, ctx.path);
        }
        native.respond(id, formatNativeResponse(
          err.status,
          { 'content-type': 'application/json', ...err.headers },
          JSON.stringify(err.toJSON(ctx.path))
        ));
      } else if (err instanceof HttpResponse) {
        native.respond(id, await normalizeResponse(err, ctx.path));
      } else {
        reportUnexpectedError(err, ctx.path);
        native.respond(id, formatNativeResponse(
          500,
          { 'content-type': 'application/json' },
          JSON.stringify(internalErrorPayload(err, ctx.path))
        ));
      }
    }
  };
}

/**
 * Boots the server using a unified declarative definition with full HTTP error handling,
 * DDoS protection, browser security headers, and kernel-level static routing.
 *
 * @param {number | object} optionsOrPort Port number or server configuration object.
 * @param {object} [maybeSchema] Route definitions, RPC actions, hooks, and static assets.
 * @returns {Promise<{ port: number, host: string, url: string, native: any }>}
 */
export async function serve(optionsOrPort, maybeSchema) {
  let port = 3000;
  let host = '127.0.0.1';
  let schema = {};

  if (typeof optionsOrPort === 'number') {
    port = optionsOrPort;
    schema = maybeSchema || {};
    // The host may also be defined in the schema when the port is the first argument.
    if (typeof schema.host === 'string') {
      host = schema.host;
    }
  } else if (typeof optionsOrPort === 'object' && optionsOrPort !== null) {
    const { port: p, host: h, ...rest } = optionsOrPort;
    schema = { ...rest, ...(maybeSchema || {}) };
    if (p !== undefined) {
      port = p;
    }
    if (typeof h === 'string') {
      host = h;
    } else if (typeof schema.host === 'string') {
      host = schema.host;
    }
  } else {
    throw new TypeError(
      'The first argument must be the port (a number) or an object with the options and the routes.'
    );
  }

  port = validatePort(port);

  if (schema.handleSignals !== undefined && typeof schema.handleSignals !== 'boolean') {
    throw new TypeError('Invalid "handleSignals": expected a boolean.');
  }
  const handleSignals = schema.handleSignals === true;

  const nativeApp = new addon.App();
  const staticRoots = [];
  const beforeHook = typeof schema.before === 'function' ? schema.before : null;
  const afterHook = typeof schema.after === 'function' ? schema.after : null;
  const notFoundHook = typeof schema.notFound === 'function' ? schema.notFound : null;

  if (schema.security && typeof schema.security === 'object') {
    nativeApp.setSecurity(translateSecurityOptions(schema.security));
  }

  const corsConfig = translateCorsOptions(schema.cors);
  if (corsConfig.enabled) {
    nativeApp.setCors(corsConfig.enabled, corsConfig.options);
  }

  const staticOptions = translateStaticOptions(schema.staticOptions);
  if (staticOptions !== undefined) {
    nativeApp.setStaticOptions(staticOptions);
  }

  if (schema.static) {
    if (typeof schema.static === 'string') {
      // A single directory is served from the root of the server.
      validateStaticDirectory(schema.static);
      nativeApp.addStatic('/', schema.static);
      staticRoots.push({ prefix: '/', dir: schema.static });
    } else if (typeof schema.static === 'object' && schema.static !== null) {
      for (const [prefix, dir] of Object.entries(schema.static)) {
        validateStaticDirectory(String(dir));
        nativeApp.addStatic(prefix, String(dir));
        staticRoots.push({ prefix, dir: String(dir) });
      }
    }
  }

  // Single page applications: the unmatched paths serve the entry point so the
  // router of the frontend can take over.
  if (schema.spa) {
    const fallback = resolveSpaFallback(schema.spa, staticRoots);
    nativeApp.setSpaFallback(fallback);
  }

  // Cache policy of the static files.
  if (schema.cache && typeof schema.cache === 'object') {
    const cache = translateCacheOptions(schema.cache);
    nativeApp.setCachePolicy(cache.maxAge, cache.immutableMaxAge);
  }

  // Requests delegated to another server (the Vite dev server, for instance).
  if (schema.proxy && typeof schema.proxy === 'object') {
    const routes = translateProxyRoutes(schema.proxy);

    if (routes.length > 0) {
      nativeApp.setProxy(routes);
    }
  }

  const globalBefore = beforeHook ? [beforeHook] : [];
  const globalAfter = afterHook ? [afterHook] : [];

  function createDispatcher(handler, validation, hooks) {
    return buildDispatcher(nativeApp, handler, validation, {
      before: globalBefore,
      after: globalAfter,
      routeBefore: hooks?.before,
      routeAfter: hooks?.after
    });
  }

  const rpcMap = schema.rpc || schema.actions;
  if (rpcMap && typeof rpcMap === 'object') {
    for (const [actionName, actionHandler] of Object.entries(rpcMap)) {
      const handler = typeof actionHandler === 'function' ? actionHandler : actionHandler?.handler;
      if (typeof handler === 'function') {
        const rpcPath = `/rpc/${actionName}`;
        const validation = extractValidation(actionHandler);
        const hooks = extractRouteHooks(`RPC ${actionName}`, actionHandler);
        const { permissions, anyOf, anyOfGroups, public: isPublic } = extractRouteAuth(actionHandler);
        const rpcDispatcher = createDispatcher((ctx) => {
          const input = ctx.method === 'GET' ? ctx.query : (ctx.body ?? ctx.query ?? {});
          return handler(input, ctx);
        }, validation, hooks);
        nativeApp.registerRoute('POST', rpcPath, rpcDispatcher, permissions, anyOf, isPublic, anyOfGroups);
        nativeApp.registerRoute('GET', rpcPath, rpcDispatcher, permissions, anyOf, isPublic, anyOfGroups);
      }
    }
  }

  for (const [key, value] of Object.entries(schema)) {
    if (RESERVED_SCHEMA_KEYS.has(key)) continue;

    if (key.includes(' ')) {
      const [verb, ...pathSegments] = key.trim().split(/\s+/);
      const routePath = pathSegments.join(' ');
      const method = verb.toUpperCase();

      validateRoute(key, method, routePath);

      if (method === 'RPC') {
        if (typeof value !== 'function') {
          throw new TypeError(`Invalid route "${key}": RPC routes need a function handler.`);
        }

        const rpcDispatcher = createDispatcher((ctx) => {
          const input = ctx.method === 'GET' ? ctx.query : (ctx.body ?? ctx.query ?? {});
          return value(input, ctx);
        });
        nativeApp.registerRoute('POST', routePath, rpcDispatcher, undefined, undefined, undefined, undefined);
        nativeApp.registerRoute('GET', routePath, rpcDispatcher, undefined, undefined, undefined, undefined);
      } else if (typeof value === 'function') {
        nativeApp.registerRoute(method, routePath, createDispatcher(value), undefined, undefined, undefined, undefined);
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        // 'POST /path': { fields, query, params, auth, handler }
        assertKnownKeys(key, value, METHOD_ROUTE_KEYS);

        if (typeof value.handler !== 'function') {
          throw new TypeError(
            `Invalid route "${key}": the "handler" option must be a function.`
          );
        }

        const { permissions, anyOf, anyOfGroups, public: isPublic } = extractRouteAuth(value);
        const hooks = extractRouteHooks(key, value);
        nativeApp.registerRoute(
          method,
          routePath,
          createDispatcher(value.handler, extractValidation(value), hooks),
          permissions,
          anyOf,
          isPublic,
          anyOfGroups
        );
      } else {
        throw new TypeError(
          `Invalid route "${key}": the handler must be a function or an object with a handler.`
        );
      }
    } else if (
      key.startsWith('/') &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      // '/path': { fields, query, params, auth, GET, POST }
      for (const name of Object.keys(value)) {
        if (!PATH_ROUTE_KEYS.has(name) && !ROUTE_OBJECT_METHODS.has(name.toUpperCase())) {
          throw new TypeError(
            `Invalid route "${key}": unknown option "${name}". Allowed options: ` +
              `${Array.from(PATH_ROUTE_KEYS).join(', ')} and the HTTP methods ` +
              `(${Array.from(ROUTE_OBJECT_METHODS).join(', ')}).`
          );
        }
      }

      const validation = extractValidation(value);
      const { permissions, anyOf, anyOfGroups, public: isPublic } = extractRouteAuth(value);
      const hooks = extractRouteHooks(key, value);
      let registered = 0;

      for (const [subVerb, subHandler] of Object.entries(value)) {
        const method = subVerb.toUpperCase();

        if (!ROUTE_OBJECT_METHODS.has(method)) {
          continue;
        }

        if (typeof subHandler !== 'function') {
          throw new TypeError(
            `Invalid route "${key}": the method "${subVerb}" must have a function handler.`
          );
        }

        nativeApp.registerRoute(
          method,
          key,
          createDispatcher(subHandler, validation, hooks),
          permissions,
          anyOf,
          isPublic,
          anyOfGroups
        );
        registered += 1;
      }

      if (registered === 0) {
        throw new TypeError(
          `Invalid route "${key}": declare at least one HTTP method ` +
            `(${Array.from(ROUTE_OBJECT_METHODS).join(', ')}).`
        );
      }
    } else if (key.startsWith('/') && typeof value === 'function') {
      nativeApp.registerRoute('GET', key, createDispatcher(value), undefined, undefined, undefined, undefined);
    } else if (key.startsWith('/')) {
      throw new TypeError(`Invalid route "${key}": the handler must be a function or an object.`);
    } else {
      throw new TypeError(
        `Invalid route "${key}": the path must start with "/" ` +
          `(the reserved options are: ${Array.from(RESERVED_SCHEMA_KEYS).join(', ')}).`
      );
    }
  }

  if (notFoundHook) {
    nativeApp.setFallback(createDispatcher(notFoundHook));
  }

  const boundPort = await nativeApp.listen(port, host);
  const actualPort = Number(boundPort) || port;
  // IPv6 addresses must be wrapped in brackets to build a valid URL.
  const urlHost = host.includes(':') ? `[${host}]` : host;

  let closePromise = null;
  let removeSignalHandlers = null;

  /**
   * Stops the server and resolves with `{ drained, active }`.
   *
   * @param {number} [timeoutMs] Time allowed for the active connections.
   */
  function close(timeoutMs) {
    if (removeSignalHandlers) {
      const cleanup = removeSignalHandlers;
      removeSignalHandlers = null;
      cleanup();
    }

    if (!closePromise) {
      closePromise = nativeApp.close(timeoutMs);
    }

    return closePromise;
  }

  if (handleSignals) {
    removeSignalHandlers = installSignalHandlers(close);
  }

  return {
    port: actualPort,
    host,
    url: `http://${urlHost}:${actualPort}`,
    native: nativeApp,
    close
  };
}

/**
 * Object-oriented class for backward compatibility and imperative workflows.
 */
export class App {
  constructor(options = {}) {
    let handleSignals = false;

    if (typeof options === 'boolean') {
      handleSignals = options;
    } else if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('Invalid App options: expected an object or a boolean.');
      }

      if (options.handleSignals !== undefined) {
        if (typeof options.handleSignals !== 'boolean') {
          throw new TypeError('Invalid "handleSignals": expected a boolean.');
        }
        handleSignals = options.handleSignals;
      }
    }

    this._native = new addon.App();
    this._staticRoots = [];
    this._beforeHooks = [];
    this._afterHooks = [];
    this._closePromise = null;
    this._removeSignalHandlers = null;

    if (handleSignals) {
      this.handleSignals(true);
    }
  }

  /**
   * Registers a route with the shared dispatcher.
   *
   * @param {string} method HTTP method.
   * @param {string} path Path of the route.
   * @param {Function} handler Route handler.
   * @param {object} [options] Validation, authentication and hooks.
   */
  _register(method, path, handler, options = {}) {
    const validation = extractValidation(options);
    const auth = extractRouteAuth(options);
    const hooks = extractRouteHooks(`${method} ${path}`, options);

    this._native.registerRoute(
      method,
      path,
      buildDispatcher(this._native, handler, validation, {
        before: this._beforeHooks,
        after: this._afterHooks,
        routeBefore: hooks.before,
        routeAfter: hooks.after
      }),
      auth.permissions,
      auth.anyOf,
      auth.public,
      auth.anyOfGroups
    );
  }

  get(path, handler, options) {
    this._register('GET', path, handler, options);
    return this;
  }

  post(path, handler, options) {
    this._register('POST', path, handler, options);
    return this;
  }

  put(path, handler, options) {
    this._register('PUT', path, handler, options);
    return this;
  }

  delete(path, handler, options) {
    this._register('DELETE', path, handler, options);
    return this;
  }

  patch(path, handler, options) {
    this._register('PATCH', path, handler, options);
    return this;
  }

  head(path, handler, options) {
    this._register('HEAD', path, handler, options);
    return this;
  }

  options(path, handler, options) {
    this._register('OPTIONS', path, handler, options);
    return this;
  }

  all(path, handler, options) {
    this._register('ALL', path, handler, options);
    return this;
  }

  /**
   * Registers routes under a common prefix with shared auth and hooks.
   *
   * @param {string} prefix Prefix of every route, starting with "/".
   * @param {object} [options] Shared auth and hooks of the group.
   * @param {object} routes Routes of the group.
   * @returns {App} This application.
   */
  group(prefix, options, routes) {
    const map = group(prefix, options, routes);

    for (const [key, definition] of Object.entries(map)) {
      const [verb, ...pathSegments] = key.split(/\s+/);
      const routePath = pathSegments.join(' ');
      this._register(verb, routePath, definition.handler, definition);
    }

    return this;
  }

  static(prefix, dir) {
    validateStaticDirectory(dir);
    this._native.addStatic(prefix, dir);
    this._staticRoots.push({ prefix, dir });
    return this;
  }

  /**
   * Serves the entry point of a single page application when no route matches.
   *
   * @param {boolean|string} [value] `true` uses `<static>/index.html`.
   */
  spa(value = true) {
    this._native.setSpaFallback(resolveSpaFallback(value, this._staticRoots));
    return this;
  }

  cache(options) {
    const cache = translateCacheOptions(options);
    this._native.setCachePolicy(cache.maxAge, cache.immutableMaxAge);
    return this;
  }

  staticOptions(options) {
    const resolved = translateStaticOptions(options);

    if (resolved === undefined) {
      throw new TypeError('Invalid "staticOptions": expected an object.');
    }

    this._native.setStaticOptions(resolved);
    return this;
  }

  proxy(routes) {
    const parsed = translateProxyRoutes(routes || {});

    if (parsed.length > 0) {
      this._native.setProxy(parsed);
    }

    return this;
  }

  notFound(handler) {
    if (typeof handler !== 'function') {
      throw new TypeError('The "notFound" handler must be a function.');
    }

    this._native.setFallback(buildDispatcher(this._native, handler, null, {
      before: this._beforeHooks,
      after: this._afterHooks
    }));
    return this;
  }

  before(hook) {
    if (typeof hook !== 'function') {
      throw new TypeError('The "before" hook must be a function.');
    }

    this._beforeHooks.push(hook);
    return this;
  }

  after(hook) {
    if (typeof hook !== 'function') {
      throw new TypeError('The "after" hook must be a function.');
    }

    this._afterHooks.push(hook);
    return this;
  }

  cors(enabled = true, options) {
    if (enabled && typeof enabled === 'object' && !Array.isArray(enabled)) {
      options = enabled;
      enabled = true;
    }

    if (enabled === false) {
      this._native.setCors(false);
      return this;
    }

    const config = options === undefined ? translateCorsOptions(true) : translateCorsOptions(options);
    this._native.setCors(true, config.options);
    return this;
  }

  security(options) {
    this._native.setSecurity(translateSecurityOptions(options));
    return this;
  }

  /**
   * Enables or disables the SIGINT/SIGTERM handlers that call `close()`.
   *
   * @param {boolean} [enabled] Whether to install the handlers.
   * @returns {App} This application.
   */
  handleSignals(enabled = true) {
    if (typeof enabled !== 'boolean') {
      throw new TypeError('Invalid "handleSignals": expected a boolean.');
    }

    if (enabled) {
      if (!this._removeSignalHandlers) {
        this._removeSignalHandlers = installSignalHandlers(() => this.close());
      }
    } else if (this._removeSignalHandlers) {
      const cleanup = this._removeSignalHandlers;
      this._removeSignalHandlers = null;
      cleanup();
    }

    return this;
  }

  /**
   * Starts the server and resolves with the port that was actually bound.
   *
   * @param {number} port Port number (`0` lets the operating system choose one).
   * @param {string} [host] Host interface.
   * @returns {Promise<number>} The bound port.
   */
  listen(port, host) {
    return this._native.listen(validatePort(port), host);
  }

  /**
   * Stops the server and resolves with `{ drained, active }`.
   *
   * @param {number} [timeoutMs] Time allowed for the active connections.
   * @returns {Promise<{ drained: boolean, active: number }>}
   */
  close(timeoutMs) {
    if (this._removeSignalHandlers) {
      const cleanup = this._removeSignalHandlers;
      this._removeSignalHandlers = null;
      cleanup();
    }

    if (!this._closePromise) {
      this._closePromise = this._native.close(timeoutMs);
    }

    return this._closePromise;
  }
}

export default serve;
