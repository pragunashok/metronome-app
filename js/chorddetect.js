/* Chord detection: makes a first draft of the chords from the audio of the song and/or the backing tracks (stems).
 * Method: pitch-class energy ("chroma") of each selected source, summed per beat of the click-track grid, matched against
 * chord shapes, nudged towards the chords of the song's key and the bass notes, then smoothed over time (Viterbi) so the
 * chord only changes when the evidence is clear. The result is written into the Edit chords box as a draft to correct. */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {}, A = CT.audio, TL = CT.tl, S = CT.state;
  var $ = function (id) { return document.getElementById(id); };
  var SH = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], FL = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  var FLAT_KEYS_MAJ = { 5: 1, 10: 1, 3: 1, 8: 1, 1: 1, 6: 1 };            // F Bb Eb Ab Db Gb
  var SHAPES = {
    maj: { suf: '', w: { 0: 1, 4: 0.85, 7: 0.75 }, extra: 0 },
    min: { suf: 'm', w: { 0: 1, 3: 0.85, 7: 0.75 }, extra: 0 },
    dom7: { suf: '7', w: { 0: 1, 4: 0.85, 7: 0.75, 10: 0.6 }, extra: 1 },
    min7: { suf: 'm7', w: { 0: 1, 3: 0.85, 7: 0.75, 10: 0.6 }, extra: 1 }
  };
  var MAJP = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88], MINP = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  var PEN = [3.5, 2.5, 1.7, 1.1, 0.7];
  var N = 16384, HOP = 2048, LO = 50, HI = 2100;

  // ---------- FFT ----------
  var fft = (function () {
    var rev = new Uint32Array(N), cos = new Float64Array(N / 2), sin = new Float64Array(N / 2), bits = Math.log2(N), win = new Float64Array(N);
    for (var i = 0; i < N; i++) { var r = 0; for (var b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r; win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)); }
    for (var k = 0; k < N / 2; k++) { cos[k] = Math.cos(2 * Math.PI * k / N); sin[k] = -Math.sin(2 * Math.PI * k / N); }
    return function (x, off, re, im) {
      for (var i = 0; i < N; i++) { var j = rev[i], p = off + i; re[j] = p >= 0 && p < x.length ? x[p] * win[i] : 0; im[j] = 0; }
      for (var size = 2; size <= N; size <<= 1) {
        var half = size >> 1, step = N / size;
        for (var s = 0; s < N; s += size) {
          for (var q = 0, t = 0; q < half; q++, t += step) {
            var a = s + q, c = a + half, tr = re[c] * cos[t] - im[c] * sin[t], ti = re[c] * sin[t] + im[c] * cos[t];
            re[c] = re[a] - tr; im[c] = im[a] - ti; re[a] += tr; im[a] += ti;
          }
        }
      }
    };
  })();

  function mono(buf) {
    var n = buf.length, ch = buf.numberOfChannels, out = new Float32Array(n), c, i;
    for (c = 0; c < ch; c++) { var d = buf.getChannelData(c); for (i = 0; i < n; i++) out[i] += d[i] / ch; }
    return out;
  }
  // Chroma of every frame of one buffer: { times (centre of each frame, s), chroma (frames x 12, compressed) }
  function frames(buf, onTick) {
    var x = mono(buf), sr = buf.sampleRate, nf = Math.max(0, Math.floor(x.length / HOP)), re = new Float64Array(N), im = new Float64Array(N);
    var bins = [], k;
    for (k = 1; k < N / 2; k++) { var f = k * sr / N; if (f < LO) continue; if (f > HI) break; bins.push([k, ((Math.round(69 + 12 * Math.log(f / 440) / Math.LN2) % 12) + 12) % 12]); }
    var chroma = new Float32Array(nf * 12), times = new Float64Array(nf), fi = 0;
    return new Promise(function (resolve) {
      function chunk() {
        var stop = Math.min(nf, fi + 150);
        for (; fi < stop; fi++) {
          var centre = fi * HOP + HOP / 2;
          fft(x, centre - N / 2, re, im);
          for (var b = 0; b < bins.length; b++) { var kk = bins[b][0]; chroma[fi * 12 + bins[b][1]] += Math.sqrt(Math.sqrt(re[kk] * re[kk] + im[kk] * im[kk])); }
          times[fi] = centre / sr;
        }
        if (onTick) onTick(fi / Math.max(1, nf));
        if (fi < nf) root.setTimeout(chunk, 0); else resolve({ times: times, chroma: chroma, n: nf });
      }
      chunk();
    });
  }

  // ---------- one source's chroma per beat cell ----------
  function cellsOf(fr, offset, cells) {
    var out = new Float32Array(cells.length * 12), en = new Float32Array(cells.length), j = 0, i, k;
    for (i = 0; i < cells.length; i++) {
      var t0 = cells[i].t0 - 0 + 0, t1 = cells[i].t1;
      while (j < fr.n && fr.times[j] + offset < t0) j++;
      var m = j, sum = 0;
      for (; m < fr.n && fr.times[m] + offset < t1; m++) for (k = 0; k < 12; k++) { out[i * 12 + k] += fr.chroma[m * 12 + k]; sum += fr.chroma[m * 12 + k]; }
      en[i] = sum;
    }
    return { chroma: out, energy: en };
  }
  function unit(v, o, n) { var s = 0, k; for (k = 0; k < n; k++) s += v[o + k] * v[o + k]; s = Math.sqrt(s); if (s > 0) for (k = 0; k < n; k++) v[o + k] /= s; return s; }
  function median(a) { var b = Array.prototype.slice.call(a).filter(function (x) { return x > 0; }).sort(function (p, q) { return p - q; }); return b.length ? b[b.length >> 1] : 0; }

  // ---------- key and chord vocabulary ----------
  function corr(a, b) { var ma = 0, mb = 0, i; for (i = 0; i < 12; i++) { ma += a[i]; mb += b[i]; } ma /= 12; mb /= 12; var n = 0, da = 0, db = 0; for (i = 0; i < 12; i++) { n += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) * (a[i] - ma); db += (b[i] - mb) * (b[i] - mb); } return n / (Math.sqrt(da * db) + 1e-12); }
  function detectKey(total) {
    var best = { r: 0, minor: false, s: -2 };
    for (var r = 0; r < 12; r++) for (var mi = 0; mi < 2; mi++) {
      var prof = mi ? MINP : MAJP, rot = new Array(12);
      for (var i = 0; i < 12; i++) rot[(i + r) % 12] = prof[i];
      var s = corr(total, rot); if (s > best.s) best = { r: r, minor: !!mi, s: s };
    }
    return best;
  }
  function keyAllowed(key) {      // map "root:shape-family" -> penalty
    var pen = {}, add = function (off, fam, p) { pen[((key.r + off) % 12) + ':' + fam] = p; };
    if (!key.minor) { [[0, 'maj'], [2, 'min'], [4, 'min'], [5, 'maj'], [7, 'maj'], [9, 'min']].forEach(function (x) { add(x[0], x[1], 0); }); [[10, 'maj'], [3, 'maj'], [8, 'maj'], [5, 'min']].forEach(function (x) { add(x[0], x[1], 0.03); }); }
    else { [[0, 'min'], [3, 'maj'], [5, 'min'], [7, 'min'], [8, 'maj'], [10, 'maj']].forEach(function (x) { add(x[0], x[1], 0); }); [[7, 'maj'], [5, 'maj']].forEach(function (x) { add(x[0], x[1], 0.03); }); }
    return pen;
  }
  function vocab(sevenths) {
    var v = [];
    for (var r = 0; r < 12; r++) Object.keys(SHAPES).forEach(function (k) {
      if (SHAPES[k].extra && !sevenths) return;
      var t = new Float64Array(12); Object.keys(SHAPES[k].w).forEach(function (o) { t[(r + +o) % 12] = SHAPES[k].w[o]; });
      var n = 0; for (var i = 0; i < 12; i++) n += t[i] * t[i]; n = Math.sqrt(n); for (i = 0; i < 12; i++) t[i] /= n;
      v.push({ r: r, shape: k, fam: k === 'maj' || k === 'dom7' ? 'maj' : 'min', t: t, extra: SHAPES[k].extra });
    });
    return v;
  }
  function chordName(c, flats) { return (flats ? FL : SH)[c.r] + SHAPES[c.shape].suf; }

  // ---------- the detection ----------
  // sources: [{ buf, offset (s the source starts later than the song), weight (0..1), bass (bool) }]
  function detect(opts, onProgress) {
    var tl = S.tl, project = S.project, total = TL.totalBars(tl), cells = [], g, b;
    for (g = 1; g <= total; g++) {
      var nb = TL.barBeatCount(tl, project, g), tEnd = g < total ? TL.chordTime(tl, project, g + 1, 1) : (tl.lastTime || 0);
      for (b = 1; b <= nb; b++) {
        var t0 = TL.chordTime(tl, project, g, b), t1 = b < nb ? TL.chordTime(tl, project, g, b + 1) : tEnd;
        cells.push({ bar: g, beat: b, t0: t0, t1: Math.max(t1, t0 + 0.05) });
      }
    }
    if (!cells.length) return Promise.reject(new Error('The song has no bars.'));
    var C = cells.length, main = new Float32Array(C * 12), bassv = new Float32Array(C * 12), hasBass = false, energy = new Float32Array(C), done = 0, chain = Promise.resolve();
    opts.sources.forEach(function (src, si) {
      chain = chain.then(function () {
        return frames(src.buf, function (p) { onProgress && onProgress((si + p) / opts.sources.length * 0.9, 'Listening to ' + src.name + '…'); });
      }).then(function (fr) {
        var cs = cellsOf(fr, src.offset || 0, cells), med = median(cs.energy), i, k;
        for (i = 0; i < C; i++) {
          unit(cs.chroma, i * 12, 12);
          for (k = 0; k < 12; k++) { main[i * 12 + k] += src.weight * cs.chroma[i * 12 + k]; if (src.bass) bassv[i * 12 + k] += cs.chroma[i * 12 + k]; }
          if (med > 0) energy[i] += src.weight * Math.min(3, cs.energy[i] / med);
        }
        if (src.bass) hasBass = true;
      });
    });
    return chain.then(function () {
      onProgress && onProgress(0.92, 'Choosing the chords…');
      var i, k, sumW = 0; opts.sources.forEach(function (s) { sumW += s.weight; });
      var tot = new Float64Array(12);
      for (i = 0; i < C; i++) for (k = 0; k < 12; k++) tot[k] += main[i * 12 + k];
      var key = detectKey(tot), pens = opts.inKey ? keyAllowed(key) : null, V = vocab(opts.sevenths), S_ = V.length;
      var flats = key.minor ? !!FLAT_KEYS_MAJ[(key.r + 3) % 12] : !!FLAT_KEYS_MAJ[key.r];
      var em = new Float64Array(C * S_), sil = new Uint8Array(C);
      for (i = 0; i < C; i++) {
        var v = new Float64Array(12); for (k = 0; k < 12; k++) v[k] = main[i * 12 + k];
        var nrm = Math.sqrt(v.reduce(function (a, x) { return a + x * x; }, 0)) || 1; for (k = 0; k < 12; k++) v[k] /= nrm;
        var bv = new Float64Array(12); for (k = 0; k < 12; k++) bv[k] = bassv[i * 12 + k];
        var bn = Math.sqrt(bv.reduce(function (a, x) { return a + x * x; }, 0)) || 1; for (k = 0; k < 12; k++) bv[k] /= bn;
        sil[i] = sumW > 0 && energy[i] / sumW < 0.05 ? 1 : 0;
        for (var s = 0; s < S_; s++) {
          var c = V[s], sc = 0; for (k = 0; k < 12; k++) sc += v[k] * c.t[k];
          if (hasBass) sc += 0.3 * bv[c.r];
          sc -= 0.05 * c.extra;
          if (pens) { var p = pens[c.r + ':' + c.fam]; sc -= p === undefined ? 0.07 : p; }
          em[i * S_ + s] = sc * 10;
        }
      }
      // Viterbi: staying on a chord is free, changing costs more away from the start of a bar
      var pen = PEN[Math.max(1, Math.min(5, opts.change)) - 1], score = new Float64Array(S_), prev = new Float64Array(S_), back = new Int16Array(C * S_);
      for (var s0 = 0; s0 < S_; s0++) score[s0] = em[s0];
      for (i = 1; i < C; i++) {
        var cost = pen * (cells[i].beat === 1 ? 0.6 : 1), bi = 0, bs = -1e18;
        for (var s1 = 0; s1 < S_; s1++) if (score[s1] > bs) { bs = score[s1]; bi = s1; }
        for (var s2 = 0; s2 < S_; s2++) {
          var stay = score[s2], move = bs - cost;
          if (sil[i]) { prev[s2] = stay; back[i * S_ + s2] = s2; }                 // silence: keep the chord
          else if (stay >= move) { prev[s2] = stay + em[i * S_ + s2]; back[i * S_ + s2] = s2; }
          else { prev[s2] = move + em[i * S_ + s2]; back[i * S_ + s2] = bi; }
        }
        var tmp = score; score = prev; prev = tmp;
      }
      var st = 0, best = -1e18; for (var s3 = 0; s3 < S_; s3++) if (score[s3] > best) { best = score[s3]; st = s3; }
      var path = new Int16Array(C); for (i = C - 1; i >= 0; i--) { path[i] = st; st = back[i * S_ + st]; }
      var out = [], last = -1, started = false;
      for (i = 0; i < C; i++) {
        if (!started && sil[i]) continue;
        started = true;
        if (path[i] !== last) { out.push({ bar: cells[i].bar, beat: cells[i].beat, name: chordName(V[path[i]], flats) }); last = path[i]; }
      }
      onProgress && onProgress(1, '');
      return { chords: out, key: SH[key.r] + (key.minor ? ' minor' : ' major'), flats: flats };
    });
  }
  function toText(chords) {
    var lines = [], cur = [];
    chords.forEach(function (c, i) { cur.push((c.beat === 1 ? c.bar : c.bar + ':' + c.beat) + ' ' + c.name); if (cur.length === 4) { lines.push(cur.join(', ')); cur = []; } });
    if (cur.length) lines.push(cur.join(', '));
    return lines.join('\n');
  }

  // ---------- the panel ----------
  var picks = {}, lastSig = '';
  function sourceList() {
    var list = [];
    if (A.song && A.song.buffer) list.push({ id: 'song', name: 'Song', buf: A.song.buffer, offset: 0 });
    (S.project.tracks || []).forEach(function (t, i) { if (A.tracks[i] && A.tracks[i].buffer) list.push({ id: 't' + i + ':' + t.name, name: t.name || ('Track ' + (i + 1)), buf: A.tracks[i].buffer, offset: t.offsetSec || 0 }); });
    return list;
  }
  function defaults(list) {
    var hasStems = list.some(function (s) { return s.id !== 'song'; });
    list.forEach(function (s) {
      if (picks[s.id]) return;
      var n = s.name.toLowerCase();
      var on = s.id === 'song' ? !hasStems : !/drum|perc|vocal|voice|click|^lead/.test(n);
      picks[s.id] = { on: on, w: /bass/.test(n) ? 60 : 100 };
    });
  }
  function render() {
    var list = sourceList(), box = $('cdSources');
    var sig = list.map(function (s) { return s.id; }).join('|');
    if (sig === lastSig) return; lastSig = sig;
    defaults(list); box.innerHTML = '';
    if (!list.length) { box.innerHTML = '<div class="hint">Load the song (and, for a better result, its stems as backing tracks) first.</div>'; return; }
    list.forEach(function (s) {
      var row = document.createElement('label'); row.className = 'cdrow';
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = picks[s.id].on;
      var nm = document.createElement('span'); nm.className = 'cdname'; nm.textContent = s.name;
      var rg = document.createElement('input'); rg.type = 'range'; rg.min = 5; rg.max = 100; rg.value = picks[s.id].w;
      var vl = document.createElement('span'); vl.className = 'cdval'; vl.textContent = rg.value + '%';
      cb.addEventListener('change', function () { picks[s.id].on = cb.checked; });
      rg.addEventListener('input', function () { picks[s.id].w = +rg.value; vl.textContent = rg.value + '%'; });
      row.appendChild(cb); row.appendChild(nm); row.appendChild(rg); row.appendChild(vl); box.appendChild(row);
    });
  }
  var running = false;
  function run() {
    if (running) return;
    var list = sourceList().filter(function (s) { return picks[s.id] && picks[s.id].on; });
    var msg = $('cdMsg'); msg.style.color = '';
    if (!S.tl) { msg.textContent = 'Load a song first.'; msg.style.color = '#ff9a9a'; return; }
    if (!list.length) { msg.textContent = 'Tick at least one source to listen to.'; msg.style.color = '#ff9a9a'; return; }
    if (($('chordText').value || '').trim() && !root.confirm('This replaces the chords now in the box. Continue?')) return;
    running = true; $('cdRun').disabled = true;
    var opts = {
      sources: list.map(function (s) { return { name: s.name, buf: s.buf, offset: s.offset, weight: picks[s.id].w / 100, bass: /bass/i.test(s.name) }; }),
      sevenths: $('cdSev').checked, inKey: $('cdKey').checked, change: +$('cdChange').value
    };
    detect(opts, function (p, t) { msg.textContent = t ? t + ' ' + Math.round(p * 100) + '%' : ''; }).then(function (r) {
      CT.chords.setText(toText(r.chords));
      msg.textContent = 'Done: ' + r.chords.length + ' chords, key ' + r.key + '. This is a draft, so check it against the song.';
    }).catch(function (e) { msg.textContent = 'Could not detect chords: ' + (e && e.message ? e.message : e); msg.style.color = '#ff9a9a'; })
      .then(function () { running = false; $('cdRun').disabled = false; });
  }
  function wire() {
    if (!$('cdRun')) return;
    $('cdRun').addEventListener('click', run);
    $('chordDet').addEventListener('toggle', function () { lastSig = ''; render(); });
    root.setInterval(function () { if ($('chordDet').open) render(); }, 1000);
    render();
  }
  CT.chordDetect = { detect: detect, toText: toText };
  wire();
})(typeof window !== 'undefined' ? window : globalThis);
