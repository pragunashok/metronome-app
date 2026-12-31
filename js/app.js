/* UI: sections, offsets, beat grid, transport, song and project handling. */
(function (root) {
  'use strict';
  var CT = root.CT, A = CT.audio, W = CT.wave, TL = CT.tl, IO = CT.io;
  var $ = function (id) { return document.getElementById(id); };
  var LS_KEY = 'clicktrack-project-v1';
  var COL_W = 52;   // px per beat column: 44 px square cell + padding + divider

  var SEL_KEY = 'clicktrack-select-follow';
  var selFollow = true;
  try { var sv = root.localStorage.getItem(SEL_KEY); if (sv !== null) selFollow = sv === '1'; } catch (e) { /* ignore */ }
  var S = CT.state = { project: null, tl: null, sel: 0, songRef: null };

  // ---------- helpers ----------
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function round1(x) { return Math.round(x * 10) / 10; }
  function round2(x) { return Math.round(x * 100) / 100; }
  function sec() { return S.project.sections[S.sel]; }
  function isLast(i) { return i === S.project.sections.length - 1; }

  function fmtTime(t) {
    var neg = t < 0; t = Math.abs(t);
    var m = Math.floor(t / 60), s = t - m * 60;
    var str = s.toFixed(3);
    if (parseFloat(str) >= 60) { m += 1; str = '0.000'; }
    return (neg ? '-' : '') + m + ':' + (parseFloat(str) < 10 ? '0' : '') + str;
  }

  var msgTimer = null;
  function setMsg(text, kind) {
    var el = $('msg');
    el.hidden = false;
    el.className = 'msg' + (kind ? ' ' + kind : '');
    el.textContent = text;
    clearTimeout(msgTimer);
    msgTimer = setTimeout(function () { el.hidden = true; }, kind === 'err' ? 12000 : 6000);
  }

  function songRef() {
    return A.song ? { name: A.song.name, size: A.song.size, duration: A.song.duration, hash: A.song.hash } : S.songRef;
  }

  // ---------- persistence in this browser ----------
  function loadLocal() {
    try {
      var raw = root.localStorage.getItem(LS_KEY);
      if (raw) {
        var o = JSON.parse(raw);
        S.project = TL.normalizeProject(o.project);
        S.songRef = o.songRef || null;
        return;
      }
    } catch (e) { /* ignore */ }
    S.project = TL.newProject();
  }
  var changeHook = null;            // the setlist uses this to know that the loaded song was edited
  function saveLocal() {
    try { root.localStorage.setItem(LS_KEY, JSON.stringify({ project: S.project, songRef: songRef() })); } catch (e) { /* ignore */ }
    if (changeHook) changeHook();
  }

  // ---------- trim (start / end of the song; the click grid and tracks are not moved) ----------
  function r3(x) { return Math.round(x * 1000) / 1000; }
  function updateTrimUI() {
    var has = !!A.song, d = has ? A.song.duration : 0;
    ['trimStart', 'trimEnd', 'trimStartSet', 'trimEndSet', 'trimAuto', 'trimReset', 'trimThr'].forEach(function (id) { $(id).disabled = !has; });
    if (document.activeElement !== $('trimStart')) $('trimStart').value = has ? r3(A.trimStart()) : 0;
    if (document.activeElement !== $('trimEnd')) $('trimEnd').value = has ? r3(A.trimEnd()) : 0;
    var info = '';
    if (has && A.isTrimmed()) {
      info = 'Playing ' + fmtTime(A.trimEnd() - A.trimStart()) + ' of ' + fmtTime(d) + '.';
      if (S.tl.starts.length && A.trimStart() > S.tl.starts[0] + 1e-6) info += ' Clicks before the trim start are not played.';
    } else if (!has) info = 'Load a song to trim it.';
    $('trimInfo').textContent = info;
  }
  function setTrim(which, t, final) {
    if (!A.song) return;
    var d = A.song.duration;
    t = Math.max(0, Math.min(d, +t || 0));
    if (final && A.playing) A.pause();
    if (which === 'start') {
      t = Math.min(t, A.trimEnd() - 0.1);
      S.project.trimStart = t < 0.005 ? 0 : r3(t);
    } else {
      t = Math.max(t, A.trimStart() + 0.1);
      S.project.trimEnd = t > d - 0.01 ? 0 : r3(t);
    }
    if (final) { if (A.playhead < A.beginPos() || A.playhead > A.endTime()) A.playhead = A.beginPos(); rebuild(); A.onFrame(A.playhead); }
    else { updateTrimUI(); W.draw(); }
  }
  // First / last place where the song gets louder than thr (dB), from the stored peaks.
  function detectTrim(thrDb) {
    var P = A.song.peaks, lim = Math.pow(10, thrDb / 20), first = -1, last = -1, i;
    for (i = 0; i < P.nb; i++) if (Math.max(P.maxs[i], -P.mins[i]) > lim) { first = i; break; }
    for (i = P.nb - 1; i >= 0; i--) if (Math.max(P.maxs[i], -P.mins[i]) > lim) { last = i; break; }
    if (first < 0) return null;
    var d = A.song.duration;
    return { start: Math.max(0, first * P.bin / P.sr - 0.03), end: Math.min(d, (last + 1) * P.bin / P.sr + 0.15) };
  }

  // ---------- timeline rebuild ----------
  function rebuild() {
    S.tl = TL.compute(S.project, A.song ? A.song.duration : 0);
    if (S.sel >= S.project.sections.length) S.sel = S.project.sections.length - 1;
    A.resync();
    renderChips();
    updateCueInfo();
    updateReadouts();
    updateTrimUI();
    if (skipListStale()) renderSkips();
    if (CT.chords) CT.chords.onProject();
    W.refresh();
    saveLocal();
  }
  // The skip rows show times that follow the tempo map, so they are redrawn when those change.
  var skipSig = '';
  function skipListStale() {
    var sig = JSON.stringify((S.tl.cuts || []).map(function (c) { return [c.id, c.s, c.e]; })) + '|' + skips().length;
    if (sig === skipSig) return false;
    skipSig = sig; return true;
  }

  // ---------- sections list ----------
  function renderChips() {
    var box = $('chips');
    box.innerHTML = '';
    S.project.sections.forEach(function (s, i) {
      var b = document.createElement('button');
      b.className = 'chip' + (i === S.sel ? ' sel' : '');
      b.innerHTML = '<b>S' + (i + 1) + '</b> ' + round2(s.bpm) + ' BPM · ' + s.num + '/' + s.den + ' · ' + S.tl.bars[i] + ' bars<br><small>from ' + fmtTime(S.tl.starts[i]) + '</small>';
      b.addEventListener('click', function () { select(i); });
      box.appendChild(b);
    });
  }

  function select(i) {
    S.sel = i;
    renderChips();
    renderEditor();
    W.draw();
    if (A.playing && A.loopOn) A.restart();
  }

  // ---------- editor ----------
  function updateReadouts() {
    var s = sec(), i = S.sel, n = S.project.sections.length, last = isLast(i);
    $('edTitle').textContent = 'Section ' + (i + 1) + ' of ' + n;
    $('edRange').textContent = fmtTime(S.tl.starts[i]) + ' → ' + fmtTime(S.tl.ends[i]) + ' · ' + S.tl.bars[i] + ' bars · one bar = ' + round2(S.tl.barSecs[i]) + ' s';
    var cpm = s.bpm * s.den / 4;
    $('rate').textContent = 'Click rate: ' + round2(cpm) + ' clicks per minute (one click per 1/' + s.den + ' note)';
    var toEndOn = last && s.toEnd;
    $('toEndWrap').style.display = last ? '' : 'none';
    $('toEnd').checked = toEndOn;
    $('bars').disabled = toEndOn;
    if (root.document.activeElement !== $('bars')) $('bars').value = toEndOn ? S.tl.bars[i] : s.bars;
    $('alignPrev').textContent = i === 0 ? 'Start at beginning of song' : 'Align to after previous bar';
    $('offsetLabel').textContent = i === 0 ? 'Offset of the start of the song (ms)' : 'Offset before this section (ms)';
    $('offsetHint').textContent = i === 0
      ? 'Positive: the first bar starts later than the start of the audio. Negative: it starts earlier (a count-in region is added in front).'
      : 'Positive: this section starts later, leaving a gap after the previous section. Negative: it starts earlier, and clicks of the previous section that would overlap are dropped.';
    $('splitBar').max = Math.max(1, S.tl.bars[i] - 1);
  }

  function renderEditor() {
    var s = sec();
    $('bpm').value = round2(s.bpm);
    $('bpmRange').value = TL.clamp(Math.round(s.bpm), 20, 600);
    $('num').value = s.num;
    $('den').value = String(s.den);
    $('offsetMs').value = round1(s.offsetSec * 1000);
    renderGrid();
    updateReadouts();
  }

  // ---------- beat grid ----------
  var colEls = [], lastActive = -1;

  function renderGrid() {
    var s = sec(), n = s.pattern.length, box = $('beats');
    box.innerHTML = '';
    colEls = []; lastActive = -1;
    box.style.gridTemplateColumns = 'repeat(' + n + ', minmax(0, 1fr))';
    box.style.width = (n * COL_W) + 'px';
    box.style.maxWidth = '100%';
    box.style.setProperty('--numsize', (n > 24 ? 0.6 : n > 16 ? 0.75 : n > 10 ? 0.9 : 1.05) + 'rem');

    s.pattern.forEach(function (state, i) {
      var col = document.createElement('div');
      col.className = 'col';
      var num = document.createElement('div');
      num.className = 'cnum';
      num.textContent = i + 1;
      col.appendChild(num);
      TL.KINDS.forEach(function (kind) {
        var cell = document.createElement('div');
        cell.className = 'cell ' + kind + (state.indexOf(kind) >= 0 ? ' on' : '');
        cell.addEventListener('click', function () {
          var arr = s.pattern[i].slice(), p = arr.indexOf(kind);
          if (p >= 0) { arr.splice(p, 1); cell.classList.remove('on'); }
          else { arr.push(kind); cell.classList.add('on'); A.preview([kind]); }
          s.pattern[i] = TL.KINDS.filter(function (k) { return arr.indexOf(k) >= 0; });
          rebuild();
        });
        col.appendChild(cell);
      });
      box.appendChild(col);
      colEls.push(col);
    });
  }

  function highlight(pos) {
    var ev = S.tl.events, k = TL.lastIndexAtOrBefore(ev, pos), e = ev[k];
    var active = (e && e.section === S.sel && pos - e.time < 0.25 && (A.playing || pos - e.time < 0.02)) ? e.beat : -1;
    if (active !== lastActive) {
      if (lastActive >= 0 && colEls[lastActive]) colEls[lastActive].classList.remove('active');
      if (active >= 0 && colEls[active]) colEls[active].classList.add('active');
      lastActive = active;
    }
  }

  // ---------- transport ----------
  function posText(pos) {
    var ev = S.tl.events, k = TL.lastIndexAtOrBefore(ev, pos), e = ev[k];
    if (!e) return '';
    return e.countIn ? 'Count-in · beat ' + (e.beat + 1) : 'S' + (e.section + 1) + ' · bar ' + (e.bar + 1) + ' · beat ' + (e.beat + 1);
  }

  A.onFrame = function (pos) {
    $('timeDisp').textContent = fmtTime(pos);
    $('posDisp').textContent = posText(pos);
    if (A.playing) W.followPlayhead(pos);
    if (A.playing && selFollow) {
      var ai = TL.sectionAt(S.tl, pos);
      var ae = document.activeElement;
      if (ai !== S.sel && !(ae && /INPUT|SELECT|TEXTAREA/.test(ae.tagName))) {
        S.sel = ai; renderChips(); renderEditor();
      }
    }
    W.draw();
    highlight(pos);
  };
  A.onState = function () {
    var b = $('btnPlay');
    b.textContent = A.playing ? '⏸ Pause' : '▶ Play';
    b.classList.toggle('running', A.playing);
  };

  W.onSeek = function (t) {
    A.seek(t);
    var i = TL.sectionAt(S.tl, t);
    if (i !== S.sel) select(i);
  };

  // ---------- song and project files ----------
  function updateSongInfo(cmp) {
    var el = $('songInfo');
    el.className = 'hint';
    if (A.song) {
      var t = 'Song: ' + A.song.name + ' · ' + fmtTime(A.song.duration);
      if (cmp) {
        t += cmp.ok ? ' · matches the project (' + cmp.note + ')' : ' · WARNING: not the song this project was made with (' + cmp.note + ')';
        el.className = 'hint ' + (cmp.ok ? 'good' : 'warn');
      }
      el.textContent = t;
    } else if (S.songRef) {
      el.textContent = 'This project was made with "' + S.songRef.name + '" (' + fmtTime(S.songRef.duration || 0) + '). Load that song with "Load song…" to line the grid up with it.';
      el.className = 'hint warn';
    } else {
      el.textContent = 'No song loaded. You can build a click track without one, but load a song to align the click and to export click + song.';
    }
  }

  function onSongFile(file) {
    A.pause();
    $('songInfo').className = 'hint';
    $('songInfo').textContent = 'Decoding ' + file.name + '…';
    var before = S.songRef;
    A.loadSong(file).then(function () {
      S.projectName = null;                                         // a new song: the project name comes from the song again
      var cmp = IO.compareSong(before, A.song);
      S.songRef = songRef();
      requestSpeed(S.project.speed || 1);
      rebuild();
      A.playhead = A.beginPos();
      A.onFrame(A.playhead);
      W.fit();
      updateSongInfo(cmp);
    }).catch(function (err) {
      updateSongInfo(null);
      setMsg('Could not read that audio file: ' + (err && err.message ? err.message : 'unsupported format'), 'err');
    });
  }

  // ---------- backing tracks ----------
  function trackCountText() {
    var n = S.project.tracks.length;
    $('trkCount').textContent = '(' + n + ' of ' + TL.MAX_TRACKS + ')';
    $('trkAdd').disabled = n >= TL.MAX_TRACKS;
  }
  function numInput(val, step, w) {
    var i = document.createElement('input'); i.type = 'number'; i.step = step; i.value = val; i.style.width = w; return i;
  }
  function btn(txt, title, fn) {
    var b = document.createElement('button'); b.type = 'button'; b.textContent = txt; if (title) b.title = title;
    b.addEventListener('click', fn); return b;
  }
  function lab(txt, ...kids) {
    var l = document.createElement('label'); l.className = 'inline'; l.appendChild(document.createTextNode(txt + ' '));
    kids.forEach(function (k) { l.appendChild(typeof k === 'string' ? document.createTextNode(k) : k); });
    return l;
  }
  function pitchText(v) { return (+v).toFixed(2).replace(/\.?0+$/, '') || '0'; }
  function setTrackPitch(i, v) {
    var ts = S.project.tracks[i];
    ts.pitch = TL.clamp(Math.round((+v || 0) * 100) / 100, -12, 12);
    renderTracks();
    saveLocal();
    return requestSpeed(S.project.speed || 1);
  }
  function renderTracks() {
    var box = $('trkList');
    box.innerHTML = '';
    trackCountText();
    if (W.refresh) W.refresh();
    S.project.tracks.forEach(function (ts, i) {
      var t = A.tracks[i], row = document.createElement('div');
      row.className = 'trk' + (t ? '' : ' missing');
      var nm = document.createElement('span'); nm.className = 'trkname';
      nm.textContent = (i + 1) + '. ' + ts.name + (t ? '' : '  (audio not loaded)');
      nm.title = ts.name + (t ? ' · ' + fmtTime(t.duration) : '');
      row.appendChild(nm);
      row.appendChild(btn(t ? 'Replace…' : 'Load audio…', 'Choose the audio file for this track', function () { pickTrackFile(i); }));
      row.appendChild(btn('Remove', 'Remove this track from the project', function () { removeTrack(i); }));

      var off = numInput(Math.round(ts.offsetSec * 1000), 10, '6.5em');
      off.title = 'Positive: the track starts later. Negative: it skips into its beginning.';
      off.addEventListener('change', function () {
        var v = parseFloat(off.value);
        ts.offsetSec = isFinite(v) ? TL.clamp(Math.round(v) / 1000, -600, 600) : 0;
        off.value = Math.round(ts.offsetSec * 1000);
        saveLocal(); W.draw(); if (A.playing) A.restart();
      });
      row.appendChild(lab('Offset', off, 'ms'));

      var pn = numInput(pitchText(ts.pitch), 0.1, '4.6em'); pn.min = -12; pn.max = 12;
      pn.addEventListener('change', function () { var v = parseFloat(pn.value); setTrackPitch(i, isFinite(v) ? v : 0); });
      var pl = document.createElement('span'); pl.className = 'inline';
      pl.appendChild(btn('\u2212', 'Down one semitone', function () { setTrackPitch(i, ts.pitch - 1); }));
      pl.appendChild(document.createTextNode(' ')); pl.appendChild(pn); pl.appendChild(document.createTextNode(' '));
      pl.appendChild(btn('+', 'Up one semitone', function () { setTrackPitch(i, ts.pitch + 1); }));
      pl.appendChild(document.createTextNode(' semitones '));
      pl.appendChild(btn('0', 'Back to the original pitch', function () { setTrackPitch(i, 0); }));
      var pw = document.createElement('label'); pw.className = 'inline'; pw.appendChild(document.createTextNode('Pitch ')); pw.appendChild(pl);
      row.appendChild(pw);

      var vol = document.createElement('input'); vol.type = 'range'; vol.className = 'short'; vol.min = 0; vol.max = 100; vol.value = Math.round(ts.volume * 100);
      vol.addEventListener('input', function () { ts.volume = vol.value / 100; A.applyVolumes(); saveLocal(); });
      row.appendChild(lab('Volume', vol));
      var mu = document.createElement('input'); mu.type = 'checkbox'; mu.checked = ts.mute;
      mu.addEventListener('change', function () { ts.mute = mu.checked; A.applyVolumes(); saveLocal(); W.draw(); });
      row.appendChild(lab('', mu, ' mute'));
      var pan = document.createElement('input'); pan.type = 'range'; pan.className = 'short'; pan.min = -100; pan.max = 100; pan.value = Math.round(ts.pan * 100);
      pan.title = '-100 fully left, +100 fully right. Used in the export.';
      pan.addEventListener('input', function () { ts.pan = pan.value / 100; A.applyVolumes(); saveLocal(); });
      pan.addEventListener('dblclick', function () { pan.value = 0; ts.pan = 0; A.applyVolumes(); saveLocal(); });
      row.appendChild(lab('Pan', pan));
      if (skips().length) {
        var fol = document.createElement('input'); fol.type = 'checkbox';
        fol.checked = skips().every(function (k) { return k.tracks.indexOf(ts.id) >= 0; });
        fol.title = 'On: this track skips the same bars as the song. Off: it keeps playing straight through them (use for a track that was already made without those bars).';
        fol.addEventListener('change', function () {
          A.pause();
          skips().forEach(function (k) {
            var at = k.tracks.indexOf(ts.id);
            if (fol.checked && at < 0) k.tracks.push(ts.id); else if (!fol.checked && at >= 0) k.tracks.splice(at, 1);
          });
          rebuild(); renderSkips();
        });
        row.appendChild(lab('', fol, ' follows skips'));
      }
      box.appendChild(row);
    });
  }
  // ---------- skips ----------
  function skips() { return S.project.skips || (S.project.skips = []); }
  function barText(x) { return String(Math.round(x * 100) / 100); }
  function skipOverlap(k) {
    var a = k.from, b = k.to, hit = null;
    skips().forEach(function (o) { if (o !== k && a < o.to - 1e-9 && b > o.from + 1e-9) hit = o; });
    return hit;
  }
  function renderSkips() {
    var list = $('skipList'), ks = skips();
    list.innerHTML = '';
    $('skipCount').textContent = ks.length ? '(' + ks.length + ')' : '';
    $('skipEmpty').hidden = ks.length > 0;
    $('skipHint').hidden = ks.length === 0;
    var total = TL.totalBars(S.tl);
    ks.forEach(function (k, i) {
      var row = document.createElement('div'); row.className = 'trk';
      var from = numInput(barText(k.from), 0.25, '5.5em'); from.min = 1;
      var to = numInput(barText(k.to), 0.25, '5.5em'); to.min = 1;
      var fade = numInput(k.fade, 5, '5em'); fade.min = 0; fade.max = 2000;
      function apply(fn) {
        A.pause();
        var keep = { from: k.from, to: k.to, fade: k.fade };
        fn();
        var nk = TL.normalizeSkip({ id: k.id, from: k.from, to: k.to, fade: k.fade, tracks: k.tracks });
        if (!nk) { k.from = keep.from; k.to = keep.to; k.fade = keep.fade; setMsg('A skip needs the second bar to be after the first.', 'err'); renderSkips(); return; }
        k.from = nk.from; k.to = nk.to; k.fade = nk.fade;
        if (skipOverlap(k)) { k.from = keep.from; k.to = keep.to; k.fade = keep.fade; setMsg('Skips cannot overlap.', 'err'); renderSkips(); return; }
        rebuild(); renderSkips();
      }
      from.addEventListener('change', function () { apply(function () { k.from = parseFloat(from.value); }); });
      to.addEventListener('change', function () { apply(function () { k.to = parseFloat(to.value); }); });
      fade.addEventListener('change', function () { apply(function () { k.fade = parseFloat(fade.value); }); });
      row.appendChild(document.createTextNode((i + 1) + '.  Skip from bar '));
      row.appendChild(from); row.appendChild(document.createTextNode(' to bar ')); row.appendChild(to);
      row.appendChild(lab('Crossfade', fade, 'ms'));
      var cut = null;
      S.tl.cuts.forEach(function (c) { if (c.id === k.id) cut = c; });
      var info = document.createElement('span'); info.className = 'hint'; info.style.margin = '0';
      if (cut) {
        var nb = k.to - k.from;
        info.textContent = barText(nb) + (nb === 1 ? ' bar' : ' bars') + ' · ' + fmtTime(cut.e - cut.s).replace(/\.\d+$/, '') + ' removed · ' + fmtTime(cut.s).replace(/\.\d+$/, '') + ' → ' + fmtTime(cut.e).replace(/\.\d+$/, '');
        if (k.from >= total + 1) info.textContent = 'Beyond the end of the song: nothing is skipped.';
        else if (nb % 1 !== 0 && false) info.textContent += '';
      } else info.textContent = 'Nothing to skip here.';
      row.appendChild(info);
      row.appendChild(btn('Remove', 'Take this skip out', function () { A.pause(); skips().splice(i, 1); rebuild(); renderSkips(); renderTracks(); }));
      list.appendChild(row);
    });
  }
  function addSkip() {
    A.pause();
    var pos = A.playhead, from = Math.max(1, TL.barAt(S.tl, Math.max(0, pos))), total = TL.totalBars(S.tl);
    var to = Math.min(from + 4, total + 1);
    if (!(to > from)) { from = Math.max(1, total - 3); to = total + 1; }
    var k = TL.normalizeSkip({ from: from, to: to, fade: 10, tracks: S.project.tracks.map(function (t) { return t.id; }) });
    if (!k) { setMsg('Could not add a skip here.', 'err'); return; }
    var guard = 0;
    while (skipOverlap(k) && guard++ < 200) { k.from += 4; k.to += 4; }       // find free bars after it
    if (skipOverlap(k)) { setMsg('There is no free place for another skip.', 'err'); return; }
    skips().push(k);
    rebuild(); renderSkips(); renderTracks();
  }

  var trackSlot = -1;
  function pickTrackFile(i) { trackSlot = i; $('trkFile').click(); }
  function loadTrackFile(file) {
    var slot = trackSlot; trackSlot = -1;
    var adding = slot < 0;
    if (adding && S.project.tracks.length >= TL.MAX_TRACKS) { setMsg('A project can have up to ' + TL.MAX_TRACKS + ' backing tracks.', 'err'); return Promise.resolve(false); }
    A.pause();
    setMsg('Decoding ' + file.name + '…', 'ok');
    return A.makeTrack(file).then(function (t) {
      if (adding) {
        A.tracks.push(t);
        S.project.tracks.push(TL.normalizeTrack({ name: file.name }));
      } else {
        A.disposeTrack(A.tracks[slot]);
        A.tracks[slot] = t;
        S.project.tracks[slot].name = file.name;
      }
      renderTracks(); A.applyVolumes(); saveLocal();
      setMsg('Loaded ' + file.name + ' (' + fmtTime(t.duration) + ').', 'ok');
      return requestSpeed(S.project.speed || 1).then(function () { return true; });
    }).catch(function (e) { setMsg('Could not read that audio file: ' + (e && e.message ? e.message : 'unsupported format'), 'err'); });
  }
  function removeTrack(i) {
    A.pause();
    A.disposeTrack(A.tracks[i]);
    A.tracks.splice(i, 1);
    S.project.tracks.splice(i, 1);
    renderTracks(); saveLocal();
  }

  // ---------- voice cues ----------
  function cueWordList() {
    return Object.keys(CT.voiceClips || {}).filter(function (k) { return !/^\d+$/.test(k); });
  }
  function saveCues() { A.resync(); W.draw(); saveLocal(); }

  function capWord(k) { return k.charAt(0).toUpperCase() + k.slice(1); }

  function cueProblem(c) {
    var p = TL.parseLabel(c.label, A.voiceKnown);
    var tl = S.tl, total = TL.totalBars(tl);
    if (c.bar > total) return 'Bar ' + c.bar + ' is past the end of the click track (' + total + ' bars).';
    if (c.bar - 1 + (S.project.countInBars || 0) < 1) return 'Nothing plays before bar 1. Turn on a count-in to hear this cue.';
    if (c.style === 'custom') return '';
    if (c.style !== 'count' && p.unknown.length) return 'No voice clip for: ' + p.unknown.join(', ');
    if (c.style !== 'count' && !p.keys.length) return 'Type a label (see the word list below).';
    return '';
  }

  function updateCueInfo() {
    var rows = $('cueList').children;
    for (var i = 0; i < rows.length && i < S.project.cues.length; i++) {
      var c = S.project.cues[i], t = TL.barStart(S.tl, c.bar);
      rows[i].querySelector('.cuetime').textContent = t === null ? '—' : fmtTime(t);
      var prob = cueProblem(c);
      rows[i].querySelector('.cuewarn').textContent = prob;
      rows[i].querySelector('.cuelabel').classList.toggle('bad', !!prob && c.style !== 'count');
      if (c.style === 'custom') {
        var sig = [];
        for (var jj = 0; jj < c.lead; jj++) sig.push(TL.barBeatCount(S.tl, S.project, c.bar - c.lead + jj));
        if (rows[i].dataset.sig !== sig.join(',') && !rows[i].contains(document.activeElement)) renderCueGrid(rows[i], c);
      }
    }
    $('cueHint').textContent = S.project.cues.length
      ? 'The bar number is where the part starts. The voice speaks in the bar(s) before it (type to combine words such as "Hit and Drop", or choose "custom count" to place each word on a beat yourself): the name on beat 1, then the counts. In fast bars some counts are skipped so words never overlap.'
      : 'No cues yet. Move the playhead to where a new part starts (verse, chorus…) and press "Add cue at playhead".';
    $('cueHint').textContent += ' Words available: ' + cueWordList().join(', ') + '. Combine them, e.g. "Hit and Drop".';
  }

  function renderCues() {
    var box = $('cueList');
    box.innerHTML = '';
    S.project.cues.forEach(function (c, i) {
      var row = document.createElement('div');
      row.className = 'cuerow';
      row.innerHTML =
        '<label class="inline">Bar <input type="number" class="cuebar" min="1" max="9999"></label>' +
        '<span class="cuetime"></span>' +
        '<label class="inline cuesay">Say <input type="text" class="cuelabel" list="cueWords" maxlength="60"></label>' +
        '<label class="inline">Lead-in <select class="cuelead"><option value="1">1 bar</option><option value="2">2 bars</option><option value="3">3 bars</option><option value="4">4 bars</option></select></label>' +
        '<label class="inline"><select class="cuestyle"><option value="full">name + count</option><option value="name">name only</option><option value="count">count only</option><option value="custom">custom count</option></select></label>' +
        '<button class="cueplay" title="Play from a bar before the lead-in">▶</button>' +
        '<button class="cuedel danger" title="Delete this cue">✕</button>' +
        '<span class="cuewarn"></span>' +
        '<div class="cuegrid"></div>';
      var q = function (s) { return row.querySelector(s); };
      q('.cuebar').value = c.bar;
      q('.cuelabel').value = c.label;
      q('.cuelead').value = String(c.lead);
      q('.cuestyle').value = c.style;
      q('.cuebar').addEventListener('input', function () {
        var v = parseInt(this.value, 10);
        if (!(v >= 1)) return;
        c.bar = TL.clamp(v, 1, 9999); updateCueInfo(); saveCues();
      });
      q('.cuebar').addEventListener('change', function () { this.value = c.bar; sortCues(); });
      q('.cuelabel').addEventListener('input', function () { c.label = this.value; updateCueInfo(); saveCues(); });
      // Typing: clear the box on focus so the browser's suggestion list shows every word, put the text back if nothing was chosen.
      q('.cuelabel').addEventListener('focus', function () { this.dataset.old = this.value; this.value = ''; });
      q('.cuelabel').addEventListener('blur', function () { if (this.value === '') this.value = c.label; });
      q('.cuelead').addEventListener('change', function () {
        c.lead = +this.value;
        if (c.style === 'custom') fitCustomRows(c);
        renderCueGrid(row, c); saveCues();
      });
      q('.cuestyle').addEventListener('change', function () {
        var prev = c.style;
        c.style = this.value;
        if (c.style === 'custom' && !c.custom) c.custom = TL.prefillCustom(S.tl, S.project, Object.assign({}, c, { style: prev }));
        if (c.style === 'custom') fitCustomRows(c);
        renderCueGrid(row, c); updateCueInfo(); saveCues();
      });
      q('.cueplay').addEventListener('click', function () {
        var t = TL.barStart(S.tl, Math.max(1, c.bar - c.lead - 1));
        if (t === null) return;
        A.pause();
        A.playhead = t;
        W.onSeek(t);
        A.start();
      });
      q('.cuedel').addEventListener('click', function () {
        S.project.cues.splice(S.project.cues.indexOf(c), 1);
        renderCues(); saveCues();
      });
      box.appendChild(row);
      renderCueGrid(row, c);
    });
    updateCueInfo();
  }

  // ----- custom count grid (one cell per beat; each cell is a dropdown with the word to speak) -----
  function fitCustomRows(c) {
    if (!c.custom) c.custom = [];
    while (c.custom.length < c.lead) {
      var j = c.custom.length, n = TL.barBeatCount(S.tl, S.project, c.bar - c.lead + j), row = [];
      for (var b = 0; b < n; b++) row.push(b < 32 ? String(b + 1) : '');
      c.custom.push(row);
    }
    c.custom.length = c.lead;
  }

  function cellWords() {
    var nums = [];
    for (var i = 1; i <= 32; i++) nums.push(String(i));
    return cueWordList().concat(nums);
  }

  function renderCueGrid(row, c) {
    var grid = row.querySelector('.cuegrid'), custom = c.style === 'custom';
    row.classList.toggle('iscustom', custom);
    grid.innerHTML = '';
    if (!custom) { row.dataset.sig = ''; return; }
    var words = cellWords(), sig = [];
    for (var j = 0; j < c.lead; j++) {
      (function (j) {
        var g = c.bar - c.lead + j, n = TL.barBeatCount(S.tl, S.project, g);
        sig.push(n);
        var line = document.createElement('div');
        line.className = 'cugrow';
        var t = TL.barStart(S.tl, g);
        line.innerHTML = '<span class="cugl">' + (g >= 1 ? 'Bar ' + g : 'Count-in') + (t === null ? '' : ' · ' + fmtTime(t)) + '</span><div class="cugcells"></div>';
        var cells = line.querySelector('.cugcells');
        var data = c.custom[j] || (c.custom[j] = []);
        for (var b = 0; b < n; b++) {
          (function (b) {
            var cell = document.createElement('div');
            cell.className = 'cugcell';
            var sel = document.createElement('select');
            sel.innerHTML = '<option value="">—</option>' + words.map(function (k) { return '<option value="' + k + '">' + capWord(k) + '</option>'; }).join('');
            sel.value = data[b] || '';
            cell.innerHTML = '<span class="cugbeat">' + (b + 1) + '</span>';
            cell.appendChild(sel);
            function paint() { cell.classList.toggle('on', !!sel.value); sel.title = sel.value ? capWord(sel.value) : 'Silent'; }
            paint();
            sel.addEventListener('change', function () {
              while (data.length < n) data.push('');
              data[b] = sel.value; paint(); saveCues();
            });
            cells.appendChild(cell);
          })(b);
        }
        grid.appendChild(line);
      })(j);
    }
    row.dataset.sig = sig.join(',');
  }

  function sortCues() {
    S.project.cues.sort(function (a, b) { return a.bar - b.bar; });
    renderCues(); saveCues();
  }

  function fillCueWords() {
    var dl = $('cueWords');
    dl.innerHTML = '';
    cueWordList().forEach(function (k) {
      var o = document.createElement('option');
      o.value = capWord(k);
      dl.appendChild(o);
    });
  }

  // ---------- speed ----------
  var speedToken = 0, speedResume = false;
  function showSpeed(v) { $('speedRange').value = v; $('speedNum').value = (+v).toFixed(2); }
  function showPitch(v) { $('pitchRange').value = v; $('pitchNum').value = (+v).toFixed(2).replace(/\.?0+$/, '') || '0'; }
  function requestPitch(v) {
    S.project.pitch = TL.clamp(Math.round((+v || 0) * 100) / 100, -12, 12);
    showPitch(S.project.pitch);
    return requestSpeed(S.project.speed || 1);
  }
  function requestSpeed(v) {
    v = TL.clamp(Math.round((+v || 1) * 1000) / 1000, 0.5, 2);
    var pt = S.project.pitch || 0;
    S.project.speed = v;
    showSpeed(v); showPitch(pt);
    saveLocal();
    var tok = ++speedToken;
    if (A.playing) speedResume = true;
    var tp = S.project.tracks.some(function (t) { return t.pitch; });
    var needs = (!!A.song || A.tracks.some(Boolean)) && (v !== 1 || pt !== 0 || tp);
    if (needs) { $('btnPlay').disabled = true; $('btnExport').disabled = true; $('speedMsg').textContent = 'Preparing song…'; }
    return A.setSpeed(v, function (p) {
      if (tok === speedToken) $('speedMsg').textContent = 'Preparing song… ' + Math.round(p * 100) + '%';
    }, pt).then(function (done) {
      if (tok !== speedToken) return;               // a newer request replaced this one
      if (!A.isApplied(done, pt)) A.commitSpeed(done, speedResume, pt);
      speedResume = false;
      $('btnPlay').disabled = false; $('btnExport').disabled = false;
      $('speedMsg').textContent = '';
    }).catch(function (e) {
      if (tok !== speedToken) return;
      $('btnPlay').disabled = false; $('btnExport').disabled = false;
      $('speedMsg').textContent = '';
      setMsg('Could not prepare the song: ' + (e && e.message ? e.message : e), 'err');
    });
  }

  function syncSettingsUI() {
    var p = S.project;
    var speedDone = requestSpeed(p.speed || 1);
    $('clickVol').value = Math.round(p.clickVolume * 100);
    $('voiceVol').value = Math.round(p.voiceVolume * 100);
    A.voiceVol = p.voiceVolume;
    $('songVol').value = Math.round(p.songVolume * 100);
    $('countIn').value = String(p.countInBars);
    A.clickVol = p.clickVolume; A.songVol = p.songVolume;
    $('clickPan').value = Math.round(p.clickPan * 100); $('songPan').value = Math.round(p.songPan * 100);
    $('cuePan').value = Math.round(p.voicePan * 100);
    A.clickPan = p.clickPan; A.songPan = p.songPan; A.voicePan = p.voicePan;
    renderTracks();
    A.applyVolumes();
    return speedDone;
  }

  // Puts a prepared setlist entry on screen: { project, songRef, song, tracks } (already decoded, and stretched if needed).
  function adoptPrepared(prep) {
    A.pause();
    var old = A.tracks;
    A.useSong(prep.song);
    old.forEach(function (t) { A.disposeTrack(t); });
    A.tracks = prep.tracks;
    S.project = TL.normalizeProject(prep.project); S.songRef = prep.songRef; S.sel = 0;
    S.tl = TL.compute(S.project, A.song ? A.song.duration : 0);
    if (CT.resetDetect) CT.resetDetect();
    renderCues();
    var ready = syncSettingsUI();
    rebuild();
    renderEditor();
    A.playhead = A.beginPos();
    A.onFrame(A.playhead);
    W.fit();
    updateSongInfo(IO.compareSong(S.songRef, A.song));
    return ready;
  }

  // A copy of what is on screen, in the form a setlist entry keeps: settings plus the original audio files.
  function snapshotCurrent() {
    function fileOf(o) { return o && o.bytes ? new root.File([o.bytes], o.name, { type: o.type || '' }) : null; }
    return {
      project: clone(S.project),
      songRef: songRef(),
      songFile: fileOf(A.song),
      trackFiles: S.project.tracks.map(function (ts, i) { return fileOf(A.tracks[i]); })
    };
  }

  function onProjectFile(file) {
    file.text().then(function (txt) {
      var r = IO.parseProject(txt);
      A.pause();
      var songStep = Promise.resolve();
      if (r.songFile) {
        $('songInfo').className = 'hint';
        $('songInfo').textContent = 'Decoding the song stored in the project…';
        songStep = A.loadSong(r.songFile);
      }
      return songStep.then(function () {
        return Promise.all(r.trackFiles.map(function (f) { return f ? A.makeTrack(f) : null; }));
      }).then(function (objs) { r.trackObjs = objs; return r; });
    }).then(function (r) {
      if (CT.setlist) CT.setlist.leave();        // keeps edits made to the setlist song that was on screen
      A.tracks.forEach(function (t) { A.disposeTrack(t); });
      A.tracks = r.project.tracks.map(function (ts, i) { return r.trackObjs[i] || null; });
      S.project = r.project; S.songRef = r.songRef; S.sel = 0;
      S.projectName = file.name.replace(/\.clicktrack\.json$/i, '').replace(/\.json$/i, '');   // "Save project" suggests this name again
      S.tl = TL.compute(S.project, A.song ? A.song.duration : 0);   // keep the timeline in step before anything redraws
      renderCues();
      syncSettingsUI();
      rebuild();
      renderEditor();
      A.playhead = A.beginPos();
      A.onFrame(A.playhead);
      W.fit();
      updateSongInfo(IO.compareSong(S.songRef, A.song));
      setMsg('Opened ' + file.name + (r.songFile ? ' (song included).' : '.'), 'ok');
    }).catch(function (e) { setMsg('Could not open project: ' + e.message, 'err'); });
  }

  // Left/Right arrows: jump to the previous/next click position (works paused or playing).
  function stepBeat(dir) {
    var ev = S.tl.events;
    if (!ev.length) return;
    var pos = A.currentPos(), i = TL.lastIndexAtOrBefore(ev, pos), target;
    if (dir > 0) {
      target = ev[Math.min(i + 1, ev.length - 1)].time;
    } else if (i < 0) {
      target = ev[0].time;
    } else {
      var gap = i + 1 < ev.length ? ev[i + 1].time - ev[i].time : 0.5;
      // Just after a beat starts, "previous" means the one before it; late in a beat, it means this beat's start.
      var j = (pos - ev[i].time > 0.5 * gap) ? i : Math.max(0, i - 1);
      target = ev[j].time;
    }
    W.onSeek(target);
  }

  // ---------- wiring ----------
  function wire() {
    // files
    $('btnNewProj').addEventListener('click', function () {
      if (!root.confirm('Start a new project? The current project and song are cleared from this page. Save the project first if you want to keep it.')) return;
      A.stop && A.stop();
      try { root.localStorage.removeItem(LS_KEY); } catch (e) { /* ignore */ }
      if (CT.setlist) CT.setlist.allowUnload = true;
      root.location.reload();
    });
    $('btnLoadSong').addEventListener('click', function () { $('songFile').click(); });
    $('songFile').addEventListener('change', function () { if (this.files[0]) onSongFile(this.files[0]); this.value = ''; });
    $('btnOpenProj').addEventListener('click', function () { $('projFile').click(); });
    $('projFile').addEventListener('change', function () { if (this.files[0]) onProjectFile(this.files[0]); this.value = ''; });
    $('btnSaveProj').addEventListener('click', function () {
      IO.saveProject().then(function (how) {
        if (how === false) { setMsg('Save cancelled.', ''); return; }
        setMsg(($('embedSong').checked ? 'Project saved with the song included.' : 'Project saved without the song. Keep it next to the song file.') + (how === 'picker' ? '' : ' It went to your Downloads folder.'), 'ok');
      }).catch(function (e) { setMsg('Could not save the project: ' + (e && e.message || e), 'err'); });
    });

    W.onTrim = setTrim;
    $('trimStart').addEventListener('change', function () { setTrim('start', this.value, true); });
    $('trimEnd').addEventListener('change', function () { setTrim('end', this.value, true); });
    $('trimStartSet').addEventListener('click', function () { setTrim('start', A.playing ? A.currentPos() : A.playhead, true); });
    $('trimEndSet').addEventListener('click', function () { setTrim('end', A.playing ? A.currentPos() : A.playhead, true); });
    $('trimReset').addEventListener('click', function () { setTrim('start', 0, true); setTrim('end', A.song ? A.song.duration : 0, true); });
    $('trimAuto').addEventListener('click', function () {
      if (!A.song) return;
      var r = detectTrim(+$('trimThr').value);
      if (!r) { setMsg('The whole song is quieter than ' + $('trimThr').value + ' dB, so nothing was trimmed.', 'err'); return; }
      setTrim('start', r.start, true); setTrim('end', r.end, true);
      var msg = 'Trimmed to ' + fmtTime(A.trimStart()) + ' – ' + fmtTime(A.trimEnd()) + '.';
      if (S.tl.starts.length && A.trimStart() > S.tl.starts[0] + 1e-6) msg += ' The first section starts before that, so its early clicks are skipped.';
      setMsg(msg, 'ok');
    });
    $('btnExport').addEventListener('click', function () {
      var btn = this;
      A.pause();
      IO.askWhere(IO.mp3Name()).then(function (where) {            // ask where to save first, while the click is fresh
        if (where === false) { setMsg('Export cancelled.', ''); return; }
        btn.disabled = true;
        $('exportRow').hidden = false;
        $('exportProg').value = 0;
        $('exportMsg').textContent = 'Rendering…';
        setTimeout(function () {
          IO.exportMp3(+$('kbps').value, function (p) {
            $('exportProg').value = p * 100;
            $('exportMsg').textContent = 'Encoding… ' + Math.round(p * 100) + '%';
          }, where).then(function (r) {
            setMsg('Exported ' + fmtTime(r.seconds) + ' (' + (r.bytes / 1048576).toFixed(1) + ' MB). Pan, volume and pitch are as set in the project.' + (r.how === 'picker' ? '' : ' It went to your Downloads folder.'), 'ok');
          }).catch(function (e) {
            setMsg('Export failed: ' + e.message, 'err');
          }).then(function () {
            btn.disabled = false;
            $('exportRow').hidden = true;
          });
        }, 30);
      });
    });


    // ---------- drag and drop: the song goes on the waveform, backing tracks on the Backing tracks panel ----------
    function isAudioFile(f) { return /^audio\//.test(f.type) || /\.(mp3|wav|flac|ogg|oga|m4a|aac|opus|wma|aif|aiff)$/i.test(f.name); }
    function hasFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0; }
    function zoneOf(e) { return e.target && e.target.closest ? e.target.closest('.dropzone') : null; }
    var dragDepth = 0, dragZone = null;
    function setZone(z) {
      if (dragZone === z) return;
      if (dragZone) dragZone.classList.remove('dropping');
      dragZone = z;
      if (z) z.classList.add('dropping');
    }
    root.addEventListener('dragenter', function (e) { if (hasFiles(e)) { e.preventDefault(); dragDepth++; } });
    root.addEventListener('dragover', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();                                   // also stops the browser from opening a file dropped elsewhere
      var z = zoneOf(e);
      e.dataTransfer.dropEffect = z ? 'copy' : 'none';
      setZone(z);
    });
    root.addEventListener('dragleave', function (e) { if (hasFiles(e)) { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) setZone(null); } });
    root.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      var z = zoneOf(e); dragDepth = 0; setZone(null);
      var files = Array.prototype.slice.call(e.dataTransfer.files || []);
      if (!z) { setMsg('Drop the song on the waveform, backing tracks on the Backing tracks panel, or project files and .setlist.zip files on the Setlist.', 'err'); return; }
      if (z.id === 'slPanel') { if (CT.setlist) CT.setlist.addFiles(files); return; }
      var audio = files.filter(isAudioFile);
      if (!audio.length) { setMsg('That is not an audio file (mp3, wav, flac, ogg, m4a…).', 'err'); return; }
      if (z.id === 'wfPanel') {
        onSongFile(audio[0]);
        if (audio.length > 1) setTimeout(function () { setMsg('Loaded ' + audio[0].name + ' as the song. Only one song can be loaded, so the other ' + (audio.length - 1) + ' file(s) were ignored.', 'ok'); }, 0);
      } else {
        var room = TL.MAX_TRACKS - S.project.tracks.length, take = audio.slice(0, Math.max(0, room)), chain = Promise.resolve();
        take.forEach(function (f) { chain = chain.then(function () { trackSlot = -1; return loadTrackFile(f); }); });
        chain.then(function () {
          if (audio.length > take.length) setMsg('Added ' + take.length + ' track(s). A project can have up to ' + TL.MAX_TRACKS + ' backing tracks, so ' + (audio.length - take.length) + ' file(s) were skipped.', 'err');
          else if (!take.length) setMsg('A project can have up to ' + TL.MAX_TRACKS + ' backing tracks.', 'err');
        });
      }
    });

    // backing tracks
    makeCollapsible('trkPanel', 'trkToggle', 'clicktrack-tracks-collapsed', 'the Backing tracks panel');
    $('trkAdd').addEventListener('click', function () { pickTrackFile(-1); });
    $('trkFile').addEventListener('change', function () { if (this.files[0]) loadTrackFile(this.files[0]); this.value = ''; });
    $('clickPan').addEventListener('input', function () { S.project.clickPan = this.value / 100; A.clickPan = S.project.clickPan; A.applyVolumes(); saveLocal(); });
    $('songPan').addEventListener('input', function () { S.project.songPan = this.value / 100; A.songPan = S.project.songPan; A.applyVolumes(); saveLocal(); });
    $('cuePan').addEventListener('input', function () { S.project.voicePan = this.value / 100; A.voicePan = S.project.voicePan; A.applyVolumes(); saveLocal(); });
    $('cuePan').addEventListener('dblclick', function () { this.value = 0; this.dispatchEvent(new Event('input')); });
    makeCollapsible('mixPanel', 'mixToggle', 'clicktrack-mix-collapsed', 'the Mix panel');
    $('clickPan').addEventListener('dblclick', function () { this.value = 0; this.dispatchEvent(new Event('input')); });
    $('songPan').addEventListener('dblclick', function () { this.value = 0; this.dispatchEvent(new Event('input')); });

    // transport
    $('btnPlay').addEventListener('click', function () { A.toggle(); });
    $('btnStop').addEventListener('click', function () { A.stop(); });
    $('zoomIn').addEventListener('click', function () { W.zoomBy(1.4); });
    $('zoomOut').addEventListener('click', function () { W.zoomBy(1 / 1.4); });
    $('zoomFit').addEventListener('click', function () { W.fit(); });
    $('selFollow').checked = selFollow;
    $('selFollow').addEventListener('change', function () {
      selFollow = this.checked;
      try { root.localStorage.setItem(SEL_KEY, selFollow ? '1' : '0'); } catch (e) { /* ignore */ }
    });
    $('speedRange').addEventListener('input', function () { $('speedNum').value = (+this.value).toFixed(2); });
    $('speedRange').addEventListener('change', function () { requestSpeed(+this.value); });
    $('speedNum').addEventListener('change', function () {
      var v = parseFloat(this.value);
      if (!isFinite(v)) { showSpeed(S.project.speed || 1); return; }
      requestSpeed(v);
    });
    $('speedReset').addEventListener('click', function () { requestSpeed(1); });
    $('pitchRange').addEventListener('input', function () { $('pitchNum').value = (+this.value).toString(); });
    $('pitchRange').addEventListener('change', function () { requestPitch(+this.value); });
    $('pitchNum').addEventListener('change', function () {
      var v = parseFloat(this.value);
      if (!isFinite(v)) { showPitch(S.project.pitch || 0); return; }
      requestPitch(v);
    });
    $('pitchDown').addEventListener('click', function () { requestPitch((S.project.pitch || 0) - 1); });
    $('pitchUp').addEventListener('click', function () { requestPitch((S.project.pitch || 0) + 1); });
    $('pitchReset').addEventListener('click', function () { requestPitch(0); });
    $('follow').addEventListener('change', function () { W.follow = this.checked; });
    $('loopSec').addEventListener('change', function () { A.loopOn = this.checked; if (A.playing) A.restart(); });

    $('clickVol').addEventListener('input', function () { S.project.clickVolume = this.value / 100; A.clickVol = S.project.clickVolume; A.applyVolumes(); saveLocal(); });
    $('songVol').addEventListener('input', function () { S.project.songVolume = this.value / 100; A.songVol = S.project.songVolume; A.applyVolumes(); saveLocal(); });
    // Collapsible panels: the arrow button hides everything but the title; the state is remembered.
    function makeCollapsible(panelId, btnId, key, name) {
      var panel = $(panelId), btn = $(btnId);
      function set(c) {
        panel.classList.toggle('collapsed', c);
        btn.innerHTML = c ? '&#9656;' : '&#9662;';
        btn.setAttribute('aria-expanded', c ? 'false' : 'true');
        btn.title = (c ? 'Expand ' : 'Collapse ') + name;
      }
      try { set(root.localStorage.getItem(key) === '1'); } catch (e) { /* ignore */ }
      btn.addEventListener('click', function () {
        var c = !panel.classList.contains('collapsed');
        set(c);
        try { root.localStorage.setItem(key, c ? '1' : '0'); } catch (e) { /* ignore */ }
      });
    }
    makeCollapsible('secPanel', 'secToggle', 'clicktrack-sections-collapsed', 'the Sections panel');
    makeCollapsible('skipPanel', 'skipToggle', 'clicktrack-skips-collapsed', 'the Skips panel');
    $('skipAdd').addEventListener('click', addSkip);
    makeCollapsible('editor', 'edToggle', 'clicktrack-editor-collapsed', 'the section editor');
    makeCollapsible('cuePanel', 'cueToggle', 'clicktrack-cues-collapsed', 'the Voice cues panel');

    // ---------- tempo detection ----------
    var det = { res: null, busy: false, undo: null, firstBase: 0 };
    makeCollapsible('detPanel', 'detToggle', 'clicktrack-detect-collapsed', 'the Detect tempo panel');
    function detBeatSec() { var m = parseFloat($('detMult').value), b = det.res.segments[0].bpm * m; return 60 / b; }
    function detOpts() {
      var s0 = S.project.sections[0], accept = [];
      document.querySelectorAll('#detChanges input[type=checkbox]').forEach(function (c) { accept.push(c.checked); });
      var f = parseFloat($('detFirst').value);
      return { num: s0.num, den: s0.den, mult: parseFloat($('detMult').value), accept: accept, firstMs: isNaN(f) ? null : f };
    }
    function detShow() {
      var r = det.res; if (!r) return;
      var o = detOpts();
      var built = CT.tempo.buildSections(r, o);
      $('detTempo').textContent = built.sections.length === 1
        ? round2(built.sections[0].bpm) + ' BPM'
        : built.sections.map(function (s) { return round2(s.bpm); }).join(' → ') + ' BPM';
      var conf = r.confidence === 'high' ? 'confident' : r.confidence === 'medium' ? 'fairly sure' : 'unsure: the beat is weak or uneven';
      $('detConf').textContent = '(' + conf + ')' + (r.segments.length > 1 || r.confidence !== 'low' ? '' : '');
    }
    function detRenderChanges() {
      var box = $('detChanges'); box.innerHTML = '';
      var r = det.res, o = detOpts();
      if (!r.changes.length) { box.innerHTML = '<div class="hint">No tempo changes found.</div>'; return; }
      var all = []; r.changes.forEach(function () { all.push(true); });
      var built = CT.tempo.buildSections(r, { num: o.num, den: o.den, mult: o.mult, firstMs: o.firstMs, accept: all });
      var h = document.createElement('div'); h.className = 'hint'; h.textContent = 'Tempo changes found. Untick any you do not want.'; box.appendChild(h);
      built.changes.forEach(function (c, i) {
        var row = document.createElement('label'); row.className = 'inline'; row.style.display = 'block';
        var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
        cb.addEventListener('change', detShow);
        row.appendChild(cb);
        var where = c.onBar ? 'Bar ' + c.bar : 'Bar ' + (c.bar - 1) + ', beat ' + c.beat;
        var t = document.createElement('span');
        t.textContent = ' ' + where + ' (' + fmtTime(c.time) + '): ' + round2(c.from) + ' → ' + round2(c.to) + ' BPM' + (c.onBar ? '' : '  · not on a bar line, check the time signature');
        row.appendChild(t);
        var go = document.createElement('button'); go.textContent = 'Go to'; go.style.marginLeft = '.5rem';
        go.addEventListener('click', function (e) { e.preventDefault(); A.seek(Math.max(0, c.time - 1)); });
        row.appendChild(go);
        box.appendChild(row);
      });
    }
    function detReset() { det.res = null; $('detOut').hidden = true; $('detMsg').textContent = 'Finds the tempo, where the first beat falls and any jumps in tempo. Works best on programmed songs with a steady beat. Slow drifts are averaged, not followed. The time signature is taken from Section 1.'; }
    $('detRun').addEventListener('click', function () {
      if (det.busy) return;
      if (!A.song) { $('detMsg').textContent = 'Load a song first.'; return; }
      det.busy = true; $('detRun').disabled = true; $('detOut').hidden = true;
      CT.tempo.analyze(A.song.buffer, function (p, m) { $('detMsg').textContent = m + ' ' + Math.round(p * 100) + '%'; }).then(function (r) {
        det.busy = false; $('detRun').disabled = false;
        if (!r.ok) { $('detMsg').textContent = r.reason || 'Could not find a steady tempo.'; return; }
        det.res = r;
        $('detMsg').textContent = 'Done. Check the result below, then press Apply. The tempo is a best guess: if it is half or double of what you count, change "Read the tempo as".';
        $('detMult').value = '1';
        $('detFirst').value = Math.round(r.firstBeat * 1000);
        det.firstBase = r.firstBeat;
        $('detOut').hidden = false;
        detRenderChanges(); detShow();
      }, function (e) { det.busy = false; $('detRun').disabled = false; $('detMsg').textContent = 'Detection failed: ' + (e && e.message || e); });
    });
    $('detMult').addEventListener('change', function () { detRenderChanges(); detShow(); });
    $('detFirst').addEventListener('input', detShow);
    function nudgeFirst(dir) {
      if (!det.res) return;
      var ms = parseFloat($('detFirst').value); if (isNaN(ms)) ms = det.res.firstBeat * 1000;
      var p = detBeatSec() * 1000; ms += dir * p;
      if (ms < 0) ms += p * Math.ceil(-ms / p);
      $('detFirst').value = Math.round(ms); detShow();
    }
    $('detBack').addEventListener('click', function () { nudgeFirst(-1); });
    $('detFwd').addEventListener('click', function () { nudgeFirst(1); });
    $('detApply').addEventListener('click', function () {
      if (!det.res) return;
      var n = S.project.sections.length;
      if (n > 1 && !root.confirm('This replaces your ' + n + ' sections with the detected ones. You can undo it right after. Continue?')) return;
      var built = CT.tempo.buildSections(det.res, detOpts());
      det.undo = { sections: clone(S.project.sections), sel: S.sel };
      var base = S.project.sections[0];
      S.project.sections = built.sections.map(function (b, i) {
        var o = clone(S.project.sections[Math.min(i, n - 1)]);
        o.bpm = b.bpm; o.offsetSec = Math.round(b.offsetSec * 1000) / 1000; o.toEnd = !!b.toEnd; o.bars = b.toEnd ? Math.max(1, o.bars || 1) : b.bars;
        o.num = base.num; o.den = base.den;
        return TL.normalizeSection(o);
      });
      S.sel = 0;
      rebuild(); renderEditor(); W.draw();
      $('detUndo').hidden = false;
      $('detApplyNote').textContent = 'Applied: ' + built.sections.length + ' section' + (built.sections.length > 1 ? 's' : '') + '. Press Play to check that the click sits on the beat.';
    });
    $('detUndo').addEventListener('click', function () {
      if (!det.undo) return;
      S.project.sections = det.undo.sections; S.sel = Math.min(det.undo.sel, S.project.sections.length - 1);
      det.undo = null; $('detUndo').hidden = true; $('detApplyNote').textContent = 'Undone.';
      rebuild(); renderEditor(); W.draw();
    });
    CT.resetDetect = function () { det.undo = null; $('detUndo').hidden = true; detReset(); };
    if (CT.audio) { var oldLoad = A.loadSong; A.loadSong = function () { CT.resetDetect(); return oldLoad.apply(A, arguments); }; }
    $('voiceVol').addEventListener('input', function () { S.project.voiceVolume = this.value / 100; A.voiceVol = S.project.voiceVolume; A.applyVolumes(); saveLocal(); });
    $('muteVoice').addEventListener('change', function () { A.muteVoice = this.checked; A.applyVolumes(); });
    $('cueAdd').addEventListener('click', function () {
      var pos = A.currentPos();
      var bar = TL.barAt(S.tl, pos);
      var cues = S.project.cues;
      if (cues.some(function (c) { return c.bar === bar; })) { setMsg('There is already a cue at bar ' + bar + '.', 'err'); return; }
      cues.push({ bar: bar, label: 'Chorus', lead: 1, style: 'full' });
      sortCues();
      setMsg('Added a cue at bar ' + bar + '. Change the word in the "Say" box.', 'ok');
    });
    $('muteClick').addEventListener('change', function () { A.muteClick = this.checked; A.applyVolumes(); });
    $('muteSong').addEventListener('change', function () { A.muteSong = this.checked; A.applyVolumes(); });
    $('countIn').addEventListener('change', function () { S.project.countInBars = +this.value; rebuild(); });

    // section list actions
    $('secAdd').addEventListener('click', function () {
      var secs = S.project.sections, last = secs[secs.length - 1];
      var ns = clone(last);
      ns.offsetSec = 0; ns.toEnd = true;
      if (last.toEnd) { ns.bars = 8; }
      last.toEnd = false;
      secs.push(ns);
      S.sel = secs.length - 1;
      rebuild(); renderEditor();
    });
    $('secDup').addEventListener('click', function () {
      var secs = S.project.sections, s = sec(), c = clone(s);
      c.offsetSec = 0;
      c.toEnd = isLast(S.sel) && s.toEnd;
      s.toEnd = false;
      secs.splice(S.sel + 1, 0, c);
      S.sel += 1;
      rebuild(); renderEditor();
    });
    $('secDel').addEventListener('click', function () {
      var secs = S.project.sections;
      if (secs.length <= 1) { setMsg('A project needs at least one section.', 'err'); return; }
      var wasLastToEnd = isLast(S.sel) && sec().toEnd;
      secs.splice(S.sel, 1);
      S.sel = Math.min(S.sel, secs.length - 1);
      if (wasLastToEnd) secs[secs.length - 1].toEnd = true;
      rebuild(); renderEditor();
    });
    $('splitHere').addEventListener('click', function () {
      var i = S.sel, pos = A.currentPos();
      var k = Math.round((pos - S.tl.starts[i]) / S.tl.barSecs[i]);
      $('splitBar').value = TL.clamp(k, 1, Math.max(1, S.tl.bars[i] - 1));
    });
    $('splitGo').addEventListener('click', function () {
      var i = S.sel, s = sec(), eb = S.tl.bars[i], k = Math.round(+$('splitBar').value);
      if (!(k >= 1 && k < eb)) { setMsg('Pick a split bar between 1 and ' + (eb - 1) + ' (this section has ' + eb + ' bars).', 'err'); return; }
      var second = clone(s);
      second.bars = eb - k;
      second.offsetSec = 0;
      second.toEnd = isLast(i) && s.toEnd;
      s.bars = k; s.toEnd = false;
      S.project.sections.splice(i + 1, 0, second);
      S.sel = i + 1;
      rebuild(); renderEditor();
    });

    // editor fields
    $('bpm').addEventListener('input', function () {
      var v = parseFloat(this.value);
      if (!(v > 0)) return;
      sec().bpm = TL.clamp(v, 1, 600);
      $('bpmRange').value = TL.clamp(Math.round(sec().bpm), 20, 600);
      rebuild();
    });
    $('bpm').addEventListener('change', function () { this.value = round2(sec().bpm); });
    $('bpmRange').addEventListener('input', function () {
      sec().bpm = +this.value;
      $('bpm').value = this.value;
      rebuild();
    });
    $('num').addEventListener('change', function () {
      var s = sec();
      var n = TL.clamp(Math.round(+this.value || s.num), 1, 32);
      this.value = n;
      // Only redraw when the count really changed, so the blur that happens when you click a cell
      // right after typing does not replace the cell under the mouse.
      if (n === s.num && s.pattern.length === n) return;
      s.num = n;
      s.pattern = TL.cleanPattern(s.pattern, s.num);
      renderGrid(); rebuild();
    });
    $('den').addEventListener('change', function () { sec().den = +this.value; rebuild(); });
    $('bars').addEventListener('input', function () {
      var v = parseInt(this.value, 10);
      if (!(v >= 1)) return;
      sec().bars = TL.clamp(v, 1, 999);
      rebuild();
    });
    $('bars').addEventListener('change', function () { updateReadouts(); });
    $('toEnd').addEventListener('change', function () {
      var s = sec();
      if (this.checked) s.toEnd = true;
      else { s.bars = TL.clamp(S.tl.bars[S.sel], 1, 999); s.toEnd = false; }
      rebuild();
    });
    $('offsetMs').addEventListener('input', function () {
      var v = parseFloat(this.value);
      if (!isFinite(v)) return;
      sec().offsetSec = TL.clamp(v / 1000, -600, 600);
      rebuild();
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-nudge]'), function (b) {
      b.addEventListener('click', function () {
        var s = sec();
        s.offsetSec = TL.clamp(s.offsetSec + (+b.getAttribute('data-nudge')) / 1000, -600, 600);
        $('offsetMs').value = round1(s.offsetSec * 1000);
        rebuild();
      });
    });
    $('alignPrev').addEventListener('click', function () {
      var i = S.sel, s = sec();
      s.offsetSec = 0;
      $('offsetMs').value = 0;
      rebuild();
      setMsg('Section ' + (i + 1) + ' now starts at ' + fmtTime(S.tl.starts[i]) + (i === 0 ? ' (start of the song).' : ', right after the previous bar.'), 'ok');
    });
    $('alignPlayhead').addEventListener('click', function () {
      var i = S.sel, s = sec(), pos = A.currentPos();
      var base = i === 0 ? 0 : S.tl.ends[i - 1];
      s.offsetSec = TL.clamp(pos - base, -600, 600);
      $('offsetMs').value = round1(s.offsetSec * 1000);
      rebuild();
      setMsg('Section ' + (i + 1) + ' now starts at ' + fmtTime(S.tl.starts[i]) + '.', 'ok');
    });

    // tap tempo (taps are quarter notes)
    var taps = [];
    $('tap').addEventListener('click', function () {
      var now = performance.now();
      if (taps.length && now - taps[taps.length - 1] > 2000) taps = [];
      taps.push(now);
      if (taps.length > 8) taps.shift();
      if (taps.length >= 2) {
        var avg = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
        sec().bpm = TL.clamp(Math.round(60000 / avg * 100) / 100, 1, 600);
        $('bpm').value = round2(sec().bpm);
        $('bpmRange').value = TL.clamp(Math.round(sec().bpm), 20, 600);
        rebuild();
      }
    });

    // pattern buttons
    $('applyGroups').addEventListener('click', function () {
      var parts = $('groups').value.split(/[^0-9]+/).filter(Boolean).map(Number).filter(function (n) { return n > 0; });
      if (!parts.length) return;
      var total = parts.reduce(function (a, b) { return a + b; }, 0);
      if (total > 32) { setMsg('The groups add up to ' + total + ' beats; the maximum is 32.', 'err'); return; }
      var s = sec(), pat = [];
      parts.forEach(function (g) { for (var i = 0; i < g; i++) pat.push(i === 0 ? ['high'] : ['low']); });
      s.num = total; s.pattern = pat;
      $('num').value = total;
      renderGrid(); rebuild();
    });
    $('allLow').addEventListener('click', function () {
      var s = sec(); s.pattern = s.pattern.map(function () { return ['low']; });
      renderGrid(); rebuild();
    });
    $('resetPattern').addEventListener('click', function () {
      var s = sec(); s.pattern = s.pattern.map(function (_, i) { return TL.defaultBeat(i); });
      renderGrid(); rebuild();
    });
    $('clearPattern').addEventListener('click', function () {
      var s = sec(); s.pattern = s.pattern.map(function () { return []; });
      renderGrid(); rebuild();
    });

    // keyboard: Space = play/pause, Home = stop
    document.addEventListener('keydown', function (e) {
      var tag = document.activeElement && document.activeElement.tagName;
      if (/INPUT|SELECT|TEXTAREA/.test(tag)) return;
      if (e.code === 'Space') { e.preventDefault(); A.toggle(); }
      else if (e.code === 'Home') { e.preventDefault(); A.stop(); }
      else if ((e.code === 'ArrowLeft' || e.code === 'ArrowRight') && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        stepBeat(e.code === 'ArrowRight' ? 1 : -1);
      }
    });
    // Buttons and toggles give focus back so Space keeps controlling playback.
    document.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('button');
      if (b) b.blur();
    });
    document.addEventListener('change', function (e) {
      var t = e.target;
      if (t.type === 'checkbox' || t.type === 'range' || t.tagName === 'SELECT') t.blur();
    });
  }

  // ---------- start ----------
  loadLocal();
  A.tracks = S.project.tracks.map(function () { return null; });
  S.tl = TL.compute(S.project, 0);
  W.init($('wfScroll'), $('wfSpacer'), $('wfCanvas'));
  wire();
  fillCueWords();
  renderCues();
  syncSettingsUI();
  renderEditor();
  rebuild();
  A.playhead = A.beginPos();
  A.onState();
  updateSongInfo(null);
  W.fit();
  A.onFrame(A.playhead);

  // What the setlist (js/setlist.js) needs from this file.
  CT.app = {
    setMsg: setMsg, fmtTime: fmtTime, saved: saveLocal, adopt: adoptPrepared, snapshot: snapshotCurrent,
    onChange: function (fn) { changeHook = fn; },
    hasLoadedSong: function () { return !!A.song || S.project.tracks.length > 0; }
  };

  // ---- panel visibility menu ----
  (function () {
    var KEY = 'clicktrack-panels-hidden', vp = document.getElementById('viewPanel');
    if (!vp) return;
    var hidden = [];
    try { hidden = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) {}
    var boxes = vp.querySelectorAll('input[data-panel]');
    function applyAll() {
      Array.prototype.forEach.call(boxes, function (b) {
        var el = document.getElementById(b.getAttribute('data-panel'));
        if (el) el.classList.toggle('vhide', !b.checked);
      });
    }
    Array.prototype.forEach.call(boxes, function (b) {
      b.checked = hidden.indexOf(b.getAttribute('data-panel')) < 0;
      b.addEventListener('change', function () {
        hidden = [];
        Array.prototype.forEach.call(boxes, function (x) { if (!x.checked) hidden.push(x.getAttribute('data-panel')); });
        try { localStorage.setItem(KEY, JSON.stringify(hidden)); } catch (e) {}
        applyAll();
      });
    });
    document.getElementById('viewToggle').addEventListener('click', function () { vp.classList.toggle('open'); });
    applyAll();
  })();
})(typeof window !== 'undefined' ? window : globalThis);
