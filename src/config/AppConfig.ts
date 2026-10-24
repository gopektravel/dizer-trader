/**
 * Dizer Trader — Application Configuration & Environment Safeguards
 * Strictly enforces PAPER environment rules and prevents accidental live-order routing.
 */

import { Environment } from '../types/trading';
import { RiskParameters } from '../types/risk';
import { EODFlattenConfig } from '../types/orderManagement';

export interface AppConfig {
  app: {
    name: string;
    version: string;
    environment: Environment;
    isLiveAllowed: boolean;
  };
  tradezero: {
    /** Authenticated TradeZero traffic runs in the Rust backend. No secrets live in the frontend. */
    backendManaged: boolean;
    isPaperEndpoint: boolean;
  };
  alpacaData: {
    /** Alpaca traffic runs in the Rust backend. No secrets ever live in the frontend. */
    backendManaged: boolean;
  };
  indicators: {
    rvolBaseline: number;
  };
  risk: RiskParameters;
  eodFlatten: EODFlattenConfig;
}

/**
 * Loads configuration with strict PAPER trading safeguards.
 */
export function loadAppConfig(): AppConfig {
  const env = (import.meta.env.VITE_APP_ENV || 'PAPER').toUpperCase();
  const allowLive = import.meta.env.VITE_ALLOW_LIVE_TRADING === 'true';

  // Safeguard: Under no circumstance does the initial foundation allow LIVE mode
  if (env === 'LIVE' || allowLive) {
    console.warn(
      '[CRITICAL SAFEGUARD] LIVE trading requested but disabled in initial foundation. Coercing environment to PAPER.'
    );
  }

  const enforcedEnvironment: Environment = 'PAPER';
  const enforcedAllowLive = false;

  return {
    app: {
      name: 'Dizer Trader',
      version: '0.1.0',
      environment: enforcedEnvironment,
      isLiveAllowed: enforcedAllowLive,
    },
    tradezero: {
      // Broker credentials are backend-only (Rust reads TZ_API_KEY_ID/TZ_API_SECRET from .env);
      // nothing TradeZero-related is exposed through Vite/import.meta.env.
      backendManaged: true,
      isPaperEndpoint: true,
    },
alpacaData: {
    // Data credentials are backend-only (Rust reads ALPACA_API_KEY / ALPACA_SECRET_KEY
    // from .env); nothing Alpaca-related is exposed through Vite/import.meta.env.
    backendManaged: true,
  },
  indicators: {
    /** Documented expected full-day volume used for RVOL; tune per strategy, never faked. */
    rvolBaseline: Number(import.meta.env.VITE_RVOL_BASELINE) || 5000000,
  },
    risk: {
      defaultOneRAmount: Number(import.meta.env.VITE_RISK_DEFAULT_1R_AMOUNT) || 100.0,
      maxDayLoss: Number(import.meta.env.VITE_RISK_MAX_DAY_LOSS) || 500.0,
      maxPositionValue: 25000.0,
      maxSharesPerOrder: Number(import.meta.env.VITE_RISK_MAX_POSITION_SIZE_SHARES) || 2000,
      allowLiveTrading: false, // Hardcoded false for initial foundation
    },
    eodFlatten: {
      enabled: import.meta.env.VITE_EOD_FLATTEN_ENABLED !== 'false',
      targetTimeEST: import.meta.env.VITE_EOD_FLATTEN_TIME_EST || '15:55',
      cancelOpenOrders: true,
      marketOrderSlippageTolerancePercent: 0.5,
    },
  };
}

export const appConfig = loadAppConfig();
