// Paper Party — TradeZero REST API models
// Field names and envelopes follow the current official TradeZero documentation:
// https://developer.tradezero.com/docs/documentation/accounts
// https://developer.tradezero.com/docs/documentation/positions
// https://developer.tradezero.com/docs/documentation/trading
// Wire data is treated as untrusted external input; unexpected field types fail deserialization.

use serde::{Deserialize, Serialize};

/// Account row returned by both `GET /v1/api/accounts` (buyingPower) and
/// `GET /v1/api/account/{accountId}` (bp). The environment-agnostic host returns
/// the same schema for paper and live; the key pair selects the environment.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TzAccount {
    pub account: String,
    #[serde(default)]
    pub account_status: String,
    #[serde(default)]
    pub account_type: String,
    #[serde(default)]
    pub available_cash: f64,
    #[serde(default)]
    pub buying_power: Option<f64>,
    #[serde(default)]
    pub bp: Option<f64>,
    #[serde(default)]
    pub equity: f64,
    #[serde(default)]
    pub leverage: f64,
    #[serde(default)]
    pub maintenance_deficit: f64,
    #[serde(default)]
    pub margin_deficit: f64,
    #[serde(default)]
    pub margin_ratio: f64,
    #[serde(default)]
    pub opt_contracts_traded: f64,
    #[serde(default)]
    pub opt_level: Option<f64>,
    #[serde(default)]
    pub option_cash_total_balance: f64,
    #[serde(default)]
    pub option_trading_level: Option<f64>,
    #[serde(default)]
    pub overnight_bp: f64,
    #[serde(default)]
    pub realized: f64,
    #[serde(default)]
    pub shares_traded: f64,
    #[serde(default)]
    pub sod_equity: f64,
    #[serde(default)]
    pub total_commissions: f64,
    #[serde(default)]
    pub total_locate_costs: f64,
    #[serde(default)]
    pub used_leverage: f64,
    #[serde(default)]
    pub available_cash_ems: Option<f64>,
    #[serde(default)]
    pub is_future_account: Option<bool>,
    #[serde(default)]
    pub margin_requirement: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AccountsEnvelope {
    pub accounts: Vec<TzAccount>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TzPosition {
    pub account_id: String,
    #[serde(default)]
    pub position_id: String,
    #[serde(default)]
    pub symbol: String,
    #[serde(default)]
    pub traded_symbol: Option<String>,
    #[serde(default)]
    pub root_symbol: Option<String>,
    #[serde(default)]
    pub security_type: String,
    #[serde(default)]
    pub side: String,
    #[serde(default)]
    pub shares: f64,
    #[serde(default)]
    pub price_avg: f64,
    #[serde(default)]
    pub price_open: f64,
    #[serde(default)]
    pub price_close: f64,
    #[serde(default)]
    pub price_strike: Option<f64>,
    #[serde(default)]
    pub put_call: Option<String>,
    #[serde(default)]
    pub day_overnight: String,
    #[serde(default)]
    pub margin_requirement: f64,
    #[serde(default)]
    pub maintenance_requirement: f64,
    #[serde(default)]
    pub created_date: String,
    #[serde(default)]
    pub updated_date: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PositionsEnvelope {
    pub positions: Vec<TzPosition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TzOrder {
    pub account_id: String,
    #[serde(default)]
    pub client_order_id: String,
    #[serde(default)]
    pub canceled_quantity: f64,
    #[serde(default)]
    pub executed: f64,
    #[serde(default)]
    pub last_price: f64,
    #[serde(default)]
    pub last_quantity: f64,
    #[serde(default)]
    pub last_updated: String,
    #[serde(default)]
    pub leaves_quantity: f64,
    #[serde(default)]
    pub leg_count: f64,
    #[serde(default)]
    pub legs: Option<serde_json::Value>,
    #[serde(default)]
    pub limit_price: f64,
    #[serde(default)]
    pub maintenance_requirement: f64,
    #[serde(default)]
    pub margin_requirement: f64,
    #[serde(default)]
    pub max_display_quantity: f64,
    #[serde(default)]
    pub open_close: String,
    #[serde(default)]
    pub order_quantity: f64,
    #[serde(default)]
    pub order_status: String,
    #[serde(default)]
    pub order_type: String,
    #[serde(default)]
    pub peg_difference: f64,
    #[serde(default)]
    pub peg_offset_type: Option<String>,
    #[serde(default)]
    pub price_avg: f64,
    #[serde(default)]
    pub price_stop: f64,
    #[serde(default)]
    pub route: String,
    #[serde(default)]
    pub security_type: String,
    #[serde(default)]
    pub side: String,
    #[serde(default)]
    pub start_time: String,
    #[serde(default)]
    pub strike_price: f64,
    #[serde(default)]
    pub symbol: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub time_in_force: String,
    #[serde(default)]
    pub traded_symbol: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OrdersEnvelope {
    pub orders: Vec<TzOrder>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TzPnlRow {
    #[serde(default)]
    pub position_id: String,
    #[serde(default)]
    pub symbol: String,
    #[serde(default)]
    pub exposure: f64,
    #[serde(default)]
    pub day_realized_pnl: f64,
    #[serde(default)]
    pub day_unrealized_pnl: f64,
    #[serde(default)]
    pub day_pct_pnl_move: f64,
    #[serde(default)]
    pub realized_pnl: f64,
    #[serde(default)]
    pub unrealized_pnl: f64,
    #[serde(default)]
    pub pct_pnl_move: f64,
}

/// Response of `GET /v1/api/accounts/{accountId}/pnl`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TzPnl {
    #[serde(default)]
    pub account_value: f64,
    #[serde(default)]
    pub allowed_leverage: f64,
    #[serde(default)]
    pub available_cash: f64,
    #[serde(default)]
    pub day_pnl: f64,
    #[serde(default)]
    pub day_realized: f64,
    #[serde(default)]
    pub day_unrealized: f64,
    #[serde(default)]
    pub equity_ratio: f64,
    #[serde(default)]
    pub exposure: f64,
    #[serde(default)]
    pub option_cash_used: f64,
    #[serde(default)]
    pub pnl: Vec<TzPnlRow>,
    #[serde(default)]
    pub shares_traded: f64,
    #[serde(default)]
    pub total_unrealized: f64,
    #[serde(default)]
    pub used_leverage: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TzConnectionSnapshot {
    pub state: String,
    pub message: Option<String>,
    pub account_id: Option<String>,
    pub account_type: Option<String>,
    pub account_status: Option<String>,
    pub paper_verified: bool,
    pub accounts_found: usize,
    pub paper_accounts: usize,
    pub live_accounts: usize,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TzBalance {
    pub account_id: String,
    pub account_status: String,
    pub account_type: String,
    pub account_value: f64,
    pub buying_power: f64,
    pub available_cash: f64,
    pub overnight_bp: f64,
    pub sod_equity: f64,
    pub day_pnl: f64,
    pub day_realized: f64,
    pub day_unrealized: f64,
    pub total_unrealized: f64,
    pub exposure: f64,
    pub used_leverage: f64,
    pub allowed_leverage: f64,
    pub equity_ratio: f64,
    pub shares_traded: f64,
    pub option_cash_used: f64,
    pub margin_deficit: f64,
    pub maintenance_deficit: f64,
    pub margin_ratio: f64,
    pub updated_at: String,
}