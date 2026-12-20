/**
 * Deterministic fuzz harness for `developer-portal/app/liquidation_auction.ts`
 * (issue #1882).
 *
 * Draws auction records, live quotes and fetch behaviours (success, throw,
 * hang, garbage) from a seeded PRNG and checks the degradation invariants:
 *
 * - the view never throws and always resolves within the timeout;
 * - `live` only when the quote is well-formed, fresh and inside the curve;
 * - `estimated` price equals the locally computed curve price;
 * - every shown price is within [floor, startPrice];
 * - `canBid` is true only for a live, unexpired auction;
 * - `unavailable` only when the record failed or is invalid.
 */
import { computeDutchAuctionPrice, dutchAuctionFloorPrice } from '../../contracts/accrual/Dutch_auction_curve';
import {
  loadLiquidationAuctionView,
  type AuctionRecord,
  type LiveAuctionQuote,
} from '../../developer-portal/app/liquidation_auction';

export interface LiquidationAuctionFuzzReport {
  seed: number;
  iterations: number;
  passed: boolean;
  failures: string[];
}

/** mulberry32: small, seedable generator so failures reproduce from the seed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Behaviour = 'ok' | 'throw' | 'hang' | 'garbage';

const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)];
const int = (rand: () => number, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

function respond<T>(behaviour: Behaviour, value: T): () => Promise<T> {
  if (behaviour === 'throw') return () => Promise.reject(new Error('fuzz failure'));
  if (behaviour === 'hang') return () => new Promise<T>(() => {});
  if (behaviour === 'garbage') return () => Promise.resolve({ junk: true } as unknown as T);
  return () => Promise.resolve(value);
}

const BEHAVIOURS: readonly Behaviour[] = ['ok', 'ok', 'ok', 'throw', 'hang', 'garbage'];

export async function runLiquidationAuctionFuzz({ seed, iterations }: { seed: number; iterations: number }): Promise<LiquidationAuctionFuzzReport> {
  const rand = prng(seed);
  const failures: string[] = [];
  const timeoutMs = 5;
  const maxQuoteAgeSecs = 15;

  for (let i = 0; i < iterations; i++) {
    const record: AuctionRecord = {
      auctionId: `a${i}`,
      startPrice: BigInt(int(rand, 1, 1_000_000)),
      minPriceBps: rand() < 0.05 ? 0 : int(rand, 1, 10_000),
      startTime: int(rand, 0, 10_000),
      durationSeconds: rand() < 0.05 ? 0 : int(rand, 1, 5_000),
    };
    const nowSecs = record.startTime + int(rand, -100, 6_000);
    const priceShift = BigInt(int(rand, -2_000, 2_000));
    const quote: LiveAuctionQuote = {
      auctionId: rand() < 0.95 ? record.auctionId : 'other',
      price: rand() < 0.05 ? 'NaN' : String(record.startPrice + priceShift < 0n ? 0n : record.startPrice + priceShift),
      observedAt: nowSecs - int(rand, -10, 30),
    };
    const recordBehaviour = pick(rand, BEHAVIOURS);
    const quoteBehaviour = pick(rand, BEHAVIOURS);
    const tag = `seed=${seed} i=${i}`;

    let view;
    try {
      view = await loadLiquidationAuctionView(record.auctionId, {
        fetchRecord: respond(recordBehaviour, record),
        fetchLiveQuote: respond(quoteBehaviour, quote),
        nowSecs,
        timeoutMs,
        maxQuoteAgeSecs,
      });
    } catch (error) {
      failures.push(`${tag}: threw ${String(error)}`);
      continue;
    }

    const recordValid = recordBehaviour === 'ok' && record.minPriceBps >= 1 && record.durationSeconds >= 1 && nowSecs >= 0;
    if (!recordValid) {
      if (view.mode !== 'unavailable') failures.push(`${tag}: expected unavailable, got ${view.mode}`);
      continue;
    }
    if (view.mode === 'unavailable') {
      failures.push(`${tag}: unavailable with a valid record (${view.reason})`);
      continue;
    }
    const floor = dutchAuctionFloorPrice(record.startPrice, record.minPriceBps);
    if (view.price < floor || view.price > record.startPrice) failures.push(`${tag}: price ${view.price} outside [${floor}, ${record.startPrice}]`);
    if (view.floorPrice !== floor) failures.push(`${tag}: floor mismatch`);

    const expectedPrice = computeDutchAuctionPrice(record, nowSecs);
    const expired = nowSecs >= record.startTime + record.durationSeconds;
    if (view.expired !== expired) failures.push(`${tag}: expired flag mismatch`);

    const quotePrice = /^(0|[1-9]\d*)$/.test(quote.price) ? BigInt(quote.price) : null;
    const quoteValid =
      quoteBehaviour === 'ok' &&
      quote.auctionId === record.auctionId &&
      quotePrice !== null &&
      nowSecs - quote.observedAt <= maxQuoteAgeSecs &&
      quote.observedAt <= nowSecs + 5 &&
      quotePrice >= floor &&
      quotePrice <= record.startPrice;

    if (view.mode === 'live') {
      if (!quoteValid) failures.push(`${tag}: live view from an invalid quote`);
      if (view.price !== quotePrice) failures.push(`${tag}: live price differs from quote`);
      if (view.canBid !== !expired) failures.push(`${tag}: canBid mismatch`);
    } else {
      if (quoteValid) failures.push(`${tag}: degraded (${view.reason}) despite a valid quote`);
      if (view.price !== expectedPrice) failures.push(`${tag}: estimate ${view.price} != curve ${expectedPrice}`);
      if (view.canBid) failures.push(`${tag}: bidding enabled on an estimate`);
    }
  }

  return { seed, iterations, passed: failures.length === 0, failures };
}
