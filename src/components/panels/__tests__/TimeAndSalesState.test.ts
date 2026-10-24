import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CapabilitySupply } from '../../../types/marketData';
import { TimeAndSalesPanel } from '../TimeAndSalesPanel';

const connectedTrades: CapabilitySupply = {
  capability: 'trades',
  supplier: 'Moomoo/OpenD',
  connected: true,
  quality: 'REALTIME',
  stale: false,
};

describe('T&S contextual empty state', () => {
  it('does not claim indefinite LOADING when the market is closed and there are no prints', () => {
    const html = renderToStaticMarkup(
      React.createElement(TimeAndSalesPanel, {
        symbol: 'SPY',
        loading: true,
        trades: [],
        supplyItem: connectedTrades,
        quote: null,
        marketClosed: true,
      })
    );
    expect(html).toContain('MARKET CLOSED');
    expect(html).toContain('Historical prints are not supplied');
    expect(html).not.toContain('LOADING');
  });
});
