/**
 * Liquidation parameters from a replayed volatility bucket (issue #1881).
 *
 * A keeper submits the price samples and the digest it computed. The samples
 * are replayed with `verifyVolatilityReplay`; liquidation parameters are only
 * returned when the replay reproduces the digest, so a keeper cannot claim a
 * calmer (or wilder) bucket than the data supports.
 */
import {
  VolatilityBucket,
  VolatilityBucketError,
  verifyVolatilityReplay,
  type VolatilityBucketErrorCode,
  type VolatilityBucketResult,
  type VolatilityReplayOptions,
  type VolatilitySample,
} from '../../backend/src/services/volatility_bucket';

export interface LiquidationVolatilityParams {
  /** Share of debt that may be repaid in one call, in bps. */
  closeFactorBps: number;
  /** Collateral bonus paid to the liquidator, in bps. */
  liquidationBonusBps: number;
}

export const LIQUIDATION_PARAMS_BY_BUCKET: Readonly<Record<VolatilityBucket, LiquidationVolatilityParams>> = Object.freeze({
  [VolatilityBucket.LOW]: { closeFactorBps: 5_000, liquidationBonusBps: 500 },
  [VolatilityBucket.MEDIUM]: { closeFactorBps: 5_000, liquidationBonusBps: 750 },
  [VolatilityBucket.HIGH]: { closeFactorBps: 7_500, liquidationBonusBps: 1_000 },
  [VolatilityBucket.EXTREME]: { closeFactorBps: 10_000, liquidationBonusBps: 1_500 },
});

export type LiquidationBucketResult =
  | { ok: true; replay: VolatilityBucketResult; params: LiquidationVolatilityParams }
  | { ok: false; reason: VolatilityBucketErrorCode };

/** Verifies the keeper's replay, then returns the bucket's liquidation parameters. */
export function liquidationParamsForReplay(
  samples: readonly VolatilitySample[],
  claimedDigest: string,
  options: VolatilityReplayOptions & { audit?: (outcome: string) => void } = {},
): LiquidationBucketResult {
  let result: LiquidationBucketResult;
  try {
    const replay = verifyVolatilityReplay(samples, claimedDigest, options);
    result = { ok: true, replay, params: { ...LIQUIDATION_PARAMS_BY_BUCKET[replay.bucket] } };
  } catch (error) {
    if (!(error instanceof VolatilityBucketError)) throw error;
    result = { ok: false, reason: error.code };
  }
  try {
    options.audit?.(result.ok ? `accepted:${result.replay.bucket}` : `rejected:${result.reason}`);
  } catch {
    /* sink isolation */
  }
  return result;
}
