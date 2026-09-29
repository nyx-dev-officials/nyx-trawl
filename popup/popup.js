const statusEl = document.getElementById('status');
const goSelect = document.getElementById('goSelect');
const openOpts = document.getElementById('openOpts');
const buildEl = document.getElementById('build');

// Two copies of this extension exist on this machine with the same name. A
// visible version stamp is the only reliable way to tell which one Chrome
// actually loaded, instead of guessing from console messages.
(async () => {
  try {
    const m = chrome.runtime.getManifest();
    if (buildEl) buildEl.textContent = `v${m.version}`;
  } catch { /* not fatal */ }
})();

function setStatus(text, kind = '') {
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.className = `status ${kind}`.trim();
}

function onPinterest(tab) {
  if (goSelect) {
    goSelect.disabled = false;
    goSelect.onclick = () => {
      try {
        chrome.tabs.sendMessage(tab.id, { action: 'enterSelectMode' }, reply => {
          // A missing receiver means the content script is not on this tab —
          // usually it has not been injected yet after an extension reload.
          const err = chrome.runtime.lastError;
          if (err) {
            setStatus('Reload the Pinterest tab, then try again.', 'err');
            return;
          }
          window.close();
        });
      } catch {
        setStatus('Reload the Pinterest tab, then try again.', 'err');
      }
    };
  }
}

chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
  // lastError is only readable synchronously inside this callback, and it has
  // to be read even when it is unset or Chrome logs "Unchecked
  // runtime.lastError". With no "tabs" permission the URL is hidden for pages
  // we lack host access to, which arrives as lastError rather than as an
  // undefined tab.
  const err = chrome.runtime.lastError;
  if (err) {
    setStatus('Could not read this tab. Reload the extension, then try again.', 'err');
    if (goSelect) goSelect.disabled = true;
    return;
  }

  const tab = tabs && tabs[0];
  const url = (tab && tab.url) || '';

  if (!/^https?:\/\/[^/]*pinterest\.com/.test(url)) {
    setStatus('This page is not Pinterest. Open a board, profile or search first.', 'err');
    if (goSelect) goSelect.disabled = true;
    return;
  }

  setStatus('Ready. Click below, then click the pins you want.', 'ok');
  onPinterest(tab);
});

if (openOpts) {
  openOpts.onclick = () => {
    chrome.runtime.openOptionsPage(() => {
      const err = chrome.runtime.lastError;
      if (err) setStatus('Could not open settings.', 'err');
    });
    window.close();
  };
}
