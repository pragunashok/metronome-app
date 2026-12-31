/* Setlist: a queue of songs (each a full click-track project with its audio) for live use.
 * - The list is reordered by dragging. Clicking a song loads it.
 * - "When a song ends": do nothing / switch to the next song and wait / switch and play it.
 * - The next song is decoded (and stretched, if it uses speed or pitch) in the background while the current one plays,
 *   so the switch is nearly instant. Only the current and the next song are decoded at any time.
 * - Performance mode hides everything except the setlist, the waveform with its track lanes and the transport.
 * The whole setlist is saved to, and opened from, one .setlist.zip file (manifest + per song a settings file and the original audio files).
 * It is not stored in the browser between visits: save the zip.
 */
(function (root) {
  'use strict';
  var CT = root.CT, A = CT.audio, S = CT.state, IO = CT.io, APP = CT.app;
  var $ = function (id) { return document.getElementById(id); };
  var MODE_KEY = 'clicktrack-setlist-mode';
  var WIDE = '(min-width: 1700px)';

  var SL = CT.setlist = { allowUnload: false };
  var items = [];          // { id, title, project, songRef, songFile, trackFiles }
  var cur = -1;            // index of the entry that is on screen (-1: what is on screen is not from the setlist)
  var dirty = false;       // the on-screen entry was edited since it was loaded
  var quiet = false;       // true while a song is being put on screen, so that does not count as an edit
  var mode = 'none';       // none | next | play
  var preps = {};          // entry id -> { ready, promise } : the next song, decoded in advance
  var loadToken = 0, loadingId = null, nextId = 1, preloadTimer = null;
  var perf = false;
  var modified = false;    // the setlist changed since it was last saved to / opened from a zip
  var busy = false;        // saving or opening a zip
  var SETLIST_ID = 'metronome-click-track-setlist';

  try { var m = root.localStorage.getItem(MODE_KEY); if (m === 'none' || m === 'next' || m === 'play') mode = m; } catch (e) { /* ignore */ }

  // ---------- helpers ----------
  function titleOf(ref, fallback) {
    var n = ref && ref.name ? ref.name : fallback;
    return String(n || 'Click track').replace(/\.clicktrack\.json$/i, '').replace(/\.json$/i, '').replace(/\.(mp3|wav|flac|ogg|oga|m4a|aac|opus|wma|aif|aiff)$/i, '');
  }
  function round2(x) { return Math.round(x * 100) / 100; }
  function status(text, kind) {
    var el = $('slStatus');
    el.textContent = text || '';
    el.className = 'hint' + (kind ? ' ' + kind : '');
  }
  function indexOfId(id) { for (var i = 0; i < items.length; i++) if (items[i].id === id) return i; return -1; }

  // ---------- keeping edits ----------
  // Edits made to the song on screen are stored back into its entry when you leave it.
  function keep() {
    if (cur < 0 || cur >= items.length || !dirty) return;
    var snap = APP.snapshot(), it = items[cur];
    it.project = snap.project; it.songRef = snap.songRef; it.songFile = snap.songFile; it.trackFiles = snap.trackFiles;
    if (!it.keepTitle) it.title = titleOf(snap.songRef, it.title);
    dirty = false; modified = true;
  }
  // Called before the on-screen project is replaced by something that is not from the setlist (Open project).
  SL.leave = function () {
    keep(); cur = -1; dirty = false; render(); schedulePreload();
  };
  APP.onChange(function () {
    if (quiet || cur < 0) return;
    if (dirty) { if (lengthOf(items[cur], cur) !== curLen) render(); return; }   // e.g. the song was trimmed: lengths and total change
    dirty = true; modified = true; render();
  });

  // ---------- preparing songs ----------
  function prepare(it) {
    A.ensure();
    var P = it.project;
    return Promise.all([
      it.songFile ? A.decodeSong(it.songFile, true) : Promise.resolve(null),
      Promise.all(it.trackFiles.map(function (f) { return f ? A.makeTrack(f, true).catch(function () { return null; }) : Promise.resolve(null); }))
    ]).then(function (r) {
      var song = r[0], tracks = r[1];
      return A.prestretch(song, tracks, P.tracks.map(function (t) { return t.pitch || 0; }), P.speed || 1, P.pitch || 0).then(function () {
        return { entryId: it.id, project: P, songRef: it.songRef, song: song, tracks: tracks };
      });
    });
  }
  function discardPrep(p) { if (p && p.tracks) p.tracks.forEach(function (t) { A.disposeTrack(t, true); }); }
  function dropPrep(id) {
    var r = preps[id]; delete preps[id];
    if (r) r.promise.then(discardPrep, function () { /* failed anyway */ });
  }
  function schedulePreload(delay) {
    clearTimeout(preloadTimer);
    preloadTimer = setTimeout(doPreload, delay == null ? 1500 : delay);
  }
  function doPreload() {
    var nx = items[cur + 1];
    Object.keys(preps).forEach(function (id) { if (!nx || id !== nx.id) dropPrep(id); });
    if (!nx || preps[nx.id] || loadingId) { render(); return; }
    var rec = { ready: false, promise: null };
    rec.promise = prepare(nx).then(function (p) { rec.ready = true; render(); return p; });
    rec.promise.catch(function () { if (preps[nx.id] === rec) delete preps[nx.id]; render(); });
    preps[nx.id] = rec;
    render();
  }
  function takePrep(it) {
    var r = preps[it.id];
    if (r) { delete preps[it.id]; return r.promise.catch(function () { return prepare(it); }); }
    return prepare(it);
  }

  // ---------- switching songs ----------
  function load(i, opts) {
    opts = opts || {};
    if (i < 0 || i >= items.length) return Promise.resolve(false);
    var it = items[i];
    if (cur < 0 && !opts.auto && APP.hasLoadedSong() &&
        !root.confirm('The song on screen is not in the setlist. Loading "' + it.title + '" replaces it. Continue?')) return Promise.resolve(false);
    var token = ++loadToken;
    A.pause();
    keep();
    loadingId = it.id; render();
    status('Loading ' + it.title + '…');
    return takePrep(it).then(function (prep) {
      if (token !== loadToken) { discardPrep(prep); return false; }
      quiet = true;
      var ready;
      try { ready = APP.adopt(prep); } finally { quiet = false; }
      S.projectName = it.fileName ? it.fileName.replace(/\.clicktrack\.json$/i, '').replace(/\.json$/i, '') : null;
      cur = i; loadingId = null; dirty = false;
      render();
      status(it.songFile ? '' : 'This entry has no audio: it plays the click only.', it.songFile ? '' : 'warn');
      schedulePreload();
      if (perf) fitPerf();
      if (root.matchMedia && !root.matchMedia(WIDE).matches) $('slPanel').classList.remove('open');
      return ready.then(function () {
        if (token !== loadToken) return true;
        if (opts.play) A.start();
        return true;
      });
    }).catch(function (e) {
      if (token === loadToken) { loadingId = null; render(); }
      status('Could not load "' + it.title + '": ' + (e && e.message ? e.message : e), 'warn');
      APP.setMsg('Could not load "' + it.title + '": ' + (e && e.message ? e.message : 'unsupported audio'), 'err');
      return false;
    });
  }
  SL.load = load;
  SL.next = function () { return load(cur + 1); };
  SL.prev = function () { return load(cur - 1); };

  // ---------- announcing songs ----------
  var ANN_KEY = 'clicktrack-setlist-announce', announceOn = true;
  try { announceOn = root.localStorage.getItem(ANN_KEY) !== '0'; } catch (e) { /* ignore */ }
  function normName(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function nameKeyOf(it) {
    var k = normName(it.spoken || it.title), clips = CT.nameClips || {};
    if (clips[k]) return k;
    var a = (CT.nameAlias || {})[k];
    return a && clips[a] ? a : null;
  }
  // Speaks "<prefix>: <song name>" for item i. prefix: 'upfirst' | 'nextup' | 'lastsong'. Without a clip for the name, the browser's own voice is used.
  function announceItem(i, prefix) {
    var it = items[i];
    if (!it) return Promise.resolve(0);
    var key = nameKeyOf(it);
    if (key) return A.announce(prefix, key).catch(function () { return 0; });
    var ss = root.speechSynthesis;
    if (ss && root.SpeechSynthesisUtterance) {
      ss.cancel();
      ss.speak(new root.SpeechSynthesisUtterance((prefix === 'upfirst' ? 'Up first: ' : prefix === 'lastsong' ? 'Last song: ' : 'Next up: ') + (it.spoken || it.title)));
      status('No recorded clip for "' + (it.spoken || it.title) + '": spoke it with the browser voice.', 'warn');
    }
    return Promise.resolve(0);
  }
  function prefixFor(i) { return i === 0 ? 'upfirst' : (i === items.length - 1 && items.length > 1 ? 'lastsong' : 'nextup'); }
  // Speaks whichever song is coming up: the loaded one when nothing has been played yet, otherwise the next one.
  function announceUpcoming() {
    if (!items.length) return Promise.resolve(0);
    var atStart = cur >= 0 && !A.playing && A.currentPos() <= A.beginPos() + 0.05;
    var i = cur < 0 ? 0 : atStart ? cur : cur + 1;
    if (i >= items.length) { status('That was the last song.'); return Promise.resolve(0); }
    return announceItem(i, prefixFor(i));
  }
  SL.announce = announceUpcoming;

  // The song reached its end by itself.
  A.onEnd = function () {
    if (cur < 0) return;
    if (cur + 1 >= items.length) { status('End of the setlist.'); return; }
    var nxt = cur + 1;
    if (mode === 'none') { if (announceOn) announceItem(nxt, prefixFor(nxt)); return; }
    var p = load(nxt, { play: mode === 'play', auto: true });
    // when the next song is set to start by itself, an announcement would talk over it; only "switch and wait" announces
    if (announceOn && mode === 'next') { announceItem(nxt, prefixFor(nxt)); }
    return p;
  };

  // ---------- adding, removing, reordering ----------
  function entryFrom(parts, fallbackTitle) {
    return { id: 's' + (nextId++), title: titleOf(parts.songRef, fallbackTitle), project: parts.project, songRef: parts.songRef, songFile: parts.songFile, trackFiles: parts.trackFiles };
  }
  function addCurrent() {
    var snap = APP.snapshot();
    if (!snap.songFile && !snap.trackFiles.some(Boolean) &&
        !root.confirm('No song is loaded, so this entry would play the click only. Add it anyway?')) return;
    var it = entryFrom(snap, 'Click track');
    items.push(it); modified = true;
    if (cur < 0) { cur = items.length - 1; dirty = false; }
    render(); schedulePreload(300);
    APP.setMsg('Added "' + it.title + '" to the setlist.', 'ok');
  }
  // "Add project files": one or more .clicktrack.json files. (Dropped files: .clicktrack.json are added; a single .setlist.txt is opened as the setlist.)
  SL.addFiles = function (files) {
    files = Array.prototype.slice.call(files || []);
    var jsons = files.filter(function (f) { return /\.json$/i.test(f.name); });
    var lists = files.filter(function (f) { return /\.txt$/i.test(f.name); });
    if (!jsons.length && !lists.length) { APP.setMsg('Add saved project files (.clicktrack.json). A setlist is a .setlist.txt file: use "Open setlist…".', 'err'); return Promise.resolve(0); }
    if (!jsons.length) return SL.openList(lists[0]);
    return addJsons(jsons);
  };

  // ---------- setlist from a text file + the remembered clicktracks folder ----------
  // The text file lists the songs of one gig, one per line, in play order. The songs themselves are read from the clicktracks
  // folder that was chosen once ("Choose clicktracks folder"), so there is only ever one copy of each song.
  var DIR_DB = 'clicktrack-app', dirHandle = null, pendingList = null;
  function idb() {
    return new Promise(function (res, rej) {
      var rq = root.indexedDB.open(DIR_DB, 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore('kv'); };
      rq.onsuccess = function () { res(rq.result); }; rq.onerror = function () { rej(rq.error); };
    });
  }
  function idbGet(k) { return idb().then(function (db) { return new Promise(function (res) { var r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = function () { res(r.result); }; r.onerror = function () { res(null); }; }); }).catch(function () { return null; }); }
  function idbSet(k, v) { return idb().then(function (db) { return new Promise(function (res) { var t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = function () { res(true); }; t.onerror = function () { res(false); }; }); }).catch(function () { return false; }); }
  function folderSupported() { return typeof root.showDirectoryPicker === 'function' && !!root.indexedDB; }
  function showFolder() {
    var el = $('slFolderName'); if (!el) return;
    el.textContent = dirHandle ? 'Folder: ' + dirHandle.name : (folderSupported() ? 'No folder chosen yet' : 'This browser cannot remember a folder (use Chrome or Edge)');
    $('slFolder').disabled = !folderSupported();
  }
  SL.useFolder = function (h) { dirHandle = h; showFolder(); };               // also used by the tests
  SL.chooseFolder = function () {
    if (!folderSupported()) { APP.setMsg('Remembering a folder needs Chrome or Edge on https or localhost.', 'err'); return Promise.resolve(false); }
    return root.showDirectoryPicker({ id: 'clicktracks', mode: 'read' }).then(function (h) {
      dirHandle = h; idbSet('dir', h); showFolder();
      APP.setMsg('The app will now read songs from "' + h.name + '". Add a setlist text file to load a gig.', 'ok');
      var p = pendingList; pendingList = null; clearPendingBtn();
      return p ? SL.openList(p) : true;
    }).catch(function (e) { if (!e || e.name !== 'AbortError') APP.setMsg('Could not open that folder: ' + (e && e.message || e), 'err'); return false; });
  };
  function clearPendingBtn() { var b = $('slAllow'); if (b) b.hidden = true; }
  function needAccess(file, why) {
    pendingList = file;
    var b = $('slAllow'); if (b) { b.hidden = false; b.textContent = dirHandle ? 'Allow access to "' + dirHandle.name + '" and load the setlist' : 'Choose the clicktracks folder and load the setlist'; }
    APP.setMsg(why, 'err');
    return 0;
  }
  function hasAccess() {
    if (!dirHandle) return Promise.resolve(false);
    if (!dirHandle.queryPermission) return Promise.resolve(true);
    return dirHandle.queryPermission({ mode: 'read' }).then(function (p) {
      if (p === 'granted') return true;
      return dirHandle.requestPermission({ mode: 'read' }).then(function (q) { return q === 'granted'; }, function () { return false; });
    }, function () { return false; });
  }
  // Names in the text file: blank lines are skipped; "//" or "#" at the start of a line is a note; "//" after a name is a note too.
  SL.parseListText = function (txt) {
    return String(txt || '').replace(/^\uFEFF/, '').split(/\r?\n/).map(function (l) {
      l = l.replace(/\s+\/\/.*$/, '').trim();
      if (!l || /^(\/\/|#)/.test(l)) return '';
      return l.replace(/^["']|["']$/g, '').trim();
    }).filter(Boolean);
  };
  // "Open setlist": reads a .setlist.txt and REPLACES the current setlist with the songs it names, read from the clicktracks folder.
  SL.openList = function (file) {
    if (busy) return Promise.resolve(0);
    return file.text().then(function (txt) {
      var names = SL.parseListText(txt);
      if (!names.length) { APP.setMsg('"' + file.name + '" has no song names in it.', 'err'); return 0; }
      if (!dirHandle) return needAccess(file, 'Choose your clicktracks folder first, then the setlist can be loaded.');
      status('Checking the clicktracks folder…');
      return hasAccess().then(function (ok) {
        if (!ok) return needAccess(file, 'The browser needs your permission to read the clicktracks folder again.');
        clearPendingBtn(); pendingList = null;
        var byLower = {}, filesOut = [], missing = [], list = [];
        var it = dirHandle.entries();
        return (function next() { return it.next().then(function (r) { if (r.done) return; if (r.value[1].kind === 'file') list.push(r.value[0]); return next(); }); })().then(function () {
          list.forEach(function (n) { byLower[n.toLowerCase()] = n; });
          var chain = Promise.resolve();
          names.forEach(function (nm) {
            var lo = nm.toLowerCase(), real = byLower[lo] || byLower[lo + '.clicktrack.json'] || byLower[lo + '.json'] || byLower[lo.replace(/\.clicktrack\.json$/, '') + '.clicktrack.json'];
            if (!real) { missing.push(nm); return; }
            chain = chain.then(function () { return dirHandle.getFileHandle(real); }).then(function (fh) { return fh.getFile(); }).then(function (f) { filesOut.push(f); }).catch(function () { missing.push(nm); });
          });
          return chain;
        }).then(function () {
          if (!filesOut.length) { status('None of the songs in "' + file.name + '" were found in "' + dirHandle.name + '": ' + missing.join(', '), 'warn'); APP.setMsg('None of the songs were found in the clicktracks folder.', 'err'); return 0; }
          if (items.length && !root.confirm('Replace the current setlist (' + items.length + ' song' + (items.length === 1 ? '' : 's') + (modified ? ', with changes you have not saved' : '') +
              ') with "' + file.name + '" (' + filesOut.length + ' song' + (filesOut.length === 1 ? '' : 's') + ')?')) { status(''); return 0; }
          setBusy(true);
          return readEntries(filesOut, 'Loading').then(function (r) {
            loadToken++; loadingId = null;                                   // cancels a song that was still loading
            Object.keys(preps).forEach(dropPrep);
            items = r.entries; cur = -1; dirty = false; modified = false;
            $('slName').value = file.name.replace(/\.setlist\.txt$/i, '').replace(/\.txt$/i, '');
            render(); schedulePreload(300);
            var problems = missing.concat(r.bad);
            if (problems.length) { status('Opened "' + file.name + '": ' + items.length + ' songs. Not found or unreadable: ' + problems.join(', '), 'warn'); APP.setMsg('Opened the setlist, but these could not be loaded: ' + problems.join(', '), 'err'); }
            else { status('Opened "' + file.name + '": ' + items.length + ' song' + (items.length === 1 ? '' : 's') + '.', 'good'); APP.setMsg('Opened the setlist "' + file.name + '" (' + items.length + ' songs).', 'ok'); }
            return items.length;
          }).then(function (n) { setBusy(false); setProg(0, null); return n; }, function (e) { setBusy(false); setProg(0, null); throw e; });
        });
      });
    }).catch(function (e) { status('Could not open the setlist: ' + (e && e.message ? e.message : e), 'warn'); APP.setMsg('Could not read the setlist file: ' + (e && e.message || e), 'err'); return 0; });
  };
  SL.addList = SL.openList;
  function initFolder() {
    showFolder();
    $('slFolder').addEventListener('click', function () { SL.chooseFolder(); });
    $('slAllow').addEventListener('click', function () {
      var f = pendingList;
      if (!dirHandle) { SL.chooseFolder(); return; }
      if (f) SL.openList(f);
    });
    idbGet('dir').then(function (h) { if (h && !dirHandle) { dirHandle = h; showFolder(); } });
  }
  // ---------- reading many project files, with a progress bar ----------
  function setProg(done, total) {
    var el = $('slProg'); if (!el) return;
    if (total == null) { el.hidden = true; return; }
    el.hidden = false; el.max = total; el.value = done;
  }
  function nextFrame() { return new Promise(function (res) { root.requestAnimationFrame(function () { root.setTimeout(res, 0); }); }); }
  // Reads the files one after the other; resolves to { entries, bad }. Shows "Loading song 3 of 31: Name" and a progress bar.
  function readEntries(files, label) {
    var out = [], bad = [], n = files.length, chain = Promise.resolve();
    files.forEach(function (f, i) {
      var nm = f.name.replace(/\.clicktrack\.json$/i, '').replace(/\.json$/i, '');
      chain = chain.then(function () {
        status(label + ' song ' + (i + 1) + ' of ' + n + ': ' + nm + '…'); setProg(i, n);
        return nextFrame();
      }).then(function () { return f.text(); }).then(function (txt) {
        var r = IO.parseProject(txt);
        var en = entryFrom(r, f.name);
        en.title = nm || en.title; en.keepTitle = true; en.fileName = f.name;     // the project file's name, not the name of the audio file inside it
        out.push(en);
      }).catch(function (e) { bad.push(f.name + ' (' + (e && e.message ? e.message : 'unreadable') + ')'); });
    });
    return chain.then(function () { setProg(n, n); return { entries: out, bad: bad }; });
  }
  function addJsons(files) {
    if (busy) return Promise.resolve(0);
    setBusy(true);
    return readEntries(files, 'Adding').then(function (r) {
      r.entries.forEach(function (en) { items.push(en); });
      if (r.entries.length) modified = true;
      render(); schedulePreload(300);
      if (r.bad.length) { status('Added ' + r.entries.length + ', but could not add: ' + r.bad.join('; '), 'warn'); APP.setMsg('Could not add: ' + r.bad.join('; '), 'err'); }
      else { status('Added ' + r.entries.length + ' song' + (r.entries.length === 1 ? '' : 's') + ' to the setlist.', 'good'); APP.setMsg('Added ' + r.entries.length + ' song' + (r.entries.length === 1 ? '' : 's') + ' to the setlist.', 'ok'); }
      return r.entries.length;
    }).catch(function (e) { status('Could not add the files: ' + (e && e.message ? e.message : e), 'warn'); return 0; }).then(function (n) { setBusy(false); setProg(0, null); return n; });
  }

  // ---------- saving and opening the whole setlist (.setlist.zip) ----------
  function cleanFileName(n) { return String(n || 'file').replace(/[\\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100) || 'file'; }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function baseOf(path) { return String(path).split('/').pop(); }
  function mimeOf(name) {
    var e = (/\.([A-Za-z0-9]+)$/.exec(name || '') || [])[1];
    return ({ mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/ogg', aif: 'audio/aiff', aiff: 'audio/aiff' })[(e || '').toLowerCase()] || '';
  }
  function setBusy(on) {
    busy = on;
    ['slSave', 'slOpen', 'slAddCur', 'slAddFiles', 'slFolder'].forEach(function (id) { if ($(id)) $(id).disabled = on; });
  }

  // "Save setlist": a small .setlist.txt that names the songs in order (the songs themselves stay in the clicktracks folder).
  // It always asks where to save and what to call it.
  SL.exportList = function () {
    if (busy) return Promise.resolve();
    if (!items.length) { APP.setMsg('The setlist is empty. Add some songs first.', 'err'); return Promise.resolve(); }
    keep();
    var name = $('slName').value.trim(), fname = cleanFileName(name || 'Setlist') + '.setlist.txt';
    return IO.askWhere(fname).then(function (where) {
      if (where === false) { status('Save cancelled.'); return; }
      var noFile = 0, lines = ['// ' + (name || 'Setlist') + ' - ' + items.length + ' song' + (items.length === 1 ? '' : 's') + ', in play order', '// One song per line. Lines starting with // or # are notes.', ''];
      items.forEach(function (it) {
        var n = it.fileName ? it.fileName.replace(/\.clicktrack\.json$/i, '').replace(/\.json$/i, '') : it.title;
        if (!it.fileName) noFile++;
        lines.push(n);
      });
      var blob = new root.Blob([lines.join('\r\n') + '\r\n'], { type: 'text/plain' });
      return IO.download(blob, fname, where).then(function (how) {
        if (how === false) { status('Save cancelled.'); return; }
        modified = false; render();
        status('Saved ' + items.length + ' song name' + (items.length === 1 ? '' : 's') + ' to ' + (how === 'picker' ? (IO.lastSavedName || fname) : fname) + '.' + (how === 'picker' ? '' : ' Check your Downloads folder.') +
          (noFile ? ' ' + noFile + ' song' + (noFile === 1 ? ' was' : 's were') + ' not loaded from a file, so ' + (noFile === 1 ? 'it is' : 'they are') + ' listed by title: save ' + (noFile === 1 ? 'it' : 'them') + ' as .clicktrack.json in the clicktracks folder with that name.' : ''), noFile ? 'warn' : 'good');
      });
    }).catch(function (e) {
      status('Could not save the setlist: ' + (e && e.message ? e.message : e), 'warn');
      APP.setMsg('Could not save the setlist: ' + (e && e.message ? e.message : e), 'err');
    });
  };

  SL.importZip = function (file) {
    if (busy) return Promise.resolve(0);
    setBusy(true); status('Opening ' + file.name + '…');
    var man, by = {}, out = [];
    function fileFrom(entry, name) {
      return entry.blob().then(function (b) { return b.arrayBuffer(); }).then(function (ab) { return new root.File([ab], name, { type: mimeOf(name) }); });
    }
    return CT.zip.read(file).then(function (list) {
      list.forEach(function (e) { by[e.name] = e; });
      if (!by['setlist.json']) throw new Error('This zip is not a setlist from this app (setlist.json is missing).');
      return by['setlist.json'].blob().then(function (b) { return b.text(); });
    }).then(function (txt) {
      man = JSON.parse(txt);
      if (!man || man.app !== SETLIST_ID || !Array.isArray(man.items)) throw new Error('This zip is not a setlist from this app.');
      // only now that the file is known to be a setlist, ask before replacing the current one
      if (items.length && !root.confirm('Replace the current setlist (' + items.length + ' song' + (items.length === 1 ? '' : 's') +
          (modified ? ', with changes you have not saved' : '') + ') with "' + file.name + '" (' + man.items.length + ' song' + (man.items.length === 1 ? '' : 's') + ')?')) {
        var cancel = new Error('cancelled'); cancel.cancelled = true; throw cancel;
      }
      var chain = Promise.resolve();
      man.items.forEach(function (m, idx) {
        chain = chain.then(function () {
          status('Opening ' + file.name + '… song ' + (idx + 1) + ' of ' + man.items.length);
          var pe = by[m.dir + '/project.json'];
          if (!pe) throw new Error('"' + m.dir + '/project.json" is missing from the zip.');
          return pe.blob().then(function (b) { return b.text(); }).then(function (t) {
            var r = IO.parseProject(t), jobs = [];
            if (m.song && by[m.song]) jobs.push(fileFrom(by[m.song], (r.songRef && r.songRef.name) || baseOf(m.song)).then(function (f) { r.songFile = f; }));
            (m.tracks || []).forEach(function (tp, j) {
              if (tp && by[tp] && j < r.project.tracks.length) jobs.push(fileFrom(by[tp], r.project.tracks[j].name || baseOf(tp)).then(function (f) { r.trackFiles[j] = f; }));
            });
            return Promise.all(jobs).then(function () {
              var it = entryFrom(r, m.title);
              if (m.title) { it.title = String(m.title); it.keepTitle = true; }
              if (m.spoken) it.spoken = String(m.spoken);
              out.push(it);
            });
          });
        });
      });
      return chain;
    }).then(function () {
      loadToken++; loadingId = null;                                   // cancels a song that was still loading
      Object.keys(preps).forEach(dropPrep);
      items = out; cur = -1; dirty = false; modified = false;
      if (man.mode === 'none' || man.mode === 'next' || man.mode === 'play') {
        mode = man.mode;
        try { root.localStorage.setItem(MODE_KEY, mode); } catch (e) { /* ignore */ }
        Array.prototype.forEach.call(document.querySelectorAll('input[name=slMode]'), function (r) { r.checked = r.value === mode; });
      }
      $('slName').value = man.name || file.name.replace(/\.setlist\.zip$/i, '').replace(/\.zip$/i, '');
      render(); schedulePreload(300);
      status('Opened "' + file.name + '": ' + items.length + ' song' + (items.length === 1 ? '' : 's') + '.', 'good');
      APP.setMsg('Opened the setlist "' + file.name + '" (' + items.length + ' songs).', 'ok');
      return items.length;
    }).catch(function (e) {
      if (e && e.cancelled) { status(''); return 0; }
      status('Could not open the setlist: ' + (e && e.message ? e.message : e), 'warn');
      APP.setMsg('Could not open the setlist: ' + (e && e.message ? e.message : e), 'err');
      return 0;
    }).then(function (n) { setBusy(false); return n; });
  };

  function removeAt(i) {
    var it = items[i];
    if (!root.confirm('Remove "' + it.title + '" from the setlist?')) return;
    dropPrep(it.id); modified = true;
    items.splice(i, 1);
    if (i === cur) { cur = -1; dirty = false; } else if (i < cur) cur--;
    render(); schedulePreload(300);
  }
  // Moves the entry `id` to just before / after the entry `targetId` (null target = the end).
  function moveTo(id, targetId, after) {
    var from = indexOfId(id); if (from < 0) return;
    var curId = cur >= 0 ? items[cur].id : null;
    var it = items.splice(from, 1)[0]; modified = true;
    var to = targetId ? indexOfId(targetId) : items.length - 1;
    if (to < 0) to = items.length - 1;
    items.splice(targetId ? (after ? to + 1 : to) : items.length, 0, it);
    cur = curId ? indexOfId(curId) : -1;
    render(); schedulePreload(300);
  }

  // ---------- list ----------
  // Playing length of a setlist entry in seconds (the trimmed length when the song is trimmed); 0 when it has no song.
  function lengthOf(it, i) {
    var d = it.songRef && it.songRef.duration, p = i === cur ? CT.state.project : it.project;
    if (!d) return 0;
    var a = +p.trimStart > 0 ? Math.min(+p.trimStart, d) : 0, b = +p.trimEnd > 0 && +p.trimEnd < d ? +p.trimEnd : d;
    var cuts = i === cur ? (CT.state.tl.cuts || []) : (p.skips && p.skips.length ? CT.tl.compute(p, d).cuts : []), cut = 0;
    cuts.forEach(function (c) { var s = Math.max(c.s, a), e = Math.min(c.e, b); if (e > s) cut += e - s; });
    return Math.max(0, b - a - cut);
  }
  var curLen = 0;
  function fmtLong(s) {
    s = Math.round(s);
    var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') + m : m) + ':' + (sec < 10 ? '0' : '') + sec;
  }

  function render() {
    var ol = $('slList');
    ol.innerHTML = '';
    $('slCount').textContent = items.length ? '(' + items.length + ')' : '';
    $('slEmpty').hidden = items.length > 0;
    curLen = cur >= 0 && items[cur] ? lengthOf(items[cur], cur) : 0;
    var total = 0, noSong = 0;
    items.forEach(function (it, i) { var l = lengthOf(it, i); total += l; if (!l) noSong++; });
    $('slTotal').textContent = items.length ? 'Total ' + fmtLong(total) + (noSong ? ' (' + noSong + ' without a song not counted)' : '') : '';
    items.forEach(function (it, i) {
      var li = document.createElement('li');
      li.className = 'slitem' + (i === cur ? ' cur' : '') + (it.id === loadingId ? ' loading' : '');
      li.dataset.id = it.id;
      li.draggable = true;
      var sub = [];
      var dur = lengthOf(it, i);
      if (dur) sub.push(fmtLong(dur));
      var secs = it.project.sections;
      sub.push(round2(secs[0].bpm) + ' BPM' + (secs.length > 1 ? ' +' + (secs.length - 1) : ''));
      if (!it.songFile) sub.push('no audio');
      else if (it.project.tracks.some(function (t, j) { return !it.trackFiles[j]; })) sub.push('track audio missing');
      if (it.project.tracks.length) sub.push(it.project.tracks.length + ' track' + (it.project.tracks.length > 1 ? 's' : ''));
      if (i === cur && dirty) sub.push('edited');
      var tag = '';
      if (it.id === loadingId) tag = '<span class="sltag">loading…</span>';
      else if (i === cur + 1 && preps[it.id]) tag = '<span class="sltag' + (preps[it.id].ready ? ' ok' : '') + '">' + (preps[it.id].ready ? 'ready' : 'preparing…') + '</span>';
      else if (i === cur + 1) tag = '<span class="sltag">next</span>';
      li.innerHTML = '<span class="slgrip" title="Drag to reorder">&#8942;&#8942;</span><span class="slnum">' + (i + 1) + '</span>' +
        '<span class="slbody"><span class="sltitle"></span><span class="slsub"></span></span>' + tag +
        '<button class="slrm noperf" title="Remove from the setlist">&#10005;</button>';
      li.querySelector('.sltitle').textContent = it.title;
      li.querySelector('.slsub').textContent = sub.join(' · ');
      li.addEventListener('click', function (e) {
        if (e.target.closest('.slrm')) { removeAt(indexOfId(it.id)); return; }
        if (i !== cur) load(indexOfId(it.id));
      });
      ol.appendChild(li);
    });
    $('slUnsaved').textContent = items.length && modified ? '● Not saved yet. Use Save setlist to keep it.' : '';
    $('slPrev').disabled = cur <= 0;
    $('slNext').disabled = cur + 1 >= items.length;
    updatePerfBar();
  }

  // drag to reorder
  var dragId = null;
  function clearMarks() { Array.prototype.forEach.call($('slList').querySelectorAll('.dropbefore,.dropafter,.dragging'), function (e) { e.classList.remove('dropbefore', 'dropafter', 'dragging'); }); }
  function endDrag() { dragId = null; clearMarks(); }
  function initDrag() {
    var ol = $('slList');
    ol.addEventListener('dragstart', function (e) {
      var li = e.target.closest ? e.target.closest('.slitem') : null;
      if (!li) return;
      dragId = li.dataset.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragId);
      li.classList.add('dragging');
    });
    ol.addEventListener('dragover', function (e) {
      if (!dragId) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      var li = e.target.closest('.slitem');
      Array.prototype.forEach.call(ol.querySelectorAll('.dropbefore,.dropafter'), function (x) { x.classList.remove('dropbefore', 'dropafter'); });
      if (li && li.dataset.id !== dragId) {
        var r = li.getBoundingClientRect();
        li.classList.add(e.clientY < r.top + r.height / 2 ? 'dropbefore' : 'dropafter');
      }
    });
    ol.addEventListener('drop', function (e) {
      if (!dragId) return;
      e.preventDefault();
      var li = e.target.closest('.slitem'), id = dragId;
      if (li && li.dataset.id !== id) {
        var r = li.getBoundingClientRect();
        moveTo(id, li.dataset.id, e.clientY >= r.top + r.height / 2);
      } else if (!li) moveTo(id, null, true);
      endDrag();
    });
    ol.addEventListener('dragend', endDrag);
  }

  // ---------- performance mode ----------
  function fitPerf() {
    if (perf) {
      var n = S.project.tracks.length;
      // use all the height that is left below the transport row
      var top = $('wfScroll').getBoundingClientRect().top + (root.pageYOffset || 0);
      var avail = root.innerHeight - top - 56;                 // panel padding and margin, page padding, a little air
      W().mainH = Math.max(170, Math.min(900, Math.floor(avail / (1 + n / 4))));
    } else W().mainH = 0;
    W().refresh();
  }
  function W() { return CT.wave; }
  function updatePerfBar() {
    var it = cur >= 0 ? items[cur] : null, nx = items[cur + 1];
    $('perfTitle').textContent = it ? it.title : (S.songRef && S.songRef.name ? titleOf(S.songRef) : 'No song loaded');
    var sub = it ? (cur + 1) + ' of ' + items.length : '';
    if (items.length && it) sub += nx ? '  ·  next: ' + nx.title : '  ·  last song';
    $('perfSub').textContent = sub;
  }
  SL.setPerf = function (on) {
    perf = !!on;
    document.body.classList.toggle('perf', perf);
    $('slPanel').classList.remove('open');
    if (!perf && document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
    root.requestAnimationFrame(function () { fitPerf(); W().fit(); });
    if (perf && announceOn && cur === 0 && !A.playing && A.currentPos() <= A.beginPos() + 0.05) announceItem(0, 'upfirst');
  };

  // ---------- wiring ----------
  function wire() {
    initDrag();
    initFolder();
    $('slAddCur').addEventListener('click', addCurrent);
    $('slAddFiles').addEventListener('click', function () { $('slFile').click(); });
    $('slFile').addEventListener('change', function () { SL.addFiles(this.files); this.value = ''; });
    $('slSave').addEventListener('click', function () { SL.exportList(); });
    $('slOpen').addEventListener('click', function () { $('slZip').click(); });
    $('slZip').addEventListener('change', function () { var f = this.files[0]; this.value = ''; if (f) SL.openList(f); });
    $('slPrev').addEventListener('click', function () { SL.prev(); });
    $('slNext').addEventListener('click', function () { SL.next(); });
    var HIDE_KEY = 'clicktrack-setlist-hidden';
    function setHidden(h) {
      document.body.classList.toggle('slhidden', h);
      try { root.localStorage.setItem(HIDE_KEY, h ? '1' : '0'); } catch (e) { /* ignore */ }
      root.requestAnimationFrame(function () { if (W().refresh) W().refresh(); });
    }
    try { if (root.localStorage.getItem(HIDE_KEY) === '1') document.body.classList.add('slhidden'); } catch (e) { /* ignore */ }
    $('slCollapse').addEventListener('click', function () { setHidden(true); });
    $('slToggle').addEventListener('click', function () {
      if (root.matchMedia && root.matchMedia(WIDE).matches) setHidden(false);     // wide screen: the panel sits in the margin
      else $('slPanel').classList.toggle('open');                                  // narrow screen: it slides in as a drawer
    });
    if (root.matchMedia) {                                                         // zoomed out to the wide layout: a drawer left open must not linger
      var wm = root.matchMedia(WIDE), onWide = function () { if (wm.matches) $('slPanel').classList.remove('open'); };
      if (wm.addEventListener) wm.addEventListener('change', onWide); else if (wm.addListener) wm.addListener(onWide);
    }
    $('slClose').addEventListener('click', function () { $('slPanel').classList.remove('open'); });
    Array.prototype.forEach.call(document.querySelectorAll('input[name=slMode]'), function (r) {
      r.checked = r.value === mode;
      r.addEventListener('change', function () {
        if (!this.checked) return;
        mode = this.value;
        try { root.localStorage.setItem(MODE_KEY, mode); } catch (e) { /* ignore */ }
      });
    });
    $('slAnnounce').checked = announceOn;
    $('slAnnounce').addEventListener('change', function () {
      announceOn = this.checked;
      try { root.localStorage.setItem(ANN_KEY, announceOn ? '1' : '0'); } catch (e) { /* ignore */ }
    });
    $('slAnnNow').addEventListener('click', function () { announceUpcoming(); });
    $('perfAnn').addEventListener('click', function () { announceUpcoming(); });
    $('slSpoken').addEventListener('click', function () {
      var it = items[cur];
      if (!it) { APP.setMsg('Load a song from the setlist first.', 'err'); return; }
      var v = root.prompt('How should "' + it.title + '" be spoken? Use a phonetic spelling if needed. Leave empty to use the title.', it.spoken || it.title);
      if (v === null) return;
      v = v.trim(); it.spoken = v && v !== it.title ? v : '';
      modified = true; render();
      if (nameKeyOf(it)) announceItem(cur, 'nextup');
      else status('"' + (it.spoken || it.title) + '" has no recorded clip yet, so the browser voice will be used until one is generated.', 'warn');
    });
    $('slPerf').addEventListener('click', function () { SL.setPerf(true); });
    $('perfExit').addEventListener('click', function () { SL.setPerf(false); });
    $('perfPrev').addEventListener('click', function () { SL.prev(); });
    $('perfNext').addEventListener('click', function () { SL.next(); });
    $('perfFull').addEventListener('click', function () {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(function () { /* refused */ });
    });
    root.addEventListener('resize', function () { if (perf) fitPerf(); });
    // keys in performance mode: PageDown / N = next song, PageUp / P = previous song (page-turner pedals send PageUp/PageDown), Esc = leave
    document.addEventListener('keydown', function (e) {
      if (!perf) return;
      var tag = document.activeElement && document.activeElement.tagName;
      if (/INPUT|SELECT|TEXTAREA/.test(tag) || e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.code === 'PageDown' || e.code === 'KeyN') { e.preventDefault(); SL.next(); }
      else if (e.code === 'PageUp' || e.code === 'KeyP') { e.preventDefault(); SL.prev(); }
      else if (e.code === 'KeyA') { e.preventDefault(); announceUpcoming(); }
      else if (e.code === 'Escape') { e.preventDefault(); SL.setPerf(false); }
    });
    // the setlist only lives in this page until it is saved, so protect unsaved changes from a stray reload or closed tab
    root.addEventListener('beforeunload', function (e) {
      if (SL.allowUnload || !items.length || !modified) return;
      e.preventDefault(); e.returnValue = '';
    });
  }

  SL.state = function () { return { items: items.map(function (i) { return i.title; }), cur: cur, mode: mode, dirty: dirty, preps: Object.keys(preps).map(function (k) { return preps[k].ready; }), perf: perf, modified: modified, name: $('slName').value }; };

  wire();
  render();
})(typeof window !== 'undefined' ? window : globalThis);
