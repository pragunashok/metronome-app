/* Pitch-preserving time stretch (WSOLA: waveform-similarity overlap-add).
 * speed > 1 plays faster (shorter), speed < 1 slower (longer); pitch stays the same.
 * Works in small chunks so the page stays responsive, and reports progress.
 */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};

  var N = 2048;          // analysis/synthesis window
  var HS = N / 2;        // synthesis hop (50 % overlap, periodic Hann sums to 1)
  var DEC = 4;           // decimation used only for the similarity search
  var SEEK = 512;        // search range in samples either side of the nominal position
  var CHUNK_FRAMES = 400;

  // chans: array of Float32Array (same length). Returns { chans: Float32Array[], length }.
  // chunk (optional): frames per slice of work; smaller slices keep the page smoother while something else is playing.
  function stretchChannels(chans, speed, onProgress, chunk) {
    return new Promise(function (resolve, reject) {
      try {
        var nch = chans.length, len = chans[0].length;
        var outLen = Math.max(1, Math.round(len / speed));
        var padLen = len + 2 * N + 2 * SEEK;
        var x = [], c, i;
        // The padded copies and the decimated mono signal for the similarity search are made in slices when `chunk`
        // is given (work in the background), so a song that is playing is not disturbed.
        var slice = chunk ? function (fn) { setTimeout(fn, 0); } : function (fn) { fn(); };
        var mdLen = Math.floor(padLen / DEC), md = new Float32Array(mdLen);
        function stagePad(ch) {
          if (ch >= nch) { stageDec(0); return; }
          var p = new Float32Array(padLen); p.set(chans[ch], 0); x.push(p);
          slice(function () { stagePad(ch + 1); });
        }
        function stageDec(from) {
          try {
            var to = chunk ? Math.min(mdLen, from + 60000) : mdLen;
            for (var i2 = from; i2 < to; i2++) {
              var sum = 0;
              for (var c2 = 0; c2 < nch; c2++) { var b2 = i2 * DEC; sum += x[c2][b2] + x[c2][b2 + 1] + x[c2][b2 + 2] + x[c2][b2 + 3]; }
              md[i2] = sum / (nch * DEC);
            }
            if (to < mdLen) { setTimeout(function () { stageDec(to); }, 0); return; }
            step();
          } catch (e) { reject(e); }
        }

        var win = new Float32Array(N);
        for (i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);

        var frames = Math.ceil(outLen / HS) + 1;
        var out = [];
        for (c = 0; c < nch; c++) out.push(new Float32Array((frames + 2) * HS));

        var ovD = HS / DEC, seekD = SEEK / DEC, STRIDE = 2;
        var prevPos = 0, k = 0;

        function frame(k) {
          var pos;
          if (k === 0) {
            pos = 0;
          } else {
            var nominal = Math.round(k * HS * speed);
            var tgt = Math.floor((prevPos + HS) / DEC);
            var cen = Math.floor(nominal / DEC);
            var lo = Math.max(0, cen - seekD), hi = cen + seekD;
            var best = -Infinity, bestC = cen;
            for (var cd = lo; cd <= hi; cd++) {
              var dot = 0, en = 1e-9;
              for (var j = 0; j < ovD; j += STRIDE) {
                var v = md[cd + j];
                dot += v * md[tgt + j];
                en += v * v;
              }
              var score = dot / Math.sqrt(en);
              if (score > best) { best = score; bestC = cd; }
            }
            pos = bestC * DEC;
          }
          var base = k * HS;
          for (var ch = 0; ch < nch; ch++) {
            var src = x[ch], dst = out[ch];
            for (var n = 0; n < N; n++) {
              var w = (k === 0 && n < HS) ? 1 : win[n];
              dst[base + n] += w * src[pos + n];
            }
          }
          prevPos = pos;
        }

        function step() {
          try {
            var end = Math.min(frames, k + (chunk || CHUNK_FRAMES));
            for (; k < end; k++) frame(k);
            if (onProgress) onProgress(k / frames);
            if (k < frames) { setTimeout(step, 0); return; }
            var res = [];
            for (var ch = 0; ch < nch; ch++) res.push(out[ch].subarray(0, outLen));
            resolve({ chans: res, length: outLen });
          } catch (e) { reject(e); }
        }
        stagePad(0);
      } catch (e) { reject(e); }
    });
  }

  CT.stretch = {
    // Returns a Promise of an AudioBuffer (same channels and sample rate) stretched by `speed`.
    buffer: function (ctx, buf, speed, onProgress) {
      var chans = [];
      for (var c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
      return stretchChannels(chans, speed, onProgress).then(function (r) {
        var nb = ctx.createBuffer(buf.numberOfChannels, r.length, buf.sampleRate);
        for (var c = 0; c < r.chans.length; c++) nb.copyToChannel(r.chans[c], c);
        return nb;
      });
    },
    channels: stretchChannels,
    // Song-only pitch shift (semitones, fractions allowed) combined with a speed change.
    // Stretch by speed / ratio, then resample by `ratio`: the length ends up len / speed and the pitch moves by `semi`.
    shift: function (ctx, buf, speed, semi, onProgress, chunk) {
      var ratio = Math.pow(2, semi / 12), f = speed / ratio, nch = buf.numberOfChannels, c, chans = [];
      for (c = 0; c < nch; c++) chans.push(buf.getChannelData(c));
      var first = Math.abs(f - 1) < 1e-6
        ? Promise.resolve({ chans: chans, length: chans[0].length })
        : stretchChannels(chans, f, function (p) { if (onProgress) onProgress(p * 0.95); }, chunk);
      return first.then(function (r) {
        var outLen = Math.max(1, Math.round(buf.length / speed));
        var nb = ctx.createBuffer(nch, outLen, buf.sampleRate);
        // Resamples src[0..n) by `ratio` into dst (cubic, Catmull-Rom) for output samples [from, to). Returns false at the end of the source.
        function fill(src, n, dst, from, to) {
          for (var i = from; i < to; i++) {
            var pos = i * ratio, i1 = Math.floor(pos), t = pos - i1;
            if (i1 >= n - 1) return false;
            var y0 = src[i1 > 0 ? i1 - 1 : 0], y1 = src[i1], y2 = src[i1 + 1], y3 = src[i1 + 2 < n ? i1 + 2 : n - 1];
            dst[i] = y1 + 0.5 * t * (y2 - y0 + t * (2 * y0 - 5 * y1 + 4 * y2 - y3 + t * (3 * (y1 - y2) + y3 - y0)));
          }
          return true;
        }
        var SLICE = 262144;                                       // output samples per slice when working in the background
        function channel(ch) {
          var src = r.chans[ch], n = r.length, dst = new Float32Array(outLen);
          if (Math.abs(ratio - 1) < 1e-9) { dst.set(src.subarray(0, Math.min(n, outLen))); nb.copyToChannel(dst, ch); return Promise.resolve(); }
          if (!chunk) { fill(src, n, dst, 0, outLen); nb.copyToChannel(dst, ch); return Promise.resolve(); }
          return new Promise(function (resolve) {
            var at = 0;
            (function step() {
              var to = Math.min(outLen, at + SLICE);
              var more = fill(src, n, dst, at, to);
              at = to;
              if (more && at < outLen) { setTimeout(step, 0); return; }
              nb.copyToChannel(dst, ch); resolve();
            })();
          });
        }
        var chain = Promise.resolve();
        for (var ch = 0; ch < nch; ch++) (function (ch) { chain = chain.then(function () { return channel(ch); }); })(ch);
        return chain.then(function () { if (onProgress) onProgress(1); return nb; });
      });
    }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CT.stretch;
})(typeof window !== 'undefined' ? window : globalThis);
