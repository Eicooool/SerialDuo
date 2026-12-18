import { invoke } from '@tauri-apps/api/core';

export interface PortConfig {
  baudrate: number;
  bytesize: number;
  parity: string;
  stopbits: number;
  flow_control: 'none' | 'rtscts' | 'xonxoff';
  dtr: boolean;
  rts: boolean;
}

export interface Preferences {
  language: 'zh-CN' | 'en';
  theme: 'light' | 'dark' | 'system';
  pins: string[];
  top: string[];
  baud: Record<string, number>;
  aliases: Record<string, string>;
  configs: Record<string, PortConfig>;
  defaults: PortConfig;
  encoding: 'utf-8' | 'gb18030' | 'latin-1';
  directory: string;
  log_capacity_mib: number;
  tray: boolean;
  reconnect: boolean;
  font_size: number;
  error_words: string[];
  warning_words: string[];
  presets: string[];
}

export interface Device {
  port: string;
  description?: string;
  hwid?: string;
}

export interface Client {
  id: string;
  address: string;
}

export interface Snapshot {
  port: string;
  config: PortConfig;
  connected: boolean;
  error: string | null;
  cursor_start: string;
  cursor_end: string;
  active_executions: number;
  pending_writes: number;
  write_in_progress: boolean;
  write_sequence: number;
  write_lock: string | null;
  telnet: string | null;
  terminal_clients: number;
  clients: Client[];
  journal_dropped_events: number;
  journal_error: string | null;
}

export interface Inventory {
  available: Device[];
  open: Snapshot[];
  instance_id: string;
  log_directory: string;
  default_log_directory: string;
  log_capacity_mib: number;
  version: string;
  version_warning?: string;
  mcp_clients: string[];
}

export function rpc<T>(op: string, args: Record<string, unknown> = {}) {
  return invoke<T>('rpc', { op, args });
}

export const settings = () => invoke<Preferences>('settings');
export const saveSettings = (prefs: Preferences) => invoke<void>('save_settings', { prefs });
export const service = (action: 'restart' | 'stop' | 'start') => invoke<void>('service', { action });
export const openLogs = () => invoke<void>('open_logs');
export const exportLog = (port: string, destination: string, encoding: string) =>
  invoke<void>('export_log', { port, destination, encoding });
export const epoch = (item?: Snapshot) => item?.cursor_end.split(':')[0];

