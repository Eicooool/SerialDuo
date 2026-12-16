import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Activity, ArrowDownToLine, ChevronDown, ChevronUp, Clock3, CodeXml, Copy,
  FileText, Filter, Info, Lock, Pause, Play, Scan, Search, SquareTerminal, Terminal, Trash2, X,
} from 'lucide-react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { epoch, rpc, type Snapshot, type PortConfig, type Preferences } from './bridge';
import { useText } from './ui/i18n';
import { MenuItem, Popup } from './ui/Popup';
import { Capture, offset, readingView, renderLog, resume, type ReadResult, type History } from './terminal/stream';
import type { InteractiveHandle } from './terminal/Interactive';
import { Log, selectHit } from './terminal/Log';
import Sender, { type CommandState } from './terminal/Sender';
import './terminal/terminal.css';

const Interactive = lazy(() => import('./terminal/Interactive'));

interface TerminalProps {
  port: string;
  item?: Snapshot;
  online: boolean;
  busy: boolean;
  config: PortConfig;
  prefs: Preferences;
  state: string;
  historyRequest: number;
  onPresets: (values: string[]) => Promise<void>;
  notify: (message: string) => void;
}

const tabs = [
  ['live', '实时输出', 'Live', Activity], ['history', '历史记录', 'History', FileText],
  ['interactive', '交互终端', 'Terminal', SquareTerminal],
] as const;
type Mode = typeof tabs[number][0];
type Label = string | [string, string];
type PortMemory = CommandState & { pause?: { session: string; cursor: string; capture: Capture } };

function getSaved(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function Unplugged() {
  return <svg width="104" height="104" viewBox="0 0 104 104" fill="none" stroke="#996D5A"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.3" aria-hidden="true">
    <g transform="rotate(45 52 52)">
      <path d="M27 31Q10 52 27 73M77 31Q94 52 77 73" strokeDasharray="4 6" opacity=".7" />
      <path d="M52-17V6M47 11V6h10v5M36 36V21q0-10 10-10h12q10 0 10 10v15zM36 30h32
        M45 36v8M59 36v8M52 121V98M47 93v5h10v-5M36 68V83q0 10 10 10h12q10 0 10-10V68z
        M36 74h32M42 68V58a2.8 2.8 0 0 1 5.6 0v10M56 68V58a2.8 2.8 0 0 1 5.6 0v10" />
    </g>
  </svg>;
}

export default function TerminalPanel(props: TerminalProps) {
  const requests = useRef(0);
  const drafts = useRef(new Map<string, PortMemory>());
  if (!drafts.current.has(props.port)) drafts.current.set(props.port, { history: [] });
  // A different session must never inherit an armed keyboard or a pending write.
  return <PortTerminal key={props.port + ':' + epoch(props.item)} {...props}
    requests={requests} commands={drafts.current.get(props.port)!} />;
}

function PortTerminal({ port, item, online, busy, state, config, prefs, historyRequest, onPresets, notify,
  requests, commands }: TerminalProps & { requests: RefObject<number>; commands: PortMemory }) {
  const t = useText();
  const label = (value: Label) => typeof value === 'string' ? value : t(...value);
  const [mode, setMode] = useState<Mode>('live');
  const history = mode === 'history';
  const interactive = mode === 'interactive';
  const active = !!item?.connected && online;
  const lock = item?.write_lock && item.write_lock !== 'gui' ? item.write_lock : '';
  const writable = active && !lock && !busy;
  const liveKey = 'andi:live:' + port;
  const historyKey = 'andi:history:' + port;
  const session = epoch(item);
  const saved = commands.pause?.session === session ? commands.pause : undefined;
  const [paused, setPaused] = useState(!!saved);
  const [cursor] = useState(() => ({ current: saved?.cursor ?? (item ? resume(item.cursor_start, getSaved(liveKey)) : '') }));
  const [capture, setCapture] = useState(() => saved?.capture ?? new Capture());
  const [revision, setRevision] = useState(0);
  const [follow, setFollow] = useState(true);
  const [sender, setSender] = useState(false);
  const [hex, setHex] = useState(false);
  const [times, setTimes] = useState({ live: false, history: true });
  const timestamps = history ? times.history : times.live;
  const [menu, setMenu] = useState<{x: number; y: number; selection: string}>();
  const [rows, setRows] = useState<History | null>(null);
  const [request, setRequest] = useState<{ keyword: string; after?: string } | null>(null);
  const [status, setStatus] = useState<Label>('');
  const [message, setMessage] = useState<Label>('');
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState('');
  const [regex, setRegex] = useState(false);
  const [sensitive, setSensitive] = useState(false);
  const [filter, setFilter] = useState(false);
  const [result, setResult] = useState<Label>('');
  const lastHit = useRef<number | null>(null);
  const cancel = useRef<() => void>(() => {});
  const shell = useRef<InteractiveHandle>(null);
  const output = useRef<HTMLPreElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const notice = useRef({ notify, t });
  const after = useRef(getSaved(historyKey) || undefined);
  const generation = useRef(0);
  const keyword = filter || regex ? '' : query;
  const filterText = filter ? query : '';
  const latest = useMemo(() => interactive || history && !rows ? '' :
    renderLog(capture.frames, history ? rows : null, prefs.encoding, hex, timestamps, filterText, t),
    [interactive, history, rows, prefs.encoding, hex, timestamps, filterText, capture, revision, t]);
  const reading = useMemo(() => ({ text: '' }), [mode, follow, capture, prefs.encoding, hex, timestamps, filterText]);
  const text = follow || history ? latest : readingView(reading.text, latest);
  useLayoutEffect(() => { reading.text = text; }, [reading, text]);

  useLayoutEffect(() => {
    commands.pause = paused && session ? { session, cursor: cursor.current, capture } : undefined;
  }, [commands, paused, session, capture]);
  useLayoutEffect(() => { notice.current = { notify, t }; });
  useLayoutEffect(() => {
    if (!item || !online || paused || history) return;
    let stopped = false;
    let timer: number;
    const version = generation.current;
    async function poll() {
      let delay = 45;
      try {
        const data = await rpc<ReadResult>('read_output', {
          port, cursor: cursor.current, max_bytes: 65536, wait_seconds: 0,
        });
        if (stopped || generation.current !== version) return;
        cursor.current = data.cursor;
        if (data.base64 || data.bytes_lost) {
          const frame = capture.add(data);
          if (shell.current) shell.current.write(frame);
          else setRevision(n => n + 1);
        }
        if (data.connected === false && !data.has_more) return;
        if (data.has_more) delay = 0;
      } catch (error) {
        if (stopped) return;
        const { notify, t } = notice.current;
        notify(t('读取输出失败。', 'Could not read output. ') + String(error));
        delay = 1000;
      }
      timer = window.setTimeout(poll, delay);
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [port, online, paused, history, capture]);

  useLayoutEffect(() => {
    if (!history || !request || !online) return;
    let stale = false;
    const version = generation.current;
    setStatus('');
    setMessage(['后台采集不受影响', 'Capture continues in the background.']);
    setRows(null);
    const loadingTimer = window.setTimeout(() => setStatus(['正在查找…', 'Searching…']), 300);
    rpc<History>('search_history', { port, ...request, encoding: prefs.encoding, hex_view: hex, limit: 200 })
      .then(data => {
        if (stale || generation.current !== version) return;
        setRows(data);
        setStatus(data.lines.length ? '' : ['没有匹配的历史记录', 'No matches in history']);
        setMessage(request.after ? ['只检索清除后收到的内容', 'Search covers only output received since the last clear.']
          : ['只检索设备输出，留空可查看最近记录', 'Search device output only. Leave blank to see recent entries.']);
      }, error => {
        if (stale || generation.current !== version) return;
        setStatus(['查询失败', 'Search failed']);
        setMessage(String(error));
      }).finally(() => clearTimeout(loadingTimer));
    return () => { stale = true; clearTimeout(loadingTimer); };
  }, [port, online, history, request, prefs.encoding, hex]);

  function resetHit() {
    cancel.current();
    lastHit.current = null;
    setResult('');
    shell.current?.deselect();
  }

  function closeSearch() {
    resetHit();
    if (history && request?.keyword) setRequest({ keyword: '', after: after.current });
    setQuery('');
    setFilter(false);
    setShowSearch(false);
  }

  function openSearch() {
    if (!port || !online) return;
    setShowSearch(true);
    field.current?.focus();
    field.current?.select();
  }

  function tab(next: Mode, focus = false) {
    if (next !== mode) setFollow(true);
    if ((next !== mode && next !== 'history') || focus) closeSearch();
    if (focus) setRegex(false);
    if (next === 'history') {
      setRequest({ keyword: focus ? '' : keyword, after: after.current });
      if (focus) openSearch();
    } else if (next === 'interactive') setSender(false);
    setMode(next);
  }

  useLayoutEffect(() => {
    if (requests.current === historyRequest) return;
    requests.current = historyRequest;
    tab('history', true);
  }, [historyRequest]);

  function clear() {
    if (!port || !history && !item) return;
    generation.current++;
    resetHit();
    if (history) {
      setRequest(null);
      setRows(null);
      setStatus(['已清空历史显示', 'History view cleared']);
      setMessage(['仅显示清除后收到的内容，原始日志仍可导出', 'Only new output will appear here. You can still export the original log.']);
      // Rust timestamps have nanoseconds. Include all records in the last visible millisecond.
      after.current = new Date().toISOString().replace('Z', '999999Z');
    } else {
      if (offset(item!.cursor_end) > offset(cursor.current)) cursor.current = item!.cursor_end;
      setCapture(new Capture());
    }
    try {
      localStorage.setItem(history ? historyKey : liveKey, history ? after.current! : cursor.current);
    } catch {
      notify(t('无法保存清除位置，重新打开窗口后可能显示旧内容。', 'Could not save the clear position. Older output may reappear when you reopen this window.'));
    }
  }

  function find(backwards = false) {
    if (history && request?.keyword !== keyword) {
      resetHit();
      setRequest({ keyword, after: after.current });
      return;
    }
    if (!query) return resetHit();
    if (interactive) {
      const found = shell.current?.find(query, backwards, sensitive);
      if (found) setFollow(false);
      setResult(found ? ['已匹配', 'Found'] : ['无匹配', 'No match']);
      return;
    }
    cancel.current();
    const worker = new Worker(new URL('./terminal/search.worker.ts', import.meta.url), { type: 'module' });
    const timer = window.setTimeout(() => { worker.terminate(); setResult(['正则过于复杂', 'Regex too complex']); }, 1200);
    cancel.current = () => { clearTimeout(timer); worker.terminate(); };
    worker.onmessage = ({ data }) => {
      cancel.current();
      if (!data.hit || !output.current) return setResult(data.error ? ['正则有误', 'Invalid regex'] : ['无匹配', 'No match']);
      lastHit.current = data.pos;
      if (!history) setFollow(false);
      selectHit(output.current, data.hit[0], data.hit[1]);
      setResult(`${data.pos + 1} / ${data.count}`);
    };
    const index = (lastHit.current ?? (backwards ? 0 : -1)) + (backwards ? -1 : 1);
    worker.postMessage({ text, query, regex, sensitive, index });
  }

  function scrollToEnd() {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }
  useEffect(() => () => cancel.current(), []);
  useLayoutEffect(() => {
    if (follow) scrollToEnd();
  }, [text, follow, sender, showSearch]);
  useEffect(() => {
    if (history && rows?.lines.length && query && keyword === request?.keyword) find();
  }, [rows]);

  function selectAll() {
    if (interactive) shell.current?.selectAll();
    else if (output.current) window.getSelection()?.selectAllChildren(output.current);
  }

  useLayoutEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open],.hub-popup')) return;
      const key = event.key.toLowerCase();
      const target = event.target;
      if (key === 'escape' && target instanceof Element && target.closest('.hub-rail, .term-sender')) return;
      if (key === 'escape' && showSearch) {
        closeSearch();
        if (target === field.current && !paused && writable) shell.current?.focus();
      } else if (key === 'escape' && history) tab('live');
      else if (event.ctrlKey && key === 'f') openSearch();
      else if (event.ctrlKey && key === 'l') clear();
      else if (event.ctrlKey && key === 'a' && event.target === output.current) selectAll();
      else return;
      event.preventDefault();
      event.stopPropagation();
    }
    document.addEventListener('keydown', shortcut, true);
    return () => document.removeEventListener('keydown', shortcut, true);
  });

  async function send(payload: Record<string, unknown>) {
    if (!writable || !item) throw new Error(t('串口当前为只读。', 'The port is read-only.'));
    const reply = await rpc<{written: number}>('send', { ...payload, port, expected_epoch: epoch(item) });
    if (!reply.written) throw new Error(t('写入结果未确认，请检查设备状态。', 'Write unconfirmed. Check the device.'));
  }

  function placeholder() {
    if (history) return [label(status), label(message)];
    if (state === 'retrying') return [t(port + ' 重连中', 'Reconnecting to ' + port),
      t('正在等待设备重新接入，可随时取消重连', 'Waiting for the device. You can cancel at any time.')];
    if (item && !item.connected) return [t('连接已断开', 'Disconnected'), t('请检查设备后重新连接', 'Check the device and reconnect.')];
    if (active) return [t('正在监听 ' + port, 'Listening on ' + port), t('等待设备输出', 'Waiting for device output')];
    if (state === 'offline') return [port + t(' 离线', ' is offline'), t('仍可查看历史记录', 'History is still available.')];
    if (state === 'noMatch') return [t('没有匹配的串口', 'No matching ports'),
      t('试试端口号、别名或硬件描述', 'Try a port number, alias, or hardware description.')];
    if (!port) return [t('等待接入串口', 'Waiting for a serial port'), t('设备接入后会自动显示', 'Devices appear automatically when plugged in.')];
    return [port + t(' 未连接', ' is not connected'),
      t('请确认波特率与通信参数后，点击右上角「连接串口」', 'Check the baud rate and port settings, then click Connect at the top right.')];
  }

  const [title, hint] = placeholder();
  const searchLabel = t('搜索 (Ctrl+F)', 'Find (Ctrl+F)');
  const pauseLabel = paused ? t('继续', 'Resume') : t('暂停', 'Pause');
  const scrollLabel = t('滚动到末尾', 'Scroll to end');
  const bytes = item ? offset(item.cursor_end) : 0;
  const size = bytes < 1000 ? bytes + ' B' : (bytes / (bytes < 1e6 ? 1000 : 1e6)).toFixed(1) + (bytes < 1e6 ? ' KB' : ' MB');
  const empty = history ? !rows?.lines.length : capture.frames.length === 0;
  const menuAction = (action: () => void) => () => { setMenu(undefined); action(); };

  return <section className="term-panel" aria-label={t('串口终端', 'Serial terminal')}>
    <div className="term-toolbar">
      <div role="tablist">
        {tabs.map(([id, zh, en, Icon]) => <button key={id} role="tab" aria-selected={mode === id}
          disabled={id === 'history' ? !online || !port : id === 'interactive' && !active}
          onClick={() => tab(id)} title={id === 'interactive' ? t('切换后可直接键入，按键将发送到串口', 'Keystrokes go directly to the serial port in this tab.') : t(zh, en)}>
          <Icon size={18} /><span>{t(zh, en)}</span>
        </button>)}
      </div>
      <button title={searchLabel} disabled={!port || !online} aria-expanded={showSearch} onClick={showSearch ? closeSearch : openSearch}>
        <Search /> <span>{searchLabel}</span>
      </button>
      <button disabled={history || !active} aria-pressed={paused} onClick={() => setPaused(!paused)} title={pauseLabel}>
        {paused ? <Play /> : <Pause />} <span>{pauseLabel}</span>
      </button>
      <button onClick={clear} title={t('清除', 'Clear')}><Trash2 /> <span>{t('清除', 'Clear')}</span></button>
      <button onClick={() => {
        setFollow(true);
        scrollToEnd();
        if (writable && !paused) shell.current?.focus();
      }} aria-label={scrollLabel}
        title={t('滚动到末尾并跟随新输出，点击日志行或手动滚动可停止跟随', 'Scroll to the end and follow new output. Click a line or scroll manually to stop following.')}>
        <ArrowDownToLine /> <span>{scrollLabel}</span>
      </button>
    </div>
    <div className="term-content" onContextMenu={event => {
      event.preventDefault();
      const selection = window.getSelection();
      const selected = interactive ? shell.current?.selection()
        : output.current?.contains(selection?.anchorNode ?? null) ? selection?.toString() : '';
      setMenu({ x: event.clientX, y: event.clientY, selection: selected || '' });
    }}>
      {showSearch && <div className="term-search" onContextMenu={event => event.stopPropagation()}>
        <input ref={field} autoFocus maxLength={256} placeholder={filter ? t('实时过滤', 'Live filter') : t('查找内容', 'Find')} value={query}
          aria-label={t('查找内容', 'Find')} onChange={e => { resetHit(); setQuery(e.target.value); }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) find(event.shiftKey);
          }} />
        <small>{label(result)}</small>
        <button title={t('区分大小写', 'Match case')} aria-pressed={sensitive} onClick={() => { resetHit(); setSensitive(!sensitive); }}>Aa</button>
        {!interactive && <>
          <button title={t('正则表达式', 'Regular expression')} aria-pressed={regex} onClick={() => { resetHit(); setRegex(!regex); }}>.*</button>
          <button title={t('实时过滤', 'Live filter')} aria-pressed={filter} onClick={() => { resetHit(); setFilter(!filter); }}><Filter /></button>
        </>}
        <button title={t('上一个 (Shift+Enter)', 'Previous (Shift+Enter)')} onClick={() => find(true)}><ChevronUp /></button>
        <button title={t('下一个 (Enter)', 'Next (Enter)')} onClick={() => find()}><ChevronDown /></button>
        <button title={t('关闭 (Esc)', 'Close (Esc)')} onClick={closeSearch}><X /></button>
      </div>}
      {interactive ? <Suspense fallback={<div className="term-empty">{t('正在打开终端…', 'Opening terminal…')}</div>}>
          <Interactive key={generation.current} ref={shell} initial={capture.frames} prefs={prefs}
            writable={writable && !paused} follow={follow} onUnfollow={() => setFollow(false)}
            send={text => send({ text, encoding: prefs.encoding })} notify={notify} />
        </Suspense>
        : empty ? title && <div className="term-empty">
          <Unplugged /><strong>{title}</strong><span>{hint}</span>
          {!history && !active && port && state === 'idle' && <small><Info size={16} />
            {t(`提示: 当前波特率 ${config.baudrate} · 待命状态`, `${config.baudrate} baud · Ready`)}</small>}
        </div>
        : <pre className="term-log" ref={output} tabIndex={0} aria-label={t('串口输出', 'Serial output')} style={{ fontSize: prefs.font_size }}
            onPointerDown={event => { if (event.button === 0) setFollow(false); }}
            onWheel={event => { if (event.deltaY && !event.ctrlKey) setFollow(false); }}
            onKeyDown={event => {
              if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) setFollow(false);
            }}>
          {hex ? text : <Log value={text} prefs={prefs} />}
        </pre>}
    </div>
    {(item || history) && <div className="term-info">
      {item && (item.journal_error || item.journal_dropped_events ?
        <span className="term-warning">{t(`日志异常 · 已丢 ${item.journal_dropped_events} 条记录`, `Log error · Dropped: ${item.journal_dropped_events}`)}</span>
        : <><span>RX&nbsp; {size}</span><span>TX&nbsp; {item.write_sequence}{t(' 次', '')}</span><span>{prefs.encoding.toUpperCase()}</span></>)}
      {history && rows && <span>{t(`历史 ${rows.lines.length} 条`, `History: ${rows.lines.length}`)}{rows.truncated && t(' · 结果可能不完整', ' · Results may be incomplete')}</span>}
      {lock ? <span className="term-lock" title={lock}><Lock size={13} />{t('只读', 'Read-only')} · {lock}</span>
        : interactive && <span className="term-keyboard">{paused || !writable ? t('只读', 'Read-only') : t('键盘输入直达串口', 'Keystrokes go directly to the port')}</span>}
      {active && !interactive && <button onClick={() => setSender(!sender)} aria-expanded={sender}>
        <Terminal size={16} />{t('指令发送', 'Commands')}
      </button>}
    </div>}
    {active && <Sender visible={sender && !interactive} writable={writable} send={send}
      prefs={prefs} commands={commands} onPresets={onPresets} notify={notify} />}
    {menu && <Popup width={238} x={menu.x} y={menu.y} onClose={() => setMenu(undefined)}>
      <MenuItem icon={Copy} shortcut="Ctrl+C" disabled={!menu.selection} onClick={menuAction(() =>
        void writeText(menu.selection).catch(error => notify(String(error))))}>{t('复制选中', 'Copy selection')}</MenuItem>
      <MenuItem icon={Scan} shortcut="Ctrl+A" onClick={menuAction(selectAll)}>{t('全选', 'Select all')}</MenuItem>
      <hr />
      <MenuItem icon={Search} shortcut="Ctrl+F" onClick={menuAction(openSearch)}>{t('查找内容', 'Find')}</MenuItem>
      {!interactive && <>
        <MenuItem icon={Clock3} checked={timestamps} onClick={menuAction(() =>
          setTimes({ ...times, [history ? 'history' : 'live']: !timestamps }))}>{t('显示时间戳', 'Show timestamps')}</MenuItem>
        <MenuItem icon={CodeXml} checked={hex} onClick={menuAction(() => { resetHit(); setHex(!hex); })}>{t('切换 HEX 显示', 'Hex view')}</MenuItem>
      </>}
      <hr />
      <MenuItem icon={Trash2} shortcut="Ctrl+L" onClick={menuAction(clear)}>{t('清空屏幕', 'Clear screen')}</MenuItem>
    </Popup>}
  </section>;
}
