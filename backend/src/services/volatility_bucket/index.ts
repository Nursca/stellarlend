/**
 * Volatility bucket with deterministic replay (issue #1881).
 *
 * Classifies an asset into a `VolatilityBucket` (from `../risk`) from a series
 * of price samples. Every step is deterministic so any keeper, auditor or
 * contract adapter can replay the same samples and get the same bucket:
 *
 * 1. Samples are validated, sorted by timestamp and de-duplicated. The same
 *    timestamp with two different prices is refused, never silently resolved.
 * 2. Each step's return is rounded to whole basis points, then the population
 *    standard deviation is taken with BigInt math and an integer square root.
 *    No `Math.log`/`Math.sqrt`, whose rounding is engine-defined.
 * 3. The result carries a SHA-256 digest over the version tag, thresholds and
 *    normalised samples, so a replay can be checked with `verifyVolatilityReplay`.
 */
import { createHash } from 'node:crypto';
import { VolatilityBucket } from '../risk';
import type { VolatilitySample } from '../../lib/volatility_replay';

export { VolatilityBucket } from '../risk';
export type { VolatilitySample } from '../../lib/volatility_replay';

export const VOLATILITY_BUCKET_VERSION = 'stellarlend:volatility-bucket:v1';
export const DEFAULT_MIN_SAMPLES = 3;
export const DEFAULT_MAX_SAMPLES = 256;

/** Realized-volatility cut-offs in bps. A value at or above a cut-off lands in that bucket. */
export interface VolatilityBucketThresholds {
  mediumBps: number;
  highBps: number;
  extremeBps: number;
}

export const DEFAULT_VOLATILITY_THRESHOLDS: Readonly<VolatilityBucketThresholds> = Object.freeze({
  mediumBps: 100,
  highBps: 300,
  extremeBps: 800,
});

export type VolatilityBucketErrorCode =
  | 'INVALID_THRESHOLDS'
  | 'MALFORMED_SAMPLE'
  | 'CONFLICTING_SAMPLE'
  | 'INSUFFICIENT_SAMPLES'
  | 'TOO_MANY_SAMPLES'
  | 'DIGEST_MISMATCH';

export class VolatilityBucketError extends Error {
  constructor(
    readonly code: VolatilityBucketErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VolatilityBucketError';
  }
}

export interface VolatilityBucketResult {
  bucket: VolatilityBucket;
  /** Population standard deviation of per-step returns, in whole bps. */
  realizedVolBps: number;
  sampleCount: number;
  fromTimestamp: number;
  toTimestamp: number;
  /** Hex SHA-256 over version, thresholds and normalised samples. */
  digest: string;
}

export interface VolatilityReplayOptions {
  thresholds?: VolatilityBucketThresholds;
  minSamples?: number;
  maxSamples?: number;
  onReplayed?: (result: VolatilityBucketResult) => void;
  onRejected?: (code: VolatilityBucketErrorCode, message: string) => void;
}

const MAX_THRESHOLD_BPS = 1_000_000;

export function validateThresholds(t: VolatilityBucketThresholds): void {
  const values = [t?.mediumBps, t?.highBps, t?.extremeBps];
  if (!values.every((v) => Number.isInteger(v) && v > 0 && v <= MAX_THRESHOLD_BPS)) {
    throw new VolatilityBucketError('INVALID_THRESHOLDS', `thresholds must be integers in 1..=${MAX_THRESHOLD_BPS}`);
  }
  if (!(t.mediumBps < t.highBps && t.highBps < t.extremeBps)) {
    throw new VolatilityBucketError('INVALID_THRESHOLDS', 'thresholds must be strictly increasing');
  }
}

export function bucketForVolatility(realizedVolBps: number, t: VolatilityBucketThresholds): VolatilityBucket {
  if (realizedVolBps >= t.extremeBps) return VolatilityBucket.EXTREME;
  if (realizedVolBps >= t.highBps) return VolatilityBucket.HIGH;
  if (realizedVolBps >= t.mediumBps) return VolatilityBucket.MEDIUM;
  return VolatilityBucket.LOW;
}

/** Validates, sorts and de-duplicates samples. Throws on malformed or conflicting input. */
export function normalizeSamples(samples: readonly VolatilitySample[], maxSamples = DEFAULT_MAX_SAMPLES): VolatilitySample[] {
  if (!Array.isArray(samples)) throw new VolatilityBucketError('MALFORMED_SAMPLE', 'samples must be an array');
  if (samples.length > maxSamples) {
    throw new VolatilityBucketError('TOO_MANY_SAMPLES', `at most ${maxSamples} samples are accepted`);
  }
  const byTime = new Map<number, number>();
  for (const s of samples) {
    if (
      !s ||
      !Number.isSafeInteger(s.timestamp) ||
      s.timestamp <= 0 ||
      typeof s.price !== 'number' ||
      !Number.isFinite(s.price) ||
      s.price <= 0
    ) {
      throw new VolatilityBucketError('MALFORMED_SAMPLE', 'each sample needs a positive integer timestamp and positive finite price');
    }
    const seen = byTime.get(s.timestamp);
    if (seen !== undefined && seen !== s.price) {
      throw new VolatilityBucketError('CONFLICTING_SAMPLE', `two prices for timestamp ${s.timestamp}`);
    }
    byTime.set(s.timestamp, s.price);
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([timestamp, price]) => ({ timestamp, price }));
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** Population stdev of per-step returns, each rounded to whole bps. */
export function realizedVolatilityBps(sorted: readonly VolatilitySample[]): number {
  const returns: bigint[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1].price;
    returns.push(BigInt(Math.round(((sorted[i].price - prev) * 10_000) / prev)));
  }
  if (returns.length === 0) return 0;
  const n = BigInt(returns.length);
  const sum = returns.reduce((a, b) => a + b, 0n);
  const sumSq = returns.reduce((a, b) => a + b * b, 0n);
  // n^2 * variance = n * sum(x^2) - sum(x)^2, so stdev = isqrt(that) / n.
  return Number(isqrt(n * sumSq - sum * sum) / n);
}

export function replayDigest(sorted: readonly VolatilitySample[], t: VolatilityBucketThresholds): string {
  const canonical = JSON.stringify([
    VOLATILITY_BUCKET_VERSION,
    [t.mediumBps, t.highBps, t.extremeBps],
    sorted.map((s) => [s.timestamp, s.price]),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/** Replays `samples` into a bucket. Same samples, in any order, give the same result and digest. */
export function replayVolatilityBucket(
  samples: readonly VolatilitySample[],
  options: VolatilityReplayOptions = {},
): VolatilityBucketResult {
  try {
    const thresholds = options.thresholds ?? DEFAULT_VOLATILITY_THRESHOLDS;
    validateThresholds(thresholds);
    const minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES;
    const sorted = normalizeSamples(samples, options.maxSamples ?? DEFAULT_MAX_SAMPLES);
    if (sorted.length < Math.max(2, minSamples)) {
      throw new VolatilityBucketError('INSUFFICIENT_SAMPLES', `need at least ${Math.max(2, minSamples)} distinct samples`);
    }
    const realizedVolBps = realizedVolatilityBps(sorted);
    const result: VolatilityBucketResult = {
      bucket: bucketForVolatility(realizedVolBps, thresholds),
      realizedVolBps,
      sampleCount: sorted.length,
      fromTimestamp: sorted[0].timestamp,
      toTimestamp: sorted[sorted.length - 1].timestamp,
      digest: replayDigest(sorted, thresholds),
    };
    safeHook(() => options.onReplayed?.(result));
    return result;
  } catch (error) {
    if (error instanceof VolatilityBucketError) safeHook(() => options.onRejected?.(error.code, error.message));
    throw error;
  }
}

/** Re-runs the replay and throws `DIGEST_MISMATCH` unless it reproduces `expectedDigest`. */
export function verifyVolatilityReplay(
  samples: readonly VolatilitySample[],
  expectedDigest: string,
  options: VolatilityReplayOptions = {},
): VolatilityBucketResult {
  const result = replayVolatilityBucket(samples, { ...options, onReplayed: undefined });
  if (typeof expectedDigest !== 'string' || result.digest !== expectedDigest.toLowerCase()) {
    const error = new VolatilityBucketError('DIGEST_MISMATCH', 'replay does not reproduce the claimed digest');
    safeHook(() => options.onRejected?.(error.code, error.message));
    throw error;
  }
  safeHook(() => options.onReplayed?.(result));
  return result;
}

function safeHook(fn: () => void): void {
  try {
    fn();
  } catch {
    /* observability must never change the outcome */
  }
}
