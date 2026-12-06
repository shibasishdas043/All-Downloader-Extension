// ============================================================
//  All-Downloader — Filename & Path Utilities
// ============================================================

export function getFilenameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1];
    if (!last) return 'download';
    try {
      return decodeURIComponent(last) || 'download';
    } catch {
      return last || 'download';
    }
  } catch {
    return 'download';
  }
}

export function getExtension(filename: string): string {
  if (!filename) return '';
  const base = filename.split(/[/\\]/).pop() || filename;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

export function truncateName(name: string, max = 32): string {
  if (!name || name.length <= max) return name;
  if (max <= 3) return name.slice(0, max);
  const ext = getExtension(name);
  const suffix = ext ? '.' + ext : '';
  if (suffix.length + 3 >= max) {
    return `${name.slice(0, max - 3)}...`;
  }
  const base = name.slice(0, name.length - suffix.length);
  const truncated = base.slice(0, Math.max(0, max - suffix.length - 3));
  return `${truncated}...${suffix}`;
}
