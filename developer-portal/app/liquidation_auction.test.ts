import { describe, expect, it, vi } from 'vitest';
import { loadLiquidationAuctionView, type AuctionRecord, type AuctionViewDeps } from './liquidation_auction';

const record: AuctionRecord = { auctionId: 'a1', startPrice: 1_000n, minPriceBps: 5_000, startTime: 1_000, durationSeconds: 100 };
const quote = { auctionId: 'a1', price: '760', observedAt: 1_045 };

const deps = (overrides: Partial<AuctionViewDeps> = {}): AuctionViewDeps => ({
  fetchRecord: async () => record,
  fetchLiveQuote: async () => quote,
  nowSecs: 1_050,
  timeoutMs: 50,
  ...overrides,
});

describe('portal liquidation auction view (#1882)', () => {
  it('shows a fresh live quote with bidding enabled', async () => {
    const onView = vi.fn();
    expect(await loadLiquidationAuctionView('a1', deps({ onView }))).toEqual({
      mode: 'live', auctionId: 'a1', price: 760n, floorPrice: 500n, expired: false, canBid: true, observedAt: 1_045,
    });
    expect(onView).toHaveBeenCalledWith('a1', 'live', undefined);
  });

  it('degrades to a locally computed estimate when the quote fails', async () => {
    const view = await loadLiquidationAuctionView('a1', deps({ fetchLiveQuote: async () => { throw new Error('503'); } }));
    expect(view).toEqual({ mode: 'estimated', auctionId: 'a1', price: 750n, floorPrice: 500n, expired: false, canBid: false, reason: 'QUOTE_FAILED' });
  });

  it('degrades when the quote times out, is stale, malformed or out of bounds', async () => {
    const reasonFor = async (o: Partial<AuctionViewDeps>) => {
      const v = await loadLiquidationAuctionView('a1', deps(o));
      return v.mode === 'live' ? 'live' : v.reason;
    };
    expect(await reasonFor({ fetchLiveQuote: () => new Promise(() => {}) })).toBe('QUOTE_TIMEOUT');
    expect(await reasonFor({ nowSecs: 1_061 })).toBe('QUOTE_STALE');
    expect(await reasonFor({ fetchLiveQuote: async () => ({ ...quote, observedAt: 1_100 }) })).toBe('QUOTE_STALE');
    expect(await reasonFor({ fetchLiveQuote: async () => ({ ...quote, price: '7.6e2' }) })).toBe('QUOTE_MALFORMED');
    expect(await reasonFor({ fetchLiveQuote: async () => ({ ...quote, auctionId: 'a2' }) })).toBe('QUOTE_MALFORMED');
    expect(await reasonFor({ fetchLiveQuote: async () => null as never })).toBe('QUOTE_MALFORMED');
    expect(await reasonFor({ fetchLiveQuote: async () => ({ ...quote, price: '499' }) })).toBe('QUOTE_OUT_OF_BOUNDS');
    expect(await reasonFor({ fetchLiveQuote: async () => ({ ...quote, price: '1001' }) })).toBe('QUOTE_OUT_OF_BOUNDS');
  });

  it('is unavailable when the record cannot be loaded or is invalid', async () => {
    const reasonFor = async (o: Partial<AuctionViewDeps>) => {
      const v = await loadLiquidationAuctionView('a1', deps(o));
      return [v.mode, v.mode === 'live' ? undefined : v.reason];
    };
    expect(await reasonFor({ fetchRecord: async () => { throw new Error('down'); } })).toEqual(['unavailable', 'RECORD_FAILED']);
    expect(await reasonFor({ fetchRecord: () => new Promise(() => {}) })).toEqual(['unavailable', 'RECORD_TIMEOUT']);
    expect(await reasonFor({ fetchRecord: async () => ({ ...record, minPriceBps: 0 }) })).toEqual(['unavailable', 'RECORD_INVALID']);
    expect(await reasonFor({ fetchRecord: async () => ({ ...record, auctionId: 'other' }) })).toEqual(['unavailable', 'RECORD_INVALID']);
    expect(await reasonFor({ nowSecs: -1 })).toEqual(['unavailable', 'RECORD_INVALID']);
  });

  it('disables bidding once the auction has expired', async () => {
    const view = await loadLiquidationAuctionView('a1', deps({ nowSecs: 1_100, fetchLiveQuote: async () => ({ ...quote, price: '500', observedAt: 1_100 }) }));
    expect(view).toMatchObject({ mode: 'live', expired: true, canBid: false, price: 500n });
  });

  it('survives a failing observability sink', async () => {
    const onView = () => {
      throw new Error('sink down');
    };
    expect((await loadLiquidationAuctionView('a1', deps({ onView }))).mode).toBe('live');
  });
});
