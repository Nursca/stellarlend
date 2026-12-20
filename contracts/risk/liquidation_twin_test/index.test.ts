import { describe, expect, it, vi } from 'vitest';
import {
  compareDecisions,
  routeRegion,
  runLiquidationTwinTest,
  type LiquidationDecision,
  type TwinPosition,
  type TwinTestConfig,
} from './index';

interface Pos extends TwinPosition {
  debt: bigint;
  collateral: bigint;
}

const engine = (bonusBps: bigint) => (p: Pos): LiquidationDecision => {
  const liquidatable = p.debt * 10_000n > p.collateral * 8_000n;
  const repayAmount = liquidatable ? p.debt / 2n : 0n;
  return { liquidatable, repayAmount, seizeAmount: (repayAmount * (10_000n + bonusBps)) / 10_000n };
};

const healthy: Pos = { id: 'h', region: 'eu', debt: 100n, collateral: 1_000n };
const underwater: Pos = { id: 'u', region: 'eu', debt: 900n, collateral: 1_000n };

const config = (overrides: Partial<TwinTestConfig<Pos>> = {}): TwinTestConfig<Pos> => ({
  regions: {
    eu: { primary: engine(500n), twin: engine(500n) },
    us: { primary: engine(500n), twin: engine(600n), toleranceBps: 50 },
  },
  defaultRegion: 'eu',
  ...overrides,
});

describe('liquidation twin test (#1880)', () => {
  it('matches identical engines', () => {
    const report = runLiquidationTwinTest([healthy, underwater], config());
    expect(report.unrouted).toEqual([]);
    expect(report.regions).toEqual([
      { region: 'eu', total: 2, matched: 2, diverged: 0, primaryErrors: 0, twinErrors: 0, divergences: [] },
    ]);
  });

  it('routes per region, falls back to the default and reports per region in order', () => {
    const positions: Pos[] = [
      { ...underwater, id: 'us-1', region: 'us' },
      { ...underwater, id: 'none', region: undefined },
      { ...underwater, id: 'apac', region: 'apac' },
    ];
    const onDivergence = vi.fn();
    const onRegionReport = vi.fn();
    const report = runLiquidationTwinTest(positions, config({ onDivergence, onRegionReport }));
    expect(report.regions.map((r) => [r.region, r.total])).toEqual([
      ['eu', 2],
      ['us', 1],
    ]);
    const us = report.regions[1];
    expect(us.diverged).toBe(1);
    expect(us.divergences[0]).toMatchObject({ positionId: 'us-1', kinds: ['seizeAmount'] });
    expect(onDivergence).toHaveBeenCalledTimes(1);
    expect(onRegionReport.mock.calls.map(([r]) => r.region)).toEqual(['eu', 'us']);
  });

  it('reports positions with no route when there is no default', () => {
    const report = runLiquidationTwinTest([{ ...healthy, region: 'apac' }], config({ defaultRegion: undefined }));
    expect(report).toEqual({ regions: [], unrouted: ['h'] });
    expect(routeRegion({ id: 'x' }, config({ defaultRegion: undefined }))).toBeNull();
  });

  it('applies the region tolerance to amounts but never to the liquidatable flag', () => {
    const p: LiquidationDecision = { liquidatable: true, repayAmount: 10_000n, seizeAmount: 10_000n };
    expect(compareDecisions(p, { ...p, repayAmount: 10_050n }, 50)).toEqual([]);
    expect(compareDecisions(p, { ...p, repayAmount: 10_051n }, 50)).toEqual(['repayAmount']);
    expect(compareDecisions(p, { ...p, liquidatable: false }, 10_000)).toEqual(['liquidatable']);
    expect(compareDecisions({ ...p, repayAmount: 0n }, { ...p, repayAmount: 1n }, 10_000)).toEqual(['repayAmount']);
  });

  it('isolates engine failures and malformed decisions', () => {
    const boom = () => {
      throw new Error('engine down');
    };
    const report = runLiquidationTwinTest([underwater, { ...underwater, id: 'u2', region: 'us' }, { ...underwater, id: 'u3', region: 'ap' }], {
      regions: {
        eu: { primary: engine(500n), twin: boom },
        us: { primary: boom, twin: engine(500n) },
        ap: { primary: engine(500n), twin: () => ({ liquidatable: true, repayAmount: 1, seizeAmount: 1 }) as never },
      },
      onRegionReport: () => {
        throw new Error('sink down');
      },
    });
    expect(report.regions.map((r) => [r.region, r.primaryErrors, r.twinErrors])).toEqual([
      ['ap', 0, 1],
      ['eu', 0, 1],
      ['us', 1, 0],
    ]);
  });

  it('refuses invalid configuration', () => {
    expect(() => runLiquidationTwinTest([], config({ defaultRegion: 'apac' }))).toThrow(/defaultRegion/);
    expect(() => runLiquidationTwinTest([], { regions: { eu: { primary: engine(0n), twin: engine(0n), toleranceBps: -1 } } })).toThrow(/toleranceBps/);
    expect(() => runLiquidationTwinTest([], { regions: { eu: { primary: engine(0n) } as never } })).toThrow(/engines/);
    expect(() => runLiquidationTwinTest([], null as never)).toThrow(/regions/);
  });
});
