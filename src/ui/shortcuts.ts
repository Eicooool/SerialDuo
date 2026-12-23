import { useEffect, useRef } from 'react';
import type { GlobalSettings } from '../bridge';
import type { PortViewState } from '../store/sessionPool';

export type ShortcutContext = 'directInput' | 'browse' | 'input';
export type ShortcutScheme = GlobalSettings['shortcut_scheme'];

export function appShortcutPrefix(view: Pick<PortViewState, 'directInput' | 'tuiActive' | 'surface'> | undefined, scheme: ShortcutScheme) {
  return view?.tuiActive || (view?.directInput && view.surface === 'unified' && scheme !== 'legacy') ? 'Ctrl+Shift+' : 'Ctrl+';
}

export type ShortcutAction =
  | 'focus_terminal'
  | 'find'
  | 'history'
  | 'clear'
  | 'search_ports'
  | 'copy'
  | 'paste'
  | 'paste_draft'
  | 'select_all'
  | 'toggle_direct_input'
  | 'toggle_sender'
  | 'create_incident'
  | 'force_takeover'
  | 'approve_allow'
  | 'approve_deny'
  | 'toggle_split'
  | 'focus_pane_1'
  | 'focus_pane_2'
  | 'toggle_hex'
  | 'toggle_timestamps'
  | 'toggle_wrap'
  | 'toggle_plot'
  | 'open_diagnostics'
  | 'open_profiles'
  | 'open_settings'
  | 'rename'
  | 'refresh'
  | 'escape';

export interface KeyboardEventLike {
  key: string;
  code?: string;
  repeat?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}

export interface ShortcutState {
  context: ShortcutContext;
  scheme?: ShortcutScheme;
  approvalActive?: boolean;
  hasSelection?: boolean;
  senderOpen?: boolean;
  focusInTerminal?: boolean;
  focusInRail?: boolean;
}

function mods(
  e: KeyboardEventLike,
  ctrl: boolean,
  shift: boolean,
  alt: boolean,
  meta = false,
): boolean {
  return (
    Boolean(e.ctrlKey) === ctrl &&
    Boolean(e.shiftKey) === shift &&
    Boolean(e.altKey) === alt &&
    Boolean(e.metaKey) === meta
  );
}

function lowerKey(e: KeyboardEventLike): string {
  return (e.key || '').toLowerCase();
}

function isBackslash(e: KeyboardEventLike): boolean {
  return e.key === '\\' || e.code === 'Backslash';
}

function isComma(e: KeyboardEventLike): boolean {
  return e.key === ',' || e.key === '<' || e.code === 'Comma';
}

/**
 * Determines keyboard shortcut context from the DOM event target.
 * Crucially, `.term-direct-sink` (the hidden textarea used by UnifiedTerminal for
 * direct keyboard input & IME) maps to `'directInput'`, NOT `'input'`.
 */
export function detectShortcutContext(target: EventTarget | null): ShortcutContext {
  if (target && typeof target === 'object') {
    const el = target as {
      tagName?: string;
      isContentEditable?: boolean;
      classList?: { contains?: (cls: string) => boolean };
      closest?: (selector: string) => unknown;
    };
    if (
      el.classList?.contains?.('term-direct-sink') ||
      el.classList?.contains?.('xterm-helper-textarea') ||
      (typeof el.closest === 'function' && el.closest('.xterm'))
    ) {
      return 'directInput';
    }
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) {
      return 'input';
    }
    if (typeof el.closest === 'function' && el.closest('[contenteditable="true"]')) {
      return 'input';
    }
  }
  return 'browse';
}

// A device can enter or leave its alternate screen while the user edits a draft.
export function canAutoFocusTerminal() {
  return detectShortcutContext(document.activeElement) !== 'input' &&
    !document.querySelector('dialog[open], .hub-popup, [role="dialog"]');
}

/**
 * Pure, context-aware keyboard shortcut resolver implementing the full
 * V3_UPGRADE_SPEC Ch 8.5 shortcut matrix across `terminal_first` and `legacy` schemes.
 */
export function resolveShortcut(
  e: KeyboardEventLike,
  state: ShortcutState,
): ShortcutAction | null {
  if (e.isComposing) return null;

  const {
    context,
    scheme = 'terminal_first',
    approvalActive = false,
    hasSelection = false,
    senderOpen = false,
    focusInTerminal = true,
    focusInRail = true,
  } = state;

  const k = lowerKey(e);
  const isLegacy = scheme === 'legacy';

  // 1. Approval banner shortcuts: Alt+Y / Alt+N (all contexts when banner active)
  if (approvalActive && !e.repeat && mods(e, false, false, true, false)) {
    if (k === 'y') return 'approve_allow';
    if (k === 'n') return 'approve_deny';
  }

  // 2. Global Ctrl+Shift+* application actions
  if (mods(e, true, true, false, false)) {
    if (k === 'f') return 'find';
    if (k === 'h') return 'history';
    if (k === 'k') return 'search_ports';
    if (k === 'i') return 'toggle_direct_input';
    if (k === 'b') return 'toggle_sender';
    if (k === 'm') return 'create_incident';
    if (k === 'e') return 'force_takeover';
    if (k === 'x') return 'toggle_hex';
    if (k === 't') return 'toggle_timestamps';
    if (k === 'w') return 'toggle_wrap';
    if (k === 'g') return 'toggle_plot';
    if (k === 'o') return 'open_diagnostics';
    if (k === 'p') return 'open_profiles';
    if (isComma(e)) return 'open_settings';

    if (k === 'l') {
      // Never clear screen while typing inside an input element [F13]
      return context === 'input' ? null : 'clear';
    }
    if (k === 'c') {
      return context === 'directInput' ? 'copy' : null;
    }
    if (k === 'v') {
      if (context === 'directInput') return 'paste';
      if (context === 'browse' && senderOpen) return 'paste_draft';
      return null;
    }
    if (k === 'a') {
      if (context === 'directInput') return 'select_all';
      if (context === 'browse' && focusInTerminal) return 'select_all';
      return null;
    }
  }

  // 2b. Pane focus shortcuts Ctrl+Alt+1 / Ctrl+Alt+2
  if (mods(e, true, false, true, false)) {
    if (e.key === '1') return 'focus_pane_1';
    if (e.key === '2') return 'focus_pane_2';
  }

  // 3. Ctrl+\ (Split pane toggle - all contexts)
  if (mods(e, true, false, false, false) && isBackslash(e)) {
    return 'toggle_split';
  }

  // 4. Plain Ctrl+* shortcuts (strictly isolated in directInput under terminal_first!)
  if (mods(e, true, false, false, false)) {
    if (context === 'directInput') {
      // Ctrl+C: copy if selection exists (caller clears selection), otherwise pass 0x03 SIGINT
      if (k === 'c') return hasSelection ? 'copy' : null;
      // Ctrl+V: paste into serial port (caller checks >4 KiB confirmation)
      if (k === 'v') return 'paste';

      // Legacy scheme restores v2.2.2 Ctrl+F/K/L/, inside directInput
      if (isLegacy) {
        if (k === 'f') return 'find';
        if (k === 'k') return 'search_ports';
        if (k === 'l') return 'clear';
        if (isComma(e)) return 'open_settings';
      }
      // terminal_first passes Ctrl+A..Z through to target shell
      return null;
    }

    if (context === 'browse') {
      if (k === 'f') return 'find';
      if (k === 'l') return 'clear';
      if (k === 'k') return 'search_ports';
      if (isComma(e)) return 'open_settings';
      if (k === 'a') return focusInTerminal ? 'select_all' : null;
      if (k === 'v') return senderOpen ? 'paste_draft' : null;
      // Ctrl+C in browse uses native browser copy
      return null;
    }

    // context === 'input'
    if (k === 'f') return 'find';
    if (k === 'k') return 'search_ports';
    if (isComma(e)) return 'open_settings';
    // Ctrl+L / Ctrl+A / Ctrl+C / Ctrl+V ignored so input keeps native behavior & never clears
    return null;
  }

  // 5. Unmodified function / Escape keys
  if (mods(e, false, false, false, false)) {
    if (e.key === 'F2') {
      if (context === 'browse' && focusInRail) return 'rename';
      return null;
    }
    if (e.key === 'F5') {
      if (context === 'browse') return 'refresh';
      if (context === 'directInput' && isLegacy) return 'refresh';
      return null;
    }
    if (e.key === 'Escape') {
      if (context === 'browse' || context === 'input') return 'escape';
      // directInput passes Escape directly to target shell / vim / menuconfig
      return null;
    }
  }

  return null;
}

export interface ShortcutHookState extends Omit<ShortcutState, 'context'> {
  canFocusTerminal: boolean;
}

export function isTerminalFocusEnter(e: KeyboardEventLike, target: Element, pointerFocus: boolean): boolean {
  if (e.key !== 'Enter' || e.isComposing || !mods(e, false, false, false)) return false;
  // A pointer click can leave focus on a toolbar button. Keep keyboard activation after Tab.
  return target.matches('body, .term-viewport, .hub-list [role="option"][aria-selected="true"]') ||
    (pointerFocus && target.matches('.hub-header button, .term-toolbar button, .term-resume-pill'));
}

/**
 * Single-mount global keyboard dispatcher [F7].
 * Uses `useEffect(..., [])` with refs so high-frequency terminal updates never
 * churn `window.addEventListener('keydown', ...)`.
 */
export function useShortcuts(
  getState: () => ShortcutHookState,
  onAction: (action: ShortcutAction, event: KeyboardEvent) => void,
): void {
  const stateRef = useRef(getState);
  const actionRef = useRef(onAction);
  stateRef.current = getState;
  actionRef.current = onAction;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let pointerFocus = false;
    let focusOnly = false;
    let terminalEnter = false;
    const handlePointerDown = () => { pointerFocus = true; };
    const captureEnter = (event: KeyboardEvent) => {
      if (event.key === 'Tab') pointerFocus = false;
      if (event.key !== 'Enter') return;
      // A held Enter can outlive a dialog and repeat into a newly focused terminal.
      const inTerminal = detectShortcutContext(event.target) === 'directInput';
      if (!event.repeat) {
        terminalEnter = inTerminal;
        focusOnly = event.target instanceof Element &&
          isTerminalFocusEnter(event, event.target, pointerFocus) &&
          !document.querySelector('dialog[open], .hub-popup, [role="dialog"]') &&
          stateRef.current().canFocusTerminal;
        if (focusOnly) actionRef.current('focus_terminal', event);
      }
      if (focusOnly || (event.repeat && inTerminal && !terminalEnter)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
      const current = stateRef.current();
      const context = detectShortcutContext(event.target);
      const action = resolveShortcut(event, { ...current, context });
      if (!action) return;
      event.preventDefault();
      actionRef.current(action, event);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', captureEnter, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', captureEnter, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);
}
