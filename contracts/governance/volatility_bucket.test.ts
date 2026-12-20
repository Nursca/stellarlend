import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_VOLATILITY_THRESHOLDS } from '../../backend/src/services/volatility_bucket';
import { VolatilityThresholdRegistry } from './volatility_bucket';

const make = (onEvent = vi.fn()) =>
  new VolatilityThresholdRegistry({ governors: ['gov'], activationDelaySecs: 100, maxStepBps: 5_000, onEvent });

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return 'OK';
  } catch (error) {
    return (error as { code?: string }).code ?? 'UNKNOWN';
  }
}

describe('governance volatility thresholds (#1883)', () => {
  it('starts on the default thresholds', () => {
    expect(make().activeAt(0)).toEqual(DEFAULT_VOLATILITY_THRESHOLDS);
  });

  it('activates a proposal only after the delay and keeps history', () => {
    const onEvent = vi.fn();
    const reg = make(onEvent);
    const next = { mediumBps: 120, highBps: 350, extremeBps: 900 };
    reg.propose('gov', next, 1_000);
    expect(reg.activeAt(1_099)).toEqual(DEFAULT_VOLATILITY_THRESHOLDS);
    expect(reg.pendingChange(1_099)?.activatesAt).toBe(1_100);
    expect(reg.activeAt(1_100)).toEqual(next);
    expect(reg.pendingChange(1_100)).toBeNull();
    expect(reg.activeAt(500)).toEqual(DEFAULT_VOLATILITY_THRESHOLDS);
    expect(reg.epochs()).toHaveLength(2);
    expect(onEvent).toHaveBeenCalledWith('proposed', expect.objectContaining({ proposer: 'gov', activatesAt: 1_100 }));
  });

  it('lets a governor cancel a pending change', () => {
    const reg = make();
    reg.propose('gov', { mediumBps: 120, highBps: 350, extremeBps: 900 }, 1_000);
    reg.cancel('gov', 1_050);
    expect(reg.activeAt(2_000)).toEqual(DEFAULT_VOLATILITY_THRESHOLDS);
    expect(codeOf(() => reg.cancel('gov', 2_000))).toBe('NO_PENDING');
  });

  it('refuses non-governors, invalid thresholds, oversized steps and bad times', () => {
    const onEvent = vi.fn();
    const reg = make(onEvent);
    expect(codeOf(() => reg.propose('mallory', DEFAULT_VOLATILITY_THRESHOLDS, 1))).toBe('UNAUTHORIZED');
    expect(codeOf(() => reg.propose('gov', { mediumBps: 300, highBps: 200, extremeBps: 800 }, 1))).toBe('INVALID_THRESHOLDS');
    expect(codeOf(() => reg.propose('gov', { mediumBps: 100, highBps: 300, extremeBps: 1_201 }, 1))).toBe('STEP_TOO_LARGE');
    expect(codeOf(() => reg.propose('gov', DEFAULT_VOLATILITY_THRESHOLDS, -1))).toBe('INVALID_TIME');
    expect(codeOf(() => reg.cancel('mallory', 1))).toBe('UNAUTHORIZED');
    expect(onEvent.mock.calls.filter(([e]) => e === 'rejected').map(([, d]) => d.code)).toEqual([
      'UNAUTHORIZED',
      'INVALID_THRESHOLDS',
      'STEP_TOO_LARGE',
      'INVALID_TIME',
    ]);
  });

  it('refuses a registry without governors or with invalid settings', () => {
    expect(codeOf(() => new VolatilityThresholdRegistry({ governors: [] }))).toBe('UNAUTHORIZED');
    expect(codeOf(() => new VolatilityThresholdRegistry({ governors: ['g'], activationDelaySecs: -1 }))).toBe('INVALID_TIME');
    expect(codeOf(() => new VolatilityThresholdRegistry({ governors: ['g'], maxStepBps: 0 }))).toBe('STEP_TOO_LARGE');
    expect(codeOf(() => new VolatilityThresholdRegistry({ governors: ['g'], initial: { mediumBps: 1, highBps: 1, extremeBps: 2 } }))).toBe('INVALID_THRESHOLDS');
  });

  it('isolates a failing event sink', () => {
    const reg = make(vi.fn(() => {
      throw new Error('down');
    }));
    expect(() => reg.propose('gov', DEFAULT_VOLATILITY_THRESHOLDS, 1)).not.toThrow();
  });
});
