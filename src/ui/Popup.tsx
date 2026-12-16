import { useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, X, type LucideIcon } from 'lucide-react';
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager';
import { useText } from './i18n';

type Editor = HTMLInputElement | HTMLTextAreaElement;

interface MenuProps {
  x?: number;
  y?: number;
  anchor?: HTMLElement;
  editor?: Editor;
  above?: boolean;
  width?: number;
  onClose: () => void;
  children: ReactNode;
}

export function Popup({ x = 0, y = 0, anchor, editor, above, width = 218, onClose, children }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; });

  useLayoutEffect(() => {
    const menu = ref.current!;
    const prev = document.activeElement;
    const choices = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    function place() {
      const rect = anchor?.getBoundingClientRect();
      const left = rect ? (above ? rect.right - width : rect.left) : x;
      const top = rect ? (above ? rect.top - menu.offsetHeight - 5 : rect.bottom + 5) : y;
      menu.style.left = Math.max(6, Math.min(left, innerWidth - width - 6)) + 'px';
      menu.style.top = Math.max(6, Math.min(top, innerHeight - menu.offsetHeight - 6)) + 'px';
    }
    function dismiss(e: Event) {
      if (!menu.contains(e.target as Node) && !anchor?.contains(e.target as Node)) close.current();
    }
    function key(e: KeyboardEvent) {
      if (e.isComposing || menu.querySelector('.hub-popup')) return;
      const list = choices();
      const index = list.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'Escape') {
        close.current();
        if (prev instanceof HTMLElement) prev.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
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
    if (!editor) (menu.querySelector('input') ?? menu).focus({ preventScroll: true });
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('resize', place);
    if (anchor) window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [x, y, anchor, editor, above, width]);

  return createPortal(
    <div ref={ref} role="menu" className="hub-popup" style={{ width }}
      tabIndex={-1} onMouseDown={e => { if (editor) e.preventDefault(); }} onContextMenu={e => e.preventDefault()}>
      {children}
    </div>,
    editor?.closest('.hub-popup,dialog') ?? anchor?.closest('dialog') ?? document.body,
  );
}

interface ItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: LucideIcon;
  shortcut?: string;
  checked?: boolean;
  danger?: boolean;
}

export function MenuItem({ icon: Icon, shortcut, checked, danger, children, ...attrs }: ItemProps) {
  return <button type="button" role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
    aria-checked={checked} data-danger={danger} {...attrs}>
    {Icon && <Icon size={17} />}
    <span>{children}</span>
    {checked ? <Check size={17} /> : shortcut && <kbd>{shortcut}</kbd>}
  </button>;
}

export function EditMenu({ editor, x, y, onClose, notify }: {
  editor: Editor; x: number; y: number; onClose: () => void; notify: (message: string) => void;
}) {
  const t = useText();
  const start = editor.selectionStart ?? 0, end = editor.selectionEnd ?? 0;
  const value = editor.value;
  async function edit(action: 'copy' | 'cut' | 'paste' | 'all') {
    onClose();
    if (!editor.isConnected) return;
    editor.focus();
    if (action === 'all') return editor.select();
    try {
      if (action !== 'paste') await writeText(value.slice(start, end));
      if (action === 'copy' || editor.readOnly) return;
      let text = action === 'paste' ? await readText() : '';
      if (!editor.isConnected || editor.value !== value || editor.disabled) return;
      if (editor.maxLength >= 0) text = text.slice(0, Math.max(0, editor.maxLength - value.length + end - start));
      editor.setRangeText(text, start, end, 'end');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (error) { notify(t('剪贴板操作失败。', 'Clipboard operation failed. ') + error); }
  }
  return <Popup editor={editor} x={x} y={y} width={165} onClose={onClose}>
    <MenuItem shortcut="Ctrl+X" disabled={start === end || editor.readOnly} onClick={() => edit('cut')}>{t('剪切', 'Cut')}</MenuItem>
    <MenuItem shortcut="Ctrl+C" disabled={start === end} onClick={() => edit('copy')}>{t('复制', 'Copy')}</MenuItem>
    <MenuItem shortcut="Ctrl+V" disabled={editor.readOnly} onClick={() => edit('paste')}>{t('粘贴', 'Paste')}</MenuItem>
    <MenuItem shortcut="Ctrl+A" disabled={!value} onClick={() => edit('all')}>{t('全选', 'Select all')}</MenuItem>
  </Popup>;
}

export function Logo() {
  return <svg width="34" height="24" viewBox="0 0 34 24" aria-hidden="true">
    <path d="M3 20 13 4M12 20 22 4M21 20 31 4" stroke="#fa5a10" strokeWidth="3.7" strokeLinecap="round" />
  </svg>;
}

interface DialogProps {
  title: string;
  onClose: () => void;
  settings?: boolean;
  children: ReactNode;
}

export function Dialog({ title, settings, onClose, children }: DialogProps) {
  const t = useText();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    const field = dialog.querySelector<HTMLInputElement>('[data-focus]');
    (field ?? dialog).focus();
    field?.select();
    return () => dialog.close();
  }, []);
  return createPortal(<dialog className={'hub-dialog' + (settings ? ' settings' : '')} ref={ref} aria-label={title}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose(); }}>
    <header>
      {settings && <Logo />}
      <strong>{title}</strong>
      {settings && <small>SerialDuo</small>}
      <button type="button" aria-label={t('关闭', 'Close')} className="icon-button" onClick={onClose}><X size={21} /></button>
    </header>
    {children}
  </dialog>, document.body);
}
