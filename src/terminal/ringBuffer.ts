import type { PlotSample, StyledSpan } from './parser';

export type TerminalRowKind = 'rx' | 'tx' | 'tx_error' | 'boot' | 'marker' | 'system' | 'gap';
export type RowSeverity = 'info' | 'warn' | 'error';

export interface TerminalRow {
  id: number;
  seq: number;
  ts_ms: number;
  boot_id: number;
  kind: TerminalRowKind;
  rawText: string;
  spans: StyledSpan[];
  rawBytes?: Uint8Array;
  source?: string;
  clientName?: string;
  execId?: string;
  severity?: RowSeverity;
  meta?: Record<string, unknown> | null;
  softWrapped?: boolean;
  /** True while this row represents the live uncommitted partial line at the tail */
  partial?: boolean;
}

export type TerminalRowInput = Omit<TerminalRow, 'id'>;

export const DEFAULT_MAX_ROWS = 20_000;
export const DEFAULT_MAX_PLOT_SAMPLES = 1_000;
export const DEFAULT_MAX_PLOT_SERIES = 32;

/**
 * Fixed-capacity whole-row FIFO ring buffer with monotonic row IDs for
 * jitter-free scroll anchoring and O(1) append/index access.
 * Never slices mid-byte or mid-line on eviction.
 */
export class LineRingBuffer {
  private readonly capacity: number;
  private buf: (TerminalRow | undefined)[];
  private head = 0;
  private count = 0;
  private nextId = 1;
  private readonly marked = new Set<TerminalRow>();

  get markedRows(): ReadonlySet<TerminalRow> {
    return this.marked;
  }

  private store(slot: number, row?: TerminalRow): void {
    const old = this.buf[slot];
    if (old) this.marked.delete(old);
    this.buf[slot] = row;
    if (row && (row.kind !== 'rx' || row.severity === 'warn' || row.severity === 'error')) {
      this.marked.add(row);
    }
  }
  private evictedCount = 0;
  private _version = 0;
  private listeners = new Set<() => void>();

  constructor(maxRows = DEFAULT_MAX_ROWS) {
    this.capacity = Math.max(1, Math.floor(maxRows));
    this.buf = new Array<TerminalRow | undefined>(this.capacity);
  }

  get maxRows(): number {
    return this.capacity;
  }

  get length(): number {
    return this.count;
  }

  get totalEvicted(): number {
    return this.evictedCount;
  }

  get version(): number {
    return this._version;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  push(input: TerminalRowInput): TerminalRow {
    const row: TerminalRow = {
      ...input,
      id: this.nextId++,
    };
    if (this.count === this.capacity) {
      this.store(this.head, row);
      this.head = (this.head + 1) % this.capacity;
      this.evictedCount++;
    } else {
      const slot = (this.head + this.count) % this.capacity;
      this.store(slot, row);
      this.count++;
    }
    this._version++;
    return row;
  }

  /**
   * Updates the trailing live partial RX row in place (preserving its row.id),
   * or pushes a new partial row if the tail is not partial.
   */
  upsertPartial(input: TerminalRowInput): TerminalRow {
    const tailIndex = this.count - 1;
    if (tailIndex >= 0) {
      const slot = (this.head + tailIndex) % this.capacity;
      const existing = this.buf[slot];
      if (existing && existing.partial) {
        const updated: TerminalRow = {
          ...input,
          id: existing.id,
          partial: true,
        };
        this.store(slot, updated);
        this._version++;
        return updated;
      }
    }
    return this.push({ ...input, partial: true });
  }

  /**
   * Finalizes the trailing live partial row in place (preserving its row.id)
   * or appends a new committed row if there is no active partial row.
   */
  commitPartial(input: TerminalRowInput): TerminalRow {
    const tailIndex = this.count - 1;
    if (tailIndex >= 0) {
      const slot = (this.head + tailIndex) % this.capacity;
      const existing = this.buf[slot];
      if (existing && existing.partial) {
        const committed: TerminalRow = {
          ...input,
          id: existing.id,
          partial: false,
        };
        this.store(slot, committed);
        this._version++;
        return committed;
      }
    }
    return this.push({ ...input, partial: false });
  }

  /**
   * Removes the trailing partial row if present (e.g. erased completely via CSI 2K).
   */
  removePartial(): boolean {
    if (this.count === 0) return false;
    const slot = (this.head + this.count - 1) % this.capacity;
    const existing = this.buf[slot];
    if (!existing || !existing.partial) return false;
    this.store(slot);
    this.count--;
    this._version++;
    return true;
  }

  get(index: number): TerminalRow | undefined {
    if (index < 0 || index >= this.count) return undefined;
    return this.buf[(this.head + index) % this.capacity];
  }

  first(): TerminalRow | undefined {
    return this.get(0);
  }

  last(): TerminalRow | undefined {
    return this.get(this.count - 1);
  }

  /**
   * O(log N) binary search for a row's current index by monotonic row.id.
   * Returns -1 if the row has been evicted or does not exist.
   */
  indexOfId(id: number): number {
    const guess = id - (this.first()?.id ?? 0);
    if (this.get(guess)?.id === id) return guess;
    // An erased partial row can leave a hole in the otherwise consecutive IDs.
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const row = this.buf[(this.head + mid) % this.capacity]!;
      if (row.id === id) return mid;
      if (row.id < id) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  getById(id: number): TerminalRow | undefined {
    const idx = this.indexOfId(id);
    return idx >= 0 ? this.get(idx) : undefined;
  }

  slice(start = 0, end = this.count): TerminalRow[] {
    const s = Math.max(0, Math.min(this.count, start));
    const e = Math.max(s, Math.min(this.count, end));
    const out = new Array<TerminalRow>(e - s);
    for (let i = s; i < e; i++) {
      out[i - s] = this.buf[(this.head + i) % this.capacity]!;
    }
    return out;
  }

  toArray(): TerminalRow[] {
    return this.slice(0, this.count);
  }

  clear(): void {
    if (this.count === 0) return;
    this.buf = new Array<TerminalRow | undefined>(this.capacity);
    this.marked.clear();
    this.head = 0;
    this.count = 0;
    this._version++;
  }

  *[Symbol.iterator](): IterableIterator<TerminalRow> {
    for (let i = 0; i < this.count; i++) {
      yield this.buf[(this.head + i) % this.capacity]!;
    }
  }
}

export interface PlotPoint {
  ts_ms: number;
  value: number;
}

export interface PlotSeriesStats {
  count: number;
  min: number;
  max: number;
  mean: number;
  last: number;
}

export interface PlotSeriesSnapshot {
  name: string;
  points: PlotPoint[];
  stats: PlotSeriesStats;
}

class SingleSeriesRing {
  private readonly capacity: number;
  private buf: (PlotPoint | undefined)[];
  private head = 0;
  private count = 0;
  private sum = 0;
  private min = Infinity;
  private max = -Infinity;
  private last = 0;
  private evictionsSinceRecompute = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.buf = new Array<PlotPoint | undefined>(capacity);
  }

  push(ts_ms: number, value: number): void {
    const point: PlotPoint = { ts_ms, value };
    this.last = value;

    if (this.count === this.capacity) {
      const evicted = this.buf[this.head]!;
      this.buf[this.head] = point;
      this.head = (this.head + 1) % this.capacity;
      this.sum += value - evicted.value;
      this.evictionsSinceRecompute++;

      if (value < this.min) this.min = value;
      if (value > this.max) this.max = value;

      if (
        evicted.value === this.min ||
        evicted.value === this.max ||
        this.evictionsSinceRecompute >= 256
      ) {
        this.recomputeStats();
      }
    } else {
      const slot = (this.head + this.count) % this.capacity;
      this.buf[slot] = point;
      this.count++;
      this.sum += value;
      if (value < this.min) this.min = value;
      if (value > this.max) this.max = value;
    }
  }

  private recomputeStats(): void {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (let i = 0; i < this.count; i++) {
      const v = this.buf[(this.head + i) % this.capacity]!.value;
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    this.min = min;
    this.max = max;
    this.sum = sum;
    this.evictionsSinceRecompute = 0;
  }

  getStats(): PlotSeriesStats {
    if (this.count === 0) {
      return { count: 0, min: 0, max: 0, mean: 0, last: 0 };
    }
    return {
      count: this.count,
      min: this.min,
      max: this.max,
      mean: this.sum / this.count,
      last: this.last,
    };
  }

  toPoints(): PlotPoint[] {
    const out = new Array<PlotPoint>(this.count);
    for (let i = 0; i < this.count; i++) {
      out[i] = this.buf[(this.head + i) % this.capacity]!;
    }
    return out;
  }
}

/**
 * Multi-channel ring buffer storing up to maxSamples (default 1,000) numeric
 * samples per series with exact live min/max/mean/last statistics.
 */
export class PlotSeriesBuffer {
  private readonly maxSamples: number;
  private readonly maxSeries: number;
  private series = new Map<string, SingleSeriesRing>();
  private _version = 0;

  constructor(maxSamples = DEFAULT_MAX_PLOT_SAMPLES, maxSeries = DEFAULT_MAX_PLOT_SERIES) {
    this.maxSamples = Math.max(1, Math.floor(maxSamples));
    this.maxSeries = Math.max(1, Math.floor(maxSeries));
  }

  get version(): number {
    return this._version;
  }

  get seriesCount(): number {
    return this.series.size;
  }

  hasData(): boolean {
    return this.series.size > 0;
  }

  pushSample(sample: PlotSample): boolean {
    let pushed = false;
    for (const [name, value] of Object.entries(sample.values)) {
      if (!name || !Number.isFinite(value)) continue;
      let ring = this.series.get(name);
      if (!ring) {
        if (this.series.size >= this.maxSeries) continue;
        ring = new SingleSeriesRing(this.maxSamples);
        this.series.set(name, ring);
      }
      ring.push(sample.ts_ms, value);
      pushed = true;
    }
    if (pushed) this._version++;
    return pushed;
  }

  getSeriesNames(): string[] {
    return Array.from(this.series.keys());
  }

  getStats(name: string): PlotSeriesStats | undefined {
    return this.series.get(name)?.getStats();
  }

  getSeries(name: string): PlotSeriesSnapshot | undefined {
    const ring = this.series.get(name);
    if (!ring) return undefined;
    return {
      name,
      points: ring.toPoints(),
      stats: ring.getStats(),
    };
  }

  getAllSeries(): PlotSeriesSnapshot[] {
    const out: PlotSeriesSnapshot[] = [];
    for (const [name, ring] of this.series) {
      out.push({
        name,
        points: ring.toPoints(),
        stats: ring.getStats(),
      });
    }
    return out;
  }

  clear(): void {
    if (this.series.size === 0) return;
    this.series.clear();
    this._version++;
  }
}
