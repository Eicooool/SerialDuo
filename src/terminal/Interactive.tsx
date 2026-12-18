import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import '@xterm/xterm/css/xterm.css';
import type { Preferences } from '../bridge';
import { useText } from '../ui/i18n';
import { useTheme } from '../ui/theme';
import { followOutput } from './follow';
import { decoder, gapMessage, type Frame } from './stream';

const themes = {
  light: {
    background: '#fbfcfe', foreground: '#202936', cursor: '#c5430f', cursorAccent: '#ffffff',
    selectionBackground: '#ffdbbf', red: '#b42332', green: '#13713d', yellow: '#895000',
    blue: '#285bc3', magenta: '#8a3996', cyan: '#006876',
  },
  dark: { background: '#121418', foreground: '#E5E7EB', cursor: '#F05A28', selectionBackground: '#744221' },
};

export interface InteractiveHandle {
  write: (frame: Frame) => void;
  focus: () => void;
  selection: () => string;
  selectAll: () => void;
  find: (query: string, backwards: boolean, sensitive: boolean) => boolean;
  deselect: () => void;
}

interface Props {
  ref: Ref<InteractiveHandle>;
  initial: Frame[];
  prefs: Preferences;
  writable: boolean;
  follow: boolean;
  onUnfollow: () => void;
  send: (text: string) => Promise<void>;
  notify: (message: string) => void;
}

export default function Interactive({ ref, ...props }: Props) {
  const t = useText();
  const theme = themes[useTheme(props.prefs.theme)];
  const host = useRef<HTMLDivElement>(null);
  const state = useRef({ ...props, t });
  const xterm = useRef<{ term: Terminal; fit: FitAddon } | null>(null);
  const handle = useRef<InteractiveHandle | null>(null);
  const encoding = props.prefs.encoding;

  useLayoutEffect(() => {
    const root = host.current!;
    const term = new Terminal({
      scrollback: 8192, scrollOnUserInput: false, cursorBlink: true, fontSize: props.prefs.font_size, disableStdin: !props.writable,
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
      minimumContrastRatio: 4.5,
      linkHandler: { activate() {} },
    });
    const fit = new FitAddon();
    xterm.current = { term, fit };
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(root);
    fit.fit();
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(root);

    let decode = decoder(encoding);
    let active = true;
    let pending = false;
    let queue = '';
    function write(frame: Frame) {
      if (frame.lost) {
        decode = decoder(encoding);
        term.writeln('\r\n' + gapMessage(frame.lost, state.current.t));
      }
      term.write(decode(frame.bytes));
    }

    async function input(text: string) {
      if (!active || !state.current.writable || !text) return;
      queue += text;
      if (pending) return;
      pending = true;
      try {
        while (queue && active && state.current.writable) {
          const next = queue;
          queue = '';
          await state.current.send(next);
        }
      } catch (error) {
        if (active) state.current.notify(state.current.t('发送失败，已停止后续输入。', 'Send failed. Remaining input stopped. ') + String(error));
      } finally {
        queue = '';
        pending = false;
      }
    }

    term.attachCustomKeyEventHandler(event => {
      const key = event.key.toLowerCase();
      if ((event.ctrlKey && ['f', 'l', 'k', ',', 'v'].includes(key)) || key === 'f5' || key === 'f2') return false;
      if (event.ctrlKey && key === 'c' && term.hasSelection()) {
        if (event.type === 'keydown') {
          event.preventDefault();
          void writeText(term.getSelection()).catch(error => state.current.notify(String(error)));
        }
        return false;
      }
      return true;
    });
    // onData also emits terminal-generated replies to replayed device queries.
    term.onKey(({ key, domEvent }) => {
      if (domEvent.isTrusted && !domEvent.isComposing && !(domEvent.repeat && key === '\r')) void input(key);
    });
    term.onSelectionChange(() => {
      if (state.current.follow && term.hasSelection()) state.current.onUnfollow();
    });
    const screen = root.querySelector<HTMLElement>('.xterm-screen');
    screen?.addEventListener('pointerdown', readLine);
    function readLine(event: PointerEvent) {
      if (event.button !== 0 || !state.current.follow || !screen) return;
      const { top, height } = screen.getBoundingClientRect();
      const row = Math.floor((event.clientY - top) * term.rows / height);
      const buffer = term.buffer.active;
      if (buffer.getLine(buffer.viewportY + row)?.translateToString(true).trim()) state.current.onUnfollow();
    }
    root.addEventListener('compositionend', compose);
    root.addEventListener('paste', paste, true);
    function compose(event: CompositionEvent) {
      if (event.isTrusted) void input(event.data);
    }
    function paste(event: ClipboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      const text = event.clipboardData?.getData('text/plain').replace(/\r?\n/g, '\r');
      if (event.isTrusted && text) void input(term.modes.bracketedPasteMode ? '\x1b[200~' + text + '\x1b[201~' : text);
    }

    handle.current = {
      write, focus: () => term.focus(), selectAll: () => term.selectAll(),
      selection: () => term.getSelection(), deselect: () => term.clearSelection(),
      find: (query, backwards, caseSensitive) => backwards
        ? search.findPrevious(query, { caseSensitive }) : search.findNext(query, { caseSensitive }),
    };
    for (const frame of props.initial) write(frame);
    // Lazy loading or clearing the terminal must not move focus out of an editor.
    const focused = document.activeElement;
    if (focused === document.body || focused?.matches('.term-direct[aria-pressed=true]')) term.focus();
    return () => {
      active = false;
      observer.disconnect();
      screen?.removeEventListener('pointerdown', readLine);
      root.removeEventListener('compositionend', compose);
      root.removeEventListener('paste', paste, true);
      term.dispose();
      xterm.current = null;
      handle.current = null;
    };
  }, [encoding]);

  useImperativeHandle(ref, () => handle.current!, [encoding]);
  useLayoutEffect(() => { state.current = { ...props, t }; });
  useLayoutEffect(() => { xterm.current!.term.options.theme = theme; }, [encoding, theme]);
  useLayoutEffect(() => {
    xterm.current!.term.textarea?.setAttribute('aria-label', t('终端输入', 'Terminal input'));
  }, [encoding, t]);
  useLayoutEffect(() => {
    const { term, fit } = xterm.current!;
    term.options.disableStdin = !props.writable;
    term.options.fontSize = props.prefs.font_size;
    fit.fit();
  }, [props.writable, props.prefs.font_size]);
  useLayoutEffect(() => followOutput(xterm.current!.term, props.follow, () => state.current.onUnfollow()),
    [encoding, props.follow]);

  return <div ref={host} className="interactive-host" />;
}
