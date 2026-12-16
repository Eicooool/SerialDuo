import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { save } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import {
  Copy, Download, Ellipsis, Folder, Link, LockKeyhole, LockKeyholeOpen, Pencil, Pin, PinOff,
  Plug, Power, RefreshCw, RotateCw, Search, Settings, Unplug, X,
} from 'lucide-react';
import { epoch, exportLog, openLogs, type PortConfig, type Snapshot } from './bridge';
import { Dialog, EditMenu, Logo, MenuItem, Popup } from './ui/Popup';
import { Parameters } from './ui/Parameters';
import PreferencesDialog from './ui/PreferencesDialog';
import { disconnectReason, orderedPorts, searchTarget } from './ui/ports';
import { TextContext, textFor, useText } from './ui/i18n';
import { useTheme } from './ui/theme';
import { useHub } from './ui/useHub';
import TerminalPanel from './TerminalPanel';
import './app.css';

type PortAction = { port: string; epoch?: string; hwid?: string } &
  ({ kind: 'menu'; x: number; y: number } | { kind: 'rename' | 'disconnect' | 'manage' });
type Hub = ReturnType<typeof useHub>;

function Clients({ hub, item, onClose }: { hub: Hub; item: Snapshot; onClose: () => void }) {
  const t = useText();
  const [disconnect, setDisconnect] = useState<string>();
  const target = item.clients.find(c => c.id === disconnect);
  const clients = [
    { id: 'gui', label: t('本窗口', 'This window') },
    ...item.clients.map(c => ({ id: c.id, label: 'Telnet · ' + c.address })),
    ...(hub.inventory?.mcp_clients ?? []).map(id => ({ id, label: 'MCP · ' + id.replace(/^mcp:/, '') })),
  ];
  const owner = clients.find(row => row.id === item.write_lock);
  const writer = owner?.label ?? item.write_lock;
  return <Dialog title={item.port + ' · ' + t('连接管理', 'Connections')} onClose={onClose}>
    <section className="hub-clients">
      {item.telnet && <div className="endpoint">Telnet　{item.telnet}</div>}
      <p>{item.write_lock ? t(`仅 ${writer} 可写入。`, `Only ${writer} can write.`)
        : t('当前共享写入。指定独占后，其他客户端仍可读取。', 'Writes are shared. Granting exclusive access still lets other clients read.')}</p>
      {clients.map(({ id, label }) => <div key={id}>
        <span title={label}>{label}</span>
        {id === item.write_lock
          ? <button disabled={hub.busy} onClick={() => hub.manage(item, 'unlock_port')}><LockKeyholeOpen size={15} />{t('解除独占', 'Unlock')}</button>
          : <button disabled={hub.busy || !!item.write_lock} onClick={() => hub.manage(item, 'lock_port', id)}><LockKeyhole size={15} />{t('独占写入', 'Exclusive')}</button>}
        {item.clients.some(c => c.id === id) &&
          <button disabled={hub.busy} className="danger" onClick={() => setDisconnect(id)}>{t('断开', 'Disconnect')}</button>}
      </div>)}
      {item.write_lock && !owner && <button disabled={hub.busy} onClick={() => hub.manage(item, 'unlock_port')}>{t('解除独占', 'Unlock')}</button>}
    </section>
    {target && <Dialog title={t('断开 Telnet', 'Disconnect Telnet')} onClose={() => setDisconnect(undefined)}>
      <section>{t(`确定断开 ${target.address} 的连接吗？`, `Disconnect ${target.address}?`)}</section>
      <footer>
        <button onClick={() => setDisconnect(undefined)}>{t('取消', 'Cancel')}</button>
        <button className="danger" disabled={hub.busy}
          onClick={() => { setDisconnect(undefined); void hub.manage(item, 'disconnect_client', target.id); }}>{t('断开', 'Disconnect')}</button>
      </footer>
    </Dialog>}
  </Dialog>;
}

function App() {
  const [notice, setNotice] = useState('');
  const timer = useRef<number>(0);
  const notify = useCallback((message: string) => {
    clearTimeout(timer.current);
    setNotice(message);
    timer.current = window.setTimeout(() => setNotice(''), 4500);
  }, []);
  const hub = useHub(notify);
  const { inventory, prefs, busy, retrying, persist } = hub;
  const t = textFor(prefs?.language);
  const theme = useTheme(prefs?.theme ?? 'system');
  useLayoutEffect(() => {
    document.documentElement.lang = prefs?.language ?? 'zh-CN';
    document.documentElement.dataset.theme = theme;
  }, [prefs?.language, theme]);
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState('');
  const [drafts, setDrafts] = useState<Record<string, PortConfig>>({});
  const [overlay, setOverlay] = useState<PortAction | 'settings'>();
  const [serviceAnchor, setServiceAnchor] = useState<HTMLButtonElement>();
  const [editor, setEditor] = useState<{ editor: HTMLInputElement | HTMLTextAreaElement; x: number; y: number }>();
  const [alias, setAlias] = useState('');
  const [historyRequest, setHistoryRequest] = useState(0);
  const devices = new Map(inventory?.available.map(device => [device.port, device]));
  const opened = new Map(inventory?.open.map(item => [item.port, item]));
  const online = !!inventory;
  const ordered = orderedPorts([...devices.keys(), ...opened.keys(), ...retrying], prefs);
  const portLabel = t('通信端口', 'Serial port');
  const states = {
    connected: t('已连接', 'Online'), retrying: t('重连中', 'Retrying'), disconnected: t('已断开', 'Dropped'),
    idle: t('未连接', 'Idle'), offline: t('离线', 'Offline'), unknown: t('未知', 'Unknown'),
  };

  function desc(name: string) {
    const text = devices.get(name)?.description ?? '';
    const suffix = ' (' + name + ')';
    const description = text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
    return description === '通信端口' ? portLabel : description;
  }
  function status(name: string) {
    if (opened.get(name)?.connected) return 'connected';
    if (retrying.includes(name)) return 'retrying';
    if (opened.has(name)) return 'disconnected';
    if (devices.has(name)) return 'idle';
    return online ? 'offline' : 'unknown';
  }
  const visible = ordered.filter(name => [name, prefs?.aliases[name], desc(name), devices.get(name)?.hwid]
    .join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const port = ordered.includes(selection) ? selection : ordered.find(name => opened.get(name)?.connected) ?? ordered[0] ?? '';
  const candidate = searchTarget(visible, query, port);

  function target(name: string) {
    return { port: name, epoch: epoch(opened.get(name)), hwid: devices.get(name)?.hwid };
  }
  const pending = overlay === 'settings' ? undefined : overlay;
  const stale = pending && (!ordered.includes(pending.port) || epoch(opened.get(pending.port)) !== pending.epoch
    || devices.get(pending.port)?.hwid !== pending.hwid);
  const modal = stale ? undefined : pending;
  const menu = modal?.kind === 'menu' ? modal : undefined;

  useEffect(() => {
    if (online && port) setSelection(port);
    list.current?.querySelector<HTMLElement>('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [port, online]);

  useEffect(() => {
    if (stale) setOverlay(undefined);
  }, [stale]);

  function rename(name: string) {
    if (name) {
      setAlias(prefs?.aliases[name] ?? '');
      setOverlay({ kind: 'rename', ...target(name) });
    }
  }
  function refresh() {
    if (online) void hub.scan();
    else void hub.service('start');
  }
  useEffect(() => {
    function shortcut(e: globalThis.KeyboardEvent) {
      if (e.isComposing || document.querySelector('dialog[open]')) return;
      if (menu && e.key === 'F2') rename(menu.port);
      else if (document.querySelector('.hub-popup')) return;
      else if (e.ctrlKey && e.key.toLowerCase() === 'k') {
        search.current?.focus();
        search.current?.select();
      } else if (e.ctrlKey && e.key === ',') setOverlay('settings');
      else if (e.key === 'F5') refresh();
      else if (e.key === 'F2') {
        const field = e.target;
        if (field instanceof HTMLButtonElement && list.current?.contains(field)) rename(field.value);
        else rename(field === search.current ? candidate : port);
      } else return;
      e.preventDefault();
      e.stopPropagation();
    }
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  });

  if (!prefs) return <div className="hub-loading">
    <Logo />{hub.error || 'SerialDuo'}
    {hub.error && <button onClick={() => location.reload()}>重试 / Retry</button>}
  </div>;

  const controls = (name: string) => {
    const item = opened.get(name);
    const device = devices.get(name);
    const retry = retrying.includes(name);
    const endpoint = item?.connected ? item.telnet : null;
    const base = prefs.configs[name] ?? prefs.defaults;
    const config = item?.config ?? drafts[name] ?? { ...base, baudrate: prefs.baud[name] ?? base.baudrate };
    const canConnect = !!device && !item && !retry && !busy;
    const action = retry ? t('取消重连', 'Cancel retry') : item ? t('断开连接', 'Disconnect') : t('连接串口', 'Connect');
    const disabled = busy || (!device && !item && !retry);
    function toggle() {
      if (disabled) return;
      if (retry) hub.cancelRetry(name);
      else if (item) setOverlay({ kind: 'disconnect', ...target(name) });
      else if (device) void hub.connect(device, config);
    }
    function copy() {
      if (endpoint) writeText(endpoint).then(() => notify(t(`已复制 ${name} 的 Telnet 地址`, `Copied the Telnet address for ${name}.`))).catch(failed);
    }
    return { item, retry, endpoint, config, canConnect, action, disabled, toggle, copy };
  };
  const { item, retry, endpoint, config, canConnect, action, disabled, toggle, copy } = controls(port);
  const context = menu && controls(menu.port);
  const pinned = menu && prefs.top.includes(menu.port);
  const modalItem = modal && opened.get(modal.port);
  const blocked = modalItem && disconnectReason(modalItem, t);

  function close() { setOverlay(undefined); }
  function failed(reason: unknown) { notify(String(reason)); }
  function preference(port: string, key: 'pins' | 'top') {
    persist(p => ({ ...p, [key]: p[key].includes(port) ? p[key].filter(n => n !== port) : [port, ...p[key]] })).catch(failed);
  }
  const encoding = prefs.encoding;
  async function exportPort(port: string) {
    const destination = await save({
      title: t('导出接收日志', 'Export received data'), defaultPath: port + '.log',
      filters: [{ name: t('日志', 'Log'), extensions: ['log'] }, { name: t('文本', 'Text'), extensions: ['txt'] }],
    });
    if (!destination) return;
    await exportLog(port, destination, encoding);
    notify(port + t(' 日志已导出到 ', ' log exported to ') + destination);
  }
  function openMenu(name: string, e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    const rect = e.currentTarget.getBoundingClientRect();
    setOverlay({ kind: 'menu', ...target(name), x: e.clientX || rect.right - 8, y: e.clientY || rect.top + 19 });
  }
  function clearFilter() {
    setQuery('');
    search.current?.focus();
  }
  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    if (!(e.target instanceof HTMLButtonElement)) return;
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      const rect = e.target.getBoundingClientRect();
      e.preventDefault();
      setOverlay({ kind: 'menu', ...target(e.target.value), x: rect.right - 8, y: rect.top + 19 });
      return;
    }
    if (e.key === 'Escape' && query) {
      e.preventDefault();
      clearFilter();
      return;
    }
    const index = visible.indexOf(e.target.value);
    const positions: Record<string, number> = {
      ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: visible.length - 1,
      PageDown: index + 7, PageUp: index - 7,
    };
    if (!(e.key in positions)) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(positions[e.key], visible.length - 1));
    if (!query) setSelection(visible[next]);
    list.current?.querySelectorAll<HTMLButtonElement>('[role=option]')[next]?.focus();
  }
  const noCopy = context?.endpoint ? '' : t('串口未连接或未开启 Telnet 转发', 'Port disconnected or Telnet forwarding disabled');
  const idleTip = hub.idle ? '' : t('请先断开所有串口并取消重连', 'Disconnect all ports and cancel retries first');
  const noticeDialog = notice && document.querySelector('dialog[open]:last-of-type');
  const toast = notice && <div className="hub-notice" role="status" onClick={() => setNotice('')}>{notice}</div>;

  return <TextContext value={t}><div className="hub-window" onContextMenuCapture={e => {
    e.preventDefault();
    const field = e.target;
    if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
        !field.closest('.xterm') && field.selectionStart !== null) {
      e.stopPropagation();
      setEditor({ editor: field, x: e.clientX, y: e.clientY });
    }
  }}>
    {editor && <EditMenu {...editor} onClose={() => setEditor(undefined)} notify={notify} />}
    <aside className="hub-rail">
      <div className="hub-brand"><Logo />SerialDuo</div>
      <label className="search-box">
        <Search size={17} />
        <input placeholder={t('搜索串口... (Ctrl+K)', 'Find port (Ctrl+K)')} aria-label={t('搜索串口', 'Find port')} value={query} ref={search}
          onChange={e => setQuery(e.currentTarget.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') { e.stopPropagation(); clearFilter(); }
            if (candidate && (e.key === 'Enter' || e.key === 'ArrowDown')) {
              e.preventDefault();
              if (e.key === 'Enter') setSelection(candidate);
              list.current?.querySelectorAll<HTMLButtonElement>('[role=option]')[visible.indexOf(candidate)]?.focus();
            }
          }} />
        {query && <button className="icon-button" aria-label={t('清除筛选', 'Clear filter')} onClick={clearFilter}><X size={15} /></button>}
      </label>
      <div className="hub-count">
        {t('本机串口', 'Local ports')} <span>{ordered.length}</span>
        <button title={t('刷新串口 (F5)', 'Refresh ports (F5)')} className="icon-button" onClick={refresh} disabled={busy}><RefreshCw size={18} /></button>
      </div>
      <div className="hub-list" role="listbox" aria-label={t('本机串口', 'Local ports')} ref={list} onKeyDown={navigate}>
        {visible.map(name => {
          const pinned = prefs.top.includes(name);
          const state = status(name);
          return <button key={name} value={name} role="option" aria-selected={port === name} tabIndex={name === candidate ? 0 : -1}
            data-long={name.length > 6} data-menu={menu?.port === name}
            title={[prefs.aliases[name], desc(name)].filter(Boolean).join(' · ')}
            onClick={() => setSelection(name)} onContextMenu={e => openMenu(name, e)}>
            <Unplug size={18} />
            <b>{name}{pinned && <Pin size={13} />}</b>
            <span data-state={state}><i />{states[state]}</span>
            {prefs.aliases[name] && <small>{prefs.aliases[name]}</small>}
          </button>;
        })}
        {!visible.length && query && <p>{t('没有匹配的串口', 'No matching ports')}</p>}
      </div>
      <div className="hub-service">
        <span title={hub.error}><i data-online={online} />{online ? t('后台在线', 'Service online') : busy ? t('正在启动', 'Starting') : t('后台未连接', 'Service offline')}</span>
        <button className="icon-button" title={t('全局设置 (Ctrl+,)', 'Settings (Ctrl+,)')} onClick={() => setOverlay('settings')}><Settings size={18} /></button>
        <button className="icon-button" title={t('后台服务', 'Background service')} aria-expanded={!!serviceAnchor}
          onClick={e => setServiceAnchor(serviceAnchor ? undefined : e.currentTarget)}><Ellipsis size={19} /></button>
      </div>
    </aside>

    <main className="hub-workspace">
      {port && <header className="hub-header">
        <div className="hub-title">
          <div>
            <div><strong>{port}</strong><span>{portLabel}</span></div>
            <p title={desc(port)}>{[desc(port), states[status(port)]].filter(Boolean).join(' · ')}</p>
          </div>
          {item?.connected && <button className="hub-badge" title={t('管理客户端与写入权限', 'Manage clients and write access')}
            data-locked={!!item.write_lock} onClick={() => setOverlay({ kind: 'manage', ...target(port) })}>
            {item.write_lock ? <LockKeyhole size={15} /> : <LockKeyholeOpen size={15} />}
            {item.write_lock ? t('独占写入', 'Exclusive write') : t('共享写入', 'Shared write')}
            {endpoint && t(` · Telnet ${item.terminal_clients} 客户端`,
              ` · ${item.terminal_clients} Telnet ${item.terminal_clients === 1 ? 'client' : 'clients'}`)}
          </button>}
          <button disabled={disabled} className={'hub-connect' + (item || retry ? ' disconnect' : '')} onClick={toggle}>
            {item || retry ? <Unplug size={19} /> : <Plug size={19} />}{action}
          </button>
        </div>
        <div className="hub-params">
          <Parameters key={port + ':' + epoch(item)} disabled={!canConnect} config={config}
            onChange={value => setDrafts(old => ({ ...old, [port]: value }))} />
          {endpoint && <button className="hub-badge" title={t('复制 Telnet 地址 ', 'Copy Telnet address ') + endpoint} onClick={copy}>
            <Copy size={14} />{endpoint}
          </button>}
        </div>
      </header>}
      <TerminalPanel port={port} item={item} online={online} busy={busy || retry} config={config} prefs={prefs}
        state={port ? status(port) : query ? 'noMatch' : ''} notify={notify} historyRequest={historyRequest}
        onPresets={presets => persist(p => ({ ...p, presets }))} />
      {noticeDialog ? createPortal(toast, noticeDialog) : toast}
    </main>

    {menu && context &&
      <Popup x={menu.x} y={menu.y} onClose={close}>
        <MenuItem icon={Unplug} disabled={context.disabled} onClick={choose(context.toggle)}>{context.action}</MenuItem>
        <MenuItem icon={Pencil} shortcut="F2" onClick={choose(() => rename(menu.port))}>{t('重命名', 'Rename')}</MenuItem>
        <MenuItem icon={pinned ? PinOff : Pin} onClick={choose(() => preference(menu.port, 'top'))}>
          {pinned ? t('取消置顶', 'Unpin') : t('置顶', 'Pin to top')}
        </MenuItem>
        <MenuItem icon={LockKeyhole} disabled={pinned} onClick={choose(() => preference(menu.port, 'pins'))}>
          {pinned ? t('已随置顶离线保留', 'Kept while pinned') : prefs.pins.includes(menu.port) ? t('取消保留', 'Hide when offline') : t('离线保留', 'Keep when offline')}
        </MenuItem>
        <hr />
        <MenuItem icon={Link} title={noCopy} disabled={!context.endpoint} onClick={choose(context.copy)}>{t('复制 Telnet 地址', 'Copy Telnet address')}</MenuItem>
        <MenuItem icon={Search} disabled={!online} onClick={choose(() => {
          setSelection(menu.port);
          setHistoryRequest(previous => previous + 1);
        })}>{t('搜索历史', 'Search history')}</MenuItem>
        <MenuItem icon={Download} onClick={choose(() => exportPort(menu.port).catch(failed))}>{t('导出日志', 'Export log')}</MenuItem>
      </Popup>}

    {serviceAnchor && <Popup above anchor={serviceAnchor} width={208} onClose={() => setServiceAnchor(undefined)}>
      <MenuItem icon={RefreshCw} shortcut="F5" disabled={busy} onClick={choose(refresh)}>{t('刷新串口', 'Refresh ports')}</MenuItem>
      {online
        ? <MenuItem icon={RotateCw} title={idleTip} disabled={!hub.idle}
            onClick={choose(() => hub.service('restart'))}>{t('重启后台服务', 'Restart service')}</MenuItem>
        : <MenuItem icon={Power} disabled={busy} onClick={choose(refresh)}>{t('启动后台', 'Start service')}</MenuItem>}
      <MenuItem icon={Settings} shortcut="Ctrl+," onClick={choose(() => setOverlay('settings'))}>{t('全局设置', 'Settings')}</MenuItem>
      <MenuItem icon={Folder} onClick={choose(() => openLogs().catch(failed))}>{t('打开日志目录', 'Open log folder')}</MenuItem>
      <hr />
      <MenuItem icon={Power} title={idleTip} danger disabled={!hub.idle} onClick={choose(() => hub.service('stop'))}>{t('停止后台', 'Stop service')}</MenuItem>
    </Popup>}

    {overlay === 'settings' && <PreferencesDialog prefs={prefs} directory={inventory?.default_log_directory}
      idle={hub.idle} onClose={close} onSave={async (value, logsChanged) => {
        await persist(p => ({ ...p, ...value }));
        close();
        if (logsChanged && hub.idle) await hub.service('restart');
        else if (logsChanged) notify(textFor(value.language)('设置已保存。日志路径和轮转方式将在下次启动后台时生效。',
          'Settings saved. Log folder and rotation changes take effect next time the service starts.'));
      }} />}
    {modal?.kind === 'manage' && modalItem?.connected && <Clients item={modalItem} hub={hub} onClose={close} />}
    {modal?.kind === 'disconnect' && modalItem && <Dialog title={t('断开连接', 'Disconnect')} onClose={close}>
      <section aria-live="polite">
        {blocked ? t(`${modal.port} 暂时无法断开。`, `Cannot disconnect ${modal.port}. `) + blocked
          : t(`停止 ${modal.port} 的采集并关闭 Telnet 入口？`, `Stop capturing ${modal.port} and close its Telnet endpoint?`)}
      </section>
      <footer>
        <button onClick={close}>{t('取消', 'Cancel')}</button>
        {blocked && modalItem.connected && <button onClick={() => setOverlay({ ...modal, kind: 'manage' })}>{t('连接管理', 'Connections')}</button>}
        <button className="danger" disabled={busy || !!blocked}
          onClick={() => { close(); void hub.disconnect(modalItem); }}>{t('断开连接', 'Disconnect')}</button>
      </footer>
    </Dialog>}
    {modal?.kind === 'rename' && <Dialog title={t('重命名', 'Rename')} onClose={close}>
      <form onSubmit={e => {
        e.preventDefault();
        persist(p => {
          const aliases = { ...p.aliases };
          if (alias.trim()) aliases[modal.port] = alias.trim();
          else delete aliases[modal.port];
          return { ...p, aliases };
        }).then(close).catch(failed);
      }}>
        <section><label>{t(`${modal.port} 的显示名称（留空恢复默认）`, `Display name for ${modal.port} (leave blank to reset)`)}
          <input data-focus value={alias} onChange={e => setAlias(e.currentTarget.value)} />
        </label></section>
        <footer>
          <button type="button" onClick={close}>{t('取消', 'Cancel')}</button>
          <button type="submit" className="accent">{t('保存', 'Save')}</button>
        </footer>
      </form>
    </Dialog>}
  </div></TextContext>;

  function choose(callback: () => void) {
    return () => {
      close();
      setServiceAnchor(undefined);
      callback();
    };
  }
}

export default App;
