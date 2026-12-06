// ============================================================
//  All-Downloader — Popup DOM Renderer & Item Population
// ============================================================
import { DOWNLOAD_STATE, UI } from '../../shared/constants.js';
import {
  formatBytes, formatSpeed, formatHumanETA,
  truncateName, getExtension, escapeHtml, safeCssEscape
} from '../../shared/utils.js';
import { getVisualChunks } from '../../shared/chunk-helpers.js';
import type { DownloadState } from '../../shared/types.js';
import { $list, $empty, $statusActive, $statusSpeed, $statusQueue, $tmpl } from './dom.js';
import { downloads, getAllDownloads, activeShelfFilter } from './state.js';

export const expandedPopupIds = new Set<string>();

export function togglePopupChunkDrawer(id: string): void {
  if (expandedPopupIds.has(id)) {
    expandedPopupIds.delete(id);
  } else {
    expandedPopupIds.add(id);
  }
  const el = $list.querySelector(`.dl-item[data-id="${safeCssEscape(id)}"]`) as HTMLElement | null;
  if (el && downloads[id]) {
    populateItem(el, downloads[id]);
  }
}

export function renderDynamicPopupShelves(): void {
  const container = document.getElementById('popup-smart-shelves');
  if (!container) return;

  const all = getAllDownloads();
  const shelfCounts = new Map<string, { label: string; icon: string; count: number }>();

  for (const dl of all) {
    if (dl.smartBadge?.shelfKey) {
      const key = dl.smartBadge.shelfKey;
      const existing = shelfCounts.get(key);
      if (existing) {
        existing.count++;
      } else {
        shelfCounts.set(key, {
          label: dl.smartBadge.label,
          icon: dl.smartBadge.icon,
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
  let html = `<button type="button" class="shelf-pill ${activeShelfFilter === 'all' ? 'active' : ''}" data-shelf="all">All (${all.length})</button>`;

  for (const [key, data] of shelfCounts.entries()) {
    const isActive = activeShelfFilter === key ? 'active' : '';
    html += `<button type="button" class="shelf-pill ${isActive}" data-shelf="${escapeHtml(key)}">${escapeHtml(data.icon)} ${escapeHtml(data.label)} (${data.count})</button>`;
  }

  container.innerHTML = html;
}

export function renderAll(): void {
  renderDynamicPopupShelves();

  const ACTIVE_STATES: DownloadState[] = [
    DOWNLOAD_STATE.QUEUED,
    DOWNLOAD_STATE.CONNECTING,
    DOWNLOAD_STATE.DOWNLOADING,
    DOWNLOAD_STATE.PAUSED,
    DOWNLOAD_STATE.MERGING,
    DOWNLOAD_STATE.VERIFYING,
  ] as DownloadState[];

  const isActive = (dl: any) => ACTIVE_STATES.includes(dl.status || dl.state);

  let rawList = getAllDownloads();
  if (activeShelfFilter !== 'all') {
    rawList = rawList.filter((d: any) =>
      (d.smartShelfKey === activeShelfFilter) ||
      (d.smartBadge?.shelfKey === activeShelfFilter)
    );
  }

  const sorted = rawList
    .sort((a: any, b: any) => {
      const aActive = isActive(a);
      const bActive = isActive(b);
      if (aActive !== bActive) return aActive ? -1 : 1;
      if (aActive) return a.createdAt - b.createdAt;
      return b.createdAt - a.createdAt;
    })
    .slice(0, UI.POPUP_MAX_VISIBLE);

  const needed = new Set(sorted.map((dl: any) => dl.id));

  [...$list.querySelectorAll('.dl-item')].forEach((el: Element) => {
    const item = el as HTMLElement;
    if (!needed.has(item.dataset.id)) item.remove();
  });

  let refNode: ChildNode | null = $empty.nextSibling;

  for (const dl of sorted) {
    let el = $list.querySelector(`.dl-item[data-id="${safeCssEscape(dl.id)}"]`) as HTMLElement | null;

    if (!el) {
      const node = $tmpl.content.cloneNode(true) as DocumentFragment;
      el = node.querySelector('.dl-item') as HTMLElement;
      el.dataset.id = dl.id;
      el.dataset.state = dl.state || dl.status;
      $list.insertBefore(node, refNode);
      el = $list.querySelector(`.dl-item[data-id="${safeCssEscape(dl.id)}"]`) as HTMLElement;
    } else if (el !== refNode) {
      $list.insertBefore(el, refNode);
    }

    if (el) {
      populateItem(el, dl);
      refNode = el.nextSibling;
    }
  }

  $empty.style.display = sorted.length === 0 ? 'flex' : 'none';
  updateStatusBar();
}

export function updateItem(id: string): void {
  const el = $list.querySelector(`.dl-item[data-id="${safeCssEscape(id)}"]`) as HTMLElement | null;
  if (!el) { renderAll(); return; }
  const dl = downloads[id];
  const oldState = el.dataset.state;
  const newState = dl.state || dl.status;
  el.dataset.state = newState;
  populateItem(el, dl);
  if (oldState !== newState) {
    renderAll();
  }
}

export function populateItem(el: HTMLElement, dl: any): void {
  const ext = getExtension(dl.filename);
  const badgeEl = el.querySelector('.dl-ext-badge') as HTMLElement;
  if (ext) {
    badgeEl.textContent = ext.slice(0, 4).toUpperCase();
  } else {
    badgeEl.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  }
  (el.querySelector('.dl-name') as HTMLElement).textContent = truncateName(dl.filename, 30);

  const smartRow = el.querySelector('.dl-smart-row') as HTMLElement | null;
  if (smartRow) {
    if (dl.smartBadge) {
      const label = (dl.smartBadge.label || '').trim();
      const folder = (dl.smartBadge.folder || '').trim();
      const icon = dl.smartBadge.icon || '📁';
      const isDuplicate = !folder || !label ||
        label.toLowerCase() === folder.toLowerCase() ||
        ((icon === '📁' || icon === '📂') && folder.toLowerCase().endsWith(label.toLowerCase()));

      if (isDuplicate) {
        // Single unified file badge without duplicate folder icon or redundant pill
        smartRow.innerHTML = `
          <button type="button" class="popup-file-open-btn popup-folder-jump-btn" data-id="${escapeHtml(dl.id)}" title="Open file: ${escapeHtml(dl.filename || folder || label)}">
            <svg class="file-icon-svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 2 14 8 20 8"/>
            </svg>
            <span class="pill-text">${escapeHtml(folder || label)}</span>
          </button>
        `;
      } else {
        // Semantic classification and destination file badge
        smartRow.innerHTML = `
          <button type="button" class="popup-smart-pill popup-file-open-btn" data-id="${escapeHtml(dl.id)}" title="Classified: ${escapeHtml(label)} — Click to open file">
            <span class="pill-icon">${escapeHtml(icon)}</span>
            <span class="pill-text">${escapeHtml(label)}</span>
          </button>
          <button type="button" class="popup-file-open-btn popup-folder-jump-btn" data-id="${escapeHtml(dl.id)}" title="Open file: ${escapeHtml(dl.filename || folder)}">
            <svg class="file-icon-svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 2 14 8 20 8"/>
            </svg>
            <span class="pill-text">${escapeHtml(folder)}</span>
          </button>
        `;
      }
      smartRow.style.display = 'flex';
    } else {
      smartRow.innerHTML = '';
      smartRow.style.display = 'none';
    }
  }

  const total = dl.total || dl.filesize || 0;
  const received = dl.received || dl.receivedBytes || 0;
  const st = dl.status || dl.state;

  const isReadyToSave = Boolean(
    dl.isReadyToSave ||
    (st === DOWNLOAD_STATE.PAUSED && ((dl.percent && dl.percent >= 100) || (dl.progress && dl.progress >= 100) || (total > 0 && received >= total)))
  );

  let metaHtml = '';
  if (isReadyToSave) {
    const sizeVal = total > 0 ? total : (received > 0 ? received : (dl.fileSize || dl.filesize || 0));
    const size = sizeVal > 0 ? formatBytes(sizeVal) : '—';
    metaHtml = `<span>${size}</span><span class="dl-meta-dot">·</span><span class="dl-status-text ready-save">Ready to Save</span>`;
  } else if (st === DOWNLOAD_STATE.COMPLETED) {
    const sizeVal = total > 0 ? total : (received > 0 ? received : (dl.fileSize || dl.filesize || 0));
    const size = sizeVal > 0 ? formatBytes(sizeVal) : '—';
    metaHtml = `<span>${size}</span><span class="dl-meta-dot">·</span><span class="dl-status-text completed">Completed</span>`;
  } else if (st === DOWNLOAD_STATE.CANCELLED) {
    const size = total > 0 ? formatBytes(total) : (received > 0 ? formatBytes(received) : '—');
    metaHtml = `<span>${size}</span><span class="dl-meta-dot">·</span><span class="dl-status-text cancelled">Cancelled</span>`;
  } else if (st === DOWNLOAD_STATE.ERROR) {
    const size = received > 0 ? formatBytes(received) : (total > 0 ? formatBytes(total) : '—');
    const errText = (dl.error || dl.errorMessage || '').toLowerCase();
    const failLabel = errText.includes('network') || errText.includes('connect') || errText.includes('fetch')
      ? 'Failed (Network error)'
      : 'Failed';
    metaHtml = `<span>${size}</span><span class="dl-meta-dot">·</span><span class="dl-status-text error">${failLabel}</span>`;
  } else {
    // Active states (downloading, paused, queued, connecting, merging, verifying)
    const sizeStr = total > 0 ? `${formatBytes(received)} / ${formatBytes(total)}` : formatBytes(received);
    metaHtml = `<span>${sizeStr}</span>`;
  }

  (el.querySelector('.dl-meta') as HTMLElement).innerHTML = metaHtml;

  const pct = isReadyToSave ? 100 : (dl.percent ?? dl.progress ?? 0);
  (el.querySelector('.dl-progress-fill') as HTMLElement).style.width = `${pct}%`;

  const stateBadgeLabels: Record<string, string> = {
    [DOWNLOAD_STATE.QUEUED]:     'Queued',
    [DOWNLOAD_STATE.CONNECTING]: 'Connecting',
    [DOWNLOAD_STATE.PAUSED]:     'Paused',
    [DOWNLOAD_STATE.COMPLETED]:  'Done',
    [DOWNLOAD_STATE.ERROR]:      'Error',
    [DOWNLOAD_STATE.CANCELLED]:  'Cancelled',
    [DOWNLOAD_STATE.MERGING]:    'Saving',
    [DOWNLOAD_STATE.VERIFYING]:  'Verifying',
  };

  const speedEl = el.querySelector('.dl-speed') as HTMLElement;
  const pctEl   = el.querySelector('.dl-percent') as HTMLElement;
  const etaEl   = el.querySelector('.dl-eta') as HTMLElement;

  if (isReadyToSave) {
    speedEl.textContent = 'Ready to Save';
    pctEl.textContent   = '100%';
    etaEl.textContent   = '';
  } else if ((dl as any).autoReconnecting) {
    speedEl.textContent = 'Reconnecting…';
    pctEl.textContent   = `${pct}%`;
    etaEl.textContent   = '';
  } else if (st === DOWNLOAD_STATE.DOWNLOADING) {
    speedEl.textContent = formatSpeed(dl.speed);
    pctEl.textContent   = `${pct}%`;
    etaEl.textContent   = dl.eta ? `· ${formatHumanETA(dl.eta)}` : (dl.speed ? '· calculating…' : '');
  } else {
    speedEl.textContent = stateBadgeLabels[st] || '';
    pctEl.textContent   = `${pct}%`;
    etaEl.textContent   = '';
  }

  speedEl.classList.toggle('reconnecting', !isReadyToSave && Boolean((dl as any).autoReconnecting));
  speedEl.classList.toggle('fast', !isReadyToSave && !Boolean((dl as any).autoReconnecting) && (dl.speed || 0) > 1024 * 1024);

  const needsCancel = [
    DOWNLOAD_STATE.QUEUED, DOWNLOAD_STATE.CONNECTING,
    DOWNLOAD_STATE.DOWNLOADING, DOWNLOAD_STATE.PAUSED,
    DOWNLOAD_STATE.MERGING, DOWNLOAD_STATE.VERIFYING,
  ].includes(st);

  const isCompleted = st === DOWNLOAD_STATE.COMPLETED;
  const isFailed    = st === DOWNLOAD_STATE.CANCELLED || st === DOWNLOAD_STATE.ERROR;
  const isActive    = st === DOWNLOAD_STATE.DOWNLOADING || st === DOWNLOAD_STATE.CONNECTING;
  const isPaused    = st === DOWNLOAD_STATE.PAUSED || st === DOWNLOAD_STATE.QUEUED;

  el.querySelector('.ctrl-save-disk')?.classList.toggle('hidden', !isReadyToSave);
  el.querySelector('.ctrl-pause')?.classList.toggle('hidden', !isActive || isReadyToSave);
  el.querySelector('.ctrl-resume')?.classList.toggle('hidden', !isPaused || isReadyToSave);
  el.querySelector('.ctrl-cancel')?.classList.toggle('hidden', !needsCancel || isReadyToSave);
  el.querySelector('.ctrl-folder')?.classList.toggle('hidden', !isCompleted);
  el.querySelector('.ctrl-retry')?.classList.toggle('hidden', !isFailed);
  el.querySelector('.ctrl-remove')?.classList.toggle('hidden', !(isCompleted || isFailed || isReadyToSave));

  // Chunk Drawer Toggle State
  const isExpanded = expandedPopupIds.has(dl.id);
  el.classList.toggle('has-drawer-open', isExpanded);

  let drawerEl = el.querySelector('.dl-popup-chunk-drawer') as HTMLElement | null;
  if (isExpanded) {
    if (!drawerEl) {
      drawerEl = document.createElement('div');
      drawerEl.className = 'dl-popup-chunk-drawer';
      el.appendChild(drawerEl);
    }
    drawerEl.innerHTML = renderPopupChunkDrawerHtml(dl);
  } else if (drawerEl) {
    drawerEl.remove();
  }
}

export function renderPopupChunkDrawerHtml(dl: any): string {
  const chunks = getVisualChunks(dl);
  const state = dl.state || dl.status || '';
  const isDone = state === DOWNLOAD_STATE.COMPLETED;
  const finishedCount = chunks.filter(c => c.status === 'done').length;
  const isAllDone = isDone || (chunks.length > 0 && finishedCount === chunks.length);

  return `
    <div class="popup-chunk-container">
      <div class="popup-chunk-header">
        <span class="popup-chunk-badge">${chunks.length} CHUNKS</span>
        <span class="popup-chunk-sub ${isAllDone ? 'all-done' : ''}">${finishedCount}/${chunks.length} Done</span>
      </div>

      <!-- Segmented Bar -->
      <div class="popup-chunk-track">
        ${chunks.map(c => `
          <div class="popup-seg-part ${c.status}" style="flex: ${c.length}" title="Chunk ${c.index + 1}: ${c.percent}%">
            <div class="popup-seg-fill" style="width: ${c.percent}%"></div>
          </div>
        `).join('')}
      </div>

      <!-- Compact 2-column Thread Chips -->
      <div class="popup-threads-chips">
        ${chunks.map(c => `
          <div class="popup-chip ${c.status}">
            <div class="popup-chip-top">
              <span class="popup-chip-num">Thread ${c.index + 1}</span>
              <span class="popup-chip-pct">${c.percent}%</span>
            </div>
            <div class="popup-chip-bar">
              <div class="popup-chip-fill" style="width: ${c.percent}%"></div>
            </div>
            <div class="popup-chip-range">${formatBytes(c.start)} – ${formatBytes(c.end)}</div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

export function updateStatusBar(): void {
  const all = getAllDownloads();
  const active = all.filter(d => (d.status || d.state) === DOWNLOAD_STATE.DOWNLOADING);
  const queued = all.filter(d => (d.status || d.state) === DOWNLOAD_STATE.QUEUED);

  const totalSpeed = active.reduce((s, d) => s + (d.speed || 0), 0);

  $statusActive.textContent = `${active.length} active`;
  $statusSpeed.textContent  = formatSpeed(totalSpeed);
  $statusQueue.textContent  = `Queue: ${queued.length}`;
}
