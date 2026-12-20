/* Tempo detection for songs that sit on a grid (programmed / click-recorded music).
 *
 *  - finds the tempo (as precisely as the audio allows), the position of the first beat,
 *  - finds places where the tempo jumps (e.g. 120 -> 140 BPM at a bar line).
 *  Slow drifts are deliberately not followed.
 *
 * Pipeline: audio -> mono -> three frequency bands -> "onset curve" (how fast each band gets louder, 1 ms steps)
 *   -> autocorrelation gives a rough tempo -> a grid search (tempo + phase) polishes it
 *   -> the same is done in short windows along the song to look for tempo jumps
 *   -> each jump is placed on a beat of the old grid and the new tempo is anchored there.
 */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};

  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

  // ---------- signal helpers ----------
  function toMono(chans) {
    var n = chans[0].length, m = new Float32Array(n), c, i;
    for (c = 0; c < chans.length; c++) { var d = chans[c]; for (i = 0; i < n; i++) m[i] += d[i]; }
    if (chans.length > 1) { var k = 1 / chans.length; for (i = 0; i < n; i++) m[i] *= k; }
    return m;
  }

  function decimate(x, f) {
    if (f <= 1) return x;
    var n = Math.floor(x.length / f), y = new Float32Array(n);
    for (var i = 0; i < n; i++) { var s = 0, b = i * f; for (var j = 0; j < f; j++) s += x[b + j]; y[i] = s / f; }
    return y;
  }

  // RBJ biquad, Direct Form I, in place.
  function biquad(x, type, fc, sr, q) {
    var w0 = 2 * Math.PI * fc / sr, cw = Math.cos(w0), al = Math.sin(w0) / (2 * q);
    var b0, b1, b2, a0 = 1 + al, a1 = -2 * cw, a2 = 1 - al;
    if (type === 'lp') { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; } else { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (var i = 0; i < x.length; i++) {
      var xi = x[i], yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = yi; x[i] = yi;
    }
    return x;
  }

  function boxSmooth(x, w) {          // centred moving average, width w samples
    var n = x.length, y = new Float32Array(n), h = w >> 1, acc = 0, i;
    var pre = new Float64Array(n + 1);
    for (i = 0; i < n; i++) pre[i + 1] = pre[i] + x[i];
    for (i = 0; i < n; i++) {
      var a = Math.max(0, i - h), b = Math.min(n, i + h + 1);
      y[i] = (pre[b] - pre[a]) / (b - a);
    }
    return y;
  }

  // Onset curve at about 1000 values per second: how quickly each of three bands gets louder.
  function onsetCurve(x, sr) {
    var hop = Math.max(1, Math.round(sr / 1000)), rate = sr / hop;
    var nb = Math.floor(x.length / hop);
    var bands = [
      [['lp', 150], ['lp', 150]],
      [['hp', 300], ['lp', 3000]],
      [['hp', 5000], ['hp', 5000]]
    ];
    var o = new Float32Array(nb), D = 5;
    bands.forEach(function (chain) {
      var y = Float32Array.from(x);
      chain.forEach(function (f) { biquad(y, f[0], f[1], sr, 0.7071); });
      var e = new Float64Array(nb), i, j;
      for (i = 0; i < nb; i++) { var s = 0, b = i * hop; for (j = 0; j < hop; j++) s += y[b + j] * y[b + j]; e[i] = s; }
      var e3 = new Float64Array(nb), mean = 0;
      for (i = 0; i < nb; i++) { e3[i] = (e[i] + (i > 0 ? e[i - 1] : 0) + (i > 1 ? e[i - 2] : 0)) / (3 * hop); mean += e3[i]; }
      mean /= Math.max(1, nb);
      var eps = 1e-4 * mean + 1e-20, l = new Float32Array(nb);
      for (i = 0; i < nb; i++) l[i] = Math.log(e3[i] + eps);
      var d = new Float32Array(nb), dm = 0;
      for (i = D; i < nb; i++) { var v = l[i] - l[i - D]; d[i] = v > 0 ? v : 0; dm += d[i]; }
      dm = dm / Math.max(1, nb) + 1e-9;
      for (i = 0; i < nb; i++) o[i] += d[i] / dm;
    });
    // remove the slowly varying part so that only hits remain
    var avg = boxSmooth(o, 301);
    for (var i2 = 0; i2 < nb; i2++) { var v2 = o[i2] - avg[i2]; o[i2] = v2 > 0 ? v2 : 0; }
    for (var z = 0; z < Math.min(nb, 60); z++) o[z] = 0;      // the start of the file is not a hit
    var g = boxSmooth(boxSmooth(o, 5), 5);                // smoothed: used to score grids
    return { o: o, g: g, rate: rate };
  }

  // ---------- grid scoring ----------
  function val(g, rate, t) {
    var p = t * rate, i = Math.floor(p);
    if (i < 0 || i >= g.length - 1) return 0;
    var f = p - i;
    return g[i] * (1 - f) + g[i + 1] * f;
  }
  function scoreGrid(g, rate, bpm, phase, t0, t1) {            // mean onset strength at the grid's beats inside [t0, t1]
    var P = 60 / bpm, k = Math.ceil((t0 - phase) / P), n = 0, s = 0;
    for (var t = phase + k * P; t <= t1; t += P) { s += val(g, rate, t); n++; }
    return n ? s / n : 0;
  }
  function meanG(g, rate, t0, t1) {
    var a = Math.max(0, Math.floor(t0 * rate)), b = Math.min(g.length, Math.ceil(t1 * rate)), s = 0;
    for (var i = a; i < b; i++) s += g[i];
    return b > a ? s / (b - a) : 0;
  }

  // Best (bpm, phase) near `center` over [t0, t1]. phase is the time of some beat, in [0, period).
  function fitGrid(g, rate, t0, t1, center, rel, opts) {
    opts = opts || {};
    var span = Math.max(2, t1 - t0);
    var step = Math.max(0.0004, 0.003 * center / span);
    var lo = center * (1 - rel), hi = center * (1 + rel);
    var best = { s: -1, bpm: center, phase: 0 }, bpm, ph;
    var phStep = 0.003;
    for (bpm = lo; bpm <= hi; bpm += step) {
      var P = 60 / bpm;
      var from = 0, to = P;
      if (opts.phaseNear !== undefined) { from = opts.phaseNear - opts.phaseRange; to = opts.phaseNear + opts.phaseRange; }
      for (ph = from; ph < to; ph += phStep) {
        var s = scoreGrid(g, rate, bpm, ((ph % P) + P) % P, t0, t1);
        if (s > best.s) best = { s: s, bpm: bpm, phase: ((ph % P) + P) % P };
      }
    }
    // polish
    var c2 = best, st2 = step / 6, ps = 0.0005, b2;
    for (b2 = c2.bpm - 2 * step; b2 <= c2.bpm + 2 * step; b2 += st2) {
      var P2 = 60 / b2;
      for (ph = c2.phase - 0.004; ph <= c2.phase + 0.004; ph += ps) {
        var ph2 = ((ph % P2) + P2) % P2, s2 = scoreGrid(g, rate, b2, ph2, t0, t1);
        if (s2 > best.s) best = { s: s2, bpm: b2, phase: ph2 };
      }
    }
    return best;
  }

  // The strongest hits can sit on every 2nd or 3rd beat; if a faster grid also lands on real hits, prefer it.
  function fixOctave(g, rate, t0, t1, fit) {
    var cur = fit, base = fit.s, tries = 0;
    var mults = [1.5, 2, 3];
    var changed = true;
    while (changed && tries++ < 3) {
      changed = false;
      for (var i = 0; i < mults.length; i++) {
        var nb = cur.bpm * mults[i];
        if (nb > 190) continue;
        var f2 = fitGrid(g, rate, t0, t1, nb, 0.012);
        if (f2.s >= 0.95 * cur.s) { cur = f2; changed = true; break; }
      }
    }
    return cur;
  }

  // Tempo only, with the grid anchored on a beat at time `anchor`.
  function fitAnchored(g, rate, anchor, t1, center, rel) {
    var span = Math.max(2, t1 - anchor), step = Math.max(0.0003, 0.002 * center / span);
    var best = { s: -1, bpm: center };
    for (var bpm = center * (1 - rel); bpm <= center * (1 + rel); bpm += step) {
      var s = scoreGrid(g, rate, bpm, anchor, anchor, t1);
      if (s > best.s) best = { s: s, bpm: bpm };
    }
    return best;
  }

  // ---------- rough tempo from autocorrelation ----------
  function coarse(o, rate) {                                   // 4 ms resolution
    var f = Math.max(1, Math.round(rate / 250)), n = Math.floor(o.length / f), oc = new Float32Array(n);
    for (var i = 0; i < n; i++) { var s = 0; for (var j = 0; j < f; j++) s += o[i * f + j]; oc[i] = s; }
    var m = 0; for (i = 0; i < n; i++) m += oc[i]; m /= Math.max(1, n);
    for (i = 0; i < n; i++) oc[i] -= m;
    return { oc: oc, rate: rate / f };
  }

  function acfPeaks(oc, rateC, a, b, center, sigma) {
    var lagMin = Math.max(2, Math.floor(rateC * 60 / 300)), lagMax = Math.ceil(rateC * 60 / 40);
    var L2 = lagMax * 2 + 2, r = new Float32Array(L2), t, l;
    a = Math.max(0, a); b = Math.min(oc.length, b);
    var cnt = Math.max(1, b - a);
    for (l = lagMin; l < L2; l++) {
      var s = 0, end = b - l;
      for (t = a; t < end; t++) s += oc[t] * oc[t + l];
      r[l] = s / cnt;
    }
    var out = [];
    for (l = lagMin + 1; l < lagMax; l++) {
      var sal = r[l] + 0.5 * r[2 * l];
      if (sal <= 0) continue;
      var sp = r[l - 1] + 0.5 * r[2 * l - 2], sn = r[l + 1] + 0.5 * r[2 * l + 2];
      if (sal < sp || sal < sn) continue;                      // local maximum only
      var den = sp - 2 * sal + sn, off = den < 0 ? 0.5 * (sp - sn) / den : 0;   // parabolic refinement
      var bpm = 60 * rateC / (l + off);
      var oct = Math.log(bpm / center) / Math.LN2;
      out.push({ bpm: bpm, sal: sal, score: sal * Math.exp(-0.5 * Math.pow(oct / sigma, 2)) });
    }
    out.sort(function (x, y) { return y.score - x.score; });
    return out;
  }

  // ---------- main analysis ----------
  function percentile(arr, p) {
    var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
    return a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : 0;
  }

  // true when the file opens with a loud hit (the onset curve cannot see something at t = 0)
  function startLoud(x, sr) {
    var F = Math.round(0.04 * sr), n = Math.floor(x.length / F), r = [], i, j;
    if (n < 10) return false;
    for (i = 0; i < n; i++) { var s = 0; for (j = 0; j < F; j++) s += x[i * F + j] * x[i * F + j]; r.push(Math.sqrt(s / F)); }
    var first = Math.max(r[0], r[1]);
    return first >= 0.6 * percentile(r, 0.9);
  }

  function snapBpm(b) {
    var r = Math.round(b * 2) / 2;
    return Math.abs(b - r) < 0.08 ? r : Math.round(b * 100) / 100;
  }

  // chans: Float32Array[] ; sr: sample rate. Returns a Promise of the analysis result.
  function analyzeSamples(chans, sr, onProgress) {
    var progress = function (p, msg) { if (onProgress) onProgress(p, msg); };
    var res = { ok: false };
    var f = Math.max(1, Math.round(sr / 22050));
    var x, oc, G, g, rate, dur, startHit = false;
    progress(0.02, 'Preparing audio…');
    return tick().then(function () {
      x = decimate(toMono(chans), f);
      var sr2 = sr / f;
      dur = chans[0].length / sr;
      startHit = startLoud(x, sr2);
      progress(0.1, 'Finding the hits…');
      return tick().then(function () {
        var oc0 = onsetCurve(x, sr2);
        g = oc0.g; rate = oc0.rate;
        G = oc0;
        oc = coarse(oc0.o, rate);
      });
    }).then(function () { return tick(); }).then(function () {
      progress(0.35, 'Estimating the tempo…');
      var peaks = acfPeaks(oc.oc, oc.rate, 0, oc.oc.length, 115, 0.8);
      if (!peaks.length || meanG(g, rate, 0, dur) <= 0) { res.reason = 'No clear rhythm found.'; return res; }
      var T0 = peaks[0].bpm;
      res.roughBpm = T0;

      // --- local tempo in short windows, to find jumps ---
      var W = 8, H = 2, wins = [], gm = meanG(g, rate, 0, dur);
      for (var ws = 0; ws + W <= dur + 1e-6; ws += H) {
        var cands = acfPeaks(oc.oc, oc.rate, Math.floor(ws * oc.rate), Math.floor((ws + W) * oc.rate), T0, 0.45);
        var wm = meanG(g, rate, ws, ws + W);
        if (!cands.length || wm < 0.2 * gm) continue;
        var fit = fixOctave(g, rate, ws, ws + W, fitGrid(g, rate, ws, ws + W, cands[0].bpm, 0.03));
        var q = wm > 0 ? fit.s / wm : 0;
        wins.push({ c: ws + W / 2, a: ws, b: ws + W, bpm: fit.bpm, q: q });
      }
      progress(0.6, 'Looking for tempo changes…');
      var valid = wins.filter(function (w) { return w.q >= 1.5; });
      var segs = segment(valid);
      if (!segs.length) {                                       // no usable windows: fall back to a global fit
        segs = [{ first: 0, last: 0, bpm: T0, cFirst: 0, cLast: dur }];
      }

      // --- polish: first segment gets a free grid, later ones are anchored on the boundary beat ---
      var firstEnd = segs.length > 1 ? segs[0].cLast + W / 2 : dur;
      var s0a = 0, s0b = Math.min(dur, firstEnd);
      var fitA = fitRun(g, rate, s0a, s0b, segs[0].bpm);
      var chain = [{ bpm: fitA.bpm, phase: fitA.phase, start: null, score: fitA.s, t0: s0a, t1: s0b }];
      var changes = [];
      for (var si = 1; si < segs.length; si++) {
        var prev = chain[si - 1], A = prev;
        var lo = segs[si - 1].cLast - 1, hi = segs[si].cFirst + 1;
        var segEnd = si + 1 < segs.length ? segs[si].cLast + W / 2 : dur;
        var Bbpm = segs[si].bpm;
        var Ba = fitGrid(g, rate, segs[si].cFirst, Math.max(segs[si].cLast, segs[si].cFirst + 3), Bbpm, 0.015);
        Bbpm = Ba.bpm;
        var PA = 60 / A.bpm, PB = 60 / Bbpm, bestTb = null, bestScore = -1;
        var kStart = Math.ceil((lo - A.phase) / PA);
        for (var tb = A.phase + kStart * PA; tb <= hi; tb += PA) {
          if (si > 1 && tb <= chain[si - 1].start + 4 * PA) continue;
          var left = scoreGrid(g, rate, A.bpm, A.phase, Math.max(si > 1 ? chain[si - 1].start : 0, tb - 6), tb);
          var right = scoreGrid(g, rate, Bbpm, tb, tb, Math.min(dur, tb + 6));
          var sc = left + right;
          if (sc > bestScore) { bestScore = sc; bestTb = tb; }
        }
        if (bestTb === null) continue;
        // re-polish the new tempo with the grid anchored on the boundary
        var Bfit = fitAnchored(g, rate, bestTb, Math.min(dur, segEnd), Bbpm, 0.004);
        var rightScore = Bfit.s;
        var contScore = scoreGrid(g, rate, A.bpm, A.phase, bestTb, Math.min(dur, bestTb + 6));
        var ratio = contScore > 0 ? rightScore / contScore : 99;
        if (ratio < 1.25) { chain[si - 1].t1 = Math.min(dur, segEnd); chain.length = si; segs.splice(si, 1); si--; continue; }
        chain.push({ bpm: Bfit.bpm, phase: bestTb % (60 / Bfit.bpm), start: bestTb, score: Bfit.s, t0: bestTb, t1: Math.min(dur, segEnd) });
        changes.push({ time: bestTb, from: A.bpm, to: Bfit.bpm, strength: ratio });
      }
      progress(0.9, 'Placing the first beat…');

      // --- first beat: first grid beat of segment 1 that has a real hit on it ---
      var P1 = 60 / chain[0].bpm, ph1 = chain[0].phase;
      var tEnd = chain.length > 1 ? chain[1].start : dur, beats = [], k;
      for (k = -1; ph1 + k * P1 < tEnd; k++) beats.push({ t: ph1 + k * P1, s: val(g, rate, ph1 + k * P1) });
      var p75 = percentile(beats.filter(function (b) { return b.t >= 0; }).map(function (b) { return b.s; }), 0.75);
      var thr = 0.35 * p75, first = null;
      for (k = 0; k < beats.length; k++) {
        if (beats[k].t < -0.02) continue;
        var ok1 = beats[k].s >= thr || (startHit && beats[k].t < 0.06);   // a hit exactly at 0 cannot be seen
        var ok2 = (beats[k + 1] && beats[k + 1].s >= thr) || (beats[k + 2] && beats[k + 2].s >= thr);
        if (ok1 && ok2) { first = beats[k].t; break; }
      }
      if (first === null) first = beats.filter(function (b) { return b.t >= -0.02; })[0].t;

      // confidence of the main tempo: how much stronger the hits on the grid are than average
      var wholeMean = meanG(g, rate, chain[0].t0, chain[0].t1);
      var ratioMain = wholeMean > 0 ? chain[0].score / wholeMean : 0;

      res.ok = true;
      res.duration = dur;
      res.firstBeat = first;
      res.segments = chain.map(function (c, i) {
        return { start: i === 0 ? first : c.start, bpm: c.bpm, snapped: snapBpm(c.bpm) };
      });
      res.changes = changes;
      res.ratio = ratioMain;
      res.confidence = ratioMain >= 2.5 ? 'high' : ratioMain >= 1.7 ? 'medium' : 'low';
      progress(1, 'Done');
      return res;
    });
  }

  // fit on a long stretch: first on its most active 25 s, then widen
  function fitRun(g, rate, t0, t1, center) {
    var span = t1 - t0;
    if (span <= 32) return fitGrid(g, rate, t0, t1, center, 0.03);
    var bestS = -1, bs = t0;
    for (var s = t0; s + 25 <= t1; s += 5) { var m = meanG(g, rate, s, s + 25); if (m > bestS) { bestS = m; bs = s; } }
    var a = fitGrid(g, rate, bs, bs + 25, center, 0.03);
    return fitGrid(g, rate, t0, t1, a.bpm, 0.0025);
  }

  // Groups consecutive windows with (nearly) the same tempo; a new tempo must hold for >= 3 windows.
  function segment(wins) {
    var segs = [], cur = null, pending = [];
    function med(arr) { var a = arr.map(function (w) { return w.bpm; }).sort(function (p, q) { return p - q; }); return a[a.length >> 1]; }
    function close(seg) {
      seg.bpm = med(seg.w);
      seg.cFirst = seg.w[0].c; seg.cLast = seg.w[seg.w.length - 1].c;
      return seg;
    }
    wins.forEach(function (w) {
      if (!cur) { cur = { w: [w] }; return; }
      var m = med(cur.w.slice(-5));
      if (Math.abs(w.bpm - m) / m <= 0.015) { cur.w.push(w); pending = []; return; }
      pending.push(w);
      var pm = med(pending), tight = pending.every(function (p) { return Math.abs(p.bpm - pm) / pm <= 0.01; });
      if (!tight) { pending = [w]; return; }
      if (pending.length >= 3) { segs.push(close(cur)); cur = { w: pending.slice() }; pending = []; }
    });
    if (cur) {
      if (pending.length >= 3) { segs.push(close(cur)); cur = { w: pending.slice() }; }
      segs.push(close(cur));
    }
    return segs;
  }

  // ---------- turning a result into sections ----------
  // opts: { num, den, mult (octave: 0.5/1/2), scale (typed BPM / shown BPM), shift (beats), firstMs (override), accept: [bool per change] }
  function buildSections(result, opts) {
    var mult = opts.mult || 1, scale = opts.scale || 1, barBeats = opts.num * 4 / opts.den;
    var acc = opts.accept || [];
    var segs = [];                                             // merge segments whose change was rejected
    result.segments.forEach(function (s, i) {
      if (i > 0 && acc[i - 1] === false) return;
      segs.push({ start: s.start, bpm: snapBpm(s.bpm * mult * scale), rawBpm: s.bpm * mult * scale, idx: i });
    });
    var P0 = 60 / segs[0].bpm;
    var first = opts.firstMs !== undefined && opts.firstMs !== null ? opts.firstMs / 1000 : result.firstBeat + (opts.shift || 0) * P0;
    segs[0].start = first;
    var out = [], infos = [], prevNominalEnd = 0, i;
    for (i = 0; i < segs.length; i++) {
      var s = segs[i], barSec = barBeats * 60 / s.bpm;
      var bars, sec = { bpm: s.bpm, num: opts.num, den: opts.den, bars: 8, toEnd: false, offsetSec: 0 };
      if (i === 0) {
        sec.offsetSec = s.start;
      } else {
        sec.offsetSec = s.start - prevNominalEnd;
      }
      if (i + 1 < segs.length) {
        bars = Math.max(1, Math.round((segs[i + 1].start - s.start) / barSec));
        sec.bars = bars;
      } else {
        sec.toEnd = true; bars = 0;
      }
      out.push(sec);
      if (i > 0) {
        var prev = segs[i - 1], prevBarSec = barBeats * 60 / prev.bpm;
        var beatsIn = (s.start - segsStart(out, i - 1)) / (60 / prev.bpm);
        var rem = ((beatsIn % barBeats) + barBeats) % barBeats;
        var onBar = Math.min(rem, barBeats - rem) < 0.12;
        var barsSoFar = 0; for (var q = 0; q < i; q++) barsSoFar += out[q].bars;
        infos.push({ bar: barsSoFar + 1, time: s.start, from: prev.bpm, to: s.bpm, onBar: onBar, beat: Math.round(rem) + 1, index: s.idx - 1 });
      }
      prevNominalEnd = s.start + bars * barSec;
    }
    return { sections: out, changes: infos, firstBeat: first };
  }
  function segsStart(out, i) {                                 // real start time of section i given the built list
    var t = 0, j;
    for (j = 0; j <= i; j++) {
      var barBeats = out[j].num * 4 / out[j].den, barSec = barBeats * 60 / out[j].bpm;
      t = (j === 0 ? 0 : t) + out[j].offsetSec;
      if (j < i) t += out[j].bars * barSec;
    }
    return t;
  }

  CT.tempo = {
    analyzeSamples: analyzeSamples,
    analyze: function (audioBuffer, onProgress) {
      var chans = [];
      for (var c = 0; c < audioBuffer.numberOfChannels; c++) chans.push(audioBuffer.getChannelData(c));
      return analyzeSamples(chans, audioBuffer.sampleRate, onProgress);
    },
    buildSections: buildSections,
    snapBpm: snapBpm
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CT.tempo;
})(typeof window !== 'undefined' ? window : globalThis);
