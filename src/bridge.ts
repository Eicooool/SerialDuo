import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type { UnlistenFn };

export type LineEnding = '' | '\r' | '\n' | '\r\n';
export type Encoding = 'utf-8' | 'gb18030' | 'latin-1';
export type ClientRole = 'gui' | 'mcp' | 'cli' | 'telnet' | 'raw_tcp';
export type PermissionPolicy = 'read_only' | 'approve_write' | 'shared' | 'exclusive';
export type ResetPreset = 'none' | 'esp32_reset' | 'esp32_bootloader' | 'stm32_reset' | 'dtr_reset' | 'rts_reset';
export type HighlightPreset = 'generic' | 'linux_kernel' | 'uboot' | 'esp_idf' | 'rt_thread' | 'at';
export type CustomHighlightColor = 'red' | 'amber' | 'green' | 'blue' | 'purple' | 'cyan';
export type TrayQuitBehavior = 'ask' | 'close_window_keep_service' | 'stop_if_idle' | 'force_stop';

export interface CustomHighlightRule {
  id: string;
  name: string;
  pattern: string;
  regex: boolean;
  case_sensitive: boolean;
  color: CustomHighlightColor;
  enabled: boolean;
}

export const ALL_ERROR_CODES = [
  'PROTOCOL_INCOMPATIBLE',
  'AUTH_FAILED',
  'GUI_ALREADY_CONNECTED',
  'TOO_MANY_CLIENTS',
  'INVALID_PARAMS',
  'PORT_NOT_OPEN',
  'PORT_ALREADY_OPEN_CONFLICT',
  'PORT_DISCONNECTED',
  'PORT_SUSPENDED',
  'PORT_BUSY',
  'HWID_MISMATCH',
  'EPOCH_MISMATCH',
  'WRITE_LOCKED',
  'PERMISSION_DENIED',
  'APPROVAL_DENIED',
  'APPROVAL_TIMEOUT',
  'WRITE_QUEUE_FULL',
  'PARTIAL_WRITE',
  'DEVICE_IO_ERROR',
  'INVALID_CURSOR',
  'HISTORY_CHANGED',
  'CAPTURE_NOT_FOUND',
  'CAPTURE_QUOTA_EXCEEDED',
  'OPERATION_CANCELLED',
  'SERVICE_STOPPING',
  'SERVICE_OFFLINE',
] as const;

export type ErrorCode = (typeof ALL_ERROR_CODES)[number];

const ERROR_CODE_SET = new Set<string>(ALL_ERROR_CODES);

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface PortConfig {
  baudrate: number;
  bytesize: 5 | 6 | 7 | 8;
  parity: 'N' | 'E' | 'O' | 'M' | 'S';
  stopbits: 1 | 1.5 | 2;
  flow_control: 'none' | 'rtscts' | 'xonxoff';
  dtr: boolean;
  rts: boolean;
}

export interface ClientInfo {
  id: string;
  role: ClientRole;
  name: string;
  version?: string | null;
  pid?: number | null;
  address?: string | null;
  connected_at_ms?: number;
}

export interface ApprovalRequest {
  approval_id: string;
  port: string;
  owner: string;
  client_name: string;
  op: 'send' | 'send_bytes' | 'execute' | 'control_lines' | 'send_break' | 'reconfigure_port' | 'suspend_port' | 'run_sequence';
  summary: string;
  purpose?: string | null;
  expected_result?: string | null;
  byte_len: number;
  matched_danger_rule?: string | null;
  profile_notes?: string | null;
  expires_at_ms: number;
}

export interface ApprovalDecision {
  approval_id: string;
  decision: 'allow_once' | 'allow_session' | 'deny';
  grant_minutes?: number;
}

export type ApprovalResolvedEvent = {
  approval_id: string;
  resolved: true;
  decision?: 'allow_once' | 'allow_session' | 'deny' | 'timeout' | 'cancelled';
  port?: string;
};

export type ApprovalEvent = ApprovalRequest | ApprovalResolvedEvent;

export interface TriggerRule {
  id: string;
  name: string;
  pattern: string;
  regex: boolean;
  severity: 'info' | 'warn' | 'error';
  enabled: boolean;
  auto_marker: boolean;
  auto_incident: boolean;
}

export interface TriggerHit {
  port: string;
  boot_id: number;
  ts_ms: number;
  rule_id: string;
  rule_name: string;
  severity: 'info' | 'warn' | 'error';
  matched_line: string;
  incident_id?: string | null;
}

/** Aligned 1:1 with config/profiles.json */
export interface DeviceProfile {
  id: string;
  alias: string;
  notes: string;
  match: {
    hwid_exact: string | null;
    usb_location?: string | null;
    vid_pid: string | null;
    port_fallback: string | null;
  };
  serial: PortConfig;
  encoding: Encoding;
  line_ending: LineEnding;
  local_echo?: boolean;
  send_delay_char_ms?: number;
  send_delay_line_ms?: number;
  prompt_regex: string | null;
  highlight_preset: HighlightPreset;
  pinned: boolean;
  auto_reconnect: boolean;
  permission_policy: PermissionPolicy | null;
  telnet_mode: 'disabled' | 'read_only' | 'shared';
  telnet_fixed_port: number | null;
  raw_tcp: boolean;
  raw_tcp_http_guard: boolean;
  reset_preset: ResetPreset;
  boot_patterns: string[];
  triggers: TriggerRule[];
  last_seen_port: string | null;
}

/** Aligned 1:1 with config/commands.json */
export interface CommandPresetItem {
  id: string;
  name: string;
  profile_id: string | null;
  payload: string;
  format: 'text' | 'hex';
  newline: LineEnding;
  send_immediately: boolean;
  delay_ms: number;
  tags: string[];
}

/** Aligned 1:1 with config/settings.json */
export interface GlobalSettings {
  version: 3;
  defaults: PortConfig;
  language: 'zh-CN' | 'en';
  theme: 'light' | 'dark' | 'system';
  shortcut_scheme: 'terminal_first' | 'legacy';
  encoding: Encoding;
  font_size: number;
  ai_activity: boolean;
  ai_command_intent: boolean;
  ai_annotations: boolean;
  ai_findings: boolean;
  tray: boolean;
  tray_quit_behavior: TrayQuitBehavior;
  default_permission_policy: PermissionPolicy;
  dangerous_command_patterns: string[];
  approve_hardware_controls?: boolean;
  approval_timeout_seconds: number;
  lock_ttl_seconds: number;
  idle_shutdown_seconds: number;
  error_words: string[];
  warning_words: string[];
  merge_preset_highlight_words?: boolean;
  custom_highlights?: CustomHighlightRule[];
}

/** Aligned 1:1 with config/logging.json */
export interface LoggingConfig {
  version: 3;
  directory: string;
  log_capacity_mib: number;
  segment_size_mib: number;
  capture_quota_mib: number;
  capture_eviction: 'lru' | 'reject';
}

export interface ConfigBundle {
  settings: GlobalSettings;
  profiles: DeviceProfile[];
  commands: CommandPresetItem[];
  logging: LoggingConfig;
}

export interface ActiveExecution {
  exec_id: string;
  owner: string;
  client_name: string;
  op?: 'execute' | 'wait_for' | 'run_sequence';
  command_preview: string;
  started_at_ms: number;
  expect_summary?: string | null;
  purpose?: string | null;
  expected_result?: string | null;
}

export interface AiActivityReport {
  owner: string;
  client_name: string;
  message: string;
  expires_at_ms: number;
}

export interface PortSnapshot {
  port: string;
  hwid?: string | null;
  epoch: string;
  connected: boolean;
  suspended: boolean;
  suspend_reason?: string | null;
  error: ErrorPayload | null;
  config: PortConfig;
  profile_id?: string | null;
  profile_alias?: string | null;
  boot_id: number;
  permission_policy: PermissionPolicy;
  input_mode: 'shared' | 'locked';
  write_lock: string | null;
  write_lock_name?: string | null;
  write_lock_expires_at_ms?: number | null;
  cursor_start: string;
  cursor_end: string;
  rx_bytes: number;
  tx_bytes: number;
  write_sequence: number;
  pending_writes: number;
  write_in_progress: boolean;
  active_executions: ActiveExecution[];
  ai_activities?: AiActivityReport[];
  ai_reads?: { owner: string; client_name: string; op: 'read_output' | 'search_history' }[];
  telnet: string | null;
  raw_tcp: string | null;
  terminal_clients: number;
  clients: ClientInfo[];
  log_path: string;
  journal_dropped_events: number;
  journal_error: ErrorPayload | null;
  recent_alerts: { errors: number; warnings: number; reboots: number };
}

export function canWrite(snap: PortSnapshot | undefined): boolean {
  return Boolean(snap?.connected && !snap.suspended &&
    (snap.write_lock === 'gui' || (!snap.write_lock && snap.permission_policy !== 'exclusive')));
}

export type EventKind =
  | 'rx' | 'tx' | 'tx_error' | 'open' | 'close' | 'disconnect'
  | 'suspend' | 'resume' | 'boot' | 'marker' | 'config_change' | 'lock_change' | 'security_reject';

export interface StreamEvent {
  seq: number;
  ts_ms: number;
  boot_id: number;
  kind: EventKind;
  source?: string;
  client_name?: string | null;
  base64?: string;
  text?: string;
  meta?: Record<string, unknown> | null;
}

export interface StreamBatch {
  port: string;
  epoch: string;
  cursor: string;
  lost_bytes: number;
  overflow_dropped_chunks?: number;
  events: StreamEvent[];
}

export type ServiceNoticeEvent =
  | { event: 'lock_revoked'; ts_ms: number; port: string; data: { previous_holder: string; new_holder: string } }
  | { event: 'suspend_timeout_warning'; ts_ms: number; port: string; data: { reason: string; since_ms: number } }
  | { event: 'security_reject'; ts_ms: number; port: string; data: { protocol: 'telnet' | 'raw_tcp'; reason: string; peer: string } }
  | { event: 'auto_reconnected'; ts_ms: number; port: string; data: { epoch: string; alias?: string | null } }
  | { event: 'devices_changed'; ts_ms: number; port: string; data: { reason: 'arrival' | 'removal' | 'refresh' } }
  | { event: 'journal_overflow'; ts_ms: number; port: string; data: { journal_dropped_events: number } };

export interface IncidentSummary {
  incident_id: string;
  uri: string;
  created_at_ms: number;
  port: string;
  profile_alias?: string | null;
  label: string;
  severity: 'info' | 'warn' | 'error';
  note?: string;
}

export interface IncidentBundle {
  incident_id: string;
  uri: string;
  port: string;
  profile_alias?: string | null;
  created_at_ms: number;
  label: string;
  note?: string;
  severity: 'info' | 'warn' | 'error';
  markdown: string;
  related_captures: string[];
  recent_timeline?: SearchHistoryLine[];
  boot_summary?: BootDiffResponse;
}

export interface CaptureEntry {
  capture_id: string;
  total_bytes: number;
  ts_ms: number;
  capture_path: string;
  capture_abs_path: string;
}

export interface ReadCaptureArgs {
  port: string;
  capture_id: string;
  offset_bytes?: number;
  max_bytes?: number;
  encoding?: Encoding;
  strip_ansi?: boolean;
  include_base64?: boolean;
}

export interface ReadCaptureResponse {
  port: string;
  capture_id: string;
  total_bytes: number;
  text: string;
  offset_bytes: number;
  next_offset_bytes: number;
  has_more: boolean;
  base64?: string;
}

export interface SearchCaptureArgs {
  port: string;
  capture_id: string;
  keyword: string;
  regex?: boolean;
  sensitive?: boolean;
  context_lines?: number;
  limit?: number;
  encoding?: Encoding;
  strip_ansi?: boolean;
}

export interface SearchCaptureMatch {
  line_number: number;
  byte_offset: number;
  text: string;
  before: string[];
  after: string[];
}

export interface SearchCaptureResponse {
  port: string;
  capture_id: string;
  total_matches: number;
  truncated: boolean;
  matches: SearchCaptureMatch[];
}

export interface PruneCapturesArgs {
  port: string;
  keep?: number;
  older_than_days?: number;
}

export interface BootDiffArgs {
  port: string;
  boot_a?: number;
  boot_b?: number;
  max_diffs?: number;
  ignore_timestamps?: boolean;
  encoding?: Encoding;
  strip_ansi?: boolean;
}

export interface BootDiffItem {
  kind: 'added' | 'removed';
  text: string;
  count?: number;
}

export interface BootDiffResponse {
  port: string;
  boot_a: number;
  boot_b: number;
  lines_a: number;
  lines_b: number;
  new_errors: string[];
  diffs: BootDiffItem[];
  truncated: boolean;
}

export interface PlotStatsSeries {
  name: string;
  count: number;
  min: number;
  max: number;
  mean: number;
  last: number;
  last_ts_ms: number;
  recent: Array<{ ts_ms: number; value: number }>;
}

export interface PlotStatsResponse {
  port: string;
  series: PlotStatsSeries[];
}

export type RunSequenceStep =
  | { op: 'send'; text: string; newline?: LineEnding; repeat?: number; delay_ms?: number }
  | { op: 'wait_for'; pattern: string; regex?: boolean; timeout_ms?: number }
  | { op: 'control_lines'; preset?: Exclude<ResetPreset, 'none'>; dtr?: boolean; rts?: boolean }
  | { op: 'send_break'; duration_ms?: number }
  | { op: 'sleep'; duration_ms: number };

export interface RunSequenceArgs {
  port: string;
  steps: RunSequenceStep[];
  exclusive?: boolean;
  timeout?: number;
  expected_epoch?: string;
  purpose?: string;
  expected_result?: string;
}

export interface RunSequenceResult {
  port: string;
  completed: boolean;
  steps_run: number;
  results: unknown[];
  cursor_end: string;
}

export interface Device {
  port: string;
  description: string;
  hwid: string;
  usb_location?: string | null;
  profile?: { id: string; alias: string; notes: string; baudrate: number } | null;
}

export interface Inventory {
  protocol: 2;
  instance_id: string;
  version: string;
  version_warning?: string;
  log_directory: string;
  default_log_directory: string;
  log_capacity_mib: number;
  available: Device[];
  open: PortSnapshot[];
  mcp_clients: ClientInfo[];
}

export interface SearchHistoryArgs {
  port: string;
  keyword?: string;
  regex?: boolean;
  sensitive?: boolean;
  kinds?: (EventKind | 'all')[];
  source?: string | null;
  boot_id?: number | null;
  after?: string | number | null;
  before_time?: string | number | null;
  before?: string | null;
  encoding?: Encoding;
  hex_view?: boolean;
  strip_ansi?: boolean;
  limit?: number;
}

export interface SearchHistoryLine {
  seq: number;
  boot_id: number;
  time: string;
  ts_ms: number;
  kind: EventKind;
  source?: string;
  client_name?: string | null;
  text: string;
  soft_wrapped?: boolean;
  meta?: Record<string, unknown> | null;
}

export interface SearchHistoryResponse {
  port: string;
  lines: SearchHistoryLine[];
  before: string | null;
  incomplete: boolean;
  truncated: boolean;
}

export interface ExportLogArgs {
  port: string;
  destination: string;
  format?: 'txt' | 'log' | 'jsonl' | 'md';
  encoding?: Encoding;
  include_timestamps?: boolean;
  include_tx?: boolean;
  include_lifecycle?: boolean;
  strip_ansi?: boolean;
  boot_id?: number | null;
  after?: string | number | null;
  before_time?: string | number | null;
}

export const DEFAULT_PORT_CONFIG: PortConfig = {
  baudrate: 115200,
  bytesize: 8,
  parity: 'N',
  stopbits: 1,
  flow_control: 'none',
  dtr: false,
  rts: false,
};

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
  version: 3,
  defaults: { ...DEFAULT_PORT_CONFIG },
  language: 'zh-CN',
  theme: 'system',
  shortcut_scheme: 'terminal_first',
  encoding: 'utf-8',
  font_size: 13,
  ai_activity: true,
  ai_command_intent: true,
  ai_annotations: true,
  ai_findings: true,
  tray: false,
  tray_quit_behavior: 'ask',
  default_permission_policy: 'shared',
  dangerous_command_patterns: [
    '(?i)(?:\\b(?:flash_erase|mkfs|format|erase_all|reboot|poweroff|shutdown|halt|ubiformat|wipefs|blkdiscard|saveenv|fastboot)\\b|\\b(?:nand|sf|mmc|mtd)\\s+erase\\b|\\bdd\\s+if=|\\brm\\s+-rf\\s+/|\\bAT&F\\b)',
  ],
  approve_hardware_controls: true,
  approval_timeout_seconds: 30,
  lock_ttl_seconds: 300,
  idle_shutdown_seconds: 600,
  error_words: ['ERROR', 'PANIC', 'ASSERT', 'FATAL'],
  warning_words: ['WARN', 'WARNING'],
  merge_preset_highlight_words: true,
  custom_highlights: [],
};

export const DEFAULT_LOGGING_CONFIG: LoggingConfig = {
  version: 3,
  directory: '',
  log_capacity_mib: 32,
  segment_size_mib: 4,
  capture_quota_mib: 512,
  capture_eviction: 'lru',
};

export function createDefaultProfile(
  overrides: Partial<DeviceProfile> & { id: string; alias: string },
): DeviceProfile {
  return {
    notes: '',
    match: {
      hwid_exact: null,
      usb_location: null,
      vid_pid: null,
      port_fallback: null,
    },
    serial: { ...DEFAULT_PORT_CONFIG },
    encoding: 'utf-8',
    line_ending: '\r',
    local_echo: false,
    send_delay_char_ms: 0,
    send_delay_line_ms: 0,
    prompt_regex: null,
    highlight_preset: 'generic',
    pinned: false,
    auto_reconnect: false,
    permission_policy: null,
    telnet_mode: 'shared',
    telnet_fixed_port: null,
    raw_tcp: false,
    raw_tcp_http_guard: true,
    reset_preset: 'none',
    boot_patterns: ['U-Boot ', 'Booting Linux', 'rst:0x', 'RT-Thread'],
    triggers: [],
    last_seen_port: null,
    ...overrides,
  };
}

async function mock() {
  return (await import('./bridge.mock')).mockDaemon;
}

let mockMode = true;

export function hasTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isMockMode(): boolean {
  return !hasTauriRuntime() && mockMode;
}

export function setMockMode(enabled: boolean): void {
  mockMode = enabled;
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && ERROR_CODE_SET.has(value);
}

const OFFLINE_PATTERNS = [
  /SERVICE_OFFLINE/i,
  /ECONNREFUSED/i,
  /connection refused/i,
  /daemon.*(?:offline|not running|unreachable)/i,
  /service.*(?:offline|not running|unreachable|stopped)/i,
  /failed to connect/i,
  /cannot connect/i,
  /named pipe|broken pipe/i,
  /后台未运行|服务未启动|无法连接后台/,
];

function coerceErrorPayload(candidate: unknown): ErrorPayload | null {
  if (!candidate || typeof candidate !== 'object') return null;
  const record = candidate as Record<string, unknown>;
  if (record.error && typeof record.error === 'object') {
    const inner = coerceErrorPayload(record.error);
    if (inner) return inner;
  }
  if (isErrorCode(record.code)) {
    return {
      code: record.code,
      message: typeof record.message === 'string' ? record.message : record.code,
      retryable: typeof record.retryable === 'boolean' ? record.retryable : false,
      details:
        record.details && typeof record.details === 'object' && !Array.isArray(record.details)
          ? (record.details as Record<string, unknown>)
          : undefined,
    };
  }
  return null;
}

export function normalizeError(err: unknown): ErrorPayload {
  const direct = coerceErrorPayload(err);
  if (direct) return direct;

  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err == null
          ? 'Unknown error'
          : String(err);

  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const fromJson = coerceErrorPayload(parsed);
      if (fromJson) return fromJson;
    } catch {
      // Fall through to pattern matching.
    }
  }

  const bracketed = /^\[([A-Z0-9_]+)\]\s*(.*)$/s.exec(trimmed);
  if (bracketed && isErrorCode(bracketed[1])) {
    return {
      code: bracketed[1],
      message: bracketed[2] || bracketed[1],
      retryable:
        bracketed[1] === 'SERVICE_OFFLINE' ||
        bracketed[1] === 'PORT_BUSY' ||
        bracketed[1] === 'PORT_SUSPENDED' ||
        bracketed[1] === 'WRITE_LOCKED' ||
        bracketed[1] === 'WRITE_QUEUE_FULL' ||
        bracketed[1] === 'APPROVAL_TIMEOUT' ||
        bracketed[1] === 'TOO_MANY_CLIENTS' ||
        bracketed[1] === 'HISTORY_CHANGED',
    };
  }

  if (OFFLINE_PATTERNS.some(pattern => pattern.test(trimmed))) {
    return {
      code: 'SERVICE_OFFLINE',
      message: trimmed || 'SerialDuo background service is offline',
      retryable: true,
    };
  }

  if (/protocol.*incompat|v1\b.*v2\b/i.test(trimmed)) {
    return {
      code: 'PROTOCOL_INCOMPATIBLE',
      message: trimmed,
      retryable: false,
    };
  }

  if (/cancel(?:led|ed)/i.test(trimmed)) {
    return {
      code: 'OPERATION_CANCELLED',
      message: trimmed,
      retryable: false,
    };
  }

  return {
    code: 'DEVICE_IO_ERROR',
    message: trimmed || 'Unexpected device or bridge error',
    retryable: false,
  };
}

export function epoch(item?: Pick<PortSnapshot, 'epoch' | 'cursor_end'> | null): string | undefined {
  if (!item) return undefined;
  if (item.epoch) return item.epoch;
  const fromCursor = item.cursor_end?.split(':')[0];
  return fromCursor || undefined;
}

export async function ipcCall<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
  if (isMockMode()) {
    return (await mock()).ipcCall<T>(op, args);
  }
  try {
    return await invoke<T>('ipc_call', { op, args });
  } catch (err) {
    throw normalizeError(err);
  }
}

export async function getConfigBundle(): Promise<ConfigBundle> {
  return isMockMode() ? (await mock()).getConfigBundle() : ipcCall('get_config_bundle');
}

export async function saveSettings(settings: GlobalSettings): Promise<void> {
  if (isMockMode()) return (await mock()).saveSettings(settings);
  await ipcCall('save_settings', { settings });
}

export async function saveProfiles(profiles: DeviceProfile[]): Promise<void> {
  if (isMockMode()) return (await mock()).saveProfiles(profiles);
  await ipcCall('save_profiles', { profiles });
}

export async function saveCommands(commands: CommandPresetItem[]): Promise<void> {
  if (isMockMode()) return (await mock()).saveCommands(commands);
  await ipcCall('save_commands', { commands });
}

export async function saveLogging(logging: LoggingConfig): Promise<void> {
  if (isMockMode()) return (await mock()).saveLogging(logging);
  await ipcCall('save_logging', { logging });
}

function isUnknownOpError(err: unknown): boolean {
  const normalized = normalizeError(err);
  return (
    normalized.code === 'INVALID_PARAMS' &&
    /unknown op|unsupported.*op|field.*op/i.test(
      `${normalized.message} ${String(normalized.details?.field ?? '')}`,
    )
  );
}

/** Saves multiple config sections atomically when daemon supports `save_config_bundle`, falling back sequentially on older 2.3.0 daemons. */
export async function saveConfigBundle(bundle: Partial<ConfigBundle>): Promise<void> {
  if (isMockMode()) {
    await (await mock()).saveConfigBundle(bundle);
    return;
  }
  try {
    await ipcCall('save_config_bundle', bundle as Record<string, unknown>);
  } catch (err) {
    if (!isUnknownOpError(err)) throw normalizeError(err);
    if (bundle.settings) await saveSettings(bundle.settings);
    if (bundle.profiles) await saveProfiles(bundle.profiles);
    if (bundle.commands) await saveCommands(bundle.commands);
    if (bundle.logging) await saveLogging(bundle.logging);
  }
}

export async function deleteProfileRpc(
  profileId: string,
  commandAction: 'unlink_to_global' | 'delete' = 'unlink_to_global',
  fallbackState?: { profiles: DeviceProfile[]; commands: CommandPresetItem[] },
): Promise<{ deleted: string; affected_commands: number; commands?: CommandPresetItem[]; profiles?: DeviceProfile[] }> {
  if (isMockMode()) {
    return (await mock()).deleteProfile(profileId, commandAction);
  }
  try {
    return await ipcCall('delete_profile', { profile_id: profileId, command_action: commandAction });
  } catch (err) {
    if (!isUnknownOpError(err) || !fallbackState) throw normalizeError(err);
    const affected = fallbackState.commands.filter(c => c.profile_id === profileId).length;
    const nextCommands = commandAction === 'delete'
      ? fallbackState.commands.filter(c => c.profile_id !== profileId)
      : fallbackState.commands.map(c => (c.profile_id === profileId ? { ...c, profile_id: null } : c));
    const nextProfiles = fallbackState.profiles.filter(p => p.id !== profileId);
    if (affected > 0) await saveCommands(nextCommands);
    await saveProfiles(nextProfiles);
    return { deleted: profileId, affected_commands: affected, commands: nextCommands, profiles: nextProfiles };
  }
}

export async function listIncidents(args: { port?: string; limit?: number } = {}): Promise<{ incidents: IncidentSummary[] }> {
  const res = await ipcCall<{ incidents: IncidentSummary[] }>('list_incidents', args as Record<string, unknown>);
  const list = Array.isArray(res?.incidents) ? res.incidents : [];
  // Client-side filter fallback for older 2.3.0 daemons that ignore `port` / `limit`
  const filtered = args.port ? list.filter(i => i.port.toLowerCase() === args.port!.toLowerCase()) : list;
  const limited = args.limit && args.limit > 0 ? filtered.slice(0, args.limit) : filtered;
  return { incidents: limited };
}

export async function readIncident(incidentId: string): Promise<IncidentBundle> {
  return ipcCall<IncidentBundle>('read_incident', { incident_id: incidentId });
}

export async function deleteIncident(port: string, incidentId: string): Promise<{ deleted: string }> {
  return ipcCall<{ deleted: string }>('delete_incident', { port, incident_id: incidentId });
}

export async function listCaptures(port: string): Promise<{ port: string; captures: CaptureEntry[] }> {
  return ipcCall<{ port: string; captures: CaptureEntry[] }>('list_captures', { port });
}

export async function readCapture(args: ReadCaptureArgs): Promise<ReadCaptureResponse> {
  return ipcCall<ReadCaptureResponse>('read_capture', args as unknown as Record<string, unknown>);
}

export async function searchCapture(args: SearchCaptureArgs): Promise<SearchCaptureResponse> {
  return ipcCall<SearchCaptureResponse>('search_capture', args as unknown as Record<string, unknown>);
}

export async function pruneCaptures(args: PruneCapturesArgs): Promise<{ port: string; removed: string[] }> {
  return ipcCall<{ port: string; removed: string[] }>('prune_captures', args as unknown as Record<string, unknown>);
}

export async function diffBoots(args: BootDiffArgs): Promise<BootDiffResponse> {
  return ipcCall<BootDiffResponse>('diff_boots', args as unknown as Record<string, unknown>);
}

export async function getPlotStats(port: string): Promise<PlotStatsResponse> {
  return ipcCall<PlotStatsResponse>('get_plot_stats', { port });
}

export async function listCommands(profileId?: string): Promise<{ commands: CommandPresetItem[] }> {
  return ipcCall<{ commands: CommandPresetItem[] }>('list_commands', profileId ? { profile_id: profileId } : {});
}

export async function runSequence(args: RunSequenceArgs): Promise<RunSequenceResult> {
  return ipcCall<RunSequenceResult>('run_sequence', args as unknown as Record<string, unknown>);
}

export type ServiceActionKind = 'start' | 'stop' | 'restart' | 'reload' | 'stop_legacy';

export async function serviceAction(
  action: ServiceActionKind,
  options: { force?: boolean } = {},
): Promise<void> {
  if (isMockMode()) return (await mock()).serviceAction(action, options);
  await ipcCall('service_action', { action, force: options.force ?? false });
}

export async function openLogs(port?: string): Promise<void> {
  if (isMockMode()) return (await mock()).openLogs(port);
  await ipcCall('open_logs', { port: port ?? null });
}

export async function exportLog(args: ExportLogArgs): Promise<void> {
  if (isMockMode()) return (await mock()).exportLog(args);
  await ipcCall('export_log', { ...args });
}

export const onInventory = async (cb: (inv: Inventory) => void): Promise<UnlistenFn> => {
  if (isMockMode()) {
    return (await mock()).onInventory(cb);
  }
  return listen<Inventory>('serialduo://inventory', e => cb(e.payload));
};

export const onStreamBatch = async (cb: (b: StreamBatch) => void): Promise<UnlistenFn> => {
  if (isMockMode()) {
    return (await mock()).onStreamBatch(cb);
  }
  return listen<StreamBatch>('serialduo://stream', e => cb(e.payload));
};

export const onApproval = async (cb: (e: ApprovalEvent) => void): Promise<UnlistenFn> => {
  if (isMockMode()) {
    return (await mock()).onApproval(cb);
  }
  return listen<ApprovalEvent>('serialduo://approval', e => cb(e.payload));
};

export const onTriggerHit = async (cb: (hit: TriggerHit) => void): Promise<UnlistenFn> => {
  if (isMockMode()) {
    return (await mock()).onTriggerHit(cb);
  }
  return listen<TriggerHit>('serialduo://trigger', e => cb(e.payload));
};

export const onServiceNotice = async (cb: (notice: ServiceNoticeEvent) => void): Promise<UnlistenFn> => {
  if (isMockMode()) {
    return (await mock()).onServiceNotice(cb);
  }
  return listen<ServiceNoticeEvent>('serialduo://notice', e => cb(e.payload));
};

export async function copyText(text: string): Promise<void> {
  if (hasTauriRuntime()) {
    const clip = await import('@tauri-apps/plugin-clipboard-manager');
    await clip.writeText(text);
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document !== 'undefined') {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
    } finally {
      document.body.removeChild(area);
    }
  }
}

export async function readClipboardText(): Promise<string> {
  if (hasTauriRuntime()) {
    const clip = await import('@tauri-apps/plugin-clipboard-manager');
    return (await clip.readText()) ?? '';
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
    return await navigator.clipboard.readText();
  }
  return '';
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export async function saveFileDialog(options: {
  defaultPath?: string;
  title?: string;
  filters?: FileFilter[];
} = {}): Promise<string | null> {
  if (hasTauriRuntime()) {
    const dlg = await import('@tauri-apps/plugin-dialog');
    const selected = await dlg.save({
      defaultPath: options.defaultPath,
      title: options.title,
      filters: options.filters,
    });
    return typeof selected === 'string' ? selected : null;
  }
  if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
    const answer = window.prompt(options.title ?? 'Save file path', options.defaultPath ?? 'serialduo.log');
    return answer && answer.trim() ? answer.trim() : null;
  }
  return options.defaultPath ?? null;
}

export async function openDirDialog(options: {
  defaultPath?: string;
  title?: string;
} = {}): Promise<string | null> {
  if (hasTauriRuntime()) {
    const dlg = await import('@tauri-apps/plugin-dialog');
    const selected = await dlg.open({
      directory: true,
      multiple: false,
      defaultPath: options.defaultPath,
      title: options.title,
    });
    return typeof selected === 'string' ? selected : null;
  }
  if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
    const answer = window.prompt(options.title ?? 'Select folder path', options.defaultPath ?? '');
    return answer && answer.trim() ? answer.trim() : null;
  }
  return options.defaultPath ?? null;
}
