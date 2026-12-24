import { useLayoutEffect, useMemo, useState } from 'react';
import {
  Activity,
  BookMarked,
  CodeXml,
  Flag,
  Folder,
  FolderSearch,
  History,
  Keyboard,
  PanelLeft,
  PanelRight,
  Plug,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  Sliders,
  SplitSquareHorizontal,
  Trash2,
  WrapText,
} from 'lucide-react';
import type { CommandPresetItem, Device, DeviceProfile } from '../bridge';
import { useDialogFocus } from './Popup';
import { useText } from './i18n';
import { portAlias } from './ports';

export interface PaletteItem {
  id: string;
  group: string;
  label: string;
  meta?: string;
  icon: typeof Search;
  run: () => void;
}

export interface CommandPaletteProps {
  shortcut: string;
  ports: string[];
  devices: Device[];
  portProfiles: ReadonlyMap<string, DeviceProfile>;
  commands: CommandPresetItem[];
  serviceOnline: boolean;
  onClose: () => void;
  onSelectPort: (port: string) => void;
  onAction: (actionId: string) => void;
  onRunCommand: (cmd: CommandPresetItem) => void;
}

export function CommandPalette({
  shortcut,
  ports,
  devices,
  portProfiles,
  commands,
  serviceOnline,
  onClose,
  onSelectPort,
  onAction,
  onRunCommand,
}: CommandPaletteProps) {
  const t = useText();
  const dialog = useDialogFocus();
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  useLayoutEffect(() => {
    dialog.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
  }, [dialog, activeIdx, query]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const devMap = new Map(devices.map(d => [d.port, d]));
    const viewGroup = t('视图与布局', 'View & Layout');
    const portGroup = t('切换串口', 'Switch Port');
    const toolGroup = t('分析与工作台', 'Analysis & Workbench');
    const svcGroup = t('后台服务', 'Background Service');
    const cmdGroup = t('快捷命令', 'Saved Commands');

    const items: PaletteItem[] = [
      { id: 'toggle_rail', group: viewGroup, label: t('展开 / 隐藏左侧串口栏', 'Toggle left port sidebar'), icon: PanelLeft, run: () => onAction('toggle_rail') },
      { id: 'toggle_inspector', group: viewGroup, label: t('展开 / 隐藏右侧检视器', 'Toggle right inspector'), icon: PanelRight, run: () => onAction('toggle_inspector') },
      { id: 'toggle_sender', group: viewGroup, label: t('显示 / 隐藏底部悬浮发送舱', 'Toggle floating composer'), meta: 'Ctrl+Shift+B', icon: Keyboard, run: () => onAction('toggle_sender') },
      { id: 'toggle_split', group: viewGroup, label: t('切换双口分屏', 'Toggle split view'), meta: 'Ctrl+\\', icon: SplitSquareHorizontal, run: () => onAction('toggle_split') },
      { id: 'toggle_hex', group: viewGroup, label: t('切换 HEX + ASCII 视图', 'Toggle HEX + ASCII view'), meta: 'Ctrl+Shift+X', icon: CodeXml, run: () => onAction('toggle_hex') },
      { id: 'toggle_timestamps', group: viewGroup, label: t('切换时间戳列', 'Toggle timestamp gutter'), meta: 'Ctrl+Shift+T', icon: History, run: () => onAction('toggle_timestamps') },
      { id: 'toggle_wrap', group: viewGroup, label: t('切换自动换行', 'Toggle line wrap'), meta: 'Ctrl+Shift+W', icon: WrapText, run: () => onAction('toggle_wrap') },
      { id: 'toggle_plot', group: viewGroup, label: t('切换实时波形抽屉', 'Toggle live plot drawer'), meta: 'Ctrl+Shift+G', icon: Activity, run: () => onAction('toggle_plot') },
      { id: 'find', group: toolGroup, label: t('在当前终端查找 / 过滤', 'Find / filter in terminal'), meta: shortcut + 'F', icon: Search, run: () => onAction('find') },
      { id: 'history', group: toolGroup, label: t('切换历史时间线', 'Toggle history timeline'), meta: 'Ctrl+Shift+H', icon: History, run: () => onAction('history') },
      { id: 'clear', group: toolGroup, label: t('清空当前实时缓冲', 'Clear live buffer'), meta: shortcut + 'L', icon: Trash2, run: () => onAction('clear') },
      { id: 'incident', group: toolGroup, label: t('打包故障现场 (Incident)', 'Bundle incident'), meta: 'Ctrl+Shift+M', icon: Flag, run: () => onAction('incident') },
      { id: 'diagnostics', group: toolGroup, label: t('打开诊断中心（现场 / 采集 / Boot 对比）', 'Open Diagnostics'), meta: 'Ctrl+Shift+O', icon: FolderSearch, run: () => onAction('diagnostics') },
      { id: 'profiles', group: toolGroup, label: t('打开设备画像管理中心', 'Open Profile Manager'), meta: 'Ctrl+Shift+P', icon: Sliders, run: () => onAction('profiles') },
      { id: 'settings', group: toolGroup, label: t('打开全局设置', 'Open Settings'), meta: shortcut + ',', icon: Settings, run: () => onAction('settings') },
      { id: 'refresh', group: svcGroup, label: t('刷新串口列表', 'Refresh serial ports'), meta: 'F5', icon: RefreshCw, run: () => onAction('refresh') },
      { id: 'reload', group: svcGroup, label: t('热重载共享配置', 'Reload config'), icon: RotateCw, run: () => onAction('reload') },
      { id: 'open_logs', group: svcGroup, label: t('打开日志目录', 'Open log folder'), icon: Folder, run: () => onAction('open_logs') },
      {
        id: serviceOnline ? 'restart_service' : 'start_service',
        group: svcGroup,
        label: serviceOnline ? t('重启后台服务', 'Restart service') : t('启动后台服务', 'Start service'),
        icon: serviceOnline ? RotateCw : Power,
        run: () => onAction(serviceOnline ? 'restart_service' : 'start_service'),
      },
      ...(serviceOnline ? [{ id: 'stop_service', group: svcGroup, label: t('停止后台服务', 'Stop service'), icon: Power, run: () => onAction('stop_service') }] : []),
    ];

    for (const p of ports) {
      const dev = devMap.get(p);
      const alias = portAlias(p, portProfiles.get(p));
      items.push({
        id: `port:${p}`,
        group: portGroup,
        label: alias ? `${alias} · ${p}` : p,
        meta: dev?.description || p,
        icon: Plug,
        run: () => onSelectPort(p),
      });
    }

    for (const cmd of commands) {
      items.push({
        id: `cmd:${cmd.id}`,
        group: cmdGroup,
        label: cmd.name,
        meta: cmd.payload.slice(0, 28),
        icon: BookMarked,
        run: () => onRunCommand(cmd),
      });
    }
    return items;
  }, [ports, devices, portProfiles, commands, shortcut, serviceOnline, onAction, onSelectPort, onRunCommand, t]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter(item =>
      `${item.label} ${item.meta ?? ''} ${item.group}`.toLowerCase().includes(q),
    );
  }, [allItems, query]);

  function runSelected(idx: number) {
    const item = filtered[idx];
    if (!item) return;
    onClose();
    item.run();
  }

  let lastGroup = '';

  return (
    <dialog
      ref={dialog}
      className="sd-palette"
      aria-label={t('命令面板', 'Command Palette')}
      onCancel={e => { e.preventDefault(); onClose(); }}
      onKeyDown={e => {
        if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          if (!e.repeat) onClose();
        }
      }}
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="sd-palette-search">
        <Search size={16} aria-hidden="true" style={{ color: 'var(--text-disabled)' }} />
        <input
          data-focus
          placeholder={t('输入命令、串口、视图或快捷指令…', 'Search commands, ports, views…')}
          value={query}
          onChange={e => {
            setQuery(e.currentTarget.value);
            setActiveIdx(0);
          }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActiveIdx(i => Math.min(Math.max(filtered.length - 1, 0), i + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActiveIdx(i => Math.max(0, i - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              runSelected(activeIdx);
            }
          }}
        />
        <kbd style={{ fontSize: 11, color: 'var(--text-disabled)' }}>ESC</kbd>
      </div>

      <div className="sd-palette-list" role="listbox">
        {filtered.length === 0 ? (
          <div style={{ padding: 20, textAlign: 'center', fontSize: 12.5, color: 'var(--text-disabled)' }}>
            {t('没有匹配的命令', 'No matching commands')}
          </div>
        ) : (
          filtered.map((item, idx) => {
            const Icon = item.icon;
            const showGroup = item.group !== lastGroup;
            lastGroup = item.group;
            return (
              <div key={item.id}>
                {showGroup && <div className="sd-palette-group">{item.group}</div>}
                <button
                  type="button"
                  role="option"
                  aria-selected={idx === activeIdx}
                  className={`sd-palette-item${idx === activeIdx ? ' is-active' : ''}`}
                  onMouseMove={() => setActiveIdx(idx)}
                  onClick={() => runSelected(idx)}
                >
                  <Icon size={15} aria-hidden="true" style={{ color: 'var(--text-secondary)', flex: 'none' }} />
                  <span>{item.label}</span>
                  {item.meta && <span className="sd-palette-item-meta">{item.meta}</span>}
                </button>
              </div>
            );
          })
        )}
      </div>
    </dialog>
  );
}
