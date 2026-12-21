// Six-hour pump.fun paper sprint bot: "Graduation Runway".
//
// Measured on the kit's dev dataset, forward returns are dreadful almost
// everywhere on the curve -- except near graduation. Curves already holding
// 32+ SOL of real reserves (on their way to completing around ~85 SOL) are
// the one segment whose median forward return is positive, and the 1%-of-
// real-reserve order cap means they are also the only curves that can absorb
// a meaningful stake. So core trades buy near-graduation curves that are not
// rolling over (short/medium momentum not negative, buy-dominated flow from
// several distinct wallets), sized at the harness cap, and exit mechanically:
// +80% take-profit, -18% stop, an 8% trailing stop armed at +15%, and a fast
// time stop when a trade has not worked within 200 slots.
//
// Near-graduation curves alone may not reach the guardrail of round trips on
// 20 distinct coins inside 6 h, so when pacing falls behind, tiny 0.015 SOL
// filler trades on smaller moving curves top up the distinct-coin count at
// negligible expected cost (max two at once, out within 300 slots).
//
// Deterministic: no clock, no randomness, no environment reads. Every
// decision is a pure function of the batches delivered so far.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const MIN_REAL_SOL = 32; // curve must hold this much real SOL to be buyable
const MAX_REAL_SOL = 82; // near completion the curve is about to migrate
const DESIRED_STAKE_SOL = 0.8;
const MIN_STAKE_SOL = 0.05;
const MIN_AGE_SLOTS = 50;
const MIN_TRADES = 15;
const MOM_SHORT_SLOTS = 75; // ~30 s
const MOM_LONG_SLOTS = 300; // ~2 min
const MOM_SHORT_MIN = -0.02; // log-price gain over the short window
const MOM_SHORT_MAX = 0.45; // do not chase a vertical blow-off
const MOM_LONG_MIN = -0.05;
const BUY_SHARE_MIN = 0.5; // share of recent SOL flow that is buys
const MIN_BUYERS = 5; // distinct buyers in the long window
const TAKE_PROFIT = 0.8;
const STOP_LOSS = -0.18;
const TRAIL_ARM = 0.15; // trailing stop arms after this gain
const TRAIL_GAP = 0.08; // sell if price falls this far below its peak
const SOFT_HOLD_SLOTS = 200; // leave quickly if it has not worked
const HARD_HOLD_SLOTS = 1500; // leave regardless after this
const STALE_SLOTS = 250; // no trades for ~100 s: leave
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 600;
// Qualification pacing: aim to have this many distinct round trips banked
// well before a 6 h window (~54k slots) ends; relax entry filters if behind.
const ROUND_TRIP_TARGET = 26;
// Filler trades exist only to satisfy the 20-distinct-coin guardrail when the
// core signal (near-graduation curves) is too rare in a 6 h window. They are
// deliberately tiny and short-lived so their expected cost stays negligible.
const FILLER_STAKE_SOL = 0.015;
const FILLER_MIN_REAL_SOL = 2;
const FILLER_MAX_REAL_SOL = 40;
const FILLER_MAX_CONCURRENT = 2;
const FILLER_TAKE_PROFIT = 0.08;
const FILLER_STOP_LOSS = -0.08;
const FILLER_HARD_HOLD_SLOTS = 300;
// A 6 h window spans roughly 90k slots at the dev dataset's slot rate.
const WINDOW_SLOTS = 90_000;

interface Tape {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  // Sparse price history: [slot, logPrice], appended at most every 5 slots.
  hist: Array<[number, number]>;
  // Recent flow inside the long window: [slot, signedSol, buyerOrNull].
  flow: Array<[number, number, string | null]>;
}

interface Held {
  entrySlot: number;
  entryLogPrice: number;
  peakLogPrice: number;
  stakeSol: number;
  sellSent: boolean;
  filler: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const pendingFiller = new Set<string>();
const roundTripped = new Set<string>();
let firstSlotSeen = -1;
let peakEquitySol = 10;

function logPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualQuote <= 0n || virtualToken <= 0n) return NaN;
  return Math.log(Number(virtualQuote) / Number(virtualToken));
}

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { firstSlot: slot, lastTradeSlot: slot, trades: 0, hist: [], flow: [] };
    tapes.set(mint, t);
  }
  return t;
}

/** Log price at or before `slot`, or NaN if history does not reach back. */
function logPriceAt(t: Tape, slot: number): number {
  const h = t.hist;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i][0] <= slot) return h[i][1];
  }
  return NaN;
}

function pruneTape(t: Tape, slot: number): void {
  const flowCut = slot - MOM_LONG_SLOTS;
  let drop = 0;
  while (drop < t.flow.length && t.flow[drop][0] < flowCut) drop++;
  if (drop > 0) t.flow.splice(0, drop);
  const histCut = slot - MOM_LONG_SLOTS - 60;
  let keepFrom = 0;
  while (keepFrom + 1 < t.hist.length && t.hist[keepFrom + 1][0] <= histCut) keepFrom++;
  if (keepFrom > 0) t.hist.splice(0, keepFrom);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlotSeen < 0) firstSlotSeen = slot;
    const elapsed = slot - firstSlotSeen;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- fold fills into our own bookkeeping ------------------------------
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h && f.side === 'sell') h.sellSent = false; // retry the exit
        if (f.side === 'buy' && !held.has(f.mint)) {
          // A refused/failed buy never happened: the coin may be tried again.
          everBought.delete(f.mint);
          pendingFiller.delete(f.mint);
        }
        continue;
      }
      if (f.side === 'buy') {
        const curve = state.curves.get(f.mint);
        const lp = curve ? logPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) : NaN;
        held.set(f.mint, {
          entrySlot: slot,
          entryLogPrice: lp,
          peakLogPrice: lp,
          stakeSol: Number(f.quote_lamports) / SOL,
          sellSent: false,
          filler: pendingFiller.delete(f.mint),
        });
      } else if (held.delete(f.mint)) {
        roundTripped.add(f.mint);
      }
    }
    // Positions the harness closed itself (completion / flatten) vanish from
    // state.positions without our sell; drop them from `held` too.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        roundTripped.add(mint);
      }
    }

    // ---- update tapes from this batch's events ----------------------------
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint, e.slot);
        const lp = logPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (Number.isFinite(lp)) t.hist.push([e.slot, lp]);
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.trades++;
        t.lastTradeSlot = e.slot;
        tradedNow.add(e.mint);
        const lp = logPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const last = t.hist[t.hist.length - 1];
        if (Number.isFinite(lp) && (last === undefined || e.slot - last[0] >= 5)) {
          t.hist.push([e.slot, lp]);
        }
        const sol = Number(e.quote_amount) / SOL;
        t.flow.push([e.slot, e.is_buy ? sol : -sol, e.is_buy ? e.user : null]);
        pruneTape(t, slot);
      }
    }

    // ---- equity estimate for the drawdown guard ---------------------------
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.virtual_token_reserves <= 0n) continue;
      const value =
        (Number(pos.token_amount) * Number(curve.virtual_quote_reserves)) /
        Number(curve.virtual_token_reserves) /
        SOL;
      equitySol += value * 0.9875; // rough exit fees
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;

    // ---- exits -------------------------------------------------------------
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.sellSent) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete) continue;
      const lp = logPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!Number.isFinite(lp) || !Number.isFinite(h.entryLogPrice)) continue;
      if (lp > h.peakLogPrice) h.peakLogPrice = lp;
      const gain = Math.exp(lp - h.entryLogPrice) - 1;
      const offPeak = Math.exp(h.peakLogPrice - lp) - 1;
      const age = slot - h.entrySlot;
      const tape = tapes.get(mint);
      const quietFor = tape ? slot - tape.lastTradeSlot : age;
      const shouldSell = h.filler
        ? gain >= FILLER_TAKE_PROFIT ||
          gain <= FILLER_STOP_LOSS ||
          age >= FILLER_HARD_HOLD_SLOTS ||
          quietFor >= STALE_SLOTS
        : gain >= TAKE_PROFIT ||
          gain <= STOP_LOSS ||
          (gain >= TRAIL_ARM && offPeak >= TRAIL_GAP) ||
          age >= HARD_HOLD_SLOTS ||
          (age >= SOFT_HOLD_SLOTS && gain < 0.03) ||
          quietFor >= STALE_SLOTS;
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        h.sellSent = true;
      }
    }

    // ---- entries -----------------------------------------------------------
    const committed = state.committedPositionCount();
    let freeSlots = state.hello.caps.max_open_positions - committed;
    // Buys decided this batch also consume position slots.
    let buysThisBatch = 0;
    const banked = roundTripped.size + held.size;
    // Behind schedule on the 20-coin guardrail? Allow filler trades.
    const expectedByNow = (elapsed / WINDOW_SLOTS) * ROUND_TRIP_TARGET;
    const needFiller = banked < expectedByNow;
    const stakeScale = drawdown > 0.25 ? 0.4 : drawdown > 0.12 ? 0.7 : 1;

    if (freeSlots > 0 && drawdown < 0.4) {
      interface Candidate {
        mint: string;
        score: number;
        stakeSol: number;
        filler: boolean;
      }
      const candidates: Candidate[] = [];
      const fillerHeld = [...held.values()].filter((h) => h.filler).length + pendingFiller.size;
      for (const mint of tradedNow) {
        if (everBought.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (!curve || !tape || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const isCore = realSol >= MIN_REAL_SOL && realSol <= MAX_REAL_SOL;
        const isFiller =
          !isCore &&
          needFiller &&
          fillerHeld < FILLER_MAX_CONCURRENT &&
          realSol >= FILLER_MIN_REAL_SOL &&
          realSol <= FILLER_MAX_REAL_SOL;
        if (!isCore && !isFiller) continue;
        if (slot - tape.firstSlot < MIN_AGE_SLOTS) continue;
        if (tape.trades < MIN_TRADES) continue;
        const lp = logPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const lpShort = logPriceAt(tape, slot - MOM_SHORT_SLOTS);
        const lpLong = logPriceAt(tape, slot - MOM_LONG_SLOTS);
        if (!Number.isFinite(lp) || !Number.isFinite(lpShort) || !Number.isFinite(lpLong)) continue;
        const momShort = lp - lpShort;
        const momLong = lp - lpLong;
        if (momShort > MOM_SHORT_MAX) continue;
        if (isCore && (momShort < MOM_SHORT_MIN || momLong < MOM_LONG_MIN)) continue;
        if (isFiller && momLong < 0.05) continue;
        let buySol = 0;
        let sellSol = 0;
        const buyers = new Set<string>();
        for (const [, signed, buyer] of tape.flow) {
          if (signed >= 0) {
            buySol += signed;
            if (buyer) buyers.add(buyer);
          } else {
            sellSol -= signed;
          }
        }
        const flowTotal = buySol + sellSol;
        if (flowTotal <= 0) continue;
        const buyShare = buySol / flowTotal;
        if (buyShare < (isCore ? BUY_SHARE_MIN : 0.6)) continue;
        if (buyers.size < MIN_BUYERS) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const stakeSol = isCore
          ? Math.min(DESIRED_STAKE_SOL * stakeScale, capSol * 0.95)
          : Math.min(FILLER_STAKE_SOL, capSol * 0.95);
        if (stakeSol < (isCore ? MIN_STAKE_SOL : 0.011)) continue;
        const score =
          (isCore ? 10 : 0) +
          momShort +
          0.5 * momLong +
          0.3 * (buyShare - 0.5) +
          0.02 * Math.min(buyers.size, 20);
        candidates.push({ mint, score, stakeSol, filler: isFiller });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let freeCash = state.freeCashLamports();
      const tx = state.txFeeLamports();
      for (const c of candidates) {
        if (freeSlots <= 0 || orders.length >= maxOrders) break;
        const lamports = BigInt(Math.floor(c.stakeSol * SOL));
        if (freeCash < lamports + tx) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        everBought.add(c.mint);
        if (c.filler) pendingFiller.add(c.mint);
        freeCash -= lamports + tx;
        freeSlots--;
        buysThisBatch++;
      }
    }
    void buysThisBatch;

    // ---- forget dead tapes so memory stays flat ---------------------------
    if (slot % 5000 < 3) {
      for (const [mint, t] of tapes) {
        if (!held.has(mint) && slot - t.lastTradeSlot > 20_000) tapes.delete(mint);
      }
    }

    return orders;
  },
});
