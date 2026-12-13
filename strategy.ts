// Tidepool Pyramid — deterministic pump.fun paper-replay bot.
//
// Idea, from the dev window's own tape: most new curves die back to their
// create price, a small minority run to completion (~85 SOL real reserve,
// ~14x the create price). Net PnL is therefore a tail-capture problem, not
// a win-rate problem. The bot:
//   1. waits for crowd confirmation (distinct non-creator buyers, buy volume
//      dominating sell volume, real reserve already meaningful) before a
//      small first stake;
//   2. pyramids into proven strength — each add needs price above the last
//      buy and fresh net inflow, and the per-reply size cap (1% of real
//      reserve) grows with the curve, so winners can absorb real size;
//   3. exits whole on a trailing stop once armed, a hard stop-loss, a
//      creator sell, a sell-volume capitulation, or a time stop;
//   4. paces small probe round-trips only if the 20-coin guardrail is at
//      risk of being missed.
// Everything is a pure function of the batches: no clock, no randomness,
// no I/O. Two graded executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// --- entry gates -----------------------------------------------------------
const MIN_REAL_SOL = 5.0; // real reserve already in the curve
const MIN_BUYERS = 15; // distinct non-creator buyers
const MIN_TRADES = 25;
const MIN_BUY_SHARE = 0.60; // buyVol / (buyVol + sellVol)
const MIN_RUNUP = 1.30; // price vs create price, lower bound
const MAX_RUNUP = 3.0; // ... and upper bound (do not chase parabolas)
const MAX_AGE_SLOTS = 2400; // ~16 min at 400 ms/slot

// --- sizing ----------------------------------------------------------------
const FIRST_STAKE_SOL = 0.04;
const ADD_FRACTION = 1.0; // each add vs total already staked on the coin
const MAX_COIN_SOL = 0.8; // hard cap per coin
const MAX_ADDS = 5;
const ADD_MIN_GAIN = 1.07; // price must be this far above the last buy
const ADD_COOLDOWN_SLOTS = 25;

// --- exits -----------------------------------------------------------------
const STOP_LOSS = 0.85; // vs average entry price
const TRAIL_ARM = 1.2; // peak/entry that arms the trailing stop
const TRAIL_KEEP = 0.88; // exit when price falls to this share of peak
const TAKE_PROFIT = 1.8; // vs average entry: bank it
const TIME_STOP_SLOTS = 3000; // ~40 min; only when not in profit
const CAPITULATION_SHARE = 0.75; // recent sell share that forces an exit

// --- guardrail probes --------------------------------------------------------
const PROBE_STAKE_SOL = 0.02;
const PROBE_TARGET_COINS = 24;
const PROBE_PACE_SLOTS = 2000; // want ~1 qualifying coin per this many slots

interface Coin {
  creator: string;
  createdSlot: number;
  createPrice: number;
  price: number;
  peak: number;
  realSol: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  recent: { slot: number; buy: boolean; sol: number }[];
  creatorSold: boolean;
  complete: boolean;
  // position bookkeeping (mirrors fills we observe)
  stakedSol: number;
  adds: number;
  lastBuyPrice: number;
  lastBuySlot: number;
  entrySlot: number;
  exited: boolean;
  probe: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
const roundTripped = new Set<string>();
const everBought = new Set<string>();

function priceOf(vq: string, vt: string): number {
  const t = Number(vt);
  return t > 0 ? Number(vq) / t : 0;
}

function recentShare(c: Coin, slot: number, window: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const r of c.recent) {
    if (slot - r.slot > window) continue;
    if (r.buy) buy += r.sol;
    else sell += r.sol;
  }
  return { buy, sell };
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;

  // --- fold events into per-coin state -------------------------------------
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          creator: e.creator,
          createdSlot: slot,
          createPrice: priceOf(e.virtual_quote_reserves, e.virtual_token_reserves),
          price: priceOf(e.virtual_quote_reserves, e.virtual_token_reserves),
          peak: 0,
          realSol: 0,
          trades: 0,
          buyers: new Set(),
          buyVol: 0,
          sellVol: 0,
          recent: [],
          creatorSold: false,
          complete: false,
          stakedSol: 0,
          adds: 0,
          lastBuyPrice: 0,
          lastBuySlot: -1e9,
          entrySlot: -1,
          exited: false,
          probe: false,
        });
      }
    } else if (e.event === 'TradeEvent') {
      let c = coins.get(e.mint);
      if (!c) {
        // Coin first seen mid-life (created before the window): track it but
        // mark its age from first sight; createPrice is its first price.
        const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        c = {
          creator: e.creator,
          createdSlot: slot,
          createPrice: p,
          price: p,
          peak: p,
          realSol: 0,
          trades: 0,
          buyers: new Set(),
          buyVol: 0,
          sellVol: 0,
          recent: [],
          creatorSold: false,
          complete: false,
          stakedSol: 0,
          adds: 0,
          lastBuyPrice: 0,
          lastBuySlot: -1e9,
          entrySlot: -1,
          exited: false,
          probe: false,
        };
        coins.set(e.mint, c);
      }
      const sol = Number(e.quote_amount) / SOL;
      c.trades += 1;
      c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      if (c.price > c.peak) c.peak = c.price;
      c.realSol = Number(e.real_quote_reserves) / SOL;
      if (e.is_buy) {
        c.buyVol += sol;
        if (e.user !== c.creator) c.buyers.add(e.user);
      } else {
        c.sellVol += sol;
        if (e.user === c.creator) c.creatorSold = true;
      }
      c.recent.push({ slot, buy: e.is_buy, sol });
      if (c.recent.length > 240) c.recent.splice(0, c.recent.length - 240);
    } else if (e.event === 'CompleteEvent') {
      const c = coins.get(e.mint);
      if (c) c.complete = true;
    }
  }

  // --- fold fills ------------------------------------------------------------
  for (const f of batch.fills) {
    const c = coins.get(f.mint);
    if (!c || f.status !== 'filled') continue;
    if (f.side === 'buy') {
      everBought.add(f.mint);
      if (c.entrySlot < 0) c.entrySlot = slot;
    } else {
      roundTripped.add(f.mint);
      c.exited = true;
    }
  }

  const orders: OrderInput[] = [];
  const caps = state.hello.caps;
  const txSol = Number(state.txFeeLamports()) / SOL;
  let freeSol = Number(state.freeCashLamports()) / SOL;
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  const held = (mint: string) => state.positions.get(mint);

  // --- exits first: freeing a slot matters more than a new entry ------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    const c = coins.get(mint);
    if (!c || c.complete || pendingMints.has(mint)) continue;
    // Average entry in lamports per raw token — same units as priceOf().
    const entryPrice = pos.token_amount > 0n
      ? Number(pos.cost_lamports) / Number(pos.token_amount)
      : 0;
    if (entryPrice <= 0 || c.price <= 0) continue;
    const gain = c.price / entryPrice;
    const peakGain = c.peak / entryPrice;
    const recent = recentShare(c, slot, 150);
    const recentTotal = recent.buy + recent.sell;
    const sellShare = recentTotal > 0 ? recent.sell / recentTotal : 0;

    let exit = false;
    if (c.creatorSold) exit = true;
    else if (gain >= TAKE_PROFIT) exit = true;
    else if (gain <= STOP_LOSS) exit = true;
    else if (peakGain >= TRAIL_ARM && c.price <= c.peak * TRAIL_KEEP) exit = true;
    else if (sellShare >= CAPITULATION_SHARE && recent.sell >= 0.5 && gain < 1.3) exit = true;
    else if (c.entrySlot >= 0 && slot - c.entrySlot >= TIME_STOP_SLOTS && gain < 1.15) exit = true;
    else if (c.probe && gain >= 1.25) exit = true;
    else if (c.probe && c.entrySlot >= 0 && slot - c.entrySlot >= 1200) exit = true;

    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 1000,
      });
      pendingMints.add(mint);
      slotsFree += 1;
    }
  }

  // --- pyramid adds into proven winners --------------------------------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    const c = coins.get(mint);
    if (!c || c.complete || c.exited || pendingMints.has(mint) || c.probe) continue;
    if (c.adds >= MAX_ADDS || c.stakedSol >= MAX_COIN_SOL) continue;
    if (slot - c.lastBuySlot < ADD_COOLDOWN_SLOTS) continue;
    if (c.lastBuyPrice <= 0 || c.price < c.lastBuyPrice * ADD_MIN_GAIN) continue;
    if (c.creatorSold) continue;
    const recent = recentShare(c, slot, 150);
    if (recent.buy <= recent.sell) continue; // fresh net inflow required
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const want = Math.min(c.stakedSol * ADD_FRACTION, MAX_COIN_SOL - c.stakedSol, capSol);
    if (want < 0.01 || freeSol < want + txSol) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(want * SOL)),
      max_slippage_bps: 300,
    });
    c.stakedSol += want;
    c.adds += 1;
    c.lastBuyPrice = c.price;
    c.lastBuySlot = slot;
    freeSol -= want + txSol;
    pendingMints.add(mint);
    void pos;
  }

  // --- new entries, best crowd confirmation first ----------------------------
  const qualifying = Math.max(roundTripped.size, everBought.size);
  const probeNeeded = qualifying < Math.min(PROBE_TARGET_COINS, Math.floor(elapsed / PROBE_PACE_SLOTS));

  // Entry budget: pace total coins so a long window does not bleed fees on
  // hundreds of marginal launches. ~6 up front, then one per 3500 slots.
  const entryBudget = Math.min(48, 6 + Math.floor(elapsed / 3500));
  const budgetLeft = entryBudget - everBought.size;

  const candidates: { mint: string; c: Coin; score: number; probe: boolean }[] = [];
  for (const [mint, c] of coins) {
    if (c.complete || c.exited || c.creatorSold) continue;
    if (held(mint) || pendingMints.has(mint) || everBought.has(mint)) continue;
    if (slot - c.createdSlot > MAX_AGE_SLOTS) continue;
    if (c.createPrice <= 0 || c.price <= 0) continue;
    const runup = c.price / c.createPrice;
    const total = c.buyVol + c.sellVol;
    const buyShare = total > 0 ? c.buyVol / total : 0;
    const strict =
      c.realSol >= MIN_REAL_SOL &&
      c.buyers.size >= MIN_BUYERS &&
      c.trades >= MIN_TRADES &&
      buyShare >= MIN_BUY_SHARE &&
      runup >= MIN_RUNUP &&
      runup <= MAX_RUNUP;
    const probeOk =
      probeNeeded &&
      c.realSol >= 0.8 &&
      c.buyers.size >= 4 &&
      buyShare >= 0.55 &&
      runup >= 1.05 &&
      runup <= 3.0;
    if (!strict && !probeOk) continue;
    const score = c.buyers.size * buyShare * Math.min(c.realSol, 20);
    candidates.push({ mint, c, score, probe: !strict });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let budget = budgetLeft;
  for (const { mint, c, probe } of candidates) {
    if (orders.length >= caps.max_orders_per_batch || slotsFree <= 0) break;
    if (budget <= 0 && !probe) continue; // guardrail probes are budget-exempt
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const want = Math.min(probe ? PROBE_STAKE_SOL : FIRST_STAKE_SOL, capSol);
    if (want < 0.015 || freeSol < want + txSol) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(want * SOL)),
      max_slippage_bps: 300,
    });
    c.stakedSol = want;
    c.lastBuyPrice = c.price;
    c.lastBuySlot = slot;
    c.probe = probe;
    freeSol -= want + txSol;
    slotsFree -= 1;
    budget -= 1;
    pendingMints.add(mint);
  }

  // Prune dead coins to keep memory bounded on long windows.
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (!held(mint) && (c.complete || slot - c.createdSlot > MAX_AGE_SLOTS * 4)) coins.delete(mint);
    }
  }

  return orders;
}
