import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';
import { LogOut } from 'lucide-react';
import { copyText, type Encoding, type GlobalSettings } from '../bridge';
import { useText } from '../ui/i18n';
import { canAutoFocusTerminal } from '../ui/shortcuts';
import { ANSI_PALETTE, useTheme } from '../ui/theme';
import { followOutput } from './follow';
import { createDecoder } from './stream';

export interface VtScreenOverlayHandle {
  writeBytes: (bytes: Uint8Array) => void;
  writeText: (text: string) => void;
  clear: () => void;
  focus: () => void;
  selection: () => string;
  selectAll: () => void;
  deselect: () => void;
  find: (query: string, backwards: boolean, sensitive: boolean) => boolean;
}

export interface VtScreenOverlayProps {
  ref?: Ref<VtScreenOverlayHandle>;
  initialChunks: readonly Uint8Array[];
  encoding: Encoding;
  fontSize: number;
  themePreference: GlobalSettings['theme'];
  writable: boolean;
  follow: boolean;
  autoFocus?: boolean;
  onUnfollow: () => void;
  onAutoResume?: () => void;
  onSend: (text: string) => Promise<void>;
  onNotify: (message: string) => void;
  onExitTui: () => void;
  confirmLargePaste?: (byteLength: number) => Promise<boolean>;
}

const LARGE_PASTE_BYTES = 4096;

export function VtScreenOverlay({ ref, ...props }: VtScreenOverlayProps) {
  const t = useText();
  const resolvedTheme = useTheme(props.themePreference);
  const palette = ANSI_PALETTE[resolvedTheme];
  const hostRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef({ ...props, t });
  const xtermRef = useRef<{ term: Terminal; fit: FitAddon } | null>(null);
  const handleRef = useRef<VtScreenOverlayHandle | null>(null);

  const encoding = props.encoding;

  useLayoutEffect(() => {
    const root = hostRef.current;
    if (!root) return;

    const term = new Terminal({
      scrollback: 8192,
      scrollOnUserInput: false,
      cursorBlink: true,
      fontSize: stateRef.current.fontSize,
      disableStdin: !stateRef.current.writable,
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
      minimumContrastRatio: 4.5,
      theme: ANSI_PALETTE[resolvedTheme],
      linkHandler: { activate() {} },
    });

    const fit = new FitAddon();
    const search = new SearchAddon();
    xtermRef.current = { term, fit };
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(root);
    fit.fit();

    const resizeObserver = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        // Ignore fit calls during teardown
      }
    });
    resizeObserver.observe(root);

    const decode = createDecoder(encoding);
    let active = true;
    let replaying = true;

    async function enqueueInput(data: string) {
      if (!active || !data) return;
      if (!stateRef.current.writable) return;
      try {
        await stateRef.current.onSend(data);
      } catch (err) {
        if (active) {
          stateRef.current.onNotify(
            stateRef.current.t('直输发送失败：', 'Direct input send failed: ') +
              (err instanceof Error ? err.message : String(err)),
          );
        }
      }
    }

    // F13: Let Ctrl+Shift+* app shortcuts bubble out; Ctrl+C with selection copies AND clears selection.
    term.attachCustomKeyEventHandler(event => {
      const key = event.key.toLowerCase();
      if (event.ctrlKey && event.shiftKey && ['f', 'h', 'l', 'k', 'i', 'b', 'm', 'e', 'a', 'x', 't', 'w', 'g', 'o', 'p', ',', '<'].includes(key)) {
        return false;
      }
      if (event.ctrlKey && event.altKey && !event.shiftKey && (key === '1' || key === '2')) {
        return false;
      }
      if (event.ctrlKey && !event.shiftKey && !event.altKey && (event.key === '\\' || event.code === 'Backslash')) {
        return false;
      }
      if (event.altKey && !event.ctrlKey && !event.shiftKey && (key === 'y' || key === 'n')) {
        return false;
      }
      if (event.ctrlKey && event.shiftKey && key === 'c' && term.hasSelection()) {
        if (event.type === 'keydown') {
          event.preventDefault();
          const sel = term.getSelection();
          void copyText(sel).catch(err => stateRef.current.onNotify(String(err)));
          term.clearSelection();
        }
        return false;
      }
      if (event.ctrlKey && !event.shiftKey && key === 'c' && term.hasSelection()) {
        if (event.type === 'keydown') {
          event.preventDefault();
          const sel = term.getSelection();
          void copyText(sel).catch(err => stateRef.current.onNotify(String(err)));
          term.clearSelection();
        }
        return false;
      }
      if (event.ctrlKey && key === 'v') {
        // Handled by custom paste listener below so we can enforce >4 KiB confirmation.
        return false;
      }
      return true;
    });

    // F13: Enable onData after initial replay so terminal replies (e.g. DSR \x1b[6n]) work in live mode!
    const dataDisp = term.onData(data => {
      if (replaying || !active) return;
      void enqueueInput(data);
    });

    const selDisp = term.onSelectionChange(() => {
      if (stateRef.current.follow && term.hasSelection()) {
        stateRef.current.onUnfollow();
      }
    });

    const handlePaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.isTrusted || !stateRef.current.writable) return;
      const raw = event.clipboardData?.getData('text/plain') ?? '';
      if (!raw) return;
      const text = raw.replace(/\r?\n/g, '\r');
      const byteLen = new TextEncoder().encode(text).byteLength;

      const sendPayload = () => {
        const framed = term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text;
        void enqueueInput(framed);
      };

      if (byteLen > LARGE_PASTE_BYTES && stateRef.current.confirmLargePaste) {
        void stateRef.current.confirmLargePaste(byteLen).then(ok => {
          if (ok && active) sendPayload();
        });
      } else {
        sendPayload();
      }
    };

    root.addEventListener('paste', handlePaste, true);

    const writeBytes = (bytes: Uint8Array) => {
      if (!active || bytes.length === 0) return;
      const text = decode(bytes);
      if (text) term.write(text);
    };

    const writeTextFn = (text: string) => {
      if (!active || !text) return;
      term.write(text);
    };

    handleRef.current = {
      writeBytes,
      writeText: writeTextFn,
      clear: () => {
        if (active) term.clear();
      },
      focus: () => term.focus(),
      selectAll: () => term.selectAll(),
      selection: () => term.getSelection(),
      deselect: () => term.clearSelection(),
      find: (query, backwards, caseSensitive) =>
        backwards
          ? search.findPrevious(query, { caseSensitive })
          : search.findNext(query, { caseSensitive }),
    };

    // Replay recent chunks while suppressing onData responses, then enable live onData.
    const chunks = stateRef.current.initialChunks;
    if (chunks.length > 0) {
      let combined = '';
      for (const chunk of chunks) {
        combined += decode(chunk);
      }
      if (combined) {
        term.write(combined, () => {
          replaying = false;
        });
      } else {
        replaying = false;
      }
    } else {
      replaying = false;
    }

    return () => {
      active = false;
      resizeObserver.disconnect();
      dataDisp.dispose();
      selDisp.dispose();
      root.removeEventListener('paste', handlePaste, true);
      term.dispose();
      xtermRef.current = null;
      handleRef.current = null;
    };
  }, [encoding]);

  useImperativeHandle(ref, () => handleRef.current!, [encoding]);

  useLayoutEffect(() => {
    if (props.autoFocus !== false && canAutoFocusTerminal()) xtermRef.current?.term.focus();
  }, [encoding, props.autoFocus]);

  useLayoutEffect(() => {
    stateRef.current = { ...props, t };
  });

  useLayoutEffect(() => {
    const inst = xtermRef.current;
    if (!inst) return;
    inst.term.options.theme = palette;
  }, [encoding, palette]);

  useLayoutEffect(() => {
    const inst = xtermRef.current;
    if (!inst) return;
    inst.term.textarea?.setAttribute('aria-label', t('TUI 终端输入', 'TUI terminal input'));
  }, [encoding, t]);

  useLayoutEffect(() => {
    const inst = xtermRef.current;
    if (!inst) return;
    inst.term.options.disableStdin = !props.writable;
  }, [props.writable]);

  useLayoutEffect(() => {
    const inst = xtermRef.current;
    if (!inst) return;
    inst.term.options.fontSize = props.fontSize;
    try {
      inst.fit.fit();
    } catch {
      // Ignore layout timing errors
    }
  }, [props.fontSize]);

  useLayoutEffect(() => {
    const inst = xtermRef.current;
    if (!inst) return;
    return followOutput(
      inst.term,
      props.follow,
      () => stateRef.current.onUnfollow(),
      stateRef.current.onAutoResume ? () => stateRef.current.onAutoResume?.() : undefined,
    );
  }, [encoding, props.follow]);

  return (
    <div className="vt-overlay">
      <div className="vt-overlay-bar">
        <span className="vt-overlay-badge">VT / TUI</span>
        <span className="vt-overlay-hint">
          {t(
            '全屏交互模式（支持 ANSI 光标定位与 DSR 查询）',
            'Full-screen TUI mode (ANSI cursor positioning & DSR replies enabled)',
          )}
        </span>
        <button
          type="button"
          className="vt-overlay-exit"
          onClick={props.onExitTui}
          aria-label={t('退出 TUI 视图', 'Exit TUI overlay')}
        >
          <LogOut size={14} />
          <span>{t('返回统一终端', 'Back to unified view')}</span>
        </button>
      </div>
      <div ref={hostRef} className="interactive-host" />
    </div>
  );
}

export default VtScreenOverlay;
