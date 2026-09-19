# Paper Party — Desktop Day-Trading Terminal

> **Notice**: Initial Foundation Phase. Strict **PAPER TRADING** simulation environment. Live execution is disabled by architectural safeguards.

Paper Party is a desktop-first Windows day-trading workstation built specifically for active intraday traders. Inspired by professional execution terminals such as Hammer, Sterling Trader Pro, and DAS Trader, Paper Party is engineered for low latency, high information density, multi-monitor trading setups, and programmatic risk control.

---

## Architecture Overview

The system strictly decouples the UI, execution broker, market data provider, risk validation, and automated order management:

```
┌────────────────────────────────────────────────────────────────────────┐
│                        DESKTOP / UI LAYER                              │
│  React 19 + TypeScript + Vite                                          │
│  Tauri v2 (Windows native WebView2 wrapper -> PaperParty.exe)          │
│  Dual-Screen Ready, Ultra-Dense Dark Theme (#090a0f)                   │
└────────────────────────────────────┬───────────────────────────────────┘
                                     │ (State hooks & controllers)
┌────────────────────────────────────▼───────────────────────────────────┐
│                     TRADING & EXECUTION ENGINE                         │
│  Coordinates order submissions, life-cycle transitions, & broker sync  │
└──────────────┬─────────────────────────┬──────────────────────┬────────┘
               │                         │                      │
┌──────────────▼─────────┐   ┌───────────▼──────────┐   ┌───────▼────────┐
│ ORDER-MANAGEMENT ENGINE│   │     RISK ENGINE      │   │INDICATOR ENGINE│
│ Synthetic OCO brackets │   │ 1R risk-based sizing │   │ Intraday VWAP  │
│ Auto TP (50% scale-out)│   │ Stop-distance shares │   │ RVOL, ATR (14) │
│ EOD Auto-Flatten       │   │ Safeguards: PAPER vs │   │ HOD & LOD tape │
│ Broker reconciliation  │   │ Max daily loss guard │   │ Volume metrics │
└──────────────┬─────────┘   └───────────┬──────────┘   └────────────────┘
               │                         │
┌──────────────▼─────────────────────────▼───────────────────────────────┐
│                           ADAPTER LAYER                                │
│                                                                        │
│  BrokerAdapter                     MarketDataProvider                  │
│  ├─ TradeZeroBrokerAdapter (read)   ├─ AlpacaMarketDataProvider (backend)  │
│  └─ Future: CenterPoint, Alpaca    └─ Future: Consolidator / Level 2   │
└────────────────────────────────────────────────────────────────────────┘
```

---

## Core Principles & Design Decisions

### 1. Broker Authoritative State
Paper Party never assumes that an order is filled merely because it was submitted. The execution broker is the single authoritative source of truth for:
- Orders, execution statuses, and fills
- Account balances and day trading buying power (4:1 margin)
- Open positions and average entry prices

The `ExecutionEngine` and `OrderManagementEngine` process asynchronous `ExecutionReport` and `OrderUpdate` events, safely handling partial fills, rejections, cancellations, duplicate events, and reconnect reconciliation.

### 2. Paper vs. Live Isolation Safeguards
- The initial foundation is hardcoded to `environment = 'PAPER'`.
- Configuration (`AppConfig.ts`) and the `RiskEngine` actively reject live orders.
- The UI displays an unmissable luminous `PAPER TRADING` banner with pulse telemetry.
- Future live trading will require deliberate configuration switches, credential isolation, and independent confirmation safeguards.

### 3. Decoupled Market Data
- **TradeZero** is treated primarily as the execution and routing broker.
- **Market Data** is abstracted through `MarketDataProvider`. Alpaca is provided as the initial streaming feed, but the chart engine, VWAP calculations, and order tickets interact solely with the abstraction.
- A future consolidated professional direct feed or Level 2 depth provider can be plugged in without refactoring the UI or execution logic.

---

## TradeZero Integration Status

> **IMPORTANT**: The TradeZero implementation is IMPLEMENTED AND LOCALLY VALIDATED
> (compiles, unit-tested, read-only by construction), BUT **has NOT yet been tested
> against a real TradeZero Paper account.**

- **Real TradeZero authentication is UNTESTED** (and deliberately postponed). Paper Party is
  developed against Alpaca Paper first to avoid consuming the limited TradeZero Paper testing window.
- Scope of this milestone (read-only):
  - `GET /v1/api/accounts` — list + positive Paper verification
  - `GET /v1/api/account/{id}` — account detail (re-verification)
  - `GET /v1/api/accounts/{id}/positions`
  - `GET /v1/api/accounts/{id}/orders`
  - `GET /v1/api/accounts/{id}/pnl`
  - Base URL: `https://webapi.tradezero.com` (environment chosen by key pair; the environment
    is selected by the key pair, and Paper accounts are additionally verified fail-closed by `accountType == "Paper"`).
- **Read-only**: `submitOrder`, `cancelOrder`, and `modifyOrder` throw `TradeZeroReadOnlyError`.
  There are no POST/PUT/PATCH/DELETE requests anywhere in `src-tauri`. Only the Rust backend
  performs authenticated HTTP; credentials never reach the frontend bundle.
- **Untested-against-live** catches that remain: response deserialization against real Paper
  payloads, live account selection, latency/rate-limit behavior (429 backoff), and any
  environment quirks of `webapi.tradezero.com` from the Windows/Tauri host.
- Do **not** treat this as production-ready or authentication-verified.

---

## Alpaca Market Data Integration Status

> **IMPORTANT**: The Alpaca market data implementation is IMPLEMENTED AND LOCALLY VALIDATED
> (compiles, unit-tested, backend-only credentials), but **has NOT yet been tested against a
> real Alpaca account.** Add `ALPACA_API_KEY` / `ALPACA_SECRET_KEY` to your local `.env` to go live.

- **Market data only** — the Alpaca integration never places, cancels, or modifies orders.
  Execution remains TradeZero's job (read-only this milestone).
- **Backend-only credentials**: the Rust backend (`src-tauri/src/alpaca`) reads
  `ALPACA_API_KEY` / `ALPACA_SECRET_KEY` / `ALPACA_FEED` (default `iex`) from `.env`.
  They never reach the frontend bundle.
- Scope of this milestone:
  - WebSocket streaming (v2/iex): Level 1 quotes, last trade prints, 1-minute bars.
  - 5-minute bars derived deterministically from the same 1-minute stream.
  - REST bootstrap + day snapshot (`dailyBar` / `prevDailyBar`) for day stats.
- Free (Basic) plan caveats surfaced honestly in the UI: IEX-only real-time, ~30 subscribed
  tickers, and historical REST capped at the latest ~15 minutes (charts seed from that window
  and fill forward from live bars). RVOL is only shown when `VITE_RVOL_BASELINE` is configured;
  no metric is ever fabricated.
- **Untested-against-live** catches that remain: real auth handshake, message routing on the
  production endpoint, per-ticker rate limits, and TradingView-style reconnect behavior latency.

---

## Project Structure

```
Paper Party/
├── src-tauri/                       # Native Rust Tauri v2 Backend
│   ├── Cargo.toml                   # Rust crate configuration (package: paper-party)
│   ├── tauri.conf.json              # Window geometry (1440x900), CSP, title
│   ├── build.rs                     # Tauri build script
│   └── src/
│       ├── main.rs                  # Windows desktop executable entry point
│       ├── lib.rs                   # Tauri application setup and plugins
│       ├── tradezero/               # TradeZero broker backend (read-only commands)
│       └── alpaca/                  # Alpaca market data backend (WS stream + REST, no secrets)
│
├── src/                             # Desktop Frontend (React + TypeScript)
│   ├── types/                       # Shared Trading Domain Models
│   │   ├── trading.ts               # Order, Position, AccountBalance, ExecutionReport
│   │   ├── marketData.ts            # CandleBar, Level1Quote, Level2Depth, Timeframe
│   │   ├── risk.ts                  # RiskParameters, SizingCalculation, PreTradeRiskCheck
│   │   ├── orderManagement.ts       # SyntheticOCOBracket, EODFlattenConfig, Reconciliation
│   │   ├── indicators.ts            # VWAPPoint, RVOLPoint, ATRPoint, ActiveTickerStats
│   │   └── index.ts
│   │
│   ├── config/
│   │   └── AppConfig.ts             # Environment loader & paper safeguard enforcement
│   │
│   ├── broker/                      # Broker Adapters
│   │   ├── BrokerAdapter.ts         # Generic broker abstraction interface
│   │   ├── tradezero/
│   │   │   ├── TradeZeroBrokerAdapter.ts # Backend-invoking TradeZero client (read-only)
│   │   │   ├── types.ts             # Backend response mirrors (Rust serde models)
│   │   │   └── mappers.ts           # Backend → domain mappers + read-only guard
│   │   └── index.ts
│   │
│   ├── market-data/                 # Independent Market Data Feeds
│   │   ├── MarketDataProvider.ts    # Generic market data abstraction interface
│   │   ├── alpaca/
│   │   │   ├── AlpacaMarketDataProvider.ts # Alpaca backend client (invoke/events, no secrets)
│   │   │   └── types.ts             # Backend wire mirror (camelCase Rust serde models)
│   │   └── index.ts
│   │
│   ├── engine/                      # Core Trading Engines
│   │   ├── execution/
│   │   │   └── ExecutionEngine.ts   # Order lifecycle, duplicate prevention, broker sync
│   │   ├── order-management/
│   │   │   └── OrderManagementEngine.ts # Synthetic OCO, auto TP 50%, EOD flatten
│   │   ├── risk/
│   │   │   └── RiskEngine.ts        # 1R position sizing, max day loss, paper locks
│   │   ├── indicators/
│   │   │   └── IndicatorEngine.ts   # Pure VWAP, RVOL, ATR, HOD/LOD algorithms
│   │   └── index.ts
│   │
│   ├── persistence/                 # Storage & Audit State
│   │   ├── PersistenceManager.ts    # Settings, workspace layouts, audit event logging
│   │   └── index.ts
│   │
│   ├── components/                  # High-Density UI Components
│   │   ├── layout/
│   │   │   └── TerminalHeader.tsx   # Header, PAPER badge, ticker switcher, clock, status
│   │   ├── panels/
│   │   │   ├── ChartPanel.tsx       # 1m & 5m candlestick charts with stats ribbon
│   │   │   ├── QuotePanel.tsx       # Level 1 Bid/Ask spread and day range meter
│   │   │   ├── OrderEntryPanel.tsx  # Buy/Short, Close 50%, Flatten, 1R calculator
│   │   │   └── PositionsAndOrdersPanel.tsx # Tabbed dock: Positions, Orders, Account, Logs
│   │   └── Terminal.tsx             # Master workstation layout
│   │
│   ├── styles/
│   │   └── terminal.css             # Dark trading terminal CSS (dense monospace layout)
│   ├── App.tsx                      # Root application component
│   └── main.tsx                     # DOM mount point
│
├── .env.example                     # Environment template (NO credentials committed)
├── .gitignore                       # Strict exclusions for .env, target, logs, DBs
├── package.json                     # Scripts, React 19, Vite, Tauri v2 CLI
├── tsconfig.json                    # Strict TypeScript configuration with @/* aliases
└── vite.config.ts                   # Tauri-optimized Vite development server
```

---

## Launch & Development Instructions

### Prerequisites
- **Node.js**: v18+ (tested on v24.20.0)
- **Rust & Cargo**: Rust 1.80+ with MSVC toolchain (`x86_64-pc-windows-msvc`)
- **C++ Build Tools**: Microsoft Visual Studio 2022 C++ Build Tools (`VC.Tools.x86.x64`)
- **WebView2**: Standard Windows 10/11 runtime

### 1. Launching Desktop Application (Tauri Window)
To launch the native Windows desktop terminal window:

```powershell
# Ensure Cargo is in PATH if using a fresh shell session
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

# Start the desktop application
npm run tauri dev
```

### 2. Browser Inspection Mode (Optional)
During UI prototyping or styling inspection, the React shell can be launched directly in a browser:

```powershell
npm run dev
```
Navigate to `http://localhost:1420`.

### 3. Typechecking & Production Build
```powershell
# Run strict TypeScript validation
npm run check

# Build production Vite bundle
npm run build

# Run Rust / Tauri compilation check
cd src-tauri
cargo check
```

---

## Security & Secrets Policy

1. **Never commit `.env` or credentials**: `.env` is ignored by `.gitignore`. Use `.env.example` as a template for local variables.
2. **Safe Storage**: API keys and secrets will eventually be managed securely via Windows Credential Locker / OS-level encrypted storage rather than plain text in the repo.
3. **No Live Money In Foundation**: Live money trading is prohibited in this milestone.
