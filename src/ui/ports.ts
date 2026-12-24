import type { ActiveExecution, Device, DeviceProfile, PortSnapshot } from '../bridge';
import type { Text } from './i18n';

const NATURAL_TOKEN_RE = /(\d+|\D+)/g;
const SERIAL_RE = /(?:^|\s)SER=\S+/;

/**
 * Natural port sorting compatible with both Windows (`COM1`, `COM2`, `COM10`)
 * and POSIX (`/dev/ttyUSB0`, `/dev/ttyUSB10`, `/dev/ttyACM0`, `/dev/cu.usbserial-1410`).
 */
export function comparePortNames(a: string, b: string): number {
  if (a === b) return 0;
  const tokensA = a.match(NATURAL_TOKEN_RE) ?? [a];
  const tokensB = b.match(NATURAL_TOKEN_RE) ?? [b];
  const len = Math.min(tokensA.length, tokensB.length);

  for (let i = 0; i < len; i++) {
    const ta = tokensA[i];
    const tb = tokensB[i];
    if (ta === tb) continue;

    const numA = /^\d+$/.test(ta);
    const numB = /^\d+$/.test(tb);
    if (numA && numB) {
      const diff = Number(ta) - Number(tb);
      if (diff !== 0) return diff;
      if (ta.length !== tb.length) return ta.length - tb.length;
      continue;
    }

    const cmp = ta.toLowerCase().localeCompare(tb.toLowerCase());
    if (cmp !== 0) return cmp;
  }

  if (tokensA.length !== tokensB.length) return tokensA.length - tokensB.length;
  return a.localeCompare(b);
}

export interface OrderedPortsOptions {
  pinned?: Iterable<string>;
  offlineWithLogs?: Iterable<string>;
  showOfflineWithLogs?: boolean;
}

/**
 * Single `pinned` ordering [R-02]:
 * - Pinned ports appear first (preserving order and surviving offline state).
 * - Remaining active ports (plus optional offline ports with logs when toggled on)
 *   are deduplicated and naturally sorted via `comparePortNames`.
 */
export function orderedPorts(
  names: Iterable<string>,
  options?: OrderedPortsOptions | Iterable<string>,
): string[] {
  let pinnedIter: Iterable<string> = [];
  let offlineIter: Iterable<string> = [];
  let showOffline = false;

  if (options) {
    if (Symbol.iterator in options) {
      pinnedIter = options;
    } else {
      pinnedIter = options.pinned ?? [];
      offlineIter = options.offlineWithLogs ?? [];
      showOffline = Boolean(options.showOfflineWithLogs);
    }
  }

  const pinnedList: string[] = [];
  const pinnedSet = new Set<string>();
  for (const port of pinnedIter) {
    if (port && !pinnedSet.has(port)) {
      pinnedSet.add(port);
      pinnedList.push(port);
    }
  }

  const restSet = new Set<string>();
  for (const port of names) {
    if (port && !pinnedSet.has(port)) restSet.add(port);
  }
  if (showOffline) {
    for (const port of offlineIter) {
      if (port && !pinnedSet.has(port)) restSet.add(port);
    }
  }

  const restSorted = [...restSet].sort(comparePortNames);
  return [...pinnedList, ...restSorted];
}

/**
 * Helper for the sidebar "Show offline ports with logs" toggle [R-02].
 * Returns logged ports that are neither currently connected/available nor already pinned.
 */
export function offlinePortsWithLogs(
  available: Iterable<Pick<Device, 'port'> | string>,
  open: Iterable<Pick<PortSnapshot, 'port'> | string>,
  loggedPorts: Iterable<string>,
  pinned: Iterable<string> = [],
): string[] {
  const active = new Set<string>();
  for (const item of available) active.add(typeof item === 'string' ? item : item.port);
  for (const item of open) active.add(typeof item === 'string' ? item : item.port);
  for (const p of pinned) active.add(p);

  const result = new Set<string>();
  for (const port of loggedPorts) {
    if (port && !active.has(port)) result.add(port);
  }
  return [...result].sort(comparePortNames);
}

export function extractVidPid(hwid?: string | null): string | null {
  if (!hwid) return null;
  const match = /VID:PID=([0-9A-Fa-f]{4}:[0-9A-Fa-f]{4})/.exec(hwid);
  return match ? match[1].toUpperCase() : null;
}

export function profileMatch(port: string, hwid?: string | null, usbLocation?: string | null): DeviceProfile['match'] {
  return {
    hwid_exact: hwid && SERIAL_RE.test(hwid) ? hwid : null,
    usb_location: usbLocation?.trim() || null,
    vid_pid: extractVidPid(hwid),
    port_fallback: port,
  };
}

export function resolveDeviceProfile(
  port: string,
  hwid: string | null | undefined,
  profiles: Iterable<DeviceProfile>,
  usbLocation?: string | null,
  devices: readonly Device[] = [],
): DeviceProfile | null {
  const list: DeviceProfile[] = Array.isArray(profiles) ? profiles : [...profiles];
  const match = profileMatch(port, hwid, usbLocation);
  const preferred = (candidates: DeviceProfile[], shared: boolean) => {
    // Sibling UARTs can share all hardware keys, and older versions overwrote last_seen_port.
    const bound = candidates.find(p => p.match.port_fallback === port);
    if (bound) return bound;
    const eligible = shared ? candidates.filter(p => !p.match.port_fallback) : candidates;
    return eligible.length === 1 ? eligible[0] : eligible.find(p => p.last_seen_port === port);
  };
  if (match.hwid_exact) {
    const exact = preferred(
      list.filter(p => p.match.hwid_exact === match.hwid_exact),
      devices.some(d => d.port !== port && d.hwid === match.hwid_exact),
    );
    if (exact) return exact;
  }
  const compatible = list.filter(p => {
    const exact = p.match.hwid_exact;
    return !exact || !SERIAL_RE.test(exact) || exact === match.hwid_exact ||
      (!match.hwid_exact && !devices.some(d => d.hwid === exact));
  });
  if (match.usb_location) {
    const byLoc = preferred(
      compatible.filter(p => p.match.usb_location === match.usb_location),
      devices.some(d => d.port !== port && d.usb_location?.trim() === match.usb_location),
    );
    if (byLoc) return byLoc;
  }
  if (match.vid_pid) {
    const family = compatible.filter(p => {
      const location = p.match.usb_location;
      return p.match.vid_pid === match.vid_pid && (!location || location === match.usb_location ||
        (!match.usb_location && !devices.some(d => d.usb_location?.trim() === location)));
    });
    const shared = family.some(({ match: m }) => !m.hwid_exact && !m.usb_location && !m.port_fallback) ||
      devices.some(d => d.port !== port && extractVidPid(d.hwid) === match.vid_pid);
    const byModel = preferred(family, shared);
    if (byModel) return byModel;
  }

  return list.find(p => portOnlyMatch(p)?.toLowerCase() === port.toLowerCase()) ?? null;
}

function portOnlyMatch({ match }: DeviceProfile) {
  return !match.hwid_exact && !match.usb_location && !match.vid_pid ? match.port_fallback : null;
}

export function profilesByPort(devices: Device[], profiles: Iterable<DeviceProfile>): Map<string, DeviceProfile> {
  const list = [...profiles];
  const result = new Map<string, DeviceProfile>();
  for (const dev of devices) {
    const profile = resolveDeviceProfile(dev.port, dev.hwid, list, dev.usb_location, devices);
    if (profile) result.set(dev.port, profile);
  }
  for (const profile of list) {
    const port = portOnlyMatch(profile);
    if (port && !result.has(port)) result.set(port, profile);
  }
  return result;
}

export function profilesForSidebar(
  profiles: Iterable<DeviceProfile>,
  portProfiles: ReadonlyMap<string, DeviceProfile>,
  devices: ReadonlyMap<string, Device>,
): Map<string, DeviceProfile> {
  const active = new Map<string, string | null>();
  for (const [port, profile] of portProfiles) {
    // An unbound template can supply settings to multiple ports but has only one pin.
    if (!active.has(profile.id)) active.set(profile.id, port);
    else active.set(profile.id, profile.pinned ? profile.last_seen_port : null);
  }
  const list = [...profiles];
  const bound = new Set(list.map(p => p.match.port_fallback));
  const result = new Map<string, DeviceProfile>();
  for (const profile of list) {
    const last = profile.last_seen_port;
    const port = active.has(profile.id) ? active.get(profile.id)
      : last && !bound.has(last) ? last : profile.match.port_fallback;
    if (port && (!devices.has(port) || portProfiles.get(port)?.id === profile.id)) result.set(port, profile);
  }
  return result;
}

export function portAlias(port: string, profile?: DeviceProfile | null, device?: Device, snapshot?: PortSnapshot): string {
  // Older daemons can report the same automatic profile on every sibling session.
  const sessionAlias = !device || snapshot?.profile_id !== device.profile?.id ? snapshot?.profile_alias : '';
  const alias = profile?.alias || sessionAlias;
  return alias && alias !== port && alias !== profile?.match.port_fallback ? alias : '';
}

export function searchTarget(visible: string[], query: string, current: string): string | undefined {
  const needle = query.trim();
  if (!needle && visible.includes(current)) return current;
  const exact = visible.find(port => port.toLowerCase() === needle.toLowerCase());
  return exact ?? visible[0];
}

/**
 * Formats byte counts using IEC binary units (`B / KiB / MiB / GiB`) [F16].
 */
export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.floor(safe)} B`;
  const kib = safe / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(1)} MiB`;
  const gib = mib / 1024;
  return `${gib.toFixed(2)} GiB`;
}

export type DisconnectCheckSnapshot = Partial<
  Pick<
    PortSnapshot,
    'terminal_clients' | 'pending_writes' | 'write_in_progress' | 'write_lock' | 'suspended'
  >
> & {
  active_executions?: ActiveExecution[] | number;
};

export function disconnectReason(item: DisconnectCheckSnapshot, t: Text): string {
  if (item.terminal_clients && item.terminal_clients > 0) {
    return t(
      '仍有 Telnet / Raw TCP 客户端连接，请先在权限与连接管理中断开或选择强制断开。',
      'External Telnet / Raw TCP clients are still attached. Disconnect them in Permissions or force close.',
    );
  }
  const activeExecCount = Array.isArray(item.active_executions)
    ? item.active_executions.length
    : Number(item.active_executions ?? 0);
  if (activeExecCount > 0) {
    return t(
      '有 AI 或外部指令正在执行，请等待执行结束或先中止执行。',
      'An AI or external command is currently executing. Wait for it to finish or abort it first.',
    );
  }
  if (item.write_in_progress || (item.pending_writes && item.pending_writes > 0)) {
    return t('请等待串口待发写入完成。', 'Wait for pending serial writes to finish.');
  }
  if (item.write_lock && item.write_lock !== 'gui') {
    return t(
      '其他客户端正在独占写入，请先在权限菜单中解除独占或抢占。',
      'Another client holds the exclusive write lock. Release or take it over in Permissions first.',
    );
  }
  return '';
}
