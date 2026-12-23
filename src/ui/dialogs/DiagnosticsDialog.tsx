import { useCallback, useEffect, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  GitCompareArrows,
  HardDrive,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import {
  copyText,
  type BootDiffResponse,
  type CaptureEntry,
  type Encoding,
  type IncidentBundle,
  type IncidentSummary,
  type ReadCaptureResponse,
  type SearchCaptureResponse,
} from '../../bridge';
import { hubStore, useHubSelector } from '../../store/hubStore';
import { layoutStore, type DiagnosticsTab } from '../../store/layoutStore';
import { noticeStore } from '../../store/noticeStore';
import { Dialog } from '../Popup';
import { ENCODING_OPTIONS, SelectMenu } from '../SelectMenu';
import { useText } from '../i18n';
import { formatBytes } from '../ports';

export interface DiagnosticsDialogProps {
  port: string;
  initialTab: DiagnosticsTab;
  availablePorts: string[];
  onClose: () => void;
}

function formatDateTime(tsMs: number): string {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export default function DiagnosticsDialog({
  port: initialPort,
  initialTab,
  availablePorts,
  onClose,
}: DiagnosticsDialogProps) {
  const t = useText();
  const defaultEncoding = useHubSelector(s => s.settings.encoding);
  const serviceOnline = useHubSelector(s => s.serviceOnline);
  const currentBoot = useHubSelector(s => s.openPorts.get(initialPort)?.boot_id ?? 0);

  const [port, setPort] = useState(initialPort || availablePorts[0] || '');
  const [tab, setTab] = useState<DiagnosticsTab>(initialTab);

  // Tab 1: Incidents
  const [incidents, setIncidents] = useState<IncidentSummary[]>([]);
  const [selectedInc, setSelectedInc] = useState<IncidentBundle | null>(null);
  const [incLoading, setIncLoading] = useState(false);

  // Tab 2: Captures
  const [captures, setCaptures] = useState<CaptureEntry[]>([]);
  const [selectedCapId, setSelectedCapId] = useState<string>('');
  const [capPage, setCapPage] = useState<ReadCaptureResponse | null>(null);
  const [capEncoding, setCapEncoding] = useState<Encoding>(defaultEncoding);
  const [capStripAnsi, setCapStripAnsi] = useState(true);
  const [capQuery, setCapQuery] = useState('');
  const [capRegex, setCapRegex] = useState(false);
  const [capSearchRes, setCapSearchRes] = useState<SearchCaptureResponse | null>(null);
  const [capLoading, setCapLoading] = useState(false);
  const [pruneKeep, setPruneKeep] = useState(10);

  // Tab 3: Boot Diff
  const [bootA, setBootA] = useState<string>(() => (currentBoot > 1 ? String(currentBoot - 1) : '1'));
  const [bootB, setBootB] = useState<string>(() => (currentBoot > 0 ? String(currentBoot) : '2'));
  const [ignoreTs, setIgnoreTs] = useState(true);
  const [diffRes, setDiffRes] = useState<BootDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  const loadIncidents = useCallback(async (targetPort: string) => {
    if (!serviceOnline) return;
    setIncLoading(true);
    try {
      const res = await hubStore.listIncidents({ port: targetPort || undefined, limit: 100 });
      setIncidents(res.incidents);
      if (res.incidents[0]) {
        const detail = await hubStore.readIncident(res.incidents[0].incident_id);
        setSelectedInc(detail);
      } else {
        setSelectedInc(null);
      }
    } catch {
      setIncidents([]);
      setSelectedInc(null);
    } finally {
      setIncLoading(false);
    }
  }, [serviceOnline]);

  const loadCapturePage = useCallback(
    async (targetPort: string, captureId: string, offset = 0) => {
      if (!targetPort || !captureId || !serviceOnline) return;
      setCapLoading(true);
      try {
        const res = await hubStore.readCapture({
          port: targetPort,
          capture_id: captureId,
          offset_bytes: offset,
          max_bytes: 16384,
          encoding: capEncoding,
          strip_ansi: capStripAnsi,
        });
        setCapPage(res);
      } catch {
        setCapPage(null);
      } finally {
        setCapLoading(false);
      }
    },
    [serviceOnline, capEncoding, capStripAnsi],
  );

  const loadCaptures = useCallback(async (targetPort: string, preferId?: string) => {
    if (!targetPort || !serviceOnline) return;
    setCapLoading(true);
    try {
      const res = await hubStore.listCaptures(targetPort);
      setCaptures(res.captures);
      const nextId = (preferId && res.captures.some(c => c.capture_id === preferId))
        ? preferId
        : (res.captures[0]?.capture_id ?? '');
      setSelectedCapId(nextId);
      setCapSearchRes(null);
      if (nextId) await loadCapturePage(targetPort, nextId, 0);
      else setCapPage(null);
    } catch {
      setCaptures([]);
      setSelectedCapId('');
      setCapPage(null);
    } finally {
      setCapLoading(false);
    }
  }, [serviceOnline, loadCapturePage]);

  const runBootDiff = useCallback(async () => {
    if (!port || !serviceOnline) return;
    setDiffLoading(true);
    try {
      const res = await hubStore.diffBoots({
        port,
        boot_a: bootA ? Number(bootA) : undefined,
        boot_b: bootB ? Number(bootB) : undefined,
        ignore_timestamps: ignoreTs,
        max_diffs: 120,
        encoding: capEncoding,
      });
      setDiffRes(res);
    } catch {
      setDiffRes(null);
    } finally {
      setDiffLoading(false);
    }
  }, [port, serviceOnline, bootA, bootB, ignoreTs, capEncoding]);

  useEffect(() => {
    if (tab === 'incidents') void loadIncidents(port);
    if (tab === 'captures') void loadCaptures(port, selectedCapId || undefined);
    if (tab === 'diff') void runBootDiff();
  }, [tab, port]);

  useEffect(() => {
    if (tab === 'captures' && selectedCapId) {
      void loadCapturePage(port, selectedCapId, capPage?.offset_bytes ?? 0);
    }
  }, [capEncoding, capStripAnsi]);

  async function handleSelectIncident(id: string) {
    try {
      const detail = await hubStore.readIncident(id);
      setSelectedInc(detail);
    } catch {
      // hubStore notifies
    }
  }

  async function handleDeleteIncident(inc: IncidentSummary) {
    try {
      await hubStore.deleteIncident(inc.port, inc.incident_id);
      noticeStore.push({
        level: 'info',
        port: inc.port,
        title: t(`已删除故障现场「${inc.label}」`, `Deleted incident "${inc.label}"`),
      });
      await loadIncidents(port);
    } catch {
      // hubStore notifies (e.g. older 2.3.0 daemon returning INVALID_PARAMS)
    }
  }

  async function handleSearchCapture() {
    if (!port || !selectedCapId || !capQuery.trim()) return;
    setCapLoading(true);
    try {
      const res = await hubStore.searchCapture({
        port,
        capture_id: selectedCapId,
        keyword: capQuery.trim(),
        regex: capRegex,
        context_lines: 2,
        limit: 50,
        encoding: capEncoding,
        strip_ansi: capStripAnsi,
      });
      setCapSearchRes(res);
    } catch {
      setCapSearchRes(null);
    } finally {
      setCapLoading(false);
    }
  }

  async function handlePruneCaptures() {
    if (!port) return;
    try {
      const res = await hubStore.pruneCaptures({ port, keep: pruneKeep });
      noticeStore.push({
        level: 'info',
        port,
        title: t(`已清理 ${res.removed.length} 个旧采集文件`, `Pruned ${res.removed.length} old capture(s)`),
      });
      await loadCaptures(port);
    } catch {
      // hubStore notifies
    }
  }

  function switchTab(next: DiagnosticsTab) {
    setTab(next);
    layoutStore.setDiagnosticsTab(next);
  }

  return (
    <Dialog
      title={t('诊断中心 · 现场 / 采集 / 启动对比', 'Diagnostics · Incidents / Captures / Boot Diff')}
      className="wide-dialog diagnostics-dialog"
      onClose={onClose}
    >
      <div className="diag-topbar">
        <div className="diag-tabs" role="tablist" aria-label={t('诊断模块', 'Diagnostics tabs')}>
          <button
            type="button"
            role="tab"
            id="diag-tab-incidents"
            aria-selected={tab === 'incidents'}
            aria-controls="diag-panel"
            onClick={() => switchTab('incidents')}
          >
            <FileText size={14} aria-hidden="true" />
            <span>{t('故障现场', 'Incidents')}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="diag-tab-captures"
            aria-selected={tab === 'captures'}
            aria-controls="diag-panel"
            onClick={() => switchTab('captures')}
          >
            <HardDrive size={14} aria-hidden="true" />
            <span>{t('大输出采集', 'Captures')}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="diag-tab-diff"
            aria-selected={tab === 'diff'}
            aria-controls="diag-panel"
            onClick={() => switchTab('diff')}
          >
            <GitCompareArrows size={14} aria-hidden="true" />
            <span>{t('启动对比', 'Boot Diff')}</span>
          </button>
        </div>

        <div className="diag-port-ops">
          <SelectMenu
            aria-label={t('选择目标串口', 'Select target port')}
            value={port}
            options={[
              ...(tab === 'incidents' ? [{ value: '', label: t('全部串口', 'All ports') }] : []),
              ...Array.from(new Set([port, ...availablePorts].filter(Boolean)), p => ({ value: p, label: p })),
            ]}
            onChange={next => {
              setPort(next);
              layoutStore.setDiagnosticsPort(next);
            }}
          />
          <button
            type="button"
            className="pop-mini-btn"
            onClick={() => {
              if (tab === 'incidents') void loadIncidents(port);
              else if (tab === 'captures') void loadCaptures(port, selectedCapId || undefined);
              else void runBootDiff();
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{t('刷新', 'Refresh')}</span>
          </button>
        </div>
      </div>

      <div id="diag-panel" className="diag-body" role="tabpanel" aria-labelledby={`diag-tab-${tab}`}>
        {tab === 'incidents' && (
          <div className="diag-split">
            <div className="diag-list">
              {incLoading ? (
                <p className="diag-empty">{t('加载中…', 'Loading…')}</p>
              ) : incidents.length === 0 ? (
                <p className="diag-empty">{t('暂无故障现场记录', 'No incidents found')}</p>
              ) : (
                incidents.map(inc => (
                  <button
                    key={inc.incident_id}
                    type="button"
                    className={`diag-item${selectedInc?.incident_id === inc.incident_id ? ' is-active' : ''}`}
                    onClick={() => void handleSelectIncident(inc.incident_id)}
                  >
                    <div className="diag-item-top">
                      <strong>{inc.label}</strong>
                      <span className="diag-sev" data-sev={inc.severity}>{inc.severity}</span>
                    </div>
                    <small>
                      {inc.port} · {formatDateTime(inc.created_at_ms)}
                    </small>
                  </button>
                ))
              )}
            </div>
            <div className="diag-detail">
              {selectedInc ? (
                <>
                  <div className="diag-detail-head">
                    <div>
                      <strong>{selectedInc.label}</strong>
                      <code className="diag-uri">{selectedInc.uri}</code>
                    </div>
                    <div className="diag-detail-ops">
                      <button
                        type="button"
                        className="pop-mini-btn"
                        onClick={() => void copyText(selectedInc.uri).then(() => noticeStore.push({ level: 'success', title: t('已复制 MCP URI', 'Copied MCP URI') }))}
                      >
                        <Copy size={12} aria-hidden="true" />
                        <span>URI</span>
                      </button>
                      <button
                        type="button"
                        className="pop-mini-btn"
                        onClick={() => void copyText(selectedInc.markdown).then(() => noticeStore.push({ level: 'success', title: t('已复制 Markdown', 'Copied Markdown') }))}
                      >
                        <Copy size={12} aria-hidden="true" />
                        <span>MD</span>
                      </button>
                      <button
                        type="button"
                        className="pop-mini-btn danger"
                        onClick={() => void handleDeleteIncident(selectedInc)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t('删除', 'Delete')}</span>
                      </button>
                    </div>
                  </div>
                  {selectedInc.related_captures.length > 0 && (
                    <div className="diag-related">
                      <span>{t('关联采集：', 'Related captures: ')}</span>
                      {selectedInc.related_captures.map(capId => (
                        <button
                          key={capId}
                          type="button"
                          className="pop-mini-btn"
                          onClick={() => {
                            setPort(selectedInc.port);
                            setSelectedCapId(capId);
                            switchTab('captures');
                            void loadCaptures(selectedInc.port, capId);
                          }}
                        >
                          {capId.slice(0, 15)}…
                        </button>
                      ))}
                    </div>
                  )}
                  <pre className="incident-markdown diag-pre">{selectedInc.markdown}</pre>
                </>
              ) : (
                <p className="diag-empty">{t('选择左侧一条故障现场以预览详情', 'Select an incident to inspect')}</p>
              )}
            </div>
          </div>
        )}

        {tab === 'captures' && (
          <div className="diag-split">
            <div className="diag-list">
              <div className="diag-prune-row">
                <label>
                  <span>{t('保留最近', 'Keep')}</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={pruneKeep}
                    onChange={e => setPruneKeep(Math.max(0, Number(e.currentTarget.value) || 0))}
                  />
                </label>
                <button type="button" className="pop-mini-btn danger" onClick={() => void handlePruneCaptures()}>
                  {t('清理旧采集', 'Prune')}
                </button>
              </div>
              {captures.length === 0 ? (
                <p className="diag-empty">{t('该串口暂无大输出采集文件', 'No captures for this port')}</p>
              ) : (
                captures.map(cap => (
                  <button
                    key={cap.capture_id}
                    type="button"
                    className={`diag-item${selectedCapId === cap.capture_id ? ' is-active' : ''}`}
                    onClick={() => {
                      setSelectedCapId(cap.capture_id);
                      setCapSearchRes(null);
                      void loadCapturePage(port, cap.capture_id, 0);
                    }}
                  >
                    <strong>{cap.capture_id.slice(0, 15)}</strong>
                    <small>{formatBytes(cap.total_bytes)} · {formatDateTime(cap.ts_ms)}</small>
                  </button>
                ))
              )}
            </div>
            <div className="diag-detail">
              {selectedCapId ? (
                <>
                  <form
                    className="diag-cap-toolbar"
                    onSubmit={e => {
                      e.preventDefault();
                      void handleSearchCapture();
                    }}
                  >
                    <input
                      placeholder={t('在当前采集中搜索关键词或正则…', 'Search inside capture…')}
                      value={capQuery}
                      onChange={e => setCapQuery(e.currentTarget.value)}
                    />
                    <button
                      type="button"
                      className="pop-mini-btn"
                      aria-pressed={capRegex}
                      onClick={() => setCapRegex(v => !v)}
                    >
                      .*
                    </button>
                    <button type="submit" className="pop-mini-btn" disabled={!capQuery.trim() || capLoading}>
                      <Search size={12} aria-hidden="true" />
                      <span>{t('搜索', 'Search')}</span>
                    </button>
                    <SelectMenu<Encoding>
                      aria-label={t('采集编码', 'Capture encoding')}
                      value={capEncoding}
                      options={ENCODING_OPTIONS}
                      onChange={setCapEncoding}
                    />
                    <button
                      type="button"
                      className="pop-mini-btn"
                      aria-pressed={capStripAnsi}
                      onClick={() => setCapStripAnsi(v => !v)}
                    >
                      {t('去 ANSI', 'Strip ANSI')}
                    </button>
                  </form>

                  {capSearchRes ? (
                    <div className="diag-search-results">
                      <div className="diag-detail-head">
                        <strong>
                          {t(
                            `命中 ${capSearchRes.total_matches} 处${capSearchRes.truncated ? '（已截断）' : ''}`,
                            `${capSearchRes.total_matches} match(es)${capSearchRes.truncated ? ' (truncated)' : ''}`,
                          )}
                        </strong>
                        <button type="button" className="pop-mini-btn" onClick={() => setCapSearchRes(null)}>
                          {t('返回原文分页', 'Back to page view')}
                        </button>
                      </div>
                      {capSearchRes.matches.map((m, i) => (
                        <button
                          key={`${m.line_number}-${i}`}
                          type="button"
                          className="diag-match-card"
                          onClick={() => {
                            setCapSearchRes(null);
                            void loadCapturePage(port, selectedCapId, m.byte_offset);
                          }}
                        >
                          <small>L{m.line_number} · offset {m.byte_offset}</small>
                          <code>{m.text}</code>
                        </button>
                      ))}
                    </div>
                  ) : capPage ? (
                    <>
                      <div className="diag-pager">
                        <span>
                          {formatBytes(capPage.offset_bytes)} – {formatBytes(capPage.next_offset_bytes)} / {formatBytes(capPage.total_bytes)}
                        </span>
                        <div className="diag-detail-ops">
                          <button
                            type="button"
                            className="pop-mini-btn"
                            disabled={capPage.offset_bytes <= 0 || capLoading}
                            onClick={() => void loadCapturePage(port, selectedCapId, Math.max(0, capPage.offset_bytes - 16384))}
                          >
                            <ChevronLeft size={13} aria-hidden="true" />
                            <span>{t('上一页', 'Prev')}</span>
                          </button>
                          <button
                            type="button"
                            className="pop-mini-btn"
                            disabled={!capPage.has_more || capLoading}
                            onClick={() => void loadCapturePage(port, selectedCapId, capPage.next_offset_bytes)}
                          >
                            <span>{t('下一页', 'Next')}</span>
                            <ChevronRight size={13} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="pop-mini-btn"
                            disabled={!capPage.has_more || capLoading}
                            onClick={() => void loadCapturePage(port, selectedCapId, Math.max(0, capPage.total_bytes - 16384))}
                          >
                            {t('末尾', 'Tail')}
                          </button>
                        </div>
                      </div>
                      <pre className="incident-markdown diag-pre">{capPage.text}</pre>
                    </>
                  ) : (
                    <p className="diag-empty">{t('加载中…', 'Loading…')}</p>
                  )}
                </>
              ) : (
                <p className="diag-empty">{t('选择左侧采集文件查看内容', 'Select a capture file')}</p>
              )}
            </div>
          </div>
        )}

        {tab === 'diff' && (
          <div className="diag-diff">
            <div className="diag-cap-toolbar">
              <label className="diag-inline-field">
                <span>Boot A</span>
                <input
                  type="number"
                  min={0}
                  value={bootA}
                  onChange={e => setBootA(e.currentTarget.value)}
                />
              </label>
              <label className="diag-inline-field">
                <span>Boot B</span>
                <input
                  type="number"
                  min={0}
                  value={bootB}
                  onChange={e => setBootB(e.currentTarget.value)}
                />
              </label>
              <label className="diag-inline-check">
                <input
                  type="checkbox"
                  checked={ignoreTs}
                  onChange={e => setIgnoreTs(e.currentTarget.checked)}
                />
                <span>{t('忽略内核时间戳', 'Ignore timestamps')}</span>
              </label>
              <button
                type="button"
                className="pop-btn accent"
                disabled={diffLoading || !port}
                onClick={() => void runBootDiff()}
              >
                {diffLoading ? t('对比中…', 'Comparing…') : t('执行对比', 'Compare')}
              </button>
              {diffRes && (
                <button
                  type="button"
                  className="pop-mini-btn"
                  onClick={() => {
                    const md = [
                      `# Boot Diff (${diffRes.port}: #${diffRes.boot_a} -> #${diffRes.boot_b})`,
                      `Lines: ${diffRes.lines_a} -> ${diffRes.lines_b}`,
                      '',
                      '## New Errors',
                      ...diffRes.new_errors.map(e => `- ${e}`),
                      '',
                      '## Diffs',
                      ...diffRes.diffs.map(d => `${d.kind === 'added' ? '+' : '-'} ${d.text}`),
                    ].join('\n');
                    void copyText(md).then(() =>
                      noticeStore.push({ level: 'success', title: t('已复制差异报告', 'Copied diff report') }),
                    );
                  }}
                >
                  <Copy size={12} aria-hidden="true" />
                  <span>{t('复制报告', 'Copy')}</span>
                </button>
              )}
            </div>

            {diffRes && (
              <div className="diag-diff-content">
                <div className="diag-diff-meta">
                  <span>
                    Boot #{diffRes.boot_a} ({diffRes.lines_a} {t('行', 'lines')}) → Boot #{diffRes.boot_b} ({diffRes.lines_b} {t('行', 'lines')})
                    {diffRes.truncated ? t(' · 结果已截断', ' · truncated') : ''}
                  </span>
                  {diffRes.new_errors.length > 0 && (
                    <span className="diag-sev" data-sev="error">
                      {t(`新增错误 ${diffRes.new_errors.length} 条`, `${diffRes.new_errors.length} new errors`)}
                    </span>
                  )}
                </div>
                {diffRes.new_errors.length > 0 && (
                  <div className="diag-diff-errors">
                    <strong>{t('新增错误摘要', 'New errors')}</strong>
                    {diffRes.new_errors.map((errLine, i) => (
                      <code key={i}>{errLine}</code>
                    ))}
                  </div>
                )}
                <div className="diag-diff-lines">
                  {diffRes.diffs.length === 0 ? (
                    <p className="diag-empty">{t('两个启动周期日志完全一致', 'No differences found between selected boots')}</p>
                  ) : (
                    diffRes.diffs.map((item, i) => (
                      <div key={i} className="diag-diff-line" data-kind={item.kind}>
                        <b>{item.kind === 'added' ? '+' : '-'}</b>
                        <span>{item.text}</span>
                        {item.count && item.count > 1 && <small>×{item.count}</small>}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <footer>
        <span style={{ flex: 1 }} />
        <button type="button" onClick={onClose}>
          {t('关闭', 'Close')}
        </button>
      </footer>
    </Dialog>
  );
}
