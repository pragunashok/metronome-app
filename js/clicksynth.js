/* Click sound synthesis. The same samples are used for live preview and for the MP3 export,
 * so what you hear while editing is exactly what ends up in the exported file. */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};

  var FREQ = { high: 1800, medium: 1300, low: 900 };
  var PEAK = { high: 0.5, medium: 0.42, low: 0.35 };
  var cache = {};

  // Band-limited square wave with a 1 ms attack and an exponential decay.
  function render(kinds, dur, sr) {
    var len = Math.ceil((dur + 0.01) * sr);
    var out = new Float32Array(len);
    var scale = 1 / Math.sqrt(kinds.length);   // stacked sounds should not get much louder
    var atk = 0.001;
    var decay = Math.max(dur - atk, 0.001);
    var n = Math.min(len, Math.floor(dur * sr));
    kinds.forEach(function (kind) {
      var f = FREQ[kind];
      var peak = PEAK[kind] * scale;
      var ratio = 0.0001 / peak;
      var maxK = Math.max(1, Math.floor(15000 / f));
      for (var i = 0; i < n; i++) {
        var t = i / sr;
        var env = t < atk ? peak * (t / atk) : peak * Math.pow(ratio, (t - atk) / decay);
        var w = 0;
        for (var k = 1; k <= maxK; k += 2) w += Math.sin(2 * Math.PI * k * f * t) / k;
        out[i] += env * w * (4 / Math.PI);
      }
    });
    return out;
  }

  function get(kinds, dur, sr) {
    var key = kinds.join('+') + '|' + Math.round(dur * 1000) + '|' + sr;
    if (!cache[key]) cache[key] = render(kinds, dur, sr);
    return cache[key];
  }

  CT.synth = { FREQ: FREQ, PEAK: PEAK, render: render, get: get };
  if (typeof module !== 'undefined' && module.exports) module.exports = CT.synth;
})(typeof window !== 'undefined' ? window : globalThis);
