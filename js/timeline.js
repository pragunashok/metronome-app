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

  var MAX_TRACKS = 4;
  function newId(p) { return p + Math.random().toString(36).slice(2, 10); }
  function normalizeTrack(raw) {
    raw = raw || {};
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 24) : newId('k'),
      name: String(raw.name || 'Track').slice(0, 60),
      offsetSec: isFinite(+raw.offsetSec) ? clamp(Math.round(+raw.offsetSec * 1000) / 1000, -600, 600) : 0,
      pitch: isFinite(+raw.pitch) ? clamp(Math.round(+raw.pitch * 100) / 100, -12, 12) : 0,
      volume: isFinite(+raw.volume) && raw.volume !== null && raw.volume !== '' ? clamp(+raw.volume, 0, 1) : 1,
      mute: !!raw.mute,
      pan: isFinite(+raw.pan) ? clamp(Math.round(+raw.pan * 100) / 100, -1, 1) : 0
    };
  }

  function newProject() {
    return {
      countInBars: 0,
      clickVolume: 0.8,
      songVolume: 1,
      speed: 1,
      pitch: 0,
      clickPan: -1,
      songPan: 1,
      voicePan: -1,
      tracks: [],
      voiceVolume: 1,
      cues: [],
      skips: [],
      chords: [], chordText: '', chordBreaks: [],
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
      trimStart: isFinite(+st.trimStart) && +st.trimStart > 0 ? Math.round(+st.trimStart * 1000) / 1000 : 0,
      trimEnd: isFinite(+st.trimEnd) && +st.trimEnd > 0 ? Math.round(+st.trimEnd * 1000) / 1000 : 0,
      clickVolume: isFinite(+st.clickVolume) && st.clickVolume !== undefined ? clamp(+st.clickVolume, 0, 1) : 0.8,
      speed: isFinite(+st.speed) && +st.speed > 0 ? clamp(Math.round(+st.speed * 1000) / 1000, 0.5, 2) : 1,
      clickPan: isFinite(+st.clickPan) && st.clickPan !== null && st.clickPan !== '' ? clamp(+st.clickPan, -1, 1) : -1,
      songPan: isFinite(+st.songPan) && st.songPan !== null && st.songPan !== '' ? clamp(+st.songPan, -1, 1) : 1,
      voicePan: isFinite(+st.voicePan) && st.voicePan !== null && st.voicePan !== '' ? clamp(+st.voicePan, -1, 1) : (isFinite(+st.clickPan) && st.clickPan !== null && st.clickPan !== '' ? clamp(+st.clickPan, -1, 1) : -1),
      tracks: (Array.isArray(raw.tracks) ? raw.tracks : []).slice(0, MAX_TRACKS).map(normalizeTrack),
      pitch: isFinite(+st.pitch) ? clamp(Math.round(+st.pitch * 100) / 100, -12, 12) : 0,
      songVolume: isFinite(+st.songVolume) && st.songVolume !== undefined ? clamp(+st.songVolume, 0, 1) : 1,
      voiceVolume: isFinite(+st.voiceVolume) && st.voiceVolume !== undefined && st.voiceVolume !== null ? clamp(+st.voiceVolume, 0, 1) : 1,
      cues: (Array.isArray(raw.cues) ? raw.cues : []).map(normalizeCue).filter(Boolean),
      skips: (Array.isArray(raw.skips) ? raw.skips : []).map(normalizeSkip).filter(Boolean).slice(0, 64),
      chords: normalizeChords(raw.chords), chordBreaks: normalizeBreaks(raw.chordBreaks), chordText: typeof raw.chordText === 'string' ? raw.chordText.slice(0, 20000) : '',
      sections: secs
    };
  }

  // A skip removes the music from the start of bar `from` up to the start of bar `to` (bars may be quarter steps, e.g. 33.5).
  // `tracks` lists the ids of the backing tracks the skip applies to (tracks added later are not affected by it).
  function normalizeSkip(raw) {
    raw = raw || {};
    var from = Math.round((+raw.from || 0) * 4) / 4, to = Math.round((+raw.to || 0) * 4) / 4;
    if (!(from >= 1) || !(to > from) || to > 5000) return null;
    var fade = raw.fade === undefined || raw.fade === null || raw.fade === '' || !isFinite(+raw.fade) ? 10 : clamp(Math.round(+raw.fade), 0, 2000);
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 24) : newId('s'),
      from: from, to: to, fade: fade,
      tracks: Array.isArray(raw.tracks) ? raw.tracks.filter(function (x) { return typeof x === 'string'; }).slice(0, 16) : []
    };
  }

  // Chords are only shown on screen: { bar (1 = first bar), beat (1-based, halves allowed), name }, sorted by position.
  function normalizeChord(c) {
    if (!c || typeof c !== 'object') return null;
    var bar = Math.round(+c.bar), beat = Math.round((+c.beat || 1) * 2) / 2, name = String(c.name === undefined || c.name === null ? '' : c.name).trim().slice(0, 16);
    if (!isFinite(bar) || bar < 1 || bar > 5000 || !isFinite(beat) || beat < 1 || beat > 32 || !name) return null;
    return { bar: bar, beat: beat, name: name };
  }
  // Bars where the chord chart starts a new line (a line break before that bar).
  function normalizeBreaks(a) {
    var seen = {}, out = [];
    (Array.isArray(a) ? a : []).forEach(function (b) { b = Math.round(+b); if (b > 1 && b <= 5000 && !seen[b]) { seen[b] = 1; out.push(b); } });
    return out.sort(function (x, y) { return x - y; }).slice(0, 500);
  }
  function normalizeChords(list) {
    var l = (Array.isArray(list) ? list : []).map(normalizeChord).filter(Boolean).slice(0, 2000);
    l.sort(function (a, b) { return a.bar - b.bar || a.beat - b.beat; });
    return l;
  }

  function normalizeCue(c) {
    if (!c || typeof c !== 'object') return null;
    var bar = Math.round(+c.bar);
    if (!isFinite(bar)) return null;
    var custom = null;
    if (Array.isArray(c.custom)) {
      custom = c.custom.slice(0, 4).map(function (row) {
        return (Array.isArray(row) ? row : []).slice(0, 32).map(function (k) { return typeof k === 'string' ? k.toLowerCase().slice(0, 20) : ''; });
      });
    }
    return {
      bar: clamp(bar, 1, 9999),
      label: String(c.label == null ? '' : c.label).slice(0, 60),
      lead: clamp(Math.round(+c.lead || 1), 1, 4),
      style: ['full', 'name', 'count', 'custom'].indexOf(c.style) >= 0 ? c.style : 'full',
      custom: custom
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

  // Song time at (fractional) global bar position pos (1 = start of bar 1); past the last bar it is the end of the last section.
  function barPosTime(starts, bars, barSecs, pos) {
    var g = Math.floor(pos + 1e-9), frac = pos - g, rest = g - 1;
    for (var i = 0; i < bars.length; i++) {
      if (rest < bars[i]) return starts[i] + (rest + frac) * barSecs[i];
      rest -= bars[i];
    }
    var l = bars.length - 1;
    return l < 0 ? 0 : starts[l] + bars[l] * barSecs[l];
  }
  // Skipped parts: edited(tl, t) is where song time t falls once the cuts are removed; original(tl, e) is the opposite.
  function edited(tl, t) {
    var cuts = tl.cuts || [], shift = 0;
    for (var i = 0; i < cuts.length; i++) {
      if (t >= cuts[i].e) shift += cuts[i].e - cuts[i].s;
      else if (t > cuts[i].s) return cuts[i].s - shift;
      else break;
    }
    return t - shift;
  }
  function original(tl, e) {
    var cuts = tl.cuts || [], shift = 0;
    for (var i = 0; i < cuts.length; i++) {
      if (e >= cuts[i].s - shift) shift += cuts[i].e - cuts[i].s; else break;
    }
    return e + shift;
  }
  function inCut(tl, t) {
    var cuts = tl.cuts || [];
    for (var i = 0; i < cuts.length; i++) if (t >= cuts[i].s - 1e-9 && t < cuts[i].e - 1e-9) return cuts[i];
    return null;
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

    // skips -> cut ranges in song time, sorted and not overlapping
    var cuts = [], cutTotal = 0;
    (project.skips || []).forEach(function (k) {
      var s = barPosTime(starts, bars, barSecs, k.from), e = barPosTime(starts, bars, barSecs, k.to);
      if (songDuration > 0) { e = Math.min(e, songDuration); s = Math.min(s, songDuration); }
      cuts.push({ s: s, e: e, fade: (k.fade || 0) / 1000, id: k.id, tracks: k.tracks || [], from: k.from, to: k.to });
    });
    cuts.sort(function (a, b) { return a.s - b.s; });
    cuts = cuts.filter(function (c, i) {
      var prev = null;
      for (var q = i - 1; q >= 0; q--) if (cuts[q].e > cuts[q].s) { prev = cuts[q]; break; }
      if (prev && c.s < prev.e) c.s = prev.e;
      return c.e - c.s > 1e-4;
    });
    cuts.forEach(function (c) { cutTotal += c.e - c.s; });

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
      cuts: cuts, cutTotal: cutTotal,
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

  // ---------- voice cues ----------
  // Cues refer to bars by a project-wide bar number (1 = first bar of the first section).
  function totalBars(tl) { return tl.bars.reduce(function (a, b) { return a + b; }, 0); }

  function barStart(tl, g) {                       // song time at the start of global bar g (1-based), or null
    var rest = g - 1;
    for (var i = 0; i < tl.bars.length; i++) {
      if (rest < tl.bars[i]) return tl.starts[i] + rest * tl.barSecs[i];
      rest -= tl.bars[i];
    }
    return null;
  }

  function barAt(tl, t) {                          // global bar (1-based) whose start is nearest to time t
    var best = 1, bd = Infinity, g = 1;
    for (var i = 0; i < tl.bars.length; i++) {
      for (var b = 0; b < tl.bars[i]; b++, g++) {
        var d = Math.abs(tl.starts[i] + b * tl.barSecs[i] - t);
        if (d < bd) { bd = d; best = g; }
      }
    }
    return best;
  }

  // Song time of beat `beat` (1-based) of global bar `bar`.
  function chordTime(tl, project, bar, beat) {
    var n = barBeatCount(tl, project, bar);
    return barPosTime(tl.starts, tl.bars, tl.barSecs, bar + (beat - 1) / n);
  }
  // The bar and beat (to the nearest half beat) at song time t.
  function barBeatAt(tl, project, t) {
    var g = 1, best = { bar: 1, beat: 1 };
    for (var i = 0; i < tl.bars.length; i++) {
      for (var b = 0; b < tl.bars[i]; b++, g++) {
        var s = tl.starts[i] + b * tl.barSecs[i];
        if (t >= s - 1e-6) {
          var n = barBeatCount(tl, project, g), bd = tl.barSecs[i] / n, k = Math.round((t - s) / bd * 2) / 2;
          best = k >= n ? { bar: g + 1, beat: 1 } : { bar: g, beat: 1 + Math.max(0, k) };
        }
      }
    }
    return best;
  }

  function normWord(s) { return String(s).toLowerCase().replace(/[-_]+/g, ' ').replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim(); }

  // Splits a label into clip keys, e.g. "Pre-chorus" -> ['pre chorus'], "Hit and Drop" -> ['hit','and','drop'].
  // Unknown words are returned in `unknown`.
  function parseLabel(label, known) {
    var toks = normWord(label).split(' ').filter(Boolean), keys = [], unknown = [];
    for (var i = 0; i < toks.length; i++) {
      var two = i + 1 < toks.length ? toks[i] + ' ' + toks[i + 1] : null;
      if (two && known(two)) { keys.push(two); i++; }
      else if (known(toks[i])) keys.push(toks[i]);
      else unknown.push(toks[i]);
    }
    return { keys: keys, unknown: unknown };
  }

  // How many beats (columns) the bar with global number g has.
  function barBeatCount(tl, project, g) {
    var n = 0;
    var sec = -1, bar = -1;
    if (g <= 0) { sec = -1; bar = g - 1; }
    else {
      var rest = g - 1;
      for (var s = 0; s < tl.bars.length; s++) { if (rest < tl.bars[s]) { sec = s; bar = rest; break; } rest -= tl.bars[s]; }
    }
    for (var i = 0; i < tl.events.length; i++) if (tl.events[i].section === sec && tl.events[i].bar === bar) n++;
    if (n) return n;
    var secs = project.sections;
    return (sec >= 0 ? secs[sec] : (g <= 0 ? secs[0] : secs[secs.length - 1])).num;
  }

  // The grid a cue would speak with its current "automatic" style: rows = lead-in bars, cells = clip keys ('' = silent).
  function prefillCustom(tl, project, c) {
    var known = function (k) { return voiceDurOf(k) !== undefined; };
    var keys = parseLabel(c.label, known).keys;
    var rows = [];
    for (var j = 0; j < c.lead; j++) {
      var n = barBeatCount(tl, project, c.bar - c.lead + j), row = [];
      for (var b = 0; b < n; b++) row.push(b < 32 ? String(b + 1) : '');
      if (c.style === 'name') row = row.map(function () { return ''; });
      if (j === 0 && c.style !== 'count') {
        keys.forEach(function (k, idx) { if (idx < n) row[idx] = k; });
      }
      rows.push(row);
    }
    return rows;
  }
  function voiceDurOf(k) { var c = (CT.voiceClips || {})[k]; return c ? c.dur : undefined; }

  var VOICE_GAP = 0.03;       // seconds of air between two words of one label
  var VOICE_OVERLAP = 0.1;    // a count may start this long (s) before the previous word has fully faded

  // Builds the list of spoken clips for all cues. Times are song times. `speed` matters because spoken
  // clips keep their natural length while the beats move closer together or further apart.
  // durOf(key) gives a clip's length in seconds (undefined if there is no such clip).
  function voiceEvents(tl, project, speed, durOf) {
    speed = speed || 1;
    var cues = project.cues || [], i, j, c;
    if (!cues.length) return [];
    var byBar = {};
    tl.events.forEach(function (ev) { (byBar[ev.section + ':' + ev.bar] = byBar[ev.section + ':' + ev.bar] || []).push(ev); });
    function barEvents(g) {
      if (g <= 0) return byBar['-1:' + (g - 1)] || [];
      var rest = g - 1;
      for (var s = 0; s < tl.bars.length; s++) {
        if (rest < tl.bars[s]) return byBar[s + ':' + rest] || [];
        rest -= tl.bars[s];
      }
      return [];
    }
    var known = function (k) { return durOf(k) !== undefined; };
    var cand = [];
    for (i = 0; i < cues.length; i++) {
      c = cues[i];
      var parsed = parseLabel(c.label, known);
      if (c.style === 'custom') {
        for (j = 0; j < c.lead; j++) {
          var cevs = barEvents(c.bar - c.lead + j), row = (c.custom && c.custom[j]) || [];
          for (var cb = 0; cb < cevs.length && cb < row.length; cb++) {
            if (row[cb] && known(row[cb])) cand.push({ time: cevs[cb].time, key: row[cb], label: true, cueBar: c.bar });
          }
        }
        continue;
      }
      for (j = 0; j < c.lead; j++) {
        var evs = barEvents(c.bar - c.lead + j);
        if (!evs.length) continue;
        var first = 0, cursor = evs[0].time;
        if (j === 0 && c.style !== 'count' && parsed.keys.length) {
          parsed.keys.forEach(function (k) {
            cand.push({ time: cursor, key: k, label: true, cueBar: c.bar });
            cursor += (durOf(k) + VOICE_GAP) * speed;
          });
          first = 1;                                  // the name replaces "1"
        }
        if (c.style === 'name') continue;
        for (var b = first; b < evs.length; b++) {
          if (b + 1 > 32) break;
          cand.push({ time: evs[b].time, key: String(b + 1), label: false, cueBar: c.bar });
        }
      }
    }
    cand.sort(function (a, b) { return a.time - b.time; });
    var out = [], lastEnd = -Infinity;
    cand.forEach(function (e) {
      if (!e.label && e.time < lastEnd - VOICE_OVERLAP * speed - 1e-9) return;   // would talk over the previous word
      out.push({ time: e.time, key: e.key, voice: true, kinds: [], cueBar: e.cueBar });
      lastEnd = Math.max(lastEnd, e.time + durOf(e.key) * speed);
    });
    return out;
  }

  CT.tl = {
    totalBars: totalBars, barBeatCount: barBeatCount, prefillCustom: prefillCustom, barStart: barStart, barAt: barAt, parseLabel: parseLabel, voiceEvents: voiceEvents, normalizeCue: normalizeCue, normalizeChords: normalizeChords, normalizeBreaks: normalizeBreaks, chordTime: chordTime, barBeatAt: barBeatAt,
    KINDS: KINDS, DENS: DENS, clamp: clamp,
    defaultBeat: defaultBeat, cleanPattern: cleanPattern,
    normalizeSection: normalizeSection, normalizeTrack: normalizeTrack, MAX_TRACKS: MAX_TRACKS, newProject: newProject, normalizeProject: normalizeProject,
    clickSeconds: clickSeconds, compute: compute,
    lowerBound: lowerBound, lastIndexAtOrBefore: lastIndexAtOrBefore,
    sectionAt: sectionAt, clickDur: clickDur, normalizeSkip: normalizeSkip, edited: edited, original: original, inCut: inCut, newId: newId
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CT.tl;
})(typeof window !== 'undefined' ? window : globalThis);
