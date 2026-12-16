/**
 * X (Twitter) Video Downloader - Service Worker
 * Handles file downloads, tab media persistence, and icon badges.
 * Ephemeral Manifest V3 compliant (persists state in chrome.storage.local).
 */

// Register MAIN-world interceptor via scripting API (required for Safari, which ignores manifest world:"MAIN")
async function ensureMainWorldInterceptor() {
  if (!chrome.scripting || typeof chrome.scripting.registerContentScripts !== 'function') return;
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: ['x-downloader-main-interceptor'] });
    if (existing && existing.length > 0) return;
    await chrome.scripting.registerContentScripts([{
      id: 'x-downloader-main-interceptor',
      matches: ['https://x.com/*', 'https://twitter.com/*'],
      js: ['scripts/interceptor.js'],
      runAt: 'document_start',
      world: 'MAIN'
    }]);
  } catch (err) {
    // Already registered or unsupported
  }
}

async function injectInterceptorIntoTab(tabId, url) {
  if (!tabId || !url) return;
  if (!url.startsWith('https://x.com/') && !url.startsWith('https://twitter.com/')) return;
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['scripts/interceptor.js'],
      world: 'MAIN'
    });
  } catch (err) {
    // Tab might not be ready or permitted yet
  }
}

// Set initial defaults on install
chrome.runtime.onInstalled.addListener(async () => {
  await ensureMainWorldInterceptor();
  const current = await chrome.storage.local.get(['autoDownloadBest', 'filenameFormat']);
  if (current.autoDownloadBest === undefined) {
    await chrome.storage.local.set({
      autoDownloadBest: false,
      filenameFormat: 'user_id_quality'
    });
  }
});

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureMainWorldInterceptor();
  });
}

// Also ensure registration whenever the service worker wakes up
ensureMainWorldInterceptor();

// Update extension icon badge for active tab
async function updateBadge(tabId, count) {
  try {
    if (!tabId || tabId < 0) return;
    if (count > 0) {
      await chrome.action.setBadgeText({ tabId, text: String(count) });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#1d9bf0' });
    } else {
      await chrome.action.setBadgeText({ tabId, text: '' });
    }
  } catch (err) {
    // Tab might have closed
  }
}

// Clean up tab storage when tab is closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await chrome.storage.local.remove(`tab_media_${tabId}`);
});

// Reset badge and storage on navigation, and ensure MAIN-world interceptor is active
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    await updateBadge(tabId, 0);
    await injectInterceptorIntoTab(tabId, changeInfo.url || tab?.url);
  } else if (changeInfo.status === 'complete') {
    await injectInterceptorIntoTab(tabId, tab?.url);
  }
});

// Handle incoming messages
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.action) return false;

  // 1. Download Media File
  if (message.action === 'DOWNLOAD_MEDIA') {
    const { url, filename } = message;
    if (!url) {
      sendResponse({ success: false, error: 'No URL provided' });
      return false;
    }

    // Safari Web Extensions do not support chrome.downloads; signal caller to use Blob download
    if (!chrome.downloads || typeof chrome.downloads.download !== 'function') {
      sendResponse({ success: false, fallback: 'blob', error: 'downloads API unavailable' });
      return false;
    }

    chrome.downloads.download({
      url: url,
      filename: filename || 'x_video.mp4',
      saveAs: false,
      conflictAction: 'uniquify'
    }, (downloadId) => {
      if (chrome.runtime.lastError) {
        console.error('Download error:', chrome.runtime.lastError);
        sendResponse({ success: false, fallback: 'blob', error: chrome.runtime.lastError.message });
      } else {
        sendResponse({ success: true, downloadId });
      }
    });

    return true; // Keep channel open for async response
  }

  // 2. Update Media List from Content Script
  if (message.action === 'UPDATE_TAB_MEDIA') {
    const tabId = sender.tab?.id;
    if (tabId) {
      const videos = message.videos || [];
      chrome.storage.local.set({ [`tab_media_${tabId}`]: videos });
      updateBadge(tabId, videos.length);
    }
    sendResponse({ success: true });
    return false;
  }

  // 3. Query Media List for a Specific Tab (called by Popup)
  if (message.action === 'GET_CACHED_TAB_MEDIA') {
    const tabId = message.tabId;
    (async () => {
      const key = `tab_media_${tabId}`;
      const data = await chrome.storage.local.get(key);
      sendResponse({ videos: data[key] || [] });
    })();
    return true; // async
  }

  return false;
});
