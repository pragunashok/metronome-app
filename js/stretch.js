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
  function stretchChannels(chans, speed, onProgress) {
    return new Promise(function (resolve, reject) {
      try {
        var nch = chans.length, len = chans[0].length;
        var outLen = Math.max(1, Math.round(len / speed));
        var padLen = len + 2 * N + 2 * SEEK;
        var x = [], c, i;
        for (c = 0; c < nch; c++) { var p = new Float32Array(padLen); p.set(chans[c], 0); x.push(p); }

        // decimated mono signal for the similarity search
        var mdLen = Math.floor(padLen / DEC), md = new Float32Array(mdLen);
        for (i = 0; i < mdLen; i++) {
          var sum = 0;
          for (c = 0; c < nch; c++) { var b = i * DEC; sum += x[c][b] + x[c][b + 1] + x[c][b + 2] + x[c][b + 3]; }
          md[i] = sum / (nch * DEC);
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
            var end = Math.min(frames, k + CHUNK_FRAMES);
            for (; k < end; k++) frame(k);
            if (onProgress) onProgress(k / frames);
            if (k < frames) { setTimeout(step, 0); return; }
            var res = [];
            for (var ch = 0; ch < nch; ch++) res.push(out[ch].subarray(0, outLen));
            resolve({ chans: res, length: outLen });
          } catch (e) { reject(e); }
        }
        step();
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
    shift: function (ctx, buf, speed, semi, onProgress) {
      var ratio = Math.pow(2, semi / 12), f = speed / ratio, nch = buf.numberOfChannels, c, chans = [];
      for (c = 0; c < nch; c++) chans.push(buf.getChannelData(c));
      var first = Math.abs(f - 1) < 1e-6
        ? Promise.resolve({ chans: chans, length: chans[0].length })
        : stretchChannels(chans, f, function (p) { if (onProgress) onProgress(p * 0.95); });
      return first.then(function (r) {
        var outLen = Math.max(1, Math.round(buf.length / speed));
        var nb = ctx.createBuffer(nch, outLen, buf.sampleRate);
        for (var ch = 0; ch < nch; ch++) {
          var src = r.chans[ch], n = r.length, dst = new Float32Array(outLen);
          if (Math.abs(ratio - 1) < 1e-9) { dst.set(src.subarray(0, Math.min(n, outLen))); }
          else {
            for (var i = 0; i < outLen; i++) {                       // cubic (Catmull-Rom) interpolation
              var pos = i * ratio, i1 = Math.floor(pos), t = pos - i1;
              if (i1 >= n - 1) break;
              var y0 = src[i1 > 0 ? i1 - 1 : 0], y1 = src[i1], y2 = src[i1 + 1], y3 = src[i1 + 2 < n ? i1 + 2 : n - 1];
              dst[i] = y1 + 0.5 * t * (y2 - y0 + t * (2 * y0 - 5 * y1 + 4 * y2 - y3 + t * (3 * (y1 - y2) + y3 - y0)));
            }
          }
          nb.copyToChannel(dst, ch);
        }
        if (onProgress) onProgress(1);
        return nb;
      });
    }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CT.stretch;
})(typeof window !== 'undefined' ? window : globalThis);
