import { useState, type ReactNode } from 'react';
import {
  Activity,
  BookMarked,
  Clock3,
  CodeXml,
  Ellipsis,
  Flag,
  FolderSearch,
  History as HistoryIcon,
  Keyboard,
  MessageSquareCode,
  Pause,
  Play,
  Search,
  Square,
  Terminal as TerminalIcon,
  Trash2,
  WrapText,
} from 'lucide-react';
import type { PortViewState } from '../store/sessionPool';
import { useText } from '../ui/i18n';
import { MenuItem, Popup } from '../ui/Popup';

export interface TerminalToolbarProps {
  port: string;
  view: PortViewState;
  senderOpen: boolean;
  repeatEnabled: boolean;
  repeatIntervalMs: number;
  paused: boolean;
  connected: boolean;
  writable: boolean;
  serviceOnline: boolean;
  commandDrawerOpen: boolean;
  shortcut: string;
  paneSelector?: ReactNode;
  paneActions?: ReactNode;
  onToggleMaximize?: () => void;
  onToggleDirect: () => void;
  onToggleSender: () => void;
  onToggleFind: () => void;
  onTogglePause: () => void;
  onClear: () => void;
  onToggleHistory: () => void;
  onToggleHex: () => void;
  onToggleWrap: () => void;
  onToggleTimestamps: () => void;
  onToggleShowTx: () => void;
  onToggleGuiTx: () => void;
  onTogglePlot: () => void;
  onToggleCommandDrawer?: () => void;
  onOpenIncident?: () => void;
  onOpenDiagnostics?: () => void;
  onStopRepeat: () => void;
}

interface ExtraToolItem {
  id: string;
  group: 'view' | 'workbench';
  icon: typeof CodeXml;
  label: string;
  title: string;
  shortcut?: string;
  pressed?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  run?: () => void;
}

export function TerminalToolbar({
  port,
  view,
  senderOpen,
  repeatEnabled,
  repeatIntervalMs,
  paused,
  connected,
  writable,
  serviceOnline,
  commandDrawerOpen,
  shortcut,
  paneSelector,
  paneActions,
  onToggleMaximize,
  onToggleDirect,
  onToggleSender,
  onToggleFind,
  onTogglePause,
  onClear,
  onToggleHistory,
  onToggleHex,
  onToggleWrap,
  onToggleTimestamps,
  onToggleShowTx,
  onToggleGuiTx,
  onTogglePlot,
  onToggleCommandDrawer,
  onOpenIncident,
  onOpenDiagnostics,
  onStopRepeat,
}: TerminalToolbarProps) {
  const t = useText();
  const [moreAnchor, setMoreAnchor] = useState<HTMLButtonElement | null>(null);

  const canWrap = Boolean(port) && view.surface !== 'hex' && !view.tuiActive;
  const moreLabel = t('更多终端工具', 'More terminal tools');
  const findLabel = `${t('查找', 'Find')} (${shortcut}F)`;

  const tools: ExtraToolItem[] = [
    {
      id: 'timestamps',
      group: 'view',
      icon: Clock3,
      label: t('显示时间戳列', 'Show timestamps'),
      title: t('真实 RX 时间戳列（拖选不复制）(Ctrl+Shift+T)', 'Real RX timestamp gutter (Ctrl+Shift+T)'),
      shortcut: 'Ctrl+Shift+T',
      pressed: view.timestamps,
      disabled: !port || view.tuiActive,
      run: onToggleTimestamps,
    },
    {
      id: 'hex',
      group: 'view',
      icon: CodeXml,
      label: t('HEX + ASCII 视图', 'HEX + ASCII view'),
      title: t('HEX + ASCII 双栏对照（含 RX 与全部 TX）(Ctrl+Shift+X)', 'HEX + ASCII view including RX & all TX (Ctrl+Shift+X)'),
      shortcut: 'Ctrl+Shift+X',
      pressed: view.surface === 'hex',
      disabled: !port,
      run: onToggleHex,
    },
    {
      id: 'wrap',
      group: 'view',
      icon: WrapText,
      label: t('自动换行', 'Wrap lines'),
      title: t('长日志自动换行，仅影响显示 (Ctrl+Shift+W)', 'Wrap long lines for display only (Ctrl+Shift+W)'),
      shortcut: 'Ctrl+Shift+W',
      pressed: canWrap && view.wrapLines,
      disabled: !canWrap,
      run: onToggleWrap,
    },
    {
      id: 'tx',
      group: 'view',
      icon: MessageSquareCode,
      label: t('显示内联 TX 块', 'Show inline TX'),
      title: t('显示外部写入记录（MCP / CLI / Telnet / Raw TCP）', 'Show external TX records'),
      pressed: view.showTx,
      disabled: !port || view.surface !== 'unified' || view.tuiActive,
      run: onToggleShowTx,
    },
    {
      id: 'gui-tx',
      group: 'view',
      icon: Keyboard,
      label: t('本机回显（显示 GUI TX）', 'Local echo (show GUI TX)'),
      title: t('在统一文本流中回显本窗口发送的命令（适用于 ATE0 / 无回显设备）', 'Echo GUI TX commands in unified text view'),
      pressed: view.showGuiTx,
      disabled: !port || view.surface !== 'unified' || view.tuiActive,
      run: onToggleGuiTx,
    },
    {
      id: 'plot',
      group: 'workbench',
      icon: Activity,
      label: t('实时波形', 'Live plot'),
      title: t('PLOT: 实时折线波形抽屉 (Ctrl+Shift+G)', 'PLOT: live waveform drawer (Ctrl+Shift+G)'),
      shortcut: 'Ctrl+Shift+G',
      pressed: view.plotOpen,
      disabled: !port,
      run: onTogglePlot,
    },
    {
      id: 'commands',
      group: 'workbench',
      icon: BookMarked,
      label: t('快捷命令库', 'Command library'),
      title: t('命名命令库抽屉', 'Named command library drawer'),
      expanded: commandDrawerOpen,
      run: onToggleCommandDrawer,
    },
    {
      id: 'incident',
      group: 'workbench',
      icon: Flag,
      label: t('打包故障现场', 'Bundle incident'),
      title: t('标记并打包故障现场（Markdown + MCP URI）(Ctrl+Shift+M)', 'Bundle incident for AI (Ctrl+Shift+M)'),
      shortcut: 'Ctrl+Shift+M',
      disabled: !port || !serviceOnline,
      run: onOpenIncident,
    },
    {
      id: 'diagnostics',
      group: 'workbench',
      icon: FolderSearch,
      label: t('诊断中心（现场/采集/对比）', 'Diagnostics (Incidents/Captures/Diff)'),
      title: t('打开故障现场、大输出采集与 Boot 对比工作台 (Ctrl+Shift+O)', 'Open Diagnostics dialog (Ctrl+Shift+O)'),
      shortcut: 'Ctrl+Shift+O',
      disabled: !port || !serviceOnline,
      run: onOpenDiagnostics,
    },
  ];

  const viewTools = tools.filter(item => item.group === 'view' && item.run);
  const workbenchTools = tools.filter(item => item.group === 'workbench' && item.run);

  function renderMenuItems(items: ExtraToolItem[]) {
    return items.map(({ id, icon, label, title, shortcut: key, pressed, expanded, disabled, run }) => (
      <MenuItem
        key={id}
        icon={icon}
        shortcut={key}
        aria-label={key ? `${label} (${key})` : label}
        checked={pressed ?? expanded}
        disabled={disabled}
        title={title}
        onClick={() => {
          setMoreAnchor(null);
          run?.();
        }}
      >
        {label}
      </MenuItem>
    ));
  }

  return (
    <div
      className="term-toolbar"
      role="toolbar"
      aria-label={t('终端工具栏', 'Terminal toolbar')}
      onDoubleClick={e => {
        if (e.target instanceof Element && !e.target.closest('select, button, .hub-popup')) onToggleMaximize?.();
      }}
    >
      {paneSelector}

      <button
        type="button"
        className="term-direct"
        aria-pressed={view.directInput}
        aria-label={t('切换键盘直输模式 (Ctrl+Shift+I)', 'Toggle direct keyboard input (Ctrl+Shift+I)')}
        disabled={!port || (!view.directInput && (!writable || view.surface === 'history'))}
        title={t(
          '直输模式：按键直接发往串口，保留时间戳、高亮与过滤 (Ctrl+Shift+I)',
          'Direct input: send keystrokes directly while keeping timestamps, highlighting & filter (Ctrl+Shift+I)',
        )}
        onClick={onToggleDirect}
      >
        <Keyboard aria-hidden="true" />
        <span>{t('直输', 'Direct')}</span>
      </button>

      <button
        type="button"
        className="term-sender-toggle"
        aria-expanded={senderOpen}
        aria-label={t('展开或收起底部发送栏 (Ctrl+Shift+B)', 'Toggle command sender bar (Ctrl+Shift+B)')}
        disabled={!port}
        title={t('指令发送栏 (Ctrl+Shift+B)', 'Command sender bar (Ctrl+Shift+B)')}
        onClick={onToggleSender}
      >
        <TerminalIcon aria-hidden="true" />
        <span>{t('发送', 'Send')}</span>
      </button>

      <button
        type="button"
        className="term-find"
        aria-expanded={view.surface === 'history' ? undefined : view.searchOpen}
        aria-label={findLabel}
        disabled={!port}
        title={findLabel}
        onClick={onToggleFind}
      >
        <Search aria-hidden="true" />
        <span>{t('查找', 'Find')}</span>
      </button>

      <button
        type="button"
        aria-pressed={paused}
        aria-label={paused ? t('恢复屏幕刷新', 'Resume screen refresh') : t('暂停屏幕刷新', 'Pause screen refresh')}
        disabled={!port || view.surface === 'history' || !connected}
        title={paused ? t('继续刷新', 'Resume') : t('暂停刷新和键盘直输，后台继续采集', 'Pause display and direct input while capture continues')}
        onClick={onTogglePause}
      >
        {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
        <span>{paused ? t('继续', 'Resume') : t('暂停', 'Pause')}</span>
      </button>

      <button
        type="button"
        aria-label={`${t('清空当前实时缓冲', 'Clear live buffer')} (${shortcut}L)`}
        disabled={!port || view.surface === 'history'}
        title={`${t('清空实时画面（保留历史日志）', 'Clear live screen (history stays intact)')} (${shortcut}L)`}
        onClick={onClear}
      >
        <Trash2 aria-hidden="true" />
        <span>{t('清屏', 'Clear')}</span>
      </button>

      <button
        type="button"
        aria-pressed={view.surface === 'history'}
        aria-label={t('切换历史时间线 (Ctrl+Shift+H)', 'Toggle history timeline (Ctrl+Shift+H)')}
        disabled={!port || !serviceOnline}
        title={t('历史时间线检索 (Ctrl+Shift+H)', 'History timeline (Ctrl+Shift+H)')}
        onClick={onToggleHistory}
      >
        <HistoryIcon aria-hidden="true" />
        <span>{t('历史', 'History')}</span>
      </button>

      <button
        type="button"
        className="term-more"
        aria-haspopup="menu"
        aria-expanded={Boolean(moreAnchor)}
        aria-label={moreLabel}
        title={moreLabel}
        onClick={e => setMoreAnchor(moreAnchor ? null : e.currentTarget)}
      >
        <Ellipsis aria-hidden="true" />
        <span>{t('更多', 'More')}</span>
      </button>

      {paneActions}

      {moreAnchor && (
        <Popup anchor={moreAnchor} width={276} ariaLabel={moreLabel} onClose={() => setMoreAnchor(null)}>
          {renderMenuItems(viewTools)}
          <hr />
          {renderMenuItems(workbenchTools)}
        </Popup>
      )}

      {repeatEnabled && (
        <button
          type="button"
          className="term-stop-repeat"
          aria-label={t(`停止 ${port} 的定时发送`, `Stop repeat on ${port}`)}
          onClick={onStopRepeat}
        >
          <Square aria-hidden="true" />
          {t(`定时中 · ${repeatIntervalMs} ms · 停止`, `Repeating · ${repeatIntervalMs} ms · Stop`)}
        </button>
      )}
    </div>
  );
}
