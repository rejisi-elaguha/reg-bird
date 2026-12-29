/* Dashboard <-> real Chrome Aviator iframe bridge (live mode only) */

const BRIDGE_URL = window.location.origin;
const $b = (id) => document.getElementById(id);

let bridgeStatus = null;
let inspectResult = null;
let gameTarget = null;
let armed = false;
let gameTimer = null;
let lastReattach = 0;
let live = {
  crashSeq: 0,
  seqInit: false,
  lastBalance: null,
  roundStake: 0,
  wasCrashed: false,
  waitConfigured: false,
  dryCredited: false,
  dryCreditedPnl: 0,
  roundStartBalance: null,
};

// Money amounts keep 2dp precision (avoids float artifacts like 2.5500000003);
// the user's cashout odd itself is never rounded.
const round2 = (x) => Math.round(x * 100) / 100;

// Bet 1 only: every martingale round stays on Bet 1, doubling on each loss.
let mg = {
  step: 0,       // stake = initialAmount * 2^step
};

// Smooth 60 fps plane mirror driven by the latest live multiplier.
const mirror = { mult: 1, target: 1, crashed: false, raf: null };
function setMirror(mult, crashed) {
  mirror.target = Number(mult) || 1;
  mirror.crashed = !!crashed;
  if (mirror.crashed || mirror.target < mirror.mult) mirror.mult = mirror.target;
}
function startMirrorLoop() {
  if (mirror.raf) return;
  const tick = () => {
    if (!mirror.crashed && mirror.target > mirror.mult) {
      mirror.mult += (mirror.target - mirror.mult) * 0.28;
      if (mirror.target - mirror.mult < 0.004) mirror.mult = mirror.target;
    }
    const progress = mirror.mult > 1 ? Math.min(1, Math.log(mirror.mult) / Math.log(25)) : 0;
    window.Dashboard.drawMirror(mirror.mult, progress, mirror.crashed);
    mirror.raf = requestAnimationFrame(tick);
  };
  mirror.raf = requestAnimationFrame(tick);
}

const READ_GAME_JS = `(() => {
  const q = (s, r = document) => r.querySelector(s);
  const panes = [...document.querySelectorAll('app-bet-control .controls')];
  return {
    balance: parseFloat((q('.balance-amount')?.textContent || '').replace(/,/g, '')) || 0,
    crashes: [...document.querySelectorAll('.result-history .payout')].slice(0, 30)
      .map(e => parseFloat((e.textContent || '').replace(/[^0-9.]/g, '')) || 0),
    panels: panes.map(p => {
      const autoBet = q('.auto-bet-wrapper .input-switch', p);
      const autoCash = q('.cash-out-switcher .input-switch', p);
      return {
        stake: q('.first-row input[type=text]', p)?.value || '',
        autoTab: !![...p.querySelectorAll('.navigation-switcher button.tab')]
          .find(b => b.textContent.trim() === 'Auto')?.classList.contains('active'),
        autoBetOn: !!autoBet && !autoBet.classList.contains('off'),
        autoCashOn: !!autoCash && !autoCash.classList.contains('off'),
        autoCashVal: q('.cashout-spinner-wrapper input', p)?.value || '',
        betBtn: (q('.first-row .btn.bet', p)?.textContent || '').trim().replace(/\\s+/g, ' ')
      };
    })
  };
})()`;

function configureBet1JS(stake, cashout) {
  return `(() => {
    const ps = [...document.querySelectorAll('app-bet-control .controls')];
    const out = [];
    const setVal = (el, val) => {
      el.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(val));
      ['keydown', 'input', 'keyup', 'change', 'blur'].forEach(t => el.dispatchEvent(new Event(t, { bubbles: true })));
    };
    const setSwitch = (el, wantOn) => {
      if (!el) return 'missing';
      const isOn = !el.classList.contains('off');
      if (isOn !== wantOn) { el.click(); return 'toggled'; }
      return 'ok';
    };
    // Bet 2 is removed from this system: force its Auto Bet OFF on the real
    // game panel (if present) so it can never place a wager.
    const p2 = ps[1];
    if (p2) out.push('Bet 2 autoBet:' + setSwitch(p2.querySelector('.auto-bet-wrapper .input-switch'), false));
    const p = ps[0];
    if (!p) { out.push('Bet 1 panel not found'); return out; }
    const autoTab = [...p.querySelectorAll('.navigation-switcher button.tab')]
      .find(b => b.textContent.trim() === 'Auto');
    if (autoTab && !autoTab.classList.contains('active')) { autoTab.click(); out.push('Bet 1 Auto tab'); }
    out.push('Bet 1 autoCash:' + setSwitch(p.querySelector('.cash-out-switcher .input-switch'), true));
    const cashEl = p.querySelector('.cashout-spinner-wrapper input');
    if (cashEl) { setVal(cashEl, ${JSON.stringify(cashout)}); out.push('Bet 1 cashout=' + ${JSON.stringify(cashout)}); }
    const stakeEl = p.querySelector('.first-row input[type=text]');
    if (stakeEl) { setVal(stakeEl, ${JSON.stringify(stake)}); out.push('Bet 1 stake=' + ${JSON.stringify(stake)}); }
    out.push('Bet 1 autoBet:' + setSwitch(p.querySelector('.auto-bet-wrapper .input-switch'), true));
    return out;
  })()`;
}

function clickBet1JS() {
  return `(() => {
    const p = [...document.querySelectorAll('app-bet-control .controls')][0];
    const btn = p && p.querySelector('.first-row .btn.bet');
    const label = btn ? btn.textContent.trim().replace(/\\s+/g, ' ') : '';
    if (btn && !/cancel|stop/i.test(label)) { btn.click(); return 'clicked Bet 1 (' + label + ')'; }
    return 'Bet 1 not clicked: ' + label;
  })()`;
}

function disableBothJS() {
  return `(() => {
    const ps = [...document.querySelectorAll('app-bet-control .controls')];
    return ps.map((p, i) => {
      const s = p && p.querySelector('.auto-bet-wrapper .input-switch');
      if (!s) return 'Bet ' + (i + 1) + ': missing auto bet switch';
      if (!s.classList.contains('off')) { s.click(); return 'Bet ' + (i + 1) + ': Auto Bet OFF'; }
      return 'Bet ' + (i + 1) + ': already off';
    }).join(', ');
  })()`;
}

function bLog(msg) {
  const el = $b("bridgeLog");
  const ts = new Date().toLocaleTimeString();
  el.textContent = `${ts}  ${msg}\n` + el.textContent;
  if (el.textContent.length > 4000) el.textContent = el.textContent.slice(0, 4000);
}

async function bridgeApi(path, body) {
  const init = body ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  } : {};
  const res = await fetch(BRIDGE_URL + path, init);
  return res.json();
}

async function bridgeEval(expression) {
  if (!gameTarget) return null;
  const res = await bridgeApi("/api/eval", { sessionId: gameTarget.cdpSessionId, expression });
  if (!res.ok) throw new Error(res.error || "eval failed");
  return res.value;
}

function scoreTarget(t) {
  const url = (t.url || "").toLowerCase();
  let score = 0;
  if (url.includes("spribegaming.com") || url.includes("aviator")) score += 10;
  if (url.includes("/casino/game/3187")) score += 3;
  const text = `${t.inputs.map((i) => i.aria + " " + i.placeholder + " " + i.text).join(" ")} ${t.buttons.map((b) => b.text + " " + b.aria).join(" ")}`.toLowerCase();
  if (text.includes("auto bet")) score += 4;
  if (text.includes("auto cash out")) score += 4;
  if (text.includes("ugx")) score += 1;
  return score;
}

function findGameTarget(result) {
  const ranked = ((result && result.targets) || [])
    .map((t) => ({ t, score: scoreTarget(t) }))
    .sort((a, b) => b.score - a.score);
  return ranked.length && ranked[0].score >= 10 ? ranked[0].t : null;
}

function currentStake() {
  const st = window.Dashboard.state();
  return Math.min(st.maxStake, round2(st.initialAmount * Math.pow(2, mg.step)));
}

function updateArmButton() {
  const ok = !!(bridgeStatus && bridgeStatus.connected && gameTarget);
  $b("bridgeArmBtn").disabled = !ok;
  $b("bridgeArmBtn").textContent = armed ? "Stop Martingale" : "Activate Martingale & Start Placing Bets";
}

async function refreshBridge() {
  try {
    bridgeStatus = await bridgeApi("/api/status");
    $b("bridgeDot").classList.toggle("on", !!bridgeStatus.connected);
    if (bridgeStatus.connected) {
      $b("bridgeStatus").textContent = `Chrome attached · ${bridgeStatus.attached} frames · ${bridgeStatus.wsFrames} WS messages`;
      if (gameTarget) {
        $b("bridgeMeta").innerHTML = "<strong>Aviator iframe attached.</strong> Bet 1 Martingale ready; dashboard mirrors your real balance and rounds.";
      } else {
        $b("bridgeMeta").innerHTML = "Aviator iframe not found yet — retrying automatically.";
      }
    } else {
      $b("bridgeStatus").textContent = "Bridge offline — run python bridge.py";
      $b("bridgeMeta").innerHTML = 'Run <code>python bridge.py</code> to start the Chrome bridge on port 8074.';
      if (armed) disarm();
    }
  } catch (_) {
    bridgeStatus = { connected: false };
    $b("bridgeDot").classList.remove("on");
    $b("bridgeStatus").textContent = "Bridge offline — run python bridge.py";
    if (armed) disarm();
  }
  updateArmButton();
}

async function launchChrome() {
  try {
    bLog("Launching Chrome with persistent profile...");
    const r = await bridgeApi("/api/launch", {});
    if (!r.ok) { bLog("Launch failed: " + r.error); return; }
    bLog(r.alreadyRunning ? "Chrome already running with debug port." : "Chrome launched — log in to betPawa in that window.");
    await refreshBridge();
  } catch (_) {
    bLog("Cannot reach bridge. Start it with: python bridge.py");
  }
}

async function inspectGame() {
  try {
    const res = await bridgeApi("/api/inspect", {});
    inspectResult = res.result;
    gameTarget = findGameTarget(inspectResult);
    if (gameTarget) {
      const gs = await bridgeEval(READ_GAME_JS);
      const panels = (gs && gs.panels) || [];
      $b("bridgeMeta").innerHTML = `<strong>Aviator iframe attached</strong> · balance UGX ${Number(gs.balance).toLocaleString()} · ${panels.length} bet panels found.`;
      bLog(`Game attached: ${panels.length} panels, balance UGX ${gs.balance}, last crash ${gs.crashes[0] || "—"}x`);
      window.Dashboard.setBalance(gs.balance);
      window.Dashboard.setHistory(gs.crashes);
      const liveData = await bridgeApi("/api/live");
      live.seqInit = true;
      live.crashSeq = Number(liveData.crashSeq) || 0;
      live.lastBalance = gs.balance;
      live.roundStake = currentStake();
      live.wasCrashed = liveData.phase === "crashed";
      startLiveLoop();
    } else {
      $b("bridgeMeta").innerHTML = "No Aviator iframe found yet — retrying automatically.";
      bLog("No game iframe discovered yet.");
    }
    await refreshBridge();
  } catch (e) {
    bLog("Inspect failed: " + e.message);
  }
}

async function autoAttachGame() {
  try {
    const st = await bridgeApi("/api/status");
    if (!st.connected) {
      try { await bridgeApi("/api/launch", {}); } catch (_) {}
    }
    const res = await bridgeApi("/api/inspect", {});
    const payload = res && res.result ? res.result : res;
    const target = findGameTarget(payload);
    if (!target) {
      setTimeout(autoAttachGame, 2000);
      return;
    }
    gameTarget = target;
    inspectResult = payload;
    await refreshBridge();
    const gs = await bridgeEval(READ_GAME_JS);
    if (gs && gs.balance !== undefined) {
      window.Dashboard.setBalance(gs.balance);
      window.Dashboard.setHistory(gs.crashes || []);
    }
    const liveData = await bridgeApi("/api/live");
    mg = { step: 0 };
    window.Dashboard.setActiveBet(true, currentStake(), window.Dashboard.state().globalCashout);
    live.seqInit = true;
    live.crashSeq = Number(liveData.crashSeq) || 0;
    live.lastBalance = gs ? gs.balance : null;
    live.roundStake = currentStake();
    live.wasCrashed = liveData.phase === "crashed";
    live.waitConfigured = false;
    startLiveLoop();
    await readLive();
    bLog("Live Aviator attached. Plane, odds and bets mirrored.");
  } catch (_) {
    setTimeout(autoAttachGame, 2000);
  }
}

async function configureLive(clickBet = false) {
  const st = window.Dashboard.state();
  const stake = currentStake();
  const cashout = st.globalCashout;
  const dry = $b("bridgeDryRun").checked;

  window.Dashboard.setActiveBet(true, stake, cashout);

  if (dry) {
    // Dry run: real game is never configured or clicked.
    bLog(`[DRY RUN] Bet 1: stake=${stake} UGX, Auto Cash Out @ ${window.Dashboard.fmtOdd(cashout)}x${clickBet ? ", simulated bet" : ""}`);
    window.Dashboard.setBetLabel(`DRY RUN · Bet 1 · ${stake} UGX @ ${window.Dashboard.fmtOdd(cashout)}x`);
    return;
  }

  const changes = (await bridgeEval(configureBet1JS(stake, cashout))) || [];
  if (clickBet) {
    await new Promise((r) => setTimeout(r, 150));
    changes.push(await bridgeEval(clickBet1JS()));
  }

  const gs = await bridgeEval(READ_GAME_JS);
  const active = gs && gs.panels && gs.panels[0];
  bLog(`[LIVE] Bet 1 active: ${changes.join(", ")}${active ? ` · game: ${active.betBtn}` : ""}`);
  if (armed) {
    window.Dashboard.setBetLabel(`LIVE BET 1 · ${stake} UGX @ ${window.Dashboard.fmtOdd(cashout)}x${active && active.betBtn ? ` (${active.betBtn})` : ""}`);
  }
}

async function readLive() {
  if (!gameTarget || !bridgeStatus || !bridgeStatus.connected) return;
  try {
    const [liveData, gs] = await Promise.all([
      bridgeApi("/api/live"),
      bridgeEval(READ_GAME_JS),
    ]);
    if (!gs || !gs.panels || !gs.panels.length) return;
    const st = window.Dashboard.state();
    const dash = window.Dashboard;
    const seq = Number(liveData.crashSeq) || 0;
    const mult = Number(liveData.multiplier) || 0;
    const crashed = liveData.phase === "crashed";

    if (gs.balance !== st.balance) dash.setBalance(gs.balance);
    if (gs.crashes && gs.crashes.length) dash.setHistory(gs.crashes);

    if (live.wasCrashed && !crashed) { dash.resetTrail(); live.dryCredited = false; live.dryCreditedPnl = 0; }
    setMirror(mult, crashed);
    dash.setStatus(armed ? ($b("bridgeDryRun").checked ? "LIVE MIRROR · DRY RUN" : "LIVE GAME · MARTINGALE ARMED") : "LIVE GAME · MIRROR ONLY");
    if (armed) {
      dash.setBetLabel(`${$b("bridgeDryRun").checked ? "DRY RUN" : "LIVE BET"} · Bet 1 · ${currentStake()} UGX @ ${window.Dashboard.fmtOdd(st.globalCashout)}x`);
    } else {
      dash.setBetLabel("");
    }

    if (liveData.phase === "flying") live.waitConfigured = false;

    // DRY RUN auto cash out: credit the fake balance the moment the live
    // multiplier reaches the user's odd — do not wait for the crash.
    if (armed && $b("bridgeDryRun").checked && liveData.phase === "flying" && !live.dryCredited && mult > st.globalCashout) {
      const stakeNow = live.roundStake || currentStake();
      const profit = round2(stakeNow * (st.globalCashout - 1));
      live.dryCredited = true;
      live.dryCreditedPnl = profit;
      dash.applyBalanceDelta(profit);
      dash.popup(`+ ${profit} UGX`);
      bLog(`[DRY RUN] Auto cash out hit at ${mult.toFixed(2)}x · credited +${profit} UGX immediately`);
    }

    if (!live.seqInit) {
      live.seqInit = true;
      live.crashSeq = seq;
      live.lastBalance = gs.balance;
      live.roundStartBalance = gs.balance;
      live.roundStake = currentStake();
      live.wasCrashed = crashed;
      if (armed && (crashed || liveData.phase === "waiting") && !live.waitConfigured) {
        live.waitConfigured = true;
        await configureLive(true);
      }
      return;
    }
    if (seq === live.crashSeq) {
      live.lastBalance = gs.balance;
      live.wasCrashed = crashed;
      if (armed && (crashed || liveData.phase === "waiting") && !live.waitConfigured) {
        live.waitConfigured = true;
        await configureLive(true);
      }
      return;
    }

    // Exactly one real round just crashed (driven by the WebSocket crashX frame).
    const crash = Number(liveData.lastCrash) || (gs.crashes[0] || 0);
    const dry = $b("bridgeDryRun").checked;
    const stake = live.roundStake || currentStake();
    let won, pnl;
    if (dry) {
      // Dry run: simulated on the fake (user-entered) balance only.
      // Win iff the crash reached the user's auto cash out odd. If the
      // multiplier poll caught the crossing, it was already credited at
      // the hit (above) — reuse that amount, never credit twice. If the
      // crossing was missed between polls, credit here as the fallback.
      won = crash > st.globalCashout;
      pnl = !armed ? 0 : (won && live.dryCredited ? live.dryCreditedPnl : round2(won ? stake * (st.globalCashout - 1) : -stake));
    } else {
      const delta = (live.roundStartBalance === null || live.roundStartBalance === undefined) ? 0 : gs.balance - live.roundStartBalance;
      won = crash > st.globalCashout;
      pnl = delta !== 0 ? delta : (armed ? round2(won ? stake * (st.globalCashout - 1) : -stake) : 0);
    }

    if (armed) {
      if (dry && pnl !== 0 && !live.dryCredited) dash.applyBalanceDelta(pnl);
      if (won) {
        // Positive round: step and Bet 1 amount return to user defaults.
        mg = { step: 0 };
        dash.resetToDefaults();
      } else {
        // Loss: stay on Bet 1, stake doubles next round.
        mg.step = Math.min(20, mg.step + 1);
      }
      dash.setActiveBet(true, currentStake(), st.globalCashout);
      // Stop-loss: never chase recovery with a stake the balance cannot fund
      // (betPawa would reject it and the dashboard would record phantom rounds).
      if (!won && currentStake() > (Number(st.balance) || 0)) {
        bLog(`[STOP-LOSS] Recovery stake ${currentStake()} UGX exceeds balance ${st.balance} UGX — stopping to protect remaining balance`);
        disarm();
      }
    }

    if (armed || Math.abs(pnl) > 0) {
      dash.recordRound({ crash, stake, pnl, slot: 0 });
      bLog(`ROUND ${st.roundNo}: Bet 1 crash ${crash.toFixed(2)}x · stake ${stake} UGX · ${won ? "WIN" : "LOSS"} (${pnl >= 0 ? "+" : ""}${pnl} UGX)${armed ? ` · next Bet 1 ${currentStake()} UGX @ ${window.Dashboard.fmtOdd(st.globalCashout)}x` : ""}`);
    }
    dash.crashEffect();
    if (armed) {
      dash.banner(`${won ? "WIN" : "CRASH"} ${crash.toFixed(2)}x · Bet 1 ${pnl >= 0 ? "+" : ""}${pnl} UGX`, won ? "win" : "loss");
    }

    live.crashSeq = seq;
    live.lastBalance = gs.balance;
    live.roundStartBalance = gs.balance;
    live.roundStake = currentStake();
    live.wasCrashed = crashed;
    live.waitConfigured = false;
    live.dryCredited = false;
    live.dryCreditedPnl = 0;
    if (armed) {
      await configureLive(true);
      live.waitConfigured = true;
    }
  } catch (e) {
    bLog("Live poll error: " + e.message);
    if (Date.now() - lastReattach > 5000) {
      lastReattach = Date.now();
      inspectGame();
    }
  }
}

function startLiveLoop() {
  stopLiveLoop();
  gameTimer = setInterval(readLive, 300);
}
function stopLiveLoop() {
  if (gameTimer) { clearInterval(gameTimer); gameTimer = null; }
}

async function disarm() {
  armed = false;
  window.Dashboard.setBetLabel("");
  window.Dashboard.setActiveBet(false, currentStake(), window.Dashboard.state().globalCashout);
  updateArmButton();
  if (!$b("bridgeDryRun").checked && gameTarget) {
    try {
      const res = await bridgeEval(disableBothJS());
      bLog(`Martingale stopped (${res}). Auto Cash Out left ON.`);
    } catch (e) {
      bLog("Martingale stopped. Could not sync Aviator: " + e.message);
    }
  } else {
    bLog("Martingale stopped.");
  }
}

function bindBridgeUI() {
  $b("bridgeLaunchBtn").addEventListener("click", launchChrome);
  $b("bridgeInspectBtn").addEventListener("click", inspectGame);
  $b("bridgeArmBtn").addEventListener("click", async () => {
    if (armed) { disarm(); return; }
    armed = true;
    mg = { step: 0 };
    window.Dashboard.setActiveBet(true, currentStake(), window.Dashboard.state().globalCashout);
    bLog($b("bridgeDryRun").checked
      ? "Martingale ARMED (dry run). Bet 1 will start at the initial stake. Uncheck dry run only if you explicitly confirm real bets."
      : "Martingale ARMED — placing live bets on Aviator. Bet 1 starts now.");
    updateArmButton();
    try {
      const [liveData, gs] = await Promise.all([
        bridgeApi("/api/live"),
        bridgeEval(READ_GAME_JS),
      ]);
      live = {
        seqInit: true,
        crashSeq: Number(liveData.crashSeq) || 0,
        lastBalance: gs ? gs.balance : null,
        roundStake: currentStake(),
        wasCrashed: liveData.phase === "crashed",
        waitConfigured: true,
        dryCredited: false,
        dryCreditedPnl: 0,
        roundStartBalance: gs ? gs.balance : null,
      };
      await configureLive(true);
      startLiveLoop();
    } catch (e) {
      bLog("Arm failed: " + e.message);
      disarm();
    }
  });
  window.Dashboard.onConfigChange(async (reason) => {
    if (reason === "initial" || reason === "amount") {
      // Preserve mg.step so an amount edit does not abandon recovery.
      const st = window.Dashboard.state();
      window.Dashboard.setActiveBet(true, currentStake(), st.globalCashout);
      if ($b("bridgeDryRun").checked) return;
    }
    if (!armed || !gameTarget || $b("bridgeDryRun").checked) return;
    try { await configureLive(false); } catch (e) { bLog("Config sync failed: " + e.message); }
  });
  setInterval(refreshBridge, 3000);
}

window.addEventListener("load", () => {
  bindBridgeUI();
  startMirrorLoop();
  refreshBridge();
  autoAttachGame();
});
