export interface RequestContext<TBody = any> {
  method: string;
  path: string;
  /** The percent-decoded path, without the query string. */
  pathname: string;
  params: Record<string, string>;
  query: Record<string, string>;
  /** Every value of every query key, so repeated keys are not lost. */
  queryAll: Record<string, string[]>;
  headers: Record<string, string>;
  body: TBody;
  rawBody: string | null;
  /** The cookies sent by the client, parsed from the `Cookie` header. */
  cookies: Record<string, string>;
  /** The server-side session, when `security.session` is enabled. */
  session: Session | null;
  /**
   * The files parsed from a `multipart/form-data` request. Empty when the
   * request is not multipart or carries no files.
   */
  files: MultipartFile[];
  /** The identity of the client, resolved by the authentication layer. */
  user: AuthUser | null;
  json(): any;
  /**
   * Returns the CSRF token of the request, issuing it (and its cookie in
   * cookie mode) when it was not created yet. Returns `null` when CSRF
   * protection is disabled.
   */
  csrfToken(): string | null;
  /** Adds a `Set-Cookie` header to the response. */
  setCookie(name: string, value: string, options?: CookieOptions): void;
  /** Clears a cookie through an expired `Set-Cookie` header. */
  clearCookie(name: string, options?: CookieOptions): void;
}

/**
 * The identity of the client, resolved by the authentication layer.
 */
export interface AuthUser {
  name: string;
  permissions: string[];
}

/**
 * The value of the `SameSite` attribute of a cookie.
 */
export type SameSiteOption = 'Strict' | 'Lax' | 'None' | 'strict' | 'lax' | 'none';

/**
 * Options accepted when setting or clearing a cookie from a handler.
 */
export interface CookieOptions {
  /** Default: `/`. */
  path?: string;
  domain?: string;
  /** Lifetime in seconds. */
  maxAge?: number;
  expires?: Date | number | string;
  httpOnly?: boolean;
  secure?: boolean;
  /** Default: `Lax` when the cookie is issued by a session or CSRF layer. */
  sameSite?: SameSiteOption;
}

/**
 * Cookie attributes of the session cookie.
 */
export interface SessionCookieOptions {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: SameSiteOption;
  path?: string;
  domain?: string;
}

/**
 * A session stored by an external session store.
 */
export interface SessionStoreEntry {
  id: string;
  data: Record<string, any>;
  user: AuthUser | null;
  csrfToken: string | null;
  /** Absolute expiration in milliseconds since the Unix epoch. */
  expiresAt: number;
  /** Creation time in milliseconds since the Unix epoch. */
  createdAt: number;
}

/**
 * External session store. The hooks may be synchronous or return promises;
 * any database or ORM can be used behind them.
 */
export interface SessionStore {
  load(payload: { id: string }): SessionStoreEntry | null | undefined | Promise<SessionStoreEntry | null | undefined>;
  save(entry: SessionStoreEntry): void | Promise<void>;
  destroy?(payload: { id: string }): void | Promise<void>;
}

/**
 * The credential received by the `security.auth.provider` hook.
 */
export type AuthCredential =
  | { type: 'apiKey'; apiKey: string }
  | { type: 'bearer'; token: string };

/**
 * Where the identity being refreshed by `resolveUser` came from.
 */
export type AuthSource = 'apiKey' | 'bearer' | 'jwt' | 'session';

/**
 * Validates a database-backed API key or an opaque bearer token. Returning
 * `null` or `undefined` rejects the request with `401`. Throwing an `HttpError`
 * preserves its status.
 */
export type AuthProvider = (
  credential: AuthCredential
) => AuthUser | null | undefined | Promise<AuthUser | null | undefined>;

/**
 * Refreshes (or revokes) an identity after a credential or session was
 * accepted. Returning `null` or `undefined` rejects the request with `401`.
 */
export type ResolveUserHook = (
  user: AuthUser,
  source: AuthSource
) => AuthUser | null | undefined | Promise<AuthUser | null | undefined>;

/**
 * A file parsed from a `multipart/form-data` request.
 */
export interface MultipartFile {
  /** Name of the form field. */
  field: string;
  /** Filename sent by the client. */
  filename: string;
  contentType: string | null;
  data: Buffer;
  size: number;
}

/**
 * The server-side session exposed to route handlers.
 *
 * The session is issued lazily: reading or exposing it does not emit a
 * `Set-Cookie` header. Any mutation marks it for saving during finalization.
 */
export interface Session {
  /** The identifier of the session. */
  readonly id: string;
  /** Whether the session was created during this request. */
  readonly isNew: boolean;
  /** The identity attached with `login()`, or `null`. */
  readonly user: AuthUser | null;
  /** Reads a value of the session data. */
  get(key: string, fallback?: any): any;
  /** Stores a JSON-serializable value, marking the session for save. */
  set(key: string, value: any): this;
  /** Removes a key, returning whether it existed. */
  delete(key: string): boolean;
  /** Removes every value of the session data. */
  clear(): this;
  /** Destroys the session and clears its cookie. */
  destroy(): this;
  /** Alias of `destroy()`. */
  logout(): this;
  /**
   * Rotates the session identifier and CSRF token, attaches the identity and
   * keeps the session data.
   */
  login(user: AuthUser): this;
  /** Starts a fresh session with a new identifier, token and empty data. */
  regenerate(): this;
}

export interface CustomResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: any;
  binary?: Uint8Array | Buffer;
  interim?: InterimResponse;
}

export interface HttpStatusMeta {
  name: string;
  title: string;
  message: string;
}

export type HttpStatusCategory =
  | 'informational'
  | 'successful'
  | 'redirection'
  | 'client-error'
  | 'server-error';

export const HTTP_STATUS_CATEGORIES: {
  readonly INFORMATIONAL: 'informational';
  readonly SUCCESSFUL: 'successful';
  readonly REDIRECTION: 'redirection';
  readonly CLIENT_ERROR: 'client-error';
  readonly SERVER_ERROR: 'server-error';
};

export const HTTP_STATUS_CODES: Record<number, HttpStatusMeta>;

export function statusCategory(status: number): HttpStatusCategory | null;
export function statusText(status: number): string;

export const HttpStatus: {
  // Informational 1xx
  readonly CONTINUE: 100;
  readonly SWITCHING_PROTOCOLS: 101;
  readonly PROCESSING: 102;
  readonly EARLY_HINTS: 103;

  // Successful 2xx
  readonly OK: 200;
  readonly CREATED: 201;
  readonly ACCEPTED: 202;
  readonly NON_AUTHORITATIVE_INFORMATION: 203;
  readonly NO_CONTENT: 204;
  readonly RESET_CONTENT: 205;
  readonly PARTIAL_CONTENT: 206;
  readonly MULTI_STATUS: 207;
  readonly ALREADY_REPORTED: 208;
  readonly IM_USED: 226;

  // Redirection 3xx
  readonly MULTIPLE_CHOICES: 300;
  readonly MOVED_PERMANENTLY: 301;
  readonly FOUND: 302;
  readonly SEE_OTHER: 303;
  readonly NOT_MODIFIED: 304;
  readonly USE_PROXY: 305;
  readonly TEMPORARY_REDIRECT: 307;
  readonly PERMANENT_REDIRECT: 308;

  // Client Errors 4xx
  readonly BAD_REQUEST: 400;
  readonly UNAUTHORIZED: 401;
  readonly PAYMENT_REQUIRED: 402;
  readonly FORBIDDEN: 403;
  readonly NOT_FOUND: 404;
  readonly METHOD_NOT_ALLOWED: 405;
  readonly NOT_ACCEPTABLE: 406;
  readonly PROXY_AUTHENTICATION_REQUIRED: 407;
  readonly REQUEST_TIMEOUT: 408;
  readonly CONFLICT: 409;
  readonly GONE: 410;
  readonly LENGTH_REQUIRED: 411;
  readonly PRECONDITION_FAILED: 412;
  readonly PAYLOAD_TOO_LARGE: 413;
  readonly URI_TOO_LONG: 414;
  readonly UNSUPPORTED_MEDIA_TYPE: 415;
  readonly RANGE_NOT_SATISFIABLE: 416;
  readonly EXPECTATION_FAILED: 417;
  readonly IM_A_TEAPOT: 418;
  readonly MISDIRECTED_REQUEST: 421;
  readonly UNPROCESSABLE_CONTENT: 422;
  readonly LOCKED: 423;
  readonly FAILED_DEPENDENCY: 424;
  readonly TOO_EARLY: 425;
  readonly UPGRADE_REQUIRED: 426;
  readonly PRECONDITION_REQUIRED: 428;
  readonly TOO_MANY_REQUESTS: 429;
  readonly REQUEST_HEADER_FIELDS_TOO_LARGE: 431;
  readonly UNAVAILABLE_FOR_LEGAL_REASONS: 451;

  // Server Errors 5xx
  readonly INTERNAL_SERVER_ERROR: 500;
  readonly NOT_IMPLEMENTED: 501;
  readonly BAD_GATEWAY: 502;
  readonly SERVICE_UNAVAILABLE: 503;
  readonly GATEWAY_TIMEOUT: 504;
  readonly HTTP_VERSION_NOT_SUPPORTED: 505;
  readonly VARIANT_ALSO_NEGOTIATES: 506;
  readonly INSUFFICIENT_STORAGE: 507;
  readonly LOOP_DETECTED: 508;
  readonly NOT_EXTENDED: 510;
  readonly NETWORK_AUTHENTICATION_REQUIRED: 511;

  category(status: number): HttpStatusCategory | null;
  text(status: number): string;
  CATEGORIES: typeof HTTP_STATUS_CATEGORIES;
};

export class HttpResponse extends Error {
  name: string;
  status: number;
  title: string;
  body: any;
  headers: Record<string, string>;
  constructor(status?: number, body?: any, headers?: Record<string, string>);
  header(name: string, value: string | number): this;
  toJSON(path?: string | null): Record<string, any>;
}

/**
 * Interim (1xx) response. It is flushed to the client before the final response.
 */
export class HttpInfo extends HttpResponse {
  final: HttpResponse | CustomResponse | null;
  constructor(status?: number, headers?: Record<string, string>);
  withFinal(finalResponse: HttpResponse | CustomResponse): this;
  static Continue(headers?: Record<string, string>): Continue;
  static SwitchingProtocols(headers?: Record<string, string>): SwitchingProtocols;
  static Processing(headers?: Record<string, string>): Processing;
  static EarlyHints(headers?: Record<string, string>): EarlyHints;
}

export function info(status: number, headers?: Record<string, string>): HttpInfo;

export class Continue extends HttpInfo {}
export class SwitchingProtocols extends HttpInfo {}
export class Processing extends HttpInfo {}
export class EarlyHints extends HttpInfo {}

export class HttpSuccess extends HttpResponse {
  constructor(status?: number, body?: any, headers?: Record<string, string>);
  static Ok(body?: any, headers?: Record<string, string>): Ok;
  static Created(body?: any, locationOrHeaders?: string | Record<string, string>): Created;
  static Accepted(body?: any, headers?: Record<string, string>): Accepted;
  static NonAuthoritativeInformation(body?: any, headers?: Record<string, string>): NonAuthoritativeInformation;
  static NoContent(headers?: Record<string, string>): NoContent;
  static ResetContent(headers?: Record<string, string>): ResetContent;
  static PartialContent(body?: any, headers?: Record<string, string>): PartialContent;
  static MultiStatus(body?: any, headers?: Record<string, string>): MultiStatus;
  static AlreadyReported(body?: any, headers?: Record<string, string>): AlreadyReported;
  static IMUsed(body?: any, headers?: Record<string, string>): IMUsed;
}

export function success(status?: number, body?: any, headers?: Record<string, string>): HttpSuccess;
export function ok(body?: any, headers?: Record<string, string>): Ok;
export function created(body?: any, locationOrHeaders?: string | Record<string, string>): Created;
export function accepted(body?: any, headers?: Record<string, string>): Accepted;
export function noContent(headers?: Record<string, string>): NoContent;

export class Ok extends HttpSuccess {}
export class Created extends HttpSuccess {
  location?: string;
  constructor(body?: any, locationOrHeaders?: string | Record<string, string>);
}
export class Accepted extends HttpSuccess {}
export class NonAuthoritativeInformation extends HttpSuccess {}
export class NoContent extends HttpSuccess {
  constructor(headers?: Record<string, string>);
}
export class ResetContent extends HttpSuccess {
  constructor(headers?: Record<string, string>);
}
export class PartialContent extends HttpSuccess {}
export class MultiStatus extends HttpSuccess {}
export class AlreadyReported extends HttpSuccess {}
export class IMUsed extends HttpSuccess {}

export class HttpRedirect extends HttpResponse {
  location: string | null;
  constructor(status?: number, location?: string | null, body?: any, headers?: Record<string, string>);
  static MultipleChoices(location?: string, body?: any, headers?: Record<string, string>): MultipleChoices;
  static MovedPermanently(location?: string, headers?: Record<string, string>): MovedPermanently;
  static Found(location?: string, headers?: Record<string, string>): Found;
  static SeeOther(location?: string, headers?: Record<string, string>): SeeOther;
  static NotModified(headers?: Record<string, string>): NotModified;
  static UseProxy(location?: string, headers?: Record<string, string>): UseProxy;
  static TemporaryRedirect(location?: string, headers?: Record<string, string>): TemporaryRedirect;
  static PermanentRedirect(location?: string, headers?: Record<string, string>): PermanentRedirect;
}

export interface RedirectHelper {
  (location: string, status?: number, headers?: Record<string, string>): HttpRedirect;
  permanent(location: string, headers?: Record<string, string>): PermanentRedirect;
  temporary(location: string, headers?: Record<string, string>): TemporaryRedirect;
  found(location: string, headers?: Record<string, string>): Found;
  seeOther(location: string, headers?: Record<string, string>): SeeOther;
  movedPermanently(location: string, headers?: Record<string, string>): MovedPermanently;
}

export const redirect: RedirectHelper;

export class MultipleChoices extends HttpRedirect {}
export class MovedPermanently extends HttpRedirect {
  constructor(location?: string, headers?: Record<string, string>);
}
export class Found extends HttpRedirect {
  constructor(location?: string, headers?: Record<string, string>);
}
export class SeeOther extends HttpRedirect {
  constructor(location?: string, headers?: Record<string, string>);
}
export class NotModified extends HttpRedirect {
  constructor(headers?: Record<string, string>);
}
export class UseProxy extends HttpRedirect {
  constructor(location?: string, headers?: Record<string, string>);
}
export class TemporaryRedirect extends HttpRedirect {
  constructor(location?: string, headers?: Record<string, string>);
}
export class PermanentRedirect extends HttpRedirect {
  constructor(location?: string, headers?: Record<string, string>);
}

export class HttpError extends HttpResponse {
  name: string;
  status: number;
  title: string;
  details: any;
  constructor(status: number, message?: string, details?: any, headers?: Record<string, string>);
  toJSON(path?: string | null): Record<string, any>;

  static BadRequest(message?: string, details?: any, headers?: Record<string, string>): BadRequest;
  static Unauthorized(message?: string, details?: any, headers?: Record<string, string>): Unauthorized;
  static PaymentRequired(message?: string, details?: any, headers?: Record<string, string>): PaymentRequired;
  static Forbidden(message?: string, details?: any, headers?: Record<string, string>): Forbidden;
  static NotFound(message?: string, details?: any, headers?: Record<string, string>): NotFound;
  static MethodNotAllowed(message?: string, details?: any, headers?: Record<string, string>): MethodNotAllowed;
  static NotAcceptable(message?: string, details?: any, headers?: Record<string, string>): NotAcceptable;
  static ProxyAuthenticationRequired(message?: string, details?: any, headers?: Record<string, string>): ProxyAuthenticationRequired;
  static RequestTimeout(message?: string, details?: any, headers?: Record<string, string>): RequestTimeout;
  static Conflict(message?: string, details?: any, headers?: Record<string, string>): Conflict;
  static Gone(message?: string, details?: any, headers?: Record<string, string>): Gone;
  static LengthRequired(message?: string, details?: any, headers?: Record<string, string>): LengthRequired;
  static PreconditionFailed(message?: string, details?: any, headers?: Record<string, string>): PreconditionFailed;
  static PayloadTooLarge(message?: string, details?: any, headers?: Record<string, string>): PayloadTooLarge;
  static UriTooLong(message?: string, details?: any, headers?: Record<string, string>): UriTooLong;
  static UnsupportedMediaType(message?: string, details?: any, headers?: Record<string, string>): UnsupportedMediaType;
  static RangeNotSatisfiable(message?: string, details?: any, headers?: Record<string, string>): RangeNotSatisfiable;
  static ExpectationFailed(message?: string, details?: any, headers?: Record<string, string>): ExpectationFailed;
  static Teapot(message?: string, details?: any, headers?: Record<string, string>): Teapot;
  static MisdirectedRequest(message?: string, details?: any, headers?: Record<string, string>): MisdirectedRequest;
  static UnprocessableContent(message?: string, details?: any, headers?: Record<string, string>): UnprocessableContent;
  static Locked(message?: string, details?: any, headers?: Record<string, string>): Locked;
  static FailedDependency(message?: string, details?: any, headers?: Record<string, string>): FailedDependency;
  static TooEarly(message?: string, details?: any, headers?: Record<string, string>): TooEarly;
  static UpgradeRequired(message?: string, details?: any, headers?: Record<string, string>): UpgradeRequired;
  static PreconditionRequired(message?: string, details?: any, headers?: Record<string, string>): PreconditionRequired;
  static TooManyRequests(message?: string, details?: any, headers?: Record<string, string>): TooManyRequests;
  static RequestHeaderFieldsTooLarge(message?: string, details?: any, headers?: Record<string, string>): RequestHeaderFieldsTooLarge;
  static UnavailableForLegalReasons(message?: string, details?: any, headers?: Record<string, string>): UnavailableForLegalReasons;

  static InternalServerError(message?: string, details?: any, headers?: Record<string, string>): InternalServerError;
  static NotImplemented(message?: string, details?: any, headers?: Record<string, string>): NotImplemented;
  static BadGateway(message?: string, details?: any, headers?: Record<string, string>): BadGateway;
  static ServiceUnavailable(message?: string, details?: any, headers?: Record<string, string>): ServiceUnavailable;
  static GatewayTimeout(message?: string, details?: any, headers?: Record<string, string>): GatewayTimeout;
  static HttpVersionNotSupported(message?: string, details?: any, headers?: Record<string, string>): HttpVersionNotSupported;
  static VariantAlsoNegotiates(message?: string, details?: any, headers?: Record<string, string>): VariantAlsoNegotiates;
  static InsufficientStorage(message?: string, details?: any, headers?: Record<string, string>): InsufficientStorage;
  static LoopDetected(message?: string, details?: any, headers?: Record<string, string>): LoopDetected;
  static NotExtended(message?: string, details?: any, headers?: Record<string, string>): NotExtended;
  static NetworkAuthenticationRequired(message?: string, details?: any, headers?: Record<string, string>): NetworkAuthenticationRequired;
}

export function error(status: number, message?: string, details?: any, headers?: Record<string, string>): HttpError;

export class HttpClientError extends HttpError {
  constructor(status?: number, message?: string, details?: any, headers?: Record<string, string>);

  static BadRequest(message?: string, details?: any, headers?: Record<string, string>): BadRequest;
  static Unauthorized(message?: string, details?: any, headers?: Record<string, string>): Unauthorized;
  static PaymentRequired(message?: string, details?: any, headers?: Record<string, string>): PaymentRequired;
  static Forbidden(message?: string, details?: any, headers?: Record<string, string>): Forbidden;
  static NotFound(message?: string, details?: any, headers?: Record<string, string>): NotFound;
  static MethodNotAllowed(message?: string, details?: any, headers?: Record<string, string>): MethodNotAllowed;
  static NotAcceptable(message?: string, details?: any, headers?: Record<string, string>): NotAcceptable;
  static ProxyAuthenticationRequired(message?: string, details?: any, headers?: Record<string, string>): ProxyAuthenticationRequired;
  static RequestTimeout(message?: string, details?: any, headers?: Record<string, string>): RequestTimeout;
  static Conflict(message?: string, details?: any, headers?: Record<string, string>): Conflict;
  static Gone(message?: string, details?: any, headers?: Record<string, string>): Gone;
  static LengthRequired(message?: string, details?: any, headers?: Record<string, string>): LengthRequired;
  static PreconditionFailed(message?: string, details?: any, headers?: Record<string, string>): PreconditionFailed;
  static PayloadTooLarge(message?: string, details?: any, headers?: Record<string, string>): PayloadTooLarge;
  static UriTooLong(message?: string, details?: any, headers?: Record<string, string>): UriTooLong;
  static UnsupportedMediaType(message?: string, details?: any, headers?: Record<string, string>): UnsupportedMediaType;
  static RangeNotSatisfiable(message?: string, details?: any, headers?: Record<string, string>): RangeNotSatisfiable;
  static ExpectationFailed(message?: string, details?: any, headers?: Record<string, string>): ExpectationFailed;
  static Teapot(message?: string, details?: any, headers?: Record<string, string>): Teapot;
  static MisdirectedRequest(message?: string, details?: any, headers?: Record<string, string>): MisdirectedRequest;
  static UnprocessableContent(message?: string, details?: any, headers?: Record<string, string>): UnprocessableContent;
  static Locked(message?: string, details?: any, headers?: Record<string, string>): Locked;
  static FailedDependency(message?: string, details?: any, headers?: Record<string, string>): FailedDependency;
  static TooEarly(message?: string, details?: any, headers?: Record<string, string>): TooEarly;
  static UpgradeRequired(message?: string, details?: any, headers?: Record<string, string>): UpgradeRequired;
  static PreconditionRequired(message?: string, details?: any, headers?: Record<string, string>): PreconditionRequired;
  static TooManyRequests(message?: string, details?: any, headers?: Record<string, string>): TooManyRequests;
  static RequestHeaderFieldsTooLarge(message?: string, details?: any, headers?: Record<string, string>): RequestHeaderFieldsTooLarge;
  static UnavailableForLegalReasons(message?: string, details?: any, headers?: Record<string, string>): UnavailableForLegalReasons;
}

export class HttpServerError extends HttpError {
  constructor(status?: number, message?: string, details?: any, headers?: Record<string, string>);

  static InternalServerError(message?: string, details?: any, headers?: Record<string, string>): InternalServerError;
  static NotImplemented(message?: string, details?: any, headers?: Record<string, string>): NotImplemented;
  static BadGateway(message?: string, details?: any, headers?: Record<string, string>): BadGateway;
  static ServiceUnavailable(message?: string, details?: any, headers?: Record<string, string>): ServiceUnavailable;
  static GatewayTimeout(message?: string, details?: any, headers?: Record<string, string>): GatewayTimeout;
  static HttpVersionNotSupported(message?: string, details?: any, headers?: Record<string, string>): HttpVersionNotSupported;
  static VariantAlsoNegotiates(message?: string, details?: any, headers?: Record<string, string>): VariantAlsoNegotiates;
  static InsufficientStorage(message?: string, details?: any, headers?: Record<string, string>): InsufficientStorage;
  static LoopDetected(message?: string, details?: any, headers?: Record<string, string>): LoopDetected;
  static NotExtended(message?: string, details?: any, headers?: Record<string, string>): NotExtended;
  static NetworkAuthenticationRequired(message?: string, details?: any, headers?: Record<string, string>): NetworkAuthenticationRequired;
}

export function clientError(status?: number, message?: string, details?: any, headers?: Record<string, string>): HttpClientError;
export function serverError(status?: number, message?: string, details?: any, headers?: Record<string, string>): HttpServerError;

export function badRequest(message?: string, details?: any, headers?: Record<string, string>): BadRequest;
export function unauthorized(message?: string, details?: any, headers?: Record<string, string>): Unauthorized;
export function forbidden(message?: string, details?: any, headers?: Record<string, string>): Forbidden;
export function notFound(message?: string, details?: any, headers?: Record<string, string>): NotFound;
export function methodNotAllowed(message?: string, details?: any, headers?: Record<string, string>): MethodNotAllowed;
export function conflict(message?: string, details?: any, headers?: Record<string, string>): Conflict;
export function gone(message?: string, details?: any, headers?: Record<string, string>): Gone;
export function unprocessableContent(message?: string, details?: any, headers?: Record<string, string>): UnprocessableContent;
export function tooManyRequests(message?: string, details?: any, headers?: Record<string, string>): TooManyRequests;

export function internalServerError(message?: string, details?: any, headers?: Record<string, string>): InternalServerError;
export function notImplemented(message?: string, details?: any, headers?: Record<string, string>): NotImplemented;
export function badGateway(message?: string, details?: any, headers?: Record<string, string>): BadGateway;
export function serviceUnavailable(message?: string, details?: any, headers?: Record<string, string>): ServiceUnavailable;
export function gatewayTimeout(message?: string, details?: any, headers?: Record<string, string>): GatewayTimeout;

export class BadRequest extends HttpClientError {}
export class Unauthorized extends HttpClientError {}
export class PaymentRequired extends HttpClientError {}
export class Forbidden extends HttpClientError {}
export class NotFound extends HttpClientError {}
export class MethodNotAllowed extends HttpClientError {}
export class NotAcceptable extends HttpClientError {}
export class ProxyAuthenticationRequired extends HttpClientError {}
export class RequestTimeout extends HttpClientError {}
export class Conflict extends HttpClientError {}
export class Gone extends HttpClientError {}
export class LengthRequired extends HttpClientError {}
export class PreconditionFailed extends HttpClientError {}
export class PayloadTooLarge extends HttpClientError {}
export class UriTooLong extends HttpClientError {}
export class UnsupportedMediaType extends HttpClientError {}
export class RangeNotSatisfiable extends HttpClientError {}
export class ExpectationFailed extends HttpClientError {}
export class Teapot extends HttpClientError {}
export class MisdirectedRequest extends HttpClientError {}
export class UnprocessableContent extends HttpClientError {}
export class Locked extends HttpClientError {}
export class FailedDependency extends HttpClientError {}
export class TooEarly extends HttpClientError {}
export class UpgradeRequired extends HttpClientError {}
export class PreconditionRequired extends HttpClientError {}
export class TooManyRequests extends HttpClientError {}
export class RequestHeaderFieldsTooLarge extends HttpClientError {}
export class UnavailableForLegalReasons extends HttpClientError {}

export class InternalServerError extends HttpServerError {}
export class NotImplemented extends HttpServerError {}
export class BadGateway extends HttpServerError {}
export class ServiceUnavailable extends HttpServerError {}
export class GatewayTimeout extends HttpServerError {}
export class HttpVersionNotSupported extends HttpServerError {}
export class VariantAlsoNegotiates extends HttpServerError {}
export class InsufficientStorage extends HttpServerError {}
export class LoopDetected extends HttpServerError {}
export class NotExtended extends HttpServerError {}
export class NetworkAuthenticationRequired extends HttpServerError {}

export type HandlerReturn =
  | Response
  | HttpResponse
  | CustomResponse
  | [HttpResponse, HttpResponse]
  | Record<string, any>
  | Uint8Array
  | Buffer
  | string
  | number
  | boolean
  | void
  | null;

export type RouteHandler<TBody = any> = (
  ctx: RequestContext<TBody>
) => HandlerReturn | Promise<HandlerReturn>;

export type ActionHandler<TInput = any> = (
  input: TInput,
  ctx: RequestContext
) => HandlerReturn | Promise<HandlerReturn>;

export interface RateLimitOptions {
  max?: number;
  windowSecs?: number;
  /**
   * Header that identifies the client (an API key, for instance). When it is
   * present, the quota is applied to it instead of the IP address, so the users
   * behind the same NAT do not share it.
   */
  keyBy?: string | string[];
}

/**
 * An API key accepted by the server.
 */
export type ApiKeyDefinition = string | {
  name?: string;
  permissions?: string[];
};

/**
 * A PEM-encoded public key accepted for verifying asymmetric JSON Web Tokens.
 */
export interface JwtPublicKey {
  pem: string;
  /** Key identifier matched against the `kid` header of the token. */
  kid?: string;
  /** Restricts the key to `RS256` or `ES256`. */
  alg?: string;
}

/**
 * A JSON Web Key (JWK) accepted for verifying asymmetric JSON Web Tokens.
 * RSA keys use `kty: "RSA"` with `n` and `e`; EC keys use `kty: "EC"`,
 * `crv: "P-256"`, `x` and `y`.
 */
export interface JwtJwk {
  kty: string;
  kid?: string;
  alg?: string;
  crv?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
}

export type JwtKey = string | JwtPublicKey | JwtJwk;

/**
 * Configuration of the JSON Web Token verification.
 */
export interface JwtOptions {
  /** Secret used to verify `HS256` tokens. */
  secret?: string;
  /**
   * Allowlist of accepted algorithms (`HS256`, `RS256`, `ES256`). When omitted
   * it defaults to `['HS256']` if only a secret is configured, or to the
   * algorithms of the supplied public keys.
   */
  algorithms?: string | string[];
  issuer?: string;
  audience?: string;
  /** Static public keys (PEM or JWK) accepted for `RS256` and `ES256`. */
  publicKeys?: JwtKey | JwtKey[];
  /** Static JSON Web Key Set, either a `{ keys }` object or an array of JWKs. */
  jwks?: { keys: JwtJwk[] } | JwtJwk[];
  /** Remote JWKS endpoints are not supported; setting this option throws. */
  jwksUri?: never;
}

/**
 * Configuration of the authentication layer.
 */
export interface AuthOptions {
  /** The accepted API keys, indexed by their value. */
  apiKeys?: Record<string, ApiKeyDefinition>;
  /** Verification of the JSON Web Tokens (`HS256`, `RS256` and `ES256`). */
  jwt?: JwtOptions;
  /** Allows the requests without credentials. Default: false. */
  allowAnonymous?: boolean;
  /**
   * Validates API keys stored outside the configuration (a database, for
   * instance) and opaque bearer tokens. Static `apiKeys` are checked first.
   */
  provider?: AuthProvider;
  /**
   * Refreshes or revokes an identity accepted from a credential or a session.
   * Runs on every authenticated request.
   */
  resolveUser?: ResolveUserHook;
  /** Timeout of the authentication hooks, in milliseconds. Default: 5000. */
  hookTimeout?: number;
}

/**
 * Configuration of the TLS connections opened by the proxy.
 */
export interface TlsOptions {
  /** Disables the verification of the certificate (development only). */
  insecure?: boolean;
  /** Additional certificates to trust, in PEM format. */
  ca?: string;
  /**
   * Trust store used to verify the upstream certificates: the bundled Mozilla
   * roots (default), the ones of the operating system, or both.
   */
  roots?: 'bundled' | 'system' | 'both';
}

/**
 * Browser security headers. Use `false` to omit a header.
 */
export interface SecurityHeadersOptions {
  contentSecurityPolicy?: string | false;
  strictTransportSecurity?: string | false;
  frameOptions?: string | false;
  referrerPolicy?: string | false;
  xContentTypeOptions?: string | false;
  xXssProtection?: string | false;
}

/**
 * Configuration of the server-side sessions. `true` enables the default
 * in-memory store and cookie settings.
 */
export interface SessionOptions {
  /** Name of the session cookie. Default: `sid`. */
  name?: string;
  /** Absolute lifetime of a session, in seconds. Default: 86400. */
  maxAge?: number;
  /** Capacity of the in-memory store before evicting sessions. Default: 10000. */
  maxSessions?: number;
  /** External store hooks; when omitted the in-memory store is used. */
  store?: SessionStore;
  /** Timeout of the external store hooks, in milliseconds. Default: 5000. */
  storeTimeout?: number;
  /** Attributes of the session cookie. */
  cookie?: SessionCookieOptions;
}

/**
 * Source of the CSRF token.
 *
 * `session` stores the token in the server-side session (default when sessions
 * are enabled). `cookie` uses a double-submit cookie (default otherwise).
 */
export type CsrfMode = 'session' | 'cookie';

/**
 * Configuration of the CSRF protection of unsafe methods (`POST`, `PUT`,
 * `PATCH` and `DELETE`). Requests authenticated by a header credential and
 * routes with `csrf: false` are exempt.
 */
export interface CsrfOptions {
  /** Default: `session` when sessions are enabled, `cookie` otherwise. */
  mode?: CsrfMode;
  /** Header carrying the token. Default: `x-csrf-token`. */
  header?: string;
  /** Body field carrying the token. Default: `_csrf`. */
  field?: string;
  /** Cookie used in `cookie` mode. */
  cookie?: SessionCookieOptions & {
    /** Name of the CSRF cookie. Default: `csrf_token`. */
    name?: string;
  };
}

export interface SecurityOptions {
  rateLimit?: boolean | RateLimitOptions;
  maxBodySize?: number;
  /**
   * Browser security headers. `true` or omitted sends the default headers
   * (`X-Frame-Options`, `Referrer-Policy`, `X-Content-Type-Options` and
   * `X-XSS-Protection`; CSP and HSTS are opt-in), `false` disables every header
   * and an object overrides only the supplied ones.
   */
  headers?: boolean | SecurityHeadersOptions;
  /**
   * IP addresses and CIDR ranges allowed to access the server. An empty list
   * means no restriction. Denied IPs are rejected first.
   */
  allowIps?: string | string[];
  /** IP addresses and CIDR ranges rejected with `403`. */
  denyIps?: string | string[];
  /**
   * Adds `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded` when proxying
   * and strips incoming forwarding headers. Default: true.
   */
  proxyHeaders?: boolean;
  /** Writes one line per response to stderr. Default: false. */
  accessLog?: boolean;
  /**
   * Accepts (sanitized) or generates `X-Request-Id`, echoes it in the response
   * and includes it in the access log. Default: false.
   */
  requestId?: boolean;
  auth?: AuthOptions;
  /** Enables server-side sessions. `true` uses the default options. */
  session?: boolean | SessionOptions;
  /**
   * Enables CSRF protection for unsafe methods. Enabled automatically with
   * sessions (session mode). `false` disables it globally; `true` or an object
   * enables it (cookie mode when sessions are disabled).
   */
  csrf?: boolean | CsrfOptions;
  tls?: TlsOptions;
  /**
   * Proxies allowed to describe the client with `X-Forwarded-For`.
   * `true` trusts every proxy (it warns at startup); a list accepts addresses
   * and CIDR ranges.
   */
  trustProxy?: boolean | string | string[];
}

/**
 * The permissions a route requires.
 */
export interface RouteAuth {
  /** The identity must have **all** of these permissions. */
  permissions?: string[];
  /** The identity must have **at least one** of these permissions. */
  anyOf?: string[];
  /**
   * The route can be reached without credentials when the global authentication
   * layer is enabled. Invalid credentials are still rejected.
   */
  public?: boolean;
}

/**
 * A hook that runs before the handler. Returning a value answers the request
 * without running the handler.
 */
export type BeforeHook = (ctx: RequestContext) => any | Promise<any>;

/**
 * A hook that can replace the result of the handler.
 */
export type AfterHook = (result: any, ctx: RequestContext) => any | Promise<any>;

/**
 * The options accepted by the route registration of the imperative API.
 */
export interface RouteOptions {
  fields?: FieldsSchema;
  query?: FieldsSchema;
  params?: FieldsSchema;
  validation?: ValidationOptions;
  auth?: RouteAuth;
  /** Overrides the global CSRF protection for this route. */
  csrf?: boolean;
  before?: BeforeHook | BeforeHook[];
  after?: AfterHook | AfterHook[];
}

/**
 * Cache policy of the static files.
 */
export interface CacheOptions {
  /** `max-age` of the files without a hash in their name. Default: 3600. */
  maxAge?: number;
  /** `max-age` of the assets with a hash in their name. Default: 31536000 (1 year). */
  immutableMaxAge?: number;
}

export interface StaticCompressionOptions {
  /** Minimum size, in bytes, of a file to compress. Default: 1024. */
  threshold?: number;
  /** Enables gzip compression of static files. Default: true. */
  gzip?: boolean;
  /** Enables brotli compression of static files. Default: true. */
  brotli?: boolean;
}

/**
 * Options of a static directory served under a URL prefix.
 */
export interface StaticMountOptions {
  /** Directory whose files are served under the prefix. */
  dir: string;
  /**
   * Serves this entry point when no route or file matches under the prefix.
   * `true` uses `<dir>/index.html`; a string is resolved relative to `dir` and
   * cannot escape it. The root mount inherits the global `spa` when omitted.
   */
  spa?: boolean | string;
  /**
   * Clean URLs for this mount (redirect `.html` and serve extensionless
   * `.html` files). Inherits the global `cleanUrls` when omitted.
   */
  cleanUrls?: boolean;
}

/**
 * Limits and delivery options of the static file handler.
 */
export interface StaticOptions {
  /**
   * Maximum size of a served file, in bytes. Default: 32 MiB.
   */
  maxBytes?: number;
  /**
   * Serves sibling `.br`/`.gz` files when the client accepts the encoding.
   * Default: true.
   */
  precompressed?: boolean;
  /**
   * Compresses static files on the fly. Disabled by default; `false` disables
   * it and an object enables it with the given options.
   */
  compression?: false | StaticCompressionOptions;
}

/**
 * A proxy route: a plain upstream URL or an object with a `target` (or its
 * `upstream` alias) and an optional `rewrite`.
 */
export type ProxyRouteDefinition = {
  /**
   * Replaces the matched prefix before forwarding the request. An empty string
   * strips the prefix; the query string is always preserved.
   */
  rewrite?: string;
} & ({ target: string; upstream?: string } | { upstream: string; target?: string });

/**
 * Routes delegated to another server (the Vite dev server, for instance).
 *
 * The `*` prefix acts as the fallback of the unmatched paths. A rewrite cannot be
 * used on `*`, because there is no prefix to replace.
 */
export type ProxyRoutes = Record<string, string | ProxyRouteDefinition>;

/**
 * Configuration of the CORS layer.
 *
 * An empty origin list means `*`. When credentials are enabled the origin of the
 * request is echoed, because the wildcard cannot be combined with credentials.
 */
export interface CorsOptions {
  /** Allowed origins. An empty list (or `*`) allows every origin. */
  origins?: string | string[];
  /** Allowed methods of the preflight. */
  methods?: string | string[];
  /** Allowed headers of the preflight. */
  headers?: string | string[];
  /** Allows cookies and credentials. Default: false. */
  credentials?: boolean;
  /** `Access-Control-Max-Age` of the preflight, in seconds. Default: 86400. */
  maxAge?: number;
}

/**
 * The outcome of a graceful shutdown.
 */
export interface CloseResult {
  /** Whether every connection finished before the timeout. */
  drained: boolean;
  /** Connections still active when the timeout expired. */
  active: number;
}

/**
 * Options accepted by a field of a declarative schema.
 */
export interface FieldOptions {
  type?: string;
  format?: string;
  required?: boolean;
  default?: any;
  message?: string;
  status?: number;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /** Flags of the regular expression (`i`, `m`, `s`, `u`, ...). */
  patternFlags?: string;
  enum?: any[];
  minItems?: number;
  maxItems?: number;
  /** Definition validated against every element of an `array` field. */
  items?: FieldOptions;
  /** Rejects an `array` field with repeated elements. */
  uniqueItems?: boolean;
}

/**
 * Declarative schema of the fields expected by a route.
 */
export type FieldsSchema = Record<string, FieldOptions | FieldsSchema>;

/**
 * Options of the declarative validation of a route.
 */
export interface ValidationOptions {
  /** Status of the generated errors. Default: 422. */
  status?: number;
  /**
   * Reports every invalid field at once in `details.errors` instead of stopping
   * at the first one. Default: false.
   */
  collectErrors?: boolean;
}

export function isFieldDescriptor(value: unknown): boolean;
export function collectFields(
  schema: FieldsSchema,
  prefix?: string
): Array<{ path: string; spec: FieldOptions }>;
export function validateBody(
  schema: FieldsSchema,
  body: any,
  options?: ValidationOptions
): any;
export function validateRequest(
  schemas: { fields?: FieldsSchema; query?: FieldsSchema; params?: FieldsSchema },
  sources: { body?: any; query?: Record<string, any>; params?: Record<string, any> },
  options?: ValidationOptions
): {
  body: any;
  query: Record<string, any>;
  params: Record<string, any>;
};

/**
 * Schemas a route can declare: `fields` for the body, `query` for the query string
 * and `params` for the path parameters.
 */
export interface RouteValidation {
  fields?: FieldsSchema;
  query?: FieldsSchema;
  params?: FieldsSchema;
  validation?: ValidationOptions;
}

export interface RouteDefinition extends RouteValidation {
  handler?: RouteHandler;
  auth?: RouteAuth;
  csrf?: boolean;
  before?: BeforeHook | BeforeHook[];
  after?: AfterHook | AfterHook[];
  [method: string]: any;
}

/**
 * Shared options of a route group.
 */
export interface GroupOptions {
  auth?: RouteAuth;
  csrf?: boolean;
  before?: BeforeHook | BeforeHook[];
  after?: AfterHook | AfterHook[];
}

/**
 * Routes accepted inside a group: method-prefixed routes, path routes,
 * `RPC` routes and shorthand path handlers.
 */
export type GroupRoutes = Record<string, any>;

/**
 * Groups routes under a common prefix with shared auth and hooks. The returned
 * route map is meant to be spread into the schema of `serve()`.
 */
export function group(
  prefix: string,
  options: GroupOptions,
  routes: GroupRoutes
): Record<string, RouteDefinition>;
export function group(prefix: string, routes: GroupRoutes): Record<string, RouteDefinition>;

export interface ServerSchema {
  port?: number;
  host?: string;
  cors?: boolean | CorsOptions;
  /**
   * A directory served from `/`, or a map of URL prefixes to directories.
   * An entry can be a path or an object with `dir`, `spa` and `cleanUrls`.
   */
  static?: string | Record<string, string | StaticMountOptions>;
  staticOptions?: StaticOptions;
  /**
   * Serves the entry point when no route matches (single page applications).
   * `true` uses the `index.html` of the root static directory.
   */
  spa?: boolean | string;
  /**
   * Redirects `.html`/`index.html` requests to their clean URL and serves
   * extensionless `.html` files. Disabled by default in the API.
   */
  cleanUrls?: boolean;
  cache?: CacheOptions;
  proxy?: ProxyRoutes;
  security?: SecurityOptions;
  before?: BeforeHook;
  after?: AfterHook;
  notFound?: (ctx: RequestContext) => HandlerReturn | Promise<HandlerReturn>;
  rpc?: Record<string, ActionHandler>;
  actions?: Record<string, ActionHandler>;
  /**
   * Installs one-shot `SIGINT`/`SIGTERM` handlers that close the server.
   * Default: false.
   */
  handleSignals?: boolean;
  [routePattern: string]: any;
}

export interface ServerInstance {
  port: number;
  host: string;
  url: string;
  native: any;
  /** Stops the server and resolves with `{ drained, active }`. */
  close(timeoutMs?: number): Promise<CloseResult>;
}

export function serve(
  optionsOrPort: number | ServerSchema,
  schema?: ServerSchema
): Promise<ServerInstance>;

export class App {
  constructor(options?: boolean | { handleSignals?: boolean });
  group(prefix: string, options: GroupOptions, routes: GroupRoutes): this;
  group(prefix: string, routes: GroupRoutes): this;
  get(path: string, handler: RouteHandler, options?: RouteOptions): this;
  post(path: string, handler: RouteHandler, options?: RouteOptions): this;
  put(path: string, handler: RouteHandler, options?: RouteOptions): this;
  delete(path: string, handler: RouteHandler, options?: RouteOptions): this;
  patch(path: string, handler: RouteHandler, options?: RouteOptions): this;
  head(path: string, handler: RouteHandler, options?: RouteOptions): this;
  options(path: string, handler: RouteHandler, options?: RouteOptions): this;
  all(path: string, handler: RouteHandler, options?: RouteOptions): this;
  static(prefix: string, dir: string, options?: Omit<StaticMountOptions, 'dir'>): this;
  /** Serves the entry point of a single page application. */
  spa(value?: boolean | string): this;
  /** Enables or disables clean URLs on the static files. */
  cleanUrls(enabled?: boolean): this;
  cache(options: CacheOptions): this;
  staticOptions(options: StaticOptions): this;
  proxy(routes: ProxyRoutes): this;
  notFound(handler: RouteHandler): this;
  before(hook: BeforeHook): this;
  after(hook: AfterHook): this;
  cors(enabled?: boolean): this;
  cors(options: CorsOptions): this;
  security(options: SecurityOptions): this;
  /** Enables or disables the `SIGINT`/`SIGTERM` handlers that call `close()`. */
  handleSignals(enabled?: boolean): this;
  listen(port: number, host?: string): Promise<number>;
  /** Stops the server and resolves with `{ drained, active }`. */
  close(timeoutMs?: number): Promise<CloseResult>;
}

export default serve;
