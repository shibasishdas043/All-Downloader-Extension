// ============================================================
//  Unit Tests — SAVING (MERGING) Hang Prevention & Recovery
// ============================================================
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { DownloadCoordinator } from '../../src/background/services/download-coordinator.ts';
import { handleMessage } from '../../src/background/services/message-router.ts';
import * as storage from '../../src/background/storage.ts';
import { DEFAULT_SETTINGS, DOWNLOAD_STATE, MSG } from '../../src/shared/constants.ts';
import type { DownloadItem, ExtensionSettings } from '../../src/shared/types.ts';

vi.mock('../../src/background/storage.ts', () => ({
  loadDownloads: vi.fn(async () => ({})),
  saveDownloads: vi.fn(async () => {}),
  upsertDownload: vi.fn(async (d) => d),
  getDownload: vi.fn(),
  deleteDownload: vi.fn(async () => {}),
  loadSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS })),
  saveSettings: vi.fn(async (s) => ({ ...DEFAULT_SETTINGS, ...s })),
  clearHistory: vi.fn(async () => {}),
  clearChunks: vi.fn(async () => {}),
  getChunkCount: vi.fn(async () => 23),
  pruneOrphanChunks: vi.fn(async () => ({ cleanedCount: 0, freedDownloadIds: [] })),
  recordCompletion: vi.fn(async () => {}),
}));

function makeMergingDownload(overrides: Partial<DownloadItem> = {}): DownloadItem {
  return {
    id: 'dl-saving-1',
    generation: 'gen-saving-1',
    url: 'https://s2-download.xyz/5ede74a557bd/Topaz.zip',
    filename: 'Topaz Gigapixel Pro 1.5.1 (x64).zip',
    filesize: 384_534_118,
    receivedBytes: 384_534_118,
    progress: 100,
    speed: 0,
    eta: null,
    status: DOWNLOAD_STATE.MERGING,
    totalChunks: 23,
    createdAt: Date.now() - 30_000,
    startedAt: Date.now() - 25_000,
    ...overrides,
  };
}

describe('SAVING (MERGING) Hang Prevention & Recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).chrome = {
      runtime: {
        id: 'test-ext-id',
        lastError: null,
        sendMessage: vi.fn(() => Promise.resolve({ success: true })),
        getURL: vi.fn((p: string) => `chrome-extension://test-ext-id/${p}`),
      },
      downloads: {
        download: vi.fn(),
        search: vi.fn(async () => []),
        resume: vi.fn((_id, cb) => cb && cb()),
        pause: vi.fn(),
        cancel: vi.fn(),
        erase: vi.fn(),
      },
      action: {
        setBadgeText: vi.fn(),
        setBadgeBackgroundColor: vi.fn(),
      },
      notifications: {
        create: vi.fn(),
      },
      alarms: {
        create: vi.fn(),
        clear: vi.fn(),
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('reconcilePendingChromeDownload completes download when onChanged complete event was missed', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const dl = makeMergingDownload({ id: 'dl-missed-complete', filesize: 1024 });
    coord.downloadCache.set(dl.id, dl);
    vi.mocked(storage.getDownload).mockResolvedValue(dl);

    const blobUrl = 'blob:chrome-extension://test-ext-id/missed';
    coord.pendingBlobSaves.set(blobUrl, {
      id: dl.id,
      targetSavePath: 'Archives/Topaz.zip',
      safeFilename: 'Topaz.zip',
      fileSize: 1024,
    });
    coord.pendingChromeDownloads.set(501, {
      id: dl.id,
      blobUrl,
      safeFilename: 'Topaz.zip',
      fileSize: 1024,
      targetSavePath: 'Archives/Topaz.zip',
    });

    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      {
        id: 501,
        state: 'complete',
        fileSize: 1024,
        filename: 'C:\\Users\\test\\Downloads\\Archives\\Topaz.zip',
      },
    ]);

    await coord.reconcilePendingChromeDownload(501);

    const updated = coord.downloadCache.get(dl.id);
    expect(updated?.status).toBe(DOWNLOAD_STATE.COMPLETED);
    expect(coord.pendingChromeDownloads.has(501)).toBe(false);
    expect(storage.clearChunks).toHaveBeenCalledWith(dl.id);
  });

  test('handleChromeDownloadCreated with already-complete state schedules async reconciliation', async () => {
    vi.useFakeTimers();
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const dl = makeMergingDownload({ id: 'dl-fast-blob', filesize: 2048 });
    coord.downloadCache.set(dl.id, dl);
    vi.mocked(storage.getDownload).mockResolvedValue(dl);

    const blobUrl = 'blob:chrome-extension://test-ext-id/fast-blob';
    coord.ownBlobUrls.add(blobUrl);
    coord.pendingBlobSaves.set(blobUrl, {
      id: dl.id,
      targetSavePath: 'Topaz.zip',
      safeFilename: 'Topaz.zip',
      fileSize: 2048,
    });

    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      {
        id: 502,
        state: 'complete',
        fileSize: 2048,
        filename: 'C:\\Users\\test\\Downloads\\Topaz.zip',
      },
    ]);

    await coord.handleChromeDownloadCreated({
      id: 502,
      url: blobUrl,
      state: 'complete',
    } as any);

    expect(coord.pendingChromeDownloads.has(502)).toBe(true);

    await vi.runOnlyPendingTimersAsync();
    coord.stopPendingSavePolling();

    expect(coord.downloadCache.get(dl.id)?.status).toBe(DOWNLOAD_STATE.COMPLETED);
    expect(coord.pendingChromeDownloads.has(502)).toBe(false);
  });

  test('FILE_TRANSIENT_ERROR auto-retries with fresh blob download when resume fails, and completes automatically', async () => {
    vi.useFakeTimers();
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const dl = makeMergingDownload({ id: 'dl-transient-retry', filesize: 50_000 });
    coord.downloadCache.set(dl.id, dl);
    coord.extensionToChromeMap.set(dl.id, 503);
    vi.mocked(storage.getDownload).mockResolvedValue(dl);

    const blobUrl = 'blob:chrome-extension://test-ext-id/transient-retry';
    coord.pendingBlobSaves.set(blobUrl, {
      id: dl.id,
      targetSavePath: 'Topaz.zip',
      safeFilename: 'Topaz.zip',
      fileSize: 50_000,
    });
    coord.pendingChromeDownloads.set(503, {
      id: dl.id,
      blobUrl,
      safeFilename: 'Topaz.zip',
      fileSize: 50_000,
      targetSavePath: 'Topaz.zip',
    });

    (globalThis as any).chrome.downloads.resume = vi.fn((_id: number, cb: () => void) => {
      (globalThis as any).chrome.runtime.lastError = { message: 'Download cannot be resumed' };
      cb();
      (globalThis as any).chrome.runtime.lastError = null;
    });
    (globalThis as any).chrome.downloads.download = vi.fn((_opts: any, cb: (id: number) => void) => {
      cb(504);
    });
    vi.mocked((globalThis as any).chrome.downloads.search).mockImplementation(async ({ id }: any) => {
      if (id === 503) return [{ id: 503, state: 'interrupted', error: 'FILE_TRANSIENT_ERROR', canResume: false }];
      if (id === 504) return [{ id: 504, state: 'complete', fileSize: 50_000, filename: 'C:\\Downloads\\Topaz.zip' }];
      return [];
    });

    await coord.handleChromeDownloadChange({
      id: 503,
      state: { previous: 'in_progress', current: 'interrupted' },
      error: { current: 'FILE_TRANSIENT_ERROR' },
    } as any);

    await vi.advanceTimersByTimeAsync(2_000);
    coord.stopPendingSavePolling();

    expect((globalThis as any).chrome.downloads.download).toHaveBeenCalledWith(
      expect.objectContaining({ url: blobUrl, conflictAction: 'uniquify' }),
      expect.any(Function)
    );
    expect(coord.downloadCache.get(dl.id)?.status).toBe(DOWNLOAD_STATE.COMPLETED);
    expect(coord.pendingChromeDownloads.has(504)).toBe(false);
    expect(storage.clearChunks).toHaveBeenCalledWith(dl.id);
  });

  test('FILE_TRANSIENT_ERROR falls back to Save to Disk when retries are exhausted or download fails', async () => {
    vi.useFakeTimers();
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const dl = makeMergingDownload({ id: 'dl-transient-fail', filesize: 50_000 });
    coord.downloadCache.set(dl.id, dl);
    coord.extensionToChromeMap.set(dl.id, 503);

    const blobUrl = 'blob:chrome-extension://test-ext-id/transient';
    coord.pendingBlobSaves.set(blobUrl, {
      id: dl.id,
      targetSavePath: 'Topaz.zip',
      safeFilename: 'Topaz.zip',
      fileSize: 50_000,
    });
    coord.pendingChromeDownloads.set(503, {
      id: dl.id,
      blobUrl,
      safeFilename: 'Topaz.zip',
      fileSize: 50_000,
      targetSavePath: 'Topaz.zip',
    });

    (globalThis as any).chrome.downloads.resume = vi.fn((_id: number, cb: () => void) => {
      (globalThis as any).chrome.runtime.lastError = { message: 'Download cannot be resumed' };
      cb();
      (globalThis as any).chrome.runtime.lastError = null;
    });
    (globalThis as any).chrome.downloads.download = vi.fn((_opts: any, cb: (id?: number) => void) => {
      (globalThis as any).chrome.runtime.lastError = { message: 'Disk busy' };
      cb(undefined);
      (globalThis as any).chrome.runtime.lastError = null;
    });
    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      { id: 503, state: 'interrupted', error: 'FILE_TRANSIENT_ERROR', canResume: false },
    ]);

    await coord.handleChromeDownloadChange({
      id: 503,
      state: { previous: 'in_progress', current: 'interrupted' },
      error: { current: 'FILE_TRANSIENT_ERROR' },
    } as any);

    await vi.advanceTimersByTimeAsync(2_000);

    const updated = coord.downloadCache.get(dl.id);
    expect(updated?.status).toBe(DOWNLOAD_STATE.PAUSED);
    expect(updated?.isReadyToSave).toBe(true);
    expect(coord.pendingChromeDownloads.has(503)).toBe(false);
    expect(coord.extensionToChromeMap.has(dl.id)).toBe(false);
    expect(storage.clearChunks).not.toHaveBeenCalled();
  });

  test('restoreInProgressDownloads recovers stuck merging item with chunks as Ready to Save', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const stuck = makeMergingDownload({ id: 'dl-stuck-merging' });
    vi.mocked(storage.loadDownloads).mockResolvedValue({ [stuck.id]: stuck });
    vi.mocked(storage.getChunkCount).mockResolvedValue(23);

    await coord.restoreInProgressDownloads();

    const updated = coord.downloadCache.get(stuck.id);
    expect(updated?.status).toBe(DOWNLOAD_STATE.PAUSED);
    expect(updated?.isReadyToSave).toBe(true);
    expect(updated?.percent).toBe(100);
  });

  test('restoreInProgressDownloads finalizes merging item as completed when Chrome already finished saving', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const stuck = makeMergingDownload({
      id: 'dl-already-saved',
      chromeDownloadId: 601,
      filesize: 384_534_118,
    });
    vi.mocked(storage.loadDownloads).mockResolvedValue({ [stuck.id]: stuck });
    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      {
        id: 601,
        state: 'complete',
        fileSize: 384_534_118,
        filename: 'C:\\Downloads\\Topaz Gigapixel Pro 1.5.1 (x64).zip',
      },
    ]);

    await coord.restoreInProgressDownloads();

    const updated = coord.downloadCache.get(stuck.id);
    expect(updated?.status).toBe(DOWNLOAD_STATE.COMPLETED);
    expect(storage.clearChunks).toHaveBeenCalledWith(stuck.id);
  });

  test('PAUSE_DOWNLOAD in message-router cleanly pauses a MERGING download to Ready to Save', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const stuck = makeMergingDownload({ id: 'dl-pause-merging' });
    coord.downloadCache.set(stuck.id, stuck);
    coord.extensionToChromeMap.set(stuck.id, 701);
    vi.mocked(storage.getDownload).mockResolvedValue(stuck);

    const res = await handleMessage(
      { type: MSG.PAUSE_DOWNLOAD, id: stuck.id },
      coord,
      () => {}
    );

    expect(res.ok).toBe(true);
    const updated = coord.downloadCache.get(stuck.id);
    expect(updated?.status).toBe(DOWNLOAD_STATE.PAUSED);
    expect(updated?.isReadyToSave).toBe(true);
    expect((globalThis as any).chrome.downloads.pause).not.toHaveBeenCalled();
    expect(storage.clearChunks).not.toHaveBeenCalled();
  });

  test('handleDeterminingFilename falls back safely if suggest throws on long/invalid path', () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const blobUrl = 'blob:chrome-extension://test-ext-id/long-path';
    coord.pendingBlobSaves.set(blobUrl, {
      id: 'dl-path',
      targetSavePath: 'Very/Deep/Subfolder/Topaz.zip',
      safeFilename: 'Topaz.zip',
      fileSize: 1000,
    });

    const suggest = vi.fn((arg?: any) => {
      if (arg?.filename === 'Very/Deep/Subfolder/Topaz.zip') {
        throw new Error('Invalid filename');
      }
    });

    const handled = coord.handleDeterminingFilename({ id: 801, url: blobUrl } as any, suggest);
    expect(handled).toBe(true);
    expect(suggest).toHaveBeenCalledTimes(2);
    expect(suggest).toHaveBeenLastCalledWith({
      filename: 'Topaz.zip',
      conflictAction: 'uniquify',
    });
  });

  test('SAVE_VIA_BROWSER routes <1.5GB Ready-to-Save downloads to forced browser blob save and rejects >=1.5GB', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const smallDl = makeMergingDownload({
      id: 'dl-small-fallback',
      status: DOWNLOAD_STATE.PAUSED,
      isReadyToSave: true,
      filesize: 384_534_118,
    });
    vi.mocked(storage.getDownload).mockResolvedValueOnce(smallDl);
    const saveSpy = vi.spyOn(coord, 'saveExistingDownloadToDisk').mockResolvedValue(undefined);

    const okRes = await handleMessage({ type: MSG.SAVE_VIA_BROWSER, id: smallDl.id }, coord, () => {});
    expect(okRes.ok).toBe(true);
    expect(saveSpy).toHaveBeenCalledWith(smallDl, true);

    const largeDl = makeMergingDownload({
      id: 'dl-large-iso',
      status: DOWNLOAD_STATE.PAUSED,
      isReadyToSave: true,
      filesize: 2.5 * 1024 * 1024 * 1024,
    });
    vi.mocked(storage.getDownload).mockResolvedValueOnce(largeDl);

    const failRes = await handleMessage({ type: MSG.SAVE_VIA_BROWSER, id: largeDl.id }, coord, () => {});
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('1.5 GB');
  });

  test('saveExistingDownloadToDisk(dl, true) transitions PAUSED -> MERGING and completes browser save', async () => {
    vi.useFakeTimers();
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const pausedDl = makeMergingDownload({
      id: 'dl-paused-save',
      status: DOWNLOAD_STATE.PAUSED,
      isReadyToSave: true,
      filesize: 50_000,
    });
    coord.downloadCache.set(pausedDl.id, pausedDl);
    vi.mocked(storage.getDownload).mockResolvedValue(pausedDl);

    const blobUrl = 'blob:chrome-extension://test-ext-id/paused-save';
    (globalThis as any).chrome.runtime.getContexts = vi.fn(async () => [{ documentUrl: 'offscreen' }]);
    (globalThis as any).chrome.runtime.sendMessage = vi.fn(async (msg: any) => {
      if (msg?.type === MSG.OFFSCREEN_CREATE_BLOB_URL) {
        return { success: true, blobUrl, size: 50_000 };
      }
      return { success: true };
    });
    (globalThis as any).chrome.downloads.download = vi.fn((_opts: any, cb: (id: number) => void) => {
      cb(901);
    });
    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      { id: 901, state: 'complete', fileSize: 50_000, filename: 'C:\\Downloads\\Archives\\Topaz.zip' },
    ]);

    await coord.saveExistingDownloadToDisk(pausedDl, true);
    expect(coord.downloadCache.get(pausedDl.id)?.status).toBe(DOWNLOAD_STATE.MERGING);
    expect(coord.downloadCache.get(pausedDl.id)?.isReadyToSave).toBe(false);
    expect(coord.pendingChromeDownloads.has(901)).toBe(true);

    await vi.runOnlyPendingTimersAsync();
    coord.stopPendingSavePolling();

    expect(coord.downloadCache.get(pausedDl.id)?.status).toBe(DOWNLOAD_STATE.COMPLETED);
    expect(storage.clearChunks).toHaveBeenCalledWith(pausedDl.id);
  });

  test('restoreInProgressDownloads re-attaches active in_progress Chrome download instead of downgrading to Ready to Save', async () => {
    vi.useFakeTimers();
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const activeMerging = makeMergingDownload({
      id: 'dl-active-save',
      chromeDownloadId: 911,
      filesize: 384_534_118,
    });
    vi.mocked(storage.loadDownloads).mockResolvedValue({ [activeMerging.id]: activeMerging });
    vi.mocked(storage.getDownload).mockResolvedValue(activeMerging);

    let phase: 'in_progress' | 'complete' = 'in_progress';
    vi.mocked((globalThis as any).chrome.downloads.search).mockImplementation(async () => [
      {
        id: 911,
        url: 'blob:chrome-extension://test-ext-id/active-save',
        state: phase,
        bytesReceived: 384_534_118,
        totalBytes: 384_534_118,
        fileSize: 384_534_118,
        filename: 'C:\\Downloads\\Archives\\Topaz Gigapixel Pro 1.5.1 (x64).zip',
      },
    ]);

    await coord.restoreInProgressDownloads();

    expect(coord.downloadCache.get(activeMerging.id)?.status).toBe(DOWNLOAD_STATE.MERGING);
    expect(coord.downloadCache.get(activeMerging.id)?.isReadyToSave).toBeFalsy();
    expect(coord.pendingChromeDownloads.has(911)).toBe(true);

    phase = 'complete';
    await coord.reconcilePendingChromeDownload(911);
    coord.stopPendingSavePolling();

    expect(coord.downloadCache.get(activeMerging.id)?.status).toBe(DOWNLOAD_STATE.COMPLETED);
    expect(coord.pendingChromeDownloads.has(911)).toBe(false);
    expect(storage.clearChunks).toHaveBeenCalledWith(activeMerging.id);
  });

  test('restoreInProgressDownloads matches completed blob download by filename when chromeDownloadId was missing', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const unlinkedMerging = makeMergingDownload({
      id: 'dl-unlinked-save',
      filesize: 384_534_118,
      savePath: 'Archives/Topaz Gigapixel Pro 1.5.1 (x64).zip',
    });
    vi.mocked(storage.loadDownloads).mockResolvedValue({ [unlinkedMerging.id]: unlinkedMerging });
    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      {
        id: 912,
        url: 'blob:chrome-extension://test-ext-id/unlinked-save',
        state: 'complete',
        fileSize: 384_534_118,
        filename: 'C:\\Downloads\\Archives\\Topaz Gigapixel Pro 1.5.1 (x64).zip',
        startTime: new Date(unlinkedMerging.startedAt!).toISOString(),
      },
    ]);

    await coord.restoreInProgressDownloads();

    expect(coord.downloadCache.get(unlinkedMerging.id)?.status).toBe(DOWNLOAD_STATE.COMPLETED);
    expect(coord.downloadCache.get(unlinkedMerging.id)?.chromeDownloadId).toBe(912);
    expect(storage.clearChunks).toHaveBeenCalledWith(unlinkedMerging.id);
  });

  test('assembleAndVerifyBlob recreates offscreen document once on channel disconnect', async () => {
    vi.useFakeTimers();
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const pausedDl = makeMergingDownload({
      id: 'dl-offscreen-recover',
      status: DOWNLOAD_STATE.PAUSED,
      isReadyToSave: true,
      filesize: 50_000,
    });
    coord.downloadCache.set(pausedDl.id, pausedDl);
    vi.mocked(storage.getDownload).mockResolvedValue(pausedDl);

    const blobUrl = 'blob:chrome-extension://test-ext-id/recovered';
    let hasOffscreen = true;
    (globalThis as any).chrome.runtime.getContexts = vi.fn(async () =>
      hasOffscreen ? [{ documentUrl: 'offscreen' }] : []
    );
    (globalThis as any).chrome.offscreen = {
      closeDocument: vi.fn(async () => {
        hasOffscreen = false;
      }),
      createDocument: vi.fn(async () => {
        hasOffscreen = true;
      }),
      Reason: { BLOBS: 'BLOBS' },
    };

    let offscreenCalls = 0;
    (globalThis as any).chrome.runtime.sendMessage = vi.fn(async (msg: any) => {
      if (msg?.type === MSG.OFFSCREEN_CREATE_BLOB_URL) {
        offscreenCalls++;
        if (offscreenCalls === 1) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return { success: true, blobUrl, size: 50_000 };
      }
      return { success: true };
    });
    (globalThis as any).chrome.downloads.download = vi.fn((_opts: any, cb: (id: number) => void) => cb(913));
    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      { id: 913, state: 'complete', fileSize: 50_000, filename: 'C:\\Downloads\\Archives\\Topaz.zip' },
    ]);

    await coord.saveExistingDownloadToDisk(pausedDl, true);
    expect((globalThis as any).chrome.offscreen.closeDocument).toHaveBeenCalledTimes(1);
    expect((globalThis as any).chrome.offscreen.createDocument).toHaveBeenCalledTimes(1);

    await vi.runOnlyPendingTimersAsync();
    coord.stopPendingSavePolling();

    expect(coord.downloadCache.get(pausedDl.id)?.status).toBe(DOWNLOAD_STATE.COMPLETED);
  });

  test('reconcilePendingChromeDownload preserves AV-scanning 100%-written saves past 120s and falls back early on Safe Browsing danger pause', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS } as ExtensionSettings);
    const avScanDl = makeMergingDownload({ id: 'dl-av-scan', filesize: 10_000 });
    coord.downloadCache.set(avScanDl.id, avScanDl);
    coord.extensionToChromeMap.set(avScanDl.id, 914);
    coord.pendingChromeDownloads.set(914, {
      id: avScanDl.id,
      blobUrl: 'blob:chrome-extension://test-ext-id/av',
      safeFilename: 'Topaz.zip',
      fileSize: 10_000,
      targetSavePath: 'Archives/Topaz.zip',
    });
    coord.pendingSaveMeta.set(914, {
      startedAt: Date.now() - 150_000,
      lastBytes: 10_000,
      lastActivityAt: Date.now() - 150_000,
    });

    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      {
        id: 914,
        state: 'in_progress',
        paused: false,
        danger: 'safe',
        bytesReceived: 10_000,
        totalBytes: 10_000,
      },
    ]);

    await coord.reconcilePendingChromeDownload(914);
    expect(coord.pendingChromeDownloads.has(914)).toBe(true);
    expect((globalThis as any).chrome.downloads.cancel).not.toHaveBeenCalled();

    // Now simulate Chrome Safe Browsing danger hold
    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      {
        id: 914,
        state: 'in_progress',
        paused: false,
        danger: 'uncommon',
        bytesReceived: 10_000,
        totalBytes: 10_000,
      },
    ]);

    await coord.reconcilePendingChromeDownload(914);
    expect(coord.pendingChromeDownloads.has(914)).toBe(false);
    expect(coord.downloadCache.get(avScanDl.id)?.status).toBe(DOWNLOAD_STATE.PAUSED);
    expect(coord.downloadCache.get(avScanDl.id)?.isReadyToSave).toBe(true);
    expect(coord.downloadCache.get(avScanDl.id)?.errorMessage).toContain('security check');
  });
});
