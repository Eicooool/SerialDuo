import { useCallback, useEffect, useRef, useState } from 'react';
import {
  epoch, rpc, saveSettings, service, settings,
  type Device, type Inventory, type PortConfig, type Preferences, type Snapshot,
} from '../bridge';
import { reconnectPlan, type Owned } from './reconnect';
import { textFor, type Text } from './i18n';

type Edit = (prefs: Preferences) => Preferences;

export function useHub(notify: (message: string) => void) {
  const [inventory, setInventory] = useState<Inventory>();
  const [prefs, setPrefs] = useState<Preferences>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState<string[]>([]);
  const current = useRef<Preferences | undefined>(undefined);
  const saves = useRef(Promise.resolve());
  const owned = useRef(new Map<string, Owned>());
  const instance = useRef('');
  const revision = useRef(0);
  const scanning = useRef(false);
  const mutating = useRef(false);
  const queued = useRef(false);
  const t = useCallback<Text>((zh, en) => textFor(current.current?.language)(zh, en), []);

  const showRetries = useCallback(() => {
    setRetrying([...owned.current].filter(([, info]) => info.retryAt !== undefined).map(([name]) => name));
  }, []);

  // Serialize the independent port, dialog and preset edits against the last successful save.
  const persist = useCallback((edit: Edit) => {
    const operation = saves.current.then(async () => {
      if (!current.current) throw new Error(t('尚未读取串口配置', 'Port settings have not loaded yet.'));
      const next = edit(current.current);
      await saveSettings(next);
      current.current = next;
      setPrefs(next);
      if (!next.reconnect) {
        for (const [name, info] of owned.current) if (info.retryAt !== undefined) owned.current.delete(name);
        showRetries();
      }
    });
    saves.current = operation.catch(() => {});
    return operation;
  }, [showRetries, t]);

  const openPort = useCallback(async (device: Device, config: PortConfig) => {
    const { port, hwid } = device;
    const opened = await rpc<Snapshot & { created: boolean }>('open_port', { port, hwid: hwid || undefined, config });
    if (opened.created) owned.current.set(port, { epoch: epoch(opened)!, config, hwid });
    else owned.current.delete(port);
    setInventory(data => data && { ...data, open: [...data.open.filter(p => p.port !== port), opened] });
    showRetries();
    await persist(p => ({
      ...p, baud: { ...p.baud, [port]: config.baudrate }, configs: { ...p.configs, [port]: config },
    })).catch(reason => notify(t('串口已连接，配置保存失败。', 'Connected, but could not save port settings. ') + reason));
  }, [notify, persist, showRetries, t]);

  const scan = useCallback(async function scan() {
    if (mutating.current || scanning.current) {
      queued.current = true;
      return;
    }
    scanning.current = true;
    const token = revision.current;
    try {
      const data = await rpc<Inventory>('list_ports');
      if (revision.current !== token) return;
      if (instance.current !== data.instance_id) {
        owned.current.clear();
        instance.current = data.instance_id;
        if (data.version_warning) notify(data.version_warning);
      }
      const sessions = owned.current;
      for (const [port, info] of sessions) {
        const item = data.open.find(p => p.port === port);
        const device = data.available.find(p => p.port === port);
        const plan = reconnectPlan(info, item, device, !!current.current?.reconnect);
        if (plan === 'retry') info.retryAt ??= 0;
        if (plan === 'forget' || plan === 'changed') sessions.delete(port);
        if (plan === 'changed') notify(port + t(' 硬件标识已变化，已取消自动重连。', ' hardware ID changed. Auto-reconnect canceled.'));
      }
      for (const item of data.open) {
        if (item.connected || item.terminal_clients || item.pending_writes || item.write_in_progress || item.active_executions) continue;
        try {
          await rpc('close_port', { port: item.port, expected_epoch: epoch(item) });
          data.open = data.open.filter(p => p !== item);
        } catch { /* A newer session or outstanding write will be visible on the next scan. */ }
        if (revision.current !== token) return;
      }
      setInventory(data);
      setError('');
      showRetries();
      for (const [port, info] of sessions) {
        if (!current.current?.reconnect || info.retryAt === undefined || info.retryAt > Date.now()) continue;
        const device = data.available.find(p => p.port === port);
        if (!device || data.open.some(p => p.port === port)) continue;
        mutating.current = true;
        setBusy(true);
        try {
          await openPort(device, info.config);
          queued.current = true;
        } catch (reason) {
          info.retryAt = Date.now() + 4000;
          notify(port + t(' 自动重连失败。', ' could not reconnect. ') + reason);
        } finally {
          mutating.current = false;
          setBusy(false);
        }
        break;
      }
    } catch (reason) {
      if (token === revision.current) {
        setInventory(undefined);
        setError(String(reason));
      }
    } finally {
      scanning.current = false;
      if (queued.current && !mutating.current) {
        queued.current = false;
        void scan();
      }
    }
  }, [notify, openPort, showRetries, t]);

  useEffect(() => {
    let mounted = true;
    settings().then(p => {
      if (!mounted) return;
      current.current = p;
      setPrefs(p);
      void perform(() => service('start'));
    }).catch(reason => setError('无法读取串口设置。 Failed to load settings. ' + reason));
    const timer = setInterval(() => { if (current.current) void scan(); }, 1000);
    return () => { mounted = false; clearInterval(timer); };
  }, [scan]);

  async function perform(action: () => Promise<unknown>, exitOnSuccess = false) {
    if (mutating.current) return;
    revision.current++;
    mutating.current = true;
    setBusy(true);
    try {
      await action();
      if (exitOnSuccess) return;
    } catch (reason) {
      notify(t('操作未完成。', 'Operation failed. ') + reason);
    }
    mutating.current = false;
    setBusy(false);
    await scan();
  }

  function forget(port: string) {
    owned.current.delete(port);
    showRetries();
  }
  return {
    prefs, inventory, busy, error, retrying, scan, persist,
    idle: !!inventory && !busy && !inventory.open.length && !retrying.length,
    service: (action: 'start' | 'stop' | 'restart') => perform(() => service(action), action === 'stop'),
    connect: (device: Device, config: PortConfig) => perform(() => openPort(device, config)),
    disconnect: (item: Snapshot) => perform(async () => {
      await rpc('close_port', { port: item.port, expected_epoch: epoch(item) });
      setInventory(data => data && { ...data, open: data.open.filter(p => p.port !== item.port) });
      forget(item.port);
    }),
    cancelRetry: forget,
    manage: (item: Snapshot, op: 'disconnect_client' | 'lock_port' | 'unlock_port', target?: string) =>
      perform(() => rpc(op, {
        port: item.port, expected_epoch: epoch(item),
        ...(op === 'disconnect_client' ? { client_id: target } : { target }),
      })),
  };
}
