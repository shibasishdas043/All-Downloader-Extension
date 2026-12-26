// ============================================================
//  All-Downloader — Dashboard Main Controller
// ============================================================
import { MSG, DOWNLOAD_STATE } from '../shared/constants.js';
import {
  state,
  sendMsg,
  bindNav,
  updateSidebarStats,
  updateBadges,
  bindTopbar,
  bindFilters,
  bindModal,
  bindBulkActions,
  renderDownloadsTable,
  updateTableRowState,
  bindTableDelegation,
  queueProgressUpdate,
  renderHistory,
  bindHistory,
  renderQueue,
  bindQueue,
  renderStats,
  loadSettingsUI,
  bindSettings,
} from './modules/index.js';

export function renderView(view: string): void {
  state.currentView = view;
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById(`view-${view}`)?.classList.add('active');

  // Keep sidebar navigation in sync
  document.querySelectorAll('.nav-item').forEach(b => {
    b.classList.toggle('active', (b as HTMLElement).dataset.view === view);
  });

  // Memory optimization: deallocate canvas backing store when switching away from stats
  if (view !== 'stats') {
    const canvas = document.getElementById('chart-category') as HTMLCanvasElement | null;
    if (canvas && (canvas.width > 1 || canvas.height > 1)) {
      canvas.width = 1;
      canvas.height = 1;
    }
  }

  const titles: Record<string, [string, string]> = {
    downloads: ['Downloads', 'All active & recent'],
    queue:     ['Queue', 'Manage download order & scheduling'],
    history:   ['History', 'Completed & past downloads'],
    stats:     ['Statistics', 'Lifetime download analytics'],
    settings:  ['Settings', 'Configure All Downloader'],
  };

  const [title, sub] = titles[view] || ['Dashboard', ''];
  const titleEl = document.getElementById('page-title');
  const subEl = document.getElementById('page-subtitle');
  if (titleEl) titleEl.textContent = title;
  if (subEl) subEl.textContent = sub;

  if (view === 'downloads') renderDownloadsTable();
  if (view === 'history')   renderHistory();
  if (view === 'stats')     renderStats();
  if (view === 'settings')  loadSettingsUI();
  if (view === 'queue')     renderQueue();
}

export function handleSWMessage(msg: any): void {
  switch (msg.type) {
    case MSG.DOWNLOAD_ADDED:
      if (!msg.download.state && msg.download.status) msg.download.state = msg.download.status;
      if (!msg.download.status && msg.download.state) msg.download.status = msg.download.state;
      state.downloads[msg.download.id] = msg.download;
      if (state.currentView === 'downloads') renderDownloadsTable();
      if (state.currentView === 'queue') renderQueue();
      if (state.currentView === 'stats') renderStats();
      updateSidebarStats();
      updateBadges();
      break;

    case MSG.DOWNLOAD_RESUMED:
      if (state.downloads[msg.id]) {
        (state.downloads[msg.id] as any).autoReconnecting = false;
        if (msg.download) Object.assign(state.downloads[msg.id], msg.download);
        if (state.downloads[msg.id].state !== DOWNLOAD_STATE.QUEUED && state.downloads[msg.id].state !== DOWNLOAD_STATE.DOWNLOADING) {
          state.downloads[msg.id].state = DOWNLOAD_STATE.CONNECTING;
          state.downloads[msg.id].status = DOWNLOAD_STATE.CONNECTING;
        }
        state.downloads[msg.id].error = null;
        state.downloads[msg.id].errorMessage = null;
        updateTableRowState(msg.id);
        if (state.currentView === 'queue') renderQueue();
        if (state.currentView === 'history') renderHistory();
        if (state.currentView === 'stats') renderStats();
        updateSidebarStats();
        updateBadges();
      }
      break;

    case MSG.DOWNLOAD_AUTO_RETRY:
      if (state.downloads[msg.id]) {
        (state.downloads[msg.id] as any).autoReconnecting = true;
        state.downloads[msg.id].state = DOWNLOAD_STATE.PAUSED;
        state.downloads[msg.id].status = DOWNLOAD_STATE.PAUSED;
        state.downloads[msg.id].speed = 0;
        state.downloads[msg.id].errorMessage = msg.errorMessage || `Connection lost — reconnecting (${msg.attempt}/5)…`;
        if (state.currentView === 'downloads') {
          updateTableRowState(msg.id);
        }
        updateSidebarStats();
        updateBadges();
      }
      break;

    case MSG.DOWNLOAD_PROGRESS:
      if (!state.downloads[msg.id]) {
        state.downloads[msg.id] = {
          id: msg.id,
          filename: msg.filename || 'download',
          url: msg.url || '',
          createdAt: Date.now(),
          state: msg.state || DOWNLOAD_STATE.DOWNLOADING,
          status: msg.state || DOWNLOAD_STATE.DOWNLOADING,
          received: msg.received ?? 0,
          receivedBytes: msg.received ?? 0,
          total: msg.total ?? 0,
          filesize: msg.total ?? 0,
          percent: msg.percent ?? 0,
          progress: msg.percent ?? 0,
          speed: msg.speed ?? 0,
          eta: msg.eta ?? null,
          ...(msg.category ? { category: msg.category } : {}),
          ...(msg.mimeType !== undefined ? { mimeType: msg.mimeType } : {}),
          ...(msg.segments ? { segments: msg.segments } : {}),
          ...(msg.totalChunks ? { totalChunks: msg.totalChunks } : {}),
        };
        if (state.currentView === 'downloads') renderDownloadsTable();
      } else {
        const curState = state.downloads[msg.id].state || state.downloads[msg.id].status;
        const nextState = msg.state || DOWNLOAD_STATE.DOWNLOADING;
        const isSavingTransition =
          curState === DOWNLOAD_STATE.PAUSED &&
          (nextState === DOWNLOAD_STATE.MERGING || nextState === DOWNLOAD_STATE.VERIFYING);
        if (
          !isSavingTransition &&
          [DOWNLOAD_STATE.PAUSED, DOWNLOAD_STATE.CANCELLED, DOWNLOAD_STATE.COMPLETED, DOWNLOAD_STATE.ERROR].includes(curState)
        ) {
          break;
        }
        (state.downloads[msg.id] as any).autoReconnecting = false;
        const prevState = curState;
        Object.assign(state.downloads[msg.id], {
          state: nextState,
          status: nextState,
          ...(nextState === DOWNLOAD_STATE.MERGING || nextState === DOWNLOAD_STATE.VERIFYING
            ? { isReadyToSave: false }
            : {}),
          ...(msg.received !== undefined ? { received: msg.received, receivedBytes: msg.received } : {}),
          ...(msg.total !== undefined ? { total: msg.total, filesize: msg.total } : {}),
          ...(msg.percent !== undefined ? { percent: msg.percent, progress: msg.percent } : {}),
          ...(msg.speed !== undefined ? { speed: msg.speed } : {}),
          ...(msg.eta !== undefined ? { eta: msg.eta } : {}),
          ...(msg.filename ? { filename: msg.filename } : {}),
          ...(msg.category ? { category: msg.category } : {}),
          ...(msg.mimeType !== undefined ? { mimeType: msg.mimeType } : {}),
          ...(msg.segments ? { segments: msg.segments } : {}),
          ...(msg.totalChunks ? { totalChunks: msg.totalChunks } : {}),
        });
        if (prevState !== nextState) {
          if (state.currentView === 'downloads') updateTableRowState(msg.id);
          if (state.currentView === 'queue') renderQueue();
          updateSidebarStats();
          updateBadges();
        }
        queueProgressUpdate(msg.id);
      }
      break;

    case MSG.DOWNLOAD_COMPLETED:
    case MSG.DOWNLOAD_PAUSED:
    case MSG.DOWNLOAD_CANCELLED:
    case MSG.DOWNLOAD_ERROR:
      if (state.downloads[msg.id]) {
        (state.downloads[msg.id] as any).autoReconnecting = false;
        if (msg.isReadyToSave !== undefined) {
          state.downloads[msg.id].isReadyToSave = msg.isReadyToSave;
        }
        if (msg.download) {
          Object.assign(state.downloads[msg.id], msg.download);
        }
        if (msg.type === MSG.DOWNLOAD_COMPLETED) {
          state.downloads[msg.id].state = DOWNLOAD_STATE.COMPLETED;
          state.downloads[msg.id].status = DOWNLOAD_STATE.COMPLETED;
          state.downloads[msg.id].isReadyToSave = false;
          state.downloads[msg.id].speed = 0;
          state.downloads[msg.id].eta = 0;
          const sz = msg.total || msg.filesize || msg.received || msg.receivedBytes;
          if (sz) {
            state.downloads[msg.id].total = sz;
            state.downloads[msg.id].filesize = sz;
            state.downloads[msg.id].received = sz;
            state.downloads[msg.id].receivedBytes = sz;
          }
          if (msg.filename) {
            state.downloads[msg.id].filename = msg.filename;
          }
        }
        if (msg.type === MSG.DOWNLOAD_PAUSED) {
          state.downloads[msg.id].state = DOWNLOAD_STATE.PAUSED;
          state.downloads[msg.id].status = DOWNLOAD_STATE.PAUSED;
          state.downloads[msg.id].speed = 0;
          state.downloads[msg.id].eta = null;
          if (msg.errorMessage || msg.error) {
            state.downloads[msg.id].errorMessage = msg.errorMessage || msg.error;
          }
          if (msg.isReadyToSave) {
            state.downloads[msg.id].percent = 100;
            state.downloads[msg.id].progress = 100;
          }
        }
        if (msg.type === MSG.DOWNLOAD_CANCELLED) {
          state.downloads[msg.id].state = DOWNLOAD_STATE.CANCELLED;
          state.downloads[msg.id].status = DOWNLOAD_STATE.CANCELLED;
          state.downloads[msg.id].isReadyToSave = false;
          state.downloads[msg.id].speed = 0;
          state.downloads[msg.id].eta = 0;
        }
        if (msg.type === MSG.DOWNLOAD_ERROR) {
          state.downloads[msg.id].state = DOWNLOAD_STATE.ERROR;
          state.downloads[msg.id].status = DOWNLOAD_STATE.ERROR;
          state.downloads[msg.id].speed = 0;
          state.downloads[msg.id].eta = 0;
          if (msg.error) {
            state.downloads[msg.id].error = msg.error;
            state.downloads[msg.id].errorMessage = msg.error;
          }
        }
        updateTableRowState(msg.id);
        updateSidebarStats();
        updateBadges();
        if (state.currentView === 'history' && [MSG.DOWNLOAD_COMPLETED, MSG.DOWNLOAD_CANCELLED, MSG.DOWNLOAD_ERROR].includes(msg.type)) renderHistory();
        if (state.currentView === 'queue') renderQueue();
        if (state.currentView === 'stats') renderStats();
      }
      break;

    case MSG.DOWNLOAD_DELETED:
      if (state.downloads[msg.id]) {
        delete state.downloads[msg.id];
        state.selected.delete(msg.id);
        state.expandedChunkIds.delete(msg.id);
        if (state.currentView === 'downloads') renderDownloadsTable();
        if (state.currentView === 'history') renderHistory();
        if (state.currentView === 'queue') renderQueue();
        if (state.currentView === 'stats') renderStats();
        updateSidebarStats();
        updateBadges();
      }
      break;

    case MSG.CLEAR_HISTORY:
      for (const id of Object.keys(state.downloads)) {
        const dl = state.downloads[id];
        const st = dl.status || (dl as any).state;
        const isActive = [
          DOWNLOAD_STATE.DOWNLOADING,
          DOWNLOAD_STATE.QUEUED,
          DOWNLOAD_STATE.CONNECTING,
          DOWNLOAD_STATE.MERGING,
          DOWNLOAD_STATE.VERIFYING
        ].includes(st as any) && !dl.isReadyToSave;
        if (!isActive) {
          delete state.downloads[id];
          state.selected.delete(id);
          state.expandedChunkIds.delete(id);
        }
      }
      if (state.currentView === 'downloads') renderDownloadsTable();
      if (state.currentView === 'history') renderHistory();
      if (state.currentView === 'queue') renderQueue();
      if (state.currentView === 'stats') renderStats();
      updateSidebarStats();
      updateBadges();
      break;

    case MSG.SETTINGS_UPDATED:
      if (msg.settings) {
        state.settings = msg.settings;
        loadSettingsUI();
      }
      break;
  }
}

function applyDownloadsResponse(dlRes: any): void {
  if (dlRes?.downloads) {
    // Memory optimization: Prune items exceeding maxHistoryItems to bound memory footprint
    const maxItems = state.settings?.maxHistoryItems || 500;
    const sorted = [...dlRes.downloads].sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));
    const kept = sorted.slice(0, maxItems);
    const nextDownloads: Record<string, any> = {};
    kept.forEach((d: any) => {
      if (!d.state && d.status) d.state = d.status;
      if (!d.status && d.state) d.status = d.state;
      nextDownloads[d.id] = d;
    });
    state.downloads = nextDownloads;
  }
  if (dlRes?.queueOrder) state.latestQueueOrder = dlRes.queueOrder;
}

function startKeepAlivePort(): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.connect) return;

  let pingTimer: any = null;
  let reconnectTimer: any = null;
  let isDisposed = false;

  const hasActiveWork = () =>
    Object.values(state.downloads).some((d: any) => {
      const st = d?.state || d?.status;
      return (
        st === DOWNLOAD_STATE.DOWNLOADING ||
        st === DOWNLOAD_STATE.CONNECTING ||
        st === DOWNLOAD_STATE.MERGING ||
        st === DOWNLOAD_STATE.VERIFYING
      );
    });

  const connectPort = (syncOnConnect: boolean) => {
    if (isDisposed) return;
    let port: chrome.runtime.Port | null = null;
    try {
      port = chrome.runtime.connect({ name: 'adl-ui-keepalive' });
    } catch {
      reconnectTimer = setTimeout(() => connectPort(true), 2_000);
      return;
    }

    if (syncOnConnect) {
      void sendMsg({ type: MSG.GET_DOWNLOADS }).then((dlRes) => {
        if (!dlRes?.downloads) return;
        applyDownloadsResponse(dlRes);
        if (state.currentView === 'downloads') renderDownloadsTable();
        else if (state.currentView === 'queue') renderQueue();
        else if (state.currentView === 'history') renderHistory();
        else if (state.currentView === 'stats') renderStats();
        updateSidebarStats();
        updateBadges();
      }).catch(() => {});
    }

    pingTimer = setInterval(() => {
      if (!port) return;
      if (!hasActiveWork()) return;
      try {
        port.postMessage({ type: 'ping' });
      } catch {
        // onDisconnect will reconnect and re-sync
      }
    }, 20_000);

    port.onDisconnect.addListener(() => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      port = null;
      if (!isDisposed) {
        reconnectTimer = setTimeout(() => connectPort(true), 1_000);
      }
    });
  };

  window.addEventListener('beforeunload', () => {
    isDisposed = true;
    if (pingTimer) clearInterval(pingTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
  });

  connectPort(false);
}

async function init(): Promise<void> {
  // Load all initial data from background
  const [dlRes, setRes] = await Promise.all([
    sendMsg({ type: MSG.GET_DOWNLOADS }),
    sendMsg({ type: MSG.GET_SETTINGS }),
  ]);

  if (setRes?.settings) {
    state.settings = setRes.settings;
  }
  loadSettingsUI();

  applyDownloadsResponse(dlRes);

  if (typeof chrome !== 'undefined' && chrome.downloads?.search) {
    chrome.downloads.search({ limit: 100, orderBy: ['-startTime'] }, (items) => {
      if (!items) return;
      for (const id in state.downloads) {
        const dl = state.downloads[id];
        if (!dl.chromeDownloadId) {
          const filename = dl.filename || dl.savePath || '';
          const safeBase = filename.split(/[\\/]/).pop() || filename;
          const match = items.find(it => (it.filename && it.filename.endsWith(safeBase)) || (it.url && it.url === dl.url));
          if (match) dl.chromeDownloadId = match.id;
        }
      }
    });
  }

  // Listen for live updates from background service worker
  chrome.runtime.onMessage.addListener(handleSWMessage);
  startKeepAlivePort();

  bindNav((view) => renderView(view));
  bindTopbar(() => {
    if (state.currentView === 'history') renderHistory();
    else renderDownloadsTable();
  });
  bindFilters(() => renderDownloadsTable());
  bindModal();
  bindSettings(() => renderView(state.currentView));
  bindQueue();
  bindHistory();
  bindBulkActions(() => renderDownloadsTable());
  bindTableDelegation();

  updateSidebarStats();
  updateBadges();

  const manifest = chrome.runtime?.getManifest?.();
  if (manifest?.version) {
    const brandVer = document.querySelector('.brand-version');
    if (brandVer) brandVer.textContent = `v${manifest.version}`;
  }

  function getInitialView(): string {
    const params = new URLSearchParams(window.location.search);
    const viewParam = params.get('view') || window.location.hash.replace(/^#/, '');
    const validViews = ['downloads', 'queue', 'history', 'stats', 'settings'];
    return validViews.includes(viewParam) ? viewParam : 'downloads';
  }

  renderView(getInitialView());

  window.addEventListener('popstate', () => {
    renderView(getInitialView());
  });
}

let resizeTimer: any = null;
window.addEventListener('resize', () => {
  if (state.currentView === 'stats') {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state.currentView === 'stats') renderStats();
    }, 150);
  }
});

init().catch(console.error);
