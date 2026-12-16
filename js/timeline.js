/* Click track data model and tempo map.
 *
 * A project is a list of sections. Every section has its own tempo, time signature,
 * number of bars, per-beat click pattern, and an offset (seconds) that is added
 * before the section starts. The offset of the first section is the offset of the
 * start of the song; the offset of any later section shifts that point of the song.
 *
 * BPM is quarter notes per minute. One click is one note of the bottom number of
 * the time signature, so clicks per minute = BPM * (den / 4).
 */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};

  var KINDS = ['high', 'medium', 'low'];   // rows A, B, C
  var DENS = [1, 2, 4, 8, 16];

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  function defaultBeat(i) { return i === 0 ? ['high'] : ['low']; }

  // Makes a valid per-beat pattern of length num. Missing beats get defaults,
  // empty arrays are kept (silent beats).
  function cleanPattern(p, num) {
    var out = [];
    for (var i = 0; i < num; i++) {
      var src = Array.isArray(p) ? p[i] : undefined;
      var arr;
      if (Array.isArray(src)) {
        arr = KINDS.filter(function (k) { return src.indexOf(k) >= 0; });
      } else if (typeof src === 'string' && KINDS.indexOf(src) >= 0) {
        arr = [src];
      } else if (src === 'silent') {
        arr = [];
      } else {
        arr = defaultBeat(i);
      }
      out.push(arr);
    }
    return out;
  }

  function normalizeSection(raw) {
    raw = raw || {};
    var num = clamp(Math.round(+raw.num || 4), 1, 32);
    var den = DENS.indexOf(+raw.den) >= 0 ? +raw.den : 4;
    var off = +raw.offsetSec;
    return {
      bars: clamp(Math.round(+raw.bars || 8), 1, 999),
      toEnd: !!raw.toEnd,
      bpm: clamp(+raw.bpm || 120, 1, 600),
      num: num,
      den: den,
      offsetSec: isFinite(off) ? clamp(off, -600, 600) : 0,
      pattern: cleanPattern(raw.pattern, num)
    };
  }

  function newProject() {
    return {
      countInBars: 0,
      clickVolume: 0.8,
      songVolume: 1,
      speed: 1,
      sections: [normalizeSection({ toEnd: true })]
    };
  }

  function normalizeProject(raw) {
    raw = raw || {};
    var secs = Array.isArray(raw.sections) ? raw.sections.map(normalizeSection) : [];
    if (!secs.length) secs = [normalizeSection({ toEnd: true })];
    var st = raw.settings || raw;
    return {
      countInBars: clamp(Math.round(+st.countInBars || 0), 0, 16),
      clickVolume: isFinite(+st.clickVolume) && st.clickVolume !== undefined ? clamp(+st.clickVolume, 0, 1) : 0.8,
      speed: isFinite(+st.speed) && +st.speed > 0 ? clamp(Math.round(+st.speed * 1000) / 1000, 0.5, 2) : 1,
      songVolume: isFinite(+st.songVolume) && st.songVolume !== undefined ? clamp(+st.songVolume, 0, 1) : 1,
      sections: secs
    };
  }

  function clickSeconds(sec) { return 240 / (sec.bpm * sec.den); }

  // First index whose time >= t.
  function lowerBound(events, t) {
    var lo = 0, hi = events.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (events[mid].time < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function lastIndexAtOrBefore(events, t) {
    return lowerBound(events, t + 1e-9) - 1;
  }

  // Builds the timeline. songDuration (s) is optional (0 = no song loaded).
  function compute(project, songDuration) {
    var secs = project.sections, n = secs.length;
    var starts = [], bars = [], ends = [], clickSecs = [], barSecs = [];
    var base = 0, i;

    for (i = 0; i < n; i++) {
      var s = secs[i];
      var cs = clickSeconds(s), bs = s.num * cs;
      var start = base + (s.offsetSec || 0);
      var b = s.bars;
      if (s.toEnd && i === n - 1 && songDuration > 0) {
        b = Math.max(1, Math.ceil((songDuration - start) / bs - 1e-9));
      }
      var end = start + b * bs;
      starts.push(start); bars.push(b); ends.push(end); clickSecs.push(cs); barSecs.push(bs);
      base = end;
    }

    var events = [];
    for (i = 0; i < n; i++) {
      var sec = secs[i];
      var limit = (i + 1 < n) ? starts[i + 1] : Infinity;   // a later section replaces the tail of this one
      var total = bars[i] * sec.num;
      for (var k = 0; k < total; k++) {
        var t = starts[i] + k * clickSecs[i];
        if (t >= limit - 1e-9) break;
        if (songDuration > 0 && t >= songDuration - 1e-6) break;
        var beat = k % sec.num;
        events.push({ time: t, kinds: sec.pattern[beat], section: i, bar: Math.floor(k / sec.num), beat: beat });
      }
    }

    var ci = project.countInBars | 0;
    if (ci > 0 && n > 0) {
      var s0 = secs[0];
      for (var cb = 0; cb < ci; cb++) {
        for (var bt = 0; bt < s0.num; bt++) {
          events.push({
            time: starts[0] - (ci - cb) * barSecs[0] + bt * clickSecs[0],
            kinds: s0.pattern[bt], section: -1, bar: cb - ci, beat: bt, countIn: true
          });
        }
      }
    }
    events.sort(function (a, b) { return a.time - b.time; });

    var earliest = events.length ? Math.min(0, events[0].time) : 0;
    var lastTime = events.length ? events[events.length - 1].time : 0;
    return {
      starts: starts, bars: bars, ends: ends, clickSecs: clickSecs, barSecs: barSecs,
      events: events,
      lead: Math.max(0, -earliest),   // seconds of count-in / early clicks before the song starts
      lastTime: lastTime
    };
  }

  function sectionAt(tl, t) {
    var r = 0;
    for (var i = 0; i < tl.starts.length; i++) if (tl.starts[i] <= t + 1e-9) r = i;
    return r;
  }

  // Length in seconds of the sound for one click, shared by preview and export.
  function clickDur(tl, ev, speed) {
    var cs = tl.clickSecs[ev.section < 0 ? 0 : ev.section] / (speed || 1);   // real seconds between clicks
    return Math.min(0.04, cs * 0.7);
  }

  CT.tl = {
    KINDS: KINDS, DENS: DENS, clamp: clamp,
    defaultBeat: defaultBeat, cleanPattern: cleanPattern,
    normalizeSection: normalizeSection, newProject: newProject, normalizeProject: normalizeProject,
    clickSeconds: clickSeconds, compute: compute,
    lowerBound: lowerBound, lastIndexAtOrBefore: lastIndexAtOrBefore,
    sectionAt: sectionAt, clickDur: clickDur
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CT.tl;
})(typeof window !== 'undefined' ? window : globalThis);
