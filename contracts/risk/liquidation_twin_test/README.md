# Liquidation twin test with per-region routing (#1880)

A twin test runs each position through two liquidation engines: the live
`primary` and a candidate `twin`. It reports where they disagree. The twin
never changes the primary's decision.

## Routing

`runLiquidationTwinTest(positions, config)` sends each position to a region.
Each region has its own engine pair and tolerance.

```ts
runLiquidationTwinTest(positions, {
  regions: {
    eu: { primary: liveEngine, twin: candidateEngine },
    us: { primary: liveEngine, twin: otherCandidate, toleranceBps: 50 },
  },
  defaultRegion: 'eu',
  onDivergence: (d) => log.warn('twin divergence', d),
  onRegionReport: (r) => metrics.gauge('twin.diverged', r.diverged, { region: r.region }),
});
```

- A position uses its own `region` when that region is configured. Otherwise
  it goes to `defaultRegion`. With no default, the position is listed in
  `unrouted`.
- `toleranceBps` allows the repay and seize amounts to differ by that share
  of the primary's amount. A difference in `liquidatable` always counts as a
  divergence.
- Reports are sorted by region name. Within a region, positions keep their
  input order, so the same input always gives the same report.

## Failure modes

| case | effect |
| --- | --- |
| twin throws or returns a malformed decision | `twinErrors += 1`; the primary still stands |
| primary throws or returns a malformed decision | `primaryErrors += 1`; no comparison |
| position matches no region and there is no default | listed in `unrouted` |
| invalid config (missing engines, bad tolerance, unknown default) | throws `LiquidationTwinError('INVALID_CONFIG')` |
| an observability hook throws | the error is caught and ignored |

## Pool rollout gate: `contracts/pool/liquidation_twin_test.ts`

`evaluatePoolTwinRollout(positions, poolRegions, config, policy)` gives each
position the region of its pool. A position cannot choose its own region.
The function then runs the twin test and decides, for each region, whether the
twin can be promoted.

The twin is promoted only when the region:

- has no primary errors and no twin errors;
- has at least `minSamples` compared positions (default 100);
- has a divergence rate no higher than `maxDivergenceBps` (default 0).

Otherwise the decision gives a reason: `ENGINE_ERRORS`,
`INSUFFICIENT_SAMPLES` or `DIVERGENCE_TOO_HIGH`. Each decision is also passed
to `onDecision`.
