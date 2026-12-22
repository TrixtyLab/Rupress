mod app;
mod auth;
mod hooks;
mod mime;
mod proxy;
mod router;
mod security;
mod server;
mod session;
mod tls;
mod types;
mod url;

pub use app::App;
pub use types::{JsDispatchPayload, JsProxyRoute, JsRequest, JsResponse, JsSecurityOptions};

use napi_derive::napi;

/**
 * Generates an opaque random token (32 bytes encoded as base64url).
 *
 * It is used by the JavaScript layer for session identifiers and CSRF tokens.
 */
#[napi]
pub fn random_token() -> String {
    session::random_token()
}
