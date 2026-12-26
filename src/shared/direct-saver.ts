// ============================================================
//  All-Downloader — Direct-to-Disk Streaming Saver
//  Bypasses browser in-memory Blob limitations (2GB / 4GB caps)
//  by streaming chunks directly from IndexedDB to user disk
//  via the native File System Access API (FileSystemWritableFileStream).
// ============================================================
import { loadChunk, getChunkCount } from '../background/storage.js';
import * as storageModule from '../background/storage.js';
import { MSG } from './constants.js';
import { formatBytes } from './utils.js';
import { inspectBinaryIntegrity, TailRingCollector } from './archive-integrity.js';

export interface SaveProgressCallback {
  (bytesWritten: number, totalBytes: number, percent: number): void;
}

/**
 * Checks if the File System Access API (showSaveFilePicker) is supported.
 */
export function isFileSystemAccessSupported(): boolean {
  return typeof window !== 'undefined' && typeof (window as any).showSaveFilePicker === 'function';
}

/**
 * Streams chunks sequentially from IndexedDB directly to a user-selected file on disk.
 *
 * Guarantees:
 * - Constant O(1) memory overhead: streams directly without creating massive Blobs in RAM.
 * - Handles arbitrary file sizes (5GB Windows ISOs, 20GB archives, etc.) without hitting Chrome's 2GB blob URL crash.
 * - Non-destructive: preserves chunks in IndexedDB if the user cancels or an error occurs.
 * - Live write progress reporting.
 */
export async function streamChunksToDisk(
  downloadId: string,
  filename: string,
  chunkCount: number,
  totalBytes: number,
  mimeType?: string,
  onProgress?: SaveProgressCallback
): Promise<{ success: boolean; cancelled?: boolean; error?: string; isFileLockError?: boolean; isCorrupted?: boolean; bytesWritten?: number; finalFilename?: string }> {
  if (!isFileSystemAccessSupported()) {
    return { success: false, error: 'File System Access API is not supported in this browser' };
  }

  // Ensure chunkCount is accurate
  if (!chunkCount || chunkCount <= 0) {
    chunkCount = await getChunkCount(downloadId);
  }
  if (!chunkCount || chunkCount <= 0) {
    return { success: false, error: `No chunks found for download ${downloadId}` };
  }

  let fileHandle: any;
  try {
    const ext = filename.lastIndexOf('.') > 0 ? filename.slice(filename.lastIndexOf('.')) : '';
    const pickerOpts: any = {
      suggestedName: filename,
    };
    if (ext && mimeType && mimeType.includes('/')) {
      pickerOpts.types = [
        {
          description: `${ext.slice(1).toUpperCase()} File`,
          accept: {
            [mimeType]: [ext],
          },
        },
      ];
    }

    try {
      fileHandle = await (window as any).showSaveFilePicker(pickerOpts);
    } catch (pickerErr: any) {
      if (pickerErr?.name === 'AbortError') throw pickerErr;
      // If error was due to MIME type mismatch or unsupported types, retry with just suggestedName
      fileHandle = await (window as any).showSaveFilePicker({ suggestedName: filename });
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return { success: false, cancelled: true };
    }
    return { success: false, error: err?.message || 'Failed to select destination' };
  }

  let writable: any;
  try {
    // CRITICAL: keepExistingData: false prevents Blink from attempting to snapshot or sync
    // with any existing file on disk, which avoids InvalidStateError on file overwrites.
    writable = await fileHandle.createWritable({ keepExistingData: false });
  } catch (err: any) {
    return {
      success: false,
      isFileLockError: true,
      error: `Could not open file for writing: ${err?.message || err}. If the file already exists, it may be locked by Windows or another app. Please try choosing a new filename.`,
    };
  }

  let bytesWritten = 0;
  const SLICE_SIZE = 32 * 1024 * 1024; // 32 MB bounded slices for constant memory footprint
  let streamClosed = false;
  let closeAttempted = false;
  const headChunks: Uint8Array[] = [];
  let headBytesCollected = 0;
  const tailCollector = new TailRingCollector();
  let expectedChunkGen: string | undefined;

  const writeVerifiedBytes = async (u8: Uint8Array) => {
    if (headBytesCollected < 64 && u8.byteLength > 0) {
      const take = Math.min(64 - headBytesCollected, u8.byteLength);
      headChunks.push(u8.slice(0, take));
      headBytesCollected += take;
    }
    tailCollector.push(u8);
    await writable.write(u8);
    bytesWritten += u8.byteLength;
    if (onProgress) {
      const pct = totalBytes > 0 ? Math.min(100, Math.round((bytesWritten / totalBytes) * 100)) : 100;
      onProgress(bytesWritten, totalBytes, pct);
    }
  };

  let loadChunkRecordFn: ((id: string, idx: number) => Promise<any>) | undefined;
  try {
    const candidate = (storageModule as any).loadChunkRecord;
    if (typeof candidate === 'function') {
      loadChunkRecordFn = candidate;
    }
  } catch {
    loadChunkRecordFn = undefined;
  }

  let finalFilename = fileHandle?.name || filename;
  try {
    // Stream chunks sequentially to disk
    for (let i = 0; i < chunkCount; i++) {
      let chunk: ArrayBuffer | Blob | null = null;
      try {
        if (loadChunkRecordFn) {
          const rec = await loadChunkRecordFn(downloadId, i);
          if (rec) {
            if (rec.generation) {
              if (!expectedChunkGen) {
                expectedChunkGen = rec.generation;
              } else if (rec.generation !== expectedChunkGen) {
                const corruptErr = new Error(
                  `Archive integrity check failed: segment ${i + 1} belongs to a different download generation. Click Retry to re-download cleanly.`
                );
                (corruptErr as any).isCorrupted = true;
                throw corruptErr;
              }
            }
            if (totalBytes > 0 && rec.totalSize && rec.totalSize !== totalBytes) {
              const corruptErr = new Error(
                `Archive integrity check failed: segment ${i + 1} expected size (${rec.totalSize} B) mismatches file size (${totalBytes} B).`
              );
              (corruptErr as any).isCorrupted = true;
              throw corruptErr;
            }
            chunk = rec.buffer || (rec as any).blob || null;
          }
        }
        if (!chunk) {
          chunk = await loadChunk(downloadId, i);
        }
      } catch (loadErr: any) {
        if (loadErr?.isCorrupted) throw loadErr;
        throw new Error(`Failed to load chunk segment ${i + 1}/${chunkCount} from storage: ${loadErr?.message || loadErr}`);
      }

      if (!chunk) {
        throw new Error(`Missing chunk segment ${i + 1} of ${chunkCount} in local storage`);
      }

      if (chunk instanceof Blob) {
        for (let offset = 0; offset < chunk.size; offset += SLICE_SIZE) {
          const slice = chunk.slice(offset, Math.min(offset + SLICE_SIZE, chunk.size));
          let arrayBuf: ArrayBuffer;
          try {
            arrayBuf = await slice.arrayBuffer();
          } catch {
            arrayBuf = await new Promise<ArrayBuffer>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result as ArrayBuffer);
              reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
              reader.readAsArrayBuffer(slice);
            });
          }
          await writeVerifiedBytes(new Uint8Array(arrayBuf));
        }
      } else if (chunk instanceof ArrayBuffer) {
        for (let offset = 0; offset < chunk.byteLength; offset += SLICE_SIZE) {
          const slice = chunk.slice(offset, Math.min(offset + SLICE_SIZE, chunk.byteLength));
          await writeVerifiedBytes(new Uint8Array(slice));
        }
      } else if (ArrayBuffer.isView(chunk as unknown)) {
        const viewObj = chunk as unknown as ArrayBufferView;
        for (let offset = 0; offset < viewObj.byteLength; offset += SLICE_SIZE) {
          const len = Math.min(SLICE_SIZE, viewObj.byteLength - offset);
          const cleanSlice = viewObj.buffer.slice(viewObj.byteOffset + offset, viewObj.byteOffset + offset + len);
          await writeVerifiedBytes(new Uint8Array(cleanSlice));
        }
      } else {
        const buf = (chunk as any).buffer || chunk;
        const view = new Uint8Array(buf);
        for (let offset = 0; offset < view.byteLength; offset += SLICE_SIZE) {
          const u8 = view.slice(offset, Math.min(offset + SLICE_SIZE, view.byteLength));
          await writeVerifiedBytes(u8);
        }
      }
    }

    // Verify all expected bytes were written to the stream
    if (totalBytes > 0 && bytesWritten !== totalBytes) {
      throw new Error(
        `Integrity check failed: Expected ${totalBytes} bytes but wrote ${bytesWritten} bytes to disk.`
      );
    }

    finalFilename = fileHandle?.name || filename;

    const headBytes = new Uint8Array(headBytesCollected);
    let headPos = 0;
    for (const part of headChunks) {
      headBytes.set(part, headPos);
      headPos += part.byteLength;
    }
    const structuralCheck = inspectBinaryIntegrity({
      filename: finalFilename,
      mimeType,
      totalBytes: bytesWritten,
      headBytes,
      tailBytes: tailCollector.getTail(),
    });
    if (!structuralCheck.ok) {
      const corruptErr = new Error(structuralCheck.reason || 'Downloaded file failed structural integrity verification.');
      (corruptErr as any).isCorrupted = true;
      throw corruptErr;
    }

    try {
      closeAttempted = true;
      await writable.close();
      streamClosed = true;
    } catch (closeErr: any) {
      console.error('[ADL DirectSaver] writable.close() failed:', closeErr);
      throw closeErr;
    }

    let verifiedSize = bytesWritten;
    if (typeof fileHandle.getFile === 'function') {
      const verifyRetryDelays = [200, 400];
      let lastVerifyReadErr: unknown = null;
      let diskFile: File | null = null;

      for (let attempt = 0; attempt <= verifyRetryDelays.length; attempt++) {
        try {
          lastVerifyReadErr = null;
          diskFile = await fileHandle.getFile();
          if (diskFile && diskFile.size === 0 && bytesWritten > 0 && attempt < verifyRetryDelays.length) {
            await new Promise((r) => setTimeout(r, verifyRetryDelays[attempt]));
            continue;
          }
          break;
        } catch (readErr) {
          lastVerifyReadErr = readErr;
          if (attempt < verifyRetryDelays.length) {
            await new Promise((r) => setTimeout(r, verifyRetryDelays[attempt]));
            continue;
          }
        }
      }

      if (diskFile) {
        if (diskFile.size === 0 && bytesWritten > 0) {
          throw new Error(
            `File verification failed: Target file "${finalFilename}" is 0 bytes on disk (expected ${bytesWritten} bytes). The destination file may be locked by Windows Explorer or antivirus.`
          );
        }
        if (bytesWritten > 0 && diskFile.size !== bytesWritten) {
          throw new Error(
            `File verification failed: Target file "${finalFilename}" is ${diskFile.size} bytes on disk (expected ${bytesWritten} bytes).`
          );
        }
        if (diskFile.size > 0) {
          verifiedSize = diskFile.size;
        }
      } else if (lastVerifyReadErr) {
        console.warn('[ADL DirectSaver] Non-fatal getFile() check after close():', lastVerifyReadErr);
      }
    }

    // Notify background coordinator that direct save completed with verified size
    let swAck: any = null;
    let notifyDelivered = true;
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      notifyDelivered = false;
      const notifyDelays = [0, 250, 600];
      let lastNotifyErr: unknown = null;
      for (const delay of notifyDelays) {
        if (delay > 0) {
          await new Promise((r) => setTimeout(r, delay));
        }
        try {
          swAck = await chrome.runtime.sendMessage({
            type: MSG.DIRECT_SAVE_COMPLETED,
            id: downloadId,
            size: verifiedSize,
            filename: finalFilename,
          });
          notifyDelivered = true;
          break;
        } catch (err) {
          lastNotifyErr = err;
        }
      }
      if (!notifyDelivered && lastNotifyErr) {
        console.warn('[ADL DirectSaver] Failed to notify background service worker:', lastNotifyErr);
      }
    }

    if (!notifyDelivered) {
      return {
        success: false,
        error: 'File was saved to disk, but failed to notify extension background worker. Please reload the dashboard.',
      };
    }

    if (swAck && swAck.ok === false) {
      return { success: false, error: 'Background service worker rejected save completion.' };
    }

    return { success: true, bytesWritten: verifiedSize, finalFilename };
  } catch (err: any) {
    const rawMsg = err?.message || 'Error streaming data to disk';
    const isCorrupted = Boolean(err?.isCorrupted);
    const isFileLockError =
      !isCorrupted && (
        rawMsg.includes('state cached in an interface object') ||
        rawMsg.includes('InvalidStateError') ||
        rawMsg.includes('verification failed') ||
        rawMsg.includes('locked') ||
        rawMsg.includes('NoModificationAllowedError')
      );

    // Do not call abort() when writable.close() already failed on a Windows lock,
    // because abort() can remove the already-written .crswap file from disk.
    if (!streamClosed && !(closeAttempted && isFileLockError)) {
      try {
        await writable.abort();
      } catch {
        // ignore abort error
      }
    }
    console.error('[ADL DirectSaver] Direct save failed:', err);

    let userFriendlyError = rawMsg;
    if (isFileLockError) {
      const sizeLabel = totalBytes > 0 ? formatBytes(totalBytes) : '100%';
      userFriendlyError =
        `Windows locked the destination file because it is open in File Explorer (e.g. in the Details pane) or being scanned by antivirus.\n\n` +
        `Good news: Your downloaded data (${sizeLabel}) has already been written to disk as "${finalFilename}.crswap"!\n\n` +
        `To finalize right now:\n` +
        `1. Close File Explorer (or unselect the file) so Windows releases the lock.\n` +
        `2. Delete the 0-byte "${finalFilename}".\n` +
        `3. Rename "${finalFilename}.crswap" to "${finalFilename}".\n\n` +
        `Or click "Save to Disk" again and choose a new filename (e.g. add "(1)") or save to a different folder.`;
    }

    return { success: false, error: userFriendlyError, isFileLockError, isCorrupted };
  }
}
