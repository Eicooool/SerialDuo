import { useSyncExternalStore } from 'react';
import type { ErrorCode } from '../bridge';
import { formatError } from '../ui/errors';
import type { Text } from '../ui/i18n';

export type NoticeLevel = 'info' | 'warn' | 'error' | 'success';

export interface NoticeItem {
  id: string;
  code?: ErrorCode | string;
  port?: string;
  level: NoticeLevel;
  title: string;
  detail?: string;
  raw?: string;
  ts_ms: number;
  last_ts_ms: number;
  count: number;
  read: boolean;
  toastVisible: boolean;
  paused: boolean;
}

export interface PushNoticeInput {
  code?: ErrorCode | string;
  port?: string;
  level?: NoticeLevel;
  title: string;
  detail?: string;
  raw?: string;
  now?: number;
  /** Record in the drawer without interrupting the terminal when false. */
  toast?: boolean;
  /** Milliseconds before hiding toast automatically (0 disables auto-hide). */
  autoHideMs?: number;
}

export interface NoticeState {
  items: NoticeItem[];
  toasts: NoticeItem[];
  unreadCount: number;
  mutedUntil: number;
}

const DEDUPE_WINDOW_MS = 5_000;
const MAX_HISTORY_ITEMS = 200;

function defaultAutoHideMs(level: NoticeLevel): number {
  if (level === 'error') return 8_000;
  if (level === 'warn') return 6_500;
  return 5_000;
}

function dedupeKey(code: string | undefined, port: string | undefined, title: string): string {
  return `${code ?? ''}|${port ?? ''}|${title}`;
}

export class NoticeStore {
  private state: NoticeState = { items: [], toasts: [], unreadCount: 0, mutedUntil: 0 };
  private listeners = new Set<() => void>();
  private muteTimer?: ReturnType<typeof setTimeout>;
  private resumedAt = 0;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private durations = new Map<string, number>();
  private seq = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): NoticeState => this.state;

  private commit(items: NoticeItem[], mutedUntil = this.state.mutedUntil): void {
    for (const dropped of items.slice(MAX_HISTORY_ITEMS)) {
      this.clearTimer(dropped.id);
      this.durations.delete(dropped.id);
    }
    const bounded = items.length > MAX_HISTORY_ITEMS ? items.slice(0, MAX_HISTORY_ITEMS) : items;
    const toasts = bounded.filter(item => item.toastVisible);
    let unreadCount = 0;
    for (const item of bounded) {
      if (!item.read) unreadCount += 1;
    }
    this.state = { items: bounded, toasts, unreadCount, mutedUntil };
    for (const listener of this.listeners) listener();
  }

  muteFor(ms: number): void {
    clearTimeout(this.muteTimer);
    if (ms <= 0) {
      this.resumedAt = Date.now();
      this.commit(this.state.items, 0);
      return;
    }
    this.muteTimer = setTimeout(() => this.muteFor(0), ms);
    const items = this.state.items.map(item => {
      if (!item.toastVisible) return item;
      this.clearTimer(item.id);
      this.durations.delete(item.id);
      return { ...item, toastVisible: false, paused: false };
    });
    this.commit(items, Date.now() + ms);
  }

  private clearTimer(id: string): void {
    const existing = this.timers.get(id);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(id);
    }
  }

  private scheduleAutoHide(id: string, delayMs: number): void {
    this.clearTimer(id);
    this.durations.set(id, delayMs);
    if (delayMs <= 0) return;
    const handle = setTimeout(() => {
      this.timers.delete(id);
      this.dismissToast(id);
    }, delayMs);
    const rawHandle: unknown = handle;
    if (rawHandle && typeof rawHandle === 'object' && 'unref' in rawHandle && typeof (rawHandle as { unref?: unknown }).unref === 'function') {
      (rawHandle as { unref: () => void }).unref();
    }
    this.timers.set(id, handle);
  }

  push(input: PushNoticeInput): string {
    const now = input.now ?? Date.now();
    const level: NoticeLevel = input.level ?? 'info';
    const key = dedupeKey(input.code, input.port, input.title);
    const autoHideMs = input.autoHideMs ?? defaultAutoHideMs(level);
    const toastVisible = input.toast !== false && !this.state.mutedUntil;

    const idx = this.state.items.findIndex(
      item =>
        item.level === level && dedupeKey(item.code, item.port, item.title) === key &&
        item.last_ts_ms >= this.resumedAt &&
        now - item.last_ts_ms <= (item.code?.startsWith('TRIGGER_') && !item.read ? 60_000 : DEDUPE_WINDOW_MS),
    );

    if (idx !== -1) {
      const existing = this.state.items[idx];
      const updated: NoticeItem = {
        ...existing,
        level,
        detail: input.detail ?? existing.detail,
        raw: input.raw ?? existing.raw,
        last_ts_ms: now,
        count: existing.count + 1,
        read: false,
      };
      const next = [updated, ...this.state.items.filter((_, i) => i !== idx)];
      this.commit(next);
      // Repeated hits update the count without restarting a timer or reopening a dismissed toast.
      return updated.id;
    }

    const id = `notice_${now.toString(36)}_${++this.seq}`;
    const item: NoticeItem = {
      id,
      code: input.code,
      port: input.port,
      level,
      title: input.title,
      detail: input.detail,
      raw: input.raw,
      ts_ms: now,
      last_ts_ms: now,
      count: 1,
      read: false,
      toastVisible,
      paused: false,
    };
    this.commit([item, ...this.state.items]);
    if (toastVisible) this.scheduleAutoHide(id, autoHideMs);
    return id;
  }

  pushError(err: unknown, t: Text, port?: string, now?: number): string {
    const formatted = formatError(err, t);
    return this.push({
      code: formatted.code,
      port,
      level: 'error',
      title: formatted.title,
      detail: formatted.detail,
      raw: formatted.raw,
      now,
    });
  }

  dismissToast(id: string): void {
    this.clearTimer(id);
    this.durations.delete(id);
    let changed = false;
    const next = this.state.items.map(item => {
      if (item.id === id && item.toastVisible) {
        changed = true;
        return { ...item, toastVisible: false, paused: false };
      }
      return item;
    });
    if (changed) this.commit(next);
  }

  pauseToast(id: string): void {
    this.clearTimer(id);
    let changed = false;
    const next = this.state.items.map(item => {
      if (item.id === id && item.toastVisible && !item.paused) {
        changed = true;
        return { ...item, paused: true };
      }
      return item;
    });
    if (changed) this.commit(next);
  }

  resumeToast(id: string): void {
    let target: NoticeItem | undefined;
    const next = this.state.items.map(item => {
      if (item.id === id && item.toastVisible && item.paused) {
        target = { ...item, paused: false };
        return target;
      }
      return item;
    });
    if (target) {
      this.commit(next);
      const delay = this.durations.get(id) ?? defaultAutoHideMs(target.level);
      this.scheduleAutoHide(id, delay);
    }
  }

  markRead(id: string): void {
    let changed = false;
    const next = this.state.items.map(item => {
      if (item.id === id && !item.read) {
        changed = true;
        return { ...item, read: true };
      }
      return item;
    });
    if (changed) this.commit(next);
  }

  markAllRead(): void {
    if (this.state.unreadCount === 0) return;
    this.commit(this.state.items.map(item => (item.read ? item : { ...item, read: true })));
  }

  remove(id: string): void {
    this.clearTimer(id);
    this.durations.delete(id);
    const next = this.state.items.filter(item => item.id !== id);
    if (next.length !== this.state.items.length) this.commit(next);
  }

  clearHistory(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.durations.clear();
    this.commit([]);
  }

  reset(): void {
    clearTimeout(this.muteTimer);
    this.resumedAt = 0;
    this.state = { ...this.state, mutedUntil: 0 };
    this.clearHistory();
  }
}

export function createNoticeStore(): NoticeStore {
  return new NoticeStore();
}

export const noticeStore = createNoticeStore();

export function useNoticeStore(): NoticeState;
export function useNoticeStore<T>(selector: (state: NoticeState) => T): T;
export function useNoticeStore<T = NoticeState>(selector?: (state: NoticeState) => T): T {
  return useSyncExternalStore(
    noticeStore.subscribe,
    () => (selector ? selector(noticeStore.getSnapshot()) : (noticeStore.getSnapshot() as unknown as T)),
    () => (selector ? selector(noticeStore.getSnapshot()) : (noticeStore.getSnapshot() as unknown as T)),
  );
}
