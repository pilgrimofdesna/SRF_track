// Opens the recorder page, or brings it to the front if it is already open.
'use strict';

async function openRecorder() {
  const url = chrome.runtime.getURL('recorder.html');
  try {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
    const c = ctx.find(x => (x.documentUrl || '').startsWith(url));
    if (c && c.tabId >= 0) {
      await chrome.tabs.update(c.tabId, { active: true });
      if (c.windowId >= 0) await chrome.windows.update(c.windowId, { focused: true });
      return;
    }
  } catch (e) { /* fall through and open a new one */ }
  await chrome.tabs.create({ url });
}

chrome.action.onClicked.addListener(() => { openRecorder(); });

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.sr4 && msg.type === 'open-recorder') {
    openRecorder().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  // Everything else is for the recorder page: no reply from here, so the page's reply is the one used.
  return false;
});
