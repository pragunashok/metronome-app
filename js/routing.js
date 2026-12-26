/* Output routing panel: choose the output device and send each source (click, voice cues, song, backing tracks)
 * to individual output channels of an audio interface. Saved in this browser only (not in projects or setlists). */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {}, A = CT.audio, KEY = 'clicktrack-routing', CKEY = 'clicktrack-routing-collapsed';
  var $ = function (id) { return document.getElementById(id); };
  var MAX_OUT = 18, MAX_TRACKS = 4;

  // standard layout: click, voice cues and song to outputs 1/2 (IEM, left/right as panned in the project), backing tracks to outputs 3/4 (FOH)
  function standard() {
    var cells = {};
    ['click', 'voice', 'song'].forEach(function (k) { cells[k] = [1, 2]; });
    for (var i = 0; i < MAX_TRACKS; i++) cells['t' + i] = [0, 0, 1, 2];
    return { enabled: false, deviceId: '', deviceLabel: '', cells: cells, level: [], delay: [], outs: 10, inputsOn: false, inDevs: {}, inGain: [] };
  }
  var cfg = standard();
  try {
    var saved = JSON.parse(root.localStorage.getItem(KEY) || 'null');
    if (saved && typeof saved === 'object') {
      cfg.enabled = !!saved.enabled; cfg.deviceId = String(saved.deviceId || ''); cfg.deviceLabel = String(saved.deviceLabel || '');
      if (saved.cells && typeof saved.cells === 'object') cfg.cells = saved.cells;
      if (Array.isArray(saved.level)) cfg.level = saved.level;
      if (Array.isArray(saved.delay)) cfg.delay = saved.delay;
      if (saved.outs > 0) cfg.outs = Math.min(MAX_OUT, saved.outs | 0);
      cfg.inputsOn = !!saved.inputsOn;
      if (saved.inDevs && typeof saved.inDevs === 'object') cfg.inDevs = saved.inDevs;
      if (Array.isArray(saved.inGain)) cfg.inGain = saved.inGain;
    }
  } catch (e) { /* ignore */ }
  A.routeCfg = cfg;
  function save() { try { root.localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) { /* ignore */ } }

  function rows() {
    var r = [{ id: 'click', label: 'Click' }, { id: 'voice', label: 'Voice cues and announcements' }, { id: 'song', label: 'Song' }];
    var tr = (CT.state && CT.state.project && CT.state.project.tracks) || [];
    tr.forEach(function (t, i) { r.push({ id: 't' + i, label: 'Track ' + (i + 1) + (t && t.name ? ': ' + t.name : '') }); });
    return r;
  }
  // live inputs: one mono row per input channel of the interface's stereo pair devices
  function inputRows() {
    var r = [];
    if (!cfg.inputsOn) return r;
    Object.keys(cfg.inDevs || {}).map(Number).sort(function (a, b) { return a - b; }).forEach(function (s) {
      r.push({ id: 'i' + s, n: s, label: 'Input ' + s }, { id: 'i' + (s + 1), n: s + 1, label: 'Input ' + (s + 1) });
    });
    return r;
  }
  function nCols() { return A.ctx && cfg.enabled && A.routeInfo().on ? A.routeInfo().channels : Math.max(2, Math.min(MAX_OUT, cfg.outs || 10)); }
  var MODES = ['—', 'L', 'R', 'L+R'];

  function render() {
    var N = nCols(), r = rows(), h = '<table class="rtbl"><thead><tr><th></th>';
    for (var o = 0; o < N; o++) h += '<th>Out ' + (o + 1) + '</th>';
    h += '</tr></thead><tbody>';
    r.forEach(function (row) {
      h += '<tr><th class="rl"></th>';
      for (var o = 0; o < N; o++) {
        var v = ((cfg.cells[row.id] || [])[o]) | 0;
        h += '<td><select data-src="' + row.id + '" data-out="' + o + '" class="' + (v ? 'on' : '') + '">';
        MODES.forEach(function (m, k) { h += '<option value="' + k + '"' + (k === v ? ' selected' : '') + '>' + m + '</option>'; });
        h += '</select></td>';
      }
      h += '</tr>';
    });
    var ir = inputRows();
    ir.forEach(function (row) {
      h += '<tr' + (row === ir[0] ? ' class="rsep"' : '') + '><th class="il" data-n="' + row.n + '"><span class="vu"><i></i></span> <span class="iltxt"></span></th>';
      for (var o = 0; o < N; o++) {
        var v = ((cfg.cells[row.id] || [])[o]) | 0;
        h += '<td><select data-src="' + row.id + '" data-out="' + o + '" class="' + (v ? 'on' : '') + '"><option value="0">—</option><option value="1"' + (v ? ' selected' : '') + '>On</option></select></td>';
      }
      h += '<td class="trim"><label>trim <input type="number" min="0" max="400" step="5" data-ig="' + row.n + '" value="' + Math.round((cfg.inGain[row.n] === undefined ? 1 : cfg.inGain[row.n]) * 100) + '">%</label></td></tr>';
    });
    h += '<tr class="rsep"><th>Level (%)</th>';
    for (var q = 0; q < N; q++) h += '<td><input type="number" min="0" max="200" step="5" data-lv="' + q + '" value="' + Math.round((cfg.level[q] === undefined ? 1 : cfg.level[q]) * 100) + '"></td>';
    h += '</tr><tr><th>Delay (ms)</th>';
    for (var d = 0; d < N; d++) h += '<td><input type="number" min="0" max="1000" step="1" data-dl="' + d + '" value="' + ((cfg.delay[d]) || 0) + '"></td>';
    h += '</tr><tr><th>Test tone</th>';
    for (var t = 0; t < N; t++) h += '<td><button data-tt="' + t + '" title="Plays a short 1 kHz tone on output ' + (t + 1) + '">&#9654;</button></td>';
    h += '</tr></tbody></table>';
    $('rtMatrix').innerHTML = h;
    var ths = $('rtMatrix').querySelectorAll('th.rl');
    r.forEach(function (row, i) { ths[i].textContent = row.label; });
    Array.prototype.forEach.call($('rtMatrix').querySelectorAll('th.il'), function (th, i) { th.querySelector('.iltxt').textContent = ir[i].label; });
    status();
  }

  function status() {
    var info = A.routeInfo ? A.routeInfo() : { on: false }, el = $('rtStatus');
    var txt = '', cls = '';
    if (!cfg.enabled) txt = 'Routing is off: everything plays to the normal stereo output of the computer.';
    else if (A.routeError) { txt = A.routeError; cls = 'warn'; }
    else if (info.on) {
      txt = 'Routing on: ' + (cfg.deviceLabel || 'default output device') + ' with ' + info.channels + ' output channels.';
      if (cfg.inputsOn) {
        var open = A.inputOpen(), L = A.latencyInfo();
        txt += open.length ? ' Live inputs open: ' + open.join(', ') + '. Output latency about ' + Math.round((L.base + L.out) * 1000) + ' ms, plus the input side: expect the total delay to be well above what is comfortable for playing through in-ears.' : ' Live inputs: none sent anywhere yet.';
        if (A.inputError) { txt += ' ' + A.inputError; cls = 'warn'; } else cls = 'good';
      } else cls = 'good';
    }
    else txt = 'Routing is on. It starts when you first press Play or a test tone.';
    el.textContent = txt; el.className = 'hint ' + cls;
  }

  function apply() {
    save();
    if (!A.ctx) { render(); return Promise.resolve(); }
    return A.applyRouting().then(render, render);
  }

  function findDevices() {
    var md = root.navigator.mediaDevices;
    if (!md) { A.routeError = 'This page cannot list audio devices (it needs https or localhost).'; status(); return; }
    var st = $('rtStatus'); st.textContent = 'Looking for audio devices… allow the microphone question: it is only needed so the browser shows the device names.'; st.className = 'hint';
    md.getUserMedia({ audio: true }).then(function (s) { s.getTracks().forEach(function (t) { t.stop(); }); }, function () { /* names stay hidden */ })
      .then(function () { return md.enumerateDevices(); }).then(function (ds) {
        var sel = $('rtDevice'), outs = ds.filter(function (d) { return d.kind === 'audiooutput'; });
        sel.innerHTML = '<option value="">System default output</option>';
        outs.forEach(function (d) {
          var o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || ('Output ' + d.deviceId.slice(0, 6));
          if (d.deviceId === cfg.deviceId) o.selected = true; sel.appendChild(o);
        });
        // the interface's inputs: stereo pair devices named like "IN 01-02 (...)": inputs 1 and 2
        var found = {};
        ds.filter(function (d) { return d.kind === 'audioinput'; }).forEach(function (d) {
          var m = /^IN\s*0?(\d+)-0?(\d+)\b/i.exec(d.label || '');
          if (m && +m[2] - +m[1] === 1) found[+m[1]] = { id: d.deviceId, label: d.label };
        });
        if (Object.keys(found).length) cfg.inDevs = found;
        save(); render();
      });
  }

  function wire() {
    $('rtOn').checked = cfg.enabled;
    var sel = $('rtDevice');
    if (cfg.deviceId) { var o = document.createElement('option'); o.value = cfg.deviceId; o.textContent = cfg.deviceLabel || 'Saved device'; o.selected = true; sel.appendChild(o); }
    $('rtOn').addEventListener('change', function () { cfg.enabled = this.checked; apply(); });
    sel.addEventListener('change', function () {
      cfg.deviceId = this.value; cfg.deviceLabel = this.value ? this.options[this.selectedIndex].textContent : '';
      if (A.ctx) { cfg.enabled = true; $('rtOn').checked = true; }
      apply();
    });
    $('rtFind').addEventListener('click', findDevices);
    $('rtInOn').checked = cfg.inputsOn;
    $('rtInOn').addEventListener('change', function () {
      cfg.inputsOn = this.checked; save();
      if (cfg.inputsOn && !Object.keys(cfg.inDevs).length) { $('rtStatus').textContent = 'Click "Find devices" first so the interface inputs can be listed.'; $('rtStatus').className = 'hint warn'; }
      if (cfg.inputsOn && cfg.enabled) { A.ensure(); }
      render();
      if (A.ctx) A.syncInputs().then(status);
    });
    // a page that reopens with live inputs on needs one click or key press before the browser lets audio start
    function wake() { if (cfg.enabled && cfg.inputsOn) { A.ensure(); if (A.routingPending) { var p = A.routingPending; A.routingPending = null; p.then(function () { return A.syncInputs(); }).then(render); } else A.syncInputs(); } }
    document.addEventListener('pointerdown', wake, { once: true });
    // input meters
    (function meters() {
      var open = A.ctx ? A.inputOpen() : [];
      Array.prototype.forEach.call($('rtMatrix').querySelectorAll('th.il'), function (th) {
        var n = +th.dataset.n, i = th.querySelector('.vu i'), live = open.indexOf(n) >= 0;
        i.style.width = live ? Math.min(100, Math.round(Math.sqrt(A.inputPeak(n)) * 100)) + '%' : '0%';
        th.classList.toggle('live', live);
      });
      root.requestAnimationFrame(meters);
    })();
    $('rtReset').addEventListener('click', function () {
      var s = standard(); Object.keys(s.cells).forEach(function (k) { cfg.cells[k] = s.cells[k]; }); cfg.level = []; cfg.delay = [];
      A.syncRoute(true); save(); render();
    });
    $('rtMatrix').addEventListener('change', function (e) {
      var t = e.target;
      if (t.dataset.src !== undefined) {
        var row = cfg.cells[t.dataset.src] = (cfg.cells[t.dataset.src] || []).slice();
        for (var i = 0; i < MAX_OUT; i++) row[i] = row[i] | 0;
        row[+t.dataset.out] = +t.value; t.className = +t.value ? 'on' : '';
        save();
        if (t.dataset.src.charAt(0) === 'i') { if (A.ctx) A.syncInputs().then(function () { status(); }); } else A.syncRoute();
      } else if (t.dataset.ig !== undefined) {
        cfg.inGain[+t.dataset.ig] = Math.max(0, Math.min(4, (+t.value || 0) / 100)); save(); A.applyInGains();
      } else if (t.dataset.lv !== undefined) {
        cfg.level[+t.dataset.lv] = Math.max(0, Math.min(2, (+t.value || 0) / 100)); save(); A.applyRouteLevels();
      } else if (t.dataset.dl !== undefined) {
        cfg.delay[+t.dataset.dl] = Math.max(0, Math.min(1000, +t.value || 0)); save(); A.applyRouteLevels();
      }
    });
    $('rtMatrix').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-tt]');
      if (!b) return;
      var go = function () { if (!A.testTone(+b.dataset.tt)) { var st = $('rtStatus'); st.textContent = 'Tick "Send audio to the output device below" first.'; st.className = 'hint warn'; } };
      if (!A.ctx) { A.ensure(); if (A.routingPending) { A.routingPending.then(function () { render(); go(); }); A.routingPending = null; return; } }
      go();
    });
    var panel = $('routePanel'), btn = $('rtToggle');
    function setC(c) { panel.classList.toggle('collapsed', c); btn.innerHTML = c ? '&#9656;' : '&#9662;'; btn.setAttribute('aria-expanded', c ? 'false' : 'true'); }
    try { setC(root.localStorage.getItem(CKEY) === '1'); } catch (e) { /* ignore */ }
    btn.addEventListener('click', function () { var c = !panel.classList.contains('collapsed'); setC(c); try { root.localStorage.setItem(CKEY, c ? '1' : '0'); } catch (e) { /* ignore */ } });
    // keep the rows in step with the loaded tracks
    var last = '';
    root.setInterval(function () {
      var sig = rows().map(function (r) { return r.label; }).join('|') + nCols() + inputRows().length;
      if (sig !== last) { last = sig; render(); }
    }, 700);
    render();
    if (A.ctx && cfg.enabled) apply();
  }
  CT.route = { cfg: cfg, render: render, standard: standard };
  wire();
})(typeof window !== 'undefined' ? window : globalThis);
