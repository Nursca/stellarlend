/**
 * Liquidation twin test with per-region routing (issue #1880).
 *
 * A twin test runs every position through two liquidation engines: the
 * `primary` that is live today and a `twin` candidate. Results are compared,
 * and divergences are reported, without the twin ever affecting the primary
 * decision.
 *
 * Positions are routed to a region (`position.region`, or `defaultRegion` when
 * the position has none or names an unconfigured region). Each region has its
 * own engine pair and tolerance, so a candidate can be trialled in one region
 * while another keeps a different twin, and reports are kept per region.
 *
 * Failure handling:
 * - A twin that throws is recorded as `twinErrors`; the primary result stands.
 * - A primary that throws is recorded as `primaryErrors`; no comparison is made.
 * - A position that routes to no region is counted in `unrouted`.
 */

export interface TwinPosition {
  id: string;
  region?: string;
}

export interface LiquidationDecision {
  liquidatable: boolean;
  /** Debt repaid, in the debt asset's smallest unit. */
  repayAmount: bigint;
  /** Collateral seized, in the collateral asset's smallest unit. */
  seizeAmount: bigint;
}

export type LiquidationEngine<P extends TwinPosition> = (position: P) => LiquidationDecision;

export interface RegionRoute<P extends TwinPosition> {
  primary: LiquidationEngine<P>;
  twin: LiquidationEngine<P>;
  /** Allowed amount difference in bps of the primary amount. Defaults to 0 (exact). */
  toleranceBps?: number;
}

export interface TwinTestConfig<P extends TwinPosition> {
  regions: Readonly<Record<string, RegionRoute<P>>>;
  defaultRegion?: string;
  onDivergence?: (divergence: TwinDivergence) => void;
  onRegionReport?: (report: RegionTwinReport) => void;
}

export type DivergenceKind = 'liquidatable' | 'repayAmount' | 'seizeAmount';

export interface TwinDivergence {
  region: string;
  positionId: string;
  kinds: DivergenceKind[];
  primary: LiquidationDecision;
  twin: LiquidationDecision;
}

export interface RegionTwinReport {
  region: string;
  total: number;
  matched: number;
  diverged: number;
  primaryErrors: number;
  twinErrors: number;
  divergences: TwinDivergence[];
}

export interface TwinTestReport {
  regions: RegionTwinReport[];
  unrouted: string[];
}

export class LiquidationTwinError extends Error {
  constructor(
    readonly code: 'INVALID_CONFIG',
    message: string,
  ) {
    super(message);
    this.name = 'LiquidationTwinError';
  }
}

export function validateTwinConfig<P extends TwinPosition>(config: TwinTestConfig<P>): void {
  if (!config || typeof config.regions !== 'object' || config.regions === null) {
    throw new LiquidationTwinError('INVALID_CONFIG', 'regions are required');
  }
  for (const [name, route] of Object.entries(config.regions)) {
    if (!route || typeof route.primary !== 'function' || typeof route.twin !== 'function') {
      throw new LiquidationTwinError('INVALID_CONFIG', `region ${name} needs primary and twin engines`);
    }
    const tol = route.toleranceBps ?? 0;
    if (!Number.isInteger(tol) || tol < 0 || tol > 10_000) {
      throw new LiquidationTwinError('INVALID_CONFIG', `region ${name} toleranceBps must be an integer in 0..=10000`);
    }
  }
  if (config.defaultRegion !== undefined && !Object.hasOwn(config.regions, config.defaultRegion)) {
    throw new LiquidationTwinError('INVALID_CONFIG', `defaultRegion ${config.defaultRegion} is not configured`);
  }
}

/** Region a position is routed to, or `null` when none applies. */
export function routeRegion<P extends TwinPosition>(position: P, config: TwinTestConfig<P>): string | null {
  if (typeof position.region === 'string' && Object.hasOwn(config.regions, position.region)) return position.region;
  return config.defaultRegion ?? null;
}

function withinTolerance(primary: bigint, twin: bigint, toleranceBps: number): boolean {
  const diff = primary > twin ? primary - twin : twin - primary;
  const base = primary < 0n ? -primary : primary;
  return diff * 10_000n <= base * BigInt(toleranceBps);
}

export function compareDecisions(primary: LiquidationDecision, twin: LiquidationDecision, toleranceBps = 0): DivergenceKind[] {
  const kinds: DivergenceKind[] = [];
  if (primary.liquidatable !== twin.liquidatable) kinds.push('liquidatable');
  if (!withinTolerance(primary.repayAmount, twin.repayAmount, toleranceBps)) kinds.push('repayAmount');
  if (!withinTolerance(primary.seizeAmount, twin.seizeAmount, toleranceBps)) kinds.push('seizeAmount');
  return kinds;
}

function isDecision(d: unknown): d is LiquidationDecision {
  const v = d as LiquidationDecision;
  return !!v && typeof v.liquidatable === 'boolean' && typeof v.repayAmount === 'bigint' && typeof v.seizeAmount === 'bigint';
}

function runEngine<P extends TwinPosition>(engine: LiquidationEngine<P>, position: P): LiquidationDecision | null {
  try {
    const decision = engine(position);
    return isDecision(decision) ? decision : null;
  } catch {
    return null;
  }
}

/** Runs the twin test. Reports are ordered by region name; input order is kept within a region. */
export function runLiquidationTwinTest<P extends TwinPosition>(positions: readonly P[], config: TwinTestConfig<P>): TwinTestReport {
  validateTwinConfig(config);
  const reports = new Map<string, RegionTwinReport>();
  const unrouted: string[] = [];

  for (const position of positions) {
    const region = routeRegion(position, config);
    if (region === null) {
      unrouted.push(position.id);
      continue;
    }
    const route = config.regions[region];
    let report = reports.get(region);
    if (!report) {
      report = { region, total: 0, matched: 0, diverged: 0, primaryErrors: 0, twinErrors: 0, divergences: [] };
      reports.set(region, report);
    }
    report.total += 1;

    const primary = runEngine(route.primary, position);
    if (!primary) {
      report.primaryErrors += 1;
      continue;
    }
    const twin = runEngine(route.twin, position);
    if (!twin) {
      report.twinErrors += 1;
      continue;
    }
    const kinds = compareDecisions(primary, twin, route.toleranceBps ?? 0);
    if (kinds.length === 0) {
      report.matched += 1;
      continue;
    }
    report.diverged += 1;
    const divergence: TwinDivergence = { region, positionId: position.id, kinds, primary, twin };
    report.divergences.push(divergence);
    safeHook(() => config.onDivergence?.(divergence));
  }

  const regions = [...reports.values()].sort((a, b) => (a.region < b.region ? -1 : a.region > b.region ? 1 : 0));
  for (const report of regions) safeHook(() => config.onRegionReport?.(report));
  return { regions, unrouted };
}

function safeHook(fn: () => void): void {
  try {
    fn();
  } catch {
    /* observability must never change the outcome */
  }
}
