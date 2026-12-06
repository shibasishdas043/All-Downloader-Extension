// ============================================================
//  All-Downloader — General Helper Utilities
// ============================================================

export function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `dl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  return `dl_${Date.now()}_${Math.random().toString(36).slice(2, 10).padEnd(8, '0')}`;
}

export function calcPercent(received: number, total: number): number {
  if (!total || total <= 0 || !Number.isFinite(received) || received <= 0) return 0;
  if (received >= total) return 100;
  return Math.min(99, Math.floor((received / total) * 100));
}

export function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function safeCssEscape(str: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(str);
  }
  return String(str).replace(/["\\\]\[]/g, '\\$&');
}

export function isValidUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function relativeTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return 'Unknown';
  const diff = Date.now() - timestamp;
  if (diff < 60_000)      return 'Just now';
  if (diff < 3_600_000)   return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < 86_400_000)  return `${Math.floor(diff / 3_600_000)} hr ago`;
  return new Date(timestamp).toLocaleDateString();
}
