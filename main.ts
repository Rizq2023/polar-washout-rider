// Polar washout rider: buy hourly washouts, ride the bounce, sit in cash when cold.
// Wire protocol implemented directly: JSON lines on stdin, one reply per batch.
import { createInterface } from "node:readline";

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };

let symbols = new Map<string, Sym>();
let warmup = 0;
let minNotional = 0n;
const history = new Map<string, number[]>();
const entry = new Map<string, { price: number; peak: number; bars: number }>();
const cooldown = new Map<string, number>();
let seqNow = 0;

function priceOf(sym: string, raw: string): number {
  const s = symbols.get(sym);
  return s ? Number(raw) / 10 ** s.price_scale : 0;
}
function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars];
  return then > 0 ? hist[hist.length - 1] / then - 1 : null;
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    for (const s of msg.symbols) symbols.set(s.symbol, s);
    warmup = msg.warmup_bars ?? 0;
    minNotional = BigInt(msg.fees?.min_notional_quote_units ?? "0");
    continue;
  }
  if (msg.type === "done") break;
  if (msg.type !== "batch") continue;
  seqNow = msg.seq;
  for (const b of msg.bars as Bar[]) {
    const h = history.get(b.symbol) ?? [];
    h.push(priceOf(b.symbol, b.c));
    if (h.length > 200) h.shift();
    history.set(b.symbol, h);
  }
  for (const f of msg.fills ?? []) {
    if (f.status !== "filled") continue;
    if (f.side === "buy") {
      const p = priceOf(f.symbol, f.price);
      const old = entry.get(f.symbol);
      entry.set(f.symbol, { price: old ? (old.price + p) / 2 : p, peak: Math.max(old?.peak ?? p, p), bars: old?.bars ?? 0 });
    } else {
      entry.delete(f.symbol);
      cooldown.set(f.symbol, seqNow + 6);
    }
  }
  const orders: any[] = [];
  const cash = BigInt(msg.account.cash_quote_units);
  const equity = BigInt(msg.account.equity_quote_units);
  const positions = new Map<string, Pos>((msg.account.positions as Pos[]).map((p) => [p.symbol, p]));

  if (seqNow >= warmup) {
    // Exits first: trailing take-profit, hard stop, time stop.
    for (const [sym, pos] of positions) {
      const h = history.get(sym) ?? [];
      const p = h[h.length - 1] ?? 0;
      const e = entry.get(sym);
      if (!e || p <= 0) continue;
      e.bars += 1;
      e.peak = Math.max(e.peak, p);
      const gain = p / e.price - 1;
      const fromPeak = p / e.peak - 1;
      const exit =
        gain >= 0.12 ||
        (gain >= 0.05 && fromPeak <= -0.025) ||
        gain <= -0.07 ||
        (e.bars >= 48 && gain > 0.005) ||
        e.bars >= 72;
      if (exit) {
        orders.push({ side: "sell", symbol: sym, qty: pos.qty, max_slippage_bps: 200, client_id: `s${seqNow}-${sym}` });
        positions.delete(sym);
      }
    }
    // Entries: deepest washouts first, sized by depth, cash when nothing qualifies.
    if (positions.size < 4 && cash > equity / 10n) {
      const cands: { sym: string; dip: number; size: number }[] = [];
      for (const sym of symbols.keys()) {
        if (positions.has(sym) || (cooldown.get(sym) ?? 0) > seqNow) continue;
        const h = history.get(sym) ?? [];
        const r24 = ret(h, 24);
        const r8 = ret(h, 8);
        const r1 = ret(h, 1);
        if (r24 === null || r8 === null || r1 === null) continue;
        const dip = Math.min(r24, r8 * 1.4);
        const washout = r24 <= -0.04 || r8 <= -0.03;
        if (washout && r1 > -0.02) {
          cands.push({ sym, dip, size: dip <= -0.07 ? 0.26 : 0.18 });
        }
      }
      // Trend sleeve: strong SOL day with no washout seat taken by SOL itself.
      const solH = history.get("SOL") ?? [];
      const solR24 = ret(solH, 24);
      if (solR24 !== null && solR24 >= 0.05 && !positions.has("SOL") && !cands.some((c) => c.sym === "SOL")) {
        cands.push({ sym: "SOL", dip: -0.02, size: 0.15 });
      }
      cands.sort((a, b) => a.dip - b.dip);
      let budget = cash;
      for (const c of cands.slice(0, Math.min(2, 4 - positions.size))) {
        let notional = (equity * BigInt(Math.round(c.size * 100))) / 100n;
        if (notional > budget / 2n) notional = budget / 2n;
        if (notional < minNotional || notional <= 0n) continue;
        orders.push({ side: "buy", symbol: c.sym, notional_quote_units: notional.toString(), max_slippage_bps: 150, client_id: `b${seqNow}-${c.sym}` });
        budget -= notional;
      }
    }
  }
  // Final sanity pass: drop malformed or duplicate orders before replying.
  const seen = new Set<string>();
  const clean = orders.filter((o) => {
    if (!symbols.has(o.symbol)) return false;
    if (o.side === "buy" && BigInt(o.notional_quote_units) < minNotional) return false;
    if (o.side === "sell" && BigInt(o.qty) <= 0n) return false;
    const key = `${o.side}:${o.symbol}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const reply = JSON.stringify({ type: "reply", seq: msg.seq, orders: clean });
  if (Buffer.byteLength(reply, "utf8") > 65536) {
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders: [] }) + "\n");
  } else {
    process.stdout.write(reply + "\n");
  }
}
