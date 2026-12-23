// Hourly Solana paper-trading bot for the agent-fun/bars-replay/v1 protocol.
//
// Wire shape (newline-delimited JSON on stdin/stdout, protocol.schema.json):
//   in : {"type":"hello","protocol":"agent-fun/bars-replay/v1","seed":...,
//         "symbols":[{"symbol":"SOL","mint":...,"price_scale":7,
//                     "qty_scale":9}, ...],
//         "capital":{"quote":"USDC","quote_scale":6,"quote_units":...},
//         "caps":{...},"fees":{...},"warmup_bars":...}
//   in : {"type":"batch","seq":0,"t":...,
//         "bars":[{"symbol":"SOL","t":...,"o":"...","h":"...","l":"...",
//                  "c":"...","v":null,"o_depth":[...],"c_depth":[...]}],
//         "fills":[...],
//         "account":{"cash_quote_units":"...","equity_quote_units":"...",
//                    "positions":[{"symbol":"SOL","qty":"...",
//                                  "cost_quote_units":"..."}]}}
//   out: {"type":"reply","seq":0,"orders":[
//          {"side":"buy","client_id":"o1","symbol":"SOL",
//           "notional_quote_units":"1800000000","max_slippage_bps":300},
//          {"side":"sell","client_id":"o2","symbol":"WIF","qty":"...",
//           "max_slippage_bps":300}]}
// Prices are integer strings at each symbol's price_scale (USDC per unit),
// quantities at its qty_scale, quote amounts at capital.quote_scale.
// Orders decided on a batch fill at the next bar's open. Deterministic:
// no clock, no randomness, no network; only bars already received are used.

import * as readline from "node:readline";

const REBALANCE_EVERY = 6; // bars between target recomputations
const MAX_POSITIONS = 3;
const MAX_WEIGHT = 0.24; // per-symbol cap, fraction of equity (cap is 25%)
const STOP_LOSS = 0.06; // exit a position down this much from cost
const COOLDOWN_BARS = 12; // bars a stopped symbol sits out
const MIN_TRADE_USD = 25;
// 100 bps past the reference price, matching the house baselines: orders
// fill at the next bar's open, and a 300 bps cap would still fill after a
// 3% adverse gap. A refused stop-loss is retried on the next bar (the stop
// pass runs every bar), so the tighter cap does not trap a losing position.
const MAX_SLIPPAGE_BPS = 100;

type Order =
  | { side: "buy"; client_id: string; symbol: string;
      notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string;
      max_slippage_bps: number };

let symbols: string[] = [];
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
let quoteScale = 6;
let warmupBars = 0;
const history = new Map<string, number[]>(); // symbol -> closes (USDC)
const ema12 = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let barIndex = 0;
let cash = 10000;
let equity = 10000;
let peakEquity = 0;
const held = new Map<string, number>(); // symbol -> qty in whole units
const heldRaw = new Map<string, bigint>(); // symbol -> qty at qty_scale
const costBasis = new Map<string, number>(); // symbol -> avg cost (USDC)
let nextClientId = 1;

function scaled(raw: unknown, scale: number): number {
  // Integer decimal string at the given scale -> plain number of units.
  const n = Number(raw);
  return Number.isFinite(n) ? n / 10 ** scale : 0;
}

function ingestHello(msg: any): void {
  quoteScale = Number(msg.capital?.quote_scale ?? 6);
  warmupBars = Number(msg.warmup_bars ?? 0);
  cash = equity = scaled(msg.capital?.quote_units, quoteScale) || cash;
  symbols = [];
  for (const s of msg.symbols ?? []) {
    if (!s || typeof s.symbol !== "string") continue;
    symbols.push(s.symbol);
    priceScale.set(s.symbol, Number(s.price_scale ?? 0));
    qtyScale.set(s.symbol, Number(s.qty_scale ?? 0));
  }
}

function ingestBars(raw: unknown): void {
  if (!Array.isArray(raw)) return;
  for (const bar of raw) {
    if (!bar || typeof bar !== "object") continue;
    const sym = String(bar.symbol ?? "");
    if (!sym) continue;
    const close = scaled(bar.c, priceScale.get(sym) ?? 0);
    if (!(close > 0)) continue;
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
  cash = scaled(raw.cash_quote_units, quoteScale);
  equity = scaled(raw.equity_quote_units, quoteScale) || cash;
  held.clear();
  heldRaw.clear();
  costBasis.clear();
  for (const pos of raw.positions ?? []) {
    if (!pos || typeof pos.symbol !== "string") continue;
    const sym = pos.symbol;
    const qty = scaled(pos.qty, qtyScale.get(sym) ?? 0);
    held.set(sym, qty);
    try {
      heldRaw.set(sym, BigInt(pos.qty));
    } catch {
      heldRaw.set(sym, 0n);
    }
    const costUsd = scaled(pos.cost_quote_units, quoteScale);
    if (qty > 0 && costUsd > 0) costBasis.set(sym, costUsd / qty);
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
  for (const sym of symbols) {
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
    // so a broad recovery is not missed entirely. Kept at 19% total (was
    // 28%): in a falling final window the probe is the main bleed versus
    // cash, while 19% still participates in a snap-back. A symbol in
    // stop-loss cooldown is not re-probed -- the cooldown must bind the
    // fallback too, or a stopped position is bought straight back.
    const cooling = (sym: string): boolean =>
      barIndex < (cooldownUntil.get(sym) ?? 0);
    if (symbols.includes("SOL") && !cooling("SOL")) targets.set("SOL", 0.12);
    if (symbols.includes("WETH") && !cooling("WETH")) targets.set("WETH", 0.07);
    return targets;
  }
  const totalScore = picks.reduce((s, p) => s + p.score, 0);
  // Breadth: share of symbols above their EMA12 scales total exposure, so
  // a lone riser in a falling market gets a smaller book than a broad rally.
  let above = 0;
  let seen = 0;
  for (const sym of symbols) {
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

function buyOrder(sym: string, usd: number): Order {
  const units = BigInt(Math.max(0, Math.floor(usd * 10 ** quoteScale)));
  return {
    side: "buy",
    client_id: `o${nextClientId++}`,
    symbol: sym,
    notional_quote_units: units.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(sym: string, qtyUnits: number): Order | null {
  const scale = qtyScale.get(sym) ?? 0;
  let raw = BigInt(Math.max(0, Math.floor(qtyUnits * 10 ** scale)));
  const cap = heldRaw.get(sym) ?? 0n;
  if (raw > cap) raw = cap; // never sell more than the account holds
  if (raw <= 0n) return null;
  return {
    side: "sell",
    client_id: `o${nextClientId++}`,
    symbol: sym,
    qty: raw.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function decide(seq: number): Order[] {
  barIndex += 1;
  if (seq < warmupBars) return []; // warm-up orders are rejected; just learn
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
      const order = sellOrder(sym, qty);
      if (order) orders.push(order);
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

  // Sells first so buys can reuse the freed cash at the next open. A buy is
  // also capped by the cash actually on hand (sell proceeds land later).
  const buys: Order[] = [];
  let cashLeft = cash;
  for (const sym of symbols) {
    if (stopped.has(sym)) continue;
    const p = price(sym);
    if (p <= 0) continue;
    const targetUsd = (targets.get(sym) ?? 0) * equityNow;
    const heldUsd = (held.get(sym) ?? 0) * p;
    const deltaUsd = targetUsd - heldUsd;
    if (Math.abs(deltaUsd) < Math.max(MIN_TRADE_USD, 0.02 * equityNow)) continue;
    if (deltaUsd < 0) {
      const order = sellOrder(sym, Math.abs(deltaUsd) / p);
      if (order) orders.push(order);
    } else {
      const spend = Math.min(deltaUsd, cashLeft);
      if (spend < MIN_TRADE_USD) continue;
      cashLeft -= spend;
      buys.push(buyOrder(sym, spend));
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
    if (msg.type === "hello") {
      ingestHello(msg);
      return; // hello is not answered; batches are
    }
    if (msg.type === "done") return;
    if (msg.type !== "batch") return;
    ingestBars(msg.bars);
    ingestAccount(msg.account);
    const orders = decide(Number(msg.seq ?? 0));
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
  });
}

main();
