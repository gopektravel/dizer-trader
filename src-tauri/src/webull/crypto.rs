// Paper Party — Webull OpenAPI signing primitives.
//
// Webull authenticates every request with HMAC-SHA1 over a canonical string, keyed by
// `<app_secret>&`. The canonical string is URL-encoded before hashing. This module keeps
// the exact `sign()`/canonicalization shape from the repo (which passes Webull's
// published signature vector) but uses the established RustCrypto crates (`sha1`, `hmac`,
// `md-5`, `base64`) for the primitives instead of hand-rolled SHA-1/HMAC/MD5/base64. The
// authoritative published worked example must keep passing byte-for-byte; it is verified
// before any change and used as the regression gate for every OpenAPI auth change.
//
// Reference: https://developer.webull.com/apis/docs/authentication/signature

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use hmac::{Hmac, KeyInit, Mac};
use md5::{Digest as _, Md5};
use sha1::Sha1;

type HmacSha1 = Hmac<Sha1>;

/// Standard base64 (RFC 4648, `+/` alphabet, `=` padding).
pub fn base64_encode(data: &[u8]) -> String {
    BASE64_STANDARD.encode(data)
}

/// RFC 3986 percent-encoding with an empty "safe" set, matching `urllib.parse.quote(s, safe="")`.
pub fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let unreserved =
            b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_' || b == b'~';
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

/// Uppercase-hex MD5 — Webull's `toUpper(MD5(body))`.
pub fn md5_hex_upper(data: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(data);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for byte in digest {
        out.push_str(&format!("{:02X}", byte));
    }
    out
}

/// RFC 2104 HMAC-SHA1, keyed over bytes (the `&` suffix is supplied by the caller).
pub fn hmac_sha1(key: &[u8], message: &[u8]) -> [u8; 20] {
    let mut mac = HmacSha1::new_from_slice(key).expect("HMAC accepts keys of any size");
    mac.update(message);
    let result = mac.finalize().into_bytes();
    let mut out = [0u8; 20];
    out.copy_from_slice(&result);
    out
}

/// Computes the `x-signature` header value for a Webull request.
///
/// `query` values are the raw (decoded) parameter values — never pre-encoded. When a body
/// is present it must be the exact compact JSON string that is sent on the wire.
#[allow(clippy::too_many_arguments)]
pub fn sign(
    path: &str,
    query: &[(String, String)],
    body: Option<&str>,
    app_key: &str,
    app_secret: &str,
    host: &str,
    timestamp: &str,
    nonce: &str,
) -> String {
    let mut params: Vec<(String, String)> = query.to_vec();
    params.push(("x-app-key".to_string(), app_key.to_string()));
    params.push(("x-timestamp".to_string(), timestamp.to_string()));
    params.push(("x-signature-algorithm".to_string(), "HMAC-SHA1".to_string()));
    params.push(("x-signature-version".to_string(), "1.0".to_string()));
    params.push(("x-signature-nonce".to_string(), nonce.to_string()));
    params.push(("host".to_string(), host.to_string()));
    params.sort_by(|a, b| a.0.cmp(&b.0));

    let str1 = params
        .iter()
        .map(|(k, v)| format!("{}={}", k, v))
        .collect::<Vec<_>>()
        .join("&");

    let str3 = match body {
        Some(b) if !b.is_empty() => format!("{}&{}&{}", path, str1, md5_hex_upper(b.as_bytes())),
        _ => format!("{}&{}", path, str1),
    };

    let encoded = percent_encode(&str3);
    let signature = hmac_sha1(format!("{}&", app_secret).as_bytes(), encoded.as_bytes());
    base64_encode(&signature)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn md5_matches_rfc1321_vectors() {
        assert_eq!(md5_hex_upper(b""), "D41D8CD98F00B204E9800998ECF8427E");
        assert_eq!(md5_hex_upper(b"abc"), "900150983CD24FB0D6963F7D28E17F72");
    }

    #[test]
    fn sha1_matches_rfc3174_abc() {
        let digest = {
            use sha1::Digest as _;
            Sha1::digest(b"abc")
        };
        let hex = digest.iter().map(|b| format!("{:02x}", b)).collect::<String>();
        assert_eq!(hex, "a9993e364706816aba3e25717850c26c9cd0d89d");
    }

    #[test]
    fn hmac_sha1_matches_rfc2202_case2() {
        let mac = hmac_sha1(b"Jefe", b"what do ya want for nothing?");
        let hex = mac.iter().map(|b| format!("{:02x}", b)).collect::<String>();
        assert_eq!(hex, "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79");
    }

    #[test]
    fn percent_encode_matches_python_quote() {
        assert_eq!(
            percent_encode("/trade/place_order"),
            "%2Ftrade%2Fplace_order"
        );
        assert_eq!(
            percent_encode("a1=webull&a2=123"),
            "a1%3Dwebull%26a2%3D123"
        );
    }

    #[test]
    fn webull_published_signature_vector() {
        let signature = sign(
            "/trade/place_order",
            &[
                ("a1".to_string(), "webull".to_string()),
                ("a2".to_string(), "123".to_string()),
                ("a3".to_string(), "xxx".to_string()),
                ("q1".to_string(), "yyy".to_string()),
            ],
            Some("{\"k1\":123,\"k2\":\"this is the api request body\",\"k3\":true,\"k4\":{\"foo\":[1,2]}}"),
            "776da210ab4a452795d74e726ebd74b6",
            "0f50a2e853334a9aae1a783bee120c1f",
            "api.webull.com",
            "2022-01-04T03:55:31Z",
            "48ef5afed43d4d91ae514aaeafbc29ba",
        );
        assert_eq!(signature, "kvlS6opdZDhEBo5jq40nHYXaLvM=");
    }
}
