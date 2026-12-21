// Graduation Runway
//
// A deterministic paper-trading bot for pump.fun bonding curves. The main
// trades ("core" trades) buy curves that already hold a meaningful amount of
// real SOL -- close to graduation, but not so far along that the move is
// over -- provided recent flow is buy-dominated and the price is not rolling
// over. Exits are purely mechanical: take-profit, stop-loss, a trailing
// stop once a trade has run, and time-based exits for trades that stall.
//
// Alongside the core trades, tiny "filler" trades in younger curves keep the
// distinct-coin round-trip pace on target when core setups are scarce. A
// drawdown guard shrinks stake size as equity falls below its peak and
// stops new entries altogether in a deep drawdown.
//
// No clock, no randomness, no environment access: every decision is a pure
// function of the batches the harness delivers.

import { runBot } from './vendor/makefun-bot.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000; // lamports per SOL, as a plain number

// --- entry parameters -------------------------------------------------------
const CORE_STAKE_SOL = 0.8; // desired core stake before caps and DD scaling
const CORE_MIN_STAKE_SOL = 0.05; // below this a core trade is not worth it
const CORE_REAL_MIN_SOL = 32; // real quote reserves window for core trades
const CORE_REAL_MAX_SOL = 82;
const FILLER_STAKE_SOL = 0.015; // tiny pacing trades
const FILLER_MIN_STAKE_SOL = 0.011;
const FILLER_REAL_MIN_SOL = 2;
const FILLER_REAL_MAX_SOL = 40;
const FILLER_MAX_CONCURRENT = 2; // held plus pending fillers

const MIN_CURVE_AGE_SLOTS = 50;
const MIN_TRADES_SEEN = 15;
const MIN_DISTINCT_BUYERS = 5;

const MOM_SHORT_SLOTS = 75; // momentum lookbacks, in slots
const MOM_LONG_SLOTS = 300;
const MOM_SHORT_MIN = -0.02; // core: not rolling over on the short window
const MOM_SHORT_MAX = 0.45; // core and filler: not already vertical
const CORE_MOM_LONG_MIN = -0.05;
const FILLER_MOM_LONG_MIN = 0.05; // fillers need a real longer trend
const CORE_BUY_SHARE_MIN = 0.5; // share of recent SOL flow that is buys
const FILLER_BUY_SHARE_MIN = 0.6;

const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 600;

// --- exit parameters --------------------------------------------------------
const CORE_TAKE_PROFIT = 0.8;
const CORE_STOP_LOSS = -0.18;
const TRAIL_ARM_GAIN = 0.15; // trailing stop arms once up this much
const TRAIL_OFF_PEAK = 0.08; // ... and fires this far below the peak
const CORE_HARD_HOLD_SLOTS = 1500;
const CORE_SOFT_HOLD_SLOTS = 200; // after this, a flat trade is cut
const CORE_SOFT_HOLD_GAIN = 0.03;
const FILLER_TAKE_PROFIT = 0.08;
const FILLER_STOP_LOSS = -0.08;
const FILLER_HARD_HOLD_SLOTS = 300;
const STALE_SLOTS = 250; // no trades for this long: get out

// --- pacing and drawdown guard ----------------------------------------------
const PACE_WINDOW_SLOTS = 90_000; // roughly the 6h replay window
const PACE_ROUND_TRIP_TARGET = 26; // distinct coins to round-trip in it
const START_EQUITY_SOL = 10;
const POSITION_VALUE_HAIRCUT = 0.9875; // value holdings slightly under mark

// --- per-mint tape ----------------------------------------------------------
// Everything remembered about one mint's trading history. Price history is
// kept sparse (one point every few slots) and flow only for the long
// momentum window, so memory stays bounded over a long replay.

interface PricePoint {
  slot: number;
  logPrice: number;
}

interface FlowEntry {
  slot: number;
  signedSol: number; // positive for buys, negative for sells
  buyer: string | null; // set on buys, for counting distinct buyers
}

interface Tape {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  history: PricePoint[];
  flow: FlowEntry[];
}

interface Holding {
  entrySlot: number;
  entryLogPrice: number;
  peakLogPrice: number;
  stakeSol: number;
  sellSent: boolean;
  filler: boolean;
}

interface Candidate {
  mint: string;
  core: boolean;
  score: number;
  stakeLamports: bigint;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Holding>();
const everBought = new Set<string>(); // a mint is only ever bought once
const pendingFiller = new Set<string>(); // buys in flight that are fillers
const pendingEntryPrice = new Map<string, number>(); // curve log price seen at decision time
const roundTripped = new Set<string>(); // distinct coins fully exited

let firstBatchSlot: number | null = null;
let peakEquitySol = START_EQUITY_SOL;

function tapeFor(mint: string, slot: number): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { firstSlot: slot, lastTradeSlot: slot, trades: 0, history: [], flow: [] };
    tapes.set(mint, tape);
  }
  return tape;
}

// Log of the curve's spot price (quote per token). Working in log space
// makes momentum a plain subtraction and gains a plain exp().
function logPriceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualQuote <= 0n || virtualToken <= 0n) return Number.NaN;
  return Math.log(Number(virtualQuote) / Number(virtualToken));
}

function recordPrice(tape: Tape, slot: number, logPrice: number): void {
  if (!Number.isFinite(logPrice)) return;
  const last = tape.history[tape.history.length - 1];
  if (last === undefined || slot - last.slot >= 5) {
    tape.history.push({ slot, logPrice });
  }
  // Keep about 360 slots of history, retaining one older point so a
  // lookback landing just past the cutoff still finds a price.
  const cutoff = slot - 360;
  let drop = 0;
  while (drop + 1 < tape.history.length && tape.history[drop + 1].slot <= cutoff) drop++;
  if (drop > 0) tape.history.splice(0, drop);
}

// The last recorded log price at or before the target slot, NaN if the
// tape does not reach back that far.
function logPriceAt(tape: Tape, targetSlot: number): number {
  let result = Number.NaN;
  for (const point of tape.history) {
    if (point.slot > targetSlot) break;
    result = point.logPrice;
  }
  return result;
}

// Two flow-quality reads over the long momentum window: what share of the
// SOL that moved was buys (rather than exits), and how many distinct
// wallets did that buying. A high share from many wallets is broad demand;
// the same share from one wallet is one actor who can leave just as fast.
function flowStats(tape: Tape, slot: number): { buyShare: number; buyers: number } {
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const entry of tape.flow) {
    if (entry.slot < slot - MOM_LONG_SLOTS) continue;
    if (entry.signedSol >= 0) {
      buySol += entry.signedSol;
      if (entry.buyer !== null) buyers.add(entry.buyer);
    } else {
      sellSol -= entry.signedSol;
    }
  }
  const total = buySol + sellSol;
  return { buyShare: total > 0 ? buySol / total : 0, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // --- fold this batch's events into the tapes ---------------------------
    const tradedThisBatch = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const tape = tapeFor(event.mint, event.slot);
        recordPrice(
          tape,
          event.slot,
          logPriceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        );
      } else if (event.event === 'TradeEvent') {
        const tape = tapeFor(event.mint, event.slot);
        tape.trades += 1;
        tape.lastTradeSlot = event.slot;
        tradedThisBatch.add(event.mint);
        recordPrice(
          tape,
          event.slot,
          logPriceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        );
        const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
        tape.flow.push({
          slot: event.slot,
          signedSol: event.is_buy ? sol : -sol,
          buyer: event.is_buy ? event.user : null,
        });
        const flowCutoff = event.slot - MOM_LONG_SLOTS;
        while (tape.flow.length > 0 && tape.flow[0].slot < flowCutoff) tape.flow.shift();
      }
    }

    // --- fold fills into the bookkeeping -----------------------------------
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          // Gains are measured from the curve price that justified the
          // order, recorded when the buy was placed.
          const entryLogPrice = pendingEntryPrice.get(fill.mint) ?? Number.NaN;
          pendingEntryPrice.delete(fill.mint);
          held.set(fill.mint, {
            entrySlot: fill.slot,
            entryLogPrice,
            peakLogPrice: entryLogPrice,
            stakeSol: Number(BigInt(fill.quote_lamports)) / LAMPORTS,
            sellSent: false,
            filler: pendingFiller.has(fill.mint),
          });
          pendingFiller.delete(fill.mint);
        } else {
          // Refused or failed: forget the attempt so the mint may retry.
          everBought.delete(fill.mint);
          pendingFiller.delete(fill.mint);
          pendingEntryPrice.delete(fill.mint);
        }
      } else if (fill.status === 'filled') {
        held.delete(fill.mint);
        roundTripped.add(fill.mint);
      } else {
        const holding = held.get(fill.mint);
        if (holding !== undefined) holding.sellSent = false;
      }
    }

    // Positions the harness closed on its own (curve completed, written
    // off, flattened) simply vanish from the account: count them done.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        roundTripped.add(mint);
      }
    }

    // --- drawdown guard ------------------------------------------------------
    let equitySol = Number(state.cash) / LAMPORTS;
    for (const [mint, position] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves <= 0n) continue;
      const valueLamports =
        (Number(position.token_amount) *
          (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves))) *
        POSITION_VALUE_HAIRCUT;
      equitySol += valueLamports / LAMPORTS;
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? (peakEquitySol - equitySol) / peakEquitySol : 0;
    const stakeScale = drawdown > 0.25 ? 0.4 : drawdown > 0.12 ? 0.7 : 1;
    const entriesBlocked = drawdown >= 0.4;

    // --- exits first ---------------------------------------------------------
    for (const [mint, holding] of held) {
      if (orders.length >= maxOrders) break;
      if (holding.sellSent) continue;
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (position === undefined || curve === undefined || curve.complete) continue;
      const currentLogPrice = logPriceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!Number.isFinite(currentLogPrice) || !Number.isFinite(holding.entryLogPrice)) continue;
      if (currentLogPrice > holding.peakLogPrice) holding.peakLogPrice = currentLogPrice;

      const gain = Math.exp(currentLogPrice - holding.entryLogPrice) - 1;
      const peakGain = Math.exp(holding.peakLogPrice - holding.entryLogPrice) - 1;
      const offPeak = 1 - Math.exp(currentLogPrice - holding.peakLogPrice);
      const age = slot - holding.entrySlot;
      const tape = tapes.get(mint);
      const stale = tape !== undefined && slot - tape.lastTradeSlot >= STALE_SLOTS;

      let exit: boolean;
      if (holding.filler) {
        exit =
          gain >= FILLER_TAKE_PROFIT ||
          gain <= FILLER_STOP_LOSS ||
          age >= FILLER_HARD_HOLD_SLOTS ||
          stale;
      } else {
        exit =
          gain >= CORE_TAKE_PROFIT ||
          gain <= CORE_STOP_LOSS ||
          (peakGain >= TRAIL_ARM_GAIN && offPeak >= TRAIL_OFF_PEAK) ||
          age >= CORE_HARD_HOLD_SLOTS ||
          (age >= CORE_SOFT_HOLD_SLOTS && gain < CORE_SOFT_HOLD_GAIN) ||
          stale;
      }
      if (!exit) continue;
      holding.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }

    // --- entries -------------------------------------------------------------
    if (!entriesBlocked && orders.length < maxOrders) {
      // Pacing: are distinct round trips keeping up with elapsed time?
      const elapsed = slot - firstBatchSlot;
      const banked = roundTripped.size + held.size;
      const needFiller = banked < (elapsed / PACE_WINDOW_SLOTS) * PACE_ROUND_TRIP_TARGET;

      let fillerConcurrent = pendingFiller.size;
      for (const holding of held.values()) if (holding.filler) fillerConcurrent += 1;

      const candidates: Candidate[] = [];
      for (const mint of tradedThisBatch) {
        if (everBought.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (curve === undefined || tape === undefined || curve.complete) continue;
        if (slot - tape.firstSlot < MIN_CURVE_AGE_SLOTS) continue;
        if (tape.trades < MIN_TRADES_SEEN) continue;

        const currentLogPrice = logPriceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (!Number.isFinite(currentLogPrice)) continue;
        const momShort = currentLogPrice - logPriceAt(tape, slot - MOM_SHORT_SLOTS);
        const momLong = currentLogPrice - logPriceAt(tape, slot - MOM_LONG_SLOTS);
        if (!Number.isFinite(momShort) || !Number.isFinite(momLong)) continue;

        const { buyShare, buyers } = flowStats(tape, slot);
        if (buyers < MIN_DISTINCT_BUYERS) continue;

        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const capLamports = state.maxBuyLamports(mint);
        const capSol = (Number(capLamports) / LAMPORTS) * 0.95;

        const isCore =
          realSol >= CORE_REAL_MIN_SOL &&
          realSol <= CORE_REAL_MAX_SOL &&
          momShort >= MOM_SHORT_MIN &&
          momShort <= MOM_SHORT_MAX &&
          momLong >= CORE_MOM_LONG_MIN &&
          buyShare >= CORE_BUY_SHARE_MIN;

        let core: boolean;
        let stakeSol: number;
        if (isCore) {
          core = true;
          stakeSol = Math.min(CORE_STAKE_SOL * stakeScale, capSol);
          if (stakeSol < CORE_MIN_STAKE_SOL) continue;
        } else if (
          needFiller &&
          fillerConcurrent < FILLER_MAX_CONCURRENT &&
          realSol >= FILLER_REAL_MIN_SOL &&
          realSol <= FILLER_REAL_MAX_SOL &&
          momLong >= FILLER_MOM_LONG_MIN &&
          momShort <= MOM_SHORT_MAX &&
          buyShare >= FILLER_BUY_SHARE_MIN
        ) {
          core = false;
          stakeSol = Math.min(FILLER_STAKE_SOL, capSol);
          if (stakeSol < FILLER_MIN_STAKE_SOL) continue;
        } else {
          continue;
        }

        const score =
          (core ? 10 : 0) +
          momShort +
          0.5 * momLong +
          0.3 * (buyShare - 0.5) +
          0.02 * Math.min(buyers, 20);
        candidates.push({
          mint,
          core,
          score,
          stakeLamports: BigInt(Math.floor(stakeSol * LAMPORTS)),
        });
      }

      candidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0,
      );

      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      for (const candidate of candidates) {
        if (orders.length >= maxOrders || freeSlots <= 0) break;
        if (!candidate.core && fillerConcurrent >= FILLER_MAX_CONCURRENT) continue;
        if (freeCash < candidate.stakeLamports + txFee) continue;
        freeCash -= candidate.stakeLamports + txFee;
        freeSlots -= 1;
        if (!candidate.core) fillerConcurrent += 1;
        everBought.add(candidate.mint);
        if (!candidate.core) pendingFiller.add(candidate.mint);
        const curve = state.curves.get(candidate.mint);
        if (curve !== undefined) {
          pendingEntryPrice.set(
            candidate.mint,
            logPriceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
          );
        }
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: candidate.stakeLamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    // --- occasional tape cleanup ---------------------------------------------
    if (slot % 5000 < 3) {
      for (const [mint, tape] of tapes) {
        if (!held.has(mint) && slot - tape.lastTradeSlot > 20_000) tapes.delete(mint);
      }
    }

    return orders;
  },
});
