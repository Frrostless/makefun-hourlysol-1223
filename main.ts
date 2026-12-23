// Hourly Solana paper-trading bot for the agent-fun/bars-replay/v1 protocol.
//
// Wire shape (newline-delimited JSON on stdin/stdout):
//   in : {"type":"hello", ...}                       (once, no reply)
//   in : {"type":"batch","bars":{SYM:{open,high,low,close,volume}, ...},
//         "account":{"cash":..., "equity":...,
//                    "positions":{SYM:{"qty":..., "avg_cost":...}}}}
//   out: {"orders":[{"symbol":"SOL","side":"buy","qty":1.23}, ...]}
// Orders decided on a bar fill at the next bar's open. The parser also
// tolerates bars as a list and a few field-name variants, so a harness
// dialect change does not silently zero the bot. Deterministic: no clock,
// no randomness, no network; only bars already received are used.

import * as readline from "node:readline";

const SYMBOLS = ["FARTCOIN", "JITOSOL", "POPCAT", "RAY", "SOL", "WETH", "WIF"];
const REBALANCE_EVERY = 6; // bars between target recomputations
const MAX_POSITIONS = 3;
const MAX_WEIGHT = 0.24; // per-symbol cap, fraction of equity
const STOP_LOSS = 0.06; // exit a position down this much from cost
const COOLDOWN_BARS = 12; // bars a stopped symbol sits out
const MIN_TRADE_USD = 25;

type Bar = { close: number };
type Order = { symbol: string; side: string; qty: number };

const history = new Map<string, number[]>(); // symbol -> closes, oldest first
const ema12 = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let barIndex = 0;
let cash = 10000;
let equity = 10000;
let peakEquity = 0;
const held = new Map<string, number>(); // symbol -> qty (harness-reported)
const costBasis = new Map<string, number>(); // symbol -> avg cost

function num(v: unknown, fallback = 0): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function ingestBars(raw: unknown): void {
  const entries: Array<[string, any]> = [];
  if (Array.isArray(raw)) {
    for (const b of raw) {
      if (b && typeof b === "object") {
        entries.push([String(b.symbol ?? b.sym ?? ""), b]);
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [sym, b] of Object.entries(raw as Record<string, any>)) {
      entries.push([sym, b]);
    }
  }
  for (const [sym, b] of entries) {
    if (!sym || !b || typeof b !== "object") continue;
    const close = num(b.close ?? b.c ?? b.price ?? b.mark);
    if (close <= 0) continue;
    const closes = history.get(sym) ?? [];
    closes.push(close);
    if (closes.length > 96) closes.shift();
    history.set(sym, closes);
    const prev = ema12.get(sym);
    const k = 2 / 13;
    ema12.set(sym, prev === undefined ? close : prev + k * (close - prev));
  }
}

function ingestAccount(raw: any): void {
  if (!raw || typeof raw !== "object") return;
  cash = num(raw.cash ?? raw.balance ?? raw.usd, cash);
  equity = num(raw.equity ?? raw.net_worth ?? raw.value, cash);
  const positions = raw.positions ?? raw.holdings;
  if (positions && typeof positions === "object") {
    held.clear();
    if (Array.isArray(positions)) {
      for (const p of positions) {
        if (p && p.symbol) {
          held.set(String(p.symbol), num(p.qty ?? p.quantity ?? p.amount));
          const c = num(p.avg_cost ?? p.avgCost ?? p.cost);
          if (c > 0) costBasis.set(String(p.symbol), c);
        }
      }
    } else {
      for (const [sym, p] of Object.entries(positions as Record<string, any>)) {
        if (typeof p === "number") {
          held.set(sym, p);
        } else if (p && typeof p === "object") {
          held.set(sym, num(p.qty ?? p.quantity ?? p.amount));
          const c = num(p.avg_cost ?? p.avgCost ?? p.cost);
          if (c > 0) costBasis.set(sym, c);
        }
      }
    }
  }
}

function momentumScore(closes: number[]): number | null {
  const n = closes.length;
  if (n < 8) return null;
  const last = closes[n - 1];
  const ret = (look: number): number =>
    Math.log(last / closes[n - 1 - Math.min(look, n - 1)]);
  // Hourly log-return volatility over the recent window.
  const window = closes.slice(-25);
  let mean = 0;
  const diffs: number[] = [];
  for (let i = 1; i < window.length; i++) {
    const d = Math.log(window[i] / window[i - 1]);
    diffs.push(d);
    mean += d;
  }
  mean /= Math.max(1, diffs.length);
  let variance = 0;
  for (const d of diffs) variance += (d - mean) * (d - mean);
  const vol = Math.sqrt(variance / Math.max(1, diffs.length)) || 1e-9;
  if (vol > 0.05) return null; // too wild to size responsibly
  return (0.6 * ret(6) + 0.4 * ret(24)) / (vol * Math.sqrt(6));
}

function targetWeights(): Map<string, number> {
  const scored: Array<{ sym: string; score: number }> = [];
  for (const sym of SYMBOLS) {
    const closes = history.get(sym);
    if (!closes || closes.length < 8) continue;
    if (barIndex < (cooldownUntil.get(sym) ?? 0)) continue;
    const last = closes[closes.length - 1];
    if (last <= (ema12.get(sym) ?? last)) continue; // trend filter
    const score = momentumScore(closes);
    if (score !== null && score > 0) scored.push({ sym, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const targets = new Map<string, number>();
  const picks = scored.slice(0, MAX_POSITIONS);
  if (picks.length === 0) {
    // Nothing trends up: keep a small liquid probe rather than full cash,
    // so a broad recovery is not missed entirely.
    targets.set("SOL", 0.18);
    targets.set("WETH", 0.1);
    return targets;
  }
  const totalScore = picks.reduce((s, p) => s + p.score, 0);
  // Breadth: share of symbols above their EMA12 scales total exposure, so
  // a lone riser in a falling market gets a smaller book than a broad rally.
  let above = 0;
  let seen = 0;
  for (const sym of SYMBOLS) {
    const closes = history.get(sym);
    if (!closes || closes.length < 8) continue;
    seen += 1;
    if (closes[closes.length - 1] > (ema12.get(sym) ?? 0)) above += 1;
  }
  const breadth = seen ? above / seen : 0.5;
  const exposure = 0.45 + 0.55 * breadth;
  for (const p of picks) {
    const w = Math.min(MAX_WEIGHT, (0.72 * exposure * p.score) / totalScore);
    targets.set(p.sym, w);
  }
  return targets;
}

function decide(): Order[] {
  barIndex += 1;
  const orders: Order[] = [];
  const price = (sym: string): number => {
    const closes = history.get(sym);
    return closes && closes.length ? closes[closes.length - 1] : 0;
  };

  // Stop-loss pass runs every bar, independent of the rebalance cadence.
  const stopped = new Set<string>();
  for (const [sym, qty] of held) {
    if (qty <= 0) continue;
    const cost = costBasis.get(sym) ?? 0;
    const p = price(sym);
    if (cost > 0 && p > 0 && p < cost * (1 - STOP_LOSS)) {
      orders.push({ symbol: sym, side: "sell", qty });
      stopped.add(sym);
      cooldownUntil.set(sym, barIndex + COOLDOWN_BARS);
    }
  }

  const isRebalance = barIndex % REBALANCE_EVERY === 1 || barIndex <= 2;
  if (!isRebalance) return orders;

  const targets = targetWeights();
  const equityNow = equity > 0 ? equity : cash;
  if (equityNow <= 0) return orders;
  // Drawdown brake: past 8% off the equity peak, halve every target;
  // past 14%, fall back to probe size only.
  peakEquity = Math.max(peakEquity, equityNow);
  const drawdown = peakEquity > 0 ? 1 - equityNow / peakEquity : 0;
  const brake = drawdown > 0.14 ? 0.25 : drawdown > 0.08 ? 0.5 : 1;
  if (brake < 1) {
    for (const [sym, w] of targets) targets.set(sym, w * brake);
  }

  // Sells first so buys can reuse the freed cash at the next open.
  const buys: Order[] = [];
  for (const sym of SYMBOLS) {
    if (stopped.has(sym)) continue;
    const p = price(sym);
    if (p <= 0) continue;
    const targetUsd = (targets.get(sym) ?? 0) * equityNow;
    const heldUsd = (held.get(sym) ?? 0) * p;
    const deltaUsd = targetUsd - heldUsd;
    if (Math.abs(deltaUsd) < Math.max(MIN_TRADE_USD, 0.02 * equityNow)) continue;
    const qty = Math.abs(deltaUsd) / p;
    if (deltaUsd < 0) {
      orders.push({ symbol: sym, side: "sell", qty });
    } else {
      buys.push({ symbol: sym, side: "buy", qty });
    }
  }
  return orders.concat(buys);
}

function main(): void {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const type = String(msg.type ?? msg.kind ?? "");
    if (type === "hello") {
      ingestAccount(msg.account ?? msg);
      return; // hello is not answered; batches are
    }
    if (type === "done" || type === "end") return;
    ingestBars(msg.bars ?? msg.candles ?? msg.market);
    ingestAccount(msg.account ?? msg.portfolio);
    const orders = decide();
    process.stdout.write(JSON.stringify({ orders }) + "\n");
  });
}

main();
