# Strategy: btc-ledger-bot

## What the bot trades

ETH, SOL and RAY, each quoted in BTC, on 15-minute candles. The bot starts
with 1 BTC of paper money and answers every candle line with `buy`, `sell`
or `hold` plus a size in percent of total holdings. Every trade pays a 0.3%
fee and fills at the next candle's open, so the bot is always deciding one
candle ahead of its fills.

## The core idea

Enter easily, exit reluctantly. The practice window (Dec 1–4, 2026) was a
steady altcoin uptrend, and the variants that won on it were the ones that
got in early, then sat through the noise instead of trading in and out of
it. Every extra trade costs 0.3% and every exit risks missing the next leg
up, so the bot trades about four times in three days.

- **Direction:** a 12-candle fast EMA against a 48-candle slow EMA of the
  log close price, confirmed by 12-candle momentum. The entry bar is tiny
  (EMA spread above 0.01%, momentum above 0.02%): any genuine uptrend
  qualifies. The exit bar is forty times higher (spread below −0.4%,
  momentum below −0.5%), so only a real reversal gets the bot out.
- **Position sizing:** each buy is 20–30% of total holdings, scaled by
  volatility — the noisier the asset's last 24 candles, the smaller the
  buy — so one asset's 15-minute noise contributes about the same risk as
  another's. Total altcoin exposure is capped at 50% of holdings and no
  single asset above 40%; the rest stays in BTC.
- **Risk control:** every open position carries a 2% stop-loss against its
  cost and a 2% trailing stop from its peak value. Stops bypass the
  cooldown and always win over the trend signal. In a falling market the
  entry bar is rarely met at all, so the bot mostly sits in BTC.
- **Patience:** after an entry the bot waits 6 candles before adding or
  re-entering the same asset, and it stops opening trades in the last
  three steps (an order on the final step never fills).

## What the bot knows about its own money

The harness never tells the bot its balance, so the bot keeps its own
ledger in exact integer arithmetic (pBTC): BTC balance, quantities held,
and pending orders. A pending buy or sell is applied the moment the next
line for that asset arrives, at that line's open, with the 0.3% fee —
exactly as the rules describe. Total holdings is the BTC balance plus
every position valued at its latest close. All decisions use that ledger,
so a buy is never sized beyond the BTC the bot actually has.

## Practice results (kit grade-local, Dec 1–4 window)

- Score: **1.0349 BTC** (final BTC × (1 − worst drawdown))
- Final BTC: **1.0475**
- Worst drawdown: **1.20%**
- Trades: **4** (ETH 2, RAY 2, SOL 0), fees **0.0054 BTC**, 0 rejected
- Two runs reproduced byte for byte (deterministic: no randomness, no
  clock, no network — the decision is a pure function of the candles seen)

For comparison, the first draft of this bot (fast exits, 21 trades) scored
0.9998 with a 3.66% drawdown: the fees and the whipsaw exits ate the whole
uptrend. Slowing the exits down and capping exposure is what fixed it.

## Robustness checks

The same bot was also run on three synthetic windows cut from the practice
data: the window time-reversed (a downtrend), the first half alone, and the
second half alone. Scores were 0.978, 0.980 and 1.029. In the downtrend the
bot loses about 2% — the price of entering a few false upticks before the
stops cut them — and in the choppy first half about the same. The asymmetry
is deliberate: in an uptrend it gains ~3.5%, in a downtrend it gives back
~2%.

## Limits

- The bot only trades the trend it can see in closes; it has no volume
  (the feed carries none) and no view of the order book.
- The final window is recorded after entries close, so no parameter here
  is fitted to it — only to the practice window and the stress windows
  above.
