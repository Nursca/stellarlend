# Liquidation auction with graceful degradation (#1882)

`developer-portal/app/liquidation_auction.ts` shows the current price of a
liquidation (Dutch) auction. When the live quote service fails, the view falls
back step by step instead of breaking.

| mode | when | price | bidding |
| --- | --- | --- | --- |
| `live` | the quote is well-formed, fresh (`maxQuoteAgeSecs`, default 15 s) and inside `[floor, startPrice]` | the quote | enabled unless the auction has expired |
| `estimated` | the quote failed, timed out, is stale, malformed or out of bounds, but the auction record is valid | computed locally with `computeDutchAuctionPrice`, the same curve math the contracts use | disabled |
| `unavailable` | the auction record failed, timed out or is invalid | none | disabled |

`loadLiquidationAuctionView` never throws. It fetches the record and the quote
in parallel, and each fetch is limited by `timeoutMs` (default 2 s). A view
that is not live includes a `reason`, such as `QUOTE_TIMEOUT`, `QUOTE_STALE`
or `RECORD_INVALID`. `onView(auctionId, mode, reason)` reports every view so
the portal can alert on degradation. An error thrown inside the hook is caught.

## Fuzz harness

`runLiquidationAuctionFuzz({ seed, iterations })` generates auction records,
quotes and fetch behaviours (success, throw, hang, garbage) from a seeded
mulberry32 generator. It then checks these rules:

- the view always resolves and never throws;
- the view is `live` only when the quote is valid;
- an `estimated` price equals the curve price at that moment;
- every price shown is within `[floor, startPrice]`;
- bidding is enabled only for a live auction that has not expired;
- the view is `unavailable` only when the record is unusable.

A failure lists its `seed` and iteration, so you can reproduce it.
