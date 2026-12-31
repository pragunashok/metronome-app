/* Chord chart (beat view): the "Edit chords" panel as a grid with one cell per beat. Click a beat and type its chord; each chord
 * is drawn as a block that lasts until the next chord. Select any beats (click, Shift+click, Ctrl+click, drag), copy / cut / paste
 * them anywhere, repeat or move them, and follow the song: the chord being played is highlighted and a double-click on a beat
 * jumps playback there. It edits the same chord list as the text box, the overlay and the lane in the track view.
 * Keys: Left / Right = previous / next beat, Ctrl+Left / Right = previous / next bar, Enter or Tab = next beat, Esc = leave the box. */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {}, A = CT.audio, TL = CT.tl, S = CT.state;
  var $ = function (id) { return document.getElementById(id); };
  var KR = 'clicktrack-chart-perrow2', KW = 'clicktrack-chart-beatw', beatW = null;
  function saveW() { try { if (beatW) root.localStorage.setItem(KW, String(beatW)); else root.localStorage.removeItem(KW); } catch (e) { /* ignore */ } }
  var perRow = 8, sel = {}, anchor = null, clip = null, undo = [], redo = [], dragging = false, msgTimer = null, lastKey = '', lastSlot = -1;
  try { var bw = +root.localStorage.getItem(KW); if (bw >= 10 && bw <= 300) beatW = bw; } catch (e) { /* ignore */ }
  try { var pr = root.localStorage.getItem(KR); if (pr) perRow = pr === 'fit' ? 'fit' : Math.max(1, Math.min(64, +pr || 8)); } catch (e) { /* ignore */ }

  // ---------- the beats of the song ----------
  var T = 0, slotBar = [], slotBeat = [], slotTime = [], barFirst = {}, barCnt = {};
  function total() { return S.tl ? TL.totalBars(S.tl) : 0; }
  function buildSlots() {
    slotBar = []; slotBeat = []; slotTime = []; barFirst = {}; barCnt = {}; T = 0;
    var t = total(), b, k, n;
    for (b = 1; b <= t; b++) {
      n = CT.chords.beatsOf(b); barFirst[b] = T; barCnt[b] = n;
      for (k = 1; k <= n; k++) { slotBar.push(b); slotBeat.push(k); slotTime.push(TL.chordTime(S.tl, S.project, b, k)); T++; }
    }
  }
  function slotOf(c) { var n = barCnt[c.bar]; if (!n) return -1; return barFirst[c.bar] + Math.min(n, Math.max(1, Math.floor(c.beat))) - 1; }
  function fracOf(c) { return c.beat - Math.floor(c.beat); }
  function chordsNow() { return (S.project.chords || []).map(function (c) { return { bar: c.bar, beat: c.beat, name: c.name }; }); }
  function selSlots() { return Object.keys(sel).map(Number).sort(function (a, b) { return a - b; }); }
  function range(a, b) { var r = [], lo = Math.min(a, b), hi = Math.max(a, b); for (var i = lo; i <= hi; i++) r.push(i); return r; }
  function msg(t, bad) {
    var m = $('chartMsg'); m.textContent = t || ''; m.style.color = bad ? '#ff9a9a' : '';
    root.clearTimeout(msgTimer); if (t) msgTimer = root.setTimeout(function () { m.textContent = ''; }, 7000);
  }
  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // ---------- undo ----------
  function snapshot() { return JSON.stringify(chordsNow()); }
  function mutate(fn) {
    var before = snapshot(), res = fn(chordsNow());
    if (res === false) return false;
    undo.push(before); if (undo.length > 100) undo.shift(); redo = [];
    var y = root.scrollY, x = root.scrollX;
    CT.chords.apply(res);
    if (root.scrollY !== y || root.scrollX !== x) root.scrollTo(x, y);
    return true;
  }
  function doUndo() { commitInput(); if (!undo.length) { msg('Nothing to undo.'); return; } redo.push(snapshot()); CT.chords.apply(JSON.parse(undo.pop())); msg('Undone.'); }
  function doRedo() { commitInput(); if (!redo.length) { msg('Nothing to redo.'); return; } undo.push(snapshot()); CT.chords.apply(JSON.parse(redo.pop())); msg('Redone.'); }

  // ---------- drawing ----------
  var chart, inp;
  function sections() {
    var tl = S.tl, secs = S.project.sections || [], rows = [], start = 1, s;
    for (s = 0; s < tl.bars.length; s++) { rows.push({ idx: s, start: start, end: start + tl.bars[s] - 1, sec: secs[s] || {} }); start += tl.bars[s]; }
    return rows;
  }
  function cueLabels() { var m = {}; (S.project.cues || []).forEach(function (c) { if (c.label && !m[c.bar]) m[c.bar] = c.label; }); return m; }
  function cueRanges() {
    var cues = (S.project.cues || []).filter(function (c) { return c.label; }).sort(function (a, b) { return a.bar - b.bar; }), out = [], t = total();
    cues.forEach(function (c, i) { var end = i + 1 < cues.length ? cues[i + 1].bar - 1 : t; if (end >= c.bar && c.bar <= t) out.push({ label: c.label, a: c.bar, b: Math.min(end, t) }); });
    return out;
  }
  function perRowNow() {
    if (perRow !== 'fit') return perRow;
    var avg = T && total() ? T / total() : 4;
    return Math.max(1, Math.min(64, Math.floor((chart.clientWidth - 12) / (avg * 26))));
  }
  function render() {
    if (!chart) return;
    var hadFocus = document.activeElement === inp;
    if (inp.parentNode) inp.parentNode.removeChild(inp);
    if (!S.tl || !total()) { T = 0; chart.innerHTML = '<div class="hint">Load a song (or set up the tempo map) to see its beats here.</div>'; return; }
    buildSlots();
    Object.keys(sel).forEach(function (i) { if (+i >= T) delete sel[i]; });
    var chords = (S.project.chords || []).map(function (c) { return { bar: c.bar, beat: c.beat, name: c.name, slot: slotOf(c), frac: fracOf(c) }; }).filter(function (c) { return c.slot >= 0; });
    var labs = cueLabels(), per = perRowNow(), h = '', ci;
    sections().forEach(function (r) {
      var sc = r.sec;
      h += '<div class="csec">Section ' + (r.idx + 1) + (sc.bpm ? ' &middot; ' + Math.round(sc.bpm * 100) / 100 + ' BPM ' + sc.num + '/' + sc.den : '') + ' &middot; bars ' + r.start + '&ndash;' + r.end + '</div>';
      var brk = {}; (S.project.chordBreaks || []).forEach(function (x) { brk[x] = true; });
      for (var b0 = r.start, b1n; b0 <= r.end; b0 = b1n + 1) {
        var b1 = Math.min(r.end, b0 + per - 1); for (var q = b0 + 1; q <= b1; q++) if (brk[q]) { b1 = q - 1; break; }      // a line break ends the row early
        b1n = b1;
        var first = barFirst[b0], N = barFirst[b1] + barCnt[b1] - first, nominal = barCnt[b0] * per, rowPct = Math.min(100, N / Math.max(N, nominal) * 100);
        // the chords that start in this row, in order; the one before it is held into the row
        var inRow = chords.filter(function (c) { return c.slot >= first && c.slot < first + N; }), held = null;
        for (ci = chords.length - 1; ci >= 0; ci--) if (chords[ci].slot < first || (chords[ci].slot === first && chords[ci].frac > 0)) { if (chords[ci].slot < first) { held = chords[ci]; break; } }
        h += '<div class="crow" style="grid-template-columns:repeat(' + N + ',' + (beatW ? 'minmax(0,' + beatW + 'px)' : 'minmax(0,1fr)') + ');width:' + rowPct + '%">';
        for (var i = first; i < first + N; i++) {
          var isFirst = slotBeat[i] === 1, here = inRow.filter(function (c) { return c.slot === i; }), blocks = '';
          if (i === first && held && !(here.length && here[0].frac === 0)) {
            var nx0 = inRow.length ? inRow[0].slot - first + inRow[0].frac : N;
            blocks += '<span class="cblock cont" style="left:0;width:' + (nx0 * 100) + '%">' + esc(held.name) + '</span>';
          }
          here.forEach(function (c) {
            var at = inRow.indexOf(c), nxt = inRow[at + 1], endPos = nxt ? nxt.slot - first + nxt.frac : N, pos = c.slot - first + c.frac;
            blocks += '<span class="cblock" data-bar="' + c.bar + '" data-beat="' + c.beat + '" style="left:' + (c.frac * 100) + '%;width:' + Math.max(0.2, (endPos - pos)) * 100 + '%">' + esc(c.name) + (c.frac ? '<sub>' + c.beat + '</sub>' : '') + '</span>';
          });
          h += '<div class="cbeat' + (isFirst ? ' first' : '') + (sel[i] ? ' sel' : '') + '" data-i="' + i + '">' +
            (isFirst ? '<span class="cbn' + (brk[slotBar[i]] ? ' brk' : '') + '" data-bar="' + slotBar[i] + '">' + slotBar[i] + (labs[slotBar[i]] ? '<em>' + esc(labs[slotBar[i]]) + '</em>' : '') + '</span>' : '') + blocks + '</div>';
        }
        h += '</div>';
      }
    });
    var keepY = root.scrollY, keepX = root.scrollX, keepTop = chart.scrollTop, keepLeft = chart.scrollLeft, keepH = chart.offsetHeight;
    chart.style.minHeight = keepH + 'px';
    chart.innerHTML = h;
    chart.scrollTop = keepTop; chart.scrollLeft = keepLeft; chart.style.minHeight = '';
    lastKey = ''; lastSlot = -1;
    placeInput(hadFocus); fillParts(); info();
    if (root.scrollY !== keepY || root.scrollX !== keepX) root.scrollTo(keepX, keepY);
  }
  function fillParts() {
    var parts = cueRanges(), a = $('chartSelPart'), b = $('chartPastePart'), opts = parts.map(function (p, i) { return '<option value="' + i + '">' + esc(p.label) + ' (' + p.a + '&ndash;' + p.b + ')</option>'; }).join('');
    if (a.dataset.sig === opts) return; a.dataset.sig = opts;
    a.innerHTML = '<option value="">Select a part…</option>' + opts; b.innerHTML = '<option value="">Paste a part here…</option>' + opts;
  }
  function info() {
    var s = selSlots(), el = $('chartSelInfo');
    if (!s.length) { el.textContent = 'No beats selected'; return; }
    if (s.length === 1) { el.textContent = 'Bar ' + slotBar[s[0]] + ', beat ' + slotBeat[s[0]]; return; }
    var contiguous = s[s.length - 1] - s[0] + 1 === s.length;
    el.textContent = s.length + ' beats selected' + (contiguous ? ' (bar ' + slotBar[s[0]] + ' beat ' + slotBeat[s[0]] + ' to bar ' + slotBar[s[s.length - 1]] + ' beat ' + slotBeat[s[s.length - 1]] + ')' : ' (not all next to each other)');
  }
  function paintSel() {
    var cells = chart.querySelectorAll('.cbeat');
    for (var i = 0; i < cells.length; i++) cells[i].classList.toggle('sel', !!sel[cells[i].dataset.i]);
    info();
  }
  function chordAt(i) { var bar = slotBar[i], beat = slotBeat[i]; return (S.project.chords || []).filter(function (c) { return c.bar === bar && c.beat === beat; })[0]; }
  // The single typing box sits inside the selected beat.
  function placeInput(focus) {
    var s = selSlots();
    if (s.length !== 1) {
      if (inp.parentNode) { var had = document.activeElement === inp; inp.parentNode.removeChild(inp); if (had) chart.focus({ preventScroll: true }); }   // keep the keyboard on the chart so Ctrl+V can repeat
      return;
    }
    var cell = chart.querySelector('.cbeat[data-i="' + s[0] + '"]'); if (!cell) return;
    var c = chordAt(s[0]);
    cell.appendChild(inp); inp.dataset.i = s[0]; inp.value = c ? c.name : ''; inp.dataset.orig = inp.value;
    if (focus) { inp.focus({ preventScroll: true }); inp.select(); }
  }
  // Writes what was typed (one chord, or "A,D,A,E" = one chord in each of the next bars).
  function commitInput() {
    if (!inp || !inp.parentNode || inp.dataset.i === undefined) return;
    var i = +inp.dataset.i, v = inp.value.replace(/\s+/g, '');
    if (v === (inp.dataset.orig || '')) return;
    inp.dataset.orig = v;
    var names = v ? v.replace(/\s+/g, '').split(',').filter(Boolean) : [''], bad = null;
    names.forEach(function (n) { if (n.length > 16 || /[()]/.test(n)) bad = n; });
    if (bad) { msg('"' + bad + '" is not a valid chord name (16 characters at most, no brackets).', true); return; }
    var bar = slotBar[i], beat = slotBeat[i], t = total(), cut = 0;
    mutate(function (l) {
      names.forEach(function (n, k) {
        var b = bar + k;
        if (b > t || beat > barCnt[b]) { if (n && n !== '-') cut++; return; }
        if (n === '-' && k > 0) return;
        l = l.filter(function (c) { return !(c.bar === b && c.beat === beat); });
        if (n && n !== '-') l.push({ bar: b, beat: beat, name: n });
      });
      return l;
    });
    if (cut) msg(cut + ' chord(s) fell after the end of the song and were left out.', true);
  }
  function setSel(slots, anch) {
    commitInput();
    sel = {}; slots.forEach(function (i) { sel[i] = true; }); if (anch !== undefined) anchor = anch;
    paintSel(); placeInput(slots.length === 1);
  }
  function moveTo(i, extend) {
    i = Math.max(0, Math.min(T - 1, i));
    if (extend && anchor !== null) setSel(range(anchor, i)); else setSel([i], i);
    scrollTo(i);
    seekTo(i);                                                        // the player follows the keyboard
  }
  function barStep(i, dir) {
    var bar = slotBar[i];
    if (dir > 0) return bar < total() ? barFirst[bar + 1] : i;
    return i > barFirst[bar] ? barFirst[bar] : (bar > 1 ? barFirst[bar - 1] : i);
  }
  function scrollTo(i) {
    var c = chart.querySelector('.cbeat[data-i="' + i + '"]'); if (!c) return;
    var row = c.closest('.crow'), top = row.offsetTop, bot = top + row.offsetHeight;
    if (top < chart.scrollTop + 24) chart.scrollTop = Math.max(0, top - 40); else if (bot > chart.scrollTop + chart.clientHeight - 6) chart.scrollTop = bot - chart.clientHeight + 40;
  }

  // ---------- the tools (all in beats) ----------
  function clipOf(slots, list) {
    var min = slots[0], set = {}; slots.forEach(function (i) { set[i] = true; });
    return { slots: slots.map(function (i) { return i - min; }), chords: list.filter(function (c) { return set[slotOf(c)]; }).map(function (c) { return { rel: slotOf(c) - min, frac: fracOf(c), name: c.name }; }) };
  }
  function pasteInto(list, cl, at) {
    var targets = {}, cut = 0, hit = [];
    cl.slots.forEach(function (rel) { var i = at + rel; if (i >= 0 && i < T) { targets[i] = true; hit.push(i); } else cut++; });
    list = list.filter(function (c) { return !targets[slotOf(c)]; });
    cl.chords.forEach(function (c) { var i = at + c.rel; if (targets[i]) list.push({ bar: slotBar[i], beat: slotBeat[i] + c.frac, name: c.name }); });
    return { list: list, cut: cut, targets: hit };
  }
  function copySel(cut) {
    var s = selSlots(); if (!s.length) { msg('Select some beats first.', true); return; }
    clip = clipOf(s, chordsNow());
    if (cut) { var set = {}; s.forEach(function (i) { set[i] = true; }); mutate(function (l) { return l.filter(function (c) { return !set[slotOf(c)]; }); }); msg('Cut ' + clip.chords.length + ' chord(s) from ' + s.length + ' beat(s).'); }
    else msg('Copied ' + clip.chords.length + ' chord(s) from ' + s.length + ' beat(s). Click a beat and press Paste.');
  }
  // Paste: with one beat selected the whole clipboard goes in at that beat. With several beats selected it goes into exactly those
  // beats (the rest of the song is untouched). Either way the selection then moves to the next block of the same length, so
  // pressing Ctrl+V again fills the next block, and again the one after that.
  var chain = null;                                                    // set after a paste that left the pasted beats selected
  function sigOf(s) { return s.length ? s[0] + '-' + s[s.length - 1] + '/' + s.length : ''; }
  function pasteSel() {
    if (!clip) { msg('Copy some beats first.', true); return; }
    var s = selSlots(); if (!s.length) { msg('Click the beat where the paste should start.', true); return; }
    var cspan = clip.slots[clip.slots.length - 1] + 1;
    // Pressing Ctrl+V again right after a paste that selected what it pasted: paste straight after it.
    var again = chain && chain === sigOf(s) && s.length > 0;
    var lo = again ? s[s.length - 1] + 1 : s[0], hi = s[s.length - 1];
    if (lo >= T) { msg('That was the end of the song.', true); return; }
    var point = again || s.length === 1, span = point ? cspan : hi - lo + 1, res, trimmed = 0;
    mutate(function (l) {
      var cl = clip;
      if (!point) {                                                   // only into the selected beats
        l = l.filter(function (c) { var i = slotOf(c); return i < lo || i > hi; });
        var keep = cl.slots.filter(function (r) { return r < span; });
        trimmed = cl.slots.length - keep.length;
        cl = { slots: keep, chords: cl.chords.filter(function (c) { return c.rel < span; }) };
      }
      res = pasteInto(l, cl, lo); return res.list;
    });
    var at = 'bar ' + slotBar[lo] + ', beat ' + slotBeat[lo], next = lo + span, tail = '';
    if (!point && cspan < span) {                                     // clipboard smaller than the selection: select what was pasted
      var pend = Math.min(T - 1, lo + cspan - 1); setSel(range(lo, pend), lo); chain = sigOf(selSlots()); tail = ' Ctrl+V again pastes right after it.';
    } else if (again || (point && s.length === 1)) {                  // single point paste or a repeat: keep selecting the pasted beats so Ctrl+V repeats it
      var pend2 = Math.min(T - 1, lo + cspan - 1); setSel(range(lo, pend2), lo); chain = sigOf(selSlots()); tail = ' Ctrl+V again pastes right after it.';
    } else if (next < T) { var end = Math.min(T - 1, next + span - 1); setSel(range(next, end), next); scrollTo(next); chain = null; tail = ' Ctrl+V again pastes into the next block.'; }
    else { setSel(res.targets, res.targets[0]); chain = null; tail = ' That was the end of the song.'; }
    scrollTo(Math.min(T - 1, lo));
    msg('Pasted at ' + at + '.' + (trimmed ? ' The clipboard was longer than the selection, so ' + trimmed + ' beat(s) were left out.' : '') + (res.cut ? ' ' + res.cut + ' beat(s) fell after the end of the song and were left out.' : '') + tail, !!res.cut);
  }
  // A line break before the bar of the first selected beat: the row ends there and a new row starts. Toggle it again to remove it.
  function toggleBreak() {
    var s = selSlots(); if (!s.length) { msg('Click a beat first: the line will break before its bar.', true); return; }
    var bar = slotBar[s[0]]; if (bar <= 1) { msg('There is nothing before bar 1 to break from.', true); return; }
    var list = (S.project.chordBreaks || []).slice(), at = list.indexOf(bar);
    if (at >= 0) list.splice(at, 1); else list.push(bar);
    S.project.chordBreaks = TL.normalizeBreaks ? TL.normalizeBreaks(list) : list.sort(function (a, b) { return a - b; });
    CT.app.saved(); render(); setSel(s, s[0]);
    msg(at >= 0 ? 'Removed the line break before bar ' + bar + '.' : 'Added a line break before bar ' + bar + '.');
  }
  function deleteSel() {
    var s = selSlots(); if (!s.length) return;
    var set = {}; s.forEach(function (i) { set[i] = true; });
    mutate(function (l) { return l.filter(function (c) { return !set[slotOf(c)]; }); }); msg('Cleared the chords of ' + s.length + ' beat(s).');
  }
  function repeatSel() {
    var s = selSlots(); if (!s.length) { msg('Select the beats to repeat first.', true); return; }
    var a = root.prompt('Repeat the selection how many more times?', '1'); if (a === null) return;
    var n = Math.max(1, Math.min(64, Math.round(+a))); if (!isFinite(n)) return;
    var span = s[s.length - 1] - s[0] + 1, cut = 0;
    mutate(function (l) {
      var cl = clipOf(s, l);
      for (var k = 1; k <= n; k++) { var r = pasteInto(l, cl, s[0] + k * span); l = r.list; cut += r.cut; }
      return l;
    });
    setSel(range(s[0], Math.min(T - 1, s[0] + (n + 1) * span - 1)), s[0]);
    msg('Repeated ' + n + ' time(s).' + (cut ? ' ' + cut + ' beat(s) fell after the end and were left out.' : ''), !!cut);
  }
  // "4" = 4 beats, "2b" = 2 bars (of the bar where the selection starts)
  function askShift(text, at) {
    var a = root.prompt(text + '\n(a number of beats; add "b" for bars, for example 2b)', '4'); if (a === null) return null;
    var m = /^\s*(-?\d+)\s*(b|bar|bars)?\s*$/i.exec(a); if (!m) { msg('Enter a whole number, for example 4 or 2b.', true); return null; }
    var k = +m[1]; if (m[2]) k *= barCnt[slotBar[at]] || 4;
    return k || null;
  }
  function shiftSel() {
    var s = selSlots(); if (!s.length) { msg('Select the beats to move first.', true); return; }
    var k = askShift('Move the chords of the selected beats by how many beats? (negative = earlier)', s[0]); if (!k) return;
    var set = {}, res; s.forEach(function (i) { set[i] = true; });
    mutate(function (l) { var cl = clipOf(s, l); l = l.filter(function (c) { return !set[slotOf(c)]; }); res = pasteInto(l, cl, s[0] + k); return res.list; });
    setSel(res.targets, res.targets[0]);
    msg('Moved by ' + k + ' beat(s).' + (res.cut ? ' ' + res.cut + ' beat(s) fell outside the song and were dropped.' : ''), !!res.cut);
  }
  function shiftFrom() {
    var s = selSlots(); if (!s.length) { msg('Click the beat to start from first.', true); return; }
    var N = s[0], k = askShift('Move every chord from bar ' + slotBar[N] + ', beat ' + slotBeat[N] + ' onward by how many beats? (+ to make room, - to close a gap)', N); if (!k) return;
    var lost = 0;
    mutate(function (l) {
      if (k < 0) l = l.filter(function (c) { var i = slotOf(c); return i < N + k || i >= N; });
      return l.map(function (c) {
        var i = slotOf(c); if (i < N) return c;
        var j = i + k; if (j < 0 || j >= T) { lost++; return null; }
        return { bar: slotBar[j], beat: slotBeat[j] + fracOf(c), name: c.name };
      }).filter(Boolean);
    });
    msg('Moved everything from bar ' + slotBar[N] + ', beat ' + slotBeat[N] + ' by ' + k + ' beat(s).' + (lost ? ' ' + lost + ' chord(s) fell outside the song and were dropped.' : ''), !!lost);
  }
  function partSlots(p) { return range(barFirst[p.a], barFirst[p.b] + barCnt[p.b] - 1); }
  function pastePart(i) {
    var p = cueRanges()[i], s = selSlots();
    if (!p) return; if (!s.length) { msg('Click the beat where the part should start first.', true); return; }
    var res;
    mutate(function (l) { res = pasteInto(l, clipOf(partSlots(p), l), s[0]); return res.list; });
    setSel(res.targets, res.targets[0]);
    msg('Pasted "' + p.label + '" (bars ' + p.a + '–' + p.b + ') at bar ' + slotBar[s[0]] + ', beat ' + slotBeat[s[0]] + '.' + (res.cut ? ' ' + res.cut + ' beat(s) fell after the end and were left out.' : ''), !!res.cut);
  }

  // ---------- following the song ----------
  function seekTo(i) {
    var t = slotTime[i]; if (t === undefined || !isFinite(t)) return;
    t = Math.max(0, t);
    if (CT.wave && CT.wave.onSeek) CT.wave.onSeek(t); else A.seek(t);
  }
  function slotAt(pos) {
    var lo = 0, hi = T - 1, ans = 0;
    while (lo <= hi) { var mid = (lo + hi) >> 1; if (slotTime[mid] <= pos + 1e-6) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  }
  function follow() {
    if (!chart || !chart.offsetParent || !T) return;
    var h = CT.chords.heard(), key = h.cur ? h.cur.bar + ':' + h.cur.beat : '';
    if (key !== lastKey) {
      var old = chart.querySelector('.cblock.now'); if (old) old.classList.remove('now');
      if (h.cur) { var blk = chart.querySelector('.cblock[data-bar="' + h.cur.bar + '"][data-beat="' + h.cur.beat + '"]'); if (blk) blk.classList.add('now'); }
      lastKey = key;
    }
    var i = h.pos === undefined ? -1 : slotAt(Math.max(0, h.pos));
    if (i !== lastSlot) {
      var oc = chart.querySelector('.cbeat.curbeat'); if (oc) oc.classList.remove('curbeat');
      var nc = chart.querySelector('.cbeat[data-i="' + i + '"]'); if (nc) { nc.classList.add('curbeat'); if (h.playing && (lastSlot < 0 || slotBar[i] !== slotBar[lastSlot])) scrollTo(i); }
      lastSlot = i;
    }
  }

  // ---------- events ----------
  function wire() {
    chart = $('chordChart');
    inp = document.createElement('input'); inp.type = 'text'; inp.className = 'cin'; inp.maxLength = 60; inp.spellcheck = false; inp.autocomplete = 'off';
    inp.title = 'Type the chord for this beat. Enter, Tab or Right = next beat, Left = previous beat, Ctrl+Left / Right = previous / next bar.';
    chart.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || e.target === inp) return;
      var bn = e.target.closest('.cbn');
      var cell = e.target.closest('.cbeat'); if (!cell) return;
      var i = +cell.dataset.i;
      if (bn) { var bar = slotBar[i], all = range(barFirst[bar], barFirst[bar] + barCnt[bar] - 1); e.preventDefault(); if (e.shiftKey && anchor !== null) { setSel(range(anchor, all[all.length - 1])); } else if (e.ctrlKey || e.metaKey) { var cur0 = selSlots(); all.forEach(function (x) { if (cur0.indexOf(x) < 0) cur0.push(x); }); setSel(cur0, all[0]); } else setSel(all, all[0]); chart.focus({ preventScroll: true }); return; }
      e.preventDefault();
      if (e.shiftKey && anchor !== null) { setSel(range(anchor, i)); chart.focus({ preventScroll: true }); }
      else if (e.ctrlKey || e.metaKey) { var cur = selSlots(), k = cur.indexOf(i); if (k >= 0) cur.splice(k, 1); else cur.push(i); setSel(cur, i); chart.focus({ preventScroll: true }); }
      else { dragging = true; setSel([i], i); }
    });
    chart.addEventListener('mouseover', function (e) {
      if (!dragging) return;
      var cell = e.target.closest('.cbeat'); if (!cell || anchor === null) return;
      var i = +cell.dataset.i;
      if (i !== anchor || selSlots().length > 1) { commitInput(); sel = {}; range(anchor, i).forEach(function (x) { sel[x] = true; }); paintSel(); placeInput(false); }
    });
    root.addEventListener('mouseup', function () { if (dragging && selSlots().length !== 1) chart.focus({ preventScroll: true }); dragging = false; });
    chart.addEventListener('dblclick', function (e) {
      var cell = e.target.closest('.cbeat'); if (cell) seekTo(+cell.dataset.i);
    });
    inp.addEventListener('keydown', function (e) {
      var i = +inp.dataset.i, k = e.key;
      var mod = e.ctrlKey || e.metaKey, kl = k.toLowerCase();
      if (mod && !e.altKey && (kl === 'c' || kl === 'x' || kl === 'v' || kl === 'z' || kl === 'y')) {
        e.preventDefault(); commitInput();
        if (kl === 'c') copySel(false); else if (kl === 'x') copySel(true); else if (kl === 'v') pasteSel();
        else if (kl === 'y' || (kl === 'z' && e.shiftKey)) doRedo(); else doUndo();
      }
      else if (mod && k === 'Enter') { e.preventDefault(); commitInput(); toggleBreak(); }
      else if (e.code === 'Space' || k === ' ') { e.preventDefault(); A.toggle(); }
      else if (k === 'Enter' || k === 'Tab') { e.preventDefault(); moveTo(i + (e.shiftKey ? -1 : 1)); }
      else if (k === 'ArrowRight') { e.preventDefault(); moveTo(e.ctrlKey || e.metaKey ? barStep(i, 1) : i + 1, e.shiftKey); }
      else if (k === 'ArrowLeft') { e.preventDefault(); moveTo(e.ctrlKey || e.metaKey ? barStep(i, -1) : i - 1, e.shiftKey); }
      else if (k === 'Escape') { e.preventDefault(); commitInput(); chart.focus({ preventScroll: true }); }
    });
    inp.addEventListener('input', function () { if (/\s/.test(inp.value)) inp.value = inp.value.replace(/\s+/g, ''); });
    inp.addEventListener('blur', function () { root.setTimeout(function () { if (document.activeElement !== inp) commitInput(); }, 0); });
    chart.addEventListener('keydown', function (e) {
      if (e.target === inp) return;
      var mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      if (mod && e.key === 'Enter') { e.preventDefault(); toggleBreak(); }
      else if (mod && k === 'c') { e.preventDefault(); copySel(false); }
      else if (mod && k === 'x') { e.preventDefault(); copySel(true); }
      else if (mod && k === 'v') { e.preventDefault(); pasteSel(); }
      else if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(); }
      else if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); doRedo(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSel(); }
      else if (mod && e.key === '0') { e.preventDefault(); beatW = null; saveW(); render(); msg('Zoom reset.'); }
      else if (e.key === 'Escape') { setSel([], null); }
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault(); e.stopPropagation(); var s = selSlots(), d = e.key === 'ArrowLeft' ? -1 : 1;
        if (!s.length) {                                              // nothing selected: start from the beat the player is at
          var base = slotAt(Math.max(0, A.playing ? A.currentPos() : A.playhead));
          if (e.shiftKey) { anchor = base; moveTo(mod ? barStep(base, d) : base + d, true); }
          else moveTo(mod ? barStep(base, d) : base + d);
          return;
        }
        var head = e.shiftKey ? (anchor === s[0] ? s[s.length - 1] : s[0]) : (d < 0 ? s[0] : s[s.length - 1]);
        moveTo(mod ? barStep(head, d) : head + d, e.shiftKey);
      }
      else if (e.key.length === 1 && !mod && selSlots().length === 1) { inp.focus({ preventScroll: true }); }      // typing starts the box
    });
    $('chartUndo').addEventListener('click', doUndo); $('chartRedo').addEventListener('click', doRedo);
    $('chartCopy').addEventListener('click', function () { commitInput(); copySel(false); }); $('chartCut').addEventListener('click', function () { commitInput(); copySel(true); });
    $('chartPaste').addEventListener('click', function () { commitInput(); pasteSel(); }); $('chartDelete').addEventListener('click', function () { commitInput(); deleteSel(); });
    $('chartBreak').addEventListener('click', function () { commitInput(); toggleBreak(); });
    $('chartRepeat').addEventListener('click', function () { commitInput(); repeatSel(); }); $('chartShift').addEventListener('click', function () { commitInput(); shiftSel(); }); $('chartShiftFrom').addEventListener('click', function () { commitInput(); shiftFrom(); });
    $('chartSelPart').addEventListener('change', function () { var p = cueRanges()[+this.value]; this.value = ''; if (p) { var r = partSlots(p); setSel(r, r[0]); scrollTo(r[0]); msg('Selected "' + p.label + '" (bars ' + p.a + '–' + p.b + ').'); } });
    $('chartPastePart').addEventListener('change', function () { var v = this.value; this.value = ''; if (v !== '') { commitInput(); pastePart(+v); } });
    $('chartPerRow').value = String(perRow);
    if ($('chartPerRow').value !== String(perRow)) { var o = document.createElement('option'); o.textContent = String(perRow); $('chartPerRow').appendChild(o); $('chartPerRow').value = String(perRow); }
    $('chartPerRow').addEventListener('change', function () { beatW = null; saveW(); perRow = this.value === 'fit' ? 'fit' : +this.value; try { root.localStorage.setItem(KR, String(perRow)); } catch (e) { /* ignore */ } commitInput(); render(); });
    root.addEventListener('resize', function () { if (perRow === 'fit') render(); });
    // Ctrl + wheel over the chart zooms the width of each beat (bars per row stays as chosen and a row always fits the panel, so it never scrolls sideways).
    chart.addEventListener('wheel', function (e) {
      if (!(e.ctrlKey || e.metaKey) || !e.deltaY) return;
      e.preventDefault();
      var cell = e.target.closest ? e.target.closest('.cbeat') : null, anyCell = cell || chart.querySelector('.cbeat');
      if (!anyCell) return;
      var cur = beatW || anyCell.getBoundingClientRect().width, n = Math.max(10, Math.min(300, cur * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      if (Math.abs(n - cur) < 0.01) return;
      var keep = cell ? +cell.dataset.i : null, cr = chart.getBoundingClientRect(), before = cell ? cell.getBoundingClientRect() : null;
      beatW = Math.round(n * 10) / 10; saveW();
      commitInput(); render();
      var real = chart.querySelector('.cbeat'); if (real && real.getBoundingClientRect().width + 0.5 < beatW) { beatW = Math.round(real.getBoundingClientRect().width * 10) / 10; saveW(); }   // rows never scroll sideways: the zoom stops at the panel width
      if (keep !== null) {
        var c2 = chart.querySelector('.cbeat[data-i="' + keep + '"]');
        if (c2) { var r2 = c2.getBoundingClientRect(); chart.scrollLeft += r2.left - before.left; chart.scrollTop += r2.top - before.top; }
      }
    }, { passive: false });
    root.setInterval(follow, 60);
    render();
  }
  CT.chart = { render: render, ops: { select: setSel, copy: copySel, paste: pasteSel, remove: deleteSel, repeat: repeatSel, shift: shiftSel, shiftFrom: shiftFrom, undo: doUndo, redo: doRedo, seekTo: seekTo, moveTo: moveTo }, state: function () { return { sel: selSlots(), clip: clip, T: T, slotBar: slotBar, slotBeat: slotBeat }; } };
  wire();
})(typeof window !== 'undefined' ? window : globalThis);
