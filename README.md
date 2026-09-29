# Nyx Trawl

A Chrome extension for grabbing Pinterest pins in bulk. Scans a board, search
or profile, lets you pick what you want, and saves it to disk as a ZIP.

Everything runs locally. No account, no server, no upload.

## What it does

- **Mass collect** — scans in chunks of 100 and asks whether to keep going, so
  there is no silent ceiling on how many pins you can pull from one board.
- **Selection** — select everything found, only what's on screen, only what's
  new since the last scan, or invert. Undo puts it back.
- **Full-size sources** — walks `originals → 736x → 564x`, because Pinterest
  403s the `originals` variant for roughly a third of pins.
- **ZIP export** — more than one pin becomes one archive, a single pin stays a
  single image. A CSV of source links rides inside the archive.
- **WebP by default** — smaller than JPEG at matched quality, keeps
  transparency, and has a quality dial so the byte budget costs quality rather
  than pixels.
- **Local enhancement** (off by default) — unsharp mask, denoise, contrast and
  saturation, plus a smoothing upscale. It amplifies detail that is already in
  the file; it cannot invent detail that was never captured.
- **Stable storage** — Pinterest recycles DOM nodes on scroll, so records are
  keyed by image hash and snapshotted at capture time rather than re-read later.

## Install from source

1. Clone this repo.
2. Open `chrome://extensions`.
3. Turn on **Developer mode**.
4. **Load unpacked** and select the repository root.

There is no build step and no bundler. It is plain ES modules, HTML and CSS.

## Tests

No framework, no dependencies — just Node, plus Puppeteer for the two suites
that need a real browser.

```bash
node tests/test.js           # scanner and DOM-recycling behaviour
node tests/test_loop.js      # rescan loop
node tests/test_chunk.js     # chunked collection
node tests/test_enhance.js   # pixel routines, on real image data
node tests/test_format.js    # format sniffing
node tests/test_pipeline.js  # save pipeline: ordering, retries, ZIP vs single
node tests/test_budget.js    # byte-budget search
node tests/test_zip.js       # ZIP format, verified with the system unzip
node tests/test_structure.js # no dead code, no drift between layers
node tests/test_layout.js    # renders the bar in a real browser and measures it
```

Two suites need Chrome, launched through Puppeteer from the parent directory:

```bash
cd ..
node nyx-trawl/tests/test_layout.js
node nyx-trawl/tests/bench.js           # where the time actually goes
node nyx-trawl/tests/bench-upscale.js   # cost of the upscale floor
```

`tests/ui-review.html` is a static fixture for looking at the bar without a
Pinterest tab. Run `node tests/sync-fixture.js` after changing the bar markup,
because the fixture is a copy and will otherwise drift.

## How a save happens

```
fetch → measure → one decode → filters (if on) → one or two encodes
      → ZIP archive (if >1 pin) → chrome.downloads → Downloads/NyxTrawl/<board>/
```

The service worker is a fallback only. The content script tries
`chrome.downloads` first, because that path is synchronous and cannot be
defeated by a sleeping worker. The worker exists to fetch and encode without
shipping image bytes through a message channel.

## Licence

MIT. See [LICENSE](LICENSE).

Built on top of [PinGrabber](https://github.com/mukhbit0/PinGrabber) by
mukhbit0, also MIT. Substantial parts of the original — the scanner, the
selection model, the save pipeline — came from there and are credited in the
source history.
