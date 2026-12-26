// ============================================================
//  All-Downloader — Downloads Table View & RAF Updates
// ============================================================
import { DOWNLOAD_STATE, MSG, MAX_CHUNKABLE_SIZE_BYTES } from '../../../shared/constants.js';
import {
  formatBytes, formatSpeed, formatHumanETA,
  truncateName, getExtension, safeCssEscape
} from '../../../shared/utils.js';
import { renderChunkDrawerHtml } from '../../../shared/chunk-helpers.js';
import { streamChunksToDisk } from '../../../shared/direct-saver.js';
import { getChunkCount } from '../../../background/storage.js';
import { state } from '../state.js';
import { sendMsg } from '../api.js';
import { escHtml, renderPaginationControls } from '../dom-helpers.js';
import { getFilteredDownloads } from '../filters.js';
import { updateSelectAllCheckbox, updateBulkBar } from '../bulk-actions.js';
import { updateSidebarStats, updateBadges } from '../sidebar.js';

export function formatETADisplay(dl: any): string {
  if (dl.state !== DOWNLOAD_STATE.DOWNLOADING) {
    return '—';
  }
  if (dl.eta && dl.eta > 0) {
    return formatHumanETA(dl.eta);
  }
  if (dl.speed && dl.speed > 0) {
    return '<span class="eta-calc">Calculating…</span>';
  }
  return '—';
}

export function formatSizeDisplay(dl: any): string {
  const total = dl.total || dl.filesize || dl.fileSize || 0;
  const received = dl.received || dl.receivedBytes || 0;

  if (dl.state === DOWNLOAD_STATE.COMPLETED) {
    const finalSize = total > 0 ? total : received;
    if (finalSize > 0) {
      return `<div class="size-cell-wrap"><span class="size-downloaded">${formatBytes(finalSize)}</span></div>`;
    }
  }

  if (total > 0) {
    return `<div class="size-cell-wrap"><span class="size-downloaded">${formatBytes(received)}</span><span class="size-sep">/</span><span class="size-total">${formatBytes(total)}</span></div>`;
  }

  if (received > 0) {
    return `<div class="size-cell-wrap"><span class="size-downloaded">~${formatBytes(received)}</span></div>`;
  }

  return '<div class="size-cell-wrap"><span class="size-total">—</span></div>';
}

export function queueProgressUpdate(id: string): void {
  state.pendingProgressIds.add(id);
  if (!state.rafScheduled) {
    state.rafScheduled = true;
    requestAnimationFrame(flushProgressUpdates);
  }
}

export function flushProgressUpdates(): void {
  state.rafScheduled = false;
  if (state.currentView !== 'downloads') {
    state.pendingProgressIds.clear();
    updateSidebarStats();
    return;
  }

  for (const id of state.pendingProgressIds) {
    const dl = state.downloads[id];
    if (!dl) continue;
    const refs = state.rowCache.get(id);
    if (!refs || !refs.tr.isConnected) continue;

    // Mutate in-place using cached element references — zero DOM querying & zero layout thrashing
    if (refs.fill) refs.fill.style.width = `${dl.percent || 0}%`;
    if (refs.label) refs.label.textContent = `${dl.percent || 0}%`;
    if (refs.sizeCell) refs.sizeCell.innerHTML = formatSizeDisplay(dl);
    if (refs.speed) refs.speed.textContent = dl.autoReconnecting ? 'Reconnecting…' : (dl.state === DOWNLOAD_STATE.DOWNLOADING ? formatSpeed(dl.speed) : '—');
    if (refs.eta) refs.eta.innerHTML = formatETADisplay(dl);

    const readyFlag = String(Boolean(dl.isReadyToSave));
    if (
      refs.statusCol &&
      (refs.statusCol.dataset.state !== dl.state ||
        (refs.statusCol.dataset as any).reconnecting !== String(Boolean(dl.autoReconnecting)) ||
        (refs.statusCol.dataset as any).readySave !== readyFlag)
    ) {
      refs.statusCol.dataset.state = dl.state;
      (refs.statusCol.dataset as any).reconnecting = String(Boolean(dl.autoReconnecting));
      (refs.statusCol.dataset as any).readySave = readyFlag;
      refs.statusCol.innerHTML = buildStateBadge(dl.state, dl);
      refs.tr.dataset.state = dl.state;
      const actionsWrap = refs.actionsWrap || refs.tr.querySelector<HTMLElement>('.row-actions');
      if (actionsWrap) {
        actionsWrap.innerHTML = buildRowActions(dl);
      }
    }

    if (state.expandedChunkIds.has(id)) {
      const nextTr = refs.tr.nextElementSibling;
      const drawerTr = (nextTr && nextTr.classList.contains('chunk-drawer-tr') && (nextTr as HTMLElement).dataset.forId === id)
        ? (nextTr as HTMLTableRowElement)
        : document.querySelector(`tr.chunk-drawer-tr[data-for-id="${safeCssEscape(id)}"]`) as HTMLTableRowElement | null;
      if (drawerTr && drawerTr.firstElementChild) {
        drawerTr.firstElementChild.innerHTML = renderChunkDrawerHtml(dl);
      }
    }
  }

  state.pendingProgressIds.clear();
  updateSidebarStats();
}

export function buildStateBadge(dlState: string, dl?: any): string {
  const isReadyToSave = Boolean(
    dl?.isReadyToSave ||
    (dlState === DOWNLOAD_STATE.PAUSED && ((dl?.percent && dl.percent >= 100) || (dl?.filesize > 0 && dl.received >= dl.filesize)))
  );
  const statusTooltip = dl?.errorMessage ? ` title="${escHtml(dl.errorMessage)}"` : '';
  if (isReadyToSave) {
    return `<span class="status-badge ready-save"${statusTooltip}><span class="status-dot"></span>Ready to Save</span>`;
  }
  if (dl?.autoReconnecting) {
    return `<span class="status-badge reconnecting"><span class="status-dot"></span>Reconnecting…</span>`;
  }
  const labels: Record<string, string> = {
    [DOWNLOAD_STATE.DOWNLOADING]: 'Active',
    [DOWNLOAD_STATE.QUEUED]:      'Queued',
    [DOWNLOAD_STATE.CONNECTING]:  'Connecting',
    [DOWNLOAD_STATE.PAUSED]:      'Paused',
    [DOWNLOAD_STATE.COMPLETED]:   'Done',
    [DOWNLOAD_STATE.ERROR]:       'Failed',
    [DOWNLOAD_STATE.CANCELLED]:   'Cancelled',
    [DOWNLOAD_STATE.MERGING]:     'Saving',
    [DOWNLOAD_STATE.VERIFYING]:   'Verifying',
  };
  return `<span class="status-badge ${escHtml(dlState)}"${statusTooltip}><span class="status-dot"></span>${escHtml(labels[dlState] || dlState)}</span>`;
}

export function buildRowActions(dl: any): string {
  const isReadyToSave = Boolean(
    dl.isReadyToSave ||
    (dl.state === DOWNLOAD_STATE.PAUSED && ((dl.percent && dl.percent >= 100) || (dl.filesize > 0 && dl.received >= dl.filesize)))
  );
  const isActive = !isReadyToSave && [
    DOWNLOAD_STATE.DOWNLOADING,
    DOWNLOAD_STATE.CONNECTING,
    DOWNLOAD_STATE.MERGING,
    DOWNLOAD_STATE.VERIFYING
  ].includes(dl.state);
  const isPaused = !isReadyToSave && (dl.state === DOWNLOAD_STATE.PAUSED || dl.state === DOWNLOAD_STATE.QUEUED);
  const isError  = dl.state === DOWNLOAD_STATE.ERROR || dl.state === DOWNLOAD_STATE.CANCELLED;
  const isDone   = dl.state === DOWNLOAD_STATE.COMPLETED;
  const canCancel = (isActive || isPaused) && !isReadyToSave;

  let html = '';
  if (isReadyToSave) {
    html += `<button class="row-btn row-btn-save-disk" data-act="save-disk" data-id="${escHtml(dl.id)}" title="Save to disk">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
        <polyline points="17 21 17 13 7 13 7 21"/>
        <polyline points="7 3 7 8 15 8"/>
      </svg>
      <span>Save to Disk</span>
    </button>`;
  }
  if (isActive) {
    html += `<button class="row-btn row-btn-pause" data-act="pause" data-id="${escHtml(dl.id)}" title="Pause">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
    </button>`;
  }
  if (isPaused) {
    html += `<button class="row-btn row-btn-resume" data-act="resume" data-id="${escHtml(dl.id)}" title="${dl.state === DOWNLOAD_STATE.QUEUED ? 'Start' : 'Resume'}">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>
    </button>`;
  }
  if (isDone) {
    html += `<button class="row-btn row-btn-folder" data-act="open" data-id="${escHtml(dl.id)}" title="Open folder">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
    </button>`;
    html += `<button class="row-btn row-btn-retry" data-act="retry" data-id="${escHtml(dl.id)}" title="Re-download">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19"/></svg>
    </button>`;
  }
  if (isError) {
    html += `<button class="row-btn row-btn-retry" data-act="retry" data-id="${escHtml(dl.id)}" title="Re-download">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19"/></svg>
    </button>`;
  }
  if (canCancel) {
    html += `<button class="row-btn row-btn-cancel danger" data-act="cancel" data-id="${escHtml(dl.id)}" title="Cancel">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
    </button>`;
  }
  html += `<button class="row-btn row-btn-delete danger" data-act="delete" data-id="${escHtml(dl.id)}" title="Delete">
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
  </button>`;
  return html;
}

export function buildRow(dl: any, index = 0): HTMLTableRowElement {
  const tr = document.createElement('tr');
  tr.dataset.id = dl.id;
  tr.dataset.state = dl.state;
  tr.className = `dl-row-main ${state.expandedChunkIds.has(dl.id) ? 'has-drawer-open' : ''}`;
  tr.style.setProperty('--stagger', String(Math.min(index, 20)));

  const ext = getExtension(dl.filename);
  const badgeMarkup = ext
    ? ext.slice(0, 4).toUpperCase()
    : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  const pct = dl.percent || (dl.total > 0 && dl.received > 0 ? Math.round((dl.received / dl.total) * 100) : 0);

  tr.innerHTML = `
    <td class="col-check">
      <input type="checkbox" class="row-check" data-id="${escHtml(dl.id)}" ${state.selected.has(dl.id) ? 'checked' : ''} />
    </td>
    <td class="col-file">
      <div class="file-cell">
        <div class="file-ext-badge">${ext ? escHtml(ext.slice(0, 4).toUpperCase()) : badgeMarkup}</div>
        <div class="file-meta-wrap">
          <div class="file-name-row">
            <span class="file-name" title="${escHtml(dl.filename)}">${escHtml(truncateName(dl.filename, 36))}</span>
            ${dl.smartBadge ? (() => {
              const label = (dl.smartBadge.label || '').trim();
              const folder = (dl.smartBadge.folder || '').trim();
              const icon = dl.smartBadge.icon || '📁';
              const isDuplicate = !folder || !label ||
                label.toLowerCase() === folder.toLowerCase() ||
                ((icon === '📁' || icon === '📂') && folder.toLowerCase().endsWith(label.toLowerCase()));

              if (isDuplicate) {
                return `
                  <button type="button" class="smart-folder-link smart-file-link" data-id="${escHtml(dl.id)}" title="Click to open file: ${escHtml(dl.filename || folder || label)}">
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                    <span>${escHtml(folder || label)}</span>
                  </button>
                `;
              }
              return `
                <button type="button" class="smart-badge-pill smart-file-link" data-id="${escHtml(dl.id)}" title="Classified: ${escHtml(label)} — Click to open file">
                  <span class="smart-icon">${escHtml(icon)}</span>
                  <span class="smart-label">${escHtml(label)}</span>
                </button>
                <button type="button" class="smart-folder-link smart-file-link" data-id="${escHtml(dl.id)}" title="Click to open file: ${escHtml(dl.filename || folder)}">
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                  <span>${escHtml(folder)}</span>
                </button>
              `;
            })() : ''}
          </div>
          <span class="file-url" title="${escHtml(dl.url)}">${escHtml(dl.url)}</span>
        </div>
      </div>
    </td>
    <td class="col-size">${formatSizeDisplay(dl)}</td>
    <td class="col-progress">
      <div class="tbl-progress-wrap">
        <div class="tbl-progress-track">
          <div class="tbl-progress-fill" style="width:${pct}%"></div>
        </div>
        <span class="tbl-progress-label">${pct}%</span>
      </div>
    </td>
    <td class="col-speed">
      <span class="speed-cell">${dl.state === DOWNLOAD_STATE.DOWNLOADING ? formatSpeed(dl.speed) : '—'}</span>
    </td>
    <td class="col-eta">${formatETADisplay(dl)}</td>
    <td class="col-status" data-state="${dl.state}">${buildStateBadge(dl.state, dl)}</td>
    <td class="col-actions">
      <div class="row-actions">${buildRowActions(dl)}</div>
    </td>
  `;

  // Retain element references in cache to prevent querySelector layout thrashing during animations
  state.rowCache.set(dl.id, {
    tr,
    fill: tr.querySelector<HTMLElement>('.tbl-progress-fill'),
    label: tr.querySelector<HTMLElement>('.tbl-progress-label'),
    sizeCell: tr.querySelector<HTMLElement>('.col-size'),
    speed: tr.querySelector<HTMLElement>('.speed-cell'),
    eta: tr.querySelector<HTMLElement>('.col-eta'),
    statusCol: tr.querySelector<HTMLElement>('.col-status'),
    actionsWrap: tr.querySelector<HTMLElement>('.row-actions'),
  });

  return tr;
}

export function updateTableRowState(id: string): void {
  const tbody = document.getElementById('dl-tbody');
  const tr = tbody?.querySelector(`tr[data-id="${safeCssEscape(id)}"]`);
  const dl = state.downloads[id];
  if (!dl) return;

  if (tr) {
    (tr as HTMLElement).dataset.state = dl.state;
    const statusCol = tr.querySelector('.col-status') as HTMLElement | null;
    if (statusCol) {
      statusCol.dataset.state = dl.state;
      statusCol.innerHTML = buildStateBadge(dl.state, dl);
    }
    const sizeCell = tr.querySelector('.col-size') as HTMLElement | null;
    if (sizeCell) {
      sizeCell.innerHTML = formatSizeDisplay(dl);
    }
    const actionsWrap = tr.querySelector<HTMLElement>('.row-actions');
    if (actionsWrap) {
      actionsWrap.innerHTML = buildRowActions(dl);
    }
    const speed = tr.querySelector('.speed-cell');
    if (speed) speed.textContent = dl.state === DOWNLOAD_STATE.DOWNLOADING ? formatSpeed(dl.speed) : '—';
    const eta = tr.querySelector('.col-eta');
    if (eta) eta.innerHTML = formatETADisplay(dl);

    const pct = dl.percent || (dl.total > 0 && dl.received > 0 ? Math.round((dl.received / dl.total) * 100) : 0);
    const fill = tr.querySelector('.tbl-progress-fill') as HTMLElement | null;
    if (fill) fill.style.width = `${pct}%`;
    const label = tr.querySelector('.tbl-progress-label');
    if (label) label.textContent = `${pct}%`;

    // If activeFilter is active and state no longer satisfies it, refresh table
    if (state.activeFilter !== 'all' && state.currentView === 'downloads') {
      renderDownloadsTable();
    }
  } else if (state.currentView === 'downloads') {
    renderDownloadsTable();
  }
}

export function renderDynamicDashboardShelves(): void {
  const container = document.getElementById('dashboard-smart-shelves');
  if (!container) return;

  const all = Object.values(state.downloads);
  const shelfCounts = new Map<string, { label: string; icon: string; count: number }>();

  for (const dl of all) {
    if ((dl as any).smartBadge?.shelfKey) {
      const key = (dl as any).smartBadge.shelfKey;
      const existing = shelfCounts.get(key);
      if (existing) {
        existing.count++;
      } else {
        shelfCounts.set(key, {
          label: (dl as any).smartBadge.label,
          icon: (dl as any).smartBadge.icon,
          count: 1,
        });
      }
    }
  }

  if (shelfCounts.size === 0) {
    container.style.display = 'none';
    return;
  }

  container.style.display = 'flex';
  let html = `<span class="smart-shelf-label">Smart Shelves:</span>`;
  html += `<button type="button" class="smart-shelf-chip ${state.activeSmartShelf === 'all' ? 'active' : ''}" data-shelf="all">All Shelves (${all.length})</button>`;

  for (const [key, data] of shelfCounts.entries()) {
    const isActive = state.activeSmartShelf === key ? 'active' : '';
    html += `<button type="button" class="smart-shelf-chip ${isActive}" data-shelf="${escHtml(key)}">${escHtml(data.icon)} ${escHtml(data.label)} (${data.count})</button>`;
  }

  container.innerHTML = html;
}

export function renderDownloadsTable(): void {
  renderDynamicDashboardShelves();
  const list = getFilteredDownloads();
  const tbody = document.getElementById('dl-tbody');
  const empty = document.getElementById('table-empty');

  if (!tbody) return;
  tbody.innerHTML = '';
  state.rowCache.clear();

  if (list.length === 0) {
    if (empty) {
      empty.hidden = false;
      const totalAll = Object.keys(state.downloads).length;
      const titleEl = empty.querySelector('.empty-title');
      const subEl   = empty.querySelector('.empty-sub');
      if (titleEl && subEl) {
        if (totalAll === 0) {
          titleEl.textContent = 'No downloads yet';
          subEl.textContent = 'Start downloading files or click "+ Add Download" above';
        } else {
          titleEl.textContent = 'No downloads match your filters';
          subEl.textContent = 'Try adjusting your search query, status tab, or file category';
        }
      }
    }
    renderPaginationControls(0, 1, 1, 'dl-pagination', () => {});
    updateSelectAllCheckbox(list);
    updateBulkBar();
    return;
  }

  if (empty) empty.hidden = true;

  // Prune any deleted items from selected set
  for (const id of state.selected) {
    if (!state.downloads[id]) state.selected.delete(id);
  }

  // Bounded pagination: only keep active page DOM nodes in memory
  const totalPages = Math.ceil(list.length / state.PAGE_SIZE) || 1;
  if (state.currentPage > totalPages) state.currentPage = totalPages;
  if (state.currentPage < 1) state.currentPage = 1;

  const startIdx = (state.currentPage - 1) * state.PAGE_SIZE;
  const pageSlice = list.slice(startIdx, startIdx + state.PAGE_SIZE);

  const frag = document.createDocumentFragment();
  let i = 0;
  for (const dl of pageSlice) {
    const row = buildRow(dl, i++);
    frag.appendChild(row);
    if (state.expandedChunkIds.has(dl.id)) {
      const drawerTr = document.createElement('tr');
      drawerTr.className = 'chunk-drawer-tr';
      drawerTr.dataset.forId = dl.id;
      drawerTr.innerHTML = `<td colspan="8">${renderChunkDrawerHtml(dl)}</td>`;
      frag.appendChild(drawerTr);
    }
  }
  tbody.appendChild(frag);

  renderPaginationControls(list.length, state.currentPage, totalPages, 'dl-pagination', (newPage) => {
    state.currentPage = newPage;
    renderDownloadsTable();
  });

  updateSelectAllCheckbox(list);
  updateBulkBar();
  updateSidebarStats();
  updateBadges();
}

export function toggleChunkDrawer(id: string, tr?: HTMLTableRowElement): void {
  const tbody = document.getElementById('dl-tbody');
  if (!tbody) return;

  const targetTr = tr || (tbody.querySelector(`tr[data-id="${safeCssEscape(id)}"]`) as HTMLTableRowElement | null);
  if (!targetTr) return;

  const existingDrawer = tbody.querySelector(`tr.chunk-drawer-tr[data-for-id="${safeCssEscape(id)}"]`);

  if (existingDrawer) {
    existingDrawer.remove();
    state.expandedChunkIds.delete(id);
    targetTr.classList.remove('has-drawer-open');
  } else {
    const dl = state.downloads[id];
    if (!dl) return;

    state.expandedChunkIds.add(id);
    targetTr.classList.add('has-drawer-open');

    const drawerTr = document.createElement('tr');
    drawerTr.className = 'chunk-drawer-tr';
    drawerTr.dataset.forId = id;
    drawerTr.innerHTML = `<td colspan="8">${renderChunkDrawerHtml(dl)}</td>`;
    targetTr.after(drawerTr);
  }
}

export async function act(type: string, id: string): Promise<void> {
  if (type === MSG.DELETE_DOWNLOAD) {
    delete state.downloads[id];
    state.selected.delete(id);
    state.expandedChunkIds.delete(id);
    state.rowCache.delete(id);
    state.pendingProgressIds.delete(id);
    updateSelectAllCheckbox();
    updateBulkBar();
    updateSidebarStats();
    updateBadges();
    renderDownloadsTable();
  } else if (type === MSG.CANCEL_DOWNLOAD) {
    if (state.downloads[id]) {
      state.downloads[id].state = DOWNLOAD_STATE.CANCELLED;
      state.downloads[id].status = DOWNLOAD_STATE.CANCELLED;
      state.downloads[id].speed = 0;
      state.downloads[id].eta = 0;
    }
    state.selected.delete(id);
    updateTableRowState(id);
    updateSelectAllCheckbox();
    updateBulkBar();
    updateSidebarStats();
    updateBadges();
  } else if (type === MSG.PAUSE_DOWNLOAD) {
    if (state.downloads[id]) {
      state.downloads[id].state = DOWNLOAD_STATE.PAUSED;
      state.downloads[id].status = DOWNLOAD_STATE.PAUSED;
      state.downloads[id].speed = 0;
    }
    updateTableRowState(id);
    updateSidebarStats();
    updateBadges();
  } else if (type === MSG.RESUME_DOWNLOAD) {
    if (state.downloads[id]) {
      state.downloads[id].state = DOWNLOAD_STATE.CONNECTING;
      state.downloads[id].status = DOWNLOAD_STATE.CONNECTING;
    }
    updateTableRowState(id);
    updateSidebarStats();
    updateBadges();
  } else if (type === MSG.RETRY_DOWNLOAD) {
    if (state.downloads[id]) {
      state.downloads[id].state = DOWNLOAD_STATE.CONNECTING;
      state.downloads[id].status = DOWNLOAD_STATE.CONNECTING;
      state.downloads[id].percent = 0;
      state.downloads[id].received = 0;
      state.downloads[id].speed = 0;
      state.downloads[id].error = null;
      state.downloads[id].errorMessage = null;
    }
    updateTableRowState(id);
    updateSidebarStats();
    updateBadges();
  }
  await sendMsg({ type, id });
}

export async function openDownloadedFile(id: string): Promise<void> {
  const dl = state.downloads[id];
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

  // 2. Resolve download directly in the dashboard extension page within active user gesture
  if (typeof chrome !== 'undefined' && typeof chrome.downloads?.search === 'function') {
    try {
      const filename = dl.filename || dl.savePath || '';
      const safeBase = filename.split(/[\\/]/).pop() || filename;

      chrome.downloads.search(
        { limit: 30, orderBy: ['-startTime'] },
        (results) => {
          if (chrome.runtime?.lastError || !results || results.length === 0) {
            act(MSG.SHOW_IN_FOLDER, id);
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
            act(MSG.SHOW_IN_FOLDER, id);
          }
        }
      );
      return;
    } catch {
      // Fall through to show in folder
    }
  }

  await act(MSG.SHOW_IN_FOLDER, id);
}

export function bindTableDelegation(): void {
  const tbody = document.getElementById('dl-tbody');
  if (!tbody || (tbody as any).dataset.delegated) return;
  (tbody as any).dataset.delegated = 'true';

  tbody.addEventListener('click', async (e) => {
    const target = e.target as HTMLElement;

    // 0. Smart file open button click (Directly opens downloaded file)
    const fileOpen = target.closest('.smart-folder-link, .smart-file-link, .smart-badge-pill') as HTMLElement | null;
    if (fileOpen) {
      e.stopPropagation();
      const id = fileOpen.dataset.id;
      if (id) await openDownloadedFile(id);
      return;
    }

    // Direct file name click on completed download: opens the file!
    const fileNameEl = target.closest('.file-name') as HTMLElement | null;
    if (fileNameEl) {
      const tr = fileNameEl.closest('tr') as HTMLElement | null;
      const id = tr?.dataset.id;
      if (id && state.downloads[id] && ((state.downloads[id].status || state.downloads[id].state) === DOWNLOAD_STATE.COMPLETED)) {
        e.stopPropagation();
        await openDownloadedFile(id);
        return;
      }
    }

    // 1. Action button click
    const btn = target.closest('.row-btn') as HTMLElement | null;
    if (btn) {
      const actType = btn.dataset.act;
      const id = btn.dataset.id;
      if (!id) return;

      if (actType === 'save-disk') {
        await handleSaveDisk(id, btn);
        return;
      }
      if (actType === 'open')   await act(MSG.SHOW_IN_FOLDER,  id);
      if (actType === 'pause')  await act(MSG.PAUSE_DOWNLOAD,  id);
      if (actType === 'resume') await act(MSG.RESUME_DOWNLOAD, id);
      if (actType === 'retry')  await act(MSG.RETRY_DOWNLOAD,  id);
      if (actType === 'cancel') await act(MSG.CANCEL_DOWNLOAD, id);
      if (actType === 'delete') await act(MSG.DELETE_DOWNLOAD, id);
      return;
    }

    // 2. Ignore clicks on checkbox, links, or inside drawer interactive areas
    if (target.closest('.row-check') || target.closest('a') || target.closest('.chunk-card')) {
      return;
    }

    // 3. Row click: Toggle parallel chunks breakdown drawer!
    const tr = target.closest('tr') as HTMLTableRowElement | null;
    if (!tr || tr.classList.contains('chunk-drawer-tr')) return;

    const id = tr.dataset.id;
    if (!id) return;

    toggleChunkDrawer(id, tr);
  });

  tbody.addEventListener('change', (e) => {
    const cb = (e.target as HTMLElement).closest('.row-check') as HTMLInputElement | null;
    if (!cb) return;
    const id = cb.dataset.id;
    if (!id) return;
    if (cb.checked) state.selected.add(id);
    else state.selected.delete(id);
    updateSelectAllCheckbox();
    updateBulkBar();
  });
}

async function handleSaveDisk(id: string, btn: HTMLElement): Promise<void> {
  const dl = state.downloads[id];
  if (!dl) return;

  const origSvgHtml = btn.querySelector('svg')?.outerHTML || '';
  const spinnerSvg = `<svg class="save-spinner-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><circle cx="12" cy="12" r="9" stroke-opacity="0.28"/><path d="M12 3a9 9 0 0 1 9 9"/></svg>`;

  btn.classList.add('loading');
  (btn as HTMLButtonElement).disabled = true;
  const oldSvg = btn.querySelector('svg');
  if (oldSvg) oldSvg.outerHTML = spinnerSvg;
  const btnSpan = btn.querySelector('span');
  if (btnSpan) btnSpan.textContent = 'Saving…';

  const tr = btn.closest('tr');
  const speedCell = tr?.querySelector('.speed-cell');
  const fill = tr?.querySelector('.tbl-progress-fill') as HTMLElement | null;
  const label = tr?.querySelector('.tbl-progress-label');
  const statusCol = tr?.querySelector('.col-status') as HTMLElement | null;
  if (statusCol) {
    statusCol.innerHTML = buildStateBadge(DOWNLOAD_STATE.MERGING, { ...dl, isReadyToSave: false });
  }

  try {
    const chunkCount = dl.totalChunks || dl.chunkCount || (await getChunkCount(id)) || 1;
    const totalSize = dl.filesize || dl.total || dl.received || 0;

    const res = await streamChunksToDisk(
      id,
      dl.filename,
      chunkCount,
      totalSize,
      dl.mimeType || undefined,
      (_written, _total, pct) => {
        if (speedCell) speedCell.textContent = `Saving ${pct}%`;
        if (fill)  fill.style.width = `${pct}%`;
        if (label) label.textContent = `${pct}%`;
        if (btnSpan) btnSpan.textContent = `Saving ${pct}%`;
      }
    );

    if (res.success) {
      dl.isReadyToSave = false;
      dl.state = DOWNLOAD_STATE.COMPLETED;
      dl.status = DOWNLOAD_STATE.COMPLETED;
      renderDownloadsTable();
    } else if (res.cancelled) {
      if (speedCell) speedCell.textContent = '—';
      if (statusCol) statusCol.innerHTML = buildStateBadge(dl.state, dl);
    } else if (res.isCorrupted) {
      console.error('[ADL Dashboard Archive Integrity Error]:', res.error);
      dl.errorMessage = res.error;
      alert(`Corrupted Download: ${res.error}`);
      dl.isReadyToSave = true;
      if (speedCell) speedCell.textContent = '—';
      renderDownloadsTable();
    } else if (res.isFileLockError && totalSize > 0 && totalSize < MAX_CHUNKABLE_SIZE_BYTES) {
      if (speedCell) speedCell.textContent = 'Saving…';
      if (btnSpan) btnSpan.textContent = 'Saving…';
      const fallbackRes = await sendMsg({ type: MSG.SAVE_VIA_BROWSER, id });
      if (fallbackRes?.ok) {
        dl.isReadyToSave = false;
        dl.state = DOWNLOAD_STATE.MERGING;
        dl.status = DOWNLOAD_STATE.MERGING;
        updateTableRowState(id);
        return;
      }
      console.error('[ADL Dashboard Save Fallback Error]:', fallbackRes?.error || res.error);
      alert(`Save failed: ${res.error}`);
      dl.isReadyToSave = true;
      if (speedCell) speedCell.textContent = '—';
      renderDownloadsTable();
    } else {
      console.error('[ADL Dashboard Save Error]:', res.error);
      alert(`Save failed: ${res.error}`);
      dl.isReadyToSave = true;
      if (speedCell) speedCell.textContent = '—';
      renderDownloadsTable();
    }
  } catch (err: any) {
    console.error('[ADL Dashboard Save Exception]:', err);
    alert(`Save failed: ${err?.message || err}`);
    dl.isReadyToSave = true;
    if (speedCell) speedCell.textContent = '—';
    renderDownloadsTable();
  } finally {
    if (btn.isConnected) {
      btn.classList.remove('loading');
      (btn as HTMLButtonElement).disabled = false;
      const curSvg = btn.querySelector('svg');
      if (curSvg && origSvgHtml) curSvg.outerHTML = origSvgHtml;
      if (btnSpan) btnSpan.textContent = 'Save to Disk';
    }
  }
}
