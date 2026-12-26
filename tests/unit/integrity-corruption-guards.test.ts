import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { executeSingleDownload } from '../../src/background/download-engine/single-download.ts';
import {
  fetchSegmentOnce,
  fetchSegmentWithRetry,
  RangeNotSupportedError,
  ResourceModifiedError,
} from '../../src/background/download-engine/chunked-download.ts';
import { probeUrl } from '../../src/background/download-engine/probe.ts';
import { DownloadCoordinator } from '../../src/background/services/download-coordinator.ts';
import * as storage from '../../src/background/storage.ts';
import { DEFAULT_SETTINGS, DOWNLOAD_STATE } from '../../src/shared/constants.ts';
import { inspectBinaryIntegrity } from '../../src/shared/archive-integrity.ts';
import type { DownloadItem } from '../../src/shared/types.ts';

vi.mock('../../src/background/storage.ts', () => ({
  loadChunk: vi.fn(),
  loadChunkRecord: vi.fn(),
  saveChunk: vi.fn(async () => {}),
  clearChunks: vi.fn(async () => {}),
  getChunkCount: vi.fn(async () => 1),
  upsertDownload: vi.fn(async (d) => d),
  getDownload: vi.fn(),
  loadDownloads: vi.fn(async () => ({})),
  saveDownloads: vi.fn(async () => {}),
  recordCompletion: vi.fn(async () => {}),
}));

function makeStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(bytes);
      ctrl.close();
    },
  });
}

function makeDownload(overrides: Partial<DownloadItem> = {}): DownloadItem {
  return {
    id: 'dl-test-1',
    generation: 'gen-1',
    url: 'https://example.com/archive.zip',
    filename: 'archive.zip',
    filesize: 1000,
    receivedBytes: 0,
    progress: 0,
    speed: 0,
    eta: null,
    status: 'downloading',
    category: 'archive',
    createdAt: Date.now(),
    etag: '"v1"',
    ...overrides,
  };
}

describe('Zero-Corruption Downloader Integrity Guards', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).chrome = {
      runtime: { id: 'ext-id', sendMessage: vi.fn(), lastError: null },
      downloads: {
        search: vi.fn(),
        setUiOptions: vi.fn(),
      },
      action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('executeSingleDownload rejects truncated stream when received < Content-Length', async () => {
    const partial = new Uint8Array(400);
    globalThis.fetch = vi.fn(async () => new Response(makeStream(partial), {
      status: 200,
      headers: {
        'Content-Length': '1000',
        'Content-Type': 'application/zip',
      },
    })) as any;

    const dl = makeDownload();
    await expect(executeSingleDownload({
      download: dl,
      controller: new AbortController(),
      throttle: async () => {},
      progress: { received: 0, total: 0, lastBroadcast: 0 },
      emit: () => {},
    })).rejects.toThrow(/Truncated network stream: received 400 of 1000 bytes/i);
  });

  test('fetchSegmentOnce throws RangeNotSupportedError when segment 0 gets 200 OK without Content-Length', async () => {
    globalThis.fetch = vi.fn(async () => new Response(makeStream(new Uint8Array(100)), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    })) as any;

    await expect(fetchSegmentOnce({
      download: makeDownload(),
      seg: { index: 0, start: 0, end: 499, received: 0, done: false },
      totalSize: 1000,
      controller: new AbortController(),
      throttle: async () => {},
      progress: { received: 0, total: 1000, lastBroadcast: 0 },
      emit: () => {},
    })).rejects.toBeInstanceOf(RangeNotSupportedError);
  });

  test('fetchSegmentOnce throws ResourceModifiedError if 206 ETag changes mid-download', async () => {
    globalThis.fetch = vi.fn(async () => new Response(makeStream(new Uint8Array(500)), {
      status: 206,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Range': 'bytes 0-499/1000',
        'ETag': '"v2-changed"',
      },
    })) as any;

    await expect(fetchSegmentOnce({
      download: makeDownload({ etag: '"v1"' }),
      seg: { index: 0, start: 0, end: 499, received: 0, done: false },
      totalSize: 1000,
      controller: new AbortController(),
      throttle: async () => {},
      progress: { received: 0, total: 1000, lastBroadcast: 0 },
      emit: () => {},
    })).rejects.toBeInstanceOf(ResourceModifiedError);
  });

  test('fetchSegmentWithRetry rejects cached chunk with mismatched generation', async () => {
    vi.mocked(storage.loadChunkRecord).mockResolvedValue({
      key: 'dl-test-1_0',
      downloadId: 'dl-test-1',
      chunkIndex: 0,
      buffer: new Blob([new Uint8Array(500)]),
      generation: 'old-gen',
      start: 0,
      end: 499,
      totalSize: 1000,
      etag: '"v1"',
    });

    globalThis.fetch = vi.fn(async () => new Response(makeStream(new Uint8Array(500)), {
      status: 206,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Range': 'bytes 0-499/1000',
        'ETag': '"v1"',
      },
    })) as any;

    const seg = { index: 0, start: 0, end: 499, received: 0, done: false };
    await fetchSegmentWithRetry({
      download: makeDownload({ generation: 'new-gen' }),
      seg,
      totalSize: 1000,
      controller: new AbortController(),
      throttle: async () => {},
      progress: { received: 0, total: 1000, lastBroadcast: 0 },
      emit: () => {},
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(storage.saveChunk).toHaveBeenCalledWith(
      'dl-test-1',
      0,
      expect.any(Blob),
      expect.objectContaining({ generation: 'new-gen', start: 0, end: 499 })
    );
  });

  test('probeUrl normalizes Base64 Repr-Digest SHA-256 to lowercase hex', async () => {
    // SHA-256 of empty bytes in Base64: 47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=
    const expectedHex = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    globalThis.fetch = vi.fn(async () => new Response(null, {
      status: 200,
      headers: {
        'Content-Length': '1024',
        'Repr-Digest': 'sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:',
      },
    })) as any;

    const meta = await probeUrl('https://example.com/setup.exe', new AbortController().signal);
    expect(meta.hashExpected).toBe(expectedHex);
  });

  test('handleChromeDownloadCreated registers ownBlobUrls even when interceptDownloads is false and state is complete', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS, interceptDownloads: false });
    const blobUrl = 'blob:chrome-extension://ext-id/123';
    coord.ownBlobUrls.add(blobUrl);
    coord.pendingBlobSaves.set(blobUrl, {
      id: 'dl-1',
      targetSavePath: 'setup.exe',
      safeFilename: 'setup.exe',
      fileSize: 2048,
    });

    await coord.handleChromeDownloadCreated({
      id: 77,
      url: blobUrl,
      state: 'complete',
    } as any);

    expect(coord.pendingChromeDownloads.get(77)).toEqual({
      id: 'dl-1',
      blobUrl,
      safeFilename: 'setup.exe',
      fileSize: 2048,
      targetSavePath: 'setup.exe',
    });
  });

  test('handleChromeDownloadChange preserves chunks on post-write disk size mismatch', async () => {
    const coord = new DownloadCoordinator({ ...DEFAULT_SETTINGS });
    const blobUrl = 'blob:chrome-extension://ext-id/999';
    const dl = makeDownload({ id: 'dl-mismatch', filename: 'installer.exe', filesize: 5000 });
    coord.downloadCache.set(dl.id, dl);
    coord.pendingBlobSaves.set(blobUrl, {
      id: dl.id,
      targetSavePath: 'installer.exe',
      safeFilename: 'installer.exe',
      fileSize: 5000,
    });
    coord.pendingChromeDownloads.set(88, {
      id: dl.id,
      blobUrl,
      safeFilename: 'installer.exe',
      fileSize: 5000,
      targetSavePath: 'installer.exe',
    });
    vi.mocked(storage.getDownload).mockResolvedValue(dl);
    vi.mocked((globalThis as any).chrome.downloads.search).mockResolvedValue([
      { id: 88, fileSize: 1200, filename: 'C:\\Downloads\\installer.exe' },
    ]);

    await coord.handleChromeDownloadChange({
      id: 88,
      state: { previous: 'in_progress', current: 'complete' },
    } as any);

    expect(storage.clearChunks).not.toHaveBeenCalled();
    const updated = coord.downloadCache.get(dl.id);
    expect(updated?.status).toBe(DOWNLOAD_STATE.PAUSED);
    expect(updated?.isReadyToSave).toBe(true);
  });

  test('fetchSegmentOnce rejects HTTP 206 with non-identity Content-Encoding via RangeNotSupportedError', async () => {
    globalThis.fetch = vi.fn(async () => new Response(makeStream(new Uint8Array(500)), {
      status: 206,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Range': 'bytes 0-499/1000',
        'Content-Encoding': 'gzip',
      },
    })) as any;

    await expect(fetchSegmentOnce({
      download: makeDownload({ etag: undefined }),
      seg: { index: 0, start: 0, end: 499, received: 0, done: false },
      totalSize: 1000,
      controller: new AbortController(),
      throttle: async () => {},
      progress: { received: 0, total: 1000, lastBroadcast: 0 },
      emit: () => {},
    })).rejects.toBeInstanceOf(RangeNotSupportedError);
  });

  test('fetchSegmentOnce rejects HTTP 206 without Content-Range header via RangeNotSupportedError', async () => {
    globalThis.fetch = vi.fn(async () => new Response(makeStream(new Uint8Array(500)), {
      status: 206,
      headers: {
        'Content-Type': 'application/zip',
      },
    })) as any;

    await expect(fetchSegmentOnce({
      download: makeDownload({ etag: undefined }),
      seg: { index: 1, start: 500, end: 999, received: 0, done: false },
      totalSize: 1000,
      controller: new AbortController(),
      throttle: async () => {},
      progress: { received: 0, total: 1000, lastBroadcast: 0 },
      emit: () => {},
    })).rejects.toBeInstanceOf(RangeNotSupportedError);
  });

  test('executeSingleDownload rejects HTML error trap disguised as application/octet-stream and size-shrink redirects', async () => {
    const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><html><body>Expired link</body></html>');
    globalThis.fetch = vi.fn(async () => new Response(makeStream(htmlBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(htmlBytes.byteLength),
      },
    })) as any;

    await expect(executeSingleDownload({
      download: makeDownload({ filesize: 0 }),
      controller: new AbortController(),
      throttle: async () => {},
      progress: { received: 0, total: 0, lastBroadcast: 0 },
      emit: () => {},
    })).rejects.toThrow(/HTML\/text error payload/i);

    const textErr = new TextEncoder().encode('rate limit exceeded');
    globalThis.fetch = vi.fn(async () => {
      const r = new Response(makeStream(textErr), {
        status: 200,
        headers: {
          'Content-Type': 'text/plain',
          'Content-Length': String(textErr.byteLength),
        },
      });
      Object.defineProperty(r, 'redirected', { value: true });
      return r;
    }) as any;

    await expect(executeSingleDownload({
      download: makeDownload({ filesize: 50_000_000 }),
      controller: new AbortController(),
      throttle: async () => {},
      progress: { received: 0, total: 50_000_000, lastBroadcast: 0 },
      emit: () => {},
    })).rejects.toThrow(/unexpected text\/plain response/i);
  });

  test('inspectBinaryIntegrity detects corrupt/truncated .zip archives and accepts valid ZIP with EOCD', () => {
    const garbage = new Uint8Array(2048);
    garbage.fill(0xaa);
    const badHeader = inspectBinaryIntegrity({
      filename: 'Topaz.zip',
      totalBytes: garbage.byteLength,
      headBytes: garbage.subarray(0, 64),
      tailBytes: garbage,
    });
    expect(badHeader.ok).toBe(false);
    expect(badHeader.reason).toContain('missing ZIP header');

    const truncatedZip = new Uint8Array(2048);
    truncatedZip.set([0x50, 0x4b, 0x03, 0x04], 0);
    const noEocd = inspectBinaryIntegrity({
      filename: 'Topaz.zip',
      totalBytes: truncatedZip.byteLength,
      headBytes: truncatedZip.subarray(0, 64),
      tailBytes: truncatedZip,
    });
    expect(noEocd.ok).toBe(false);
    expect(noEocd.reason).toContain('End-of-Central-Directory');

    const validZip = new Uint8Array(2048);
    validZip.set([0x50, 0x4b, 0x03, 0x04], 0);
    validZip.set([0x50, 0x4b, 0x05, 0x06], 2048 - 22);
    const ok = inspectBinaryIntegrity({
      filename: 'Topaz.zip',
      totalBytes: validZip.byteLength,
      headBytes: validZip.subarray(0, 64),
      tailBytes: validZip,
    });
    expect(ok.ok).toBe(true);
  });
});
