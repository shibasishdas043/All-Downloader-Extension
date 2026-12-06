// ============================================================
//  All-Downloader — Queue Manager (TypeScript)
//  Priority queue + concurrency limiter + scheduler
// ============================================================

import { keepAliveGuard } from './services/keep-alive.js';

export interface QueueManagerOptions {
  maxConcurrent?: number;
  onDequeue?: (downloadId: string) => void;
}

export interface QueueSnapshot {
  running: string[];
  queue: string[];
  maxConcurrent: number;
}

export class QueueManager {
  private maxConcurrent: number;
  private onDequeue?: (downloadId: string) => void;
  private running: Set<string>;
  private queue: string[];
  private scheduled: Map<string, number>;

  constructor({ maxConcurrent = 3, onDequeue }: QueueManagerOptions = {}) {
    this.maxConcurrent = maxConcurrent;
    this.onDequeue = onDequeue;
    this.running = new Set();
    this.queue = [];
    this.scheduled = new Map();
  }

  // ── Configuration ─────────────────────────────────────────

  setMaxConcurrent(n: number): void {
    const parsed = Number(n);
    this.maxConcurrent = Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : 3;
    this._flush();
  }

  // ── Queue Operations ───────────────────────────────────────

  /**
   * Enqueue a download. If slots are free, starts immediately.
   */
  enqueue(downloadId: string, scheduledAt: number | null = null): void {
    if (this.running.has(downloadId)) {
      return;
    }
    if (scheduledAt && scheduledAt > Date.now()) {
      const idx = this.queue.indexOf(downloadId);
      if (idx !== -1) this.queue.splice(idx, 1);
      // Deferred — register a chrome.alarms entry
      this._scheduleAlarm(downloadId, scheduledAt);
      return;
    }
    this._cancelAlarm(downloadId);
    if (!this.queue.includes(downloadId)) {
      this.queue.push(downloadId);
    }
    this._flush();
  }

  /**
   * Mark a download as started (running).
   */
  markRunning(downloadId: string): void {
    if (!this.running.has(downloadId)) {
      this.running.add(downloadId);
      keepAliveGuard.retain();
    }
    const idx = this.queue.indexOf(downloadId);
    if (idx !== -1) this.queue.splice(idx, 1);
  }

  /**
   * Mark a download as finished / paused / cancelled.
   * Frees a slot and triggers next in queue.
   */
  markDone(downloadId: string): void {
    if (this.running.has(downloadId)) {
      this.running.delete(downloadId);
      keepAliveGuard.release();
    }
    this._flush();
  }

  /**
   * Remove from queue (cancel queued-but-not-started).
   */
  remove(downloadId: string): void {
    if (this.running.has(downloadId)) {
      this.running.delete(downloadId);
      keepAliveGuard.release();
    }
    const idx = this.queue.indexOf(downloadId);
    if (idx !== -1) this.queue.splice(idx, 1);
    this._cancelAlarm(downloadId);
    this._flush();
  }

  /**
   * Move a download to the front of the queue (priority boost).
   */
  prioritize(downloadId: string): void {
    const idx = this.queue.indexOf(downloadId);
    if (idx > 0) {
      this.queue.splice(idx, 1);
      this.queue.unshift(downloadId);
    }
    this._flush();
  }

  /**
   * Move a download up or down in the queue sequence.
   */
  move(downloadId: string, direction: 'up' | 'down'): boolean {
    const idx = this.queue.indexOf(downloadId);
    if (idx === -1) return false;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx >= 0 && targetIdx < this.queue.length) {
      this.queue.splice(idx, 1);
      this.queue.splice(targetIdx, 0, downloadId);
      return true;
    }
    return false;
  }

  /**
   * Remove and return all items in the waiting queue.
   */
  clear(): string[] {
    const cleared = [...this.queue];
    this.queue = [];
    for (const scheduledId of Array.from(this.scheduled.keys())) {
      this._cancelAlarm(scheduledId);
    }
    return cleared;
  }

  // ── Introspection ──────────────────────────────────────────

  isRunning(downloadId: string): boolean {
    return this.running.has(downloadId);
  }

  isQueued(downloadId: string): boolean {
    return this.queue.includes(downloadId);
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  getRunningCount(): number {
    return this.running.size;
  }

  hasFreeSlot(): boolean {
    return this.running.size < this.maxConcurrent;
  }

  /** Full status snapshot for debugging / dashboard display */
  getStatus(): QueueSnapshot {
    return {
      running: [...this.running],
      queue: [...this.queue],
      maxConcurrent: this.maxConcurrent,
    };
  }

  // ── Scheduling (chrome.alarms) ─────────────────────────────

  private _scheduleAlarm(downloadId: string, atMs: number): void {
    const name = `adl_sched_${downloadId}`;
    if (typeof chrome !== 'undefined' && chrome.alarms) {
      chrome.alarms.create(name, { when: atMs });
    }
    this.scheduled.set(downloadId, atMs);
  }

  private _cancelAlarm(downloadId: string): void {
    const name = `adl_sched_${downloadId}`;
    if (typeof chrome !== 'undefined' && chrome.alarms) {
      chrome.alarms.clear(name);
    }
    this.scheduled.delete(downloadId);
  }

  handleAlarm(alarmName: string): void {
    if (!alarmName.startsWith('adl_sched_')) return;
    const downloadId = alarmName.replace('adl_sched_', '');
    this.scheduled.delete(downloadId);
    this.enqueue(downloadId, null);
  }

  // ── Internal flush ─────────────────────────────────────────

  private _flush(): void {
    while (this.queue.length > 0 && this.running.size < this.maxConcurrent) {
      const next = this.queue.shift();
      if (!next) break;
      if (!this.running.has(next)) {
        this.running.add(next);
        keepAliveGuard.retain();
      }
      if (typeof this.onDequeue === 'function') {
        this.onDequeue(next);
      }
    }
  }
}
