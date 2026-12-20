/* Waveform view: min/max peaks of the song, drawn on a canvas together with the click grid,
 * section markers and the playhead. Zoomable and scrollable. */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};
  var BIN = 64;   // samples per peak bin

  var W = CT.wave = { pps: 60, follow: true, onSeek: null };
  var scroll, spacer, canvas;

  W.computePeaks = function (buf) {
    var len = buf.length, nb = Math.ceil(len / BIN);
    var mins = new Float32Array(nb), maxs = new Float32Array(nb);
    for (var c = 0; c < buf.numberOfChannels; c++) {
      var d = buf.getChannelData(c);
      for (var b = 0; b < nb; b++) {
        var s = b * BIN, e = Math.min(len, s + BIN);
        var mn = d[s], mx = d[s];
        for (var i = s + 1; i < e; i++) { var v = d[i]; if (v < mn) mn = v; else if (v > mx) mx = v; }
        if (c === 0) { mins[b] = mn; maxs[b] = mx; }
        else { if (mn < mins[b]) mins[b] = mn; if (mx > maxs[b]) maxs[b] = mx; }
      }
    }
    return { mins: mins, maxs: maxs, bin: BIN, sr: buf.sampleRate, nb: nb };
  };

  W.init = function (scrollEl, spacerEl, canvasEl) {
    scroll = scrollEl; spacer = spacerEl; canvas = canvasEl;
    scroll.addEventListener('scroll', function () { W.draw(); });
    root.addEventListener('resize', function () { W.refresh(); });
    if (root.ResizeObserver) new ResizeObserver(function () { W.refresh(); }).observe(scroll);

    canvas.addEventListener('mousedown', function (e) {
      var r = canvas.getBoundingClientRect();
      var t = W.origin() + (scroll.scrollLeft + (e.clientX - r.left)) / W.pps;
      if (W.onSeek) W.onSeek(t);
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
    var w = canvas.clientWidth, h = canvas.clientHeight;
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
    var RULER = 36, top = RULER + 2, mid = top + (h - top) / 2, half = (h - top) / 2 - 3;

    // selected section tint
    var sel = S.sel;
    if (sel < tl.starts.length) {
      var a = tl.starts[sel], b = tl.ends[sel];
      if (sel + 1 < tl.starts.length) b = Math.min(b, tl.starts[sel + 1]);
      g.fillStyle = 'rgba(255,210,61,0.07)';
      g.fillRect(X(a), RULER, X(b) - X(a), h - RULER);
    }

    // area before the song starts (count-in)
    if (tA < 0) { g.fillStyle = 'rgba(255,255,255,0.04)'; g.fillRect(0, RULER, Math.min(w, X(0)), h - RULER); }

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
      g.fillRect(x, top, down ? 2 : 1, h - top);
    }
    g.globalAlpha = 1;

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
      g.fillStyle = k === sel ? '#ffd23d' : '#e8eaed';
      g.fillRect(sx, 0, 2, h);
      var txt = 'S' + (k + 1) + '  ' + (Math.round(s.bpm * 100) / 100) + ' BPM  ' + s.num + '/' + s.den;
      var tw = g.measureText(txt).width + 8;
      g.fillStyle = k === sel ? '#ffd23d' : '#2e333d';
      g.fillRect(sx + 2, 19, tw, 15);
      g.fillStyle = k === sel ? '#111' : '#e8eaed';
      g.fillText(txt, sx + 6, 27);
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
      g.beginPath(); g.moveTo(cx + 0.5, 36); g.lineTo(cx + 0.5, h); g.stroke();
      var ctxt = '🎤 ' + (cues[ci].label || '(no label)');
      var cw = g.measureText(ctxt).width + 8;
      g.fillStyle = '#1d5f59'; g.fillRect(cx + 1, h - 18, cw, 16);
      g.fillStyle = '#d7fffb'; g.fillText(ctxt, cx + 5, h - 10);
    }
    g.setLineDash([]);

    // playhead
    var pos = A.playing ? A.currentPos() : A.playhead;
    var px2 = Math.round(X(pos));
    if (px2 >= -2 && px2 <= w + 2) {
      g.fillStyle = '#ff4d4d'; g.fillRect(px2, 0, 2, h);
      g.beginPath(); g.moveTo(px2 - 5, 0); g.lineTo(px2 + 7, 0); g.lineTo(px2 + 1, 8); g.closePath(); g.fill();
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
