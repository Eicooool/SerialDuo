import { useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, X, type LucideIcon } from 'lucide-react';
import { useText } from './i18n';

type Editor = HTMLInputElement | HTMLTextAreaElement;

export interface MenuProps {
  x?: number;
  y?: number;
  anchor?: HTMLElement;
  editor?: Editor;
  above?: boolean;
  width?: number;
  className?: string;
  role?: 'menu' | 'dialog';
  ariaLabel?: string;
  onClose: () => void;
  children: ReactNode;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function Popup({
  x = 0,
  y = 0,
  anchor,
  editor,
  above,
  width = 218,
  className,
  role = 'menu',
  ariaLabel,
  onClose,
  children,
}: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const trigger = anchor ?? prev;
    let dismissedByOutsidePointer = false;

    const choices = () =>
      Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)'));

    function place() {
      if (!menu) return;
      const rect = anchor?.getBoundingClientRect();
      const effectiveWidth = Math.min(width, Math.max(160, window.innerWidth - 12));
      menu.style.width = `${effectiveWidth}px`;
      let left = rect ? (above ? rect.right - effectiveWidth : rect.left) : x;
      if (rect && left + effectiveWidth > window.innerWidth - 6) {
        left = rect.right - effectiveWidth;
      }
      const height = menu.offsetHeight;
      let top = rect ? (above ? rect.top - height - 5 : rect.bottom + 5) : y;
      if (rect && !above && top + height > window.innerHeight - 6 && rect.top - height - 5 >= 6) {
        top = rect.top - height - 5;
      }
      menu.style.left = `${Math.max(6, Math.min(left, window.innerWidth - effectiveWidth - 6))}px`;
      menu.style.top = `${Math.max(6, Math.min(top, window.innerHeight - height - 6))}px`;
    }

    function dismiss(e: Event) {
      if (!menu) return;
      const target = e.target as Node | null;
      if (target && !menu.contains(target) && !anchor?.contains(target)) {
        dismissedByOutsidePointer = true;
        close.current();
      }
    }

    function key(e: KeyboardEvent) {
      if (!menu || e.isComposing || menu.querySelector('.hub-popup')) return;
      if (e.key === 'Escape') {
        dismissedByOutsidePointer = false;
        e.preventDefault();
        e.stopPropagation();
        close.current();
        return;
      }
      if (isEditableElement(e.target)) return;
      if (role !== 'menu') return;

      const list = choices();
      const index = list.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (list.length === 0) return;
        const next = e.key === 'ArrowDown' ? index + 1 : index < 1 ? list.length - 1 : index - 1;
        list[next % list.length]?.focus();
      } else if (e.key === 'Tab') {
        close.current();
        return;
      } else {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    }

    place();
    if (!editor) {
      const initial =
        menu.querySelector<HTMLElement>('[data-focus]') ??
        menu.querySelector<HTMLInputElement>('input:not([type="checkbox"]):not(:disabled)') ??
        menu;
      initial.focus({ preventScroll: true });
    }

    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('resize', place);
    if (anchor) window.addEventListener('scroll', place, true);

    return () => {
      const active = document.activeElement;
      const shouldRestore =
        !dismissedByOutsidePointer &&
        (!active || active === document.body || menu.contains(active));
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      if (shouldRestore && trigger?.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [x, y, anchor, editor, above, width, role]);

  const mountTarget =
    editor?.closest('.hub-popup,dialog') ?? anchor?.closest('.hub-popup,dialog') ?? document.body;

  return createPortal(
    <div
      ref={ref}
      role={role}
      aria-modal={role === 'dialog' ? 'false' : undefined}
      aria-label={ariaLabel}
      className={className ? `hub-popup ${className}` : 'hub-popup'}
      style={{ width }}
      tabIndex={-1}
      onMouseDown={e => {
        if (editor) e.preventDefault();
      }}
      onContextMenu={e => {
        if (isEditableElement(e.target) || window.getSelection()?.toString()) return;
        e.preventDefault();
      }}
    >
      {children}
    </div>,
    mountTarget,
  );
}

interface ItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: LucideIcon;
  shortcut?: string;
  checked?: boolean;
  danger?: boolean;
}

export function MenuItem({ icon: Icon, shortcut, checked, danger, children, ...attrs }: ItemProps) {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      data-danger={danger}
      {...attrs}
    >
      {Icon && <Icon size={17} aria-hidden="true" />}
      <span>{children}</span>
      {checked ? <Check size={17} aria-hidden="true" /> : shortcut && <kbd>{shortcut}</kbd>}
    </button>
  );
}

export function Logo() {
  return (
    <svg width="34" height="24" viewBox="0 0 34 24" aria-hidden="true">
      <path
        d="M3 20 13 4M12 20 22 4M21 20 31 4"
        stroke="#fa5a10"
        strokeWidth="3.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface DialogProps {
  title: string;
  onClose: () => void;
  settings?: boolean;
  className?: string;
  children: ReactNode;
}

export function useDialogFocus() {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    const field = dialog.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-focus]');
    (field ?? dialog).focus({ preventScroll: true });
    if (field && 'select' in field) field.select();
    return () => {
      const wasInside = dialog.contains(document.activeElement);
      if (dialog.open) dialog.close();
      if (
        prevFocus?.isConnected &&
        (wasInside || !document.activeElement || document.activeElement === document.body)
      ) {
        prevFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  return ref;
}

export function Dialog({ title, settings, className, onClose, children }: DialogProps) {
  const t = useText();
  const ref = useDialogFocus();
  const classes = ['hub-dialog', settings ? 'settings' : '', className ?? ''].filter(Boolean).join(' ');

  return createPortal(
    <dialog
      className={classes}
      ref={ref}
      aria-label={title}
      onCancel={e => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <header>
        {settings && <Logo />}
        <strong>{title}</strong>
        {settings && <small>SerialDuo</small>}
        <button
          type="button"
          aria-label={t('关闭', 'Close')}
          className="icon-button"
          onClick={onClose}
        >
          <X size={21} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>,
    document.body,
  );
}
