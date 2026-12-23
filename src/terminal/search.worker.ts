// Persistent Web Worker for searching terminal row rawText (never timestamps).
// Also exports executeSearch() for direct deterministic unit testing in Node.

export interface SearchRowInput {
  rowId: number;
  rawText: string;
}

export interface SearchRequest {
  type?: 'query';
  requestId: number;
  portKey?: string;
  rows?: readonly SearchRowInput[];
  query: string;
  regex: boolean;
  sensitive: boolean;
  currentIndex?: number;
  maxMatches?: number;
  filterOnly?: boolean;
}

export interface SearchSyncMessage {
  type: 'sync';
  portKey: string;
  reset?: boolean;
  rows: readonly SearchRowInput[];
  minRowId?: number;
}

export interface SearchClearMessage {
  type: 'clear';
  portKey: string;
}

export type WorkerMessage = SearchRequest | SearchSyncMessage | SearchClearMessage;

export interface SearchMatch {
  rowId: number;
  start: number;
  length: number;
}

export interface SearchResponse {
  requestId: number;
  matches: SearchMatch[];
  matchedRowIds?: number[];
  total: number;
  currentIndex: number;
  truncated: boolean;
  error?: string;
  timedOut?: boolean;
  cancelled?: boolean;
}

const DEFAULT_MAX_MATCHES = 50_000;
const cachedRowsByPort = new Map<string, SearchRowInput[]>();

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function applySyncMessage(msg: SearchSyncMessage): number {
  let list = msg.reset ? [] : (cachedRowsByPort.get(msg.portKey) ?? []);
  if (msg.minRowId !== undefined && list.length > 0) {
    let drop = 0;
    while (drop < list.length && list[drop].rowId < msg.minRowId) drop++;
    if (drop > 0) list = list.slice(drop);
  }
  if (msg.rows.length > 0) {
    // Replace trailing partial row in-place if ID matches, otherwise append.
    for (let i = 0; i < msg.rows.length; i++) {
      const incoming = msg.rows[i];
      if (list.length > 0 && list[list.length - 1].rowId === incoming.rowId) {
        list[list.length - 1] = incoming;
      } else {
        list.push(incoming);
      }
    }
  }
  cachedRowsByPort.set(msg.portKey, list);
  return list.length;
}

export function clearCachedPort(portKey: string): void {
  cachedRowsByPort.delete(portKey);
}

export function executeSearch(request: SearchRequest): SearchResponse {
  const { requestId, query, regex, sensitive, currentIndex, filterOnly } = request;
  const rows = request.rows ?? (request.portKey ? cachedRowsByPort.get(request.portKey) ?? [] : []);
  const maxMatches = Math.max(1, request.maxMatches ?? DEFAULT_MAX_MATCHES);

  if (!query) {
    return {
      requestId,
      matches: [],
      matchedRowIds: [],
      total: 0,
      currentIndex: -1,
      truncated: false,
    };
  }

  let expression: RegExp;
  try {
    const source = regex ? query : escapeRegexLiteral(query);
    expression = new RegExp(source, sensitive ? 'g' : 'gi');
  } catch (err) {
    return {
      requestId,
      matches: [],
      matchedRowIds: [],
      total: 0,
      currentIndex: -1,
      truncated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const matches: SearchMatch[] = [];
  const matchedRowIds: number[] = [];
  let truncated = false;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const text = row.rawText;
    if (!text) continue;

    expression.lastIndex = 0;
    let rowMatched = false;
    let m: RegExpExecArray | null;
    while ((m = expression.exec(text)) !== null) {
      if (m[0].length === 0) {
        // Safely guard against infinite loops on zero-width regexes (e.g. ^, $, a*)
        expression.lastIndex++;
        if (expression.lastIndex > text.length) break;
        continue;
      }
      if (!rowMatched) {
        matchedRowIds.push(row.rowId);
        rowMatched = true;
      }
      if (filterOnly) break;
      matches.push({
        rowId: row.rowId,
        start: m.index,
        length: m[0].length,
      });
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  const total = filterOnly ? matchedRowIds.length : matches.length;
  let resolvedIndex = -1;
  if (!filterOnly && total > 0) {
    const desired = typeof currentIndex === 'number' && Number.isFinite(currentIndex) ? currentIndex : 0;
    resolvedIndex = ((Math.trunc(desired) % total) + total) % total;
  }

  return {
    requestId,
    matches,
    matchedRowIds,
    total,
    currentIndex: resolvedIndex,
    truncated,
  };
}

if (
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function'
) {
  self.onmessage = (event: MessageEvent<WorkerMessage>) => {
    const data = event.data;
    if (data.type === 'sync') {
      applySyncMessage(data);
      return;
    }
    if (data.type === 'clear') {
      clearCachedPort(data.portKey);
      return;
    }
    const response = executeSearch(data);
    self.postMessage(response);
  };
}
