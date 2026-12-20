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
  function saveLocal() {
    try { root.localStorage.setItem(LS_KEY, JSON.stringify({ project: S.project, songRef: songRef() })); } catch (e) { /* ignore */ }
  }

  // ---------- timeline rebuild ----------
  function rebuild() {
    S.tl = TL.compute(S.project, A.song ? A.song.duration : 0);
    if (S.sel >= S.project.sections.length) S.sel = S.project.sections.length - 1;
    A.resync();
    renderChips();
    updateCueInfo();
    updateReadouts();
    W.refresh();
    saveLocal();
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
      var cmp = IO.compareSong(before, A.song);
      S.songRef = songRef();
      requestSpeed(S.project.speed || 1);
      rebuild();
      A.playhead = -S.tl.lead;
      A.onFrame(A.playhead);
      W.fit();
      updateSongInfo(cmp);
    }).catch(function (err) {
      updateSongInfo(null);
      setMsg('Could not read that audio file: ' + (err && err.message ? err.message : 'unsupported format'), 'err');
    });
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
  function requestSpeed(v) {
    v = TL.clamp(Math.round((+v || 1) * 1000) / 1000, 0.5, 2);
    S.project.speed = v;
    showSpeed(v);
    saveLocal();
    var tok = ++speedToken;
    if (A.playing) speedResume = true;
    var needs = !!A.song && v !== 1;
    if (needs) { $('btnPlay').disabled = true; $('btnExport').disabled = true; $('speedMsg').textContent = 'Preparing song at ' + v.toFixed(2) + '×…'; }
    return A.setSpeed(v, function (p) {
      if (tok === speedToken) $('speedMsg').textContent = 'Preparing song at ' + v.toFixed(2) + '×… ' + Math.round(p * 100) + '%';
    }).then(function (done) {
      if (tok !== speedToken) return;               // a newer request replaced this one
      if (A.speed !== done) A.commitSpeed(done, speedResume);
      speedResume = false;
      $('btnPlay').disabled = false; $('btnExport').disabled = false;
      $('speedMsg').textContent = '';
    }).catch(function (e) {
      if (tok !== speedToken) return;
      $('btnPlay').disabled = false; $('btnExport').disabled = false;
      $('speedMsg').textContent = '';
      setMsg('Could not change the speed: ' + (e && e.message ? e.message : e), 'err');
    });
  }

  function syncSettingsUI() {
    var p = S.project;
    requestSpeed(p.speed || 1);
    $('clickVol').value = Math.round(p.clickVolume * 100);
    $('voiceVol').value = Math.round(p.voiceVolume * 100);
    A.voiceVol = p.voiceVolume;
    $('songVol').value = Math.round(p.songVolume * 100);
    $('countIn').value = String(p.countInBars);
    A.clickVol = p.clickVolume; A.songVol = p.songVolume;
    A.applyVolumes();
  }

  function onProjectFile(file) {
    file.text().then(function (txt) {
      var r = IO.parseProject(txt);
      A.pause();
      if (!r.songFile) return r;
      $('songInfo').className = 'hint';
      $('songInfo').textContent = 'Decoding the song stored in the project…';
      return A.loadSong(r.songFile).then(function () { return r; });
    }).then(function (r) {
      S.project = r.project; S.songRef = r.songRef; S.sel = 0;
      renderCues();
      syncSettingsUI();
      rebuild();
      renderEditor();
      A.playhead = -S.tl.lead;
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
      root.location.reload();
    });
    $('btnLoadSong').addEventListener('click', function () { $('songFile').click(); });
    $('songFile').addEventListener('change', function () { if (this.files[0]) onSongFile(this.files[0]); this.value = ''; });
    $('btnOpenProj').addEventListener('click', function () { $('projFile').click(); });
    $('projFile').addEventListener('change', function () { if (this.files[0]) onProjectFile(this.files[0]); this.value = ''; });
    $('btnSaveProj').addEventListener('click', function () { IO.saveProject(); setMsg($('embedSong').checked ? 'Project saved with the song included.' : 'Project saved without the song. Keep it next to the song file.', 'ok'); });

    $('btnExport').addEventListener('click', function () {
      var btn = this;
      A.pause();
      btn.disabled = true;
      $('exportRow').hidden = false;
      $('exportProg').value = 0;
      $('exportMsg').textContent = 'Rendering…';
      setTimeout(function () {
        IO.exportMp3(+$('kbps').value, function (p) {
          $('exportProg').value = p * 100;
          $('exportMsg').textContent = 'Encoding… ' + Math.round(p * 100) + '%';
        }).then(function (r) {
          setMsg('Exported ' + fmtTime(r.seconds) + ' (' + (r.bytes / 1048576).toFixed(1) + ' MB). Left channel = click, right channel = song.', 'ok');
        }).catch(function (e) {
          setMsg('Export failed: ' + e.message, 'err');
        }).then(function () {
          btn.disabled = false;
          $('exportRow').hidden = true;
        });
      }, 30);
    });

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
    if (CT.audio) { var oldLoad = A.loadSong; A.loadSong = function () { det.undo = null; $('detUndo').hidden = true; detReset(); return oldLoad.apply(A, arguments); }; }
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
    $('splitPrev').addEventListener('change', function () { A.splitPreview = this.checked; A.applyVolumes(); });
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
  S.tl = TL.compute(S.project, 0);
  W.init($('wfScroll'), $('wfSpacer'), $('wfCanvas'));
  wire();
  fillCueWords();
  renderCues();
  syncSettingsUI();
  renderEditor();
  rebuild();
  A.playhead = -S.tl.lead;
  A.onState();
  updateSongInfo(null);
  W.fit();
  A.onFrame(A.playhead);
})(typeof window !== 'undefined' ? window : globalThis);
