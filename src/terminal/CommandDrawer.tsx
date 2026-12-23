import { useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowDownToLine,
  BookMarked,
  Download,
  Pencil,
  Play,
  Plus,
  Search,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { canWrite, copyText, type CommandPresetItem, type LineEnding } from '../bridge';
import { hubStore, useHubSelector } from '../store/hubStore';
import { broadcastTargets, layoutStore, useLayoutStore } from '../store/layoutStore';
import { noticeStore } from '../store/noticeStore';
import { sessionPool } from '../store/sessionPool';
import { useText } from '../ui/i18n';
import { Dialog } from '../ui/Popup';
import { SelectMenu } from '../ui/SelectMenu';
import { resolveDeviceProfile } from '../ui/ports';
import { encodeCommand, isValidLineEnding } from './stream';

export interface CommandDrawerProps {
  port: string;
  open: boolean;
  embedded?: boolean;
  onClose: () => void;
}

type ScopeFilter = 'all' | 'profile' | 'global';

interface CommandDraftForm {
  id: string | null;
  name: string;
  scope: 'global' | 'profile';
  payload: string;
  format: 'text' | 'hex';
  newline: LineEnding;
  send_immediately: boolean;
  delay_ms: number;
  tagsText: string;
}

function makeEmptyForm(hasProfile: boolean): CommandDraftForm {
  return {
    id: null,
    name: '',
    scope: hasProfile ? 'profile' : 'global',
    payload: '',
    format: 'text',
    newline: '\r',
    send_immediately: true,
    delay_ms: 0,
    tagsText: '',
  };
}

export function CommandDrawer({ port, open, embedded, onClose }: CommandDrawerProps) {
  const t = useText();
  const { commands, settings, openPorts, serviceOnline, devices, profiles } = useHubSelector(s => ({
    commands: s.commands,
    settings: s.settings,
    openPorts: s.openPorts,
    serviceOnline: s.serviceOnline,
    devices: s.devices,
    profiles: s.profiles,
  }));
  const layout = useLayoutStore();

  const [scope, setScope] = useState<ScopeFilter>('all');
  const [filterText, setFilterText] = useState('');
  const [editing, setEditing] = useState<CommandDraftForm | null>(null);
  const [formError, setFormError] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [importJson, setImportJson] = useState('');
  const [importError, setImportError] = useState('');
  const [runningId, setRunningId] = useState<string | null>(null);
  const currentRun = useRef<AbortController | null>(null);

  const profile = useMemo(() => {
    if (!port) return null;
    const dev = devices.find(d => d.port === port);
    return resolveDeviceProfile(port, dev?.hwid, profiles.values(), dev?.usb_location);
  }, [port, devices, profiles]);
  const profileId = profile?.id ?? null;
  const encoding = profile?.encoding ?? settings.encoding;

  const filteredCommands = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return commands.filter(cmd => {
      if (scope === 'global' && cmd.profile_id !== null) return false;
      if (scope === 'profile' && (!profileId || cmd.profile_id !== profileId)) return false;
      if (scope === 'all' && cmd.profile_id !== null && cmd.profile_id !== profileId) return false;
      if (!q) return true;
      return (
        cmd.name.toLowerCase().includes(q) ||
        cmd.payload.toLowerCase().includes(q) ||
        cmd.tags.some(tag => tag.toLowerCase().includes(q))
      );
    });
  }, [commands, scope, profileId, filterText]);

  const targets = layout.broadcast ? broadcastTargets(layout.panes, openPorts) : [port];
  const writable = serviceOnline && targets.length > 0 && canWrite(openPorts.get(port));

  const [first, second] = targets;
  const firstEpoch = openPorts.get(first)?.epoch;
  const secondEpoch = second && openPorts.get(second)?.epoch;
  useLayoutEffect(() => () => {
    currentRun.current?.abort();
  }, [open, port, first, second, firstEpoch, secondEpoch, writable]);

  if (!open) return null;

  async function executeCommand(cmd: CommandPresetItem) {
    if (!writable || currentRun.current) return;
    const run = new AbortController();
    currentRun.current = run;
    setRunningId(cmd.id);
    try {
      const lines =
        cmd.format === 'text' && cmd.delay_ms > 0 && cmd.payload.includes('\n')
          ? cmd.payload.split(/\r?\n/)
          : [cmd.payload];

      const succeededPorts = new Set<string>();
      for (let i = 0; i < lines.length; i++) {
        if (run.signal.aborted) return;
        const currentLayout = layoutStore.getSnapshot();
        if (layout.broadcast && (!currentLayout.broadcast || currentLayout.panes !== layout.panes)) {
          throw new Error(t('广播目标已变化，已停止发送。', 'Broadcast targets changed. Sending stopped.'));
        }
        const hub = hubStore.getSnapshot();
        const current = hub.openPorts;
        if (!hub.serviceOnline || targets.some(p => !canWrite(current.get(p)) || current.get(p)?.epoch !== openPorts.get(p)?.epoch)) {
          throw new Error(t('串口会话或写权限已变化，已停止发送。', 'Port session or permissions changed. Sending stopped.'));
        }
        const settled = await Promise.allSettled(
          targets.map(targetPort => {
            const dev = hub.devices.find(d => d.port === targetPort);
            const prof = resolveDeviceProfile(targetPort, dev?.hwid, hub.profiles.values(), dev?.usb_location);
            const targetEncoding = prof?.encoding ?? hub.settings.encoding;
            const encoded = encodeCommand(lines[i], cmd.format === 'hex', cmd.newline, targetEncoding, t);
            const opts = {
              ...(prof?.send_delay_char_ms && prof.send_delay_char_ms > 0 ? { char_delay_ms: prof.send_delay_char_ms } : {}),
              ...(prof?.send_delay_line_ms && prof.send_delay_line_ms > 0 ? { line_delay_ms: prof.send_delay_line_ms } : {}),
            };
            return encoded.kind === 'text'
              ? hubStore.sendText(targetPort, encoded.text, encoded.newline, encoded.encoding, opts)
              : hubStore.sendBytes(targetPort, encoded.base64, opts);
          }),
        );
        const okNow: string[] = [];
        const failNow: string[] = [];
        settled.forEach((r, idx) => {
          const targetPort = targets[idx];
          if (r.status === 'fulfilled') {
            okNow.push(targetPort);
            succeededPorts.add(targetPort);
          } else {
            failNow.push(targetPort);
          }
        });
        if (failNow.length > 0 && okNow.length > 0) {
          noticeStore.push({
            level: 'warn',
            title: t(`命令「${cmd.name}」广播部分成功`, `"${cmd.name}" broadcast partially succeeded`),
            detail: t(
              `已发送：${okNow.join(', ')}；失败：${failNow.join(', ')}`,
              `Sent: ${okNow.join(', ')}; Failed: ${failNow.join(', ')}`,
            ),
          });
          return;
        } else if (failNow.length === targets.length) {
          throw new Error(t('全部目标串口发送失败。', 'Sending failed on all target ports.'));
        }
        if (run.signal.aborted) return;
        if (i < lines.length - 1) {
          await new Promise<void>(resolve => {
            const done = () => {
              window.clearTimeout(timer);
              run.signal.removeEventListener('abort', done);
              resolve();
            };
            const timer = window.setTimeout(done, cmd.delay_ms);
            run.signal.addEventListener('abort', done);
          });
        }
      }
      if (cmd.payload) {
        for (const okPort of succeededPorts) {
          sessionPool.pushSendHistory(okPort, cmd.payload);
        }
      }
    } catch (err) {
      noticeStore.push({
        level: 'warn',
        port,
        title: t(`执行命令「${cmd.name}」失败`, `Failed to run "${cmd.name}"`),
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      currentRun.current = null;
      setRunningId(null);
    }
  }

  function openCreate() {
    setFormError('');
    setEditing(makeEmptyForm(Boolean(profileId)));
  }

  function openEdit(cmd: CommandPresetItem) {
    setFormError('');
    setEditing({
      id: cmd.id,
      name: cmd.name,
      scope: cmd.profile_id ? 'profile' : 'global',
      payload: cmd.payload,
      format: cmd.format,
      newline: cmd.newline,
      send_immediately: cmd.send_immediately,
      delay_ms: cmd.delay_ms,
      tagsText: cmd.tags.join(', '),
    });
  }

  async function saveForm(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    const name = editing.name.trim();
    if (!name) {
      setFormError(t('请填写命令名称。', 'Please enter a command name.'));
      return;
    }
    try {
      encodeCommand(editing.payload, editing.format === 'hex', editing.newline, encoding, t);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
      return;
    }

    const tags = editing.tagsText
      .split(/[,，\s]+/)
      .map(s => s.trim())
      .filter(Boolean);

    const item: CommandPresetItem = {
      id: editing.id ?? `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      profile_id: editing.scope === 'profile' ? profileId : null,
      payload: editing.payload,
      format: editing.format,
      newline: editing.newline,
      send_immediately: editing.send_immediately,
      delay_ms: Math.max(0, Math.min(5_000, Math.round(editing.delay_ms || 0))),
      tags,
    };

    try {
      await hubStore.saveCommands(prev =>
        editing.id ? prev.map(c => (c.id === editing.id ? item : c)) : [...prev, item],
      );
      setEditing(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  }

  async function removeCommand(cmd: CommandPresetItem) {
    await hubStore.saveCommands(prev => prev.filter(c => c.id !== cmd.id));
  }

  async function handleExport() {
    const json = JSON.stringify(commands, null, 2);
    try {
      await copyText(json);
      noticeStore.push({
        level: 'success',
        title: t('已导出命令库 JSON 到剪贴板', 'Exported command library JSON to clipboard'),
        detail: t(`共 ${commands.length} 条命令`, `${commands.length} commands`),
      });
    } catch (err) {
      noticeStore.push({
        level: 'error',
        title: t('导出命令库失败', 'Export failed'),
        detail: String(err),
      });
    }
  }

  async function handleImportSubmit(event: FormEvent) {
    event.preventDefault();
    setImportError('');
    try {
      const parsed: unknown = JSON.parse(importJson);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { commands?: unknown }).commands)
          ? (parsed as { commands: unknown[] }).commands
          : null;
      if (!list) {
        setImportError(t('JSON 必须为命令数组或含 commands 字段的对象。', 'JSON must be an array of commands.'));
        return;
      }

      const validItems: CommandPresetItem[] = [];
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        const payload = typeof rec.payload === 'string' ? rec.payload : '';
        if (!name) continue;
        const format = rec.format === 'hex' ? 'hex' : 'text';
        const newline =
          typeof rec.newline === 'string' && isValidLineEnding(rec.newline) ? rec.newline : '\r';
        validItems.push({
          id:
            typeof rec.id === 'string' && rec.id.trim()
              ? rec.id.trim()
              : `cmd_${Date.now().toString(36)}_${validItems.length}`,
          name,
          profile_id: typeof rec.profile_id === 'string' ? rec.profile_id : null,
          payload,
          format,
          newline,
          send_immediately: Boolean(rec.send_immediately ?? true),
          delay_ms: typeof rec.delay_ms === 'number' && Number.isFinite(rec.delay_ms) ? Math.max(0, Math.min(5_000, Math.round(rec.delay_ms))) : 0,
          tags: Array.isArray(rec.tags) ? rec.tags.map(String).filter(Boolean) : [],
        });
      }

      if (validItems.length === 0) {
        setImportError(t('未解析到有效的命令条目。', 'No valid commands found in JSON.'));
        return;
      }

      await hubStore.saveCommands(prev => {
        const byId = new Map(prev.map(c => [c.id, c]));
        for (const item of validItems) byId.set(item.id, item);
        return [...byId.values()];
      });
      setImportOpen(false);
      setImportJson('');
      noticeStore.push({
        level: 'success',
        title: t(`已导入 ${validItems.length} 条命令`, `Imported ${validItems.length} commands`),
      });
    } catch (err) {
      setImportError(t('JSON 解析失败：', 'Invalid JSON: ') + (err instanceof Error ? err.message : String(err)));
    }
  }

  return (
    <aside
      className="cmd-drawer"
      aria-label={t('命名命令库抽屉', 'Named command library drawer')}
    >
      <div className="cmd-drawer-header">
        <div className="cmd-drawer-title">
          <BookMarked size={15} />
          <strong>{t('快捷命令库', 'Command Library')}</strong>
        </div>
        <div className="cmd-drawer-tools">
          <button
            type="button"
            onClick={openCreate}
            aria-label={t('新建快捷命令', 'Add command')}
            title={t('新建命令', 'New command')}
          >
            <Plus size={14} />
            <span>{t('新建', 'New')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setImportError('');
              setImportOpen(true);
            }}
            aria-label={t('导入命令 JSON', 'Import commands JSON')}
            title={t('导入 JSON', 'Import JSON')}
          >
            <Upload size={14} />
          </button>
          <button
            type="button"
            onClick={() => void handleExport()}
            aria-label={t('导出命令 JSON', 'Export commands JSON')}
            title={t('导出 JSON', 'Export JSON')}
          >
            <Download size={14} />
          </button>
          {!embedded && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('关闭命令库抽屉', 'Close command drawer')}
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      <div className="cmd-drawer-filters">
        <div
          className="cmd-scope-tabs"
          role="tablist"
          aria-label={t('命令范围筛选', 'Command scope')}
          onKeyDown={e => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            const order: ScopeFilter[] = profileId ? ['all', 'profile', 'global'] : ['all', 'global'];
            const idx = order.indexOf(scope);
            if (idx < 0) return;
            e.preventDefault();
            const next = order[(idx + (e.key === 'ArrowRight' ? 1 : -1) + order.length) % order.length];
            setScope(next);
            const btn = e.currentTarget.querySelector<HTMLButtonElement>(`[data-scope="${next}"]`);
            btn?.focus();
          }}
        >
          <button
            id="cmd-tab-all"
            data-scope="all"
            type="button"
            role="tab"
            aria-selected={scope === 'all'}
            aria-controls="cmd-tabpanel"
            tabIndex={scope === 'all' ? 0 : -1}
            onClick={() => setScope('all')}
          >
            {t('全部', 'All')}
          </button>
          <button
            id="cmd-tab-profile"
            data-scope="profile"
            type="button"
            role="tab"
            aria-selected={scope === 'profile'}
            aria-controls="cmd-tabpanel"
            tabIndex={scope === 'profile' ? 0 : -1}
            disabled={!profileId}
            onClick={() => setScope('profile')}
          >
            {profile?.alias ? profile.alias : t('当前设备', 'Device')}
          </button>
          <button
            id="cmd-tab-global"
            data-scope="global"
            type="button"
            role="tab"
            aria-selected={scope === 'global'}
            aria-controls="cmd-tabpanel"
            tabIndex={scope === 'global' ? 0 : -1}
            onClick={() => setScope('global')}
          >
            {t('全局', 'Global')}
          </button>
        </div>

        <div className="cmd-search">
          <Search size={13} />
          <input
            value={filterText}
            onChange={e => setFilterText(e.target.value)}
            aria-label={t('搜索命令', 'Filter commands')}
            placeholder={t('按名称、正文或标签过滤…', 'Filter by name, payload, or tag…')}
          />
          {filterText && (
            <button
              type="button"
              aria-label={t('清除过滤', 'Clear filter')}
              onClick={() => setFilterText('')}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      <div
        id="cmd-tabpanel"
        className="cmd-list"
        role="tabpanel"
        aria-labelledby={`cmd-tab-${scope}`}
      >
        {filteredCommands.length === 0 ? (
          <div className="cmd-empty">
            <p>{t('暂无匹配的快捷命令', 'No matching commands')}</p>
            <button type="button" onClick={openCreate}>
              <Plus size={14} />
              <span>{t('新建第一条命令', 'Create command')}</span>
            </button>
          </div>
        ) : (
          filteredCommands.map(cmd => {
            const isRunning = runningId === cmd.id;
            return (
              <div key={cmd.id} className="cmd-item">
                <button
                  type="button"
                  className="cmd-item-main"
                  disabled={cmd.send_immediately && runningId !== null}
                  onClick={() => {
                    if (cmd.send_immediately && writable) {
                      void executeCommand(cmd);
                    } else {
                      sessionPool.fillCommand(port, cmd);
                    }
                  }}
                  title={
                    cmd.send_immediately
                      ? t('点击立即发送', 'Click to send immediately')
                      : t('点击填入发送框', 'Click to fill sender bar')
                  }
                >
                  <div className="cmd-item-head">
                    <strong>{cmd.name}</strong>
                    <span className="cmd-badge">{cmd.format.toUpperCase()}</span>
                    {cmd.delay_ms > 0 && <span className="cmd-badge">{cmd.delay_ms}ms</span>}
                    {cmd.profile_id === null && (
                      <span className="cmd-badge cmd-badge-muted">{t('全局', 'Global')}</span>
                    )}
                  </div>
                  <code className="cmd-item-payload">{cmd.payload || t('(空回车)', '(Empty line)')}</code>
                </button>

                <div className="cmd-item-actions">
                  {isRunning ? (
                    <button
                      type="button"
                      className="cmd-btn-stop"
                      aria-label={t('中止多行发送', 'Stop sequential send')}
                      onClick={() => currentRun.current?.abort()}
                    >
                      <Square size={13} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!writable || runningId !== null}
                      aria-label={t(`立即发送 ${cmd.name}`, `Send ${cmd.name}`)}
                      title={t('立即发送', 'Send now')}
                      onClick={() => void executeCommand(cmd)}
                    >
                      <Play size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={t(`填入草稿 ${cmd.name}`, `Fill ${cmd.name}`)}
                    title={t('填入发送栏', 'Fill sender bar')}
                    onClick={() => sessionPool.fillCommand(port, cmd)}
                  >
                    <ArrowDownToLine size={13} />
                  </button>
                  <button
                    type="button"
                    aria-label={t(`编辑 ${cmd.name}`, `Edit ${cmd.name}`)}
                    title={t('编辑', 'Edit')}
                    onClick={() => openEdit(cmd)}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="cmd-btn-danger"
                    aria-label={t(`删除 ${cmd.name}`, `Delete ${cmd.name}`)}
                    title={t('删除', 'Delete')}
                    onClick={() => void removeCommand(cmd)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {editing && (
        <Dialog
          title={editing.id ? t('编辑快捷命令', 'Edit Command') : t('新建快捷命令', 'New Command')}
          onClose={() => setEditing(null)}
        >
          <form className="cmd-form" onSubmit={saveForm}>
            <section>
              <label className="incident-field">
                <span>{t('名称', 'Name')}</span>
                <input
                  data-focus
                  maxLength={64}
                  value={editing.name}
                  onChange={e => setEditing({ ...editing, name: e.target.value })}
                  placeholder={t('例如：查看内核错误', 'e.g. Check kernel errors')}
                />
              </label>

              <div className="cmd-form-row">
                <label className="incident-field">
                  <span>{t('归属范围', 'Scope')}</span>
                  <SelectMenu<CommandDraftForm['scope']>
                    aria-label={t('归属范围', 'Scope')}
                    value={editing.scope}
                    options={[
                      { value: 'global', label: t('全局共享', 'Global') },
                      ...(profileId ? [{ value: 'profile' as const, label: t(`仅 ${profile?.alias || port}`, `Only ${profile?.alias || port}`) }] : []),
                    ]}
                    onChange={scope => setEditing({ ...editing, scope })}
                  />
                </label>

                <label className="incident-field">
                  <span>{t('格式', 'Format')}</span>
                  <SelectMenu<CommandDraftForm['format']>
                    aria-label={t('格式', 'Format')}
                    value={editing.format}
                    options={[
                      { value: 'text', label: 'Text' },
                      { value: 'hex', label: 'HEX' },
                    ]}
                    onChange={format => setEditing({ ...editing, format })}
                  />
                </label>

                <label className="incident-field">
                  <span>{t('换行符', 'Ending')}</span>
                  <SelectMenu<LineEnding>
                    aria-label={t('换行符', 'Ending')}
                    value={editing.newline}
                    options={[
                      { value: '\r\n', label: 'CRLF' },
                      { value: '\r', label: 'CR' },
                      { value: '\n', label: 'LF' },
                      { value: '', label: t('无', 'None') },
                    ]}
                    onChange={newline => setEditing({ ...editing, newline })}
                  />
                </label>
              </div>

              <label className="incident-field">
                <span>{t('指令正文（支持多行）', 'Payload (multiline supported)')}</span>
                <textarea
                  rows={4}
                  spellCheck={false}
                  value={editing.payload}
                  onChange={e => setEditing({ ...editing, payload: e.target.value })}
                  placeholder={
                    editing.format === 'hex'
                      ? 'AA 55 01 00 56'
                      : t('输入文本指令，多行时可配置行间延时', 'Command text; set delay_ms for sequential multiline send')
                  }
                />
              </label>

              <div className="cmd-form-row">
                <label className="incident-field">
                  <span>{t('多行延时 (ms)', 'Line delay (ms)')}</span>
                  <input
                    type="number"
                    min={0}
                    max={5_000}
                    value={editing.delay_ms}
                    onChange={e =>
                      setEditing({ ...editing, delay_ms: Number(e.target.value) || 0 })
                    }
                  />
                </label>

                <label className="incident-field">
                  <span>{t('标签（逗号分隔）', 'Tags (comma-separated)')}</span>
                  <input
                    value={editing.tagsText}
                    onChange={e => setEditing({ ...editing, tagsText: e.target.value })}
                    placeholder="linux, diag"
                  />
                </label>
              </div>

              <label className="incident-check">
                <input
                  type="checkbox"
                  checked={editing.send_immediately}
                  onChange={e =>
                    setEditing({ ...editing, send_immediately: e.target.checked })
                  }
                />
                <span>{t('点击条目时立即发送（取消则仅填入发送栏）', 'Send immediately on click (unchecked fills SenderBar)')}</span>
              </label>

              {formError && (
                <p className="incident-error" role="alert">
                  {formError}
                </p>
              )}
            </section>

            <footer>
              <button type="button" onClick={() => setEditing(null)}>
                {t('取消', 'Cancel')}
              </button>
              <button type="submit" className="accent">
                {t('保存', 'Save')}
              </button>
            </footer>
          </form>
        </Dialog>
      )}

      {importOpen && (
        <Dialog
          title={t('导入命令库 JSON', 'Import Commands JSON')}
          onClose={() => setImportOpen(false)}
        >
          <form className="cmd-form" onSubmit={handleImportSubmit}>
            <section>
              <label className="incident-field">
                <span>{t('粘贴命令库 JSON 数组', 'Paste command JSON array')}</span>
                <textarea
                  data-focus
                  rows={8}
                  spellCheck={false}
                  value={importJson}
                  onChange={e => setImportJson(e.target.value)}
                  placeholder='[{"name": "dmesg", "payload": "dmesg", "format": "text", "newline": "\r"}]'
                />
              </label>
              {importError && (
                <p className="incident-error" role="alert">
                  {importError}
                </p>
              )}
            </section>
            <footer>
              <button type="button" onClick={() => setImportOpen(false)}>
                {t('取消', 'Cancel')}
              </button>
              <button type="submit" className="accent">
                {t('合并导入', 'Import')}
              </button>
            </footer>
          </form>
        </Dialog>
      )}
    </aside>
  );
}

export default CommandDrawer;
