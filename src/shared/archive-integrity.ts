// ============================================================
//  All-Downloader — Binary & Archive Structural Integrity
//  O(1)-memory header & trailer validation for downloaded chunks
// ============================================================

const ZIP_TAIL_SCAN_MAX_BYTES = 65_535 + 22; // Max ZIP comment (64KB - 1) + 22-byte EOCD

const TEXT_OR_WEB_EXTENSIONS = new Set([
  'html', 'htm', 'xhtml', 'xml', 'svg', 'json', 'txt', 'csv', 'tsv',
  'md', 'markdown', 'css', 'js', 'mjs', 'cjs', 'ts', 'log', 'yaml', 'yml',
  'rss', 'atom', 'srt', 'vtt', 'ini', 'conf', 'cfg',
]);

function getExtension(filename: string): string {
  const base = (filename || '').split(/[\\/]/).pop() || '';
  const clean = base.split('?')[0].split('#')[0];
  const dot = clean.lastIndexOf('.');
  return dot > 0 ? clean.slice(dot + 1).toLowerCase() : '';
}

function startsWithBytes(buf: Uint8Array, sig: number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Checks whether the opening bytes of a response look like an HTML, XML, or JSON error trap.
 */
export function isHtmlOrErrorPayload(head: Uint8Array): boolean {
  if (!head || head.length < 5) return false;
  let start = 0;
  // Skip UTF-8 BOM + leading ASCII whitespace
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    start = 3;
  }
  while (start < head.length && (head[start] === 0x20 || head[start] === 0x09 || head[start] === 0x0a || head[start] === 0x0d)) {
    start++;
  }
  if (start >= head.length) return false;

  const sample = new TextDecoder('utf-8', { fatal: false })
    .decode(head.subarray(start, Math.min(head.length, start + 64)))
    .toLowerCase();

  return (
    sample.startsWith('<!doctype html') ||
    sample.startsWith('<html') ||
    sample.startsWith('<head') ||
    sample.startsWith('<title') ||
    sample.startsWith('<?xml') ||
    sample.startsWith('{"error"') ||
    sample.startsWith('{"message"') ||
    sample.startsWith('<error')
  );
}

/**
 * Checks whether a ZIP header exists at byte 0 (`PK\x03\x04`, `PK\x05\x06`, `PK\x07\x08`)
 * or whether another known compressed archive magic header matches.
 */
function classifyArchiveHeader(head: Uint8Array): 'zip' | 'other-archive' | 'unknown' {
  if (
    startsWithBytes(head, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWithBytes(head, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWithBytes(head, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return 'zip';
  }
  if (
    startsWithBytes(head, [0x52, 0x61, 0x72, 0x21]) || // Rar!
    startsWithBytes(head, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) || // 7z
    startsWithBytes(head, [0x1f, 0x8b]) || // gzip
    startsWithBytes(head, [0x42, 0x5a, 0x68]) || // bzip2
    startsWithBytes(head, [0xfd, 0x37, 0x7a, 0x58]) || // xz
    startsWithBytes(head, [0x28, 0xb5, 0x2f, 0xfd]) // zstd
  ) {
    return 'other-archive';
  }
  return 'unknown';
}

/**
 * Verifies that a ZIP trailer contains the End-of-Central-Directory (`PK\x05\x06`) marker.
 */
export function hasZipEndOfCentralDirectory(tail: Uint8Array): boolean {
  if (!tail || tail.length < 22) return false;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      return true;
    }
  }
  return false;
}

/**
 * Validates downloaded binary/archive structure using O(1) head & tail slices.
 */
export function inspectBinaryIntegrity(params: {
  filename: string;
  mimeType?: string | null;
  totalBytes: number;
  headBytes: Uint8Array;
  tailBytes?: Uint8Array | null;
}): { ok: boolean; reason?: string } {
  const { filename, totalBytes, headBytes, tailBytes } = params;
  const ext = getExtension(filename);
  const isTextOrWeb = TEXT_OR_WEB_EXTENSIONS.has(ext);

  if (isTextOrWeb || totalBytes <= 0 || headBytes.length === 0) {
    return { ok: true };
  }

  if (totalBytes >= 64 && isHtmlOrErrorPayload(headBytes)) {
    return {
      ok: false,
      reason: `Downloaded "${filename || 'file'}" appears to be an HTML/text error page instead of a binary file.`,
    };
  }

  // Enforce ZIP structure verification for real-sized .zip files (>= 1 KB) so corrupted,
  // truncated, or offset-shifted archives are caught before completing/writing to disk.
  if (ext === 'zip' && totalBytes >= 1024) {
    const headerKind = classifyArchiveHeader(headBytes);
    if (headerKind === 'unknown') {
      return {
        ok: false,
        reason: `Archive integrity check failed for "${filename}": missing ZIP header signature (file is damaged or not a valid ZIP archive).`,
      };
    }
    if (headerKind === 'zip' && tailBytes && tailBytes.length >= 22 && !hasZipEndOfCentralDirectory(tailBytes)) {
      return {
        ok: false,
        reason: `Archive integrity check failed for "${filename}": missing ZIP End-of-Central-Directory record (archive is truncated or corrupted).`,
      };
    }
  }

  return { ok: true };
}

export async function readSliceAsBytes(
  chunk: ArrayBuffer | Blob | ArrayBufferView,
  start: number,
  end: number
): Promise<Uint8Array> {
  if (chunk instanceof Blob) {
    const ab = await chunk.slice(start, end).arrayBuffer();
    return new Uint8Array(ab);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk.slice(start, end));
  }
  if (ArrayBuffer.isView(chunk)) {
    const clampedStart = Math.max(0, Math.min(chunk.byteLength, start));
    const clampedEnd = Math.max(clampedStart, Math.min(chunk.byteLength, end));
    return new Uint8Array(chunk.buffer.slice(chunk.byteOffset + clampedStart, chunk.byteOffset + clampedEnd));
  }
  const rawBuf = (chunk as any)?.buffer || chunk;
  const u8 = new Uint8Array(rawBuf);
  return u8.slice(start, end);
}

export async function extractHeadBytes(
  firstChunk: ArrayBuffer | Blob | ArrayBufferView,
  maxBytes = 64
): Promise<Uint8Array> {
  const len = (firstChunk as any).size ?? (firstChunk as any).byteLength ?? 0;
  return readSliceAsBytes(firstChunk, 0, Math.min(len, maxBytes));
}

export async function extractTailBytesFromChunks(
  loadChunkAt: (index: number) => Promise<ArrayBuffer | Blob | ArrayBufferView | null>,
  chunkCount: number,
  maxTailBytes = ZIP_TAIL_SCAN_MAX_BYTES
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let needed = maxTailBytes;

  for (let i = chunkCount - 1; i >= 0 && needed > 0; i--) {
    const chunk = await loadChunkAt(i);
    if (!chunk) break;
    const len = (chunk as any).size ?? (chunk as any).byteLength ?? 0;
    if (len <= 0) continue;
    const take = Math.min(len, needed);
    const slice = await readSliceAsBytes(chunk, len - take, len);
    parts.unshift(slice);
    needed -= slice.byteLength;
  }

  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    combined.set(p, offset);
    offset += p.byteLength;
  }
  return combined;
}

/**
 * Bounded O(1)-memory collector that retains the trailing N bytes of a stream.
 */
export class TailRingCollector {
  private readonly maxBytes: number;
  private buffer: Uint8Array;

  constructor(maxBytes = ZIP_TAIL_SCAN_MAX_BYTES) {
    this.maxBytes = maxBytes;
    this.buffer = new Uint8Array(0);
  }

  public push(chunk: Uint8Array): void {
    if (!chunk || chunk.byteLength === 0) return;
    if (chunk.byteLength >= this.maxBytes) {
      this.buffer = chunk.slice(chunk.byteLength - this.maxBytes);
      return;
    }
    const keepFromOld = Math.max(0, this.buffer.byteLength - (this.maxBytes - chunk.byteLength));
    const oldTail = this.buffer.subarray(keepFromOld);
    const next = new Uint8Array(oldTail.byteLength + chunk.byteLength);
    next.set(oldTail, 0);
    next.set(chunk, oldTail.byteLength);
    this.buffer = next;
  }

  public getTail(): Uint8Array {
    return this.buffer;
  }
}
