// Entrypoint for the pump.fun paper-sprint replay (agent-fun/replay/v2).
//
// Wire protocol, one JSON object per line on stdin/stdout:
//   hello  -> caps, fees, capital for the run (no reply)
//   batch  -> one slot's events, marks, fills and account; reply with orders
//   done   -> final flattened account (no reply; exit)
// Each reply is { type: 'reply', seq, orders } echoing the batch seq, with at
// most caps.max_orders_per_batch orders. Orders decided on slot s fill at
// slot s + latency_slots. The strategy itself lives in strategy.ts; this file
// only keeps the market state (curves, positions, pending orders, cash) that
// the strategy reads. Deterministic: no clock, no randomness.

import { Strategy, type ChainEventIn, type CurveState, type HoldingState, type MarketView } from './strategy.ts';

interface Hello {
  type: 'hello';
  protocol: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
}

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEventIn[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: string; positions: { mint: string; token_amount: string; cost_lamports: string }[] };
}

const LAMPORTS = 1e9;

class Market {
  hello: Hello | null = null;
  curves = new Map<string, CurveState & { reservesSlot: number }>();
  positions = new Map<string, HoldingState>();
  pending = new Map<string, { mint: string; side: 'buy' | 'sell'; quoteLamports: bigint }>();
  cashLamports = 0n;
  private nextId = 1;

  private curveOf(mint: string, slot: number): CurveState & { reservesSlot: number } {
    let c = this.curves.get(mint);
    if (c === undefined) {
      c = {
        complete: false,
        virtualTokenReserves: 0n,
        virtualQuoteReserves: 0n,
        realQuoteReserves: 0n,
        reservesSlot: slot,
      };
      this.curves.set(mint, c);
    }
    return c;
  }

  applyHello(hello: Hello): void {
    this.hello = hello;
    this.cashLamports = BigInt(hello.capital.lamports);
  }

  applyBatch(batch: Batch): void {
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.cashLamports = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { tokenAmount: tokens, costLamports: BigInt(p.cost_lamports) });
    }
    for (const m of batch.marks) {
      const c = this.curveOf(m.mint, m.slot);
      if (m.slot < c.reservesSlot) continue;
      c.virtualTokenReserves = BigInt(m.virtual_token_reserves);
      c.virtualQuoteReserves = BigInt(m.virtual_quote_reserves);
      c.realQuoteReserves = BigInt(m.real_quote_reserves);
      c.reservesSlot = m.slot;
    }
    for (const e of batch.events) {
      const c = this.curveOf(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.virtualTokenReserves = BigInt(e.virtual_token_reserves ?? '0');
        c.virtualQuoteReserves = BigInt(e.virtual_quote_reserves ?? '0');
        c.realQuoteReserves = 0n;
        c.reservesSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        c.virtualTokenReserves = BigInt(e.virtual_token_reserves ?? '0');
        c.virtualQuoteReserves = BigInt(e.virtual_quote_reserves ?? '0');
        c.realQuoteReserves = BigInt((e as { real_quote_reserves?: string }).real_quote_reserves ?? '0');
        c.reservesSlot = e.slot;
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      }
    }
  }

  view(batch: Batch): MarketView {
    const hello = this.hello;
    if (hello === null) throw new Error('batch before hello');
    const txFeeLamports = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    const pendingByMint = new Map<string, number>();
    const pendingSellMints = new Set<string>();
    const committed = new Set<string>(this.positions.keys());
    let free = this.cashLamports;
    for (const p of this.pending.values()) {
      pendingByMint.set(p.mint, (pendingByMint.get(p.mint) ?? 0) + 1);
      if (p.side === 'sell') pendingSellMints.add(p.mint);
      if (p.side === 'buy') {
        committed.add(p.mint);
        free -= p.quoteLamports;
      }
      free -= txFeeLamports;
    }
    const maxOrderBps = BigInt(hello.caps.max_order_bps_of_real_reserve);
    return {
      slot: batch.slot,
      maxOrdersPerBatch: hello.caps.max_orders_per_batch,
      maxOpenPositions: hello.caps.max_open_positions,
      txFeeSol: Number(txFeeLamports) / LAMPORTS,
      curves: this.curves,
      positions: this.positions,
      pendingByMint,
      pendingSellMints,
      committedPositions: committed.size,
      freeCashSol: Number(free) / LAMPORTS,
      maxBuySol: (mint: string) => {
        const c = this.curves.get(mint);
        if (c === undefined || c.complete) return 0;
        return Number((c.realQuoteReserves * maxOrderBps) / 10_000n) / LAMPORTS;
      },
    };
  }

  record(clientId: string, mint: string, side: 'buy' | 'sell', quoteLamports: bigint): void {
    this.pending.set(clientId, { mint, side, quoteLamports });
  }

  clientId(): string {
    return `o${this.nextId++}`;
  }
}

async function main(): Promise<void> {
  const market = new Market();
  const strategy = new Strategy();
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (line.trim() === '') continue;
      const msg = JSON.parse(line) as { type: string };
      if (msg.type === 'hello') {
        market.applyHello(msg as Hello);
      } else if (msg.type === 'batch') {
        const batch = msg as Batch;
        market.applyBatch(batch);
        const marks = new Map(batch.marks.map((m) => [m.mint, { vq: Number(m.virtual_quote_reserves), vt: Number(m.virtual_token_reserves) }] as const));
        const orders = strategy.onBatch(market.view(batch), batch.events, marks);
        const wire = orders.map((o) => {
          const clientId = market.clientId();
          market.record(clientId, o.mint, o.side, o.quoteLamports ?? 0n);
          return o.side === 'buy'
            ? { side: 'buy', client_id: clientId, mint: o.mint, quote_lamports: (o.quoteLamports ?? 0n).toString(), max_slippage_bps: o.maxSlippageBps }
            : { side: 'sell', client_id: clientId, mint: o.mint, token_amount: (o.tokenAmount ?? 0n).toString(), max_slippage_bps: o.maxSlippageBps };
        });
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders: wire })}\n`);
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
  // Input ended without a trailing newline: a final done line may still be
  // sitting in the buffer. Anything else means the harness went away, and
  // there is no useful reply left to send.
  const rest = buffer.trim();
  if (rest !== '') {
    const msg = JSON.parse(rest) as { type: string };
    if (msg.type !== 'done') throw new Error(`input ended after a ${msg.type} message, before done`);
  }
}

await main();
