// ============================================================
//  All-Downloader — Offscreen Document Script
//  Provides a DOM context for zero-copy Blob URL generation
//  and streaming assembly of multi-segment downloads
// ============================================================
import { MSG } from '../shared/constants.js';
import { loadAllChunks } from '../background/storage.js';
import { computeBlobSha256 } from '../shared/streaming-sha256.js';
import { inspectBinaryIntegrity, extractHeadBytes, extractTailBytesFromChunks } from '../shared/archive-integrity.js';

interface ActiveBlobRecord {
  downloadId: string;
  created: number;
  blob?: Blob;
}

const activeBlobUrls = new Map<string, ActiveBlobRecord>();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === MSG.OFFSCREEN_CREATE_BLOB_URL) {
    handleCreateBlobUrl(message)
      .then((res) => sendResponse(res))
      .catch((err) => {
        console.error('[ADL Offscreen] Create Blob URL failed:', err);
        sendResponse({
          success: false,
          error: err?.message || String(err),
          isIntegrityFailure: Boolean((err as any)?.isIntegrityFailure),
        });
      });
    return true; // Keep message channel open for async response
  }

  if (message?.type === MSG.OFFSCREEN_DOWNLOAD_DIRECT) {
    handleDirectDownload(message)
      .then((res) => sendResponse(res))
      .catch((err) => {
        console.error('[ADL Offscreen] Direct download failed:', err);
        sendResponse({ success: false, error: err?.message || String(err) });
      });
    return true;
  }

  if (message?.type === MSG.OFFSCREEN_TRIGGER_CLICK) {
    try {
      if (typeof message.blobUrl !== 'string' || !message.blobUrl.startsWith('blob:') || !message.filename) {
        sendResponse({ success: false, error: 'Invalid blobUrl or filename' });
        return false;
      }
      const a = document.createElement('a');
      a.href = message.blobUrl;
      a.download = message.filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try { document.body.removeChild(a); } catch {}
      }, 200);
      sendResponse({ success: true });
    } catch (err: any) {
      console.error('[ADL Offscreen] Trigger click failed:', err);
      sendResponse({ success: false, error: err?.message || String(err) });
    }
    return false;
  }

  if (message?.type === MSG.OFFSCREEN_REVOKE_BLOB_URL) {
    if (message.blobUrl) {
      try {
        URL.revokeObjectURL(message.blobUrl);
        activeBlobUrls.delete(message.blobUrl);
      } catch (err) {
        console.warn('[ADL Offscreen] Revoke error:', err);
      }
    }
    sendResponse({ success: true });
    return false;
  }

  return false;
});

async function handleDirectDownload(params: {
  downloadId: string;
  chunkCount: number;
  filename: string;
  mimeType?: string;
  blobUrl?: string;
}): Promise<{ success: boolean; blobUrl: string }> {
  const { downloadId, chunkCount, filename, mimeType } = params;
  let blobUrl = params.blobUrl;
  if (!blobUrl) {
    const res = await handleCreateBlobUrl({ downloadId, chunkCount, mimeType, verifyHash: false });
    blobUrl = res.blobUrl;
  }
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try { document.body.removeChild(a); } catch {}
  }, 200);
  return { success: true, blobUrl };
}

async function handleCreateBlobUrl(params: {
  downloadId: string;
  chunkCount: number;
  filename?: string;
  mimeType?: string;
  verifyHash?: boolean;
  expectedSize?: number;
}): Promise<{ success: boolean; blobUrl: string; size: number; sha256?: string }> {
  const { downloadId, chunkCount, filename, mimeType, verifyHash, expectedSize } = params;

  if (!downloadId || chunkCount <= 0) {
    throw new Error(`Invalid downloadId (${downloadId}) or chunkCount (${chunkCount})`);
  }

  // 1. Retrieve chunk Blobs directly from IndexedDB (disk-backed BLOB handles)
  const chunks = await loadAllChunks(downloadId, chunkCount);

  if (chunks.length !== chunkCount) {
    throw new Error(`Missing chunks for download ${downloadId}: expected ${chunkCount}, loaded ${chunks.length}`);
  }

  for (let i = 0; i < chunkCount; i++) {
    if (!chunks[i]) {
      throw new Error(`Missing segment ${i} for download ${downloadId}`);
    }
  }

  const headBytes = await extractHeadBytes(chunks[0]);
  const tailBytes = await extractTailBytesFromChunks(
    async (i) => chunks[i] ?? null,
    chunks.length
  );

  // 2. Construct composite Blob (Blink C++ creates zero-copy composite file reference)
  const compositeBlob = new Blob(chunks as BlobPart[], {
    type: mimeType || 'application/octet-stream',
  });

  // Release chunk references immediately so GC can reclaim memory.
  // The composite Blob is a zero-copy view into the underlying storage;
  // holding the source arrays only wastes memory and causes FILE_TRANSIENT_ERROR
  // on large files (2+ GB) because the entire file stays pinned in the renderer.
  chunks.length = 0;

  if (expectedSize && expectedSize > 0 && compositeBlob.size !== expectedSize) {
    const sizeErr = new Error(
      `Assembled size mismatch for ${downloadId}: got ${compositeBlob.size} bytes, expected ${expectedSize} bytes`
    );
    (sizeErr as any).isIntegrityFailure = true;
    throw sizeErr;
  }

  if (filename) {
    const check = inspectBinaryIntegrity({
      filename,
      mimeType,
      totalBytes: compositeBlob.size,
      headBytes,
      tailBytes,
    });
    if (!check.ok) {
      const corruptErr = new Error(check.reason || 'Downloaded archive failed integrity check');
      (corruptErr as any).isIntegrityFailure = true;
      throw corruptErr;
    }
  }

  // 3. Compute SHA-256 checksum if integrity verification is requested
  let sha256: string | undefined;
  if (verifyHash) {
    sha256 = await computeBlobSha256(compositeBlob);
  }

  // 4. Create native blob: URL
  // Revoke any previous stale Blob URL retained for this same downloadId before creating a new one
  for (const [oldUrl, rec] of activeBlobUrls.entries()) {
    if (rec.downloadId === downloadId) {
      try { URL.revokeObjectURL(oldUrl); } catch {}
      activeBlobUrls.delete(oldUrl);
    }
  }

  // Retain compositeBlob in activeBlobUrls until explicit revocation (REVOKE_BLOB_URL)
  // to prevent premature GC invalidation of slice descriptors while Chrome streams to disk.
  const blobUrl = URL.createObjectURL(compositeBlob);
  activeBlobUrls.set(blobUrl, {
    downloadId,
    created: Date.now(),
    blob: compositeBlob,
  });

  const blobSize = compositeBlob.size;

  return {
    success: true,
    blobUrl,
    size: blobSize,
    sha256,
  };
}



