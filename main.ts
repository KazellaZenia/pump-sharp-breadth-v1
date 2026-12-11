// Selective breadth-momentum bot for the Pump.fun 6h paper sprint.
//
// The one graded dev entry traded 696 coins and lost 0.81 SOL: on this harness
// overtrading is the losing pattern, because every round trip pays about
// 1.25% in curve fees plus a fixed transaction fee. So this bot trades rarely
// and only with evidence of broad, one-sided demand:
//   - young curve (created inside the window, minutes old, not seconds),
//   - many distinct buyers and buy SOL dominating sell SOL,
//   - real reserve deep enough that the 1%-of-reserve size cap still allows
//     a stake well above the 0.01 SOL round-trip guardrail,
//   - price already confirmed up from creation but not yet run too far.
// Exits bank gains early: take-profit, a trailing stop once a position has
// moved, a hard stop, and a time stop. One entry per coin, ever; at most
// five open positions (the harness cap). If late in the window the bot is
// still short of the 20-coin guardrail, the entry bar relaxes in steps so
// qualification never depends on luck. Fully deterministic: no clock, no
// randomness, integer lamport amounts, unique client ids per order.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const TARGET_STAKE = 40_000_000n; // 0.06 SOL
const MIN_STAKE = 15_000_000n; // 0.015 SOL, above the 0.01 guardrail
const MAX_ENTRIES = 34;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 3000;

interface Coin {
  createdSlot: number | null;
  firstPrice: number; // virtual quote per virtual token at first sight
  price: number;
  realQuote: number; // SOL
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  trades: number;
  lastBuySlot: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  buySolAtEntry: number;
  sellSolAtEntry: number;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
let orderSeq = 0;
let startSlot = -1;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: null, firstPrice: 0, price: 0, realQuote: 0,
      buySol: 0, sellSol: 0, buyers: new Set(), trades: 0, lastBuySlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    const elapsed = batch.slot - startSlot;
    const orders: OrderInput[] = [];

    // Fold this batch's events into per-coin flow statistics. The shim has
    // already updated reserves; here we only add flow breadth and prices.
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.price = c.firstPrice;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) {
          c.buySol += sol;
          c.buyers.add(e.user);
          c.lastBuySlot = e.slot;
        } else {
          c.sellSol += sol;
        }
        c.trades += 1;
        c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.firstPrice === 0) c.firstPrice = c.price;
        c.realQuote = Number(BigInt(e.real_quote_reserves)) / SOL;
      }
    }
    // Keep held coins' prices fresh from marks too.
    for (const m of batch.marks) {
      const c = coins.get(m.mint);
      if (c) {
        c.price = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
        c.realQuote = Number(BigInt(m.real_quote_reserves)) / SOL;
      }
    }

    // --- exits first, so a freed slot can be reused in the same reply ---
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (!h) {
        const c = coins.get(mint);
        h = {
          entrySlot: batch.slot, peakRatio: 1, sellSent: false,
          buySolAtEntry: c?.buySol ?? 0, sellSolAtEntry: c?.sellSol ?? 0,
        };
        held.set(mint, h);
      }
      if (h.sellSent) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || pos.cost_lamports === 0n) continue;
      const value = Number(pos.token_amount) * c.price;
      const ratio = value / Number(pos.cost_lamports);
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = batch.slot - h.entrySlot;
      const flowFlip =
        c.sellSol - h.sellSolAtEntry > 1.6 * (c.buySol - h.buySolAtEntry) + 0.5 && age > 150;
      const exit =
        ratio >= 1.45 || // take profit
        (h.peakRatio >= 1.18 && ratio <= h.peakRatio * 0.86) || // trailing
        ratio <= 0.74 || // hard stop
        age > 2600 || // time stop, about 30 minutes
        flowFlip;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orderSeq += 1;
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: `s${orderSeq}`,
        });
        h.sellSent = true;
      }
    }
    // Forget holds the account no longer reports (filled sells, closes).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // --- entries ---
    // Guardrail pacing: 20 round trips needed. Relax the bar late if short.
    const shortfall = 24 - everBought.size;
    const relax = shortfall > 0 && elapsed > 26000 ? (elapsed > 40000 ? 2 : 1) : 0;
    const minBuyers = relax === 2 ? 5 : relax === 1 ? 8 : 12;
    const minRatio = relax === 2 ? 1.8 : relax === 1 ? 2.8 : 4.2;
    const minReal = relax === 2 ? 1.5 : relax === 1 ? 2.5 : 4.0;

    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // Rank candidates by flow strength so the best use the scarce slots.
    const candidates: { mint: string; score: number }[] = [];
    for (const [mint, c] of coins) {
      if (everBought.has(mint) || state.positions.has(mint)) continue;
      if (c.createdSlot === null) continue;
      const age = batch.slot - c.createdSlot;
      if (age < 12 || age > 2400) continue; // young, but past the first seconds
      if (c.buyers.size < minBuyers || c.trades < 10) continue;
      if (c.realQuote < minReal) continue;
      if (c.buySol < minRatio * (c.sellSol + 0.05)) continue;
      if (batch.slot - c.lastBuySlot > 240) continue; // demand still live
      if (c.firstPrice <= 0) continue;
      const run = c.price / c.firstPrice;
      if (run < 1.15 || run > 3.2) continue; // confirmed, not exhausted
      const score = c.buyers.size * Math.min(c.buySol, 12) * Math.min(run, 2.2);
      candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const { mint } of candidates) {
      if (slots <= 0 || everBought.size >= MAX_ENTRIES) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_STAKE) continue;
      const stake = cap < TARGET_STAKE ? cap : TARGET_STAKE;
      if (free < stake + tx) continue;
      orderSeq += 1;
      orders.push({
        side: 'buy', mint, quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: `b${orderSeq}`,
      });
      everBought.add(mint);
      free -= stake + tx;
      slots -= 1;
    }
    return orders;
  },
});
