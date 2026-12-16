import type { Preferences, Snapshot } from '../bridge';
import type { Text } from './i18n';

export function orderedPorts(names: string[], prefs?: Pick<Preferences, 'top' | 'pins'>) {
  const top = new Set(prefs?.top);
  const rest = new Set([...names, ...(prefs?.pins ?? [])]);
  return [...top, ...[...rest].filter(name => !top.has(name))
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))];
}

export function searchTarget(visible: string[], query: string, current: string) {
  const exact = query.trim().toUpperCase();
  if (!exact && visible.includes(current)) return current;
  return visible.includes(exact) ? exact : visible[0];
}

export function disconnectReason(item: Snapshot, t: Text) {
  if (item.terminal_clients) return t('仍有 Telnet 客户端连接，请先在连接管理中断开。', 'Disconnect the Telnet clients in Connections first.');
  if (item.active_executions) return t('有指令正在执行，请等待执行结束。', 'Wait for the running command to finish.');
  if (item.write_in_progress || item.pending_writes) return t('请等待串口写入完成。', 'Wait for pending writes to finish.');
  if (item.write_lock && item.write_lock !== 'gui')
    return t('其他客户端正在独占写入，请先在连接管理中解除独占。', 'Release the other client’s write lock in Connections first.');
  return '';
}
