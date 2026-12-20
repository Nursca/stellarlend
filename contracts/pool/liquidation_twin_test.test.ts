import { describe, expect, it, vi } from 'vitest';
import type { LiquidationDecision } from '../risk/liquidation_twin_test';
import { evaluatePoolTwinRollout, promotionDecision, type PoolPosition } from './liquidation_twin_test';

interface Pos extends PoolPosition {
  debt: bigint;
}

const engine = (shift: bigint) => (p: Pos): LiquidationDecision => ({ liquidatable: p.debt > 50n, repayAmount: p.debt / 2n + shift, seizeAmount: p.debt });
const positions = (pool: string, n: number): Pos[] => Array.from({ length: n }, (_, i) => ({ id: `${pool}-${i}`, poolId: pool, debt: BigInt(40 + i * 10) }));

const regions = {
  eu: { primary: engine(0n), twin: engine(0n) },
  us: { primary: engine(0n), twin: engine(1n) },
};
const poolRegions = { 'pool-eu': 'eu', 'pool-us': 'us' };

describe('pool liquidation twin rollout (#1880)', () => {
  it('routes positions by pool region and gates each region', () => {
    const onDecision = vi.fn();
    const { report, decisions } = evaluatePoolTwinRollout(
      [...positions('pool-eu', 10), ...positions('pool-us', 10)],
      poolRegions,
      { regions },
      { minSamples: 10, maxDivergenceBps: 0 },
      onDecision,
    );
    expect(report.regions.map((r) => [r.region, r.matched, r.diverged])).toEqual([
      ['eu', 10, 0],
      ['us', 0, 10],
    ]);
    expect(decisions).toEqual([
      { region: 'eu', promote: true },
      { region: 'us', promote: false, reason: 'DIVERGENCE_TOO_HIGH' },
    ]);
    expect(onDecision).toHaveBeenCalledTimes(2);
  });

  it('does not let a position override its pool region', () => {
    const spoofed = positions('pool-us', 1).map((p) => ({ ...p, region: 'eu' }));
    const { report } = evaluatePoolTwinRollout(spoofed, poolRegions, { regions }, { minSamples: 1, maxDivergenceBps: 0 });
    expect(report.regions.map((r) => r.region)).toEqual(['us']);
  });

  it('sends unknown pools to the default region or reports them unrouted', () => {
    const stray = positions('pool-x', 2);
    expect(evaluatePoolTwinRollout(stray, poolRegions, { regions, defaultRegion: 'eu' }).report.regions[0].total).toBe(2);
    expect(evaluatePoolTwinRollout(stray, poolRegions, { regions }).report.unrouted).toEqual(['pool-x-0', 'pool-x-1']);
  });

  it('holds promotion for too few samples, engine errors or excess divergence', () => {
    const base = { region: 'eu', total: 100, matched: 99, diverged: 1, primaryErrors: 0, twinErrors: 0, divergences: [] };
    expect(promotionDecision(base, { minSamples: 100, maxDivergenceBps: 100 })).toEqual({ region: 'eu', promote: true });
    expect(promotionDecision(base, { minSamples: 100, maxDivergenceBps: 99 })).toMatchObject({ reason: 'DIVERGENCE_TOO_HIGH' });
    expect(promotionDecision(base, { minSamples: 101, maxDivergenceBps: 100 })).toMatchObject({ reason: 'INSUFFICIENT_SAMPLES' });
    expect(promotionDecision({ ...base, twinErrors: 1 }, { minSamples: 1, maxDivergenceBps: 10_000 })).toMatchObject({ reason: 'ENGINE_ERRORS' });
    expect(promotionDecision({ ...base, matched: 100, diverged: 0 })).toEqual({ region: 'eu', promote: true });
  });
});
