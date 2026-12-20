/**
 * Self-serve volatility bucket quotes for the rate model (issue #1883).
 *
 * Integrators can classify an asset and see the borrow-rate premium it would
 * carry without waiting on an operator. The flow is safe to expose:
 *
 * - Thresholds come from the governance registry, never from the caller.
 * - The replay is deterministic (`replayVolatilityBucket`), and the quote
 *   carries its digest so anyone can re-derive it.
 * - Each requester gets a fixed number of quotes per window.
 * - Bad input yields a typed refusal instead of an exception.
 */
import {
  replayVolatilityBucket,
  VolatilityBucket,
  VolatilityBucketError,
  type VolatilityBucketErrorCode,
  type VolatilitySample,
} from '../../../backend/src/services/volatility_bucket';
import type { VolatilityThresholdRegistry } from '../../governance/volatility_bucket';

export const RATE_PREMIUM_BPS: Readonly<Record<VolatilityBucket, number>> = Object.freeze({
  [VolatilityBucket.LOW]: 0,
  [VolatilityBucket.MEDIUM]: 100,
  [VolatilityBucket.HIGH]: 300,
  [VolatilityBucket.EXTREME]: 800,
});

export const DEFAULT_MAX_RATE_BPS = 10_000;
export const DEFAULT_QUOTES_PER_WINDOW = 30;
export const DEFAULT_WINDOW_SECS = 60;

export interface SelfServeQuoteRequest {
  requester: string;
  asset: string;
  samples: readonly VolatilitySample[];
  /** Base borrow rate before the premium, in bps. */
  baseRateBps: number;
}

export interface SelfServeQuote {
  asset: string;
  bucket: VolatilityBucket;
  realizedVolBps: number;
  premiumBps: number;
  /** min(base + premium, maxRateBps). */
  borrowRateBps: number;
  digest: string;
  quotedAt: number;
}

export type SelfServeRefusal = 'MALFORMED_REQUEST' | 'RATE_LIMITED' | VolatilityBucketErrorCode;

export type SelfServeQuoteResult = { ok: true; quote: SelfServeQuote } | { ok: false; reason: SelfServeRefusal };

export interface SelfServeOptions {
  registry: VolatilityThresholdRegistry;
  maxRateBps?: number;
  quotesPerWindow?: number;
  windowSecs?: number;
  maxSamples?: number;
  onQuote?: (asset: string, outcome: string) => void;
}

/** Adds the premium to a base rate, capped at `maxRateBps`. */
export function applyVolatilityPremium(baseRateBps: number, bucket: VolatilityBucket, maxRateBps = DEFAULT_MAX_RATE_BPS): number {
  return Math.min(baseRateBps + RATE_PREMIUM_BPS[bucket], maxRateBps);
}

export class SelfServeVolatilityQuoter {
  private readonly usage = new Map<string, { windowStart: number; count: number }>();

  constructor(private readonly options: SelfServeOptions) {}

  quote(request: SelfServeQuoteRequest, nowSecs: number): SelfServeQuoteResult {
    const result = this.evaluate(request, nowSecs);
    try {
      this.options.onQuote?.(String(request?.asset), result.ok ? `quoted:${result.quote.bucket}` : result.reason);
    } catch {
      /* sink isolation */
    }
    return result;
  }

  private evaluate(request: SelfServeQuoteRequest, nowSecs: number): SelfServeQuoteResult {
    const maxRateBps = this.options.maxRateBps ?? DEFAULT_MAX_RATE_BPS;
    if (
      !request ||
      typeof request.requester !== 'string' ||
      request.requester.length === 0 ||
      typeof request.asset !== 'string' ||
      !/^[A-Za-z0-9:_-]{1,64}$/.test(request.asset) ||
      !Number.isInteger(request.baseRateBps) ||
      request.baseRateBps < 0 ||
      request.baseRateBps > maxRateBps ||
      !Number.isSafeInteger(nowSecs) ||
      nowSecs < 0
    ) {
      return { ok: false, reason: 'MALFORMED_REQUEST' };
    }
    if (!this.consume(request.requester, nowSecs)) return { ok: false, reason: 'RATE_LIMITED' };
    try {
      const replay = replayVolatilityBucket(request.samples, {
        thresholds: this.options.registry.activeAt(nowSecs),
        maxSamples: this.options.maxSamples,
      });
      return {
        ok: true,
        quote: {
          asset: request.asset,
          bucket: replay.bucket,
          realizedVolBps: replay.realizedVolBps,
          premiumBps: RATE_PREMIUM_BPS[replay.bucket],
          borrowRateBps: applyVolatilityPremium(request.baseRateBps, replay.bucket, maxRateBps),
          digest: replay.digest,
          quotedAt: nowSecs,
        },
      };
    } catch (error) {
      if (error instanceof VolatilityBucketError) return { ok: false, reason: error.code };
      throw error;
    }
  }

  private consume(requester: string, nowSecs: number): boolean {
    const windowSecs = this.options.windowSecs ?? DEFAULT_WINDOW_SECS;
    const limit = this.options.quotesPerWindow ?? DEFAULT_QUOTES_PER_WINDOW;
    const entry = this.usage.get(requester);
    if (!entry || nowSecs - entry.windowStart >= windowSecs) {
      this.usage.set(requester, { windowStart: nowSecs, count: 1 });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  }
}
