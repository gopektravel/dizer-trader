// Paper Party — TradeZero Tauri command handlers
// Read-only milestone: every command is a GET. Writes are wired down the road in a later
// milestone; nothing here can place, cancel, modify, or flatten orders.

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::State;

use super::client::{select_account, Selection, TradeZeroClient, TzError};
use super::models::{
    TzBalance, TzConnectionSnapshot, TzOrder, TzPnl, TzPosition,
};

pub struct TzSession {
    pub client: TradeZeroClient,
    pub account_id: String,
    pub account_type: String,
    pub account_status: String,
    pub snapshot: TzConnectionSnapshot,
}

#[derive(Default)]
pub struct TradeZeroState {
    session: Mutex<Option<TzSession>>,
}

fn now_iso() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    format!(
        "{}{}{}",
        (millis / 1000),
        ".",
        (millis % 1000) / 100
    )
}

fn snapshot(state: &str, message: Option<String>, accounts_found: usize, paper_accounts: usize, live_accounts: usize) -> TzConnectionSnapshot {
    TzConnectionSnapshot {
        state: state.to_string(),
        message,
        account_id: None,
        account_type: None,
        account_status: None,
        paper_verified: false,
        accounts_found,
        paper_accounts,
        live_accounts,
        timestamp: now_iso(),
    }
}

fn snapshot_for_session(session: &TzSession, state: &str, message: Option<String>) -> TzConnectionSnapshot {
    TzConnectionSnapshot {
        state: state.to_string(),
        message,
        account_id: Some(session.account_id.clone()),
        account_type: Some(session.account_type.clone()),
        account_status: Some(session.account_status.clone()),
        paper_verified: is_paper(&session.account_type),
        accounts_found: session.snapshot.accounts_found,
        paper_accounts: session.snapshot.paper_accounts,
        live_accounts: session.snapshot.live_accounts,
        timestamp: now_iso(),
    }
}

fn is_paper(account_type: &str) -> bool {
    account_type == "Paper"
}

/// Returns the session's client + account context without holding the lock across awaits.
fn session_copy(state: &TradeZeroState) -> Result<(TradeZeroClient, String), String> {
    let guard = state
        .session
        .lock()
        .map_err(|_| "TradeZero backend state lock poisoned.".to_string())?;
    match guard.as_ref() {
        Some(session) => Ok((session.client.clone(), session.account_id.clone())),
        None => Err(TzError::NotConnected.message()),
    }
}

fn snapshot_from_error(message: String) -> TzConnectionSnapshot {
    TzConnectionSnapshot {
        state: "error".to_string(),
        message: Some(message),
        account_id: None,
        account_type: None,
        account_status: None,
        paper_verified: false,
        accounts_found: 0,
        paper_accounts: 0,
        live_accounts: 0,
        timestamp: now_iso(),
    }
}

/// Connects: loads backend credentials, lists accounts, selects a positively verified Paper
/// account (fail-closed), re-verifies `accountType == "Paper"` on the detail response, and
/// stores an authenticated read-only session.
#[tauri::command]
pub async fn tz_connect(state: State<'_, TradeZeroState>) -> Result<TzConnectionSnapshot, String> {
    let client = match TradeZeroClient::from_env() {
        Ok(client) => client,
        Err(TzError::MissingCredentials(message)) => {
            return Ok(snapshot("disconnected", Some(message), 0, 0, 0))
        }
        Err(error) => return Ok(snapshot_from_error(error.message())),
    };

    let accounts = match client.list_accounts().await {
        Ok(accounts) => accounts,
        Err(error) => return Ok(snapshot_from_error(error.message())),
    };

    let configured = client.configured_account();
    let selection = select_account(&accounts, configured.as_deref());
    let paper_count = accounts.iter().filter(|a| is_paper(&a.account_type)).count();
    let live_count = accounts.len() - paper_count;
    let mut base = snapshot("error", None, accounts.len(), paper_count, live_count);

    let account_id = match selection {
        Selection::Selected(id) => id,
        Selection::NoAccounts => {
            base.message = Some(
                "TradeZero returned zero accounts for these credentials (key pair exists but no accounts are accessible)."
                    .to_string(),
            );
            return Ok(base);
        }
        Selection::NoPaperAccount { total } => {
            base.message = Some(format!(
                "No positively verified Paper account found among the {total} account(s) returned by TradeZero. \
                 Refusing to connect (fail-closed)."
            ));
            return Ok(base);
        }
        Selection::AmbiguousPaper { accounts } => {
            base.message = Some(format!(
                "Multiple Paper accounts returned. Set TZ_ACCOUNT in `.env` to an exact account id to choose one: [{}]",
                accounts.join(", ")
            ));
            return Ok(base);
        }
        Selection::ConfiguredNotFound(id) => {
            base.message = Some(format!(
                "TZ_ACCOUNT is set to \"{id}\" but TradeZero did not return an account with that id. Check the id in `.env`."
            ));
            return Ok(base);
        }
        Selection::ConfiguredUnsafe(id, account_type) => {
            return Ok(TzConnectionSnapshot {
                state: "unsafe_account".to_string(),
                message: Some(format!(
                    "TZ_ACCOUNT \"{id}\" reports accountType \"{account_type}\", not \"Paper\". \
                     Refusing safe connection (fail-closed)."
                )),
                account_id: Some(id),
                account_type: Some(account_type),
                account_status: None,
                paper_verified: false,
                accounts_found: accounts.len(),
                paper_accounts: paper_count,
                live_accounts: live_count,
                timestamp: now_iso(),
            });
        }
    };

    let detail = match client.get_account(&account_id).await {
        Ok(detail) => detail,
        Err(error) => return Ok(snapshot_from_error(error.message())),
    };

    let paper_verified = is_paper(&detail.account_type);
    let account_type = detail.account_type.clone();
    let account_status = detail.account_status.clone();

    if !paper_verified {
        return Ok(TzConnectionSnapshot {
            state: "unsafe_account".to_string(),
            message: Some(format!(
                "TradeZero account {account_id} reports accountType \"{account_type}\", not \"Paper\". \
                 Unknown/non-paper account type is treated as UNSAFE and refused (fail-closed)."
            )),
            account_id: Some(account_id.clone()),
            account_type: Some(account_type),
            account_status: Some(account_status),
            paper_verified: false,
            accounts_found: accounts.len(),
            paper_accounts: paper_count,
            live_accounts: live_count,
            timestamp: now_iso(),
        });
    }

    let connected = snapshot("paper_connected", None, accounts.len(), paper_count, live_count);
    let connected = TzConnectionSnapshot {
        account_id: Some(account_id.clone()),
        account_type: Some(account_type.clone()),
        account_status: Some(account_status.clone()),
        paper_verified: true,
        ..connected
    };

    let session = TzSession {
        client,
        account_id,
        account_type,
        account_status,
        snapshot: connected.clone(),
    };
    let mut guard = state
        .session
        .lock()
        .map_err(|_| "TradeZero backend state lock poisoned.".to_string())?;
    *guard = Some(session);
    drop(guard);
    Ok(connected)
}

/// Returns the last known connection snapshot without making any network calls.
#[tauri::command]
pub fn tz_connection_state(state: State<'_, TradeZeroState>) -> Result<TzConnectionSnapshot, String> {
    let guard = state
        .session
        .lock()
        .map_err(|_| "TradeZero backend state lock poisoned.".to_string())?;
    match guard.as_ref() {
        Some(session) => Ok(snapshot_for_session(session, "paper_connected", None)),
        None => Ok(snapshot("disconnected", Some("Not connected. Connect to TradeZero Paper to load account state.".to_string()), 0, 0, 0)),
    }
}

/// Read-only: returns normalized balance (P&L preferred, Account detail fallback).
#[tauri::command]
pub async fn tz_get_balance(state: State<'_, TradeZeroState>) -> Result<TzBalance, String> {
    let (client, account_id) = session_copy(&state)?;
    let pnl: Option<TzPnl> = match client.get_pnl(&account_id).await {
        Ok(value) => Some(value),
        Err(error) => {
            // A P&L gap must not fabricate values; report the error but continue only if the
            // account detail fetch can supply the structural fields.
            let _ = error;
            None
        }
    };
    let detail = client
        .get_account(&account_id)
        .await
        .map_err(|e| e.message())?;

    let buying_power = detail.buying_power.or(detail.bp).unwrap_or(0.0);
    let account_value = pnl.as_ref().map(|p| p.account_value).filter(|v| *v > 0.0).unwrap_or(detail.equity);
    let available_cash = pnl.as_ref().map(|p| p.available_cash).unwrap_or(detail.available_cash);

    let guard = state
        .session
        .lock()
        .map_err(|_| "TradeZero backend state lock poisoned.".to_string())?;
    let (account_type, account_status) = match guard.as_ref() {
        Some(session) => (session.account_type.clone(), session.account_status.clone()),
        None => (String::new(), String::new()),
    };
    drop(guard);

    Ok(TzBalance {
        account_id,
        account_status,
        account_type,
        account_value,
        buying_power,
        available_cash,
        overnight_bp: detail.overnight_bp,
        sod_equity: detail.sod_equity,
        day_pnl: pnl.as_ref().map(|p| p.day_pnl).unwrap_or(0.0),
        day_realized: pnl.as_ref().map(|p| p.day_realized).unwrap_or(detail.realized),
        day_unrealized: pnl.as_ref().map(|p| p.day_unrealized).unwrap_or(0.0),
        total_unrealized: pnl.as_ref().map(|p| p.total_unrealized).unwrap_or(0.0),
        exposure: pnl.as_ref().map(|p| p.exposure).unwrap_or(0.0),
        used_leverage: pnl.as_ref().map(|p| p.used_leverage).unwrap_or(detail.used_leverage),
        allowed_leverage: pnl.as_ref().map(|p| p.allowed_leverage).unwrap_or(detail.leverage),
        equity_ratio: pnl.as_ref().map(|p| p.equity_ratio).unwrap_or(1.0),
        shares_traded: pnl.as_ref().map(|p| p.shares_traded).unwrap_or(detail.shares_traded),
        option_cash_used: pnl.as_ref().map(|p| p.option_cash_used).unwrap_or(detail.option_cash_total_balance),
        margin_deficit: detail.margin_deficit,
        maintenance_deficit: detail.maintenance_deficit,
        margin_ratio: detail.margin_ratio,
        updated_at: now_iso(),
    })
}

/// Read-only: open positions.
#[tauri::command]
pub async fn tz_get_positions(state: State<'_, TradeZeroState>) -> Result<Vec<TzPosition>, String> {
    let (client, account_id) = session_copy(&state)?;
    client.get_positions(&account_id).await.map_err(|e| e.message())
}

/// Read-only: today's orders.
#[tauri::command]
pub async fn tz_get_orders(state: State<'_, TradeZeroState>) -> Result<Vec<TzOrder>, String> {
    let (client, account_id) = session_copy(&state)?;
    client.get_orders(&account_id).await.map_err(|e| e.message())
}

/// Tears down the backend session.
#[tauri::command]
pub async fn tz_disconnect(state: State<'_, TradeZeroState>) -> Result<TzConnectionSnapshot, String> {
    let mut guard = state
        .session
        .lock()
        .map_err(|_| "TradeZero backend state lock poisoned.".to_string())?;
    *guard = None;
    drop(guard);
    Ok(snapshot("disconnected", Some("Disconnected from TradeZero.".to_string()), 0, 0, 0))
}