# Aviator Martingale Dashboard — live Chrome bridge (betPawa)

A local dashboard at **http://localhost:8074** that mirrors the betPawa Aviator layout
(dark `#171a1c` / `#252a2d`, lime `#9ce800`, flying plane, live odds, matching crash
history, one bet card (Bet 1) with Auto Bet + Auto Cash Out) and drives the **real Aviator game**
in a Chrome instance attached over the Chrome DevTools Protocol. There is no simulation mode.

## Run

Double-click **`reg.bat`**, or run:

```powershell
python bridge.py    # dashboard + Chrome CDP bridge on http://localhost:8074
```

`bridge.py` serves the dashboard UI and bridge API on port **8074**, launches Chrome
with remote debugging on port **9222** at the betPawa Aviator page, and auto-attaches to
the live game so the plane, odds, balance and crash chips appear as soon as the dashboard
opens. No external packages beyond `websockets` are required. Settings are saved to
`state.json`; the discovered DOM dump is in `inspect.json` and selectors in `selectors.json`.

## Setup

1. Double-click `reg.bat` (or run `python bridge.py`). Chrome opens with a persistent
   profile at `./chrome-profile` and the Aviator game page.
2. **Log in to betPawa in that Chrome window** (credentials are never read or stored by
   this project) and open Aviator.
3. The dashboard auto-attaches to the `aviator-next.spribegaming.com` iframe and reads
   `.balance-amount` (UGX balance), `.result-history .payout` (exact crash list), and
   `app-bet-control .controls` (both bet panels: stake input, Auto bet switch,
   Auto Cash Out switch + value input, Bet button). Live multiplier/crash comes from
   the game's decoded WebSocket frames.
4. Set **Initial amount** (e.g. `1` UGX) and **Auto cash out** (`2.00`x).
   These two values are your defaults. Doubling is uncapped: after each loss the
   Bet 1 stake doubles with no maximum, until a win recovers all losses plus the
   initial amount, then the stake returns to your default.
5. Click **Activate Martingale & Start Placing Bets**:
   - **Bet 1 only** starts at your default amount, Auto Bet + Auto Cash Out at your default odd.
   - After each loss, the Bet 1 stake doubles.
   - After any positive round (balance increases), the stake **and** auto cash out odd return
     to the defaults you provided, and the next round starts from there.
   - Check **Dry run** to preview the actions without touching the game; leave it
     unchecked to place real bets. Click **Stop Martingale** to turn Auto Bet off.

## Safety

- Activating in live mode places **real wagers** on your logged-in betPawa account.
  Automating bets may violate the site's terms and risk account restrictions.
- Martingale doubles exposure every loss with no cap; a losing streak can exhaust your
  balance quickly. Use **Dry run** to review first.
