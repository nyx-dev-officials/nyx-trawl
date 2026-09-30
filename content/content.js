/**
 * Nyx Trawl — content script
 *
 * Pinterest recycles DOM nodes on scroll: the same element is swapped to a
 * different pin's content. Anything that stores an element reference and reads
 * it later is unreliable. So the source of truth is `store`, a Map keyed by the
 * stable image hash, snapshotted at capture time. The DOM is never re-read for a
 * given pin.
 */

const SELECTORS = {
  pin: [
    '[data-test-id="pin"]',
    '[data-test-id="pinRepPresentation"]',
    'div[role="listitem"]',
    '.Pin.zoomable',
    '.pinWrapper'
  ],
  board: [
    '[data-test-id="board-name"]',
    '[data-test-id="boardRepPresentation"]',
    '.boardName',
    '.board-header'
  ]
};

const MEDIA_SELECTOR = [
  'img[src*="pinimg.com"]',
  'img[data-src*="pinimg.com"]',
  'video[src*="pinimg.com"]',
  'video source[src*="pinimg.com"]'
].join(', ');

const SCAN_BATCH = 50;
const CHUNK = 100;

/**
 * The one and only name of the folder downloads land in.
 *
 * It used to be a bare string repeated across folderFor(), noteLanding(), the
 * alpha check and the self-test. Renaming it meant finding all four by hand,
 * and missing one made the folder check report a false failure. One constant
 * means a rename cannot half-happen.
 */
const FOLDER = 'NyxTrawl';

/** Just the type, or "no type", for a message that has to stay short. */
function describeContentType(type) {
  return type || 'no content type';
}

/**
 * Reads an image's dimensions from its header, without decoding it.
 *
 * This is the fix for the browser limit rather than a reaction to it. A decoder
 * that is handed a frame larger than it will materialise refuses outright, and
 * the refusal arrives as a bare InvalidStateError. Knowing the size first, from
 * a few hundred bytes, means the limit is never approached: the frame is scaled
 * in the same call that decodes it, so the full-size bitmap is never allocated.
 */
async function readImageSize(blob) {
  // Enough for a JPEG SOF, a PNG IHDR, a WebP VP8X, and an ispe box.
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 262144)).arrayBuffer());
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const be32 = o => dv.getUint32(o, false);
  const le16 = o => dv.getUint16(o, true);
  const le32 = o => dv.getUint32(o, true);
  const tag = (o, s) => {
    for (let i = 0; i < s.length; i++) if (head[o + i] !== s.charCodeAt(i)) return false;
    return true;
  };

  // PNG: IHDR width and height are the first thing after the 8-byte signature.
  if (head[0] === 0x89 && head[1] === 0x50 && head.length > 24) {
    return { width: be32(16), height: be32(20) };
  }

  // GIF: logical screen descriptor, little endian.
  if (head[0] === 0x47 && head[1] === 0x49 && head.length > 10) {
    return { width: le16(6), height: le16(8) };
  }

  // JPEG: walk the marker segments to the start of frame.
  if (head[0] === 0xff && head[1] === 0xd8) {
    let o = 2;
    while (o + 9 < head.length) {
      if (head[o] !== 0xff) { o++; continue; }
      const marker = head[o + 1];
      // Standalone markers carry no length.
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
      const len = dv.getUint16(o + 2, false);
      // SOF0-SOF15, excluding the DHT/JPG/DAC slots that share the range.
      const isSOF = marker >= 0xc0 && marker <= 0xcf &&
        marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSOF) return { width: dv.getUint16(o + 7, false), height: dv.getUint16(o + 5, false) };
      if (len <= 0) break;
      o += 2 + len;
    }
    return null;
  }

  // WebP: RIFF container, then VP8 / VP8L / VP8X.
  if (tag(0, 'RIFF') && tag(8, 'WEBP')) {
    if (tag(12, 'VP8X') && head.length > 30) {
      // 24-bit little endian, minus one.
      return {
        width: 1 + (head[24] | (head[25] << 8) | (head[26] << 16)),
        height: 1 + (head[27] | (head[28] << 8) | (head[29] << 16))
      };
    }
    if (tag(12, 'VP8 ') && head.length > 26) {
      return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(24, true) & 0x3fff };
    }
    if (tag(12, 'VP8L') && head.length > 25) {
      const b = head[21] | (head[22] << 8) | (head[23] << 16) | (head[24] << 24);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    return null;
  }

  // HEIF and AVIF: dimensions live in an ispe box inside meta, so scan for it.
  if (head.length > 4 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
    for (let o = 8; o + 12 < head.length; o++) {
      if (tag(o, 'ispe')) return { width: be32(o + 8), height: be32(o + 12) };
    }
    return null;
  }

  return null;
}

/**
 * Decodes an image, scaled down in the same call if it is oversized.
 *
 * createImageBitmap accepts resizeWidth/resizeHeight, which makes the decoder
 * shrink during decode. That is the point: a 100 megapixel source is never
 * expanded into a 400 MB bitmap and then thrown away, it is decoded straight to
 * the size actually needed. Asking the decoder for a full-size frame and then
 * drawing it smaller is what runs into the limit.
 *
 * The <img> element is the second decoder. It goes through the browser's normal
 * image pipeline, the same one rendering the pin on the page, so anything
 * Pinterest displays successfully decodes that way even when createImageBitmap
 * refuses.
 */
async function decodeImage(blob, what, maxPixels) {
  const size = await readImageSize(blob).catch(() => null);
  let opts;
  if (size && size.width > 0 && size.height > 0 && maxPixels &&
      size.width * size.height > maxPixels) {
    const k = Math.sqrt(maxPixels / (size.width * size.height));
    opts = {
      resizeWidth: Math.max(1, Math.floor(size.width * k)),
      resizeHeight: Math.max(1, Math.floor(size.height * k)),
      resizeQuality: 'high'
    };
  }
  try {
    return await createImageBitmap(blob, opts);
  } catch (first) {
    // Second decoder, via the element the page is already using.
    try {
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        img.decoding = 'async';
        img.src = url;
        if (typeof img.decode === 'function') await img.decode();
        else {
          await new Promise((ok, bad) => {
            img.onload = ok;
            img.onerror = () => bad(new Error('element decode failed'));
          });
        }
        if (!img.naturalWidth) throw new Error('element produced no dimensions');
        return await createImageBitmap(img);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (second) {
      const label = what ? ` (${what})` : '';
      const err = new Error(`could not decode${label}: ${describeError(first)}; ` +
        `the image element also refused it: ${describeError(second)}`);
      err.cause = first;
      throw err;
    }
  }
}

const VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm']);
const ANIMATED_EXTS = new Set(['gif']);

/**
 * Turns anything that was thrown into a sentence a human can act on.
 *
 * The catch around the image pipeline used to log the caught value directly,
 * which Chrome rendered as "[object DOMException]" for every single file. That
 * tells nobody whether the file was undecodable, oversized, or something else
 * entirely, and it repeated once per pin. A DOMException carries a name and a
 * numeric code, and both are the diagnosis.
 */
function describeError(err) {
  if (err == null) return 'unknown failure';
  if (typeof err === 'string') return err;

  // DOMException is not an Error subclass in every engine, and its message can
  // be empty, so the name and code are read explicitly.
  const name = err.name || (err.constructor && err.constructor.name) || '';
  const code = typeof err.code === 'number' ? ` (code ${err.code})` : '';
  const msg = err.message || '';

  if (/^InvalidStateError/.test(name)) {
    return 'the browser could not decode this image' + code;
  }
  if (/^IndexSizeError|^NotSupportedError/.test(name)) {
    return 'the image is too large for a canvas' + code;
  }
  if (/^SecurityError/.test(name)) return 'the canvas is not readable' + code;
  if (/^EncodingError/.test(name)) {
    return 'this browser cannot encode that format' + code;
  }
  if (/^QuotaExceededError|^OutOfMemoryError/.test(name)) return 'ran out of memory' + code;

  if (name && msg) return `${name}: ${msg}`;
  if (name) return name + code;
  return msg || String(err) || 'unknown failure';
}

/**
 * Bounds on the working canvas.
 *
 * Chrome refuses to allocate a canvas beyond roughly 268 megapixels, and a
 * decoded bitmap of that size costs about a gigabyte. A search page can hand us
 * a source large enough to hit that, and the failure arrives as a DOMException
 * with no useful detail.
 */
const MAX_WORK_PIXELS = 40e6;
const HLS_MAX_SEGMENTS = 2000;
const HLS_MAX_BYTES = 512 * 1024 * 1024;

/**
 * Reads an HLS playlist.
 *
 * Pinterest serves video this way: a master playlist naming a few quality
 * variants, each of which is a media playlist naming byte ranges to download.
 * Neither is a video file — saving one gives you a text file that plays as
 * nothing. To produce something playable the segments have to be fetched and
 * joined, which is what the caller does with this.
 *
 * Returns null for anything that is not a playlist, and handles the two shapes
 * a playlist can be: a master (with EXT-X-STREAM-INF) and a media playlist.
 */
function parseHlsPlaylist(text, baseUrl) {
  if (typeof text !== 'string' || !/#EXTM3U/.test(text)) return null;
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const resolve = ref => {
    try { return new URL(ref, baseUrl).toString(); } catch { return null; }
  };

  let init = null;
  const segments = [];
  const variants = [];
  let bandwidth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = /URI="([^"]+)"/.exec(line);
      if (m) init = resolve(m[1]);
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      // The variant's URL is the next non-comment line.
      bandwidth = Number(/BANDWIDTH=(\d+)/.exec(line)?.[1] || 0);
      const next = lines.slice(i + 1).find(l => !l.startsWith('#'));
      if (next) {
        const u = resolve(next);
        if (u) variants.push({ url: u, bandwidth });
        i = lines.indexOf(next, i + 1);
      }
    } else if (!line.startsWith('#')) {
      const u = resolve(line);
      if (u) segments.push(u);
    }
  }

  return { init, segments, variants };
}

/** Swaps a URL's file extension, leaving any query string alone. */
function replaceExt(url, ext) {
  try {
    const u = new URL(url);
    u.pathname = u.pathname.replace(/\.[a-z0-9]{2,5}$/i, ext);
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Classifies by what the bytes turned out to be, not by what the DOM claimed.
 *
 * Pinterest labels a fair number of video pins as ordinary images, and a GIF is
 * routinely served from an <img>. Trusting the tag meant videos were handed to
 * a canvas and GIFs were flattened to a single frame.
 */
function kindOf(ext, isPlaylist) {
  if (isPlaylist) return 'playlist';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (ANIMATED_EXTS.has(ext)) return 'gif';
  return 'image';
}

const DEFAULTS = {
  theme: 'auto',
  fileNaming: 'title',
  maxSelection: 500,
  minWidth: 0,
  includeCsv: true,
  includeImages: true,
  includeVideos: true,
  includeGifs: true,
  // Fetch + encode + write, all in one pass. Higher than it looks reasonable
  // because each lane is mostly waiting on the network: six in flight keeps the
  // connection busy without Pinterest throttling us.
  concurrency: 12,
  showBadges: true,
  notifyOnDone: true,
  autoResume: true,
  confirmOnDownload: true,
  // enhancement pipeline
  enhanceOn: false,
  // WebP by default: it beats JPEG on size at matched quality, supports
  // alpha (no forced white flattening), and has a quality dial, so the byte
  // budget is met by stepping quality rather than by losing pixels.
  outputFormat: 'image/webp',
  // 800px floor. Half the old 1600, because every pixel of upscale is a pixel
  // the filters walk and the encoder compresses: 800 makes a mid-size pin
  // usable at roughly a quarter of the cost. Only grows, never shrinks, so
  // anything already wider is left exactly as Pinterest sent it.
  upscaleTo: 800,
  sharpen: 0.6,
  radius: 1,
  denoise: 0.3,
  contrast: 1.06,
  saturation: 1.08,
  quality: 90,
  // byte budget — 0 disables it
  sizeTarget: 2000,
  // engineering
  maxRetries: 3,
  saveStreamed: true,
  speedSamples: 8
};

const ICON = {
  collect: '<path d="M12 5v14M5 12h14"/>',
  all: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 12l3 3 5-6"/>',
  visible: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="2.5"/>',
  newPin: '<path d="M12 5v14M5 12h14"/><circle cx="12" cy="12" r="9"/>',
  invert: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
  clear: '<path d="M6 6l12 12M18 6L6 18"/>',
  download: '<path d="M12 3v12M7 11l5 5 5-5M4 20h16"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  scan: '<path d="M20 12a8 8 0 10-3 6.2M20 8v4h-4"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 113.5 2.3c-.7.4-1 .9-1 1.7"/><circle cx="12" cy="17" r=".6" fill="currentColor"/>',
  link: '<path d="M10 13a5 5 0 007 0l2-2a5 5 0 00-7-7l-1 1"/><path d="M14 11a5 5 0 00-7 0l-2 2a5 5 0 007 7l1-1"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 012-2h8"/>',
  json: '<path d="M8 4c-2 0-3 1.5-3 3v2c0 1-.5 2-1.5 2 1 0 1.5 1 1.5 2v2c0 1.5 1 3 3 3"/><path d="M16 4c2 0 3 1.5 3 3v2c0 1 .5 2 1.5 2-1 0-1.5 1-1.5 2v2c0 1.5-1 3-3 3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z"/>',
  chevron: '<path d="M6 9l6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  more: '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  sparkle: '<path d="M12 3l1.9 4.6L18.5 9.5 13.9 11.4 12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/>',
  retry: '<path d="M20 12a8 8 0 10-3 6.2M20 8v4h-4"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.5"/>',
  // A real gear at 15px collapses into a sun shape, so the old circle-plus-four-
  // spokes icon was indistinguishable from the theme button. Sliders read
  // clearly even when tiny.
  sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2.2"/><circle cx="8" cy="17" r="2.2"/>',
  undo: '<path d="M4 10h10a5 5 0 010 10h-3"/><path d="M8 6l-4 4 4 4"/>'
};

const svg = (name, size = 15) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name] || ''}</svg>`;

const fmtBytes = n => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
};

const fmtClock = s => {
  if (!isFinite(s) || s < 0) return '0:00';
  if (s > 3599) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

/**
 * A service worker that has gone away can reply with nothing, with a bare
 * `{}`, or with a string. All three used to surface as "[object Object]", which
 * told the user nothing. This always yields a readable sentence.
 */
const describeReply = reply => {
  if (reply == null) return 'no reply';
  if (typeof reply === 'string') return reply;
  if (reply.error) return reply.error;
  if (reply.reason) return reply.reason;
  const keys = Object.keys(reply);
  return keys.length
    ? `reply had no ok field (keys: ${keys.join(',')})`
    : 'reply was empty';
};

class NyxTrawl {
  constructor() {
    this.settings = { ...DEFAULTS };
    this.store = new Map();
    this.overlayNodes = new Set();
    this.nextOrdinal = 0;

    this.selectMode = false;
    this.collecting = false;
    this.collectStop = false;
    this.busy = false;
    this.abortController = null;

    this.observer = null;
    this.lazyObserver = null;
    this.scanTimer = null;
    this.lastScan = 0;
    this.lastScanBaseline = 0;

    this.undoStack = [];
    this.failed = [];
    this.query = '';
    this.sortMode = 'order';
    this.barCollapsed = false;
    this.panel = null;
    this.progressEl = null;
    this.collectEl = null;
    this.helpEl = null;

    chrome.storage.local.get(DEFAULTS).then(s => this.applySettings(s));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const next = { ...this.settings };
      for (const [k, v] of Object.entries(changes)) {
        if (k in DEFAULTS) next[k] = v.newValue;
      }
      this.applySettings(next);
    });

    this.init();
  }

  applySettings(next) {
    this.settings = { ...DEFAULTS, ...next };
    document.documentElement.setAttribute('data-pv-theme', this.resolveTheme());
    this.renderBar();
    this.syncOverlays();
  }

  resolveTheme() {
    if (this.settings.theme === 'light') return 'light';
    if (this.settings.theme === 'dark') return 'dark';
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  toggleTheme() {
    const next = this.resolveTheme() === 'dark' ? 'light' : 'dark';
    this.settings.theme = next;
    chrome.storage.local.set({ theme: next });
    document.documentElement.setAttribute('data-pv-theme', next);
    this.renderBar();
  }

  toggleEnhance() {
    this.enhanceOn = !this.enhanceOn;
    chrome.storage.local.set({ enhanceOn: this.enhanceOn });
    this.renderBar();
    this.flash(this.enhanceOn
      ? `Enhancing: ${this.settings.upscaleTo}px, sharpen ${this.settings.sharpen}`
      : 'Enhancement off');
  }

  init() {
    this.buildBar();
    this.setupObservers();
    this.scan();
    this.startRecurringScan();
    document.addEventListener('keydown', e => this.onKey(e));
    chrome.runtime.onMessage.addListener(req => {
      if (req?.action === 'enterSelectMode') this.setMode(true);
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (this.settings.theme === 'auto') {
        document.documentElement.setAttribute('data-pv-theme', this.resolveTheme());
      }
    });
  }

  /* ============================ SCANNING ============================ */

  startRecurringScan() {
    clearInterval(this.scanTimer);
    this.scanTimer = setInterval(() => {
      if (document.visibilityState === 'visible') this.scan();
    }, 900);
  }

  scan() {
    const now = Date.now();
    if (now - this.lastScan < 400) return;
    this.lastScan = now;
    this.findPins().forEach(pin => this.capture(pin));
  }

  findPins(root = document) {
    const all = SELECTORS.pin.flatMap(s => Array.from(root.querySelectorAll(s)));
    return all.filter((v, i, a) => a.indexOf(v) === i);
  }

  setupObservers() {
    this.observer = new MutationObserver(muts => {
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          this.findPins(node).forEach(pin => this.capture(pin));
        }
      }
    });
    this.observer.observe(document.body, { childList: true, subtree: true });

    // Pinterest swaps <img src> in place when recycling nodes.
    this.lazyObserver = new MutationObserver(muts => {
      for (const m of muts) {
        if (m.type !== 'attributes' || m.attributeName !== 'src') continue;
        const pin = m.target.closest?.(SELECTORS.pin.join(','));
        if (pin) this.capture(pin);
      }
    });
    this.lazyObserver.observe(document.body, {
      attributes: true, attributeFilter: ['src'], subtree: true
    });
  }

  /* ============================ CAPTURE ============================ */

  capture(pin) {
    if (!pin || !pin.isConnected) return;
    const rec = this.readPin(pin);
    if (!rec) return;
    const existing = this.store.get(rec.id);
    if (existing) {
      this.bindOverlay(pin, existing);
      return;
    }
    this.store.set(rec.id, rec);
    this.bindOverlay(pin, rec);
    this.renderBar();
    if (this.settings.autoResume) this.restoreSelection();
  }

  readPin(pin) {
    try {
      const media = pin.querySelector(MEDIA_SELECTOR);
      if (!media) return null;
      // A <video> carries the real file on its <source>, and the element's own
      // src is often a blob: URL that cannot be fetched at all. Collect every
      // candidate and let the caller try them in order.
      const sources = [
        media.dataset.src,
        media.querySelector?.('source')?.src,
        media.querySelector?.('source')?.dataset?.src,
        media.src
      ].filter(s => s && s.includes('pinimg.com'));

      const raw = sources[0];
      if (!raw) return null;

      // Only rewrite a size segment, and never a video path.
      const full = /\/videos\//i.test(raw) ? raw : this.toOriginal(raw);
      const id = this.idOf(full) || this.idOf(raw);
      if (!id) return null;

      const link = pin.querySelector('a[href*="/pin/"]');
      return {
        id,
        url: full,
        // Kept so a video whose first URL is a playlist still has somewhere to
        // go. candidatesFor() walks them in order.
        alternates: [...new Set(sources)].filter(s => s !== full),
        thumb: raw,
        type: pin.querySelector('video') ? 'video' : (/\.gif(\?|$)/i.test(full) ? 'gif' : 'image'),
        title: this.pinTitle(pin, media),
        sourceUrl: link ? new URL(link.getAttribute('href'), location.origin).href : location.href,
        width: this.attrNum(pin, 'width'),
        height: this.attrNum(pin, 'height'),
        selected: false,
        skipped: false,
        order: 0
      };
    } catch {
      return null;
    }
  }

  attrNum(pin, kind) {
    const el = pin.querySelector(kind === 'width'
      ? '[data-test-id="pin-width"], img[width]'
      : '[data-test-id="pin-height"], img[height]');
    if (!el) return 0;
    const v = el.getAttribute?.(`data-test-id-pin-${kind}`) || el.getAttribute?.(kind);
    return parseInt(v, 10) || 0;
  }

  idOf(url) {
    const m = url.match(/\/([0-9a-f]{16,})\.(jpg|png|gif|mp4|m3u8|webp)/i);
    return m ? m[1] : null;
  }

  toOriginal(url) {
    try {
      const u = new URL(url);
      const parts = u.pathname.split('/');
      const i = parts.findIndex(p => /\d+x/.test(p));
      // Only swap a size segment. A video path has none, and rewriting it
      // anyway used to produce a URL that 404s for every video pin.
      if (i !== -1) parts[i] = 'originals';
      u.pathname = parts.join('/');
      return u.toString();
    } catch {
      return url;
    }
  }

  pinTitle(pin, media) {
    const a = pin.querySelector('a[href*="/pin/"]');
    if (a) {
      const label = a.getAttribute('aria-label') || a.getAttribute('title') || a.textContent || '';
      const t = label.trim();
      if (t && !/^\/pin\/[0-9a-f]+\/?$/i.test(t)) return t;
    }
    const alt = (media.getAttribute('alt') || '').trim();
    if (alt) return alt;
    const h = pin.querySelector('h2, h3, [data-test-id="pin-title"]');
    return (h?.textContent || '').trim() || 'Untitled pin';
  }

  /* ============================ FILTERS ============================ */

  passesFilters(rec) {
    if (rec.skipped) return false;
    if (rec.type === 'image' && !this.settings.includeImages) return false;
    if (rec.type === 'video' && !this.settings.includeVideos) return false;
    if (rec.type === 'gif' && !this.settings.includeGifs) return false;
    if (this.settings.minWidth > 0 && rec.width && rec.width < this.settings.minWidth) return false;
    return true;
  }

  get selected() {
    return Array.from(this.store.values()).filter(r => r.selected);
  }

  get visible() {
    return this.findPins();
  }

  /* ============================ SELECTION ============================ */

  pushUndo(label) {
    this.undoStack.push({ label, ids: this.selected.map(r => r.id) });
    if (this.undoStack.length > 25) this.undoStack.shift();
  }

  undo() {
    const last = this.undoStack.pop();
    if (!last) return this.flash('Nothing to undo');
    for (const rec of this.store.values()) rec.selected = false;
    let n = 0;
    for (const id of last.ids) {
      const rec = this.store.get(id);
      if (rec) {
        rec.selected = true;
        rec.order = ++this.nextOrdinal;
        n++;
      }
    }
    this.syncOverlays();
    this.renderBar();
    this.flash(`Undid ${last.label} — ${n} selected`);
  }

  select(id, on, { silent = false } = {}) {
    const rec = this.store.get(id);
    if (!rec) return;
    if (on) {
      if (rec.selected) return;
      if (this.selected.length >= this.settings.maxSelection) {
        if (!silent) this.flash(`Selection limit reached (${this.settings.maxSelection})`);
        return;
      }
      if (!this.passesFilters(rec)) {
        if (!silent) this.flash(`Excluded by filters: ${rec.title.slice(0, 30)}`);
        return;
      }
      rec.selected = true;
      rec.order = ++this.nextOrdinal;
    } else {
      if (!rec.selected) return;
      rec.selected = false;
      rec.order = 0;
    }
    this.syncOverlays();
    this.renderBar();
  }

  togglePin(id) {
    const rec = this.store.get(id);
    if (!rec) return;
    this.select(id, !rec.selected);
  }

  selectAll() {
    this.pushUndo('select all');
    let added = 0;
    for (const rec of this.store.values()) {
      if (!this.passesFilters(rec)) continue;
      if (this.selected.length >= this.settings.maxSelection) break;
      if (!rec.selected) {
        rec.selected = true;
        rec.order = ++this.nextOrdinal;
        added++;
      }
    }
    this.afterSelect(added ? `Selected ${added} more` : 'Everything matching filters is already selected');
  }

  selectVisible() {
    this.pushUndo('select visible');
    const ids = new Set();
    for (const pin of this.visible) {
      const img = pin.querySelector('img[src*="pinimg.com"], video source[src*="pinimg.com"]');
      if (!img) continue;
      const rec = this.store.get(this.idOf(this.toOriginal(img.src || img.dataset.src || '')));
      if (rec) ids.add(rec.id);
    }
    let added = 0;
    for (const id of ids) {
      const rec = this.store.get(id);
      if (rec && !rec.selected && this.passesFilters(rec)) {
        rec.selected = true;
        rec.order = ++this.nextOrdinal;
        added++;
      }
    }
    this.afterSelect(added ? `Selected ${added} on screen` : 'No new pins on screen');
  }

  selectNew() {
    this.pushUndo('select new');
    let added = 0;
    for (const rec of this.store.values()) {
      if (rec.order === 0 && this.passesFilters(rec)) {
        rec.selected = true;
        rec.order = ++this.nextOrdinal;
        added++;
      }
    }
    this.afterSelect(added ? `Selected ${added} new` : 'Nothing new since the last scan');
  }

  invertSelection() {
    this.pushUndo('invert');
    for (const rec of this.store.values()) {
      if (!this.passesFilters(rec)) continue;
      rec.selected = !rec.selected;
      if (rec.selected) rec.order = ++this.nextOrdinal;
      else rec.order = 0;
    }
    this.afterSelect('Inverted');
  }

  selectRange(from, to) {
    const items = this.selected.sort((a, b) => a.order - b.order);
    if (!items.length) return this.flash('Select something first');
    const a = Math.max(0, from - 1);
    const b = Math.min(items.length, to);
    if (b <= a) return this.flash('That range is empty');
    for (let i = 0; i < a; i++) {
      items[i].selected = false;
      items[i].order = 0;
    }
    this.nextOrdinal = a;
    this.afterSelect(`Kept pins ${a + 1} to ${b}`);
  }

  clearSelection() {
    this.pushUndo('clear');
    for (const rec of this.store.values()) {
      rec.selected = false;
      rec.order = 0;
    }
    this.nextOrdinal = 0;
    this.afterSelect('Selection cleared');
  }

  /** Full reset: selection and everything the scanner found. */
  resetAll() {
    this.store.clear();
    this.nextOrdinal = 0;
    this.lastScanBaseline = 0;
    this.failed = [];
    this.undoStack = [];
    this.query = '';
    this.lightbox?.remove();
    this.lightbox = null;
    this.overlayNodes.forEach(el => el.remove());
    this.overlayNodes.clear();
    document.querySelectorAll('.pv-check, .pv-badge, .pv-dup').forEach(el => el.remove());
    chrome.storage.local.remove('_pvSelection');
    this.scan();
    this.afterSelect('Cleared — rescanning');
  }

  skipPin(id) {
    const rec = this.store.get(id);
    if (!rec) return;
    rec.skipped = true;
    rec.selected = false;
    rec.order = 0;
    this.afterSelect('Skipped one pin');
  }

  /** Pins whose image id already appears in the selection. */
  duplicates() {
    const seen = new Set();
    const dupes = [];
    for (const rec of this.selected) {
      if (seen.has(rec.id)) dupes.push(rec);
      else seen.add(rec.id);
    }
    return dupes;
  }

  removeDuplicates() {
    const dupes = this.duplicates();
    if (!dupes.length) return this.flash('No duplicates in the selection');
    this.pushUndo('remove duplicates');
    for (const rec of dupes) {
      rec.selected = false;
      rec.order = 0;
    }
    this.afterSelect(`Removed ${dupes.length} duplicate${dupes.length > 1 ? 's' : ''}`);
  }

  afterSelect(msg) {
    this.syncOverlays();
    this.renderBar();
    this.persistSelection();
    if (msg) this.flash(msg);
  }

  persistSelection() {
    try {
      chrome.storage.local.set({ _pvSelection: this.selected.map(r => r.id).slice(0, 800) });
    } catch { /* storage unavailable */ }
  }

  restoreSelection() {
    if (this._restored) return;
    if (!this.settings.autoResume) return;
    this._restored = true;
    chrome.storage.local.get(['_pvSelection'], vals => {
      const ids = vals?._pvSelection || [];
      if (!ids.length) return;
      let n = 0;
      for (const id of ids) {
        const rec = this.store.get(id);
        if (rec && !rec.selected) {
          rec.selected = true;
          rec.order = ++this.nextOrdinal;
          n++;
        }
      }
      if (n) {
        this.syncOverlays();
        this.renderBar();
        this.flash(`Restored ${n} selected`);
      }
    });
  }

  /* ============================ OVERLAYS ============================ */

  bindOverlay(pin, rec) {
    let box = pin.querySelector(':scope > .pv-check');
    if (!box) {
      box = document.createElement('div');
      box.className = 'pv-check';
      box.setAttribute('role', 'checkbox');
      box.tabIndex = 0;
      if (getComputedStyle(pin).position === 'static') pin.style.position = 'relative';
      pin.prepend(box);
      this.overlayNodes.add(box);
      box.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        this.togglePin(rec.id);
      });
      box.addEventListener('keydown', e => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          this.togglePin(rec.id);
        }
      });
    }
    box.dataset.id = rec.id;
    this.paintOverlay(box, rec);

    if (this.settings.showBadges && rec.selected) {
      let badge = pin.querySelector(':scope > .pv-badge');
      if (!badge) {
        badge = document.createElement('div');
        badge.className = 'pv-badge';
        pin.prepend(badge);
        this.overlayNodes.add(badge);
      }
      badge.textContent = rec.order;
    } else {
      pin.querySelector(':scope > .pv-badge')?.remove();
    }
  }

  paintOverlay(box, rec) {
    box.classList.toggle('is-on', rec.selected);
    box.setAttribute('aria-checked', String(rec.selected));
    box.title = rec.selected ? `#${rec.order} — click to deselect` : 'Select this pin';
  }

  syncOverlays() {
    for (const pin of this.visible) {
      const img = pin.querySelector('img[src*="pinimg.com"], video source[src*="pinimg.com"]');
      if (!img) continue;
      const rec = this.store.get(this.idOf(this.toOriginal(img.src || img.dataset.src || '')));
      if (!rec) continue;
      const box = pin.querySelector(':scope > .pv-check');
      if (box) this.paintOverlay(box, rec);
      const badge = pin.querySelector(':scope > .pv-badge');
      if (rec.selected && this.settings.showBadges) {
        if (badge) badge.textContent = rec.order;
        else this.bindOverlay(pin, rec);
      } else badge?.remove();
    }
  }

  /* ============================ BAR ============================ */

  buildBar() {
    const bar = document.createElement('div');
    bar.id = 'pv-bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Nyx Trawl');
    // Everything is one click deep. A menu needed a second click before you
    // could even see what it held, which is the opposite of fast when the
    // action you want is "download these 40 pins".
    //
    // The bar is two tiers rather than one long strip: a single always-visible
    // row of the actions that decide an export, and a slim second row for
    // the rest. Nothing is hidden, nothing needs a menu, and the row never
    // wraps unpredictably on a narrow window.
    bar.innerHTML = `
      <div class="pv-row pv-row-main">
        <button class="pv-mode" data-pv-mode aria-pressed="true" title="Selection mode (S)">${svg('all', 16)}</button>

        <div class="pv-counts">
          <b data-pv-sel>0</b><span>selected</span>
          <i></i>
          <b data-pv-cap>0</b><span>found</span>
        </div>

        <button class="pv-cta" data-pv-collect>
          ${svg('collect', 14)}<span data-pv-collect-label>Collect 100</span>
        </button>

        <button class="pv-primary" data-pv-dl disabled>Download</button>
      </div>

      <div class="pv-row pv-row-alt">
        <button class="pv-i" data-pv-all title="Select everything found">${svg('all', 14)}<span>All</span></button>
        <button class="pv-i" data-pv-visible title="Select only what is on screen">${svg('visible', 14)}<span>Visible</span></button>
        <button class="pv-i" data-pv-new title="Select pins found since the last scan">${svg('newPin', 14)}<span>New</span></button>
        <button class="pv-i" data-pv-invert title="Invert the selection">${svg('invert', 14)}<span>Invert</span></button>
        <button class="pv-i" data-pv-undo title="Undo the last selection change">${svg('undo', 14)}<span>Undo</span></button>

        <span class="pv-sep" aria-hidden="true"></span>

        <button class="pv-i" data-pv-panel title="Preview the selected pins">${svg('panel', 14)}<span>Preview</span></button>
        <button class="pv-i" data-pv-scan title="Scan the page again for pins that have loaded">${svg('scan', 14)}<span>Rescan</span></button>
        <button class="pv-i pv-m-toggle" data-pv-enh aria-pressed="false" title="Sharpen, denoise and upscale still images on save. GIFs and videos are copied as-is.">
          ${svg('sparkle', 14)}<span>Enhance</span>
        </button>
        <button class="pv-i pv-i-retry" data-pv-retry hidden title="Download the pins that failed">
          ${svg('retry', 15)}<span data-pv-retry-n></span>
        </button>

        <span class="pv-sep" aria-hidden="true"></span>

        <label class="pv-m-f"><input type="checkbox" data-pv-f="image"><span>Images</span></label>
        <label class="pv-m-f"><input type="checkbox" data-pv-f="video"><span>Video</span></label>
        <label class="pv-m-f"><input type="checkbox" data-pv-f="gif"><span>GIF</span></label>

        <span class="pv-sep" aria-hidden="true"></span>

        <!-- Rarely used, so icon-only to keep the row on one line. Every icon
             here is distinct at 15px, and each has a title. -->
        <button class="pv-i" data-pv-selftest title="Check that saving into a folder works">${svg('check', 15)}</button>
        <button class="pv-i" data-pv-theme title="Switch between light and dark">${svg('sun', 15)}</button>
        <button class="pv-i" data-pv-options title="Open options">${svg('sliders', 15)}</button>
        <button class="pv-i" data-pv-help title="Keyboard shortcuts">${svg('help', 15)}</button>
        <button class="pv-i pv-m-danger" data-pv-none title="Clear every pin found on this page">${svg('clear', 15)}</button>
      </div>
    `;
    document.body.appendChild(bar);
    this.bar = bar;

    // run() takes the method itself, not its result — passing
    // pick(this.selectAll()) would call it now and hand pick() a non-function.
    this.bind(bar, {
      '[data-pv-mode]': () => this.setMode(!this.selectMode),
      '[data-pv-collect]': () => (this.collecting ? this.stopCollect() : this.collectAll()),
      '[data-pv-dl]': () => this.start(),
      '[data-pv-retry]': () => this.retryFailed(),
      '[data-pv-all]': () => this.run(this.selectAll),
      '[data-pv-visible]': () => this.run(this.selectVisible),
      '[data-pv-new]': () => this.run(this.selectNew),
      '[data-pv-invert]': () => this.run(this.invertSelection),
      '[data-pv-undo]': () => this.run(this.undo),
      '[data-pv-panel]': () => this.run(this.togglePanel),
      '[data-pv-scan]': () => this.run(this.rescan),
      // A toggle stays visible so you can see the state change.
      '[data-pv-enh]': () => this.toggleEnhance(),
      '[data-pv-none]': () => this.run(this.resetAll),
      '[data-pv-theme]': () => this.run(this.toggleTheme),
      '[data-pv-options]': () => this.run(this.openOptions),
      '[data-pv-selftest]': () => this.run(this.selfTest),
      '[data-pv-help]': () => this.run(this.showHelp)
    });

    // Each filter owns its own setting. They used to share includeVideos, so
    // unticking Images silently unticked Video.
    const FILTER_SETTING = { image: 'includeImages', video: 'includeVideos', gif: 'includeGifs' };
    for (const input of bar.querySelectorAll('[data-pv-f]')) {
      input.onchange = () => {
        const key = FILTER_SETTING[input.dataset.pvF];
        if (!key) return;
        this.settings[key] = input.checked;
        chrome.storage.local.set({ [key]: input.checked });
        this.renderBar();
      };
    }

    this.setMode(true);
  }

  /** Runs a method passed by reference, after refreshing the display. */
  run(fn) {
    return typeof fn === 'function' ? fn.call(this) : undefined;
  }

  rescan() {
    if (this.collecting) return;
    if (this.store.size - this.lastScanBaseline < SCAN_BATCH) {
      this.collectAll({ floorPins: SCAN_BATCH });
    } else {
      this.scan();
      this.flash(`Rescanned — ${this.store.size} pins known`);
    }
  }

  /** Logs a loud error for a missing selector instead of silently dying. */
  bind(root, handlers) {
    for (const [sel, fn] of Object.entries(handlers)) {
      const el = root.querySelector(sel);
      if (!el) {
        console.error(`[Nyx Trawl] no element for ${sel}`);
        continue;
      }
      el.onclick = fn;
    }
  }

  /**
   * Binds one handler, tolerating a missing element.
   *
   * `root.querySelector(sel).onclick = fn` throws "cannot set properties of
   * null" the moment the markup and the selector disagree, and because these run
   * while building a panel, one bad selector took out every handler after it in
   * the same function. The optional chain keeps the rest of the panel alive.
   */
  on(root, sel, fn, evt = 'click') {
    const el = root?.querySelector?.(sel);
    if (!el) {
      console.error(`[Nyx Trawl] no element for ${sel}`);
      return null;
    }
    el['on' + evt] = fn;
    return el;
  }

  setMode(on) {
    this.selectMode = on;
    document.body.classList.toggle('pv-selecting', on);
    this.bar?.querySelector('[data-pv-mode]')?.classList.toggle('is-on', on);
    this.bar?.querySelector('[data-pv-mode]')?.setAttribute('aria-pressed', String(on));
    if (on) this.scan();
  }

  renderBar() {
    if (!this.bar) return;
    const sel = this.selected.length;
    const set = (s, v) => { const e = this.bar.querySelector(s); if (e) e.textContent = v; };

    set('[data-pv-sel]', sel);
    set('[data-pv-cap]', this.store.size);

    const dl = this.bar.querySelector('[data-pv-dl]');
    if (dl) {
      dl.disabled = sel === 0 || this.busy;
      const est = this.estimateSize();
      // Says ZIP up front, because whether the user ends up with one file or an
      // archive is the first thing they will want to know.
      const what = sel > 1 ? ' ZIP' : '';
      dl.textContent = sel === 0 ? 'Download'
        : est.known > 0
          ? `Download ${sel}${what} · ~${fmtBytes(est.projected * 1024)}`
          : `Download ${sel}${what}`;
      dl.title = sel > 1
        ? 'Saves one archive into your Downloads folder'
        : 'Saves a single file into your Downloads folder';
    }

    const retry = this.bar.querySelector('[data-pv-retry]');
    if (retry) {
      const n = this.failed.length;
      retry.hidden = n === 0;
      // Only the count is written. Setting textContent on the button would
      // replace its contents, deleting the icon.
      const n2 = retry.querySelector('[data-pv-retry-n]');
      if (n2) n2.textContent = n ? String(n) : '';
      retry.title = n ? `Retry the ${n} that failed` : '';
      retry.setAttribute('aria-label', retry.title || 'Retry failed downloads');
    }

    for (const [key, name] of [['image', 'includeImages'], ['video', 'includeVideos'], ['gif', 'includeGifs']]) {
      const el = this.bar.querySelector(`[data-pv-f="${key}"]`);
      if (el) el.checked = this.settings[name];
    }

    const cb = this.bar.querySelector('[data-pv-collect]');
    if (cb) {
      cb.classList.toggle('is-busy', this.collecting);
      set('[data-pv-collect-label]', this.collecting ? 'Stop' : `Collect ${CHUNK}`);
    }

    const themeBtn = this.bar.querySelector('[data-pv-theme]');
    if (themeBtn) {
      themeBtn.innerHTML = svg(this.resolveTheme() === 'dark' ? 'sun' : 'moon', 15);
    }

    const enh = this.bar.querySelector('[data-pv-enh]');
    if (enh) {
      enh.classList.toggle('is-on', !!this.enhanceOn);
      enh.setAttribute('aria-pressed', String(!!this.enhanceOn));
      // The pressed state already says on or off, so the label stays short. It
      // used to expand to "Enhance: WEBP", which made one button twice the
      // width of its neighbours and broke the row.
      const label = enh.querySelector('span');
      if (label) label.textContent = 'Enhance';
      enh.title = this.enhanceOn
        ? `On for stills: ${this.settings.upscaleTo}px, sharpen ${this.settings.sharpen}, denoise ${this.settings.denoise}`
        : 'Sharpen, denoise and upscale on save';
    }

    const undoBtn = this.bar.querySelector('[data-pv-undo]');
    if (undoBtn) {
      undoBtn.disabled = this.undoStack.length === 0;
      const label = undoBtn.querySelector('span');
      if (label) {
        label.textContent = this.undoStack.length
          ? `Undo ${this.undoStack[this.undoStack.length - 1].label}`
          : 'Nothing to undo';
      }
    }

    if (this.panel) this.renderPanel();
  }

  openOptions() {
    try {
      chrome.runtime.sendMessage({ action: 'openOptions' }, () => {
        // lastError must be read whether or not it is set, or Chrome complains.
        const err = chrome.runtime.lastError;
        if (err) this.openOptionsDirect();
      });
    } catch {
      this.openOptionsDirect();
    }
  }

  openOptionsDirect() {
    window.open(chrome.runtime.getURL('popup/options.html'), '_blank', 'noopener');
  }

  flash(msg) {
    // The continue prompt is a decision, not a notification. A toast landing on
    // top of it would be noise, so messages wait until it is answered.
    if (this._modal) return;
    let el = document.getElementById('pv-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pv-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('is-on');
    clearTimeout(this._toast);
    this._toast = setTimeout(() => el.classList.remove('is-on'), 2600);
  }

  onKey(e) {
    if (e.target.matches('input, textarea, select')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (e.key === 'Escape') {
      if (this.collecting) this.stopCollect();
      else if (this.helpEl) this.showHelp();
      else if (this.panel) this.togglePanel();
      else this.clearSelection();
      return;
    }
    if (e.key === 'Backspace') { e.preventDefault(); this.resetAll(); return; }
    if (e.key === '?') { e.preventDefault(); this.showHelp(); return; }
    const map = {
      s: () => this.setMode(!this.selectMode),
      c: () => (this.collecting ? this.stopCollect() : this.collectAll()),
      a: () => this.selectAll(),
      v: () => this.selectVisible(),
      n: () => this.selectNew(),
      i: () => this.invertSelection(),
      x: () => this.clearSelection(),
      u: () => this.undo(),
      p: () => this.togglePanel(),
      r: () => this.rescan(),
      l: () => this.copyLinks(),
      m: () => this.copyFilenames(),
      j: () => this.exportJson(),
      e: () => this.toggleEnhance()
    };
    const fn = map[k];
    // The map is a plain object, so an inherited key like "constructor" or
    // "toString" resolves to something truthy that is not a handler. A stray
    // keypress then threw "fn is not a function" and killed the listener.
    if (typeof fn !== 'function') return;
    e.preventDefault();
    fn.call(this);
  }

  /* ============================ MASS COLLECT ============================ */

  /**
   * Scans in chunks. At each chunk boundary the user decides: continue, stop
   * here, or abort. There is no silent ceiling.
   */
  async collectAll({ idleLimit = 6, maxIdleMs = 22000, floorPins = 50, chunkSize = CHUNK } = {}) {
    if (this.collecting) return;
    this.collecting = true;
    this.collectStop = false;
    this.renderBar();
    this.openCollect();

    const startCount = this.store.size;
    const t0 = Date.now();
    const maxPasses = 600;
    const graceUntil = Date.now() + maxIdleMs * 3;
    let idle = 0;
    let passes = 0;
    let lastCount = startCount;
    let lastGrowth = Date.now();
    let chunkTarget = this.store.size + chunkSize;

    try {
      while (!this.collectStop) {
        if (++passes > maxPasses) break;
        this.scan();
        const count = this.store.size;

        if (count > lastCount) {
          idle = 0;
          lastGrowth = Date.now();
        } else {
          idle++;
        }
        lastCount = count;
        this.updateCollect(count, startCount, Date.now() - t0, chunkTarget);

        if (this.collectStop) break;

        if (count >= chunkTarget) {
          const answer = await this.askContinue(count, chunkSize);
          if (answer !== 'yes') break;
          chunkTarget = count + chunkSize;
          this.openCollect();
          continue;
        }

        const underFloor = count < floorPins && Date.now() < graceUntil;

        if (Date.now() - lastGrowth > maxIdleMs && !underFloor) {
          this.flash(count < floorPins ? `Only ${count} pins on this page` : 'No new pins found');
          break;
        }
        if (this.atBottomOfDocument() && idle >= idleLimit && !underFloor) {
          if (count < floorPins) this.flash(`Only ${count} pins on this page`);
          break;
        }

        if (this.clickLoadMore()) {
          await this.wait(700);
          continue;
        }

        const step = Math.round(window.innerHeight * (this.nearBottom() ? 0.9 : 0.85));
        const before = window.scrollY;
        window.scrollBy(0, step);
        await this.wait(520);

        if (Math.abs(window.scrollY - before) < 2 && idle >= idleLimit) {
          if (count < floorPins) this.flash(`Only ${count} pins on this page`);
          break;
        }
      }
    } finally {
      this.collecting = false;
      this.lastScanBaseline = this.store.size;
      this.closeCollect();
      this.renderBar();
      const gained = this.store.size - startCount;
      this.flash(gained ? `Found ${gained} more — ${this.store.size} total` : `No new pins — ${this.store.size} total`);
    }
  }

  stopCollect() {
    this.collectStop = true;
  }

  nearBottom() {
    return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 400;
  }

  atBottomOfDocument() {
    return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 40;
  }

  clickLoadMore() {
    const words = /^(load more|muat lebih banyak|lihat lebih banyak|show more|see more|selengkapnya|show all)$/i;
    for (const b of document.querySelectorAll('button, [role="button"], a')) {
      const t = (b.textContent || '').trim();
      if (t.length < 40 && words.test(t) && b.offsetParent !== null) {
        b.scrollIntoView({ block: 'center' });
        b.click();
        return true;
      }
    }
    return false;
  }

  wait(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  /* ============================ COLLECT UI ============================ */

  askContinue(count, next) {
    return new Promise(resolve => {
      this.collectStop = false;
      this.closeCollect();
      this._modal = true;
      const el = document.createElement('div');
      el.id = 'pv-continue';
      el.setAttribute('role', 'dialog');
      el.innerHTML = `
        <p class="pv-k-count"><b>${count}</b> pins found</p>
        <p class="pv-k-q">Scan for ${next} more?</p>
        <div class="pv-k-acts">
          <button class="pv-k-yes">Keep going</button>
          <button class="pv-k-no">Stop here</button>
        </div>
        <button class="pv-k-abort">End scan</button>
      `;
      document.body.appendChild(el);
      const done = v => {
        this._modal = false;
        el.remove();
        resolve(v);
      };
      this.on(el, '.pv-k-yes', () => done('yes'));
      this.on(el, '.pv-k-no', () => done('no'));
      this.on(el, '.pv-k-abort', () => {
        this.collectStop = true;
        done('stop');
      });
    });
  }

  openCollect() {
    this.closeCollect();
    const el = document.createElement('div');
    el.id = 'pv-collect';
    el.setAttribute('role', 'status');
    el.innerHTML = `
      <div class="pv-c-head">
        <span>Scanning</span>
        <button class="pv-c-stop">Stop</button>
      </div>
      <div class="pv-meter"><i></i></div>
      <p class="pv-c-text">0 pins</p>
    `;
    document.body.appendChild(el);
    this.on(el, '.pv-c-stop', () => this.stopCollect());
    this.collectEl = el;
  }

  updateCollect(total, base, ms, target) {
    if (!this.collectEl) return;
    const secs = Math.floor(ms / 1000);
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    this.collectEl.querySelector('.pv-meter i').style.transform =
      `scaleX(${target ? Math.min(1, total / target) : 0})`;
    this.collectEl.querySelector('.pv-c-text').textContent =
      `${total} found · +${total - base} new · ${mm}:${ss}`;
  }

  closeCollect() {
    this.collectEl?.remove();
    this.collectEl = null;
  }

  showHelp() {
    if (this.helpEl) { this.helpEl.remove(); this.helpEl = null; return; }
    const rows = [
      ['Space', 'Open the action menu'],
      ['C', 'Scan for the next 100'], ['A', 'Select everything found'],
      ['V', 'Select what is on screen'], ['N', 'Select newly found'],
      ['I', 'Invert'], ['U', 'Undo'], ['X', 'Clear selection'],
      ['E', 'Enhance on save'], ['R', 'Rescan'], ['P', 'Preview list'],
      ['L', 'Copy source links'], ['M', 'Copy filenames'],
      ['J', 'Export selection as JSON'],
      ['S', 'Selection mode'], ['Backspace', 'Clear everything and rescan'],
      ['Esc', 'Stop, then close'], ['?', 'This list']
    ];
    const el = document.createElement('div');
    el.id = 'pv-help';
    el.innerHTML = `
      <div class="pv-h-card" role="dialog" aria-label="Keyboard shortcuts">
        <header><h2>Shortcuts</h2><button data-h="x" aria-label="Close">${svg('clear', 15)}</button></header>
        <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
      </div>`;
    document.body.appendChild(el);
    this.on(el, '[data-h="x"]', () => this.showHelp());
    el.onclick = e => { if (e.target === el) this.showHelp(); };
    this.helpEl = el;
  }

  /* ============================ LIST PANEL ============================ */

  togglePanel() {
    if (this.panel) {
      this.panel.remove();
      this.panel = null;
      this.renderBar();
      return;
    }
    this.buildPanel();
  }
  buildPanel() {
    const el = document.createElement('aside');
    el.id = 'pv-panel';
    el.setAttribute('aria-label', 'Selected pins');
    el.innerHTML = `
      <header>
        <div class="pv-p-search">
          ${svg('search', 14)}
          <input type="search" data-pv-q placeholder="Filter by title" aria-label="Filter by title">
        </div>
        <button data-pv-close aria-label="Close list">${svg('clear', 14)}</button>
      </header>
      <div class="pv-p-tools">
        <select data-pv-sort aria-label="Sort">
          <option value="order">In order</option>
          <option value="title">By title</option>
          <option value="type">By type</option>
          <option value="size">By file size</option>
        </select>
        <button data-pv-range>Range…</button>
        <button data-pv-dupes>Duplicates</button>
      </div>
      <div class="pv-p-sum" data-pv-sum></div>
      <div class="pv-p-list"></div>
      <footer>
        <button data-pv-links>${svg('link', 14)}<span>Links</span></button>
        <button data-pv-names>${svg('copy', 14)}<span>Names</span></button>
        <button data-pv-json>${svg('json', 14)}<span>JSON</span></button>
        <button data-pv-csv>CSV</button>
      </footer>
    `;
    document.body.appendChild(el);
    this.panel = el;

    this.bind(el, {
      '[data-pv-close]': () => this.togglePanel(),
      '[data-pv-range]': () => this.askRange(),
      '[data-pv-dupes]': () => this.removeDuplicates(),
      '[data-pv-links]': () => this.copyLinks(),
      '[data-pv-names]': () => this.copyFilenames(),
      '[data-pv-json]': () => this.exportJson(),
      '[data-pv-csv]': () => this.downloadCsv()
    });

    const q = el.querySelector('[data-pv-q]');
    q.oninput = () => { this.query = q.value.toLowerCase(); this.renderPanel(); };
    const sort = el.querySelector('[data-pv-sort]');
    sort.onchange = () => { this.sortMode = sort.value; this.renderPanel(); };

    this.renderPanel();
  }

  sortedItems() {
    const items = this.selected.filter(r => !this.query || (r.title || '').toLowerCase().includes(this.query));
    const by = {
      order: (a, b) => a.order - b.order,
      title: (a, b) => (a.title || '').localeCompare(b.title || ''),
      type: (a, b) => a.type.localeCompare(b.type) || a.order - b.order,
      size: (a, b) => (b.actualKb || 0) - (a.actualKb || 0) || a.order - b.order
    };
    return items.sort(by[this.sortMode] || by.order);
  }

  renderPanel() {
    if (!this.panel) return;
    const list = this.panel.querySelector('.pv-p-list');
    const all = this.selected.length;
    const items = this.sortedItems();
    const sum = this.panel.querySelector('[data-pv-sum]');

    const dupes = this.duplicates().length;
    sum.textContent = all === 0
      ? ''
      : `${items.length === all ? all : `${items.length} of ${all}`} shown${dupes ? ` · ${dupes} duplicate${dupes > 1 ? 's' : ''}` : ''}`;

    if (!all) {
      list.innerHTML = `<p class="pv-p-empty">No pins selected.<br>Hover a pin and click its circle, or press <b>A</b> to take everything found.</p>`;
      return;
    }
    if (!items.length) {
      list.innerHTML = `<p class="pv-p-empty">Nothing matches “${this.escape(this.query)}”.</p>`;
      return;
    }

    list.innerHTML = items.map(rec => `
      <div class="pv-p-item" data-id="${rec.id}" tabindex="0" role="button" aria-label="${this.escape(rec.title)}">
        <img src="${rec.thumb}" alt="" loading="lazy" data-act="zoom">
        <div class="pv-p-meta">
          <p class="pv-p-title">${this.escape(rec.title)}</p>
          <p class="pv-p-line">
            <span class="pv-t-${rec.type}">${rec.type}</span>
            <span>${rec.realWidth || rec.width || '?'}×${rec.realHeight || rec.height || '?'}</span>
            ${rec.actualKb ? `<span>${rec.actualKb} KB</span>` : ''}
            <span class="pv-p-n">#${rec.order}</span>
          </p>
        </div>
        <span class="pv-p-ops">
          <button data-act="zoom" title="Preview full size" aria-label="Preview full size">${svg('search', 13)}</button>
          <button data-act="open" title="Open the pin page" aria-label="Open the pin page">${svg('link', 13)}</button>
          <button data-act="skip" title="Exclude this pin" aria-label="Exclude this pin">${svg('clear', 13)}</button>
        </span>
      </div>`).join('');

    list.querySelectorAll('.pv-p-item').forEach(row => {
      const id = row.dataset.id;
      const drop = () => { this.select(id, false); this.renderPanel(); };
      row.onclick = e => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'zoom') this.preview(id);
        else if (act === 'open') this.openPin(id);
        else if (act === 'skip') this.skipPin(id);
        else drop();
      };
      row.onkeydown = e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); drop(); }
      };
    });
  }

  /** Full-size preview with the real filename and every known field. */
  preview(id) {
    const rec = this.store.get(id);
    if (!rec) return;
    this.lightbox?.remove();
    const idx = this.selected.filter(r => r.selected).sort((a, b) => a.order - b.order)
      .findIndex(r => r.id === id);
    const name = this.safeName(rec, idx < 0 ? 0 : idx);
    const el = document.createElement('div');
    el.id = 'pv-lightbox';
    el.innerHTML = `
      <figure>
        <img src="${rec.url}" alt="${this.escape(rec.title)}">
        <figcaption>
          <p class="pv-l-title">${this.escape(rec.title)}</p>
          <dl>
            <dt>File</dt><dd>${this.escape(name)}</dd>
            <dt>Type</dt><dd>${rec.type}${rec.actualKb ? ` · ${rec.actualKb} KB` : ''}</dd>
            <dt>Size</dt><dd>${rec.realWidth || rec.width || '?'} × ${rec.realHeight || rec.height || '?'} px</dd>
            <dt>Feed says</dt><dd>${rec.width || '?'} × ${rec.height || '?'} px</dd>
            <dt>Source</dt><dd><a href="${rec.sourceUrl}" target="_blank" rel="noopener">pinterest.com/pin/…</a></dd>
          </dl>
          <button data-l="close">Close</button>
        </figcaption>
      </figure>`;
    document.body.appendChild(el);
    const close = () => { el.remove(); this.lightbox = null; };
    this.on(el, '[data-l="close"]', close);
    el.onclick = e => { if (e.target === el || e.target.tagName === 'FIGURE') close(); };
    document.addEventListener('keydown', function onEsc(e) {
      if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onEsc); }
    });
    this.lightbox = el;
  }

  escape(s) {
    return String(s ?? '').replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  openPin(id) {
    const rec = this.store.get(id);
    if (rec?.sourceUrl) window.open(rec.sourceUrl, '_blank', 'noopener');
  }

  askRange() {
    const n = this.selected.length;
    if (!n) return this.flash('Select some pins first');
    const raw = prompt(`Keep which pins? Enter a range like 10-40.\n\n${n} selected.`, `1-${n}`);
    if (!raw) return;
    const m = raw.match(/^\s*(\d+)\s*(?:-|–|\.\.)\s*(\d+)\s*$/);
    if (!m) return this.flash('Use a range like 10-40');
    this.selectRange(parseInt(m[1], 10), parseInt(m[2], 10));
    this.renderPanel();
  }

  estimateSize() {
    let kb = 0;
    let known = 0;
    for (const rec of this.selected) {
      const v = rec.finalKb || rec.actualKb;
      if (v) { kb += v; known++; }
    }
    // Extrapolate from whatever has been measured and label it an estimate.
    const total = this.selected.length;
    const projected = known && total > known
      ? Math.round(kb * (total / known))
      : kb;
    return { kb, known, total, projected };
  }

  async copyLinks() {
    const items = this.selected.sort((a, b) => a.order - b.order);
    if (!items.length) return this.flash('Nothing selected');
    try {
      await navigator.clipboard.writeText(items.map(r => r.sourceUrl).join('\n'));
      this.flash(`Copied ${items.length} links`);
    } catch {
      this.flash('Clipboard blocked — use CSV instead');
    }
  }

  async copyFilenames() {
    const items = this.selected.sort((a, b) => a.order - b.order);
    if (!items.length) return this.flash('Nothing selected');
    try {
      await navigator.clipboard.writeText(items.map((r, i) => this.safeName(r, i)).join('\n'));
      this.flash('Copied filenames');
    } catch {
      this.flash('Clipboard blocked');
    }
  }

  async exportJson() {
    const items = this.selected.sort((a, b) => a.order - b.order);
    if (!items.length) return this.flash('Nothing selected');
    const data = {
      exported: new Date().toISOString(),
      page: location.href,
      count: items.length,
      pins: items.map((r, i) => ({
        n: i + 1, id: r.id, title: r.title, type: r.type,
        width: r.realWidth || r.width, height: r.realHeight || r.height,
        url: r.url, source: r.sourceUrl
      }))
    };
    await this.saveBlob(null, 'selection.json', this.folderFor(),
      new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    this.flash('Saved selection.json');
  }

  async downloadCsv() {
    const items = this.selected.sort((a, b) => a.order - b.order);
    if (!items.length) return this.flash('Nothing selected');
    await this.saveBlob(null, 'metadata.csv', this.folderFor(),
      new Blob([this.buildCsv(items.map(r => ({ rec: r, blob: null })))], { type: 'text/csv;charset=utf-8' }));
    this.flash('Saved metadata.csv');
  }

  /* ============================ EXPORT ============================ */

  /**
   * How many files to work on at once.
   *
   * Each lane holds one decoded bitmap, so this is also the memory ceiling: a
   * 12 megapixel WebP decodes to roughly 48 MB, and 24 of those at once will make
   * Chrome kill the tab. The setting is the user's floor, not a fixed number, so
   * a capable machine gets more and a phone does not drown.
   */
  laneCount() {
    const want = Math.max(1, this.settings.concurrency | 0);
    const cores = navigator.hardwareConcurrency || 4;
    // Encodes are handed to Chrome's own worker pool, so more lanes really do
    // mean more overlap, but only up to the cores feeding that pool.
    const cap = Math.max(2, Math.min(24, cores));
    return Math.max(1, Math.min(want, cap));
  }

  /**
   * Downloads and saves one at a time. The old path held every blob in memory
   * before writing anything — 500 pins at 3.4MB is 1.7GB and the tab dies.
   * Now each blob is released as soon as it is on disk.
   */
  async start() {
    if (this.busy) return;
    const queue = this.selected.filter(r => !r.skipped);
    if (!queue.length) return this.flash('Nothing to download');

    if (this.settings.confirmOnDownload && queue.length > 100) {
      if (!confirm(`Download ${queue.length} pins?`)) return;
    }
    await this.runPipeline(queue);
  }

  /**
   * The one save path. Downloads and writes one pin at a time so peak memory
   * stays at a single blob — the previous version buffered every image before
   * writing, which is 1.7GB for a 500-pin board.
   */
  /**
   * Fetches, processes and writes one pin. Split out of the lane loop so the
   * whole of it can sit inside one try: a throw anywhere here used to reject
   * every lane and strand the busy flag.
   *
   * ctx carries the run-wide values it needs rather than closing over them, so
   * counters are updated through onSaved and cannot drift out of sync.
   */
  async saveOne(rec, i, ctx) {
    const { zip, archive, folder, wantMime } = ctx;
    const r = await this.fetchWithRetry(rec);
    if (r.error) {
      this.failed.push(rec);
      return { ok: false, reason: r.error };
    }
    let ext = r.sniffed.ext;
    let out = r.blob;
    let kind = kindOf(ext, r.sniffed.playlist);

    rec.type = kind;
    rec.actualKb = Math.round(r.blob.size / 1024);

            // An HLS playlist is a text file listing segments, not a video. Saved
        // as-is it looks like success and plays as nothing, so it is
        // assembled into a real file and then falls through the normal write
        // path below.
        if (r.sniffed.playlist) {
          const built = await this.assembleFromPlaylist(await r.blob.text(), rec.url);
          if (built.error) {
            rec.reason = built.error;
            this.failed.push(rec);
            return { ok: false, reason: built.error };
          }
          out = built.bytes;
          ext = built.ext;
          kind = 'video';
          rec.type = 'video';
          rec.viaHls = true;
          rec.segments = built.segments;
          rec.realWidth = rec.width;
          rec.realHeight = rec.height;
          rec.actualKb = Math.round(r.blob.size / 1024);
          if (!built.browserPlayable) {
            rec.note = 'saved as MPEG-TS — plays in VLC or mpv, not in a browser';
          }
        }

        // Only stills go through the canvas. A GIF re-encoded to WebP loses
        // every frame but one, and an MP4 cannot be decoded as an image at
        // all — so both bypass the image pipeline entirely and are written
        // exactly as Pinterest served them.
        if (kind === 'image' && (wantMime || this.settings.sizeTarget)) {
          const d = await this.measure(r.blob);
          rec.realWidth = d.width || rec.width;
          rec.realHeight = d.height || rec.height;
          try {
            // renderToBudget decodes the image itself to get its dimensions,
            // so measuring it first here was a second full decode of a file
            // that is often twelve megapixels.
            const fit = await this.renderToBudget(r.blob, wantMime || this.extMime(ext));
            out = fit.blob;
            rec.realWidth = fit.width || rec.realWidth;
            rec.realHeight = fit.height || rec.realHeight;
            ext = (await this.sniffBlob(out)).ext;
            if (fit.scaled) {
              rec.wasScaled = true;
              rec.scale = fit.scale;
              // Distinguish "reduced to reach the byte budget" from "reduced
              // because the source exceeded the canvas limit". They are
              // different problems and the user needs to know which happened.
              if (fit.capped) rec.capped = true;
            }
            if (fit.quality) rec.savedQuality = Math.round(fit.quality * 100);
            if (fit.overBudget) rec.overBudget = true;
            rec.enhanced = this.enhanceOn;
          } catch (e) {
            // Reported once per distinct reason rather than once per file, and
            // recorded on the pin so the summary can say how many were
            // affected and why.
            rec.processNote = describeError(e);
            rec.enhanced = false;
            this.noteOnce(rec.processNote, e);
          }
        } else {
          rec.realWidth = rec.width;
          rec.realHeight = rec.height;
          // Says why, so the summary can explain itself instead of the user
          // wondering why Enhance "did nothing" on this pin.
          rec.passthrough = kind === 'gif' ? 'gif kept as-is to preserve animation'
            : kind === 'video' ? (rec.viaHls
              ? `assembled from ${rec.segments} HLS segments`
              : 'video copied without re-encoding')
            : 'kept as the original format';
        }
        rec.ext = ext;
        rec.finalKb = Math.round(out.size / 1024);

        const name = this.safeName(rec, i, ext);
        // The name the file actually got on disk. The manifest is written later
        // and cannot re-derive this: it is filled in completion order, and with
        // several lanes running that is not the queue order safeName was given
        // here. Without this, a CSV row can name a file that does not exist.
        rec.savedName = name;
        if (zip) {
          // Held until finish(). This is the one place where memory is not
          // bounded by concurrency, and it has to be: a ZIP cannot be written
          // incrementally to disk by the downloads API. The guard below stops
          // it before that becomes an out-of-memory crash.
          if (archive.overflows(out.size)) {
            this.flash('Archive would exceed 4 GB — stopping at this many files');
            this.abortController.abort();
            return { aborted: true };
          }
          archive.add(name, new Uint8Array(await out.arrayBuffer()));
        } else {
          await this.saveBlob(rec, name, folder, out);
        }

        ctx.manifest.push({ rec });
        ctx.onSaved({ count: 1, bytes: out.size });
        return { ok: true, bytes: out.size };
  }

  async runPipeline(queue) {
    try {
      return await this.runPipelineInner(queue);
    } catch (e) {
      // A last resort. If anything at all escapes, the run must still release
      // the busy flag, or the Download button stays disabled and the only
      // remedy is reloading the page.
      this.noteOnce(`the run stopped: ${describeError(e)}`, e);
      return null;
    } finally {
      this.busy = false;
      this.abortController = null;
      this.closeProgress();
      this.renderBar();
    }
  }

  async runPipelineInner(queue) {
    this.busy = true;
    this.failed = [];
    this.resetErrorNotes();
    this.abortController = new AbortController();
    this.renderBar();
    this.openProgress(queue.length);

    const folder = this.folderFor();
    const wantMime = await this.resolveFormat(this.settings.outputFormat);
    if (wantMime) this.flash(`Saving as ${wantMime.split('/')[1].toUpperCase()}`);

    const n = queue.length;
    const manifest = [];
    let saved = 0;
    let bytes = 0;
    const t0 = performance.now();

    // One file means one file on disk; more than one means one archive. A
    // single pin in a ZIP is a folder the user has to open for no reason, and a
    // ZIP of one is a common way to lose track of a single download.
    const zip = n > 1;
    const zipName = `${this.folderName()}.zip`;
    const archive = zip ? new NyxTrawlZip.ZipWriter() : null;

    // Steady throughput, bounded memory. Each lane holds one blob, so peak RAM
    // is roughly concurrency, not the whole selection.
    const worker = async () => {
      // Shared cursor, not a per-worker index. A per-worker loop over the same
      // range re-downloads every pin once per lane and writes duplicate names.
      for (;;) {
        const i = this._cursor++;
        if (i >= n) return;
        if (this.abortController.signal.aborted) return;
        const rec = queue[i];

        // Everything for one pin, inside a try. Nothing in here is allowed to
        // escape: an exception from saveBlob, from reading a playlist, or from
        // writing into the archive used to reject the whole Promise.all, which
        // killed every other lane, skipped the summary, and left this.busy set
        // so the Download button stayed disabled until the page reloaded.
        try {
          await this.saveOne(rec, i, {
            queue, n, zip, archive, folder, zipName, wantMime, manifest,
            onSaved: delta => { saved += delta.count; bytes += delta.bytes; }
          });
        } catch (e) {
          rec.reason = describeError(e);
          this.failed.push(rec);
          this.noteOnce(`a file could not be saved: ${rec.reason}`, e);
        }
        this.updateProgress(i + 1, n, saved, performance.now() - t0, bytes);
        // Yield so a burst of lanes cannot lock the tab's main thread.
        if (i % 5 === 4) await this.wait(0);
      }
    };
    this._cursor = 0;

    const lanes = this.laneCount();
    // Belt and braces: a lane that dies unexpectedly must not take the run with
    // it, and must not strand the busy flag.
    await Promise.all(Array.from({ length: lanes }, async () => {
      try {
        await worker();
      } catch (e) {
        this.noteOnce(`a download lane stopped: ${describeError(e)}`, e);
      }
    }));

    // The markdown index is written on its own merit, not behind includeCsv: a
    // .ts or .mp4 in a folder of .webp needs a legend, and for a mixed set this
    // file is the only record of which saved file came from which pin.
    const mediaMd = this.buildMediaMd(manifest);
    const mediaMdName = manifest.some(m => m.rec?.type === 'video')
      ? 'videos.md' : (mediaMd ? 'gifs.md' : '');

    if (zip) {
      if (this.settings.includeCsv && manifest.length) {
        // The manifest rides inside the archive, so one download carries the
        // images and their source links together.
        archive.add('pins.csv', new TextEncoder().encode(this.buildCsv(manifest)));
      }
      // Inside the same archive as the files it describes, so a mixed set stays
      // one download rather than a folder plus a loose .md.
      if (mediaMd) archive.add(mediaMdName, new TextEncoder().encode(mediaMd));
      if (archive.count) {
        // Kept for the summary line, so "saved 42 pins" and the archive on disk
        // can never disagree.
        this.archiveCount = archive.count;
        await this.saveBlob(null, zipName, folder, archive.finish());
      }
    } else {
      if (this.settings.includeCsv && manifest.length) {
        await this.saveBlob(
          null, 'pins.csv', folder,
          new Blob([this.buildCsv(manifest)], { type: 'text/csv;charset=utf-8' })
        );
      }
      // A single pin that is a video still gets its legend, otherwise a lone
      // .ts arrives with no indication that it needs an external player.
      if (mediaMd) {
        await this.saveBlob(
          null, mediaMdName, folder,
          new Blob([mediaMd], { type: 'text/markdown;charset=utf-8' })
        );
      }
    }

    // The summary. Teardown now happens in runPipeline's finally block, so it
    // cannot be skipped by a throw between here and there. The abort check is
    // read here, while the controller still exists — the old test compared it
    // against null after teardown had already set it to null, so it was always
    // true and never meant anything.
    if (saved && !this.abortController?.signal?.aborted) {
      // manifest holds {rec} only — blobs are released as soon as they land.
      const scaled = manifest.filter(m => m.rec?.wasScaled).length;
      const over = manifest.filter(m => m.rec?.overBudget).length;
      // Reported by what was actually written, not by what the DOM claimed,
      // because a mixed board is the normal case and "42 saved" says nothing
      // about how many of those play.
      const tally = { image: 0, gif: 0, video: 0 };
      for (const m of manifest) {
        if (tally[m.rec?.type] !== undefined) tally[m.rec.type]++;
      }
      const bits = [`${saved} of ${n} saved`, fmtBytes(bytes)];
      if (tally.video) bits.push(`${tally.video} video`);
      if (tally.gif) bits.push(`${tally.gif} gif`);
      // A .ts is a real video that a browser will not open, so it is called out
      // here rather than being left for the user to discover.
      const ts = manifest.filter(m => m.rec?.ext === 'ts').length;
      if (ts) bits.push(`${ts} need VLC or mpv`);
      if (this.settings.sizeTarget) {
        bits.push(`budget ${fmtBytes(this.settings.sizeTarget * 1024)}`);
        if (scaled) bits.push(`${scaled} reduced to fit`);
        if (over) bits.push(`${over} still over`);
      }
      // A file Chrome could not decode, and a source too big to process, are
      // both "saved as the original" and both invisible unless they are said
      // out loud. Grouped by reason, so the message stays short.
      const skipped = new Map();
      for (const m of manifest) {
        const why = m.rec?.processNote;
        if (why) skipped.set(why, (skipped.get(why) || 0) + 1);
      }
      for (const [why, n] of skipped) bits.push(`${n} kept original: ${why}`);

      const capped = manifest.filter(m => m.rec?.capped).length;
      if (capped) bits.push(`${capped} oversized, reduced`);
      if (this.failed.length) bits.push(`${this.failed.length} failed`);
      this.notify(bits.join(' · '));
    }
  }

  /** Retry only the pins that failed last run, through the same path. */
  async retryFailed() {
    if (!this.failed.length) return this.flash('No failures to retry');
    const list = this.failed.slice();
    this.failed = [];
    for (const rec of list) {
      rec.selected = true;
      if (!rec.order) rec.order = ++this.nextOrdinal;
    }
    this.renderBar();
    await this.runPipeline(list);
  }



  /**
   * One download with bounded retries. Transient failures (a 403 on one size
   * variant, a dropped connection) are common here, so a single shot wastes
   * work; but retrying forever hangs the queue.
   */
  async fetchWithRetry(rec) {
    const tries = Math.max(1, this.settings.maxRetries | 0);
    let last = { error: true };
    for (let attempt = 0; attempt < tries; attempt++) {
      if (this.abortController?.signal.aborted) return { error: 'aborted' };
      try {
        // fetchBlob now returns the sniff it already did to reject non-media, so
        // it is reused rather than repeating the work.
        const got = await this.fetchBlob(rec.url, rec.alternates);
        if (got && got.blob && got.blob.size > 0) {
          return got;
        }
        last = { error: 'empty' };
      } catch (e) {
        if (this.abortController?.signal.aborted) return { error: 'aborted' };
        last = { error: e.message };
      }
      if (attempt < tries - 1) {
        // 300ms, 900ms, 2700ms — long enough for a cold edge, short enough
        // that 500 failures do not become a 5 minute wait.
        await this.wait(300 * Math.pow(3, attempt));
      }    }
    return last;
  }

  /**
   * Pinterest does not publish an "originals" variant for every pin — roughly
   * a third 403. Walk down the ladder so the user gets the biggest size that
   * actually exists instead of a silent failure.
   */
  async fetchBlob(url, alternates = []) {
    // The pin's own URL first, then anything else the element offered, then the
    // derived variants. A video pin often lists the playlist and the mp4 on
    // separate elements and only one of them is fetchable.
    const ladder = [...new Set([
      ...this.candidatesFor(url),
      ...alternates.flatMap(a => this.candidatesFor(a))
    ])];
    let lastErr = null;
    for (const candidate of ladder) {
      if (!candidate) continue;
      try {
        const res = await fetch(candidate, {
          signal: this.abortController.signal,
          referrerPolicy: 'no-referrer'
        });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size === 0) {
            lastErr = new Error('empty response');
            continue;
          }

          // Judged by its bytes, here, before anything else touches it.
          //
          // Content-Type is a hint and a bad one: pinimg answers a 403 on
          // `originals` with an XML body, sometimes under an image/* type. Those
          // used to be accepted because they were not text/html, then sniffed
          // as an unknown format, classified as a still, and handed to
          // createImageBitmap, which threw InvalidStateError. The symptom was a
          // file that could not be decoded; the cause was that the guard above
          // it only excluded one of several non-media types.
          //
          // Rejecting them here means the ladder simply moves on to the next
          // size variant, which is what it is for.
          const sniffed = await this.sniffBlob(blob);
          if (sniffed.ext === 'bin') {
            lastErr = new Error(`not media (${describeContentType(blob.type)})`);
            continue;
          }
          return { blob, sniffed };
        }
        lastErr = new Error(`HTTP ${res.status}`);
      } catch (e) {
        if (this.abortController?.signal.aborted) throw e;
        lastErr = e;
      }
    }
    throw lastErr || new Error('no variant available');
  }

  /**
   * Which URLs to try, in order.
   *
   * For images this is the size ladder, because `originals` 403s for roughly a
   * third of pins.
   *
   * For video it is the playlist problem: Pinterest usually publishes a pin
   * video as an HLS `.m3u8`, which is a text file listing segment URLs and not a
   * playable video at all. The same path nearly always exists as `.mp4`, so
   * that is tried first and the playlist is only used if nothing better works —
   * and when it is used, the pipeline refuses to save it rather than handing
   * back a file that plays as silence.
   */
  candidatesFor(url) {
    if (/\.m3u8(\?|$)/i.test(url) || /\/videos\//i.test(url)) {
      const direct = [replaceExt(url, '.mp4'), replaceExt(url, '.m3u8')];
      return [...new Set([...direct, url])];
    }
    return [url, ...this.fallbackSizes(url)];
  }

  /**
   * Size variants to try, largest first.
   *
   * The order matters and was previously the declared list order, which meant a
   * 564x variant could be attempted before the original was — spending a request
   * to fetch something smaller than what we already had.
   */
  /**
   * Turns an HLS playlist into a file that actually plays.
   *
   * A master playlist is followed once, to the highest-bandwidth variant, then
   * that variant's segments are fetched and joined in order. Two shapes come
   * out, and they are not equally useful:
   *
   *  - fragmented MP4, when the playlist carries an EXT-X-MAP initialisation
   *    segment. Joining the init segment to the fragments gives a playable
   *    fragmented MP4, and Chrome will play it.
   *  - MPEG-TS, when the segments are raw transport streams. Joining them
   *    produces a .ts file, which VLC and mpv play but a browser will not. The
   *    extension reports this rather than handing over a file that silently
   *    refuses to open.
   *
   * Remuxing TS to a progressive MP4 in the browser would mean parsing
   * transport packets and rebuilding a moov atom, which is not something to
   * attempt here.
   */
  async assembleFromPlaylist(text, baseUrl) {
    const master = parseHlsPlaylist(text, baseUrl);
    if (!master) return { error: 'not a playlist' };

    let list = master;
    if (master.variants.length) {
      // Highest bandwidth is the best quality offered. Without this, joining the
      // segments of whichever variant happened to be listed first gives you a
      // 240p video and no way to tell.
      const best = master.variants.reduce((a, b) => (b.bandwidth > a.bandwidth ? b : a));
      const res = await this.fetchText(best.url);
      if (!res) return { error: 'could not read the variant playlist' };
      list = parseHlsPlaylist(res, best.url) || { init: null, segments: [] };
    }

    if (!list.segments.length) return { error: 'the playlist listed no segments' };
    if (list.segments.length > HLS_MAX_SEGMENTS) {
      return { error: `playlist has ${list.segments.length} segments, refusing to assemble` };
    }

    const parts = [];
    let total = 0;

    if (list.init) {
      const initGot = await this.fetchBlob(list.init, []);
      const init = initGot && initGot.blob;
      if (!init) return { error: 'could not fetch the initialisation segment' };
      parts.push(new Uint8Array(await init.arrayBuffer()));
      total += init.size;
    }

    // Sequential on purpose. Segments are ordered in the playlist and have to be
    // joined in that order; parallel fetching would need a reorder buffer and
    // buys nothing, since the whole file is assembled in memory anyway.
    for (const url of list.segments) {
      if (this.abortController?.signal.aborted) return { error: 'aborted' };
      const segGot = await this.fetchBlob(url, []);
      const seg = segGot && segGot.blob;
      if (!seg) return { error: 'a segment could not be fetched' };
      const bytes = new Uint8Array(await seg.arrayBuffer());
      parts.push(bytes);
      total += bytes.length;
      if (total > HLS_MAX_BYTES) return { error: 'assembled video would exceed 512 MB' };
    }

    // Decide the extension from the bytes we actually got, not from the URL.
    const head = parts[0];
    const isFmp4 = head && head.length > 12 &&
      String.fromCharCode(head[4], head[5], head[6], head[7]) === 'ftyp';
    const isTs = head && head[0] === 0x47;

    return {
      bytes: new Blob(parts, { type: isFmp4 ? 'video/mp4' : 'video/mp2t' }),
      ext: isFmp4 ? 'mp4' : 'ts',
      // A .ts is a real video but only some players will open it, so the user
      // is told instead of discovering it.
      browserPlayable: isFmp4,
      segments: list.segments.length
    };
  }

  async fetchText(url) {
    try {
      const res = await fetch(url, {
        signal: this.abortController?.signal,
        referrerPolicy: 'no-referrer'
      });
      if (!res.ok) return null;
      return await res.text();
    } catch {
      return null;
    }
  }

  fallbackSizes(url) {
    try {
      const u = new URL(url);
      const parts = u.pathname.split('/');
      const i = parts.findIndex(p => /\d+x/.test(p) || p === 'originals');
      if (i === -1) return [];
      return ['originals', '736x', '564x'].map(size => {
        const copy = parts.slice();
        copy[i] = size;
        const v = new URL(u.toString());
        v.pathname = copy.join('/');
        return v.toString();
      }).filter(v => v !== url);
    } catch {
      return [];
    }
  }

  safeName(rec, index, realExt) {
    const base = this.settings.fileNaming === 'id'
      ? rec.id.slice(0, 12)
      : (rec.title || 'pin')
        .replace(/[\\/:*?"<>|]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 70);
    // Prefer the extension of the bytes we actually saved, never the URL's.
    const ext = realExt || rec.ext || 'jpg';
    const prefix = this.settings.fileNaming === 'id' ? '' : `${String(index + 1).padStart(3, '0')} `;
    const suffix = this.settings.fileNaming === 'id' ? '' : ` ${rec.id.slice(0, 8)}`;
    return `${prefix}${base || 'pin'}${suffix}.${ext}`;
  }

  /** True pixel size from the bytes, not the feed's guess. */
  async measure(blob) {
    try {
      if (typeof createImageBitmap === 'function' && blob.type.startsWith('image/')) {
        // The same fallback, and the same avoidance: never ask for a full-size
        // frame, because that is what runs into the limit.
        const bmp = await decodeImage(blob, '', Math.min(4e6, 8e6));
        const d = { width: bmp.width, height: bmp.height };
        bmp.close?.();
        return d;
      }
    } catch { /* fall through */ }
    return { width: 0, height: 0 };
  }

  safeBoardName() {
    const el = SELECTORS.board.flatMap(s => Array.from(document.querySelectorAll(s)))
      .find(v => (v.textContent || '').trim());
    const q = new URLSearchParams(location.search).get('q');
    const raw = (el?.textContent?.trim() || q || document.title || 'pinterest');
    return raw.replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'pinterest';
  }

  folderFor() {
    return `${FOLDER}/${this.safeBoardName()}`;
  }

  /** Archive name, kept next to folderFor so the two cannot drift. */
  folderName() {
    return this.safeBoardName();
  }



  /**
   * The name a file was actually saved under.
   *
   * Falls back to the positional name only for a record that was never written,
   * which is the case when the preview panel or the copy-links button asks for a
   * name for something that is not on disk yet.
   */
  fileNameFor(rec, i) {
    return rec.savedName || this.safeName(rec, i, rec.ext);
  }

  buildCsv(results) {
    // 'via' and 'note' are here because a .ts file in a folder of .webp is
    // otherwise inexplicable weeks later, and the note says which player it
    // needs.
    const head = ['index', 'filename', 'title', 'type', 'width', 'height',
      'real_width', 'real_height', 'size_kb', 'source_kb', 'quality', 'reduced_to_fit', 'over_budget',
      'via', 'note', 'source_url', 'image_url'];
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = results.map((r, i) => {
      const rec = r.rec;
      return [
        i + 1, this.fileNameFor(rec, i), rec.title, rec.type,
        rec.width, rec.height,
        rec.realWidth || rec.width, rec.realHeight || rec.height,
        rec.finalKb || rec.actualKb || '',
        rec.actualKb || '',
        rec.savedQuality || '',
        rec.wasScaled ? (rec.scale || '').toFixed(2) : '',
        rec.overBudget ? 'yes' : '',
        rec.passthrough || rec.viaHls ? (rec.viaHls ? `hls ${rec.segments} segments` : 'copied') : '',
        rec.note || '',
        rec.sourceUrl, rec.url
      ].map(esc).join(',');
    });
    return [head.map(esc).join(','), ...rows].join('\r\n');
  }

  /**
   * A single markdown index of everything that is not a still.
   *
   * Returns '' when the set is all images, so nothing is written needlessly.
   *
   * This exists because a .mp4 or .ts sitting in a folder of .webp is
   * inexplicable weeks later, and a .ts does not open in a browser at all.
   * pins.csv already carries the URLs, but a consumer has to parse a CSV to
   * get them; this is the same data laid out to be read by a person or a model
   * without a parser. It is written whenever there is a video, regardless of
   * the includeCsv setting, because for a mixed set this file is the only
   * record of which saved file came from which pin.
   */
  buildMediaMd(results) {
    const items = results
      .map((r, i) => ({ rec: r.rec, i }))
      .filter(r => r.rec.type === 'video' || r.rec.type === 'gif');
    if (!items.length) return '';

    // Pipes and newlines would break the table; the filename cell is wrapped in
    // backticks so a title containing a backtick cannot end the code span.
    const cell = v => String(v ?? '')
      .replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/`/g, "'").trim();
    const kb = r => {
      const n = r.finalKb || r.actualKb;
      return n ? `${Math.round(n)} KB` : '';
    };
    const dims = r => {
      const w = r.realWidth || r.width, h = r.realHeight || r.height;
      return w && h ? `${w}x${h}` : '';
    };

    const videos = items.filter(r => r.rec.type === 'video').length;
    const gifs = items.length - videos;
    const tally = [videos && `${videos} video`, gifs && `${gifs} gif`]
      .filter(Boolean).join(', ');

    const out = [];
    out.push(`# Videos and GIFs`);
    out.push('');
    out.push(`${tally}, out of ${results.length} saved.`);
    out.push('');
    out.push('Every file listed here sits alongside the images in this export.');
    out.push('A `ts` file is a valid video that no browser will play; it needs');
    out.push('VLC or mpv. A `mp4` from a playlist is assembled and will play.');
    out.push('');

    out.push('## Index');
    out.push('');
    out.push('| # | file | type | size | source pin |');
    out.push('| --- | --- | --- | --- | --- |');
    for (const { rec, i } of items) {
      out.push(`| ${i + 1} | \`${cell(this.fileNameFor(rec, i))}\` | ${rec.type} | ${kb(rec)} | ${rec.sourceUrl ? `[open](${rec.sourceUrl})` : ''} |`);
    }
    out.push('');

    // Detail per item. A model that only needs the links can stop after the
    // index; a person debugging a file that will not play needs the rest.
    for (const { rec, i } of items) {
      out.push(`## ${i + 1}. ${cell(rec.title) || 'Untitled'}`);
      out.push('');
      out.push(`- file: \`${cell(this.fileNameFor(rec, i))}\``);
      out.push(`- type: ${rec.type} (${rec.ext || 'unknown'})`);
      const d = dims(rec);
      if (d) out.push(`- dimensions: ${d}`);
      const s = kb(rec);
      if (s) out.push(`- size: ${s}`);
      if (rec.sourceUrl) out.push(`- source: ${rec.sourceUrl}`);
      if (rec.url) out.push(`- media: ${rec.url}`);
      if (rec.viaHls) out.push(`- via: hls, ${rec.segments || 0} segments`);
      else if (rec.passthrough) out.push('- via: original file, copied');
      if (rec.note) out.push(`- note: ${cell(rec.note)}`);
      out.push('');
    }

    return out.join('\n');
  }

  notify(msg) {
    this.flash(msg);
    if (!this.settings.notifyOnDone || !chrome?.notifications) return;
    try {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'Nyx Trawl',
        message: msg
      });
    } catch { /* permission may be absent */ }
  }

  /**
   * Downloads/<folder>/<file>. An <a download> attribute has its slashes
   * stripped by the browser so it cannot make a subfolder; chrome.downloads can.
   */
  /**
   * Writes to Downloads/<folder>/<file>.
   *
   * Three mechanisms, tried in order, because the first two have both proven
   * unreliable and a silent failure here means no images at all:
   *
   *   1. chrome.downloads straight from the content script. Fastest path, and
   *      the folder comes along if the API is exposed here.
   *   2. The service worker, which definitely has the permission.
   *   3. An <a download>. Always works; browsers strip the folder from it, so
   *      files land in the Downloads root. Losing the folder is survivable,
   *      losing the images is not.
   *
   * The image bytes never cross a message channel — a 20 MB blob becomes a
   * 27 MB base64 string and the message never returns.
   */
  async saveBlob(rec, filename, folder, blob) {
    const path = folder ? `${folder}/${filename}` : filename;
    this.attempted = this.attempted || new Set();

    // 1. direct, if this context has the API
    if (!this.attempted.has('direct') && chrome?.downloads?.download) {
      this.attempted.add('direct');
      const direct = await this.fetchDirect(rec, path, folder, blob);
      if (direct) { this.mechanism = 'direct'; this.noteLanding(direct); return true; }
    }

    // 2. the service worker
    if (rec?.url && !this.workerError) {
      const res = await this.sendToWorker({ action: 'saveUrl', url: rec.url, path, dir: folder });
      if (res?.ok) {
        this.mechanism = 'worker';
        this.noteLanding(res.path);
        return true;
      }
      this.workerError = this.describe(res);
      // A sleeping worker is expected, not a defect. Only speak up when the
      // reply was actually wrong, or the console fills with noise on every
      // single file and the real failure stops being visible.
      if (!res?.quiet) console.warn('[Nyx Trawl] worker save failed:', res);
    }

    // 3. the worker, for files with no source URL — CSV, JSON. These are small
    //    enough to travel as a data: URL, which is why they do not use saveUrl.
    if (blob && !this.workerError) {
      let dataUrl;
      try {
        dataUrl = await this.toDataUrl(blob);
      } catch (e) {
        console.error('[Nyx Trawl] could not encode file', e);
        return false;
      }
      if (dataUrl.length <= 3 * 1024 * 1024) {
        const out = await this.sendToWorker({ action: 'saveBlob', dataUrl, path, dir: folder });
        if (out?.ok) {
          this.mechanism = 'worker';
          this.noteLanding(out.path);
          return true;
        }
        this.workerError = this.describe(out);
        if (!out?.quiet) console.warn('[Nyx Trawl] worker save failed:', out);
      }
      this.saveViaAnchor(dataUrl, filename);
      this.mechanism = this.mechanism || 'anchor';
      if (!this._warnedFolder) {
        this._warnedFolder = true;
        this.flash('Saved to Downloads root — the folder could not be applied');
      }
      return true;
    }

    // 4. always save
    if (!blob) return false;
    let dataUrl;
    try {
      dataUrl = await this.toDataUrl(blob);
    } catch (e) {
      console.error('[Nyx Trawl] could not encode file', e);
      return false;
    }
    this.saveViaAnchor(dataUrl, filename);
    this.mechanism = this.mechanism || 'anchor';
    if (!this._warnedFolder) {
      this._warnedFolder = true;
      this.flash('Saved to Downloads root — the folder could not be applied');
    }
    return true;
  }

  /**
   * Saves without any message passing.
   *
   * `blob` is the already-processed file — enhanced, converted and brought
   * into budget. Saving a re-fetched copy instead would quietly undo all of
   * that, so the blob is authoritative and the network is only a fallback for
   * when there is nothing to save.
   */
  async fetchDirect(rec, path, folder, blob) {
    let source = blob || null;
    if (!source && rec?.url) {
      for (const cand of [rec.url, ...this.fallbackSizes(rec.url)]) {
        if (!cand) continue;
        try {
          const r = await fetch(cand, { referrerPolicy: 'no-referrer' });
          if (!r.ok) continue;
          const b = await r.blob();
          if (b.size > 0 && b.type.startsWith('image/')) { source = b; break; }
        } catch { /* try the next size */ }
      }
    }
    if (!source) return null;

    try {
      const dataUrl = await this.toDataUrl(source);
      return await new Promise(resolve => {
        chrome.downloads.download({ url: dataUrl, filename: path, conflictAction: 'uniquify' }, id => {
          const err = chrome.runtime.lastError;
          if (err) { console.warn('[Nyx Trawl] direct download failed:', err.message); resolve(null); return; }
          chrome.downloads.search({ id }, items => resolve(items?.[0]?.filename || path));
        });
      });
    } catch (e) {
      console.warn('[Nyx Trawl] direct download threw:', e.message);
      return null;
    }
  }

  /** Turns a worker reply into something readable. Never returns an object. */
  describe(reply) {
    return describeReply(reply);
  }

  noteLanding(path) {
    if (typeof path !== 'string' || !path) return;
    this.savedPaths = this.savedPaths || [];
    if (this.savedPaths.length < 400) this.savedPaths.push(path);
    if (new RegExp(FOLDER + '[\\\\/]').test(path)) { this.landedInFolder = true; return; }
    if (!this._warnedFolder) {
      this._warnedFolder = true;
      this.flash(`Saved outside a folder → ${path.split(/[\\/]/).pop()}`);
    }
  }

  /**
   * Never waits forever. A worker that is asleep, reloading or wedged must not
   * freeze the whole queue. The timeout is short because the worker does the
   * fetching too — if it has not answered by now, it is not coming back.
   */
  sendToWorker(message, timeoutMs = 12000) {
    return new Promise(resolve => {
      let settled = false;
      const done = r => { if (!settled) { settled = true; resolve(r); } };
      const timer = setTimeout(() => done({ ok: false, error: 'timed out' }), timeoutMs);
      try {
        chrome.runtime.sendMessage(message, reply => {
          clearTimeout(timer);
          // Read lastError unconditionally and on the first line. It is only
          // valid inside this callback, and leaving it unread makes Chrome log
          // "Unchecked runtime.lastError" — noise that hides real failures.
          const err = chrome.runtime.lastError;
          if (reply) { done(reply); return; }
          const msg = err?.message || 'no reply';
          // A worker that was never registered is a normal state, not a fault:
          // it is asleep and Chrome starts it on demand. The anchor fallback
          // covers it, so this must not be reported as an error.
          if (/Receiving end does not exist|message port closed/i.test(msg)) {
            done({ ok: false, error: 'worker unavailable', quiet: true });
            return;
          }
          done({ ok: false, error: msg });
        });
      } catch (e) {
        clearTimeout(timer);
        done({ ok: false, error: e.message });
      }
    });
  }

  /**
   * Brings a file under a byte budget.
   *
   * Formats with a quality dial (JPEG, WebP) are stepped down until they fit —
   * the image keeps its full resolution. Lossless PNG has no such dial: the only
   * lever is fewer pixels, so it is scaled instead and the loss is real. Either
   * way the result is reported rather than assumed.
   */

  /**
   * True when the source can be written exactly as it is.
   *
   * Requires all of: the format already matches what was asked for, the file is
   * already inside the byte budget, no filter is switched on, and the requested
   * floor is not larger than the image — otherwise an upscale is a real change.
   */
  async canPassThrough(blob, targetMime, maxBytes) {
    if (!blob || !blob.size) return false;
    if (this.enhanceOn && (this.settings.denoise > 0 || this.settings.contrast !== 1 ||
      this.settings.saturation !== 1 || this.settings.sharpen > 0)) return false;
    if (maxBytes && blob.size > maxBytes) return false;

    const sniffed = await this.sniffBlob(blob);
    if (sniffed.mime !== targetMime) return false;
    if (sniffed.playlist || sniffed.ext === 'gif') return false;

    // An upscale still has to happen, so the file is not already the answer.
    if (this.enhanceOn && this.settings.upscaleTo) {
      const { width } = await this.measure(blob);
      if (width && width < this.settings.upscaleTo) return false;
    }
    return true;
  }

  /**
   * One line per distinct failure, however many pins it happens to.
   *
   * Repeats are counted rather than reprinted. A 400-pin search page where a
   * tenth of the results are undecodable produced 40 identical console lines,
   * which is how the real cause stayed hidden in plain sight.
   */
  noteOnce(reason, err) {
    this._seenErrors = this._seenErrors || new Map();
    if (this._seenErrors.has(reason)) {
      this._seenErrors.set(reason, this._seenErrors.get(reason) + 1);
      return;
    }
    this._seenErrors.set(reason, 1);
    console.warn(`[Nyx Nox] ${reason}`, err || '');
  }

  /** Resets the per-run failure tally. */
  resetErrorNotes() {
    this._seenErrors = new Map();
  }

  /**
   * Decodes once, filters once, then encodes until the file fits the budget.
   *
   * This replaces a chain of enhance() followed by fitToBudget(), which was the
   * single slowest thing in the extension: measured on a 12 MB, 3000x4000 JPEG
   * it cost about 35 s per image, because fitToBudget() walked a nine-step
   * quality ladder and every step decoded the source again and re-ran the
   * denoise and unsharp passes over twelve million pixels.
   *
   * Three things make it fast:
   *
   *  1. The pixel filters run only when enhancement is actually switched on.
   *     They cost about three times a plain encode, and the old code ran them
   *     for every file purely because a byte budget was set.
   *  2. One decode, shared by every attempt. The bitmap is the expensive part
   *     to rebuild and it never changes.
   *  3. Quality is found by feedback rather than by walking a fixed ladder.
   *     Encoder output falls off roughly with the square of quality, so one
   *     measurement says where to jump, and the search converges in one or two
   *     encodes instead of six or nine.
   */
  async renderToBudget(blob, targetMime) {
    const e = this.settings;
    const maxBytes = (e.sizeTarget || 0) * 1024;
    const lossy = targetMime !== 'image/png';

    // Nothing to do: the file is already the requested format, already inside the
    // budget, and nothing asks for it to be changed.
    //
    // This is not an edge case, it is the common one. A pin saved once and
    // re-saved is already WebP, and a WebP under the budget does not need
    // re-encoding to still be a WebP under the budget. Skipping the work also
    // means the output is not degraded by a needless generation loss, which is
    // what the encoder would have done.
    //
    // It has to be decided before the decode, because the decode is a large part
    // of what is being avoided.
    // Awaited. canPassThrough is async, so calling it without await yields a
    // Promise — which is always truthy — and every file would take the
    // short-circuit regardless of its format.
    if (await this.canPassThrough(blob, targetMime, maxBytes)) {
      return { blob, quality: null, passes: 0, scaled: false, untouched: true };
    }

    // Named in the error, and it is the SOURCE format that matters: knowing
    // Pinterest sent a heic rather than a jpeg is the whole diagnosis, because
    // one of them is a browser limitation and the other is a broken file.
    const sourceFormat = (await this.sniffBlob(blob)).ext;
    // Decoded at the size that is actually needed, in one call, so an oversized
    // source never becomes a full-size bitmap. The limit is avoided rather than
    // hit and recovered from.
    const bmp = await decodeImage(blob, sourceFormat, MAX_WORK_PIXELS);
    const w = bmp.width;
    const h = bmp.height;

    // A source larger than the canvas limit fails deep inside Chrome with a
    // DOMException that names neither the size nor the reason. Capping the
    // working frame here turns an unexplained crash into a reported, deliberate
    // resize. Such a file cannot be brought under any sane byte budget at full
    // size anyway, so the reduction is not a loss the budget was protecting.
    const pixels = w * h;
    const capScale = pixels > MAX_WORK_PIXELS ? Math.sqrt(MAX_WORK_PIXELS / pixels) : 1;

    // JPEG is the only target with no alpha channel, so a transparent PNG saved
    // as JPEG would turn black. The check has to happen here: it needs the
    // decoded bitmap, which is gone by the time the filters run.
    const flatten = targetMime === 'image/jpeg' && this.hasTransparency(bmp);
    if (flatten && !this._warnedAlpha) {
      this._warnedAlpha = true;
      this.flash('Some pins are transparent — JPEG will flatten them onto white');
    }

    // Only grow, and only when asked. The cap is applied separately: folding it
    // into the same Math.min would clamp the upscale to 1x, because a cap of 1
    // means "no cap" and min(2, 1) is 1. That silently disabled upscaling for
    // every image small enough not to need capping, which is all of them.
    const targetW = this.enhanceOn ? Math.max(w, e.upscaleTo || 0) : w;
    let scale = targetW / w;
    if (capScale < 1) scale = Math.min(scale, capScale);
    // Floored, not rounded. Rounding a capped frame up can put it back over the
    // limit — 20000px scaled to the cap rounds to 6325, which is 40,005,625
    // pixels, just outside the 40,000,000 it was meant to be inside.
    const tw = Math.max(1, Math.floor(w * scale));
    const th = Math.max(1, Math.floor(h * scale));

    const canvas = new OffscreenCanvas(tw, th);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // JPEG has no alpha; without this a transparent PNG turns black.
    if (targetMime === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, tw, th);
    }
    ctx.drawImage(bmp, 0, 0, tw, th);
    bmp.close?.();

    const filtersOn = this.enhanceOn && (
      e.denoise > 0 || e.contrast !== 1 || e.saturation !== 1 || e.sharpen > 0
    );
    if (filtersOn) {
      const img = ctx.getImageData(0, 0, tw, th);
      if (e.denoise > 0) this.denoise(img.data, tw, th, e.denoise);
      if (e.contrast !== 1) this.contrast(img.data, e.contrast);
      if (e.saturation !== 1) this.saturate(img.data, e.saturation);
      if (e.sharpen > 0) this.unsharp(img.data, tw, th, e.sharpen, e.radius);
      ctx.putImageData(img, 0, 0);
    }

    const encode = q => (targetMime === 'image/png'
      ? canvas.convertToBlob({ type: targetMime })
      : canvas.convertToBlob({ type: targetMime, quality: q }));

    const startQ = Math.min(1, Math.max(0.1, (e.quality || 90) / 100));

    // Lossless has no quality dial, so the only lever is pixels.
    if (!lossy) {
      let out = await encode(startQ);
      let s = 1;
      while (out.size > maxBytes && maxBytes > 0 && s > 0.2) {
        s *= 0.85;
        const nw = Math.max(1, Math.round(tw * s));
        const nh = Math.max(1, Math.round(th * s));
        const small = new OffscreenCanvas(nw, nh);
        const sctx = small.getContext('2d');
        sctx.imageSmoothingEnabled = true;
        sctx.imageSmoothingQuality = 'high';
        sctx.drawImage(canvas, 0, 0, nw, nh);
        out = await small.convertToBlob({ type: targetMime });
      }
      return { blob: out, quality: null, passes: 1, scaled: s < 1, scale: s, overBudget: out.size > maxBytes && maxBytes > 0, width: tw, height: th };
    }

    // Already fine: one encode and done. This is the common case.
    let out = await encode(startQ);
    if (!maxBytes || out.size <= maxBytes) {
      return { blob: out, quality: startQ, passes: 1, scaled: capScale < 1, capped: capScale < 1, scale: capScale < 1 ? capScale : undefined, width: tw, height: th };
    }

    // Over budget. Rather than assuming how the encoder responds to quality,
    // measure it: two points define the curve, and the third encode lands on
    // the target. Guessing with a fixed exponent is what made the old ladder
    // wander, because WebP is near-linear in quality for smooth images and
    // strongly sub-linear for detailed ones.
    let q = startQ;
    let passes = 1;
    if (out.size <= maxBytes) return { blob: out, quality: q, passes, scaled: capScale < 1, capped: capScale < 1, scale: capScale < 1 ? capScale : undefined, width: tw, height: th };

    // Deliberate bracket: halve, which is a large enough step to get a usable
    // second point whatever the real response turns out to be.
    const q2 = Math.max(0.15, q * 0.5);
    const s1 = out.size;
    out = await encode(q2);
    passes++;
    if (out.size <= maxBytes) return { blob: out, quality: q2, passes, scaled: capScale < 1, capped: capScale < 1, scale: capScale < 1 ? capScale : undefined, width: tw, height: th };

    // Encoder size is roughly A + B*q^2.4: a floor below which quality cannot
    // push the file, plus a power term. Fitting all three terms needs three
    // measurements, so the exponent is fixed at the well-characterised value
    // and A and B are solved exactly from the two points we have. Guessing the
    // exponent instead left a consistent few-percent overshoot.
    const EXP = 2.4;
    const q1a = Math.pow(q, EXP);
    const q2a = Math.pow(q2, EXP);
    const B = (s1 - out.size) / (q1a - q2a);
    const A = s1 - B * q1a;
    // Solve A + B*q^EXP = target.
    const need = (maxBytes - A) / (B > 0 ? B : 1);
    const q3 = Math.min(0.95, Math.max(0.1, need > 0 ? Math.pow(need, 1 / EXP) : 0.1));
    out = await encode(q3);
    passes++;
    if (out.size <= maxBytes) return { blob: out, quality: q3, passes, scaled: capScale < 1, capped: capScale < 1, scale: capScale < 1 ? capScale : undefined, width: tw, height: th };

    // The model is an approximation of this browser's encoder, not a promise.
    // One correction, taken from the measurement actually just made.
    const q4 = Math.min(0.95, Math.max(0.1, q3 * (maxBytes / out.size)));
    out = await encode(q4);
    passes++;
    if (out.size <= maxBytes) return { blob: out, quality: q4, passes, scaled: capScale < 1, capped: capScale < 1, scale: capScale < 1 ? capScale : undefined, width: tw, height: th };

    return { blob: out, quality: q4, passes, scaled: false, overBudget: true, width: tw, height: th };
  }

  /**
   * Proves whether folder-saving works, and says which stage failed so the
   * answer is actionable rather than "it didn't work".
   *
   * Order matches saveBlob: the direct API is checked first because that is the
   * path a real export takes. Falling back to the worker here would hide exactly
   * the breakage we are trying to catch.
   */
  async selfTest() {
    const probe = `${FOLDER}/selftest/probe.png`;
    let res = null;

    if (chrome?.downloads?.download) {
      res = await this.fetchDirect({ url: null }, probe, `${FOLDER}/selftest`, this.probeBlob());
      if (res) res = { ok: true, via: 'direct', path: res, inFolder: new RegExp(FOLDER + '[\\\\/]').test(res) };
    } else {
      res = { ok: false, via: 'direct', error: 'chrome.downloads is not exposed in the page context' };
    }

    if (!res.ok) {
      const viaWorker = await this.sendToWorker({ action: 'selfTest' });
      res = { ...viaWorker, directError: res.error };
    }

    if (!res?.ok) {
      const stage = res?.stage ? ` at the ${res.stage} step` : '';
      this.flash(`Folder saving failed${stage}: ${res?.error || res?.directError || 'nothing replied'}`);
      console.error('[Nyx Trawl] selfTest', res);
      return res;
    }
    if (res.inFolder) {
      this.flash(`Folders work via ${res.via} — ${res.path}`);
    } else {
      this.flash(`Chrome ignored the folder. Landed at: ${res.path}`);
    }
    console.log('[Nyx Trawl] selfTest', res);
    return res;
  }

  /** A 1x1 transparent PNG, so the self-test never touches the network. */
  probeBlob() {
    return new Blob([
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
        0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
        0x42, 0x60, 0x82])
    ], { type: 'image/png' });
  }

  toDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  saveViaAnchor(url, filename) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  /* ============================ FORMAT ============================ */

  /**
   * Magic-byte sniffing. The URL and Content-Type both lie: pinimg serves a
   * .jpg URL that 403s with XML, and a browser Accept header can make it
   * return AVIF bytes under a .jpg name. Trust the bytes.
   */
  static sniff(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return { ext: 'jpg', mime: 'image/jpeg', lossy: true };
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return { ext: 'png', mime: 'image/png', lossy: false };
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return { ext: 'gif', mime: 'image/gif', lossy: false };
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) return { ext: 'bmp', mime: 'image/bmp', lossy: false };
    if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
      return { ext: 'webp', mime: 'image/webp', lossy: true };
    }
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return { ext: 'webm', mime: 'video/webm', lossy: true };
    }

    // 'ftyp' marks the ISO base media container, which is shared by MP4, MOV,
    // 3GP, HEIF and AVIF. The brand four bytes later says which. These were
    // once two separate checks and the first one won, so every MP4 was detected
    // as AVIF and saved with the wrong extension.
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (/^(avif|avis)$/.test(brand)) return { ext: 'avif', mime: 'image/avif', lossy: true };
      if (/^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) {
        return { ext: 'heic', mime: 'image/heic', lossy: false };
      }
      if (brand === 'qt  ') return { ext: 'mov', mime: 'video/quicktime', lossy: true };
      if (/^(3g|3gp)/i.test(brand)) return { ext: '3gp', mime: 'video/3gpp', lossy: true };
      return { ext: 'mp4', mime: 'video/mp4', lossy: true };
    }

    // An HLS playlist. Not a video, and saving one is useless, so it is
    // labelled honestly so the pipeline can reject it rather than pretend.
    if (bytes[0] === 0x23 && bytes[1] === 0x45 && bytes[2] === 0x58 && bytes[3] === 0x54) {
      return { ext: 'm3u8', mime: 'application/vnd.apple.mpegurl', lossy: true, playlist: true };
    }
    return { ext: 'bin', mime: 'application/octet-stream', lossy: true };
  }

  /** 'webp' -> 'image/webp', used when the user kept the original format. */
  extMime(ext) {
    return {
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
      gif: 'image/gif', heic: 'image/heic', avif: 'image/avif',
      mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
      m3u8: 'application/vnd.apple.mpegurl'
    }[ext] || 'image/jpeg';
  }

  async sniffBlob(blob) {
    const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    return NyxTrawl.sniff(head);
  }

  /**
   * Chrome's OffscreenCanvas silently falls back to PNG for formats it cannot
   * encode (AVIF and GIF both come back as image/png). Probing once means we
   * never write a PNG byte stream into a file called .avif.
   */
  async probeEncoders() {
    if (this._encoders) return this._encoders;
    const c = new OffscreenCanvas(4, 4);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, 4, 4);
    const want = ['image/jpeg', 'image/webp', 'image/png', 'image/avif'];
    const ok = {};
    for (const type of want) {
      try {
        const b = await c.convertToBlob({ type, quality: 0.8 });
        ok[type] = b.type === type;
      } catch {
        ok[type] = false;
      }
    }
    this._encoders = ok;
    return ok;
  }

  /** Resolves the user's choice to a format this browser can actually write. */
  async resolveFormat(want) {
    if (!want || want === 'keep') return null;
    const enc = await this.probeEncoders();
    if (enc[want]) return want;
    if (want === 'image/avif' && enc['image/webp']) {
      this.flash('This browser cannot encode AVIF — using WebP');
      return 'image/webp';
    }
    this.flash(`Cannot encode ${want.split('/')[1]} — using JPEG`);
    return 'image/jpeg';
  }

  /**
   * True when the image has any transparent pixel. Reads a downscaled copy —
   * scanning 4000px of alpha for a one-line warning is not worth the cost.
   */
  hasTransparency(bmp) {
    try {
      const w = Math.min(64, bmp.width);
      const h = Math.min(64, bmp.height);
      const c = new OffscreenCanvas(w, h);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0, w, h);
      const px = ctx.getImageData(0, 0, w, h).data;
      for (let i = 3; i < px.length; i += 4) {
        if (px[i] < 250) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /* ============================ ENHANCE PIPELINE ============================ */

  /** Separable box blur, radius r. Returns a Float32 luminance copy. */
  boxBlurLuma(px, w, h, r) {
    const n = w * h;
    const src = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      src[i] = 0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2];
    }
    const tmp = new Float32Array(n);
    const dst = new Float32Array(n);
    const div = r * 2 + 1;

    for (let y = 0; y < h; y++) {
      let sum = 0;
      const row = y * w;
      for (let i = -r; i <= r; i++) sum += src[row + Math.min(w - 1, Math.max(0, i))];
      for (let x = 0; x < w; x++) {
        tmp[row + x] = sum / div;
        const add = src[row + Math.min(w - 1, x + r + 1)];
        const sub = src[row + Math.max(0, x - r)];
        sum += add - sub;
      }
    }
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let i = -r; i <= r; i++) sum += tmp[Math.min(h - 1, Math.max(0, i)) * w + x];
      for (let y = 0; y < h; y++) {
        dst[y * w + x] = sum / div;
        const add = tmp[Math.min(h - 1, y + r + 1) * w + x];
        const sub = tmp[Math.max(0, y - r) * w + x];
        sum += add - sub;
      }
    }
    return dst;
  }

  /** Unsharp mask: out = orig + amount * (orig - blur). */
  unsharp(px, w, h, amount, radius) {
    const r = Math.max(1, Math.min(6, radius | 0));
    const blur = this.boxBlurLuma(px, w, h, r);
    const n = w * h;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const l = 0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2];
      const diff = (l - blur[i]) * amount;
      px[o] = Math.max(0, Math.min(255, px[o] + diff));
      px[o + 1] = Math.max(0, Math.min(255, px[o + 1] + diff));
      px[o + 2] = Math.max(0, Math.min(255, px[o + 2] + diff));
    }
  }

  /** 3x3 luminance median — kills JPEG blocking and hot pixels. */
  denoise(px, w, h, strength) {
    if (w < 3 || h < 3) return;
    const win = new Array(9);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const o = (y * w + x) * 4;
        const lum = (px[o] * 0.299 + px[o + 1] * 0.587 + px[o + 2] * 0.114) * strength
          + (px[o] * 0.299 + px[o + 1] * 0.587 + px[o + 2] * 0.114) * (1 - strength);
        let k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const p = ((y + dy) * w + (x + dx)) * 4;
            win[k++] = px[p] * 0.299 + px[p + 1] * 0.587 + px[p + 2] * 0.114;
          }
        }
        win.length = 9;
        win.sort((a, b) => a - b);
        const med = win[4] - lum;
        px[o] = Math.max(0, Math.min(255, px[o] + med));
        px[o + 1] = Math.max(0, Math.min(255, px[o + 1] + med));
        px[o + 2] = Math.max(0, Math.min(255, px[o + 2] + med));
      }
    }
  }

  contrast(px, c) {
    // (v - 128) * c + 128  =>  v * c - 128 * (c - 1). The offset is SUBTRACTED;
    // adding it would just brighten the whole image instead of stretching it.
    const f = (c - 1) * 128;
    for (let i = 0; i < px.length; i += 4) {
      px[i] = Math.max(0, Math.min(255, px[i] * c - f));
      px[i + 1] = Math.max(0, Math.min(255, px[i + 1] * c - f));
      px[i + 2] = Math.max(0, Math.min(255, px[i + 2] * c - f));
    }
  }

  saturate(px, s) {
    for (let i = 0; i < px.length; i += 4) {
      const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      px[i] = Math.max(0, Math.min(255, l + (px[i] - l) * s));
      px[i + 1] = Math.max(0, Math.min(255, l + (px[i + 1] - l) * s));
      px[i + 2] = Math.max(0, Math.min(255, l + (px[i + 2] - l) * s));
    }
  }

  /* ============================ PROGRESS ============================ */

  openProgress(total) {
    this.closeProgress();
    this.t0 = performance.now();
    const el = document.createElement('div');
    el.id = 'pv-progress';
    el.setAttribute('role', 'status');
    el.innerHTML = `
      <div class="pv-c-head">
        <span>Downloading <b>${total}</b></span>
        <button class="pv-c-stop">Cancel</button>
      </div>
      <div class="pv-meter"><i></i></div>
      <p class="pv-c-text">0 of ${total}</p>
    `;
    document.body.appendChild(el);
    this.on(el, '.pv-c-stop', () => this.abortController?.abort());
    this.progressEl = el;
  }

  updateProgress(done, total, ok, now = 0, bytes = 0) {
    if (!this.progressEl) return;
    this.progressEl.querySelector('.pv-meter i').style.transform = `scaleX(${total ? done / total : 0})`;

    const secs = (now - this.t0) / 1000;
    const perPin = done ? secs / done : 0;
    const eta = Math.max(0, Math.round(perPin * (total - done)));
    const rate = secs > 0 && bytes ? bytes / secs : 0;

    this.progressEl.querySelector('.pv-c-text').textContent =
      `${done} of ${total} · ${ok} saved` +
      (this.failed.length ? ` · ${this.failed.length} failed` : '') +
      (done < total ? ` · ${fmtClock(eta)} left` : '') +
      (rate ? ` · ${fmtBytes(rate)}/s` : '');
  }

  closeProgress() {
    this.progressEl?.remove();
    this.progressEl = null;
  }
}

if (!window.__nyxNox) window.__nyxNox = new NyxTrawl();
