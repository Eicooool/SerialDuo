import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  ArrowDownToLine, ChevronDown, ChevronUp, Clock3, CodeXml, Copy, Filter, History as HistoryIcon,
  Info, Keyboard, Lock, Pause, Play, Scan, Search, Terminal, Trash2, X,
} from 'lucide-react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { epoch, rpc, type Snapshot, type PortConfig, type Preferences } from './bridge';
import { useText } from './ui/i18n';
import { MenuItem, Popup } from './ui/Popup';
import { Capture, offset, readingView, renderLog, resume, type ReadResult, type History } from './terminal/stream';
import type { InteractiveHandle } from './terminal/Interactive';
import { HistoryPage, Log, selectHit } from './terminal/Log';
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
  const [interactive, setInteractive] = useState(false);
  const [search, setSearch] = useState<'output' | 'history'>();
  const history = search === 'history';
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
  const [pages, setPages] = useState<History[]>([]);
  const [request, setRequest] = useState<{ keyword: string; after?: string; regex: boolean; sensitive: boolean } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const pageFailed = useRef(false);
  const loadOlder = useRef<(() => void) | null>(null);
  const distanceFromEnd = useRef<number | null>(null);
  const [status, setStatus] = useState<Label>('');
  const [message, setMessage] = useState<Label>('');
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
  const searchOrigin = useRef<HTMLElement | null>(null);
  const notice = useRef({ notify, t });
  const after = useRef(getSaved(historyKey) || undefined);
  const generation = useRef(0);
  const newest = pages.at(-1);
  const sameSearch = request?.keyword === query && request.regex === regex && request.sensitive === sensitive;
  const filterText = filter && !(history && regex) ? query : '';
  const latest = useMemo(() => interactive || history ? '' :
    renderLog(capture.frames, null, prefs.encoding, hex, timestamps, filterText, t),
    [interactive, history, prefs.encoding, hex, timestamps, filterText, capture, revision, t]);
  const reading = useMemo(() => ({ text: '' }), [interactive, history, follow, capture, prefs.encoding, hex, timestamps, filterText]);
  const text = follow || history ? latest : readingView(reading.text, latest);
  useLayoutEffect(() => { reading.text = text; }, [reading, text]);

  useLayoutEffect(() => {
    commands.pause = paused && session ? { session, cursor: cursor.current, capture } : undefined;
  }, [commands, paused, session, capture]);
  useLayoutEffect(() => { notice.current = { notify, t }; });
  useLayoutEffect(() => {
    if (!item || !online || paused) return;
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
          else if (!history) setRevision(n => n + 1);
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
    setPages(previous => previous.length ? [] : previous);
    pageFailed.current = false;
    setLoadingOlder(false);
    distanceFromEnd.current = null;
    if (!history || !request || !online) return;
    let stale = false;
    let pending = false;
    setStatus('');
    setMessage(['后台采集不受影响', 'Capture continues in the background.']);
    const args = { port, ...request, encoding: prefs.encoding, hex_view: hex, limit: 200 };
    const loadingTimer = window.setTimeout(() => setStatus(['正在查找…', 'Searching…']), 300);
    async function load(before?: string) {
      if (pending || stale) return;
      pending = true;
      if (before) setLoadingOlder(true);
      try {
        const data = await rpc<History>('search_history', { ...args, before });
        if (stale) return;
        const next = data.before;
        loadOlder.current = next ? () => void load(next) : null;
        pageFailed.current = false;
        if (before) {
          const el = output.current;
          if (el) distanceFromEnd.current = el.scrollHeight - el.scrollTop;
          cancel.current();
          setResult('');
          setPages(previous => [data, ...previous]);
          return;
        }
        setPages([data]);
        setStatus(data.lines.length ? '' : ['没有匹配的历史记录', 'No matches in history']);
        setMessage(args.after ? ['只检索清除后收到的内容', 'Search covers only output received since the last clear.']
          : ['只检索设备输出，留空可查看最近记录', 'Search device output only. Leave blank to see recent entries.']);
      } catch (error) {
        if (stale) return;
        if (before) {
          pageFailed.current = true;
          const { notify, t } = notice.current;
          notify(t('加载更早的记录失败。', 'Could not load older entries. ') + String(error));
          return;
        }
        setStatus(['查询失败', 'Search failed']);
        setMessage(String(error));
      } finally {
        pending = false;
        clearTimeout(loadingTimer);
        if (before && !stale) setLoadingOlder(false);
      }
    }
    void load();
    return () => { stale = true; loadOlder.current = null; clearTimeout(loadingTimer); };
  }, [port, online, history, request, prefs.encoding, hex]);

  function resetHit() {
    cancel.current();
    lastHit.current = null;
    setResult('');
    shell.current?.deselect();
  }

  function closeSearch() {
    resetHit();
    if (history) setFollow(true);
    setQuery('');
    setFilter(false);
    setSearch(undefined);
  }

  function searchHistory(fresh = false) {
    resetHit();
    searchOrigin.current = null;
    setInteractive(false);
    setFollow(true);
    if (fresh) {
      setQuery('');
      setRegex(false);
      setFilter(false);
    }
    setRequest({ keyword: fresh ? '' : query, regex: !fresh && regex, sensitive, after: after.current });
    setSearch('history');
    field.current?.focus();
  }

  function openSearch() {
    if (!port || !online) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && !focused.closest('.term-search')) searchOrigin.current = focused;
    if (!search) {
      if (item) setSearch('output');
      else searchHistory(true);
    }
    field.current?.focus();
    field.current?.select();
  }

  useLayoutEffect(() => {
    if (requests.current === historyRequest) return;
    requests.current = historyRequest;
    searchHistory(true);
  }, [historyRequest]);

  function clear() {
    if (!port || !history && !item) return;
    resetHit();
    if (history) {
      setRequest(null);
      setStatus(['已清空历史显示', 'History view cleared']);
      setMessage(['仅显示清除后收到的内容，原始日志仍可导出', 'Only new output will appear here. You can still export the original log.']);
      // Rust timestamps have nanoseconds. Include all records in the last visible millisecond.
      after.current = new Date().toISOString().replace('Z', '999999Z');
    } else {
      generation.current++;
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
    if (history && (!query || !sameSearch || !newest?.lines.length || pageFailed.current)) {
      resetHit();
      setRequest({ keyword: query, regex, sensitive, after: after.current });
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
      // Counting from the end keeps the selected match stable when older pages arrive.
      lastHit.current = history ? data.pos - data.count : data.pos;
      if (!history) setFollow(false);
      selectHit(output.current, data.hit[0], data.hit[1]);
      setResult(`${data.pos + 1} / ${data.count}`);
    };
    const index = (lastHit.current ?? (backwards ? 0 : -1)) + (backwards ? -1 : 1);
    worker.postMessage({ text: history ? output.current?.textContent ?? '' : text, query, regex, sensitive, index, history, timestamps });
  }

  function scrollToEnd() {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }
  useEffect(() => () => cancel.current(), []);
  useLayoutEffect(() => {
    if (follow && !history) scrollToEnd();
  }, [text, follow, sender, search]);
  useLayoutEffect(() => {
    const el = output.current;
    if (!history || !el || !pages.length) return;
    el.scrollTop = el.scrollHeight - (distanceFromEnd.current ?? 0);
    distanceFromEnd.current = null;
    if (el.scrollHeight <= el.clientHeight && !filterText) loadOlder.current?.();
  }, [pages]);
  useEffect(() => {
    if (history && newest?.lines.length && query && sameSearch) find(true);
  }, [newest]);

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
      if (key === 'escape' && search) {
        closeSearch();
        if (target === field.current) searchOrigin.current?.focus({ preventScroll: true });
      } else if (event.ctrlKey && key === 'f') openSearch();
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
    if (state === 'offline') return [port + t(' 离线', ' is offline'), t('按 Ctrl+F 搜索历史记录', 'Press Ctrl+F to search history.')];
    if (state === 'noMatch') return [t('没有匹配的串口', 'No matching ports'),
      t('试试端口号、别名或硬件描述', 'Try a port number, alias, or hardware description.')];
    if (!port) return [t('等待接入串口', 'Waiting for a serial port'), t('设备接入后会自动显示', 'Devices appear automatically when plugged in.')];
    return [port + t(' 未连接', ' is not connected'),
      t('请确认波特率与通信参数后，点击右上角「连接串口」', 'Check the baud rate and port settings, then click Connect at the top right.')];
  }

  const [title, hint] = placeholder();
  const historyLabel = t('搜索历史', 'Search history');
  const searchLabel = item ? t('搜索', 'Find') : historyLabel;
  const pauseLabel = paused ? t('继续', 'Resume') : t('暂停', 'Pause');
  const backToLive = history && !!item;
  const scrollLabel = backToLive ? t('返回实时', 'Back to live') : t('滚动到末尾', 'Scroll to end');
  const placeholderText = filter ? t('实时过滤', 'Live filter')
    : history ? t('留空查看最近记录', 'Blank for recent lines') : t('查找实时输出', 'Find in live output');
  const bytes = item ? offset(item.cursor_end) : 0;
  const size = bytes < 1000 ? bytes + ' B' : (bytes / (bytes < 1e6 ? 1000 : 1e6)).toFixed(1) + (bytes < 1e6 ? ' KB' : ' MB');
  const empty = history ? !newest?.lines.length : capture.frames.length === 0;
  const menuAction = (action: () => void) => () => { setMenu(undefined); action(); };

  return <section className="term-panel" aria-label={t('串口终端', 'Serial terminal')}>
    <div className="term-toolbar">
      <button className="term-direct" aria-pressed={interactive} disabled={!interactive && (history || paused || !writable)}
        title={t('开启后，终端里的按键和粘贴内容会直接发送到串口', 'When enabled, typing and pasting in the terminal sends data directly to the port.')}
        onClick={() => {
          closeSearch();
          setRegex(false);
          setFollow(true);
          setInteractive(!interactive);
        }}>
        <Keyboard />{t('键盘直输', 'Direct input')}
      </button>
      <button disabled={!active} onClick={() => setSender(!sender)} aria-expanded={sender}>
        <Terminal />{t('指令发送', 'Commands')}
      </button>
      <button className="term-find" title={searchLabel + ' (Ctrl+F)'} disabled={!port || !online} aria-expanded={!!search}
        onClick={search ? closeSearch : openSearch}>
        <Search />{searchLabel}
      </button>
      <button disabled={history || !active} aria-pressed={paused} onClick={() => setPaused(!paused)} title={pauseLabel}>
        {paused ? <Play /> : <Pause />} <span>{pauseLabel}</span>
      </button>
      <button disabled={!item && !history} onClick={clear} title={t('清除 (Ctrl+L)', 'Clear (Ctrl+L)')}><Trash2 /> <span>{t('清除', 'Clear')}</span></button>
      <button onClick={() => {
        if (backToLive) return closeSearch();
        setFollow(true);
        scrollToEnd();
        if (writable && !paused) shell.current?.focus();
      }} disabled={!item && !history} aria-label={scrollLabel}
        title={history ? scrollLabel : t('滚动到末尾并跟随新输出，点击日志行或手动滚动可停止跟随', 'Scroll to the end and follow new output. Click a line or scroll manually to stop following.')}>
        <ArrowDownToLine />{scrollLabel}
      </button>
    </div>
    <div className="term-content" onContextMenu={event => {
      event.preventDefault();
      const selection = window.getSelection();
      const selected = interactive ? shell.current?.selection()
        : output.current?.contains(selection?.anchorNode ?? null) ? selection?.toString() : '';
      setMenu({ x: event.clientX, y: event.clientY, selection: selected || '' });
    }}>
      {search && <div className="term-search" onContextMenu={event => event.stopPropagation()}>
        {item && <button className="term-history" aria-pressed={history} onClick={() => {
          if (!history) return searchHistory();
          resetHit();
          setSearch('output');
          setFollow(true);
          field.current?.focus();
        }}><HistoryIcon />{historyLabel}</button>}
        <input ref={field} autoFocus maxLength={256} placeholder={placeholderText} value={query}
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
        : <pre className="term-log" ref={output} tabIndex={0} aria-label={t('串口输出', 'Serial output')}
            style={{ fontSize: prefs.font_size, overflowAnchor: history ? 'none' : undefined }}
            onPointerDown={event => { if (event.button === 0) setFollow(false); }}
            onScroll={event => { if (history && event.currentTarget.scrollTop <= 48) loadOlder.current?.(); }}
            onWheel={event => {
              if (!event.deltaY || event.ctrlKey) return;
              setFollow(false);
              if (history && event.deltaY < 0 && event.currentTarget.scrollTop <= 48) loadOlder.current?.();
            }}
            onKeyDown={event => {
              if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) setFollow(false);
              if (history && ['ArrowUp', 'PageUp', 'Home'].includes(event.key) && !event.currentTarget.scrollTop) loadOlder.current?.();
            }}>
          {history ? pages.map((page, i) => <HistoryPage key={pages.length - i} page={page} prefs={prefs}
            hex={hex} timestamps={timestamps} filter={filterText} />) : hex ? text : <Log value={text} prefs={prefs} />}
        </pre>}
    </div>
    {(item || history) && <div className="term-info">
      {item && (item.journal_error || item.journal_dropped_events ?
        <span className="term-warning">{t(`日志异常 · 已丢 ${item.journal_dropped_events} 条记录`, `Log error · Dropped: ${item.journal_dropped_events}`)}</span>
        : <><span>RX&nbsp; {size}</span><span>TX&nbsp; {item.write_sequence}{t(' 次', '')}</span><span>{prefs.encoding.toUpperCase()}</span></>)}
      {history && newest && <span role="status">
        {t('历史 ', 'History: ')}{pages.reduce((n, p) => n + p.lines.length, 0)}{t(' 条', '')}
        {loadingOlder ? t(' · 正在加载…', ' · Loading…') : pages[0].before ? t(' · 上滚加载更早记录', ' · Scroll up for older entries')
          : !empty && pages[0].before === null && t(' · 已到最早记录', ' · Oldest entry loaded')}
        {newest.before === undefined && newest.truncated
          ? t(' · 请用新版重启后台以支持翻页', ' · Restart the updated service for paging')
          : pages.some(p => p.incomplete) && t(' · 结果可能不完整', ' · Results may be incomplete')}
      </span>}
      {lock ? <span className="term-lock" title={lock}><Lock size={13} />{t('只读', 'Read-only')} · {lock}</span>
        : interactive && <span className="term-keyboard">{paused || !writable ? t('只读', 'Read-only') : t('键盘输入直达串口', 'Keystrokes go directly to the port')}</span>}
    </div>}
    {active && <Sender visible={sender} writable={writable} send={send}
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
