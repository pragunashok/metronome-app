/* Project save/load (JSON) and MP3 export (click on the left channel, song on the right). */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};
  var APP_ID = 'metronome-click-track';

  var IO = CT.io = {};

  function hex(buf) {
    var u = new Uint8Array(buf), s = '';
    for (var i = 0; i < u.length; i++) s += (u[i] < 16 ? '0' : '') + u[i].toString(16);
    return s;
  }

  // Fingerprint of the song file, so a reloaded project can check it is the same audio.
  IO.hashBuffer = function (ab) {
    var fallback = function () {
      var u = new Uint8Array(ab), h = 0x811c9dc5;
      for (var i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 16777619) >>> 0; }
      return 'fnv1a:' + h.toString(16) + ':' + u.length;
    };
    try {
      if (root.crypto && root.crypto.subtle) {
        return root.crypto.subtle.digest('SHA-256', ab).then(function (d) { return 'sha256:' + hex(d); }, fallback);
      }
    } catch (e) { /* fall through */ }
    return Promise.resolve(fallback());
  };

  function songRefOf(song) {
    return song ? { name: song.name, size: song.size, duration: song.duration, hash: song.hash } : null;
  }

  function toBase64(ab) {
    var u = new Uint8Array(ab), parts = [], CH = 0x8000;
    for (var i = 0; i < u.length; i += CH) parts.push(String.fromCharCode.apply(null, u.subarray(i, i + CH)));
    return root.btoa(parts.join(''));
  }
  function fromBase64(b64) {
    var bin = root.atob(b64), u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

  function settingsOf(p) {
    return { countInBars: p.countInBars, trimStart: p.trimStart || 0, trimEnd: p.trimEnd || 0, clickVolume: p.clickVolume, songVolume: p.songVolume, voiceVolume: p.voiceVolume, speed: p.speed || 1, pitch: p.pitch || 0, clickPan: p.clickPan, songPan: p.songPan, voicePan: p.voicePan };
  }
  function chordsOf(p) { return (p.chords || []).map(function (c) { return { bar: c.bar, beat: c.beat, name: c.name }; }); }
  function breaksOf(p) { return (p.chordBreaks || []).filter(function (b) { return b > 1; }).slice(0, 500); }
  function skipsOf(p) { return (p.skips || []).map(function (k) { return { id: k.id, from: k.from, to: k.to, fade: k.fade, tracks: (k.tracks || []).slice() }; }); }
  function trackSettingsOf(ts) { return { id: ts.id, name: ts.name, offsetSec: ts.offsetSec, pitch: ts.pitch, volume: ts.volume, mute: ts.mute, pan: ts.pan }; }
  function cuesOf(p) { return (p.cues || []).map(function (c) { return { bar: c.bar, label: c.label, lead: c.lead, style: c.style, custom: c.custom || undefined }; }); }
  function sectionsOf(p) {
    return p.sections.map(function (s) { return { bars: s.bars, toEnd: s.toEnd, bpm: s.bpm, num: s.num, den: s.den, offsetSec: s.offsetSec, pattern: s.pattern }; });
  }

  // embed = true also stores the song's original file (base64) so the project is self-contained.
  IO.projectToJSON = function (embed) {
    var S = CT.state, A = CT.audio, p = S.project;
    var songObj = songRefOf(A.song) || S.songRef || null;
    if (embed && A.song && A.song.bytes && songObj) {
      songObj = Object.assign({}, songObj, { type: A.song.type || '', encoding: 'base64', data: toBase64(A.song.bytes) });
    }
    return {
      app: APP_ID,
      version: 1,
      song: songObj,
      settings: settingsOf(p),
      tracks: (p.tracks || []).map(function (ts, i) {
        var t = A.tracks[i], o = trackSettingsOf(ts);
        if (t) { o.size = t.size; o.duration = t.duration; o.hash = t.hash; if (embed && t.bytes) { o.type = t.type || ''; o.encoding = 'base64'; o.data = toBase64(t.bytes); } }
        return o;
      }),
      cues: cuesOf(p),
      skips: skipsOf(p), chords: chordsOf(p), chordBreaks: breaksOf(p), chordText: typeof p.chordText === 'string' ? p.chordText.slice(0, 20000) : undefined,
      sections: sectionsOf(p)
    };
  };

  // The project as a plain description without any audio (used for setlist files, where the audio travels as separate files).
  IO.projectData = function (p, songRef) {
    return { app: APP_ID, version: 1, song: songRef || null, settings: settingsOf(p), tracks: (p.tracks || []).map(trackSettingsOf), cues: cuesOf(p), skips: skipsOf(p), chords: chordsOf(p), chordBreaks: breaksOf(p), chordText: typeof p.chordText === 'string' ? p.chordText.slice(0, 20000) : undefined, sections: sectionsOf(p) };
  };

  IO.parseProject = function (text) {
    var obj = JSON.parse(text);
    if (!obj || obj.app !== APP_ID || !Array.isArray(obj.sections) || !obj.sections.length) {
      throw new Error('This file is not a click track project from this app.');
    }
    var ref = null, file = null;
    if (obj.song) {
      ref = { name: obj.song.name, size: obj.song.size, duration: obj.song.duration, hash: obj.song.hash };
      if (obj.song.data && obj.song.encoding === 'base64') {
        file = new root.File([fromBase64(obj.song.data)], obj.song.name || 'song', { type: obj.song.type || '' });
      }
    }
    var tracks = (Array.isArray(obj.tracks) ? obj.tracks : []).slice(0, CT.tl.MAX_TRACKS).map(function (t) {
      var f = null;
      if (t && t.data && t.encoding === 'base64') f = new root.File([fromBase64(t.data)], t.name || 'track', { type: t.type || '' });
      return f;
    });
    return { project: CT.tl.normalizeProject(obj), songRef: ref, songFile: file, trackFiles: tracks };
  };

  // Compares the song a project was made with against the song that is loaded now.
  IO.compareSong = function (ref, song) {
    if (!ref || !song) return null;
    if (ref.hash && song.hash) return ref.hash === song.hash ? { ok: true, note: 'same file' } : { ok: false, note: 'different file contents' };
    var ddur = Math.abs((ref.duration || 0) - song.duration);
    if (ref.name === song.name && ddur < 0.05) return { ok: true, note: 'same name and length' };
    return { ok: false, note: ref.name === song.name ? 'length differs by ' + ddur.toFixed(2) + ' s' : 'different file name' };
  };

  function safeName(name) {
    var base = String(name || 'click track').replace(/\.[^.]+$/, '');
    base = base.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim();
    return base || 'click track';
  }
  IO.safeName = safeName;

  // Saving a file. Chrome and Edge can show a real "Save as" window (choose the folder and the name) whatever the browser's
  // download settings say; other browsers just download into the Downloads folder, as their settings dictate.
  // askWhere() shows that window. It needs a fresh click, so call it first thing in the click handler, before any slow work:
  //   resolves to a file handle, to null (this browser cannot ask: a plain download will be used) or to false (cancelled).
  var TYPES = {
    json: { description: 'Click track project', accept: { 'application/json': ['.json'] } },
    zip: { description: 'Setlist', accept: { 'application/zip': ['.zip'] } },
    mp3: { description: 'MP3 audio', accept: { 'audio/mpeg': ['.mp3'] } },
    txt: { description: 'Setlist', accept: { 'text/plain': ['.txt'] } }
  };
  IO.askWhere = function (filename) {
    if (typeof window.showSaveFilePicker !== 'function') return Promise.resolve(null);
    var ext = (/\.([a-z0-9]+)$/i.exec(filename) || [])[1], t = TYPES[(ext || '').toLowerCase()];
    return window.showSaveFilePicker({ suggestedName: filename, id: 'clicktrack-save', types: t ? [t] : undefined }).then(function (h) { return h; }, function (e) {
      if (e && e.name === 'AbortError') return false;
      return null;                                                   // blocked here (an iframe, no fresh click...): fall back to a download
    });
  };
  function plainDownload(blob, filename) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    return 'download';
  }
  // where: a handle from askWhere(), null for a plain download, false when the person cancelled; leave it out to ask now.
  // Resolves to 'picker' (saved where they chose), 'download', or false (cancelled, nothing saved).
  function download(blob, filename, where) {
    var w = where === undefined ? IO.askWhere(filename) : Promise.resolve(where);
    return w.then(function (h) {
      if (h === false) return false;
      if (!h) return plainDownload(blob, filename);
      return h.createWritable().then(function (ws) { return ws.write(blob).then(function () { return ws.close(); }); }).then(function () { return { name: h.name }; });
    }).then(function (r) { return r && r.name ? (IO.lastSavedName = r.name, 'picker') : r; });
  }

  IO.download = download;

  IO.saveProject = function () {
    var A = CT.audio, S = CT.state;
    var base = S.projectName ? (String(S.projectName).replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'click track') : safeName(A.song ? A.song.name : (S.songRef && S.songRef.name));   // the name the project was opened with, if it was opened from a file
    var cb = document.getElementById('embedSong');
    var embed = !cb || cb.checked;
    var blob = new Blob([JSON.stringify(IO.projectToJSON(embed), null, embed ? 0 : 2)], { type: 'application/json' });
    return download(blob, base + '.clicktrack.json').then(function (how) {
      if (how === 'picker' && IO.lastSavedName) S.projectName = IO.lastSavedName.replace(/\.clicktrack\.json$/i, '').replace(/\.json$/i, '') || S.projectName;   // saved under a new name: use that next time
      return how;
    });
  };

  // Renders everything as set in the project (volumes, pans, offsets, pitches) into a left and a right sample array.
  // Pan: 0 keeps a source's stereo image; towards -1 / +1 its two channels are averaged onto that side.
  // fin / fout (samples, optional): equal-power fade in at the start and out at the end of the n source samples.
  function mixInto(oL, oR, at, srcL, srcR, pan, vol, n, fin, fout) {
    var w = Math.abs(pan), i;
    var from = at < 0 ? -at : 0;
    var nAll = n;
    n = Math.min(n, oL.length - at);
    if (fin || fout) {
      var wl = pan < 0 ? 1 - w / 2 : 1 - w, wr = pan < 0 ? w / 2 : w / 2, dl = pan < 0 ? 1 - w : 1 - w / 2;
      for (i = from; i < n; i++) {
        var gv = vol;
        if (fin && i < fin) gv *= Math.sin(i / fin * Math.PI / 2);
        if (fout && i >= nAll - fout) gv *= Math.cos((i - (nAll - fout)) / fout * Math.PI / 2);
        var ls = srcL[i] * gv, rs = srcR[i] * gv;
        if (pan < 0) { oL[at + i] += wl * ls + wr * rs; oR[at + i] += dl * rs; }
        else { oL[at + i] += wl * ls; oR[at + i] += dl * rs + wr * ls; }
      }
      return;
    }
    if (pan < 0) {
      var a = 1 - w / 2, b = w / 2, d = 1 - w;
      for (i = from; i < n; i++) { var l = srcL[i] * vol, r = srcR[i] * vol; oL[at + i] += a * l + b * r; oR[at + i] += d * r; }
    } else {
      var a2 = 1 - w, b2 = w / 2, d2 = 1 - w / 2;
      for (i = from; i < n; i++) { var l2 = srcL[i] * vol, r2 = srcR[i] * vol; oL[at + i] += a2 * l2; oR[at + i] += d2 * r2 + b2 * l2; }
    }
  }

  IO.renderChannels = function (sr) {
    var S = CT.state, A = CT.audio, tl = S.tl, p = S.project;
    var rate = A.speed || 1;                       // everything is rendered in real (sped-up/slowed) time
    var lead = tl.lead / rate;
    var song = A.song;
    var hasCuts = !!(tl.cuts && tl.cuts.length), Ef = function (t) { return hasCuts ? CT.tl.edited(tl, t) : t; };
    var totalSec = song ? lead + Ef(song.duration) / rate : lead + Ef(tl.lastTime + 1) / rate;
    var N = Math.ceil(totalSec * sr);
    var left = new Float32Array(N), right = new Float32Array(N);
    var clickMono = new Float32Array(N);

    var i, ev, n;
    var T0 = A.trimStart(), T1 = A.trimEnd(), trimEnd = !!song && T1 < song.duration - 1e-6;
    for (i = 0; i < tl.events.length; i++) {
      ev = tl.events[i];
      if (!ev.kinds.length || !A.inTrim(ev, tl)) continue;
      var smp = CT.synth.get(ev.kinds, CT.tl.clickDur(tl, ev, rate), sr);
      var start = Math.round((Ef(ev.time) / rate + lead) * sr);
      n = Math.min(smp.length, N - start);
      for (var k = 0; k < n; k++) clickMono[start + k] += smp[k];
    }
    var voice = new Float32Array(N);
    A.prepVoice(CT.tl.voiceEvents(tl, p, rate, A.voiceDur), tl).forEach(function (ve) {
      var vb = A.voiceBuffers[ve.key];
      if (!vb) return;
      var vd = vb.getChannelData(0), vs = Math.round(((ve.et !== undefined ? ve.et : Ef(ve.time)) / rate + lead) * sr);
      var vn = Math.min(vd.length, N - vs);
      for (var q2 = 0; q2 < vn; q2++) voice[vs + q2] += vd[q2];
    });
    var cv = p.clickVolume, vv = p.voiceVolume;
    for (i = 0; i < N; i++) { var v = clickMono[i] * cv, u = voice[i] * vv; clickMono[i] = v > 1 ? 1 : v < -1 ? -1 : v; voice[i] = u > 1 ? 1 : u < -1 ? -1 : u; }
    mixInto(left, right, 0, clickMono, clickMono, p.clickPan, 1, N);
    mixInto(left, right, 0, voice, voice, p.voicePan, 1, N);

    function stereoOf(buf) { return [buf.getChannelData(0), buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)]; }
    if (song) {
      var buf = A.activeBuffer();
      if (!buf) throw new Error('The song has not been prepared for this speed yet.');
      var sc = stereoOf(buf);
      if (hasCuts) {
        A.pieces(function () { return true; }).forEach(function (pc) {
          var i0 = Math.round((pc.a - pc.pre) / rate * sr), dst = Math.round(((pc.e0 - pc.pre) / rate + lead) * sr);
          var n = Math.min(buf.length - i0, Math.round((pc.e1 - pc.e0 + pc.pre) / rate * sr));
          if (i0 < 0) { dst -= i0; n += i0; i0 = 0; }
          if (n > 0) mixInto(left, right, dst, sc[0].subarray(i0, i0 + n), sc[1].subarray(i0, i0 + n), p.songPan, p.songVolume, n,
                             Math.round(pc.inLen / rate * sr), Math.round(pc.outLen / rate * sr));
        });
      } else {
        var s0 = T0 > 0 ? Math.round(T0 / rate * sr) : 0, s1 = trimEnd ? Math.min(buf.length, Math.round(T1 / rate * sr)) : buf.length;
        if (s1 > s0) mixInto(left, right, Math.round(lead * sr) + s0, sc[0].subarray(s0, s1), sc[1].subarray(s0, s1), p.songPan, p.songVolume, s1 - s0);
      }
    }
    (p.tracks || []).forEach(function (ts, i) {
      var t = A.tracks[i];
      if (!t || ts.mute) return;
      var tb = A.trackBuffer(t);
      if (!tb) throw new Error('Track ' + (i + 1) + ' has not been prepared for this speed and pitch yet.');
      var tc = stereoOf(tb);
      var off = ts.offsetSec || 0;
      if (hasCuts) {
        var follow = function (c) { return c.tracks.indexOf(ts.id) >= 0; };
        A.pieces(follow).forEach(function (pc) {
          var sh = 0;
          tl.cuts.forEach(function (c) { if (!follow(c) && c.e <= pc.a + 1e-9) sh += c.e - c.s; });
          var ci0 = Math.round((pc.a - pc.pre - off - sh) / rate * sr), dst = Math.round(((pc.e0 - pc.pre) / rate + lead) * sr);
          var n = Math.min(tb.length - ci0, Math.round((pc.e1 - pc.e0 + pc.pre) / rate * sr));
          if (ci0 < 0) { dst -= ci0; n += ci0; ci0 = 0; }
          if (n > 0) mixInto(left, right, dst, tc[0].subarray(ci0, ci0 + n), tc[1].subarray(ci0, ci0 + n), ts.pan, ts.volume, n,
                             Math.round(pc.inLen / rate * sr), Math.round(pc.outLen / rate * sr));
        });
        return;
      }
      var i0 = T0 > 0 ? Math.max(0, Math.round((T0 - off) / rate * sr)) : 0;
      var i1 = trimEnd ? Math.min(tb.length, Math.round((T1 - off) / rate * sr)) : tb.length;
      if (i1 > i0) mixInto(left, right, Math.round((off / rate + lead) * sr) + i0, tc[0].subarray(i0, i1), tc[1].subarray(i0, i1), ts.pan, ts.volume, i1 - i0);
    });
    for (i = 0; i < N; i++) {
      var a = left[i], b = right[i];
      left[i] = a > 1 ? 1 : a < -1 ? -1 : a;
      right[i] = b > 1 ? 1 : b < -1 ? -1 : b;
    }
    // cut to the trim: everything shares one time axis, so cutting the mixed result keeps clicks and tracks locked together
    var c0 = 0, c1 = N;
    if (T0 > 0 || hasCuts) c0 = Math.min(N, Math.max(0, Math.round((Ef(A.beginPos()) + tl.lead) / rate * sr)));
    if (trimEnd || (hasCuts && song)) c1 = Math.max(c0, Math.min(N, Math.round((Ef(T1) + tl.lead) / rate * sr)));
    if (c0 > 0 || c1 < N) {
      left = left.subarray(c0, c1); right = right.subarray(c0, c1);
      var F = Math.min(Math.round(0.008 * sr), left.length >> 1);
      if (c0 > 0 && T0 > 0 && A.beginPos() >= T0 - 1e-9) for (i = 0; i < F; i++) { left[i] *= i / F; right[i] *= i / F; }
      if (c1 < N) for (i = 0; i < F; i++) { var q = left.length - 1 - i; left[q] *= i / F; right[q] *= i / F; }
    }
    return { left: left, right: right, sr: sr, seconds: left.length / sr };
  };

  function toInt16(src, from, to) {
    var out = new Int16Array(to - from);
    for (var i = from; i < to; i++) {
      var v = src[i];
      out[i - from] = (v > 1 ? 1 : v < -1 ? -1 : v) * 32767;
    }
    return out;
  }

  // Encodes the two channels to MP3. onProgress(0..1). Resolves to a Blob.
  IO.encodeMp3 = function (ch, kbps, onProgress) {
    return new Promise(function (resolve, reject) {
      if (typeof root.lamejs === 'undefined') { reject(new Error('MP3 encoder (js/vendor/lame.min.js) did not load.')); return; }
      var enc;
      try { enc = new root.lamejs.Mp3Encoder(ch.mono ? 1 : 2, ch.sr, kbps); } catch (e) { reject(e); return; }
      var BLOCK = 1152 * 8, pos = 0, N = ch.left.length, parts = [];
      function step() {
        try {
          var stop = Math.min(N, pos + BLOCK * 24);
          while (pos < stop) {
            var end = Math.min(N, pos + BLOCK);
            var out = ch.mono ? enc.encodeBuffer(toInt16(ch.left, pos, end)) : enc.encodeBuffer(toInt16(ch.left, pos, end), toInt16(ch.right, pos, end));
            if (out.length) parts.push(out);
            pos = end;
          }
          if (onProgress) onProgress(pos / N);
          if (pos < N) { setTimeout(step, 0); return; }
          var last = enc.flush();
          if (last.length) parts.push(last);
          resolve(new Blob(parts, { type: 'audio/mpeg' }));
        } catch (err) { reject(err); }
      }
      step();
    });
  };

  IO.mp3Name = function () {
    var A = CT.audio, mc = document.getElementById('exportMono'), mono = !!(mc && mc.checked);
    return safeName(A.song ? A.song.name : 'click track') + (mono ? ' - click track mono.mp3' : ' - click track.mp3');
  };
  IO.exportMp3 = function (kbps, onProgress, where) {
    var A = CT.audio;
    A.ensure();
    var sr = A.ctx.sampleRate;
    if ([32000, 44100, 48000].indexOf(sr) < 0) {
      return Promise.reject(new Error('Audio engine sample rate is ' + sr + ' Hz; the MP3 encoder supports 32000, 44100 and 48000 Hz.'));
    }
    var ch;
    return A.loadVoices().then(function () {
      ch = IO.renderChannels(sr);
      var mc = document.getElementById('exportMono');
      if (mc && mc.checked) {                       // click + voice + song summed into one channel
        var m = ch.left, r = ch.right;
        for (var i = 0; i < m.length; i++) { var v = m[i] + r[i]; m[i] = v > 1 ? 1 : v < -1 ? -1 : v; }
        ch.mono = true;
      }
      return IO.encodeMp3(ch, kbps, onProgress);
    }).then(function (blob) {
      var base = safeName(A.song ? A.song.name : 'click track');
      return download(blob, base + (ch.mono ? ' - click track mono.mp3' : ' - click track.mp3'), where).then(function (how) {
        return { seconds: ch.seconds, bytes: blob.size, how: how };
      });
    });
  };
})(typeof window !== 'undefined' ? window : globalThis);
