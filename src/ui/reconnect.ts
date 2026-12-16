import type { Device, PortConfig, Snapshot } from '../bridge';

export type Owned = { epoch: string; hwid?: string; config: PortConfig; retryAt?: number };

export function reconnectPlan(owner: Owned, session: Snapshot | undefined, device: Device | undefined, enabled: boolean) {
  if (session && !session.cursor_end.startsWith(owner.epoch + ':')) return 'forget';
  if (session?.connected) return 'connected';
  // A missing row alone may be another client's deliberate close.
  if (!enabled || (!session && owner.retryAt === undefined)) return 'forget';
  if (device && owner.hwid && owner.hwid !== device.hwid) return 'changed';
  return 'retry';
}
