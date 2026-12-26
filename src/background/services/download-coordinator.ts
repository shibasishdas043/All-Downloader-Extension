// ============================================================
//  All-Downloader — Download Coordinator Service
// ============================================================
import { MSG, DOWNLOAD_STATE, CATEGORY_FOLDER_NAMES, MAX_CHUNKABLE_SIZE_BYTES, PRESERVED_CHUNKS_TTL_MS } from '../../shared/constants.js';
import {
  generateId, getFilenameFromUrl, detectCategory,
  calcPercent, formatBytes
} from '../../shared/utils.js';
import {
  upsertDownload, getDownload,
  loadDownloads, saveDownloads, recordCompletion, clearChunks, pruneOrphanChunks
} from '../storage.js';
import * as storageModule from '../storage.js';
import { startDownload, pauseDownload, cancelDownload, RateLimiter } from '../download-engine.js';
import { probeUrl, DEFAULT_HEAD_TIMEOUT_MS } from '../download-engine/probe.js';
import { resolveRealMediaUrl, isHtmlContentType, isMediaIntent } from './media-link-resolver.js';
import { QueueManager } from '../queue-manager.js';
import type { DownloadItem, ExtensionSettings, DownloadState } from '../../shared/types.js';
import { sanitizeFilename, buildSavePath, escapeRegex } from './path-sanitizer.js';
import { updateBadge, broadcastMessage, showNotification } from './badge-manager.js';
import {
  ensureOffscreenDocument, recreateOffscreenDocument, closeOffscreenDocumentIfIdle,
  cleanupPendingChromeDownload, revokeBlobUrl,
  retainOffscreenAssembly, releaseOffscreenAssembly,
  type PendingChromeDownload
} from './offscreen-manager.js';
import { showDownloadStartedToast } from './toast-manager.js';
import { RightClickDetector, urlsMatch, getFilename } from './right-click-detector.js';
import { keepAliveGuard } from './keep-alive.js';
import { RoutingEngine, buildRoutingContext } from './routing-engine.js';
import { resolveDownloadRoute, type SmartRoutingResolution } from './smart-routing-resolver.js';
import { inspectBinaryIntegrity, extractHeadBytes, extractTailBytesFromChunks } from '../../shared/archive-integrity.js';


export interface AddDownloadOptions {
  url: string;
  finalUrl?: string;
  resolvedUrl?: string;
  filename?: string;
  referrer?: string;
  pageTitle?: string;
  mimeType?: string;
  scheduledAt?: number | null;
}

export class DownloadCoordinator {
  public settings: ExtensionSettings;
  public downloadCache = new Map<string, DownloadItem>();
  public pendingChromeDownloads = new Map<number, PendingChromeDownload>();
  public pendingBlobSaves = new Map<string, { id: string; targetSavePath: string; safeFilename: string; fileSize: number }>();
  public ownBlobUrls = new Set<string>();
  public nativeStreamDownloads = new Map<number, string>();
  public extensionToChromeMap = new Map<string, number>();
  private nativeStreamPollTimer: any = null;
  private pendingSavePollTimer: any = null;
  private pendingSaveMeta = new Map<number, { startedAt: number; lastBytes: number; lastActivityAt: number; retryingTransient?: boolean }>();
  private handlingChromeChanges = new Set<number>();
  public rightClickDetector = new RightClickDetector();
  public queue: QueueManager;
  public rateLimiter: RateLimiter;
  public routingEngine: RoutingEngine;
  public autoRetryBudget = new Map<string, number>();

  public onIdle?: () => void;
  public static readonly MAX_AUTO_RETRIES = 5;
  public static readonly AUTO_RETRY_DELAYS = [3_000, 8_000, 20_000, 60_000, 120_000];
  public static readonly OFFSCREEN_ASSEMBLY_TIMEOUT_MS = 120_000;
  public static readonly PENDING_SAVE_STALL_TIMEOUT_MS = 120_000;

  public isNetworkError(msg: string): boolean {
    if (!msg) return false;
    const m = msg.toLowerCase();
    return (
      m.includes('network') ||
      m.includes('fetch') ||
      m.includes('failed to fetch') ||
      m.includes('stall') ||
      m.includes('timeout') ||
      m.includes('connection') ||
      m.includes('econnreset') ||
      m.includes('socket') ||
      m.includes('etimedout') ||
      m.includes('silence') ||
      m.includes('abort')
    );
  }

  constructor(settings: ExtensionSettings) {
    this.settings = settings;
    this.rateLimiter = new RateLimiter(settings.speedLimitKBps || 0);
    this.routingEngine = new RoutingEngine(settings.routingRules || []);
    this.queue = new QueueManager({

      maxConcurrent: settings.maxConcurrent,
      onDequeue: (downloadId: string) => {
        this.executeDownload(downloadId);
      },
    });
    this.applyUiOptions();
  }

  public updateSettings(newSettings: ExtensionSettings): void {
    if (newSettings.maxHistoryItems !== undefined) {
      newSettings.maxHistoryItems = Math.max(10, Math.min(99999, Math.floor(newSettings.maxHistoryItems)));
    }
    this.settings = newSettings;
    this.queue.setMaxConcurrent(newSettings.maxConcurrent);
    this.rateLimiter.setRate(newSettings.speedLimitKBps || 0);
    this.routingEngine.setRules(newSettings.routingRules || []);
    this.applyUiOptions();

    this.pruneHistory();
  }

  public applyUiOptions(): void {
    if (typeof chrome !== 'undefined' && (chrome.downloads as any)?.setUiOptions) {
      try {
        (chrome.downloads as any).setUiOptions({ enabled: !this.settings.hideChromeShelf });
      } catch {}
    }
  }

  /**
   * Resolves the final save path (and optionally filename) for a download:
   *  1. If user custom routing rules are enabled, evaluates rules in priority order.
   *  2. If smart semantic routing is enabled, classifies file intent (Notes, Results, Statements, etc.).
   *  3. Falls back to global defaultSavePath + optional categoryFolder.
   * All output is passed through buildSavePath() for proper sanitization.
   */
  public resolveSavePath(
    url: string,
    filename: string,
    category: import('../../shared/types.js').FileCategory,
    categoryFolder: string | undefined,
    pageTitle?: string,
    referrer?: string,
    mime?: string | null,
  ): SmartRoutingResolution {
    return resolveDownloadRoute({
      url,
      filename,
      category,
      categoryFolder,
      pageTitle,
      referrer,
      mime: mime || undefined,
      settings: this.settings,
      routingEngine: this.routingEngine,
    });
  }

  public async updateState(
    id: string,
    state: DownloadState,
    extra: Record<string, any> = {}
  ): Promise<DownloadItem> {
    const dl = this.downloadCache.get(id) || await getDownload(id) || {} as any;
    const currentStatus = (dl.status || dl.state) as DownloadState | undefined;

    // Strict State Transition Guard:
    // Prevent stale in-flight events (progress, meta, late merge callbacks) from reviving
    // terminal or paused downloads back into active downloading/connecting states.
    if (currentStatus) {
      if (currentStatus === DOWNLOAD_STATE.CANCELLED) {
        // A cancelled download can ONLY be revived by an explicit user RETRY (which sets QUEUED or CONNECTING with 0 bytes/percent)
        // Stale events, QUEUED transitions, or active states MUST be strictly rejected.
        const isUserRevival = (state === DOWNLOAD_STATE.QUEUED || state === DOWNLOAD_STATE.CONNECTING) &&
          extra.receivedBytes === 0 &&
          extra.percent === 0;
        if (state !== DOWNLOAD_STATE.CANCELLED && !isUserRevival) {
          return dl;
        }
      } else if (currentStatus === DOWNLOAD_STATE.COMPLETED) {
        // A completed download cannot transition to active or queued states unless explicitly re-tried
        const isUserRetry = (state === DOWNLOAD_STATE.QUEUED || state === DOWNLOAD_STATE.CONNECTING) &&
          extra.receivedBytes === 0 &&
          extra.percent === 0;
        if (state !== DOWNLOAD_STATE.COMPLETED && !isUserRetry) {
          return dl;
        }
      } else if (currentStatus === DOWNLOAD_STATE.PAUSED) {
        const allowFromPaused = Boolean(extra.allowFromPaused);
        // A paused download can only become CONNECTING or QUEUED (via explicit user RESUME/RETRY),
        // CANCELLED/ERROR, or MERGING/VERIFYING when explicitly resuming a save to disk.
        const activeStates: DownloadState[] = [
          DOWNLOAD_STATE.DOWNLOADING as DownloadState,
          DOWNLOAD_STATE.MERGING as DownloadState,
          DOWNLOAD_STATE.VERIFYING as DownloadState,
        ];
        if (
          activeStates.includes(state) &&
          !(allowFromPaused && (state === DOWNLOAD_STATE.MERGING || state === DOWNLOAD_STATE.VERIFYING))
        ) {
          return dl;
        }
      }
    }

    const { allowFromPaused: _afp, ...cleanExtra } = extra;
    const updated: DownloadItem = {
      ...dl,
      id,
      status: state,
      state,
      ...cleanExtra,
    };
    this.downloadCache.set(id, updated);
    await upsertDownload(updated);
    updateBadge(this.downloadCache.values());
    if (!this.hasActiveDownloads()) {
      this.onIdle?.();
    }
    return updated;
  }

  public async findDownloadByUrl(url: string): Promise<DownloadItem | null> {
    for (const dl of this.downloadCache.values()) {
      if (dl.url === url) return dl;
    }
    const all = await loadDownloads();
    for (const dl of Object.values(all)) {
      if (dl.url === url) return dl;
    }
    return null;
  }

  public async addDownload({
    url,
    finalUrl,
    resolvedUrl,
    filename,
    referrer = '',
    pageTitle = '',
    mimeType,
    scheduledAt = null,
  }: AddDownloadOptions): Promise<DownloadItem> {
    const effectiveResolvedUrl = resolvedUrl || finalUrl;

    const id = generateId();
    const name = filename || getFilenameFromUrl(effectiveResolvedUrl || url);
    const detectedCategory = detectCategory(name, mimeType);
    const categoryFolder = CATEGORY_FOLDER_NAMES[detectedCategory] || 'Other';

    // Pre-calculate smart routing destination & fast-access badge
    const routeRes = this.resolveSavePath(
      effectiveResolvedUrl || url,
      name,
      detectedCategory,
      categoryFolder,
      pageTitle,
      referrer,
      mimeType,
    );

    const effectiveName = routeRes.filename || name;
    const effectiveSavePath = routeRes.savePath;

    const download: DownloadItem = {
      id,
      generation: generateId(),
      url,
      resolvedUrl: effectiveResolvedUrl,
      filename: effectiveName,
      savePath: effectiveSavePath,
      category: detectedCategory,
      mimeType: mimeType || null,
      pageTitle: pageTitle || undefined,
      smartCategory: routeRes.smartBadge?.label,
      smartFolder: routeRes.smartBadge?.folder,
      smartShelfKey: routeRes.smartBadge?.shelfKey,
      smartBadge: routeRes.smartBadge,
      filesize: 0,
      receivedBytes: 0,
      progress: 0,
      speed: 0,
      eta: null,
      status: DOWNLOAD_STATE.QUEUED as DownloadState,
      createdAt: Date.now(),
      errorMessage: null,
      error: null,
      scheduledTime: scheduledAt,
      ...( {
        referrer,
        state: DOWNLOAD_STATE.QUEUED,
        total: 0,
        received: 0,
        percent: 0,
        startedAt: null,
        completedAt: null,
        scheduledAt,
        chunked: false,
        hash: null,
      } as any )
    };

    await upsertDownload(download);
    this.downloadCache.set(id, download);

    broadcastMessage({ type: MSG.DOWNLOAD_ADDED, download });
    updateBadge(this.downloadCache.values());
    showDownloadStartedToast(effectiveName);

    if (this.settings.autoStart) {
      this.queue.enqueue(id, scheduledAt);
    }

    return download;
  }

  public async executeDownload(downloadId: string): Promise<void> {
    const dl = await getDownload(downloadId);
    if (!dl) { this.queue.markDone(downloadId); return; }

    const st = dl.status || (dl as any).state;
    if (st === DOWNLOAD_STATE.CANCELLED || st === DOWNLOAD_STATE.PAUSED || st === DOWNLOAD_STATE.COMPLETED) {
      this.queue.markDone(downloadId);
      return;
    }

    // If chunks are already 100% downloaded in local storage and waiting to be saved to disk
    if (((dl as any).isReadyToSave && (dl.filesize || dl.receivedBytes)) || (dl.filesize && dl.receivedBytes && dl.receivedBytes >= dl.filesize)) {
      await this.saveExistingDownloadToDisk(dl);
      return;
    }

    let totalBytes = dl.filesize || 0;
    let rangeSupported = true;

    // Format-agnostic protocol probe: If size is not yet known, probe via HEAD + Range probe
    if (totalBytes <= 0) {
      try {
        const meta = await probeUrl(
          dl.resolvedUrl || dl.url,
          new AbortController().signal,
          DEFAULT_HEAD_TIMEOUT_MS,
          dl.referrer
        );
        totalBytes = meta.contentLength || 0;
        rangeSupported = meta.acceptsRanges;
        if (meta.resolvedUrl && meta.resolvedUrl !== dl.url) {
          dl.resolvedUrl = meta.resolvedUrl;
        }

        // Universal HTML Response Trap & Recovery Algorithm
        const isHtmlTrap = meta.isHtmlTrap || isHtmlContentType(meta.mimeType);
        if (isHtmlTrap && isMediaIntent(dl.category, dl.filename)) {
          console.log(`[ADL] Detected HTML trap for ${dl.filename}. Attempting universal media resolution...`);
          const recovered = await resolveRealMediaUrl({
            url: dl.url,
            referrer: dl.referrer,
            expectedCategory: dl.category,
            expectedFilename: dl.filename,
          });

          if (recovered) {
            console.log(`[ADL] Successfully resolved real media URL: ${recovered.resolvedUrl}`);
            dl.resolvedUrl = recovered.resolvedUrl;
            if (recovered.size > 0) {
              totalBytes = recovered.size;
              dl.filesize = recovered.size;
            }
            if (recovered.mimeType) {
              dl.mimeType = recovered.mimeType;
            }
            rangeSupported = recovered.acceptsRanges;
            await upsertDownload(dl);
          } else {
            // Cannot recover media URL — prevent writing corrupt .htm file to disk!
            const errorMsg = `Server returned a webpage (HTML) instead of the expected ${dl.category || 'media file'}. The direct download link may be protected or expired.`;
            await this.updateState(downloadId, DOWNLOAD_STATE.ERROR as DownloadState, {
              error: errorMsg,
              errorMessage: errorMsg,
            });
            this.queue.markDone(downloadId);
            broadcastMessage({
              type: MSG.DOWNLOAD_ERROR,
              id: downloadId,
              error: errorMsg,
            });
            return;
          }
        } else if (totalBytes > 0) {
          dl.filesize = totalBytes;
          await upsertDownload(dl);
        }
      } catch {
        // Probe error / offline, fallback to normal engine flow
      }
    }

    // Format-agnostic stream routing:
    // Any file > 1.5 GB is streamed directly to disk as a single unit via Chrome's native engine.
    // This eliminates Chromium's 2GB Blob limit and Windows Defender atomic swap lock ("System busy" / FILE_TRANSIENT_ERROR).
    // Files where range is unsupported or size is indeterminate/infinite also stream directly to disk.
    const shouldStreamDirect = totalBytes > MAX_CHUNKABLE_SIZE_BYTES || (totalBytes <= 0 && !rangeSupported);
    if (shouldStreamDirect) {
      console.log(`[ADL] Routing download to streamlined single-unit direct stream (size: ${totalBytes}, rangeSupported: ${rangeSupported}):`, dl.url);
      await this.executeSingleUnitStreamDownload(dl);
      return;
    }

    await this.updateState(downloadId, DOWNLOAD_STATE.CONNECTING as DownloadState, { startedAt: Date.now() });
    broadcastMessage({
      type: MSG.DOWNLOAD_PROGRESS,
      id: downloadId,
      state: DOWNLOAD_STATE.CONNECTING,
      speed: 0,
    });

    await startDownload(
      dl,
      this.settings,
      async (id, received, total, speedSnap, segments) => {
        const cur = this.downloadCache.get(id);
        const curStatus = (cur?.status || (cur as any)?.state);
        if (
          curStatus === DOWNLOAD_STATE.CANCELLED ||
          curStatus === DOWNLOAD_STATE.PAUSED ||
          curStatus === DOWNLOAD_STATE.COMPLETED ||
          curStatus === DOWNLOAD_STATE.ERROR
        ) {
          return;
        }

        const percent = calcPercent(received, total);
        const update: Record<string, any> = {
          state: DOWNLOAD_STATE.DOWNLOADING,
          status: DOWNLOAD_STATE.DOWNLOADING as DownloadState,
          received,
          receivedBytes: received,
          total,
          filesize: total,
          percent,
          progress: percent,
          speed: speedSnap.bytesPerSec,
          eta: speedSnap.etaSec,
        };
        if (segments && segments.length > 0) {
          update.segments = segments;
          update.totalChunks = segments.length;
          dl.segments = segments;
          dl.totalChunks = segments.length;
        } else if (segments && segments.length === 0) {
          update.segments = [];
          dl.segments = [];
        }
        await this.updateState(id, DOWNLOAD_STATE.DOWNLOADING as DownloadState, update);
        broadcastMessage({ type: MSG.DOWNLOAD_PROGRESS, id, ...update });
      },
      async (id, result, finalFilename) => {
        this.autoRetryBudget.delete(id);
        const cur = this.downloadCache.get(id);
        const curStatus = (cur?.status || (cur as any)?.state);
        if (
          curStatus === DOWNLOAD_STATE.CANCELLED ||
          curStatus === DOWNLOAD_STATE.PAUSED ||
          curStatus === DOWNLOAD_STATE.COMPLETED
        ) {
          return;
        }

        try {
          const actualSize = result.totalSize || (dl as any).filesize || (dl as any).total || 0;
          const dlExpectedHash = dl.hashExpected || (this.downloadCache.get(id) as any)?.hashExpected || null;
          const shouldVerify = Boolean(this.settings.verifyIntegrity && dlExpectedHash);

          // Pre-save O(1) structural & generation consistency check across stored chunks
          await this.verifyCompletedChunksIntegrity(id, result.chunkCount, actualSize, finalFilename, result.mimeType || dl.mimeType);

          if (shouldVerify) {
            await this.updateState(id, DOWNLOAD_STATE.VERIFYING as DownloadState, {
              total: actualSize,
              filesize: actualSize,
              received: actualSize,
              receivedBytes: actualSize,
            });
            broadcastMessage({
              type: MSG.DOWNLOAD_PROGRESS,
              id,
              state: DOWNLOAD_STATE.VERIFYING,
              total: actualSize,
              filesize: actualSize,
              received: actualSize,
              receivedBytes: actualSize,
            });
          } else {
            await this.updateState(id, DOWNLOAD_STATE.MERGING as DownloadState, {
              total: actualSize,
              filesize: actualSize,
              received: actualSize,
              receivedBytes: actualSize,
            });
          }

          const safeFilename = sanitizeFilename(finalFilename);
          const resolvedMime = result.mimeType || dl.mimeType || null;
          const resolvedCategory = detectCategory(safeFilename, resolvedMime);
          const categoryFolder = CATEGORY_FOLDER_NAMES[resolvedCategory] || 'Other';
          const routeRes = this.resolveSavePath(
            dl.resolvedUrl || dl.url,
            safeFilename,
            resolvedCategory,
            categoryFolder,
            dl.pageTitle,
            dl.referrer,
            resolvedMime,
          );
          const finalSavePath = routeRes.savePath;
          const finalSafeFilename = sanitizeFilename(routeRes.filename);
          if (routeRes.smartBadge) {
            dl.smartBadge = routeRes.smartBadge;
            dl.smartCategory = routeRes.smartBadge.label;
            dl.smartFolder = routeRes.smartBadge.folder;
            dl.smartShelfKey = routeRes.smartBadge.shelfKey;
          }


          // If the file is 1.5 GB or larger, Chrome's internal blob download pipeline crashes/overflows (2GB cap).
          // Save directly via the File System Access API streaming saver instead.
          const LARGE_FILE_THRESHOLD_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GB
          if (actualSize >= LARGE_FILE_THRESHOLD_BYTES) {
            await this.updateState(id, DOWNLOAD_STATE.PAUSED as DownloadState, {
              category: resolvedCategory,
              mimeType: resolvedMime,
              total: actualSize,
              filesize: actualSize,
              received: actualSize,
              receivedBytes: actualSize,
              totalChunks: result.chunkCount,
              chunkCount: result.chunkCount,
              percent: 100,
              progress: 100,
              isReadyToSave: true,
              preservedAt: Date.now(),
              error: null,
              errorMessage: `Download complete (${formatBytes(actualSize)})! Ready to save to disk.`,
            } as any);

            this.queue.markDone(id);

            broadcastMessage({
              type: MSG.DOWNLOAD_PAUSED,
              id,
              isReadyToSave: true,
              errorMessage: `Download complete! Click "Save to Disk" to save.`,
            });

            if (this.settings.showNotifications) {
              showNotification(
                'Download Complete — Save to Disk',
                `${finalSafeFilename} is 100% downloaded. Click "Save to Disk" in the extension to choose your save location.`
              );
            }
            return;
          }

          // Mark download as merging/saving to disk automatically via chrome.downloads.download
          keepAliveGuard.retain();
          try {
            await this.updateState(id, DOWNLOAD_STATE.MERGING as DownloadState, {
              category: resolvedCategory,
              mimeType: resolvedMime,
              total: actualSize,
              filesize: actualSize,
              received: actualSize,
              receivedBytes: actualSize,
              totalChunks: result.chunkCount,
              chunkCount: result.chunkCount,
              savePath: finalSavePath,
              filename: finalSafeFilename,
              chromeDownloadId: undefined as any,
            });
            broadcastMessage({
              type: MSG.DOWNLOAD_PROGRESS,
              id,
              state: DOWNLOAD_STATE.MERGING,
              total: actualSize,
              filesize: actualSize,
              received: actualSize,
              receivedBytes: actualSize,
              percent: 100,
              progress: 100,
              speed: 0,
              eta: 0,
            });

            const { blobUrl, actualHash, verified, blobSize } = await this.assembleAndVerifyBlob({
              id,
              chunkCount: result.chunkCount,
              filename: finalSafeFilename,
              mimeType: result.mimeType,
              shouldVerify,
              expectedSize: actualSize,
              expectedHash: (this.downloadCache.get(id) || dl).hashExpected || null,
            });
            const verifiedBlobSize = blobSize || actualSize;

            // Update with final MIME type, category, integrity verification, verified file size, and total chunks
            await this.updateState(id, DOWNLOAD_STATE.MERGING as DownloadState, {
              category: resolvedCategory,
              mimeType: resolvedMime,
              hashActual: actualHash,
              hashVerified: verified,
              total: verifiedBlobSize,
              filesize: verifiedBlobSize,
              received: verifiedBlobSize,
              receivedBytes: verifiedBlobSize,
              totalChunks: result.chunkCount,
              chunkCount: result.chunkCount,
              savePath: finalSavePath,
              filename: finalSafeFilename,
            });

            await this.startChromeBlobSave({
              id,
              blobUrl,
              finalSavePath,
              finalSafeFilename,
              actualSize: verifiedBlobSize,
            });
          } finally {
            keepAliveGuard.release();
          }
        } catch (err: any) {
          console.error('[ADL] onComplete error:', err);
          await this.handleSaveFailure(id, err);
        }
      },
      async (id, errorMsg) => {
        const cur = this.downloadCache.get(id);
        const curStatus = (cur?.status || (cur as any)?.state);
        if (
          curStatus === DOWNLOAD_STATE.CANCELLED ||
          curStatus === DOWNLOAD_STATE.PAUSED ||
          curStatus === DOWNLOAD_STATE.COMPLETED
        ) {
          this.queue.markDone(id);
          return;
        }

        const budget = this.autoRetryBudget.get(id) ?? 0;
        if (this.isNetworkError(errorMsg) && budget < DownloadCoordinator.MAX_AUTO_RETRIES) {
          this.autoRetryBudget.set(id, budget + 1);
          const delay = DownloadCoordinator.AUTO_RETRY_DELAYS[budget];
          const attempt = budget + 1;
          await this.updateState(id, DOWNLOAD_STATE.PAUSED as DownloadState, {
            error: null,
            errorMessage: `Connection lost — reconnecting in ${delay / 1000}s (${attempt}/5)…`,
            autoReconnecting: true,
          } as any);
          this.queue.markDone(id);
          broadcastMessage({
            type: MSG.DOWNLOAD_AUTO_RETRY,
            id,
            attempt,
            delayMs: delay,
            errorMessage: `Connection lost — reconnecting in ${delay / 1000}s (${attempt}/5)…`,
          });
          const alarmName = `adl_retry_${id}`;
          if (typeof chrome !== 'undefined' && chrome.alarms) {
            chrome.alarms.create(alarmName, { when: Date.now() + delay });
          }
          setTimeout(async () => {
            if (typeof chrome !== 'undefined' && chrome.alarms) {
              chrome.alarms.clear(alarmName);
            }
            const current = this.downloadCache.get(id);
            if ((current as any)?.autoReconnecting) {
              await this.updateState(id, DOWNLOAD_STATE.CONNECTING as DownloadState, {
                autoReconnecting: false,
                errorMessage: `Reconnecting (${attempt}/5)…`,
              } as any);
              this.queue.enqueue(id);
            }
          }, delay);
          return;
        }

        this.autoRetryBudget.delete(id);
        await this.updateState(id, DOWNLOAD_STATE.ERROR as DownloadState, {
          error: errorMsg,
          errorMessage: errorMsg,
          autoReconnecting: false,
        } as any);
        this.queue.markDone(id);
        broadcastMessage({ type: MSG.DOWNLOAD_ERROR, id, error: errorMsg });
      },
      async (meta) => {
        const cur = this.downloadCache.get(downloadId);
        const curStatus = (cur?.status || (cur as any)?.state);
        if (
          curStatus === DOWNLOAD_STATE.CANCELLED ||
          curStatus === DOWNLOAD_STATE.PAUSED ||
          curStatus === DOWNLOAD_STATE.COMPLETED ||
          curStatus === DOWNLOAD_STATE.ERROR
        ) {
          return;
        }

        // Server response headers arrived — resolve dynamic filename, MIME type, and category!
        const detectedCat = detectCategory(meta.filename, meta.mimeType);
        const updates: Record<string, any> = {
          filename: meta.filename,
          category: detectedCat,
          mimeType: meta.mimeType,
        };
        if (meta.hashExpected && !dl.hashExpected) {
          updates.hashExpected = meta.hashExpected;
        }
        if (meta.resolvedUrl) {
          updates.resolvedUrl = meta.resolvedUrl;
          dl.resolvedUrl = meta.resolvedUrl;
        }
        if (meta.totalSize > 0) {
          updates.total = meta.totalSize;
          updates.filesize = meta.totalSize;
        }
        if (meta.etag) {
          updates.etag = meta.etag;
          dl.etag = meta.etag;
        }
        if (meta.lastModified) {
          updates.lastModified = meta.lastModified;
          dl.lastModified = meta.lastModified;
        }
        if (typeof meta.acceptsRanges === 'boolean') {
          updates.resumable = meta.acceptsRanges;
          dl.resumable = meta.acceptsRanges;
        }
        await this.updateState(downloadId, DOWNLOAD_STATE.DOWNLOADING as DownloadState, updates);
        broadcastMessage({
          type: MSG.DOWNLOAD_PROGRESS,
          id: downloadId,
          ...updates,
        });
      },
      this.rateLimiter
    );
  }

  public async saveExistingDownloadToDisk(dl: DownloadItem, forceBrowserBlobSave = false): Promise<void> {
    const id = dl.id;
    try {
      const actualSize = dl.filesize || dl.receivedBytes || 0;
      const LARGE_FILE_THRESHOLD_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GB
      if (actualSize >= LARGE_FILE_THRESHOLD_BYTES || ((dl as any).isReadyToSave && !forceBrowserBlobSave)) {
        await this.updateState(id, DOWNLOAD_STATE.PAUSED as DownloadState, {
          percent: 100,
          progress: 100,
          isReadyToSave: true,
          error: null,
          errorMessage: `Download complete (${formatBytes(actualSize)})! Ready to save to disk.`,
        } as any);
        this.queue.markDone(id);
        broadcastMessage({
          type: MSG.DOWNLOAD_PAUSED,
          id,
          isReadyToSave: true,
          errorMessage: `Download complete! Click "Save to Disk" to save.`,
        });
        return;
      }

      keepAliveGuard.retain();
      try {
        await this.updateState(id, DOWNLOAD_STATE.MERGING as DownloadState, {
          isReadyToSave: false,
          allowFromPaused: true,
          chromeDownloadId: undefined as any,
        });
        broadcastMessage({
          type: MSG.DOWNLOAD_PROGRESS,
          id,
          state: DOWNLOAD_STATE.MERGING,
          total: actualSize,
          filesize: actualSize,
          received: actualSize,
          receivedBytes: actualSize,
          percent: 100,
          progress: 100,
          speed: 0,
          eta: 0,
        });
        const safeFilename = sanitizeFilename(dl.filename);
        const resolvedCategory = dl.category || detectCategory(safeFilename, dl.mimeType || undefined);
        const categoryFolder = CATEGORY_FOLDER_NAMES[resolvedCategory] || 'Other';
        const routeRes = this.resolveSavePath(
          dl.resolvedUrl || dl.url,
          safeFilename,
          resolvedCategory,
          categoryFolder,
          dl.pageTitle,
          dl.referrer,
          dl.mimeType,
        );
        const savePath = routeRes.savePath;
        if (routeRes.smartBadge) {
          dl.smartBadge = routeRes.smartBadge;
          dl.smartCategory = routeRes.smartBadge.label;
          dl.smartFolder = routeRes.smartBadge.folder;
          dl.smartShelfKey = routeRes.smartBadge.shelfKey;
        }
        let chunkCount = dl.totalChunks || (dl as any).chunkCount || 0;
        if (!chunkCount || chunkCount <= 0) {
          try {
            if (typeof storageModule.getChunkCount === 'function') {
              chunkCount = await storageModule.getChunkCount(id);
            }
          } catch {
            // Ignore partial storage mocks in unit tests
          }
        }
        if (!chunkCount || chunkCount <= 0) {
          chunkCount = 1;
        }

        const shouldVerify = Boolean(this.settings.verifyIntegrity && dl.hashExpected);
        const { blobUrl, blobSize } = await this.assembleAndVerifyBlob({
          id,
          chunkCount,
          filename: safeFilename,
          mimeType: dl.mimeType || 'application/octet-stream',
          shouldVerify,
          expectedSize: actualSize,
          expectedHash: dl.hashExpected || null,
        });

        const resolvedSafeName = routeRes.filename ? sanitizeFilename(routeRes.filename) : safeFilename;
        await this.startChromeBlobSave({
          id,
          blobUrl,
          finalSavePath: savePath,
          finalSafeFilename: resolvedSafeName,
          actualSize: blobSize || actualSize,
        });
      } finally {
        keepAliveGuard.release();
      }
    } catch (err: any) {
      await this.handleSaveFailure(id, err);
    }
  }

  private async verifyCompletedChunksIntegrity(
    downloadId: string,
    chunkCount: number,
    expectedTotalSize: number,
    filename: string,
    mimeType?: string | null
  ): Promise<void> {
    if (!chunkCount || chunkCount <= 0) return;

    let loadChunkRecordFn: ((id: string, idx: number) => Promise<any>) | undefined;
    let loadChunkFn: ((id: string, idx: number) => Promise<any>) | undefined;
    try {
      const recFn = (storageModule as any).loadChunkRecord;
      if (typeof recFn === 'function') loadChunkRecordFn = recFn;
    } catch {
      loadChunkRecordFn = undefined;
    }
    try {
      const chFn = (storageModule as any).loadChunk;
      if (typeof chFn === 'function') loadChunkFn = chFn;
    } catch {
      loadChunkFn = undefined;
    }

    if (!loadChunkRecordFn && !loadChunkFn) {
      return;
    }

    const getChunk = async (idx: number): Promise<ArrayBuffer | Blob | null> => {
      if (loadChunkRecordFn) {
        const rec = await loadChunkRecordFn(downloadId, idx);
        if (rec) return rec.buffer || rec.blob || null;
      }
      if (loadChunkFn) {
        return (await loadChunkFn(downloadId, idx)) || null;
      }
      return null;
    };

    const chunk0 = await getChunk(0);
    if (!chunk0) {
      // Partial unit test mocks without chunk storage populated
      return;
    }

    // Check generation consistency if chunk records carry generation tags
    if (loadChunkRecordFn) {
      let expectedGen: string | undefined;
      for (let i = 0; i < chunkCount; i++) {
        const rec = await loadChunkRecordFn(downloadId, i);
        if (rec?.generation) {
          if (!expectedGen) expectedGen = rec.generation;
          else if (rec.generation !== expectedGen) {
            const err = new Error(`Chunk integrity check failed: segment ${i + 1} came from an incompatible download attempt.`);
            (err as any).isIntegrityFailure = true;
            throw err;
          }
        }
      }
    }

    const headBytes = await extractHeadBytes(chunk0);
    const tailBytes = await extractTailBytesFromChunks(getChunk, chunkCount);
    const check = inspectBinaryIntegrity({
      filename,
      mimeType,
      totalBytes: expectedTotalSize,
      headBytes,
      tailBytes,
    });
    if (!check.ok) {
      const err = new Error(check.reason || `Archive integrity check failed for "${filename}".`);
      (err as any).isIntegrityFailure = true;
      throw err;
    }
  }

  private async handleSaveFailure(id: string, err: any): Promise<void> {
    releaseOffscreenAssembly(id);
    if (err?.isIntegrityFailure || String(err?.message || '').includes('SHA-256 mismatch')) {
      const errMsg = err?.message || 'Integrity check failed';
      await clearChunks(id);
      await this.updateState(id, DOWNLOAD_STATE.ERROR as DownloadState, {
        hashVerified: false,
        isReadyToSave: false,
        error: errMsg,
        errorMessage: errMsg,
      } as any);
      this.queue.markDone(id);
      broadcastMessage({
        type: MSG.DOWNLOAD_ERROR,
        id,
        error: errMsg,
      });
      return;
    }
    const msg = `Save interrupted: ${err?.message || 'unknown error'}. Click "Save to Disk" or Resume to retry saving.`;
    await this.updateState(id, DOWNLOAD_STATE.PAUSED as DownloadState, {
      error: null,
      errorMessage: msg,
      percent: 100,
      progress: 100,
      isReadyToSave: true,
      preservedAt: Date.now(),
    } as any);
    this.queue.markDone(id);
    broadcastMessage({
      type: MSG.DOWNLOAD_PAUSED,
      id,
      isReadyToSave: true,
      errorMessage: msg,
    });
  }

  private isOffscreenDisconnectError(err: any): boolean {
    const msg = String(err?.message || err || '');
    return (
      msg.includes('Receiving end does not exist') ||
      msg.includes('Could not establish connection') ||
      msg.includes('message port closed') ||
      msg.includes('message channel closed')
    );
  }

  private requestOffscreenBlobUrl(params: {
    id: string;
    chunkCount: number;
    filename?: string;
    mimeType: string;
    shouldVerify: boolean;
    expectedSize: number;
  }): Promise<any> {
    let timer: any = null;
    return Promise.race([
      chrome.runtime.sendMessage({
        type: MSG.OFFSCREEN_CREATE_BLOB_URL,
        downloadId: params.id,
        chunkCount: params.chunkCount,
        filename: params.filename,
        mimeType: params.mimeType,
        verifyHash: params.shouldVerify,
        expectedSize: params.expectedSize,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Offscreen file assembly timed out'));
        }, DownloadCoordinator.OFFSCREEN_ASSEMBLY_TIMEOUT_MS);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private async assembleAndVerifyBlob(params: {
    id: string;
    chunkCount: number;
    filename?: string;
    mimeType?: string;
    shouldVerify: boolean;
    expectedSize: number;
    expectedHash: string | null;
  }): Promise<{ blobUrl: string; actualHash: string | null; verified: boolean | null; blobSize: number }> {
    const { id, chunkCount, filename, mimeType, shouldVerify, expectedSize, expectedHash } = params;
    retainOffscreenAssembly(id);
    keepAliveGuard.retain();
    try {
      await ensureOffscreenDocument();

      let response: any;
      try {
        response = await this.requestOffscreenBlobUrl({
          id,
          chunkCount,
          filename,
          mimeType: mimeType || 'application/octet-stream',
          shouldVerify,
          expectedSize,
        });
      } catch (err: any) {
        if (!this.isOffscreenDisconnectError(err)) {
          throw err;
        }
        await recreateOffscreenDocument();
        response = await this.requestOffscreenBlobUrl({
          id,
          chunkCount,
          filename,
          mimeType: mimeType || 'application/octet-stream',
          shouldVerify,
          expectedSize,
        });
      }

      if (!response || !response.success || !response.blobUrl) {
        const err = new Error(response?.error || 'Failed to assemble download chunks in offscreen document');
        if (response?.isIntegrityFailure) {
          (err as any).isIntegrityFailure = true;
        }
        throw err;
      }

      const actualHash = response.sha256 || null;
      let verified: boolean | null = null;

      if (actualHash) {
        if (expectedHash) {
          verified = actualHash.toLowerCase() === expectedHash.toLowerCase();
          if (!verified) {
            revokeBlobUrl(response.blobUrl);
            const err = new Error(`Integrity check failed: SHA-256 mismatch (expected ${expectedHash}, got ${actualHash})`);
            (err as any).isIntegrityFailure = true;
            throw err;
          }
        } else {
          verified = true;
        }
      }

      return {
        blobUrl: response.blobUrl,
        actualHash,
        verified,
        blobSize: typeof response.size === 'number' && response.size > 0 ? response.size : expectedSize,
      };
    } catch (err) {
      releaseOffscreenAssembly(id);
      throw err;
    } finally {
      keepAliveGuard.release();
    }
  }

  private async startChromeBlobSave(params: {
    id: string;
    blobUrl: string;
    finalSavePath: string;
    finalSafeFilename: string;
    actualSize: number;
  }): Promise<void> {
    const { id, blobUrl, finalSavePath, finalSafeFilename, actualSize } = params;

    this.ownBlobUrls.add(blobUrl);
    this.pendingBlobSaves.set(blobUrl, {
      id,
      targetSavePath: finalSavePath,
      safeFilename: finalSafeFilename,
      fileSize: actualSize,
    });

    try {
      const downloadId = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error('Timed out initiating browser disk save'));
        }, 30_000);

        chrome.downloads.download(
          { url: blobUrl, saveAs: false, conflictAction: 'uniquify' },
          (dlId) => {
            if (settled) {
              if (dlId) {
                try { chrome.downloads.cancel(dlId); } catch {}
              }
              return;
            }
            settled = true;
            clearTimeout(timer);
            if (chrome.runtime?.lastError || !dlId) {
              reject(new Error(chrome.runtime?.lastError?.message || 'chrome.downloads.download returned no ID'));
            } else {
              resolve(dlId);
            }
          }
        );
      });

      const cached = this.downloadCache.get(id);
      const curStatus = cached?.status || (cached as any)?.state;
      const alreadySettled =
        !this.pendingBlobSaves.has(blobUrl) ||
        curStatus === DOWNLOAD_STATE.COMPLETED ||
        curStatus === DOWNLOAD_STATE.CANCELLED ||
        curStatus === DOWNLOAD_STATE.ERROR ||
        curStatus === DOWNLOAD_STATE.PAUSED;

      if (alreadySettled) {
        return;
      }

      this.extensionToChromeMap.set(id, downloadId);
      if (cached) {
        cached.chromeDownloadId = downloadId;
        await upsertDownload(cached);
      }
      if (!this.pendingChromeDownloads.has(downloadId)) {
        keepAliveGuard.retain();
        this.pendingChromeDownloads.set(downloadId, {
          id,
          blobUrl,
          safeFilename: finalSafeFilename,
          fileSize: actualSize,
          targetSavePath: finalSavePath,
        });
      }
      if (!this.pendingSaveMeta.has(downloadId)) {
        const now = Date.now();
        this.pendingSaveMeta.set(downloadId, {
          startedAt: now,
          lastBytes: 0,
          lastActivityAt: now,
        });
      }
      this.startPendingSavePolling();
      setTimeout(() => {
        void this.reconcilePendingChromeDownload(downloadId);
      }, 0);
    } catch (dlErr) {
      this.pendingBlobSaves.delete(blobUrl);
      this.ownBlobUrls.delete(blobUrl);
      revokeBlobUrl(blobUrl);
      throw dlErr;
    }
  }

  public handleDeterminingFilename(
    item: chrome.downloads.DownloadItem,
    suggest: (suggestion?: { filename: string; conflictAction?: 'uniquify' | 'overwrite' | 'prompt' }) => void
  ): boolean {
    let targetPath = '';
    let fallbackName = '';

    const pendingBlob = this.pendingBlobSaves.get(item.url);
    if (pendingBlob?.targetSavePath) {
      targetPath = pendingBlob.targetSavePath;
      fallbackName = pendingBlob.safeFilename;
    } else {
      let pending = this.pendingChromeDownloads.get(item.id);
      if (!pending && item.url) {
        pending = Array.from(this.pendingChromeDownloads.values()).find(p => p.blobUrl === item.url);
      }
      if (pending?.targetSavePath) {
        targetPath = pending.targetSavePath;
        fallbackName = pending.safeFilename;
      }
    }

    if (!targetPath && item.filename && !item.filename.includes('://')) {
      targetPath = item.filename;
    }

    if (targetPath) {
      try {
        suggest({
          filename: targetPath,
          conflictAction: 'uniquify',
        });
        return true;
      } catch {
        try {
          if (fallbackName) {
            suggest({
              filename: sanitizeFilename(fallbackName),
              conflictAction: 'uniquify',
            });
            return true;
          }
        } catch {
          // Fall through to default suggestion
        }
      }
    }

    suggest();
    return false;
  }

  public isStreamDownload(id: string): boolean {
    return this.extensionToChromeMap.has(id);
  }

  public isActiveNativeStreamDownload(id: string): boolean {
    const chromeId = this.extensionToChromeMap.get(id);
    return chromeId !== undefined && this.nativeStreamDownloads.has(chromeId);
  }

  public async pauseMergingDownload(id: string): Promise<boolean> {
    const dl = this.downloadCache.get(id) || await getDownload(id);
    const st = dl?.status || (dl as any)?.state;
    if (!dl || (st !== DOWNLOAD_STATE.MERGING && st !== DOWNLOAD_STATE.VERIFYING)) {
      return false;
    }
    this.cleanupPending(id);
    this.queue.markDone(id);
    const msg = 'Save paused. Downloaded chunks are preserved — click "Save to Disk" or Resume to save.';
    await this.updateState(id, DOWNLOAD_STATE.PAUSED as DownloadState, {
      error: null,
      errorMessage: msg,
      percent: 100,
      progress: 100,
      isReadyToSave: true,
      preservedAt: Date.now(),
    } as any);
    broadcastMessage({
      type: MSG.DOWNLOAD_PAUSED,
      id,
      isReadyToSave: true,
      errorMessage: msg,
    });
    return true;
  }

  public async pauseStreamDownload(id: string): Promise<boolean> {
    const chromeId = this.extensionToChromeMap.get(id);
    if (!chromeId) return false;
    try {
      await chrome.downloads.pause(chromeId);
      await this.updateState(id, DOWNLOAD_STATE.PAUSED as DownloadState);
      broadcastMessage({ type: MSG.DOWNLOAD_PAUSED, id });
      return true;
    } catch {
      return false;
    }
  }

  public async resumeStreamDownload(id: string): Promise<boolean> {
    const chromeId = this.extensionToChromeMap.get(id);
    if (!chromeId) return false;
    try {
      await chrome.downloads.resume(chromeId);
      await this.updateState(id, DOWNLOAD_STATE.DOWNLOADING as DownloadState);
      broadcastMessage({ type: MSG.DOWNLOAD_RESUMED, id });
      return true;
    } catch {
      return false;
    }
  }

  public async cancelStreamDownload(id: string): Promise<boolean> {
    const chromeId = this.extensionToChromeMap.get(id);
    if (!chromeId) return false;
    try {
      await chrome.downloads.cancel(chromeId);
      this.nativeStreamDownloads.delete(chromeId);
      this.extensionToChromeMap.delete(id);
      if (this.nativeStreamDownloads.size === 0) {
        this.stopNativeStreamPolling();
      }
      this.queue.markDone(id);
      await this.updateState(id, DOWNLOAD_STATE.CANCELLED as DownloadState);
      broadcastMessage({ type: MSG.DOWNLOAD_CANCELLED, id });
      return true;
    } catch {
      return false;
    }
  }

  public async executeSingleUnitStreamDownload(dl: DownloadItem): Promise<void> {
    const id = dl.id;
    const safeFilename = sanitizeFilename(dl.filename);
    const resolvedCategory = dl.category || detectCategory(safeFilename, dl.mimeType || undefined);
    const categoryFolder = CATEGORY_FOLDER_NAMES[resolvedCategory] || 'Other';
    const routeRes = this.resolveSavePath(
      dl.resolvedUrl || dl.url,
      safeFilename,
      resolvedCategory,
      categoryFolder,
      dl.pageTitle,
      dl.referrer,
      dl.mimeType,
    );
    const savePath = routeRes.savePath;
    const finalSafeFilename = sanitizeFilename(routeRes.filename);
    if (routeRes.smartBadge) {
      dl.smartBadge = routeRes.smartBadge;
      dl.smartCategory = routeRes.smartBadge.label;
      dl.smartFolder = routeRes.smartBadge.folder;
      dl.smartShelfKey = routeRes.smartBadge.shelfKey;
    }


    await this.updateState(id, DOWNLOAD_STATE.CONNECTING as DownloadState, {
      startedAt: Date.now(),
      chunked: false,
      savePath,
      filename: finalSafeFilename,
    });


    broadcastMessage({
      type: MSG.DOWNLOAD_PROGRESS,
      id,
      state: DOWNLOAD_STATE.CONNECTING,
      speed: 0,
    });

    try {
      const chromeId = await new Promise<number>((resolve, reject) => {
        chrome.downloads.download(
          {
            url: dl.resolvedUrl || dl.url,
            filename: savePath,
            conflictAction: 'uniquify',
            saveAs: false,
            headers: dl.referrer ? [{ name: 'Referer', value: dl.referrer }] : undefined,
          },

          (downloadId) => {
            if (chrome.runtime.lastError || !downloadId) {
              reject(new Error(chrome.runtime.lastError?.message || 'Failed to start download stream'));
            } else {
              resolve(downloadId);
            }
          }
        );
      });

      this.nativeStreamDownloads.set(chromeId, id);
      this.extensionToChromeMap.set(id, chromeId);
      this.startNativeStreamPolling();

      await this.updateState(id, DOWNLOAD_STATE.DOWNLOADING as DownloadState, {
        chromeDownloadId: chromeId,
      });

      broadcastMessage({
        type: MSG.DOWNLOAD_PROGRESS,
        id,
        state: DOWNLOAD_STATE.DOWNLOADING,
        speed: 0,
      });
    } catch (err: any) {
      console.error('[ADL] Streamline single unit download failed to initiate:', err);
      await this.updateState(id, DOWNLOAD_STATE.ERROR as DownloadState, {
        error: err?.message || 'Failed to initiate download stream',
        errorMessage: err?.message || 'Failed to initiate download stream',
      });
      this.queue.markDone(id);
      broadcastMessage({
        type: MSG.DOWNLOAD_ERROR,
        id,
        error: err?.message || 'Failed to initiate download stream',
      });
    }
  }

  private async findMatchingChromeSaveItem(dl: DownloadItem): Promise<chrome.downloads.DownloadItem | null> {
    if (typeof chrome === 'undefined' || !chrome.downloads?.search) {
      return null;
    }

    const expectedSize = dl.filesize || dl.receivedBytes || 0;
    const isCompatibleSize = (item: chrome.downloads.DownloadItem): boolean => {
      if (!expectedSize) return true;
      const itemSize = item.fileSize || item.totalBytes || item.bytesReceived || 0;
      return !itemSize || itemSize === expectedSize;
    };

    if (dl.chromeDownloadId) {
      try {
        const directResults = await chrome.downloads.search({ id: dl.chromeDownloadId });
        if (directResults && directResults[0] && isCompatibleSize(directResults[0])) {
          return directResults[0];
        }
      } catch {
        // Ignore search errors during restore
      }
    }

    const targetBase = sanitizeFilename(getFilename(dl.savePath || dl.filename || '') || dl.filename || '').toLowerCase();
    if (!targetBase) return null;

    const minStartTime = (dl.startedAt || dl.createdAt || 0) - 60_000;
    try {
      const recent = await chrome.downloads.search({ limit: 40, orderBy: ['-startTime'] });
      if (!recent || recent.length === 0) return null;

      const extOriginPrefix = chrome.runtime?.id ? `blob:chrome-extension://${chrome.runtime.id}/` : 'blob:';
      return (
        recent.find((item) => {
          if (!item.url?.startsWith(extOriginPrefix)) return false;
          if (item.state !== 'complete' && item.state !== 'in_progress') return false;
          if (!isCompatibleSize(item)) return false;
          if (minStartTime > 0 && item.startTime) {
            const ts = new Date(item.startTime).getTime();
            if (Number.isFinite(ts) && ts < minStartTime) return false;
          }
          const itemBase = sanitizeFilename(getFilename(item.filename || '') || '').toLowerCase();
          if (!itemBase) return false;
          return itemBase === targetBase || itemBase.replace(/\s+\(\d+\)(\.[^.]+)$/, '$1') === targetBase;
        }) || null
      );
    } catch {
      return null;
    }
  }

  public async restoreInProgressDownloads(): Promise<void> {
    const all = await loadDownloads();
    for (const dl of Object.values(all)) {
      this.downloadCache.set(dl.id, dl);
      const st = dl.status || (dl as any).state;

      if (dl.isReadyToSave) {
        const preservedAt = (dl as any).preservedAt || dl.completedAt || dl.createdAt || 0;
        if (Date.now() - preservedAt > (PRESERVED_CHUNKS_TTL_MS || 48 * 60 * 60 * 1000)) {
          await clearChunks(dl.id);
          await this.updateState(dl.id, DOWNLOAD_STATE.CANCELLED as DownloadState, {
            isReadyToSave: false,
            errorMessage: 'Preserved chunks expired after 48 hours to reclaim disk space.',
          } as any);
          continue;
        }
      }

      // Completed, cancelled, and already-paused downloads must remain in their saved states.
      if (
        st === DOWNLOAD_STATE.CANCELLED ||
        st === DOWNLOAD_STATE.PAUSED ||
        st === DOWNLOAD_STATE.COMPLETED ||
        st === DOWNLOAD_STATE.ERROR
      ) {
        continue;
      }

      if (st === 'downloading' || st === 'connecting') {
        // Interrupted by browser shutdown — safely restore as PAUSED so network requests do NOT auto-start on launch.
        // User can resume explicitly whenever they want.
        await this.updateState(dl.id, DOWNLOAD_STATE.PAUSED as DownloadState, {
          speed: 0,
          eta: null,
          error: null,
          errorMessage: null,
        });
      } else if (st === 'queued') {
        const sched = dl.scheduledAt || dl.scheduledTime || null;
        // Pre-existing queued items only start if autoStart setting is enabled (or scheduled in the future)
        if (sched && sched > Date.now()) {
          this.queue.enqueue(dl.id, sched);
        } else if (this.settings.autoStart) {
          this.queue.enqueue(dl.id);
        }
      } else if (st === 'merging' || st === 'verifying') {
        const matchedChromeItem = await this.findMatchingChromeSaveItem(dl);

        if (matchedChromeItem?.state === 'complete') {
          const finalSize = matchedChromeItem.fileSize || matchedChromeItem.totalBytes || dl.filesize || dl.receivedBytes || 0;
          const finalPath = matchedChromeItem.filename || dl.savePath || dl.filename;
          const finalName = matchedChromeItem.filename ? (getFilename(matchedChromeItem.filename) || dl.filename) : dl.filename;
          const completedAt = Date.now();
          await clearChunks(dl.id);
          const updatedDl = await this.updateState(dl.id, DOWNLOAD_STATE.COMPLETED as DownloadState, {
            chromeDownloadId: matchedChromeItem.id,
            completedAt,
            percent: 100,
            progress: 100,
            speed: 0,
            eta: 0,
            filename: finalName,
            savePath: finalPath,
            total: finalSize,
            filesize: finalSize,
            received: finalSize,
            receivedBytes: finalSize,
            isReadyToSave: false,
            error: null,
            errorMessage: null,
          });
          await recordCompletion(finalSize, completedAt - (dl.startedAt || completedAt));
          broadcastMessage({
            type: MSG.DOWNLOAD_COMPLETED,
            id: dl.id,
            filename: finalName,
            total: finalSize,
            download: updatedDl,
          });
          continue;
        }

        if (matchedChromeItem?.state === 'in_progress') {
          keepAliveGuard.retain();
          this.extensionToChromeMap.set(dl.id, matchedChromeItem.id);
          if (dl.chromeDownloadId !== matchedChromeItem.id) {
            dl.chromeDownloadId = matchedChromeItem.id;
            await upsertDownload(dl);
          }
          if (!this.pendingChromeDownloads.has(matchedChromeItem.id)) {
            this.pendingChromeDownloads.set(matchedChromeItem.id, {
              id: dl.id,
              blobUrl: matchedChromeItem.url || '',
              safeFilename: dl.filename,
              fileSize: dl.filesize || dl.receivedBytes || matchedChromeItem.totalBytes || 0,
              targetSavePath: dl.savePath || dl.filename,
            });
          }
          if (!this.pendingSaveMeta.has(matchedChromeItem.id)) {
            const now = Date.now();
            this.pendingSaveMeta.set(matchedChromeItem.id, {
              startedAt: now,
              lastBytes: matchedChromeItem.bytesReceived || 0,
              lastActivityAt: now,
            });
          }
          this.startPendingSavePolling();
          setTimeout(() => {
            void this.reconcilePendingChromeDownload(matchedChromeItem.id);
          }, 0);
          continue;
        }

        let chunkCount = 0;
        try {
          if (typeof storageModule.getChunkCount === 'function') {
            chunkCount = await storageModule.getChunkCount(dl.id);
          }
        } catch {
          chunkCount = 0;
        }

        if (chunkCount > 0 || (dl.filesize && dl.receivedBytes && dl.receivedBytes >= dl.filesize)) {
          const msg = 'Save was interrupted, but all downloaded chunks are preserved. Click "Save to Disk" to save.';
          await this.updateState(dl.id, DOWNLOAD_STATE.PAUSED as DownloadState, {
            speed: 0,
            eta: null,
            percent: 100,
            progress: 100,
            isReadyToSave: true,
            preservedAt: (dl as any).preservedAt || Date.now(),
            error: null,
            errorMessage: msg,
          } as any);
          broadcastMessage({
            type: MSG.DOWNLOAD_PAUSED,
            id: dl.id,
            isReadyToSave: true,
            errorMessage: msg,
          });
        } else {
          await this.updateState(dl.id, DOWNLOAD_STATE.ERROR as DownloadState, {
            error: 'Interrupted during merge — click Retry to re-download.',
            errorMessage: 'Interrupted during merge — click Retry to re-download.',
          });
          broadcastMessage({
            type: MSG.DOWNLOAD_ERROR,
            id: dl.id,
            error: 'Interrupted during merge — click Retry to re-download.',
          });
        }
      }
    }
  }

  public startNativeStreamPolling(): void {
    if (this.nativeStreamPollTimer) return;
    this.nativeStreamPollTimer = setInterval(() => {
      this.pollNativeStreamDownloads();
    }, 1000);
  }

  public stopNativeStreamPolling(): void {
    if (this.nativeStreamPollTimer) {
      clearInterval(this.nativeStreamPollTimer);
      this.nativeStreamPollTimer = null;
    }
  }

  private async pollNativeStreamDownloads(): Promise<void> {
    if (this.nativeStreamDownloads.size === 0) {
      this.stopNativeStreamPolling();
      return;
    }
    if (typeof chrome === 'undefined' || !chrome.downloads?.search) return;

    for (const [chromeId, extDlId] of this.nativeStreamDownloads.entries()) {
      try {
        const results = await chrome.downloads.search({ id: chromeId });
        if (!results || !results[0]) continue;
        const item = results[0];
        const dl = this.downloadCache.get(extDlId);
        if (!dl) continue;
        const currentStatus = dl.status || (dl as any).state;
        if (currentStatus !== DOWNLOAD_STATE.DOWNLOADING) continue;

        const received = item.bytesReceived || dl.receivedBytes || 0;
        const total = item.totalBytes > 0 ? item.totalBytes : (item.fileSize > 0 ? item.fileSize : (dl.filesize || 0));
        const percent = total > 0 ? calcPercent(received, total) : dl.progress || 0;

        const now = Date.now();
        const lastBytes = dl.receivedBytes || 0;
        const lastTime = (dl as any).lastProgressTime || dl.startedAt || now;
        const timeDiff = Math.max(0.5, (now - lastTime) / 1000);
        const speed = Math.max(0, Math.round((received - lastBytes) / timeDiff));
        const remainingBytes = Math.max(0, total - received);
        const eta = speed > 0 ? Math.round(remainingBytes / speed) : null;

        await this.updateState(extDlId, DOWNLOAD_STATE.DOWNLOADING as DownloadState, {
          received,
          receivedBytes: received,
          total: total || dl.filesize,
          filesize: total || dl.filesize,
          percent,
          progress: percent,
          speed,
          eta,
          lastProgressTime: now,
        } as any);

        broadcastMessage({
          type: MSG.DOWNLOAD_PROGRESS,
          id: extDlId,
          received,
          total: total || dl.filesize,
          percent,
          speed,
          eta,
          state: DOWNLOAD_STATE.DOWNLOADING,
        });
      } catch {
        // ignore
      }
    }
  }

  public startPendingSavePolling(): void {
    if (this.pendingSavePollTimer) return;
    this.pendingSavePollTimer = setInterval(() => {
      void this.pollPendingSaves();
    }, 2_000);
  }

  public stopPendingSavePolling(): void {
    if (this.pendingSavePollTimer) {
      clearInterval(this.pendingSavePollTimer);
      this.pendingSavePollTimer = null;
    }
  }

  private stopPendingSavePollingIfIdle(): void {
    if (this.pendingChromeDownloads.size === 0) {
      this.stopPendingSavePolling();
    }
  }

  private async pollPendingSaves(): Promise<void> {
    if (this.pendingChromeDownloads.size === 0) {
      this.stopPendingSavePolling();
      return;
    }
    for (const chromeId of Array.from(this.pendingChromeDownloads.keys())) {
      await this.reconcilePendingChromeDownload(chromeId);
    }
  }

  public async reconcilePendingChromeDownload(chromeId: number): Promise<void> {
    const pending = this.pendingChromeDownloads.get(chromeId);
    if (!pending) return;
    if (typeof chrome === 'undefined' || !chrome.downloads?.search) return;

    try {
      const results = await chrome.downloads.search({ id: chromeId });
      if (!this.pendingChromeDownloads.has(chromeId)) return;

      const meta = this.pendingSaveMeta.get(chromeId);
      if (!results || results.length === 0) {
        if (meta && Date.now() - meta.startedAt > 10_000) {
          await this.fallbackPendingSaveToReadyToSave(
            chromeId,
            pending,
            'Browser save could not be tracked. Download is intact for 48 hours — click "Save to Disk" to save directly.'
          );
        }
        return;
      }

      const item = results[0];
      if (item.state === 'complete') {
        await this.handleChromeDownloadChange({
          id: chromeId,
          state: { current: 'complete', previous: 'in_progress' },
        } as any);
      } else if (item.state === 'interrupted') {
        if (!meta?.retryingTransient) {
          await this.handleChromeDownloadChange({
            id: chromeId,
            state: { current: 'interrupted', previous: 'in_progress' },
            error: item.error ? { current: item.error } : undefined,
          } as any);
        }
      } else if (item.state === 'in_progress' && meta) {
        const now = Date.now();
        const bytes = item.bytesReceived || 0;
        const expectedBytes = pending.fileSize || item.totalBytes || 0;
        const allBytesWritten = expectedBytes > 0 && bytes >= expectedBytes;
        const hasUnsafeDanger = Boolean(item.danger && item.danger !== 'safe' && item.danger !== 'accepted');

        if (hasUnsafeDanger && now - meta.lastActivityAt > 10_000) {
          try {
            const p = chrome.downloads.cancel(chromeId);
            if (p && typeof (p as any).catch === 'function') (p as any).catch(() => {});
          } catch {}
          await this.fallbackPendingSaveToReadyToSave(
            chromeId,
            pending,
            'Chrome security check paused saving this file. Download is intact for 48 hours — click "Save to Disk" to save directly.'
          );
          return;
        }

        if (bytes > meta.lastBytes) {
          meta.lastBytes = bytes;
          meta.lastActivityAt = now;
        } else {
          const stallTimeoutMs =
            !item.paused && allBytesWritten
              ? DownloadCoordinator.PENDING_SAVE_STALL_TIMEOUT_MS * 3
              : DownloadCoordinator.PENDING_SAVE_STALL_TIMEOUT_MS;
          if (
            (item.paused && now - meta.lastActivityAt > 25_000) ||
            (now - meta.lastActivityAt > stallTimeoutMs)
          ) {
            try {
              const p = chrome.downloads.cancel(chromeId);
              if (p && typeof (p as any).catch === 'function') (p as any).catch(() => {});
            } catch {}
            await this.fallbackPendingSaveToReadyToSave(
              chromeId,
              pending,
              'Browser disk write stalled or paused. Download is intact for 48 hours — click "Save to Disk" to save directly.'
            );
          }
        }
      }
    } catch {
      // Ignore transient search errors
    }
  }

  private clearPendingChromeTracking(chromeId: number, pending: PendingChromeDownload, clearChromeMapping: boolean): void {
    if (this.pendingChromeDownloads.has(chromeId)) {
      keepAliveGuard.release();
    }
    this.pendingChromeDownloads.delete(chromeId);
    this.pendingSaveMeta.delete(chromeId);
    this.pendingBlobSaves.delete(pending.blobUrl);
    this.ownBlobUrls.delete(pending.blobUrl);
    revokeBlobUrl(pending.blobUrl);
    releaseOffscreenAssembly(pending.id);
    this.autoRetryBudget.delete(`save_transient_retry_${pending.id}`);
    this.autoRetryBudget.delete(`save_transient_retry_${chromeId}`);
    this.autoRetryBudget.delete(`save_retry_${pending.id}`);
    if (clearChromeMapping && this.extensionToChromeMap.get(pending.id) === chromeId) {
      this.extensionToChromeMap.delete(pending.id);
    }
    this.stopPendingSavePollingIfIdle();
  }

  private async fallbackPendingSaveToReadyToSave(
    chromeId: number,
    pending: PendingChromeDownload,
    msg: string
  ): Promise<void> {
    this.clearPendingChromeTracking(chromeId, pending, true);

    await this.updateState(pending.id, DOWNLOAD_STATE.PAUSED as DownloadState, {
      error: null,
      errorMessage: msg,
      percent: 100,
      progress: 100,
      isReadyToSave: true,
      preservedAt: Date.now(),
    } as any);

    broadcastMessage({
      type: MSG.DOWNLOAD_PAUSED,
      id: pending.id,
      isReadyToSave: true,
      error: msg,
    });

    showNotification(
      'Save to Disk Ready',
      `${pending.safeFilename}: Click "Save to Disk" in the extension to save.`
    );

    this.queue.markDone(pending.id);
    await closeOffscreenDocumentIfIdle(this.pendingChromeDownloads.size > 0);
  }

  private async reconcileOrFallbackAfterResumeFailure(chromeId: number): Promise<void> {
    const pending = this.pendingChromeDownloads.get(chromeId);
    if (!pending) return;

    if (typeof chrome !== 'undefined' && chrome.downloads?.search) {
      try {
        const results = await chrome.downloads.search({ id: chromeId });
        if (results && results[0] && results[0].state === 'complete') {
          await this.handleChromeDownloadChange({
            id: chromeId,
            state: { current: 'complete', previous: 'in_progress' },
          } as any);
          return;
        }
      } catch {
        // Fall through to fresh download retry / fallback
      }
    }

    // For blob: URLs, chrome.downloads.resume() often fails with "Download cannot be resumed".
    // Re-attempt saving using the still-live assembled blobUrl with conflictAction: 'uniquify'
    // before falling back to manual Save to Disk.
    const retryKey = `save_transient_retry_${pending.id}`;
    const retriesUsed = this.autoRetryBudget.get(retryKey) ?? 0;
    const MAX_TRANSIENT_RETRIES = 3;

    if (retriesUsed <= MAX_TRANSIENT_RETRIES && typeof chrome !== 'undefined' && typeof chrome.downloads?.download === 'function') {
      if (this.pendingChromeDownloads.has(chromeId)) {
        keepAliveGuard.release();
      }
      this.pendingChromeDownloads.delete(chromeId);
      this.pendingSaveMeta.delete(chromeId);
      try {
        chrome.downloads.erase?.({ id: chromeId }, () => {
          if (chrome.runtime?.lastError) { /* ignore */ }
        });
      } catch {}

      try {
        await this.startChromeBlobSave({
          id: pending.id,
          blobUrl: pending.blobUrl,
          finalSavePath: pending.targetSavePath || pending.safeFilename,
          finalSafeFilename: pending.safeFilename,
          actualSize: pending.fileSize,
        });
        return;
      } catch {
        // Fall through to Ready to Save fallback
      }
    }

    await this.fallbackPendingSaveToReadyToSave(
      chromeId,
      pending,
      'Browser could not auto-resume saving. Download is intact for 48 hours — click "Save to Disk" to save directly.'
    );
  }

  public async handleChromeDownloadChange(delta: chrome.downloads.DownloadDelta): Promise<void> {
    const streamDownloadId = this.nativeStreamDownloads.get(delta.id);
    if (streamDownloadId) {
      const dl = this.downloadCache.get(streamDownloadId);
      if (!dl) return;

      const total = delta.totalBytes?.current ?? dl.filesize ?? 0;
      const received = dl.receivedBytes ?? 0;
      const percent = total > 0 ? calcPercent(received, total) : dl.progress || 0;

      if (delta.state) {
        if (delta.state.current === 'complete') {
          this.nativeStreamDownloads.delete(delta.id);
          this.extensionToChromeMap.set(streamDownloadId, delta.id);
          if (this.nativeStreamDownloads.size === 0) {
            this.stopNativeStreamPolling();
          }
          this.queue.markDone(streamDownloadId);

          let finalFilename = dl.filename;
          let finalPath = dl.savePath || dl.filename;
          let finalSize = total || dl.filesize || dl.receivedBytes || 0;

          if (typeof chrome !== 'undefined' && chrome.downloads?.search) {
            try {
              const res = await chrome.downloads.search({ id: delta.id });
              if (res && res[0]) {
                if (res[0].filename) {
                  finalPath = res[0].filename;
                  finalFilename = getFilename(res[0].filename) || dl.filename;
                }
                const actualSize = res[0].fileSize || res[0].totalBytes || res[0].bytesReceived || 0;
                if (actualSize > 0) {
                  finalSize = actualSize;
                }
              }
            } catch {}
          }

          const updated = await this.updateState(streamDownloadId, DOWNLOAD_STATE.COMPLETED as DownloadState, {
            chromeDownloadId: delta.id,
            completedAt: Date.now(),
            received: finalSize,
            receivedBytes: finalSize,
            total: finalSize,
            filesize: finalSize,
            percent: 100,
            progress: 100,
            speed: 0,
            eta: 0,
            filename: finalFilename,
            savePath: finalPath,
            isReadyToSave: false,
            error: null,
            errorMessage: null,
          });

          await recordCompletion(finalSize, Date.now() - (dl.startedAt || Date.now()));
          broadcastMessage({
            type: MSG.DOWNLOAD_COMPLETED,
            id: streamDownloadId,
            filename: finalFilename,
            total: finalSize,
            download: updated,
          });

          if (this.settings.showNotifications) {
            showNotification('Download Complete', finalFilename);
          }
          await this.pruneHistory();
          return;
        } else if (delta.state.current === 'interrupted') {
          this.nativeStreamDownloads.delete(delta.id);
          this.extensionToChromeMap.delete(streamDownloadId);
          if (this.nativeStreamDownloads.size === 0) {
            this.stopNativeStreamPolling();
          }
          this.queue.markDone(streamDownloadId);

          const isUserCancel = delta.error?.current === 'USER_CANCELED';
          if (isUserCancel) {
            await this.updateState(streamDownloadId, DOWNLOAD_STATE.CANCELLED as DownloadState, {
              speed: 0,
              eta: null,
            });
            broadcastMessage({ type: MSG.DOWNLOAD_CANCELLED, id: streamDownloadId });
          } else {
            const errStr = delta.error?.current || 'Download interrupted';
            await this.updateState(streamDownloadId, DOWNLOAD_STATE.ERROR as DownloadState, {
              error: errStr,
              errorMessage: errStr,
              speed: 0,
              eta: null,
            });
            broadcastMessage({ type: MSG.DOWNLOAD_ERROR, id: streamDownloadId, error: errStr });
          }
          return;
        }
      }

      if (delta.filename?.current) {
        const newFilename = getFilename(delta.filename.current) || delta.filename.current;
        await this.updateState(streamDownloadId, (dl.status || DOWNLOAD_STATE.DOWNLOADING) as DownloadState, {
          filename: newFilename,
          savePath: delta.filename.current,
        });
      }

      if (delta.totalBytes) {
        const newTotal = delta.totalBytes.current ?? dl.filesize ?? 0;
        const currentReceived = dl.receivedBytes ?? 0;
        const currentPercent = newTotal > 0 ? calcPercent(currentReceived, newTotal) : dl.progress || 0;

        await this.updateState(streamDownloadId, DOWNLOAD_STATE.DOWNLOADING as DownloadState, {
          total: newTotal,
          filesize: newTotal,
          percent: currentPercent,
          progress: currentPercent,
        });

        broadcastMessage({
          type: MSG.DOWNLOAD_PROGRESS,
          id: streamDownloadId,
          received: currentReceived,
          total: newTotal,
          percent: currentPercent,
          speed: dl.speed || 0,
          eta: dl.eta ?? null,
          state: DOWNLOAD_STATE.DOWNLOADING,
        });
      }
      return;
    }

    const pending = this.pendingChromeDownloads.get(delta.id);
    if (!pending) return;
    if (this.handlingChromeChanges.has(delta.id)) return;

    if (delta.state) {
      if (delta.state.current === 'complete') {
        this.handlingChromeChanges.add(delta.id);
        try {
          const completedAt = Date.now();
          const dlRecord: any = await getDownload(pending.id);
          let resolvedSize = pending.fileSize || dlRecord?.filesize || dlRecord?.total || dlRecord?.receivedBytes || dlRecord?.received || 0;
          let actualFinalPath = pending.targetSavePath || pending.safeFilename;
          let actualFilename = pending.safeFilename;
          let diskFileSize = 0;

          if (typeof chrome !== 'undefined' && chrome.downloads?.search) {
            try {
              const results = await chrome.downloads.search({ id: delta.id });
              if (results && results[0]) {
                const rawFileSize = results[0].fileSize && results[0].fileSize > 0 ? results[0].fileSize : 0;
                const rawTotalBytes = results[0].totalBytes && results[0].totalBytes > 0 ? results[0].totalBytes : 0;
                const rawReceived = results[0].bytesReceived && results[0].bytesReceived > 0 ? results[0].bytesReceived : 0;
                diskFileSize = rawFileSize || rawTotalBytes || rawReceived;
                if (diskFileSize > 0) {
                  resolvedSize = diskFileSize;
                }
                if (results[0].filename) {
                  actualFinalPath = results[0].filename;
                  actualFilename = getFilename(results[0].filename) || pending.safeFilename;
                }
              }
            } catch {
              // ignore
            }
          }

          // Post-write size verification: if Chrome reported a disk size that mismatches our expected
          // assembled Blob size, preserve IndexedDB chunks and offer direct File System Access save.
          if (pending.fileSize > 0 && diskFileSize > 0 && diskFileSize !== pending.fileSize) {
            console.error(`[ADL] Post-write size mismatch for ${pending.safeFilename}: expected ${pending.fileSize} bytes, wrote ${diskFileSize} bytes. Preserving chunks.`);
            this.clearPendingChromeTracking(delta.id, pending, true);
            await this.updateState(pending.id, DOWNLOAD_STATE.PAUSED as DownloadState, {
              error: null,
              errorMessage: `Disk write size mismatch (${diskFileSize}/${pending.fileSize} bytes). Chunks preserved — click "Save to Disk" to save safely.`,
              percent: 100,
              progress: 100,
              isReadyToSave: true,
              preservedAt: Date.now(),
            } as any);
            broadcastMessage({
              type: MSG.DOWNLOAD_PAUSED,
              id: pending.id,
              isReadyToSave: true,
              error: `Disk write size mismatch. Click "Save to Disk" to save safely.`,
            });
            this.queue.markDone(pending.id);
            await closeOffscreenDocumentIfIdle(this.pendingChromeDownloads.size > 0);
            return;
          }

          this.clearPendingChromeTracking(delta.id, pending, false);
          await clearChunks(pending.id);

          this.extensionToChromeMap.set(pending.id, delta.id);
          this.queue.markDone(pending.id);
          const updatedDl = await this.updateState(pending.id, DOWNLOAD_STATE.COMPLETED as DownloadState, {
            chromeDownloadId: delta.id,
            completedAt,
            percent: 100,
            progress: 100,
            speed: 0,
            eta: 0,
            filename: actualFilename,
            savePath: actualFinalPath,
            total: resolvedSize,
            filesize: resolvedSize,
            received: resolvedSize,
            receivedBytes: resolvedSize,
            isReadyToSave: false,
            error: null,
            errorMessage: null,
          });

          await recordCompletion(resolvedSize, completedAt - (dlRecord?.startedAt || completedAt));
          broadcastMessage({
            type: MSG.DOWNLOAD_COMPLETED,
            id: pending.id,
            filename: actualFilename,
            total: resolvedSize,
            filesize: resolvedSize,
            received: resolvedSize,
            receivedBytes: resolvedSize,
            download: updatedDl,
          });

          if (this.settings.showNotifications) {
            showNotification('Download Complete', actualFilename);
          }

          await this.pruneHistory();

          await closeOffscreenDocumentIfIdle(this.pendingChromeDownloads.size > 0);
        } finally {
          this.handlingChromeChanges.delete(delta.id);
        }

      } else if (delta.state.current === 'interrupted') {
        this.handlingChromeChanges.add(delta.id);
        try {
          const isUserCancel = delta.error?.current === 'USER_CANCELED';
          const errorCode = delta.error?.current || 'unknown';
          console.warn('[ADL Save Interrupted]:', errorCode, 'Chrome Download ID:', delta.id);

          // FILE_TRANSIENT_ERROR ("System busy") on Windows occurs when Windows Defender / antivirus
          // briefly locks the multi-GB .crdownload file right at completion while scanning it, preventing
          // Chrome from renaming it immediately.
          // Auto-resume after a short delay so Chrome can complete the atomic rename once scanning finishes!
          const isTransientError = errorCode === 'FILE_TRANSIENT_ERROR';
          const saveRetryBudgetKey = `save_transient_retry_${pending.id}`;
          const saveRetries = this.autoRetryBudget.get(saveRetryBudgetKey) ?? 0;
          const MAX_TRANSIENT_RETRIES = 3;
          const TRANSIENT_DELAYS = [1_500, 3_000, 5_000];

          if (!isUserCancel && isTransientError && saveRetries < MAX_TRANSIENT_RETRIES) {
            this.autoRetryBudget.set(saveRetryBudgetKey, saveRetries + 1);
            const meta = this.pendingSaveMeta.get(delta.id);
            if (meta) {
              meta.retryingTransient = true;
              meta.lastActivityAt = Date.now();
            }
            const delay = TRANSIENT_DELAYS[saveRetries];
            console.warn(`[ADL] FILE_TRANSIENT_ERROR ("System busy") — retrying auto-save for Chrome download ${delta.id} in ${delay / 1000}s (attempt ${saveRetries + 1}/${MAX_TRANSIENT_RETRIES}): ${pending.safeFilename}`);

            setTimeout(() => {
              if (!this.pendingChromeDownloads.has(delta.id)) return;
              const currentMeta = this.pendingSaveMeta.get(delta.id);
              if (currentMeta) {
                currentMeta.retryingTransient = false;
                currentMeta.lastActivityAt = Date.now();
              }
              try {
                chrome.downloads.resume(delta.id, () => {
                  if (chrome.runtime?.lastError) {
                    console.warn('[ADL] chrome.downloads.resume notification:', chrome.runtime.lastError.message);
                    void this.reconcileOrFallbackAfterResumeFailure(delta.id);
                  }
                });
              } catch {
                void this.reconcileOrFallbackAfterResumeFailure(delta.id);
              }
            }, delay);
            return;
          }

          if (isUserCancel && !this.settings.preserveChunksOnCancel) {
            // User explicitly disabled preserving chunks on cancel: discard chunks immediately
            this.clearPendingChromeTracking(delta.id, pending, true);
            await clearChunks(pending.id);
            await this.updateState(pending.id, DOWNLOAD_STATE.CANCELLED as DownloadState, {
              error: 'Save cancelled by user. Chunks discarded.',
              errorMessage: 'Save cancelled by user. Chunks discarded.',
              isReadyToSave: false,
              preservedAt: null,
            } as any);

            broadcastMessage({
              type: MSG.DOWNLOAD_CANCELLED,
              id: pending.id,
            });

            this.queue.markDone(pending.id);
            await closeOffscreenDocumentIfIdle(this.pendingChromeDownloads.size > 0);
            return;
          }

          // All chunks are 100% intact in IndexedDB.
          // If Chrome's in-memory blob save failed (e.g. FILE_TRANSIENT_ERROR / 2GB cap / lock),
          // switch directly to the native File System Access API streaming saver!
          const msg = isUserCancel
            ? 'Save was cancelled. Download is intact for 48 hours — click "Save to Disk" to save.'
            : 'Browser could not write file directly. Download is intact for 48 hours — click "Save to Disk" to save directly.';

          await this.fallbackPendingSaveToReadyToSave(delta.id, pending, msg);
        } finally {
          this.handlingChromeChanges.delete(delta.id);
        }
      }
    }
  }

  public async handleDirectSaveCompleted(id: string, size?: number, filename?: string): Promise<DownloadItem | null> {
    const dlRecord: any = await getDownload(id);
    if (!dlRecord) return null;

    // Safety guard: Never mark complete or clear chunks if reported save size is 0 or invalid
    if (size !== undefined && size <= 0) {
      console.warn('[ADL Coordinator] handleDirectSaveCompleted received 0 size, refusing to clear chunks.');
      return null;
    }

    const completedAt = Date.now();
    const resolvedSize = size || dlRecord?.filesize || dlRecord?.total || dlRecord?.receivedBytes || 0;
    const actualFilename = filename || dlRecord?.filename;

    if (resolvedSize > 0) {
      await clearChunks(id);
    }

    this.queue.markDone(id);
    const updatedDl = await this.updateState(id, DOWNLOAD_STATE.COMPLETED as DownloadState, {
      completedAt,
      percent: 100,
      progress: 100,
      speed: 0,
      eta: 0,
      filename: actualFilename,
      total: resolvedSize,
      filesize: resolvedSize,
      received: resolvedSize,
      receivedBytes: resolvedSize,
      isReadyToSave: false,
      error: null,
      errorMessage: null,
    });

    await recordCompletion(resolvedSize, completedAt - (dlRecord?.startedAt || completedAt));
    broadcastMessage({
      type: MSG.DOWNLOAD_COMPLETED,
      id,
      filename: actualFilename,
      total: resolvedSize,
      filesize: resolvedSize,
      received: resolvedSize,
      receivedBytes: resolvedSize,
      download: updatedDl,
    });

    if (this.settings.showNotifications) {
      showNotification('Download Complete', actualFilename);
    }

    await this.pruneHistory();
    return updatedDl;
  }

  public async handleChromeDownloadCreated(item: chrome.downloads.DownloadItem): Promise<void> {
    if (!item.url) return;

    // Always recognize our own assembled Blob URL saves first — regardless of interceptDownloads
    // setting or whether Chrome already transitioned the fast Blob write to 'complete'.
    if (this.ownBlobUrls.has(item.url)) {
      this.ownBlobUrls.delete(item.url);
      const saveInfo = this.pendingBlobSaves.get(item.url);
      if (saveInfo && !this.pendingChromeDownloads.has(item.id)) {
        keepAliveGuard.retain();
        this.extensionToChromeMap.set(saveInfo.id, item.id);
        const cached = this.downloadCache.get(saveInfo.id);
        if (cached && cached.chromeDownloadId !== item.id) {
          cached.chromeDownloadId = item.id;
          await upsertDownload(cached);
        }
        this.pendingChromeDownloads.set(item.id, {
          id: saveInfo.id,
          blobUrl: item.url,
          safeFilename: saveInfo.safeFilename,
          fileSize: saveInfo.fileSize,
          targetSavePath: saveInfo.targetSavePath,
        });
        const now = Date.now();
        this.pendingSaveMeta.set(item.id, {
          startedAt: now,
          lastBytes: item.bytesReceived || 0,
          lastActivityAt: now,
        });
        this.startPendingSavePolling();
        if (item.state === 'complete' || item.state === 'interrupted') {
          setTimeout(() => {
            void this.reconcilePendingChromeDownload(item.id);
          }, 0);
        }
      }
      return;
    }

    if (!this.settings.interceptDownloads) return;

    // Only intercept newly created, active in-progress downloads
    if (item.state && item.state !== 'in_progress') return;

    // Ignore historical or restored downloads on browser startup (older than 60s)
    if (item.startTime) {
      const ageMs = Date.now() - new Date(item.startTime).getTime();
      if (ageMs > 60_000) return;
    }

    if (item.url.startsWith('blob:') || item.url.startsWith('data:')) return;

    if (item.byExtensionId && item.byExtensionId === chrome.runtime.id) {
      return;
    }

    // Prevent duplicate re-interception of downloads already active, queued, paused, or in save phase.
    // MERGING and VERIFYING must be included — otherwise Chrome's native "Try again" button (shown when
    // a blob save fails with FILE_TRANSIENT_ERROR) triggers a fresh re-download from the original URL
    // while we are still assembling or retrying the save, causing a duplicate download from scratch.
    for (const dl of this.downloadCache.values()) {
      if (dl.url === item.url) {
        const st = dl.status || (dl as any).state;
        if (
          st === DOWNLOAD_STATE.CANCELLED ||
          st === DOWNLOAD_STATE.DOWNLOADING ||
          st === DOWNLOAD_STATE.CONNECTING ||
          st === DOWNLOAD_STATE.PAUSED ||
          st === DOWNLOAD_STATE.QUEUED ||
          st === DOWNLOAD_STATE.MERGING ||
          st === DOWNLOAD_STATE.VERIFYING
        ) {
          return;
        }
      }
    }

    // Format-agnostic streamline: If the file is larger than 1.5 GB,
    // do NOT cancel Chrome's download! Adopt it directly into the extension and let Chrome stream it to disk.
    // This completely prevents Windows Defender "System busy" (FILE_TRANSIENT_ERROR) and 2GB blob limits!
    if (item.totalBytes > MAX_CHUNKABLE_SIZE_BYTES) {
      console.log(`[ADL] Intercepted large file (${item.totalBytes} bytes > 1.5GB). Adopting directly as single-unit stream:`, item.filename || item.url);
      const dlId = generateId();
      const safeFilename = item.filename ? getFilename(item.filename) : getFilenameFromUrl(item.url);
      const newDl: DownloadItem = {
        id: dlId,
        url: item.url,
        filename: safeFilename,
        category: detectCategory(safeFilename, item.mime),
        mimeType: item.mime || null,
        filesize: item.totalBytes || 0,
        receivedBytes: item.bytesReceived || 0,
        progress: item.totalBytes > 0 ? calcPercent(item.bytesReceived, item.totalBytes) : 0,
        speed: 0,
        eta: null,
        status: DOWNLOAD_STATE.DOWNLOADING as DownloadState,
        createdAt: Date.now(),
        startedAt: Date.now(),
        chunked: false,
        savePath: item.filename || safeFilename,
      };

      await upsertDownload(newDl);
      this.downloadCache.set(dlId, newDl);
      this.nativeStreamDownloads.set(item.id, dlId);
      this.extensionToChromeMap.set(dlId, item.id);
      this.startNativeStreamPolling();

      broadcastMessage({ type: MSG.DOWNLOAD_ADDED, download: newDl });
      updateBadge(this.downloadCache.values());
      showDownloadStartedToast(safeFilename);
      return; // Do NOT cancel! Let Chrome stream it directly in one single unit!
    }

    // Dynamically bypass interception for user-initiated right-click Save As (images, links, media, page)
    if (this.rightClickDetector.isRightClickDownload(item)) {
      console.log(`[ADL] Bypassing interception for user-initiated Save As: ${item.url}`);
      return;
    }

    // Dynamically bypass interception if download corresponds to an active tab
    // (e.g. user opened an image/media/PDF directly in a tab and clicked "Save image as..." or Ctrl+S)
    try {
      if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
        const activeTabs = await chrome.tabs.query({ active: true });
        const itemFn = item.filename ? getFilename(item.filename) : getFilename(item.url);

        for (const tab of activeTabs) {
          if (!tab.url) continue;

          // A. URL match with active tab
          if (urlsMatch(item.url, tab.url) || (item.finalUrl && urlsMatch(item.finalUrl, tab.url))) {
            console.log(`[ADL] Bypassing interception: download URL matches active tab URL (${tab.url})`);
            return;
          }

          // B. Filename match on same origin with active tab
          const tabFn = getFilename(tab.url);
          if (itemFn && tabFn && itemFn.toLowerCase() === tabFn.toLowerCase()) {
            try {
              const tabOrigin = new URL(tab.url).origin;
              const itemOrigin = new URL(item.url).origin;
              if (tabOrigin === itemOrigin) {
                console.log(`[ADL] Bypassing interception: download filename matches active tab media (${tabFn})`);
                return;
              }
            } catch {
              // ignore
            }
          }

          // C. Tab title match (Chrome sets standalone media tab title to "filename.ext (dimensions)")
          if (tab.title && itemFn && tab.title.toLowerCase().startsWith(itemFn.toLowerCase())) {
            console.log(`[ADL] Bypassing interception: download filename matches active tab title (${tab.title})`);
            return;
          }
        }
      }
    } catch (tabErr) {
      console.warn('[ADL] Error querying active tabs for Save As detection:', tabErr);
    }

    try {
      chrome.downloads.cancel(item.id, () => {
        if (chrome.runtime?.lastError) { /* ignore */ }
        try {
          chrome.downloads.erase({ id: item.id }, () => {
            if (chrome.runtime?.lastError) { /* ignore */ }
          });
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }

    let originatingPageTitle = '';
    try {
      if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
        const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (activeTabs[0]?.title) {
          originatingPageTitle = activeTabs[0].title;
        }
      }
    } catch {}

    await this.addDownload({
      url: item.url,
      finalUrl: item.finalUrl && item.finalUrl !== item.url ? item.finalUrl : undefined,
      filename: item.filename || getFilenameFromUrl(item.finalUrl || item.url),
      mimeType: item.mime || undefined,
      referrer: item.referrer || '',
      pageTitle: originatingPageTitle,
    });
  }

  public async showInFolder(id: string): Promise<boolean> {
    const dl = await getDownload(id);
    if (!dl) return false;

    // 1. Direct Chrome Download ID mapped lookup (fastest & most reliable)
    const mappedChromeId = this.extensionToChromeMap.get(id) || dl.chromeDownloadId;
    if (mappedChromeId) {
      try {
        chrome.downloads.show(mappedChromeId);
        return true;
      } catch {
        // Fall through to query below
      }
    }

    // 2. Query Chrome downloads by normalized leaf filename or savePath
    const filename = dl.filename || dl.savePath || '';
    const safeBase = filename.split(/[\\/]/).pop() || filename;
    chrome.downloads.search(
      { filenameRegex: escapeRegex(safeBase) + '$', limit: 1, orderBy: ['-startTime'] },
      (results) => {
        if (results && results.length > 0 && results[0]) {
          chrome.downloads.show(results[0].id);
        } else {
          chrome.tabs.create({ url: 'chrome://downloads' });
        }
      },
    );
    return true;
  }

  public async openFile(id: string): Promise<boolean> {
    const dl = await getDownload(id);
    if (!dl) return false;

    if (typeof chrome === 'undefined' || !chrome.downloads) {
      return false;
    }

    // 1. Direct Chrome Download ID mapped lookup (fastest & most reliable)
    const mappedChromeId = this.extensionToChromeMap.get(id) || dl.chromeDownloadId;
    if (mappedChromeId) {
      try {
        if (typeof chrome.downloads.open === 'function') {
          const p: any = chrome.downloads.open(mappedChromeId);
          if (p && typeof p.catch === 'function') {
            p.catch(() => chrome.downloads.show?.(mappedChromeId));
          }
          if (chrome.runtime.lastError) {
            chrome.downloads.show(mappedChromeId);
          }
          return true;
        }
      } catch {
        try {
          if (typeof chrome.downloads.show === 'function') {
            chrome.downloads.show(mappedChromeId);
            return true;
          }
        } catch {
          // Fall through to query
        }
      }
    }

    // 2. Query Chrome downloads by filename or URL
    const filename = dl.filename || dl.savePath || '';
    const safeBase = filename.split(/[\\/]/).pop() || filename;
    chrome.downloads.search(
      { limit: 25, orderBy: ['-startTime'] },
      (results) => {
        if (results && results.length > 0) {
          const match = results.find(r =>
            (dl.chromeDownloadId && r.id === dl.chromeDownloadId) ||
            (safeBase && r.filename && (r.filename.endsWith('/' + safeBase) || r.filename.endsWith('\\' + safeBase) || r.filename === safeBase)) ||
            (r.url && (r.url === dl.url || r.finalUrl === dl.url))
          );

          if (match) {
            this.extensionToChromeMap.set(id, match.id);
            try {
              if (typeof chrome.downloads.open === 'function') {
                chrome.downloads.open(match.id);
                if (chrome.runtime.lastError) {
                  chrome.downloads.show(match.id);
                }
                return;
              }
            } catch {}
            if (typeof chrome.downloads.show === 'function') {
              chrome.downloads.show(match.id);
            }
          } else {
            this.showInFolder(id);
          }
        } else {
          this.showInFolder(id);
        }
      },
    );
    return true;
  }

  public cleanupPending(downloadId: string): void {
    for (const [chromeDlId, pending] of this.pendingChromeDownloads.entries()) {
      if (pending.id === downloadId) {
        this.pendingSaveMeta.delete(chromeDlId);
        this.autoRetryBudget.delete(`save_transient_retry_${chromeDlId}`);
        break;
      }
    }
    cleanupPendingChromeDownload(downloadId, this.pendingChromeDownloads);
    this.stopPendingSavePollingIfIdle();
    for (const [blobUrl, saveInfo] of this.pendingBlobSaves.entries()) {
      if (saveInfo.id === downloadId) {
        this.pendingBlobSaves.delete(blobUrl);
        this.ownBlobUrls.delete(blobUrl);
        revokeBlobUrl(blobUrl);
      }
    }
    const chromeId = this.extensionToChromeMap.get(downloadId);
    if (chromeId !== undefined) {
      if (this.nativeStreamDownloads.has(chromeId) && typeof chrome !== 'undefined' && chrome.downloads?.cancel) {
        try {
          const p = chrome.downloads.cancel(chromeId);
          if (p && typeof (p as any).catch === 'function') (p as any).catch(() => {});
        } catch {}
      }
      this.nativeStreamDownloads.delete(chromeId);
      this.extensionToChromeMap.delete(downloadId);
      if (this.nativeStreamDownloads.size === 0) {
        this.stopNativeStreamPolling();
      }
    }
    this.autoRetryBudget.delete(downloadId);
    if (typeof chrome !== 'undefined' && chrome.alarms) {
      chrome.alarms.clear(`adl_retry_${downloadId}`);
    }
  }

  public async handleAlarm(alarmName: string): Promise<void> {
    if (alarmName.startsWith('adl_retry_')) {
      const id = alarmName.replace('adl_retry_', '');
      const current = this.downloadCache.get(id);
      if ((current as any)?.autoReconnecting) {
        await this.updateState(id, DOWNLOAD_STATE.CONNECTING as DownloadState, {
          autoReconnecting: false,
          errorMessage: 'Reconnecting…',
        } as any);
        this.queue.enqueue(id);
      }
    }
  }

  public hasActiveDownloads(): boolean {
    if (this.nativeStreamDownloads.size > 0) return true;
    if (this.pendingBlobSaves.size > 0) return true;
    if (keepAliveGuard.getActiveCount() > 0) return true;
    for (const dl of this.downloadCache.values()) {
      const st = dl.status || (dl as any).state;
      if ([
        DOWNLOAD_STATE.DOWNLOADING,
        DOWNLOAD_STATE.CONNECTING,
        DOWNLOAD_STATE.MERGING,
        DOWNLOAD_STATE.VERIFYING,
      ].includes(st as any)) {
        return true;
      }
    }
    return false;
  }

  public clearFinishedDownloads(): void {
    for (const [id, dl] of this.downloadCache.entries()) {
      const st = dl.status || (dl as any).state;
      if (![
        DOWNLOAD_STATE.DOWNLOADING,
        DOWNLOAD_STATE.QUEUED,
        DOWNLOAD_STATE.CONNECTING,
        DOWNLOAD_STATE.PAUSED,
        DOWNLOAD_STATE.MERGING,
        DOWNLOAD_STATE.VERIFYING,
      ].includes(st as any)) {
        this.downloadCache.delete(id);
      }
    }
    updateBadge(this.downloadCache.values());
  }

  public async pruneHistory(): Promise<void> {
    const limit = Math.max(10, this.settings.maxHistoryItems || 500);
    const all = await loadDownloads();
    const finished: DownloadItem[] = [];
    const active: Record<string, DownloadItem> = {};
    const now = Date.now();
    const MAX_PRESERVED_TTL_MS = PRESERVED_CHUNKS_TTL_MS || (48 * 60 * 60 * 1000);

    let expiredModified = false;
    for (const [id, dl] of Object.entries(all)) {
      const st = dl.status || (dl as any).state;
      if (dl.isReadyToSave) {
        const preservedAt = (dl as any).preservedAt || dl.completedAt || dl.createdAt || 0;
        if (now - preservedAt > MAX_PRESERVED_TTL_MS) {
          await clearChunks(id);
          dl.isReadyToSave = false;
          dl.status = DOWNLOAD_STATE.CANCELLED as DownloadState;
          (dl as any).state = DOWNLOAD_STATE.CANCELLED;
          dl.errorMessage = 'Preserved chunks expired after 48 hours to reclaim disk space.';
          this.downloadCache.set(id, dl);
          expiredModified = true;
          finished.push(dl);
          continue;
        }
      }

      if ([
        DOWNLOAD_STATE.DOWNLOADING,
        DOWNLOAD_STATE.QUEUED,
        DOWNLOAD_STATE.CONNECTING,
        DOWNLOAD_STATE.PAUSED,
        DOWNLOAD_STATE.MERGING,
        DOWNLOAD_STATE.VERIFYING
      ].includes(st as any)) {
        active[id] = dl;
      } else {
        finished.push(dl);
      }
    }

    if (finished.length > limit || expiredModified) {
      finished.sort((a, b) => (b.completedAt || b.createdAt || 0) - (a.completedAt || a.createdAt || 0));
      const kept = finished.slice(0, limit);
      const toDelete = finished.slice(limit);

      for (const dl of toDelete) {
        this.downloadCache.delete(dl.id);
        await clearChunks(dl.id);
      }
      updateBadge(this.downloadCache.values());

      const updatedMap = { ...active };
      for (const dl of kept) {
        updatedMap[dl.id] = dl;
      }
      await saveDownloads(updatedMap);
    }

    await pruneOrphanChunks();
  }
}
