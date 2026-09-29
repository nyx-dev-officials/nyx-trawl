/**
 * Nyx Trawl — minimal ZIP writer
 *
 * Why hand-rolled instead of a library: every file going in here is already
 * compressed. WebP and JPEG spend their bytes on entropy coding, so DEFLATE
 * would find nothing to remove and cost seconds of CPU for zero saving. Store
 * method 0 is not a shortcut here, it is the correct encoding.
 *
 * Files are appended as they finish, and only the small central directory is
 * held in memory. The payloads are handed to a Blob at the end, so a 500 MB
 * archive never exists as one contiguous JS string.
 *
 * Zip64 is deliberately not implemented: 65535 entries and 4 GB are the limits,
 * and overflows() refuses to build past either rather than writing a file that
 * silently fails to open.
 */
(() => {
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  /** MS-DOS date/time, which is what the ZIP header actually stores. */
  function dosStamp(date) {
    const d = date || new Date();
    const time = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
    const day = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
    return { time, date: day };
  }

  class ZipWriter {
    constructor(date) {
      const stamp = dosStamp(date);
      this.time = stamp.time;
      this.date = stamp.date;
      this.parts = [];
      this.entries = [];
      this.bytes = 0;
    }

    get count() {
      return this.entries.length;
    }

    /** True when the archive would exceed what non-Zip64 readers can open. */
    overflows(extraBytes = 0, extraEntries = 1) {
      return this.count + extraEntries > 65535 || this.bytes + extraBytes > 0xffffffff;
    }

    /**
     * Appends one file.
     *
     * `bytes` is a Uint8Array, not a Blob: the caller already has the bytes and
     * reading them out of a Blob here would copy the whole payload again.
     */
    add(name, bytes) {
      const nameBytes = new TextEncoder().encode(name);
      const crc = crc32(bytes);
      const size = bytes.length;
      const offset = this.bytes;

      const head = new DataView(new ArrayBuffer(30));
      head.setUint32(0, 0x04034b50, true);  // local file header signature
      head.setUint16(4, 20, true);          // version needed
      head.setUint16(6, 0x0800, true);      // UTF-8 filename flag
      head.setUint16(8, 0, true);           // method 0 = stored
      head.setUint16(10, this.time, true);
      head.setUint16(12, this.date, true);
      head.setUint32(14, crc, true);
      head.setUint32(18, size, true);       // compressed size
      head.setUint32(22, size, true);       // uncompressed size
      head.setUint16(26, nameBytes.length, true);
      head.setUint16(28, 0, true);          // extra length

      this.parts.push(new Uint8Array(head.buffer), nameBytes, bytes);
      this.bytes += 30 + nameBytes.length + size;
      this.entries.push({ nameBytes, crc, size, offset });
    }

    /**
     * Closes the archive and returns a Blob ready to hand to the download.
     *
     * An archive with no entries still gets an end-of-central-directory block:
     * a zero-byte file is not a valid ZIP and extractors reject it.
     */
    finish() {
      const central = [];
      let centralSize = 0;
      for (const e of this.entries) {
        const v = new DataView(new ArrayBuffer(46));
        v.setUint32(0, 0x02014b50, true);   // central directory signature
        v.setUint16(4, 20, true);           // version made by
        v.setUint16(6, 20, true);           // version needed
        v.setUint16(8, 0x0800, true);
        v.setUint16(10, 0, true);           // method 0 = stored
        v.setUint16(12, this.time, true);
        v.setUint16(14, this.date, true);
        v.setUint32(16, e.crc, true);
        v.setUint32(20, e.size, true);
        v.setUint32(24, e.size, true);
        v.setUint16(28, e.nameBytes.length, true);
        v.setUint16(30, 0, true);           // extra
        v.setUint16(32, 0, true);           // comment
        v.setUint16(34, 0, true);           // disk number
        v.setUint16(36, 0, true);           // internal attributes
        v.setUint32(38, 0, true);           // external attributes
        v.setUint32(42, e.offset, true);
        const bytes = new Uint8Array(v.buffer);
        central.push(bytes, e.nameBytes);
        centralSize += 46 + e.nameBytes.length;
      }

      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true);   // end of central directory
      end.setUint16(4, 0, true);
      end.setUint16(6, 0, true);
      end.setUint16(8, this.entries.length, true);
      end.setUint16(10, this.entries.length, true);
      end.setUint32(12, centralSize, true);
      end.setUint32(16, this.bytes, true);  // offset of the central directory
      end.setUint16(20, 0, true);           // comment length

      return new Blob([...this.parts, ...central, new Uint8Array(end.buffer)],
        { type: 'application/zip' });
    }
  }

  globalThis.NyxTrawlZip = { ZipWriter, crc32, dosStamp };
})();
