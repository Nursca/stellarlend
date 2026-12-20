import { describe, expect, it, vi } from 'vitest';
import { replayVolatilityBucket, VolatilityBucket } from '../../../backend/src/services/volatility_bucket';
import { VolatilityThresholdRegistry } from '../../governance/volatility_bucket';
import { applyVolatilityPremium, SelfServeVolatilityQuoter } from './index';

const series = (prices: number[]) => prices.map((price, i) => ({ timestamp: 1_000 + i * 60, price }));
const calm = series([100, 100.1, 100, 100.1, 100]);
const wild = series([100, 120, 90, 130, 80]);
const registry = () => new VolatilityThresholdRegistry({ governors: ['gov'], activationDelaySecs: 10 });
const request = (samples = calm) => ({ requester: 'app-1', asset: 'XLM', samples, baseRateBps: 400 });

describe('self-serve volatility quotes (#1883)', () => {
  it('quotes bucket, premium and a replayable digest', () => {
    const onQuote = vi.fn();
    const quoter = new SelfServeVolatilityQuoter({ registry: registry(), onQuote });
    const result = quoter.quote(request(wild), 5_000);
    expect(result).toEqual({
      ok: true,
      quote: expect.objectContaining({ asset: 'XLM', bucket: VolatilityBucket.EXTREME, premiumBps: 800, borrowRateBps: 1_200, quotedAt: 5_000 }),
    });
    if (result.ok) expect(result.quote.digest).toBe(replayVolatilityBucket(wild).digest);
    expect(onQuote).toHaveBeenCalledWith('XLM', 'quoted:EXTREME');
  });

  it('uses the thresholds governance has activated at quote time', () => {
    const reg = registry();
    const quoter = new SelfServeVolatilityQuoter({ registry: reg, quotesPerWindow: 10 });
    const medium = series([100, 100.6, 100, 100.6, 100]); // ~60 bps
    expect(quoter.quote(request(medium), 0)).toMatchObject({ quote: { bucket: VolatilityBucket.LOW } });
    reg.propose('gov', { mediumBps: 50, highBps: 300, extremeBps: 800 }, 0);
    expect(quoter.quote(request(medium), 9)).toMatchObject({ quote: { bucket: VolatilityBucket.LOW } });
    expect(quoter.quote(request(medium), 10)).toMatchObject({ quote: { bucket: VolatilityBucket.MEDIUM, premiumBps: 100 } });
  });

  it('caps the borrow rate', () => {
    expect(applyVolatilityPremium(9_900, VolatilityBucket.EXTREME)).toBe(10_000);
    expect(applyVolatilityPremium(400, VolatilityBucket.LOW)).toBe(400);
  });

  it('rate limits each requester per window', () => {
    const quoter = new SelfServeVolatilityQuoter({ registry: registry(), quotesPerWindow: 2, windowSecs: 60 });
    expect(quoter.quote(request(), 100).ok).toBe(true);
    expect(quoter.quote(request(), 120).ok).toBe(true);
    expect(quoter.quote(request(), 130)).toEqual({ ok: false, reason: 'RATE_LIMITED' });
    expect(quoter.quote({ ...request(), requester: 'app-2' }, 130).ok).toBe(true);
    expect(quoter.quote(request(), 160).ok).toBe(true);
  });

  it('returns typed refusals for bad requests and bad samples', () => {
    const onQuote = vi.fn(() => {
      throw new Error('sink down');
    });
    const quoter = new SelfServeVolatilityQuoter({ registry: registry(), onQuote });
    expect(quoter.quote({ ...request(), asset: 'bad asset!' }, 1)).toEqual({ ok: false, reason: 'MALFORMED_REQUEST' });
    expect(quoter.quote({ ...request(), baseRateBps: 20_000 }, 1)).toEqual({ ok: false, reason: 'MALFORMED_REQUEST' });
    expect(quoter.quote({ ...request(), requester: '' }, 1)).toEqual({ ok: false, reason: 'MALFORMED_REQUEST' });
    expect(quoter.quote(null as never, 1)).toEqual({ ok: false, reason: 'MALFORMED_REQUEST' });
    expect(quoter.quote(request(calm.slice(0, 2)), 1)).toEqual({ ok: false, reason: 'INSUFFICIENT_SAMPLES' });
    expect(quoter.quote(request([...calm, { timestamp: 1_000, price: 1 }]), 1)).toEqual({ ok: false, reason: 'CONFLICTING_SAMPLE' });
  });
});
