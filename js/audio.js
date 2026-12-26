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
  var passBase = 0, passStartE = 0, idx = 0;      // passStartE: edited time (song time with the skipped parts removed) at passBase
  var e0 = 0, loopE = null;                        // edited time at the start of the run; the loop range in edited time
  var cutSig = '', songSrcs = [];
  var timer = null, raf = null;
  var LOOKAHEAD_MS = 25, AHEAD = 0.25;      // clicks are handed to the audio clock this far ahead, so a brief stall of the page does not drop one

  // A pan bus: stereo in -> stereo out. pan -1..1. At 0 the stereo image is untouched; towards a side the
  // two channels are folded (averaged) onto that side, so +/-1 puts the mono sum of the source on one channel.
  var busUid = 0;
  function makeBus() {
    var c = A.ctx, inp = c.createGain(), sp = c.createChannelSplitter(2), mg = c.createChannelMerger(2);
    inp.channelCount = 2; inp.channelCountMode = 'explicit'; inp.channelInterpretation = 'speakers';
    var g = { ll: c.createGain(), rl: c.createGain(), lr: c.createGain(), rr: c.createGain() };
    inp.connect(sp);
    sp.connect(g.ll, 0); sp.connect(g.rl, 1); sp.connect(g.lr, 0); sp.connect(g.rr, 1);
    g.ll.connect(mg, 0, 0); g.rl.connect(mg, 0, 0); g.lr.connect(mg, 0, 1); g.rr.connect(mg, 0, 1);
    function setPan(p) {
      var w = Math.abs(p);
      if (p < 0) { g.ll.gain.value = 1 - w / 2; g.rl.gain.value = w / 2; g.lr.gain.value = 0; g.rr.gain.value = 1 - w; }
      else { g.ll.gain.value = 1 - w; g.rl.gain.value = 0; g.lr.gain.value = w / 2; g.rr.gain.value = 1 - w / 2; }
    }
    setPan(0);
    return { uid: ++busUid, input: inp, out: mg, setPan: setPan, dispose: function () { try { inp.disconnect(); mg.disconnect(); } catch (e) {} } };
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
      if (A.routeCfg && A.routeCfg.enabled) A.routingPending = A.applyRouting().catch(function (e) { A.routeError = e && e.message ? e.message : String(e); A.syncRoute(true); });
    }
    if (A.ctx.state === 'suspended') A.ctx.resume();
    return A.ctx;
  };


  // ---------- output routing ----------
  // Every source (click, voice cues and announcements, song, each backing track) ends in a stereo "bus" (after its pan). With routing off
  // the buses go to the normal stereo output. With routing on (A.routeCfg, set by js/routing.js) the output device is chosen with
  // setSinkId and each bus feeds individual output channels: a cell is 0 = off, 1 = the bus's left, 2 = its right, 3 = both summed (mono).
  var inBus = {}, inOpen = {};  // live inputs: inBus[channel number] = mono bus; inOpen[first channel of a pair] = the open capture
  A.inputError = '';
  A.routeCfg = null;            // { enabled, deviceId, cells: { click: [modes], voice, song, t0, t1, ... }, level: [per output], delay: [ms per output] }
  A.outCh = 2;                  // output channels the device offers
  A.routeError = '';
  var rtSig = '', rtNodes = [], rtSum = [], rtDelay = [], rtOn = false, rtN = 2;
  A.routeTarget = function () { return A.ctx.destination; };     // tests may replace it
  function routeSources() {
    var l = [{ id: 'click', bus: clickBus }, { id: 'voice', bus: voiceBus }, { id: 'song', bus: songBus }];
    A.tracks.forEach(function (t, i) { if (t && t.bus) l.push({ id: 't' + i, bus: t.bus }); });
    Object.keys(inBus).forEach(function (n) { l.push({ id: 'i' + n, bus: inBus[n] }); });      // live inputs (mono, as left = right)
    return l;
  }
  function dropRoute() {
    rtNodes.forEach(function (n) { try { n.disconnect(); } catch (e) { /* ignore */ } });
    rtNodes = []; rtSum = []; rtDelay = [];
  }
  A.applyRouteLevels = function () {
    var cfg = A.routeCfg || {};
    rtSum.forEach(function (g, o) {
      var lv = cfg.level && cfg.level[o] !== undefined ? cfg.level[o] : 1;
      g.gain.value = lv;
      rtDelay[o].delayTime.value = Math.max(0, Math.min(1, ((cfg.delay && cfg.delay[o]) || 0) / 1000));
    });
  };
  A.syncRoute = function (force) {
    if (!A.ctx || !clickBus) return;
    var cfg = A.routeCfg, on = !!(cfg && cfg.enabled && !A.routeError), srcs = routeSources();
    var sig = (on ? A.outCh + JSON.stringify(cfg.cells) : 'plain') + '|' + srcs.map(function (s) { return s.id + ':' + s.bus.uid; }).join(',');
    if (!force && sig === rtSig) { if (on) A.applyRouteLevels(); return; }
    rtSig = sig;
    srcs.forEach(function (s) { try { s.bus.out.disconnect(); } catch (e) { /* ignore */ } });
    dropRoute();
    var target = A.routeTarget();
    if (!on) {
      rtOn = false; rtN = 2;
      if (target === A.ctx.destination) { try { target.channelCount = 2; target.channelCountMode = 'max'; target.channelInterpretation = 'speakers'; } catch (e) { /* ignore */ } }
      srcs.forEach(function (s) { s.bus.out.connect(target); });
      return;
    }
    var N = Math.max(2, A.outCh);
    try { target.channelCount = N; target.channelCountMode = 'explicit'; target.channelInterpretation = 'discrete'; } catch (e) { /* ignore */ }
    var merger = A.ctx.createChannelMerger(N); merger.connect(target); rtNodes.push(merger);
    for (var o = 0; o < N; o++) {
      var sum = A.ctx.createGain(), dl = A.ctx.createDelay(1);
      sum.connect(dl); dl.connect(merger, 0, o);
      rtSum.push(sum); rtDelay.push(dl); rtNodes.push(sum, dl);
    }
    srcs.forEach(function (s) {
      var row = (cfg.cells && cfg.cells[s.id]) || [], sp = A.ctx.createChannelSplitter(2);
      s.bus.out.connect(sp); rtNodes.push(sp);
      for (var k = 0; k < N; k++) {
        var m = row[k] | 0;
        if (m === 1) sp.connect(rtSum[k], 0);
        else if (m === 2) sp.connect(rtSum[k], 1);
        else if (m === 3) { var h = A.ctx.createGain(); h.gain.value = 0.5; sp.connect(h, 0); sp.connect(h, 1); h.connect(rtSum[k]); rtNodes.push(h); }
      }
    });
    rtOn = true; rtN = N;
    A.applyRouteLevels();
  };

  // ---------- live inputs ----------
  // The interface's inputs reach the browser as stereo pair devices ("IN 01-02" = inputs 1 and 2, ...). A pair is only opened while at least
  // one of its two inputs is sent somewhere in the routing matrix. Each input is a mono source (its signal on both sides of its bus).
  function closeInput(s) {
    var o = inOpen[s]; if (!o) return;
    delete inOpen[s];
    if (o.stream) o.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
    (o.nodes || []).forEach(function (n) { try { n.disconnect(); } catch (e) { /* ignore */ } });
    try { o.src.disconnect(); o.sp.disconnect(); } catch (e) { /* ignore */ }
    (o.chs || []).forEach(function (n) { delete inBus[n]; });
  }
  function openInput(s, id) {
    inOpen[s] = { id: id, pending: true };
    var md = root.navigator && root.navigator.mediaDevices;
    if (!md) { delete inOpen[s]; A.inputError = 'This page cannot use audio inputs (it needs https or localhost).'; return Promise.resolve(); }
    return md.getUserMedia({ audio: { deviceId: { exact: id }, channelCount: 2, echoCancellation: false, noiseSuppression: false, autoGainControl: false, latency: 0 } }).then(function (stream) {
      if (!inOpen[s] || inOpen[s].id !== id) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      var src = A.ctx.createMediaStreamSource(stream), sp = A.ctx.createChannelSplitter(2), o = { id: id, stream: stream, src: src, sp: sp, nodes: [], chs: [] };
      src.connect(sp);
      for (var k = 0; k < 2; k++) {
        var n = s + k, g = A.ctx.createGain(), an = A.ctx.createAnalyser(), m = A.ctx.createChannelMerger(2);
        an.fftSize = 1024;
        sp.connect(g, k); g.connect(an); g.connect(m, 0, 0); g.connect(m, 0, 1);
        inBus[n] = { uid: ++busUid, out: m, gain: g, an: an };
        o.chs.push(n); o.nodes.push(g, an, m);
      }
      inOpen[s] = o;
      A.applyInGains();
    }).catch(function (e) {
      delete inOpen[s];
      A.inputError = 'Could not open input ' + s + '-' + (s + 1) + ': ' + (e && e.message ? e.message : e);
    });
  }
  A.applyInGains = function () {
    var g = (A.routeCfg && A.routeCfg.inGain) || [];
    Object.keys(inBus).forEach(function (n) { inBus[n].gain.gain.value = g[n] === undefined ? 1 : g[n]; });
  };
  // Opens the pairs that are in use and closes the others, then rebuilds the routing.
  A.syncInputs = function () {
    if (!A.ctx) return Promise.resolve();
    var cfg = A.routeCfg || {}, want = {};
    if (cfg.enabled && cfg.inputsOn && cfg.inDevs) {
      Object.keys(cfg.inDevs).forEach(function (st) {
        var s = +st, used = [s, s + 1].some(function (n) { return ((cfg.cells || {})['i' + n] || []).some(function (m) { return m | 0; }); });
        if (used) want[s] = cfg.inDevs[st].id;
      });
    }
    Object.keys(inOpen).forEach(function (s) { if (!want[s] || inOpen[s].id !== want[s]) closeInput(+s); });
    A.inputError = '';
    var jobs = Object.keys(want).filter(function (s) { return !inOpen[s]; }).map(function (s) { return openInput(+s, want[s]); });
    return Promise.all(jobs).then(function () { A.syncRoute(); });
  };
  A.inputOpen = function () { return Object.keys(inBus).map(Number); };
  // Peak level 0..1 of a live input (for the meters).
  A.inputPeak = function (n) {
    var b = inBus[n]; if (!b) return 0;
    var buf = b.buf || (b.buf = new Float32Array(b.an.fftSize)), p = 0;
    b.an.getFloatTimeDomainData(buf);
    for (var i = 0; i < buf.length; i++) { var v = Math.abs(buf[i]); if (v > p) p = v; }
    return p;
  };
  A.latencyInfo = function () { return A.ctx ? { base: A.ctx.baseLatency || 0, out: A.ctx.outputLatency || 0 } : { base: 0, out: 0 }; };

  // Opens the chosen device (or the default one) and reads how many channels it has.
  A.applyRouting = function () {
    A.ensure();
    var cfg = A.routeCfg || {}, id = cfg.enabled ? (cfg.deviceId || '') : '';
    A.routeError = '';
    if (!A.ctx.setSinkId) { A.routeError = 'This browser cannot choose an output device (use a recent Chrome).'; A.syncRoute(true); return Promise.reject(new Error(A.routeError)); }
    return A.ctx.setSinkId(id).then(function () {
      A.outCh = cfg.enabled ? Math.max(2, A.ctx.destination.maxChannelCount || 2) : 2;
      A.syncRoute(true);
      A.syncInputs();
      return A.outCh;
    }, function (e) {
      A.routeError = 'Could not open that output device: ' + (e && e.message ? e.message : e);
      A.outCh = 2; A.syncRoute(true);
      throw new Error(A.routeError);
    });
  };
  // A short test tone on one output channel (straight to the output, bypassing the sources). false when routing is not active.
  A.testTone = function (o) {
    A.ensure();
    if (!rtOn || !rtSum[o]) return false;
    var osc = A.ctx.createOscillator(), g = A.ctx.createGain(), t = A.ctx.currentTime + 0.03;
    osc.frequency.value = 1000; osc.connect(g); g.connect(rtSum[o]);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.12, t + 0.02); g.gain.setValueAtTime(0.12, t + 0.6); g.gain.linearRampToValueAtTime(0, t + 0.7);
    osc.start(t); osc.stop(t + 0.75);
    osc.onended = function () { try { osc.disconnect(); g.disconnect(); } catch (e) { /* ignore */ } };
    return true;
  };
  A.routeInfo = function () { return { on: rtOn, channels: rtN, error: A.routeError }; };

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
    A.syncRoute();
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
  // ---- skips: parts of the song that are not played. All times in the project stay in song time; playback works in
  // "edited" time (song time with the skipped parts removed). With no skips edited time is song time.
  function cutsOf() { return (CT.state.tl && CT.state.tl.cuts) || []; }
  A.E = function (o) { return CT.tl.edited(CT.state.tl, o); };
  A.O = function (e) { return CT.tl.original(CT.state.tl, e); };
  A.normPos = function (o) { var c = CT.tl.inCut(CT.state.tl, o); return c ? c.e : o; };
  function cutSigOf() { return JSON.stringify(cutsOf().map(function (c) { return [c.s, c.e, c.fade, c.tracks.join(',')]; })); }
  function evE(ev) { return ev.et !== undefined ? ev.et : A.E(ev.time); }
  function lbE(list, e) { var lo = 0, hi = list.length; while (lo < hi) { var m = (lo + hi) >> 1; if (list[m]._e < e) lo = m + 1; else hi = m; } return lo; }
  function setLoopE() { loopE = loopRange ? { start: A.E(loopRange.start), end: A.E(loopRange.end) } : null; }
  var CURVE_N = 48, CURVE_IN = new Float32Array(CURVE_N), CURVE_OUT = new Float32Array(CURVE_N);
  for (var ci = 0; ci < CURVE_N; ci++) { CURVE_IN[ci] = Math.sin(ci / (CURVE_N - 1) * Math.PI / 2); CURVE_OUT[ci] = Math.cos(ci / (CURVE_N - 1) * Math.PI / 2); }

  // The stretches of the song that play, in order. follow(cut) says whether this audio skips that cut.
  // Each piece: a..b song time, e0..e1 edited time, pre = how far the audio starts early (crossfade into the piece),
  // inLen / outLen = fade lengths at its two ends (the fade-in runs from e0 - pre).
  A.pieces = function (follow) {
    var T0 = A.trimStart(), T1 = A.trimEnd(), cuts = cutsOf(), raw = [], a = T0, prevCut = null;
    cuts.forEach(function (c) {
      if (!follow(c) || c.e <= a || c.s >= T1) return;
      if (c.s <= a) { a = c.e; prevCut = null; return; }
      raw.push({ a: a, b: c.s, cutBefore: prevCut, cutAfter: c });
      a = c.e; prevCut = c;
    });
    if (a < T1 - 1e-9) raw.push({ a: a, b: T1, cutBefore: prevCut, cutAfter: null });
    var trimStart = T0 > 0, trimEnd = !!A.song && T1 < A.song.duration - 1e-6;
    var pcs = raw.map(function (r) {
      var cb = r.cutBefore;
      return { a: r.a, b: r.b, e0: A.E(r.a), e1: A.E(r.b),
               pre: cb ? Math.min(cb.fade, cb.e - cb.s, Math.max(0, r.a)) : 0, inLen: 0, outLen: 0 };
    });
    for (var i = pcs.length - 2; i >= 0; i--) {        // a crossfade has to fit inside the piece that fades out
      var len = pcs[i].e1 - pcs[i].e0;
      if (pcs[i + 1].pre > len) pcs[i + 1].pre = len;
    }
    pcs.forEach(function (pc, j) {
      var len = pc.e1 - pc.e0;
      pc.inLen = j > 0 || raw[j].cutBefore ? pc.pre : (trimStart ? Math.min(0.008, len) : 0);
      pc.outLen = j + 1 < pcs.length ? pcs[j + 1].pre : (raw[j].cutAfter ? Math.min(raw[j].cutAfter.fade, len) : (trimEnd ? Math.min(0.008, len) : 0));
    });
    return pcs;
  };

  // Schedules the pieces of one audio buffer. contentOf(piece) = the buffer's own time (s, before stretching) at piece.a.
  // Playback starts at edited time ep (context time startCtx); nothing may sound after endCtx (null = to the end).
  function playPieces(buf, dest, pcs, contentOf, ep, startCtx, endCtx, list) {
    var r = A.speed;
    pcs.forEach(function (pc) {
      var w0 = pc.e0 - pc.pre, w1 = pc.e1;
      if (w1 <= ep + 1e-9) return;
      var from = Math.max(w0, ep), atw = startCtx + (from - ep) / r, endAt = startCtx + (w1 - ep) / r, clipped = false;
      if (endCtx !== null && endCtx !== undefined) {
        if (atw >= endCtx - 1e-9) return;
        if (endAt > endCtx) { endAt = endCtx; clipped = true; }
      }
      var c = contentOf(pc) + (from - pc.e0), at = atw, off;
      if (c < 0) { at = atw - c / r; off = 0; } else off = c / r;
      if (off >= buf.duration - 1e-4 || at >= endAt - 1e-6) return;
      var s = A.ctx.createBufferSource(), g = A.ctx.createGain(), G = g.gain;
      s.buffer = buf; s.connect(g); g.connect(dest); s._g = g;
      var inEnd = w0 + pc.inLen;
      if (pc.inLen > 0 && from <= w0 + 1e-9) { G.value = 0; G.setValueCurveAtTime(CURVE_IN, at, pc.inLen / r); }
      else if (pc.inLen > 0 && from < inEnd - 1e-9) {
        var g0 = Math.sin((from - w0) / pc.inLen * Math.PI / 2);
        G.value = g0; G.setValueAtTime(g0, at); G.linearRampToValueAtTime(1, at + (inEnd - from) / r);
      } else G.value = 1;
      if (pc.outLen > 0 && !clipped) {
        var os = w1 - pc.outLen;
        if (from <= os + 1e-9) G.setValueCurveAtTime(CURVE_OUT, startCtx + (os - ep) / r, pc.outLen / r);
        else if (from < w1) {
          var g1 = Math.cos((from - os) / pc.outLen * Math.PI / 2);
          G.setValueAtTime(g1, at); G.linearRampToValueAtTime(0, endAt);
        }
      }
      s.start(at, off); s.stop(endAt);
      list.push(s);
      s.onended = function () { var k = list.indexOf(s); if (k >= 0) list.splice(k, 1); dropSrc(s); };
    });
  }
  function startSongCut(p, startCtx, endCtx) {
    var buf = A.activeBuffer();
    if (!buf || !A.song) return;
    playPieces(buf, songGain, A.pieces(function () { return true; }), function (pc) { return pc.a; }, A.E(p), startCtx, endCtx, songSrcs);
  }

  // Starts every track for a pass: song position p is heard at context time startCtx; the pass ends at endCtx (or never).
  function startTracks(p, startCtx, endCtx) {
    if (cutsOf().length) {
      var ep = A.E(p);
      A.tracks.forEach(function (t, i) {
        var buf = A.trackBuffer(t);
        if (!buf) return;
        var ts = tsettings(i), id = ts.id, off = ts.offsetSec || 0, all = cutsOf();
        var follow = function (c) { return c.tracks.indexOf(id) >= 0; };
        playPieces(buf, t.gain, A.pieces(follow), function (pc) {
          var sh = 0;
          all.forEach(function (c) { if (!follow(c) && c.e <= pc.a + 1e-9) sh += c.e - c.s; });   // skips this track does not follow: it keeps playing through them
          return pc.a - off - sh;
        }, ep, startCtx, endCtx, trackSrcs);
      });
      return;
    }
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

  // Song announcements ("Next up: <name>"): the clips come from js/announce-voices.js and play on the voice cue bus, so they
  // follow the voice cue volume, pan and mute (and so the IEM routing). They are decoded the first time they are needed.
  var annBuf = {}, annReady = null;
  function decodeSet(set, prefix) {
    return Promise.all(Object.keys(set || {}).map(function (k) {
      return new Promise(function (res) {
        A.ctx.decodeAudioData(b64ToBuf(set[k].data), function (b) { annBuf[prefix + k] = b; res(); }, function () { res(); });
      });
    }));
  }
  A.loadAnnounce = function () {
    A.ensure();
    if (!annReady) annReady = Promise.all([decodeSet(CT.announcePrefix, 'p:'), decodeSet(CT.nameClips, 'n:')]);
    return annReady;
  };
  A.hasNameClip = function (key) { return !!(key && (CT.nameClips || {})[key]); };
  // Speaks prefix then name; resolves with the total length in seconds.
  A.announce = function (prefixKey, nameKey) {
    return A.loadAnnounce().then(function () {
      var p = annBuf['p:' + prefixKey], n = annBuf['n:' + nameKey];
      if (!p || !n) return 0;
      var t = A.ctx.currentTime + 0.08, gap = 0.12;
      [p, n].forEach(function (b) {
        var s = A.ctx.createBufferSource(); s.buffer = b; s.connect(voiceGain); s.start(t); t += b.duration + gap;
      });
      return p.duration + n.duration + gap;
    });
  };

  A.voiceDur = function (key) { var c = (CT.voiceClips || {})[key]; return c ? c.dur : undefined; };
  A.voiceKnown = function (key) { return A.voiceDur(key) !== undefined; };

  // Spoken cues and skips: a cue whose bar is skipped is dropped; a cue whose bar is played is spoken just before it in the shortened
  // song (so its lead-in does not vanish into the skipped part). Each returned clip carries `et`, its time with the skips removed.
  A.prepVoice = function (list, tl) {
    if (!(tl.cuts || []).length) return list.filter(function (e) { return A.inTrim(e, tl); });
    var out = [];
    list.forEach(function (ve) {
      var anchor = ve.cueBar !== undefined ? CT.tl.barStart(tl, ve.cueBar) : null;
      if (anchor === null) { if (A.inTrim(ve, tl)) out.push(ve); return; }
      if (CT.tl.inCut(tl, anchor)) return;
      var probe = { time: CT.tl.inCut(tl, ve.time) ? anchor : ve.time };
      if (!A.inTrim(probe, tl)) return;
      var c = {}; for (var k in ve) c[k] = ve[k];
      c.et = A.E(anchor) - (anchor - ve.time);
      out.push(c);
    });
    return out;
  };

  // Rebuilds the list of things to schedule (clicks and spoken cues) for the current project and speed.
  A.planVoice = function () {
    var tl = CT.state.tl;
    var v = A.prepVoice(CT.tl.voiceEvents(tl, CT.state.project, A.speed, A.voiceDur), tl);
    planEvents = tl.events.filter(function (e) { return A.inTrim(e, tl); }).concat(v);
    planEvents.forEach(function (e) { e._e = evE(e); });
    planEvents.sort(function (a, b) { return a._e - b._e; });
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
    if (CT.tl.inCut(tl, ev.time)) return false;
    var T0 = A.trimStart(), T1 = A.trimEnd();
    if (ev.time >= T1 - 1e-9 && A.song && T1 < A.song.duration - 1e-6) return false;
    if (T0 <= 0) return true;
    if (ev.time >= T0 - 1e-9) return true;
    return !!ev.countIn && tl.starts.length > 0 && tl.starts[0] >= T0 - 1e-9;
  };
  // Where playback (and Stop) starts: the count-in if there is one, otherwise the start of the trimmed song.
  A.beginPos = function () {
    var tl = CT.state.tl, T0 = A.trimStart();
    if (T0 <= 0) return A.normPos(-tl.lead);
    for (var i = 0; i < tl.events.length; i++) {
      if (A.inTrim(tl.events[i], tl)) return Math.min(T0, tl.events[i].time);
    }
    return A.normPos(T0);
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
    if (e - s < 0.05) return null;
    return A.E(e) - A.E(s) >= 0.05 ? { start: s, end: e } : null;       // a section that is entirely skipped cannot loop
  };

  function curE() {
    var el = (A.ctx.currentTime - t0) * A.speed;
    if (el < 0) return e0;
    if (!loopE) return e0 + el;
    var len = loopE.end - loopE.start, first = loopE.end - e0;
    if (el < first) return e0 + el;
    return loopE.start + ((el - first) % len);
  }
  A.currentPos = function () {
    if (!A.playing) return A.playhead;
    return A.O(curE());
  };

  function stopSong() {
    if (songSrc) { dropSrc(songSrc); songSrc = null; }
    songSrcs.slice().forEach(dropSrc); songSrcs = [];
  }

  function startSong(p, startCtx) {
    stopSong();
    if (!A.song) return;
    if (cutsOf().length) { startSongCut(p, startCtx, loopE ? startCtx + (loopE.end - A.E(p)) / A.speed : null); return; }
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
      if (idx < ev.length && (!loopE || ev[idx]._e < loopE.end - 1e-9)) {
        var when = passBase + (ev[idx]._e - passStartE) / A.speed;
        if (when > now + AHEAD) break;
        if (when >= now - 0.005) scheduleClick(ev[idx], Math.max(when, now));
        idx++;
        continue;
      }
      if (!loopE) break;
      var passEnd = passBase + (loopE.end - passStartE) / A.speed;
      if (passEnd > now + AHEAD) break;
      var plen = (loopE.end - loopE.start) / A.speed;
      passBase = passEnd;
      passStartE = loopE.start;
      startTracks(loopRange.start, passEnd, passEnd + plen);
      if (cutsOf().length) startSongCut(loopRange.start, passEnd, passEnd + plen);
      idx = lbE(ev, loopE.start - 1e-9);
    }
    pruneNodes();
    if (!loopE && curE() >= A.E(A.endTime()) - 1e-9) { finish(); return; }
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
    if (A.routingPending) { var rp = A.routingPending; A.routingPending = null; rp.then(function () { A.start(); }); return; }   // the chosen output device is still being opened
    A.syncRoute();
    if (A.song && !A.activeBuffer()) return;       // song still being prepared for this speed
    var tl = CT.state.tl;
    var p = A.playhead;
    loopRange = A.loopOn ? A.loopRangeFor(CT.state.sel) : null;
    if (loopRange) {
      if (p < loopRange.start || p >= loopRange.end) p = loopRange.start;
    } else if (p >= A.endTime() - 0.01 || p < A.beginPos() - 1e-9) {
      p = A.beginPos();
    }
    p = A.normPos(p);                              // never start inside a skipped part
    setLoopE(); cutSig = cutSigOf();
    t0 = A.ctx.currentTime + 0.1;
    p0 = p; e0 = A.E(p);
    A.playing = true;
    startSong(p, t0);
    startTracks(p, t0, loopE ? t0 + (loopE.end - e0) / A.speed : null);
    passBase = t0; passStartE = e0;
    A.planVoice();
    idx = lbE(planEvents, e0 - 1e-9);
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
    if (cutSigOf() !== cutSig) { A.playhead = A.normPos(pos); halt(); A.start(); return; }     // the skipped parts moved: carry on from here
    nodes.forEach(function (n) { if (n.when > now) { try { n.s.stop(); } catch (e) {} } });
    nodes = nodes.filter(function (n) { return n.when <= now; });
    if (loopRange) {
      var nr = A.loopRangeFor(CT.state.sel);
      if (!nr || pos < nr.start || pos >= nr.end) { A.playhead = nr ? nr.start : pos; halt(); A.start(); return; }
      var changed = nr.start !== loopRange.start || nr.end !== loopRange.end;
      if (changed && cutsOf().length) { A.playhead = pos; halt(); A.start(); return; }
      loopRange = nr; setLoopE();
      if (changed && A.tracks.length) {
        stopTrackSrcs();
        var T = now + 0.03, pT = pos + 0.03 * A.speed;
        startTracks(pT, T, T + (loopE.end - A.E(pT)) / A.speed);
      }
      if (songSrc) {
        songSrc.loopStart = Math.max(0, nr.start) / A.speed;
        songSrc.loopEnd = (A.song ? Math.min(A.trimEnd(), nr.end) : nr.end) / A.speed;
      }
    }
    p0 = pos; e0 = A.E(pos); t0 = now; passBase = now; passStartE = e0;
    A.planVoice();
    idx = lbE(planEvents, e0 + 0.01);
  };
})(typeof window !== 'undefined' ? window : globalThis);
