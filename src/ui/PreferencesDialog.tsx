import { useState } from 'react';
import { Bot, Folder, Info, Minus, Plus, Shield, Trash2, X } from 'lucide-react';
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_LOGGING_CONFIG,
  openDirDialog,
  type CustomHighlightColor,
  type CustomHighlightRule,
  type GlobalSettings,
  type LoggingConfig,
  type PermissionPolicy,
  type TrayQuitBehavior,
} from '../bridge';
import { Dialog } from './Popup';
import { SelectMenu } from './SelectMenu';
import { Parameters } from './Parameters';
import { useText } from './i18n';

function Keywords({
  name,
  words,
  onChange,
}: {
  name: string;
  words: string[];
  onChange: (values: string[]) => void;
}) {
  const t = useText();
  const [entry, setEntry] = useState('');

  function commit(text: string) {
    if (!text) return;
    onChange([
      ...new Set([
        ...words,
        ...text
          .split(/[,，]/)
          .map(s => s.trim())
          .filter(Boolean),
      ]),
    ]);
    setEntry('');
  }

  return (
    <div
      className="keywords"
      onClick={e => {
        if (e.currentTarget === e.target) e.currentTarget.querySelector('input')?.focus();
      }}
    >
      {words.map(word => (
        <button
          key={word}
          type="button"
          title={word}
          aria-label={t('移除 ', 'Remove ') + word}
          onMouseDown={e => e.preventDefault()}
          onClick={() => onChange(words.filter(w => w !== word))}
        >
          <span>{word}</span>
          <X size={13} aria-hidden="true" />
        </button>
      ))}
      <input
        aria-label={name + t('关键字', ' keywords')}
        value={entry}
        onChange={e => {
          const text = e.currentTarget.value;
          if (/[,，]$/.test(text)) commit(text);
          else setEntry(text);
        }}
        onBlur={() => commit(entry)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            commit(entry);
          }
          if (e.key === 'Backspace' && !entry && words.length) {
            onChange(words.slice(0, -1));
          }
        }}
      />
    </div>
  );
}

export interface PreferencesDialogProps {
  settings: GlobalSettings;
  logging: LoggingConfig;
  defaultLogDirectory?: string;
  onClose: () => void;
  onSave: (nextSettings: GlobalSettings, nextLogging: LoggingConfig) => Promise<void>;
}

type DropdownField =
  | 'language'
  | 'theme'
  | 'shortcut_scheme'
  | 'tray_quit_behavior'
  | 'default_permission_policy'
  | 'capture_eviction'
  | 'encoding';

function cloneSettings(s: GlobalSettings): GlobalSettings {
  return {
    ...s,
    defaults: { ...s.defaults },
    dangerous_command_patterns: [...s.dangerous_command_patterns],
    approve_hardware_controls: s.approve_hardware_controls ?? true,
    merge_preset_highlight_words: s.merge_preset_highlight_words ?? true,
    error_words: [...s.error_words],
    warning_words: [...s.warning_words],
    custom_highlights: (s.custom_highlights ?? []).map(r => ({ ...r })),
  };
}

const HIGHLIGHT_COLORS: CustomHighlightColor[] = ['red', 'amber', 'green', 'blue', 'purple', 'cyan'];

function intInRange(n: number, min: number, max: number): boolean {
  return Number.isInteger(n) && n >= min && n <= max;
}

export default function PreferencesDialog({
  settings,
  logging,
  defaultLogDirectory,
  onClose,
  onSave,
}: PreferencesDialogProps) {
  const t = useText();
  const [draftSettings, setDraftSettings] = useState<GlobalSettings>(() => cloneSettings(settings));
  const [draftLogging, setDraftLogging] = useState<LoggingConfig>(() => ({ ...logging }));
  const [patternsText, setPatternsText] = useState(() =>
    settings.dangerous_command_patterns.join('\n'),
  );
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const validApprovalTimeout = intInRange(draftSettings.approval_timeout_seconds, 10, 300);
  const validLockTtl = intInRange(draftSettings.lock_ttl_seconds, 10, 3600);
  const validIdleShutdown = intInRange(draftSettings.idle_shutdown_seconds, 0, 86400);
  const validFontSize = intInRange(draftSettings.font_size, 10, 24);
  const validCapacity = intInRange(draftLogging.log_capacity_mib, 1, 1024);
  const validSegment = intInRange(draftLogging.segment_size_mib, 1, 16);
  const validCaptureQuota = intInRange(draftLogging.capture_quota_mib, 64, 4096);

  const validCustomHighlights = (draftSettings.custom_highlights ?? []).every(r => {
    if (!r.enabled || !r.regex || !r.pattern) return true;
    try {
      new RegExp(r.pattern);
      return true;
    } catch {
      return false;
    }
  });

  const allValid =
    validApprovalTimeout &&
    validLockTtl &&
    validIdleShutdown &&
    validFontSize &&
    validCapacity &&
    validSegment &&
    validCaptureQuota &&
    validCustomHighlights;

  function patchSettings(patch: Partial<GlobalSettings>) {
    setDraftSettings(prev => ({ ...prev, ...patch }));
    setError('');
  }

  function patchLogging(patch: Partial<LoggingConfig>) {
    setDraftLogging(prev => ({ ...prev, ...patch }));
    setError('');
  }

  function buildNormalizedSettings(): GlobalSettings {
    const patterns = patternsText
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    return {
      ...draftSettings,
      dangerous_command_patterns: patterns,
    };
  }

  function isDirty(): boolean {
    const nextSettings = buildNormalizedSettings();
    return (
      JSON.stringify(settings) !== JSON.stringify(nextSettings) ||
      JSON.stringify(logging) !== JSON.stringify(draftLogging)
    );
  }

  function requestClose() {
    if (saving) return;
    if (!isDirty()) onClose();
    else setDiscard(prev => !prev);
  }

  async function submit() {
    if (!allValid || saving) return;
    setSaving(true);
    setError('');
    try {
      await onSave(buildNormalizedSettings(), draftLogging);
    } catch (reason) {
      setError(
        t('保存失败：', 'Save failed: ') +
          (reason && typeof reason === 'object' && 'message' in reason
            ? String((reason as { message: unknown }).message)
            : String(reason)),
      );
      setSaving(false);
    }
  }

  async function browseLogDir() {
    try {
      const selected = await openDirDialog({
        title: t('选择日志目录', 'Choose log folder'),
        defaultPath: draftLogging.directory || defaultLogDirectory,
      });
      if (selected) patchLogging({ directory: selected });
    } catch (reason) {
      setError(String(reason));
    }
  }

  function restoreDefaults() {
    const defS = cloneSettings(DEFAULT_GLOBAL_SETTINGS);
    const defL = { ...DEFAULT_LOGGING_CONFIG };
    setDraftSettings(defS);
    setDraftLogging(defL);
    setPatternsText(defS.dangerous_command_patterns.join('\n'));
    setError('');
  }

  function renderChoice<V extends string>(
    field: DropdownField,
    label: string,
    value: V,
    options: Record<V, string>,
    onSelect: (next: V) => void,
    width = 180,
  ) {
    return (
      <div className="pref-field">
        <span className="pref-label">{label}</span>
        <SelectMenu
          className="pref-select"
          aria-label={label}
          value={value}
          menuWidth={width}
          options={(Object.keys(options) as V[]).map(key => ({
            value: key, label: options[key], lang: field === 'language' ? key : undefined,
          }))}
          onChange={onSelect}
        />
      </div>
    );
  }

  const trayQuitOptions: Record<TrayQuitBehavior, string> = {
    ask: t('弹窗确认', 'Ask every time'),
    close_window_keep_service: t('仅关窗口，保留后台', 'Close window, keep service'),
    stop_if_idle: t('无连接时停止后台', 'Stop service if idle'),
    force_stop: t('强制停止后台', 'Force stop service'),
  };

  const policyOptions: Record<PermissionPolicy, string> = {
    read_only: t('只读观测', 'Read-only'),
    approve_write: t('写入审批', 'Approve write'),
    shared: t('共享写入（高危审批）', 'Shared (danger approval)'),
    exclusive: t('独占写入', 'Exclusive'),
  };

  return (
    <Dialog settings title={t('全局设置', 'Settings')} onClose={requestClose}>
      <div className="pref-scroll" inert={discard || saving || undefined}>
        {/* 1. General */}
        <section>
          <div className="pref-heading">
            <strong>{t('常规与交互', 'General & Interaction')}</strong>
          </div>
          <div className="pref-grid-2">
            {renderChoice(
              'language',
              t('界面语言 / Language', 'Language'),
              draftSettings.language,
              { 'zh-CN': '简体中文', en: 'English' },
              language => patchSettings({ language }),
              160,
            )}
            {renderChoice(
              'theme',
              t('主题外观', 'Theme'),
              draftSettings.theme,
              {
                light: t('浅色', 'Light'),
                dark: t('深色', 'Dark'),
                system: t('跟随系统', 'System'),
              },
              theme => patchSettings({ theme }),
              160,
            )}
          </div>
          <div className="pref-grid-2">
            {renderChoice(
              'shortcut_scheme',
              t('快捷键方案', 'Shortcut scheme'),
              draftSettings.shortcut_scheme,
              {
                terminal_first: t('终端优先 (直输透传 Ctrl+A..Z)', 'Terminal-first (pass Ctrl+A..Z)'),
                legacy: t('传统兼容 (v2.2.2)', 'Legacy (v2.2.2)'),
              },
              shortcut_scheme => patchSettings({ shortcut_scheme }),
              250,
            )}
            {renderChoice(
              'tray_quit_behavior',
              t('托盘退出行为', 'Tray quit behavior'),
              draftSettings.tray_quit_behavior,
              trayQuitOptions,
              tray_quit_behavior => patchSettings({ tray_quit_behavior }),
              230,
            )}
          </div>
          <label className="toggle-row">
            <span>{t('关闭窗口时收起到系统托盘', 'Minimize to system tray on close')}</span>
            <input
              type="checkbox"
              role="switch"
              checked={draftSettings.tray}
              onChange={e => patchSettings({ tray: e.target.checked })}
            />
          </label>
        </section>

        <section>
          <div className="pref-heading">
            <strong><Bot size={15} aria-hidden="true" />{t('AI 协同', 'AI collaboration')}</strong>
            <small>{t('适用于所有串口，写入审批始终按权限策略执行。', 'Applies to all ports. Write approvals still follow the port policy.')}</small>
          </div>
          <div className="pref-grid-2">
            {([
              ['ai_activity', t('实时工作状态', 'Live activity')],
              ['ai_command_intent', t('命令目的与预期结果', 'Command intent and expected result')],
              ['ai_annotations', t('日志行内批注', 'Inline log annotations')],
              ['ai_findings', t('分析结论与通知', 'Findings and notifications')],
            ] as const).map(([key, label]) => (
              <label className="toggle-row" key={key}>
                <span>{label}</span>
                <input
                  type="checkbox"
                  role="switch"
                  name={key}
                  checked={draftSettings[key]}
                  onChange={e => patchSettings({ [key]: e.target.checked })}
                />
              </label>
            ))}
          </div>
          <small>{t(
            '关闭后停止接收对应的 AI 信息，并隐藏终端中的相关内容。已保存的日志不会删除。',
            'Turning a feature off stops new reports and hides its content in the terminal. Saved logs are preserved.',
          )}</small>
        </section>

        {/* 2. Serial Defaults */}
        <section>
          <div className="pref-heading">
            <strong>{t('默认串口参数', 'Serial Defaults')}</strong>
            <small>{t('设备画像优先于默认参数。波特率优先使用该串口上次的选择。', 'Profiles override defaults. Each port remembers your last baud rate selection.')}</small>
          </div>
          <Parameters
            config={draftSettings.defaults}
            onChange={defaults => patchSettings({ defaults })}
          />
        </section>

        {/* 3. Security & Collaboration */}
        <section>
          <div className="pref-heading">
            <strong>
              <Shield size={15} aria-hidden="true" />{' '}
              {t('安全与人机协同', 'Security & Collaboration')}
            </strong>
            <small>{t('默认权限、高危命令审批与租约控制', 'Default policy, danger rules & lock TTL')}</small>
          </div>
          <div className="pref-row">
            {renderChoice(
              'default_permission_policy',
              t('默认权限策略', 'Default policy'),
              draftSettings.default_permission_policy,
              policyOptions,
              default_permission_policy => patchSettings({ default_permission_policy }),
              220,
            )}
          </div>
          <div className="pref-num-grid">
            <label className="pref-num-field">
              <span>{t('审批超时 (秒)', 'Approval timeout (s)')}</span>
              <input
                type="number"
                min={10}
                max={300}
                step={1}
                value={Number.isNaN(draftSettings.approval_timeout_seconds) ? '' : draftSettings.approval_timeout_seconds}
                aria-invalid={!validApprovalTimeout}
                onChange={e => patchSettings({ approval_timeout_seconds: e.currentTarget.valueAsNumber })}
              />
              <small>{t('10–300，默认 30', '10–300, default 30')}</small>
            </label>
            <label className="pref-num-field">
              <span>{t('写锁租约 TTL (秒)', 'Lock TTL (s)')}</span>
              <input
                type="number"
                min={10}
                max={3600}
                step={10}
                value={Number.isNaN(draftSettings.lock_ttl_seconds) ? '' : draftSettings.lock_ttl_seconds}
                aria-invalid={!validLockTtl}
                onChange={e => patchSettings({ lock_ttl_seconds: e.currentTarget.valueAsNumber })}
              />
              <small>{t('10–3600，默认 300', '10–3600, default 300')}</small>
            </label>
            <label className="pref-num-field">
              <span>{t('无头空闲退出 (秒)', 'Idle shutdown (s)')}</span>
              <input
                type="number"
                min={0}
                max={86400}
                step={60}
                value={Number.isNaN(draftSettings.idle_shutdown_seconds) ? '' : draftSettings.idle_shutdown_seconds}
                aria-invalid={!validIdleShutdown}
                onChange={e => patchSettings({ idle_shutdown_seconds: e.currentTarget.valueAsNumber })}
              />
              <small>{t('0=禁用，默认 600', '0=off, default 600')}</small>
            </label>
          </div>
          <label className="toggle-row">
            <span>
              {t('共享模式下硬件控制强制审批', 'Require approval for hardware controls in shared mode')}
              <small>{t('覆盖复位脉冲、Break、热重配与暂放 COM 口', 'Covers reset pulses, Break, reconfigure, and suspend')}</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={draftSettings.approve_hardware_controls ?? true}
              onChange={e => patchSettings({ approve_hardware_controls: e.target.checked })}
            />
          </label>
          <div className="pref-textarea-block">
            <label htmlFor="danger-patterns">
              {t('高危命令正则规则（每行一条，命中即强制审批）', 'Dangerous command regex patterns (one per line, forces approval)')}
            </label>
            <textarea
              id="danger-patterns"
              rows={3}
              spellCheck={false}
              value={patternsText}
              placeholder="(?i)\b(flash_erase|mkfs|reboot|poweroff|ubiformat|wipefs)\b|\bdd\s+if=|\brm\s+-rf\s+/"
              onChange={e => {
                setPatternsText(e.currentTarget.value);
                setError('');
              }}
            />
          </div>
        </section>

        {/* 4. Log Storage (Hot Reload) */}
        <section>
          <div className="pref-heading">
            <strong>{t('日志与采集存储', 'Log & Capture Storage')}</strong>
            <small className="hot-reload-tag">
              <Info size={14} aria-hidden="true" />
              {t('保存后通过 reload_config 热生效，无需重启后台', 'Hot-reloaded via reload_config — no restart required')}
            </small>
          </div>
          <div className="dir-row">
            <input
              aria-label={t('日志目录', 'Log folder')}
              value={draftLogging.directory || defaultLogDirectory || t('默认日志目录', 'Default log folder')}
              title={draftLogging.directory || defaultLogDirectory}
              readOnly
            />
            <button type="button" onClick={() => void browseLogDir()}>
              <Folder size={15} aria-hidden="true" />
              {t('选择目录', 'Browse')}
            </button>
            <button type="button" onClick={() => patchLogging({ directory: '' })}>
              {t('恢复默认', 'Use default')}
            </button>
          </div>
          <div className="pref-num-grid">
            <label className="pref-num-field">
              <span>{t('单口日志容量 (MiB)', 'Log capacity (MiB)')}</span>
              <input
                type="number"
                min={1}
                max={1024}
                step={1}
                value={Number.isNaN(draftLogging.log_capacity_mib) ? '' : draftLogging.log_capacity_mib}
                aria-invalid={!validCapacity}
                onChange={e => patchLogging({ log_capacity_mib: e.currentTarget.valueAsNumber })}
              />
              <small>{t('1–1024，默认 32', '1–1024, default 32')}</small>
            </label>
            <label className="pref-num-field">
              <span>{t('单段大小 (MiB)', 'Segment size (MiB)')}</span>
              <input
                type="number"
                min={1}
                max={16}
                step={1}
                value={Number.isNaN(draftLogging.segment_size_mib) ? '' : draftLogging.segment_size_mib}
                aria-invalid={!validSegment}
                onChange={e => patchLogging({ segment_size_mib: e.currentTarget.valueAsNumber })}
              />
              <small>{t('1–16，默认 4', '1–16, default 4')}</small>
            </label>
            <label className="pref-num-field">
              <span>{t('采集配额 (MiB)', 'Capture quota (MiB)')}</span>
              <input
                type="number"
                min={64}
                max={4096}
                step={64}
                value={Number.isNaN(draftLogging.capture_quota_mib) ? '' : draftLogging.capture_quota_mib}
                aria-invalid={!validCaptureQuota}
                onChange={e => patchLogging({ capture_quota_mib: e.currentTarget.valueAsNumber })}
              />
              <small>{t('64–4096，默认 512', '64–4096, default 512')}</small>
            </label>
          </div>
          <div className="pref-row">
            {renderChoice(
              'capture_eviction',
              t('采集满配额策略', 'Capture eviction'),
              draftLogging.capture_eviction,
              {
                lru: t('LRU 自动淘汰最旧采集', 'LRU auto-evict oldest'),
                reject: t('超出配额时拒绝采集', 'Reject when quota full'),
              },
              capture_eviction => patchLogging({ capture_eviction }),
              220,
            )}
          </div>
        </section>

        {/* 5. Terminal Display */}
        <section>
          <div className="pref-heading">
            <strong>{t('终端显示', 'Terminal Display')}</strong>
            <small>{t('窗口编码不影响 Telnet 与 MCP', 'Window encoding does not affect Telnet or MCP')}</small>
          </div>
          <div className="pref-grid-2">
            {renderChoice(
              'encoding',
              t('默认解码编码', 'Default encoding'),
              draftSettings.encoding,
              { 'utf-8': 'UTF-8', gb18030: 'GB18030', 'latin-1': 'LATIN-1' },
              encoding => patchSettings({ encoding }),
              160,
            )}
            <div className="pref-field">
              <span className="pref-label">{t('终端字号', 'Font size')}</span>
              <div className="stepper">
                <button
                  type="button"
                  aria-label={t('减小字号', 'Decrease font size')}
                  disabled={draftSettings.font_size <= 10}
                  onClick={() => patchSettings({ font_size: Math.max(10, draftSettings.font_size - 1) })}
                >
                  <Minus size={14} aria-hidden="true" />
                </button>
                <input
                  type="number"
                  min={10}
                  max={24}
                  aria-label={t('终端字号', 'Font size')}
                  aria-invalid={!validFontSize}
                  value={Number.isNaN(draftSettings.font_size) ? '' : draftSettings.font_size}
                  onChange={e => patchSettings({ font_size: e.currentTarget.valueAsNumber })}
                  onBlur={() =>
                    patchSettings({
                      font_size: Math.max(
                        10,
                        Math.min(24, Math.round(draftSettings.font_size || 13)),
                      ),
                    })
                  }
                />
                <span>px</span>
                <button
                  type="button"
                  aria-label={t('增大字号', 'Increase font size')}
                  disabled={draftSettings.font_size >= 24}
                  onClick={() => patchSettings({ font_size: Math.min(24, draftSettings.font_size + 1) })}
                >
                  <Plus size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
          <div className="tag-row">
            <div className="error-tags">
              <i aria-hidden="true" />
              {t('错误', 'Error')}
              <Keywords
                name={t('错误', 'Error')}
                words={draftSettings.error_words}
                onChange={error_words => patchSettings({ error_words })}
              />
            </div>
            <div className="warning-tags">
              <i aria-hidden="true" />
              {t('警告', 'Warning')}
              <Keywords
                name={t('警告', 'Warning')}
                words={draftSettings.warning_words}
                onChange={warning_words => patchSettings({ warning_words })}
              />
            </div>
          </div>
          <label className="toggle-row">
            <span>
              {t('合并设备画像预设高亮词', 'Merge profile preset highlight keywords')}
              <small>{t('关闭后留空错误/警告词即可彻底禁用对应高亮', 'When off, leaving keyword lists empty fully disables highlighting')}</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={draftSettings.merge_preset_highlight_words ?? true}
              onChange={e => patchSettings({ merge_preset_highlight_words: e.target.checked })}
            />
          </label>
          <small>
            {t(
              '高亮关键字用逗号分隔，不区分大小写，自动智能词边界防误吞。',
              'Separate keywords with commas. Case-insensitive with smart word boundaries.',
            )}
          </small>

          <div className="pref-custom-hl">
            <div className="pref-custom-hl-head">
              <strong>{t(`自定义多色高亮规则 (${(draftSettings.custom_highlights ?? []).length}/32)`, `Custom Highlight Rules (${(draftSettings.custom_highlights ?? []).length}/32)`)}</strong>
              <button
                type="button"
                className="pop-mini-btn"
                disabled={(draftSettings.custom_highlights ?? []).length >= 32}
                onClick={() => {
                  const list = draftSettings.custom_highlights ?? [];
                  const nextRule: CustomHighlightRule = {
                    id: `hl_${Date.now().toString(36)}_${list.length}`,
                    name: t('新规则', 'Rule'),
                    pattern: '',
                    regex: false,
                    case_sensitive: false,
                    color: 'cyan',
                    enabled: true,
                  };
                  patchSettings({ custom_highlights: [...list, nextRule] });
                }}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t('添加规则', 'Add')}</span>
              </button>
            </div>
            {(draftSettings.custom_highlights ?? []).map((rule, idx) => {
              let invalidRe = false;
              if (rule.enabled && rule.regex && rule.pattern) {
                try {
                  new RegExp(rule.pattern);
                } catch {
                  invalidRe = true;
                }
              }
              const update = (patch: Partial<CustomHighlightRule>) => {
                const list = (draftSettings.custom_highlights ?? []).map((item, i) =>
                  i === idx ? { ...item, ...patch } : item,
                );
                patchSettings({ custom_highlights: list });
              };
              return (
                <div key={rule.id} className="pref-hl-row">
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    aria-label={t(`启用规则 ${rule.name}`, `Enable ${rule.name}`)}
                    onChange={e => update({ enabled: e.currentTarget.checked })}
                  />
                  <input
                    className="pref-hl-pattern"
                    placeholder={t('匹配词或正则…', 'Pattern…')}
                    spellCheck={false}
                    aria-invalid={invalidRe || undefined}
                    value={rule.pattern}
                    onChange={e => update({ pattern: e.currentTarget.value })}
                  />
                  <SelectMenu
                    aria-label={t('高亮颜色', 'Highlight color')}
                    value={rule.color}
                    options={HIGHLIGHT_COLORS.map(value => ({ value, label: value }))}
                    onChange={color => update({ color })}
                    menuWidth={160}
                  />
                  <label className="pm-trg-flag" title={t('正则', 'Regex')}>
                    <input type="checkbox" checked={rule.regex} onChange={e => update({ regex: e.currentTarget.checked })} />
                    <span>.*</span>
                  </label>
                  <label className="pm-trg-flag" title={t('区分大小写', 'Match case')}>
                    <input type="checkbox" checked={rule.case_sensitive} onChange={e => update({ case_sensitive: e.currentTarget.checked })} />
                    <span>Aa</span>
                  </label>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t('删除高亮规则', 'Remove rule')}
                    onClick={() => patchSettings({ custom_highlights: (draftSettings.custom_highlights ?? []).filter((_, i) => i !== idx) })}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <footer>
        {discard ? (
          <>
            <span>{t('更改尚未保存，确定放弃吗？', 'Discard unsaved changes?')}</span>
            <button type="button" onClick={() => setDiscard(false)}>
              {t('继续编辑', 'Keep editing')}
            </button>
            <button type="button" className="danger" onClick={onClose}>
              {t('放弃更改', 'Discard changes')}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="reset" disabled={saving} onClick={restoreDefaults}>
              {t('恢复全部默认', 'Restore defaults')}
            </button>
            <small role="alert" title={error}>
              {error}
            </small>
            <button type="button" disabled={saving} onClick={requestClose}>
              {t('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="accent"
              disabled={saving || !allValid}
              onClick={() => void submit()}
            >
              {saving ? t('保存中...', 'Saving...') : t('保存并热重载', 'Save & Apply')}
            </button>
          </>
        )}
      </footer>
    </Dialog>
  );
}
