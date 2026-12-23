import pkg from '../package.json' with { type: 'json' };
import { DEFAULT_GLOBAL_SETTINGS } from './bridge';
import { nextDirectLine } from './terminal/directInput';
import { resolveDeviceProfile } from './ui/ports';
import type {
  ApprovalEvent,
  ApprovalRequest,
  BootDiffItem,
  CaptureEntry,
  ClientInfo,
  CommandPresetItem,
  ConfigBundle,
  Device,
  DeviceProfile,
  ErrorCode,
  ErrorPayload,
  EventKind,
  ExportLogArgs,
  GlobalSettings,
  IncidentBundle,
  Inventory,
  LoggingConfig,
  PermissionPolicy,
  PortConfig,
  PortSnapshot,
  ResetPreset,
  SearchCaptureMatch,
  SearchHistoryArgs,
  SearchHistoryLine,
  SearchHistoryResponse,
  ServiceActionKind,
  ServiceNoticeEvent,
  StreamBatch,
  StreamEvent,
  TriggerHit,
} from './bridge';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function textToBase64(text: string): string {
  return bytesToBase64(encoder.encode(text));
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function unrefTimer(handle: unknown): void {
  if (handle && typeof handle === 'object' && 'unref' in handle) {
    const fn = (handle as { unref?: unknown }).unref;
    if (typeof fn === 'function') fn.call(handle);
  }
}

function stripAnsiText(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g,
    '',
  );
}

function toUrlSafeBase64(json: string): string {
  return textToBase64(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromUrlSafeBase64(token: string): string {
  const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return decoder.decode(base64ToBytes(normalized + pad));
}

function makeError(
  code: ErrorCode,
  message: string,
  retryable = false,
  details?: Record<string, unknown>,
): ErrorPayload {
  return { code, message, retryable, ...(details ? { details } : {}) };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

interface MockHistoryEntry {
  seq: number;
  boot_id: number;
  ts_ms: number;
  kind: EventKind;
  source?: string;
  client_name?: string | null;
  text: string;
  meta?: Record<string, unknown> | null;
}

interface MockApprovalRecord {
  request: ApprovalRequest;
  timeoutHandle?: ReturnType<typeof setTimeout>;
}

const RK3576_LIVE_LINES = [
  '\x1b[32m[   14.210]\x1b[0m rk-pcie 3c0000000.pcie: PCIe Gen3 x2 link up\r\n',
  '[   14.482] thermal_zone0: soc_temp=46.2C trip0=85.0C\r\n',
  'PLOT:temp=46.2,cpu=24.8,vcore=0.92\r\n',
  '\x1b[33m[   15.012] i2c_warn: bus 2 ack retry (attempt 1/3)\x1b[0m\r\n',
  '[   15.305] mmc0: tuning complete, HS400 200MHz active\r\n',
  'PLOT:temp=47.1,cpu=31.4,vcore=0.94\r\n',
  '\x1b[1;31m[   16.044] net_error: eth0 mdio read timeout (-110)\x1b[0m\r\n',
  '[   16.418] systemd[1]: Started SerialDuo Board Telemetry Daemon.\r\n',
  'PLOT:temp=45.8,cpu=19.2,vcore=0.91\r\n',
  '[   17.102] root@rk3576:~# \r\n',
];

const ESP32_LIVE_LINES = [
  '\x1b[0;32mI (24105) wifi: connected with lab-5g, aid = 4, channel 36\x1b[0m\r\n',
  '\x1b[0;32mI (24512) sensor: bme280 temp=26.4C humidity=48.1%\x1b[0m\r\n',
  'PLOT:rssi=-51,heap=186.4\r\n',
  '\x1b[0;33mW (25104) mqtt: broker keepalive jitter 142ms\x1b[0m\r\n',
  '\x1b[0;31mE (25990) i2c_master: NACK on addr 0x3C, resetting bus\x1b[0m\r\n',
  'PLOT:rssi=-54,heap=184.9\r\n',
];

function buildInitialLogging(): LoggingConfig {
  return {
    version: 3,
    directory: '',
    log_capacity_mib: 32,
    segment_size_mib: 4,
    capture_quota_mib: 512,
    capture_eviction: 'lru',
  };
}

function buildInitialProfiles(): DeviceProfile[] {
  return [
    {
      id: 'prof_rk3576',
      alias: 'RK3576 主控',
      notes: 'RK3576 Linux 主控板，禁止擦除 mtd0 分区',
      match: {
        hwid_exact: 'USB VID:PID=10C4:EA60 SER=RK3576_001',
        usb_location: 'Port_#0001.Hub_#0002',
        vid_pid: '10C4:EA60',
        port_fallback: 'COM6',
      },
      serial: {
        baudrate: 1500000,
        bytesize: 8,
        parity: 'N',
        stopbits: 1,
        flow_control: 'none',
        dtr: false,
        rts: false,
      },
      encoding: 'utf-8',
      line_ending: '\r',
      prompt_regex: 'root@rk3576:.*#\\s*$',
      highlight_preset: 'linux_kernel',
      pinned: true,
      auto_reconnect: true,
      permission_policy: 'shared',
      telnet_mode: 'shared',
      telnet_fixed_port: null,
      raw_tcp: false,
      raw_tcp_http_guard: true,
      reset_preset: 'rts_reset',
      boot_patterns: ['U-Boot ', 'Booting Linux', 'Starting kernel'],
      triggers: [
        {
          id: 'trg_panic',
          name: 'Kernel Panic',
          pattern: 'Kernel panic',
          regex: false,
          severity: 'error',
          enabled: true,
          auto_marker: true,
          auto_incident: true,
        },
        {
          id: 'trg_i2c_warn',
          name: 'I2C Timeout',
          pattern: 'i2c_warn|net_error',
          regex: true,
          severity: 'warn',
          enabled: true,
          auto_marker: false,
          auto_incident: false,
        },
      ],
      last_seen_port: 'COM6',
    },
    {
      id: 'prof_esp32s3',
      alias: 'ESP32-S3 模组',
      notes: 'ESP32-S3 IoT 模组，支持 esp32_reset 与 esp32_bootloader',
      match: {
        hwid_exact: 'USB VID:PID=303A:1001 SER=ESP32S3_88A1',
        usb_location: 'Port_#0003.Hub_#0002',
        vid_pid: '303A:1001',
        port_fallback: 'COM9',
      },
      serial: {
        baudrate: 115200,
        bytesize: 8,
        parity: 'N',
        stopbits: 1,
        flow_control: 'none',
        dtr: false,
        rts: false,
      },
      encoding: 'utf-8',
      line_ending: '\r\n',
      prompt_regex: 'esp32s3>\\s*$',
      highlight_preset: 'esp_idf',
      pinned: true,
      auto_reconnect: false,
      permission_policy: 'approve_write',
      telnet_mode: 'read_only',
      telnet_fixed_port: null,
      raw_tcp: false,
      raw_tcp_http_guard: true,
      reset_preset: 'esp32_reset',
      boot_patterns: ['rst:0x', 'ESP-ROM:esp32s3'],
      triggers: [],
      last_seen_port: 'COM9',
    },
    {
      id: 'prof_stm32',
      alias: 'STM32 板卡',
      notes: 'STM32H7 电机控制板，烧录期间暂放句柄',
      match: {
        hwid_exact: 'USB VID:PID=0483:374B SER=STM32_04F2',
        usb_location: 'Port_#0002.Hub_#0004',
        vid_pid: '0483:374B',
        port_fallback: 'COM4',
      },
      serial: {
        baudrate: 115200,
        bytesize: 8,
        parity: 'N',
        stopbits: 1,
        flow_control: 'none',
        dtr: false,
        rts: false,
      },
      encoding: 'utf-8',
      line_ending: '\r\n',
      prompt_regex: 'msh >\\s*$',
      highlight_preset: 'rt_thread',
      pinned: false,
      auto_reconnect: false,
      permission_policy: 'shared',
      telnet_mode: 'shared',
      telnet_fixed_port: null,
      raw_tcp: true,
      raw_tcp_http_guard: true,
      reset_preset: 'stm32_reset',
      boot_patterns: ['RT-Thread'],
      triggers: [],
      last_seen_port: 'COM4',
    },
  ];
}

function buildInitialCommands(): CommandPresetItem[] {
  return [
    {
      id: 'cmd_dmesg_err',
      name: '查看内核错误',
      profile_id: 'prof_rk3576',
      payload: 'dmesg -l err,crit,alert,emerg',
      format: 'text',
      newline: '\r',
      send_immediately: true,
      delay_ms: 0,
      tags: ['linux', 'diag'],
    },
    {
      id: 'cmd_uname',
      name: '系统版本 uname -a',
      profile_id: null,
      payload: 'uname -a',
      format: 'text',
      newline: '\r',
      send_immediately: true,
      delay_ms: 0,
      tags: ['linux'],
    },
    {
      id: 'cmd_free',
      name: '内存与负载',
      profile_id: 'prof_rk3576',
      payload: 'free -h\nuptime',
      format: 'text',
      newline: '\r',
      send_immediately: true,
      delay_ms: 80,
      tags: ['linux', 'perf'],
    },
    {
      id: 'cmd_hex_probe',
      name: 'HEX 帧探测',
      profile_id: null,
      payload: 'AA 55 01 00 56',
      format: 'hex',
      newline: '',
      send_immediately: false,
      delay_ms: 0,
      tags: ['hex'],
    },
    {
      id: 'cmd_esp_heap',
      name: 'ESP32 堆统计',
      profile_id: 'prof_esp32s3',
      payload: 'heap_info',
      format: 'text',
      newline: '\r\n',
      send_immediately: true,
      delay_ms: 0,
      tags: ['esp32'],
    },
  ];
}

function buildInitialDevices(profiles: DeviceProfile[]): Device[] {
  const byId = new Map(profiles.map(p => [p.id, p]));
  const summary = (id: string) => {
    const p = byId.get(id);
    return p ? { id: p.id, alias: p.alias, notes: p.notes, baudrate: p.serial.baudrate } : null;
  };
  return [
    {
      port: 'COM6',
      description: 'Silicon Labs CP2102N USB to UART Bridge',
      hwid: 'USB VID:PID=10C4:EA60 SER=RK3576_001',
      usb_location: 'Port_#0001.Hub_#0002',
      profile: summary('prof_rk3576'),
    },
    {
      port: 'COM9',
      description: 'USB JTAG/serial debug unit (ESP32-S3)',
      hwid: 'USB VID:PID=303A:1001 SER=ESP32S3_88A1',
      usb_location: 'Port_#0003.Hub_#0002',
      profile: summary('prof_esp32s3'),
    },
    {
      port: 'COM3',
      description: 'Silicon Labs CP210x USB to UART Bridge',
      hwid: 'USB VID:PID=10C4:EA60 SER=CP210X_003',
      usb_location: 'Port_#0004.Hub_#0002',
      profile: null,
    },
    {
      port: 'COM4',
      description: 'STMicroelectronics STLink Virtual COM Port',
      hwid: 'USB VID:PID=0483:374B SER=STM32_04F2',
      usb_location: 'Port_#0002.Hub_#0004',
      profile: summary('prof_stm32'),
    },
  ];
}

export class MockDaemon {
  private running = true;
  private instanceId = 'mock-v3-550e8400-e29b-41d4';
  private settings = clone(DEFAULT_GLOBAL_SETTINGS);
  private logging: LoggingConfig = buildInitialLogging();
  private profiles: DeviceProfile[] = buildInitialProfiles();
  private commands: CommandPresetItem[] = buildInitialCommands();
  private devices: Device[] = [];
  private openPorts = new Map<string, PortSnapshot>();
  private directLines = new WeakMap<PortSnapshot, string>();
  private mcpClients: ClientInfo[] = [];
  private history = new Map<string, MockHistoryEntry[]>();
  private seqCounter = new Map<string, number>();
  private pendingApprovals = new Map<string, MockApprovalRecord>();
  private sessionGrants = new Map<string, number>();
  private incidents = new Map<string, IncidentBundle>();
  private captures = new Map<string, Array<{ entry: CaptureEntry; content: string }>>();

  private inventoryListeners = new Set<(inv: Inventory) => void>();
  private streamListeners = new Set<(batch: StreamBatch) => void>();
  private approvalListeners = new Set<(ev: ApprovalEvent) => void>();
  private triggerListeners = new Set<(hit: TriggerHit) => void>();
  private noticeListeners = new Set<(notice: ServiceNoticeEvent) => void>();

  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private burstTimer: ReturnType<typeof setTimeout> | null = null;
  private initialBurstSent = false;
  private tickCount = 0;
  private approvalSeq = 1;
  private epochSeq = 10;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.stopSimulation();
    for (const rec of this.pendingApprovals.values()) {
      if (rec.timeoutHandle) clearTimeout(rec.timeoutHandle);
    }
    this.pendingApprovals.clear();
    this.sessionGrants.clear();
    this.incidents.clear();
    this.captures.clear();
    this.running = true;
    this.settings = clone(DEFAULT_GLOBAL_SETTINGS);
    this.logging = buildInitialLogging();
    this.profiles = buildInitialProfiles();
    this.commands = buildInitialCommands();
    this.devices = buildInitialDevices(this.profiles);
    this.openPorts.clear();
    this.history.clear();
    this.seqCounter.clear();
    this.tickCount = 0;
    this.initialBurstSent = false;

    const now = Date.now();
    const codexClient: ClientInfo = {
      id: 'mcp:codex:a1b2c3d4',
      role: 'mcp',
      name: 'Codex',
      version: '1.4.2',
      pid: 24810,
      connected_at_ms: now - 180_000,
    };
    const guiClient: ClientInfo = {
      id: 'gui',
      role: 'gui',
      name: 'SerialDuo Desktop',
      version: pkg.version,
      connected_at_ms: now - 240_000,
    };
    this.mcpClients = [codexClient];

    // COM6: RK3576 主控, 1500000, connected, boot #3
    this.openPorts.set('COM6', {
      port: 'COM6',
      hwid: 'USB VID:PID=10C4:EA60 SER=RK3576_001',
      epoch: 'ep_com6_03',
      connected: true,
      suspended: false,
      suspend_reason: null,
      error: null,
      config: { ...this.profiles[0].serial },
      profile_id: 'prof_rk3576',
      profile_alias: 'RK3576 主控',
      boot_id: 3,
      permission_policy: 'shared',
      input_mode: 'shared',
      write_lock: null,
      write_lock_name: null,
      write_lock_expires_at_ms: null,
      cursor_start: 'ep_com6_03:0',
      cursor_end: 'ep_com6_03:4096',
      rx_bytes: 131_480,
      tx_bytes: 2_148,
      write_sequence: 14,
      pending_writes: 0,
      write_in_progress: false,
      active_executions: [],
      telnet: '127.0.0.1:52306',
      raw_tcp: null,
      terminal_clients: 0,
      clients: [guiClient, codexClient],
      log_path: 'C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs\\COM6',
      journal_dropped_events: 0,
      journal_error: null,
      recent_alerts: { errors: 1, warnings: 2, reboots: 3 },
    });

    // COM9: ESP32-S3 模组, 115200, connected, boot #2
    this.openPorts.set('COM9', {
      port: 'COM9',
      hwid: 'USB VID:PID=303A:1001 SER=ESP32S3_88A1',
      epoch: 'ep_com9_02',
      connected: true,
      suspended: false,
      suspend_reason: null,
      error: null,
      config: { ...this.profiles[1].serial },
      profile_id: 'prof_esp32s3',
      profile_alias: 'ESP32-S3 模组',
      boot_id: 2,
      permission_policy: 'approve_write',
      input_mode: 'shared',
      write_lock: null,
      write_lock_name: null,
      write_lock_expires_at_ms: null,
      cursor_start: 'ep_com9_02:0',
      cursor_end: 'ep_com9_02:1840',
      rx_bytes: 28_672,
      tx_bytes: 512,
      write_sequence: 5,
      pending_writes: 0,
      write_in_progress: false,
      active_executions: [],
      telnet: '127.0.0.1:52309',
      raw_tcp: null,
      terminal_clients: 0,
      clients: [guiClient],
      log_path: 'C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs\\COM9',
      journal_dropped_events: 0,
      journal_error: null,
      recent_alerts: { errors: 1, warnings: 1, reboots: 2 },
    });

    // COM4: STM32 板卡, 115200, suspended for flashing
    this.openPorts.set('COM4', {
      port: 'COM4',
      hwid: 'USB VID:PID=0483:374B SER=STM32_04F2',
      epoch: 'ep_com4_01',
      connected: false,
      suspended: true,
      suspend_reason: 'flashing',
      error: null,
      config: { ...this.profiles[2].serial },
      profile_id: 'prof_stm32',
      profile_alias: 'STM32 板卡',
      boot_id: 1,
      permission_policy: 'shared',
      input_mode: 'shared',
      write_lock: null,
      write_lock_name: null,
      write_lock_expires_at_ms: null,
      cursor_start: 'ep_com4_01:0',
      cursor_end: 'ep_com4_01:640',
      rx_bytes: 6_420,
      tx_bytes: 128,
      write_sequence: 2,
      pending_writes: 0,
      write_in_progress: false,
      active_executions: [],
      telnet: '127.0.0.1:52304',
      raw_tcp: '127.0.0.1:53304',
      terminal_clients: 0,
      clients: [guiClient],
      log_path: 'C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs\\COM4',
      journal_dropped_events: 0,
      journal_error: null,
      recent_alerts: { errors: 0, warnings: 0, reboots: 1 },
    });

    // Seed realistic initial journal history
    this.seedHistory('COM6', [
      { boot_id: 2, offsetMs: -120_000, kind: 'boot', text: 'Boot #2 (port_open)' },
      { boot_id: 2, offsetMs: -118_000, kind: 'rx', text: '[    0.000] Booting Linux on physical CPU 0x0000000000 [0x412fd050]' },
      { boot_id: 2, offsetMs: -112_000, kind: 'rx', text: '[    3.812] ERROR: regulator vdd_npu brownout detected' },
      { boot_id: 3, offsetMs: -45_000, kind: 'boot', text: 'Boot #3 (hardware_reset)' },
      { boot_id: 3, offsetMs: -44_200, kind: 'rx', text: 'U-Boot 2024.04-rk3576 (Dec 12 2026 - 10:12:00 +0800)' },
      { boot_id: 3, offsetMs: -41_000, kind: 'rx', text: '[    0.000] Booting Linux on physical CPU 0x0000000000 [0x412fd050]' },
      {
        boot_id: 3,
        offsetMs: -18_000,
        kind: 'tx',
        source: 'mcp:codex:a1b2c3d4',
        client_name: 'Codex',
        text: 'dmesg | tail -n 20',
      },
      { boot_id: 3, offsetMs: -17_820, kind: 'rx', text: '[   12.401] rk-pcie: link up' },
      { boot_id: 3, offsetMs: -17_780, kind: 'rx', text: '[   12.445] ERROR: i2c_xfer timeout (-110)' },
      { boot_id: 3, offsetMs: -12_000, kind: 'rx', text: 'PLOT:temp=45.6,cpu=22.1,vcore=0.92' },
      { boot_id: 3, offsetMs: -5_000, kind: 'marker', source: 'gui', client_name: 'GUI', text: 'i2c_timeout_repro' },
    ]);

    this.seedHistory('COM9', [
      { boot_id: 2, offsetMs: -30_000, kind: 'boot', text: 'Boot #2 (esp32_reset)' },
      { boot_id: 2, offsetMs: -29_400, kind: 'rx', text: 'ESP-ROM:esp32s3-20210327 rst:0x1 (POWERON)' },
      { boot_id: 2, offsetMs: -28_000, kind: 'rx', text: 'I (540) app_main: SerialDuo telemetry firmware' },
      { boot_id: 2, offsetMs: -10_000, kind: 'rx', text: 'W (18420) mqtt: reconnect backoff 2000ms' },
    ]);

    this.seedHistory('COM4', [
      { boot_id: 1, offsetMs: -60_000, kind: 'boot', text: 'Boot #1 (port_open)' },
      { boot_id: 1, offsetMs: -59_000, kind: 'rx', text: 'RT-Thread 5.1.0 build Dec 16 2026' },
      { boot_id: 1, offsetMs: -15_000, kind: 'suspend', source: 'cli:wrap', client_name: 'serialduo-cli', text: 'Suspended for flashing' },
    ]);

    // Seed sample captures and an incident for DiagnosticsDialog testing
    const cap1Id = '20261222-100512-0123456789abcdef0123456789abcdef';
    const cap1Text = [
      '=== dmesg full dump (COM6) ===',
      '[    0.000000] Booting Linux on physical CPU 0x0000000000 [0x412fd050]',
      '[    0.421000] rk-pcie 3c0000000.pcie: PCIe Gen3 x2 link up',
      '[    3.812440] WARN: regulator vdd_npu droop detected (780mV)',
      '[   12.445120] ERROR: i2c_xfer timeout (-110) on bus 2 addr 0x50',
      '[   12.446000] i2c_rk3x: reset recovery triggered',
      '[   12.901230] systemd[1]: Reached target Multi-User System.',
      'PLOT:temp=46.8,cpu=28.4,vcore=0.92',
    ].join('\n');
    const cap2Id = '20261222-094010-fedcba9876543210fedcba9876543210';
    const cap2Text = [
      '=== U-Boot env dump (COM6) ===',
      'bootdelay=2',
      'baudrate=1500000',
      'bootargs=console=ttyFIQ0,1500000 root=/dev/mmcblk0p5 rw',
      'ERROR: mmc0: bad CRC in backup env, using default',
    ].join('\n');
    this.captures.set('COM6', [
      {
        entry: {
          capture_id: cap1Id,
          total_bytes: encoder.encode(cap1Text).length,
          ts_ms: now - 300_000,
          capture_path: `COM6/captures/${cap1Id}.log`,
          capture_abs_path: `C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs\\COM6\\captures\\${cap1Id}.log`,
        },
        content: cap1Text,
      },
      {
        entry: {
          capture_id: cap2Id,
          total_bytes: encoder.encode(cap2Text).length,
          ts_ms: now - 900_000,
          capture_path: `COM6/captures/${cap2Id}.log`,
          capture_abs_path: `C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs\\COM6\\captures\\${cap2Id}.log`,
        },
        content: cap2Text,
      },
    ]);
    const seededInc = this.buildIncidentBundle(
      this.openPorts.get('COM6')!,
      'i2c_timeout_repro',
      '在 Boot #3 下复现 I2C 超时 (-110)，关联 dmesg 全量采集。',
      'error',
      now - 180_000,
    );
    seededInc.related_captures = [cap1Id];
  }

  private seedHistory(
    port: string,
    entries: Array<{
      boot_id: number;
      offsetMs: number;
      kind: EventKind;
      source?: string;
      client_name?: string | null;
      text: string;
    }>,
  ): void {
    const now = Date.now();
    const list: MockHistoryEntry[] = [];
    let seq = 0;
    for (const item of entries) {
      seq += 1;
      list.push({
        seq,
        boot_id: item.boot_id,
        ts_ms: now + item.offsetMs,
        kind: item.kind,
        source: item.source,
        client_name: item.client_name ?? null,
        text: item.text,
      });
    }
    this.history.set(port, list);
    this.seqCounter.set(port, seq);
  }

  private nextSeq(port: string): number {
    const next = (this.seqCounter.get(port) ?? 0) + 1;
    this.seqCounter.set(port, next);
    return next;
  }

  private appendHistory(port: string, entry: MockHistoryEntry): void {
    let list = this.history.get(port);
    if (!list) {
      list = [];
      this.history.set(port, list);
    }
    list.push(entry);
    if (list.length > 2000) list.splice(0, list.length - 2000);
  }

  private syncDeviceProfiles(): void {
    const findProfile = (dev: Device) =>
      resolveDeviceProfile(dev.port, dev.hwid, this.profiles, dev.usb_location);
    this.devices = this.devices.map(dev => {
      const p = findProfile(dev);
      return {
        ...dev,
        profile: p ? { id: p.id, alias: p.alias, notes: p.notes, baudrate: p.serial.baudrate } : null,
      };
    });
    for (const snap of this.openPorts.values()) {
      const dev = this.devices.find(d => d.port === snap.port);
      const p = dev ? findProfile(dev) : this.profiles.find(pr => pr.id === snap.profile_id) ?? null;
      snap.profile_id = p?.id ?? null;
      snap.profile_alias = p?.alias ?? null;
    }
  }

  private buildInventory(): Inventory {
    this.syncDeviceProfiles();
    return {
      protocol: 2,
      instance_id: this.instanceId,
      version: pkg.version,
      log_directory: this.logging.directory || 'C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs',
      default_log_directory: 'C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs',
      log_capacity_mib: this.logging.log_capacity_mib,
      available: clone(this.devices),
      open: clone([...this.openPorts.values()]),
      mcp_clients: clone(this.mcpClients),
    };
  }

  private emitInventory(): void {
    if (!this.running) return;
    const inv = this.buildInventory();
    for (const cb of this.inventoryListeners) cb(clone(inv));
  }

  private emitStream(port: string, events: StreamEvent[], lostBytes = 0): void {
    const snap = this.openPorts.get(port);
    if (!snap || events.length === 0) return;
    const batch: StreamBatch = {
      port,
      epoch: snap.epoch,
      cursor: snap.cursor_end,
      lost_bytes: lostBytes,
      events,
    };
    for (const cb of this.streamListeners) cb(clone(batch));
  }

  private emitApproval(ev: ApprovalEvent): void {
    for (const cb of this.approvalListeners) cb(clone(ev));
  }

  private emitTrigger(hit: TriggerHit): void {
    for (const cb of this.triggerListeners) cb(clone(hit));
  }

  private emitNotice(notice: ServiceNoticeEvent): void {
    for (const cb of this.noticeListeners) cb(clone(notice));
  }

  private ensureSimulation(): void {
    const hasAnyListener =
      this.streamListeners.size > 0 ||
      this.inventoryListeners.size > 0 ||
      this.approvalListeners.size > 0 ||
      this.triggerListeners.size > 0 ||
      this.noticeListeners.size > 0;
    if (!hasAnyListener || this.tickTimer || !this.running) return;

    this.tickTimer = setInterval(() => this.runSimulationTick(), 1800);
    unrefTimer(this.tickTimer);
  }

  stopSimulation(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.burstTimer) {
      clearTimeout(this.burstTimer);
      this.burstTimer = null;
    }
  }

  private maybeStopSimulation(): void {
    const total =
      this.streamListeners.size +
      this.inventoryListeners.size +
      this.approvalListeners.size +
      this.triggerListeners.size +
      this.noticeListeners.size;
    if (total === 0) this.stopSimulation();
  }

  private runSimulationTick(): void {
    if (!this.running) return;
    this.tickCount += 1;
    const now = Date.now();

    const com6 = this.openPorts.get('COM6');
    if (com6 && com6.connected && !com6.suspended) {
      const line = RK3576_LIVE_LINES[this.tickCount % RK3576_LIVE_LINES.length];
      this.pushRxLine(com6, line, now);
    }

    const com9 = this.openPorts.get('COM9');
    if (com9 && com9.connected && !com9.suspended && this.tickCount % 2 === 0) {
      const line = ESP32_LIVE_LINES[Math.floor(this.tickCount / 2) % ESP32_LIVE_LINES.length];
      this.pushRxLine(com9, line, now);
    }
  }

  private pushRxLine(snap: PortSnapshot, rawLine: string, tsMs: number): void {
    const byteLen = encoder.encode(rawLine).length;
    snap.rx_bytes += byteLen;
    snap.cursor_end = `${snap.epoch}:${snap.rx_bytes}`;
    const seq = this.nextSeq(snap.port);
    const clean = stripAnsiText(rawLine).replace(/\r?\n$/, '');
    this.appendHistory(snap.port, {
      seq,
      boot_id: snap.boot_id,
      ts_ms: tsMs,
      kind: 'rx',
      text: clean,
    });
    const ev: StreamEvent = {
      seq,
      ts_ms: tsMs,
      boot_id: snap.boot_id,
      kind: 'rx',
      base64: textToBase64(rawLine),
    };
    this.emitStream(snap.port, [ev]);

    // Check profile triggers
    const profile = this.profiles.find(p => p.id === snap.profile_id);
    if (profile) {
      for (const rule of profile.triggers) {
        if (!rule.enabled) continue;
        let matched = false;
        try {
          matched = rule.regex
            ? new RegExp(rule.pattern, 'i').test(clean)
            : clean.toLowerCase().includes(rule.pattern.toLowerCase());
        } catch {
          matched = false;
        }
        if (matched) {
          if (rule.severity === 'error') snap.recent_alerts.errors += 1;
          if (rule.severity === 'warn') snap.recent_alerts.warnings += 1;
          this.emitTrigger({
            port: snap.port,
            boot_id: snap.boot_id,
            ts_ms: tsMs,
            rule_id: rule.id,
            rule_name: rule.name,
            severity: rule.severity,
            matched_line: clean,
            incident_id: null,
          });
        }
      }
    }
  }

  onInventory(cb: (inv: Inventory) => void): () => void {
    this.inventoryListeners.add(cb);
    this.ensureSimulation();
    return () => {
      this.inventoryListeners.delete(cb);
      this.maybeStopSimulation();
    };
  }

  onStreamBatch(cb: (b: StreamBatch) => void): () => void {
    this.streamListeners.add(cb);
    this.ensureSimulation();
    if (typeof window !== 'undefined' && !this.initialBurstSent && this.running) {
      this.initialBurstSent = true;
      this.burstTimer = setTimeout(() => {
        this.burstTimer = null;
        if (!this.running || this.streamListeners.size === 0) return;
        this.emitInitialBrowserBurst();
      }, 120);
      unrefTimer(this.burstTimer);
    }
    return () => {
      this.streamListeners.delete(cb);
      this.maybeStopSimulation();
    };
  }

  private emitInitialBrowserBurst(): void {
    const now = Date.now();
    const com6 = this.openPorts.get('COM6');
    if (com6 && com6.connected && !com6.suspended) {
      const events: StreamEvent[] = [
        { seq: this.nextSeq('COM6'), ts_ms: now - 4000, boot_id: com6.boot_id, kind: 'boot', meta: { reason: 'hardware_reset' } },
        { seq: this.nextSeq('COM6'), ts_ms: now - 3500, boot_id: com6.boot_id, kind: 'rx', base64: textToBase64('\x1b[36mU-Boot 2024.04-rk3576\x1b[0m — Booting Linux 6.1.75 aarch64\r\n') },
        {
          seq: this.nextSeq('COM6'),
          ts_ms: now - 2200,
          boot_id: com6.boot_id,
          kind: 'tx',
          source: 'mcp:codex:a1b2c3d4',
          client_name: 'Codex',
          base64: textToBase64('dmesg | tail -n 20\r'),
          text: 'dmesg | tail -n 20\r',
          meta: {
            exec_id: 'exec_seed_1', duration_ms: 180, status: 'matched',
            purpose: this.settings.language === 'en' ? 'Check recent kernel errors' : '排查最近的内核错误',
          },
        },
        { seq: this.nextSeq('COM6'), ts_ms: now - 2020, boot_id: com6.boot_id, kind: 'rx', base64: textToBase64('\x1b[32m[   12.401] rk-pcie: Gen3 x2 link up\x1b[0m\r\n[   12.445] ERROR: i2c_xfer timeout (-110)\r\nPLOT:temp=46.2,cpu=23.5,vcore=0.92\r\n') },
      ];
      const rx = events[events.length - 1];
      for (const text of stripAnsiText(decoder.decode(base64ToBytes(rx.base64!))).trimEnd().split('\r\n')) {
        this.appendHistory('COM6', { seq: rx.seq, boot_id: rx.boot_id, ts_ms: rx.ts_ms, kind: 'rx', text });
      }
      this.emitStream('COM6', events);
    }
    const com9 = this.openPorts.get('COM9');
    if (com9 && com9.connected && !com9.suspended) {
      const events: StreamEvent[] = [
        { seq: this.nextSeq('COM9'), ts_ms: now - 3000, boot_id: com9.boot_id, kind: 'boot', meta: { reason: 'esp32_reset' } },
        { seq: this.nextSeq('COM9'), ts_ms: now - 2500, boot_id: com9.boot_id, kind: 'rx', base64: textToBase64('\x1b[0;32mI (540) app_main: ESP32-S3 telemetry ready\x1b[0m\r\n\x1b[0;33mW (1842) mqtt: keepalive jitter 142ms\x1b[0m\r\nPLOT:rssi=-52,heap=186.4\r\n') },
      ];
      this.emitStream('COM9', events);
    }
  }

  onApproval(cb: (ev: ApprovalEvent) => void): () => void {
    this.approvalListeners.add(cb);
    this.ensureSimulation();
    return () => {
      this.approvalListeners.delete(cb);
      this.maybeStopSimulation();
    };
  }

  onTriggerHit(cb: (hit: TriggerHit) => void): () => void {
    this.triggerListeners.add(cb);
    this.ensureSimulation();
    return () => {
      this.triggerListeners.delete(cb);
      this.maybeStopSimulation();
    };
  }

  onServiceNotice(cb: (notice: ServiceNoticeEvent) => void): () => void {
    this.noticeListeners.add(cb);
    this.ensureSimulation();
    return () => {
      this.noticeListeners.delete(cb);
      this.maybeStopSimulation();
    };
  }

  async getConfigBundle(): Promise<ConfigBundle> {
    return clone({
      settings: this.settings,
      profiles: this.profiles,
      commands: this.commands,
      logging: this.logging,
    });
  }

  async saveSettings(settings: GlobalSettings): Promise<void> {
    this.settings = clone(settings);
    if (!settings.ai_activity) {
      for (const snap of this.openPorts.values()) {
        snap.ai_activities = [];
        snap.ai_reads = [];
      }
      this.emitInventory();
    }
  }

  async saveProfiles(profiles: DeviceProfile[]): Promise<void> {
    this.profiles = clone(profiles);
    this.syncDeviceProfiles();
    this.emitInventory();
  }

  async saveCommands(commands: CommandPresetItem[]): Promise<void> {
    this.commands = clone(commands);
  }

  async saveLogging(logging: LoggingConfig): Promise<void> {
    this.logging = clone(logging);
    this.emitInventory();
  }

  async saveConfigBundle(bundle: Partial<ConfigBundle>): Promise<void> {
    if (bundle.profiles) {
      const ids = new Set(bundle.profiles.map(p => p.id));
      const cmds = bundle.commands ?? this.commands;
      for (const cmd of cmds) {
        if (cmd.profile_id && !ids.has(cmd.profile_id)) {
          throw makeError('INVALID_PARAMS', `Unknown command profile_id: ${cmd.profile_id}`, false, {
            field: 'commands',
          });
        }
      }
      this.profiles = clone(bundle.profiles);
    }
    if (bundle.commands) this.commands = clone(bundle.commands);
    if (bundle.settings) {
      this.settings = clone(bundle.settings);
      if (!bundle.settings.ai_activity) {
        for (const snap of this.openPorts.values()) {
          snap.ai_activities = [];
          snap.ai_reads = [];
        }
      }
    }
    if (bundle.logging) this.logging = clone(bundle.logging);
    this.syncDeviceProfiles();
    this.emitInventory();
  }

  async deleteProfile(
    profileId: string,
    commandAction: 'unlink_to_global' | 'delete' = 'unlink_to_global',
  ): Promise<{ deleted: string; affected_commands: number; commands: CommandPresetItem[]; profiles: DeviceProfile[] }> {
    const idx = this.profiles.findIndex(p => p.id === profileId);
    if (idx < 0) {
      throw makeError('INVALID_PARAMS', `Unknown profile_id: ${profileId}`, false, { field: 'profile_id' });
    }
    const affected = this.commands.filter(c => c.profile_id === profileId).length;
    this.commands = commandAction === 'delete'
      ? this.commands.filter(c => c.profile_id !== profileId)
      : this.commands.map(c => (c.profile_id === profileId ? { ...c, profile_id: null } : c));
    this.profiles.splice(idx, 1);
    this.syncDeviceProfiles();
    this.emitInventory();
    return {
      deleted: profileId,
      affected_commands: affected,
      commands: clone(this.commands),
      profiles: clone(this.profiles),
    };
  }

  async serviceAction(action: ServiceActionKind, _options: { force?: boolean } = {}): Promise<void> {
    if (action === 'stop' || action === 'stop_legacy') {
      this.running = false;
      this.stopSimulation();
      return;
    }
    if (action === 'start' || action === 'restart') {
      if (action === 'restart') {
        this.instanceId = `mock-v3-${Date.now().toString(16)}`;
      }
      this.running = true;
      this.ensureSimulation();
      this.emitInventory();
      return;
    }
    if (action === 'reload') {
      if (!this.running) {
        throw makeError('SERVICE_OFFLINE', 'Mock service is offline', true);
      }
      this.emitInventory();
    }
  }

  async openLogs(_port?: string): Promise<void> {
    // No-op in mock mode.
  }

  async exportLog(_args: ExportLogArgs): Promise<void> {
    if (!this.running) {
      throw makeError('SERVICE_OFFLINE', 'Mock service is offline', true);
    }
  }

  /** Helper for tests and browser dev to simulate physical USB disconnect without closing the port. */
  simulateDisconnect(port: string, reason = 'USB device unplugged'): void {
    const snap = this.openPorts.get(port);
    if (!snap) return;
    snap.connected = false;
    snap.suspended = false;
    snap.error = makeError('PORT_DISCONNECTED', reason, false, { port, last_error: reason });
    const now = Date.now();
    const seq = this.nextSeq(port);
    this.appendHistory(port, {
      seq,
      boot_id: snap.boot_id,
      ts_ms: now,
      kind: 'disconnect',
      text: reason,
    });
    this.emitStream(port, [{ seq, ts_ms: now, boot_id: snap.boot_id, kind: 'disconnect', text: reason }]);
    this.emitInventory();
  }

  private assertRunning(): void {
    if (!this.running) {
      throw makeError('SERVICE_OFFLINE', 'SerialDuo background service is not running', true);
    }
  }

  private resolvePortName(portOrAlias: string): string {
    const trimmed = portOrAlias.trim();
    const upper = trimmed.toUpperCase();
    if (this.openPorts.has(trimmed)) return trimmed;
    if (this.openPorts.has(upper)) return upper;
    const byDev = this.devices.find(d => d.port.toUpperCase() === upper);
    if (byDev) return byDev.port;
    const byProfile = this.profiles.find(
      p => p.id === trimmed || p.alias.toLowerCase() === trimmed.toLowerCase(),
    );
    if (byProfile?.last_seen_port) return byProfile.last_seen_port;
    if (byProfile?.match.port_fallback) return byProfile.match.port_fallback;
    return trimmed;
  }

  private requireOpenPort(portArg: unknown, expectedEpoch?: unknown): PortSnapshot {
    if (typeof portArg !== 'string' || !portArg.trim()) {
      throw makeError('INVALID_PARAMS', 'Missing port parameter', false, { field: 'port', reason: 'required' });
    }
    const port = this.resolvePortName(portArg);
    const snap = this.openPorts.get(port);
    if (!snap) {
      throw makeError('PORT_NOT_OPEN', `Port ${port} is not open`, false, { port });
    }
    if (typeof expectedEpoch === 'string' && expectedEpoch && snap.epoch !== expectedEpoch) {
      throw makeError('EPOCH_MISMATCH', `Expected epoch ${expectedEpoch} but current is ${snap.epoch}`, false, {
        port,
        expected_epoch: expectedEpoch,
        current_epoch: snap.epoch,
      });
    }
    return snap;
  }

  private assertWritable(snap: PortSnapshot, callerOwner = 'gui'): void {
    if (snap.suspended) {
      throw makeError('PORT_SUSPENDED', `Port ${snap.port} is suspended (${snap.suspend_reason ?? 'flashing'})`, true, {
        port: snap.port,
        reason: snap.suspend_reason ?? 'flashing',
      });
    }
    if (!snap.connected) {
      throw makeError('PORT_DISCONNECTED', `Port ${snap.port} is disconnected`, false, {
        port: snap.port,
        last_error: snap.error?.message ?? 'disconnected',
      });
    }
    if (snap.write_lock && snap.write_lock !== callerOwner) {
      throw makeError('WRITE_LOCKED', `Port ${snap.port} write lock is held by ${snap.write_lock_name ?? snap.write_lock}`, true, {
        port: snap.port,
        holder: snap.write_lock,
        holder_name: snap.write_lock_name ?? snap.write_lock,
        expires_at_ms: snap.write_lock_expires_at_ms ?? undefined,
      });
    }
    if (callerOwner !== 'gui' && snap.permission_policy === 'read_only') {
      throw makeError('PERMISSION_DENIED', `Port ${snap.port} is read-only`, false, {
        port: snap.port,
        policy: snap.permission_policy,
      });
    }
  }

  async ipcCall<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    this.assertRunning();
    const now = Date.now();

    switch (op) {
      case 'list_ports':
        return this.buildInventory() as unknown as T;

      case 'port_status': {
        const snap = this.requireOpenPort(args.port);
        return clone(snap) as unknown as T;
      }

      case 'open_port': {
        if (typeof args.port !== 'string' || !args.port.trim()) {
          throw makeError('INVALID_PARAMS', 'Missing port parameter', false, { field: 'port', reason: 'required' });
        }
        const port = this.resolvePortName(args.port);
        const existing = this.openPorts.get(port);
        const dev = this.devices.find(d => d.port === port);
        const profile =
          (typeof args.profile === 'string' && this.profiles.find(p => p.id === args.profile || p.alias === args.profile)) ||
          (dev?.profile && this.profiles.find(p => p.id === dev.profile?.id)) ||
          null;
        const reqCfg = (args.config ?? {}) as Partial<PortConfig>;
        const config: PortConfig = {
          ...(profile?.serial ?? this.settings.defaults),
          ...reqCfg,
        };

        if (existing && existing.connected) {
          return clone({ ...existing, created: false }) as unknown as T;
        }

        const nextEpoch = `ep_${port.toLowerCase()}_${++this.epochSeq}`;
        const prevBoot = existing?.boot_id ?? 0;
        const bootId = prevBoot + 1;
        const policy =
          (args.permission_policy as PermissionPolicy | undefined) ??
          profile?.permission_policy ??
          this.settings.default_permission_policy;
        const portNum = Number(port.replace(/\D/g, '')) || 1;
        const telnetMode = (args.telnet_mode as string | undefined) ?? profile?.telnet_mode ?? 'shared';
        const rawTcp = typeof args.raw_tcp === 'boolean' ? args.raw_tcp : (profile?.raw_tcp ?? false);

        const snap: PortSnapshot = {
          port,
          hwid: typeof args.hwid === 'string' ? args.hwid : (dev?.hwid ?? null),
          epoch: nextEpoch,
          connected: true,
          suspended: false,
          suspend_reason: null,
          error: null,
          config,
          profile_id: profile?.id ?? null,
          profile_alias: profile?.alias ?? null,
          boot_id: bootId,
          permission_policy: policy,
          input_mode: 'shared',
          write_lock: null,
          write_lock_name: null,
          write_lock_expires_at_ms: null,
          cursor_start: `${nextEpoch}:0`,
          cursor_end: `${nextEpoch}:0`,
          rx_bytes: 0,
          tx_bytes: 0,
          write_sequence: 0,
          pending_writes: 0,
          write_in_progress: false,
          active_executions: [],
          telnet: telnetMode === 'disabled' ? null : `127.0.0.1:${52300 + portNum}`,
          raw_tcp: rawTcp ? `127.0.0.1:${53300 + portNum}` : null,
          terminal_clients: 0,
          clients: [
            { id: 'gui', role: 'gui', name: 'SerialDuo Desktop', version: pkg.version, connected_at_ms: now },
          ],
          log_path: `C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs\\${port}`,
          journal_dropped_events: 0,
          journal_error: null,
          recent_alerts: { errors: 0, warnings: 0, reboots: bootId },
        };
        this.openPorts.set(port, snap);
        if (profile) profile.last_seen_port = port;

        const openSeq = this.nextSeq(port);
        const bootSeq = this.nextSeq(port);
        this.appendHistory(port, { seq: openSeq, boot_id: bootId, ts_ms: now, kind: 'open', text: `Opened ${port}` });
        this.appendHistory(port, { seq: bootSeq, boot_id: bootId, ts_ms: now, kind: 'boot', text: `Boot #${bootId} (port_open)` });
        this.emitStream(port, [
          { seq: openSeq, ts_ms: now, boot_id: bootId, kind: 'open', text: `Opened ${port}` },
          { seq: bootSeq, ts_ms: now, boot_id: bootId, kind: 'boot', meta: { reason: 'port_open' } },
        ]);
        this.emitInventory();
        return clone({ ...snap, created: true }) as unknown as T;
      }

      case 'close_port': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        const force = Boolean(args.force);
        if (!force) {
          const blockers: string[] = [];
          if (snap.terminal_clients > 0) blockers.push('telnet');
          if (snap.active_executions.length > 0) blockers.push('execute');
          if (snap.pending_writes > 0 || snap.write_in_progress) blockers.push('write_queue');
          if (snap.write_lock && snap.write_lock !== 'gui') blockers.push('write_lock');
          if (blockers.length > 0) {
            throw makeError('PORT_BUSY', `Port ${snap.port} is busy`, true, { port: snap.port, blockers });
          }
        }
        const seq = this.nextSeq(snap.port);
        this.appendHistory(snap.port, { seq, boot_id: snap.boot_id, ts_ms: now, kind: 'close', text: `Closed ${snap.port}` });
        this.openPorts.delete(snap.port);
        this.emitInventory();
        return { closed: snap.port } as unknown as T;
      }

      case 'send':
      case 'send_bytes': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        this.assertWritable(snap, 'gui');

        let bytes: Uint8Array;
        let displayText: string;
        if (op === 'send_bytes') {
          if (typeof args.base64_data !== 'string' || !args.base64_data) {
            throw makeError('INVALID_PARAMS', 'Missing base64_data', false, { field: 'base64_data' });
          }
          bytes = base64ToBytes(args.base64_data);
          displayText = decoder.decode(bytes);
        } else {
          const text = typeof args.text === 'string' ? args.text : '';
          const newline = typeof args.newline === 'string' ? args.newline : '';
          displayText = text + newline;
          bytes = encoder.encode(displayText);
        }

        if (bytes.length < 1 || bytes.length > 65536) {
          throw makeError('INVALID_PARAMS', 'Payload length must be 1..65536 bytes', false, {
            field: 'text',
            reason: 'length_out_of_range',
          });
        }
        if (args.char_delay_ms !== undefined) {
          const d = Number(args.char_delay_ms);
          if (!Number.isFinite(d) || d < 0 || d > 100) {
            throw makeError('INVALID_PARAMS', 'char_delay_ms must be 0..100', false, { field: 'char_delay_ms' });
          }
        }
        if (args.line_delay_ms !== undefined) {
          const d = Number(args.line_delay_ms);
          if (!Number.isFinite(d) || d < 0 || d > 2000) {
            throw makeError('INVALID_PARAMS', 'line_delay_ms must be 0..2000', false, { field: 'line_delay_ms' });
          }
        }

        snap.tx_bytes += bytes.length;
        snap.write_sequence += 1;
        const seq = this.nextSeq(snap.port);
        const cleanCmd = displayText.replace(/[\r\n]+$/, '');
        this.appendHistory(snap.port, {
          seq,
          boot_id: snap.boot_id,
          ts_ms: now,
          kind: 'tx',
          source: 'gui',
          client_name: 'GUI',
          text: cleanCmd || '(Enter)',
        });
        this.emitStream(snap.port, [
          {
            seq,
            ts_ms: now,
            boot_id: snap.boot_id,
            kind: 'tx',
            source: 'gui',
            client_name: 'GUI',
            base64: bytesToBase64(bytes),
            text: displayText,
          },
        ]);

        const reply = op === 'send' && args.newline === ''
          ? this.simulateDirectInput(snap, displayText)
          : this.simulateBoardReply(snap, cleanCmd);
        if (reply) {
          this.pushRxLine(snap, reply, now + 15);
        }
        this.emitInventory();
        return {
          port: snap.port,
          written: bytes.length,
          write_sequence: snap.write_sequence,
          cursor_end: snap.cursor_end,
        } as unknown as T;
      }

      case 'control_lines': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        this.assertWritable(snap, 'gui');
        if (snap.config.flow_control === 'rtscts' && typeof args.rts === 'boolean') {
          throw makeError('INVALID_PARAMS', 'Cannot toggle RTS while RTS/CTS flow control is active', false, {
            field: 'rts',
            reason: 'rtscts_conflict',
          });
        }
        if (typeof args.dtr === 'boolean') snap.config.dtr = args.dtr;
        if (typeof args.rts === 'boolean') snap.config.rts = args.rts;

        const preset = args.preset as ResetPreset | undefined;
        const hasPulse = (preset && preset !== 'none') || (Array.isArray(args.steps) && args.steps.length > 0);
        if (hasPulse) {
          snap.boot_id += 1;
          snap.recent_alerts.reboots += 1;
          const seq = this.nextSeq(snap.port);
          this.appendHistory(snap.port, {
            seq,
            boot_id: snap.boot_id,
            ts_ms: now,
            kind: 'boot',
            source: 'gui',
            client_name: 'GUI',
            text: `Boot #${snap.boot_id} (hardware_reset${preset ? `: ${preset}` : ''})`,
          });
          this.emitStream(snap.port, [
            {
              seq,
              ts_ms: now,
              boot_id: snap.boot_id,
              kind: 'boot',
              source: 'gui',
              client_name: 'GUI',
              meta: { reason: 'hardware_reset', preset: preset ?? null },
            },
          ]);
          this.pushRxLine(snap, `\x1b[36m[BOOT] Hardware reset (${preset ?? 'pulse'}) -> Boot #${snap.boot_id}\x1b[0m\r\n`, now + 20);
        }
        this.emitInventory();
        return {
          port: snap.port,
          dtr: snap.config.dtr,
          rts: snap.config.rts,
          boot_id: snap.boot_id,
          cursor_end: snap.cursor_end,
        } as unknown as T;
      }

      case 'send_break': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        this.assertWritable(snap, 'gui');
        const durationMs = typeof args.duration_ms === 'number' ? args.duration_ms : 250;
        snap.boot_id += 1;
        snap.recent_alerts.reboots += 1;
        const seq = this.nextSeq(snap.port);
        this.appendHistory(snap.port, {
          seq,
          boot_id: snap.boot_id,
          ts_ms: now,
          kind: 'boot',
          source: 'gui',
          client_name: 'GUI',
          text: `Boot #${snap.boot_id} (uart_break ${durationMs}ms)`,
        });
        this.emitStream(snap.port, [
          {
            seq,
            ts_ms: now,
            boot_id: snap.boot_id,
            kind: 'boot',
            source: 'gui',
            client_name: 'GUI',
            meta: { reason: 'uart_break', duration_ms: durationMs },
          },
        ]);
        this.emitInventory();
        return {
          port: snap.port,
          duration_ms: durationMs,
          boot_id: snap.boot_id,
          cursor_end: snap.cursor_end,
        } as unknown as T;
      }

      case 'reconfigure_port': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        this.assertWritable(snap, 'gui');
        const prev = { ...snap.config };
        const patch = args as Partial<PortConfig>;
        snap.config = {
          baudrate: patch.baudrate ?? snap.config.baudrate,
          bytesize: patch.bytesize ?? snap.config.bytesize,
          parity: patch.parity ?? snap.config.parity,
          stopbits: patch.stopbits ?? snap.config.stopbits,
          flow_control: patch.flow_control ?? snap.config.flow_control,
          dtr: patch.dtr ?? snap.config.dtr,
          rts: patch.rts ?? snap.config.rts,
        };
        const seq = this.nextSeq(snap.port);
        const msg = `Reconfigured ${snap.port}: ${snap.config.baudrate} ${snap.config.bytesize}${snap.config.parity}${snap.config.stopbits}`;
        this.appendHistory(snap.port, { seq, boot_id: snap.boot_id, ts_ms: now, kind: 'config_change', source: 'gui', client_name: 'GUI', text: msg });
        this.emitStream(snap.port, [{ seq, ts_ms: now, boot_id: snap.boot_id, kind: 'config_change', source: 'gui', client_name: 'GUI', text: msg }]);
        this.emitInventory();
        return {
          port: snap.port,
          previous_config: prev,
          config: clone(snap.config),
          connected: snap.connected,
        } as unknown as T;
      }

      case 'suspend_port': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'flashing';
        const timeoutSeconds = typeof args.timeout_seconds === 'number' ? args.timeout_seconds : 300;
        if (!args.force && snap.active_executions.length > 0) {
          throw makeError('PORT_BUSY', `Port ${snap.port} has active executions`, true, {
            port: snap.port,
            blockers: ['execute'],
          });
        }
        snap.active_executions = [];
        snap.suspended = true;
        snap.connected = false;
        snap.suspend_reason = reason;
        const seq = this.nextSeq(snap.port);
        this.appendHistory(snap.port, { seq, boot_id: snap.boot_id, ts_ms: now, kind: 'suspend', source: 'gui', client_name: 'GUI', text: `Suspended (${reason})` });
        this.emitStream(snap.port, [{ seq, ts_ms: now, boot_id: snap.boot_id, kind: 'suspend', source: 'gui', client_name: 'GUI', text: `Suspended (${reason})`, meta: { reason } }]);
        this.emitInventory();
        const dev = this.devices.find(d => d.port === snap.port);
        return {
          port: snap.port,
          suspended: true,
          hwid: dev?.hwid ?? '',
          cursor_end: snap.cursor_end,
          expires_at_ms: now + timeoutSeconds * 1000,
        } as unknown as T;
      }

      case 'resume_port': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        snap.suspended = false;
        snap.connected = true;
        snap.suspend_reason = null;
        snap.error = null;
        const seq = this.nextSeq(snap.port);
        this.appendHistory(snap.port, { seq, boot_id: snap.boot_id, ts_ms: now, kind: 'resume', source: 'gui', client_name: 'GUI', text: `Resumed ${snap.port}` });
        this.emitStream(snap.port, [{ seq, ts_ms: now, boot_id: snap.boot_id, kind: 'resume', source: 'gui', client_name: 'GUI', text: `Resumed ${snap.port}` }]);
        this.emitInventory();
        const dev = this.devices.find(d => d.port === snap.port);
        return {
          port: snap.port,
          suspended: false,
          connected: true,
          hwid: dev?.hwid ?? '',
          cursor_end: snap.cursor_end,
        } as unknown as T;
      }

      case 'set_permission_policy': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        const policy = args.policy as PermissionPolicy;
        if (!['read_only', 'approve_write', 'shared', 'exclusive'].includes(policy)) {
          throw makeError('INVALID_PARAMS', `Invalid permission policy: ${String(policy)}`, false, { field: 'policy' });
        }
        snap.permission_policy = policy;
        const takeLock = args.take_lock !== false;
        const releaseLock = args.release_lock !== false;
        if (policy === 'exclusive' && takeLock && !snap.write_lock) {
          snap.input_mode = 'locked';
          snap.write_lock = 'gui';
          snap.write_lock_name = 'SerialDuo Desktop';
          snap.write_lock_expires_at_ms = null;
        } else if (policy !== 'exclusive' && releaseLock && snap.write_lock === 'gui') {
          snap.input_mode = 'shared';
          snap.write_lock = null;
          snap.write_lock_name = null;
          snap.write_lock_expires_at_ms = null;
        }
        this.emitInventory();
        return {
          port: snap.port,
          permission_policy: snap.permission_policy,
          input_mode: snap.input_mode,
          write_lock: snap.write_lock,
          write_lock_name: snap.write_lock_name ?? null,
          write_lock_expires_at_ms: snap.write_lock_expires_at_ms ?? null,
        } as unknown as T;
      }

      case 'lock_port': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        const forceTakeover = Boolean(args.force_takeover);
        const target = typeof args.target === 'string' && args.target ? args.target : 'gui';
        const ttlSec = typeof args.ttl_seconds === 'number' ? args.ttl_seconds : this.settings.lock_ttl_seconds;
        const previousHolder = snap.write_lock;
        if (previousHolder && previousHolder !== target && !forceTakeover) {
          throw makeError('WRITE_LOCKED', `Write lock already held by ${snap.write_lock_name ?? previousHolder}`, true, {
            port: snap.port,
            holder: previousHolder,
            holder_name: snap.write_lock_name ?? previousHolder,
          });
        }
        const client = snap.clients.find(c => c.id === target);
        snap.input_mode = 'locked';
        snap.write_lock = target;
        snap.write_lock_name = target === 'gui' ? 'SerialDuo Desktop' : (client?.name ?? target);
        snap.write_lock_expires_at_ms = target === 'gui' ? null : now + ttlSec * 1000;
        if (forceTakeover) {
          snap.permission_policy = 'exclusive';
          if (previousHolder && previousHolder !== target) {
            this.emitNotice({
              event: 'lock_revoked',
              ts_ms: now,
              port: snap.port,
              data: { previous_holder: previousHolder, new_holder: target },
            });
          }
        }
        const seq = this.nextSeq(snap.port);
        const text = `Write lock acquired by ${snap.write_lock_name}`;
        this.appendHistory(snap.port, { seq, boot_id: snap.boot_id, ts_ms: now, kind: 'lock_change', source: target, client_name: snap.write_lock_name, text });
        this.emitStream(snap.port, [{ seq, ts_ms: now, boot_id: snap.boot_id, kind: 'lock_change', source: target, client_name: snap.write_lock_name, text }]);
        this.emitInventory();
        return {
          port: snap.port,
          input_mode: snap.input_mode,
          write_lock: snap.write_lock,
          expires_at_ms: snap.write_lock_expires_at_ms,
          connected: snap.connected,
        } as unknown as T;
      }

      case 'unlock_port': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        snap.input_mode = 'shared';
        snap.write_lock = null;
        snap.write_lock_name = null;
        snap.write_lock_expires_at_ms = null;
        const seq = this.nextSeq(snap.port);
        const text = 'Write lock released';
        this.appendHistory(snap.port, { seq, boot_id: snap.boot_id, ts_ms: now, kind: 'lock_change', source: 'gui', client_name: 'GUI', text });
        this.emitStream(snap.port, [{ seq, ts_ms: now, boot_id: snap.boot_id, kind: 'lock_change', source: 'gui', client_name: 'GUI', text }]);
        this.emitInventory();
        return {
          port: snap.port,
          input_mode: snap.input_mode,
          write_lock: null,
          expires_at_ms: null,
          connected: snap.connected,
        } as unknown as T;
      }

      case 'disconnect_client': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        const clientId = typeof args.client_id === 'string' ? args.client_id : '';
        if (!clientId) {
          throw makeError('INVALID_PARAMS', 'Missing client_id', false, { field: 'client_id' });
        }
        snap.clients = snap.clients.filter(c => c.id !== clientId);
        snap.terminal_clients = snap.clients.filter(c => c.role === 'telnet' || c.role === 'raw_tcp').length;
        this.mcpClients = this.mcpClients.filter(c => c.id !== clientId);
        if (snap.write_lock === clientId) {
          snap.write_lock = null;
          snap.write_lock_name = null;
          snap.write_lock_expires_at_ms = null;
          snap.input_mode = 'shared';
        }
        this.emitInventory();
        return { disconnected: clientId } as unknown as T;
      }

      case 'resolve_approval': {
        const approvalId = typeof args.approval_id === 'string' ? args.approval_id : '';
        const decision = args.decision as 'allow_once' | 'allow_session' | 'deny';
        const record = this.pendingApprovals.get(approvalId);
        if (!record) {
          throw makeError('INVALID_PARAMS', `Unknown approval_id: ${approvalId}`, false, { field: 'approval_id' });
        }
        if (record.timeoutHandle) clearTimeout(record.timeoutHandle);
        this.pendingApprovals.delete(approvalId);

        const req = record.request;
        if (decision === 'allow_session') {
          const mins = typeof args.grant_minutes === 'number' ? args.grant_minutes : 10;
          this.sessionGrants.set(`${req.port}:${req.owner}`, now + mins * 60_000);
        }

        const snap = this.openPorts.get(req.port);
        if (snap) {
          snap.active_executions = snap.active_executions.filter(ex => ex.exec_id !== `exec_${approvalId}`);
          if (decision === 'allow_once' || decision === 'allow_session') {
            const payload = req.summary + '\r';
            const meta = {
              exec_id: `exec_${approvalId}`,
              ...(this.settings.ai_command_intent && { purpose: req.purpose, expected_result: req.expected_result }),
            };
            const bytes = encoder.encode(payload);
            snap.tx_bytes += bytes.length;
            snap.write_sequence += 1;
            const seq = this.nextSeq(snap.port);
            this.appendHistory(snap.port, {
              seq,
              boot_id: snap.boot_id,
              ts_ms: now,
              kind: 'tx',
              source: req.owner,
              client_name: req.client_name,
              text: req.summary,
              meta,
            });
            this.emitStream(snap.port, [
              {
                seq,
                ts_ms: now,
                boot_id: snap.boot_id,
                kind: 'tx',
                source: req.owner,
                client_name: req.client_name,
                base64: bytesToBase64(bytes),
                text: payload,
                meta,
              },
            ]);
            this.pushRxLine(
              snap,
              `\x1b[33m[MOCK] Approved (${decision}): ${req.summary} -> completed cleanly.\x1b[0m\r\n`,
              now + 25,
            );
          }
          this.emitInventory();
        }

        this.emitApproval({ approval_id: approvalId, resolved: true, decision, port: req.port });
        return { approval_id: approvalId, resolved: true, decision } as unknown as T;
      }

      case 'cancel_execution': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        const execId = typeof args.exec_id === 'string' ? args.exec_id : undefined;
        const before = snap.active_executions.length;
        if (execId) {
          snap.active_executions = snap.active_executions.filter(ex => ex.exec_id !== execId);
        } else {
          snap.active_executions = [];
        }
        this.emitInventory();
        return { port: snap.port, cancelled: before - snap.active_executions.length } as unknown as T;
      }

      case 'report_activity': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        if (!this.settings.ai_activity && args.done !== true) {
          throw makeError('PERMISSION_DENIED', `${op} is disabled in settings`, false, { port: snap.port, op, setting: 'ai_activity' });
        }
        const ttl = Number(args.ttl_seconds ?? 60);
        if (args.done !== true && (typeof args.message !== 'string' || !args.message.trim() || !Number.isInteger(ttl) || ttl < 5 || ttl > 300)) {
          throw makeError('INVALID_PARAMS', 'Invalid activity');
        }
        snap.ai_activities = args.done === true ? [] : [{
          owner: 'mcp:codex:a1b2c3d4', client_name: 'Codex', message: String(args.message), expires_at_ms: now + ttl * 1000,
        }];
        this.emitInventory();
        return { port: snap.port, active: args.done !== true } as T;
      }
      case 'annotate_log':
      case 'report_finding':
      case 'add_marker': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        const setting = op === 'annotate_log' ? 'ai_annotations' : op === 'report_finding' ? 'ai_findings' : null;
        if (setting && !this.settings[setting]) {
          throw makeError('PERMISSION_DENIED', `${op} is disabled in settings`, false, { port: snap.port, op, setting });
        }
        const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : 'marker';
        const note = typeof args.note === 'string' ? args.note : '';
        const severity = (args.severity as 'info' | 'warn' | 'error' | undefined) ?? 'info';
        const ai = op !== 'add_marker';
        const meta: Record<string, unknown> = { label, note, severity };
        if (op === 'annotate_log') {
          const quote = typeof args.quote === 'string' ? args.quote : '';
          const matches = this.history.get(snap.port)?.filter(row => row.kind === 'rx' &&
            row.seq === args.seq && row.boot_id === args.boot_id && row.text.includes(quote));
          if (!quote.trim() || matches?.length !== 1) throw makeError('INVALID_PARAMS', 'Expected one matching RX line');
          Object.assign(meta, { ai_kind: 'annotation', target_seq: args.seq, target_boot_id: args.boot_id, quote });
        } else if (op === 'report_finding') {
          if (!note.trim()) throw makeError('INVALID_PARAMS', 'Missing finding details');
          meta.ai_kind = 'finding';
        }
        const seq = this.nextSeq(snap.port);
        const event: MockHistoryEntry = {
          seq, boot_id: snap.boot_id, ts_ms: now, kind: 'marker',
          source: ai ? 'mcp:codex:a1b2c3d4' : 'gui', client_name: ai ? 'Codex' : 'GUI',
          text: note ? `${label}: ${note}` : label, meta,
        };
        this.appendHistory(snap.port, event);
        this.emitStream(snap.port, [event]);
        let incident: IncidentBundle | null = null;
        if (!ai && args.create_incident) {
          incident = this.buildIncidentBundle(snap, label, note, severity, now);
        }
        return {
          port: snap.port,
          seq,
          boot_id: snap.boot_id,
          ts_ms: now,
          incident_id: incident?.incident_id ?? null,
          incident_resource_uri: incident?.uri ?? null,
        } as unknown as T;
      }

      case 'create_incident_bundle': {
        const portArg = typeof args.port === 'string' && args.port.trim() ? args.port : '';
        if (!portArg) {
          throw makeError('INVALID_PARAMS', 'Missing port parameter', false, { field: 'port' });
        }
        const port = this.resolvePortName(portArg);
        const existing = this.openPorts.get(port);
        const prof = this.profiles.find(p => p.last_seen_port === port || p.match.port_fallback === port) ?? null;
        const synthetic: PortSnapshot = existing ?? {
          port,
          hwid: prof?.match.hwid_exact ?? null,
          epoch: 'offline',
          connected: false,
          suspended: false,
          error: null,
          config: prof ? { ...prof.serial } : { ...this.settings.defaults },
          profile_id: prof?.id ?? null,
          profile_alias: prof?.alias ?? null,
          boot_id: (this.history.get(port)?.at(-1)?.boot_id ?? 0),
          permission_policy: prof?.permission_policy ?? this.settings.default_permission_policy,
          input_mode: 'shared',
          write_lock: null,
          cursor_start: '0',
          cursor_end: '0',
          rx_bytes: 0,
          tx_bytes: 0,
          write_sequence: 0,
          pending_writes: 0,
          write_in_progress: false,
          active_executions: [],
          telnet: null,
          raw_tcp: null,
          terminal_clients: 0,
          clients: [],
          log_path: `C:\\Users\\demo\\AppData\\Local\\SerialDuo\\logs\\${port}`,
          journal_dropped_events: 0,
          journal_error: null,
          recent_alerts: { errors: 0, warnings: 0, reboots: 0 },
        };
        const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : 'Incident snapshot';
        const note = typeof args.note === 'string' ? args.note : '';
        const severity = (args.severity as 'info' | 'warn' | 'error' | undefined) ?? 'error';
        const bundle = this.buildIncidentBundle(synthetic, label, note, severity, now);
        return clone(bundle) as unknown as T;
      }

      case 'list_incidents': {
        const filterPort = typeof args.port === 'string' && args.port.trim() ? this.resolvePortName(args.port) : '';
        const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(200, Math.round(args.limit)) : 50;
        const list = [...this.incidents.values()]
          .filter(item => !filterPort || item.port.toLowerCase() === filterPort.toLowerCase())
          .sort((a, b) => b.created_at_ms - a.created_at_ms)
          .slice(0, limit)
          .map(item => ({
            incident_id: item.incident_id,
            uri: item.uri,
            created_at_ms: item.created_at_ms,
            port: item.port,
            profile_alias: item.profile_alias ?? null,
            label: item.label,
            severity: item.severity,
            note: item.note,
          }));
        return { incidents: clone(list) } as unknown as T;
      }

      case 'read_incident': {
        const id = typeof args.incident_id === 'string' ? args.incident_id : '';
        if (id === 'latest') {
          const latest = [...this.incidents.values()].sort((a, b) => b.created_at_ms - a.created_at_ms)[0];
          if (!latest) throw makeError('INVALID_PARAMS', 'No incidents found', false, { field: 'incident_id' });
          return clone(latest) as unknown as T;
        }
        const found = this.incidents.get(id);
        if (!found) {
          throw makeError('INVALID_PARAMS', `Incident not found: ${id}`, false, { field: 'incident_id' });
        }
        return clone(found) as unknown as T;
      }

      case 'delete_incident': {
        const id = typeof args.incident_id === 'string' ? args.incident_id : '';
        const found = this.incidents.get(id);
        if (!found) {
          throw makeError('INVALID_PARAMS', `Incident not found: ${id}`, false, { field: 'incident_id' });
        }
        this.incidents.delete(id);
        return { deleted: id } as unknown as T;
      }

      case 'list_captures': {
        const port = this.resolvePortName(String(args.port ?? ''));
        if (!port) throw makeError('INVALID_PARAMS', 'Missing port parameter', false, { field: 'port' });
        const list = (this.captures.get(port) ?? []).map(c => c.entry);
        return { port, captures: clone(list) } as unknown as T;
      }

      case 'read_capture': {
        const port = this.resolvePortName(String(args.port ?? ''));
        const id = String(args.capture_id ?? '');
        const found = (this.captures.get(port) ?? []).find(c => c.entry.capture_id === id);
        if (!found) throw makeError('CAPTURE_NOT_FOUND', `Capture ${id} not found`, false, { port, capture_id: id });
        const bytes = encoder.encode(found.content);
        const total = bytes.length;
        const offset = Math.max(0, Math.min(total, Number(args.offset_bytes ?? 0) || 0));
        const max = Math.max(1, Math.min(65536, Number(args.max_bytes ?? 16384) || 16384));
        const slice = bytes.slice(offset, offset + max);
        const next = offset + slice.length;
        const rawText = decoder.decode(slice);
        const text = args.strip_ansi === false ? rawText : stripAnsiText(rawText);
        return {
          port,
          capture_id: id,
          total_bytes: total,
          text,
          offset_bytes: offset,
          next_offset_bytes: next,
          has_more: next < total,
          ...(args.include_base64 ? { base64: bytesToBase64(slice) } : {}),
        } as unknown as T;
      }

      case 'search_capture': {
        const port = this.resolvePortName(String(args.port ?? ''));
        const id = String(args.capture_id ?? '');
        const keyword = String(args.keyword ?? '');
        if (!keyword) throw makeError('INVALID_PARAMS', 'Missing keyword', false, { field: 'keyword' });
        const found = (this.captures.get(port) ?? []).find(c => c.entry.capture_id === id);
        if (!found) throw makeError('CAPTURE_NOT_FOUND', `Capture ${id} not found`, false, { port, capture_id: id });
        const ctx = Math.max(0, Math.min(10, Number(args.context_lines ?? 2) || 0));
        const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50) || 50));
        const lines = (args.strip_ansi === false ? found.content : stripAnsiText(found.content)).split(/\r?\n/);
        let matcher: (s: string) => boolean;
        if (args.regex) {
          const re = new RegExp(keyword, args.sensitive ? '' : 'i');
          matcher = s => re.test(s);
        } else {
          const needle = args.sensitive ? keyword : keyword.toLowerCase();
          matcher = s => (args.sensitive ? s : s.toLowerCase()).includes(needle);
        }
        const matches: SearchCaptureMatch[] = [];
        let total = 0;
        let offset = 0;
        for (let i = 0; i < lines.length; i++) {
          if (matcher(lines[i])) {
            total += 1;
            if (matches.length < limit) {
              matches.push({
                line_number: i + 1,
                byte_offset: offset,
                text: lines[i],
                before: lines.slice(Math.max(0, i - ctx), i),
                after: lines.slice(i + 1, Math.min(lines.length, i + 1 + ctx)),
              });
            }
          }
          offset += encoder.encode(lines[i]).length + 1;
        }
        return {
          port,
          capture_id: id,
          total_matches: total,
          truncated: total > matches.length,
          matches,
        } as unknown as T;
      }

      case 'prune_captures': {
        const port = this.resolvePortName(String(args.port ?? ''));
        const list = this.captures.get(port) ?? [];
        const keep = typeof args.keep === 'number' ? Math.max(0, Math.round(args.keep)) : (args.older_than_days !== undefined ? 0 : 10);
        const days = typeof args.older_than_days === 'number' ? Math.max(0, args.older_than_days) : 0;
        const cutoff = now - days * 86_400_000;
        const kept: typeof list = [];
        const removed: string[] = [];
        list.forEach((item, idx) => {
          if (idx >= keep && item.entry.ts_ms <= cutoff) {
            removed.push(item.entry.capture_id);
          } else {
            kept.push(item);
          }
        });
        this.captures.set(port, kept);
        return { port, removed } as unknown as T;
      }

      case 'diff_boots': {
        const port = this.resolvePortName(String(args.port ?? ''));
        const all = this.history.get(port) ?? [];
        const latestBoot = all.reduce((m, e) => Math.max(m, e.boot_id), 0);
        const bootB = args.boot_b !== undefined ? Number(args.boot_b) : latestBoot;
        const bootA = args.boot_a !== undefined ? Number(args.boot_a) : Math.max(0, bootB - 1);
        const maxDiffs = Math.max(1, Math.min(200, Number(args.max_diffs ?? 80) || 80));
        const ignoreTs = args.ignore_timestamps !== false;
        const stripTs = (s: string) => (ignoreTs ? s.replace(/^\s*\[\s*[0-9]+(?:\.[0-9]+)?\]\s*/, '') : s);
        const linesA = all.filter(e => e.boot_id === bootA && e.kind === 'rx').map(e => stripTs(e.text));
        const linesB = all.filter(e => e.boot_id === bootB && e.kind === 'rx').map(e => stripTs(e.text));
        const counts = new Map<string, number>();
        for (const l of linesA) counts.set(l, (counts.get(l) ?? 0) + 1);
        const diffs: BootDiffItem[] = [];
        const newErrors: string[] = [];
        let truncated = false;
        for (const l of linesB) {
          const c = counts.get(l) ?? 0;
          if (c > 0) {
            counts.set(l, c - 1);
          } else {
            if (/error|panic|fatal|assert/i.test(l) && newErrors.length < maxDiffs) newErrors.push(l);
            if (diffs.length < maxDiffs) diffs.push({ kind: 'added', text: l });
            else truncated = true;
          }
        }
        for (const [text, count] of counts) {
          if (count === 0) continue;
          if (diffs.length < maxDiffs) diffs.push({ kind: 'removed', text, count });
          else {
            truncated = true;
            break;
          }
        }
        return {
          port,
          boot_a: bootA,
          boot_b: bootB,
          lines_a: linesA.length,
          lines_b: linesB.length,
          new_errors: newErrors,
          diffs,
          truncated,
        } as unknown as T;
      }

      case 'save_config_bundle': {
        await this.saveConfigBundle(args as Partial<ConfigBundle>);
        return { saved: true } as unknown as T;
      }

      case 'delete_profile': {
        const id = String(args.profile_id ?? '');
        const action = args.command_action === 'delete' ? 'delete' : 'unlink_to_global';
        const res = await this.deleteProfile(id, action);
        return { deleted: res.deleted, affected_commands: res.affected_commands } as unknown as T;
      }

      case 'get_plot_stats': {
        const port = this.resolvePortName(String(args.port ?? ''));
        const rows = (this.history.get(port) ?? []).filter(e => e.text.startsWith('PLOT:'));
        const seriesMap = new Map<string, Array<{ ts_ms: number; value: number }>>();
        for (const r of rows) {
          for (const pair of r.text.slice(5).split(',')) {
            const [k, v] = pair.split('=').map(s => s.trim());
            const num = Number(v);
            if (!k || !Number.isFinite(num)) continue;
            const list = seriesMap.get(k) ?? [];
            list.push({ ts_ms: r.ts_ms, value: num });
            seriesMap.set(k, list);
          }
        }
        const series = [...seriesMap.entries()].map(([name, pts]) => {
          const vals = pts.map(p => p.value);
          const min = Math.min(...vals);
          const max = Math.max(...vals);
          const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
          const last = pts[pts.length - 1];
          return { name, count: pts.length, min, max, mean, last: last.value, last_ts_ms: last.ts_ms, recent: pts.slice(-30) };
        });
        return { port, series } as unknown as T;
      }

      case 'list_commands': {
        const pid = typeof args.profile_id === 'string' ? args.profile_id : '';
        const list = pid ? this.commands.filter(c => c.profile_id === null || c.profile_id === pid) : this.commands;
        return { commands: clone(list) } as unknown as T;
      }

      case 'run_sequence': {
        const snap = this.requireOpenPort(args.port, args.expected_epoch);
        this.assertWritable(snap, 'gui');
        const steps = Array.isArray(args.steps) ? args.steps : [];
        return {
          port: snap.port,
          completed: true,
          steps_run: steps.length,
          results: steps.map((_, idx) => ({ step: idx, ok: true })),
          cursor_end: snap.cursor_end,
        } as unknown as T;
      }

      case 'search_history': {
        const query = args as unknown as SearchHistoryArgs;
        return this.executeSearchHistory(query) as unknown as T;
      }

      case 'reload_config': {
        this.syncDeviceProfiles();
        this.emitInventory();
        return { reloaded: true } as unknown as T;
      }

      case 'demo_trigger_approval': {
        const portName = typeof args.port === 'string' && args.port ? this.resolvePortName(args.port) : 'COM6';
        const snap = this.openPorts.get(portName) ?? [...this.openPorts.values()][0];
        if (!snap) {
          throw makeError('PORT_NOT_OPEN', `Port ${portName} is not open`, false, { port: portName });
        }
        const profile = this.profiles.find(p => p.id === snap.profile_id);
        const approvalId = `apr_demo_${++this.approvalSeq}`;
        const summary =
          typeof args.summary === 'string' && args.summary
            ? args.summary
            : 'flash_erase /dev/mtd0 0 0';
        const timeoutMs = (this.settings.approval_timeout_seconds || 30) * 1000;
        const request: ApprovalRequest = {
          approval_id: approvalId,
          port: snap.port,
          owner: 'mcp:codex:a1b2c3d4',
          client_name: 'Codex',
          op: 'execute',
          summary,
          purpose: !this.settings.ai_command_intent ? undefined : typeof args.purpose === 'string' ? args.purpose :
            (this.settings.language === 'en' ? 'Simulate a flash erase request' : '模拟申请擦除闪存分区'),
          expected_result: !this.settings.ai_command_intent ? undefined : typeof args.expected_result === 'string' ? args.expected_result :
            (this.settings.language === 'en' ? 'Existing data on the partition would be lost' : '分区原有数据将被清除'),
          byte_len: encoder.encode(summary).length,
          matched_danger_rule: '(?i)\\b(flash_erase|mkfs|dd\\s+if=|rm\\s+-rf\\s+/|format|erase_all)\\b',
          profile_notes: profile?.notes ?? null,
          expires_at_ms: now + timeoutMs,
        };

        snap.active_executions.push({
          exec_id: `exec_${approvalId}`,
          op: 'execute',
          purpose: request.purpose,
          expected_result: request.expected_result,
          owner: request.owner,
          client_name: request.client_name,
          command_preview: summary,
          started_at_ms: now,
          expect_summary: 'root@rk3576:.*#',
        });

        const timeoutHandle = setTimeout(() => {
          if (!this.pendingApprovals.has(approvalId)) return;
          this.pendingApprovals.delete(approvalId);
          snap.active_executions = snap.active_executions.filter(ex => ex.exec_id !== `exec_${approvalId}`);
          this.emitApproval({ approval_id: approvalId, resolved: true, decision: 'timeout', port: snap.port });
          this.emitInventory();
        }, timeoutMs);
        unrefTimer(timeoutHandle);

        this.pendingApprovals.set(approvalId, { request, timeoutHandle });
        this.emitInventory();
        this.emitApproval(request);
        return clone(request) as unknown as T;
      }

      default:
        throw makeError('INVALID_PARAMS', `Unsupported mock IPC op: ${op}`, false, { field: 'op', reason: op });
    }
  }

  private simulateDirectInput(snap: PortSnapshot, text: string): string {
    // The mock shell replies to complete commands, not individual IPC writes.
    const parts = text.split(/\r\n?|\n/);
    let line = this.directLines.get(snap) ?? '';
    let reply = '';
    for (let i = 0; i < parts.length; i++) {
      line = nextDirectLine(line, parts[i]);
      if (i < parts.length - 1) {
        reply += line + '\r\n' + this.simulateBoardReply(snap, line);
        line = '';
      }
    }
    this.directLines.set(snap, line);
    return reply;
  }

  private simulateBoardReply(snap: PortSnapshot, cmd: string): string {
    const trimmed = cmd.trim();
    if (!trimmed) {
      if (snap.port === 'COM6') return 'root@rk3576:~# \r\n';
      if (snap.port === 'COM9') return 'esp32s3> \r\n';
      return '> \r\n';
    }
    if (trimmed === 'uname -a') {
      return 'Linux rk3576-evb 6.1.75 #1 SMP PREEMPT aarch64 GNU/Linux\r\nroot@rk3576:~# \r\n';
    }
    if (trimmed.startsWith('dmesg')) {
      return '\x1b[31m[   12.445] ERROR: i2c_xfer timeout (-110)\x1b[0m\r\n[   14.210] rk-pcie: Gen3 x2 link up\r\nroot@rk3576:~# \r\n';
    }
    if (trimmed === 'help') {
      return 'Available mock commands: uname -a, dmesg, free -h, heap_info, plot\r\n';
    }
    if (trimmed === 'plot') {
      const temp = (44 + Math.random() * 6).toFixed(1);
      const cpu = (18 + Math.random() * 25).toFixed(1);
      return `PLOT:temp=${temp},cpu=${cpu},vcore=0.92\r\n`;
    }
    return `[${snap.profile_alias ?? snap.port}] ok: ${trimmed}\r\n`;
  }

  private buildIncidentBundle(
    snap: PortSnapshot,
    label: string,
    note: string,
    severity: 'info' | 'warn' | 'error',
    now: number,
  ): IncidentBundle {
    const id = `inc_${now.toString(36)}_${snap.port.toLowerCase()}`;
    const uri = `serialduo://incidents/${id}`;
    const recent = (this.history.get(snap.port) ?? []).slice(-30);
    const lines = recent
      .map(item => `- [${new Date(item.ts_ms).toISOString()}] (${item.kind}${item.client_name ? ` · ${item.client_name}` : ''}) ${item.text}`)
      .join('\n');
    const markdown = [
      `# Incident Report: ${label}`,
      '',
      `- **URI**: \`${uri}\``,
      `- **Port**: \`${snap.port}\` (${snap.profile_alias ?? 'Unnamed'})`,
      `- **Config**: \`${snap.config.baudrate} ${snap.config.bytesize}${snap.config.parity}${snap.config.stopbits} ${snap.config.flow_control}\``,
      `- **Boot**: #${snap.boot_id} | **Severity**: \`${severity}\``,
      note ? `- **Note**: ${note}` : '',
      '',
      '## Recent Timeline',
      lines || '_No events recorded._',
    ]
      .filter(Boolean)
      .join('\n');

    const bundle: IncidentBundle = {
      incident_id: id,
      uri,
      port: snap.port,
      profile_alias: snap.profile_alias ?? null,
      created_at_ms: now,
      label,
      note: note || undefined,
      severity,
      markdown,
      related_captures: [],
    };
    this.incidents.set(id, bundle);
    return bundle;
  }

  private executeSearchHistory(args: SearchHistoryArgs): SearchHistoryResponse {
    if (!args.port) {
      throw makeError('INVALID_PARAMS', 'Missing port in search_history', false, { field: 'port' });
    }
    const port = this.resolvePortName(args.port);
    const all = this.history.get(port) ?? [];
    const kinds = args.kinds && args.kinds.length > 0 ? args.kinds : ['rx'];
    const allowAllKinds = kinds.includes('all');
    const kindSet = new Set<string>(kinds);
    const limit = Math.min(Math.max(args.limit ?? 100, 1), 500);
    const stripAnsi = args.strip_ansi !== false;

    const parseTime = (v?: string | number | null): number | null => {
      if (v == null || v === '') return null;
      if (typeof v === 'number') return Number.isFinite(v) ? v : null;
      const parsed = Date.parse(v);
      return Number.isNaN(parsed) ? null : parsed;
    };

    const afterMs = parseTime(args.after);
    const beforeTimeMs = parseTime(args.before_time);

    let beforeSeq = Number.POSITIVE_INFINITY;
    if (args.before) {
      if (!args.before.startsWith('v2:')) {
        throw makeError('INVALID_CURSOR', 'Cursor must start with v2:', false, { port, cursor: args.before });
      }
      try {
        const decoded = JSON.parse(fromUrlSafeBase64(args.before.slice(3))) as { seq?: number };
        if (typeof decoded.seq !== 'number') {
          throw new Error('missing seq');
        }
        beforeSeq = decoded.seq;
      } catch {
        throw makeError('INVALID_CURSOR', 'Malformed v2 cursor token', false, { port, cursor: args.before });
      }
    }

    let matcher: ((text: string) => boolean) | null = null;
    if (args.keyword) {
      if (args.regex) {
        try {
          const re = new RegExp(args.keyword, args.sensitive ? '' : 'i');
          matcher = text => re.test(text);
        } catch (err) {
          throw makeError('INVALID_PARAMS', `Invalid regex: ${String(err)}`, false, { field: 'keyword', reason: 'invalid_regex' });
        }
      } else {
        const needle = args.sensitive ? args.keyword : args.keyword.toLowerCase();
        matcher = text => (args.sensitive ? text : text.toLowerCase()).includes(needle);
      }
    }

    const matched: SearchHistoryLine[] = [];
    for (let i = all.length - 1; i >= 0; i--) {
      const entry = all[i];
      if (entry.seq >= beforeSeq) continue;
      if (!allowAllKinds && !kindSet.has(entry.kind)) continue;
      if (args.boot_id != null && entry.boot_id !== args.boot_id) continue;
      if (args.source && !(entry.source === args.source || entry.source?.startsWith(args.source))) continue;
      if (afterMs != null && entry.ts_ms < afterMs) continue;
      if (beforeTimeMs != null && entry.ts_ms > beforeTimeMs) continue;

      const text = stripAnsi ? stripAnsiText(entry.text) : entry.text;
      if (matcher && !matcher(text)) continue;

      matched.push({
        seq: entry.seq,
        boot_id: entry.boot_id,
        time: new Date(entry.ts_ms).toISOString(),
        ts_ms: entry.ts_ms,
        kind: entry.kind,
        source: entry.source,
        client_name: entry.client_name ?? null,
        text,
        soft_wrapped: false,
        meta: entry.meta ?? null,
      });
      if (matched.length > limit) break;
    }

    const truncated = matched.length > limit;
    const page = (truncated ? matched.slice(0, limit) : matched).reverse();
    const oldest = page[0];
    const nextCursor =
      truncated && oldest
        ? `v2:${toUrlSafeBase64(JSON.stringify({ s: 1, o: 0, i: 0, seq: oldest.seq }))}`
        : null;

    return {
      port,
      lines: page,
      before: nextCursor,
      incomplete: false,
      truncated,
    };
  }
}

export const mockDaemon = new MockDaemon();
