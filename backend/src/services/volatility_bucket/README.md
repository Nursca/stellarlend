# Volatility bucket with deterministic replay (#1881)

`replayVolatilityBucket(samples, options)` sorts an asset's price samples into a
`VolatilityBucket` (`LOW`, `MEDIUM`, `HIGH`, `EXTREME`, from `../risk.ts`).
Anyone who replays the same samples gets the same bucket and digest.

## How it works

1. **Normalise.** Every sample needs a positive integer `timestamp` and a
   positive finite `price`. Samples are sorted by time, and exact duplicates
   are dropped. If one timestamp has two different prices, the input is
   refused with `CONFLICTING_SAMPLE`.
2. **Measure.** Each step's return is rounded to whole basis points. Realized
   volatility is the population standard deviation of those returns, computed
   with BigInt math and an integer square root. It does not use `Math.log` or
   `Math.sqrt`, because their rounding varies between JavaScript engines.
3. **Classify.** A value at or above a cut-off falls in that cut-off's bucket.
   The defaults are `mediumBps: 100`, `highBps: 300` and `extremeBps: 800`.
4. **Digest.** The result includes a SHA-256 digest over
   `stellarlend:volatility-bucket:v1`, the thresholds and the normalised
   samples.

`verifyVolatilityReplay(samples, digest)` runs the replay again and throws
`DIGEST_MISMATCH` unless the result matches `digest`.

## Errors

The functions throw `VolatilityBucketError` with one of these `code` values:

| code | when |
| --- | --- |
| `MALFORMED_SAMPLE` | input is not an array, or a sample is invalid |
| `CONFLICTING_SAMPLE` | one timestamp has two different prices |
| `INSUFFICIENT_SAMPLES` | fewer than `minSamples` distinct samples (default 3, never below 2) |
| `TOO_MANY_SAMPLES` | more than `maxSamples` samples (default 256) |
| `INVALID_THRESHOLDS` | cut-offs are not strictly increasing integers in `1..=1_000_000` |
| `DIGEST_MISMATCH` | the replay does not match the claimed digest |

## Observability

`onReplayed(result)` and `onRejected(code, message)` fire for each replay.
An error thrown inside a hook is caught, so it never changes the result.

## Liquidation consumer

`contracts/liquidation/volatility_bucket.ts` takes a keeper's samples and
claimed digest. `liquidationParamsForReplay` returns the bucket's close factor
and liquidation bonus only if the replay matches the digest. If it does not,
the function returns `{ ok: false, reason }`. Each outcome is passed to the
`audit` hook as `accepted:<bucket>` or `rejected:<code>`.

| bucket | close factor | liquidation bonus |
| --- | --- | --- |
| LOW | 50% | 5% |
| MEDIUM | 50% | 7.5% |
| HIGH | 75% | 10% |
| EXTREME | 100% | 15% |
