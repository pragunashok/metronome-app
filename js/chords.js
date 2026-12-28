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
  function parse(text) {
    var out = [], errs = [];
    String(text).split(/\r?\n/).forEach(function (full, i) {
     full.replace(/\/\/.*$/, '').replace(/^\s*#.*$/, '').split(',').forEach(function (part) {
      var line = part;
      var raw = line.trim();
      if (!raw) return;
      var m = /^(\d+)(?::(\d+(?:\.\d+)?))?\s+(\S.*)$/.exec(raw);
      if (!m) { errs.push('Line ' + (i + 1) + ': start with a bar number, then the chord (for example "5 Am" or "5:3 G").'); return; }
      var bar = +m[1], beat = m[2] === undefined ? 1 : +m[2], name = m[3].trim();
      if (bar < 1) { errs.push('Line ' + (i + 1) + ': bars start at 1.'); return; }
      if (beat < 1 || Math.abs(beat * 2 - Math.round(beat * 2)) > 1e-9) { errs.push('Line ' + (i + 1) + ': the beat must be 1 or more, in steps of 0.5.'); return; }
      if (name.length > 16) { errs.push('Line ' + (i + 1) + ': the chord name is too long (16 characters at most).'); return; }
      if (S.tl) {
        if (bar > TL.totalBars(S.tl)) { errs.push('Line ' + (i + 1) + ': the song has only ' + TL.totalBars(S.tl) + ' bars, so bar ' + bar + ' is not played.'); }
        else {
          var n = TL.barBeatCount(S.tl, S.project, bar);
          if (beat >= n + 1) { errs.push('Line ' + (i + 1) + ': bar ' + bar + ' has only ' + n + ' beats.'); return; }
        }
      }
      out.push({ bar: bar, beat: beat, name: name });
     });
    });
    return { chords: TL.normalizeChords(out), errors: errs };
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
      evs.push({ name: c.name, t: t, et: et });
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
    ov = $('chordOv'); cardNext = $('chNext'); cardNow = $('chNow'); nameNext = $('chNextName'); nameNow = $('chNowName');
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
  CT.chords = { setText: setText, transpose: transpose, onProject: onProject, parse: parse, toText: toText };
  wire();
})(typeof window !== 'undefined' ? window : globalThis);
