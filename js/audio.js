/* Audio engine: song decoding, and sample-synced playback of the song together with the click.
 * The song and every click are scheduled on the same AudioContext clock.
 */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};

  var A = CT.audio = {
    ctx: null,
    song: null,            // { name, size, hash, buffer, duration, peaks }
    playing: false,
    playhead: 0,           // song time in seconds (may be negative during a count-in)
    clickVol: 0.8, songVol: 1, voiceVol: 1,
    muteClick: false, muteSong: false, muteVoice: false,
    voiceBuffers: {}, voicesReady: null,
    splitPreview: false,   // preview as exported: click left, song right
    loopOn: false,
    speed: 1,              // applied speed multiplier (song buffer already stretched to match)
    onFrame: null, onState: null
  };

  var clickGain, songGain, clickPan, songPan, voiceGain;
  var planEvents = [];            // clicks + spoken cue clips, sorted by song time
  var songSrc = null;
  var stretchCache = {};          // speed key -> stretched AudioBuffer of the current song
  var nodes = [];                 // scheduled click nodes { s, when }
  var bufCache = {};
  var t0 = 0, p0 = 0;             // context time / song time at the start of the current run
  var loopRange = null;           // { start, end } while looping
  var passBase = 0, passStartSong = 0, idx = 0;
  var timer = null, raf = null;
  var LOOKAHEAD_MS = 25, AHEAD = 0.15;

  A.ensure = function () {
    if (!A.ctx) {
      var AC = root.AudioContext || root.webkitAudioContext;
      try { A.ctx = new AC({ sampleRate: 44100 }); } catch (e) { A.ctx = new AC(); }
      clickGain = A.ctx.createGain(); songGain = A.ctx.createGain();
      clickPan = A.ctx.createStereoPanner(); songPan = A.ctx.createStereoPanner();
      voiceGain = A.ctx.createGain();
      clickGain.connect(clickPan); songGain.connect(songPan); voiceGain.connect(clickPan);
      clickPan.connect(A.ctx.destination); songPan.connect(A.ctx.destination);
      A.applyVolumes();
      A.loadVoices();
    }
    if (A.ctx.state === 'suspended') A.ctx.resume();
    return A.ctx;
  };

  A.applyVolumes = function () {
    if (!A.ctx) return;
    clickGain.gain.value = A.muteClick ? 0 : A.clickVol;
    voiceGain.gain.value = A.muteVoice ? 0 : A.voiceVol;
    songGain.gain.value = A.muteSong ? 0 : A.songVol;
    clickPan.pan.value = A.splitPreview ? -1 : 0;
    songPan.pan.value = A.splitPreview ? 1 : 0;
  };

  function b64ToBuf(b64) {
    var bin = root.atob(b64), u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u.buffer;
  }

  // Decodes the built-in spoken cue words (js/voices.js) once the audio context exists.
  A.loadVoices = function () {
    if (A.voicesReady) return A.voicesReady;
    var clips = CT.voiceClips || {};
    A.voicesReady = Promise.all(Object.keys(clips).map(function (k) {
      return new Promise(function (res) {
        A.ctx.decodeAudioData(b64ToBuf(clips[k].data), function (b) { A.voiceBuffers[k] = b; res(); }, function () { res(); });
      });
    }));
    return A.voicesReady;
  };

  A.voiceDur = function (key) { var c = (CT.voiceClips || {})[key]; return c ? c.dur : undefined; };
  A.voiceKnown = function (key) { return A.voiceDur(key) !== undefined; };

  // Rebuilds the list of things to schedule (clicks and spoken cues) for the current project and speed.
  A.planVoice = function () {
    var tl = CT.state.tl;
    var v = CT.tl.voiceEvents(tl, CT.state.project, A.speed, A.voiceDur);
    planEvents = tl.events.concat(v).sort(function (a, b) { return a.time - b.time; });
    return planEvents;
  };

  function decode(ab) {
    return new Promise(function (res, rej) { A.ctx.decodeAudioData(ab, res, rej); });
  }

  A.loadSong = function (file) {
    A.ensure();
    return file.arrayBuffer().then(function (ab) {
      return CT.io.hashBuffer(ab).then(function (hash) {
        return decode(ab.slice(0)).then(function (buf) {
          stretchCache = {}; A.speed = 1;
          A.song = {
            name: file.name, size: file.size, hash: hash, bytes: ab, type: file.type || '',
            buffer: buf, duration: buf.duration, peaks: CT.wave.computePeaks(buf)
          };
          return A.song;
        });
      });
    });
  };

  A.endTime = function () {
    var tl = CT.state.tl;
    if (A.song) return A.song.duration;
    return tl.events.length ? tl.lastTime + 0.6 : 0;
  };

  function skey(v) { return (Math.round(v * 1000) / 1000).toFixed(3); }

  // Buffer that is actually played at the applied speed (null if it has not been computed yet).
  A.activeBuffer = function () {
    if (!A.song) return null;
    if (A.speed === 1) return A.song.buffer;
    return stretchCache[skey(A.speed)] || null;
  };

  // Applies a new speed. Resolves when audio is ready (song stretched, if there is one).
  // onProgress(0..1) is called while stretching. Resolves to the speed that is now applied.
  A.setSpeed = function (v, onProgress) {
    v = Math.min(2, Math.max(0.5, Math.round(v * 1000) / 1000));
    var wasPlaying = A.playing, pos = A.currentPos();
    if (!A.song || v === 1 || stretchCache[skey(v)]) {
      if (wasPlaying) halt();
      A.playhead = pos;
      A.speed = v;
      if (wasPlaying) A.start(); else if (A.onFrame) A.onFrame(A.playhead);
      return Promise.resolve(v);
    }
    A.ensure();
    if (wasPlaying) { A.playhead = pos; halt(); if (A.onState) A.onState(); }
    var song = A.song, key = skey(v);
    return CT.stretch.buffer(A.ctx, song.buffer, v, onProgress).then(function (nb) {
      if (A.song !== song) return A.speed;            // another song was loaded meanwhile
      var keys = Object.keys(stretchCache);
      if (keys.length >= 3) delete stretchCache[keys[0]];
      stretchCache[key] = nb;
      return v;
    });
  };

  // Makes the already-computed speed take effect and resumes playback if needed.
  A.commitSpeed = function (v, resume) {
    A.speed = v;
    if (resume) A.start(); else if (A.onFrame) A.onFrame(A.playhead);
  };

  function clickBuffer(kinds, dur) {
    var key = kinds.join('+') + '|' + Math.round(dur * 1000);
    if (!bufCache[key]) {
      var d = CT.synth.get(kinds, dur, A.ctx.sampleRate);
      var b = A.ctx.createBuffer(1, d.length, A.ctx.sampleRate);
      b.getChannelData(0).set(d);
      bufCache[key] = b;
    }
    return bufCache[key];
  }

  function scheduleVoice(ev, when) {
    var buf = A.voiceBuffers[ev.key];
    if (!buf) return;
    var s = A.ctx.createBufferSource();
    s.buffer = buf;
    s.connect(voiceGain);
    s.start(when);
    nodes.push({ s: s, when: when });
  }

  function scheduleClick(ev, when) {
    if (ev.voice) { scheduleVoice(ev, when); return; }
    if (!ev.kinds.length) return;
    var s = A.ctx.createBufferSource();
    s.buffer = clickBuffer(ev.kinds, CT.tl.clickDur(CT.state.tl, ev, A.speed));
    s.connect(clickGain);
    s.start(when);
    nodes.push({ s: s, when: when });
  }

  A.preview = function (kinds) {
    A.ensure();
    if (!kinds || !kinds.length) return;
    var s = A.ctx.createBufferSource();
    s.buffer = clickBuffer(kinds, 0.04);
    s.connect(clickGain);
    s.start();
  };

  A.loopRangeFor = function (i) {
    var tl = CT.state.tl;
    if (i < 0 || i >= tl.starts.length) return null;
    var s = tl.starts[i], e = tl.ends[i];
    if (A.song) e = Math.min(e, A.song.duration);
    return e - s >= 0.05 ? { start: s, end: e } : null;
  };

  A.currentPos = function () {
    if (!A.playing) return A.playhead;
    var el = (A.ctx.currentTime - t0) * A.speed;
    if (el < 0) return p0;
    if (!loopRange) return p0 + el;
    var len = loopRange.end - loopRange.start, first = loopRange.end - p0;
    if (el < first) return p0 + el;
    return loopRange.start + ((el - first) % len);
  };

  function stopSong() {
    if (songSrc) { try { songSrc.stop(); } catch (e) {} try { songSrc.disconnect(); } catch (e2) {} songSrc = null; }
  }

  function startSong(p, startCtx) {
    stopSong();
    if (!A.song) return;
    var buf = A.activeBuffer(), r = A.speed;
    if (!buf || p >= A.song.duration) return;
    var src = A.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(songGain);
    var at = startCtx, off = p / r;
    if (p < 0) { at = startCtx - p / r; off = 0; }
    if (loopRange) {
      src.loop = true;
      src.loopStart = Math.max(0, loopRange.start) / r;
      src.loopEnd = Math.min(A.song.duration, loopRange.end) / r;
    }
    src.start(at, off);
    songSrc = src;
  }

  function pruneNodes() {
    var now = A.ctx.currentTime;
    nodes = nodes.filter(function (n) { return n.when > now - 0.5; });
  }

  function scheduler() {
    if (!A.playing) return;
    var ev = planEvents, now = A.ctx.currentTime;
    for (;;) {
      if (idx < ev.length && (!loopRange || ev[idx].time < loopRange.end - 1e-9)) {
        var when = passBase + (ev[idx].time - passStartSong) / A.speed;
        if (when > now + AHEAD) break;
        if (when >= now - 0.005) scheduleClick(ev[idx], Math.max(when, now));
        idx++;
        continue;
      }
      if (!loopRange) break;
      var passEnd = passBase + (loopRange.end - passStartSong) / A.speed;
      if (passEnd > now + AHEAD) break;
      passBase = passEnd;
      passStartSong = loopRange.start;
      idx = CT.tl.lowerBound(ev, loopRange.start - 1e-9);
    }
    pruneNodes();
    if (!loopRange && A.currentPos() >= A.endTime()) { finish(); return; }
    timer = setTimeout(scheduler, LOOKAHEAD_MS);
  }

  function frame() {
    if (!A.playing) return;
    if (A.onFrame) A.onFrame(A.currentPos());
    raf = requestAnimationFrame(frame);
  }

  function halt() {
    A.playing = false;
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    stopSong();
    nodes.forEach(function (n) { try { n.s.stop(); } catch (e) {} });
    nodes = [];
  }

  function finish() {
    halt();
    A.playhead = -CT.state.tl.lead;
    if (A.onFrame) A.onFrame(A.playhead);
    if (A.onState) A.onState();
  }

  A.start = function () {
    A.ensure();
    if (A.playing) return;
    if (A.song && !A.activeBuffer()) return;       // song still being prepared for this speed
    var tl = CT.state.tl;
    var p = A.playhead;
    loopRange = A.loopOn ? A.loopRangeFor(CT.state.sel) : null;
    if (loopRange) {
      if (p < loopRange.start || p >= loopRange.end) p = loopRange.start;
    } else if (p >= A.endTime() - 0.01 || p < -tl.lead) {
      p = -tl.lead;
    }
    t0 = A.ctx.currentTime + 0.1;
    p0 = p;
    A.playing = true;
    startSong(p, t0);
    passBase = t0; passStartSong = p;
    A.planVoice();
    idx = CT.tl.lowerBound(planEvents, p - 1e-9);
    scheduler();
    frame();
    if (A.onState) A.onState();
  };

  A.pause = function () {
    if (!A.playing) return;
    A.playhead = A.currentPos();
    halt();
    if (A.onFrame) A.onFrame(A.playhead);
    if (A.onState) A.onState();
  };

  A.stop = function () {
    halt();
    A.playhead = -CT.state.tl.lead;
    if (A.onFrame) A.onFrame(A.playhead);
    if (A.onState) A.onState();
  };

  A.toggle = function () { if (A.playing) A.pause(); else A.start(); };

  A.seek = function (t) {
    var was = A.playing;
    if (was) halt();
    A.playhead = t;
    if (was) A.start(); else if (A.onFrame) A.onFrame(t);
  };

  A.restart = function () { A.seek(A.currentPos()); };

  // Called after the timeline was rebuilt (an edit). Re-plans the clicks that have not played yet
  // without touching the song source.
  A.resync = function () {
    if (!A.playing) {
      if (A.playhead < -CT.state.tl.lead) A.playhead = -CT.state.tl.lead;
      return;
    }
    var now = A.ctx.currentTime, pos = A.currentPos();
    nodes.forEach(function (n) { if (n.when > now) { try { n.s.stop(); } catch (e) {} } });
    nodes = nodes.filter(function (n) { return n.when <= now; });
    if (loopRange) {
      var nr = A.loopRangeFor(CT.state.sel);
      if (!nr || pos < nr.start || pos >= nr.end) { A.playhead = nr ? nr.start : pos; halt(); A.start(); return; }
      loopRange = nr;
      if (songSrc) {
        songSrc.loopStart = Math.max(0, nr.start) / A.speed;
        songSrc.loopEnd = (A.song ? Math.min(A.song.duration, nr.end) : nr.end) / A.speed;
      }
    }
    p0 = pos; t0 = now; passBase = now; passStartSong = pos;
    A.planVoice();
    idx = CT.tl.lowerBound(planEvents, pos + 0.01);
  };
})(typeof window !== 'undefined' ? window : globalThis);
