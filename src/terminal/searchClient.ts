import type {
  SearchMatch,
  SearchRequest,
  SearchResponse,
  SearchRowInput,
  WorkerMessage,
} from './search.worker';

export type { SearchMatch, SearchRequest, SearchResponse, SearchRowInput, WorkerMessage };

export const SEARCH_TIMEOUT_MS = 1200;

export interface WorkerLike {
  onmessage: ((event: { data: SearchResponse }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  postMessage(message: WorkerMessage): void;
  terminate(): void;
}

export interface SearchClientOptions {
  timeoutMs?: number;
  workerFactory?: () => WorkerLike;
}

export interface SearchQueryInput {
  rows?: readonly SearchRowInput[];
  portKey?: string;
  query: string;
  regex?: boolean;
  sensitive?: boolean;
  currentIndex?: number;
  maxMatches?: number;
  filterOnly?: boolean;
}

interface PendingSearch {
  requestId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (response: SearchResponse) => void;
}

function defaultWorkerFactory(): WorkerLike {
  return new Worker(new URL('./search.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as WorkerLike;
}

export function stepMatchIndex(currentIndex: number, total: number, backwards = false): number {
  if (total <= 0) return -1;
  if (currentIndex < 0) return backwards ? total - 1 : 0;
  const next = currentIndex + (backwards ? -1 : 1);
  return ((next % total) + total) % total;
}

/**
 * Persistent singleton Web Worker manager for terminal search [F5].
 * Reuses a single Worker across all searches; only terminates and lazily respawns
 * when a pathological regex exceeds the 1200ms ReDoS timeout or crashes the worker.
 */
export class SearchClient {
  private readonly timeoutMs: number;
  private readonly workerFactory: () => WorkerLike;
  private worker: WorkerLike | null = null;
  private nextRequestId = 1;
  private pending: PendingSearch | null = null;
  private _spawnCount = 0;

  constructor(options: SearchClientOptions = {}) {
    this.timeoutMs = Math.max(10, options.timeoutMs ?? SEARCH_TIMEOUT_MS);
    this.workerFactory = options.workerFactory ?? defaultWorkerFactory;
  }

  get spawnCount(): number {
    return this._spawnCount;
  }

  get isWorkerAlive(): boolean {
    return this.worker !== null;
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const worker = this.workerFactory();
    this._spawnCount++;
    worker.onmessage = (event: { data: SearchResponse }) => {
      const response = event.data;
      if (!this.pending || response.requestId !== this.pending.requestId) return;
      const current = this.pending;
      this.pending = null;
      clearTimeout(current.timer);
      current.resolve(response);
    };
    worker.onerror = (event: { message?: string }) => {
      const current = this.pending;
      this.pending = null;
      if (current) clearTimeout(current.timer);
      this.terminateWorker();
      if (current) {
        current.resolve({
          requestId: current.requestId,
          matches: [],
          total: 0,
          currentIndex: -1,
          truncated: false,
          error: event?.message || 'Search worker error',
        });
      }
    };
    this.worker = worker;
    return worker;
  }

  private terminateWorker(): void {
    if (!this.worker) return;
    const w = this.worker;
    this.worker = null;
    w.onmessage = null;
    w.onerror = null;
    try {
      w.terminate();
    } catch {
      // Ignore double-terminate errors from mock/browser workers
    }
  }

  cancel(): void {
    if (!this.pending) return;
    const current = this.pending;
    this.pending = null;
    clearTimeout(current.timer);
    current.resolve({
      requestId: current.requestId,
      matches: [],
      total: 0,
      currentIndex: -1,
      truncated: false,
      cancelled: true,
    });
  }

  syncRows(portKey: string, rows: readonly SearchRowInput[], reset = false, minRowId?: number): void {
    const worker = this.ensureWorker();
    worker.postMessage({ type: 'sync', portKey, reset, rows, minRowId });
  }

  clearPort(portKey: string): void {
    if (!this.worker) return;
    this.worker.postMessage({ type: 'clear', portKey });
  }

  search(input: SearchQueryInput): Promise<SearchResponse> {
    // Supersede any in-flight request without killing the persistent worker.
    this.cancel();

    const requestId = this.nextRequestId++;
    if (!input.query) {
      return Promise.resolve({
        requestId,
        matches: [],
        matchedRowIds: [],
        total: 0,
        currentIndex: -1,
        truncated: false,
      });
    }

    const worker = this.ensureWorker();
    const request: SearchRequest = {
      type: 'query',
      requestId,
      ...(input.portKey ? { portKey: input.portKey } : {}),
      ...(input.rows ? { rows: input.rows } : {}),
      query: input.query,
      regex: Boolean(input.regex),
      sensitive: Boolean(input.sensitive),
      currentIndex: input.currentIndex,
      maxMatches: input.maxMatches,
      filterOnly: Boolean(input.filterOnly),
    };

    return new Promise<SearchResponse>(resolve => {
      const timer = setTimeout(() => {
        if (!this.pending || this.pending.requestId !== requestId) return;
        this.pending = null;
        // ReDoS circuit breaker: terminate hung worker so next search lazily respawns a clean one.
        this.terminateWorker();
        resolve({
          requestId,
          matches: [],
          total: 0,
          currentIndex: -1,
          truncated: false,
          timedOut: true,
          error: `Search timed out after ${this.timeoutMs}ms`,
        });
      }, this.timeoutMs);

      this.pending = { requestId, timer, resolve };
      worker.postMessage(request);
    });
  }

  dispose(): void {
    this.cancel();
    this.terminateWorker();
  }
}

let singletonClient: SearchClient | null = null;

export function getSearchClient(): SearchClient {
  if (!singletonClient) {
    singletonClient = new SearchClient();
  }
  return singletonClient;
}

export function resetSearchClientForTests(): void {
  singletonClient?.dispose();
  singletonClient = null;
}
