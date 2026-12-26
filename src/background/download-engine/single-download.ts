// ============================================================
//  All-Downloader — Single Connection Stream Download
// ============================================================
import { saveChunk, clearChunks } from '../storage.js';
import type { DownloadResult } from '../../shared/types.js';
import type { SingleDownloadParams } from './types.js';
import { hostGovernor } from './host-governor.js';
import { readWithTimeout, READ_TIMEOUT_MS } from './chunked-download.js';
import { isHtmlOrErrorPayload } from '../../shared/archive-integrity.js';

const WEB_DOC_EXTS = new Set(['html', 'htm', 'xhtml', 'svg', 'xml', 'txt', 'json']);

function getFileExt(name: string): string {
  const clean = (name || '').split(/[\\/]/).pop()?.split('?')[0] || '';
  const dot = clean.lastIndexOf('.');
  return dot > 0 ? clean.slice(dot + 1).toLowerCase() : '';
}

/**
 * Downloads a resource over a single HTTP connection, streaming chunks into IndexedDB
 * in bounded 16 MB chunks so memory never spikes.
 */
export async function executeSingleDownload({
  download,
  fallbackMime,
  controller,
  throttle,
  progress,
  emit,
}: SingleDownloadParams): Promise<DownloadResult> {
  const targetUrl = download.resolvedUrl || download.url;
  const releaseSlot = await hostGovernor.acquireDataSlot(download.id, targetUrl, controller.signal, 1);

  try {
    // Always start single-stream downloads with clean chunk storage so leftover
    // segments from a previous chunked or aborted attempt can never be concatenated.
    await clearChunks(download.id);

    const headers: Record<string, string> = {};
    if (download.referrer) {
      headers['Referer'] = download.referrer;
    }

    const res = await fetch(targetUrl, {
      signal: controller.signal,
      headers,
      credentials: 'include',
      redirect: 'follow',
    });

    if (res.url && !download.resolvedUrl) {
      download.resolvedUrl = res.url;
    }

    if (!res.ok) throw new Error(`HTTP ${res.status} — ${res.statusText}`);
    if (!res.body) throw new Error('Response body is null');

    const contentEncoding = (res.headers.get('Content-Encoding') || '').trim().toLowerCase();
    const isIdentityEncoding = !contentEncoding || contentEncoding === 'identity';

    const rawMime = res.headers.get('Content-Type') || '';
    const mimeType = rawMime.split(';')[0].trim().toLowerCase() || fallbackMime || 'application/octet-stream';
    const fileExt = getFileExt(download.filename || '');
    const expectsWebOrText = WEB_DOC_EXTS.has(fileExt);

    // Prevent saving HTML pages when user intended to download a binary file
    const isHtml = mimeType === 'text/html' || mimeType === 'application/xhtml+xml';
    if (isHtml && !expectsWebOrText) {
      try { await res.body.cancel(); } catch {}
      throw new Error(`Server returned a webpage (text/html) instead of the expected ${download.category || 'binary'} file. Direct download link may be protected or expired.`);
    }

    const clHdr = res.headers.get('Content-Length');
    let expectedTotal = progress.total || download.filesize || 0;
    if (clHdr && isIdentityEncoding) {
      const len = parseInt(clHdr, 10);
      if (isFinite(len) && len > 0) {
        const suspiciousErrorShrink =
          expectedTotal > 0 &&
          len < expectedTotal * 0.9 &&
          (res.redirected ||
            mimeType.startsWith('text/') ||
            mimeType === 'application/json' ||
            mimeType === 'application/xml');
        if (suspiciousErrorShrink && !expectsWebOrText) {
          try { await res.body.cancel(); } catch {}
          throw new Error(
            `Server returned unexpected ${mimeType} response (${len} bytes) instead of expected file (${expectedTotal} bytes)`
          );
        }
        expectedTotal = len;
        progress.total = len;
        download.filesize = len;
        emit();
      }
    }

    const reader = res.body.getReader();

    // Stream into IndexedDB in bounded 16 MB chunks so memory never exceeds 16 MB
    const PART_SIZE = 16 * 1024 * 1024;
    let currentPieces: Uint8Array[] = [];
    let currentBytes = 0;
    let chunkIndex = 0;
    let sniffedOpening = false;

    try {
      while (true) {
        const { done, value } = await readWithTimeout(reader, READ_TIMEOUT_MS, controller.signal);
        if (done) break;
        if (value && value.byteLength > 0) {
          if (!sniffedOpening && !expectsWebOrText) {
            sniffedOpening = true;
            if (isHtmlOrErrorPayload(value)) {
              throw new Error(`Server returned an HTML/text error payload instead of "${download.filename}"`);
            }
          }
          await throttle(value.byteLength, controller.signal);
          currentPieces.push(value);
          currentBytes += value.byteLength;
          progress.received += value.byteLength;
          emit();

          if (currentBytes >= PART_SIZE) {
            const partBlob = new Blob(currentPieces as BlobPart[]);
            currentPieces = [];
            currentBytes = 0;
            await saveChunk(download.id, chunkIndex++, partBlob, {
              generation: download.generation,
              totalSize: expectedTotal || progress.total || undefined,
            });
            download.totalChunks = chunkIndex;
          }
        }
      }
    } catch (err: any) {
      try { await res.body.cancel(); } catch {}
      if (err?.name === 'TimeoutError') {
        throw new Error(`Download stalled — no bytes received for ${READ_TIMEOUT_MS / 1000}s`);
      }
      throw err;
    } finally {
      try { reader.releaseLock(); } catch {}
    }

    if (currentPieces.length > 0 || chunkIndex === 0) {
      const partBlob = new Blob(currentPieces as BlobPart[]);
      currentPieces = [];
      await saveChunk(download.id, chunkIndex++, partBlob, {
        generation: download.generation,
        totalSize: expectedTotal || progress.total || undefined,
      });
      download.totalChunks = chunkIndex;
    }

    // Verify full stream receipt against Content-Length when not transparently decompressed
    if (expectedTotal > 0 && isIdentityEncoding && progress.received < expectedTotal) {
      throw new Error(
        `Truncated network stream: received ${progress.received} of ${expectedTotal} bytes`
      );
    }

    return {
      chunkCount: chunkIndex,
      totalSize: progress.received,
      mimeType,
    };
  } finally {
    releaseSlot();
  }
}
