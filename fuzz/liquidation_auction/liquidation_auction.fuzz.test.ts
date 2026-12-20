import { describe, expect, it } from 'vitest';
import { prng, runLiquidationAuctionFuzz } from './index';

describe('liquidation auction degradation fuzz (#1882)', () => {
  it.each([1, 42, 1882])('seed %i passes 300 iterations', async (seed) => {
    const report = await runLiquidationAuctionFuzz({ seed, iterations: 300 });
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
  }, 30_000);

  it('is deterministic for a seed', () => {
    const a = prng(18);
    const b = prng(18);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});
