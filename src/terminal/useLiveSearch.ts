import { useEffect, useMemo, useRef, useState } from 'react';
import type { GlobalSettings } from '../bridge';
import type { PortViewState } from '../store/sessionPool';
import { hiddenAiMarker } from './aiNotes';
import type { LineRingBuffer, TerminalRow } from './ringBuffer';
import { getSearchClient, type SearchMatch } from './searchClient';

export interface LiveSearchState {
  searchMatches: SearchMatch[];
  setSearchMatches: React.Dispatch<React.SetStateAction<SearchMatch[]>>;
  activeMatchIdx: number;
  setActiveMatchIdx: React.Dispatch<React.SetStateAction<number>>;
  searchStatus: string;
  setSearchStatus: React.Dispatch<React.SetStateAction<string>>;
  filterMatchedIds: ReadonlySet<number> | null;
  filterInvalid: boolean;
  resetSearch: () => void;
}

/**
 * Keeps the persistent SearchWorker incrementally synced per port/ring buffer
 * and offloads BOTH live search AND live filter regex evaluation off the main thread
 * so pathological regexes hit the 1200ms ReDoS circuit breaker instead of freezing the UI.
 */
export function useLiveSearch(
  port: string,
  ring: LineRingBuffer,
  view: PortViewState,
  renderTick: number,
  settings: GlobalSettings,
  showAnnotations: boolean,
  t: (zh: string, en: string) => string,
): LiveSearchState {
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = useState(-1);
  const [searchStatus, setSearchStatus] = useState('');
  const [filterMatchedIds, setFilterMatchedIds] = useState<ReadonlySet<number> | null>(null);
  const [filterInvalid, setFilterInvalid] = useState(false);

  const syncedRef = useRef<{
    port: string;
    lastId: number;
    lastLen: number;
    lastEvicted: number;
    showTx: boolean;
    hideAiKey: string;
    hasSync: boolean;
  }>({
    port: '',
    lastId: 0,
    lastLen: 0,
    lastEvicted: 0,
    showTx: true,
    hideAiKey: '',
    hasSync: false,
  });

  const hideAiKey = `${showAnnotations ? 1 : 0}:${settings.ai_findings ? 1 : 0}:${settings.ai_annotations ? 1 : 0}`;
  const runIdRef = useRef(0);
  const searchActive = view.surface === 'unified' && !view.tuiActive && view.searchOpen && Boolean(view.query);
  const filterActive = view.surface === 'unified' && !view.tuiActive && view.filter && Boolean(view.query);
  const portKey = port ? `live:${port}` : '';

  const resetSearch = useMemo(
    () => () => {
      setSearchMatches([]);
      setActiveMatchIdx(-1);
      setSearchStatus('');
      setFilterMatchedIds(null);
      setFilterInvalid(false);
    },
    [],
  );

  // Clean up worker cache on port change or clear
  useEffect(() => {
    syncedRef.current.hasSync = false;
    resetSearch();
    return () => {
      if (portKey) getSearchClient().clearPort(portKey);
    };
  }, [portKey, resetSearch]);

  useEffect(() => {
    void renderTick;
    if (!portKey || (!searchActive && !filterActive)) {
      if (!searchActive) {
        setSearchMatches(prev => (prev.length ? [] : prev));
        setActiveMatchIdx(-1);
        setSearchStatus('');
      }
      if (!filterActive) {
        setFilterMatchedIds(prev => (prev ? null : prev));
        setFilterInvalid(false);
      }
      return;
    }

    const runId = ++runIdRef.current;
    const timer = window.setTimeout(() => {
      const client = getSearchClient();
      const s = syncedRef.current;

      // Determine whether we can send an incremental tail delta or need a full reset sync
      const needsReset =
        !s.hasSync ||
        s.port !== portKey ||
        s.showTx !== view.showTx ||
        s.hideAiKey !== hideAiKey ||
        ring.length < s.lastLen ||
        (s.hasSync && ring.length > 0 && ring.totalEvicted > s.lastEvicted + ring.length);

      let hasHiddenMarkers = false;
      if (!showAnnotations || !settings.ai_findings) {
        for (const row of ring.markedRows) {
          if (hiddenAiMarker(row, settings)) {
            hasHiddenMarkers = true;
            break;
          }
        }
      }

      const includeRow = (row: TerminalRow) => {
        if (!view.showTx && (row.kind === 'tx' || row.kind === 'tx_error')) return false;
        if (hasHiddenMarkers && hiddenAiMarker(row, settings)) return false;
        return true;
      };

      const minRowId = ring.first()?.id;
      const lastRow = ring.last();

      if (needsReset) {
        const allRows: { rowId: number; rawText: string }[] = [];
        for (const row of ring) {
          if (includeRow(row)) allRows.push({ rowId: row.id, rawText: row.rawText });
        }
        client.syncRows(portKey, allRows, true, minRowId);
      } else {
        const deltaRows: { rowId: number; rawText: string }[] = [];
        const startIdx = Math.max(0, ring.indexOfId(s.lastId));
        for (let i = startIdx; i < ring.length; i++) {
          const row = ring.get(i);
          if (row && includeRow(row)) deltaRows.push({ rowId: row.id, rawText: row.rawText });
        }
        client.syncRows(portKey, deltaRows, false, minRowId);
      }

      syncedRef.current = {
        port: portKey,
        lastId: lastRow?.id ?? 0,
        lastLen: ring.length,
        lastEvicted: ring.totalEvicted,
        showTx: view.showTx,
        hideAiKey,
        hasSync: true,
      };

      void client
        .search({
          portKey,
          query: view.query,
          regex: view.regex,
          sensitive: view.sensitive,
          currentIndex: 0,
        })
        .then(res => {
          if (runIdRef.current !== runId || res.cancelled) return;
          if (res.timedOut) {
            setSearchMatches([]);
            setActiveMatchIdx(-1);
            setFilterMatchedIds(null);
            setFilterInvalid(true);
            setSearchStatus(t('正则超时', 'Regex timed out'));
            return;
          }
          if (res.error) {
            setSearchMatches([]);
            setActiveMatchIdx(-1);
            setFilterMatchedIds(null);
            setFilterInvalid(true);
            setSearchStatus(t('正则有误', 'Invalid regex'));
            return;
          }
          setFilterInvalid(false);
          setSearchMatches(res.matches);
          if (filterActive) {
            setFilterMatchedIds(new Set(res.matchedRowIds ?? res.matches.map(m => m.rowId)));
          } else {
            setFilterMatchedIds(null);
          }
          if (res.total === 0) {
            setActiveMatchIdx(-1);
            setSearchStatus(t('无匹配', 'No match'));
          } else {
            setActiveMatchIdx(prev => (prev >= 0 && prev < res.total ? prev : res.currentIndex));
            setSearchStatus('');
          }
        });
    }, 60);

    return () => window.clearTimeout(timer);
  }, [
    portKey,
    ring,
    renderTick,
    searchActive,
    filterActive,
    view.query,
    view.regex,
    view.sensitive,
    view.showTx,
    hideAiKey,
    showAnnotations,
    settings,
    t,
  ]);

  return {
    searchMatches,
    setSearchMatches,
    activeMatchIdx,
    setActiveMatchIdx,
    searchStatus,
    setSearchStatus,
    filterMatchedIds,
    filterInvalid,
    resetSearch,
  };
}
