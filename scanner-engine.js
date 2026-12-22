// ============================================================================
//   NexTrade SCANNER ENGINE — Yosi's weekly method (SMA30 + S/R + 5-candle)
//   Pure, testable analysis of weekly (1W) bars. No network, no DOM.
//   Exposed as window.NTScanner. main.js feeds it weekly bars per symbol.
//
//   Encodes the rules taught in /memories/repo/signal-method.md:
//     - Weekly chart, SMA30 central line, Vol MA(60), ATR(14).
//     - Trade ONLY in the direction of the main trend (up => long, down => short).
//     - Long pullback to a support confluence (SMA30 + historical support) with a
//       reversal candle and CONTRACTING volume.
//     - Breakout + >=5 weekly candles holding above/below + retest of the flipped
//       level = entry (the "5-candle rule"), both directions.
//     - Historical levels weighted by touch count (~3 = significant, 5+ = strong).
//     - Range: trade confirmed breakout of either boundary (same 5-candle rule).
//     - Below SMA30 disqualifies a long; a deep pullback needs an SMA30 RECLAIM
//       plus a fresh 2 HH + 2 HL structure before a long.
//     - Expanding volume on a decline rejects a long but CONFIRMS a short.
//     - Fib 0.5 / 0.618 are watch zones only (not an entry on their own).
//     - Alert fires a little BEFORE the entry (on the side price is coming from)
//       to give lead time — default ~1% buffer (support x 1.01).
//     - Stop = level -/+ one ATR; target = 1:2 risk:reward minimum.
// ============================================================================

(function () {
  'use strict';

  // ---- Tunable thresholds (adjust as more bell stocks are reviewed) ----------
  var CFG = {
    smaPeriod: 30,            // SMA30 (weekly) — the central line
    atrPeriod: 14,           // ATR(14) for stops
    volPeriod: 60,           // Vol MA(60)
    swingWing: 2,            // fractal half-width for swing detection
    minBars: 36,            // need enough history for SMA30 + swings
    levelTol: 0.02,         // 2% clustering tolerance for horizontal levels
    touchSignificant: 3,    // >=3 touches = significant level
    touchStrong: 5,         // >=5 touches = strong level
    nearLevel: 0.025,       // price "at" a level within 2.5%
    atStop: 0.012,          // "at entry" window (1.2%) => status entry vs watch
    ranAwayPct: 0.06,       // >6% past the entry level => don't chase (watch)
    holdCandles: 5,         // 5 weekly candles must hold past a broken level
    retestStopAtr: 0.75,    // retest setups: the flipped level is strong, so the stop sits only 0.75 ATR beyond it
    minStopPct: 0.06,       // the stop is never closer than 6% of the entry price (weekly chart needs room for a normal wick)
    shortStopBufPct: 0.025, // short stop = 2.5% above the highest high of the last two weekly candles (when tighter than the ATR stop)
    pumpMinPct: 0.10,       // DUMP (mirror, for longs): a drop of >= 10% (highest high -> trough low) inside pumpLookback weeks...
    sharpBodyRatio: 0.6,    // SHARP FALL: each of two consecutive bearish weekly candles has a body >= 60% of its range
    rallyShortMinPct: 0.07, // RALLY INTO RESISTANCE (for shorts): a rise of >= 7%, from the lowest low of the last pumpLookback weeks to the peak
    rallyVolWeeks: 13,      // ...the rally weeks must trade above the average volume of the 13 weeks (3 months) before the rally
    rallyVolRatio: 1.0,
    rallyDojiNearPct: 0.04, // ...and a short is released only by a weekly doji whose high is within 4% of the rally peak, plus one completed week
    pumpLookback: 10,       // ...measured over the last 10 weeks
    pumpPeakAge: 6,         // ...whose peak is at most 6 weeks old (an older pump is already digested)
    pumpVolRatio: 1.1,      // ...with volume of the 3 weeks BEFORE the peak candle >= 1.1x the 3 weeks before those
    pumpStopBufPct: 0.06,   // short stop after a pump = 6% above the highest high of the last two weekly candles
    stallBodyRatio: 0.3,    // a "stall" candle: red, or a body <= 30% of its range (doji / spinning top)
    lowTouchDepth: 0.06,    // a weekly low up to 6% UNDER the support/SMA30 (or 0.5% over it) in the last 2 candles = a touch
    bounceMaxAbove: 0.07,   // a green bounce candle that closes up to 7% above the support/SMA30 is still an entry (not "ran away")
    zoneBodyTol: 0.007,     // BROKEN SUPPLY ZONE: weekly opens/closes within +-0.7% belong to one resistance line
    zoneMinWeeks: 4,        // ...touched by at least 4 different weeks
    zoneMaxAbove: 0.12,     // ...and price is at most 12% above it
    zoneHighTol: 0.008,     // wick highs within +-0.8% form the top of the zone
    zoneEntryBufPct: 0.0025,// entry = a hair (0.25%) above the TOP of the broken zone
    zoneMaxAboveEntry: 0.04,// the zone plan is shown only while price is within 4% above that entry
    peakLookback: 26,       // target of a zone breakout = the highest weekly high of the last 26 weeks
    bodySupTol: 0.006,      // candle-body support: closes/opens/lows within +-0.6% belong to one line
    bodySupMinWeeks: 3,     // ...needs at least 3 different weeks
    bodySupMinSpan: 6,      // ...spread over at least 6 weeks (a real re-test, not one consolidation)
    bodySupMaxBelow: 0.08,  // ...and no more than 8% under price
    solidEntryBufPct: 0.0007, // solid pullback entry = SMA30 + 0.07% (rising back above the average)
    aggrStopBufPct: 0.02,   // AGGRESSIVE option: stop 2% beyond the last weekly candle (low for longs / high for shorts)
    lowStopBufPct: 0.005,   // pullback long stop: 0.5% under the lowest low of the last two weekly candles (never closer than minStopPct)
    flipZoneTol: 0.01,      // weekly highs/lows within +-1% of each other belong to one horizontal zone
    flipZoneVisits: 4,      // ...and the zone needs >= 4 separate visits in the last 52 weeks
    flipZoneMaxDist: 0.12,  // ...within 12% of price
    shortStopHH1Pct: 0.01,  // short after a pump: the stop is also kept 1% above the highest weekly high of the last 8 weeks
    shortStopWeeks: 8,
    shortStopMaxPct: 0.12,
    smaStopBufPct: 0.01,    // breakout-retest long: stop 1% under SMA30 when SMA30 is below the last two weekly lows
    smaStopMinPct: 0.03,    // ...but never tighter than 3% of the entry
    structStopMaxPct: 0.07, // a structure stop (below the previous resistance) is used only if it is within 7% of the entry (else the 6% minimum)
    aggrMaxRiskRatio: 0.8,  // ...offered only when its risk is <= 80% of the main stop's risk
    entryBufferPct: 0.0008, // pullback entry sits a hair (~0.08%, ≈10 cents on a $130 stock) ABOVE the support zone
    peakTargetHaircut: 0.01,// pullback target = prior 52-week peak less 1% (the peak itself rarely fills)
    pullbackMinDepth: 0.05, // a stock counts as "in a pullback" once it is >= 5% under its 52-week peak
    lostAtr: 0.3,           // "closed through a level" = a weekly close under it by more than max(2%, 0.3×ATR)
    touchLookback: 52,      // support touches are counted over the last 52 weeks
    touchBandAtr: 0.3,      // a weekly low within 0.3 ATR under the zone (or up to 0.5% above its top) is a touch
    touchBounceAtr: 0.4,    // ...and a new touch needs a bounce of >= 0.4 ATR above the zone in between
    planZoneAtr: 1.5,       // a not-yet-broken level within 1.5 ATR of price is shown to the user as a "plan" (do NOT enter yet)
    pullbackLookback: 8,    // weeks to inspect a pullback leg
    volContractRatio: 0.9,  // recent vol <= 0.9x of pullback-start vol = contracting
    volExpandRatio: 1.15,   // recent vol >= 1.15x = expanding
    volBreakoutRatio: 1.2,  // breakout week vol >= 1.2x Vol MA = quality
    volEntryRatio: 1.0,     // pullback entry candle needs volume >= Vol MA (aggressive entry)
    slopeLookback: 4,       // weeks back to measure SMA30 slope
    trendTol: 0.015,        // swings within 1.5% count as the SAME level (a re-test of support doesn't cancel a trend)
    minDownDays: 120,       // a DOWNtrend needs >=120 days (4 months) of decline from the 52-week peak; shorter = range
    alertBuffer: 0.01,      // fire alert ~1% before the entry level
    rrTarget: 2,            // minimum 1:2 risk:reward
    maxTargetR: 6,          // a strong level is used as the target only if it lies within this many R of entry
    freshBreakoutMax: 10,   // a broken level that has held longer than this many weekly closes is an established support, not a fresh breakout
    staleUpDrop: 0.2,       // an "uptrend" with no new high for minDownDays and >= 20% below the 52-week peak is not an uptrend
    macroRangeWeeks: [156, 208], // windows (3/4 years) tested by the multi-year sideways filter
    macroRangeWidth: 1.8,   // closes within a band no wider than hi/lo = 1.8 over the window => candidate range
    macroRangeDrift: 0.35,  // net move over the window must be < 35% of the band height (else it is a slow trend)
    macroRangeCross: 10,    // price must cross the middle of the band at least this many times
    macroRangeSepWeeks: 12, // two tests of the same wall must be at least this many weeks apart
    targetSnapTol: 0.01     // a level within 1% of the 1:2 point still counts as "at/beyond" it
  };

  // ---- Small numeric helpers -------------------------------------------------
  function sma(bars, period, endIdx) {
    if (endIdx == null) endIdx = bars.length - 1;
    if (endIdx + 1 < period) return null;
    var sum = 0;
    for (var i = endIdx - period + 1; i <= endIdx; i++) sum += bars[i].close;
    return sum / period;
  }

  function atr(bars, period, endIdx) {
    if (endIdx == null) endIdx = bars.length - 1;
    if (endIdx + 1 <= period) return null;
    var sum = 0;
    for (var i = endIdx - period + 1; i <= endIdx; i++) {
      var h = bars[i].high, l = bars[i].low, pc = bars[i - 1].close;
      var tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
      sum += tr;
    }
    return sum / period;
  }

  function volAvg(bars, period, endIdx) {
    if (endIdx == null) endIdx = bars.length - 1;
    var n = Math.min(period, endIdx + 1), sum = 0, cnt = 0;
    for (var i = endIdx - n + 1; i <= endIdx; i++) {
      if (bars[i].volume != null) { sum += bars[i].volume; cnt++; }
    }
    return cnt ? sum / cnt : 0;
  }

  // ---- Swing detection (fractal, non-repainting) -----------------------------
  function findSwings(bars, wing) {
    wing = wing || CFG.swingWing;
    var out = [];
    for (var i = wing; i < bars.length - wing; i++) {
      var isHigh = true, isLow = true;
      for (var j = 1; j <= wing; j++) {
        if (bars[i].high <= bars[i - j].high || bars[i].high <= bars[i + j].high) isHigh = false;
        if (bars[i].low >= bars[i - j].low || bars[i].low >= bars[i + j].low) isLow = false;
      }
      if (isHigh) out.push({ idx: i, type: 'high', price: bars[i].high });
      if (isLow) out.push({ idx: i, type: 'low', price: bars[i].low });
    }
    return out;
  }

  // Collapse consecutive swings of the same type into the most extreme one, so the
  // sequence alternates high/low (classic Dow zigzag) and minor wiggles don't count.
  function zigzag(swings) {
    var out = [];
    for (var i = 0; i < swings.length; i++) {
      var s = swings[i], last = out[out.length - 1];
      if (last && last.type === s.type) {
        if ((s.type === 'high' && s.price > last.price) || (s.type === 'low' && s.price < last.price)) out[out.length - 1] = s;
      } else out.push(s);
    }
    return out;
  }

  // Confirmed swings + the swing currently FORMING after the last confirmed one.
  // A fractal low/high needs `wing` bars on its right, so a fresh lower low (e.g. a sharp
  // drop followed by a 1-2 week bounce) is invisible to findSwings. Dow theory counts it
  // already, so the tail's most extreme bar is appended as a provisional opposite swing.
  function structureSwings(bars) {
    var sw = findSwings(bars.slice(0, bars.length - 1));
    var last = sw[sw.length - 1];
    if (!last || last.idx + 1 > bars.length - 1) return sw;
    var best = null;
    for (var i = last.idx + 1; i < bars.length; i++) {
      if (last.type === 'high') { if (!best || bars[i].low < best.price) best = { idx: i, type: 'low', price: bars[i].low }; }
      else { if (!best || bars[i].high > best.price) best = { idx: i, type: 'high', price: bars[i].high }; }
    }
    if (best) sw = sw.concat([best]);
    return sw;
  }

  // ---- Trend classification (Dow structure from last swings) -----------------
  // Down = lower highs AND lows that are lower OR equal (re-testing the same support);
  // Up = higher lows AND highs that are higher OR equal. Equal = within CFG.trendTol.
  function classifyTrend(swings) {
    var zz = zigzag(swings);
    var highs = zz.filter(function (s) { return s.type === 'high'; });
    var lows = zz.filter(function (s) { return s.type === 'low'; });
    if (highs.length < 2 || lows.length < 2) return 'range';
    var h1 = highs[highs.length - 2].price, h2 = highs[highs.length - 1].price;
    var l1 = lows[lows.length - 2].price, l2 = lows[lows.length - 1].price;
    var t = CFG.trendTol;
    if ((h2 < h1 * (1 - t) && l2 <= l1 * (1 + t)) || (l2 < l1 * (1 - t) && h2 <= h1 * (1 + t))) return 'down';
    if ((h2 > h1 * (1 + t) && l2 >= l1 * (1 - t)) || (l2 > l1 * (1 + t) && h2 >= h1 * (1 - t))) return 'up';
    return 'range';
  }

  // An uptrend is NOT over just because the last bounce topped lower than the peak. Dow: it holds until the swing low
  // that STARTED the last impulse leg breaks. Mixed read (lower high + higher low) after an impulse that made a higher
  // high on a higher low, price above a rising SMA30 and still above that origin low => the trend is still up and the
  // move is a correction (CRWD: 218 -> 287 impulse from the 174 low, then 213 low and a 257 bounce = pullback, not a range).
  function uptrendIntact(bars) {
    var n = bars.length, zz = zigzag(structureSwings(bars));
    var highs = zz.filter(function (s) { return s.type === 'high'; });
    if (highs.length < 3) return false;
    var h2 = highs[highs.length - 1], h1 = highs[highs.length - 2], h0 = highs[highs.length - 3], t = CFG.trendTol;
    if (!(h2.price < h1.price * (1 - t)) || !(h1.price > h0.price * (1 + t))) return false;
    var orig = null, prevLow = null, i;
    zz.forEach(function (s) {
      if (s.type !== 'low') return;
      if (s.idx > h0.idx && s.idx < h1.idx && (!orig || s.price < orig.price)) orig = s;
    });
    if (!orig) return false;
    zz.forEach(function (s) { if (s.type === 'low' && s.idx < h0.idx) prevLow = s; });
    if (!prevLow || !(orig.price > prevLow.price * (1 - t))) return false;
    var s30 = sma(bars, CFG.smaPeriod), s30b = n > CFG.slopeLookback + CFG.smaPeriod ? sma(bars, CFG.smaPeriod, n - 1 - CFG.slopeLookback) : null;
    if (s30 == null || s30b == null || !(s30 > s30b) || bars[n - 1].close < s30 * 0.97) return false;
    for (i = h1.idx + 1; i < n; i++) { if (bars[i].close < orig.price) return false; }
    return true;
  }

  // Trend used everywhere (analyze + trendDuration). The still-forming swing may flag a
  // downtrend, but while price holds ABOVE SMA30 that provisional read is ignored and only
  // confirmed swings count (a 1-2 week bounce after a sharp dip must not flip an uptrend).
  function trendOf(bars) {
    var t = classifyTrend(structureSwings(bars));
    if (t === 'down') {
      var s = sma(bars, CFG.smaPeriod);
      if (s != null && bars[bars.length - 1].close >= s) {
        var conf = classifyTrend(findSwings(bars.slice(0, bars.length - 1)));
        if (conf !== 'down') t = conf;
      }
    }
    if (t === 'range' && uptrendIntact(bars)) return 'up';
    return t;
  }

  // Days since the 52-week peak (weekly bars, 7 days each): how long the decline has lasted.
  function declineDays(bars) {
    var n = bars.length, from = Math.max(0, n - 52), pk = from;
    for (var i = from; i < n; i++) { if (bars[i].high >= bars[pk].high) pk = i; }
    return (n - 1 - pk) * 7;
  }

  // Fresh micro-structure after a deep pullback: >=2 higher highs AND 2 higher lows.
  function hasRebuildStructure(swings, dir) {
    var highs = swings.filter(function (s) { return s.type === 'high'; });
    var lows = swings.filter(function (s) { return s.type === 'low'; });
    if (highs.length < 2 || lows.length < 2) return false;
    var h1 = highs[highs.length - 2].price, h2 = highs[highs.length - 1].price;
    var l1 = lows[lows.length - 2].price, l2 = lows[lows.length - 1].price;
    if (dir === 'up') return h2 > h1 && l2 > l1;
    return h2 < h1 && l2 < l1;
  }

  // ---- Horizontal levels weighted by touch count -----------------------------
  // Clusters swing highs+lows into price levels; counts touches within tolerance.
  function buildLevels(bars, swings) {
    var pts = swings.map(function (s) { return { price: s.price, idx: s.idx, type: s.type }; });
    pts.sort(function (a, b) { return a.price - b.price; });
    var levels = [];
    for (var i = 0; i < pts.length; i++) {
      var placed = false;
      for (var k = 0; k < levels.length; k++) {
        if (Math.abs(pts[i].price - levels[k].price) / levels[k].price <= CFG.levelTol) {
          // merge: running average + touch count (+ the outer edges of the zone)
          levels[k].price = (levels[k].price * levels[k].touches + pts[i].price) / (levels[k].touches + 1);
          levels[k].touches++;
          if (pts[i].type === 'low') levels[k].loN++; else levels[k].hiN++;
          if (pts[i].price > levels[k].hi) levels[k].hi = pts[i].price;
          if (pts[i].price < levels[k].lo) levels[k].lo = pts[i].price;
          if (pts[i].idx > levels[k].lastIdx) levels[k].lastIdx = pts[i].idx;
          placed = true;
          break;
        }
      }
      if (!placed) levels.push({ price: pts[i].price, touches: 1, lastIdx: pts[i].idx, hi: pts[i].price, lo: pts[i].price, loN: pts[i].type === 'low' ? 1 : 0, hiN: pts[i].type === 'low' ? 0 : 1 });
    }
    levels.sort(function (a, b) { return a.price - b.price; });
    return levels;
  }

  // A broken level (old resistance that became support, or old support that became resistance) is a ZONE that price
  // touched many times, not only at the swing points. Re-centre it on every weekly high (flipped resistance) / low
  // (flipped support) inside +-1% of the swing-cluster price, over the last 52 weeks before the break. This is the
  // level a trader draws by eye (EBAY: highs 119.31 / 118.05 / 118.13 / 117.63 -> 118.28 instead of the swing mean 118.72).
  function refineFlipLevel(l, bars, side) {
    if (!l) return l;
    var tol = 0.01, lo = l.price * (1 - tol), hi = l.price * (1 + tol), n = bars.length;
    var from = Math.max(0, n - 1 - CFG.touchLookback), sum = 0, cnt = 0, eps = 0, lastIdx = -10, minP = null, maxP = null;
    for (var i = from; i < n - 1; i++) {
      var p = side === 'high' ? bars[i].high : bars[i].low;
      if (p < lo || p > hi) continue;
      sum += p; cnt++;
      if (minP == null || p < minP) minP = p;
      if (maxP == null || p > maxP) maxP = p;
      if (i - lastIdx > 2) eps++;
      lastIdx = i;
    }
    if (cnt < 2) return l;
    return { price: sum / cnt, touches: Math.max(l.touches, eps), raw: l.touches, lastIdx: l.lastIdx, hi: Math.max(l.hi != null ? l.hi : maxP, maxP), lo: Math.min(l.lo != null ? l.lo : minP, minP) };
  }

  function nearestLevelBelow(levels, price) {
    var best = null;
    for (var i = 0; i < levels.length; i++) {
      if (levels[i].price <= price && (!best || levels[i].price > best.price)) best = levels[i];
    }
    return best;
  }
  function nearestLevelAbove(levels, price) {
    var best = null;
    for (var i = 0; i < levels.length; i++) {
      if (levels[i].price >= price && (!best || levels[i].price < best.price)) best = levels[i];
    }
    return best;
  }

  // ---- Candle reads ----------------------------------------------------------
  function candle(bar, prev) {
    var body = Math.abs(bar.close - bar.open);
    var range = bar.high - bar.low || 1e-9;
    var upWick = bar.high - Math.max(bar.close, bar.open);
    var dnWick = Math.min(bar.close, bar.open) - bar.low;
    var bull = bar.close >= bar.open;
    var r = {
      bull: bull,
      doji: body / range < 0.1,
      hammer: dnWick > body * 1.5 && upWick < body && bull,
      shootingStar: upWick > body * 1.5 && dnWick < body && !bull,
      strongBull: bull && body / range > 0.6,
      strongBear: !bull && body / range > 0.6,
      bullEngulf: false,
      bearEngulf: false
    };
    if (prev) {
      r.bullEngulf = bull && prev.close < prev.open && bar.close >= prev.open && bar.open <= prev.close;
      r.bearEngulf = !bull && prev.close > prev.open && bar.close <= prev.open && bar.open >= prev.close;
    }
    return r;
  }

  function bullishReversal(bars) {
    var n = bars.length;
    var c = candle(bars[n - 1], bars[n - 2]);
    return c.hammer || c.doji || c.bullEngulf || c.strongBull;
  }
  function bearishReversal(bars) {
    var n = bars.length;
    var c = candle(bars[n - 1], bars[n - 2]);
    return c.shootingStar || c.doji || c.bearEngulf || c.strongBear;
  }

  // ---- Volume behaviour over the recent pullback leg -------------------------
  function volumeTrend(bars, lookback) {
    lookback = Math.min(lookback || CFG.pullbackLookback, bars.length - 1);
    var recent = bars.slice(-Math.ceil(lookback / 2));
    var older = bars.slice(-lookback, -Math.ceil(lookback / 2));
    if (!recent.length || !older.length) return { ratio: 1, contracting: false, expanding: false };
    var avg = function (a) { return a.reduce(function (s, b) { return s + (b.volume || 0); }, 0) / a.length; };
    var ro = avg(older) || 1e-9, rr = avg(recent);
    var ratio = rr / ro;
    return { ratio: ratio, contracting: ratio <= CFG.volContractRatio, expanding: ratio >= CFG.volExpandRatio };
  }

  // Did price hold >=holdCandles beyond a broken level, and is it retesting now?
  // side = 'above' (long breakout) or 'below' (short breakdown).
  function breakoutRetest(bars, level, side) {
    var hold = CFG.holdCandles;
    var n = bars.length;
    // Look back for the breakout: a window where all closes are on the correct side.
    var heldCount = 0, breakoutVolOk = false, breakoutIdx = -1;
    for (var i = n - 2; i >= Math.max(1, n - 20); i--) {
      var onSide = side === 'above' ? bars[i].close > level : bars[i].close < level;
      if (onSide) {
        heldCount++;
        // mark quality breakout: the bar that first crossed with volume + body
        var crossed = side === 'above'
          ? (bars[i - 1].close <= level && bars[i].close > level)
          : (bars[i - 1].close >= level && bars[i].close < level);
        if (crossed) {
          breakoutIdx = i;
          var vMa = volAvg(bars, CFG.volPeriod, i);
          var body = Math.abs(bars[i].close - bars[i].open);
          var range = bars[i].high - bars[i].low || 1e-9;
          var goodBody = side === 'above' ? (bars[i].close >= bars[i].open && body / range > 0.4)
                                          : (bars[i].close <= bars[i].open && body / range > 0.4);
          breakoutVolOk = (bars[i].volume || 0) >= vMa * CFG.volBreakoutRatio && goodBody;
        }
      } else {
        break; // streak on the correct side ended
      }
    }
    var price = bars[n - 1].close;
    var atLevel = Math.abs(price - level) / level <= CFG.nearLevel;
    var retesting = side === 'above' ? (price <= level * (1 + CFG.nearLevel) && price >= level * (1 - CFG.atStop))
                                     : (price >= level * (1 - CFG.nearLevel) && price <= level * (1 + CFG.atStop));
    return {
      held: heldCount >= hold,
      heldCount: heldCount,
      qualityBreakout: breakoutVolOk,
      retesting: retesting && atLevel,
      breakoutIdx: breakoutIdx
    };
  }

  // A significant support (>=3 touches) near price that has NOT yet been broken, i.e. the last
  // holdCandles weekly closes were not all below it. No short is allowed while this exists.
  // A support BELOW price counts while it is within ~2 ATR (a strong floor right under price
  // sits inside the short's path to target, so the trade only starts after it breaks).
  function unbrokenSupport(bars, levels, price, atrVal) {
    var n = bars.length, best = null;
    var maxBelow = Math.max(CFG.nearLevel * 2, atrVal && price ? 2 * atrVal / price : 0);
    levels.forEach(function (l) {
      if (l.touches < CFG.touchSignificant) return;
      var dist = Math.abs(price - l.price) / l.price;
      if (dist > (l.price < price ? maxBelow : CFG.nearLevel * 2)) return;
      var below = 0;
      for (var i = n - 2; i >= 0; i--) { if (bars[i].close < l.price) below++; else break; }
      if (below >= CFG.holdCandles) return;   // broken for 5+ candles -> confirmed
      if (!best || Math.abs(price - l.price) < Math.abs(price - best.price)) best = l;
    });
    return best;
  }

  // PUMP: a fast rally (>= pumpMinPct inside pumpLookback weeks, peak <= pumpPeakAge weeks old) on strong candles with
  // volume expanding in the 3 weeks BEFORE the peak candle. Shorting into such a rally is wrong until price STALLS:
  // a weekly doji / red candle, or a rejection at SMA30. Only a full week after the stall (and no new high) confirms.
  // down = true is the mirror image for LONGS: a fast drop (>= pumpMinPct) on bearish candles with expanding volume;
  // a long toward support waits for a weekly doji / green candle. For longs that candle IS the confirmation (the entry
  // is taken on it); for shorts a full extra week after the stall is required.
  // SHARP FALL (for longs): two consecutive STRONG bearish weekly candles (body >= 60% of the range) that together fell >= pumpMinPct
  // (GILD: 175.26 -> 153.60 in two weeks). Price is racing toward the support: the long waits for a stall (weekly doji / green candle)
  // ON the support, exactly like the volume-based dump gate - whatever the volume ratio was (GILD: 1.07x, just under the 1.1x line).
  function sharpFall(bars) {
    var n = bars.length;
    if (n < CFG.pumpLookback + 8) return null;
    var strongRed = function (b) { var rg = b.high - b.low || 1e-9; return b.close < b.open && (b.open - b.close) / rg >= CFG.sharpBodyRatio; };
    for (var i = n - 1; i >= Math.max(1, n - 4); i--) {
      var a = bars[i - 1], b = bars[i];
      if (!strongRed(a) || !strongRed(b)) continue;
      var drop = 1 - b.close / a.open;
      if (drop < CFG.pumpMinPct) continue;
      var stall = -1, kind = null;
      for (var j = i + 1; j < n; j++) {
        var c = bars[j], rg = c.high - c.low || 1e-9;
        if (c.close > c.open) { stall = j; kind = 'green'; }
        else if (Math.abs(c.close - c.open) / rg <= CFG.stallBodyRatio) { stall = j; kind = 'doji'; }
        if (stall >= 0) break;
      }
      return {
        pumped: true, sharp: true, rallyPct: drop, rallyLow: a.open, peakIdx: i, peakHigh: b.low, peakTime: b.time, weeks: 2, volRatio: 0,
        stallIdx: stall, stallKind: kind, stallTime: stall >= 0 ? bars[stall].time : null, confirmed: stall >= 0
      };
    }
    return null;
  }
  function pumpInfo(bars, down) {
    var r = pumpInfoCore(bars, down);
    if (down && !r.pumped) { var sf = sharpFall(bars); if (sf) return sf; }
    return r;
  }
  function pumpInfoCore(bars, down) {
    var n = bars.length, none = { pumped: false };
    if (n < CFG.pumpLookback + 8) return none;
    var hi = function (i) { return down ? bars[i].low : bars[i].high; };
    var lo = function (i) { return down ? bars[i].high : bars[i].low; };
    var better = function (a, b) { return down ? a <= b : a >= b; };
    var p = down ? n - CFG.pumpLookback : n - 1 - CFG.pumpPeakAge, i;   // up: the RECENT peak (last 6 weeks), not an older, higher one
    for (i = p; i < n; i++) if (better(hi(i), hi(p))) p = i;
    if (n - 1 - p > CFG.pumpPeakAge) return none;
    var origin = down ? -Infinity : Infinity, lowIdx = p;
    for (i = Math.max(0, p - CFG.pumpLookback); i <= p; i++) {
      if (down ? lo(i) > origin : lo(i) < origin) { origin = lo(i); lowIdx = i; }
    }
    var rally = down ? 1 - bars[p].low / origin : bars[p].high / origin - 1;
    var minPct = down ? CFG.pumpMinPct : CFG.rallyShortMinPct;
    if (!(rally >= minPct) || p < 6) return none;
    var v1 = 0, v0 = 0, bulls = 0, volRatio;
    if (down) {
      for (i = p - 3; i < p; i++) { v1 += bars[i].volume || 0; if (bars[i].close < bars[i].open) bulls++; }
      for (i = p - 6; i < p - 3; i++) v0 += bars[i].volume || 0;
      volRatio = v0 > 0 ? v1 / v0 : 0;
      if (volRatio < CFG.pumpVolRatio || bulls < 2) return none;
    } else {
      // RALLY INTO RESISTANCE (a short is being considered): the weeks of the rally trade, on average, above the average
      // volume of the 3 months (13 weeks) that preceded the rally. No candle-colour condition: the rally may be 1 candle or many.
      var legS = 0, legN = 0, mS = 0, mN = 0;
      for (i = lowIdx; i <= p; i++) { legS += bars[i].volume || 0; legN++; }
      for (i = Math.max(0, lowIdx - CFG.rallyVolWeeks); i < lowIdx; i++) { mS += bars[i].volume || 0; mN++; }
      volRatio = (mN >= 8 && mS > 0 && legN > 0) ? (legS / legN) / (mS / mN) : 0;
      if (volRatio < CFG.rallyVolRatio) return none;
    }
    var stall = -1, kind = null;
    for (i = p; i < n; i++) {
      var b = bars[i], rng = b.high - b.low || 1e-9;
      if (down) {
        if (b.close > b.open) { stall = i; kind = 'green'; }
        else if (Math.abs(b.close - b.open) / rng <= CFG.stallBodyRatio) { stall = i; kind = 'doji'; }
      } else if (Math.abs(b.close - b.open) / rng <= CFG.stallBodyRatio && b.high >= bars[p].high * (1 - CFG.rallyDojiNearPct)) {
        // the ONLY stall that releases a short: a weekly doji on the resistance (high within 4% of the rally peak)
        stall = i; kind = 'doji';
      }
      if (stall >= 0) break;
    }
    return {
      pumped: true, rallyPct: rally, rallyLow: origin, peakIdx: p, peakHigh: down ? bars[p].low : bars[p].high, peakTime: bars[p].time,
      weeks: p - lowIdx,
      volRatio: volRatio, stallIdx: stall, stallKind: kind, stallTime: stall >= 0 ? bars[stall].time : null,
      // the last bar is the still-forming week: a completed confirming week needs the doji to be at least 2 bars back
      confirmed: down ? stall >= 0 : (stall >= 0 && stall <= n - 3)
    };
  }

  // Volume of the weekly bar. A bar that is still forming (the week started < 5 days ago) only has part of its volume:
  // project it to a full week by the share of trading days elapsed (Mon = 1/5 ... Fri = 5/5).
  function weekVolume(bar) {
    var v = bar.volume || 0, t = typeof bar.time === 'string' ? Date.parse(bar.time.slice(0, 10) + 'T00:00:00Z') : bar.time * 1000;
    var days = (Date.now() - t) / 86400000;
    if (!(days >= 0 && days < 4.5)) return { v: v, partial: false };
    return { v: v * 5 / Math.min(5, Math.floor(days) + 1), partial: true };
  }

  // SUPPORT FROM CANDLE BODIES: the line a trader draws through weekly closes/opens (plus a wick low) that bunch together
  // under price, e.g. CRWD: closes/opens at 203.1 on two July weeks + the 204.3 low of a September week = a 203.7 support.
  // Needs >= bodySupMinWeeks different weeks spread over >= bodySupMinSpan weeks, and must not have been closed through since.
  function bodySupport(bars, price) {
    var n = bars.length, from = Math.max(0, n - 1 - CFG.touchLookback), pts = [], best = null;
    for (var i = from; i < n - 1; i++) {
      var b = bars[i];
      pts.push({ w: i, p: b.low }, { w: i, p: Math.max(b.open, b.close) }, { w: i, p: Math.min(b.open, b.close) });
    }
    pts.forEach(function (c) {
      if (c.p > price * 1.003 || c.p < price * (1 - CFG.bodySupMaxBelow)) return;
      var mem = pts.filter(function (x) { return x.p >= c.p * (1 - CFG.bodySupTol) && x.p <= c.p * (1 + CFG.bodySupTol); });
      var seen = {}, wk = [];
      mem.forEach(function (x) { if (!seen[x.w]) { seen[x.w] = 1; wk.push(x.w); } });
      if (wk.length < CFG.bodySupMinWeeks) return;
      var first = Math.min.apply(null, wk), last = Math.max.apply(null, wk);
      if (last - first < CFG.bodySupMinSpan) return;
      var lo = Infinity, hi = -Infinity;
      mem.forEach(function (x) { if (x.p < lo) lo = x.p; if (x.p > hi) hi = x.p; });
      for (var j = last + 1; j < n - 1; j++) { if (bars[j].close < lo * 0.97) return; }
      var mid = (lo + hi) / 2;
      if (mid > price) return;
      if (!best || mid > best.price) best = { price: mid, touches: wk.length, raw: wk.length, lastIdx: last, lo: lo, hi: hi, body: true };
    });
    return best;
  }

  // The flipped support a trader draws when price rallies up into it from below: the densest cluster (>= 4 weekly
  // lows within +-1%) of weekly lows in the last 52 weeks, lying above price and not above `maxPrice`. The level is
  // the mean of the cluster (CAR: lows 135.13 / 135.50 / 135.69 / 136.76 / 137.01 -> 136.02).
  function lowCluster(bars, price, maxPrice) {
    var n = bars.length, from = Math.max(0, n - 1 - CFG.touchLookback), lows = [], best = null;
    for (var i = from; i < n - 1; i++) lows.push(bars[i].low);
    lows.forEach(function (c) {
      var mem = lows.filter(function (x) { return x >= c * 0.99 && x <= c * 1.01; });
      if (mem.length < 4) return;
      var mean = mem.reduce(function (s, x) { return s + x; }, 0) / mem.length;
      if (mean <= price || mean > maxPrice) return;
      if (!best || mem.length > best.touches || (mem.length === best.touches && mean < best.price)) {
        best = { price: mean, touches: mem.length, raw: mem.length, lastIdx: n - 2, lo: Math.min.apply(null, mem), hi: Math.max.apply(null, mem) };
      }
    });
    return best;
  }

  // BROKEN SUPPLY ZONE (what a trader draws as a "buyers/sellers zone"): the resistance line runs through the candle
  // BODIES (opens/closes of >= 4 weeks within +-0.7%) and its top is where the wicks of those failed attempts stop
  // (densest cluster of weekly highs). Once price has closed above it for >= holdCandles-1 weeks (the forming week is
  // the 5th candle) the whole zone is demand and the entry is a hair above its TOP.
  // ELAL: bodies 19.50-19.64 -> line 19.54, failed wicks 19.81 / 19.95 / 19.99 -> top 19.97, entry 20.02.
  function brokenSupplyZone(bars, price) {
    var n = bars.length, from = Math.max(0, n - 1 - CFG.touchLookback), edges = [], best = null, i;
    for (i = from; i < n - 1; i++) { edges.push({ w: i, p: bars[i].open }, { w: i, p: bars[i].close }); }
    edges.forEach(function (c) {
      var lo = c.p * (1 - CFG.zoneBodyTol), hi = c.p * (1 + CFG.zoneBodyTol);
      var mem = edges.filter(function (x) { return x.p >= lo && x.p <= hi; });
      var seen = {}, wk = [];
      mem.forEach(function (x) { if (!seen[x.w]) { seen[x.w] = 1; wk.push(x.w); } });
      if (wk.length < CFG.zoneMinWeeks) return;
      wk.sort(function (a, b) { return a - b; });
      var first = wk[0], last = wk[wk.length - 1];
      var L = mem.reduce(function (s, x) { return s + x.p; }, 0) / mem.length, band = L * (1 + CFG.zoneBodyTol);
      if (!(price > L * 1.005) || price > L * (1 + CFG.zoneMaxAbove)) return;
      var held = 0;
      for (i = n - 2; i >= 0 && bars[i].close > band; i--) held++;
      if (held < CFG.holdCandles - 1 || held > CFG.freshBreakoutMax) return;
      var breakIdx = n - 1 - held;
      if (last > breakIdx || breakIdx - last > 1 || breakIdx - first > 14) return;
      for (i = breakIdx; i < n; i++) { if (bars[i].low < L * 0.985) return; }   // price fell back under the zone
      var hs = [];
      for (i = first; i < breakIdx; i++) { if (bars[i].high >= L * 0.995 && bars[i].high <= L * 1.04) hs.push(bars[i].high); }
      if (hs.length < 2) return;
      var bestC = null;
      hs.forEach(function (h) {
        var inW = hs.filter(function (x) { return x >= h * (1 - CFG.zoneHighTol) && x <= h * (1 + CFG.zoneHighTol); });
        if (!bestC || inW.length > bestC.arr.length || (inW.length === bestC.arr.length && h < bestC.h)) bestC = { h: h, arr: inW };
      });
      var top2 = bestC.arr.slice().sort(function (a, b) { return b - a; }).slice(0, 2);
      var T = top2.reduce(function (s, x) { return s + x; }, 0) / top2.length;
      if (!(T > L)) return;
      if (!best || wk.length > best.touches || (wk.length === best.touches && price - L < price - best.price)) {
        best = { price: L, top: T, touches: wk.length, held: held, breakIdx: breakIdx, first: first, last: last };
      }
    });
    return best;
  }

  // Touches of a support zone as a trader counts them: how many separate times in the last 52 weeks price came
  // back DOWN to the zone and reacted from it. A weekly low inside [zone low - 0.3 ATR, zone top + 0.5%] is a touch;
  // the next touch only counts after price has bounced at least 0.4 ATR above the zone (several weeks sitting on
  // the zone are one touch, a fresh visit after a bounce is another).
  function countTouches(l, bars, atrVal) {
    var lo = l.lo != null ? l.lo : l.price, hi = l.hi != null ? l.hi : l.price, atr = atrVal || (hi * 0.03);
    var zlo = lo - CFG.touchBandAtr * atr, zhi = hi * 1.005, from = Math.max(0, bars.length - CFG.touchLookback);
    var count = 0, bounced = true, mx = -1;
    for (var i = from; i < bars.length; i++) {
      var b = bars[i];
      if (b.low <= zhi && b.low >= zlo) { if (bounced) { count++; bounced = false; } mx = b.high; }
      else {
        if (b.high > mx) mx = b.high;
        if (mx >= hi + CFG.touchBounceAtr * atr) bounced = true;
      }
    }
    return count;
  }
  // Same level, but carrying the trader-style touch count (raw swing-cluster count kept in .raw).
  function counted(l, bars, atrVal) {
    if (!l || l.raw != null) return l;
    return { price: l.price, touches: Math.max(countTouches(l, bars, atrVal), l.touches), raw: l.touches, lastIdx: l.lastIdx, hi: l.hi, lo: l.lo };
  }

  // A horizontal zone made of WEEKLY EXTREMES (highs and lows) the way a trader draws a line through them: all the highs / lows
  // within +-1% of each other, counted as separate visits (a run of consecutive weeks is one visit), at least 4 visits in the
  // last 52 weeks. The line is the mean of those extremes. side 'below': the nearest such zone UNDER price (a flipped resistance /
  // old support, for a long); 'above': the nearest one OVER price (for a short). Unlike swing levels it does not depend on a
  // swing pivot, so a zone like GILD 153 (highs 153.13 / 152.55 / 153.23 / 152.74 + lows) is found next to a lone 157 swing high.
  function flipZone(bars, price, side, atrVal, testL) {
    var n = bars.length;
    if (n < 30 || !(price > 0)) return null;
    var from = Math.max(0, n - CFG.touchLookback), pts = [], i, k;
    for (i = from; i < n; i++) {
      pts.push({ i: i, p: bars[i].low });
      if (i <= n - 3) pts.push({ i: i, p: bars[i].high });   // the highs of the two newest candles are not a level yet
    }
    var best = null, tol = CFG.flipZoneTol, lim = CFG.flipZoneMaxDist;
    pts.forEach(function (c) {
      var below = side === 'below';
      if (below ? !(c.p < price * 0.999 && c.p >= price * (1 - lim)) : !(c.p > price * 1.001 && c.p <= price * (1 + lim))) return;
      var mem = pts.filter(function (x) { return x.p >= c.p * (1 - tol) && x.p <= c.p * (1 + tol); });
      var weeks = mem.map(function (x) { return x.i; }).sort(function (a, b) { return a - b; }), eps = 0, last = -10;
      for (k = 0; k < weeks.length; k++) { if (weeks[k] - last > 1) eps++; last = weeks[k]; }
      if (eps < CFG.flipZoneVisits) return;
      var sum = 0, lo = Infinity, hi = -Infinity;
      mem.forEach(function (x) { sum += x.p; if (x.p < lo) lo = x.p; if (x.p > hi) hi = x.p; });
      var mean = sum / mem.length;
      if (below ? !(mean < price) : !(mean > price)) return;
      // testL: only a zone that the lowest low of the last two candles dipped into (or just under) and bounced from
      if (testL != null && !(testL >= mean * 0.985 && testL <= mean * 1.005)) return;
      if (!best || (below ? mean > best.price : mean < best.price) || (Math.abs(mean - best.price) / best.price < 0.004 && eps > best.touches)) best = { price: mean, touches: eps, raw: eps, lastIdx: n - 1, hi: hi, lo: lo, loN: 0, hiN: 2, wick: true };
    });
    if (!best) return null;
    // held: no weekly close beyond the zone (by more than max(2%, 0.3 ATR)) in the last 8 candles
    var slack = Math.max(best.price * CFG.levelTol, CFG.lostAtr * (atrVal || 0));
    for (i = Math.max(0, n - 8); i < n - 1; i++) {
      if (side === 'below' ? bars[i].close < best.price - slack : bars[i].close > best.price + slack) return null;
    }
    return best;
  }
  // A zone the LAST weekly candles pierced and held: the weekly low of the last two candles dipped clearly (>1%) under the nearest
  // level and bounced, and that low sits on a horizontal zone made of at least 4 separate visits of weekly lows and highs
  // (old support, flipped resistance, earlier retests). That zone - the mean of those wick extremes - is the support the trader
  // draws, not the shallower level above it (HCSG: 23.71 from highs 23.91/23.65 and lows 23.75/23.55/23.57/23.80/23.74, instead of 24.45).
  function testedWickZone(bars, atrVal, price, near) {
    var n = bars.length;
    if (n < 30 || !near) return null;
    var L = Math.min(bars[n - 1].low, bars[n - 2].low);
    if (!(L > 0) || L > near.price * 0.99 || L >= price) return null;
    var tol = 0.01, from = Math.max(0, n - CFG.touchLookback), pts = [], eps = 0, lastI = -10, i;
    for (i = from; i < n; i++) {
      var inLow = bars[i].low >= L * (1 - tol) && bars[i].low <= L * (1 + tol);
      var inHigh = i <= n - 3 && bars[i].high >= L * (1 - tol) && bars[i].high <= L * (1 + tol);
      if (inLow) pts.push(bars[i].low);
      if (inHigh) pts.push(bars[i].high);
      if (inLow || inHigh) { if (i - lastI > 1) eps++; lastI = i; }
    }
    if (eps < 4 || eps < (near.touches || 0)) return null;
    var zp = pts.reduce(function (s, x) { return s + x; }, 0) / pts.length;
    if (!(zp < price)) return null;
    for (i = Math.max(0, n - 8); i < n; i++) { if (bars[i].close < zp - Math.max(zp * CFG.levelTol, CFG.lostAtr * (atrVal || 0))) return null; }
    return { price: zp, touches: eps, raw: eps, lastIdx: n - 1, hi: zp, lo: zp, loN: 0, hiN: 2, wick: true };
  }
  // A lone spike (a single swing touch) is not a support. When the level nearest to price is that weak, the real support is
  // the nearest level BELOW price that was touched at least touchSignificant times. A flipped resistance (a zone made of
  // weekly highs, now under price) is drawn the way a trader draws it: through the two highest wick highs of the zone
  // (AMPL: highs 17.89 / 17.84 -> support 17.87, 4 touches) instead of the swing-cluster average.
  function strongSupportBelow(levels, price, bars, atrVal) {
    var n = bars.length, from = Math.max(0, n - CFG.touchLookback), best = null;
    levels.forEach(function (l) {
      if (l.price >= price) return;
      var c = counted(l, bars, atrVal);
      if (c.touches < CFG.touchSignificant) return;
      if (l.hiN >= 2 && !l.loN) {
        var hs = [], lo = (l.lo != null ? l.lo : l.price) * 0.99, hi = (l.hi != null ? l.hi : l.price) * 1.03;
        for (var i = from; i < n - 1; i++) { if (bars[i].high >= lo && bars[i].high <= hi) hs.push(bars[i].high); }
        if (hs.length >= 2) {
          hs.sort(function (a, b) { return b - a; });
          var top = (hs[0] + hs[1]) / 2;
          if (top > c.price && top < price) c = { price: top, touches: c.touches, raw: c.raw, lastIdx: c.lastIdx, hi: top, lo: c.lo };
        }
      }
      if (!best || c.price > best.price) best = c;
    });
    return best;
  }

  // Fibonacci confluence for a pullback: retracements (0.382/0.5/0.618/0.786) of the last up-leg
  // (lowest low in the 26 weeks before the 52-week peak -> that peak). Returns the retracement that falls
  // inside / right next to the support zone, or null. It is an EXTRA confirmation, never a gate.
  function fibConfluence(bars, zlo, zhi, atrVal) {
    var n = bars.length, from = Math.max(0, n - 52), pi = from, i;
    for (i = from; i < n; i++) { if (bars[i].high >= bars[pi].high) pi = i; }
    var lowFrom = Math.max(0, pi - 26), li = lowFrom;
    for (i = lowFrom; i < pi; i++) { if (bars[i].low <= bars[li].low) li = i; }
    var hi = bars[pi].high, lo = bars[li].low;
    if (li >= pi || hi - lo < 2 * (atrVal || 0)) return null;
    var tol = Math.max(zhi * 0.01, 0.15 * (atrVal || 0)), best = null;
    [0.382, 0.5, 0.618, 0.786].forEach(function (r) {
      var p = hi - r * (hi - lo);
      if (p >= zlo - tol && p <= zhi + tol) {
        var d = Math.abs(p - (zlo + zhi) / 2);
        if (!best || d < best.d) best = { ratio: r, price: p, d: d };
      }
    });
    return best ? { ratio: best.ratio, price: best.price, legLow: lo, legHigh: hi } : null;
  }

  // The level closest to price (either side, within nearLevel).
  function nearLevelAny(levels, price, bars, atrVal) {
    var best = null;
    levels.forEach(function (l) {
      var d = Math.abs(price - l.price) / l.price;
      if (d > CFG.nearLevel) return;
      if (!best || d < best.d) best = { l: l, d: d };
    });
    if (!best) return null;
    return counted(best.l, bars, atrVal);
  }

  // A stronger support (more touches) BELOW the chosen one that the current pullback has already reached and
  // bounced from is the real floor: e.g. CHRD's 3-touch shelf at 140.9 sits above the 4-touch 132.4 zone price
  // just dipped into (week low 131) and bounced off — the buy is at 132.4, not at the minor shelf above it.
  function testedStrongerSupport(levels, sup, bars, atrVal) {
    if (!sup) return sup;
    var from = Math.max(0, bars.length - CFG.pullbackLookback), pbLow = Infinity, i;
    for (i = from; i < bars.length; i++) { if (bars[i].low < pbLow) pbLow = bars[i].low; }
    var best = null, supTouches = sup.raw != null ? sup.raw : sup.touches;
    levels.forEach(function (l) {
      if (l.price >= sup.price || l.touches <= supTouches) return;
      var top = l.hi != null ? l.hi : l.price;
      if (pbLow > top * (1 + 0.005)) return;                        // the pullback never reached this zone
      for (i = from; i < bars.length; i++) { if (bars[i].close < l.price - Math.max(l.price * CFG.levelTol, CFG.lostAtr * (atrVal || 0))) return; }   // closed through it: not a floor
      if (!best || l.price > best.price) best = l;
    });
    return best || sup;
  }

  // A significant resistance that price is approaching (not yet broken) or has cleared by 1-4 weekly
  // closes (still short of the 5-candle hold). Mirror of unbrokenSupport for the long side.
  function formingBreakout(bars, levels, price, atrVal) {
    var n = bars.length, maxD = CFG.planZoneAtr * (atrVal || 0), best = null;
    levels.forEach(function (l) {
      if (l.touches < CFG.touchSignificant) return;
      var closes = 0;
      for (var i = n - 2; i >= 0 && bars[i].close > l.price; i--) closes++;
      if (closes === 0) { if (l.price <= price || (l.price - price) > maxD) return; }
      else if (closes >= CFG.holdCandles || (price - l.price) > maxD) return;
      if (!best || Math.abs(price - l.price) < Math.abs(price - best.level)) best = { level: l.price, touches: l.touches, closes: closes };
    });
    return best;
  }

  // ---- Fibonacci of the most recent up/down leg ------------------------------
  function fibZone(bars, swings, dir) {
    var highs = swings.filter(function (s) { return s.type === 'high'; });
    var lows = swings.filter(function (s) { return s.type === 'low'; });
    if (!highs.length || !lows.length) return null;
    var hi = highs[highs.length - 1], lo = lows[lows.length - 1];
    var top = Math.max(hi.price, lo.price), bot = Math.min(hi.price, lo.price);
    var diff = top - bot;
    return { f382: top - diff * 0.382, f5: top - diff * 0.5, f618: top - diff * 0.618 };
  }

  // ---- Multi-year sideways filter ---------------------------------------------
  // A stock is "macro range" when, over the last 3/4 years, (1) closes stayed inside a band no wider
  // than CFG.macroRangeWidth, (2) the top AND bottom of that band were each tested by >=2 separate swings,
  // (3) price oscillated across the band's middle many times and ended close to where it started (no net
  // drift: a slow grind up/down is a trend, not a range), and (4) price is still inside the band
  // (a break out of the whole band is a real move, not a range).
  function macroRange(bars, price) {
    var n = bars.length, wins = CFG.macroRangeWeeks, best = null;
    for (var w = 0; w < wins.length && !best; w++) {
      var W = wins[w];
      if (n < W) continue;
      var win = bars.slice(n - W);
      var cl = win.map(function (b) { return b.close; }).sort(function (a, b) { return a - b; });
      var k = Math.floor(W * 0.02);
      var lo = cl[k], hi = cl[W - 1 - k];
      if (!(lo > 0) || hi / lo > CFG.macroRangeWidth) continue;
      if (price < lo * 0.97 || price > hi * 1.03) continue;
      var drift = Math.abs(Math.log(win[W - 1].close / win[0].close)) / Math.log(hi / lo);
      if (drift > CFG.macroRangeDrift) continue;
      var mid = Math.sqrt(lo * hi), cross = 0;
      for (var i = 1; i < win.length; i++) { if ((win[i - 1].close - mid) * (win[i].close - mid) < 0) cross++; }
      if (cross < CFG.macroRangeCross) continue;
      var zone = (hi - lo) * 0.2, sw = findSwings(win);
      var tops = [], bots = [];
      sw.forEach(function (s) {
        if (s.type === 'high' && s.price >= hi - zone) tops.push(s.idx);
        if (s.type === 'low' && s.price <= lo + zone) bots.push(s.idx);
      });
      var separated = function (a) {
        var cnt = 0, last = -1e9;
        a.forEach(function (i) { if (i - last >= CFG.macroRangeSepWeeks) { cnt++; last = i; } });
        return cnt;
      };
      if (separated(tops) >= 2 && separated(bots) >= 2) best = { lo: lo, hi: hi, weeks: W, years: Math.round(W / 52 * 10) / 10 };
    }
    return best;
  }

  // ---- Trade level builder ---------------------------------------------------
  // Target RULE: the target is always the next STRONG support/resistance level in the direction of the trade that
  // still gives at least 1:2 (within CFG.maxTargetR). "Strong" = >= touchSignificant touches AND at least 2 of them of
  // the matching kind (a SUPPORT target needs 2+ swing lows where price really bounced; a RESISTANCE target needs 2+
  // swing highs) — an old resistance that price merely fell through is not a support. If no strong level qualifies,
  // the target falls back to the plain 1:2 point. The R:R is recomputed from the real target.
  // Neighbouring weak levels (each <= 3% from the next, whole zone <= 6% wide) are ONE support/resistance zone to a trader:
  // CAR 97.61 + 99.60 + 102.20 -> a zone at ~99.8 with 4 touches. Touches / swing counts are summed, the price is the
  // touch-weighted mean. Used for the target only.
  function mergeLevelZones(levels) {
    var s = (levels || []).slice().sort(function (a, b) { return a.price - b.price; }), out = [], g = [];
    function flush() {
      if (!g.length) return;
      if (g.length === 1) { out.push(g[0]); g = []; return; }
      var w = 0, sp = 0, t = 0, lo = 0, hi = 0, ln = 0, hn = 0;
      g.forEach(function (l) { var k = Math.max(1, l.touches); w += k; sp += l.price * k; t += l.touches; ln += l.loN || 0; hn += l.hiN || 0; });
      out.push({ price: sp / w, touches: t, loN: ln, hiN: hn, lo: g[0].lo != null ? g[0].lo : g[0].price, hi: g[g.length - 1].hi != null ? g[g.length - 1].hi : g[g.length - 1].price });
      g = [];
    }
    s.forEach(function (l) {
      if (g.length && (l.price / g[g.length - 1].price - 1 > 0.03 || l.price / g[0].price - 1 > 0.06)) flush();
      g.push(l);
    });
    flush();
    return out;
  }

  function buildTrade(dir, entry, stopRef, atrVal, levels, goal, structStop, forceStruct) {
    var stop, target, risk, min, tgtLvl = null;
    var strong = mergeLevelZones(levels).filter(function (l) {
      return l.touches >= CFG.touchSignificant && (dir === 'long' ? (l.hiN == null || l.hiN >= 2) : (l.loN == null || l.loN >= 2));
    });
    if (dir === 'long') {
      stop = stopRef - atrVal;
      if (entry - stop < entry * CFG.minStopPct) stop = entry * (1 - CFG.minStopPct);
      var risk0 = entry - stop;   // the ATR / 6% stop: the reach of an explicit goal (the prior peak) is measured against it even when a tighter structure stop is used
      // Breakout longs: the stop goes BELOW the previous resistance (the level under the broken one), never closer than
      // the 6% minimum. A structure stop that would be more than twice as wide as the ATR stop is ignored.
      if (structStop != null && forceStruct) {
        // an explicit protective station (SMA30) decides the stop, even when it is tighter than the 6% minimum
        if (structStop < entry) stop = structStop;
      } else if (structStop != null) {
        var candS = Math.min(structStop, entry * (1 - CFG.minStopPct));
        if (entry - candS <= 2 * (entry - stop) && entry - candS <= entry * CFG.structStopMaxPct) stop = candS;
      }
      risk = entry - stop;
      min = entry + CFG.rrTarget * risk;
      target = min;
      strong.forEach(function (l) {
        if (l.price >= min * (1 - CFG.targetSnapTol) && l.price <= entry + CFG.maxTargetR * risk && (tgtLvl == null || l.price < tgtLvl.price)) tgtLvl = l;
      });
      if (tgtLvl != null) target = Math.max(tgtLvl.price, min);
      // An explicit goal (e.g. the prior peak for a pullback) wins when it is at least ~1:2 away.
      if (goal != null && goal >= min * (1 - CFG.targetSnapTol) && goal <= entry + CFG.maxTargetR * Math.max(risk, risk0)) { target = goal; tgtLvl = null; }
    } else {
      stop = stopRef + atrVal;
      // Shorts: a structure stop (2.5% above the recent weekly highs, never closer than the 6% minimum) replaces the
      // ATR stop whenever it is tighter. The target is still >= 1:2 of the resulting risk.
      // After a pump the structure stop (6% above the last weekly highs) is used even when it is wider than the ATR stop.
      if (structStop != null) stop = forceStruct ? Math.max(structStop, entry * (1 + CFG.minStopPct)) : Math.min(stop, Math.max(structStop, entry * (1 + CFG.minStopPct)));
      if (stop - entry < entry * CFG.minStopPct) stop = entry * (1 + CFG.minStopPct);
      risk = stop - entry;
      min = entry - CFG.rrTarget * risk;
      target = min;
      strong.forEach(function (l) {
        if (l.price <= min * (1 + CFG.targetSnapTol) && l.price >= entry - CFG.maxTargetR * risk && (tgtLvl == null || l.price > tgtLvl.price)) tgtLvl = l;
      });
      if (tgtLvl != null) target = Math.min(tgtLvl.price, min);
      // An explicit goal (the last weekly trough) wins when it is at least ~1:2 away.
      if (goal != null && goal <= min * (1 + CFG.targetSnapTol) && goal >= entry - CFG.maxTargetR * risk) { target = goal; tgtLvl = null; }
    }
    var rr = risk > 0 ? Math.round(Math.abs(target - entry) / risk * 10) / 10 : CFG.rrTarget;
    return { entry: entry, stop: stop, target: target, rr: rr, risk: risk, targetTouches: tgtLvl ? tgtLvl.touches : null };
  }

  // Alert fires a little before the entry, on the side price is approaching from.
  function alertFor(entry, price) {
    var fromAbove = price > entry;
    return {
      level: fromAbove ? entry * (1 + CFG.alertBuffer) : entry * (1 - CFG.alertBuffer),
      side: fromAbove ? 'from_above' : 'from_below'
    };
  }

  // Yahoo sometimes returns the CURRENT week twice: the weekly bar (Mon..yesterday) plus a separate bar for today.
  // Left as is, the engine counts a phantom extra week (wrong 5-candle counts, decline days, SMA30, volume).
  // Two bars less than minGapDays apart belong to the same period -> merge them into one candle.
  function mergeSplitBars(bars, minGapDays) {
    if (!bars || bars.length < 2) return bars;
    function day(b) { return Date.parse(typeof b.time === 'string' ? b.time.slice(0, 10) + 'T00:00:00Z' : b.time * 1000) / 86400000; }
    var out = [bars[0]];
    for (var i = 1; i < bars.length; i++) {
      var prev = out[out.length - 1], b = bars[i];
      if (day(b) - day(prev) < minGapDays) {
        out[out.length - 1] = {
          time: prev.time, open: prev.open,
          high: Math.max(prev.high, b.high), low: Math.min(prev.low, b.low),
          close: b.close, volume: (prev.volume || 0) + (b.volume || 0)
        };
      } else out.push(b);
    }
    return out;
  }

  // ============================================================================
  //   MAIN: analyze one symbol's weekly bars
  // ============================================================================
  function analyze(bars, meta) {
    meta = meta || {};
    bars = mergeSplitBars(bars, 5);
    var res = {
      symbol: meta.symbol || null,
      name: meta.name || null,
      curr: meta.curr || '',
      price: null, direction: null, setup: null, status: 'reject',
      trend: null, sma30: null, atr: null, volMA: null,
      level: null, levelTouches: 0,
      entry: null, stop: null, target: null, rr: CFG.rrTarget,
      alertLevel: null, alertSide: null,
      reasons: [], disq: []
    };
    if (!bars || bars.length < CFG.minBars) { res.disq.push('insufficient_data'); return res; }

    var n = bars.length;
    var price = bars[n - 1].close;
    res.price = price;
    var sma30 = sma(bars, CFG.smaPeriod);
    var sma30prev = sma(bars, CFG.smaPeriod, n - 1 - CFG.slopeLookback);
    var atrVal = atr(bars, CFG.atrPeriod);
    var vMA = volAvg(bars, CFG.volPeriod);
    res.sma30 = sma30; res.atr = atrVal; res.volMA = vMA;
    if (sma30 == null || atrVal == null) { res.disq.push('insufficient_data'); return res; }

    // Extra safety layer: a multi-year sideways stock is neither a clear uptrend nor a clear downtrend,
    // so it is never traded — however clean the break/5-candle/retest inside the range looks.
    var mr = macroRange(bars, price);
    if (mr) {
      res.macroRange = mr;
      res.trend = 'range'; res.status = 'reject';
      res.disq.push('macro_range');
      res.reasons.push('דשדוש רב-שנתי: המחיר נע בין ' + fmt(mr.lo) + ' ל-' + fmt(mr.hi) + ' כבר ' + mr.years + ' שנים — אין מגמה ברורה, לא נסחרת');
      return res;
    }

    var smaRising = sma30prev != null && sma30 > sma30prev;
    var smaFalling = sma30prev != null && sma30 < sma30prev;
    var aboveSMA = price >= sma30;
    var peak52 = 0;
    for (var pk = Math.max(0, n - 52); pk < n; pk++) { if (bars[pk].high > peak52) peak52 = bars[pk].high; }
    // short stop by structure: 2.5% above the highest high of the last two weekly candles (6% after a pump)
    var pump = pumpInfo(bars);
    var dump = pumpInfo(bars, true);
    var shortStructStop = Math.max(bars[n - 1].high, n > 1 ? bars[n - 2].high : 0) * (1 + (pump.pumped ? CFG.pumpStopBufPct : CFG.shortStopBufPct));
    // after a rally into resistance the invalidation is the highest weekly high of the last two months (IPGP 76.9 -> 77.7, CAR 149.5 -> 151);
    // used only while it is within shortStopMaxPct of the entry (a far-away high would make the trade meaningless)
    var hh8 = 0;
    for (var hq = Math.max(0, n - CFG.shortStopWeeks); hq < n; hq++) { if (bars[hq].high > hh8) hh8 = bars[hq].high; }
    function shortStructFor(e) {
      var hx = hh8 * (1 + CFG.shortStopHH1Pct);
      return (pump.pumped && hx <= e * (1 + CFG.shortStopMaxPct)) ? Math.max(shortStructStop, hx) : shortStructStop;
    }
    // pullback long stop by structure: just under the lowest low of the last two weekly candles, never closer than the 6% minimum
    // BREAKOUT-RETEST long: when SMA30 lies BELOW the last two weekly lows it is the deeper protective station (ED: SMA30 111.53 under the 112.95
    // low, and under the 0.5 Fibonacci level): the stop goes 1% under SMA30, even if that is tighter than the 6% minimum (never under 3%).
    function smaProtectStop(e) {
      if (!(sma30 > 0) || !(sma30 < e) || n < 3) return null;
      var low2 = Math.min(bars[n - 1].low, bars[n - 2].low);
      if (!(sma30 < low2)) return null;
      var s = sma30 * (1 - CFG.smaStopBufPct);
      var d = e - s;
      return (d >= e * CFG.smaStopMinPct && d <= e * CFG.structStopMaxPct) ? s : null;   // 3%..7% of the entry; a far SMA30 is no tight protection
    }
    var pullLowStop = Math.min(bars[n - 1].low, n > 1 ? bars[n - 2].low : Infinity) * (1 - CFG.lowStopBufPct);
    // the previous resistance/support level under a breakout entry (>=2 touches, not the entry zone itself)
    function prevLevelBelow(e) {
      var best = null;
      levels.forEach(function (l) { if (l.touches >= 2 && l.price < e * 0.97 && (!best || l.price > best.price)) best = l; });
      return best ? best.price : null;
    }

    // Use a confirmed-swing window (drop the still-forming last bar for structure)
    var swingBars = bars.slice(0, n - 1);
    var swings = findSwings(swingBars);
    var trend = trendOf(bars);
    if (trend === 'down') {
      var dDays = declineDays(bars);
      res.declineDays = dDays;
      if (dDays < CFG.minDownDays) {
        // Too young to be a real downtrend: treated as a range (no short).
        trend = 'range';
        res.disq.push('decline_too_short');
        res.reasons.push('ירידה של ' + dDays + ' ימים בלבד מהשיא — מגמת ירידה דורשת לפחות ' + CFG.minDownDays + ' ימים');
      }
    }
    res.trend = trend;

    // An "uptrend" that has not made a new high for >= minDownDays and sits >= staleUpDrop below its 52-week
    // peak is not an uptrend (lower major highs). Below SMA30 it is a downtrend; above it, no trade at all.
    if (trend === 'up') {
      var dd = declineDays(bars), pkPx = 0;
      for (var pi = Math.max(0, n - 52); pi < n; pi++) { if (bars[pi].high > pkPx) pkPx = bars[pi].high; }
      if (dd >= CFG.minDownDays && price <= pkPx * (1 - CFG.staleUpDrop)) {
        res.declineDays = dd;
        var staleTxt = 'אין שיא חדש כבר ' + Math.round(dd / 7) + ' שבועות והמחיר ' + Math.round((1 - price / pkPx) * 100) + '% מתחת לשיא — שיאים יורדים, לא מגמת עלייה';
        if (aboveSMA) {
          res.trend = 'range'; res.status = 'reject';
          res.disq.push('no_new_high');
          res.reasons.push(staleTxt);
          return res;
        }
        trend = 'down'; res.trend = 'down';
        res.reasons.push(staleTxt + ' + שבירת SMA30');
      }
    }
    var levels = buildLevels(swingBars, swings);
    var vol = volumeTrend(bars);
    res.volRatio = +vol.ratio.toFixed(2);

    // ===================== LONG side (only if trend up) =====================
    if (trend === 'up') {
      if (!aboveSMA) {
        // Deep pullback below SMA30 => NOT a long yet; needs reclaim + rebuild.
        res.direction = 'long';
        res.setup = 'sma30_reclaim';
        res.status = 'watch';
        res.disq.push('below_sma30');
        if (vol.expanding) res.disq.push('expanding_down_volume');
        res.reasons.push('מגמת עלייה אך המחיר מתחת SMA30 — להמתין ל-reclaim מעל SMA30 + מבנה 2 שיאים ו-2 שפלים עולים');
        var supA = nearestLevelBelow(levels, price);
        if (supA) { res.level = supA.price; res.levelTouches = supA.touches; }
        return finalizeWatch(res, sma30, price);
      }

      // Price above a (preferably rising) SMA30 — healthy uptrend zone.
      if (smaRising) res.reasons.push('SMA30 עולה ותומך במגמה');

      // The level price is closest to (either side, within nearLevel): a support being tested right now
      // may sit a hair ABOVE the last close (a wick-pierce), so "nearest below" alone would skip it.
      var supNear = nearLevelAny(levels, price, bars, atrVal);
      // A horizontal zone of weekly highs/lows with >= 4 separate visits (GILD 153) beats a swing level with fewer touches (157, 1 touch) or
      // one that lies further below price; a pierced-and-held wick zone (HCSG) is the fallback.
      var nbLvl = nearestLevelBelow(levels, price), wickZone = null;
      var lowTwo = Math.min(bars[n - 1].low, bars[n - 2].low);
      var fzT = flipZone(bars, price, 'below', atrVal, lowTwo);          // a zone the last wicks just tested
      if (fzT && breakoutRetest(bars, fzT.price, 'above').held) wickZone = fzT;
      else if (!nbLvl || nbLvl.touches < CFG.touchSignificant) {
        var fzN = flipZone(bars, price, 'below', atrVal);
        if (fzN && breakoutRetest(bars, fzN.price, 'above').held) wickZone = fzN;   // only a zone that really was broken and held 5+ weekly closes
      }
      if (!wickZone) wickZone = testedWickZone(bars, atrVal, price, supNear || counted(nbLvl, bars, atrVal));
      if (wickZone) supNear = wickZone;

      // A trade already published (stored levels) is re-checked against the resistance-ahead rule, so a stale
      // "active entry" signal turns into the plan that is actually in progress.
      if (meta.prior && meta.prior.dir === 'long' && meta.prior.entry != null && meta.prior.stop != null) {
        if (aheadPlan(res, meta.prior.entry, meta.prior.stop)) return res;
      }

      // (A0) BROKEN SUPPLY ZONE: resistance drawn through candle bodies, already broken for 4+ weeks (the forming week
      // is the 5th). Entry is a hair above the TOP of the zone, target = the last weekly peak. It takes precedence over
      // a lower swing level that happens to sit further below price.
      var zn = brokenSupplyZone(bars, price);
      if (zn && price > zn.top * (1 + CFG.zoneEntryBufPct) * (1 + CFG.zoneMaxAboveEntry)) zn = null;   // too far above the entry: not actionable (existing logic applies)
      if (zn) {
        var entryZ = zn.top * (1 + CFG.zoneEntryBufPct);
        var znExtra = { entryPx: entryZ, peakGoal: true, supplyZone: true, zoneLo: zn.price, zoneHi: zn.top };
        res.direction = 'long'; res.setup = 'breakout_retest';
        res.level = zn.price; res.levelTouches = zn.touches;
        res.reasons.push('התנגדות ' + fmt(zn.price) + ' (' + zn.touches + ' נגיעות בגופי נרות) נפרצה — ' + zn.held + ' נרות שבועיים מעליה, והנר הנוכחי הוא החמישי');
        res.reasons.push('אזור קונים/מוכרים ' + fmt(zn.price) + '–' + fmt(zn.top) + ' הפך לתמיכה; כניסה מעט מעל פסגת האזור: ' + fmt(entryZ));
        var pkZ = lastPeakAbove(entryZ);
        if (pkZ) res.reasons.push('יעד: השיא השבועי האחרון ' + fmt(pkZ));
        if (price <= entryZ * (1 + CFG.atStop)) {
          res.plan = makePlan('breakout', 'long', zn.price, zn.touches, zn.held, 'entry', znExtra);
          var rz = finalizeEntry(res, 'long', entryZ, entryZ, atrVal * CFG.retestStopAtr, price);
          if (rz.entry != null) aheadPlan(rz, rz.entry, rz.stop);
          return rz;
        }
        res.status = 'watch';
        res.disq.push('zone_wait');
        res.plan = makePlan('breakout', 'long', zn.price, zn.touches, zn.held, 'await_retest', znExtra);
        if (aheadPlan(res, res.plan.entry, res.plan.stop)) return res;
        res.reasons.push('המחיר ' + fmt(price) + ' גבוה מרמת הכניסה — להמתין לחזרה לאזור (' + fmt(entryZ) + ')');
        return finalizeWatch(res, entryZ, price);
      }

      // (A) Breakout + 5-candle hold + retest of a flipped resistance. Only for a FRESH breakout: once a
      // broken level has held for many weeks it is simply an established SUPPORT, and coming back to it
      // is a "return to support" (handled below), not a breakout retest.
      var resLvl = wickZone || refineFlipLevel(nearestLevelBelow(levels, price), bars, 'high'); // the level just under price = possible flipped resistance
      var wzExtra = { peakGoal: true, wick: true };   // a tested wick zone: the target is the last weekly peak (>= 1:2 away), like a broken supply zone
      if (resLvl && resLvl.price > price) resLvl = nearestLevelBelow(levels, price);
      // RESISTANCE-AHEAD RULE: if another resistance sits above this entry BEFORE the 1:2 point (price is likely to
      // stall there), the trade has no room. Wait instead for the break of the HIGHEST such resistance
      // (break + 5 closes + retest), and re-check from there.
      var aheadFrom = null;
      var boOrig = resLvl ? breakoutRetest(bars, resLvl.price, 'above') : null;
      if (resLvl && boOrig.held && boOrig.heldCount <= CFG.freshBreakoutMax) {
        for (var gd = 0; gd < 1; gd++) {
          var preT = buildTrade('long', resLvl.price, resLvl.price, atrVal * CFG.retestStopAtr, levels, null);
          var cap = resLvl.price + CFG.rrTarget * preT.risk * (1 - CFG.targetSnapTol), blk = null;
          levels.forEach(function (l) {
            if (l.touches >= 2 && l.price > resLvl.price * 1.005 && l.price < cap && (l.hi != null ? l.hi : l.price) > price && (!blk || l.price > blk.price)) blk = l;
          });
          if (!blk) break;
          if (aheadFrom == null) aheadFrom = resLvl.price;
          var ref = refineFlipLevel(blk, bars, 'high');
          // a breakout is confirmed above the TOP of the resistance zone
          var zTopB = (blk.hi != null && (blk.hi - blk.lo) / blk.hi < 0.03) ? blk.hi : ref.price;
          resLvl = { price: Math.max(ref.price, zTopB), touches: blk.touches, raw: blk.touches, lastIdx: blk.lastIdx, hi: blk.hi, lo: blk.lo, loN: blk.loN, hiN: blk.hiN };
        }
      }
      var bo = resLvl ? breakoutRetest(bars, resLvl.price, 'above') : null;
      if (aheadFrom != null && !(bo && bo.held)) {
        res.direction = 'long'; res.setup = 'breakout_retest'; res.status = 'watch';
        res.level = resLvl.price; res.levelTouches = resLvl.touches;
        res.disq.push('resistance_ahead');
        res.reasons.push('יש התנגדות ' + fmt(resLvl.price) + ' לפני יעד 1:2 מהכניסה ב-' + fmt(aheadFrom) + ' — אין מקום לעסקה. להמתין לפריצת ' + fmt(resLvl.price) + ' + ' + CFG.holdCandles + ' נרות מעליה + ריטסט');
        res.plan = makePlan('breakout', 'long', resLvl.price, resLvl.touches, 0, 'approach');
        return finalizeWatch(res, resLvl.price, price);
      }
      if (resLvl && bo.heldCount <= CFG.freshBreakoutMax) {
        if (bo.held && bo.retesting) {
          res.direction = 'long'; res.setup = 'breakout_retest';
          res.level = resLvl.price; res.levelTouches = resLvl.touches;
          res.reasons.push('פריצה' + (bo.qualityBreakout ? ' איכותית' : '') + ' מעל ' + fmt(resLvl.price) + ' + ' + bo.heldCount + ' נרות מעל + ריטסט');
          res.plan = makePlan('breakout', 'long', resLvl.price, resLvl.touches, bo.heldCount, 'entry', wickZone ? wzExtra : undefined);
          return finalizeEntry(res, 'long', resLvl.price, resLvl.price, atrVal * CFG.retestStopAtr, price);
        }
        // A breakout level far below price is not a retest candidate when a nearer support is being tested.
        var nearerSupport = supNear && Math.abs(price - supNear.price) < Math.abs(price - resLvl.price);
        if (bo.held && !bo.retesting && !nearerSupport) {
          res.direction = 'long'; res.setup = 'breakout_retest'; res.status = 'watch';
          res.level = resLvl.price; res.levelTouches = resLvl.touches;
          res.reasons.push('פריצה אושרה (' + bo.heldCount + ' נרות) — להמתין לריטסט של ' + fmt(resLvl.price));
          res.plan = makePlan('breakout', 'long', resLvl.price, resLvl.touches, bo.heldCount, 'await_retest', wickZone ? wzExtra : undefined);
          return finalizeWatch(res, resLvl.price, price);
        }
      }

      // (B) Pullback to a support confluence (SMA30 + historical support). If the pullback already reached and
      // bounced from a STRONGER zone below the nearest level, that zone is the support (see testedStrongerSupport).
      var sup = counted(testedStrongerSupport(levels, supNear || nearestLevelBelow(levels, price), bars, atrVal), bars, atrVal);
      if (!sup || sup.touches < 2) sup = strongSupportBelow(levels, price, bars, atrVal);
      var nearSMAp = Math.abs(price - sma30) / sma30 <= CFG.nearLevel;
      var nearSup = sup && Math.abs(price - sup.price) / sup.price <= CFG.nearLevel;
      // A weekly LOW that touched the support / SMA30 in the last two candles is a touch whatever the close is; a green
      // candle (even a small one) after it is the confirmation. The entry is then the open of that candle.
      var lastBar = bars[n - 1], greenNow = lastBar.close > lastBar.open;
      var lowTouch = function (lvl) {
        if (!(lvl > 0)) return false;
        for (var k = n - 1; k >= Math.max(0, n - 2); k--) { if (bars[k].low <= lvl * 1.005 && bars[k].low >= lvl * (1 - CFG.lowTouchDepth)) return true; }
        return false;
      };
      var bounceOk = greenNow && price <= sma30 * (1 + CFG.bounceMaxAbove);
      var smaBounce = !nearSMAp && bounceOk && lowTouch(sma30);
      var supBounce = !nearSup && bounceOk && sup && lowTouch(sup.price) && price <= sup.price * (1 + CFG.bounceMaxAbove);
      var nearSMA = nearSMAp || smaBounce;
      if (supBounce) nearSup = true;
      var bounce = smaBounce || supBounce;
      var confluence = (nearSMA ? 1 : 0) + (nearSup ? 1 : 0);
      if (confluence >= 1) {
        // Volume must contract on a healthy pullback; expanding = reject.
        if (vol.expanding) {
          res.direction = 'long'; res.setup = 'pullback'; res.status = 'reject';
          res.disq.push('expanding_down_volume');
          res.reasons.push('נפח מתרחב בירידה — pullback לא בריא, אין כניסה');
          if (sup) { res.level = sup.price; res.levelTouches = sup.touches; }
          return res;
        }
        var stopRef = nearSup ? sup.price : sma30;
        res.level = nearSup ? sup.price : sma30;
        res.levelTouches = nearSup ? sup.touches : 0;
        var rev = bullishReversal(bars) || (bounce && greenNow);
        var confText = (nearSMA ? 'SMA30' : '') + (nearSMA && nearSup ? ' + ' : '') + (nearSup ? 'תמיכה ' + fmt(sup.price) + ' (' + sup.touches + ' נגיעות)' : '');
        res.reasons.push('חזרה לתמיכה במגמת עלייה: ' + confText + (vol.contracting ? ' | התכנסות עם מחזורי מסחר מתכווצים' : ''));
        if (bounce) res.reasons.push('שפל הנר השבועי נגע ב-' + (smaBounce ? 'SMA30 ' + fmt(sma30) : 'תמיכה ' + fmt(sup.price)) + ' והנר הירוק אישר — כניסה על פתיחת נר האישור');
        else if (rev) res.reasons.push('נר היפוך שורי בתמיכה');
        res.direction = 'long'; res.setup = 'pullback';
        // Entry needs a reversal candle AND trading volume above the Vol MA (aggressive entry).
        // A weekly candle that is still forming only has part of its volume: compare the projected full-week volume.
        var volNow = weekVolume(bars[n - 1]);
        var volOk = vMA > 0 ? volNow.v >= vMA * (volNow.partial ? CFG.volEntryRatio * 0.8 : CFG.volEntryRatio) : true;
        res.volVsMA = vMA > 0 ? +(volNow.v / vMA).toFixed(2) : null;
        if (rev && !volOk) {
          res.reasons.push('חסר מחזור מסחר גבוה מהממוצע (' + Math.round(volNow.v / vMA * 100) + '% מ-Vol MA' + (volNow.partial ? ', הערכה לשבוע מלא' : '') + ') — כניסה רק עם מחזור מעל הממוצע');
          res.disq.push('low_entry_volume');
        }
        // AGGRESSIVE ENTRY: price is touching the support (a strong level, a candle-body support, or SMA30) and there is no
        // confirmation candle yet. The plan entry is then the support itself (bought immediately on the touch). It is
        // always BELOW the solid entry (SMA30 + a hair, after a confirming candle / a rise back above the average).
        var bodySup = !(rev && volOk) ? bodySupport(bars, price) : null;
        // a flipped level the trader draws through the wick highs (even only 2 swing touches) wins over the body line when
        // both sit within 1.5% of each other (AAPL: highs 344.57 / 345.34 -> 344.96 support, entry 345.2)
        var supNearBody = !!(bodySup && nearSup && sup && Math.abs(bodySup.price - sup.price) / sup.price <= 0.015);
        var aggSup = (!(rev && volOk) && nearSup && (sup.touches >= CFG.touchSignificant || (sup.touches >= 2 && supNearBody)) && sup.price <= price * 1.003) ? sup : null;
        var aggSma = (!(rev && volOk) && nearSMAp && price >= sma30) ? { price: sma30 } : null;
        var aggH = aggSup && (!bodySup || aggSup.price >= bodySup.price || supNearBody) ? aggSup : bodySup;
        var aggBase = aggH && (!aggSma || aggH.price >= aggSma.price || aggH.body) ? aggH : (aggSma || aggH);
        if (aggBase) {
          var isSmaBase = aggBase === aggSma;
          res.plan = makePlan('pullback', 'long', aggBase.price, isSmaBase ? 0 : aggBase.touches, 0, 'await_reversal',
            { volContracting: !!vol.contracting, volRatio: +vol.ratio.toFixed(2), zoneLo: isSmaBase ? aggBase.price : aggBase.lo, zoneHi: isSmaBase ? aggBase.price : aggBase.hi, aggrEntry: true, sma: isSmaBase, body: !!aggBase.body });
          if (aheadPlan(res, res.plan.entry, res.plan.stop)) return res;
          res.level = aggBase.price; res.levelTouches = isSmaBase ? 0 : aggBase.touches;
          // MORE AGGRESSIVE OPTION: the same ruler with a shorter stop, 2% under the lowest low of the last two weekly
          // candles. Same target, so the reward/risk is clearly above 1:2. Offered only when its risk is <= 80% of the main stop's.
          var lowRef = Math.min(bars[n - 1].low, n > 1 ? bars[n - 2].low : Infinity);
          var pE = res.plan.entry, pStopA = lowRef * (1 - CFG.aggrStopBufPct), pRiskA = pE - pStopA, pRiskM = pE - res.plan.stop;
          if (pRiskA > 0 && pRiskM > 0 && pRiskA <= pRiskM * CFG.aggrMaxRiskRatio) {
            var pTgtA = Math.max(res.plan.target, pE + CFG.rrTarget * pRiskA);
            res.plan.aggr = {
              stop: pStopA, target: pTgtA, rr: Math.round((pTgtA - pE) / pRiskA * 10) / 10, lowRef: lowRef,
              note: 'סטופ ' + fmt(pStopA) + ' (' + (CFG.aggrStopBufPct * 100) + '% מתחת לשפל השבועי ' + fmt(lowRef) + ') — כניסה בסטופ קצר כזה אגרסיבית יותר ומיועדת רק כאופציה'
            };
          }
          var solidE = sma30 * (1 + CFG.solidEntryBufPct);
          if (!isSmaBase && solidE > res.plan.entry * 1.003 && solidE <= price * 1.03) {
            var stS = buildTrade('long', solidE, solidE, atrVal * CFG.retestStopAtr, levels, peak52 * (1 - CFG.peakTargetHaircut), pullLowStop);
            res.plan.solid = { entry: stS.entry, stop: stS.stop, target: stS.target, rr: stS.rr };
          }
          res.reasons.push('כניסה אגרסיבית: מיד על ' + (isSmaBase ? 'SMA30 ' : (aggBase.body ? 'תמיכת גופי הנרות (' + aggBase.touches + ' נגיעות) ' : 'התמיכה ')) + fmt(res.plan.entry) + ' (בלי נר אישור)' +
            (res.plan.solid ? ' | סולידית: ' + fmt(res.plan.solid.entry) + ' אחרי נר אישור / עלייה מעל SMA30' : ' | סולידית: להמתין לנר היפוך ירוק ומחזור מעל הממוצע'));
        }
        if (rev && volOk) {
          if (vMA > 0) res.reasons.push('מחזור מסחר מעל הממוצע (' + Math.round(volNow.v / vMA * 100) + '% מ-Vol MA' + (volNow.partial ? ', הערכה לשבוע מלא' : '') + ')');
          if (nearSup) res.plan = makePlan('pullback', 'long', sup.price, sup.touches, 0, 'entry', { volContracting: !!vol.contracting, volRatio: +vol.ratio.toFixed(2), zoneLo: sup.lo, zoneHi: sup.hi });
          var bounceLvl = smaBounce ? sma30 : (supBounce ? sup.price : 0);
          var entryPx = bounce ? Math.max(Math.min(price, lastBar.open), bounceLvl) : price;
          var r2 = finalizeEntry(res, 'long', entryPx, stopRef, atrVal * CFG.retestStopAtr, price);
          if (bounce && r2.entry != null && r2.status === 'watch' && Math.abs(price - entryPx) / entryPx <= CFG.ranAwayPct) r2.status = 'entry';
          if (r2.entry != null && aheadPlan(r2, r2.entry, r2.stop)) return r2;
          // Strong ceiling (>=3 touches) above price and inside the 1:2 target path?
          var ceil = null;
          levels.forEach(function (l) {
            if (l.price > price && l.touches >= CFG.touchSignificant && (!ceil || l.price < ceil.price)) ceil = l;
          });
          if (r2.entry != null && ceil && ceil.price < r2.target) {
            var riskPx = r2.entry - r2.stop;
            var rrToCeil = riskPx > 0 ? (ceil.price - r2.entry) / riskPx : 0;
            r2.ceiling = { price: ceil.price, touches: ceil.touches, rrToCeiling: +rrToCeil.toFixed(2) };
            r2.reasons.push('התנגדות חזקה ' + fmt(ceil.price) + ' (' + ceil.touches + ' נגיעות) בדרך ליעד — רק ' + rrToCeil.toFixed(1) + 'R עד אליה. ' +
              'כניסה אגרסיבית; סולידי: להמתין לפריצת ' + fmt(ceil.price) + ' + 5 נרות + ריטסט');
            if (rrToCeil < 1) {
              r2.status = 'watch';
              r2.disq.push('ceiling_too_close');
              r2.reasons.push('התנגדות קרובה מדי (פחות מ-1R) — ממתינים לפריצה');
            }
          }
          return r2;
        }
        res.status = 'watch';
        return finalizeWatch(res, res.level, price);
      }

      // Pullback in progress (price >= 5% under its peak) and an intact strong support just below: show the plan
      // "come back to the support" BEFORE any breakout-approach read of a resistance above.
      var inPullback = price <= peak52 * (1 - CFG.pullbackMinDepth);
      if (sup && inPullback) {
        var supT0 = sup.touches, supTop0 = sup.hi != null ? sup.hi : sup.price;
        if (supT0 >= CFG.touchSignificant && (price - supTop0) <= CFG.planZoneAtr * atrVal) {
          res.direction = 'long'; res.setup = 'pullback'; res.status = 'watch';
          res.level = supTop0; res.levelTouches = supT0;
          res.plan = makePlan('pullback', 'long', supTop0, supT0, 0, 'approach', { volContracting: !!vol.contracting, volRatio: +vol.ratio.toFixed(2), zoneLo: sup.lo, zoneHi: sup.hi });
          if (aheadPlan(res, res.plan.entry, res.plan.stop)) return res;
          res.reasons.push('חזרה לתמיכה במגמת עלייה: תמיכה ' + fmt(supTop0) + ' (' + supT0 + ' נגיעות)' + (vol.contracting ? ' | התכנסות עם מחזורי מסחר מתכווצים' : ''));
          res.reasons.push('כניסה רק בחזרה אל התמיכה (' + fmt(res.plan.entry) + ') עם נר היפוך ומחזור מעל הממוצע');
          return finalizeWatch(res, res.plan.entry, price);
        }
      }

      // Breakout still forming: a strong resistance just above price (approach) or broken 1-4 weekly
      // closes ago (holding) — show the user the progress instead of nothing.
      var fb = formingBreakout(bars, levels, price, atrVal);
      if (fb) {
        res.direction = 'long'; res.setup = 'breakout_retest'; res.status = 'watch';
        res.level = fb.level; res.levelTouches = fb.touches;
        res.disq.push('resistance_not_broken');
        res.plan = makePlan('breakout', 'long', fb.level, fb.touches, fb.closes, fb.closes > 0 ? 'holding' : 'approach');
        res.reasons.push(fb.closes > 0
          ? 'פריצה של ' + fmt(fb.level) + ' בתהליך — נר ' + fb.closes + ' מתוך ' + CFG.holdCandles + ' מעליה, אין כניסה עד 5 נרות + ריטסט'
          : 'ההתנגדות ' + fmt(fb.level) + ' (' + fb.touches + ' נגיעות) עוד לא נפרצה — כניסה רק אחרי פריצה + ' + CFG.holdCandles + ' נרות מעליה + ריטסט');
        return finalizeWatch(res, fb.level, price);
      }

      // Uptrend but price ran away from support — don't chase, but show the plan: wait for the return.
      res.direction = 'long'; res.setup = 'pullback'; res.status = 'watch';
      res.reasons.push('מגמת עלייה אך המחיר רחוק מהתמיכה — לא לרדוף, להמתין לחזרה לתמיכה');
      if (sup) {
        res.level = sup.price; res.levelTouches = sup.touches;
        var supT = sup.touches;
        if (supT >= CFG.touchSignificant && (price - sup.price) <= CFG.planZoneAtr * atrVal) {
          res.plan = makePlan('pullback', 'long', sup.price, supT, 0, 'approach', { volContracting: !!vol.contracting, volRatio: +vol.ratio.toFixed(2), zoneLo: sup.lo, zoneHi: sup.hi });
          if (aheadPlan(res, res.plan.entry, res.plan.stop)) return res;
          res.reasons.push('התמיכה ' + fmt(sup.price) + ' (' + supT + ' נגיעות) — כניסה רק בחזרה אליה עם נר היפוך ומחזור מעל הממוצע');
        }
        return finalizeWatch(res, sup.price, price);
      }
      return res;
    }

    // ===================== SHORT side (only if trend down) ==================
    if (trend === 'down') {
      if (aboveSMA) {
        // Hard rule: never a short while price is above SMA30 - no direction, no alert.
        res.disq.push('above_sma30');
        res.reasons.push('המחיר מעל SMA30 — אין שורט עד שהמחיר נשבר מתחתיו');
        res.status = 'reject';
        return res;
      }
      if (smaFalling) res.reasons.push('SMA30 יורד ומשמש התנגדות דינמית');

      // Hard rule: no short while a significant support under/at price has NOT been broken
      // (break + 5 weekly closes below + retest from below is the only way in). Checked BEFORE any
      // other short setup: a minor level above price must not trigger a short into a strong floor.
      var unb = unbrokenSupport(bars, levels, price, atrVal);
      if (unb) {
        res.direction = 'short'; res.setup = 'breakdown_retest'; res.status = 'watch';
        res.level = unb.price; res.levelTouches = unb.touches;
        res.disq.push('support_not_broken');
        var closesBelow = 0;
        for (var cb = n - 2; cb >= 0 && bars[cb].close < unb.price; cb--) closesBelow++;
        res.plan = makePlan('breakdown', 'short', unb.price, unb.touches, closesBelow, closesBelow > 0 ? 'holding' : 'approach');
        res.reasons.push('התמיכה ' + fmt(unb.price) + ' (' + unb.touches + ' נגיעות) עדיין לא נשברה — אין שורט עד שבירה + ' + CFG.holdCandles + ' נרות מתחתיה + ריטסט מלמטה');
        return finalizeWatch(res, unb.price, price);
      }

      // (A) Breakdown + 5-candle hold + retest of a flipped support from below.
      var supLvl = refineFlipLevel(nearestLevelAbove(levels, price), bars, 'low');
      if (supLvl && supLvl.price < price) supLvl = nearestLevelAbove(levels, price);
      // price rallying up into a flipped support: use the densest cluster of weekly lows above it when it is nearer
      var cluLvl = lowCluster(bars, price, supLvl ? supLvl.price : price * 1.15);
      if (cluLvl && (!supLvl || cluLvl.price < supLvl.price)) supLvl = cluLvl;
      // a weak flipped level (< 3 touches) right under a stronger zone (>= 4 visits of weekly highs/lows) is not the retest line:
      // IPGP 68.8 (2 touches) sat 3.8% below the 71.4 zone that was broken on 19/10 and is the real resistance
      var fzS = flipZone(bars, price, 'above', atrVal), strongAbove = null;
      levels.forEach(function (l) {
        if (l.price > price && l.price <= price * (1 + CFG.flipZoneMaxDist) && l.touches >= CFG.touchSignificant && (!strongAbove || l.price < strongAbove.price)) strongAbove = l;
      });
      if (supLvl && (supLvl.raw != null ? supLvl.raw : supLvl.touches) < CFG.touchSignificant) {
        var swapTo = fzS && strongAbove ? (fzS.price <= strongAbove.price ? fzS : strongAbove) : (fzS || strongAbove);
        if (swapTo && swapTo.price > supLvl.price) supLvl = swapTo;
      }
      if (supLvl) {
        var bd = breakoutRetest(bars, supLvl.price, 'below');
        if (bd.held && bd.retesting) {
          res.direction = 'short'; res.setup = 'breakdown_retest';
          res.level = supLvl.price; res.levelTouches = supLvl.touches;
          res.reasons.push('שבירה מתחת ' + fmt(supLvl.price) + ' + ' + bd.heldCount + ' נרות מתחת + ריטסט מלמטה' + (vol.expanding ? ' | נפח מתרחב מחזק שורט' : ''));
          res.plan = makePlan('breakdown', 'short', supLvl.price, supLvl.touches, bd.heldCount, 'entry', { troughGoal: true });
          return finalizeEntry(res, 'short', supLvl.price, supLvl.price, Math.max(atrVal * CFG.retestStopAtr, supLvl.price * CFG.minStopPct), price);
        }
        if (bd.held && !bd.retesting) {
          res.direction = 'short'; res.setup = 'breakdown_retest'; res.status = 'watch';
          res.level = supLvl.price; res.levelTouches = supLvl.touches;
          res.reasons.push('שבירה אושרה (' + bd.heldCount + ' נרות) — להמתין לריטסט מלמטה של ' + fmt(supLvl.price));
          res.plan = makePlan('breakdown', 'short', supLvl.price, supLvl.touches, bd.heldCount, 'await_retest', { troughGoal: true });
          if (pump.pumped && !pump.confirmed) { res.plan.pumpWait = pumpPayload(); res.disq.push('pump_wait'); res.reasons.push(pumpText()); }
          return finalizeWatch(res, supLvl.price, price);
        }
      }

      // (B) SMA30 rejection: relief rally up to a falling SMA30 in a downtrend.
      var nearSMAd = Math.abs(price - sma30) / sma30 <= CFG.nearLevel;
      if (nearSMAd && price <= sma30 * (1 + CFG.atStop)) {
        res.direction = 'short'; res.setup = 'sma30_rejection';
        res.reasons.push('תיקון עולה אל SMA30 (' + fmt(sma30) + ') כהתנגדות דינמית במגמת ירידה');
        if (bearishReversal(bars)) {
          res.reasons.push('נר היפוך דובי ב-SMA30');
          return finalizeEntry(res, 'short', price, sma30, atrVal, price);
        }
        res.status = 'watch';
        return finalizeWatch(res, sma30, price);
      }

      res.direction = 'short'; res.setup = 'breakdown_retest'; res.status = 'watch';
      res.reasons.push('מגמת ירידה — להמתין לשבירה/ריטסט או דחייה מ-SMA30');
      if (supLvl) { res.level = supLvl.price; res.levelTouches = supLvl.touches; return finalizeWatch(res, supLvl.price, price); }
      return res;
    }

    // ===================== RANGE (trade confirmed breakouts both ways) ======
    res.trend = 'range';
    var upper = nearestLevelAbove(levels, price);
    var lower = nearestLevelBelow(levels, price);
    var strongRange = upper && lower && upper.touches >= CFG.touchSignificant && lower.touches >= CFG.touchSignificant;
    res.reasons.push('דשדוש' + (strongRange ? ' (Range קלאסי)' : ' (Range חלש — tradeable רק עם פריצה איכותית)'));
    // A decline that is still too young to be a downtrend (< minDownDays) may not be shorted now, but a strong
    // support just below price is the natural trigger: show the "break + 5 candles + retest" plan so the user can wait for it.
    if (res.disq.indexOf('decline_too_short') !== -1 && !aboveSMA) {
      var unbY = unbrokenSupport(bars, levels, price, atrVal);
      if (!unbY && lower) {
        // a tested-and-held support (2 touches) just under price is enough to WATCH for a break
        var lc = counted(lower, bars, atrVal);
        if (lc.touches >= 2 && (price - lower.price) / lower.price <= Math.max(CFG.nearLevel * 2, 2 * atrVal / price)) unbY = lc;
      }
      if (unbY) {
        res.direction = 'short'; res.setup = 'breakdown_retest'; res.status = 'watch';
        // the plan is anchored on the TOP of the support zone: price retests it from below after the break
        var zTop = unbY.hi != null ? Math.max(unbY.hi, unbY.price) : unbY.price;
        res.level = zTop; res.levelTouches = unbY.touches;
        res.disq.push('support_not_broken');
        res.plan = makePlan('breakdown', 'short', zTop, unbY.touches, 0, 'approach');
        res.reasons.push('התמיכה ' + fmt(zTop) + ' (' + unbY.touches + ' נגיעות) עדיין לא נשברה — שורט רק אחרי שבירה + ' + CFG.holdCandles + ' נרות מתחתיה + ריטסט מלמטה');
        if (upper) res.reasons.push('תרחיש הפוך: אם המחיר נבלם בהתנגדות ' + fmt(upper.price) + ' — לונג רק אחרי ' + CFG.holdCandles + ' נרות שבועיים מעליה');
        return finalizeWatch(res, zTop, price);
      }
    }
    if (upper) {
      var boU = breakoutRetest(bars, upper.price, 'above');
      if (boU.held && boU.retesting && (boU.qualityBreakout || strongRange)) {
        res.direction = 'long'; res.setup = 'range_breakout';
        res.level = upper.price; res.levelTouches = upper.touches;
        res.reasons.push('פריצת גבול עליון ' + fmt(upper.price) + ' + 5 נרות + ריטסט = לונג');
        return finalizeEntry(res, 'long', upper.price, upper.price, atrVal * CFG.retestStopAtr, price);
      }
    }
    if (lower && res.disq.indexOf('decline_too_short') === -1) {
      var boL = breakoutRetest(bars, lower.price, 'below');
      if (boL.held && boL.retesting && (boL.qualityBreakout || strongRange)) {
        res.direction = 'short'; res.setup = 'range_breakout';
        res.level = lower.price; res.levelTouches = lower.touches;
        res.reasons.push('שבירת גבול תחתון ' + fmt(lower.price) + ' + 5 נרות + ריטסט = שורט');
        return finalizeEntry(res, 'short', lower.price, lower.price, Math.max(atrVal * CFG.retestStopAtr, lower.price * CFG.minStopPct), price);
      }
    }
    res.status = 'watch';
    if (upper) res.reasons.push('גבול עליון ~' + fmt(upper.price) + ' (' + upper.touches + ' נגיעות)');
    if (lower) res.reasons.push('גבול תחתון ~' + fmt(lower.price) + ' (' + lower.touches + ' נגיעות)');
    return res;

    // ---- inner helpers (hoisted) --------------------------------------------
    // RESISTANCE-AHEAD: the nearest-to-highest resistance (>= 2 touches) that sits above entry E but BEFORE the 1:2 point
    // (risk = |E - stopPx|) and still above price. Price is likely to stall there, so the trade has no room.
    function findBlocker(E, stopPx) {
      var risk = Math.abs(E - stopPx);
      if (!(risk > 0)) return null;
      var cap = E + CFG.rrTarget * risk * (1 - CFG.targetSnapTol), blk = null;
      levels.forEach(function (l) {
        if (l.touches >= 2 && l.price > E * 1.005 && l.price < cap && (l.hi != null ? l.hi : l.price) > price && (!blk || l.price > blk.price)) blk = l;
      });
      return blk;
    }
    // Turns a long result into "wait for the break of that resistance": breakout plan (approach) anchored on the TOP of
    // the resistance zone, no entry / stop / target of the voided trade. Returns true when it applied.
    function aheadPlan(r, E, stopPx) {
      var blk = findBlocker(E, stopPx);
      if (!blk) return false;
      var ref = refineFlipLevel(blk, bars, 'high');
      var zTop = (blk.hi != null && (blk.hi - blk.lo) / blk.hi < 0.03) ? blk.hi : ref.price;
      var L = Math.max(ref.price, zTop);
      // The resistance a trader draws is the DENSEST cluster of weekly highs around it (single wicks above it are noise):
      // use the top of that cluster when it has at least 2 highs.
      var hs = [];
      for (var hi0 = Math.max(0, n - 52); hi0 < n - 1; hi0++) {
        if (bars[hi0].high >= blk.price * 0.97 && bars[hi0].high <= blk.price * 1.03) hs.push(bars[hi0].high);
      }
      var bestC = null;
      hs.forEach(function (h) {
        var inW = hs.filter(function (x) { return x >= h * 0.992 && x <= h * 1.008; });
        // densest cluster wins; on a tie the LOWER one (the first wall price meets)
        if (inW.length >= 2 && (!bestC || inW.length > bestC.n || (inW.length === bestC.n && Math.max.apply(null, inW) < bestC.top))) bestC = { n: inW.length, top: Math.max.apply(null, inW) };
      });
      if (bestC) L = bestC.top;
      r.direction = 'long'; r.setup = 'breakout_retest'; r.status = 'watch';
      // the pullback plan that was just replaced must not leave its dump-gate flag / text behind
      if (dump.pumped) {
        var pwi = r.disq.indexOf('pump_wait'); if (pwi !== -1) r.disq.splice(pwi, 1);
        var dti = r.reasons.indexOf(dumpText()); if (dti !== -1) r.reasons.splice(dti, 1);
      }
      r.entry = r.stop = r.target = null; r.aggr = null; r.ceiling = null;
      r.level = L; r.levelTouches = blk.touches;
      if (r.disq.indexOf('resistance_ahead') === -1) r.disq.push('resistance_ahead');
      r.reasons.push('יש התנגדות ' + fmt(L) + ' לפני יעד 1:2 מהכניסה ב-' + fmt(E) + ' — אין מקום לעסקה. להמתין לפריצת ' + fmt(L) + ' + ' + CFG.holdCandles + ' נרות מעליה + ריטסט');
      r.plan = makePlan('breakout', 'long', L, blk.touches, 0, 'approach');
      finalizeWatch(r, L, price);
      return true;
    }
    // the highest weekly high of the last peakLookback weeks, when it lies clearly above e (target of a zone breakout)
    function lastPeakAbove(e) {
      var m = 0;
      for (var pi2 = Math.max(0, n - CFG.peakLookback); pi2 < n; pi2++) { if (bars[pi2].high > m) m = bars[pi2].high; }
      return m > e * 1.02 ? m : null;
    }
    // the lowest weekly low of the last peakLookback weeks, when it lies clearly below e (target of a breakdown retest short)
    function lastTroughBelow(e) {
      var m = Infinity;
      for (var ti = Math.max(0, n - CFG.peakLookback); ti < n; ti++) { if (bars[ti].low < m) m = bars[ti].low; }
      return m < e * 0.98 ? m : null;
    }
    // "Plan" signal: the level-based trade the user must WAIT for: break -> 5 closes beyond -> retest -> entry.
    // Carries the progress so the app can show a stepper, chart overlay and stage alerts.
    function makePlan(kind, dir, level, touches, closes, stage, extra) {
      var stopDist = Math.max(atrVal * CFG.retestStopAtr, dir === 'short' ? level * CFG.minStopPct : 0);
      var entryPx = (extra && extra.entryPx) ? extra.entryPx : level, goal = null;
      if (extra && extra.peakGoal) goal = lastPeakAbove(entryPx);
      if (kind === 'breakout' && dir === 'long' && !goal) goal = lastPeakAbove(entryPx);   // breakout-retest long: the target is the last weekly peak
      var smaSt = (kind === 'breakout' && dir === 'long') ? smaProtectStop(entryPx) : null;
      if (extra && extra.troughGoal && dir === 'short') goal = lastTroughBelow(entryPx);
      if (kind === 'pullback') {
        // buy a hair ABOVE the support zone (exactly on it for a candle-body support); stop = 0.75 ATR (never < 6%) under that entry; target = prior peak
        entryPx = level * (1 + (extra && extra.body ? 0 : CFG.entryBufferPct));
        stopDist = atrVal * CFG.retestStopAtr;
        goal = peak52 * (1 - CFG.peakTargetHaircut);
      }
      var t = buildTrade(dir, entryPx, entryPx, stopDist, levels, goal, dir === 'short' ? shortStructFor(entryPx) : (kind === 'breakout' && dir === 'long' ? (smaSt != null ? smaSt : prevLevelBelow(entryPx)) : (kind === 'pullback' && dir === 'long' ? pullLowStop : null)), dir === 'short' ? pump.pumped : smaSt != null);
      var p = {
        kind: kind, dir: dir, level: level, touches: touches,
        closes: closes, needed: CFG.holdCandles, stage: stage,
        zone: stage !== 'approach' || Math.abs(price - level) <= CFG.planZoneAtr * atrVal,
        entry: t.entry, stop: t.stop, target: t.target, rr: t.rr, targetTouches: t.targetTouches
      };
      if (extra) { for (var k in extra) { if (extra.hasOwnProperty(k)) p[k] = extra[k]; } }
      if (kind === 'pullback' && dir === 'long') {
        var fz = fibConfluence(bars, (p.zoneLo != null ? p.zoneLo : level), (p.zoneHi != null ? p.zoneHi : level), atrVal);
        if (fz) {
          p.fib = fz;
          var fibTxt = 'מתלכד עם פיבונאצי ' + fz.ratio + ' (' + fmt(fz.price) + ') של הגל העולה ' + fmt(fz.legLow) + '→' + fmt(fz.legHigh);
          if (res.reasons.indexOf(fibTxt) === -1) res.reasons.push(fibTxt);
        }
      }
      var retestLong = kind === 'breakout' && dir === 'long' && (stage === 'entry' || stage === 'await_retest');
      if (((kind === 'pullback' && dir === 'long') || retestLong) && dump.pumped && !dump.confirmed) {
        // an aggressive entry on the support touch is the user's explicit choice: it stays visible, with a warning
        if (extra && extra.aggrEntry) p.dumpWarn = dumpPayload(); else p.pumpWait = dumpPayload();
        if (!(extra && extra.aggrEntry)) {
          var dTxt = dumpText();
          if (res.reasons.indexOf(dTxt) === -1) res.reasons.push(dTxt);
          if (res.disq.indexOf('pump_wait') === -1) res.disq.push('pump_wait');
        }
      }
      return p;
    }
    // PUMP gate text: why a short into a rally toward resistance is on hold (or released).
    function pumpText() {
      var pct = Math.round(pump.rallyPct * 100) + '%';
      var head = 'המחיר עלה ' + pct + ' ב-' + (pump.weeks + 1) + ' נרות שבועיים לעבר ההתנגדות, במחזורי מסחר גבוהים מהממוצע של 3 החודשים האחרונים (פי ' + pump.volRatio.toFixed(1) + ') — ';
      if (pump.stallIdx < 0) return head + 'אין שורט עד שהמחיר נעצר על ההתנגדות: נר שבועי דוג׳י, ורק אחריו (נר נוסף שהושלם) יינתן אישור';
      return head + 'נר דוג׳י נוצר (' + pump.stallTime + ') — להמתין לנר שבועי נוסף שיושלם בלי שיא חדש מעל ' + fmt(pump.peakHigh) + '. רק אז אישור לשורט';
    }
    function pumpPayload() {
      return { rallyPct: Math.round(pump.rallyPct * 1000) / 10, weeks: pump.weeks, volRatio: Math.round(pump.volRatio * 100) / 100, peakHigh: pump.peakHigh, stall: pump.stallIdx >= 0 ? { kind: pump.stallKind, time: pump.stallTime } : null, confirmed: pump.confirmed };
    }
    function dumpText() {
      var head = dump.sharp
        ? 'המחיר ירד ' + Math.round(dump.rallyPct * 100) + '% בשני נרות שבועיים חזקים ברצף בדרך לתמיכה — '
        : 'המחיר ירד ' + Math.round(dump.rallyPct * 100) + '% ב-' + dump.weeks + ' שבועות בנרות חזקים ובמחזורים מתרחבים (x' + dump.volRatio.toFixed(1) + ') — ';
      if (dump.stallIdx < 0) return head + 'לא נכנסים ללונג עד לעצירה במחיר: נר שבועי דוג׳י / ירוק. רק שבוע אחרי העצירה יינתן אישור כניסה';
      return head + 'זוהתה עצירה (' + ({ green: 'נר ירוק', doji: 'נר דוג׳י' })[dump.stallKind] + ' ' + dump.stallTime + ') — להמתין לשבוע אישור נוסף בלי שפל חדש מתחת ' + fmt(dump.peakHigh) + '. רק אז אישור כניסה';
    }
    function dumpPayload() {
      return { down: true, sharp: !!dump.sharp, rallyPct: Math.round(dump.rallyPct * 1000) / 10, weeks: dump.weeks, volRatio: Math.round(dump.volRatio * 100) / 100, peakHigh: dump.peakHigh, stall: dump.stallIdx >= 0 ? { kind: dump.stallKind, time: dump.stallTime } : null, confirmed: dump.confirmed };
    }
    function finalizeEntry(r, dir, entry, stopRef, a, px) {
      // DUMP gate (mirror of the pump gate): no pullback / breakout-retest long into a fast drop until it stalls + one confirming week.
      var retestOrPull = r.setup === 'pullback' || r.setup === 'breakout_retest';
      if (dir === 'long' && retestOrPull && dump.pumped && !dump.confirmed) {
        r.status = 'watch';
        r.entry = r.stop = r.target = null; r.aggr = null;
        if (r.disq.indexOf('pump_wait') === -1) r.disq.push('pump_wait');
        var dTxt2 = dumpText(); if (r.reasons.indexOf(dTxt2) === -1) r.reasons.push(dTxt2);
        if (r.plan) { r.plan.stage = 'await_reversal'; r.plan.pumpWait = dumpPayload(); }
        var alD = alertFor(entry, px);
        r.alertLevel = alD.level; r.alertSide = alD.side;
        return r;
      }
      if (dir === 'long' && retestOrPull && dump.pumped && dump.confirmed) r.reasons.push('אחרי ירידה של ' + Math.round(dump.rallyPct * 100) + '% — נר העצירה (' + dump.stallTime + ') אישר את הכניסה ללונג');
      // PUMP gate: no short entry into a fast, high-volume rally until it stalls and one confirming week has passed.
      if (dir === 'short' && pump.pumped && !pump.confirmed && px < sma30) {
        r.status = 'watch';
        r.entry = r.stop = r.target = null; r.aggr = null;
        if (r.disq.indexOf('pump_wait') === -1) r.disq.push('pump_wait');
        r.reasons.push(pumpText());
        // a short that came from a range-boundary break or an SMA30 rejection has no plan card yet: show it as "forming"
        if (!r.plan && r.level != null) { try { r.plan = makePlan('breakdown', 'short', r.level, r.levelTouches || 0, CFG.holdCandles, 'await_retest'); } catch (e) { r.plan = null; } }
        if (r.plan) { r.plan.stage = 'await_retest'; r.plan.pumpWait = pumpPayload(); }
        var alP = alertFor(entry, px);
        r.alertLevel = alP.level; r.alertSide = alP.side;
        return r;
      }
      if (dir === 'short' && pump.pumped && pump.confirmed) r.reasons.push('אחרי עלייה של ' + Math.round(pump.rallyPct * 100) + '% לעבר ההתנגדות — נר דוג׳י (' + pump.stallTime + ') ונר אישור שהושלם: שורט מאושר');
      // Hard rule: never a SHORT entry while price is at/above SMA30.
      if (dir === 'short' && px >= sma30) {
        r.status = 'reject'; r.direction = null; r.setup = null;
        r.entry = r.stop = r.target = null; r.alertLevel = r.alertSide = null;
        if (r.disq.indexOf('above_sma30') === -1) r.disq.push('above_sma30');
        r.reasons.push('המחיר מעל SMA30 — אין שורט');
        return r;
      }
      // Hard rule: never a LONG entry while price is below SMA30 (any setup / trend class).
      if (dir === 'long' && px < sma30) {
        r.status = 'watch';
        r.entry = r.stop = r.target = null; r.alertLevel = r.alertSide = null;
        if (r.disq.indexOf('below_sma30') === -1) r.disq.push('below_sma30');
        r.reasons.push('המחיר מתחת SMA30 — אין לונג עד שהמחיר חוזר מעל SMA30 ונבנה מבנה עולה');
        return r;
      }
      var ranAway = Math.abs(px - entry) / entry > CFG.ranAwayPct;
      var goal = (dir === 'long' && r.setup === 'pullback') ? peak52 * (1 - CFG.peakTargetHaircut) : null;
      if (dir === 'long' && r.plan && (r.plan.supplyZone || r.plan.wick)) goal = lastPeakAbove(entry);
      if (dir === 'short' && r.plan && r.plan.troughGoal) goal = lastTroughBelow(entry);
      var brLong = dir === 'long' && r.setup === 'breakout_retest';
      if (brLong && goal == null) goal = lastPeakAbove(entry);
      var smaSt2 = brLong ? smaProtectStop(entry) : null;
      var t = buildTrade(dir, entry, stopRef, a, levels, goal, dir === 'short' ? shortStructFor(entry) : (r.setup === 'breakout_retest' ? (smaSt2 != null ? smaSt2 : prevLevelBelow(entry)) : (dir === 'long' && r.setup === 'pullback' ? pullLowStop : null)), dir === 'short' ? pump.pumped : smaSt2 != null);
      if (smaSt2 != null) r.reasons.push('סטופ ' + fmt(t.stop) + ' — מתחת לממוצע 30 (' + fmt(sma30) + '), תחנת ההגנה העמוקה מהשפל השבועי האחרון');
      if (brLong && goal != null && t.target === goal) r.reasons.push('יעד: השיא השבועי האחרון ' + fmt(goal));
      r.entry = t.entry; r.stop = t.stop; r.target = t.target; r.rr = t.rr;
      if (t.targetTouches != null) r.reasons.push('יעד: רמת ' + (dir === 'long' ? 'התנגדות' : 'תמיכה') + ' חזקה ב-' + fmt(t.target) + ' (' + t.targetTouches + ' נגיעות)');
      // AGGRESSIVE OPTION: stop 2% beyond the last weekly candle when that is clearly tighter than the main stop.
      // The reward then exceeds 1:2, but the stop is very short — shown only as an option, with a warning note.
      var lastB = bars[n - 1], stopA = dir === 'long' ? lastB.low * (1 - CFG.aggrStopBufPct) : lastB.high * (1 + CFG.aggrStopBufPct);
      var riskA = dir === 'long' ? entry - stopA : stopA - entry;
      if (riskA > 0 && riskA <= t.risk * CFG.aggrMaxRiskRatio) {
        var tgtA = dir === 'long' ? Math.max(t.target, entry + CFG.rrTarget * riskA) : Math.min(t.target, entry - CFG.rrTarget * riskA);
        r.aggr = {
          stop: stopA, target: tgtA, rr: Math.round(Math.abs(tgtA - entry) / riskA * 10) / 10,
          note: 'סטופ ' + fmt(stopA) + ' (' + (CFG.aggrStopBufPct * 100) + '% ' + (dir === 'long' ? 'מתחת' : 'מעל') + ' לנר השבועי האחרון) — כניסה בסטופ קצר כזה אגרסיבית יותר ומיועדת רק כאופציה'
        };
      }
      var al = alertFor(entry, px);
      r.alertLevel = al.level; r.alertSide = al.side;
      if (ranAway) {
        r.status = 'watch';
        r.reasons.push('המחיר כבר ברח מה-entry — להמתין לריטסט הבא (לא לרדוף)');
      } else {
        var atEntry = Math.abs(px - entry) / entry <= CFG.atStop;
        r.status = atEntry ? 'entry' : 'watch';
      }
      return r;
    }
    function finalizeWatch(r, levelPx, px) {
      if (levelPx) {
        var al = alertFor(levelPx, px);
        r.alertLevel = al.level; r.alertSide = al.side;
      }
      return r;
    }
  }

  function fmt(x) { return (Math.round(x * 100) / 100).toString(); }

  // ============================================================================
  //   DESCRIBE: full technical profile of one symbol (powers the "AI analysis"
  //   popup). Reuses analyze() + the same swings/levels so it never disagrees
  //   with the scanner. Pure: no network, no DOM.
  // ============================================================================
  var SETUP_HE = {
    pullback: 'חזרה לתמיכה', breakout_retest: 'פריצה + ריטסט',
    breakdown_retest: 'שבירה + ריטסט', range_breakout: 'פריצת Range',
    sma30_reclaim: 'החזרת SMA30', sma30_rejection: 'דחייה מ-SMA30'
  };
  var TREND_HE = { up: 'מגמת עלייה', down: 'מגמת ירידה', range: 'דישדוש (Range)' };

  // Nearest level on one side of price; strong (>=3 touches) levels are preferred.
  function pickLevel(levels, bars, price, below) {
    var side = levels.filter(function (l) { return below ? l.price <= price : l.price >= price; });
    if (!side.length) return null;
    var strong = side.filter(function (l) { return l.touches >= CFG.touchSignificant; });
    var pool = strong.length ? strong : side;
    var best = pool[0];
    pool.forEach(function (l) { if (Math.abs(l.price - price) < Math.abs(best.price - price)) best = l; });
    var lastBar = bars[best.lastIdx];
    return {
      price: best.price, touches: best.touches,
      strong: best.touches >= CFG.touchSignificant, veryStrong: best.touches >= CFG.touchStrong,
      lastTouch: lastBar ? lastBar.time : null,
      distPct: (best.price - price) / price * 100
    };
  }

  // How long (in weekly bars) the current Dow trend has been in force.
  function trendDuration(bars, swings, trend) {
    var n = bars.length, weeks = 1, capped = true;
    for (var end = n - 2; end >= CFG.minBars; end--) {
      // trend as it was at that earlier week (same method as analyze(): confirmed + forming swing)
      if (trendOf(bars.slice(0, end + 1)) !== trend) { capped = false; break; }
      weeks++;
    }
    return { weeks: weeks, capped: capped, since: bars[n - weeks] ? bars[n - weeks].time : null };
  }

  // Rough lead-time estimate until a real entry signal. A heuristic, NOT a forecast:
  // travel time to the trigger level at ~0.4-1.0 ATR per week + confirmation weeks.
  function estimateEta(a, price, trigger) {
    if (a.status === 'entry' && a.entry != null) {
      return { kind: 'now', minWeeks: 0, maxWeeks: 0, text: 'הסיגנל פעיל כעת' };
    }
    if (a.status === 'reject') {
      return { kind: 'unlikely', minWeeks: null, maxWeeks: null, text: 'אין סיגנל צפוי כרגע — המבנה לא תקין לכניסה' };
    }
    var atrPct = (a.atr && price) ? a.atr / price : 0.04;
    var dist = trigger != null ? Math.abs(price - trigger) / price : 0;
    var travel = Math.max(0, dist - CFG.atStop);
    var wMin = Math.ceil(travel / Math.max(atrPct, 0.005));
    var wMax = Math.ceil(travel / Math.max(atrPct * 0.4, 0.004));
    var cMin = 0, cMax = 1, basis = '';
    if (a.setup === 'sma30_reclaim') { cMin = 3; cMax = 8; basis = 'נדרשת החזרת SMA30 ובניית מבנה 2 שיאים + 2 שפלים עולים'; }
    else if (a.setup === 'breakout_retest' || a.setup === 'breakdown_retest') { cMin = 0; cMax = 3; basis = 'ממתינים לריטסט של הרמה שנפרצה'; }
    else if (a.setup === 'pullback' || a.setup === 'sma30_rejection') { cMin = 0; cMax = 2; basis = 'ממתינים להגעה לרמה ולנר היפוך מאשר'; }
    else if (a.trend === 'range') { cMin = CFG.holdCandles; cMax = CFG.holdCandles + 3; basis = 'דישדוש: נדרשת פריצה + ' + CFG.holdCandles + ' נרות מעל/מתחת + ריטסט'; }
    var lo = wMin + cMin, hi = wMax + cMax;
    if (hi < lo) hi = lo;
    if (lo > 26) {
      return { kind: 'far', minWeeks: lo, maxWeeks: hi, text: 'רחוק — לא צפוי איתות בחצי השנה הקרובה', basis: basis };
    }
    if (hi > 26) hi = 26;
    var text = hi <= 1 ? 'בשבוע הקרוב'
      : (lo === hi ? ('כ-' + lo + ' שבועות') : ('כ-' + Math.max(lo, 1) + ' עד ' + hi + ' שבועות'));
    return { kind: 'estimate', minWeeks: lo, maxWeeks: hi, text: text, basis: basis };
  }

  function describe(bars, meta) {
    meta = meta || {};
    var a = analyze(bars, meta);
    var out = { ok: false, symbol: a.symbol, name: a.name, curr: meta.curr || a.curr || '' };
    if (!bars || bars.length < CFG.minBars || a.sma30 == null) { out.error = 'insufficient_data'; return out; }

    var n = bars.length;
    var price = a.price;
    var swingBars = bars.slice(0, n - 1);
    var swings = findSwings(swingBars);
    var levels = buildLevels(swingBars, swings);
    var trend = a.trend || 'range';

    // --- trend + duration ---
    var td = trendDuration(bars, swings, trend);

    // --- SMA30 position / slope ---
    var smaPrev = sma(bars, CFG.smaPeriod, n - 1 - CFG.slopeLookback);
    var slopePct = smaPrev ? (a.sma30 - smaPrev) / smaPrev * 100 : 0;
    var above = price >= a.sma30;
    var sideWeeks = 0;
    for (var i = n - 1; i >= CFG.smaPeriod - 1; i--) {
      var m = sma(bars, CFG.smaPeriod, i);
      if ((bars[i].close >= m) === above) sideWeeks++; else break;
    }

    // --- last strong support (below) / resistance (above) ---
    var support = pickLevel(levels, bars, price, true);
    var resistance = pickLevel(levels, bars, price, false);

    // --- did price break a resistance / support recently? ---
    var broke = null;
    function consider(type, lvl, side) {
      var bo = breakoutRetest(bars, lvl.price, side);
      var cand = null;
      if (bo.breakoutIdx >= 0) {
        cand = { type: type, level: lvl.price, weeksAgo: (n - 1) - bo.breakoutIdx, held: bo.heldCount + 1,
                 confirmed: bo.held, quality: bo.qualityBreakout, retesting: bo.retesting };
      } else if (bars[n - 2] && (side === 'above' ? (bars[n - 2].close <= lvl.price && price > lvl.price)
                                                   : (bars[n - 2].close >= lvl.price && price < lvl.price))) {
        cand = { type: type, level: lvl.price, weeksAgo: 0, held: 1, confirmed: false, quality: false, retesting: false };
      }
      if (cand && (!broke || cand.weeksAgo < broke.weeksAgo)) broke = cand;
    }
    if (support) consider('resistance', support, 'above');   // level now under price = flipped resistance
    if (resistance) consider('support', resistance, 'below'); // level now over price = flipped support
    var nearRes = resistance && Math.abs(resistance.distPct) <= CFG.nearLevel * 100;
    var nearSup = support && Math.abs(support.distPct) <= CFG.nearLevel * 100;

    // --- entry readiness ---
    var canEnter = a.status === 'entry' && a.entry != null;
    var trigger = a.entry != null ? a.entry
      : ((a.setup === 'sma30_reclaim' || a.setup === 'sma30_rejection') ? a.sma30
      : (a.level != null ? a.level : null));
    if (trigger == null && trend === 'range') {
      var cands = [];
      if (resistance) cands.push(resistance.price);
      if (support) cands.push(support.price);
      cands.forEach(function (p) { if (trigger == null || Math.abs(p - price) < Math.abs(trigger - price)) trigger = p; });
    }
    var eta = estimateEta(a, price, trigger);

    var dirTxt = a.direction === 'short' ? 'שורט' : (a.direction === 'long' ? 'לונג' : '');
    var verdict;
    if (canEnter) {
      verdict = { key: 'enter', text: dirTxt + ' — ניתנת לכניסה כעת (' + (SETUP_HE[a.setup] || a.setup || '') + ')' };
    } else if (a.status === 'watch') {
      verdict = { key: 'wait', text: 'במעקב' + (dirTxt ? ' (' + dirTxt + ')' : '') + ' — עדיין לא ניתנת לכניסה, ממתינים לאישור' };
    } else if (a.macroRange) {
      verdict = { key: 'avoid', text: 'דשדוש רב-שנתי (' + a.macroRange.years + ' שנים, ' + fmt(a.macroRange.lo) + '–' + fmt(a.macroRange.hi) + ') — אין מגמה ברורה, לא נסחרת' };
    } else {
      verdict = { key: 'avoid', text: 'לא ניתנת לכניסה כרגע' };
    }

    out.ok = true;
    out.price = price;
    out.trend = { type: trend, text: TREND_HE[trend] || trend, weeks: td.weeks, capped: td.capped, since: td.since };
    out.sma = {
      value: a.sma30, position: above ? 'above' : 'below',
      distPct: (price - a.sma30) / a.sma30 * 100,
      slope: slopePct > 0.3 ? 'rising' : (slopePct < -0.3 ? 'falling' : 'flat'),
      slopePct: slopePct, sideWeeks: sideWeeks
    };
    out.support = support;
    out.resistance = resistance;
    out.nearSupport = !!nearSup;
    out.nearResistance = !!nearRes;
    out.broke = broke;
    out.entry = {
      canEnter: canEnter, status: a.status, direction: a.direction,
      setup: a.setup, setupText: SETUP_HE[a.setup] || a.setup || null,
      entry: a.entry, stop: a.stop, target: a.target, rr: a.rr, alertLevel: a.alertLevel
    };
    out.eta = eta;
    out.macroRange = a.macroRange || null;
    out.verdict = verdict;
    out.reasons = a.reasons || [];
    out.disq = a.disq || [];
    return out;
  }

  // Public API — works in the browser (window.NTScanner) and in Node (module.exports),
  // so the exact same method runs client-side and on the server.
  var NTScanner = {
    analyze: analyze,
    mergeSplitBars: mergeSplitBars,
    describe: describe,
    config: CFG,
    // low-level helpers exposed for testing / tuning
    _sma: sma, _atr: atr, _volAvg: volAvg,
    _findSwings: findSwings, _classifyTrend: classifyTrend,
    _buildLevels: buildLevels, _breakoutRetest: breakoutRetest,
    _volumeTrend: volumeTrend, _candle: candle
  };
  if (typeof window !== 'undefined') window.NTScanner = NTScanner;
  if (typeof module !== 'undefined' && module.exports) module.exports = NTScanner;
})();
