import { describe, expect, it, vi } from 'vitest';
import { replayVolatilityBucket, VolatilityBucket } from '../../backend/src/services/volatility_bucket';
import { LIQUIDATION_PARAMS_BY_BUCKET, liquidationParamsForReplay } from './volatility_bucket';

const series = (prices: number[]) => prices.map((price, i) => ({ timestamp: 1_000 + i * 60, price }));
const calm = series([100, 100.1, 100, 100.1, 100]);
const wild = series([100, 120, 90, 130, 80]);

describe('liquidation volatility bucket (#1881)', () => {
  it('returns parameters for a verified replay', () => {
    const audit = vi.fn();
    const result = liquidationParamsForReplay(wild, replayVolatilityBucket(wild).digest, { audit });
    expect(result).toMatchObject({ ok: true, params: LIQUIDATION_PARAMS_BY_BUCKET[VolatilityBucket.EXTREME] });
    expect(audit).toHaveBeenCalledWith('accepted:EXTREME');
  });

  it('refuses a digest claimed for different data', () => {
    const audit = vi.fn();
    expect(liquidationParamsForReplay(wild, replayVolatilityBucket(calm).digest, { audit })).toEqual({ ok: false, reason: 'DIGEST_MISMATCH' });
    expect(audit).toHaveBeenCalledWith('rejected:DIGEST_MISMATCH');
  });

  it('refuses malformed samples without throwing and survives a failing audit sink', () => {
    const audit = () => {
      throw new Error('down');
    };
    expect(liquidationParamsForReplay([{ timestamp: 1, price: -1 }], 'x', { audit })).toEqual({ ok: false, reason: 'MALFORMED_SAMPLE' });
  });

  it('keeps parameters monotonic as volatility rises', () => {
    const order = [VolatilityBucket.LOW, VolatilityBucket.MEDIUM, VolatilityBucket.HIGH, VolatilityBucket.EXTREME];
    for (let i = 1; i < order.length; i++) {
      const prev = LIQUIDATION_PARAMS_BY_BUCKET[order[i - 1]];
      const next = LIQUIDATION_PARAMS_BY_BUCKET[order[i]];
      expect(next.closeFactorBps).toBeGreaterThanOrEqual(prev.closeFactorBps);
      expect(next.liquidationBonusBps).toBeGreaterThan(prev.liquidationBonusBps);
    }
  });

  it('returns a copy so callers cannot mutate the table', () => {
    const result = liquidationParamsForReplay(calm, replayVolatilityBucket(calm).digest);
    if (!result.ok) throw new Error('expected ok');
    result.params.closeFactorBps = 1;
    expect(LIQUIDATION_PARAMS_BY_BUCKET[VolatilityBucket.LOW].closeFactorBps).toBe(5_000);
  });
});
