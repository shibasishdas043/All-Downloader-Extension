// ============================================================
//  All-Downloader — Dashboard Add Download Modal
// ============================================================
import { MSG } from '../../shared/constants.js';
import { isValidUrl } from '../../shared/utils.js';
import { sendMsg } from './api.js';

export function bindModal(): void {
  const $modal = document.getElementById('modal-add');
  if (!$modal) return;

  const closeAndReset = () => {
    $modal.hidden = true;
    const urlInput = document.getElementById('dash-url-input') as HTMLInputElement | null;
    const fnInput = document.getElementById('dash-filename-input') as HTMLInputElement | null;
    const scInput = document.getElementById('dash-schedule-input') as HTMLInputElement | null;
    if (urlInput) urlInput.value = '';
    if (fnInput) fnInput.value = '';
    if (scInput) scInput.value = '';
  };

  document.getElementById('modal-close')?.addEventListener('click', closeAndReset);
  document.getElementById('dash-modal-cancel')?.addEventListener('click', closeAndReset);
  $modal.addEventListener('click', (e) => { if (e.target === $modal) closeAndReset(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$modal.hidden) closeAndReset();
  });

  const btnStart = document.getElementById('dash-btn-start') as HTMLButtonElement | null;
  btnStart?.addEventListener('click', async () => {
    if (btnStart.disabled) return;
    const urlInput = document.getElementById('dash-url-input') as HTMLInputElement | null;
    const url = urlInput?.value.trim() || '';
    const fnInput = document.getElementById('dash-filename-input') as HTMLInputElement | null;
    const filename = fnInput?.value.trim() || undefined;
    const scInput = document.getElementById('dash-schedule-input') as HTMLInputElement | null;
    const sched = scInput?.value;

    if (!isValidUrl(url)) {
      if (urlInput) {
        urlInput.style.background = 'rgba(255, 0, 0, 0.08)';
        urlInput.focus();
        setTimeout(() => { urlInput.style.background = ''; }, 1500);
      }
      return;
    }

    const parsedSched = sched ? new Date(sched).getTime() : null;
    const scheduledAt = parsedSched && Number.isFinite(parsedSched) && parsedSched > Date.now() ? parsedSched : null;

    btnStart.disabled = true;
    try {
      await sendMsg({ type: MSG.START_DOWNLOAD, payload: { url, filename, scheduledAt } });
      closeAndReset();
    } finally {
      btnStart.disabled = false;
    }
  });
}
