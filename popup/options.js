const KEYS = [
  'theme', 'fileNaming', 'maxSelection',
  'includeCsv', 'includeImages', 'includeVideos', 'includeGifs',
  'concurrency', 'showBadges', 'notifyOnDone', 'autoResume', 'confirmOnDownload',
  'enhanceOn', 'outputFormat', 'upscaleTo', 'sharpen', 'radius', 'denoise',
  'contrast', 'saturation', 'quality', 'maxRetries', 'sizeTarget'
];

const NUMERIC = new Set([
  'maxSelection', 'concurrency', 'upscaleTo', 'sharpen', 'radius', 'denoise',
  'contrast', 'saturation', 'quality', 'maxRetries', 'sizeTarget'
]);

// Anything the old build persisted that no longer exists.
const STALE = ['exportFormat', 'includeMetadata'];
const savedEl = document.getElementById('saved');
let saveTimer;

function read() {
  const out = {};
  for (const key of KEYS) {
    const el = document.getElementById(key);
    if (!el) continue;
    if (el.type === 'checkbox') out[key] = el.checked;
    else if (NUMERIC.has(key)) out[key] = parseInt(el.value, 10) || 0;
    else out[key] = el.value;
  }
  return out;
}

function flashSaved() {
  savedEl.classList.add('show');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => savedEl.classList.remove('show'), 1400);
}

function commit() {
  chrome.storage.local.set(read()).then(flashSaved);
}

chrome.storage.local.get(KEYS).then(vals => {
  for (const key of KEYS) {
    const el = document.getElementById(key);
    if (!el || vals[key] === undefined) continue;
    if (el.type === 'checkbox') el.checked = vals[key];
    else el.value = vals[key];
  }
});

// Drop the removed ZIP option so an old profile can't resurrect it.
chrome.storage.local.remove(STALE);

for (const key of KEYS) {
  const el = document.getElementById(key);
  if (!el) continue;
  el.addEventListener('change', commit);
  el.addEventListener('input', () => {
    if (el.type === 'number' || el.tagName === 'SELECT') commit();
  });
}

document.getElementById('reset').onclick = () => {
  chrome.storage.local.remove(KEYS).then(() => location.reload());
};
