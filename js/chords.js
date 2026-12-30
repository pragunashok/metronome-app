/* Chord display: the chords of a song are typed in the "Edit chords" panel and shown on screen only (never heard, never exported).
 * The overlay on the right of the track view shows the chord that is playing now (bottom) and the next chord, which slides down
 * into the same place and arrives exactly when the chord changes. */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {}, A = CT.audio, TL = CT.tl, S = CT.state;
  var $ = function (id) { return document.getElementById(id); };
  var KW = 'clicktrack-chords-window', KO = 'clicktrack-chords-offset', KC = 'clicktrack-chords-collapsed';
  var win = 4, off = 0;
  try { win = Math.min(12, Math.max(1, +root.localStorage.getItem(KW) || 4)); off = Math.min(500, Math.max(-500, +root.localStorage.getItem(KO) || 0)); } catch (e) { /* ignore */ }

  // ---------- the text form of the chords ----------
  function toText(list) {
    return (list || []).map(function (c) { return (c.beat === 1 ? c.bar : c.bar + ':' + c.beat) + ' ' + c.name; }).join('\n');
  }
  // Parses the text; returns { chords, errors }.
  // Forms (separated by commas or new lines, "//" starts a comment):
  //   5 Am           bar 5     5:3 G   beat 3 of bar 5     7:2.5 Em   the "and" of beat 2
  //   12: A D A E    a run: one bar per word from bar 12 ("-" = keep the chord, "(A E)" = two chords in the bar, "(A . E .)" = per beat)
  //   58: =12..27    copy the chords of bars 12 to 27 so they start at bar 58
  function beatsOf(bar) { return S.tl ? TL.barBeatCount(S.tl, S.project, bar) : 4; }
  function splitItems(s) {
    var items = [], cur = '', d = 0, i, ch;
    for (i = 0; i < s.length; i++) { ch = s[i]; if (ch === '(') d++; else if (ch === ')') d = Math.max(0, d - 1); if (ch === ',' && d === 0) { items.push(cur); cur = ''; } else cur += ch; }
    items.push(cur);
    return items;
  }
  function evenBeat(i, k, n) { return k === n ? i + 1 : 1 + Math.round(i * n / k * 2) / 2; }
  function parse(text) {
    var out = [], errs = [], total = S.tl ? TL.totalBars(S.tl) : 0;
    String(text).split(/\r?\n/).forEach(function (full, i) {
      var ln = 'Line ' + (i + 1) + ': ';
      var s = full.replace(/\/\/.*$/, '');
      if (/^\s*#/.test(s)) return;
      splitItems(s).forEach(function (part) {
        var raw = part.trim(), m;
        if (!raw) return;
        if ((m = /^(\d+)\s*:\s*=\s*(\d+)\s*\.\.\s*(\d+)$/.exec(raw))) {
          var dst = +m[1], a = +m[2], b = +m[3];
          if (a < 1 || b < a) { errs.push(ln + 'in "' + raw + '" the first bar must come before the last.'); return; }
          var clip = out.filter(function (c) { return c.bar >= a && c.bar <= b; }).map(function (c) { return { rel: c.bar - a, beat: c.beat, name: c.name }; });
          var span = b - a + 1, last = dst + span - 1;
          out = out.filter(function (c) { return c.bar < dst || c.bar > last; });
          var cut = 0;
          clip.forEach(function (c) { var nb = dst + c.rel; if (total && nb > total) { cut++; return; } out.push({ bar: nb, beat: c.beat, name: c.name }); });
          if (cut) errs.push(ln + cut + ' chord(s) of "' + raw + '" fall after the last bar and were left out.');
          return;
        }
        if ((m = /^(\d+):\s+(\S.*)$/.exec(raw))) {
          var start = +m[1], toks = m[2].match(/\([^)]*\)|\S+/g) || [], bad = false;
          toks.forEach(function (t, k) {
            if (bad) return;
            var bar = start + k;
            if (bar < 1 || (total && bar > total)) { errs.push(ln + 'the run starting at bar ' + start + ' goes past the last bar (' + total + ').'); bad = true; return; }
            if (t === '-' || t === '%' || t === '.') return;
            var names = t.charAt(0) === '(' ? t.replace(/^\(|\)$/g, '').trim().split(/\s+/).filter(Boolean) : [t];
            var n = beatsOf(bar);
            if (names.length > n) { errs.push(ln + 'bar ' + bar + ' has only ' + n + ' beats, but ' + names.length + ' chords were given.'); return; }
            names.forEach(function (nm, j) {
              if (nm === '-' || nm === '.' || nm === '%') return;
              if (nm.length > 16) { errs.push(ln + 'the chord name "' + nm + '" is too long (16 characters at most).'); return; }
              out.push({ bar: bar, beat: names.length === 1 ? 1 : evenBeat(j, names.length, n), name: nm });
            });
          });
          return;
        }
        m = /^(\d+)(?::(\d+(?:\.\d+)?))?\s+(\S.*)$/.exec(raw);
        if (!m) { errs.push(ln + 'start with a bar number, then the chord (for example "5 Am" or "5:3 G"), or "12: A D A E" for a run of bars.'); return; }
        var bar = +m[1], beat = m[2] === undefined ? 1 : +m[2], name = m[3].trim();
        if (bar < 1) { errs.push(ln + 'bars start at 1.'); return; }
        if (beat < 1 || Math.abs(beat * 2 - Math.round(beat * 2)) > 1e-9) { errs.push(ln + 'the beat must be 1 or more, in steps of 0.5.'); return; }
        if (name.length > 16) { errs.push(ln + 'the chord name is too long (16 characters at most).'); return; }
        if (S.tl) {
          if (bar > total) { errs.push(ln + 'the song has only ' + total + ' bars, so bar ' + bar + ' is not played.'); return; }
          var nb = beatsOf(bar);
          if (beat >= nb + 1) { errs.push(ln + 'bar ' + bar + ' has only ' + nb + ' beats.'); return; }
        }
        out.push({ bar: bar, beat: beat, name: name });
      });
    });
    // a later entry for the same bar and beat wins
    var seen = {}, res = [];
    for (var q = out.length - 1; q >= 0; q--) { var key = out[q].bar + ':' + out[q].beat; if (!seen[key]) { seen[key] = 1; res.push(out[q]); } }
    return { chords: TL.normalizeChords(res.reverse()), errors: errs };
  }

  // The compact text form of a chord list: runs of bars, one word per bar.
  function compactText(list) {
    var chords = TL.normalizeChords(list);
    if (!chords.length) return '';
    var byBar = {}, bars = [], lines = [], run = null, cues = {};
    chords.forEach(function (c) { if (!byBar[c.bar]) { byBar[c.bar] = []; bars.push(c.bar); } byBar[c.bar].push(c); });
    (S.project.cues || []).forEach(function (c) { if (c.label && !cues[c.bar]) cues[c.bar] = c.label; });
    function flush() { if (run && run.toks.length) lines.push(run.start + ': ' + run.toks.join(' ') + (cues[run.start] ? '   // ' + cues[run.start] : '')); run = null; }
    function token(cs, n) {
      if (cs.length === 1 && cs[0].beat === 1) return cs[0].name;
      var ok = true; cs.forEach(function (c, i) { if (c.beat !== evenBeat(i, cs.length, n)) ok = false; });
      if (ok && cs.length > 1) return '(' + cs.map(function (c) { return c.name; }).join(' ') + ')';
      var arr = []; for (var i = 0; i < n; i++) arr.push('.');
      cs.forEach(function (c) { arr[c.beat - 1] = c.name; });
      return '(' + arr.join(' ') + ')';
    }
    bars.forEach(function (b) {
      var cs = byBar[b], n = beatsOf(b);
      var plain = cs.every(function (c) { return c.beat === Math.floor(c.beat) && c.beat <= n && !/[\s()]/.test(c.name) && c.name !== '-' && c.name !== '.' && c.name !== '%'; });
      if (!plain) { flush(); lines.push(cs.map(function (c) { return b + (c.beat === 1 ? '' : ':' + c.beat) + ' ' + c.name; }).join(', ')); return; }
      var gap = run ? b - run.end - 1 : 0;
      if (!run || gap > 6 || run.toks.length + gap + 1 > 16) { flush(); run = { start: b, toks: [], end: b - 1 }; gap = 0; }
      for (var g = 0; g < gap; g++) run.toks.push('-');
      run.toks.push(token(cs, n)); run.end = b;
    });
    flush();
    return lines.join('\n');
  }
  // Replaces the chords (used by the chart): keeps the text box, the overlay and the lane in step.
  function apply(list) {
    S.project.chords = TL.normalizeChords(list);
    var t = compactText(S.project.chords);
    $('chordText').value = t; S.project.chordText = t; lastText = t;
    showErrors([]); countText(); CT.app.saved();
    if (CT.wave) CT.wave.draw();
    if (CT.chart) CT.chart.render();
  }

  // ---------- the panel ----------
  var lastText = null;
  function showErrors(errs) {
    $('chordErr').textContent = errs.slice(0, 4).join(' ') + (errs.length > 4 ? ' (and ' + (errs.length - 4) + ' more)' : '');
  }
  function countText() { var n = (S.project.chords || []).length; $('chordCount').textContent = n ? '(' + n + ' chord' + (n === 1 ? '' : 's') + ')' : ''; }
  function fromText() {
    var r = parse($('chordText').value);
    showErrors(r.errors);
    S.project.chords = r.chords; S.project.chordText = $('chordText').value;
    lastText = $('chordText').value;
    countText(); CT.app.saved();
    if (CT.wave) CT.wave.draw();
    if (CT.chart) CT.chart.render();
  }
  var timer = null;
  // called when another song/project was loaded or the tempo map changed
  function onProject() {
    var cur = toText(S.project.chords || []), kept = S.project.chordText;
    if (typeof kept === 'string' && kept && JSON.stringify(parse(kept).chords) === JSON.stringify(S.project.chords || [])) cur = kept;
    if (document.activeElement !== $('chordText') || lastText === null) {
      if ($('chordText').value !== cur) $('chordText').value = cur;
      lastText = cur;
    }
    var r = parse($('chordText').value);
    showErrors(r.errors);
    countText();
    if (CT.wave) CT.wave.draw();
    if (CT.chart) CT.chart.render();
  }

  // ---------- the overlay ----------
  var cacheTl = null, cacheChords = null, evs = [];
  function events() {
    var tl = S.tl, ch = S.project.chords || [];
    if (tl === cacheTl && ch === cacheChords) return evs;
    cacheTl = tl; cacheChords = ch; evs = [];
    if (!tl) return evs;
    var total = TL.totalBars(tl);
    ch.forEach(function (c) {
      if (c.bar > total) return;
      var t = TL.chordTime(tl, S.project, c.bar, c.beat), et = TL.edited(tl, t);
      if (evs.length && Math.abs(evs[evs.length - 1].et - et) < 1e-6) evs.pop();     // chords inside a skipped part: the last one is in effect at the join
      evs.push({ name: c.name, t: t, et: et, bar: c.bar, beat: c.beat });
    });
    return evs;
  }
  function lastAtOrBefore(l, e) { var k = -1; for (var i = 0; i < l.length; i++) { if (l[i].et <= e + 1e-4) k = i; else break; } return k; }
  // Moves a chord name by n semitones (A#m, C/E, Dm7b5 ...). Roots written with a flat stay flat.
  var SH = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], FL = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  var BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  function shiftNote(m, n) {
    var k = BASE[m[1].toUpperCase()]; if (k === undefined) return m[0];
    var acc = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0, v = (((k + acc + n) % 12) + 12) % 12;
    return (m[2] === 'b' ? FL : SH)[v];
  }
  function transpose(name, n) {
    if (!n) return name;
    return name.replace(/^([A-Ga-g])([#b]?)/, function (a, l, ac) { return shiftNote([a, l, ac], n); })
               .replace(/\/([A-Ga-g])([#b]?)/, function (a, l, ac) { return '/' + shiftNote([a, l, ac], n); });
  }
  function lerp(a, b, k) { return Math.round(a + (b - a) * k); }

  var lastSemi = 0, ov, cardNext, cardNow, nameNext, nameNow, H = 0, lastNow = '', lastNext = '';
  function sizeName(el, name, ch) {
    var n = name.length, f = n <= 3 ? 0.62 : n <= 5 ? 0.5 : n <= 8 ? 0.38 : 0.3;
    el.style.fontSize = Math.round(ch * f) + 'px';
  }
  // the chord that is sounding now (for the chart): { cur, pos }
  function heard() {
    var tl = S.tl, list = events();
    if (!tl || !list.length) return { cur: null };
    var playing = A.playing, pos = playing ? A.currentPos() : A.playhead, speed = A.speed || 1, lat = 0;
    if (playing && A.ctx) lat = isFinite(A.ctx.outputLatency) && A.ctx.outputLatency > 0 ? A.ctx.outputLatency : (A.ctx.baseLatency || 0) + 0.01;
    var pe = TL.edited(tl, pos) - (playing ? lat + off / 1000 : 0) * speed, i = lastAtOrBefore(list, pe);
    return { cur: i >= 0 ? list[i] : null, pos: pos, playing: playing };
  }
  function frame() {
    root.requestAnimationFrame(frame);
    var chords = S.project && S.project.chords;
    var empty = !chords || !chords.length;
    ov.classList.toggle('empty', empty);
    if (empty || ov.classList.contains('vhide') || !S.tl) return;
    var list = events();
    var playing = A.playing, pos = playing ? A.currentPos() : A.playhead, speed = A.speed || 1, tl = S.tl;
    var lat = 0;
    if (playing && A.ctx) { lat = isFinite(A.ctx.outputLatency) && A.ctx.outputLatency > 0 ? A.ctx.outputLatency : (A.ctx.baseLatency || 0) + 0.01; }
    var shift = playing ? (lat + off / 1000) : 0;               // what you hear lags what is being scheduled
    var pe = TL.edited(tl, pos) - shift * speed;
    var i = lastAtOrBefore(list, pe), cur = i >= 0 ? list[i] : null, nxt = list[i + 1] || null;
    if (A.loopOn) {
      var lr = A.loopRangeFor(S.sel);
      if (lr) {
        var ls = TL.edited(tl, lr.start), le = TL.edited(tl, lr.end);
        if (!nxt || nxt.et >= le - 1e-4) { var j = lastAtOrBefore(list, ls); nxt = j >= 0 ? { name: list[j].name, et: le } : null; }
      }
    }
    var semi = Math.round(A.pitch || 0);
    if (semi !== lastSemi) { lastSemi = semi; if (CT.wave) CT.wave.draw(); }
    var nowName = cur ? transpose(cur.name, semi) : '–', nextName = nxt ? transpose(nxt.name, semi) : '';
    if (nowName !== lastNow) { nameNow.textContent = nowName; lastNow = nowName; }
    if (nextName !== lastNext) { nameNext.textContent = nextName; lastNext = nextName; }
    var h = ov.clientHeight;
    if (h < 40) return;
    var ch = Math.max(52, Math.min(120, Math.round(h * 0.26))), park = 28, slot = h - ch - 30, dist = Math.max(0, slot - park);
    if (h !== H) { H = h; cardNow.style.height = cardNext.style.height = ch + 'px'; sizeName(nameNow, nowName, ch); sizeName(nameNext, nextName, ch); lastNow = lastNow + ' '; lastNext = lastNext + ' '; }
    if (nameNow.textContent !== nowName) nameNow.textContent = nowName;
    sizeName(nameNow, nowName, ch); sizeName(nameNext, nextName, ch);
    cardNow.style.transform = 'translateY(' + slot + 'px)';
    if (!nxt) { cardNext.style.opacity = '0'; return; }
    var w = win;
    if (cur) w = Math.min(win, Math.max(0.05, (nxt.et - cur.et) / speed));
    var rem = (nxt.et - pe) / speed, frac = playing ? Math.max(0, Math.min(1, rem / w)) : 1;
    cardNext.style.opacity = '1';
    cardNext.style.transform = 'translateY(' + (park + (1 - frac) * dist).toFixed(1) + 'px)';
    // the next card takes on the colour of the current one as it arrives
    var k = playing ? Math.max(0, Math.min(1, (0.3 - frac) / 0.3)) : 0;
    cardNext.style.background = 'rgb(' + lerp(32, 255, k) + ',' + lerp(88, 210, k) + ',' + lerp(84, 61, k) + ')';
    cardNext.style.color = k > 0.5 ? '#14161a' : '#e6fffb';
  }

  function wire() {
    ov = $('chordOv');
    // Make room for the chord display: the waveform gets narrower instead of sitting behind it.
    var fr = $('wfFrame'), syncRoom = function () { fr.classList.toggle('withchords', !ov.classList.contains('empty') && !ov.classList.contains('vhide')); };
    if (fr && root.MutationObserver) { new MutationObserver(syncRoom).observe(ov, { attributes: true, attributeFilter: ['class'] }); syncRoom(); }
    cardNext = $('chNext'); cardNow = $('chNow'); nameNext = $('chNextName'); nameNow = $('chNowName');
    $('chordText').addEventListener('input', function () { root.clearTimeout(timer); timer = root.setTimeout(fromText, 250); });
    $('chordText').addEventListener('blur', function () { root.clearTimeout(timer); fromText(); onProject(); });
    $('chordAdd').addEventListener('click', function () {
      var t = A.playing ? A.currentPos() : A.playhead, bb = TL.barBeatAt(S.tl, S.project, Math.max(0, t));
      var ta = $('chordText'), v = ta.value.replace(/\s+$/, '');
      ta.value = (v ? v + '\n' : '') + (bb.beat === 1 ? bb.bar : bb.bar + ':' + bb.beat) + ' ';
      ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.scrollTop = ta.scrollHeight;
    });
    $('chordClear').addEventListener('click', function () {
      if (!(S.project.chords || []).length && !$('chordText').value.trim()) return;
      if (!root.confirm('Remove every chord of this song?')) return;
      $('chordText').value = ''; fromText();
    });
    $('chordWin').value = win; $('chordOff').value = off;
    $('chordWin').addEventListener('change', function () { win = Math.min(12, Math.max(1, +this.value || 4)); this.value = win; try { root.localStorage.setItem(KW, String(win)); } catch (e) { /* ignore */ } });
    $('chordOff').addEventListener('change', function () { off = Math.min(500, Math.max(-500, Math.round(+this.value || 0))); this.value = off; try { root.localStorage.setItem(KO, String(off)); } catch (e) { /* ignore */ } });
    var panel = $('chordPanel'), btn = $('chordToggle');
    function setC(c) { panel.classList.toggle('collapsed', c); btn.innerHTML = c ? '&#9656;' : '&#9662;'; btn.setAttribute('aria-expanded', c ? 'false' : 'true'); }
    try { setC(root.localStorage.getItem(KC) === '1'); } catch (e) { /* ignore */ }
    btn.addEventListener('click', function () { var c = !panel.classList.contains('collapsed'); setC(c); try { root.localStorage.setItem(KC, c ? '1' : '0'); } catch (e) { /* ignore */ } });
    onProject();
    root.requestAnimationFrame(frame);
  }
  function setText(t) { $('chordText').value = t; fromText(); }
  CT.chords = { apply: apply, compactText: compactText, heard: heard, beatsOf: beatsOf, setText: setText, transpose: transpose, onProject: onProject, parse: parse, toText: toText };
  wire();
})(typeof window !== 'undefined' ? window : globalThis);
