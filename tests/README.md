# Nyx Trawl tests

    node test.js
    node test_loop.js
    node test_chunk.js
    node test_enhance.js
    node test_format.js
    node test_pipeline.js
    node test_structure.js

| file | covers |
|---|---|
| `test.js` | capture, recycling-proof store, selection, CSV, resolution ladder |
| `test_loop.js` | mass-collect loop: chunk prompts, stop, finite pages, no hangs |
| `test_chunk.js` | 100-pin chunking and the independent image/video/gif filters |
| `test_enhance.js` | unsharp mask, denoise, contrast, saturation, box blur |
| `test_format.js` | magic-byte sniffing, alpha sampling, extension-from-bytes |
| `test_pipeline.js` | save pipeline: one file per pin, retries, backoff, abort, memory, naming |
| `test_structure.js` | duplicate methods, dead code, phantom selectors, settings drift, CSS bans, docked-surface overlap, bar width |

## `test_structure.js` exists because of a real bug

An edit once appended a second `estimateSize` instead of replacing the first.
JavaScript silently uses the earlier definition, so the feature just quietly did
nothing — the new one with the size projection was dead. It is now checked
automatically, along with dead methods, selectors that resolve to nothing, and
settings used in code but missing from `DEFAULTS`. It also asserts the docked
surfaces (bar, progress card, toast) each get their own vertical clearance, and
that the bar keeps at most five controls outside the overflow menu.

## Encoder probing is verified in the browser, not here

Node has no `OffscreenCanvas`, so the format encoder probe cannot run in these
suites. It was executed against real Chrome via DevTools — 16/16 passed.

Confirmed on this machine:

- encoders available: jpeg `true`, webp `true`, png `true`, avif `false`
- asking `convertToBlob({ type: 'image/avif' })` silently returns `image/png`
- `resolveFormat('image/avif')` substitutes webp, so PNG bytes never land in a
  file named `.avif`
- webp came out 57% smaller than jpeg at equal quality (1022 vs 2389 bytes)

Re-run it by evaluating `probeEncoders` / `resolveFormat` from
`content/content.js` on any page.

## ui-review.html

Open it directly to drive the bar through every state without reloading the
extension:

    file:///C:/Users/bian/nyx-trawl/tests/ui-review.html

Buttons cover empty / 1 / 47 / 500 selected, the menu, the panel, dark mode,
enhance, retry, progress, and the chunk prompt. Bar width and row count print to
the console.

## Downloads go through the service worker

    content script --data: URL--> service worker --chrome.downloads--> Downloads/NyxTrawl/<board>/<file>

Two things had to be true for files to land in a folder, and both were broken
before:

1. **The URL must be a `data:` URL.** A `blob:` created in a content script is
   scoped to the page origin, so the extension cannot resolve it.
2. **The call must come from the service worker.** `chrome.downloads` is not
   reliably exposed to a content script, and the `<a download>` fallback drops
   any folder path because browsers strip slashes from it.

Tests 10 and 12 assert both, so a regression fails loudly instead of quietly
scattering files into the Downloads root.

## The folder is set, not just the filename

    chrome.downloads.setDownloadBehavior({ downloadPath: 'NyxTrawl/<board>' })

Passing `NyxTrawl/<board>/<file>` in the `filename` option has to survive every
hop between the content script, the worker and the download API. It kept getting
lost, and files landed loose in the Downloads root. Setting the *download
directory* is unconditional: whatever starts a download, it lands in the folder.

The self-test in the menu reports which stage failed, if any:

| message | meaning |
|---|---|
| `Folders work — <path>` | the directory is being honoured |
| `Chrome ignored the folder. Landed at: <path>` | downloads work, the directory is not applied |
| `Folder saving failed at the setDownloadBehavior step` | the API is unavailable |
