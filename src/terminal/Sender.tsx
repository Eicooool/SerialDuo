import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronUp, Send } from 'lucide-react';
import type { Preferences } from '../bridge';
import { useText } from '../ui/i18n';
import { Dialog, MenuItem, Popup } from '../ui/Popup';
import { command } from './stream';

interface Draft { text: string; hex: boolean; ending: string }
export type CommandState = { history: Draft[]; draft?: Draft; multi?: boolean };
const empty = { text: '', hex: false, ending: '\r\n' };

interface SenderProps {
  prefs: Preferences;
  visible: boolean;
  writable: boolean;
  commands: CommandState;
  send: (args: Record<string, unknown>) => Promise<void>;
  onPresets: (values: string[]) => Promise<void>;
  notify: (message: string) => void;
}

export default function Sender({ prefs, visible, writable, commands, send, onPresets, notify }: SenderProps) {
  const t = useText();
  const endings = new Map([['\r\n', 'CRLF'], ['\n', 'LF'], ['', t('无', 'None')]]);
  const editLabel = t('编辑快捷指令', 'Edit presets');
  const { history } = commands;
  const entry = useRef<HTMLTextAreaElement>(null);
  const [draft, showDraft] = useState(commands.draft ?? empty);
  const [multi, setMulti] = useState(commands.multi ?? false);
  const [pending, setPending] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement>();
  const [editing, setEditing] = useState<{ index: number; slots: string[] }>();
  const [failure, setFailure] = useState('');
  const offset = useRef(0);
  const slots = [0, 1, 2].map(i => prefs.presets[i] || '');
  const multiline = draft.text.includes('\n');

  useLayoutEffect(() => {
    if (visible) entry.current?.focus();
  }, [visible]);

  function setDraft(next: Draft) {
    offset.current = 0;
    commands.draft = next;
    showDraft(next);
  }

  async function submit() {
    if (pending || !writable) return;
    const next = offset.current && commands.draft?.text ? commands.draft : { ...draft, text: '' };
    setPending(true);
    try {
      const payload = command(draft.text, draft.hex, draft.ending, prefs.encoding, t);
      // 切换串口时不能把正在发送的内容恢复成待发草稿。
      setDraft(next);
      await send(payload);
      const previous = history.at(-1);
      if (previous?.text !== draft.text || previous.hex !== draft.hex || previous.ending !== draft.ending) {
        history.push(draft);
        if (history.length > 50) history.shift();
      }
    } catch (error) {
      if (commands.draft === next && !next.text) setDraft(draft);
      notify(String(error));
    } finally {
      setPending(false);
    }
  }

  function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey && (event.ctrlKey || !multi && !multiline)) {
      event.preventDefault();
      if (!event.repeat) void submit();
      return;
    }
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    const field = event.currentTarget;
    const up = event.key === 'ArrowUp' && !draft.text.slice(0, field.selectionStart).includes('\n');
    const down = event.key === 'ArrowDown' && !draft.text.slice(field.selectionEnd).includes('\n');
    if (!up && !down) return;
    const next = offset.current + (up ? 1 : -1);
    if (next < 0 || next > history.length) return;
    event.preventDefault();
    offset.current = next;
    const value = next ? history[history.length - next] : commands.draft ?? empty;
    showDraft(value);
    requestAnimationFrame(() => field.setSelectionRange(value.text.length, value.text.length));
  }

  function edit(index: number) {
    setFailure('');
    setEditing({ slots, index });
  }

  return <div className="term-sender" hidden={!visible}>
    <div>
      <textarea rows={multi || multiline ? 3 : 1} ref={entry} aria-label={t('串口指令', 'Serial command')} spellCheck={false}
        value={draft.text} onKeyDown={keys} onChange={e => setDraft({ ...draft, text: e.target.value })}
        placeholder={multi || multiline ? t('输入多行指令，Ctrl+Enter 发送', 'Multiline command · Ctrl+Enter to send')
          : t('输入指令，Enter 发送 · ↑ ↓ 历史记录', 'Type a command · Enter to send · ↑ ↓ history')} />
      <button className="term-send" disabled={pending || !writable} onClick={submit}>
        <Send size={15} />{pending ? t('发送中', 'Sending') : t('发送', 'Send')}
      </button>
    </div>
    <div className="term-presets">
      <span>{t('快捷指令', 'Presets')}</span>
      {slots.map((text, i) => <button key={i} className="term-slot" title={text || editLabel}
        onClick={() => {
          if (!text) return edit(i);
          setDraft({ ...draft, text });
          entry.current?.focus();
        }}>{text || t('+ 指令 ', '+ Preset ') + (i + 1)}</button>)}
      <button onClick={() => edit(0)}>{t('编辑', 'Edit')}</button>
      <label><input type="checkbox" checked={multi || multiline} disabled={multiline}
        onChange={e => { commands.multi = e.target.checked; setMulti(commands.multi); }} />{t('多行', 'Multiline')}</label>
      <label><input type="checkbox" checked={draft.hex} onChange={e =>
        setDraft({ ...draft, hex: e.target.checked, ending: e.target.checked ? '' : '\r\n' })} />HEX</label>
      <button className="term-ending" aria-label={t('追加换行符', 'Line ending')} aria-expanded={!!anchor}
        onClick={e => setAnchor(anchor ? undefined : e.currentTarget)}>
        {endings.get(draft.ending)}<ChevronUp size={14} />
      </button>
    </div>
    {anchor && <Popup above anchor={anchor} width={124} onClose={() => setAnchor(undefined)}>
      {[...endings].map(([ending, text]) => <MenuItem key={ending} checked={draft.ending === ending}
        onClick={() => { setDraft({ ...draft, ending }); setAnchor(undefined); }}>{text}</MenuItem>)}
    </Popup>}
    {editing && <Dialog title={editLabel} onClose={() => setEditing(undefined)}>
      <form className="term-preset-form" onSubmit={async event => {
        event.preventDefault();
        try { await onPresets(editing.slots); setEditing(undefined); }
        catch (error) { setFailure(String(error)); }
      }}>
        <p>{t('每条最多 256 个字符，留空可清除。请勿保存密码。', 'Up to 256 characters each. Leave blank to clear. Never save passwords.')}</p>
        {editing.slots.map((text, i) => <label key={i}>
          {t('指令', 'Command')} {i + 1}
          <input data-focus={i === editing.index || undefined} maxLength={256} value={text}
            onChange={e => setEditing({ ...editing, slots: editing.slots.map((s, n) => i === n ? e.target.value : s) })} />
        </label>)}
        {failure && <p role="alert">{failure}</p>}
        <footer>
          <button type="button" onClick={() => setEditing(undefined)}>{t('取消', 'Cancel')}</button>
          <button type="submit" className="accent">{t('保存', 'Save')}</button>
        </footer>
      </form>
    </Dialog>}
  </div>;
}
