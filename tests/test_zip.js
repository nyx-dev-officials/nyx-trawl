/**
 * The ZIP writer produces archives that a real unzipper can open.
 *
 * Headers are verified byte by byte against the PKZIP APPNOTE, then the whole
 * archive is round-tripped through the system unzip. A ZIP that Chrome accepts
 * but a user cannot extract is not a finished feature.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let pass = 0, fail = 0;
const ok = (n, c, x = '') => {
  c ? (pass++, console.log('  PASS ' + n + (x ? ` (${x})` : '')))
   : (fail++, console.log('  FAIL ' + n + (x ? ` (${x})` : '')));
};

const zipSrc = fs.readFileSync(path.join(__dirname, '..', 'content', 'zip.js'), 'utf8');
(0, eval)(zipSrc);
const { ZipWriter, crc32, dosStamp } = globalThis.NyxTrawlZip;

const bytes = s => new TextEncoder().encode(s);
const view = arr => new DataView(arr.buffer, arr.byteOffset, arr.byteLength);

(async () => {
  console.log('\n[1] CRC-32 matches the published test vectors');
  {
    // From the PKZIP specification. A wrong CRC yields a file that extracts to
    // garbage while every other header looks perfect.
    ok('empty string', crc32(bytes('')) === 0x00000000, '0x' + crc32(bytes('')).toString(16));
    ok('"a"', crc32(bytes('a')) === 0xe8b7be43, '0x' + crc32(bytes('a')).toString(16));
    ok('"abc"', crc32(bytes('abc')) === 0x352441c2, '0x' + crc32(bytes('abc')).toString(16));
    ok('"123456789"', crc32(bytes('123456789')) === 0xcbf43926,
      '0x' + crc32(bytes('123456789')).toString(16));
  }

  console.log('\n[2] the MS-DOS timestamp is in range and survives the round trip');
  {
    const s = dosStamp(new Date(2026, 8, 29, 14, 30, 20));
    ok('time fits 16 bits', s.time >= 0 && s.time <= 0xffff, String(s.time));
    ok('date fits 16 bits', s.date >= 0 && s.date <= 0xffff, String(s.date));
    ok('year is offset from 1980', ((s.date >> 9) & 0x7f) === 2026 - 1980);
    ok('month is 1-based', ((s.date >> 5) & 0x0f) === 9, String((s.date >> 5) & 0x0f));
    ok('day of month', (s.date & 0x1f) === 29, String(s.date & 0x1f));
    ok('hours survive', (s.time >> 11) === 14, String(s.time >> 11));
    ok('minutes survive', ((s.time >> 5) & 0x3f) === 30, String((s.time >> 5) & 0x3f));
  }

  console.log('\n[3] local file headers are laid out correctly');
  {
    const payload = bytes('hello world');
    const z = new ZipWriter(new Date(2026, 0, 1));
    z.add('greeting.txt', payload);
    const buf = Buffer.from(await z.finish().arrayBuffer());
    const v = view(new Uint8Array(buf));

    ok('local header signature', v.getUint32(0, true) === 0x04034b50,
      '0x' + v.getUint32(0, true).toString(16));
    ok('version needed is 2.0', v.getUint16(4, true) === 20);
    ok('UTF-8 name flag is set', (v.getUint16(6, true) & 0x0800) === 0x0800);
    ok('method 0 = stored', v.getUint16(8, true) === 0, String(v.getUint16(8, true)));
    ok('crc is correct', v.getUint32(14, true) === crc32(payload));
    ok('compressed size', v.getUint32(18, true) === payload.length);
    ok('uncompressed size', v.getUint32(22, true) === payload.length);
    const nameLen = 'greeting.txt'.length;
    ok('name length', v.getUint16(26, true) === nameLen, String(v.getUint16(26, true)));
    ok('extra length is 0', v.getUint16(28, true) === 0);
    ok('name follows the header immediately',
      buf.toString('utf8', 30, 30 + nameLen) === 'greeting.txt',
      buf.toString('utf8', 30, 30 + nameLen));

    const dataAt = 30 + nameLen;
    ok('payload follows the name',
      buf.toString('utf8', dataAt, dataAt + 11) === 'hello world',
      buf.toString('utf8', dataAt, dataAt + 11));

    // The whole archive, not just the local part: local record, one central
    // directory record, and the end-of-central-directory block.
    const expected = (30 + nameLen + 11) + (46 + nameLen) + 22;
    ok('total size adds up exactly', buf.length === expected, `${buf.length} vs ${expected}`);
    ok('the directory starts where the local data ended',
      v.getUint32(30 + nameLen + 11, true) === 0x02014b50);
  }

  console.log('\n[4] the central directory describes every entry');
  {
    const z = new ZipWriter(new Date(2026, 0, 1));
    z.add('a.txt', bytes('aaaa'));
    z.add('b.txt', bytes('bbbbbb'));
    z.add('folder/c.txt', bytes('c'));
    const buf = Buffer.from(await z.finish().arrayBuffer());
    const v = view(new Uint8Array(buf));

    const eocd = buf.length - 22;
    ok('end of central directory signature', v.getUint32(eocd, true) === 0x06054b50,
      '0x' + v.getUint32(eocd, true).toString(16));
    ok('entry count on this disk', v.getUint16(eocd + 8, true) === 3);
    ok('total entry count', v.getUint16(eocd + 10, true) === 3);
    ok('directory offset points at the directory', v.getUint32(eocd + 16, true) === z.bytes,
      `${v.getUint32(eocd + 16, true)} vs ${z.bytes}`);
    ok('comment length is 0', v.getUint16(eocd + 20, true) === 0);

    let at = v.getUint32(eocd + 16, true);
    const seen = [];
    const sizes = [];
    for (let i = 0; i < 3; i++) {
      ok(`entry ${i} signature`, v.getUint32(at, true) === 0x02014b50);
      sizes.push(v.getUint32(at + 24, true));
      const nameLen = v.getUint16(at + 28, true);
      const offset = v.getUint32(at + 42, true);
      seen.push(buf.toString('utf8', at + 46, at + 46 + nameLen));
      // A wrong local-header offset is the classic silent corruption: the file
      // opens and looks right until an extractor follows the pointer.
      ok(`entry ${i} local offset lands on a local header`,
        v.getUint32(offset, true) === 0x04034b50, `offset ${offset}`);
      at += 46 + nameLen;
    }
    ok('sizes match what was added', sizes.join(',') === '4,6,1', sizes.join(','));
    ok('names recorded, subfolder kept', seen.join(',') === 'a.txt,b.txt,folder/c.txt',
      seen.join(','));
  }

  console.log('\n[5] an empty archive is still a valid file');
  {
    const buf = Buffer.from(await new ZipWriter().finish().arrayBuffer());
    const v = view(new Uint8Array(buf));
    ok('it has an EOCD', v.getUint32(0, true) === 0x06054b50);
    ok('with zero entries', v.getUint16(10, true) === 0);
    ok('22 bytes long', buf.length === 22, String(buf.length));
  }

  console.log('\n[6] it refuses to build something that cannot be opened');
  {
    // 65535 entries and 4 GB are the classic ZIP limits. Zip64 would fix both
    // and costs real code, so the writer stops instead of emitting a file that
    // fails to open on the user machine.
    const z = new ZipWriter();
    ok('not overflowing when empty', z.overflows(1000) === false);
    ok('overflows on a huge file', z.overflows(0x100000000) === true);
    z.entries = new Array(65535).fill({});
    ok('overflows at the entry limit', z.overflows(0, 1) === true);
    z.entries = new Array(65534).fill({});
    ok('the last entry still fits', z.overflows(0, 1) === false);
  }

  console.log('\n[7] a real unzip can read it');
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvzip-'));
    const file = path.join(dir, 'pins.zip');
    const z = new ZipWriter(new Date(2026, 0, 1));
    // Binary content matters: a text-only test cannot catch a length mismatch.
    const pngish = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0, 1, 2, 3, 255, 254, 0]);
    z.add('001 first pin.png', pngish);
    z.add('002 second pin.png', new Uint8Array(5000).fill(7));
    z.add('pins.csv', bytes('index,title\n1,first pin\n'));
    fs.writeFileSync(file, Buffer.from(await z.finish().arrayBuffer()));

    let unzip = true;
    try { execFileSync('unzip', ['-v'], { stdio: 'ignore' }); } catch { unzip = false; }

    if (unzip) {
      let out = '';
      try { out = execFileSync('unzip', ['-t', file], { encoding: 'utf8' }); }
      catch (e) { out = e.stdout || ''; }
      ok('integrity test passes', /No errors detected/.test(out), out.trim().split('\n').pop());

      execFileSync('unzip', ['-o', '-q', file, '-d', dir], { stdio: 'ignore' });
      const read = f => fs.readFileSync(path.join(dir, f));
      ok('binary entry round-trips', Buffer.compare(read('001 first pin.png'), Buffer.from(pngish)) === 0);
      ok('a 5000 byte entry round-trips', read('002 second pin.png').length === 5000);
      ok('a 0 byte payload in it', read('002 second pin.png').every(b => b === 7));
      ok('the CSV round-trips', read('pins.csv').toString() === 'index,title\n1,first pin\n');

      const listing = execFileSync('unzip', ['-l', file], { encoding: 'utf8' });
      ok('listing shows 3 files', /\b3 files\b/.test(listing), listing.trim().split('\n').pop());
    } else {
      console.log('  SKIP unzip unavailable; the header checks above still ran');
    }

    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
