// Graduation-ride entries with crowd-confirmed probes.
// Core sleeve: fast launches whose real reserve is already deep (near the
// graduation zone) get one tranched entry, then ride with a trailing
// harvest; local grading showed averaging up into the top destroys the
// edge, so adds are disabled by parameter. Probe sleeve: tiny tickets on
// younger curves keep breadth (the guardrail wants round trips on at
// least 20 coins). Deterministic: every decision reads only batch events,
// marks and account state.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const P = {
  coreRealMin: 62, coreRealMax: 82, coreAgeMax: 450,
  probeRealMin: 14, probeRealMax: 55, probeAgeMax: 1500, probeBuyers: 12,
  entryFrac: 0.14, probeSol: 0.025, probeTarget: 26,
  addFrac: 0, addGrowth: 1.7,
  posCap: 0.5, cashKeep: 0.05, cooldown: 45, maxAdds: 8, addGain: 0.06,
  stopLoss: 0.15, trailArm: 0.2, trail: 0.15, stale: 900, staleGain: 0.06,
  probeStale: 300, takeProfit: 0.8, tpFrac: 0.45, flowMin: 0.5,
  nearPeak: 0.12, dipLo: 0.18, dipHi: 0.55, bounce: 0.04,
};

type MintInfo = {
  peak: number; trough: number; firstSlot: number; trades: number;
  buyVol: number; sellVol: number; lastSlot: number;
  buyers: Array<[number, string]>; realHist: Array<[number, number]>;
};
type PosMeta = { first: number; peak: number; lastAdd: number; adds: number; probe: boolean; lastSell: number };

const info = new Map<string, MintInfo>();
const meta = new Map<string, PosMeta>();
const traded = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
function realOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}
function equity(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, hold] of state.positions) {
    eq += (Number(hold.token_amount) * priceOf(state, mint)) / SOL;
  }
  return eq;
}
function splitBuy(state: BotState, mint: string, solAmt: number, orders: OrderInput[]): void {
  const cap = Number(state.maxBuyLamports(mint)) / SOL;
  if (cap <= 0) return;
  let left = solAmt;
  while (left > 0.011 && orders.length < 15) {
    const chunk = Math.min(cap, left);
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(chunk * SOL)), max_slippage_bps: 900 });
    left -= chunk;
  }
}
function splitSell(mint: string, tokens: bigint, orders: OrderInput[]): void {
  const parts = 6;
  let left = tokens;
  for (let i = 0; i < parts && left > 0n && orders.length < 15; i++) {
    const chunk = i === parts - 1 ? left : tokens / BigInt(parts);
    if (chunk <= 0n) break;
    orders.push({ side: 'sell', mint, token_amount: chunk, max_slippage_bps: 6000 });
    left -= chunk;
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CompleteEvent') continue;
    const mint = e.mint;
    touched.add(mint);
    let m = info.get(mint);
    const curve = state.curves.get(mint);
    const price = curve && curve.virtual_token_reserves > 0n
      ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) : 0;
    if (!m) {
      m = { peak: price, trough: price, firstSlot: slot, trades: 0, buyVol: 0, sellVol: 0, lastSlot: slot, buyers: [], realHist: [] };
      info.set(mint, m);
    }
    if (e.event === 'TradeEvent') {
      const dt = Math.max(0, slot - m.lastSlot);
      const decay = dt ? Math.exp(-dt / 250) : 1;
      m.buyVol *= decay; m.sellVol *= decay;
      if (e.is_buy) { m.buyVol += Number(e.quote_amount) / SOL; m.buyers.push([slot, e.user]); }
      else m.sellVol += Number(e.quote_amount) / SOL;
      m.trades += 1;
    }
    if (price > 0) {
      m.peak = Math.max(m.peak, price);
      m.trough = price < m.peak * 0.92 ? Math.min(m.trough, price) : price;
    }
    m.lastSlot = slot;
  }
  for (const mint of touched) {
    const m = info.get(mint)!;
    m.buyers = m.buyers.filter(([s]) => s >= slot - 300);
    m.realHist.push([slot, realOf(state, mint)]);
    while (m.realHist.length && m.realHist[0][0] < slot - 1200) m.realHist.shift();
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy' && !meta.has(fill.mint)) {
      meta.set(fill.mint, { first: slot, peak: priceOf(state, fill.mint), lastAdd: slot, adds: 1, probe: false, lastSell: -9999 });
    }
  }
  const eq = equity(state);
  const cash = Number(state.freeCashLamports()) / SOL;
  const orders: OrderInput[] = [];
  const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));

  // Exits and earned adds on open positions.
  for (const [mint, hold] of state.positions) {
    if (orders.length >= 15 || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(state, mint);
    const m = info.get(mint);
    let pm = meta.get(mint);
    if (!pm) { pm = { first: slot, peak: price, lastAdd: slot, adds: 1, probe: false, lastSell: -9999 }; meta.set(mint, pm); }
    pm.peak = Math.max(pm.peak, price);
    const avg = hold.token_amount > 0n ? Number(hold.cost_lamports) / Number(hold.token_amount) : price;
    const value = (Number(hold.token_amount) * price) / SOL;
    const staleLimit = pm.probe ? P.probeStale : P.stale;
    let sellFrac = 0;
    if (price <= avg * (1 - P.stopLoss)) sellFrac = 1;
    else if (pm.peak > avg * (1 + P.trailArm) && price <= pm.peak * (1 - P.trail)) sellFrac = 1;
    else if (slot - pm.first > staleLimit && price < avg * (1 + P.staleGain)) sellFrac = 1;
    else if (realOf(state, mint) < 3.5) sellFrac = 1;
    else if (price >= avg * (1 + P.takeProfit)) sellFrac = P.tpFrac;
    if (sellFrac > 0 && slot - pm.lastSell >= 250 && value >= 0.004) {
      const tokens = sellFrac >= 1 ? hold.token_amount : (hold.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
      splitSell(mint, tokens, orders);
      pm.lastSell = slot;
      continue;
    }
    if (sellFrac > 0) continue;
    const flow = m ? m.buyVol / (m.buyVol + m.sellVol + 1e-9) : 0;
    if (slot - pm.lastAdd >= P.cooldown && pm.adds < P.maxAdds && value < eq * P.posCap
        && price >= avg * (1 + (pm.probe ? 0.25 : P.addGain)) && m && price >= m.peak * (1 - P.nearPeak)
        && flow >= P.flowMin && cash > eq * P.cashKeep) {
      const amt = Math.min(eq * P.addFrac * Math.pow(P.addGrowth, pm.adds), cash * 0.9);
      if (amt >= 0.02) { splitBuy(state, mint, amt, orders); pm.lastAdd = slot; pm.adds += 1; pm.probe = false; }
    }
  }

  // Entries: core graduation rides first, then breadth probes.
  const candidates: Array<{ mint: string; real: number; core: boolean }> = [];
  for (const mint of touched) {
    if (state.positions.has(mint) || pendingMints.has(mint) || traded.has(mint)) continue;
    const curve = state.curves.get(mint);
    const m = info.get(mint);
    if (!curve || curve.complete || !m || m.trades < 3) continue;
    const real = realOf(state, mint);
    const price = priceOf(state, mint);
    const age = slot - m.firstSlot;
    const flow = m.buyVol / (m.buyVol + m.sellVol + 1e-9);
    if (flow < P.flowMin || price <= 0) continue;
    const dip = m.peak > 0 ? 1 - price / m.peak : 0;
    const bounce = m.trough > 0 ? price / m.trough - 1 : 0;
    const momentum = price >= m.peak * (1 - P.nearPeak);
    const dipEntry = dip >= P.dipLo && dip <= P.dipHi && bounce >= P.bounce;
    if (!momentum && !dipEntry) continue;
    const core = real >= P.coreRealMin && real <= P.coreRealMax && age <= P.coreAgeMax;
    const buyers = new Set(m.buyers.map(([, u]) => u)).size;
    const probe = real >= P.probeRealMin && real <= P.probeRealMax && age <= P.probeAgeMax && buyers >= P.probeBuyers;
    if (core) candidates.push({ mint, real, core: true });
    else if (probe) candidates.push({ mint, real, core: false });
  }
  candidates.sort((a, b) => Number(b.core) - Number(a.core) || b.real - a.real);
  for (const cand of candidates) {
    if (orders.length >= 15) break;
    if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= 5) break;
    if (cash <= eq * P.cashKeep) break;
    if (!cand.core && traded.size >= P.probeTarget) continue;
    const amt = cand.core ? Math.min(eq * P.entryFrac, cash * 0.9) : P.probeSol;
    if (amt < 0.012) continue;
    const before = orders.length;
    splitBuy(state, cand.mint, amt, orders);
    if (orders.length > before) {
      traded.add(cand.mint);
      meta.set(cand.mint, { first: slot, peak: priceOf(state, cand.mint), lastAdd: slot, adds: 1, probe: !cand.core, lastSell: -9999 });
    }
  }
  return orders.slice(0, 16);
}

await runBot({ onBatch });
