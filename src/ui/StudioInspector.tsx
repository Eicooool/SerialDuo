import { memo, useEffect, useLayoutEffect, useState } from 'react';
import { Bell, Copy, Play, Plug, RotateCcw, Sparkles, Unplug, Zap } from 'lucide-react';
import {
  canWrite,
  copyText,
  epoch,
  normalizeError,
  runSequence,
  type BootDiffResponse,
  type Device,
  type DeviceProfile,
  type IncidentSummary,
  type PermissionPolicy,
  type PortConfig,
  type PortSnapshot,
  type ResetPreset,
} from '../bridge';
import { hubStore, runHubAction, useHubSelector } from '../store/hubStore';
import { layoutStore, type InspectorTab } from '../store/layoutStore';
import { noticeStore } from '../store/noticeStore';
import { sessionPool } from '../store/sessionPool';
import { CommandDrawer } from '../terminal/CommandDrawer';
import { hiddenAiMarker } from '../terminal/aiNotes';
import type { LineRingBuffer, TerminalRow } from '../terminal/ringBuffer';
import { stamp } from '../terminal/stream';
import { dispatchLocateRow } from '../terminal/UnifiedTerminal';
import { BREAK_OPTIONS, RESET_PRESETS } from './HardwareMenu';
import { SelectMenu } from './SelectMenu';
import { useText } from './i18n';

export interface StudioInspectorProps {
  port: string;
  open: boolean;
  tab: InspectorTab;
  device?: Device;
  snapshot?: PortSnapshot;
  profile?: DeviceProfile | null;
  config: PortConfig;
  onTabChange: (tab: InspectorTab) => void;
  onConnect: (port: string) => void;
  onRequestDisconnect: (port: string) => void;
  onResume: (port: string) => void;
  onEditProfile: (port: string) => void;
  onOpenIncident: (port: string) => void;
}

const POLICIES: Array<{ id: PermissionPolicy; zh: string; en: string }> = [
  { id: 'read_only', zh: '只读观测', en: 'Read-only' },
  { id: 'approve_write', zh: '写入审批', en: 'Approve' },
  { id: 'shared', zh: '共享写入', en: 'Shared' },
  { id: 'exclusive', zh: '独占写入', en: 'Exclusive' },
];

const AlertTimeline = memo(function AlertTimeline({ port }: { port: string }) {
  const t = useText();
  const settings = useHubSelector(s => s.settings);
  const [selectedJumpId, setSelectedJumpId] = useState<number | null>(null);
  const [timelineItems, setItems] = useState<TerminalRow[]>([]);

  useLayoutEffect(() => {
    if (!port) return;
    let timer: number | undefined;
    const refresh = () => {
      timer = undefined;
      const ring = sessionPool.peek(port)?.ring as LineRingBuffer | undefined;
      const marked = Array.from(ring?.markedRows ?? []);
      const next: TerminalRow[] = [];
      for (let i = marked.length - 1; i >= 0 && next.length < 8; i--) {
        const row = marked[i];
        if (hiddenAiMarker(row, settings)) continue;
        if ((row.kind === 'marker' && row.meta?.ai_kind) || row.kind === 'tx_error' ||
            row.severity === 'warn' || row.severity === 'error') next.push(row);
      }
      setItems(prev => prev.length === next.length && next.every((row, i) => row === prev[i]) ? prev : next);
    };
    refresh();
    const unsubscribe = sessionPool.subscribeRender(port, () => {
      timer ??= window.setTimeout(refresh, 100);
    });
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [port, settings]);

  return (
    <div className="sd-card">
      <span className="sd-card-caption">{t('异常与批注', 'Alerts & Notes')}</span>
      {timelineItems.length === 0 ? (
        <span style={{ fontSize: 12.5, color: 'var(--text-disabled)' }}>
          {t('当前缓冲暂无告警、错误或 AI 批注', 'No alerts, errors, or AI notes yet')}
        </span>
      ) : (
        <div className="sd-jump-list">
          {timelineItems.map(item => (
            <button
              key={item.id}
              type="button"
              className={`sd-jump-row${selectedJumpId === item.id ? ' is-active' : ''}`}
              title={item.rawText || item.kind}
              onClick={() => {
                setSelectedJumpId(item.id);
                dispatchLocateRow(port, item.id);
              }}
            >
              {item.kind === 'marker' && item.meta?.ai_kind ? (
                <Sparkles size={12} style={{ color: 'var(--sd-indigo)', flex: 'none' }} aria-hidden="true" />
              ) : (
                <span
                  className="sd-tab-dot"
                  style={{ background: item.severity === 'error' || item.kind === 'tx_error' ? 'var(--status-danger)' : 'var(--status-warning)' }}
                  aria-hidden="true"
                />
              )}
              <span className="sd-jump-row-text">{item.rawText || item.kind}</span>
              <span className="sd-jump-time">{stamp(item.ts_ms).slice(0, 8)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
});

function DiagnosticCards({ port, snapshot, serviceOnline, onOpenIncident }:
  Pick<StudioInspectorProps, 'port' | 'snapshot' | 'onOpenIncident'> & { serviceOnline: boolean }) {
  const t = useText();
  const [diffSummary, setDiffSummary] = useState<BootDiffResponse | null>(null);
  const [latestIncident, setLatestIncident] = useState<IncidentSummary | null>(null);

  // Fetch compact Boot Diff & latest incident when Diagnostics tab is visible
  useEffect(() => {
    if (!port || !serviceOnline) return;
    let cancelled = false;
    void hubStore
      .listIncidents({ port, limit: 1 })
      .then(res => {
        if (!cancelled) setLatestIncident(res.incidents[0] ?? null);
      })
      .catch(() => {
        if (!cancelled) setLatestIncident(null);
      });

    if (snapshot && snapshot.boot_id >= 2) {
      void hubStore
        .diffBoots({ port, max_diffs: 20, ignore_timestamps: true })
        .then(res => {
          if (!cancelled) setDiffSummary(res);
        })
        .catch(() => {
          if (!cancelled) setDiffSummary(null);
        });
    } else {
      setDiffSummary(null);
    }
    return () => {
      cancelled = true;
    };
  }, [port, serviceOnline, snapshot?.boot_id]);

  return (
    <div className="sd-card-col" style={{ gap: 12 }}>
      <div className="sd-card">
        <span className="sd-card-caption">{t('启动对比', 'Boot Comparison')}</span>
        <div className="sd-card-row">
          <div className="sd-card-col">
            <span className="sd-card-title">
              {diffSummary
                ? `Boot #${diffSummary.boot_a} → Boot #${diffSummary.boot_b}`
                : snapshot && snapshot.boot_id >= 1
                  ? `Boot #${snapshot.boot_id}`
                  : t('暂无多周期启动', 'No boots yet')}
            </span>
            {diffSummary ? (
              diffSummary.new_errors.length > 0 ? (
                <span className="sd-badge-rose">
                  {t(`+${diffSummary.new_errors.length} 新增错误`, `+${diffSummary.new_errors.length} new errors`)}
                </span>
              ) : (
                <span className="sd-badge-ok">{t('无新增错误', 'No new errors')}</span>
              )
            ) : (
              <span style={{ fontSize: 12, color: 'var(--text-disabled)' }}>
                {t('重启两次后自动统计差异', 'Reboot once to compare')}
              </span>
            )}
          </div>
          <button
            type="button"
            className="sd-btn-blue"
            disabled={!port || !serviceOnline}
            onClick={() => layoutStore.openDiagnostics(port, 'diff')}
          >
            {t('查看差异', 'Diff')}
          </button>
        </div>
      </div>

      <AlertTimeline port={port} />

      <div className="sd-card">
        <div className="sd-card-head">
          <span className="sd-card-caption">{t('故障现场', 'Incident Bundle')}</span>
          <button
            type="button"
            className="sd-link-btn"
            disabled={!serviceOnline}
            onClick={() => layoutStore.openDiagnostics(port, 'incidents')}
          >
            {t('全部…', 'All…')}
          </button>
        </div>
        <div className="sd-card-title" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {latestIncident ? latestIncident.label : t('暂无已打包现场', 'No incident yet')}
        </div>
        <div className="sd-card-actions">
          <button
            type="button"
            className="sd-btn-soft"
            disabled={!latestIncident}
            onClick={() => {
              if (!latestIncident) return;
              void copyText(latestIncident.uri).then(() =>
                noticeStore.push({
                  level: 'success',
                  port,
                  title: t('已复制 MCP Resource URI', 'Copied MCP Resource URI'),
                  detail: latestIncident.uri,
                }),
              ).catch(err => noticeStore.pushError(normalizeError(err), t, port));
            }}
          >
            <Copy size={12} aria-hidden="true" />
            {t('复制 URI', 'Copy URI')}
          </button>
          <button
            type="button"
            className="sd-btn-soft"
            disabled={!port || !serviceOnline}
            onClick={() => onOpenIncident(port)}
          >
            {t('打包现场', 'Bundle')}
          </button>
        </div>
      </div>
    </div>
  );
}

function ResetControl({ port, preset, disabled, rtsAuto }: {
  port: string; preset: ResetPreset; disabled: boolean; rtsAuto: boolean;
}) {
  const t = useText();
  const [selected, setSelected] = useState(preset);
  return (
    <div className="sd-card-actions">
      <SelectMenu<ResetPreset>
        className="sd-inspector-select"
        aria-label={t('复位预设', 'Reset preset')}
        disabled={disabled || rtsAuto}
        value={selected}
        displayValue={selected === 'esp32_bootloader' ? t('ESP32 下载模式', 'ESP32 Bootloader') : undefined}
        onChange={setSelected}
        menuWidth={280}
        options={[
          { value: 'none', label: rtsAuto ? t('RTS 由硬件控制', 'RTS managed by hardware') : t('选择复位预设', 'Select reset preset') },
          ...RESET_PRESETS.map(p => ({ value: p.id, label: t(p.zh, p.en) })),
        ]}
      />
      <button
        type="button"
        className="sd-btn-blue"
        disabled={disabled || rtsAuto || selected === 'none'}
        title={rtsAuto ? t('硬件流控自动控制 RTS', 'Hardware flow control manages RTS automatically') : undefined}
        onClick={() => selected !== 'none' && runHubAction(hubStore.controlLines(port, { preset: selected }))}
      >
        <RotateCcw size={13} aria-hidden="true" />
        {t('复位', 'Reset')}
      </button>
    </div>
  );
}

export function StudioInspector({
  port,
  open,
  tab,
  device,
  snapshot,
  profile,
  config,
  onTabChange,
  onConnect,
  onRequestDisconnect,
  onResume,
  onEditProfile,
  onOpenIncident,
}: StudioInspectorProps) {
  const t = useText();
  const { serviceOnline, portBusy, mcpClients } = useHubSelector(s => ({
    serviceOnline: s.serviceOnline,
    portBusy: s.portBusy[port],
    mcpClients: s.mcpClients,
  }));

  const [suspendReason, setSuspendReason] = useState('flashing');
  const [breakMs, setBreakMs] = useState(250);
  const [runningSequences, setRunningSequences] = useState<string[]>([]);

  if (!open) return null;

  const busy = !serviceOnline || Boolean(portBusy);
  const connected = Boolean(snapshot?.connected && !snapshot.suspended);
  const suspended = Boolean(snapshot?.suspended);
  const writable = serviceOnline && canWrite(snapshot);
  const rtsAuto = config.flow_control === 'rtscts';
  const resetPreset = profile?.reset_preset ?? 'none';
  const expected = epoch(snapshot);
  const sessionId = `${port}:${expected}`;
  const seqBusy = runningSequences.includes(sessionId) ||
    snapshot?.active_executions.some(ex => ex.owner === 'gui' && ex.op === 'run_sequence');
  const canRun = writable && !busy && !seqBusy && !(rtsAuto && resetPreset !== 'none');

  const clientsMap = new Map<string, { id: string; role: string; name: string }>();
  if (snapshot) {
    for (const c of snapshot.clients) clientsMap.set(c.id, { id: c.id, role: c.role, name: c.name });
  }
  for (const m of mcpClients) {
    if (!clientsMap.has(m.id)) clientsMap.set(m.id, { id: m.id, role: m.role, name: m.name });
  }
  if (!clientsMap.has('gui')) clientsMap.set('gui', { id: 'gui', role: 'gui', name: t('本窗口 (GUI)', 'This window (GUI)') });
  if (snapshot?.write_lock && !clientsMap.has(snapshot.write_lock)) {
    const id = snapshot.write_lock;
    clientsMap.set(id, { id, role: id.split(':')[0], name: snapshot.write_lock_name || id });
  }
  const clients = [...clientsMap.values()];

  async function runUbootSequence() {
    if (!port || !expected || !canRun) return;
    setRunningSequences(prev => [...prev, sessionId]);
    try {
      const res = await runSequence({
        port,
        expected_epoch: expected,
        purpose: 'Interrupt U-Boot autoboot',
        expected_result: 'Reach U-Boot prompt',
        steps: [
          ...(resetPreset !== 'none'
            ? [{ op: 'control_lines' as const, preset: resetPreset }]
            : []),
          { op: 'wait_for' as const, pattern: 'Hit any key|autoboot|=>', regex: true, timeout_ms: 3500 },
          { op: 'send' as const, text: '', newline: '\r', repeat: 2, delay_ms: 120 },
        ],
      });
      noticeStore.push({
        level: res.completed ? 'success' : 'warn',
        port,
        title: res.completed
          ? t('U-Boot 抢中断序列执行完成', 'U-Boot sequence completed')
          : t(`序列提前结束（已完成 ${res.steps_run} 步）`, `Sequence stopped after ${res.steps_run} step(s)`),
      });
    } catch (err) {
      noticeStore.pushError(normalizeError(err), t, port);
    } finally {
      setRunningSequences(prev => prev.filter(id => id !== sessionId));
    }
  }

  return (
    <aside className="sd-inspector" aria-label={t('右侧上下文检视器', 'Contextual inspector')}>
      <div className="sd-segmented" role="tablist" aria-label={t('检视器标签', 'Inspector tabs')}>
        {([
          ['collab', t('协作', 'Collab')],
          ['hardware', t('硬件', 'HW')],
          ['diagnostics', t('诊断', 'Diag')],
          ['commands', t('序列', 'Seq')],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => onTabChange(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'diagnostics' && (
        <DiagnosticCards
          key={`${sessionId}:${snapshot?.boot_id}:${serviceOnline}`}
          port={port}
          snapshot={snapshot}
          serviceOnline={serviceOnline}
          onOpenIncident={onOpenIncident}
        />
      )}

      {tab === 'collab' && (
        <div className="sd-card-col" style={{ gap: 12 }}>
          <div className="sd-card">
            <span className="sd-card-caption">{t('写入权限策略', 'Write Permission Policy')}</span>
            <div className="sd-policy-grid">
              {POLICIES.map(item => {
                const active = snapshot?.permission_policy === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={active ? 'sd-btn-blue' : 'sd-btn-soft'}
                    disabled={!snapshot || busy}
                    onClick={() => runHubAction(hubStore.setPermissionPolicy(port, item.id))}
                  >
                    {t(item.zh, item.en)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="sd-card">
            <span className="sd-card-caption">{t('写锁与在线客户端', 'Write Lock & Clients')}</span>
            <div className="sd-jump-list">
              {clients.map(c => {
                const locked = snapshot?.write_lock === c.id;
                return (
                  <div key={c.id} className={`sd-jump-row${locked ? ' is-active' : ''}`} style={{ cursor: 'default' }}>
                    <span
                      className="sd-tab-dot"
                      style={{
                        background: c.role === 'mcp' ? 'var(--sd-indigo)' : c.role === 'gui' ? 'var(--status-online)' : 'var(--status-suspended)',
                      }}
                      aria-hidden="true"
                    />
                    <span className="sd-jump-row-text">{c.name}</span>
                    {locked && <span className="sd-badge-rose" style={{ fontSize: 10.5, padding: '1px 6px' }}>{t('锁', 'Lock')}</span>}
                  </div>
                );
              })}
            </div>
            {snapshot && (
              <div className="sd-card-actions">
                {snapshot.write_lock !== 'gui' && (
                  <button
                    type="button"
                    className="sd-btn-blue"
                    style={{ flex: 1 }}
                    disabled={busy || (!connected && !suspended)}
                    onClick={() => runHubAction(hubStore.lockPort(port, { force_takeover: true }))}
                  >
                    <Zap size={13} aria-hidden="true" />
                    {t('一键接管写锁', 'Takeover Lock')}
                  </button>
                )}
                {snapshot.write_lock && (
                  <button
                    type="button"
                    className="sd-btn-soft"
                    disabled={busy}
                    onClick={() => runHubAction(hubStore.unlockPort(port))}
                  >
                    {t('撤锁', 'Unlock')}
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="sd-card">
            <span className="sd-card-caption">{t('通知与审计记录', 'Notices & Audit')}</span>
            <button
              type="button"
              className="sd-btn-soft is-full"
              onClick={() => layoutStore.toggleNoticeDrawer()}
            >
              <Bell size={13} aria-hidden="true" />
              {t('打开通知抽屉', 'Open Notice Drawer')}
            </button>
          </div>
        </div>
      )}

      {tab === 'hardware' && (
        <div className="sd-card-col" style={{ gap: 12 }}>
          <div className="sd-card">
            <span className="sd-card-caption">{t('串口连接与参数', 'Connection & Format')}</span>
            <div className="sd-card-row">
              <span className="sd-card-title">{port || t('未选串口', 'No port')}</span>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                {config.baudrate} · {config.bytesize}{config.parity}{config.stopbits}
              </span>
            </div>
            <div className="sd-card-actions">
              <SelectMenu<PortConfig['flow_control']>
                className="sd-inspector-select"
                aria-label={t('流控模式', 'Flow control')}
                value={config.flow_control}
                disabled={!writable || busy}
                onChange={flow_control => runHubAction(hubStore.reconfigurePort(port, { flow_control }))}
                options={[
                  { value: 'none', label: t('无流控', 'No flow') },
                  { value: 'rtscts', label: 'RTS/CTS' },
                  { value: 'xonxoff', label: 'XON/XOFF' },
                ]}
              />
              {suspended ? (
                <button type="button" className="sd-btn-blue" style={{ flex: 1 }} disabled={busy} onClick={() => onResume(port)}>
                  <Play size={13} aria-hidden="true" />
                  {t('恢复连接', 'Resume')}
                </button>
              ) : snapshot ? (
                <button type="button" className="sd-btn-soft is-danger" style={{ flex: 1 }} disabled={busy} onClick={() => onRequestDisconnect(port)}>
                  <Unplug size={13} aria-hidden="true" />
                  {t('断开', 'Disconnect')}
                </button>
              ) : (
                <button type="button" className="sd-btn-blue" style={{ flex: 1 }} disabled={busy || !device || !serviceOnline} onClick={() => onConnect(port)}>
                  <Plug size={13} aria-hidden="true" />
                  {t('连接串口', 'Connect')}
                </button>
              )}
            </div>
          </div>

          <div className="sd-card">
            <span className="sd-card-caption">{t('实时控制线 (DTR / RTS)', 'Live Control Lines')}</span>
            <div className="sd-switch-row">
              <span>DTR {config.dtr ? t('高电平', 'High') : t('低电平', 'Low')}</span>
              <button
                type="button"
                role="switch"
                className="sd-switch"
                aria-checked={config.dtr}
                aria-label="DTR"
                disabled={!writable || busy}
                onClick={() => runHubAction(hubStore.controlLines(port, { dtr: !config.dtr }))}
              />
            </div>
            <div className="sd-switch-row">
              <span>RTS {rtsAuto ? t('硬件自动', 'Auto') : config.rts ? t('高电平', 'High') : t('低电平', 'Low')}</span>
              <button
                type="button"
                role="switch"
                className="sd-switch"
                aria-checked={!rtsAuto && config.rts}
                aria-label="RTS"
                disabled={!writable || busy || rtsAuto}
                onClick={() => runHubAction(hubStore.controlLines(port, { rts: !config.rts }))}
              />
            </div>
          </div>

          <div className="sd-card">
            <span className="sd-card-caption">{t('复位与 Break 信号', 'Reset Pulse & Break')}</span>
            <ResetControl
              key={sessionId + ':' + resetPreset}
              port={port}
              preset={resetPreset}
              rtsAuto={rtsAuto}
              disabled={!writable || busy}
            />
            <div className="sd-card-actions">
              <SelectMenu
                className="sd-inspector-select"
                aria-label={t('Break 时长', 'Break duration')}
                value={breakMs}
                onChange={setBreakMs}
                options={BREAK_OPTIONS}
                menuWidth={150}
              />
              <button
                type="button"
                className="sd-btn-soft"
                style={{ flex: 1 }}
                disabled={!writable || busy}
                onClick={() => runHubAction(hubStore.sendBreak(port, breakMs))}
              >
                Break
              </button>
              <button type="button" className="sd-btn-soft" onClick={() => onEditProfile(port)}>
                {t('画像', 'Profile')}
              </button>
            </div>
          </div>

          <div className="sd-card">
            <span className="sd-card-caption">{t('无感烧录让口 (Suspend)', 'Flashing Handoff')}</span>
            {suspended ? (
              <button type="button" className="sd-btn-blue is-full" disabled={busy} onClick={() => onResume(port)}>
                {t('恢复 COM 连接', 'Resume COM')}
              </button>
            ) : (
              <>
                <input
                  className="sd-inspector-input"
                  value={suspendReason}
                  placeholder={t('暂放原因，如 flashing', 'Reason, e.g. flashing')}
                  aria-label={t('暂放原因', 'Suspend reason')}
                  onChange={e => setSuspendReason(e.currentTarget.value)}
                />
                <button
                  type="button"
                  className="sd-btn-soft is-full"
                  disabled={!writable || busy}
                  onClick={() => runHubAction(hubStore.suspendPort(port, suspendReason.trim() || 'flashing'))}
                >
                  {t(`暂放 ${port || 'COM'} 以烧录`, `Suspend ${port || 'COM'}`)}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {tab === 'commands' && (
        <div className="sd-card-col" style={{ gap: 12, flex: 1, minHeight: 0 }}>
          <div className="sd-card">
            <span className="sd-card-caption">{t('自动化序列 (run_sequence)', 'Automation Sequence')}</span>
            <div className="sd-card-title">{t('抢占进入 U-Boot 控制台', 'Break into U-Boot')}</div>
            <button
              type="button"
              className="sd-btn-blue is-full"
              disabled={!canRun || !expected}
              title={rtsAuto && resetPreset !== 'none' ? t('该复位预设需要手动控制 RTS', 'This preset requires manual RTS control') : undefined}
              onClick={() => void runUbootSequence()}
            >
              <Play size={13} aria-hidden="true" />
              {seqBusy ? t('执行中…', 'Running…') : t('运行序列', 'Run Sequence')}
            </button>
          </div>

          <div className="sd-inspector-commands">
            <CommandDrawer
              port={port}
              open
              embedded
              onClose={() => onTabChange('diagnostics')}
            />
          </div>
        </div>
      )}
    </aside>
  );
}
