import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_VOLATILITY_THRESHOLDS,
  VolatilityBucket,
  bucketForVolatility,
  realizedVolatilityBps,
  replayVolatilityBucket,
  validateThresholds,
  verifyVolatilityReplay,
  type VolatilitySample,
} from './index';

const series = (prices: number[]): VolatilitySample[] => prices.map((price, i) => ({ timestamp: 1_000 + i * 60, price }));
const calm = series([100, 100.1, 100, 100.1, 100]);
const wild = series([100, 120, 90, 130, 80]);

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return 'OK';
  } catch (error) {
    return (error as { code?: string }).code ?? 'UNKNOWN';
  }
}

describe('volatility bucket replay (#1881)', () => {
  it('buckets calm and wild series', () => {
    const low = replayVolatilityBucket(calm);
    expect(low.bucket).toBe(VolatilityBucket.LOW);
    expect(low.realizedVolBps).toBe(10);
    expect(low).toMatchObject({ sampleCount: 5, fromTimestamp: 1_000, toTimestamp: 1_240 });
    expect(replayVolatilityBucket(wild).bucket).toBe(VolatilityBucket.EXTREME);
  });

  it('maps cut-offs inclusively', () => {
    const t = DEFAULT_VOLATILITY_THRESHOLDS;
    expect(bucketForVolatility(t.mediumBps - 1, t)).toBe(VolatilityBucket.LOW);
    expect(bucketForVolatility(t.mediumBps, t)).toBe(VolatilityBucket.MEDIUM);
    expect(bucketForVolatility(t.highBps, t)).toBe(VolatilityBucket.HIGH);
    expect(bucketForVolatility(t.extremeBps, t)).toBe(VolatilityBucket.EXTREME);
  });

  it('is deterministic regardless of order and exact duplicates', () => {
    const a = replayVolatilityBucket(wild);
    const shuffled = [wild[3], wild[0], wild[4], wild[1], wild[2], wild[0]];
    expect(replayVolatilityBucket(shuffled)).toEqual(a);
    expect(a.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('binds the digest to thresholds and data', () => {
    const base = replayVolatilityBucket(wild).digest;
    expect(replayVolatilityBucket(wild, { thresholds: { mediumBps: 50, highBps: 300, extremeBps: 800 } }).digest).not.toBe(base);
    expect(replayVolatilityBucket(series([100, 120, 90, 130, 81])).digest).not.toBe(base);
  });

  it('computes zero volatility for a flat series', () => {
    expect(realizedVolatilityBps(series([5, 5, 5]))).toBe(0);
  });

  it('refuses malformed, conflicting, too few and too many samples', () => {
    expect(codeOf(() => replayVolatilityBucket([{ timestamp: 1, price: 0 }, ...calm]))).toBe('MALFORMED_SAMPLE');
    expect(codeOf(() => replayVolatilityBucket([{ timestamp: 1.5, price: 1 }, ...calm]))).toBe('MALFORMED_SAMPLE');
    expect(codeOf(() => replayVolatilityBucket([{ timestamp: 1, price: NaN }, ...calm]))).toBe('MALFORMED_SAMPLE');
    expect(codeOf(() => replayVolatilityBucket(null as never))).toBe('MALFORMED_SAMPLE');
    expect(codeOf(() => replayVolatilityBucket([...calm, { timestamp: 1_000, price: 99 }]))).toBe('CONFLICTING_SAMPLE');
    expect(codeOf(() => replayVolatilityBucket(calm.slice(0, 2)))).toBe('INSUFFICIENT_SAMPLES');
    expect(codeOf(() => replayVolatilityBucket(calm, { maxSamples: 4 }))).toBe('TOO_MANY_SAMPLES');
  });

  it('refuses invalid thresholds', () => {
    expect(codeOf(() => validateThresholds({ mediumBps: 300, highBps: 300, extremeBps: 800 }))).toBe('INVALID_THRESHOLDS');
    expect(codeOf(() => validateThresholds({ mediumBps: 0, highBps: 300, extremeBps: 800 }))).toBe('INVALID_THRESHOLDS');
    expect(codeOf(() => validateThresholds({ mediumBps: 1.5, highBps: 300, extremeBps: 800 }))).toBe('INVALID_THRESHOLDS');
  });

  it('verifies a replay digest and rejects a mismatch', () => {
    const { digest } = replayVolatilityBucket(wild);
    expect(verifyVolatilityReplay(wild, digest.toUpperCase()).digest).toBe(digest);
    expect(codeOf(() => verifyVolatilityReplay(calm, digest))).toBe('DIGEST_MISMATCH');
  });

  it('emits observability hooks and isolates hook failures', () => {
    const onReplayed = vi.fn(() => {
      throw new Error('sink down');
    });
    const onRejected = vi.fn();
    expect(replayVolatilityBucket(calm, { onReplayed, onRejected }).bucket).toBe(VolatilityBucket.LOW);
    expect(codeOf(() => replayVolatilityBucket(calm.slice(0, 1), { onRejected }))).toBe('INSUFFICIENT_SAMPLES');
    expect(codeOf(() => verifyVolatilityReplay(calm, 'bad', { onReplayed, onRejected }))).toBe('DIGEST_MISMATCH');
    expect(onReplayed).toHaveBeenCalledTimes(1);
    expect(onRejected.mock.calls.map((c) => c[0])).toEqual(['INSUFFICIENT_SAMPLES', 'DIGEST_MISMATCH']);
  });
});
