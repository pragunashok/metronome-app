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
    splitPreview: true,    // the preview always uses the pans, as the export does
    loopOn: false,
    clickPan: -1, songPan: 1, voicePan: -1,
    tracks: [],            // backing tracks (audio side), index-aligned with project.tracks; null = audio not loaded
    speed: 1,
    pitch: 0,              // applied pitch shift of the song in semitones (the click is not shifted)              // applied speed multiplier (song buffer already stretched to match)
    onFrame: null, onState: null,
    onEnd: null            // called when playback reaches the end of the song by itself
  };

  var clickGain, songGain, clickBus, songBus, voiceBus, voiceGain;
  var trackSrcs = [];             // running backing-track sources
  var planEvents = [];            // clicks + spoken cue clips, sorted by song time
  var songSrc = null;
  var stretchCache = {};          // speed key -> stretched AudioBuffer of the current song
  var nodes = [];                 // scheduled click nodes { s, when }
  var bufCache = {};
  var t0 = 0, p0 = 0;             // context time / song time at the start of the current run
  var loopRange = null;           // { start, end } while looping
  var passBase = 0, passStartSong = 0, idx = 0;
  var timer = null, raf = null;
  var LOOKAHEAD_MS = 25, AHEAD = 0.25;      // clicks are handed to the audio clock this far ahead, so a brief stall of the page does not drop one

  // A pan bus: stereo in -> stereo out. pan -1..1. At 0 the stereo image is untouched; towards a side the
  // two channels are folded (averaged) onto that side, so +/-1 puts the mono sum of the source on one channel.
  function makeBus() {
    var c = A.ctx, inp = c.createGain(), sp = c.createChannelSplitter(2), mg = c.createChannelMerger(2);
    inp.channelCount = 2; inp.channelCountMode = 'explicit'; inp.channelInterpretation = 'speakers';
    var g = { ll: c.createGain(), rl: c.createGain(), lr: c.createGain(), rr: c.createGain() };
    inp.connect(sp);
    sp.connect(g.ll, 0); sp.connect(g.rl, 1); sp.connect(g.lr, 0); sp.connect(g.rr, 1);
    g.ll.connect(mg, 0, 0); g.rl.connect(mg, 0, 0); g.lr.connect(mg, 0, 1); g.rr.connect(mg, 0, 1);
    mg.connect(c.destination);
    function setPan(p) {
      var w = Math.abs(p);
      if (p < 0) { g.ll.gain.value = 1 - w / 2; g.rl.gain.value = w / 2; g.lr.gain.value = 0; g.rr.gain.value = 1 - w; }
      else { g.ll.gain.value = 1 - w; g.rl.gain.value = 0; g.lr.gain.value = w / 2; g.rr.gain.value = 1 - w / 2; }
    }
    setPan(0);
    return { input: inp, setPan: setPan, dispose: function () { try { inp.disconnect(); mg.disconnect(); } catch (e) {} } };
  }

  A.ensure = function () {
    if (!A.ctx) {
      var AC = root.AudioContext || root.webkitAudioContext;
      try { A.ctx = new AC({ sampleRate: 44100 }); } catch (e) { A.ctx = new AC(); }
      clickGain = A.ctx.createGain(); songGain = A.ctx.createGain();
      clickBus = makeBus(); songBus = makeBus(); voiceBus = makeBus();
      voiceGain = A.ctx.createGain();
      clickGain.connect(clickBus.input); songGain.connect(songBus.input); voiceGain.connect(voiceBus.input);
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
    clickBus.setPan(A.splitPreview ? A.clickPan : 0);
    songBus.setPan(A.splitPreview ? A.songPan : 0);
    voiceBus.setPan(A.splitPreview ? A.voicePan : 0);
    A.tracks.forEach(function (t, i) {
      var s = CT.state.project.tracks[i];
      if (!t || !s) return;
      t.gain.gain.value = s.mute ? 0 : s.volume;
      t.bus.setPan(A.splitPreview ? s.pan : 0);
    });
  };

  // ---------- backing tracks ----------
  // Decodes a file into a track object. Add it to A.tracks yourself (and its settings to project.tracks).
  // background = true: the heavy steps are done in small slices (used while another song is playing).
  A.makeTrack = function (file, background) {
    A.ensure();
    return file.arrayBuffer().then(function (ab) {
      return CT.io.hashBuffer(ab).then(function (hash) {
        return decode(ab.slice(0)).then(function (buf) {
          return peaksOf(buf, background).then(function (peaks) {
            var t = { name: file.name, size: file.size, hash: hash, bytes: ab, type: file.type || '', buffer: buf,
                      duration: buf.duration, peaks: peaks, cache: {}, order: [], applied: 0 };
            t.gain = A.ctx.createGain();
            t.bus = makeBus();
            t.gain.connect(t.bus.input);
            return t;
          });
        });
      });
    });
  };
  function peaksOf(buf, background) {
    return background ? CT.wave.computePeaksAsync(buf) : Promise.resolve(CT.wave.computePeaks(buf));
  }
  A.disposeTrack = function (t, quiet) {
    if (!t) return;
    if (!quiet) stopTrackSrcs();            // quiet: the track was never playing (e.g. a preloaded one), leave the running sources alone
    try { t.gain.disconnect(); } catch (e) {}
    t.bus.dispose();
  };
  function tsettings(i) { return CT.state.project.tracks[i] || { offsetSec: 0, pitch: 0 }; }
  A.trackBuffer = function (t) {
    if (!t) return null;
    if (A.speed === 1 && !t.applied) return t.buffer;
    return t.cache[skey(A.speed, t.applied)] || null;
  };
  function stopTrackSrcs() {
    trackSrcs.forEach(dropSrc);
    trackSrcs = [];
  }
  // Starts every track for a pass: song position p is heard at context time startCtx; the pass ends at endCtx (or never).
  function startTracks(p, startCtx, endCtx) {
    var r = A.speed, T0 = A.trimStart(), T1 = A.trimEnd(), trimEnd = A.song && T1 < A.song.duration - 1e-6;
    A.tracks.forEach(function (t, i) {
      var buf = A.trackBuffer(t);
      if (!buf) return;
      var pe = Math.max(p, T0);                         // song time at which this track's audio really starts
      var tt = pe - (tsettings(i).offsetSec || 0), at = startCtx + (pe - p) / r, off;
      if (tt < 0) { at -= tt / r; off = 0; } else { off = tt / r; }
      if (off >= buf.duration - 1e-4) return;
      var hasEnd = endCtx !== null && endCtx !== undefined;
      if (hasEnd && at >= endCtx) return;
      var stopAt = null;
      if (!hasEnd && trimEnd) stopAt = startCtx + (T1 - p) / r;
      if (stopAt !== null && at >= stopAt) return;
      var s = A.ctx.createBufferSource();
      s.buffer = buf;
      fadeNode(s, t.gain, at, !hasEnd && T0 > 0 && p <= T0 + 1e-9 && tt >= 0, stopAt);
      s.start(at, off);
      if (hasEnd) s.stop(endCtx); else if (stopAt !== null) s.stop(stopAt);
      trackSrcs.push(s);
      s.onended = function () { var k = trackSrcs.indexOf(s); if (k >= 0) trackSrcs.splice(k, 1); dropSrc(s); };
    });
  }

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
    planEvents = tl.events.concat(v).filter(function (e) { return A.inTrim(e, tl); }).sort(function (a, b) { return a.time - b.time; });
    return planEvents;
  };

  function decode(ab) {
    return new Promise(function (res, rej) { A.ctx.decodeAudioData(ab, res, rej); });
  }

  // Decodes a song file into a song object without making it the current song.
  A.decodeSong = function (file, background) {
    A.ensure();
    return file.arrayBuffer().then(function (ab) {
      return CT.io.hashBuffer(ab).then(function (hash) {
        return decode(ab.slice(0)).then(function (buf) {
          return peaksOf(buf, background).then(function (peaks) {
            return {
              name: file.name, size: file.size, hash: hash, bytes: ab, type: file.type || '',
              buffer: buf, duration: buf.duration, peaks: peaks, pre: {}
            };
          });
        });
      });
    });
  };

  // Makes a decoded song (or null) the current one. Speed and pitch go back to 1 / 0 unless the song brings
  // pre-stretched buffers in song.pre (see A.prestretch).
  A.useSong = function (song) {
    stretchCache = (song && song.pre) || {};
    A.speed = 1; A.pitch = 0;
    A.tracks.forEach(function (t) { if (t) { t.cache = {}; t.order = []; t.applied = 0; } });
    A.song = song || null;
  };

  A.loadSong = function (file) {
    return A.decodeSong(file).then(function (song) { A.useSong(song); return song; });
  };

  // Computes, ahead of time, the stretched / pitch-shifted buffers a song and its tracks will need at the given
  // speed and pitches, without touching what is playing. The results are kept on the song (song.pre) and on
  // each track (t.cache), so adopting them later is instant.
  A.prestretch = function (song, tracks, trackPitches, v, p, onProgress) {
    A.ensure();
    var jobs = [];
    if (song && (v !== 1 || p)) {
      song.pre = song.pre || {};
      if (!song.pre[skey(v, p)]) jobs.push({ buf: song.buffer, p: p, done: function (nb) { song.pre[skey(v, p)] = nb; } });
    }
    tracks.forEach(function (t, i) {
      var tp = Math.min(12, Math.max(-12, trackPitches[i] || 0));
      if (t && (v !== 1 || tp) && !t.cache[skey(v, tp)]) jobs.push({ buf: t.buffer, p: tp, done: function (nb) {
        var k = skey(v, tp); t.cache[k] = nb; t.order.push(k);
      } });
    });
    var n = 0;
    function next() {
      if (n >= jobs.length) return Promise.resolve();
      var j = jobs[n], base = n / jobs.length;
      return CT.stretch.shift(A.ctx, j.buf, v, j.p, function (q) { if (onProgress) onProgress(base + q / jobs.length); }, 100).then(function (nb) {
        j.done(nb); n++; return next();
      });
    }
    return next();
  };

  // ---- trim: the song, backing tracks and clicks are cut to [trimStart, trimEnd] without moving anything
  // (every time stays in the original song's time, so clicks and tracks stay locked to the audio).
  var FADE = 0.008;
  A.trimStart = function () {
    var t = +CT.state.project.trimStart || 0;
    return A.song && t > 0 ? Math.min(t, Math.max(0, A.song.duration - 0.05)) : 0;
  };
  A.trimEnd = function () {
    if (!A.song) return 0;
    var t = +CT.state.project.trimEnd || 0, d = A.song.duration;
    return t > 0 && t < d - 0.01 ? Math.max(t, A.trimStart() + 0.05) : d;
  };
  A.isTrimmed = function () { return !!A.song && (A.trimStart() > 0 || A.trimEnd() < A.song.duration - 1e-6); };
  // A click (or spoken cue) is played unless it falls outside the trim. Count-in clicks still play when the song's first bar is inside the trim.
  A.inTrim = function (ev, tl) {
    var T0 = A.trimStart(), T1 = A.trimEnd();
    if (ev.time >= T1 - 1e-9 && A.song && T1 < A.song.duration - 1e-6) return false;
    if (T0 <= 0) return true;
    if (ev.time >= T0 - 1e-9) return true;
    return !!ev.countIn && tl.starts.length > 0 && tl.starts[0] >= T0 - 1e-9;
  };
  // Where playback (and Stop) starts: the count-in if there is one, otherwise the start of the trimmed song.
  A.beginPos = function () {
    var tl = CT.state.tl, T0 = A.trimStart();
    if (T0 <= 0) return -tl.lead;
    for (var i = 0; i < tl.events.length; i++) {
      if (A.inTrim(tl.events[i], tl)) return Math.min(T0, tl.events[i].time);
    }
    return T0;
  };
  function fadeNode(src, dest, at, fadeIn, stopAt) {
    if (!fadeIn && stopAt === null) { src.connect(dest); return; }
    var g = A.ctx.createGain();
    src.connect(g); g.connect(dest);
    g.gain.setValueAtTime(fadeIn ? 0 : 1, at);
    if (fadeIn) g.gain.linearRampToValueAtTime(1, at + FADE);
    if (stopAt !== null) {
      g.gain.setValueAtTime(1, Math.max(at + (fadeIn ? FADE : 0), stopAt - FADE));
      g.gain.linearRampToValueAtTime(0, stopAt);
    }
    src._g = g;
  }
  function dropSrc(s) {
    try { s.stop(); } catch (e) {}
    try { s.disconnect(); } catch (e2) {}
    if (s._g) { try { s._g.disconnect(); } catch (e3) {} s._g = null; }
  }

  A.endTime = function () {
    var tl = CT.state.tl;
    if (A.song) return A.trimEnd();
    return tl.events.length ? tl.lastTime + 0.6 : 0;
  };

  function skey(v, p) { return (Math.round(v * 1000) / 1000).toFixed(3) + '|' + (Math.round((p || 0) * 100) / 100).toFixed(2); }

  // Buffer that is actually played at the applied speed (null if it has not been computed yet).
  A.activeBuffer = function () {
    if (!A.song) return null;
    if (A.speed === 1 && !A.pitch) return A.song.buffer;
    return stretchCache[skey(A.speed, A.pitch)] || null;
  };

  // True when speed, song pitch and every track's pitch are already what is playing.
  A.isApplied = function (v, p) {
    if (A.speed !== v || A.pitch !== p) return false;
    return A.tracks.every(function (t, i) { return !t || t.applied === (tsettings(i).pitch || 0); });
  };

  // Applies a new speed and pitches (song pitch p, and each track's own pitch from the project).
  // Resolves when everything that has to be stretched is ready. onProgress(0..1) is called meanwhile.
  A.setSpeed = function (v, onProgress, pitch) {
    v = Math.min(2, Math.max(0.5, Math.round(v * 1000) / 1000));
    var p = pitch === undefined ? A.pitch : Math.min(12, Math.max(-12, Math.round(pitch * 100) / 100));
    var wasPlaying = A.playing, pos = A.currentPos();
    var jobs = [], song = A.song;
    if (song && (v !== 1 || p) && !stretchCache[skey(v, p)]) jobs.push({ buf: song.buffer, p: p, done: function (nb) {
      var keys = Object.keys(stretchCache);
      if (keys.length >= 3) delete stretchCache[keys[0]];
      stretchCache[skey(v, p)] = nb;
    } });
    var tpitch = A.tracks.map(function (t, i) { return Math.min(12, Math.max(-12, tsettings(i).pitch || 0)); });
    A.tracks.forEach(function (t, i) {
      var tp = tpitch[i];
      if (t && (v !== 1 || tp) && !t.cache[skey(v, tp)]) jobs.push({ buf: t.buffer, p: tp, done: function (nb) {
        var k = skey(v, tp);
        t.cache[k] = nb; t.order.push(k);
        while (t.order.length > 2) delete t.cache[t.order.shift()];
      }, owner: t });
    });
    if (!jobs.length) {
      if (wasPlaying) halt();
      A.playhead = pos;
      A.speed = v; A.pitch = p;
      A.tracks.forEach(function (t, i) { if (t) t.applied = tpitch[i]; });
      if (wasPlaying) A.start(); else if (A.onFrame) A.onFrame(A.playhead);
      return Promise.resolve(v);
    }
    A.ensure();
    if (wasPlaying) { A.playhead = pos; halt(); if (A.onState) A.onState(); }
    var n = 0;
    function next() {
      if (n >= jobs.length) return Promise.resolve(v);
      var j = jobs[n], base = n / jobs.length;
      return CT.stretch.shift(A.ctx, j.buf, v, j.p, function (q) { if (onProgress) onProgress(base + q / jobs.length); }).then(function (nb) {
        if (A.song !== song) return v;                           // another song was loaded meanwhile
        if (!j.owner || A.tracks.indexOf(j.owner) >= 0) j.done(nb);
        n++;
        return next();
      });
    }
    return next();
  };

  // Makes the already-computed speed and pitches take effect and resumes playback if needed.
  A.commitSpeed = function (v, resume, pitch) {
    A.speed = v; if (pitch !== undefined) A.pitch = pitch;
    A.tracks.forEach(function (t, i) { if (t) t.applied = Math.min(12, Math.max(-12, tsettings(i).pitch || 0)); });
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
    if (A.song) { e = Math.min(e, A.trimEnd()); s = Math.max(s, A.trimStart()); }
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
    if (songSrc) { dropSrc(songSrc); songSrc = null; }
  }

  function startSong(p, startCtx) {
    stopSong();
    if (!A.song) return;
    var buf = A.activeBuffer(), r = A.speed;
    var T0 = A.trimStart(), T1 = A.trimEnd();
    if (!buf || p >= T1) return;
    var src = A.ctx.createBufferSource();
    src.buffer = buf;
    var pe = Math.max(p, T0, 0);                         // song time at which the audio really starts
    var at = startCtx + (pe - p) / r, off = pe / r;
    var stopAt = !loopRange && T1 < A.song.duration - 1e-6 ? startCtx + (T1 - p) / r : null;
    fadeNode(src, songGain, at, !loopRange && T0 > 0 && p <= T0 + 1e-9, stopAt);
    if (loopRange) {
      src.loop = true;
      src.loopStart = Math.max(0, loopRange.start) / r;
      src.loopEnd = Math.min(T1, loopRange.end) / r;
    }
    src.start(at, off);
    if (stopAt !== null) src.stop(stopAt);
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
      startTracks(loopRange.start, passEnd, passEnd + (loopRange.end - loopRange.start) / A.speed);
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
    stopTrackSrcs();
    nodes.forEach(function (n) { try { n.s.stop(); } catch (e) {} });
    nodes = [];
  }

  function finish() {
    halt();
    A.playhead = A.beginPos();
    if (A.onFrame) A.onFrame(A.playhead);
    if (A.onState) A.onState();
    if (A.onEnd) { try { A.onEnd(); } catch (e) { if (root.console) root.console.error(e); } }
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
    } else if (p >= A.endTime() - 0.01 || p < A.beginPos() - 1e-9) {
      p = A.beginPos();
    }
    t0 = A.ctx.currentTime + 0.1;
    p0 = p;
    A.playing = true;
    startSong(p, t0);
    startTracks(p, t0, loopRange ? t0 + (loopRange.end - p) / A.speed : null);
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
    A.playhead = A.beginPos();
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
      var bp = A.beginPos();
      if (A.playhead < bp || A.playhead > A.endTime()) A.playhead = bp;
      return;
    }
    var now = A.ctx.currentTime, pos = A.currentPos();
    nodes.forEach(function (n) { if (n.when > now) { try { n.s.stop(); } catch (e) {} } });
    nodes = nodes.filter(function (n) { return n.when <= now; });
    if (loopRange) {
      var nr = A.loopRangeFor(CT.state.sel);
      if (!nr || pos < nr.start || pos >= nr.end) { A.playhead = nr ? nr.start : pos; halt(); A.start(); return; }
      var changed = nr.start !== loopRange.start || nr.end !== loopRange.end;
      loopRange = nr;
      if (changed && A.tracks.length) {
        stopTrackSrcs();
        var T = now + 0.03, pT = pos + 0.03 * A.speed;
        startTracks(pT, T, T + (nr.end - pT) / A.speed);
      }
      if (songSrc) {
        songSrc.loopStart = Math.max(0, nr.start) / A.speed;
        songSrc.loopEnd = (A.song ? Math.min(A.trimEnd(), nr.end) : nr.end) / A.speed;
      }
    }
    p0 = pos; t0 = now; passBase = now; passStartSong = pos;
    A.planVoice();
    idx = CT.tl.lowerBound(planEvents, pos + 0.01);
  };
})(typeof window !== 'undefined' ? window : globalThis);
