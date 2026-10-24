// Paper Party — Alpaca Market Data HTTP client (REST).
//
// Read-only market-data GETs only: historical bars and snapshots. Authentication is the
// Trading API header pair (APCA-API-KEY-ID / APCA-API-SECRET-KEY). Credentials are read
// from the backend environment (ALPACA_API_KEY / ALPACA_SECRET_KEY) — never from the
// frontend, and never logged.

use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use std::sync::atomic::{AtomicBool, Ordering};

use super::models::{BarsResponse, SnapshotResponse};

#[derive(Debug)]
pub struct AlpacaError(pub String);

impl AlpacaError {
    pub fn message(&self) -> String {
        self.0.clone()
    }
}

impl std::fmt::Display for AlpacaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for AlpacaError {}

#[derive(Debug, Clone)]
pub struct AlpacaCredentials {
    pub key_id: String,
    pub secret_key: String,
}

#[derive(Debug)]
pub struct AlpacaClient {
    pub http: reqwest::Client,
    pub base_url: String,
    pub feed: String,
    pub credentials: AlpacaCredentials,
}

/// Maximum number of pagination pages requested per bars call (histories can be long).
const MAX_PAGES_PER_BARS_CALL: u32 = 8;
/** Process-wide one-shot guard: a burst may generate many failures, but only the first is captured. */
static ALPACA_HTTP_FAILURE_CAPTURED: AtomicBool = AtomicBool::new(false);

impl AlpacaClient {
    /// Builds a client from the backend environment. Mirrors the TradeZero pattern:
    /// credentials must live in the process environment / `.env`, never in the bundle.
    pub fn from_env() -> Result<Self, AlpacaError> {
        let key_id = std::env::var("ALPACA_API_KEY")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let secret_key = std::env::var("ALPACA_SECRET_KEY")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let (Some(key_id), Some(secret_key)) = (key_id, secret_key) else {
            return Err(AlpacaError(
                "ALPACA_API_KEY / ALPACA_SECRET_KEY are not set in the backend environment. \
                 Add them to your local `.env` file (project root) and restart the app. \
                 Credentials are read by the Rust backend only — never place them in the frontend."
                    .to_string(),
            ));
        };

        let feed = std::env::var("ALPACA_FEED")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "iex".to_string());

        let base_url = std::env::var("ALPACA_DATA_BASE_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "https://data.alpaca.markets".to_string());

        Ok(AlpacaClient {
            http: reqwest::Client::new(),
            base_url,
            feed,
            credentials: AlpacaCredentials { key_id, secret_key },
        })
    }

    /// Writes ONE bounded, secret-redacted line for the process's first FAILED HTTP exchange.
    ///
    /// This exists so the next real Alpaca failure can be classified from evidence
    /// (status / content-type / body shape) instead of guessed at. It deliberately:
    ///  - writes only on failure, never on success;
    ///  - is guarded process-wide, so a burst can never emit more than one capture;
    ///  - never records request headers, which carry the API key pair;
    ///  - redacts the configured key id / secret if the server ever echoes them back;
    ///  - truncates the body to `ALPACA_DIAG_BODY_LIMIT` bytes.
    fn log_http_failure(
        &self,
        kind: &str,
        path: &str,
        params: &[(&str, &str)],
        status: reqwest::StatusCode,
        content_type: &str,
        rate_headers: &str,
        body: &str,
        err: &str,
    ) {
        use std::io::Write;

        const ALPACA_DIAG_BODY_LIMIT: usize = 400;

        if ALPACA_HTTP_FAILURE_CAPTURED.swap(true, Ordering::AcqRel) {
            return;
        }

        let safe_params: Vec<String> = params
            .iter()
            .filter(|(key, _)| {
                matches!(
                    *key,
                    "timeframe" | "start" | "end" | "limit" | "feed" | "page_token" | "symbols"
                )
            })
            .map(|(key, value)| {
                // Pagination tokens are opaque cursors; never persist them.
                let value = if *key == "page_token" {
                    "<redacted>"
                } else {
                    value
                };
                format!("{key}={value}")
            })
            .collect();

        let mut body = body.replace(['\r', '\n'], " ");
        for secret in [&self.credentials.key_id, &self.credentials.secret_key] {
            if secret.len() >= 8 {
                body = body.replace(secret.as_str(), "<redacted>");
            }
        }
        if body.len() > ALPACA_DIAG_BODY_LIMIT {
            body.truncate(ALPACA_DIAG_BODY_LIMIT);
            body.push_str("...[truncated]");
        }

        let line = format!(
            "ts={} kind={kind} status={status} ct={ct} rate=[{rate}] endpoint={path} params=[{params}] body_len={len} err={err} body={body}\n",
            chrono::Utc::now().to_rfc3339(),
            ct = if content_type.is_empty() { "<none>" } else { content_type },
            rate = if rate_headers.is_empty() { "<none>" } else { rate_headers },
            params = safe_params.join(" "),
            len = body.len(),
            err = err.replace(['\r', '\n'], " "),
        );

        let path = std::env::temp_dir().join("dizer-trader-alpaca-http-diag.log");
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = file.write_all(line.as_bytes());
        }
        eprintln!("[alpaca-http-diag] {}", line.trim_end());
    }

    async fn get<T: DeserializeOwned>(
        &self,
        path: &str,
        params: &[(&str, &str)],
    ) -> Result<T, AlpacaError> {
        let url = format!("{}/{}", self.base_url.trim_end_matches('/'), path);
        let mut request = self
            .http
            .get(&url)
            .header("APCA-API-KEY-ID", &self.credentials.key_id)
            .header("APCA-API-SECRET-KEY", &self.credentials.secret_key);
        for (key, value) in params {
            request = request.query(&[(key, value)]);
        }
        let response = request
            .send()
            .await
            .map_err(|e| AlpacaError(format!("Alpaca market data request failed: {e}")))?;

        let status = response.status();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string();
        // Alpaca documents rate-limit state in response headers. Capture only these
        // non-secret values so a future 429/rate-limit diagnosis has direct evidence.
        let rate_headers = [
            "x-ratelimit-limit",
            "x-ratelimit-remaining",
            "x-ratelimit-reset",
        ]
        .iter()
        .filter_map(|name| {
            response
                .headers()
                .get(*name)
                .and_then(|value| value.to_str().ok())
                .map(|value| format!("{name}={value}"))
        })
        .collect::<Vec<_>>()
        .join(" ");

        if !status.is_success() {
            let body = response
                .text()
                .await
                .unwrap_or_else(|_| String::from("<unreadable body>"));
            self.log_http_failure(
                "http_status",
                path,
                params,
                status,
                &content_type,
                &rate_headers,
                &body,
                "",
            );
            return Err(map_http_error(status, &body));
        }

        // Read the body as text first so a decode failure can be attributed to the
        // actual wire payload (and its Content-Type) instead of guessing.
        let text = response
            .text()
            .await
            .map_err(|e| AlpacaError(format!("Invalid JSON from Alpaca market data: {e}")))?;
        serde_json::from_str::<T>(&text).map_err(|e| {
            self.log_http_failure(
                "json_decode",
                path,
                params,
                status,
                &content_type,
                &rate_headers,
                &text,
                &e.to_string(),
            );
            AlpacaError(format!("Invalid JSON from Alpaca market data: {e}"))
        })
    }

    /// Generic authenticated GET returning raw JSON text (used for near-empty pages / debugging).
    #[allow(dead_code)]
    async fn get_text(&self, path: &str, params: &[(&str, &str)]) -> Result<String, AlpacaError> {
        let url = format!("{}/{}", self.base_url.trim_end_matches('/'), path);
        let mut request = self
            .http
            .get(&url)
            .header("APCA-API-KEY-ID", &self.credentials.key_id)
            .header("APCA-API-SECRET-KEY", &self.credentials.secret_key);
        for (key, value) in params {
            request = request.query(&[(key, value)]);
        }
        let response = request
            .send()
            .await
            .map_err(|e| AlpacaError(format!("Request failed: {e}")))?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(map_http_error(status, &body));
        }
        response
            .text()
            .await
            .map_err(|e| AlpacaError(format!("Read failed: {e}")))
    }

    /// Historical bars for a single symbol. `timeframe` is an Alpaca value ("1Min", "5Min").
    /// `adjustment=raw` keeps streamed minute bars and REST history comparable (no split math).
    pub async fn get_bars(
        &self,
        symbol: &str,
        timeframe: &str,
        start_iso: &str,
        end_iso: &str,
        limit: u32,
    ) -> Result<Vec<super::models::RestBar>, AlpacaError> {
        let mut all: Vec<super::models::RestBar> = Vec::new();
        let mut next_page_token: Option<String> = None;
        let mut pages: u32 = 0;

        loop {
            let built_limit = limit.to_string();
            let mut params: Vec<(&str, &str)> = vec![
                ("timeframe", timeframe),
                ("start", start_iso),
                ("end", end_iso),
                ("limit", &built_limit),
                ("adjustment", "raw"),
                ("sort", "asc"),
                ("feed", &self.feed),
            ];
            if let Some(token) = next_page_token.as_deref() {
                params.push(("page_token", token));
            }

            let response: BarsResponse = self
                .get(&format!("v2/stocks/{symbol}/bars"), &params)
                .await?;

            let count = response.bars.len();
            all.extend(response.bars);
            pages += 1;
            next_page_token = response.next_page_token.filter(|t| !t.trim().is_empty());

            let enough =
                all.len() as u32 >= limit || count == 0 || pages >= MAX_PAGES_PER_BARS_CALL;
            if enough || next_page_token.is_none() {
                break;
            }
        }

        if all.len() as u32 > limit {
            all.truncate(limit as usize);
        }
        sort_bars(&mut all);
        Ok(all)
    }

    /// Latest quote/trade/minute/daily bars for one symbol. On the free IEX plan this is
    /// the correct way to seed Level 1 day stats (open, high, low, volume, prev close).
    pub async fn get_snapshot(&self, symbol: &str) -> Result<SnapshotResponse, AlpacaError> {
        let feed = self.feed.as_str();
        self.get(&format!("v2/stocks/{symbol}/snapshot"), &[("feed", feed)])
            .await
    }
}

fn parse_ts(value: &str) -> i64 {
    super::models::parse_rfc3339_ms(value).unwrap_or(i64::MAX)
}

/// Chronological sort; unparseable timestamps sink to the end rather than corrupting order.
pub(crate) fn sort_bars(bars: &mut Vec<super::models::RestBar>) {
    bars.sort_by_key(|b| parse_ts(&b.timestamp));
}

/// Maps HTTP failures to actionable errors without echoing credentials.
/// Basic-plan pitfalls we surface explicitly:
/// - 429 = historical API rate limit (200/min on the free plan)
/// - 403/422 = entitlement ("subscription does not permit querying recent SIP data" etc.)
fn map_http_error(status: StatusCode, body: &str) -> AlpacaError {
    let message = extract_error_message(body);
    match status {
        StatusCode::UNAUTHORIZED => AlpacaError(format!(
            "Alpaca rejected the market-data credentials (401). {message}"
        )),
        StatusCode::FORBIDDEN | StatusCode::UNPROCESSABLE_ENTITY => AlpacaError(format!(
            "Alpaca data entitlement error ({}). This is expected on the free plan for \
             unsupported feeds or plan restrictions. {message}",
            status.as_u16()
        )),
        StatusCode::TOO_MANY_REQUESTS => AlpacaError(format!(
            "Alpaca historical API rate limit reached ({}) — the free plan allows 200 calls/minute. {message}",
            status.as_u16()
        )),
        StatusCode::NOT_FOUND => AlpacaError(format!(
            "Alpaca returned 404 for this symbol/endpoint: {message}"
        )),
        _ => AlpacaError(format!("Alpaca REST error {}: {message}", status.as_u16())),
    }
}

/// Best-effort extraction of the Alpaca error body's human-readable message.
/// Never includes request auth material.
fn extract_error_message(body: &str) -> String {
    let clean = body.trim();
    if clean.is_empty() {
        return "no message".to_string();
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(clean) {
        if let Some(message) = value.get("message").and_then(|m| m.as_str()) {
            return message.to_string();
        }
        if let Some(code) = value.get("code").and_then(|c| c.as_str()) {
            return code.to_string();
        }
    }
    clean.chars().take(300).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_message_extraction_handles_plain_and_json() {
        assert_eq!(extract_error_message(""), "no message");
        assert!(extract_error_message("boom").contains("boom"));
        let json = r#"{"code":42210000,"message":"subscription does not permit querying recent SIP data"}"#;
        assert_eq!(
            extract_error_message(json),
            "subscription does not permit querying recent SIP data"
        );
    }

    #[test]
    fn http_status_mapping_is_explicit() {
        let e = map_http_error(StatusCode::FORBIDDEN, r#"{"message":"nope"}"#);
        assert!(e.message().contains("entitlement"));
        let rate = map_http_error(StatusCode::TOO_MANY_REQUESTS, "");
        assert!(rate.message().contains("rate limit"));
        let auth = map_http_error(StatusCode::UNAUTHORIZED, "");
        assert!(auth.message().contains("401"));
    }

    #[test]
    fn bars_sort_uses_parsed_timestamps() {
        let mut bars = vec![
            super::super::models::RestBar {
                open: 1.0,
                high: 2.0,
                low: 0.5,
                close: 1.5,
                volume: 10,
                trade_count: Some(2),
                vwap: Some(1.2),
                timestamp: "2024-01-02T14:31:00Z".into(),
            },
            super::super::models::RestBar {
                open: 1.0,
                high: 2.0,
                low: 0.5,
                close: 1.5,
                volume: 10,
                trade_count: Some(2),
                vwap: Some(1.2),
                timestamp: "badts".into(),
            },
            super::super::models::RestBar {
                open: 1.0,
                high: 2.0,
                low: 0.5,
                close: 1.5,
                volume: 10,
                trade_count: Some(2),
                vwap: Some(1.2),
                timestamp: "2024-01-02T14:30:00Z".into(),
            },
        ];
        super::sort_bars(&mut bars);
        assert_eq!(bars[0].timestamp, "2024-01-02T14:30:00Z");
        // The unparseable entry sinks to the end instead of breaking the sort.
        assert_eq!(bars[2].timestamp, "badts");
    }
}
