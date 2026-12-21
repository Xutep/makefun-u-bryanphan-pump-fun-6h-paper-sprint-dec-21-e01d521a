// Pump.fun 6H paper sprint bot (agent-fun/replay/v2, deterministic, stdlib only).
//
// Idea: most new bonding curves die quietly; the ones that pay first show a
// burst of distinct buyers lifting the curve well above its launch price
// without the creator selling. This bot waits for that confirmation (price
// multiple, deep real reserves, buy dominance, distinct buyers, and a
// short-term pause rather than a spike), buys a small fixed
// stake capped by the harness size limit, then exits on take-profit, a
// trailing stop, a hard stop, staleness, or a maximum holding time. If the
// run is getting old and too few distinct coins have been round-tripped for
// the guardrail, the entry bar is lowered in steps so the minimum activity
// is still met. No clock, no randomness, no network: slot numbers only.

type Json = Record<string, any>;

const SOL = 1_000_000_000;
const LAUNCH_PRICE = 30e9 / 1.073e15; // virtual reserves of a fresh curve

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  price: number;
  peak: number;
  realQuote: number;
  trades: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  creatorSold: boolean;
  complete: boolean;
  lastTradeSlot: number;
  history: Array<{ slot: number; price: number }>;
  entries: number;
  lastExitSlot: number;
  lastExitPrice: number;
}

interface Position {
  mint: string;
  tokens: bigint;
  cost: number;
  entrySlot: number;
  entryPrice: number;
  entryReal: number;
  peak: number;
  fallback: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const pendingFallback = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let cash = 0;
let maxOpen = 5;
let maxOrders = 16;
let maxOrderBps = 100;
let orderSeq = 0;

function num(v: any): number {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: slot, creator: "", price: 0, peak: 0, realQuote: 0,
      trades: 0, buys: 0, sells: 0, buyers: new Set(), creatorSold: false,
      complete: false, lastTradeSlot: slot, history: [], entries: 0,
      lastExitSlot: -1_000_000, lastExitPrice: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function applyReserves(c: Coin, e: Json, slot: number): void {
  const vq = num(e.virtual_quote_reserves ?? e.virtual_sol_reserves);
  const vt = num(e.virtual_token_reserves);
  if (vq > 0 && vt > 0) {
    c.price = vq / vt;
    if (c.price > c.peak) c.peak = c.price;
    const last = c.history[c.history.length - 1];
    if (!last || slot - last.slot >= 25) {
      c.history.push({ slot, price: c.price });
      if (c.history.length > 240) c.history.shift();
    }
  }
  const rq = num(e.real_quote_reserves ?? e.real_sol_reserves);
  if (rq > 0 || e.real_quote_reserves !== undefined || e.real_sol_reserves !== undefined) {
    c.realQuote = rq;
  }
}

function priceAgo(c: Coin, slot: number, ago: number): number {
  let best = 0;
  for (const h of c.history) {
    if (h.slot <= slot - ago) best = h.price;
    else break;
  }
  return best;
}

interface Candidate { coin: Coin; score: number; stake: number; fallback: boolean }

function entryCandidate(c: Coin, slot: number, relax: number): Candidate | null {
  if (c.complete || c.price <= 0 || positions.has(c.mint)) return null;
  if (pendingBuy.has(c.mint) || pendingSell.has(c.mint)) return null;
  if (c.creatorSold) return null;
  if (c.entries >= 1) return null;
  if (slot - c.lastExitSlot < 500) return null;
  if (c.entries === 1 && c.price < c.lastExitPrice * 1.15) return null;

  const age = slot - c.createdSlot;
  const multiple = c.price / LAUNCH_PRICE;
  const cap = Math.floor((c.realQuote * maxOrderBps) / 10_000);
  const buyShare = c.trades > 0 ? c.buys / c.trades : 0;
  const agoPrice = priceAgo(c, slot, 100);
  const momentum = agoPrice > 0 ? c.price / agoPrice - 1 : 0;
  const offPeak = c.peak > 0 ? c.price / c.peak : 1;

  // Main confirmation bar, loosened only when the guardrail fallback asks.
  const minAge = relax >= 2 ? 5 : 80;
  const maxAge = relax >= 1 ? 9000 : 3600;
  const minMultiple = relax >= 2 ? 1.1 : relax === 1 ? 1.4 : 1.8;
  const minReal = (relax >= 2 ? 0.6 : relax === 1 ? 3 : 8) * SOL;
  const minBuyers = relax >= 2 ? 2 : relax === 1 ? 6 : 12;
  const minTrades = relax >= 2 ? 3 : relax === 1 ? 10 : 20;
  const minMomentum = relax >= 2 ? -0.05 : relax === 1 ? -0.05 : -0.18;
  const minBuyShare = relax >= 2 ? 0.5 : relax === 1 ? 0.65 : 0.72;

  if (age < minAge || age > maxAge) return null;
  if (multiple < minMultiple) return null;
  if (c.realQuote < minReal || c.realQuote > 78 * SOL) return null;
  if (c.buyers.size < minBuyers || c.trades < minTrades) return null;
  if (buyShare < minBuyShare) return null;
  if (momentum < minMomentum) return null;
  if (relax === 0 && momentum > 0.04) return null; // buy the pause, not the spike
  if (offPeak < 0.9) return null;
  if (cap < 0.015 * SOL) return null;

  const wanted = relax >= 2 ? 0.04 * SOL : 0.08 * SOL;
  const stake = Math.min(cap, wanted);
  if (stake < 0.02 * SOL) return null;
  const score =
    Math.log(multiple) * 2 + momentum * 3 + buyShare +
    Math.min(c.buyers.size, 40) / 40 + Math.min(c.realQuote / SOL, 40) / 80;
  return { coin: c, score, stake: Math.floor(stake), fallback: relax >= 2 };
}

function exitReason(c: Coin, p: Position, slot: number): boolean {
  if (c.complete || c.price <= 0) return false;
  if (p.entryPrice > 0 && c.price > p.peak) p.peak = c.price;
  const gain = p.entryPrice > 0 ? c.price / p.entryPrice - 1 : 0;
  const held = slot - p.entrySlot;
  if (gain >= 0.18) return true;                       // take profit
  if (p.peak > p.entryPrice * 1.12 && c.price <= p.peak * 0.88) return true; // trailing
  if (gain <= -0.10) return true;                     // hard stop
  if (held >= 650) return true;                      // max hold ~30 min
  if (held >= 400 && gain >= 0.06) return true;      // lock a modest win
  if (slot - c.lastTradeSlot >= 900 && held >= 300) return true; // went quiet
  if (p.entryReal > 0 && c.realQuote < p.entryReal * 0.55 && held >= 150) return true;
  if (p.fallback && held >= 600) return true;          // guardrail round trip
  return false;
}

function onBatch(batch: Json): Json[] {
  const slot = num(batch.slot);
  if (firstSlot < 0) firstSlot = slot;
  const orders: Json[] = [];
  const touched = new Set<string>();

  for (const f of batch.fills ?? []) {
    const mint = String(f.mint ?? "");
    if (f.side === "buy") {
      pendingBuy.delete(mint);
      if (f.status === "filled") {
        const c = getCoin(mint, slot);
        const tokens = BigInt(f.token_amount ?? "0");
        const cost = num(f.quote_lamports);
        if (tokens > 0n && cost > 0) {
          positions.set(mint, {
            mint, tokens, cost, entrySlot: slot,
            entryPrice: cost / Number(tokens), entryReal: c.realQuote,
            peak: c.price, fallback: pendingFallback.has(mint),
          });
          c.entries += 1;
        }
        pendingFallback.delete(mint);
      }
    } else if (f.side === "sell") {
      pendingSell.delete(mint);
      if (f.status === "filled") {
        const c = getCoin(mint, slot);
        positions.delete(mint);
        c.lastExitSlot = slot;
        c.lastExitPrice = c.price;
        roundTripped.add(mint);
      }
    }
  }

  cash = num(batch.account?.cash_lamports);
  // Reconcile positions with the account (harness closes: complete/flatten).
  const held = new Map<string, Json>();
  for (const p of batch.account?.positions ?? []) held.set(String(p.mint), p);
  for (const mint of [...positions.keys()]) {
    const h = held.get(mint);
    if (!h || BigInt(h.token_amount ?? "0") === 0n) {
      if (!pendingBuy.has(mint)) positions.delete(mint);
    } else {
      positions.get(mint)!.tokens = BigInt(h.token_amount);
    }
  }

  for (const m of batch.marks ?? []) {
    const c = getCoin(String(m.mint), slot);
    applyReserves(c, m, num(m.slot) || slot);
  }
  for (const e of batch.events ?? []) {
    const mint = String(e.mint ?? "");
    if (!mint) continue;
    const c = getCoin(mint, slot);
    touched.add(mint);
    if (e.event === "CreateEvent") {
      c.createdSlot = slot;
      c.creator = String(e.creator ?? e.user ?? "");
      applyReserves(c, e, slot);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    } else if (e.event === "TradeEvent") {
      c.trades += 1;
      c.lastTradeSlot = slot;
      const user = String(e.user ?? "");
      if (e.is_buy) {
        c.buys += 1;
        if (user && c.buyers.size < 200) c.buyers.add(user);
      } else {
        c.sells += 1;
        if (user && c.creator && user === c.creator) c.creatorSold = true;
      }
      applyReserves(c, e, slot);
    }
  }

  // Exits first: freeing a slot matters more than a fresh entry.
  for (const p of [...positions.values()]) {
    if (orders.length >= maxOrders) break;
    if (pendingSell.has(p.mint)) continue;
    const c = coins.get(p.mint);
    if (!c) continue;
    if (exitReason(c, p, slot)) {
      orders.push({
        side: "sell", client_id: `s${++orderSeq}`, mint: p.mint,
        token_amount: p.tokens.toString(), max_slippage_bps: 2500,
      });
      pendingSell.add(p.mint);
    }
  }

  const elapsed = slot - firstSlot;
  const distinct = new Set([...roundTripped, ...positions.keys(), ...pendingBuy]).size;
  let relax = 0;
  if (distinct < 22 && elapsed > 30_000) relax = 2;
  else if (distinct < 22 && elapsed > 18_000) relax = 1;

  const openSlots = maxOpen - positions.size - pendingBuy.size;
  if (openSlots > 0 && orders.length < maxOrders) {
    const cands: Candidate[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c) continue;
      const cand = entryCandidate(c, slot, relax) ??
        (relax === 0 ? null : entryCandidate(c, slot, 0));
      if (cand) cands.push(cand);
    }
    cands.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
    let slotsLeft = openSlots;
    let free = cash - pendingBuy.size * 0.13 * SOL;
    for (const cand of cands) {
      if (slotsLeft <= 0 || orders.length >= maxOrders) break;
      if (free < cand.stake + 200_000) continue;
      orders.push({
        side: "buy", client_id: `b${++orderSeq}`, mint: cand.coin.mint,
        quote_lamports: String(cand.stake), max_slippage_bps: 1500,
      });
      pendingBuy.add(cand.coin.mint);
      if (cand.fallback) pendingFallback.add(cand.coin.mint);
      free -= cand.stake + 200_000;
      slotsLeft -= 1;
    }
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line) as Json;
    if (msg.type === "hello") {
      maxOpen = num(msg.caps?.max_open_positions) || maxOpen;
      maxOrders = num(msg.caps?.max_orders_per_batch) || maxOrders;
      maxOrderBps = num(msg.caps?.max_order_bps_of_real_reserve) || maxOrderBps;
      cash = num(msg.capital?.lamports);
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
