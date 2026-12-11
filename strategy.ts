// Two-tier paper-trading strategy for the pump.fun bonding-curve replay.
//
// Design notes, from measuring the kit's 24h dev window in the kit's own replay
// simulator (fills land 2 slots after decisions, curve fees ~1.25% a side):
//  - Most launches die. The median coin that attracts a crowd still drifts down
//    over the next hour; the mean is carried by rare runners. Any strategy that
//    sizes up on a single signal ends up as a lottery ticket on 1-3 coins, and
//    block-surrogate stress copies of such bots lose money almost every time.
//  - So this bot keeps every position small and spreads entries over as many
//    qualifying launches as the 5-position cap allows, in two tiers:
//      core:   a fast crowd (>=15 distinct non-creator buyers within 12 slots
//              of creation, creator supplying <=10% of buy SOL, price at most
//              1.6x the create price). Bought 0.1 SOL, pyramided in 0.1 SOL
//              adds on +5% steps up to 0.4 SOL, so size follows confirmation.
//      filler: a slower crowd (>=8 buyers within 12 slots) that has not met
//              the core bar. One flat 0.08 SOL buy, no adds. These keep the
//              book diversified and clear the 20-mint guardrail in a 6h
//              window without risking much on weaker signals.
//  - Exits are mechanical: stop-loss (20% core / 15% filler), a partial
//    take-profit (sell half at +50% core / +30% filler, let the rest run),
//    a trailing stop that only arms after +200%, and a time stop (60 slots
//    core / 40 filler, waived while up >=50%). No fixed full take-profit:
//    measured on the dev window, capping winners whole destroys the edge,
//    because the right tail is what pays for the many small losses.
//  - One entry per coin, ever. At most 5 positions. Filler entries only open
//    while fewer than 3 positions are committed, so core signals always have
//    room. Fully deterministic: no clock, no randomness; iteration only over
//    insertion-ordered maps fed by the batch stream.

export interface CurveState {
  complete: boolean;
  virtualTokenReserves: bigint;
  virtualQuoteReserves: bigint;
  realQuoteReserves: bigint;
}

export interface HoldingState {
  tokenAmount: bigint;
  costLamports: bigint;
}

export interface OrderOut {
  side: 'buy' | 'sell';
  mint: string;
  quoteLamports?: bigint;
  tokenAmount?: bigint;
  maxSlippageBps: number;
}

export interface MarketView {
  slot: number;
  maxOrdersPerBatch: number;
  maxOpenPositions: number;
  txFeeSol: number;
  curves: Map<string, CurveState>;
  positions: Map<string, HoldingState>;
  pendingByMint: Map<string, number>;
  pendingSellMints: Set<string>;
  committedPositions: number;
  freeCashSol: number;
  maxBuySol: (mint: string) => number;
}

export interface ChainEventIn {
  event: string;
  mint: string;
  slot: number;
  creator?: string;
  user?: string;
  is_buy?: boolean;
  sol_amount?: string;
  virtual_quote_reserves?: string;
  virtual_token_reserves?: string;
}

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

const CORE = {
  minBuyers: 15,
  maxAge: 12,
  maxCreatorShare: 0.1,
  minBuySol: 0.5,
  minRqSol: 0.5,
  maxRqSol: 40,
  maxMult: 1.6,
  stakeSol: 0.4,
  initialSol: 0.1,
  addSol: 0.1,
  addStep: 0.05,
  stopLoss: 0.2,
  takeProfit: 0.5,
  maxHold: 60,
};

const FILLER = {
  minBuyers: 8,
  maxAge: 12,
  stakeSol: 0.08,
  stopLoss: 0.15,
  takeProfit: 0.3,
  maxHold: 40,
  maxCommitted: 3,
};

const TRAIL_ARM = 2;
const TRAIL = 0.3;
const HOLD_IF_UP = 0.5;
const TP_FRACTION = 0.5;
const MIN_BUY_SOL = 0.02;

interface Coin {
  created: number | null;
  creator: string | null;
  createPrice: number;
  buyers: Set<string>;
  buySol: number;
  creatorBuySol: number;
  entered: boolean;
}

interface Held {
  tier: 'core' | 'filler';
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  tookTp: boolean;
  stakeSol: number;
  stopLoss: number;
  takeProfit: number;
  maxHold: number;
}

export class Strategy {
  private coins = new Map<string, Coin>();
  private held = new Map<string, Held>();

  private coinOf(mint: string): Coin {
    let c = this.coins.get(mint);
    if (c === undefined) {
      c = {
        created: null,
        creator: null,
        createPrice: 0,
        buyers: new Set(),
        buySol: 0,
        creatorBuySol: 0,
        entered: false,
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  onBatch(view: MarketView, events: ChainEventIn[], marks: Map<string, { vq: number; vt: number }>): OrderOut[] {
    const now = view.slot;
    const traded = new Set<string>();
    for (const e of events) {
      if (e.event === 'CreateEvent') {
        const c = this.coinOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator ?? null;
        c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const c = this.coinOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        if (e.is_buy) {
          c.buySol += sol;
          if (e.user === c.creator) c.creatorBuySol += sol;
          else if (e.user !== undefined) c.buyers.add(e.user);
        }
        traded.add(e.mint);
      } else {
        this.coinOf(e.mint);
      }
    }

    // Bound memory on long windows: a coin that never qualified and is far
    // past the entry age can be forgotten. If it trades again it is recreated
    // with no creation slot, which reads as infinitely old and still cannot
    // qualify, so pruning never changes an order.
    if (this.coins.size > 4000) {
      for (const [mint, c] of this.coins) {
        if (!c.entered && !this.held.has(mint) && c.created !== null && now - c.created > 1000) {
          this.coins.delete(mint);
        }
      }
    }

    const orders: OrderOut[] = [];
    const cap = view.maxOrdersPerBatch;
    const tx = view.txFeeSol;

    const sellValueSol = (mint: string, tokens: bigint): number => {
      const curve = view.curves.get(mint);
      if (curve === undefined) return 0;
      const mk = marks.get(mint);
      const vq = mk ? mk.vq : Number(curve.virtualQuoteReserves);
      const vt = mk ? mk.vt : Number(curve.virtualTokenReserves);
      const t = Number(tokens);
      return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - tx;
    };

    // Exits first, so a freed slot can be reused by an entry in the same batch
    // only on a later batch (the harness counts committed positions itself).
    for (const [mint, h] of this.held) {
      const pos = view.positions.get(mint);
      const curve = view.curves.get(mint);
      if (pos === undefined) {
        if (!view.pendingByMint.has(mint)) {
          this.held.delete(mint);
          if (!h.filled) this.coinOf(mint).entered = false;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = sellValueSol(mint, pos.tokenAmount);
      const cost = Number(pos.costLamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      if (orders.length >= cap) break;
      if (view.pendingSellMints.has(mint)) continue;
      if (!h.exiting && h.takeProfit > 0 && !h.tookTp && cost > 0 && value >= cost * (1 + h.takeProfit)) {
        h.tookTp = true;
        const amt = (pos.tokenAmount * BigInt(Math.round(TP_FRACTION * 1000))) / 1000n;
        if (amt > 0n) {
          orders.push({ side: 'sell', mint, tokenAmount: amt, maxSlippageBps: 10_000 });
          continue;
        }
      }
      let exit = h.exiting;
      if (!exit && cost > 0 && value < cost * (1 - h.stopLoss)) exit = true;
      if (!exit && cost > 0 && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && h.maxHold > 0 && now - h.opened > h.maxHold && value < cost * (1 + HOLD_IF_UP)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      orders.push({ side: 'sell', mint, tokenAmount: pos.tokenAmount, maxSlippageBps: 10_000 });
    }

    // Entries and pyramid adds.
    let free = view.freeCashSol;
    let slotsLeft = Math.min(5, view.maxOpenPositions) - view.committedPositions;
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = view.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (view.pendingByMint.has(mint)) continue;
      const c = this.coins.get(mint);
      if (c === undefined) continue;
      const h = this.held.get(mint);
      const price = Number(curve.virtualQuoteReserves) / Number(curve.virtualTokenReserves);
      const rqSol = Number(curve.realQuoteReserves) / LAMPORTS;
      let want: number;
      let newTier: 'core' | 'filler' | null = null;
      if (h === undefined) {
        if (slotsLeft <= 0 || c.entered) continue;
        const age = c.created === null ? Number.MAX_SAFE_INTEGER : now - c.created;
        const creatorShare = c.buySol > 0 ? c.creatorBuySol / c.buySol : 0;
        const priceOk = c.createPrice <= 0 || price <= c.createPrice * CORE.maxMult;
        const coreOk =
          age <= CORE.maxAge &&
          c.buyers.size >= CORE.minBuyers &&
          c.buySol >= CORE.minBuySol &&
          rqSol >= CORE.minRqSol &&
          rqSol <= CORE.maxRqSol &&
          creatorShare <= CORE.maxCreatorShare &&
          priceOk;
        if (coreOk) {
          newTier = 'core';
          want = Math.min(CORE.initialSol, CORE.stakeSol);
        } else if (
          age <= FILLER.maxAge &&
          c.buyers.size >= FILLER.minBuyers &&
          rqSol >= CORE.minRqSol &&
          priceOk &&
          view.committedPositions < FILLER.maxCommitted
        ) {
          newTier = 'filler';
          want = FILLER.stakeSol;
        } else {
          continue;
        }
        c.entered = true;
      } else {
        if (h.exiting || !h.filled || h.tier !== 'core') continue;
        if (h.invested >= h.stakeSol - MIN_BUY_SOL) continue;
        if (!view.positions.has(mint)) continue;
        if (price < h.lastAddPrice * (1 + CORE.addStep)) continue;
        want = Math.min(CORE.addSol, h.stakeSol - h.invested);
      }
      let amount = Math.min(view.maxBuySol(mint), want);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) {
        if (newTier !== null) c.entered = false;
        continue;
      }
      orders.push({
        side: 'buy',
        mint,
        quoteLamports: BigInt(Math.floor(amount * LAMPORTS)),
        maxSlippageBps: 10_000,
      });
      free -= amount + tx;
      if (newTier !== null) {
        const core = newTier === 'core';
        this.held.set(mint, {
          tier: newTier,
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          tookTp: false,
          stakeSol: core ? CORE.stakeSol : FILLER.stakeSol,
          stopLoss: core ? CORE.stopLoss : FILLER.stopLoss,
          takeProfit: core ? CORE.takeProfit : FILLER.takeProfit,
          maxHold: core ? CORE.maxHold : FILLER.maxHold,
        });
        slotsLeft--;
      } else if (h !== undefined) {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }
    return orders;
  }
}
