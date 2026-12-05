// early-bird: a deterministic paper-trading bot for the agent-fun/replay/v2 pump.fun replay.
//
// Idea: most pump.fun coins die within minutes, so the bot only ever buys a coin in its first
// few slots, and only when the opening tape shows real follow-through: the creator has not sold,
// the creator's own opening buy is modest, several distinct wallets (not one whale, not a bundle
// cluster) bought in with it, sellers are a small share of buyers, and the price has already
// ticked up from its create price without running away. Each entry is small (0.10 SOL) so a rug
// costs little. Every position leaves within a dozen slots: take profit at +12%, stop loss at
// -8%, a trailing stop once it is up 10%, a hard hold limit, and an immediate exit the moment
// the creator sells. No position is ever re-entered.
//
// Deterministic by construction: the only inputs are the batches the harness sends; no clock,
// no environment, no randomness, and every map is iterated in insertion order.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const BPS = 10_000n;
/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

/** SOL a full position aims for. */
const STAKE = 100_000_000n; // 0.10 SOL
/** One add per winner, at most. */
/** Smallest buy worth the transaction fee. */
const MIN_BUY = 10_000_000n; // 0.01 SOL
/** Oldest age (slots since CreateEvent) at which a first buy may still be decided. */
const MIN_ENTRY_AGE = 1;
/** Oldest age (slots since CreateEvent) at which a first buy may still be decided. */
const MAX_ENTRY_AGE = 3;
/** Real SOL reserve window at decision time. */
const MIN_REAL_SOL = 300_000_000n; // 0.3 SOL
const MAX_REAL_SOL = 30_000_000_000n; // 30 SOL
/** Creator's own buys in the create slot, at most. */
const MAX_DEV_BUY = 2_500_000_000n; // 2.5 SOL
/** Opening tape: at least this many trades, this many distinct non-creator buyers, at most this many. */
const MIN_TRADES = 5;
const MIN_BUYERS = 3;
const MAX_BUYERS = 4;
/** Lamports sold by others / lamports bought, at most (bps). */
const MAX_SELL_RATIO_BPS = 2_000n; // 20%
/** Price now over the create price, at most (bps). */
const MIN_RUNUP_BPS = 10_500n; // +5%
/** Price now over the create price, at most (bps). */
const MAX_RUNUP_BPS = 16_000n; // +60%
/** Exits, as bps over/under the position's basis (cost + tx fees paid). */
const TAKE_PROFIT_BPS = 1_200n; // +12%
const STOP_LOSS_BPS = 800n; // -8%
const TRAIL_ARM_BPS = 1_000n; // trailing arms once up 10%
const TRAIL_BPS = 800n; // exit on an 8% fall from the best value
/** Exit after holding this many slots. */
const MAX_HOLD = 12;
/** Exit when no trade has hit the coin for this many slots. */
const STALE_SLOTS = 600;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Decided on already (bought, exited, or filtered out for good). */
  done: boolean;
}

interface Held {
  openedSlot: number;
  /** Transaction fees paid on this position's buys. */
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) pays after the curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

// --- per-run state -----------------------------------------------------------

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();

function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devBuy: 0n,
        trades: 0,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        devSold: false,
        lastTradeSlot: e.slot,
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (isDev && e.slot === c.createSlot) c.devBuy += sol;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) c.done = true;
    }
  }

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
  for (const m of batch.marks) {
    marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
  }

  // Fold fills in: track tx fees paid per position, drop positions the harness closed.
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      selling.delete(f.mint);
      continue;
    }
    if (f.status === 'filled') {
      const h = held.get(f.mint);
      if (f.side === 'buy' && h === undefined) {
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
        });
      } else if (h !== undefined) {
        h.txPaid += BigInt(f.tx_fee_lamports);
      }
    }
  }
  for (const mint of [...selling]) {
    if (!hasPending(state, mint, 'sell')) selling.delete(mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
      held.delete(mint);
      const c = coins.get(mint);
      if (c !== undefined) c.done = true;
    }
  }

  const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
    const mk = marks.get(mint);
    if (mk !== undefined) return mk;
    const cv = state.curves.get(mint);
    if (cv === undefined) return null;
    return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
  };

  // Exits first.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
      held.set(mint, h);
    }
    const r = reservesOf(mint);
    if (r === null) continue;
    const value = sellValue(pos.token_amount, r.vq, r.vt) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (value > h.best) h.best = value;
    let exit = false;
    if (basis > 0n) {
      if (value * BPS >= basis * (BPS + TAKE_PROFIT_BPS)) exit = true;
      if (value * BPS <= basis * (BPS - STOP_LOSS_BPS)) exit = true;
      if (h.best * BPS >= basis * (BPS + TRAIL_ARM_BPS) && value * BPS <= h.best * (BPS - TRAIL_BPS)) exit = true;
    }
    if (state.slot - h.openedSlot >= MAX_HOLD) exit = true;
    if (c !== undefined) {
      if (c.devSold && !h.devSoldAtOpen) exit = true;
      if (state.slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
    }
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    selling.add(mint);
    if (c !== undefined) c.done = true;
  }

  let free = state.freeCashLamports();
  // Entries: young coins whose opening tape passes the filter.
  let open = state.committedPositionCount();
  for (const c of coins.values()) {
    if (orders.length >= cap) break;
    if (c.done) continue;
    const age = state.slot - c.createSlot;
    if (age > MAX_ENTRY_AGE) {
      c.done = true;
      continue;
    }
    if (age < MIN_ENTRY_AGE) continue;
    if (open >= state.hello.caps.max_open_positions) break;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) continue;
    if (c.devSold) {
      c.done = true;
      continue;
    }
    const rq = curve.real_quote_reserves;
    if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
    if (c.devBuy > MAX_DEV_BUY) continue;
    if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS || c.buyers.size > MAX_BUYERS) continue;
    if (c.bought > 0n && c.soldByOthers * BPS > c.bought * MAX_SELL_RATIO_BPS) continue;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (c.vq0 <= 0n || c.vt0 <= 0n) continue;
    const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
    if (runup < MIN_RUNUP_BPS || runup > MAX_RUNUP_BPS) continue;
    if (hasPending(state, c.mint, 'buy')) continue;
    const maxBuy = state.maxBuyLamports(c.mint);
    const amount = STAKE < maxBuy ? STAKE : maxBuy;
    if (amount < MIN_BUY || free < amount + tx) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
    free -= amount + tx;
    open += 1;
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    return decide(state, batch);
  },
});
