use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine;
use hyper::header::HeaderMap;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::types::JsJwtKey;

/**
 * The identity extracted from a request.
 */
#[derive(Clone, Debug, Default)]
pub struct AuthUser {
    pub name: String,
    pub permissions: Vec<String>,
    /// Whether the identity comes from a verified credential.
    pub authenticated: bool,
}

/**
 * A credential accepted by the server.
 */
#[derive(Clone, Debug)]
pub struct ApiKey {
    pub name: String,
    pub permissions: Vec<String>,
}

/**
 * The material of a public key used to verify asymmetric JSON Web Tokens.
 */
#[derive(Clone, Debug)]
pub enum JwtKeyMaterial {
    /// The RSA modulus and exponent in big-endian bytes without leading zeros.
    Rsa { n: Vec<u8>, e: Vec<u8> },
    /// The uncompressed point of an EC P-256 key (`0x04 || x || y`).
    EcP256 { point: Vec<u8> },
}

/**
 * A static public key accepted for verifying JSON Web Tokens.
 */
#[derive(Clone, Debug)]
pub struct JwtKey {
    pub kid: Option<String>,
    /// The algorithm declared by the key, which restricts its use when present.
    pub alg: Option<String>,
    pub material: JwtKeyMaterial,
}

/**
 * The JSON Web Token algorithms supported by the server.
 */
pub const SUPPORTED_JWT_ALGORITHMS: &[&str] = &["HS256", "RS256", "ES256"];

/**
 * Configuration of the authentication layer.
 */
#[derive(Clone, Debug)]
pub struct AuthConfig {
    pub enabled: bool,
    /// The keys are indexed by the SHA-256 digest of their value, so the raw
    /// credentials are never kept in memory and the lookup is O(1).
    pub api_keys: HashMap<Vec<u8>, ApiKey>,
    pub jwt_secret: Option<String>,
    /// The allowlist of algorithms accepted from a token header.
    pub jwt_algorithms: Vec<String>,
    /// Static public keys used for RS256 and ES256.
    pub jwt_keys: Vec<JwtKey>,
    pub jwt_issuer: Option<String>,
    pub jwt_audience: Option<String>,
    pub allow_anonymous: bool,
    /// Whether the asynchronous `provider` hook is registered.
    pub provider: bool,
    /// Whether the asynchronous `resolveUser` hook is registered.
    pub resolve_user: bool,
    /// Timeout of the asynchronous authentication hooks.
    pub hook_timeout: Duration,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            api_keys: HashMap::new(),
            jwt_secret: None,
            jwt_algorithms: Vec::new(),
            jwt_keys: Vec::new(),
            jwt_issuer: None,
            jwt_audience: None,
            allow_anonymous: false,
            provider: false,
            resolve_user: false,
            hook_timeout: Duration::from_millis(5_000),
        }
    }
}

/**
 * The credential carried by the headers of a request.
 */
#[derive(Clone, Debug)]
pub enum HeaderCredential {
    /// The value of `x-api-key`.
    ApiKey(String),
    /// The bearer token (with or without the `Bearer` scheme).
    Bearer { token: String, jwt_shaped: bool },
}

/**
 * The reason why a request was rejected.
 */
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthError {
    /// The credential is not valid.
    Invalid,
    /// The credential has expired.
    Expired,
}

/**
 * The claims of a JSON Web Token.
 */
#[derive(Debug, Deserialize, Default)]
struct Claims {
    sub: Option<String>,
    exp: Option<u64>,
    nbf: Option<u64>,
    iss: Option<String>,
    #[serde(default, deserialize_with = "deserialize_audience")]
    aud: Option<Vec<String>>,
    #[serde(default)]
    permissions: Option<Vec<String>>,
}

/**
 * The claims of the header of a JSON Web Token.
 */
#[derive(Debug, Deserialize)]
struct JwtHeader {
    alg: String,
    #[serde(default)]
    kid: Option<String>,
}

/**
 * Decodes a base64url value accepting an optional `=` padding.
 */
fn decode_base64url(value: &str) -> Result<Vec<u8>, String> {
    let trimmed = value.trim().trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .map_err(|_| "Invalid base64url value.".to_string())
}

/**
 * Strips the leading zero bytes of a big-endian unsigned integer.
 */
fn strip_leading_zeros(mut bytes: &[u8]) -> &[u8] {
    while bytes.len() > 1 && bytes[0] == 0 {
        bytes = &bytes[1..];
    }
    bytes
}

/**
 * Reads one DER tag-length-value entry.
 */
fn read_der_tlv(input: &[u8]) -> Result<(u8, &[u8], &[u8]), String> {
    if input.len() < 2 {
        return Err("Truncated DER value.".to_string());
    }

    let tag = input[0];
    let (length, header_len) = if input[1] & 0x80 == 0 {
        (input[1] as usize, 2)
    } else {
        let count = (input[1] & 0x7f) as usize;

        if count == 0 || count > 4 || input.len() < 2 + count {
            return Err("Invalid DER length.".to_string());
        }

        let mut length = 0usize;
        for &byte in &input[2..2 + count] {
            length = (length << 8) | byte as usize;
        }
        (length, 2 + count)
    };

    let end = header_len
        .checked_add(length)
        .ok_or_else(|| "Invalid DER length.".to_string())?;

    if end > input.len() {
        return Err("Truncated DER value.".to_string());
    }

    Ok((tag, &input[header_len..end], &input[end..]))
}

/**
 * Parses a DER-encoded PKCS#1 RSA public key into its components.
 */
fn parse_rsa_pkcs1(der: &[u8]) -> Result<JwtKeyMaterial, String> {
    let (tag, sequence, rest) = read_der_tlv(der)?;

    if tag != 0x30 || !rest.is_empty() {
        return Err("The RSA public key is not a DER sequence.".to_string());
    }

    let (tag, modulus, rest) = read_der_tlv(sequence)?;
    if tag != 0x02 {
        return Err("The RSA public key is missing its modulus.".to_string());
    }

    let (tag, exponent, rest) = read_der_tlv(rest)?;
    if tag != 0x02 || !rest.is_empty() {
        return Err("The RSA public key is missing its exponent.".to_string());
    }

    let n = strip_leading_zeros(modulus);
    let e = strip_leading_zeros(exponent);

    if n.is_empty() || e.is_empty() || (n.len() == 1 && n[0] == 0) || (e.len() == 1 && e[0] == 0) {
        return Err("The RSA public key has an empty component.".to_string());
    }

    Ok(JwtKeyMaterial::Rsa {
        n: n.to_vec(),
        e: e.to_vec(),
    })
}

const OID_RSA_ENCRYPTION: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
const OID_EC_PUBLIC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_PRIME256V1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];

/**
 * Parses a DER-encoded SubjectPublicKeyInfo public key.
 */
fn parse_spki(der: &[u8]) -> Result<JwtKeyMaterial, String> {
    let (tag, sequence, rest) = read_der_tlv(der)?;

    if tag != 0x30 || !rest.is_empty() {
        return Err("The public key is not a DER sequence.".to_string());
    }

    let (tag, algorithm, rest) = read_der_tlv(sequence)?;
    if tag != 0x30 {
        return Err("The public key is missing its algorithm identifier.".to_string());
    }

    let (tag, oid, algorithm_params) = read_der_tlv(algorithm)?;
    if tag != 0x06 {
        return Err("The public key algorithm identifier is invalid.".to_string());
    }

    let (tag, bit_string, tail) = read_der_tlv(rest)?;
    if tag != 0x03 || !tail.is_empty() {
        return Err("The public key is missing its key bit string.".to_string());
    }

    if bit_string.is_empty() || bit_string[0] != 0 {
        return Err("The public key bit string is invalid.".to_string());
    }

    let key_bytes = &bit_string[1..];

    if oid == OID_RSA_ENCRYPTION {
        // Some encoders include an explicit ASN.1 NULL parameter for RSA.
        if !algorithm_params.is_empty() {
            let (tag, value, tail) = read_der_tlv(algorithm_params)?;
            if tag != 0x05 || !value.is_empty() || !tail.is_empty() {
                return Err("The RSA public key algorithm parameters are invalid.".to_string());
            }
        }

        return parse_rsa_pkcs1(key_bytes);
    }

    if oid == OID_EC_PUBLIC_KEY {
        let (tag, curve, tail) = read_der_tlv(algorithm_params)?;

        if tag != 0x06 || !tail.is_empty() {
            return Err("The EC public key is missing its curve identifier.".to_string());
        }

        if curve != OID_PRIME256V1 {
            return Err("Unsupported EC curve: only P-256 is supported.".to_string());
        }

        if key_bytes.len() != 65 || key_bytes[0] != 0x04 {
            return Err("Only uncompressed EC P-256 public keys are supported.".to_string());
        }

        return Ok(JwtKeyMaterial::EcP256 {
            point: key_bytes.to_vec(),
        });
    }

    Err("Unsupported public key algorithm: expected RSA or EC P-256.".to_string())
}

/**
 * Extracts the label and the DER bytes of a PEM public key.
 */
fn decode_pem(pem: &str) -> Result<(String, Vec<u8>), String> {
    let mut label: Option<String> = None;
    let mut body = String::new();
    let mut found_end = false;

    for raw_line in pem.lines() {
        let line = raw_line.trim();

        if label.is_none() {
            if let Some(rest) = line.strip_prefix("-----BEGIN ") {
                if let Some(name) = rest.strip_suffix("-----") {
                    label = Some(name.trim().to_string());
                }
            }
            continue;
        }

        if let Some(rest) = line.strip_prefix("-----END ") {
            let name = rest.strip_suffix("-----").map(str::trim).unwrap_or_default();

            if Some(name) == label.as_deref() {
                found_end = true;
                break;
            }

            continue;
        }

        body.push_str(line);
    }

    let label = label.ok_or_else(|| "The PEM public key is missing its BEGIN marker.".to_string())?;

    if !found_end {
        return Err("The PEM public key is missing its END marker.".to_string());
    }

    let compact: String = body.chars().filter(|character| !character.is_whitespace()).collect();

    let bytes = STANDARD
        .decode(compact.as_bytes())
        .or_else(|_| STANDARD_NO_PAD.decode(compact.trim_end_matches('=').as_bytes()))
        .map_err(|_| "The PEM public key is not valid base64.".to_string())?;

    Ok((label, bytes))
}

/**
 * Parses a PEM public key (SubjectPublicKeyInfo or PKCS#1 RSA).
 */
fn parse_pem_public_key(pem: &str) -> Result<JwtKeyMaterial, String> {
    let (label, der) = decode_pem(pem)?;

    match label.as_str() {
        "PUBLIC KEY" | "EC PUBLIC KEY" => parse_spki(&der),
        "RSA PUBLIC KEY" => parse_rsa_pkcs1(&der),
        other => Err(format!(
            "Unsupported PEM block '{}': expected PUBLIC KEY or RSA PUBLIC KEY.",
            other
        )),
    }
}

/**
 * Parses a public key configured from JavaScript, either PEM or JWK.
 */
pub fn parse_jwt_key(key: JsJwtKey) -> Result<JwtKey, String> {
    let kid = key.kid.and_then(|value| {
        let trimmed = value.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    });

    let declared_alg = match key.alg {
        Some(value) => {
            let normalized = value.trim().to_ascii_uppercase();
            if normalized.is_empty() {
                return Err("The JWT key declares an empty algorithm.".to_string());
            }
            Some(normalized)
        }
        None => None,
    };

    let material = if let Some(pem) = key.pem {
        if pem.trim().is_empty() {
            return Err("The JWT public key has an empty PEM value.".to_string());
        }

        parse_pem_public_key(&pem)?
    } else {
        let kty = key.kty.as_deref().unwrap_or("").trim().to_ascii_uppercase();

        match kty.as_str() {
            "RSA" => {
                let modulus = key
                    .n
                    .as_deref()
                    .ok_or_else(|| "The RSA JWK is missing its 'n' component.".to_string())?;
                let exponent = key
                    .e
                    .as_deref()
                    .ok_or_else(|| "The RSA JWK is missing its 'e' component.".to_string())?;

                let n = decode_base64url(modulus)
                    .map_err(|err| format!("Invalid RSA JWK 'n': {}", err))?;
                let e = decode_base64url(exponent)
                    .map_err(|err| format!("Invalid RSA JWK 'e': {}", err))?;
                let n = strip_leading_zeros(&n);
                let e = strip_leading_zeros(&e);

                if n.is_empty() || e.is_empty() || (n.len() == 1 && n[0] == 0) || (e.len() == 1 && e[0] == 0) {
                    return Err("The RSA JWK has an empty component.".to_string());
                }

                JwtKeyMaterial::Rsa {
                    n: n.to_vec(),
                    e: e.to_vec(),
                }
            }
            "EC" => {
                let curve = key.crv.as_deref().unwrap_or("").trim();

                if curve != "P-256" {
                    return Err(format!(
                        "Unsupported EC JWK curve '{}': only P-256 is supported.",
                        curve
                    ));
                }

                let x = decode_base64url(
                    key.x
                        .as_deref()
                        .ok_or_else(|| "The EC JWK is missing its 'x' component.".to_string())?,
                )
                .map_err(|err| format!("Invalid EC JWK 'x': {}", err))?;
                let y = decode_base64url(
                    key.y
                        .as_deref()
                        .ok_or_else(|| "The EC JWK is missing its 'y' component.".to_string())?,
                )
                .map_err(|err| format!("Invalid EC JWK 'y': {}", err))?;

                if x.len() != 32 || y.len() != 32 {
                    return Err("The EC P-256 JWK coordinates must be 32 bytes long.".to_string());
                }

                let mut point = Vec::with_capacity(65);
                point.push(0x04);
                point.extend_from_slice(&x);
                point.extend_from_slice(&y);

                JwtKeyMaterial::EcP256 { point }
            }
            other => {
                return Err(format!(
                    "Unsupported JWK key type '{}': expected RSA, EC or a PEM public key.",
                    if other.is_empty() { "(missing)" } else { other }
                ));
            }
        }
    };

    if let Some(alg) = &declared_alg {
        let compatible = matches!(
            (&material, alg.as_str()),
            (JwtKeyMaterial::Rsa { .. }, "RS256") | (JwtKeyMaterial::EcP256 { .. }, "ES256")
        );

        if !compatible {
            let expected = match &material {
                JwtKeyMaterial::Rsa { .. } => "RS256",
                JwtKeyMaterial::EcP256 { .. } => "ES256",
            };

            return Err(format!(
                "The JWT key algorithm '{}' does not match its key type (expected '{}').",
                alg, expected
            ));
        }
    }

    Ok(JwtKey {
        kid,
        alg: declared_alg,
        material,
    })
}

/**
 * Accepts the `aud` claim both as a string and as an array of strings.
 */
fn deserialize_audience<'de, D>(deserializer: D) -> Result<Option<Vec<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;

    Ok(match value {
        Some(serde_json::Value::String(text)) => Some(vec![text]),
        Some(serde_json::Value::Array(items)) => Some(
            items
                .into_iter()
                .filter_map(|item| item.as_str().map(|text| text.to_string()))
                .collect(),
        ),
        _ => None,
    })
}

/**
 * Computes the HMAC-SHA256 of a message (RFC 2104).
 */
fn hmac_sha256(key: &[u8], message: &[u8]) -> Vec<u8> {
    const BLOCK_SIZE: usize = 64;

    let mut key_block = [0u8; BLOCK_SIZE];

    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        key_block[..digest.len()].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut inner = Vec::with_capacity(BLOCK_SIZE + message.len());
    let mut outer = Vec::with_capacity(BLOCK_SIZE + 32);

    for byte in key_block.iter() {
        inner.push(byte ^ 0x36);
        outer.push(byte ^ 0x5c);
    }

    inner.extend_from_slice(message);
    outer.extend_from_slice(&Sha256::digest(&inner));

    Sha256::digest(&outer).to_vec()
}

/**
 * Reads a header ignoring the case of its name.
 */
fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

/**
 * Whether a bearer token has the three non-empty segments of a JSON Web Token.
 *
 * Tokens with this shape are always verified statically: an invalid or expired
 * JWT is rejected instead of being delegated to the database provider.
 */
pub fn is_jwt_shaped(token: &str) -> bool {
    let mut count = 0;

    for segment in token.split('.') {
        if segment.is_empty() {
            return false;
        }
        count += 1;
    }

    count == 3
}

/**
 * Extracts the credential carried by the headers, if any.
 *
 * The API key takes precedence over the authorization header. Empty values are
 * ignored so they cannot hide the other header.
 */
pub fn extract_header_credential(headers: &HeaderMap) -> Option<HeaderCredential> {
    if let Some(key) = header(headers, "x-api-key") {
        let key = key.trim();

        if !key.is_empty() {
            return Some(HeaderCredential::ApiKey(key.to_string()));
        }
    }

    if let Some(authorization) = header(headers, "authorization") {
        let authorization = authorization.trim();

        // The authentication scheme is case insensitive (RFC 7235).
        let token = match authorization.split_once(' ') {
            Some((scheme, value)) if scheme.eq_ignore_ascii_case("bearer") => value.trim(),
            _ => authorization,
        };

        if !token.is_empty() {
            return Some(HeaderCredential::Bearer {
                token: token.to_string(),
                jwt_shaped: is_jwt_shaped(token),
            });
        }
    }

    None
}

impl AuthConfig {
    /**
     * Resolves and validates the JSON Web Token configuration at startup.
     */
    pub fn finalize_jwt_config(&mut self) -> Result<(), String> {
        let mut algorithms: Vec<String> = Vec::new();

        for algorithm in self.jwt_algorithms.drain(..) {
            let normalized = algorithm.trim().to_ascii_uppercase();

            if normalized.is_empty() {
                continue;
            }

            if !SUPPORTED_JWT_ALGORITHMS.contains(&normalized.as_str()) {
                return Err(format!(
                    "Unsupported JWT algorithm '{}': supported algorithms are {}.",
                    algorithm,
                    SUPPORTED_JWT_ALGORITHMS.join(", ")
                ));
            }

            if !algorithms.contains(&normalized) {
                algorithms.push(normalized);
            }
        }

        if algorithms.is_empty() {
            if self.jwt_secret.is_some() {
                algorithms.push("HS256".to_string());
            }

            for key in &self.jwt_keys {
                let algorithm = match &key.material {
                    JwtKeyMaterial::Rsa { .. } => "RS256",
                    JwtKeyMaterial::EcP256 { .. } => "ES256",
                };

                if key.alg.as_deref().map(|alg| alg == algorithm).unwrap_or(true)
                    && !algorithms.iter().any(|allowed| allowed == algorithm)
                {
                    algorithms.push(algorithm.to_string());
                }
            }

            if algorithms.is_empty() {
                algorithms.push("HS256".to_string());
            }
        } else {
            if algorithms.iter().any(|algorithm| algorithm == "HS256") && self.jwt_secret.is_none() {
                return Err(
                    "Invalid JWT configuration: HS256 requires 'security.auth.jwt.secret'.".to_string(),
                );
            }

            if algorithms.iter().any(|algorithm| algorithm == "RS256")
                && !self.jwt_keys.iter().any(|key| {
                    matches!(key.material, JwtKeyMaterial::Rsa { .. })
                        && key.alg.as_deref().map(|alg| alg == "RS256").unwrap_or(true)
                })
            {
                return Err(
                    "Invalid JWT configuration: RS256 requires at least one RSA public key."
                        .to_string(),
                );
            }

            if algorithms.iter().any(|algorithm| algorithm == "ES256")
                && !self.jwt_keys.iter().any(|key| {
                    matches!(key.material, JwtKeyMaterial::EcP256 { .. })
                        && key.alg.as_deref().map(|alg| alg == "ES256").unwrap_or(true)
                })
            {
                return Err(
                    "Invalid JWT configuration: ES256 requires at least one EC P-256 public key."
                        .to_string(),
                );
            }
        }

        self.jwt_algorithms = algorithms;
        Ok(())
    }

    /**
     * Verifies an API key against the digest of every configured key.
     *
     * The comparison is a hash lookup, so the time taken does not depend on the
     * position of the valid key and the raw credentials are never stored.
     */
    pub fn verify_api_key(&self, provided: &str) -> Option<AuthUser> {
        let digest = Sha256::digest(provided.as_bytes());

        self.api_keys.get(digest.as_slice()).map(|user| AuthUser {
            name: user.name.clone(),
            permissions: user.permissions.clone(),
            authenticated: true,
        })
    }

    /**
     * Selects the keys that can verify a token for an algorithm and key id.
     */
    fn select_jwt_keys<'a>(&'a self, algorithm: &str, kid: Option<&str>) -> Vec<&'a JwtKey> {
        self.jwt_keys
            .iter()
            .filter(|key| {
                let compatible = match &key.material {
                    JwtKeyMaterial::Rsa { .. } => algorithm == "RS256",
                    JwtKeyMaterial::EcP256 { .. } => algorithm == "ES256",
                };

                if !compatible {
                    return false;
                }

                if let Some(declared) = &key.alg {
                    if declared.as_str() != algorithm {
                        return false;
                    }
                }

                match kid {
                    Some(kid) => key.kid.as_deref() == Some(kid),
                    None => true,
                }
            })
            .collect()
    }

    /**
     * Verifies an RS256 signature with the configured RSA public keys.
     */
    fn verify_rsa_signature(&self, kid: Option<&str>, message: &[u8], signature: &[u8]) -> bool {
        self.select_jwt_keys("RS256", kid).iter().any(|key| {
            if let JwtKeyMaterial::Rsa { n, e } = &key.material {
                let components = ring::signature::RsaPublicKeyComponents {
                    n: n.as_slice(),
                    e: e.as_slice(),
                };

                components
                    .verify(
                        &ring::signature::RSA_PKCS1_2048_8192_SHA256,
                        message,
                        signature,
                    )
                    .is_ok()
            } else {
                false
            }
        })
    }

    /**
     * Verifies an ES256 signature with the configured EC P-256 public keys.
     */
    fn verify_ec_signature(&self, kid: Option<&str>, message: &[u8], signature: &[u8]) -> bool {
        self.select_jwt_keys("ES256", kid).iter().any(|key| {
            if let JwtKeyMaterial::EcP256 { point } = &key.material {
                // JWS ES256 uses fixed-size R || S signatures. The DER encoding is
                // also accepted because some signers produce it by default.
                if signature.len() == 64 {
                    ring::signature::UnparsedPublicKey::new(
                        &ring::signature::ECDSA_P256_SHA256_FIXED,
                        point.as_slice(),
                    )
                    .verify(message, signature)
                    .is_ok()
                } else {
                    ring::signature::UnparsedPublicKey::new(
                        &ring::signature::ECDSA_P256_SHA256_ASN1,
                        point.as_slice(),
                    )
                    .verify(message, signature)
                    .is_ok()
                }
            } else {
                false
            }
        })
    }

    /**
     * Verifies the signature and the claims of a JSON Web Token.
     */
    pub fn verify_jwt(&self, token: &str) -> Result<AuthUser, AuthError> {
        let mut segments = token.split('.');
        let header = segments.next().ok_or(AuthError::Invalid)?;
        let payload = segments.next().ok_or(AuthError::Invalid)?;
        let signature = segments.next().ok_or(AuthError::Invalid)?;

        if segments.next().is_some() || header.is_empty() || payload.is_empty() {
            return Err(AuthError::Invalid);
        }

        let header_bytes = URL_SAFE_NO_PAD
            .decode(header)
            .map_err(|_| AuthError::Invalid)?;

        let jwt_header: JwtHeader =
            serde_json::from_slice(&header_bytes).map_err(|_| AuthError::Invalid)?;

        // The algorithm is taken from the token, so it must be explicitly allowed
        // by the server configuration.
        if !self
            .jwt_algorithms
            .iter()
            .any(|allowed| allowed == jwt_header.alg.as_str())
        {
            return Err(AuthError::Invalid);
        }

        let signing_input = format!("{}.{}", header, payload);
        let provided = URL_SAFE_NO_PAD
            .decode(signature)
            .map_err(|_| AuthError::Invalid)?;

        let verified = match jwt_header.alg.as_str() {
            "HS256" => {
                let secret = self.jwt_secret.as_ref().ok_or(AuthError::Invalid)?;
                let expected = hmac_sha256(secret.as_bytes(), signing_input.as_bytes());

                expected.len() == provided.len()
                    && bool::from(expected.as_slice().ct_eq(provided.as_slice()))
            }
            "RS256" => self.verify_rsa_signature(
                jwt_header.kid.as_deref(),
                signing_input.as_bytes(),
                &provided,
            ),
            "ES256" => self.verify_ec_signature(
                jwt_header.kid.as_deref(),
                signing_input.as_bytes(),
                &provided,
            ),
            _ => false,
        };

        if !verified {
            return Err(AuthError::Invalid);
        }

        let payload_bytes = URL_SAFE_NO_PAD
            .decode(payload)
            .map_err(|_| AuthError::Invalid)?;

        let claims: Claims =
            serde_json::from_slice(&payload_bytes).map_err(|_| AuthError::Invalid)?;

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_secs())
            .unwrap_or_default();

        if let Some(exp) = claims.exp {
            if now >= exp {
                return Err(AuthError::Expired);
            }
        }

        if let Some(nbf) = claims.nbf {
            if now < nbf {
                return Err(AuthError::Invalid);
            }
        }

        if let Some(issuer) = &self.jwt_issuer {
            if claims.iss.as_deref() != Some(issuer.as_str()) {
                return Err(AuthError::Invalid);
            }
        }

        if let Some(audience) = &self.jwt_audience {
            let matches = claims
                .aud
                .as_ref()
                .map(|values| values.iter().any(|value| value == audience))
                .unwrap_or(false);

            if !matches {
                return Err(AuthError::Invalid);
            }
        }

        Ok(AuthUser {
            name: claims.sub.unwrap_or_default(),
            permissions: claims.permissions.unwrap_or_default(),
            authenticated: true,
        })
    }
}

/**
 * The permissions a route requires.
 */
#[derive(Clone, Debug)]
pub struct RouteAuth {
    /// The user must have **all** of these permissions.
    pub permissions: Vec<String>,
    /// The user must have **at least one** of these permissions.
    pub any_of: Vec<String>,
    /// Additional "at least one" constraints that must all be satisfied.
    pub any_of_groups: Vec<Vec<String>>,
    /// The route can be reached without credentials when the global
    /// authentication layer is enabled. Invalid credentials are still rejected.
    pub public: bool,
    /// Whether the route enforces the CSRF protection on unsafe methods.
    pub csrf: bool,
}

impl Default for RouteAuth {
    fn default() -> Self {
        Self {
            permissions: Vec::new(),
            any_of: Vec::new(),
            any_of_groups: Vec::new(),
            public: false,
            csrf: true,
        }
    }
}

impl RouteAuth {
    /**
     * Checks whether the identity satisfies the requirements of the route.
     */
    pub fn allows(&self, user: &AuthUser) -> bool {
        let granted = |needed: &String| user.permissions.iter().any(|value| value == needed);

        if !self.permissions.iter().all(granted) {
            return false;
        }

        if !self.any_of.is_empty() && !self.any_of.iter().any(granted) {
            return false;
        }

        for group in &self.any_of_groups {
            if !group.is_empty() && !group.iter().any(granted) {
                return false;
            }
        }

        true
    }
}
