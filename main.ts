// Core + Vol-Scaled Dip Ladder bot — stocks-race-24h-20261202-0400.
//
// Strategy (from the research brief, implemented from scratch):
//   CORE: on the first tradable batch, buy all four symbols at 10% of the
//     starting equity each ($100 per symbol, 40% invested) and never sell the
//     core tranches; only the end-of-window flatten closes them. The core
//     captures the slow drift that all four symbols showed on the dev window
//     with just 4 trades and minimal fees.
//   LADDER: per symbol, buy a $100 tranche whenever the trailing 30-bar
//     return is at or below a volatility-scaled dip threshold (NVDAX -100,
//     TSLAX -60, QQQX -40, SPYX -30 bps), at most 2 ladder tranches alive
//     per symbol. Sell the oldest ladder tranche (FIFO) when its gain from
//     its fill price reaches the matching bounce threshold (NVDAX +100,
//     TSLAX +60, QQQX +40, SPYX +30 bps), or the 30-bar return reaches
//     +100 bps (momentum cap, oldest tranche only), or it has been held
//     240 bars. A full-size round trip costs ~42 bps, so every ladder trade
//     must catch a move larger than that — the dip/bounce thresholds are set
//     well above it for the volatile symbols and the quiet symbols (QQQX,
//     SPYX) only trade on comparatively rare dips of their own scale.
//
// Deliberately NOT used: EMA-cross / trend-following (every variant lost
// money on the dev window and produced only 4-15 trades), momentum
// rotation (lost $8-$43 in research sims), RSI/Bollinger, ADX, shorts,
// leverage, wall clock, randomness, network, or any file outside the repo.
// Everything is deterministic: two runs on the same bars produce identical
// action logs. Prices are read only from the batches the harness sends.
//
// Accounting: amounts are quote units (1 USDC = 1,000,000 units). A tranche
// is created from the buy *fill* (fill price and filled qty), never from
// the intended notional, so the ledger always matches the real position.
// Core tranches are tagged and are never sold by the ladder logic.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// $100 core slice and $100 ladder tranche, in quote units (6 decimals).
// Core is 10% of starting equity per symbol (40% invested): the grid
// (core $75/$100/$125/$150 per symbol) peaks at $100 — it leaves $600 cash
// for the ladder, which buys more tranches than the $150 core while still
// capturing most of the drift. The $150 core scored lower on every axis
// (replica +$2.52 / 24 trades vs +$3.44 / 28 trades at $100).
const CORE_NOTIONAL = 100_000_000n;
const LADDER_NOTIONAL = 100_000_000n;
const MAX_LADDER_PER_SYMBOL = 2;
const MAX_SLIPPAGE_BPS = 300;
const MAX_HOLD_BARS = 240;
const MOMENTUM_CAP_BPS = 100n;

// Volatility-scaled dip / bounce thresholds, in basis points of the
// trailing 30-bar return / of the tranche gain from its fill price.
// NVDAX moves ~9.4 bps per minute (sd), TSLAX ~5.0, QQQX ~2.1, SPYX ~1.4,
// so the thresholds scale with each symbol's own noise.
const DIP_BPS: Record<Symbol, bigint> = {
  NVDAX: -100n,
  TSLAX: -60n,
  QQQX: -40n,
  SPYX: -30n,
};
const BOUNCE_BPS: Record<Symbol, bigint> = {
  NVDAX: 100n,
  TSLAX: 60n,
  QQQX: 40n,
  SPYX: 30n,
};

interface Tranche {
  symbol: Symbol;
  qty: bigint;
  entryPrice: bigint;
  entryBar: number;
  core: boolean;
}

// One tranche per filled buy, in fill order (FIFO per symbol).
const tranches: Tranche[] = [];
// client_id -> what kind of buy is in flight, so the fill can be tagged.
const pendingBuys = new Map<string, { symbol: Symbol; core: boolean }>();
// Close history per symbol, oldest first (one entry per bar the harness sent).
const closes = new Map<Symbol, bigint[]>();
// Core bought per symbol, so a symbol with no bar yet is retried next batch.
const coreBought = new Set<Symbol>();
let ladderCounter = 0;

function ret30Bps(symbol: Symbol): bigint | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length < 31) return null;
  const now = hist[hist.length - 1];
  const old = hist[hist.length - 31];
  if (old === 0n) return null;
  return ((now - old) * 10_000n) / old;
}

function ladderCount(symbol: Symbol): number {
  let n = 0;
  for (const t of tranches) if (t.symbol === symbol && !t.core) n++;
  return n;
}

function oldestLadder(symbol: Symbol): Tranche | null {
  for (const t of tranches) if (t.symbol === symbol && !t.core) return t;
  return null;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // 1) Fold the fills of the orders decided on the previous batch into
    //    the tranche ledger before deciding anything new.
    for (const fill of batch.fills) {
      const symbol = fill.symbol as Symbol;
      if (fill.status !== 'filled') {
        // A rejected buy simply never becomes a tranche; a rejected sell
        // leaves its tranche in place so the exit can be retried.
        pendingBuys.delete(fill.client_id);
        continue;
      }
      if (fill.side === 'buy') {
        const pending = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (pending !== undefined) {
          // NOTE: fill.fill_bar / decided_bar are bar TIMES (ms), not bar
          // indices — the fill resolves at this batch's bar, so the entry
          // bar is the current batch seq. (Using fill_bar as an index made
          // the 240-bar max-hold exit never fire: seq minus a millisecond
          // timestamp is always hugely negative.)
          tranches.push({
            symbol: pending.symbol,
            qty: BigInt(fill.qty),
            entryPrice: BigInt(fill.price),
            entryBar: state.seq,
            core: pending.core,
          });
        }
      } else {
        // A sell empties whole tranches, oldest first (FIFO).
        let remaining = BigInt(fill.qty);
        for (const t of tranches) {
          if (remaining === 0n) break;
          if (t.symbol !== symbol || t.core) continue;
          const take = t.qty < remaining ? t.qty : remaining;
          t.qty -= take;
          remaining -= take;
        }
        for (let i = tranches.length - 1; i >= 0; i--) {
          if (!tranches[i].core && tranches[i].qty === 0n) tranches.splice(i, 1);
        }
      }
    }

    // 2) Record this batch's closes.
    for (const bar of batch.bars) {
      const symbol = bar.symbol as Symbol;
      let hist = closes.get(symbol);
      if (hist === undefined) {
        hist = [];
        closes.set(symbol, hist);
      }
      hist.push(BigInt(bar.c));
    }

    if (state.warmingUp) return [];

    const orders: (BuyInput | SellInput)[] = [];
    let plannedSpend = 0n;
    const plannedBuy = new Map<Symbol, bigint>();

    // 3) CORE: buy each symbol once, $100, on the first tradable batch.
    for (const symbol of SYMBOLS) {
      if (coreBought.has(symbol)) continue;
      if (state.close(symbol) === null) continue;
      if (state.cash - plannedSpend < CORE_NOTIONAL) continue;
      const room = state.hello.caps.max_weight_bps === 0
        ? 0n
        : (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n;
      const held = state.positions.get(symbol);
      const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
      if (room - heldValue < CORE_NOTIONAL) continue;
      const id = `core-${symbol}`;
      pendingBuys.set(id, { symbol, core: true });
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: CORE_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      });
      plannedSpend += CORE_NOTIONAL;
      coreBought.add(symbol);
    }

    // 4) LADDER EXITS: sell every ladder tranche that meets an exit rule.
    //    A sell never funds a buy in the same reply, so exits are decided
    //    before entries and only state.cash funds the buys below.
    for (const symbol of SYMBOLS) {
      const close = state.close(symbol);
      if (close === null) continue;
      const ret30 = ret30Bps(symbol);
      const oldest = oldestLadder(symbol);
      for (const t of [...tranches]) {
        if (t.symbol !== symbol || t.core || t.qty === 0n) continue;
        const gainBps = ((close - t.entryPrice) * 10_000n) / t.entryPrice;
        const holdBars = state.seq - t.entryBar;
        const momentumExit =
          t === oldest && ret30 !== null && ret30 >= MOMENTUM_CAP_BPS;
        if (gainBps >= BOUNCE_BPS[symbol] || holdBars >= MAX_HOLD_BARS || momentumExit) {
          orders.push({
            side: 'sell',
            symbol,
            qty: t.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `sell-${symbol}-${state.seq}-${t.entryBar}`,
          });
        }
      }
    }

    // 5) LADDER ENTRIES: one $100 tranche per symbol per batch, only while
    //    the 30-bar return sits at or below the symbol's dip threshold,
    //    fewer than 2 ladder tranches are alive, and cash and the 50%
    //    position-weight cap leave room. A skipped buy is retried next
    //    batch if the dip is still there — never forced, never chased.
    for (const symbol of SYMBOLS) {
      const ret30 = ret30Bps(symbol);
      if (ret30 === null || ret30 > DIP_BPS[symbol]) continue;
      if (ladderCount(symbol) >= MAX_LADDER_PER_SYMBOL) continue;
      if (state.close(symbol) === null) continue;
      if (state.cash - plannedSpend < LADDER_NOTIONAL) continue;
      const room = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n;
      const held = state.positions.get(symbol);
      const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
      const alreadyPlanned = plannedBuy.get(symbol) ?? 0n;
      if (room - heldValue - alreadyPlanned < LADDER_NOTIONAL) continue;
      ladderCounter += 1;
      const id = `lad-${symbol}-${ladderCounter}`;
      pendingBuys.set(id, { symbol, core: false });
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: LADDER_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      });
      plannedSpend += LADDER_NOTIONAL;
      plannedBuy.set(symbol, alreadyPlanned + LADDER_NOTIONAL);
    }

    return orders;
  },
});
