"""Hourly Solana paper-trading bot (Python mirror of main.ts).

Speaks agent-fun/bars-replay/v1: a hello line, then one batch of hourly
bars at a time, answered with one line of orders that fill at the next
bar's open. Deterministic; no clock, randomness, or network.
"""

import json
import math
import sys

SYMBOLS = ["FARTCOIN", "JITOSOL", "POPCAT", "RAY", "SOL", "WETH", "WIF"]
REBALANCE_EVERY = 6
MAX_POSITIONS = 3
MAX_WEIGHT = 0.24
STOP_LOSS = 0.06
COOLDOWN_BARS = 12
MIN_TRADE_USD = 25.0

history = {}
ema12 = {}
cooldown_until = {}
held = {}
cost_basis = {}
bar_index = 0
cash = 10000.0
equity = 10000.0
peak_equity = 0.0


def num(value, fallback=0.0):
    try:
        out = float(value)
    except (TypeError, ValueError):
        return fallback
    return out if math.isfinite(out) else fallback


def ingest_bars(raw):
    entries = []
    if isinstance(raw, list):
        for bar in raw:
            if isinstance(bar, dict):
                entries.append((str(bar.get("symbol") or bar.get("sym") or ""), bar))
    elif isinstance(raw, dict):
        entries = list(raw.items())
    for sym, bar in entries:
        if not sym or not isinstance(bar, dict):
            continue
        close = num(bar.get("close", bar.get("c", bar.get("price", bar.get("mark")))))
        if close <= 0:
            continue
        closes = history.setdefault(sym, [])
        closes.append(close)
        if len(closes) > 96:
            closes.pop(0)
        prev = ema12.get(sym)
        k = 2.0 / 13.0
        ema12[sym] = close if prev is None else prev + k * (close - prev)


def ingest_account(raw):
    global cash, equity
    if not isinstance(raw, dict):
        return
    cash = num(raw.get("cash", raw.get("balance", raw.get("usd"))), cash)
    equity = num(raw.get("equity", raw.get("net_worth", raw.get("value"))), cash)
    positions = raw.get("positions", raw.get("holdings"))
    if isinstance(positions, dict):
        held.clear()
        for sym, pos in positions.items():
            if isinstance(pos, (int, float)):
                held[sym] = float(pos)
            elif isinstance(pos, dict):
                held[sym] = num(pos.get("qty", pos.get("quantity", pos.get("amount"))))
                cost = num(pos.get("avg_cost", pos.get("avgCost", pos.get("cost"))))
                if cost > 0:
                    cost_basis[sym] = cost
    elif isinstance(positions, list):
        held.clear()
        for pos in positions:
            if isinstance(pos, dict) and pos.get("symbol"):
                sym = str(pos["symbol"])
                held[sym] = num(pos.get("qty", pos.get("quantity", pos.get("amount"))))
                cost = num(pos.get("avg_cost", pos.get("avgCost", pos.get("cost"))))
                if cost > 0:
                    cost_basis[sym] = cost


def momentum_score(closes):
    n = len(closes)
    if n < 8:
        return None
    last = closes[-1]

    def ret(look):
        return math.log(last / closes[n - 1 - min(look, n - 1)])

    window = closes[-25:]
    diffs = [math.log(window[i] / window[i - 1]) for i in range(1, len(window))]
    mean = sum(diffs) / max(1, len(diffs))
    variance = sum((d - mean) ** 2 for d in diffs) / max(1, len(diffs))
    vol = math.sqrt(variance) or 1e-9
    if vol > 0.05:
        return None
    return (0.6 * ret(6) + 0.4 * ret(24)) / (vol * math.sqrt(6))


def target_weights():
    scored = []
    for sym in SYMBOLS:
        closes = history.get(sym)
        if not closes or len(closes) < 8:
            continue
        if bar_index < cooldown_until.get(sym, 0):
            continue
        if closes[-1] <= ema12.get(sym, closes[-1]):
            continue
        score = momentum_score(closes)
        if score is not None and score > 0:
            scored.append((sym, score))
    scored.sort(key=lambda item: -item[1])
    picks = scored[:MAX_POSITIONS]
    if not picks:
        return {"SOL": 0.18, "WETH": 0.10}
    total = sum(score for _, score in picks)
    above = seen = 0
    for sym in SYMBOLS:
        closes = history.get(sym)
        if not closes or len(closes) < 8:
            continue
        seen += 1
        if closes[-1] > ema12.get(sym, 0.0):
            above += 1
    breadth = above / seen if seen else 0.5
    exposure = 0.45 + 0.55 * breadth
    return {sym: min(MAX_WEIGHT, 0.72 * exposure * score / total)
            for sym, score in picks}


def decide():
    global bar_index
    bar_index += 1
    orders = []

    def price(sym):
        closes = history.get(sym)
        return closes[-1] if closes else 0.0

    stopped = set()
    for sym, qty in list(held.items()):
        if qty <= 0:
            continue
        cost = cost_basis.get(sym, 0.0)
        p = price(sym)
        if cost > 0 and p > 0 and p < cost * (1 - STOP_LOSS):
            orders.append({"symbol": sym, "side": "sell", "qty": qty})
            stopped.add(sym)
            cooldown_until[sym] = bar_index + COOLDOWN_BARS

    if not (bar_index % REBALANCE_EVERY == 1 or bar_index <= 2):
        return orders
    targets = target_weights()
    equity_now = equity if equity > 0 else cash
    if equity_now <= 0:
        return orders
    global peak_equity
    peak_equity = max(peak_equity, equity_now)
    drawdown = 1 - equity_now / peak_equity if peak_equity > 0 else 0.0
    brake = 0.25 if drawdown > 0.14 else 0.5 if drawdown > 0.08 else 1.0
    if brake < 1:
        targets = {sym: w * brake for sym, w in targets.items()}
    buys = []
    for sym in SYMBOLS:
        if sym in stopped:
            continue
        p = price(sym)
        if p <= 0:
            continue
        delta_usd = targets.get(sym, 0.0) * equity_now - held.get(sym, 0.0) * p
        if abs(delta_usd) < max(MIN_TRADE_USD, 0.02 * equity_now):
            continue
        order = {"symbol": sym,
                 "side": "sell" if delta_usd < 0 else "buy",
                 "qty": abs(delta_usd) / p}
        (orders if delta_usd < 0 else buys).append(order)
    return orders + buys


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        kind = str(msg.get("type") or msg.get("kind") or "")
        if kind == "hello":
            ingest_account(msg.get("account") or msg)
            continue
        if kind in ("done", "end"):
            continue
        ingest_bars(msg.get("bars") or msg.get("candles") or msg.get("market"))
        ingest_account(msg.get("account") or msg.get("portfolio"))
        sys.stdout.write(json.dumps({"orders": decide()}) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
