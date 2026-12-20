# Self-serve volatility bucket (#1883)

Integrators can classify an asset and see the borrow-rate premium it would
carry, with no operator involved. Governance alone sets the thresholds the
classification uses.

## Self-serve quotes: `SelfServeVolatilityQuoter`

```ts
const quoter = new SelfServeVolatilityQuoter({ registry, quotesPerWindow: 30, windowSecs: 60 });
const result = quoter.quote({ requester: 'app-1', asset: 'XLM', samples, baseRateBps: 400 }, nowSecs);
// { ok: true, quote: { bucket, realizedVolBps, premiumBps, borrowRateBps, digest, quotedAt } }
```

- The quote uses the thresholds `registry.activeAt(nowSecs)` returns. The
  caller cannot supply thresholds.
- The bucket comes from the deterministic replay in
  `backend/src/services/volatility_bucket` (#1881). Anyone can check a quote's
  `digest` with `verifyVolatilityReplay`.
- `borrowRateBps` is `min(baseRateBps + premium, maxRateBps)`. `maxRateBps`
  defaults to 10 000.
- Each requester gets `quotesPerWindow` quotes per `windowSecs`.
- A rejected request returns a reason instead of throwing:
  `MALFORMED_REQUEST`, `RATE_LIMITED`, or a volatility bucket error code.
- `onQuote(asset, outcome)` reports every outcome, as `quoted:<bucket>` or as
  the refusal reason.

| bucket | premium |
| --- | --- |
| LOW | 0 bps |
| MEDIUM | 100 bps |
| HIGH | 300 bps |
| EXTREME | 800 bps |

## Governance thresholds: `contracts/governance/volatility_bucket.ts`

`VolatilityThresholdRegistry` stores the cut-offs and their history.

- `propose(governor, thresholds, now)`: only a configured governor can call
  it. The new thresholds must pass `validateThresholds`. Each cut-off can move
  by at most `maxStepBps` of its current value per proposal (default 50%).
  The change takes effect `activationDelaySecs` later (default 24 h). A newer
  proposal replaces any pending one.
- `cancel(governor, now)` withdraws the pending change.
- `activeAt(t)` returns the thresholds in effect at time `t`, including past
  times, so an old quote can be replayed against the thresholds it used.
- `onEvent` receives `proposed`, `cancelled` and `rejected` events. Each
  `rejected` event carries an error code.
