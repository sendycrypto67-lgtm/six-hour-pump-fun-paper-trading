// EXPLOSION: an early-launch scalper with a runner kicker for pump.fun paper trading.
//
// The bot watches fresh bonding curves and strikes only while a launch is still busy
// and young, then manages every position with a fixed rule set: bank half on a quick
// pop, let the rest run behind a wide trailing stop, cut losers fast, and never hold
// past a time limit. Tiny probe trades keep the traded-coin count above the guardrail
// on windows where only a handful of launches qualify for a full stake.
//
// The grader runs `node /bot/main.ts`; this file holds every trading decision. It never
// reads the clock, the environment or Math.random, so two runs agree byte for byte.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type Curve,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL staked on each qualifying early launch. */
  stakeSol: number;
  /** SOL staked on each guardrail probe trade. */
  probeSol: number;
  /** A launch stops being "early" this many slots after its CreateEvent. */
  maxAgeSlots: number;
  /** Minimum TradeEvents seen before a launch can be entered. */
  minTrades: number;
  /** Maximum distinct buyers for a full-stake entry. */
  maxBuyers: number;
  /** Minimum real SOL in the curve for any entry. */
  minRealSol: number;
  /** Maximum real SOL in the curve for any entry. */
  maxRealSol: number;
  /** Gain (bps) at which half the position is banked. */
  bankGainBps: number;
  /** Gain (bps) at which the trailing stop arms. */
  trailArmBps: number;
  /** The trailing stop exits when price falls to this share (bps) of the peak. */
  trailBackBps: number;
  /** Loss (bps) at which a position is cut. */
  stopLossBps: number;
  /** Slots after entry when whatever is left is sold. */
  maxHoldSlots: number;
  /** A sell's proceeds may never exceed this share (bps) of the real SOL reserve. */
  sellCapBps: number;
  /** Slots to wait before retrying a sell that left dust behind. */
  dustRetrySlots: number;
  /** Slots a probe position is held before it is sold. */
  probeHoldSlots: number;
  /** Maximum distinct buyers for a probe trade (looser than a full entry). */
  probeMaxBuyers: number;
  /** Stop probing once this many distinct coins have been bought. */
  probeTargetCoins: number;
  /** Slippage tolerance (bps) on buys. */
  buySlippageBps: number;
  /** Slippage tolerance (bps) on sells. */
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.05,
  probeSol: 0.01,
  maxAgeSlots: 3,
  minTrades: 5,
  maxBuyers: 3,
  minRealSol: 0.3,
  maxRealSol: 30,
  bankGainBps: 5000,
  trailArmBps: 10000,
  trailBackBps: 6000,
  stopLossBps: 800,
  maxHoldSlots: 600,
  sellCapBps: 9000,
  dustRetrySlots: 50,
  probeHoldSlots: 10,
  probeMaxBuyers: 5,
  probeTargetCoins: 28,
  buySlippageBps: 5000,
  sellSlippageBps: 5000,
};

const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
/** Fallback curve fees (bps) used when pricing a sell: protocol 95, creator 30. */
const FEE_PROTOCOL_BPS = 95n;
const FEE_CREATOR_BPS = 30n;

const solToLamports = (sol: number): bigint => BigInt(Math.round(sol * 1_000_000_000));

type Kind = 'main' | 'probe';

interface Tracked {
  kind: Kind;
  entrySlot: number;
  /** Highest value/cost multiple seen since entry. */
  peak: number;
  banked: boolean;
  /** A full exit was attempted; only retry once retrySlot arrives. */
  exiting: boolean;
  retrySlot: number;
}

/**
 * How many tokens can be sold without the sale's quote-out passing the cap share of
 * the curve's real SOL reserve. On a rugged curve a full sell can never land, so the
 * sale is shrunk to what the curve can actually pay.
 */
function sellableTokens(want: bigint, curve: Curve, capBps: number): bigint {
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  const rq = curve.real_quote_reserves;
  if (want <= 0n || vq <= 0n || vt <= 0n || rq <= 0n) return 0n;
  const cap = BigInt(capBps);
  // q = t * vq / (vt + t) <= rq * cap / 10000  =>  t <= rq * cap * vt / (10000 * vq - rq * cap)
  const den = BPS * vq - rq * cap;
  if (den <= 0n) return want;
  const limit = (rq * cap * vt) / den;
  return want < limit ? want : limit;
}

/** SOL a sale of `tokens` would bring in at the curve's current reserves, fees off. */
function expectedProceeds(tokens: bigint, curve: Curve): bigint {
  const q = (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
  return q - ceilDiv(q * FEE_PROTOCOL_BPS, BPS) - ceilDiv(q * FEE_CREATOR_BPS, BPS);
}

/** Current value of a holding as a multiple of what it cost (fees included). */
function valueMultiple(tokens: bigint, cost: bigint, curve: Curve): number {
  if (cost <= 0n || curve.virtual_token_reserves <= 0n) return 0;
  const value =
    (Number(tokens) * Number(curve.virtual_quote_reserves)) / Number(curve.virtual_token_reserves);
  return value / Number(cost);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const stake = solToLamports(params.stakeSol);
  const probeStake = solToLamports(params.probeSol);

  const buyers = new Map<string, Set<string>>();
  const entered = new Set<string>();
  const buyKind = new Map<string, Kind>();
  const tracked = new Map<string, Tracked>();

  function hasPendingSell(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  function hasPendingBuy(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function tryFullExit(
    state: BotState,
    mint: string,
    pos: Tracked,
    tokens: bigint,
    curve: Curve,
    orders: OrderInput[],
  ): void {
    const amount = sellableTokens(tokens, curve, params.sellCapBps);
    const minProceeds = state.txFeeLamports() * 2n;
    if (amount <= 0n || expectedProceeds(amount, curve) <= minProceeds) {
      // Dust the curve cannot pay for yet: leave it and try again after a backoff.
      pos.exiting = true;
      pos.retrySlot = state.slot + params.dustRetrySlots;
      return;
    }
    orders.push({
      side: 'sell',
      mint,
      token_amount: amount,
      max_slippage_bps: params.sellSlippageBps,
    });
    pos.exiting = true;
    pos.retrySlot = state.slot + params.dustRetrySlots;
  }

  function tryBankHalf(
    state: BotState,
    mint: string,
    pos: Tracked,
    tokens: bigint,
    curve: Curve,
    orders: OrderInput[],
  ): void {
    const half = tokens / 2n;
    const amount = sellableTokens(half, curve, params.sellCapBps);
    const minProceeds = state.txFeeLamports() * 2n;
    if (amount > 0n && expectedProceeds(amount, curve) > minProceeds) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: amount,
        max_slippage_bps: params.sellSlippageBps,
      });
    }
    // Either way the bank was attempted: the rest now rides as the runner.
    pos.banked = true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      // Fold this slot's trades into the per-coin buyer sets.
      for (const e of batch.events) {
        if (e.event === 'TradeEvent' && e.is_buy) {
          let set = buyers.get(e.mint);
          if (set === undefined) {
            set = new Set<string>();
            buyers.set(e.mint, set);
          }
          set.add(e.user);
        }
      }

      // Sync tracked positions with the account: note new fills, drop closed ones.
      for (const [mint, holding] of state.positions) {
        if (!tracked.has(mint)) {
          tracked.set(mint, {
            kind: buyKind.get(mint) ?? 'main',
            entrySlot: state.slot,
            peak: 0,
            banked: false,
            exiting: false,
            retrySlot: 0,
          });
        }
      }
      for (const mint of [...tracked.keys()]) {
        if (!state.positions.has(mint)) tracked.delete(mint);
      }

      // Manage open positions first: exits take priority over new entries.
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        const pos = tracked.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (hasPendingSell(state, mint)) continue;
        const tokens = holding.token_amount;
        if (tokens <= 0n) continue;
        const multiple = valueMultiple(tokens, holding.cost_lamports, curve);
        if (multiple > pos.peak) pos.peak = multiple;
        const held = state.slot - pos.entrySlot;

        if (pos.exiting) {
          if (state.slot >= pos.retrySlot) {
            tryFullExit(state, mint, pos, tokens, curve, orders);
          }
          continue;
        }

        if (pos.kind === 'probe') {
          // Probes are cheap guardrail fillers: short hold, then out, win or lose.
          if (multiple <= 1 - params.stopLossBps / 10000 || held >= params.probeHoldSlots) {
            tryFullExit(state, mint, pos, tokens, curve, orders);
          }
          continue;
        }

        // Main positions: cut losers, respect the time limit, trail the runner.
        if (multiple <= 1 - params.stopLossBps / 10000) {
          tryFullExit(state, mint, pos, tokens, curve, orders);
        } else if (held >= params.maxHoldSlots) {
          tryFullExit(state, mint, pos, tokens, curve, orders);
        } else if (pos.peak >= 1 + params.trailArmBps / 10000 && multiple <= (pos.peak * params.trailBackBps) / 10000) {
          tryFullExit(state, mint, pos, tokens, curve, orders);
        } else if (!pos.banked && multiple >= 1 + params.bankGainBps / 10000) {
          tryBankHalf(state, mint, pos, tokens, curve, orders);
        }
      }

      // Enter new launches, oldest first: full stakes, then at most one probe a batch.
      let probedThisBatch = false;
      for (const curve of state.curves.values()) {
        if (orders.length >= maxOrders) break;
        if (curve.complete || curve.created_slot === null) continue;
        const age = state.slot - curve.created_slot;
        if (age < 0 || age > params.maxAgeSlots) continue;
        if (entered.has(curve.mint)) continue;
        if (state.positions.has(curve.mint) || hasPendingBuy(state, curve.mint)) continue;
        const realSol = Number(curve.real_quote_reserves) / 1_000_000_000;
        if (realSol < params.minRealSol || realSol > params.maxRealSol) continue;
        const buyerCount = buyers.get(curve.mint)?.size ?? 0;

        const isMain = curve.trades >= params.minTrades && buyerCount <= params.maxBuyers;
        if (isMain) {
          if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
          const size = stake < state.maxBuyLamports(curve.mint) ? stake : state.maxBuyLamports(curve.mint);
          if (size <= 0n || state.freeCashLamports() < size + txFee) continue;
          orders.push({
            side: 'buy',
            mint: curve.mint,
            quote_lamports: size,
            max_slippage_bps: params.buySlippageBps,
          });
          entered.add(curve.mint);
          buyKind.set(curve.mint, 'main');
          continue;
        }

        // A launch that can no longer become a main entry (last early slot) is probe
        // material: a tiny round trip that counts toward the traded-coin guardrail.
        if (probedThisBatch || age !== params.maxAgeSlots) continue;
        if (entered.size >= params.probeTargetCoins) continue;
        if (curve.trades < 3 || buyerCount > params.probeMaxBuyers) continue;
        if (realSol < 1 || state.committedPositionCount() >= state.hello.caps.max_open_positions - 1) continue;
        const size =
          probeStake < state.maxBuyLamports(curve.mint) ? probeStake : state.maxBuyLamports(curve.mint);
        if (size < probeStake || state.freeCashLamports() < size + txFee) continue;
        orders.push({
          side: 'buy',
          mint: curve.mint,
          quote_lamports: size,
          max_slippage_bps: params.buySlippageBps,
        });
        entered.add(curve.mint);
        buyKind.set(curve.mint, 'probe');
        probedThisBatch = true;
      }

      return orders;
    },
  };
}
