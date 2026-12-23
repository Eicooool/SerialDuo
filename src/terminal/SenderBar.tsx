import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { BookMarked, ChevronDown, Radio, Repeat, Send, SlidersHorizontal, Square, X } from 'lucide-react';
import type { Encoding, LineEnding } from '../bridge';
import { hubStore, useHubSelector } from '../store/hubStore';
import { broadcastTargets, useLayoutStore } from '../store/layoutStore';
import { sessionPool, usePortSession } from '../store/sessionPool';
import { noticeStore } from '../store/noticeStore';
import { useText } from '../ui/i18n';
import { MenuItem, Popup } from '../ui/Popup';
import { resolveDeviceProfile } from '../ui/ports';
import {
  MAX_SEND_BYTES,
  encodeCommand,
  encodedByteLength,
  parseHexString,
} from './stream';

export interface SenderBarProps {
  port: string;
  encoding: Encoding;
  writable: boolean;
  connected: boolean;
  onToggleCommandDrawer?: () => void;
}

const ENDING_LIST: readonly LineEnding[] = ['\r\n', '\r', '\n', ''];

export function SenderBar({
  port,
  encoding,
  writable,
  connected,
  onToggleCommandDrawer,
}: SenderBarProps) {
  const t = useText();
  const session = usePortSession(port);
  const { openPorts, devices, profiles, settings, commands } = useHubSelector(s => ({
    openPorts: s.openPorts,
    devices: s.devices,
    profiles: s.profiles,
    settings: s.settings,
    commands: s.commands,
  }));
  const layout = useLayoutStore();
  const { sender } = session;

  const entryRef = useRef<HTMLTextAreaElement>(null);
  const previous = useRef({ port, sender });
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [slashOpen, setSlashOpen] = useState(false);
  const [endingAnchor, setEndingAnchor] = useState<HTMLElement | null>(null);
  const [sending, setSending] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const historyIdxRef = useRef(-1);
  const savedDraftRef = useRef('');
  const sendingRef = useRef(false);

  const activeEnding: LineEnding = sender.hexMode ? sender.hexEnding : sender.lastTextEnding;
  const multiline = sender.multi || sender.draft.includes('\n');

  const targets = layout.broadcast ? broadcastTargets(layout.panes, openPorts) : [port];
  const isBroadcasting = targets.length === 2;
  const ready = writable && connected && targets.length > 0 &&
    (!layout.paneMaximized || layout.panes[layout.activePane] === port);

  // Reset history navigation cursor when switching ports
  useEffect(() => {
    historyIdxRef.current = -1;
    savedDraftRef.current = '';
    setSlashOpen(false);
    setEndingAnchor(null);
    setOptionsOpen(false);
  }, [port]);

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { port, sender };
    if (before.port !== port || !sender.open) return;
    if (!before.sender.open || before.sender.fillRevision !== sender.fillRevision) {
      historyIdxRef.current = -1;
      entryRef.current?.focus();
    }
  }, [sender, port]);

  // Compute live encoded byte count & validation state [F14]
  const validation = useMemo(() => {
    if (!sender.hexMode) {
      let normalized = sender.draft;
      if (activeEnding === '\r\n') normalized = normalized.replace(/\r?\n/g, '\r\n');
      else if (activeEnding === '\r') normalized = normalized.replace(/\r?\n/g, '\r');
      const bytes = encodedByteLength(normalized + activeEnding, encoding);
      return {
        bytes,
        valid: bytes >= 1 && bytes <= MAX_SEND_BYTES,
        error: bytes > MAX_SEND_BYTES ? 'oversize' : bytes === 0 ? 'empty' : null,
      };
    }

    try {
      const hexBytes = parseHexString(sender.draft, t);
      const endingBytes = activeEnding ? new TextEncoder().encode(activeEnding).byteLength : 0;
      const bytes = hexBytes.length + endingBytes;
      return {
        bytes,
        valid: bytes >= 1 && bytes <= MAX_SEND_BYTES,
        error: bytes > MAX_SEND_BYTES ? 'oversize' : bytes === 0 ? 'empty' : null,
      };
    } catch {
      return {
        bytes: 0,
        valid: false,
        error: 'hex',
      };
    }
  }, [sender.draft, sender.hexMode, activeEnding, encoding, t]);

  function endingLabel(ending: LineEnding): string {
    if (ending === '\r\n') return 'CRLF';
    if (ending === '\r') return 'CR';
    if (ending === '\n') return 'LF';
    return t('无', 'None');
  }

  function updateDraft(nextDraft: string) {
    historyIdxRef.current = -1;
    sessionPool.updateSender(port, { draft: nextDraft });
  }

  function setActiveEnding(ending: LineEnding) {
    if (sender.hexMode) {
      sessionPool.updateSender(port, { hexEnding: ending });
    } else {
      sessionPool.updateSender(port, { lastTextEnding: ending });
    }
  }

  async function sendOnce(clearDraftAfter: boolean) {
    if (sendingRef.current || !ready) return;

    const getPortProfile = (targetPort: string) => {
      const dev = devices.find(d => d.port === targetPort);
      return resolveDeviceProfile(targetPort, dev?.hwid, profiles.values(), dev?.usb_location);
    };

    const prepared: Array<{ targetPort: string; encoded: ReturnType<typeof encodeCommand>; opts: { char_delay_ms?: number; line_delay_ms?: number } }> = [];
    try {
      for (const targetPort of targets) {
        const prof = getPortProfile(targetPort);
        const targetEncoding = targetPort === port ? encoding : (prof?.encoding ?? settings.encoding);
        const encoded = encodeCommand(sender.draft, sender.hexMode, activeEnding, targetEncoding, t);
        prepared.push({
          targetPort,
          encoded,
          opts: {
            ...(prof?.send_delay_char_ms && prof.send_delay_char_ms > 0 ? { char_delay_ms: prof.send_delay_char_ms } : {}),
            ...(prof?.send_delay_line_ms && prof.send_delay_line_ms > 0 ? { line_delay_ms: prof.send_delay_line_ms } : {}),
          },
        });
      }
    } catch (err) {
      noticeStore.push({
        level: 'warn',
        port,
        title: t('发送内容校验失败', 'Invalid send payload'),
        detail: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const originalDraft = sender.draft;
    sendingRef.current = true;
    setSending(true);
    try {
      const settled = await Promise.allSettled(
        prepared.map(({ targetPort, encoded, opts }) =>
          encoded.kind === 'text'
            ? hubStore.sendText(targetPort, encoded.text, encoded.newline, encoded.encoding, opts)
            : hubStore.sendBytes(targetPort, encoded.base64, opts),
        ),
      );
      const okPorts: string[] = [];
      const failPorts: string[] = [];
      settled.forEach((res, idx) => {
        const targetPort = prepared[idx].targetPort;
        if (res.status === 'fulfilled') okPorts.push(targetPort);
        else failPorts.push(targetPort);
      });
      const unchanged = sessionPool.peek(port)?.sender === sender;
      if (originalDraft) {
        for (const okPort of okPorts) {
          sessionPool.pushSendHistory(okPort, originalDraft);
        }
      }
      if (failPorts.length > 0 && okPorts.length > 0) {
        noticeStore.push({
          level: 'warn',
          title: t('广播部分成功', 'Broadcast partially succeeded'),
          detail: t(
            `已发送：${okPorts.join(', ')}；失败：${failPorts.join(', ')}`,
            `Sent: ${okPorts.join(', ')}; Failed: ${failPorts.join(', ')}`,
          ),
        });
      }
      if (failPorts.length === 0) {
        if (unchanged && clearDraftAfter && !sender.repeatEnabled && originalDraft) {
          historyIdxRef.current = -1;
          sessionPool.updateSender(port, { draft: '' });
        }
      } else if (sender.repeatEnabled) {
        sessionPool.updateSender(port, { repeatEnabled: false });
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  const sendOnceRef = useRef(sendOnce);
  sendOnceRef.current = sendOnce;

  // A timer belongs to one mounted sender, payload and set of port sessions.
  const [first, second] = targets;
  const firstEpoch = first && openPorts.get(first)?.epoch;
  const secondEpoch = second && openPorts.get(second)?.epoch;
  useLayoutEffect(() => () => {
    if (sessionPool.peek(port)?.sender.repeatEnabled) {
      sessionPool.updateSender(port, { repeatEnabled: false });
    }
  }, [port, first, second, firstEpoch, secondEpoch, sender.draft, sender.hexMode, activeEnding, encoding]);

  useLayoutEffect(() => {
    if (!sender.repeatEnabled) return;
    if (!ready || !validation.valid) {
      sessionPool.updateSender(port, { repeatEnabled: false });
      return;
    }
    const intervalMs = Math.max(50, Math.min(600_000, sender.repeatIntervalMs || 1000));
    const timer = window.setInterval(() => {
      void sendOnceRef.current(false);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [sender.repeatEnabled, sender.repeatIntervalMs, ready, validation.valid, port]);

  const activeProfileId = useMemo(() => {
    const dev = devices.find(d => d.port === port);
    return resolveDeviceProfile(port, dev?.hwid, profiles.values(), dev?.usb_location)?.id ?? null;
  }, [port, devices, profiles]);

  const slashMatches = useMemo(() => {
    if (!slashOpen || !sender.draft.startsWith('/')) return [];
    const needle = sender.draft.slice(1).trim().toLowerCase();
    return commands
      .filter(c => (c.profile_id === null || c.profile_id === activeProfileId))
      .filter(c => !needle || c.name.toLowerCase().includes(needle) || c.payload.toLowerCase().includes(needle))
      .slice(0, 6);
  }, [slashOpen, sender.draft, commands, activeProfileId]);
  const activeSlash = Math.min(slashIdx, slashMatches.length - 1);
  const slashRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    slashRef.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
  }, [activeSlash, sender.draft]);

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;

    if (slashMatches.length > 0) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setSlashOpen(false);
        return;
      }
      if (event.key === 'ArrowDown' && !event.shiftKey) {
        event.preventDefault();
        setSlashIdx(i => Math.min(slashMatches.length - 1, i + 1));
        return;
      }
      if (event.key === 'ArrowUp' && !event.shiftKey) {
        event.preventDefault();
        setSlashIdx(i => Math.max(0, i - 1));
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey) {
        event.preventDefault();
        if (!event.repeat) sessionPool.fillCommand(port, slashMatches[activeSlash]);
        setSlashOpen(false);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey && (event.ctrlKey || !multiline)) {
      event.preventDefault();
      if (!event.repeat) void sendOnce(true);
      return;
    }

    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;

    const field = event.currentTarget;
    const history = sender.history;
    if (history.length === 0) return;

    const atFirstLine = !sender.draft.slice(0, field.selectionStart).includes('\n');
    const atLastLine = !sender.draft.slice(field.selectionEnd).includes('\n');

    if (event.key === 'ArrowUp' && atFirstLine) {
      const nextIdx = historyIdxRef.current + 1;
      if (nextIdx >= history.length) return;
      event.preventDefault();
      if (historyIdxRef.current === -1) {
        savedDraftRef.current = sender.draft;
      }
      historyIdxRef.current = nextIdx;
      const value = history[nextIdx];
      sessionPool.updateSender(port, { draft: value });
      requestAnimationFrame(() => field.setSelectionRange(value.length, value.length));
    } else if (event.key === 'ArrowDown' && atLastLine) {
      if (historyIdxRef.current < 0) return;
      event.preventDefault();
      const nextIdx = historyIdxRef.current - 1;
      historyIdxRef.current = nextIdx;
      const value = nextIdx < 0 ? savedDraftRef.current : history[nextIdx];
      sessionPool.updateSender(port, { draft: value });
      requestAnimationFrame(() => field.setSelectionRange(value.length, value.length));
    }
  }

  if (!sender.open) return null;

  const canSend = ready && validation.valid && !sending;
  const invalid = validation.error === 'oversize' || validation.error === 'hex';
  const optionsLabel = t('发送选项（命令库、定时、多行、HEX）', 'Send options (commands, repeat, multiline, HEX)');

  return (
    <div className="term-composer-wrap">
      {slashMatches.length > 0 && (
        <div ref={slashRef} className="sd-slash-popup" role="listbox" aria-label={t('快捷命令补全', 'Quick commands')}>
          {slashMatches.map((cmd, idx) => (
            <button
              key={cmd.id}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={idx === activeSlash}
              className={`sd-slash-item${idx === activeSlash ? ' is-active' : ''}`}
              onMouseMove={() => setSlashIdx(idx)}
              onMouseDown={e => e.preventDefault()}
              onClick={() => {
                sessionPool.fillCommand(port, cmd);
                setSlashOpen(false);
              }}
            >
              <span>{cmd.name}</span>
              <code>{cmd.payload}</code>
            </button>
          ))}
        </div>
      )}
      <div className="term-sender" data-broadcast={isBroadcasting || undefined}>
        <div className="term-sender-main">
          <span className="sd-composer-prompt" aria-hidden="true">&gt;</span>
          <textarea
            ref={entryRef}
            rows={multiline ? 3 : 1}
            aria-label={t('串口指令输入', 'Serial command input')}
            aria-invalid={invalid}
            spellCheck={false}
            value={sender.draft}
            onKeyDown={handleKeyDown}
            onBlur={() => setSlashOpen(false)}
            onChange={e => {
              setSlashOpen(e.target.value.startsWith('/'));
              setSlashIdx(0);
              updateDraft(e.target.value);
            }}
            placeholder={
              sender.hexMode
                ? t('输入 HEX 字节，如 AA BB CC...', 'Enter HEX bytes, e.g. AA BB CC...')
                : multiline
                  ? t('多行命令 · Ctrl+Enter 发送', 'Multiline · Ctrl+Enter to send')
                  : t('输入串口指令，或键入 / 唤起命令库...', 'Type command, or / for library...')
            }
            title={
              sender.hexMode
                ? t('输入 HEX 字节，如 AA BB CC（空内容配换行可发裸换行）', 'HEX bytes, e.g. AA BB CC')
                : multiline
                  ? t('多行指令 · Ctrl+Enter 发送 · 空回车可唤醒 Shell', 'Multiline · Ctrl+Enter to send · Empty Enter wakes shell')
                  : t('输入指令 · Enter 发送（支持空回车） · ↑ ↓ 历史', 'Type command · Enter to send (empty Enter allowed) · ↑ ↓ history')
            }
          />
          <div className="sd-seg-mini" role="group" aria-label={t('发送格式', 'Send format')}>
            <button
              type="button"
              className={!sender.hexMode ? 'is-active' : undefined}
              onClick={() => sessionPool.updateSender(port, { hexMode: false })}
            >
              TEXT
            </button>
            <button
              type="button"
              className={sender.hexMode ? 'is-active' : undefined}
              onClick={() => sessionPool.updateSender(port, { hexMode: true })}
            >
              HEX
            </button>
          </div>
          <button
            type="button"
            className="sd-format-compact"
            title={t('切换 TEXT / HEX', 'Switch TEXT / HEX')}
            aria-pressed={sender.hexMode}
            onClick={() => sessionPool.updateSender(port, { hexMode: !sender.hexMode })}
          >
            {sender.hexMode ? 'HEX' : 'TEXT'}
          </button>
          <button
            type="button"
            className="term-sender-options"
            title={optionsLabel}
            aria-label={optionsLabel}
            aria-expanded={optionsOpen}
            onClick={() => setOptionsOpen(!optionsOpen)}
          >
            <SlidersHorizontal size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="term-ending"
            aria-label={t(`选择追加换行符，当前 ${endingLabel(activeEnding)}`, `Select line ending, current ${endingLabel(activeEnding)}`)}
            aria-haspopup="menu"
            aria-expanded={Boolean(endingAnchor)}
            onClick={e => setEndingAnchor(endingAnchor ? null : e.currentTarget)}
          >
            <span>{endingLabel(activeEnding)}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`term-send${isBroadcasting ? ' term-send-broadcast' : ''}`}
            disabled={!canSend}
            onClick={() => void sendOnce(true)}
            aria-label={
              isBroadcasting
                ? t(`向 ${targets.length} 个串口广播发送`, `Broadcast to ${targets.length} ports`)
                : t('发送指令', 'Send command')
            }
            title={
              !connected
                ? t('串口未连接（草稿已保留）', 'Port disconnected (draft preserved)')
                : !writable
                  ? t('当前只读或被写锁占用', 'Port is read-only or write-locked')
                  : undefined
            }
          >
            {isBroadcasting ? <Radio size={14} /> : <Send className="sd-send-icon" size={14} />}
            <span>
              {sending
                ? t('发送中', 'Sending')
                : isBroadcasting
                  ? t(`广播 (${targets.length})`, `Broadcast (${targets.length})`)
                  : t('发送', 'Send')}
            </span>
          </button>
          <button
            type="button"
            className="sd-composer-hide"
            title={t('隐藏悬浮发送舱 (Ctrl+Shift+B)', 'Hide composer (Ctrl+Shift+B)')}
            aria-label={t('隐藏发送栏 (Ctrl+Shift+B)', 'Hide sender bar (Ctrl+Shift+B)')}
            onClick={() => sessionPool.updateSender(port, { open: false })}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>

      <div className="term-sender-controls" data-expanded={optionsOpen}>
        {onToggleCommandDrawer && (
          <button
            type="button"
            className="term-sender-cmd-btn"
            aria-expanded={layout.inspectorOpen && layout.inspectorTab === 'commands'}
            aria-label={t('展开或收起命令库抽屉', 'Toggle command library drawer')}
            onClick={onToggleCommandDrawer}
          >
            <BookMarked size={14} />
            <span>{t('命令库', 'Commands')}</span>
          </button>
        )}

        <span
          className="term-byte-counter"
          data-error={invalid || undefined}
          title={t(
            `按 ${encoding.toUpperCase()} 编码后的真实字节数（上限 65,536 字节）`,
            `Encoded byte length in ${encoding.toUpperCase()} (max 65,536 bytes)`,
          )}
        >
          {validation.error === 'hex'
            ? t('HEX 格式有误', 'Invalid HEX')
            : `${validation.bytes} / 65536 B (${encoding.toUpperCase()})`}
        </span>

        <label className="term-sender-check">
          <input
            type="checkbox"
            checked={sender.repeatEnabled}
            disabled={!sender.repeatEnabled && (!ready || !validation.valid)}
            onChange={e =>
              sessionPool.updateSender(port, { repeatEnabled: e.target.checked })
            }
          />
          {sender.repeatEnabled ? <Square size={12} /> : <Repeat size={13} />}
          <span>{t('定时', 'Repeat')}</span>
        </label>

        <input
          type="number"
          className="term-repeat-ms"
          min={50}
          max={600000}
          step={50}
          aria-label={t('定时发送周期（毫秒）', 'Repeat interval in milliseconds')}
          value={sender.repeatIntervalMs}
          onChange={e => {
            const val = Math.max(50, Math.min(600000, Number(e.target.value) || 1000));
            sessionPool.updateSender(port, { repeatIntervalMs: val });
          }}
        />
        <span className="term-repeat-unit">ms</span>

        <label className="term-sender-check">
          <input
            type="checkbox"
            checked={multiline}
            disabled={sender.draft.includes('\n')}
            onChange={e => sessionPool.updateSender(port, { multi: e.target.checked })}
          />
          <span>{t('多行', 'Multiline')}</span>
        </label>

        <label className="term-sender-check">
          <input
            type="checkbox"
            checked={sender.hexMode}
            onChange={e => {
              // F14: Toggling HEX preserves lastTextEnding cleanly!
              sessionPool.updateSender(port, { hexMode: e.target.checked });
            }}
          />
          <span>HEX</span>
        </label>
      </div>

      {endingAnchor && (
        <Popup
          above
          anchor={endingAnchor}
          width={132}
          onClose={() => setEndingAnchor(null)}
        >
          {ENDING_LIST.map(ending => (
            <MenuItem
              key={ending || 'none'}
              checked={activeEnding === ending}
              onClick={() => {
                setActiveEnding(ending);
                setEndingAnchor(null);
              }}
            >
              {ending === '\r\n'
                ? 'CRLF (\\r\\n)'
                : ending === '\r'
                  ? 'CR (\\r)'
                  : ending === '\n'
                    ? 'LF (\\n)'
                    : t('无 (None)', 'None')}
            </MenuItem>
          ))}
        </Popup>
      )}
      </div>
    </div>
  );
}

export default SenderBar;
