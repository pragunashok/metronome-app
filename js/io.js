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
      settings: { countInBars: p.countInBars, clickVolume: p.clickVolume, songVolume: p.songVolume, voiceVolume: p.voiceVolume, speed: p.speed || 1 },
      cues: (p.cues || []).map(function (c) { return { bar: c.bar, label: c.label, lead: c.lead, style: c.style, custom: c.custom || undefined }; }),
      sections: p.sections.map(function (s) {
        return { bars: s.bars, toEnd: s.toEnd, bpm: s.bpm, num: s.num, den: s.den, offsetSec: s.offsetSec, pattern: s.pattern };
      })
    };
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
    return { project: CT.tl.normalizeProject(obj), songRef: ref, songFile: file };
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

  function download(blob, filename) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }

  IO.saveProject = function () {
    var A = CT.audio, S = CT.state;
    var base = safeName(A.song ? A.song.name : (S.songRef && S.songRef.name));
    var cb = document.getElementById('embedSong');
    var embed = !cb || cb.checked;
    var blob = new Blob([JSON.stringify(IO.projectToJSON(embed), null, embed ? 0 : 2)], { type: 'application/json' });
    download(blob, base + '.clicktrack.json');
  };

  // Renders click (left) and song (right) into two sample arrays.
  IO.renderChannels = function (sr) {
    var S = CT.state, A = CT.audio, tl = S.tl, p = S.project;
    var rate = A.speed || 1;                       // everything is rendered in real (sped-up/slowed) time
    var lead = tl.lead / rate;
    var song = A.song;
    var totalSec = song ? lead + song.duration / rate : lead + (tl.lastTime + 1) / rate;
    var N = Math.ceil(totalSec * sr);
    var left = new Float32Array(N), right = new Float32Array(N);

    var i, ev, n;
    for (i = 0; i < tl.events.length; i++) {
      ev = tl.events[i];
      if (!ev.kinds.length) continue;
      var smp = CT.synth.get(ev.kinds, CT.tl.clickDur(tl, ev, rate), sr);
      var start = Math.round((ev.time / rate + lead) * sr);
      n = Math.min(smp.length, N - start);
      for (var k = 0; k < n; k++) left[start + k] += smp[k];
    }
    var voice = new Float32Array(N);
    CT.tl.voiceEvents(tl, p, rate, A.voiceDur).forEach(function (ve) {
      var vb = A.voiceBuffers[ve.key];
      if (!vb) return;
      var vd = vb.getChannelData(0), vs = Math.round((ve.time / rate + lead) * sr);
      var vn = Math.min(vd.length, N - vs);
      for (var q2 = 0; q2 < vn; q2++) voice[vs + q2] += vd[q2];
    });
    var cv = p.clickVolume, vv = p.voiceVolume;
    for (i = 0; i < N; i++) { var v = left[i] * cv + voice[i] * vv; left[i] = v > 1 ? 1 : v < -1 ? -1 : v; }

    if (song) {
      var buf = A.activeBuffer();
      if (!buf) throw new Error('The song has not been prepared for this speed yet.');
      var nch = buf.numberOfChannels, off = Math.round(lead * sr);
      var chans = [];
      for (var c = 0; c < nch; c++) chans.push(buf.getChannelData(c));
      var sv = p.songVolume / nch;
      n = Math.min(buf.length, N - off);
      for (i = 0; i < n; i++) {
        var sum = 0;
        for (c = 0; c < nch; c++) sum += chans[c][i];
        var q = sum * sv;
        right[off + i] = q > 1 ? 1 : q < -1 ? -1 : q;
      }
    }
    return { left: left, right: right, sr: sr, seconds: N / sr };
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

  IO.exportMp3 = function (kbps, onProgress) {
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
      download(blob, base + (ch.mono ? ' - click track mono.mp3' : ' - click track.mp3'));
      return { seconds: ch.seconds, bytes: blob.size };
    });
  };
})(typeof window !== 'undefined' ? window : globalThis);
