/**
 * Developer portal liquidation auction view with graceful degradation (issue #1882).
 *
 * The portal shows the current price of a liquidation (Dutch) auction. The
 * live quote service can be slow, down or wrong, so the view degrades in
 * steps instead of failing:
 *
 * 1. `live`: a fresh, well-formed quote inside the curve's bounds. Bidding enabled.
 * 2. `estimated`: the live quote failed, timed out, is stale or out of bounds,
 *    but the auction record is known. The price is computed locally from the
 *    same curve math the contracts use. Shown read-only; bidding disabled.
 * 3. `unavailable`: the auction record cannot be loaded or is invalid. The
 *    view says so; nothing is invented.
 *
 * `loadLiquidationAuctionView` never throws and never hangs past `timeoutMs`.
 */
import {
  computeDutchAuctionPrice,
  dutchAuctionFloorPrice,
  isDutchAuctionExpired,
  validateDutchAuctionCurve,
  type DutchAuctionCurveConfig,
} from '../../contracts/accrual/Dutch_auction_curve';

export interface LiveAuctionQuote {
  auctionId: string;
  /** Price as an unsigned integer string. */
  price: string;
  /** Unix seconds the quote was observed. */
  observedAt: number;
}

export interface AuctionRecord extends DutchAuctionCurveConfig {
  auctionId: string;
}

export type DegradationReason =
  | 'QUOTE_FAILED'
  | 'QUOTE_TIMEOUT'
  | 'QUOTE_MALFORMED'
  | 'QUOTE_STALE'
  | 'QUOTE_OUT_OF_BOUNDS'
  | 'RECORD_FAILED'
  | 'RECORD_TIMEOUT'
  | 'RECORD_INVALID';

export type AuctionView =
  | { mode: 'live'; auctionId: string; price: bigint; floorPrice: bigint; expired: boolean; canBid: boolean; observedAt: number }
  | { mode: 'estimated'; auctionId: string; price: bigint; floorPrice: bigint; expired: boolean; canBid: false; reason: DegradationReason }
  | { mode: 'unavailable'; auctionId: string; canBid: false; reason: DegradationReason };

export interface AuctionViewDeps {
  fetchRecord: (auctionId: string) => Promise<AuctionRecord>;
  fetchLiveQuote: (auctionId: string) => Promise<LiveAuctionQuote>;
  nowSecs: number;
  maxQuoteAgeSecs?: number;
  timeoutMs?: number;
  onView?: (auctionId: string, mode: AuctionView['mode'], reason?: DegradationReason) => void;
}

export const DEFAULT_MAX_QUOTE_AGE_SECS = 15;
export const DEFAULT_TIMEOUT_MS = 2_000;

const INTEGER = /^(0|[1-9]\d{0,38})$/;

type Outcome<T> = { ok: true; value: T } | { ok: false; timedOut: boolean };

async function withTimeout<T>(run: () => Promise<T>, ms: number): Promise<Outcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Outcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, timedOut: true }), ms);
  });
  const attempt = (async (): Promise<Outcome<T>> => {
    try {
      return { ok: true, value: await run() };
    } catch {
      return { ok: false, timedOut: false };
    }
  })();
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function checkLiveQuote(
  quote: LiveAuctionQuote,
  auctionId: string,
  floorPrice: bigint,
  startPrice: bigint,
  nowSecs: number,
  maxAge: number,
): { ok: true; price: bigint } | { ok: false; reason: DegradationReason } {
  if (!quote || quote.auctionId !== auctionId || !INTEGER.test(String(quote.price)) || !Number.isSafeInteger(quote.observedAt)) {
    return { ok: false, reason: 'QUOTE_MALFORMED' };
  }
  if (nowSecs - quote.observedAt > maxAge || quote.observedAt > nowSecs + 5) return { ok: false, reason: 'QUOTE_STALE' };
  const price = BigInt(quote.price);
  if (price < floorPrice || price > startPrice) return { ok: false, reason: 'QUOTE_OUT_OF_BOUNDS' };
  return { ok: true, price };
}

export async function loadLiquidationAuctionView(auctionId: string, deps: AuctionViewDeps): Promise<AuctionView> {
  const view = await resolveView(auctionId, deps);
  try {
    deps.onView?.(auctionId, view.mode, view.mode === 'live' ? undefined : view.reason);
  } catch {
    /* sink isolation */
  }
  return view;
}

async function resolveView(auctionId: string, deps: AuctionViewDeps): Promise<AuctionView> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const [record, quote] = await Promise.all([
    withTimeout(() => deps.fetchRecord(auctionId), timeoutMs),
    withTimeout(() => deps.fetchLiveQuote(auctionId), timeoutMs),
  ]);

  if (!record.ok) return { mode: 'unavailable', auctionId, canBid: false, reason: record.timedOut ? 'RECORD_TIMEOUT' : 'RECORD_FAILED' };
  let estimate: bigint;
  let floorPrice: bigint;
  let expired: boolean;
  try {
    if (record.value?.auctionId !== auctionId) throw new Error('record for another auction');
    validateDutchAuctionCurve(record.value);
    floorPrice = dutchAuctionFloorPrice(record.value.startPrice, record.value.minPriceBps);
    estimate = computeDutchAuctionPrice(record.value, deps.nowSecs);
    expired = isDutchAuctionExpired(record.value, deps.nowSecs);
  } catch {
    return { mode: 'unavailable', auctionId, canBid: false, reason: 'RECORD_INVALID' };
  }

  const degrade = (reason: DegradationReason): AuctionView => ({ mode: 'estimated', auctionId, price: estimate, floorPrice, expired, canBid: false, reason });
  if (!quote.ok) return degrade(quote.timedOut ? 'QUOTE_TIMEOUT' : 'QUOTE_FAILED');
  const live = checkLiveQuote(
    quote.value,
    auctionId,
    floorPrice,
    record.value.startPrice,
    deps.nowSecs,
    deps.maxQuoteAgeSecs ?? DEFAULT_MAX_QUOTE_AGE_SECS,
  );
  if (!live.ok) return degrade(live.reason);
  return { mode: 'live', auctionId, price: live.price, floorPrice, expired, canBid: !expired, observedAt: quote.value.observedAt };
}
