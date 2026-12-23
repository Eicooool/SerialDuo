import { useMemo, useState } from 'react';
import { Plus, Trash2, Usb } from 'lucide-react';
import {
  createDefaultProfile,
  type Device,
  type DeviceProfile,
  type Encoding,
  type HighlightPreset,
  type LineEnding,
  type PermissionPolicy,
  type ResetPreset,
  type TriggerRule,
} from '../../bridge';
import { hubStore, useHubSelector } from '../../store/hubStore';
import { noticeStore } from '../../store/noticeStore';
import { Parameters } from '../Parameters';
import { Dialog } from '../Popup';
import { ENCODING_OPTIONS, SelectMenu } from '../SelectMenu';
import { useText } from '../i18n';
import { profileMatch, resolveDeviceProfile } from '../ports';

export interface ProfileManagerDialogProps {
  initialPort?: string | null;
  onClose: () => void;
}

function makeProfileId(seed: string): string {
  const slug = seed.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'device';
  return `prof_${slug}_${Date.now().toString(36).slice(-5)}`.slice(0, 48);
}

function cloneProfile(p: DeviceProfile): DeviceProfile {
  return {
    ...p,
    match: { ...p.match, usb_location: p.match.usb_location ?? null },
    serial: { ...p.serial },
    boot_patterns: [...p.boot_patterns],
    triggers: p.triggers.map(r => ({ ...r })),
  };
}

export default function ProfileManagerDialog({ initialPort, onClose }: ProfileManagerDialogProps) {
  const t = useText();
  const { profiles, devices, commands, defaults } = useHubSelector(s => ({
    profiles: s.profiles,
    devices: s.devices,
    commands: s.commands,
    defaults: s.settings.defaults,
  }));

  const profileList = useMemo(() => [...profiles.values()], [profiles]);

  const initialSelection = useMemo(() => {
    if (initialPort) {
      const dev = devices.find(d => d.port === initialPort);
      const matched = resolveDeviceProfile(initialPort, dev?.hwid, profileList, dev?.usb_location);
      if (matched) return { id: matched.id, draft: cloneProfile(matched), isNew: false };
      return {
        id: '__new__',
        draft: createDefaultProfile({
          id: makeProfileId(initialPort),
          alias: initialPort,
          serial: { ...defaults },
          match: profileMatch(initialPort, dev?.hwid, dev?.usb_location),
          last_seen_port: initialPort,
        }),
        isNew: true,
      };
    }
    if (profileList[0]) return { id: profileList[0].id, draft: cloneProfile(profileList[0]), isNew: false };
    return null;
  }, [initialPort, devices, profileList, defaults]);

  const [filterText, setFilterText] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(initialSelection?.id ?? null);
  const [draft, setDraft] = useState<DeviceProfile | null>(initialSelection?.draft ?? null);
  const [isNew, setIsNew] = useState<boolean>(initialSelection?.isNew ?? false);
  const [bootText, setBootText] = useState<string>(() => (initialSelection?.draft.boot_patterns ?? []).join('\n'));
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [commandAction, setCommandAction] = useState<'unlink_to_global' | 'delete'>('unlink_to_global');
  const [errorText, setErrorText] = useState('');

  const filteredList = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return profileList;
    return profileList.filter(p =>
      [p.alias, p.notes, p.last_seen_port, p.match.vid_pid, p.match.hwid_exact, p.match.usb_location]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [profileList, filterText]);

  const affectedCmdCount = draft && !isNew
    ? commands.filter(c => c.profile_id === draft.id).length
    : 0;

  function selectExisting(prof: DeviceProfile) {
    setSelectedId(prof.id);
    setDraft(cloneProfile(prof));
    setBootText(prof.boot_patterns.join('\n'));
    setIsNew(false);
    setConfirmDelete(false);
    setErrorText('');
  }

  function startCreate(fromDevice?: Device) {
    const seed = fromDevice?.port ?? 'device';
    const next = createDefaultProfile({
      id: makeProfileId(seed),
      alias: fromDevice ? fromDevice.port : t('新设备画像', 'New Profile'),
      serial: { ...defaults },
      match: fromDevice
        ? profileMatch(fromDevice.port, fromDevice.hwid, fromDevice.usb_location)
        : { hwid_exact: null, usb_location: null, vid_pid: null, port_fallback: null },
      last_seen_port: fromDevice?.port ?? null,
    });
    setSelectedId(next.id);
    setDraft(next);
    setBootText(next.boot_patterns.join('\n'));
    setIsNew(true);
    setConfirmDelete(false);
    setErrorText('');
  }

  function captureFromDevice(portName: string) {
    const dev = devices.find(d => d.port === portName);
    if (!dev || !draft) return;
    const m = profileMatch(dev.port, dev.hwid, dev.usb_location);
    setDraft({
      ...draft,
      match: {
        hwid_exact: m.hwid_exact,
        usb_location: m.usb_location ?? null,
        vid_pid: m.vid_pid,
        port_fallback: m.port_fallback,
      },
      last_seen_port: dev.port,
    });
  }

  function addTrigger() {
    if (!draft) return;
    const nextRule: TriggerRule = {
      id: `trg_${Date.now().toString(36)}_${draft.triggers.length}`,
      name: t('新触发规则', 'New trigger'),
      pattern: '',
      regex: false,
      severity: 'warn',
      enabled: true,
      auto_marker: true,
      auto_incident: false,
    };
    setDraft({ ...draft, triggers: [...draft.triggers, nextRule] });
  }

  function updateTrigger(idx: number, patch: Partial<TriggerRule>) {
    if (!draft) return;
    const triggers = draft.triggers.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    setDraft({ ...draft, triggers });
  }

  function removeTrigger(idx: number) {
    if (!draft) return;
    setDraft({ ...draft, triggers: draft.triggers.filter((_, i) => i !== idx) });
  }

  async function handleSave() {
    if (!draft || saving) return;
    const alias = draft.alias.trim() || draft.last_seen_port || draft.id;
    if (draft.prompt_regex) {
      try {
        new RegExp(draft.prompt_regex);
      } catch (err) {
        setErrorText(t('提示符正则无效：', 'Invalid prompt regex: ') + String(err));
        return;
      }
    }
    for (const rule of draft.triggers) {
      if (rule.regex && rule.pattern) {
        try {
          new RegExp(rule.pattern);
        } catch (err) {
          setErrorText(t(`触发规则「${rule.name}」正则无效：`, `Invalid trigger regex "${rule.name}": `) + String(err));
          return;
        }
      }
    }

    const nextProfile: DeviceProfile = {
      ...draft,
      alias,
      notes: draft.notes.trim(),
      prompt_regex: draft.prompt_regex?.trim() || null,
      match: {
        hwid_exact: draft.match.hwid_exact?.trim() || null,
        usb_location: draft.match.usb_location?.trim() || null,
        vid_pid: draft.match.vid_pid?.trim().toUpperCase() || null,
        port_fallback: draft.match.port_fallback?.trim().toUpperCase() || null,
      },
      telnet_fixed_port:
        draft.telnet_fixed_port && draft.telnet_fixed_port >= 1024 && draft.telnet_fixed_port <= 65535
          ? Math.round(draft.telnet_fixed_port)
          : null,
      send_delay_char_ms: Math.max(0, Math.min(100, Math.round(draft.send_delay_char_ms ?? 0))),
      send_delay_line_ms: Math.max(0, Math.min(2000, Math.round(draft.send_delay_line_ms ?? 0))),
      boot_patterns: bootText
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean),
    };

    setSaving(true);
    setErrorText('');
    try {
      await hubStore.upsertProfile(nextProfile);
      setIsNew(false);
      setSelectedId(nextProfile.id);
      setDraft(cloneProfile(nextProfile));
      noticeStore.push({
        level: 'success',
        port: nextProfile.last_seen_port ?? undefined,
        title: t(`已保存设备画像「${alias}」`, `Saved profile "${alias}"`),
      });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!draft || isNew || saving) return;
    setSaving(true);
    setErrorText('');
    try {
      const deletedAlias = draft.alias;
      const res = await hubStore.deleteProfile(draft.id, commandAction);
      setConfirmDelete(false);
      const remaining = [...hubStore.getSnapshot().profiles.values()];
      if (remaining[0]) selectExisting(remaining[0]);
      else {
        setSelectedId(null);
        setDraft(null);
      }
      noticeStore.push({
        level: 'info',
        title: t(`已删除画像「${deletedAlias}」`, `Deleted profile "${deletedAlias}"`),
        detail: res.affected_commands > 0
          ? commandAction === 'delete'
            ? t(`已同时删除 ${res.affected_commands} 条关联命令`, `Deleted ${res.affected_commands} linked commands`)
            : t(`已将 ${res.affected_commands} 条关联命令转为全局`, `Converted ${res.affected_commands} linked commands to global`)
          : undefined,
      });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={t('设备画像管理中心', 'Device Profile Manager')}
      className="wide-dialog profile-manager-dialog"
      onClose={onClose}
    >
      <div className="pm-layout">
        <aside className="pm-sidebar" aria-label={t('设备画像列表', 'Profile list')}>
          <div className="pm-sidebar-top">
            <input
              type="search"
              placeholder={t('搜索画像 / VID:PID / COM…', 'Filter profiles…')}
              aria-label={t('搜索设备画像', 'Search profiles')}
              value={filterText}
              onChange={e => setFilterText(e.currentTarget.value)}
            />
            <button type="button" className="pop-mini-btn" onClick={() => startCreate()}>
              <Plus size={14} aria-hidden="true" />
              <span>{t('新建', 'New')}</span>
            </button>
          </div>
          <div className="pm-list" role="listbox" aria-label={t('已保存的画像', 'Saved profiles')}>
            {filteredList.map(prof => {
              const active = !isNew && selectedId === prof.id;
              return (
                <button
                  key={prof.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`pm-item${active ? ' is-active' : ''}`}
                  onClick={() => selectExisting(prof)}
                >
                  <strong>{prof.alias}</strong>
                  <small>
                    {[prof.last_seen_port || prof.match.port_fallback, `${prof.serial.baudrate}bps`, prof.pinned ? t('置顶', 'Pinned') : '']
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </button>
              );
            })}
            {filteredList.length === 0 && (
              <p className="pm-empty">{t('暂无匹配画像', 'No profiles found')}</p>
            )}
          </div>
          {devices.length > 0 && (
            <div className="pm-online-quick">
              <small>{t('从在线设备创建', 'Create from online device')}</small>
              <div className="pm-online-chips">
                {devices.map(d => (
                  <button
                    key={d.port}
                    type="button"
                    className="pop-mini-btn"
                    title={d.description}
                    onClick={() => startCreate(d)}
                  >
                    <Usb size={12} aria-hidden="true" />
                    {d.port}
                  </button>
                ))}
              </div>
            </div>
          )}
        </aside>

        <div className="pm-editor">
          {!draft ? (
            <div className="pm-empty-editor">
              <p>{t('选择左侧设备画像，或点击「新建」创建设备模板。', 'Select a profile or click New to create one.')}</p>
            </div>
          ) : (
            <div className="pm-scroll">
              {/* 1. Identity & behavior */}
              <section className="pm-section">
                <h4>{t('基础信息与行为', 'Identity & Behavior')}</h4>
                <div className="form-grid-2">
                  <label className="form-field">
                    <span>{t('设备别名', 'Alias')}</span>
                    <input
                      data-focus
                      maxLength={64}
                      value={draft.alias}
                      onChange={e => setDraft({ ...draft, alias: e.target.value })}
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('日志高亮预设', 'Highlight preset')}</span>
                    <SelectMenu<HighlightPreset>
                      aria-label={t('日志高亮预设', 'Highlight preset')}
                      value={draft.highlight_preset}
                      options={[
                        { value: 'generic', label: t('通用 (Generic)', 'Generic') },
                        { value: 'linux_kernel', label: 'Linux Kernel' },
                        { value: 'uboot', label: 'U-Boot' },
                        { value: 'esp_idf', label: 'ESP-IDF' },
                        { value: 'rt_thread', label: 'RT-Thread' },
                        { value: 'at', label: 'AT Modem' },
                      ]}
                      onChange={highlight_preset => setDraft({ ...draft, highlight_preset })}
                    />
                  </label>
                </div>
                <label className="form-field">
                  <span>{t('板卡与安全备注（同步给 AI 审批横幅）', 'Board & safety notes (visible to AI & approval banner)')}</span>
                  <textarea
                    rows={2}
                    maxLength={512}
                    value={draft.notes}
                    onChange={e => setDraft({ ...draft, notes: e.target.value })}
                  />
                </label>
                <div className="pm-toggles">
                  <label className="toggle-row">
                    <span>{t('固定收藏在侧栏顶部', 'Pin to sidebar top')}</span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={draft.pinned}
                      onChange={e => setDraft({ ...draft, pinned: e.target.checked })}
                    />
                  </label>
                  <label className="toggle-row">
                    <span>{t('断开后原设备重新插入自动重连', 'Auto-reconnect on re-attach')}</span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={draft.auto_reconnect}
                      onChange={e => setDraft({ ...draft, auto_reconnect: e.target.checked })}
                    />
                  </label>
                  <label className="toggle-row">
                    <span>{t('本地回显 GUI TX（适用于 ATE0/无回显设备）', 'Local echo GUI TX (ATE0 / non-echoing targets)')}</span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={Boolean(draft.local_echo)}
                      onChange={e => setDraft({ ...draft, local_echo: e.target.checked })}
                    />
                  </label>
                </div>
              </section>

              {/* 2. 5-level matching */}
              <section className="pm-section">
                <div className="pm-section-head">
                  <h4>{t('设备识别匹配规则（优先级从高到低）', 'Device Match Rules (highest priority first)')}</h4>
                  {devices.length > 0 && (
                    <SelectMenu
                      aria-label={t('从当前在线设备捕获', 'Capture from online device')}
                      value=""
                      menuWidth={360}
                      options={[
                        { value: '', label: t('一键捕获在线设备…', 'Capture online device…') },
                        ...devices.map(d => ({ value: d.port, label: `${d.port} · ${d.description}` })),
                      ]}
                      onChange={port => {
                        if (port) captureFromDevice(port);
                      }}
                    />
                  )}
                </div>
                <div className="form-grid-2">
                  <label className="form-field">
                    <span>{t('1. 精确 HWID（含 SER=）', '1. Exact HWID (with SER=)')}</span>
                    <input
                      value={draft.match.hwid_exact ?? ''}
                      onChange={e => setDraft({ ...draft, match: { ...draft.match, hwid_exact: e.target.value || null } })}
                      placeholder="USB VID:PID=10C4:EA60 SER=..."
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('2. USB 物理口拓扑（无序列号消歧）', '2. USB location (serial-less disambiguation)')}</span>
                    <input
                      value={draft.match.usb_location ?? ''}
                      onChange={e => setDraft({ ...draft, match: { ...draft.match, usb_location: e.target.value || null } })}
                      placeholder="Port_#0001.Hub_#0002"
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('3. VID:PID', '3. VID:PID')}</span>
                    <input
                      value={draft.match.vid_pid ?? ''}
                      onChange={e => setDraft({ ...draft, match: { ...draft.match, vid_pid: e.target.value || null } })}
                      placeholder="10C4:EA60"
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('4. 回退串口号 (port_fallback)', '4. Port fallback')}</span>
                    <input
                      value={draft.match.port_fallback ?? ''}
                      onChange={e => setDraft({ ...draft, match: { ...draft.match, port_fallback: e.target.value || null } })}
                      placeholder="COM6"
                    />
                  </label>
                </div>
              </section>

              {/* 3. Serial & send pacing */}
              <section className="pm-section">
                <h4>{t('串口参数与发送节流', 'Serial Config & Send Pacing')}</h4>
                <Parameters
                  config={draft.serial}
                  onChange={serial => setDraft({ ...draft, serial })}
                />
                <div className="form-grid-4">
                  <label className="form-field">
                    <span>{t('编码', 'Encoding')}</span>
                    <SelectMenu<Encoding>
                      aria-label={t('编码', 'Encoding')}
                      value={draft.encoding}
                      options={ENCODING_OPTIONS}
                      onChange={encoding => setDraft({ ...draft, encoding })}
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('默认换行', 'Line ending')}</span>
                    <SelectMenu<LineEnding>
                      aria-label={t('默认换行', 'Line ending')}
                      value={draft.line_ending}
                      options={[
                        { value: '\r', label: 'CR' },
                        { value: '\r\n', label: 'CRLF' },
                        { value: '\n', label: 'LF' },
                        { value: '', label: t('无', 'None') },
                      ]}
                      onChange={line_ending => setDraft({ ...draft, line_ending })}
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('字符延时 (ms)', 'Char delay (ms)')}</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={draft.send_delay_char_ms ?? 0}
                      onChange={e => setDraft({ ...draft, send_delay_char_ms: Number(e.currentTarget.value) || 0 })}
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('行间延时 (ms)', 'Line delay (ms)')}</span>
                    <input
                      type="number"
                      min={0}
                      max={2000}
                      value={draft.send_delay_line_ms ?? 0}
                      onChange={e => setDraft({ ...draft, send_delay_line_ms: Number(e.currentTarget.value) || 0 })}
                    />
                  </label>
                </div>
              </section>

              {/* 4. Protocols & Patterns */}
              <section className="pm-section">
                <h4>{t('协议接入、权限与启动检测', 'Protocols, Policy & Boot Patterns')}</h4>
                <div className="form-grid-3">
                  <label className="form-field">
                    <span>{t('默认复位脉冲', 'Reset preset')}</span>
                    <SelectMenu<ResetPreset>
                      aria-label={t('默认复位脉冲', 'Reset preset')}
                      value={draft.reset_preset}
                      options={[
                        { value: 'none', label: t('无', 'None') },
                        { value: 'esp32_reset', label: 'ESP32 Reset' },
                        { value: 'esp32_bootloader', label: 'ESP32 Bootloader' },
                        { value: 'stm32_reset', label: 'STM32 Reset' },
                        { value: 'dtr_reset', label: 'DTR Reset' },
                        { value: 'rts_reset', label: 'RTS Reset' },
                      ]}
                      onChange={reset_preset => setDraft({ ...draft, reset_preset })}
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('权限策略覆写', 'Policy override')}</span>
                    <SelectMenu<PermissionPolicy | ''>
                      aria-label={t('权限策略覆写', 'Policy override')}
                      value={draft.permission_policy ?? ''}
                      options={[
                        { value: '', label: t('跟随全局默认', 'Use global default') },
                        { value: 'read_only', label: t('只读观测', 'Read-only') },
                        { value: 'approve_write', label: t('写入审批', 'Approve write') },
                        { value: 'shared', label: t('共享写入', 'Shared') },
                        { value: 'exclusive', label: t('独占写入', 'Exclusive') },
                      ]}
                      onChange={value => setDraft({ ...draft, permission_policy: value || null })}
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('Telnet 模式', 'Telnet mode')}</span>
                    <SelectMenu<DeviceProfile['telnet_mode']>
                      aria-label={t('Telnet 模式', 'Telnet mode')}
                      value={draft.telnet_mode}
                      options={[
                        { value: 'shared', label: t('共享读写', 'Shared') },
                        { value: 'read_only', label: t('仅只读', 'Read-only') },
                        { value: 'disabled', label: t('关闭', 'Disabled') },
                      ]}
                      onChange={telnet_mode => setDraft({ ...draft, telnet_mode })}
                    />
                  </label>
                </div>
                <div className="form-grid-3">
                  <label className="form-field">
                    <span>{t('Telnet 固定端口（可选）', 'Fixed Telnet port')}</span>
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      placeholder={t('留空随机分配', 'Auto')}
                      value={draft.telnet_fixed_port ?? ''}
                      onChange={e =>
                        setDraft({
                          ...draft,
                          telnet_fixed_port: e.currentTarget.value ? Number(e.currentTarget.value) : null,
                        })
                      }
                    />
                  </label>
                  <label className="toggle-row form-inline-toggle">
                    <span>{t('启用 Raw TCP', 'Enable Raw TCP')}</span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={draft.raw_tcp}
                      onChange={e => setDraft({ ...draft, raw_tcp: e.target.checked })}
                    />
                  </label>
                  <label className="toggle-row form-inline-toggle">
                    <span>{t('Raw TCP HTTP 防护', 'Raw TCP HTTP guard')}</span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={draft.raw_tcp_http_guard}
                      onChange={e => setDraft({ ...draft, raw_tcp_http_guard: e.target.checked })}
                    />
                  </label>
                </div>
                <div className="form-grid-2">
                  <label className="form-field">
                    <span>{t('Shell 提示符正则 (prompt_regex)', 'Prompt regex')}</span>
                    <input
                      spellCheck={false}
                      value={draft.prompt_regex ?? ''}
                      placeholder="root@board:.*#\s*$"
                      onChange={e => setDraft({ ...draft, prompt_regex: e.target.value || null })}
                    />
                  </label>
                  <label className="form-field">
                    <span>{t('启动特征模式（每行一条，用于 Boot 分段）', 'Boot patterns (one per line)')}</span>
                    <textarea
                      rows={2}
                      spellCheck={false}
                      value={bootText}
                      onChange={e => setBootText(e.target.value)}
                    />
                  </label>
                </div>
              </section>

              {/* 5. Triggers CRUD */}
              <section className="pm-section">
                <div className="pm-section-head">
                  <h4>{t(`触发器规则 (${draft.triggers.length})`, `Trigger Rules (${draft.triggers.length})`)}</h4>
                  <button type="button" className="pop-mini-btn" onClick={addTrigger}>
                    <Plus size={13} aria-hidden="true" />
                    <span>{t('添加规则', 'Add rule')}</span>
                  </button>
                </div>
                <div className="pm-triggers">
                  {draft.triggers.map((rule, idx) => (
                    <div key={rule.id} className="pm-trigger-row">
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        aria-label={t(`启用规则 ${rule.name}`, `Enable ${rule.name}`)}
                        onChange={e => updateTrigger(idx, { enabled: e.target.checked })}
                      />
                      <input
                        className="pm-trg-name"
                        placeholder={t('规则名称', 'Name')}
                        value={rule.name}
                        onChange={e => updateTrigger(idx, { name: e.target.value })}
                      />
                      <input
                        className="pm-trg-pattern"
                        placeholder={t('匹配词或正则', 'Pattern')}
                        spellCheck={false}
                        value={rule.pattern}
                        onChange={e => updateTrigger(idx, { pattern: e.target.value })}
                      />
                      <SelectMenu<TriggerRule['severity']>
                        value={rule.severity}
                        aria-label={t('严重级别', 'Severity')}
                        options={[
                          { value: 'info', label: 'Info' },
                          { value: 'warn', label: 'Warn' },
                          { value: 'error', label: 'Error' },
                        ]}
                        onChange={severity => updateTrigger(idx, { severity })}
                      />
                      <label className="pm-trg-flag" title={t('正则表达式', 'Regex')}>
                        <input
                          type="checkbox"
                          checked={rule.regex}
                          onChange={e => updateTrigger(idx, { regex: e.target.checked })}
                        />
                        <span>.*</span>
                      </label>
                      <label className="pm-trg-flag" title={t('命中自动写入书签', 'Auto marker')}>
                        <input
                          type="checkbox"
                          checked={rule.auto_marker}
                          onChange={e => updateTrigger(idx, { auto_marker: e.target.checked })}
                        />
                        <span>{t('标', 'M')}</span>
                      </label>
                      <label className="pm-trg-flag" title={t('命中自动打包故障现场', 'Auto incident')}>
                        <input
                          type="checkbox"
                          checked={rule.auto_incident}
                          onChange={e => updateTrigger(idx, { auto_incident: e.target.checked })}
                        />
                        <span>{t('现场', 'Inc')}</span>
                      </label>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t('删除规则', 'Delete rule')}
                        onClick={() => removeTrigger(idx)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                  {draft.triggers.length === 0 && (
                    <p className="pm-empty">{t('暂无触发器规则', 'No trigger rules configured')}</p>
                  )}
                </div>
              </section>

              {errorText && (
                <p className="incident-error" role="alert">
                  {errorText}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      <footer>
        {confirmDelete && draft && !isNew ? (
          <>
            <span>
              {affectedCmdCount > 0
                ? t(
                    `删除「${draft.alias}」：检测到 ${affectedCmdCount} 条关联命令`,
                    `Delete "${draft.alias}" (${affectedCmdCount} linked commands)`,
                  )
                : t(`确定删除画像「${draft.alias}」吗？`, `Delete profile "${draft.alias}"?`)}
            </span>
            {affectedCmdCount > 0 && (
              <SelectMenu<typeof commandAction>
                aria-label={t('关联命令处理方式', 'Linked command action')}
                value={commandAction}
                options={[
                  { value: 'unlink_to_global', label: t('转为全局命令', 'Unlink to global') },
                  { value: 'delete', label: t('一并删除命令', 'Delete commands too') },
                ]}
                onChange={setCommandAction}
              />
            )}
            <button type="button" onClick={() => setConfirmDelete(false)}>
              {t('取消', 'Cancel')}
            </button>
            <button type="button" className="danger" disabled={saving} onClick={() => void handleDelete()}>
              {t('确认删除', 'Confirm Delete')}
            </button>
          </>
        ) : (
          <>
            {draft && !isNew && (
              <button
                type="button"
                className="danger"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 size={14} aria-hidden="true" />
                {t('删除画像', 'Delete Profile')}
              </button>
            )}
            <span style={{ flex: 1 }} />
            <button type="button" onClick={onClose}>
              {t('关闭', 'Close')}
            </button>
            <button
              type="button"
              className="accent"
              disabled={!draft || saving}
              onClick={() => void handleSave()}
            >
              {saving ? t('保存中…', 'Saving…') : t('保存画像', 'Save Profile')}
            </button>
          </>
        )}
      </footer>
    </Dialog>
  );
}
