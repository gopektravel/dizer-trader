// Paper Party — TradeZero REST client (read-only)
// All authenticated TradeZero HTTP traffic is performed here in the Rust backend so that
// broker secrets never enter the frontend JavaScript bundle. Loads credentials from the
// local environment / .env file (TZ_API_KEY_ID, TZ_API_SECRET, optional TZ_ACCOUNT).
//
// STATUS: IMPLEMENTED AND LOCALLY VALIDATED (cargo check + unit tests) BUT NOT YET TESTED
// AGAINST A REAL TRADEZERO PAPER ACCOUNT. Real TradeZero authentication is deferred; do not
// describe this code as production-ready or claim verified-live integration.

use std::env;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT};
use serde::de::DeserializeOwned;

use super::models::{
    AccountsEnvelope, OrdersEnvelope, PositionsEnvelope, TzAccount, TzOrder, TzPnl, TzPosition,
};

pub const TRADEZERO_BASE_URL: &str = "https://webapi.tradezero.com";
const ENV_KEY_ID: &str = "TZ_API_KEY_ID";
const ENV_SECRET: &str = "TZ_API_SECRET";
const ENV_ACCOUNT: &str = "TZ_ACCOUNT";
const REQUEST_TIMEOUT_SECS: u64 = 15;

#[derive(Debug)]
pub enum TzError {
    MissingCredentials(String),
    RateLimited,
    AuthOrNotFound,
    Api { status: u16, body: String },
    Network(String),
    Timeout,
    Malformed(String),
    NotConnected,
}

impl TzError {
    /// Human-readable, secret-free error message suitable for UI / logs.
    pub fn message(&self) -> String {
        match self {
            TzError::MissingCredentials(m) => m.clone(),
            TzError::RateLimited => {
                "TradeZero API rate limit reached (HTTP 429). Waiting 1-2 seconds before retrying.".to_string()
            }
            TzError::AuthOrNotFound => {
                "TradeZero authentication failed or resource not found (HTTP 404). Invalid API keys \
                 and inaccessible account IDs return an identical 404 to prevent account enumeration. \
                 Check TZ_API_KEY_ID / TZ_API_SECRET / TZ_ACCOUNT."
                    .to_string()
            }
            TzError::Api { status, body } => {
                format!("TradeZero API error (HTTP {status}). Body: {}", sanitize(body))
            }
            TzError::Network(m) => format!("TradeZero network failure: {m}"),
            TzError::Timeout => "TradeZero request timed out (15s).".to_string(),
            TzError::Malformed(m) => format!("TradeZero returned a malformed/unexpected response: {m}"),
            TzError::NotConnected => {
                "Not connected to TradeZero Paper. Connect before requesting broker data.".to_string()
            }
        }
    }
}

fn sanitize(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.len() > 300 {
        format!("{}…", &trimmed[..300])
    } else {
        trimmed.to_string()
    }
}

#[derive(Clone)]
pub struct TradeZeroClient {
    http: reqwest::Client,
    key_id: String,
    secret: String,
}

impl TradeZeroClient {
    /// Builds a client from environment variables. Fails closed when credentials are absent.
    pub fn from_env() -> Result<Self, TzError> {
        let key_id = env::var(ENV_KEY_ID).unwrap_or_default();
        let secret = env::var(ENV_SECRET).unwrap_or_default();
        if key_id.trim().is_empty() || secret.trim().is_empty() {
            return Err(TzError::MissingCredentials(format!(
                "TradeZero credentials are not configured for the backend. \
                 Create a local `.env` in the project root (gitignored) with {ENV_KEY_ID} and \
                 {ENV_SECRET} set. Credentials are read only by the Rust backend."
            )));
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
            .build()
            .map_err(|e| TzError::Network(format!("failed to build HTTP client: {e}")))?;
        Ok(TradeZeroClient { http, key_id, secret })
    }

    pub fn configured_account(&self) -> Option<String> {
        env::var(ENV_ACCOUNT)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    }

    fn auth_headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        let attach = |headers: &mut HeaderMap, name: &str, value: &str| {
            if let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(value),
            ) {
                headers.insert(name, value);
            }
        };
        attach(&mut headers, "TZ-API-KEY-ID", &self.key_id);
        attach(&mut headers, "TZ-API-SECRET-KEY", &self.secret);
        headers
    }

    /// GET and deserialize JSON. Retries once after a short pause on HTTP 429 (per rate-limit guide).
    async fn get_json<T: DeserializeOwned>(&self, path: &str) -> Result<T, TzError> {
        let url = format!("{TRADEZERO_BASE_URL}{path}");
        let mut attempt = 0_u32;
        loop {
            attempt += 1;
            let result = self.http.get(&url).headers(self.auth_headers()).send().await;
            match result {
                Ok(response) => {
                    let status = response.status();
                    if status.is_success() {
                        let bytes = response
                            .bytes()
                            .await
                            .map_err(|e| TzError::Network(format!("failed to read response body: {e}")))?;
                        return serde_json::from_slice(&bytes)
                            .map_err(|e| TzError::Malformed(e.to_string()));
                    }
                    if status.as_u16() == 429 {
                        if attempt >= 3 {
                            return Err(TzError::RateLimited);
                        }
                        tokio::time::sleep(Duration::from_millis(attempt as u64 * 1000)).await;
                        continue;
                    }
                    if status.as_u16() == 404 {
                        return Err(TzError::AuthOrNotFound);
                    }
                    let body = response.text().await.unwrap_or_default();
                    return Err(TzError::Api { status: status.as_u16(), body });
                }
                Err(error) => {
                    if error.is_timeout() {
                        return Err(TzError::Timeout);
                    }
                    if error.is_connect() || error.is_request() {
                        return Err(TzError::Network(error.to_string()));
                    }
                    return Err(TzError::Network(error.to_string()));
                }
            }
        }
    }

    /// `GET /v1/api/accounts` — every account the key pair owns.
    pub async fn list_accounts(&self) -> Result<Vec<TzAccount>, TzError> {
        let envelope: AccountsEnvelope = self.get_json("/v1/api/accounts").await?;
        Ok(envelope.accounts)
    }

    /// `GET /v1/api/account/{accountId}` — single account snapshot.
    pub async fn get_account(&self, account_id: &str) -> Result<TzAccount, TzError> {
        self.get_json(&format!("/v1/api/account/{account_id}")).await
    }

    /// `GET /v1/api/accounts/{accountId}/positions` — open positions.
    pub async fn get_positions(&self, account_id: &str) -> Result<Vec<TzPosition>, TzError> {
        let envelope: PositionsEnvelope = self
            .get_json(&format!("/v1/api/accounts/{account_id}/positions"))
            .await?;
        Ok(envelope.positions)
    }

    /// `GET /v1/api/accounts/{accountId}/orders` — today's orders.
    pub async fn get_orders(&self, account_id: &str) -> Result<Vec<TzOrder>, TzError> {
        let envelope: OrdersEnvelope = self
            .get_json(&format!("/v1/api/accounts/{account_id}/orders"))
            .await?;
        Ok(envelope.orders)
    }

    /// `GET /v1/api/accounts/{accountId}/pnl` — live account values + per-position P&L.
    pub async fn get_pnl(&self, account_id: &str) -> Result<TzPnl, TzError> {
        self.get_json(&format!("/v1/api/accounts/{account_id}/pnl")).await
    }
}

/// Positive Paper verification. Anything other than exactly "Paper" is treated as non-paper
/// (live, margin, cash, or unknown) and is refused by the selection logic.
pub fn is_paper(account_type: &str) -> bool {
    account_type == "Paper"
}

pub enum Selection {
    Selected(String),
    NoAccounts,
    NoPaperAccount { total: usize },
    AmbiguousPaper { accounts: Vec<String> },
    ConfiguredNotFound(String),
    ConfiguredUnsafe(String, String),
}

/// Deterministic, fail-closed account selection.
/// - no accounts returned => NoAccounts
/// - configured TZ_ACCOUNT: must exist and be a positively verified Paper account
/// - no configured id and exactly one Paper account => that account
/// - no Paper accounts at all => NoPaperAccount
/// - multiple Paper accounts without an explicit selection => AmbiguousPaper (require config)
pub fn select_account(accounts: &[TzAccount], configured_id: Option<&str>) -> Selection {
    if accounts.is_empty() {
        return Selection::NoAccounts;
    }
    let paper: Vec<&TzAccount> = accounts.iter().filter(|a| is_paper(&a.account_type)).collect();

    if let Some(configured) = configured_id {
        let needle = configured.trim().to_uppercase();
        match accounts.iter().find(|a| a.account.to_uppercase() == needle) {
            Some(found) if is_paper(&found.account_type) => Selection::Selected(found.account.clone()),
            Some(found) => Selection::ConfiguredUnsafe(configured.to_string(), found.account_type.clone()),
            None => Selection::ConfiguredNotFound(configured.to_string()),
        }
    } else if paper.len() == 1 {
        Selection::Selected(paper[0].account.clone())
    } else if paper.is_empty() {
        Selection::NoPaperAccount { total: accounts.len() }
    } else {
        Selection::AmbiguousPaper {
            accounts: paper.iter().map(|a| a.account.clone()).collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paper_account(id: &str) -> TzAccount {
        let mut a: TzAccount = serde_json::from_value(serde_json::json!({ "account": id })).unwrap();
        a.account_type = "Paper".to_string();
        a
    }

    fn live_account(id: &str) -> TzAccount {
        let mut a: TzAccount = serde_json::from_value(serde_json::json!({ "account": id })).unwrap();
        a.account_type = "Live".to_string();
        a
    }

    #[test]
    fn is_paper_only_matches_exact_value() {
        assert!(is_paper("Paper"));
        assert!(!is_paper("Live"));
        assert!(!is_paper("Margin"));
        assert!(!is_paper(""));
        assert!(!is_paper("paper"));
        assert!(!is_paper("PAPER"));
    }

    #[test]
    fn empty_account_list_is_rejected() {
        assert!(matches!(select_account(&[], None), Selection::NoAccounts));
    }

    #[test]
    fn single_paper_account_is_auto_selected() {
        let accounts = vec![paper_account("TZP12345678")];
        assert!(matches!(
            select_account(&accounts, None),
            Selection::Selected(id) if id == "TZP12345678"
        ));
    }

    #[test]
    fn no_paper_account_fails_closed() {
        let accounts = vec![live_account("TZL00000001"), live_account("TZL00000002")];
        assert!(matches!(
            select_account(&accounts, None),
            Selection::NoPaperAccount { total: 2 }
        ));
    }

    #[test]
    fn mixed_accounts_select_only_the_paper_one() {
        let accounts = vec![live_account("TZL00000001"), paper_account("TZP12345678")];
        assert!(matches!(
            select_account(&accounts, None),
            Selection::Selected(id) if id == "TZP12345678"
        ));
    }

    #[test]
    fn multiple_paper_accounts_require_explicit_selection() {
        let accounts = vec![paper_account("TZP11111"), paper_account("TZP22222")];
        assert!(matches!(
            select_account(&accounts, None),
            Selection::AmbiguousPaper { accounts } if accounts == vec!["TZP11111".to_string(), "TZP22222".to_string()]
        ));
    }

    #[test]
    fn configured_account_must_be_paper_and_exist() {
        let accounts = vec![live_account("TZL00001"), paper_account("TZP12345")];
        assert!(matches!(
            select_account(&accounts, Some("tzp12345")),
            Selection::Selected(ref id) if id == "TZP12345"
        ));
        assert!(matches!(
            select_account(&accounts, Some("TZL00001")),
            Selection::ConfiguredUnsafe(_, ref t) if t == "Live"
        ));
        assert!(matches!(
            select_account(&accounts, Some("TZP99999")),
            Selection::ConfiguredNotFound(ref id) if id == "TZP99999"
        ));
    }
}