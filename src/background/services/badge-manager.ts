// ============================================================
//  All-Downloader — Badge, Dashboard & Notification Service
// ============================================================
import { DOWNLOAD_STATE } from '../../shared/constants.js';
import type { DownloadItem, DownloadState } from '../../shared/types.js';

export function updateBadge(downloads: Iterable<DownloadItem>): void {
  const ACTIVE_STATES: DownloadState[] = [
    DOWNLOAD_STATE.QUEUED,
    DOWNLOAD_STATE.CONNECTING,
    DOWNLOAD_STATE.DOWNLOADING,
    DOWNLOAD_STATE.PAUSED,
    DOWNLOAD_STATE.MERGING,
    DOWNLOAD_STATE.VERIFYING,
  ] as DownloadState[];

  const activeCount = [...downloads].filter(
    (dl: any) => ACTIVE_STATES.includes(dl.status || dl.state)
  ).length;

  try {
    if (typeof chrome === 'undefined' || !chrome.action) return;

    if (activeCount > 0) {
      const p1: any = chrome.action.setBadgeBackgroundColor({ color: '#219ebc' });
      const p2: any = chrome.action.setBadgeText({ text: String(activeCount) });
      if (p1 && typeof p1.catch === 'function') p1.catch(() => {});
      if (p2 && typeof p2.catch === 'function') p2.catch(() => {});
    } else {
      const p: any = chrome.action.setBadgeText({ text: '' });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch {
    // Ignore when chrome.action is unavailable in worker/test context
  }
}

export function broadcastMessage(payload: Record<string, any>): void {
  try {
    const p = chrome.runtime?.sendMessage(payload);
    if (p && typeof (p as any).catch === 'function') {
      (p as any).catch(() => {});
    }
  } catch {
    // Ignore when popup/dashboard is closed
  }
}

export function openDashboard(view?: string): void {
  const baseUrl = chrome.runtime.getURL('src/dashboard/dashboard.html');
  const targetUrl = view ? `${baseUrl}?view=${encodeURIComponent(view)}` : baseUrl;
  chrome.tabs.query({ url: `${baseUrl}*` }, (tabs) => {
    if (tabs && tabs.length > 0 && tabs[0]?.id) {
      const updateOpts: chrome.tabs.UpdateProperties = view && tabs[0].url !== targetUrl
        ? { url: targetUrl, active: true }
        : { active: true };
      chrome.tabs.update(tabs[0].id, updateOpts);
      if (tabs[0].windowId) {
        chrome.windows?.update(tabs[0].windowId, { focused: true });
      }
    } else {
      chrome.tabs.create({ url: targetUrl });
    }
  });
}

export function showNotification(title: string, message: string): void {
  try {
    if (typeof chrome === 'undefined' || !chrome.notifications?.create) return;
    const p: any = chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime?.getURL ? chrome.runtime.getURL('src/assets/icons/icon48.png') : '',
      title,
      message,
    });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    // Ignore notification errors in test or headless environments
  }
}
