// btc-ledger-bot — trend-following bot for the make.fun BTC Ledger bounty.
//
// The bot trades ETH, SOL and RAY against BTC on 15-minute candles. It never
// sees its own balance: every line it reads is only that asset's candle, so it
// keeps its own ledger (BTC balance, quantities, pending fills) and rebuilds
// total holdings from the closes it has seen. All ledger maths is exact
// BigInt arithmetic in pBTC; only the signals use floating point log prices.
//
// Idea in one paragraph: ride the medium trend, size by volatility, and cut
// losers fast — but enter easily and exit reluctantly. The entry bar is
// deliberately low (a barely-positive EMA spread with a touch of momentum)
// so the bot is in the market while a trend builds, while the exit bar is
// four times higher, so ordinary 15-minute noise cannot shake it out; only a
// real reversal, a 2% stop-loss or a 2% trailing stop gets it out. That
// asymmetry is what the practice window rewarded: four trades in three days,
// under 0.6% paid in fees, and a drawdown near 1.2% while the alts rose.
// Each asset is sized so its 15-minute noise contributes about the same risk,
// total exposure to the three alts is capped at half of holdings, and the
// rest stays in BTC, which is the safe asset here because the score is final
// BTC times one minus the worst drawdown.

import * as readline from "node:readline";

// ---------------------------------------------------------------------------
// Ledger constants (exact integers, pBTC = 1e-12 BTC)
// ---------------------------------------------------------------------------

const SCALE = 1000000000000n; // 1e12: pBTC per BTC, and 1e-12 units per asset unit
const START_BTC = 1000000000000n; // 1 BTC in pBTC
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000 of the traded value
const FEE_DEN = 10000n;

// ---------------------------------------------------------------------------
// Strategy constants (tuned on the practice window, see STRATEGY.md)
// ---------------------------------------------------------------------------

const FAST_LEN = 12; // fast EMA span, in candles (3 hours)
const SLOW_LEN = 48; // slow EMA span, in candles (12 hours)
const MOM_LEN = 12; // momentum lookback, in candles
const VOL_LEN = 24; // volatility lookback, in candles (6 hours)
const WARMUP = 25; // candles before the first trade (slow EMA still settling)
const ENTER_TREND = 0.0001; // log(EMA fast / EMA slow) needed to enter
const ENTER_MOM = 0.0002; // 12-candle log momentum needed to enter
const EXIT_TREND = -0.004; // trend below this exits the position
const EXIT_MOM = -0.005; // momentum below this exits the position
const STOP_LOSS = -0.02; // exit when the position is 2% under its cost
const TRAIL_DROP = 0.02; // exit when the position falls 2% from its peak
const COOLDOWN = 6; // candles to wait between entries in one asset
const MAX_ALT_SHARE = 0.5; // never hold more than 50% of holdings in alts
const MAX_ASSET_SHARE = 0.4; // never hold more than 40% in a single asset
const BASE_PCT = 30; // anchor buy size, percent of total holdings
const TARGET_VOL = 0.003; // 15-minute log-return vol the sizing targets
const MIN_PCT = 20; // protocol minimum trade size
const MAX_PCT = 30; // biggest single buy, percent of total holdings
const LAST_TRADING_STEP = 285; // stop opening trades near the end

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type PendingOrder =
  | { kind: "buy"; spend: bigint }
  | { kind: "sell"; qty: bigint };

interface AssetState {
  closes: number[]; // log close prices, newest last
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // units held, in 1e-12 units
  cost: bigint; // pBTC spent on the fills that built this position
  peakValue: bigint; // highest position value (pBTC) since entry
  pending: PendingOrder[];
  lastTradeStep: number;
}

interface Candle {
  asset: string;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function logPrice(p: bigint): number {
  return Math.log(Number(p));
}

function stddev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance =
    xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / xs.length;
  return Math.sqrt(variance);
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

// ---------------------------------------------------------------------------
// Bot state
// ---------------------------------------------------------------------------

const ASSETS = ["ETH", "SOL", "RAY"] as const;

const state = new Map<string, AssetState>();
for (const a of ASSETS) {
  state.set(a, {
    closes: [],
    emaFast: null,
    emaSlow: null,
    qty: 0n,
    cost: 0n,
    peakValue: 0n,
    pending: [],
    lastTradeStep: -1000,
  });
}

let btc = START_BTC; // BTC balance, pBTC
let step = -1; // index of the current 15-minute step
let lastT = -1; // close timestamp of the previous line

// ---------------------------------------------------------------------------
// Ledger: apply the fills that landed on this line's open
// ---------------------------------------------------------------------------

function applyFills(asset: string, open: bigint): void {
  const st = state.get(asset)!;
  const stillPending: PendingOrder[] = [];
  for (const order of st.pending) {
    if (order.kind === "buy") {
      const afterFee = (order.spend * FEE_NUM) / FEE_DEN;
      const bought = (afterFee * SCALE) / open;
      if (bought > 0n) {
        btc -= order.spend;
        st.qty += bought;
        st.cost += order.spend;
        if (st.peakValue === 0n) st.peakValue = order.spend;
      }
      // A buy whose quantity floors to zero is rejected and takes no BTC.
    } else {
      const value = (order.qty * open) / SCALE;
      const proceeds = (value * FEE_NUM) / FEE_DEN;
      if (order.qty > 0n && value > 0n) {
        btc += proceeds;
        st.qty -= order.qty;
        if (st.qty === 0n) {
          st.cost = 0n;
          st.peakValue = 0n;
        }
      }
    }
  }
  st.pending = stillPending;
}

function positionValue(asset: string, close: bigint): bigint {
  const st = state.get(asset)!;
  if (st.qty === 0n) return 0n;
  return (st.qty * close) / SCALE;
}

function totalHoldings(closes: Map<string, bigint>): bigint {
  let total = btc;
  for (const a of ASSETS) {
    const c = closes.get(a);
    if (c !== undefined) total += positionValue(a, c);
  }
  return total;
}

function pendingBuySpend(): bigint {
  let sum = 0n;
  for (const a of ASSETS) {
    for (const o of state.get(a)!.pending) {
      if (o.kind === "buy") sum += o.spend;
    }
  }
  return sum;
}

function pendingSellQty(asset: string): bigint {
  let sum = 0n;
  for (const o of state.get(asset)!.pending) {
    if (o.kind === "sell") sum += o.qty;
  }
  return sum;
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

function trend(st: AssetState): number {
  if (st.emaFast === null || st.emaSlow === null) return 0;
  return st.emaFast - st.emaSlow; // log ratio of the two EMAs
}

function momentum(st: AssetState): number {
  const c = st.closes;
  if (c.length <= MOM_LEN) return 0;
  return c[c.length - 1] - c[c.length - 1 - MOM_LEN];
}

function volatility(st: AssetState): number {
  const c = st.closes;
  if (c.length < 3) return 0;
  const rets: number[] = [];
  const start = Math.max(1, c.length - VOL_LEN);
  for (let i = start; i < c.length; i++) rets.push(c[i] - c[i - 1]);
  return stddev(rets);
}

// ---------------------------------------------------------------------------
// Decision for one line
// ---------------------------------------------------------------------------

function decide(candle: Candle): string {
  const st = state.get(candle.asset)!;
  const lp = logPrice(candle.close);

  // Update the trend trackers with this close.
  st.closes.push(lp);
  if (st.closes.length > 200) st.closes.shift();
  const aFast = 2 / (FAST_LEN + 1);
  const aSlow = 2 / (SLOW_LEN + 1);
  st.emaFast =
    st.emaFast === null ? lp : aFast * lp + (1 - aFast) * st.emaFast;
  st.emaSlow =
    st.emaSlow === null ? lp : aSlow * lp + (1 - aSlow) * st.emaSlow;

  if (st.closes.length < WARMUP) return '{"action":"hold"}';
  if (step >= LAST_TRADING_STEP) return '{"action":"hold"}';

  // Positions are valued at the latest close of each asset. The bot's own
  // ledger tracks BTC and quantities, so total holdings is exact here.
  const holdings = totalHoldings(latestCloses);
  if (holdings <= 0n) return '{"action":"hold"}';

  const value = positionValue(candle.asset, candle.close);
  const availableQty = st.qty - pendingSellQty(candle.asset);
  const coolingDown = step - st.lastTradeStep < COOLDOWN;

  // --- Exits first: a stop or a trailing stop always wins. ---
  if (availableQty > 0n && st.cost > 0n) {
    const ret = Number(value - st.cost) / Number(st.cost);
    if (value > st.peakValue) st.peakValue = value;
    const fromPeak = Number(value - st.peakValue) / Number(st.peakValue);
    if (ret <= STOP_LOSS || fromPeak <= -TRAIL_DROP) {
      st.pending.push({ kind: "sell", qty: availableQty });
      st.lastTradeStep = step;
      return '{"action":"sell","pct":100}';
    }
  }

  const tr = trend(st);
  const mo = momentum(st);

  // --- Exit on a turned trend. Exits never wait out the cooldown: once the
  // trend has turned, staying in only pays more drawdown. ---
  if (availableQty > 0n && tr <= EXIT_TREND && mo <= EXIT_MOM) {
    st.pending.push({ kind: "sell", qty: availableQty });
    st.lastTradeStep = step;
    return '{"action":"sell","pct":100}';
  }

  // --- Entries: only with the trend and the momentum behind us. ---
  if (availableQty === 0n && tr >= ENTER_TREND && mo >= ENTER_MOM) {
    if (coolingDown) return '{"action":"hold"}';
    let altTotal = 0n;
    for (const a of ASSETS) {
      const c = latestCloses.get(a);
      if (c !== undefined) altTotal += positionValue(a, c);
    }
    if (Number(altTotal) / Number(holdings) >= MAX_ALT_SHARE) {
      return '{"action":"hold"}';
    }
    const vol = volatility(st);
    const size =
      vol > 0
        ? clampInt((BASE_PCT * TARGET_VOL) / vol, MIN_PCT, MAX_PCT)
        : MAX_PCT;
    const spend = (holdings * BigInt(size)) / 100n;
    const free = btc - pendingBuySpend();
    if (spend <= 0n || spend > (free * 98n) / 100n) {
      return '{"action":"hold"}';
    }
    st.pending.push({ kind: "buy", spend });
    st.lastTradeStep = step;
    return `{"action":"buy","pct":${size}}`;
  }

  // --- Add to a winning position, capped per asset. ---
  if (
    availableQty > 0n &&
    tr >= ENTER_TREND * 2 &&
    mo >= ENTER_MOM &&
    !coolingDown
  ) {
    if (Number(value) / Number(holdings) >= MAX_ASSET_SHARE) {
      return '{"action":"hold"}';
    }
    const vol = volatility(st);
    const size =
      vol > 0
        ? clampInt((BASE_PCT * TARGET_VOL) / vol, MIN_PCT, MAX_PCT)
        : MAX_PCT;
    const spend = (holdings * BigInt(size)) / 100n;
    const free = btc - pendingBuySpend();
    if (spend <= 0n || spend > (free * 98n) / 100n) {
      return '{"action":"hold"}';
    }
    st.pending.push({ kind: "buy", spend });
    st.lastTradeStep = step;
    return `{"action":"buy","pct":${size}}`;
  }

  return '{"action":"hold"}';
}

// Latest close seen per asset (exact pBTC), used to value other positions.
const latestCloses = new Map<string, bigint>();

// ---------------------------------------------------------------------------
// Main loop: one line in, one decision out, nothing else on stdout.
// ---------------------------------------------------------------------------

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let candle: Candle;
  try {
    const raw = JSON.parse(trimmed) as {
      asset: string;
      t: number;
      open: string;
      high: string;
      low: string;
      close: string;
    };
    candle = {
      asset: raw.asset,
      t: raw.t,
      open: BigInt(raw.open),
      high: BigInt(raw.high),
      low: BigInt(raw.low),
      close: BigInt(raw.close),
    };
  } catch {
    process.stdout.write('{"action":"hold"}\n');
    return;
  }

  if (!state.has(candle.asset)) {
    process.stdout.write('{"action":"hold"}\n');
    return;
  }

  if (candle.t !== lastT) {
    step += 1;
    lastT = candle.t;
  }

  // Fills for this asset land at this line's open, before we decide.
  applyFills(candle.asset, candle.open);
  latestCloses.set(candle.asset, candle.close);

  process.stdout.write(decide(candle) + "\n");
});
