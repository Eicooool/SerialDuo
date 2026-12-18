import { useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { ChevronDown, Folder, Info, Minus, Plus, X } from 'lucide-react';
import type { Preferences } from '../bridge';
import { Dialog, MenuItem, Popup } from './Popup';
import { Parameters } from './Parameters';
import { useText } from './i18n';

const factory = {
  language: 'zh-CN', theme: 'light',
  defaults: { baudrate: 115200, bytesize: 8, parity: 'N', stopbits: 1, flow_control: 'none', dtr: false, rts: false },
  reconnect: false, tray: false, directory: '', log_capacity_mib: 8, encoding: 'utf-8', font_size: 13,
  error_words: ['ERROR'], warning_words: ['WARN'],
} satisfies Partial<Preferences>;

type Values = Pick<Preferences, keyof typeof factory>;

function values(prefs: Preferences): Values {
  const { language, theme, defaults, reconnect, tray, directory, log_capacity_mib, encoding, font_size, error_words, warning_words } = prefs;
  return { language, theme, defaults: { ...factory.defaults, ...defaults }, reconnect, tray, directory, log_capacity_mib,
    encoding, font_size, error_words, warning_words };
}

function Keywords({ name, words, onChange }: {
  name: string;
  words: string[];
  onChange: (values: string[]) => void;
}) {
  const t = useText();
  const [entry, setEntry] = useState('');
  function commit(text: string) {
    if (!text) return;
    onChange([...new Set([...words, ...text.split(/[,，]/).map(s => s.trim()).filter(Boolean)])]);
    setEntry('');
  }
  return <div className="keywords" onClick={e => {
    if (e.currentTarget === e.target) e.currentTarget.querySelector('input')?.focus();
  }}>
    {words.map(word => <button key={word} type="button" title={word} aria-label={t('移除 ', 'Remove ') + word}
      onMouseDown={e => e.preventDefault()} onClick={() => onChange(words.filter(w => w !== word))}>
      <span>{word}</span><X size={13} />
    </button>)}
    <input aria-label={name + t('关键字', ' keywords')} value={entry} onChange={e => {
      const text = e.currentTarget.value;
      if (/[,，]$/.test(text)) commit(text);
      else setEntry(text);
    }} onBlur={() => commit(entry)} onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); commit(entry); }
      if (e.key === 'Backspace' && !entry && words.length) onChange(words.slice(0, -1));
    }} />
  </div>;
}

interface Props {
  prefs: Preferences;
  directory?: string;
  idle: boolean;
  onClose: () => void;
  onSave: (value: Values, logsChanged: boolean) => Promise<void>;
}

type Choice = 'language' | 'theme' | 'encoding';

export default function PreferencesDialog({ prefs, directory, idle, onClose, onSave }: Props) {
  const t = useText();
  const [draft, setDraft] = useState(() => values(prefs));
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [menu, setMenu] = useState<{ field: Choice; anchor: HTMLButtonElement }>();
  const [error, setError] = useState('');
  const capacity = draft.log_capacity_mib;
  const validCapacity = Number.isInteger(capacity) && capacity >= 1 && capacity <= 128;
  const logsChanged = prefs.directory !== draft.directory || prefs.log_capacity_mib !== capacity;

  function change(next: Partial<Values>) {
    setDraft(previous => ({ ...previous, ...next }));
    setError('');
  }
  function close() {
    if (saving) return;
    if (JSON.stringify(values(prefs)) === JSON.stringify(draft)) onClose();
    else setDiscard(!discard);
  }
  async function submit() {
    setSaving(true);
    try {
      await onSave(draft, logsChanged);
    } catch (reason) {
      setError(t('保存失败。', 'Save failed. ') + reason);
      setSaving(false);
    }
  }
  async function browse() {
    try {
      const path = await open({ title: t('选择日志目录', 'Choose log folder'), directory: true, defaultPath: draft.directory || directory });
      if (path) change({ directory: path });
    } catch (reason) {
      setError(String(reason));
    }
  }
  function toggle(field: 'reconnect' | 'tray', title: string) {
    return <label className="toggle-row">
      {title}
      <input type="checkbox" role="switch" checked={draft[field]} onChange={e => change({ [field]: e.target.checked })} />
    </label>;
  }
  function choice<K extends Choice>(field: K, label: string, options: Record<Values[K], string>) {
    const expanded = menu?.field === field;
    return <>
      {label}
      <button className="encoding" aria-label={label} aria-description={options[draft[field]]}
        aria-haspopup="menu" aria-expanded={expanded}
        onClick={e => setMenu(expanded ? undefined : { field, anchor: e.currentTarget })}>
        {options[draft[field]]}<ChevronDown size={15} />
      </button>
      {expanded && <Popup width={150} anchor={menu.anchor} onClose={() => setMenu(undefined)}>
        {(Object.keys(options) as Values[K][]).map(key =>
          <MenuItem key={key} lang={field === 'language' ? key : undefined} checked={draft[field] === key}
            onClick={() => { change({ [field]: key }); setMenu(undefined); }}>{options[key]}</MenuItem>)}
      </Popup>}
    </>;
  }

  return <Dialog settings title={t('全局设置', 'Settings')} onClose={close}>
    <div className="pref-scroll" inert={discard || saving}>
      <section>
        <div className="pref-row">
          {choice('language', t('界面语言 / Language', 'Language'), { 'zh-CN': '简体中文', en: 'English' })}
          <span className="pref-row">{choice('theme', t('主题', 'Theme'), {
            light: t('浅色', 'Light'), dark: t('深色', 'Dark'), system: t('跟随系统', 'System'),
          })}</span>
        </div>
        {toggle('tray', t('关闭窗口时收起到托盘', 'Minimize to the system tray on close'))}
      </section>
      <section>
        <div className="pref-heading">
          <strong>{t('默认串口参数', 'Serial defaults')}</strong>
          <small>{t('已保存的串口配置优先', 'Saved port settings take precedence')}</small>
        </div>
        <Parameters config={draft.defaults} onChange={defaults => change({ defaults })} />
        {toggle('reconnect', t('自动重连本窗口手动连接的串口', 'Automatically reconnect ports opened manually in this window'))}
      </section>
      <section>
        <div className="pref-heading">
          <strong>{t('日志存储', 'Log storage')}</strong>
          <small><Info size={14} />{t('目录和容量在重启后台后生效', 'Restart the service to apply folder and capacity changes')}</small>
        </div>
        <div className="dir-row">
          <input aria-label={t('日志目录', 'Log folder')} value={draft.directory || directory || t('默认日志目录', 'Default log folder')}
            title={draft.directory || directory} readOnly />
          <button onClick={browse}><Folder size={16} />{t('选择目录', 'Browse')}</button>
          <button onClick={() => change({ directory: '' })}>{t('恢复默认', 'Use default')}</button>
        </div>
        <div className="pref-row">
          <label htmlFor="log-capacity">{t('日志容量', 'Log capacity')}</label>
          <input id="log-capacity" type="number" min={1} max={128} step={1} required
            value={Number.isNaN(capacity) ? '' : capacity} aria-invalid={!validCapacity} aria-describedby="capacity-range capacity-help"
            onChange={e => change({ log_capacity_mib: e.currentTarget.valueAsNumber })} />
          <label htmlFor="log-capacity">MiB</label>
          <small id="capacity-range" aria-live="polite">{validCapacity
            ? t('范围 1～128，默认 8', 'Range 1–128, default 8')
            : t('请输入 1 到 128 之间的整数', 'Enter a whole number from 1 to 128')}</small>
        </div>
        <small id="capacity-help">{t('每个串口独立存储日志。写满后自动覆盖最早的日志，保留最近约 90% 的内容。',
          'Each port has its own limit. When full, SerialDuo overwrites the oldest entries and keeps about 90% of the log.')}</small>
      </section>
      <section>
        <div className="pref-heading">
          <strong>{t('终端显示', 'Terminal display')}</strong>
          <small>{t('窗口编码不影响 Telnet 和 MCP', 'Changing the encoding leaves Telnet and MCP unaffected')}</small>
        </div>
        <div className="pref-row">
          {choice('encoding', t('窗口编码', 'Encoding'), { 'utf-8': 'UTF-8', gb18030: 'GB18030', 'latin-1': 'LATIN-1' })}
          <span>{t('终端字号', 'Font size')}</span>
          <div className="stepper">
            <button aria-label={t('减小字号', 'Decrease font size')} disabled={draft.font_size <= 10}
              onClick={() => change({ font_size: draft.font_size - 1 })}><Minus size={14} /></button>
            <input type="number" min={10} max={24} aria-label={t('终端字号', 'Font size')} value={draft.font_size || ''}
              onChange={e => change({ font_size: +e.target.value })}
              onBlur={() => change({ font_size: Math.max(10, Math.min(24, Math.round(draft.font_size))) })} />
            px
            <button aria-label={t('增大字号', 'Increase font size')} disabled={draft.font_size >= 24}
              onClick={() => change({ font_size: draft.font_size + 1 })}><Plus size={14} /></button>
          </div>
        </div>
        <div className="tag-row">
          <div className="error-tags"><i />{t('错误', 'Error')}
            <Keywords name={t('错误', 'Error')} words={draft.error_words} onChange={error_words => change({ error_words })} /></div>
          <div className="warning-tags"><i />{t('警告', 'Warning')}
            <Keywords name={t('警告', 'Warning')} words={draft.warning_words} onChange={warning_words => change({ warning_words })} /></div>
        </div>
        <small>{t('高亮关键字用逗号分隔，不区分大小写。留空可关闭对应高亮。',
          'Separate keywords with commas. Matching ignores case. Leave blank to disable highlighting.')}</small>
      </section>
    </div>
    <footer>
      {discard ? <>
        <span>{t('更改尚未保存，确定放弃吗？', 'Discard unsaved changes?')}</span>
        <button onClick={() => setDiscard(false)}>{t('继续编辑', 'Keep editing')}</button>
        <button className="danger" onClick={onClose}>{t('放弃更改', 'Discard changes')}</button>
      </> : <>
        <button className="reset" disabled={saving} onClick={() => change(factory)}>{t('恢复全部默认', 'Restore defaults')}</button>
        <small role="alert" title={error}>{error}</small>
        <button disabled={saving} onClick={close}>{t('取消', 'Cancel')}</button>
        <button className="accent" disabled={saving || !validCapacity} onClick={submit}>
          {logsChanged && idle ? t('保存并重启后台', 'Save and restart service') : t('保存', 'Save')}
        </button>
      </>}
    </footer>
  </Dialog>;
}
