/**
 * Paper Party — Application Configuration & Environment Safeguards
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
    baseUrl: string;
    apiKey: string;
    apiSecret: string;
    accountId: string;
    isPaperEndpoint: boolean;
  };
  alpacaData: {
    streamUrl: string;
    baseUrl: string;
    keyId: string;
    secretKey: string;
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
      name: 'Paper Party',
      version: '0.1.0',
      environment: enforcedEnvironment,
      isLiveAllowed: enforcedAllowLive,
    },
    tradezero: {
      baseUrl: import.meta.env.VITE_TRADEZERO_PAPER_BASE_URL || 'https://paper-api.tradezero.co',
      apiKey: import.meta.env.VITE_TRADEZERO_PAPER_API_KEY || '',
      apiSecret: import.meta.env.VITE_TRADEZERO_PAPER_API_SECRET || '',
      accountId: import.meta.env.VITE_TRADEZERO_PAPER_ACCOUNT_ID || '',
      isPaperEndpoint: true,
    },
    alpacaData: {
      streamUrl:
        import.meta.env.VITE_ALPACA_DATA_STREAM_URL || 'wss://stream.data.alpaca.markets/v2/iex',
      baseUrl: import.meta.env.VITE_ALPACA_DATA_BASE_URL || 'https://data.alpaca.markets',
      keyId: import.meta.env.VITE_ALPACA_DATA_API_KEY_ID || '',
      secretKey: import.meta.env.VITE_ALPACA_DATA_API_SECRET_KEY || '',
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
