import { MSG, DOWNLOAD_STATE, UI, MAX_CHUNKABLE_SIZE_BYTES } from '../../shared/constants.js';
import { isValidUrl, safeCssEscape } from '../../shared/utils.js';
import { streamChunksToDisk } from '../../shared/direct-saver.js';
import { getChunkCount } from '../../background/storage.js';
import { sendMsg } from './api.js';
import { downloads, getAllDownloads } from './state.js';
import { $urlInput, $filenameInput, hideModal, $list, $empty } from './dom.js';
import { updateItem, updateStatusBar } from './renderer.js';

export async function pauseDl(id: string): Promise<void> {
  if (downloads[id]) {
    downloads[id].state = DOWNLOAD_STATE.PAUSED;
    downloads[id].status = DOWNLOAD_STATE.PAUSED;
    downloads[id].speed = 0;
    downloads[id].eta = null;
    updateItem(id);
    updateStatusBar();
  }
  await sendMsg({ type: MSG.PAUSE_DOWNLOAD, id });
}

export async function resumeDl(id: string): Promise<void> {
  if (downloads[id]) {
    downloads[id].state = DOWNLOAD_STATE.CONNECTING;
    downloads[id].status = DOWNLOAD_STATE.CONNECTING;
    updateItem(id);
    updateStatusBar();
  }
  await sendMsg({ type: MSG.RESUME_DOWNLOAD, id });
}

export async function cancelDl(id: string): Promise<void> {
  if (downloads[id]) {
    downloads[id].state = DOWNLOAD_STATE.CANCELLED;
    downloads[id].status = DOWNLOAD_STATE.CANCELLED;
    downloads[id].speed = 0;
    downloads[id].eta = null;
    updateItem(id);
    updateStatusBar();
  }
  await sendMsg({ type: MSG.CANCEL_DOWNLOAD, id });
}

export async function deleteDl(id: string): Promise<void> {
  delete downloads[id];
  $list.querySelector(`.dl-item[data-id="${safeCssEscape(id)}"]`)?.remove();
  const remaining = getAllDownloads()
    .sort((a: any, b: any) => b.createdAt - a.createdAt)
    .slice(0, UI.POPUP_MAX_VISIBLE);
  $empty.style.display = remaining.length === 0 ? 'flex' : 'none';
  updateStatusBar();
  await sendMsg({ type: MSG.DELETE_DOWNLOAD, id });
}

export async function retryDl(id: string): Promise<void> {
  if (downloads[id]) {
    downloads[id].state = DOWNLOAD_STATE.CONNECTING;
    downloads[id].status = DOWNLOAD_STATE.CONNECTING;
    downloads[id].error = null;
    downloads[id].errorMessage = null;
    downloads[id].percent = 0;
    downloads[id].progress = 0;
    downloads[id].received = 0;
    downloads[id].receivedBytes = 0;
    updateItem(id);
    updateStatusBar();
  }
  await sendMsg({ type: MSG.RETRY_DOWNLOAD, id });
}

export async function showInFolder(id: string): Promise<void> {
  await sendMsg({ type: MSG.SHOW_IN_FOLDER, id });
}

export async function openFile(id: string): Promise<void> {
  const dl = downloads[id];
  if (!dl) return;

  const tryOpenChromeId = (chromeId: number): boolean => {
    try {
      const p: any = chrome.downloads.open(chromeId);
      if (p && typeof p.catch === 'function') {
        p.catch(() => chrome.downloads.show?.(chromeId));
      }
      if (chrome.runtime.lastError) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  // 1. Direct synchronous open if chromeDownloadId is already known
  if (dl.chromeDownloadId && typeof chrome !== 'undefined' && typeof chrome.downloads?.open === 'function') {
    if (tryOpenChromeId(dl.chromeDownloadId)) {
      return;
    }
  }

  // 2. Resolve download directly in the popup extension page within active user gesture
  if (typeof chrome !== 'undefined' && typeof chrome.downloads?.search === 'function') {
    try {
      const filename = dl.filename || dl.savePath || '';
      const safeBase = filename.split(/[\\/]/).pop() || filename;

      chrome.downloads.search(
        { limit: 30, orderBy: ['-startTime'] },
        (results) => {
          if (chrome.runtime?.lastError || !results || results.length === 0) {
            showInFolder(id);
            return;
          }

          const match = results.find(r =>
            (dl.chromeDownloadId && r.id === dl.chromeDownloadId) ||
            (safeBase && r.filename && (r.filename.endsWith('/' + safeBase) || r.filename.endsWith('\\' + safeBase) || r.filename === safeBase)) ||
            (r.url && (r.url === dl.url || r.finalUrl === dl.url))
          );

          if (match) {
            dl.chromeDownloadId = match.id;
            if (!tryOpenChromeId(match.id)) {
              chrome.downloads.show(match.id);
            }
          } else {
            showInFolder(id);
          }
        }
      );
      return;
    } catch {
      // Fall through to show in folder
    }
  }

  showInFolder(id);
}

export async function pauseAll(): Promise<void> {
  const active = getAllDownloads().filter(d => (d.status || d.state) === DOWNLOAD_STATE.DOWNLOADING);
  for (const dl of active) await pauseDl(dl.id);
}

export async function startManualDownload(): Promise<void> {
  const url = $urlInput.value.trim();
  const wrapper = $urlInput.closest('.input-wrapper') as HTMLElement | null;
  if (!isValidUrl(url)) {
    if (wrapper) {
      wrapper.style.background = '#fee2e2';
      setTimeout(() => { wrapper.style.background = ''; }, 1200);
    }
    $urlInput.focus();
    return;
  }
  const filename = $filenameInput.value.trim() || undefined;
  hideModal();
  await sendMsg({ type: MSG.START_DOWNLOAD, payload: { url, filename } });
}

export async function openDashboard(view: string = 'settings'): Promise<void> {
  const baseUrl = chrome.runtime.getURL('src/dashboard/dashboard.html');
  const targetUrl = view ? `${baseUrl}?view=${encodeURIComponent(view)}` : baseUrl;

  if (chrome.tabs && chrome.tabs.create) {
    try {
      chrome.tabs.query({ url: `${baseUrl}*` }, (existingTabs) => {
        if (chrome.runtime.lastError) {
          chrome.tabs.create({ url: targetUrl }, () => window.close());
          return;
        }

        if (existingTabs && existingTabs.length > 0 && existingTabs[0]?.id) {
          chrome.tabs.update(existingTabs[0].id, { url: targetUrl, active: true }, () => {
            if (existingTabs[0]?.windowId) {
              chrome.windows?.update(existingTabs[0].windowId, { focused: true }, () => window.close());
            } else {
              window.close();
            }
          });
        } else {
          chrome.tabs.create({ url: targetUrl }, () => window.close());
        }
      });
      return;
    } catch (e) {
      console.warn('[Popup] Direct tabs API failed, falling back to message:', e);
    }
  }

  // Fallback to background service worker message
  await sendMsg({ type: MSG.OPEN_DASHBOARD, view });
  setTimeout(() => window.close(), 100);
}

export async function saveDlToDisk(id: string): Promise<void> {
  const dl = downloads[id];
  if (!dl) return;

  const totalSize = dl.filesize || dl.total || dl.receivedBytes || dl.received || 0;

  // Extension popups in Chrome are destroyed as soon as the user clicks outside or switches
  // windows (e.g. to File Explorer). This terminates multi-gigabyte ISO streaming mid-write.
  // For files >= 500MB, open the persistent Dashboard tab where saving runs safely with live progress.
  if (totalSize >= 500 * 1024 * 1024) {
    await openDashboard('downloads');
    return;
  }

  const itemEl = $list.querySelector(`.dl-item[data-id="${safeCssEscape(id)}"]`) as HTMLElement | null;
  const btn = itemEl?.querySelector('.ctrl-save-disk') as HTMLButtonElement | null;
  if (btn) {
    btn.classList.add('loading');
    btn.disabled = true;
  }

  const speedEl = itemEl?.querySelector('.dl-speed') as HTMLElement | null;
  const fillEl  = itemEl?.querySelector('.dl-progress-fill') as HTMLElement | null;
  if (speedEl) speedEl.textContent = 'Saving to disk…';

  try {
    const chunkCount = dl.totalChunks || dl.chunkCount || (await getChunkCount(id)) || 1;

    const res = await streamChunksToDisk(
      id,
      dl.filename,
      chunkCount,
      totalSize,
      dl.mimeType || undefined,
      (_written, _total, pct) => {
        if (speedEl) speedEl.textContent = `Saving ${pct}%`;
        if (fillEl)  fillEl.style.width = `${pct}%`;
      }
    );

    if (res.success) {
      dl.isReadyToSave = false;
      dl.state = DOWNLOAD_STATE.COMPLETED;
      dl.status = DOWNLOAD_STATE.COMPLETED;
      dl.percent = 100;
      dl.progress = 100;
      updateItem(id);
      updateStatusBar();
    } else if (res.cancelled) {
      if (speedEl) speedEl.textContent = 'Ready to Save';
    } else if (res.isCorrupted) {
      console.error('[ADL Save to Disk Integrity Error]:', res.error);
      dl.errorMessage = res.error;
      alert(`Corrupted Download: ${res.error}`);
      dl.isReadyToSave = true;
      if (speedEl) speedEl.textContent = 'Corrupted — Retry';
      updateItem(id);
    } else if (res.isFileLockError && totalSize > 0 && totalSize < MAX_CHUNKABLE_SIZE_BYTES) {
      if (speedEl) speedEl.textContent = 'Saving…';
      const fallbackRes = await sendMsg({ type: MSG.SAVE_VIA_BROWSER, id });
      if (fallbackRes?.ok) {
        dl.isReadyToSave = false;
        dl.state = DOWNLOAD_STATE.MERGING;
        dl.status = DOWNLOAD_STATE.MERGING;
        updateItem(id);
        updateStatusBar();
        return;
      }
      console.error('[ADL Save to Disk Fallback Error]:', fallbackRes?.error || res.error);
      alert(`Save failed: ${res.error}`);
      dl.isReadyToSave = true;
      if (speedEl) speedEl.textContent = 'Ready to Save';
      updateItem(id);
    } else {
      console.error('[ADL Save to Disk Error]:', res.error);
      alert(`Save failed: ${res.error}`);
      dl.isReadyToSave = true;
      if (speedEl) speedEl.textContent = 'Ready to Save';
      updateItem(id);
    }
  } catch (err: any) {
    console.error('[ADL Save to Disk Exception]:', err);
    alert(`Save failed: ${err?.message || err}`);
    dl.isReadyToSave = true;
    if (speedEl) speedEl.textContent = 'Ready to Save';
    updateItem(id);
  } finally {
    if (btn) {
      btn.classList.remove('loading');
      btn.disabled = false;
    }
  }
}
