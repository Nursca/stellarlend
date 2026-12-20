/**
 * Governance-controlled volatility bucket thresholds (issue #1883).
 *
 * Self-serve flows in `contracts/rate_model/volatility_bucket` classify assets
 * against thresholds that only governance can change. A change:
 *
 * - must pass `validateThresholds` (positive, strictly increasing integers);
 * - may move each cut-off by at most `maxStepBps` of its current value, so a
 *   single proposal cannot reclassify every asset at once;
 * - takes effect only after `activationDelaySecs`, so integrators see it coming.
 *
 * At most one change is pending; a newer proposal replaces it. History is
 * append-only so any past quote can be replayed against the thresholds that
 * were active at its time.
 */
import {
  DEFAULT_VOLATILITY_THRESHOLDS,
  VolatilityBucketError,
  validateThresholds,
  type VolatilityBucketThresholds,
} from '../../backend/src/services/volatility_bucket';

export type ThresholdGovernanceErrorCode = 'UNAUTHORIZED' | 'INVALID_THRESHOLDS' | 'STEP_TOO_LARGE' | 'INVALID_TIME' | 'NO_PENDING';

export class ThresholdGovernanceError extends Error {
  constructor(
    readonly code: ThresholdGovernanceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ThresholdGovernanceError';
  }
}

export interface ThresholdEpoch {
  thresholds: Readonly<VolatilityBucketThresholds>;
  activatesAt: number;
  proposer: string;
}

export interface ThresholdRegistryOptions {
  /** Addresses allowed to propose and cancel changes. */
  governors: readonly string[];
  initial?: VolatilityBucketThresholds;
  activationDelaySecs?: number;
  /** Largest relative move per cut-off per proposal, in bps of its current value. */
  maxStepBps?: number;
  onEvent?: (event: 'proposed' | 'cancelled' | 'rejected', detail: Record<string, unknown>) => void;
}

export const DEFAULT_ACTIVATION_DELAY_SECS = 24 * 60 * 60;
export const DEFAULT_MAX_STEP_BPS = 5_000;

export class VolatilityThresholdRegistry {
  private readonly governors: ReadonlySet<string>;
  private readonly delay: number;
  private readonly maxStepBps: number;
  private readonly history: ThresholdEpoch[];
  private pending: ThresholdEpoch | null = null;

  constructor(private readonly options: ThresholdRegistryOptions) {
    if (!options || !Array.isArray(options.governors) || options.governors.length === 0) {
      throw new ThresholdGovernanceError('UNAUTHORIZED', 'at least one governor is required');
    }
    this.governors = new Set(options.governors);
    this.delay = options.activationDelaySecs ?? DEFAULT_ACTIVATION_DELAY_SECS;
    this.maxStepBps = options.maxStepBps ?? DEFAULT_MAX_STEP_BPS;
    if (!Number.isSafeInteger(this.delay) || this.delay < 0) {
      throw new ThresholdGovernanceError('INVALID_TIME', 'activationDelaySecs must be a non-negative integer');
    }
    if (!Number.isInteger(this.maxStepBps) || this.maxStepBps <= 0) {
      throw new ThresholdGovernanceError('STEP_TOO_LARGE', 'maxStepBps must be a positive integer');
    }
    const initial = freeze(options.initial ?? DEFAULT_VOLATILITY_THRESHOLDS);
    this.check(() => validateThresholds(initial));
    this.history = [{ thresholds: initial, activatesAt: 0, proposer: 'genesis' }];
  }

  /** Thresholds in effect at `nowSecs`, including a pending change whose delay has passed. */
  activeAt(nowSecs: number): Readonly<VolatilityBucketThresholds> {
    this.settle(nowSecs);
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].activatesAt <= nowSecs) return this.history[i].thresholds;
    }
    return this.history[0].thresholds;
  }

  pendingChange(nowSecs: number): ThresholdEpoch | null {
    this.settle(nowSecs);
    return this.pending;
  }

  epochs(): readonly ThresholdEpoch[] {
    return [...this.history];
  }

  propose(proposer: string, next: VolatilityBucketThresholds, nowSecs: number): ThresholdEpoch {
    try {
      this.authorize(proposer);
      if (!Number.isSafeInteger(nowSecs) || nowSecs < 0) {
        throw new ThresholdGovernanceError('INVALID_TIME', 'nowSecs must be a non-negative integer');
      }
      const thresholds = freeze(next);
      this.check(() => validateThresholds(thresholds));
      const current = this.activeAt(nowSecs);
      for (const key of ['mediumBps', 'highBps', 'extremeBps'] as const) {
        const limit = Math.floor((current[key] * this.maxStepBps) / 10_000);
        if (Math.abs(thresholds[key] - current[key]) > limit) {
          throw new ThresholdGovernanceError('STEP_TOO_LARGE', `${key} may move by at most ${limit} bps per proposal`);
        }
      }
      this.pending = { thresholds, activatesAt: nowSecs + this.delay, proposer };
      this.emit('proposed', { proposer, activatesAt: this.pending.activatesAt, ...thresholds });
      return this.pending;
    } catch (error) {
      if (error instanceof ThresholdGovernanceError) this.emit('rejected', { proposer, code: error.code });
      throw error;
    }
  }

  cancel(governor: string, nowSecs: number): void {
    this.authorize(governor);
    this.settle(nowSecs);
    if (!this.pending) throw new ThresholdGovernanceError('NO_PENDING', 'no pending change to cancel');
    this.emit('cancelled', { governor, activatesAt: this.pending.activatesAt });
    this.pending = null;
  }

  private settle(nowSecs: number): void {
    if (this.pending && this.pending.activatesAt <= nowSecs) {
      this.history.push(this.pending);
      this.pending = null;
    }
  }

  private authorize(who: string): void {
    if (!this.governors.has(who)) throw new ThresholdGovernanceError('UNAUTHORIZED', 'caller is not a governor');
  }

  private check(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      if (error instanceof VolatilityBucketError) throw new ThresholdGovernanceError('INVALID_THRESHOLDS', error.message);
      throw error;
    }
  }

  private emit(event: 'proposed' | 'cancelled' | 'rejected', detail: Record<string, unknown>): void {
    try {
      this.options.onEvent?.(event, detail);
    } catch {
      /* sink isolation */
    }
  }
}

function freeze(t: VolatilityBucketThresholds): Readonly<VolatilityBucketThresholds> {
  return Object.freeze({ mediumBps: t?.mediumBps, highBps: t?.highBps, extremeBps: t?.extremeBps });
}
