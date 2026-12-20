/**
 * Pool-level twin test routing and rollout gate (issue #1880).
 *
 * Pools are deployed per region. This module tags each position with the
 * region of its pool, runs the liquidation twin test, and decides per region
 * whether the twin engine may be promoted. A region is promoted only when it
 * has enough samples, no primary or twin errors, and a divergence rate at or
 * under the limit. The primary engine stays authoritative until then.
 */
import {
  runLiquidationTwinTest,
  type RegionTwinReport,
  type TwinPosition,
  type TwinTestConfig,
  type TwinTestReport,
} from '../risk/liquidation_twin_test';

export interface PoolPosition extends TwinPosition {
  poolId: string;
}

export interface PromotionPolicy {
  /** Minimum positions compared in a region before it can be promoted. */
  minSamples: number;
  /** Largest divergence rate allowed, in bps of compared positions. */
  maxDivergenceBps: number;
}

export type PromotionDecision =
  | { region: string; promote: true }
  | { region: string; promote: false; reason: 'INSUFFICIENT_SAMPLES' | 'ENGINE_ERRORS' | 'DIVERGENCE_TOO_HIGH' };

export interface PoolTwinRollout {
  report: TwinTestReport;
  decisions: PromotionDecision[];
}

export const DEFAULT_PROMOTION_POLICY: Readonly<PromotionPolicy> = Object.freeze({ minSamples: 100, maxDivergenceBps: 0 });

export function promotionDecision(report: RegionTwinReport, policy: PromotionPolicy = DEFAULT_PROMOTION_POLICY): PromotionDecision {
  const { region } = report;
  if (report.primaryErrors > 0 || report.twinErrors > 0) return { region, promote: false, reason: 'ENGINE_ERRORS' };
  const compared = report.matched + report.diverged;
  if (compared < policy.minSamples) return { region, promote: false, reason: 'INSUFFICIENT_SAMPLES' };
  if (report.diverged * 10_000 > compared * policy.maxDivergenceBps) {
    return { region, promote: false, reason: 'DIVERGENCE_TOO_HIGH' };
  }
  return { region, promote: true };
}

/**
 * Tags positions with their pool's region, runs the twin test and gates each
 * region. A pool missing from `poolRegions` falls back to the config's
 * `defaultRegion`, or is reported as unrouted.
 */
export function evaluatePoolTwinRollout<P extends PoolPosition>(
  positions: readonly P[],
  poolRegions: Readonly<Record<string, string>>,
  config: TwinTestConfig<P>,
  policy: PromotionPolicy = DEFAULT_PROMOTION_POLICY,
  onDecision?: (decision: PromotionDecision) => void,
): PoolTwinRollout {
  const routed = positions.map((p) => ({ ...p, region: Object.hasOwn(poolRegions, p.poolId) ? poolRegions[p.poolId] : undefined }));
  const report = runLiquidationTwinTest(routed, config);
  const decisions = report.regions.map((r) => promotionDecision(r, policy));
  for (const decision of decisions) {
    try {
      onDecision?.(decision);
    } catch {
      /* sink isolation */
    }
  }
  return { report, decisions };
}
