'use strict';
// ============================================================================
//  AUTO TRADING (admin only): two simulated portfolios that run 24/7 on the server.
//   - paper : opens a position for every entry signal the scanner publishes, and closes it by the scanner's own
//             stop / target (the same rules the signals use).
//   - shadow: "free hand": looks at every scanned stock, combines the scanner setups with weekly RSI / MACD / ADX /
//             volume / relative strength / a quick historical back-test of the setup on that very stock, and trades only
//             when the combined score is high enough and the reward is at least 1:2.
//  Both: start capital 100,000$, a fixed risk of 1,000$ (1%) per position (shares = floor(1000 / |entry - stop|)),
//  no limit on the number of positions, long and short, stop-loss + take-profit on every position.
//  No money is ever traded: this is a simulation (no slippage, no commissions; a stop / target fills at its level).
// ============================================================================

const START_EQUITY = 100000;
const RISK_USD = 1000;
const MODES = ['paper', 'shadow'];
const MAX_CLOSED_KEPT = 1500;

// ---------------------------------------------------------------- indicators (weekly bars)
function emaSeries(values, n) {
  const k = 2 / (n + 1), out = [];
  let e = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null || !isFinite(v)) { out.push(e); continue; }
    e = e == null ? v : v * k + e * (1 - k);
    out.push(e);
  }
  return out;
}
function rsiLast(closes, n) {
  n = n || 14;
  if (closes.length < n + 2) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= n; l /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n;
    l = (l * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (l === 0) return 100;
  return 100 - 100 / (1 + g / l);
}
function macdHist(closes) {
  if (closes.length < 40) return null;
  const e12 = emaSeries(closes, 12), e26 = emaSeries(closes, 26);
  const line = closes.map((c, i) => (e12[i] != null && e26[i] != null) ? e12[i] - e26[i] : null);
  const sig = emaSeries(line, 9);
  const n = closes.length;
  const h = (i) => (line[i] != null && sig[i] != null) ? line[i] - sig[i] : null;
  return { hist: h(n - 1), prev: h(n - 2), line: line[n - 1] };
}
function adxLast(bars, n) {
  n = n || 14;
  if (bars.length < n * 2 + 2) return null;
  const tr = [], pdm = [], mdm = [];
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].high, l = bars[i].low, pc = bars[i - 1].close, ph = bars[i - 1].high, pl = bars[i - 1].low;
    tr.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    const up = h - ph, dn = pl - l;
    pdm.push(up > dn && up > 0 ? up : 0);
    mdm.push(dn > up && dn > 0 ? dn : 0);
  }
  let atr = 0, p = 0, m = 0;
  for (let i = 0; i < n; i++) { atr += tr[i]; p += pdm[i]; m += mdm[i]; }
  const dxs = [];
  let pdi = 0, mdi = 0;
  for (let i = n; i < tr.length; i++) {
    atr = atr - atr / n + tr[i]; p = p - p / n + pdm[i]; m = m - m / n + mdm[i];
    pdi = atr ? 100 * p / atr : 0; mdi = atr ? 100 * m / atr : 0;
    const s = pdi + mdi;
    dxs.push(s ? 100 * Math.abs(pdi - mdi) / s : 0);
  }
  if (dxs.length < n) return null;
  let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < dxs.length; i++) adx = (adx * (n - 1) + dxs[i]) / n;
  return { adx: adx, pdi: pdi, mdi: mdi };
}
function smaLast(closes, n, back) {
  const end = closes.length - (back || 0);
  if (end < n) return null;
  let s = 0;
  for (let i = end - n; i < end; i++) s += closes[i];
  return s / n;
}
function computeIndicators(bars) {
  const closes = bars.map(b => b.close);
  const n = closes.length;
  const sma = smaLast(closes, 30, 0), smaPrev = smaLast(closes, 30, 4);
  const mc = macdHist(closes), ad = adxLast(bars, 14);
  return {
    rsi: rsiLast(closes, 14),
    macdHist: mc ? mc.hist : null, macdPrev: mc ? mc.prev : null,
    adx: ad ? ad.adx : null, pdi: ad ? ad.pdi : null, mdi: ad ? ad.mdi : null,
    smaSlopeUp: sma != null && smaPrev != null ? sma > smaPrev : null,
    ret13: n > 14 ? closes[n - 1] / closes[n - 14] - 1 : null,
    price: closes[n - 1], sma30: sma
  };
}

// ---------------------------------------------------------------- candidates + simulation
// A shadow candidate from one scanner analysis: a confirmed entry, or an aggressive plan / broken-zone plan whose level
// price is touching right now. The fill is the CURRENT price (never a better one), the reward/risk is re-computed from it.
function extractCandidate(a, price) {
  if (!a || !a.direction || !(price > 0)) return null;
  const dir = a.direction;
  let kind = null, stop = null, target = null, aggr = null, setup = a.setup;
  if (a.entry != null && a.status === 'entry' && a.stop != null && a.target != null) {
    kind = 'confirmed'; stop = a.stop; target = a.target; aggr = a.aggr || null;
  } else if (a.entry == null && a.plan && dir === 'long' && !(a.disq && a.disq.indexOf('pump_wait') !== -1)) {
    const p = a.plan;
    const touching = price >= p.entry * 0.99 && price <= p.entry * 1.008;
    if (!touching || p.stop == null || p.target == null) return null;
    if (p.aggrEntry) { kind = 'aggressive'; stop = p.stop; target = p.target; aggr = p.aggr || null; }
    else if (p.supplyZone) { kind = 'zone'; stop = p.stop; target = p.target; setup = 'supply_zone'; }
    else return null;
  } else return null;
  return { dir: dir, kind: kind, setup: setup || 'unknown', entry: price, stop: stop, target: target, aggr: aggr, scannerEntry: a.entry != null ? a.entry : (a.plan ? a.plan.entry : price), atr: a.atr, vol: a.volRatio };
}
function rewardRisk(dir, entry, stop, target) {
  const risk = dir === 'long' ? entry - stop : stop - entry;
  const rew = dir === 'long' ? target - entry : entry - target;
  if (!(risk > 0) || !(rew > 0)) return 0;
  return rew / risk;
}
// Walk forward on weekly bars after bar index i; both levels inside one bar = the stop (conservative).
function simulateForward(bars, i, dir, entry, stop, target, maxBars) {
  const risk = Math.abs(entry - stop);
  if (!(risk > 0)) return null;
  const last = Math.min(bars.length - 1, i + (maxBars || 26));
  for (let j = i + 1; j <= last; j++) {
    const b = bars[j];
    const hitStop = dir === 'long' ? b.low <= stop : b.high >= stop;
    const hitTgt = dir === 'long' ? b.high >= target : b.low <= target;
    if (hitStop) return { r: -1, type: 'stop', bars: j - i };
    if (hitTgt) return { r: Math.abs(target - entry) / risk, type: 'target', bars: j - i };
  }
  if (last <= i) return null;
  const c = bars[last].close;
  return { r: (dir === 'long' ? c - entry : entry - c) / risk, type: 'open', bars: last - i };
}
// Historical results of the scanner's CONFIRMED entries on this very stock (last ~3 years), by setup.
// `analyze` is NTScanner.analyze. Entries closer than 8 weeks apart count once.
function backtestSymbol(bars, analyze, dir) {
  const out = { n: 0, wins: 0, sumR: 0, bySetup: {} };
  const from = Math.max(60, bars.length - 160);
  let skipUntil = 0;
  for (let t = from; t < bars.length - 2; t += 2) {
    if (t < skipUntil) continue;
    let a;
    try { a = analyze(bars.slice(0, t + 1), {}); } catch (e) { continue; }
    if (!a || a.direction !== dir || a.status !== 'entry' || a.entry == null || a.stop == null || a.target == null) continue;
    const sim = simulateForward(bars, t, dir, a.entry, a.stop, a.target, 26);
    if (!sim || sim.type === 'open' && sim.bars < 6) continue;
    skipUntil = t + 8;
    out.n++; out.sumR += sim.r; if (sim.r > 0) out.wins++;
    const k = a.setup || 'unknown';
    const s = out.bySetup[k] || (out.bySetup[k] = { n: 0, wins: 0, sumR: 0 });
    s.n++; s.sumR += sim.r; if (sim.r > 0) s.wins++;
  }
  out.avgR = out.n ? out.sumR / out.n : null;
  out.winRate = out.n ? out.wins / out.n : null;
  return out;
}

// ---------------------------------------------------------------- shadow decision
// Returns { score 0..100, why [..Hebrew..] }. Every line of `why` is shown to the user next to the trade.
function shadowScore(c, ind, rsDiff, bt, ownSetup) {
  const long = c.dir === 'long';
  let score = 0;
  const why = [];
  const add = (pts, txt) => { score += pts; if (txt) why.push((pts >= 0 ? '+' : '') + pts + ' ' + txt); };
  add(c.kind === 'confirmed' ? 30 : (c.kind === 'aggressive' ? 18 : 14), c.kind === 'confirmed' ? 'כניסה מאושרת של הסורק' : (c.kind === 'aggressive' ? 'מגע בתמיכה (כניסה אגרסיבית)' : 'אזור קונים שנפרץ'));
  if (ind.smaSlopeUp != null && ind.sma30 != null) {
    const aligned = long ? (ind.price > ind.sma30 && ind.smaSlopeUp) : (ind.price < ind.sma30 && !ind.smaSlopeUp);
    if (aligned) add(10, long ? 'מעל SMA30 עולה' : 'מתחת SMA30 יורד');
    else add(-6, 'לא מיושר עם SMA30');
  }
  if (ind.rsi != null) {
    if (long) { if (ind.rsi >= 45 && ind.rsi <= 66) add(8, 'RSI שבועי בריא (' + Math.round(ind.rsi) + ')'); else if (ind.rsi > 76) add(-9, 'RSI שבועי קנוי יתר (' + Math.round(ind.rsi) + ')'); else if (ind.rsi < 35) add(-4, 'RSI שבועי חלש (' + Math.round(ind.rsi) + ')'); }
    else { if (ind.rsi >= 34 && ind.rsi <= 56) add(8, 'RSI שבועי מתאים לשורט (' + Math.round(ind.rsi) + ')'); else if (ind.rsi < 24) add(-9, 'RSI שבועי מכור יתר (' + Math.round(ind.rsi) + ')'); }
  }
  if (ind.macdHist != null && ind.macdPrev != null) {
    const ok = long ? (ind.macdHist > 0 || ind.macdHist > ind.macdPrev) : (ind.macdHist < 0 || ind.macdHist < ind.macdPrev);
    if (ok) add(8, 'MACD שבועי תומך'); else add(-5, 'MACD שבועי נגדי');
  }
  if (ind.adx != null && ind.pdi != null) {
    const dirOk = long ? ind.pdi > ind.mdi : ind.mdi > ind.pdi;
    if (ind.adx >= 20 && dirOk) add(8, 'ADX ' + Math.round(ind.adx) + ' עם כיוון תומך');
    else if (ind.adx < 15) add(-3, 'ADX נמוך (אין מגמה)');
  }
  if (rsDiff != null) {
    if (long ? rsDiff > 0.02 : rsDiff < -0.02) add(6, long ? 'חזקה מ-S&P 500' : 'חלשה מ-S&P 500');
    else if (long ? rsDiff < -0.08 : rsDiff > 0.08) add(-5, long ? 'חלשה מ-S&P 500' : 'חזקה מ-S&P 500');
  }
  if (bt && bt.n >= 3 && bt.avgR != null) {
    if (bt.avgR >= 0.3) add(12, 'היסטוריה במניה: ' + bt.n + ' כניסות, ממוצע ' + bt.avgR.toFixed(2) + 'R');
    else if (bt.avgR > 0) add(6, 'היסטוריה במניה חיובית (' + bt.n + ' כניסות)');
    else add(-15, 'היסטוריה במניה שלילית (' + bt.n + ' כניסות)');
  }
  if (ownSetup && ownSetup.n >= 8) {
    const e = ownSetup.sumR / ownSetup.n;
    if (e > 0.2) add(6, 'השיטה הזו עובדת אצלי (' + ownSetup.n + ' עסקאות, ' + e.toFixed(2) + 'R)');
    else if (e < 0) add(-12, 'השיטה הזו מפסידה אצלי (' + ownSetup.n + ' עסקאות)');
  }
  const rr = rewardRisk(c.dir, c.entry, c.stop, c.target);
  if (rr >= 3) add(5, 'יחס סיכוי/סיכון 1:' + rr.toFixed(1));
  return { score: Math.max(0, Math.min(100, Math.round(score))), why: why, rr: rr };
}

// ---------------------------------------------------------------- the engine (state + statistics)
// floorTs: signals published before this moment are never auto-entered (set on reset / resume from a freeze)
function blankMode(floorTs) { return { frozen: false, since: Date.now(), floorTs: floorTs || 0, mktGate: true, seq: 0, trades: [], lastSummaryDay: '' }; }

function createEngine(opts) {
  opts = opts || {};
  const onChange = opts.onChange || function () {};
  const st = { paper: blankMode(), shadow: blankMode() };

  function load(mode, saved) {
    if (!MODES.includes(mode) || !saved || typeof saved !== 'object') return;
    const m = blankMode();
    m.frozen = !!saved.frozen; m.since = saved.since || m.since; m.floorTs = saved.floorTs || 0; m.mktGate = !!saved.mktGate; m.seq = saved.seq || 0; m.lastSummaryDay = saved.lastSummaryDay || '';
    m.trades = Array.isArray(saved.trades) ? saved.trades.filter(t => t && t.id && t.sym) : [];
    st[mode] = m;
  }
  function exportMode(mode) { return st[mode]; }

  function openTrade(mode, p) {
    const m = st[mode];
    if (!m || m.frozen) return null;
    const dir = p.dir === 'short' ? 'short' : 'long';
    const entry = +p.entry, stop = +p.stop, target = +p.target;
    if (![entry, stop, target].every(x => isFinite(x) && x > 0)) return null;
    if (dir === 'long' ? !(stop < entry && target > entry) : !(stop > entry && target < entry)) return null;
    const rr = rewardRisk(dir, entry, stop, target);
    if (rr < (p.minRR != null ? p.minRR : 0.5)) return null;
    if (m.trades.some(t => t.status === 'open' && t.sym === p.sym)) return null;
    if (p.sigKey && m.trades.some(t => t.sigKey === p.sigKey)) return null;   // one position per published signal, ever
    if (p.cooldownMs) {
      const now = p.now || Date.now();
      if (m.trades.some(t => t.status === 'closed' && t.sym === p.sym && now - t.closeTs < p.cooldownMs)) return null;
    }
    const perShare = Math.abs(entry - stop);
    const shares = Math.floor(RISK_USD / perShare);
    if (shares < 1 || shares > 2e6) return null;
    const now = p.now || Date.now();
    const t = {
      id: mode + '_' + now + '_' + (++m.seq), sym: p.sym, dir: dir, setup: p.setup || '', setupHe: p.setupHe || '',
      entry: entry, stop: stop, target: target, shares: shares, risk: +(shares * perShare).toFixed(2), rr: +rr.toFixed(2),
      openTs: now, status: 'open', lastPrice: entry, lastTs: now,
      score: p.score != null ? p.score : null, why: (p.why || []).slice(0, 12), source: p.source || '', kind: p.kind || '', sigKey: p.sigKey || ''
    };
    m.trades.unshift(t);
    onChange(mode);
    return t;
  }

  // prices: { SYM: lastPrice }. Closes every open trade whose stop / target was touched; fills at the level.
  function mark(prices, now) {
    now = now || Date.now();
    const closed = [];
    MODES.forEach(mode => {
      const m = st[mode];
      m.trades.forEach(t => {
        if (t.status !== 'open') return;
        const px = prices[t.sym];
        if (px == null || !isFinite(px)) return;
        t.lastPrice = px; t.lastTs = now;
        const short = t.dir === 'short';
        let type = null;
        if (short ? px >= t.stop : px <= t.stop) type = 'stop';
        else if (short ? px <= t.target : px >= t.target) type = 'target';
        if (type) {
          const exit = type === 'stop' ? t.stop : t.target;
          t.status = 'closed'; t.closeTs = now; t.closePrice = exit; t.exitType = type;
          t.pnl = +((short ? t.entry - exit : exit - t.entry) * t.shares).toFixed(2);
          t.rMult = +(t.pnl / t.risk).toFixed(2);
          closed.push({ mode: mode, trade: t });
        }
      });
      // keep the file small: oldest closed trades beyond the cap are dropped
      const closedList = m.trades.filter(t => t.status === 'closed');
      if (closedList.length > MAX_CLOSED_KEPT) {
        const drop = new Set(closedList.slice(MAX_CLOSED_KEPT));
        m.trades = m.trades.filter(t => !drop.has(t));
      }
    });
    if (closed.length) closed.forEach(c => onChange(c.mode));
    return closed;
  }

  function openPnl(t) {
    if (t.lastPrice == null) return 0;
    return (t.dir === 'short' ? t.entry - t.lastPrice : t.lastPrice - t.entry) * t.shares;
  }
  function dayKeyIL(ts) {
    try { return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }); } catch (e) { return new Date(ts).toISOString().slice(0, 10); }
  }
  function setupStats(mode) {
    const out = {};
    st[mode].trades.forEach(t => {
      if (t.status !== 'closed') return;
      const k = t.setup || 'unknown';
      const s = out[k] || (out[k] = { setup: k, setupHe: t.setupHe || k, n: 0, wins: 0, sumR: 0, pnl: 0 });
      s.n++; s.sumR += t.rMult || 0; s.pnl += t.pnl || 0; if ((t.pnl || 0) > 0) s.wins++;
    });
    return out;
  }
  function summary(mode, now) {
    now = now || Date.now();
    const m = st[mode];
    const open = m.trades.filter(t => t.status === 'open');
    const closed = m.trades.filter(t => t.status === 'closed');
    const realized = closed.reduce((s, t) => s + (t.pnl || 0), 0);
    const unreal = open.reduce((s, t) => s + openPnl(t), 0);
    const wins = closed.filter(t => (t.pnl || 0) > 0), losses = closed.filter(t => (t.pnl || 0) <= 0);
    const grossW = wins.reduce((s, t) => s + t.pnl, 0), grossL = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
    const today = dayKeyIL(now);
    const todayClosed = closed.filter(t => dayKeyIL(t.closeTs) === today);
    const durDays = closed.length ? closed.reduce((s, t) => s + (t.closeTs - t.openTs), 0) / closed.length / 86400000 : null;
    // max drawdown of the realized equity curve
    let peak = 0, cum = 0, dd = 0;
    closed.slice().sort((a, b) => a.closeTs - b.closeTs).forEach(t => { cum += t.pnl || 0; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; });
    return {
      mode: mode, frozen: m.frozen, since: m.since,
      startEquity: START_EQUITY, riskPerTrade: RISK_USD,
      equity: +(START_EQUITY + realized + unreal).toFixed(2),
      realized: +realized.toFixed(2), unrealized: +unreal.toFixed(2),
      todayPnl: +todayClosed.reduce((s, t) => s + (t.pnl || 0), 0).toFixed(2),
      openCount: open.length, closedCount: closed.length,
      wins: wins.length, losses: losses.length,
      winRate: closed.length ? Math.round(wins.length / closed.length * 1000) / 10 : null,
      avgR: closed.length ? +(closed.reduce((s, t) => s + (t.rMult || 0), 0) / closed.length).toFixed(2) : null,
      profitFactor: grossL > 0 ? +(grossW / grossL).toFixed(2) : (grossW > 0 ? null : 0),
      avgDurationDays: durDays != null ? +durDays.toFixed(1) : null,
      maxDrawdown: +dd.toFixed(2),
      exposure: +open.reduce((s, t) => s + t.entry * t.shares, 0).toFixed(0),
      longs: open.filter(t => t.dir === 'long').length, shorts: open.filter(t => t.dir === 'short').length
    };
  }
  function clientState(mode, now) {
    const m = st[mode];
    return {
      summary: summary(mode, now),
      open: m.trades.filter(t => t.status === 'open').slice(0, 300),
      closed: m.trades.filter(t => t.status === 'closed').slice(0, 300),
      bySetup: Object.keys(setupStats(mode)).map(k => setupStats(mode)[k])
    };
  }
  function setFrozen(mode, frozen) {
    if (!st[mode]) return false;
    if (st[mode].frozen && !frozen) st[mode].floorTs = Date.now();   // signals that appeared while frozen are not entered afterwards
    st[mode].frozen = !!frozen; onChange(mode); return true;
  }
  function reset(mode, floor) { if (!st[mode]) return false; st[mode] = blankMode(floor === undefined ? Date.now() : floor); onChange(mode); return true; }
  function floorTs(mode) { return st[mode] ? st[mode].floorTs || 0 : 0; }
  function openSymbols() {
    const s = new Set();
    MODES.forEach(mode => st[mode].trades.forEach(t => { if (t.status === 'open') s.add(t.sym); }));
    return Array.from(s);
  }
  function ownSetupStat(mode, setup, dir) {
    let n = 0, sumR = 0;
    st[mode].trades.forEach(t => { if (t.status === 'closed' && t.setup === setup && t.dir === dir) { n++; sumR += t.rMult || 0; } });
    return n ? { n: n, sumR: sumR } : null;
  }
  function dailyText(now) {
    now = now || Date.now();
    const parts = [];
    MODES.forEach(mode => {
      const s = summary(mode, now);
      const name = mode === 'paper' ? 'Paper' : 'Shadow';
      const sign = (x) => (x >= 0 ? '+' : '−') + '$' + Math.abs(Math.round(x)).toLocaleString('en-US');
      parts.push(name + (s.frozen ? ' (מוקפא)' : '') + ': תיק $' + Math.round(s.equity).toLocaleString('en-US') + ' · היום ' + sign(s.todayPnl) +
        ' · פתוחות ' + s.openCount + ' · סגורות ' + s.closedCount + (s.winRate != null ? ' · הצלחה ' + s.winRate + '%' : ''));
    });
    return parts.join('\n');
  }
  return { load, exportMode, openTrade, mark, summary, clientState, setFrozen, reset, floorTs, openSymbols, ownSetupStat, dailyText, state: st, dayKeyIL };
}

module.exports = {
  START_EQUITY, RISK_USD, MODES, createEngine, computeIndicators, extractCandidate, rewardRisk,
  simulateForward, backtestSymbol, shadowScore
};
