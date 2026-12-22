/* A small zip writer and reader (no library). Writes uncompressed ("stored") files, which is right for audio that is already
 * compressed, and reads stored or deflate-compressed files, so a setlist that was re-zipped by another tool still opens.
 * Files are read and written as Blobs, so a large setlist is not copied into memory.
 * Limit: no ZIP64, so the whole archive must stay under 4 GB. */
(function (root) {
  'use strict';
  var CT = root.CT = root.CT || {};
  var Z = CT.zip = {};

  var table = null;
  function crcTable() {
    if (table) return table;
    table = new Uint32Array(256);
    for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
    return table;
  }
  function crcUpdate(crc, u8) {
    var t = crcTable();
    for (var i = 0; i < u8.length; i++) crc = t[(crc ^ u8[i]) & 255] ^ (crc >>> 8);
    return crc;
  }
  function toBlob(d) { return d instanceof root.Blob ? d : new root.Blob([d]); }
  function dosTime(d) { return ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF; }
  function dosDate(d) { return ((Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF; }

  // entries: [{ name, data }] where data is a string, Blob/File or Uint8Array. Resolves to a Blob.
  Z.write = function (entries, onProgress) {
    var enc = new root.TextEncoder(), parts = [], central = [], offset = 0, now = new Date(), CH = 4 * 1024 * 1024;
    if (entries.length > 65535) return Promise.reject(new Error('Too many files for a zip.'));
    function crcOf(blob, done) {
      var crc = 0xFFFFFFFF, pos = 0;
      return (function next() {
        if (pos >= blob.size) return Promise.resolve((crc ^ 0xFFFFFFFF) >>> 0);
        return blob.slice(pos, pos + CH).arrayBuffer().then(function (ab) {
          crc = crcUpdate(crc, new Uint8Array(ab)); pos += CH;
          if (onProgress) onProgress(done + Math.min(pos, blob.size));
          return next();
        });
      })();
    }
    var total = 0, i;
    var blobs = entries.map(function (e) { var b = toBlob(e.data); total += b.size; return b; });
    var done = 0, chain = Promise.resolve();
    entries.forEach(function (e, idx) {
      chain = chain.then(function () {
        var blob = blobs[idx];
        if (blob.size > 0xFFFFFFFE) throw new Error('"' + e.name + '" is too big for a zip (4 GB limit).');
        return crcOf(blob, done).then(function (crc) {
          done += blob.size;
          var name = enc.encode(e.name), h = new DataView(new ArrayBuffer(30));
          h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
          h.setUint16(10, dosTime(now), true); h.setUint16(12, dosDate(now), true);
          h.setUint32(14, crc, true); h.setUint32(18, blob.size, true); h.setUint32(22, blob.size, true);
          h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
          central.push({ name: name, crc: crc, size: blob.size, offset: offset });
          parts.push(h.buffer, name, blob);
          offset += 30 + name.length + blob.size;
          if (offset > 0xFFFFFFF0) throw new Error('This setlist is over the 4 GB limit of a zip file.');
        });
      });
    });
    return chain.then(function () {
      var cdStart = offset, cdSize = 0;
      central.forEach(function (c) {
        var h = new DataView(new ArrayBuffer(46));
        h.setUint32(0, 0x02014b50, true); h.setUint16(4, 20, true); h.setUint16(6, 20, true); h.setUint16(8, 0x0800, true); h.setUint16(10, 0, true);
        h.setUint16(12, dosTime(now), true); h.setUint16(14, dosDate(now), true);
        h.setUint32(16, c.crc, true); h.setUint32(20, c.size, true); h.setUint32(24, c.size, true);
        h.setUint16(28, c.name.length, true); h.setUint16(30, 0, true); h.setUint16(32, 0, true); h.setUint16(34, 0, true); h.setUint16(36, 0, true);
        h.setUint32(38, 0, true); h.setUint32(42, c.offset, true);
        parts.push(h.buffer, c.name); cdSize += 46 + c.name.length;
      });
      var e = new DataView(new ArrayBuffer(22));
      e.setUint32(0, 0x06054b50, true); e.setUint16(4, 0, true); e.setUint16(6, 0, true);
      e.setUint16(8, central.length, true); e.setUint16(10, central.length, true);
      e.setUint32(12, cdSize, true); e.setUint32(16, cdStart, true); e.setUint16(20, 0, true);
      parts.push(e.buffer);
      return new root.Blob(parts, { type: 'application/zip' });
    });
  };

  // Resolves to [{ name, size, blob() }]; blob() resolves to the file's content as a Blob.
  Z.read = function (file) {
    var dec = new root.TextDecoder('utf-8');
    var tailLen = Math.min(file.size, 65557);
    return file.slice(file.size - tailLen).arrayBuffer().then(function (ab) {
      var v = new DataView(ab), p = -1;
      for (var i = ab.byteLength - 22; i >= 0; i--) if (v.getUint32(i, true) === 0x06054b50) { p = i; break; }
      if (p < 0) throw new Error('This is not a zip file.');
      var count = v.getUint16(p + 10, true), cdSize = v.getUint32(p + 12, true), cdOff = v.getUint32(p + 16, true);
      if (count === 0xFFFF || cdOff === 0xFFFFFFFF) throw new Error('This zip uses ZIP64, which is not supported here.');
      return file.slice(cdOff, cdOff + cdSize).arrayBuffer().then(function (cb) {
        var c = new DataView(cb), at = 0, list = [];
        for (var n = 0; n < count; n++) {
          if (c.getUint32(at, true) !== 0x02014b50) throw new Error('The zip file is damaged.');
          var flags = c.getUint16(at + 8, true), method = c.getUint16(at + 10, true), csize = c.getUint32(at + 20, true), usize = c.getUint32(at + 24, true);
          var nl = c.getUint16(at + 28, true), el = c.getUint16(at + 30, true), cl = c.getUint16(at + 32, true), lo = c.getUint32(at + 42, true);
          var name = dec.decode(new Uint8Array(cb, at + 46, nl));
          list.push({ name: name, flags: flags, method: method, csize: csize, usize: usize, lo: lo });
          at += 46 + nl + el + cl;
        }
        return Promise.all(list.map(function (e) {
          return file.slice(e.lo, e.lo + 30).arrayBuffer().then(function (hb) {
            var h = new DataView(hb);
            if (h.getUint32(0, true) !== 0x04034b50) throw new Error('The zip file is damaged.');
            var start = e.lo + 30 + h.getUint16(26, true) + h.getUint16(28, true);
            return {
              name: e.name, size: e.usize, dir: /\/$/.test(e.name),
              blob: function () {
                if (e.flags & 1) return Promise.reject(new Error('"' + e.name + '" is encrypted.'));
                var raw = file.slice(start, start + e.csize);
                if (e.method === 0) return Promise.resolve(raw);
                if (e.method === 8 && root.DecompressionStream) return new root.Response(raw.stream().pipeThrough(new root.DecompressionStream('deflate-raw'))).blob();
                return Promise.reject(new Error('"' + e.name + '" uses a compression method that is not supported.'));
              }
            };
          });
        }));
      });
    });
  };

  if (typeof module !== 'undefined') module.exports = Z;
})(typeof window !== 'undefined' ? window : globalThis);
