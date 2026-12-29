/* betPawa Aviator — live-bridge dashboard view (no simulation) */

const $ = (id) => document.getElementById(id);
const fmt = (n) => Math.round(n).toLocaleString("en-UG");
const ugx = (n) => `UGX ${fmt(Math.max(0, Number(n) || 0))}`;
// Money keeps 2dp precision without float artifacts; the entered decimal
// itself (stake or odd) is never rounded to an integer.
const roundMoney = (x) => Math.round(Number(x) * 100) / 100;
const fmtMoney = (n) => { const r = roundMoney(n); return Number.isInteger(r) ? fmt(r) : String(r); };
// Incomplete keystrokes ("", "1.", "-") must not commit a fallback value.
const parseDecimal = (raw) => {
  const t = String(raw).trim();
  if (t === "" || t.endsWith(".") || t.endsWith("-")) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
// Display an odd with at least 2 decimal places, never rounding its exact value.
const fmtOdd = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return "2.00";
  let s = String(n);
  if (!s.includes(".")) s += ".00";
  else if (s.split(".")[1].length === 1) s += "0";
  return s;
};

const defaultState = () => ({
  initialAmount: 1,
  globalCashout: 2.0,
  maxStake: 100000,
  balance: 0,
  balanceLockedByUser: false,
  sessionStartBalance: 0,
  synced: false,
  roundNo: 0,
  peakStake: 1,
  history: [],
  log: [],
  slots: [
    { base: 1, autoBet: true, autoCashoutOn: true, autoCashout: 2.0, step: 0, stake: 1 },
  ],
});

let state = defaultState();
let onConfigChange = () => {};

/* DRY RUN never bases its balance on betPawa. The displayed balance comes
   from the user (balanceLockedByUser set when they type a balance or tick
   DRY RUN) until they untick DRY RUN and return to the live protocol. */
const isDryRun = () => {
  const el = $("bridgeDryRun");
  return !!(el && el.checked);
};
const isUserBalanceLocked = () => !!state.balanceLockedByUser || isDryRun();

/* ---------- persistence ---------- */

function saveState() {
  fetch("/api/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(state),
  }).catch(() => {});
}

// A max stake at/below the base amount silently disables martingale doubling
// (stake = min(maxStake, base*2^step) never grows). Keep the cap at least one
// doubling above the user's bet amount.
function ensureMaxStakeCap() {
  const minCap = roundMoney(state.initialAmount * 2);
  if (state.maxStake < minCap) {
    state.maxStake = minCap;
    const el = $("maxStake");
    if (el) el.value = minCap;
  }
}

async function loadState() {
  try {
    const res = await fetch("/api/state");
    if (!res.ok) return;
    const data = await res.json();
    if (data && Array.isArray(data.slots) && data.slots.length) {
      const slot = { ...defaultState().slots[0], ...data.slots[0] };
      state = { ...defaultState(), ...data, slots: [slot] };
      // Saved balance is restored as-is. It is only ever replaced by betPawa
      // in live mode (see setBalance guard) — never while DRY RUN is on or
      // while the user has manually entered a balance.
      state.balance = Math.max(0, Number(state.balance) || 0);
      state.balanceLockedByUser = !!data.balanceLockedByUser;
      state.sessionStartBalance = Math.max(0, Number(state.sessionStartBalance) || state.balance);
      // The user's initial amount and auto cash out odd are the defaults.
      state.initialAmount = Math.max(1, Number(state.initialAmount) || 1);
      state.globalCashout = Math.max(1.01, Number(state.globalCashout) || 2);
      state.maxStake = Math.max(1, Number(state.maxStake) || 100000);
      ensureMaxStakeCap();
      state.slots[0].base = state.initialAmount;
      state.slots[0].autoCashout = state.globalCashout;
      state.slots[0].autoCashoutOn = true;
      state.slots[0].autoBet = true;
      state.history = Array.isArray(state.history) ? state.history.slice(-30) : [];
      state.log = Array.isArray(state.log) ? state.log.slice(-60) : [];
    }
  } catch (_) {}
  syncInputsFromState();
  renderAll();
}

/* ---------- martingale math ---------- */

const rawStake = (slot) => roundMoney(slot.base * Math.pow(2, slot.step));
const nextStake = (slot) => Math.min(state.maxStake, rawStake(slot));
const recoverAmount = (slot) =>
  slot.step > 0 ? roundMoney(slot.base * (Math.pow(2, slot.step) - 1)) : 0;

/* ---------- rendering ---------- */

function syncInputsFromState() {
  $("initialAmount").value = state.initialAmount;
  $("globalCashout").value = fmtOdd(state.globalCashout);
  $("maxStake").value = state.maxStake;
  // Restore the saved balance, but never while the user is typing in it.
  if (document.activeElement !== $("balanceInput")) $("balanceInput").value = state.balance;
  // Keep the visible mode in sync with the balance source across refreshes:
  // a saved manual/dry lock re-checks DRY RUN (unticking it clears the lock).
  $("bridgeDryRun").checked = !!state.balanceLockedByUser;
  state.slots.forEach((s, i) => {
    $(`amount-${i}`).value = s.stake;
    $(`autobet-${i}`).checked = s.autoBet;
    $(`cashout-on-${i}`).checked = s.autoCashoutOn;
    $(`cashout-${i}`).value = fmtOdd(s.autoCashout);
    s.stake = nextStake(s);
  });
}

function renderAll() {
  const active = state.slots[0];
  $("topBalance").textContent = ugx(state.balance !== undefined ? state.balance : 0);
  $("statBalance").textContent = ugx(state.balance !== undefined ? state.balance : 0);
  $("statNext").textContent = ugx(nextStake(active));
  $("statStep").textContent = active.step;
  $("statRecover").textContent = ugx(recoverAmount(active));
  $("statRounds").textContent = state.roundNo;
  $("statPeak").textContent = ugx(state.peakStake);

  const pnl = Math.round((Number(state.balance) || 0) - (Number(state.sessionStartBalance) || 0));
  const pnlEl = $("statPnl");
  pnlEl.textContent = (pnl >= 0 ? "+ " : "- ") + ugx(Math.abs(pnl));
  pnlEl.className = pnl > 0 ? "pos" : pnl < 0 ? "neg" : "";

  const wins = state.log.filter((r) => r.pnl > 0).length;
  const losses = state.log.filter((r) => r.pnl < 0).length;
  $("statWl").textContent = `${wins} / ${losses}`;
  $("roundCounter").textContent = `ROUND ${state.roundNo}`;

  const box = $("historyItems");
  if (!state.history.length) {
    box.innerHTML = '<span class="history-empty">Waiting for live game rounds…</span>';
  } else {
    box.innerHTML = state.history
      .map((v) => {
        const cls = v < 2 ? "low" : v < 5 ? "mid" : v < 20 ? "high" : "jackpot";
        return `<span class="chip ${cls}">${Number(v).toFixed(2)}x</span>`;
      })
      .join("");
    box.scrollLeft = 0;
  }

  const body = $("logBody");
  if (body) body.textContent = "";

  state.slots.forEach((s, i) => {
    s.stake = nextStake(s);
    $(`step-${i}`).textContent = s.step;
    $(`stake-${i}`).textContent = fmtMoney(s.stake);
    $(`state-${i}`).textContent = s.autoBet ? "ACTIVE" : "IDLE";
    $(`state-${i}`).className = "bet-state" + (s.autoBet ? " live" : "");
    $(`card-${i}`).classList.toggle("active", !!s.autoBet);
    $(`action-${i}`).textContent = s.autoBet ? "BETTING" : "BET";
    $(`action-${i}`).disabled = true;
    $(`action-${i}`).className = "bet-action " + (s.autoBet ? "cashout-mode" : "");
    if (document.activeElement !== $(`amount-${i}`)) $(`amount-${i}`).value = s.stake;
    if (document.activeElement !== $(`cashout-${i}`)) $(`cashout-${i}`).value = fmtOdd(s.autoCashout);
  });
}

function setStatus(t) { $("statusLine").textContent = t; }
function setMultiplier(m, cls = "") {
  $("multiplier").innerHTML = `${Number(m).toFixed(2)}<span>x</span>`;
  $("multiplier").className = "multiplier " + cls;
}
function banner(text, kind) {
  const el = $("resultBanner");
  if (!text) { el.hidden = true; return; }
  el.textContent = text;
  el.className = `result-banner ${kind}`;
  el.hidden = false;
}
function alert(msg) {
  const el = $("alert");
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg;
  el.hidden = false;
}
function popup(text) {
  const el = document.createElement("div");
  el.className = "popup";
  el.textContent = text;
  $("cashoutPopups").appendChild(el);
  setTimeout(() => el.remove(), 1700);
}

/* ---------- plane / canvas mirror ---------- */

const canvas = $("sky");
const ctx = canvas.getContext("2d");
const planeEl = $("plane");
const trail = [];
const particles = [];
let flash = 0;

function resizeCanvas() {
  const rect = $("stage").getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener("resize", resizeCanvas);

function pathPoint(p) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const x0 = 0.055 * w, y0 = 0.82 * h;
  const x1 = 0.48 * w, y1 = 0.80 * h;
  const x2 = 0.96 * w, y2 = 0.14 * h;
  const q = 1 - p;
  return {
    x: q * q * x0 + 2 * q * p * x1 + p * p * x2,
    y: q * q * y0 + 2 * q * p * y1 + p * p * y2,
  };
}

function pathAngle(p) {
  const a = pathPoint(Math.max(0, p - 0.005));
  const b = pathPoint(Math.min(1, p + 0.005));
  return Math.atan2(b.y - a.y, b.x - a.x) * (180 / Math.PI);
}

function drawMirror(mult, progress, crashed) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(156,232,0,0.045)";
  ctx.lineWidth = 1;
  for (let x = 40; x < w; x += 56) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  for (let y = 30; y < h; y += 56) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
  ctx.save();
  ctx.setLineDash([6, 8]);
  ctx.strokeStyle = "rgba(156,232,0,0.22)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0.055 * w, 0.82 * h);
  ctx.quadraticCurveTo(0.48 * w, 0.80 * h, 0.96 * w, 0.14 * h);
  ctx.stroke();
  ctx.restore();

  const p = Math.max(0, Math.min(1, progress));
  const pt = pathPoint(p);
  if (!crashed) {
    const last = trail[trail.length - 1];
    if (!last || Math.hypot(last.x - pt.x, last.y - pt.y) > 2.5) {
      trail.push(pt);
      if (trail.length > 160) trail.shift();
    }
    // Soft lime glow around the flying plane.
    const glow = ctx.createRadialGradient(pt.x, pt.y, 2, pt.x, pt.y, 56);
    glow.addColorStop(0, "rgba(156,232,0,0.28)");
    glow.addColorStop(1, "rgba(156,232,0,0)");
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(pt.x, pt.y, 56, 0, Math.PI * 2); ctx.fill();
  }
  ctx.save();
  ctx.lineCap = "round";
  for (let k = 1; k < trail.length; k++) {
    const t = k / trail.length;
    ctx.strokeStyle = `rgba(156,232,0,${(0.08 + t * 0.72).toFixed(3)})`;
    ctx.lineWidth = 1 + t * 4.5;
    ctx.shadowBlur = t > 0.8 ? 12 : 0;
    ctx.shadowColor = "rgba(156,232,0,0.7)";
    ctx.beginPath(); ctx.moveTo(trail[k - 1].x, trail[k - 1].y); ctx.lineTo(trail[k].x, trail[k].y); ctx.stroke();
  }
  ctx.restore();

  setMultiplier(mult, crashed ? "crashed" : mult >= 10 ? "epic" : mult >= 5 ? "warm" : mult >= 2 ? "hot" : "");
  planeEl.style.opacity = crashed ? "0.25" : "1";
  planeEl.style.transform = `translate(${pt.x - 45}px, ${pt.y - 22}px) rotate(${pathAngle(p)}deg)`;

  if (flash > 0) {
    flash = Math.max(0, flash - 0.04);
    ctx.fillStyle = `rgba(248,97,71,${(flash * 0.16).toFixed(3)})`;
    ctx.fillRect(0, 0, w, h);
  }
  particles.forEach((pt) => {
    pt.x += pt.vx; pt.y += pt.vy; pt.vy += 3; pt.life -= 1;
    ctx.globalAlpha = Math.max(0, pt.life / 40);
    ctx.fillStyle = pt.color;
    ctx.beginPath(); ctx.arc(pt.x, pt.y, pt.size, 0, Math.PI * 2); ctx.fill();
  });
  ctx.globalAlpha = 1;
  particles.splice(0, particles.length, ...particles.filter((pt) => pt.life > 0));
}

function crashEffect() {
  flash = 1;
  const pt = pathPoint(0.6);
  for (let i = 0; i < 36; i++) {
    const a = Math.random() * Math.PI * 2, s = 1 + Math.random() * 5;
    particles.push({ x: pt.x, y: pt.y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 30 + Math.random() * 20, size: 1.5 + Math.random() * 3, color: Math.random() > 0.5 ? "#f86147" : "#ff7a00" });
  }
}

/* ---------- controls ---------- */

function resetCycle() {
  state.slots.forEach((s) => { s.step = 0; s.stake = nextStake(s); });
  alert("");
  renderAll();
  saveState();
  onConfigChange("cycle");
}

function resetAll() {
  state = defaultState();
  syncInputsFromState();
  trail.length = 0;
  particles.length = 0;
  setStatus("AWAITING LIVE BRIDGE");
  setMultiplier(1);
  banner("", "");
  renderAll();
  saveState();
  onConfigChange("reset");
}

function bindUI() {
  $("resetCycleBtn").addEventListener("click", resetCycle);
  $("resetDataBtn").addEventListener("click", resetAll);

  $("initialAmount").addEventListener("input", (e) => {
    const n = parseDecimal(e.target.value);
    if (n === null) return;
    const v = Math.max(1, n);
    state.initialAmount = v;
    ensureMaxStakeCap();
    // Preserve the martingale step: editing the amount must not abandon
    // recovery of earlier losses. Stake recomputes at the same step.
    state.slots.forEach((s) => { s.base = v; s.stake = nextStake(s); });
    renderAll(); saveState(); onConfigChange("initial");
  });
  $("globalCashout").addEventListener("input", (e) => {
    const n = parseDecimal(e.target.value);
    if (n === null) return;
    const v = Math.max(1.01, n);
    state.globalCashout = v;
    state.slots.forEach((s) => { s.autoCashout = v; });
    renderAll(); saveState(); onConfigChange("cashout");
  });
  $("globalCashout").addEventListener("blur", (e) => { e.target.value = fmtOdd(state.globalCashout); });
  $("maxStake").addEventListener("input", (e) => {
    const n = parseDecimal(e.target.value);
    if (n === null) return;
    state.maxStake = Math.max(1, n);
    ensureMaxStakeCap();
    state.slots.forEach((s) => { s.stake = nextStake(s); });
    renderAll(); saveState();
  });
  let balanceSaveTimer = null;
  const applyUserBalance = (raw, finalize) => {
    // Lock immediately so the bridge poll cannot revert mid-typing.
    state.balanceLockedByUser = true;
    if (String(raw).trim() === "") return;
    const v = Math.max(0, Number(raw) || 0);
    state.balance = v;
    state.sessionStartBalance = v;
    state.synced = false;
    renderAll();
    clearTimeout(balanceSaveTimer);
    if (finalize) saveState();
    else balanceSaveTimer = setTimeout(saveState, 250);
  };
  $("balanceInput").addEventListener("input", (e) => applyUserBalance(e.target.value, false));
  $("balanceInput").addEventListener("change", (e) => {
    applyUserBalance(e.target.value, true);
    e.target.value = state.balance;
  });
  // Protocol switch: DRY RUN = user-entered balance is the account size.
  // Unticking DRY RUN returns to live, where betPawa balance syncs again.
  $("bridgeDryRun").addEventListener("change", (e) => {
    if (e.target.checked) {
      const v = Math.max(0, Number($("balanceInput").value) || Number(state.balance) || 0);
      state.balance = v;
      state.sessionStartBalance = v;
      state.balanceLockedByUser = true;
    } else {
      state.balanceLockedByUser = false;
    }
    state.synced = false;
    renderAll(); saveState();
  });
  // NOTE: always resolve state.slots[i] at event time — loadState() replaces
  // the slot object after bindUI() runs, so a captured reference goes stale.
  state.slots.forEach((_, i) => {
    $(`amount-${i}`).addEventListener("input", (e) => {
      const s = state.slots[i];
      const n = parseDecimal(e.target.value);
      if (n === null) return;
      const v = Math.max(1, n);
      s.base = v; s.stake = nextStake(s);
      state.initialAmount = v; $("initialAmount").value = v;
      ensureMaxStakeCap();
      renderAll(); saveState(); onConfigChange("amount");
    });
    $(`autobet-${i}`).addEventListener("change", (e) => {
      state.slots[i].autoBet = e.target.checked;
      renderAll(); saveState(); onConfigChange("autobet");
    });
    $(`cashout-on-${i}`).addEventListener("change", (e) => {
      state.slots[i].autoCashoutOn = e.target.checked;
      saveState(); onConfigChange("cashout-switch");
    });
    $(`cashout-${i}`).addEventListener("input", (e) => {
      const n = parseDecimal(e.target.value);
      if (n === null) return;
      const v = Math.max(1.01, n);
      state.slots[i].autoCashout = v;
      state.globalCashout = v;
      $("globalCashout").value = fmtOdd(v);
      saveState(); onConfigChange("cashout");
    });
    $(`cashout-${i}`).addEventListener("blur", (e) => { e.target.value = fmtOdd(state.slots[i].autoCashout); });
  });
}

/* ---------- live dashboard API ---------- */

window.Dashboard = {
  state: () => state,
  onConfigChange: (fn) => { onConfigChange = fn; },
  isDryRun,
  fmtOdd,
  setBalance: (v) => {
    // Live protocol only: in DRY RUN (or after a manual balance entry) the
    // balance is the user's — betPawa must never overwrite it.
    if (isUserBalanceLocked()) return;
    const bal = Number(v);
    if (!Number.isFinite(bal)) return;
    if (!state.synced) { state.sessionStartBalance = bal; state.synced = true; }
    state.balance = bal;
    if (document.activeElement !== $("balanceInput")) $("balanceInput").value = bal;
    renderAll();
    saveState();
  },
  // Dry-run simulated PnL applied to the fake (user-entered) balance.
  applyBalanceDelta: (delta) => {
    const d = Number(delta) || 0;
    if (!d) return;
    state.balance = Math.max(0, (Number(state.balance) || 0) + d);
    if (document.activeElement !== $("balanceInput")) $("balanceInput").value = state.balance;
    renderAll();
    saveState();
  },
  setHistory: (arr) => {
    const next = (arr || []).slice(0, 30).map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0);
    const same = next.length === state.history.length && next.every((v, i) => v === state.history[i]);
    state.history = next;
    if (!same) { renderAll(); saveState(); }
  },
  setStep: (step, stake) => {
    const idx = state.slots.findIndex((s) => s.autoBet);
    const s = state.slots[idx >= 0 ? idx : 0];
    s.step = step;
    s.stake = stake !== undefined ? stake : nextStake(s);
    state.peakStake = Math.max(state.peakStake, s.stake);
    renderAll();
    saveState();
  },
  setActiveBet: (active, stake, cashout) => {
    // Bet 1 only: reflect the current martingale step and stake.
    // Never overwrite the user's default amount or default auto cash out odd.
    const s = state.slots[0];
    const base = Math.max(1, Number(state.initialAmount) || 1);
    const step = Math.max(0, Math.round(Math.log2(Math.max(1, (Number(stake) || base) / base))));
    s.base = base;
    s.step = step;
    s.stake = stake !== undefined ? Math.min(state.maxStake, roundMoney(Number(stake))) : nextStake(s);
    s.autoBet = active !== false && active !== -1;
    s.autoCashoutOn = true;
    if (cashout !== undefined && Number.isFinite(Number(cashout))) {
      s.autoCashout = Number(cashout);
    }
    state.peakStake = Math.max(state.peakStake, s.stake);
    renderAll();
    saveState();
  },
  resetToDefaults: () => {
    // After any positive round: return the bet amount and auto cash out odd
    // to the defaults provided by the user.
    const s = state.slots[0];
    s.base = state.initialAmount;
    s.step = 0;
    s.stake = state.initialAmount;
    s.autoCashout = state.globalCashout;
    s.autoCashoutOn = true;
    s.autoBet = true;
    renderAll();
    saveState();
  },
  recordRound: ({ crash, stake, pnl, slot }) => {
    state.roundNo += 1;
    state.log.push({ round: state.roundNo, stake, crash, pnl: Number(pnl) || 0, slot: slot === undefined ? 0 : slot });
    if (state.log.length > 60) state.log.shift();
    renderAll();
    saveState();
  },
  setStatus, setMultiplier, banner, alert, popup, crashEffect, drawMirror,
  setBetLabel: (text) => {
    const el = $("liveBetPill");
    if (!text) { el.hidden = true; return; }
    el.textContent = text;
    el.hidden = false;
  },
  resetTrail: () => { trail.length = 0; },
  resetCycle, resetAll,
};

(async function init() {
  bindUI();
  resizeCanvas();
  await loadState();
  setStatus("AWAITING LIVE BRIDGE");
})();
