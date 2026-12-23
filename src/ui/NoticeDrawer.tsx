import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Info,
  Power,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { copyText } from '../bridge';
import { hubStore, runHubAction, useHubStore } from '../store/hubStore';
import { layoutStore, useLayoutStore } from '../store/layoutStore';
import { noticeStore, useNoticeStore, type NoticeItem, type NoticeLevel } from '../store/noticeStore';
import { formatError } from './errors';
import { useText } from './i18n';

function formatClock(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function LevelIcon({ level }: { level: NoticeLevel }) {
  if (level === 'error') return <XCircle size={16} aria-hidden="true" className="notice-ico error" />;
  if (level === 'warn') return <AlertTriangle size={16} aria-hidden="true" className="notice-ico warn" />;
  if (level === 'success') return <CheckCircle2 size={16} aria-hidden="true" className="notice-ico success" />;
  return <Info size={16} aria-hidden="true" className="notice-ico info" />;
}

function serializeNotice(item: NoticeItem): string {
  return [
    item.code ? `[${item.code}] ${item.title}` : item.title,
    item.port ? `Port: ${item.port}` : '',
    item.detail ?? '',
    item.raw && item.raw !== item.detail ? `Raw: ${item.raw}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Top-Layer toast stack [F10]:
 * - Uses native `popover="manual"` when supported so toasts stay above native `<dialog>` backdrops.
 * - Text is selectable (`user-select: text`), NO whole-box click-to-dismiss.
 * - Hover pauses auto-dismiss; explicit Copy and Close buttons provided.
 */
export function NoticeToasts() {
  const t = useText();
  const toasts = useNoticeStore(s => s.toasts);
  const drawerOpen = useLayoutStore(s => s.noticeDrawerOpen);
  const visible = toasts.length > 0 && !drawerOpen;
  const hostRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = hostRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!el || typeof el.showPopover !== 'function' || typeof el.hidePopover !== 'function') return;
    if (visible) {
      try {
        // Re-promote to the top of the Top Layer even if a <dialog> opened previously
        if (el.matches(':popover-open')) el.hidePopover();
        el.showPopover();
      } catch {
        // Fallback to CSS fixed z-index
      }
    } else {
      try {
        if (el.matches(':popover-open')) el.hidePopover();
      } catch {
        // Ignore if already closed
      }
    }
  }, [visible]);

  if (!visible) {
    return <div ref={hostRef} popover="manual" className="hub-toast-layer" aria-live="polite" />;
  }

  return (
    <div
      ref={hostRef}
      popover="manual"
      className="hub-toast-layer"
      role="region"
      aria-label={t('系统通知', 'Notifications')}
      aria-live="polite"
    >
      {toasts.slice(0, 3).map(item => (
        <div
          key={item.id}
          className="hub-toast"
          data-level={item.level}
          onMouseEnter={() => noticeStore.pauseToast(item.id)}
          onMouseLeave={() => noticeStore.resumeToast(item.id)}
        >
          <LevelIcon level={item.level} />
          <div className="hub-toast-body">
            <div className="hub-toast-title">
              <strong>{item.title}</strong>
              {item.count > 1 && <span className="notice-count">×{item.count}</span>}
            </div>
            {item.detail && <p className="hub-toast-detail">{item.detail}</p>}
          </div>
          <div className="hub-toast-actions">
            <button
              type="button"
              className="icon-button"
              aria-label={t('复制通知内容', 'Copy notification')}
              title={t('复制', 'Copy')}
              onClick={() => void copyText(serializeNotice(item))}
            >
              <Copy size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={t('关闭通知', 'Dismiss notification')}
              title={t('关闭', 'Close')}
              onClick={() => noticeStore.dismissToast(item.id)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Persistent slide-over Notification & Diagnostics Drawer [F9 / F10].
 */
export function NoticeDrawer() {
  const t = useText();
  const open = useLayoutStore(s => s.noticeDrawerOpen);
  const { items, mutedUntil } = useNoticeStore();
  const serviceOnline = useHubStore(s => s.serviceOnline);
  const serviceBusy = useHubStore(s => s.serviceBusy);
  const serviceError = useHubStore(s => s.serviceError);

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    noticeStore.markAllRead();
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      if (prev?.isConnected) prev.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;

  const formattedServiceErr = serviceError ? formatError(serviceError, t) : null;

  function toggleExpand(id: string) {
    setExpandedIds(prev => ({ ...prev, [id]: !prev[id] }));
  }

  return (
    <div
      className="notice-drawer-backdrop"
      onPointerDown={e => {
        if (e.target === e.currentTarget) layoutStore.setNoticeDrawerOpen(false);
      }}
    >
      <aside
        ref={panelRef}
        className="notice-drawer"
        role="dialog"
        aria-label={t('通知与诊断记录', 'Notifications & Diagnostics')}
        tabIndex={-1}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            layoutStore.setNoticeDrawerOpen(false);
          }
        }}
      >
        <header className="notice-drawer-header">
          <div className="notice-drawer-title">
            <Bell size={17} aria-hidden="true" />
            <strong>{t('通知与诊断记录', 'Notifications & Diagnostics')}</strong>
            <span className="notice-total">{items.length}</span>
          </div>
          <div className="notice-drawer-head-ops">
            {items.length > 0 && (
              <button
                type="button"
                className="notice-clear-btn"
                onClick={() => noticeStore.clearHistory()}
              >
                <Trash2 size={14} aria-hidden="true" />
                {t('清空', 'Clear all')}
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              aria-label={t('关闭通知抽屉', 'Close notification drawer')}
              onClick={() => layoutStore.setNoticeDrawerOpen(false)}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        <label className="toggle-row notice-mute">
          <span>
            {mutedUntil
              ? t(`免打扰至 ${formatClock(mutedUntil)}`, `Muted until ${formatClock(mutedUntil)}`)
              : t('免打扰 15 分钟', 'Mute for 15 minutes')}
            <small>{t('暂停弹出通知，继续记录', 'Keep recording without pop-ups')}</small>
          </span>
          <input
            type="checkbox"
            checked={Boolean(mutedUntil)}
            onChange={e => noticeStore.muteFor(e.target.checked ? 15 * 60_000 : 0)}
          />
        </label>

        {!serviceOnline && (
          <div className="notice-service-banner" data-level="error">
            <div className="notice-service-banner-head">
              <XCircle size={16} aria-hidden="true" />
              <strong>
                {formattedServiceErr?.title ?? t('后台服务未运行', 'Background service is offline')}
              </strong>
            </div>
            <p>
              {formattedServiceErr?.detail ??
                t('无法连接到 SerialDuo 共享守护进程，点击下方按钮启动后台。', 'Cannot reach the SerialDuo background service.')}
            </p>
            {formattedServiceErr?.raw && (
              <pre className="notice-raw-pre">{formattedServiceErr.raw}</pre>
            )}
            <div className="notice-service-banner-ops">
              <button
                type="button"
                className="pop-btn accent"
                disabled={serviceBusy}
                onClick={() => runHubAction(hubStore.serviceAction('start'))}
              >
                <Power size={14} aria-hidden="true" />
                {serviceBusy ? t('正在启动...', 'Starting...') : t('启动后台服务', 'Start service')}
              </button>
            </div>
          </div>
        )}

        <div className="notice-drawer-list">
          {items.length === 0 ? (
            <div className="notice-empty">
              <Bell size={28} aria-hidden="true" />
              <p>{t('暂无通知或错误记录', 'No notifications or errors yet')}</p>
            </div>
          ) : (
            items.map(item => {
              const hasRaw = Boolean(item.raw && item.raw !== item.detail);
              const expanded = Boolean(expandedIds[item.id]);
              return (
                <article key={item.id} className="notice-card" data-level={item.level}>
                  <div className="notice-card-top">
                    <LevelIcon level={item.level} />
                    <div className="notice-card-meta">
                      <strong>{item.title}</strong>
                      <div className="notice-card-tags">
                        <time>{formatClock(item.last_ts_ms)}</time>
                        {item.port && <span className="notice-tag">{item.port}</span>}
                        {item.code && <code className="notice-code">{item.code}</code>}
                        {item.count > 1 && <span className="notice-count">×{item.count}</span>}
                      </div>
                    </div>
                    <div className="notice-card-ops">
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t('复制此条记录', 'Copy entry')}
                        title={t('复制', 'Copy')}
                        onClick={() => void copyText(serializeNotice(item))}
                      >
                        <Copy size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t('删除此条记录', 'Remove entry')}
                        title={t('删除', 'Remove')}
                        onClick={() => noticeStore.remove(item.id)}
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  {item.detail && <p className="notice-card-detail">{item.detail}</p>}
                  {hasRaw && (
                    <div className="notice-raw-wrap">
                      <button
                        type="button"
                        className="notice-raw-toggle"
                        aria-expanded={expanded}
                        onClick={() => toggleExpand(item.id)}
                      >
                        {expanded ? (
                          <ChevronDown size={13} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={13} aria-hidden="true" />
                        )}
                        {t('原始诊断详情', 'Raw diagnostic details')}
                      </button>
                      {expanded && <pre className="notice-raw-pre">{item.raw}</pre>}
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
