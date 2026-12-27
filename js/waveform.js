/* Waveform view: min/max peaks of the song, drawn on a canvas together with the click grid,
 * section markers and the playhead. Zoomable and scrollable. */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};
  var BIN = 64;   // samples per peak bin

  var W = CT.wave = { pps: 60, follow: true, onSeek: null };
  var scroll, spacer, canvas;
  var MAIN_H = 170;                                  // backing-track lanes are a quarter of the main height
  W.mainH = 0;                                       // 0 = default height; performance mode sets a bigger one
  var LANE_COLORS = ['#58b36a', '#c97bd1', '#e0a43a', '#4fb8c9'];

  // Peaks for samples of channel c in bins [b0, b1) (c = 0 writes, later channels widen what is there).
  function peaksRange(buf, c, b0, b1, mins, maxs) {
    var len = buf.length, d = buf.getChannelData(c);
    for (var b = b0; b < b1; b++) {
      var s = b * BIN, e = Math.min(len, s + BIN);
      var mn = d[s], mx = d[s];
      for (var i = s + 1; i < e; i++) { var v = d[i]; if (v < mn) mn = v; else if (v > mx) mx = v; }
      if (c === 0) { mins[b] = mn; maxs[b] = mx; }
      else { if (mn < mins[b]) mins[b] = mn; if (mx > maxs[b]) maxs[b] = mx; }
    }
  }
  W.computePeaks = function (buf) {
    var nb = Math.ceil(buf.length / BIN);
    var mins = new Float32Array(nb), maxs = new Float32Array(nb);
    for (var c = 0; c < buf.numberOfChannels; c++) peaksRange(buf, c, 0, nb, mins, maxs);
    return { mins: mins, maxs: maxs, bin: BIN, sr: buf.sampleRate, nb: nb };
  };
  // Same result, worked out in small slices so a song that is playing is not disturbed (used when a song is prepared in advance).
  W.computePeaksAsync = function (buf) {
    var nb = Math.ceil(buf.length / BIN), mins = new Float32Array(nb), maxs = new Float32Array(nb), SLICE = 4096;
    return new Promise(function (resolve) {
      var c = 0, b = 0;
      (function step() {
        var to = Math.min(nb, b + SLICE);
        peaksRange(buf, c, b, to, mins, maxs);
        b = to;
        if (b >= nb) { c++; b = 0; }
        if (c < buf.numberOfChannels) { setTimeout(step, 0); return; }
        resolve({ mins: mins, maxs: maxs, bin: BIN, sr: buf.sampleRate, nb: nb });
      })();
    });
  };

  W.init = function (scrollEl, spacerEl, canvasEl) {
    scroll = scrollEl; spacer = spacerEl; canvas = canvasEl;
    scroll.addEventListener('scroll', function () { W.draw(); });
    root.addEventListener('resize', function () { W.refresh(); });
    if (root.ResizeObserver) new ResizeObserver(function () { W.refresh(); }).observe(scroll);

    // the two trim markers can be dragged; anything else moves the playhead
    function timeAt(e) { var r = canvas.getBoundingClientRect(); return W.origin() + (scroll.scrollLeft + (e.clientX - r.left)) / W.pps; }
    function handleAt(e) {
      var A = CT.audio;
      if (!A || !A.song || !W.onTrim) return null;
      var r = canvas.getBoundingClientRect(), x = e.clientX - r.left, best = null, bd = 7;
      [['start', A.trimStart()], ['end', A.trimEnd()]].forEach(function (h) {
        var hx = (h[1] - W.origin()) * W.pps - scroll.scrollLeft;
        if (h[0] === 'start' && h[1] <= 0) return;
        var d = Math.abs(x - hx); if (d <= bd) { bd = d; best = h[0]; }
      });
      return best;
    }
    var dragging = null;
    canvas.addEventListener('mousemove', function (e) { if (!dragging) canvas.style.cursor = handleAt(e) ? 'ew-resize' : ''; });
    canvas.addEventListener('mousedown', function (e) {
      var h = handleAt(e);
      if (h) {
        dragging = h; e.preventDefault();
        var move = function (ev) { W.onTrim(h, timeAt(ev), false); };
        var up = function (ev) { root.removeEventListener('mousemove', move); root.removeEventListener('mouseup', up); dragging = null; W.onTrim(h, timeAt(ev), true); };
        root.addEventListener('mousemove', move); root.addEventListener('mouseup', up);
        return;
      }
      if (W.onSeek) W.onSeek(timeAt(e));
    });
    scroll.addEventListener('wheel', function (e) {
      if (!e.ctrlKey) return;
      e.preventDefault();
      var r = canvas.getBoundingClientRect();
      W.zoomBy(e.deltaY < 0 ? 1.25 : 0.8, e.clientX - r.left);
    }, { passive: false });
  };

  // Song time at the left edge of the scrollable area (negative when there is a count-in).
  W.origin = function () { return -CT.state.tl.lead; };

  W.spanEnd = function () {
    var tl = CT.state.tl;
    var end = CT.audio.endTime();
    if (tl.ends.length) end = Math.max(end, tl.ends[tl.ends.length - 1]);
    return Math.max(end, 5);
  };

  W.refresh = function () {
    if (!canvas) return;
    spacer.style.width = Math.ceil((W.spanEnd() - W.origin() + 1) * W.pps) + 'px';
    W.draw();
  };

  W.setZoom = function (pps, anchorX) {
    pps = Math.min(1200, Math.max(2, pps));
    var w = canvas.clientWidth;
    if (anchorX === undefined) anchorX = w / 2;
    var anchorT = W.origin() + (scroll.scrollLeft + anchorX) / W.pps;
    W.pps = pps;
    spacer.style.width = Math.ceil((W.spanEnd() - W.origin() + 1) * W.pps) + 'px';
    scroll.scrollLeft = (anchorT - W.origin()) * W.pps - anchorX;
    W.draw();
  };
  W.zoomBy = function (f, anchorX) { W.setZoom(W.pps * f, anchorX); };
  W.fit = function () {
    var span = W.spanEnd() - W.origin() + 1;
    W.setZoom((canvas.clientWidth - 8) / span, 0);
    scroll.scrollLeft = 0;
  };

  // Keep the playhead on screen while playing.
  W.followPlayhead = function (pos) {
    if (!W.follow) return;
    var w = canvas.clientWidth;
    var cx = (pos - W.origin()) * W.pps;
    if (cx - scroll.scrollLeft > w * 0.9 || cx < scroll.scrollLeft) scroll.scrollLeft = Math.max(0, cx - w * 0.1);
  };

  function rulerStep() {
    var steps = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
    for (var i = 0; i < steps.length; i++) if (steps[i] * W.pps >= 80) return steps[i];
    return 600;
  }
  function label(t) {
    var neg = t < 0; t = Math.abs(t);
    var m = Math.floor(t / 60), s = t - m * 60;
    var str = m + ':' + (s < 10 ? '0' : '') + (s % 1 === 0 ? s.toFixed(0) : s.toFixed(2).replace(/0+$/, ''));
    return (neg ? '-' : '') + str;
  }

  W.draw = function () {
    if (!canvas || !CT.state || !CT.state.tl) return;
    var A = CT.audio, tl = CT.state.tl, S = CT.state;
    var dpr = root.devicePixelRatio || 1;
    var nLanes = S.project && S.project.tracks ? S.project.tracks.length : 0;
    var MH = W.mainH || MAIN_H, LANE_H = Math.round(MH / 4);
    var chs = S.project && S.project.chords || [], CH_H = chs.length ? 34 : 0;
    var wantH = (MH + nLanes * LANE_H + CH_H) + 'px';
    if (canvas.style.height !== wantH) canvas.style.height = wantH;
    var w = canvas.clientWidth, h = canvas.clientHeight, mh = MH;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    var g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.globalAlpha = 1;
    g.fillStyle = '#101216'; g.fillRect(0, 0, w, h);

    var pps = W.pps, origin = W.origin(), x0 = scroll.scrollLeft;
    var tA = origin + x0 / pps, tB = tA + w / pps;
    function X(t) { return (t - origin) * pps - x0; }
    var RULER = 36, top = RULER + 2, mid = top + (mh - top) / 2, half = (mh - top) / 2 - 3;

    // selected section tint
    var sel = S.sel;
    if (sel < tl.starts.length) {
      var a = tl.starts[sel], b = tl.ends[sel];
      if (sel + 1 < tl.starts.length) b = Math.min(b, tl.starts[sel + 1]);
      g.fillStyle = 'rgba(255,210,61,0.07)';
      g.fillRect(X(a), RULER, X(b) - X(a), h - RULER);
    }

    // area before the song starts (count-in)
    if (tA < 0) { g.fillStyle = 'rgba(255,255,255,0.04)'; g.fillRect(0, RULER, Math.min(w, X(0)), mh - RULER); }

    // waveform
    g.fillStyle = '#3f86c9';
    if (A.song) {
      var P = A.song.peaks, dur = A.song.duration;
      for (var px = 0; px < w; px++) {
        var ta = tA + px / pps, tb = tA + (px + 1) / pps;
        if (tb < 0 || ta > dur) continue;
        var i0 = Math.max(0, Math.floor(ta * P.sr / P.bin)), i1 = Math.min(P.nb - 1, Math.floor(tb * P.sr / P.bin));
        var mn = 1, mx = -1;
        for (var i = i0; i <= i1; i++) { if (P.mins[i] < mn) mn = P.mins[i]; if (P.maxs[i] > mx) mx = P.maxs[i]; }
        if (mn > mx) continue;
        var y1 = mid - mx * half, y2 = mid - mn * half;
        g.fillRect(px, y1, 1, Math.max(1, y2 - y1));
      }
    } else {
      g.fillStyle = '#6b7380'; g.font = '13px system-ui, sans-serif'; g.textAlign = 'center';
      g.fillText('Load a song to see its waveform. The click grid is still drawn below.', w / 2, mid);
      g.textAlign = 'left';
    }

    // click grid
    var ev = tl.events;
    for (var j = CT.tl.lowerBound(ev, tA - 1); j < ev.length && ev[j].time <= tB + 1; j++) {
      var e = ev[j];
      var x = Math.round(X(e.time));
      if (x < -2 || x > w + 2) continue;
      var si = e.section < 0 ? 0 : e.section;
      var down = e.beat === 0;
      if (down ? tl.barSecs[si] * pps < 6 : tl.clickSecs[si] * pps < 6) continue;
      var col = e.kinds.indexOf('high') >= 0 ? '#f28a3a' : e.kinds.indexOf('medium') >= 0 ? '#e8d33a' : e.kinds.indexOf('low') >= 0 ? '#78c4e0' : '#666b75';
      g.globalAlpha = (e.countIn ? 0.45 : 1) * (down ? 0.95 : 0.55);
      g.fillStyle = col;
      g.fillRect(x, top, down ? 2 : 1, mh - top);
      if (nLanes) { g.globalAlpha = down ? 0.28 : 0.12; g.fillRect(x, mh, down ? 2 : 1, h - mh); }
    }
    g.globalAlpha = 1;

    // backing-track lanes (same time scale, zoom and scroll as the main waveform)
    for (var li = 0; li < nLanes; li++) {
      var ts = S.project.tracks[li], tr = A.tracks[li], y0 = mh + li * LANE_H;
      g.fillStyle = li % 2 ? '#13161b' : '#0f1115'; g.fillRect(0, y0, w, LANE_H);
      if (tA < ts.offsetSec) { g.fillStyle = 'rgba(255,255,255,0.03)'; g.fillRect(0, y0, Math.max(0, Math.min(w, X(ts.offsetSec))), LANE_H); }
      g.fillStyle = '#2a2e37'; g.fillRect(0, y0, w, 1);
      var lmid = y0 + LANE_H / 2, lhalf = LANE_H / 2 - 5;
      g.fillStyle = LANE_COLORS[li % LANE_COLORS.length];
      g.globalAlpha = ts.mute ? 0.3 : 0.9;
      if (tr && tr.peaks) {
        var TP = tr.peaks, tdur = tr.duration, toff = ts.offsetSec || 0;
        for (var lx = 0; lx < w; lx++) {
          var la = tA + lx / pps - toff, lb = tA + (lx + 1) / pps - toff;
          if (lb < 0 || la > tdur) continue;
          var j0 = Math.max(0, Math.floor(la * TP.sr / TP.bin)), j1 = Math.min(TP.nb - 1, Math.floor(lb * TP.sr / TP.bin));
          var lmn = 1, lmx = -1;
          for (var jj = j0; jj <= j1; jj++) { if (TP.mins[jj] < lmn) lmn = TP.mins[jj]; if (TP.maxs[jj] > lmx) lmx = TP.maxs[jj]; }
          if (lmn > lmx) continue;
          g.fillRect(lx, lmid - lmx * lhalf, 1, Math.max(1, (lmx - lmn) * lhalf));
        }
      }
      g.globalAlpha = 1;
      g.font = '11px system-ui, sans-serif'; g.textAlign = 'left'; g.textBaseline = 'middle';
      var ltxt = (li + 1) + '. ' + ts.name + (tr ? '' : '  (audio not loaded)') + (ts.offsetSec ? '  ·  offset ' + Math.round(ts.offsetSec * 1000) + ' ms' : '') + (ts.mute ? '  ·  muted' : '');
      var lw = g.measureText(ltxt).width + 10;
      g.fillStyle = 'rgba(16,18,22,0.78)'; g.fillRect(2, y0 + 3, lw, 15);
      g.fillStyle = LANE_COLORS[li % LANE_COLORS.length]; g.fillText(ltxt, 7, y0 + 11);
    }

    // ruler
    g.fillStyle = '#1b1e24'; g.fillRect(0, 0, w, RULER);
    g.font = '11px system-ui, sans-serif'; g.textAlign = 'left'; g.textBaseline = 'middle';
    var step = rulerStep();
    for (var t = Math.ceil(tA / step) * step; t <= tB; t += step) {
      var tx = Math.round(X(t));
      g.fillStyle = '#4a505c'; g.fillRect(tx, 0, 1, 6);
      g.fillStyle = '#8b93a1'; g.fillText(label(t), tx + 3, 11);
    }

    // section markers
    for (var k = 0; k < tl.starts.length; k++) {
      var sx = Math.round(X(tl.starts[k]));
      if (sx < -200 || sx > w) continue;
      var s = S.project.sections[k];
      if (!s) continue;
      g.fillStyle = k === sel ? '#ffd23d' : '#e8eaed';
      g.fillRect(sx, 0, 2, mh);
      if (nLanes) { g.globalAlpha = 0.35; g.fillRect(sx, mh, 1, h - mh); g.globalAlpha = 1; }
      var txt = 'S' + (k + 1) + '  ' + (Math.round(s.bpm * 100) / 100) + ' BPM  ' + s.num + '/' + s.den;
      var tw = g.measureText(txt).width + 8;
      g.fillStyle = k === sel ? '#ffd23d' : '#2e333d';
      g.fillRect(sx + 2, 19, tw, 15);
      g.fillStyle = k === sel ? '#111' : '#e8eaed';
      g.fillText(txt, sx + 6, 27);
    }

    // chord lane (below the backing tracks)
    if (CH_H) {
      g.save(); var cy0 = mh + nLanes * LANE_H, semi = Math.round(A.pitch || 0), tr2 = CT.chords && CT.chords.transpose;
      g.fillStyle = '#0c0e12'; g.fillRect(0, cy0, w, CH_H);
      g.font = 'bold 13px system-ui, sans-serif';
      for (var hi = 0; hi < chs.length; hi++) {
        var c0 = chs[hi], t0 = CT.tl.chordTime(tl, S.project, c0.bar, c0.beat);
        if (t0 === null || t0 === undefined || !isFinite(t0)) continue;
        var nx = chs[hi + 1], t1 = nx ? CT.tl.chordTime(tl, S.project, nx.bar, nx.beat) : (tl.lastTime || t0 + 4);
        var bx0 = Math.round(X(t0)), bx1 = Math.round(X(t1));
        if (bx1 < 0 || bx0 > w) continue;
        var bw = Math.max(2, bx1 - bx0 - 2);
        g.fillStyle = '#6b5a14'; g.fillRect(bx0 + 1, cy0 + 4, bw, CH_H - 8);
        g.fillStyle = '#ffd23d'; g.fillRect(bx0 + 1, cy0 + 4, 2, CH_H - 8);
        g.save(); g.beginPath(); g.rect(bx0 + 1, cy0 + 4, bw, CH_H - 8); g.clip();
        g.fillStyle = '#fff4c2'; g.fillText(tr2 ? tr2(c0.name, semi) : c0.name, bx0 + 7, cy0 + CH_H / 2);
        g.restore();
      }
            g.restore();
    }

    // voice cue flags
    var cues = S.project.cues || [];
    g.setLineDash([4, 3]);
    for (var ci = 0; ci < cues.length; ci++) {
      var ct = CT.tl.barStart(tl, cues[ci].bar);
      if (ct === null) continue;
      var cx = Math.round(X(ct));
      if (cx < -300 || cx > w) continue;
      g.strokeStyle = '#4fd1c5'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(cx + 0.5, 36); g.lineTo(cx + 0.5, mh); g.stroke();
      var ctxt = '🎤 ' + (cues[ci].label || '(no label)');
      var cw = g.measureText(ctxt).width + 8;
      g.fillStyle = '#1d5f59'; g.fillRect(cx + 1, mh - 18, cw, 16);
      g.fillStyle = '#d7fffb'; g.fillText(ctxt, cx + 5, mh - 10);
    }
    g.setLineDash([]);

    // skipped parts: dimmed and hatched
    (tl.cuts || []).forEach(function (c) {
      var x0 = X(c.s), x1 = X(c.e);
      if (x1 < 0 || x0 > w) return;
      var cx0 = Math.max(0, x0), cx1 = Math.min(w, x1);
      // the main waveform is always dimmed; a backing lane only when that track skips this part too
      var regions = [[RULER, mh - RULER]];
      for (var rl = 0; rl < nLanes; rl++) {
        var rid = S.project.tracks[rl] && S.project.tracks[rl].id;
        if (c.tracks.indexOf(rid) >= 0) regions.push([mh + rl * LANE_H, LANE_H]);
      }
      g.fillStyle = 'rgba(8,9,12,0.72)';
      regions.forEach(function (rg) { g.fillRect(cx0, rg[0], cx1 - cx0, rg[1]); });
      g.save(); g.beginPath(); regions.forEach(function (rg) { g.rect(cx0, rg[0], cx1 - cx0, rg[1]); }); g.clip();
      g.strokeStyle = 'rgba(235,87,87,0.30)'; g.lineWidth = 1; g.beginPath();
      for (var hx = Math.floor(cx0 / 12) * 12 - h; hx < cx1 + 12; hx += 12) { g.moveTo(hx, h); g.lineTo(hx + h, 0); }
      g.stroke(); g.restore();
      g.fillStyle = '#eb5757'; regions.forEach(function (rg) { g.fillRect(Math.round(x0) - 1, rg[0], 2, rg[1]); g.fillRect(Math.round(x1) - 1, rg[0], 2, rg[1]); });
      if (x1 - x0 > 60) {
        g.font = '11px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#ffb3b3';
        g.fillText('skipped', (cx0 + cx1) / 2, mh - 20);
      }
    });

    // trimmed-away parts (dimmed) and the two trim markers
    if (A.song) {
      var T0 = A.trimStart(), T1 = A.trimEnd(), bp = A.beginPos();
      g.fillStyle = 'rgba(8,9,12,0.62)';
      if (T0 > 0) { var sx0 = X(Math.max(0, bp)), sx1 = X(T0); if (sx1 > 0 && sx0 < w) g.fillRect(Math.max(0, sx0), RULER, Math.min(w, sx1) - Math.max(0, sx0), h - RULER); }
      if (T1 < A.song.duration - 1e-6) { var ex0 = X(T1), ex1 = X(Math.max(A.song.duration, tl.lastTime + 1)); if (ex1 > 0 && ex0 < w) g.fillRect(Math.max(0, ex0), RULER, w - Math.max(0, ex0), h - RULER); }
      g.font = '11px system-ui, sans-serif'; g.textBaseline = 'middle';
      [['start', T0, T0 > 0], ['end', T1, T1 < A.song.duration - 1e-6]].forEach(function (m) {
        if (!m[2]) return;
        var mx = Math.round(X(m[1]));
        if (mx < -80 || mx > w + 80) return;
        g.fillStyle = '#ff9f43'; g.fillRect(mx - 1, RULER, 3, h - RULER);
        var lab = m[0] === 'start' ? 'trim start ▸' : '◂ trim end';
        var lw2 = g.measureText(lab).width + 10, lx2 = m[0] === 'start' ? mx + 3 : mx - 3 - lw2;
        g.fillStyle = '#ff9f43'; g.fillRect(lx2, mh - 36, lw2, 15);
        g.fillStyle = '#1a1206'; g.textAlign = 'left'; g.fillText(lab, lx2 + 5, mh - 28);
      });
    }

    // playhead
    var pos = A.playing ? A.currentPos() : A.playhead;
    var px2 = Math.round(X(pos));
    if (px2 >= -2 && px2 <= w + 2) {
      g.fillStyle = '#ff4d4d'; g.fillRect(px2, 0, 2, h);
      g.beginPath(); g.moveTo(px2 - 5, 0); g.lineTo(px2 + 7, 0); g.lineTo(px2 + 1, 8); g.closePath(); g.fill();
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
