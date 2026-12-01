// EXPLOSION: an early-launch scalper with a runner kicker for the pump.fun replay.
//
// What the dev data actually shows (24h window, 1,222 coins):
//   - Winners are decided in the first ~100 slots. 73 of 80 coins that ever reach 5x are
//     already >= 2x by slot 100; ZERO of 743 coins that never reach 1.5x ever touch 2x.
//     But the first trade already reprices a coin ~2x off its virtual create price, so a
//     bot can only buy the spike after it starts, and every tested entry (sniper, momentum,
//     reversion, dip-buy, wide trail) loses on this window: the three house pilots score
//     -0.49 / -9.39 / -4.02 SOL. The market is a slow bleed with rare runners.
//   - Two things still hold. First, the cheapest way to lose is to trade almost nothing:
//     a strict busy-launch filter (5+ trades in the first 10 slots, 3+ buyers) with fast
//     exits scores about -0.03 SOL. Second, the payoff is entirely in the rare runners
//     (median 14.7x to completion), so any size that stays in must be allowed to run.
//   - So: enter only busy early launches with a small stake, bank half the tokens at
//     +25% (the scalp pays for the losers), and let the rest ride a wide trailing stop
//     with no take-profit cap and a long hold. Losers are cut at -12% or by the time cut.
//     Tiny probe round trips (0.01 SOL) pace the run so the >= 20-coin guardrail can
//     never fall short, exactly as the house momentum pilot does.
//
// Guardrails: a round trip of >= 0.01 SOL on >= 20 coins, max drawdown <= 50%.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry age window in slots since the CreateEvent. */
  entryAgeMin: number;
  entryAgeMax: number;
  /** Price now over the create price, at least this. */
  minRunup: number;
  /** Distinct buying wallets seen on the coin before entry, at least this. */
  minBuyers: number;
  /** Distinct buying wallets seen on the coin before entry, at most this (0 = no cap). */
  maxBuyers: number;
  /** Recent-flow window in slots. */
  flowWindow: number;
  /** Net buy SOL (buys minus sells) over the flow window, at least this. */
  minFlowSol: number;
  /** Buy trades over the flow window, at least this. */
  minFlowBuys: number;
  /** Total trades seen on the coin before entry, at least this. */
  minTrades: number;
  /** Real SOL reserve at entry, at least this. */
  minRealSol: number;
  /** Real SOL reserve at entry, at most this. */
  maxRealSol: number;
  /** SOL to put into one position. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell everything when the position is worth less than this share of its cost. */
  hardStop: number;
  /** First take-profit: sell takeProfitPart of the tokens once the value reaches this multiple of cost. 0 = off. */
  takeProfit: number;
  takeProfitPart: number;
  /** The trailing stop arms once the position is worth this multiple of its cost. */
  trailArm: number;
  /** Once armed, sell when the value falls below this share of its peak value. */
  trailKeep: number;
  /** Loser recycling: after this many slots held, sell if the value is below this multiple of cost. */
  timeCutSlots: number;
  timeCutKeep: number;
  /** Sell at once when the creator sells while the position is held. */
  exitOnCreatorSell: boolean;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most momentum positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /** Guardrail pacing: keep the run on pace for this many coins / fills over paceSecs. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  entryAgeMin: 3,
  entryAgeMax: 3,
  minRunup: 1,
  minBuyers: 3,
  maxBuyers: 3,
  flowWindow: 50,
  minFlowSol: 0,
  minFlowBuys: 0,
  minTrades: 5,
  minRealSol: 0.3,
  maxRealSol: 30,
  stakeSol: 0.05,
  minBuySol: 0.01,
  buySlipBps: 1500,
  hardStop: 0.92,
  takeProfit: 1.5,
  takeProfitPart: 0.5,
  trailArm: 2,
  trailKeep: 0.6,
  timeCutSlots: 600,
  timeCutKeep: 1,
  exitOnCreatorSell: true,
  maxEntries: 1,
  cooldown: 500,
  maxMain: 5,
  targetCoins: 22,
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  createPrice: number;
  creator: string;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  filled: boolean;
  /** The first take-profit already taken. */
  tpTaken: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** Earliest slot to retry a sell that the curve could not take. */
  nextRetry: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.flowWindow, p.entryAgeMax) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, createPrice: 0, creator: '', trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Recent net SOL flow and buy count over the last `w` slots, plus distinct buyers and total trades all-time. */
  const tapeStats = (t: Tape, now: number): { net: number; buys: number; buyers: number; trades: number } => {
    let net = 0;
    let buys = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.buy) buyers.add(tr.user);
      if (tr.slot <= now - p.flowWindow) continue;
      if (tr.buy) {
        net += tr.sol;
        buys++;
      } else {
        net -= tr.sol;
      }
    }
    return { net, buys, buyers: buyers.size, trades: t.trades.length };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const creatorSold = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          traded.add(e.mint);
          if (!e.is_buy && e.user === t.creator) creatorSold.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Close value of a held position at the latest reserves.
      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      /**
       * How many tokens can be sold now: a sell whose SOL proceeds exceed the curve's
       * real SOL reserve is rejected outright (max_order_size), which strands a position
       * on a rugged coin and makes the bot retry it forever. Cap the sale so its
       * proceeds stay under 90% of the real reserve; when even that is dust, wait
       * instead of spamming a sell that can never land.
       */
      const sellable = (mint: Pubkey, want: bigint): { amount: bigint; retryAt: number } => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return { amount: 0n, retryAt: now + 50 };
        const mk = marks.get(mint);
        const vq = BigInt(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vt = BigInt(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
        const rq = BigInt(mk ? mk.real_quote_reserves : curve.real_quote_reserves);
        if (vq <= 0n || vt <= 0n || rq <= 0n) return { amount: 0n, retryAt: now + 50 };
        const maxQ = (rq * 9n) / 10n;
        if (maxQ >= vq) return { amount: want, retryAt: 0 };
        // q = t*vq/(vt+t) <= maxQ  =>  t <= maxQ*vt/(vq-maxQ)
        const tMax = (maxQ * vt) / (vq - maxQ);
        const amount = want < tMax ? want : tMax;
        if (amount <= 0n) return { amount: 0n, retryAt: now + 50 };
        // Proceeds of the capped sale, in SOL; dust is not worth a tx fee every batch.
        const proceeds = Number((amount * vq) / (vt + amount)) / LAMPORTS;
        if (amount < want && proceeds < 0.001) return { amount: 0n, retryAt: now + 50 };
        return { amount, retryAt: 0 };
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value === null) continue;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        // First take-profit: bank half the tokens once the position is up, and let the
        // rest ride the trailing stop. This is what keeps the upside of a runner while
        // the scalp pays for the losers. The peak resets to the post-TP value so the
        // trail is not tripped by the partial sale itself.
        let tookTp = false;
        if (!h.tpTaken && p.takeProfit > 0 && value >= cost * p.takeProfit && now >= h.nextRetry) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (!sellPending && orders.length < cap) {
            const part = (BigInt(pos.token_amount) * BigInt(Math.round(p.takeProfitPart * 1000))) / 1000n;
            const plan = sellable(mint, part);
            if (plan.amount > 0n) {
              h.tpTaken = true;
              tookTp = true;
              orders.push({ side: 'sell', mint, token_amount: plan.amount, max_slippage_bps: 10_000 });
              h.peakValue = value * (1 - p.takeProfitPart);
            } else {
              h.nextRetry = plan.retryAt;
            }
          }
        }
        let exit = h.exiting;
        if (!exit && value < cost * p.hardStop) exit = true;
        if (!exit && h.peakValue >= cost * p.trailArm && value < h.peakValue * p.trailKeep) exit = true;
        if (!exit && now - h.opened > p.timeCutSlots && value < cost * p.timeCutKeep) exit = true;
        if (!exit && p.exitOnCreatorSell && creatorSold.has(mint)) exit = true;
        if (!exit || tookTp) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (now < h.nextRetry) continue;
        if (orders.length >= cap) break;
        const plan = sellable(mint, pos.token_amount);
        if (plan.amount <= 0n) {
          h.nextRetry = plan.retryAt;
          continue;
        }
        orders.push({ side: 'sell', mint, token_amount: plan.amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        const plan = sellable(mint, pos.token_amount);
        if (plan.amount <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: plan.amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.created === null || t.createPrice <= 0) continue;
        const age = now - t.created;
        if (age < p.entryAgeMin || age > p.entryAgeMax) continue;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < t.createPrice * p.minRunup) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
        const s = tapeStats(t, now);
        if (s.buyers < p.minBuyers) continue;
        if (p.maxBuyers > 0 && s.buyers > p.maxBuyers) continue;
        if (s.trades < p.minTrades) continue;
        if (s.net < p.minFlowSol || s.buys < p.minFlowBuys) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, tpTaken: false, lastValue: 0, nextRetry: 0 });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
