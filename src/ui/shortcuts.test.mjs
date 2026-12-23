import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appShortcutPrefix, detectShortcutContext, isTerminalFocusEnter, resolveShortcut } from './shortcuts.ts';

const key = (k, opts = {}) => ({
  key: k,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...opts,
});

test('advertised app shortcuts resolve without sending a terminal control character', () => {
  for (const scheme of ['terminal_first', 'legacy']) {
    for (const directInput of [true, false]) {
      const prefix = appShortcutPrefix({ directInput, tuiActive: false, surface: 'unified' }, scheme);
      const state = { context: directInput ? 'directInput' : 'browse', scheme };
      for (const [k, action] of [['k', 'search_ports'], ['f', 'find'], ['l', 'clear'], [',', 'open_settings']]) {
        assert.equal(resolveShortcut(key(k, { ctrlKey: true, shiftKey: prefix === 'Ctrl+Shift+' }), state), action);
      }
    }
    assert.equal(appShortcutPrefix({ directInput: false, tuiActive: true, surface: 'unified' }, scheme), 'Ctrl+Shift+');
    for (const surface of ['history', 'hex']) {
      assert.equal(appShortcutPrefix({ directInput: true, tuiActive: false, surface }, scheme), 'Ctrl+');
    }
  }
});

test('plain Enter restores terminal focus without taking over editors or keyboard buttons', () => {
  const target = name => ({ matches: selectors => selectors.split(', ').includes(name) });
  const enter = key('Enter');
  assert.equal(isTerminalFocusEnter(enter, target('body'), false), true);
  assert.equal(isTerminalFocusEnter(enter, target('.term-viewport'), false), true);
  assert.equal(isTerminalFocusEnter(enter, target('.hub-header button'), true), true);
  assert.equal(isTerminalFocusEnter(enter, target('.hub-header button'), false), false);
  for (const name of ['.term-direct-sink', 'textarea', 'input', 'select', 'button']) {
    assert.equal(isTerminalFocusEnter(enter, target(name), true), false);
  }
  for (const flag of ['isComposing', 'ctrlKey', 'shiftKey', 'altKey', 'metaKey']) {
    assert.equal(isTerminalFocusEnter(key('Enter', { [flag]: true }), target('body'), true), false);
  }
});

test('terminal_first directInput passes through Ctrl+A..Z and F2/F5/Esc to target board shell', () => {
  const state = { context: 'directInput', scheme: 'terminal_first' };

  // Must pass through (return null)
  assert.equal(resolveShortcut(key('f', { ctrlKey: true }), state), null);
  assert.equal(resolveShortcut(key('l', { ctrlKey: true }), state), null);
  assert.equal(resolveShortcut(key('k', { ctrlKey: true }), state), null);
  assert.equal(resolveShortcut(key('a', { ctrlKey: true }), state), null);
  assert.equal(resolveShortcut(key(',', { ctrlKey: true }), state), null);
  assert.equal(resolveShortcut(key('F2'), state), null);
  assert.equal(resolveShortcut(key('F5'), state), null);
  assert.equal(resolveShortcut(key('Escape'), state), null);

  // Ctrl+Shift+* application bindings work in directInput
  assert.equal(resolveShortcut(key('F', { ctrlKey: true, shiftKey: true }), state), 'find');
  assert.equal(resolveShortcut(key('H', { ctrlKey: true, shiftKey: true }), state), 'history');
  assert.equal(resolveShortcut(key('L', { ctrlKey: true, shiftKey: true }), state), 'clear');
  assert.equal(resolveShortcut(key('K', { ctrlKey: true, shiftKey: true }), state), 'search_ports');
  assert.equal(resolveShortcut(key('C', { ctrlKey: true, shiftKey: true }), state), 'copy');
  assert.equal(resolveShortcut(key('V', { ctrlKey: true, shiftKey: true }), state), 'paste');
  assert.equal(resolveShortcut(key('A', { ctrlKey: true, shiftKey: true }), state), 'select_all');
  assert.equal(resolveShortcut(key('I', { ctrlKey: true, shiftKey: true }), state), 'toggle_direct_input');
  assert.equal(resolveShortcut(key('B', { ctrlKey: true, shiftKey: true }), state), 'toggle_sender');
  assert.equal(resolveShortcut(key('M', { ctrlKey: true, shiftKey: true }), state), 'create_incident');
  assert.equal(resolveShortcut(key('E', { ctrlKey: true, shiftKey: true }), state), 'force_takeover');
  assert.equal(resolveShortcut(key('<', { ctrlKey: true, shiftKey: true, code: 'Comma' }), state), 'open_settings');
  assert.equal(resolveShortcut(key('\\', { ctrlKey: true }), state), 'toggle_split');
});

test('Ctrl+C in directInput copies when text is selected and passes SIGINT otherwise', () => {
  assert.equal(
    resolveShortcut(key('c', { ctrlKey: true }), { context: 'directInput', hasSelection: true }),
    'copy',
  );
  assert.equal(
    resolveShortcut(key('c', { ctrlKey: true }), { context: 'directInput', hasSelection: false }),
    null,
  );
  assert.equal(
    resolveShortcut(key('v', { ctrlKey: true }), { context: 'directInput' }),
    'paste',
  );
});

test('browse context enables single-Ctrl shortcuts, F2/F5/Esc, and respects terminal/sender guards', () => {
  const browse = { context: 'browse', scheme: 'terminal_first', focusInTerminal: true, focusInRail: true, senderOpen: false };
  assert.equal(resolveShortcut(key('f', { ctrlKey: true }), browse), 'find');
  assert.equal(resolveShortcut(key('l', { ctrlKey: true }), browse), 'clear');
  assert.equal(resolveShortcut(key('k', { ctrlKey: true }), browse), 'search_ports');
  assert.equal(resolveShortcut(key(',', { ctrlKey: true }), browse), 'open_settings');
  assert.equal(resolveShortcut(key('a', { ctrlKey: true }), browse), 'select_all');
  assert.equal(resolveShortcut(key('a', { ctrlKey: true }), { ...browse, focusInTerminal: false }), null);
  assert.equal(resolveShortcut(key('c', { ctrlKey: true }), browse), null); // native copy
  assert.equal(resolveShortcut(key('v', { ctrlKey: true }), browse), null); // sender closed
  assert.equal(resolveShortcut(key('v', { ctrlKey: true }), { ...browse, senderOpen: true }), 'paste_draft');
  assert.equal(resolveShortcut(key('F2'), browse), 'rename');
  assert.equal(resolveShortcut(key('F2'), { ...browse, focusInRail: false }), null);
  assert.equal(resolveShortcut(key('F5'), browse), 'refresh');
  assert.equal(resolveShortcut(key('Escape'), browse), 'escape');
});

test('input context strictly ignores clear, rename, and refresh while allowing find/search/escape/toggles [F13]', () => {
  const input = { context: 'input', scheme: 'terminal_first' };
  assert.equal(resolveShortcut(key('l', { ctrlKey: true }), input), null);
  assert.equal(resolveShortcut(key('L', { ctrlKey: true, shiftKey: true }), input), null);
  assert.equal(resolveShortcut(key('F2'), input), null);
  assert.equal(resolveShortcut(key('F5'), input), null);
  assert.equal(resolveShortcut(key('a', { ctrlKey: true }), input), null);
  assert.equal(resolveShortcut(key('c', { ctrlKey: true }), input), null);
  assert.equal(resolveShortcut(key('v', { ctrlKey: true }), input), null);

  assert.equal(resolveShortcut(key('f', { ctrlKey: true }), input), 'find');
  assert.equal(resolveShortcut(key('k', { ctrlKey: true }), input), 'search_ports');
  assert.equal(resolveShortcut(key('H', { ctrlKey: true, shiftKey: true }), input), 'history');
  assert.equal(resolveShortcut(key('Escape'), input), 'escape');
  assert.equal(resolveShortcut(key('\\', { ctrlKey: true }), input), 'toggle_split');
});

test('all 4 modifiers are strictly checked and IME composing events are ignored', () => {
  const browse = { context: 'browse', scheme: 'terminal_first' };
  assert.equal(resolveShortcut(key('f', { ctrlKey: true, altKey: true }), browse), null);
  assert.equal(resolveShortcut(key('f', { ctrlKey: true, metaKey: true }), browse), null);
  assert.equal(resolveShortcut(key('F5', { shiftKey: true }), browse), null);
  assert.equal(resolveShortcut(key('f', { ctrlKey: true, isComposing: true }), browse), null);
});

test('Alt+Y and Alt+N fire only when approval banner is active across all contexts', () => {
  for (const context of ['directInput', 'browse', 'input']) {
    assert.equal(resolveShortcut(key('y', { altKey: true }), { context, approvalActive: true }), 'approve_allow');
    assert.equal(resolveShortcut(key('n', { altKey: true }), { context, approvalActive: true }), 'approve_deny');
    assert.equal(resolveShortcut(key('y', { altKey: true, repeat: true }), { context, approvalActive: true }), null);
    assert.equal(resolveShortcut(key('n', { altKey: true, repeat: true }), { context, approvalActive: true }), null);
    assert.equal(resolveShortcut(key('y', { altKey: true }), { context, approvalActive: false }), null);
    assert.equal(resolveShortcut(key('n', { altKey: true }), { context, approvalActive: false }), null);
  }
});

test('legacy scheme restores Ctrl+F/K/L/, and F5 in directInput without breaking input isolation', () => {
  const legacyDirect = { context: 'directInput', scheme: 'legacy' };
  assert.equal(resolveShortcut(key('f', { ctrlKey: true }), legacyDirect), 'find');
  assert.equal(resolveShortcut(key('k', { ctrlKey: true }), legacyDirect), 'search_ports');
  assert.equal(resolveShortcut(key('l', { ctrlKey: true }), legacyDirect), 'clear');
  assert.equal(resolveShortcut(key(',', { ctrlKey: true }), legacyDirect), 'open_settings');
  assert.equal(resolveShortcut(key('F5'), legacyDirect), 'refresh');

  const legacyInput = { context: 'input', scheme: 'legacy' };
  assert.equal(resolveShortcut(key('l', { ctrlKey: true }), legacyInput), null);
  assert.equal(resolveShortcut(key('F5'), legacyInput), null);
  assert.equal(resolveShortcut(key('F2'), legacyInput), null);
});

test('detectShortcutContext treats .term-direct-sink textarea as directInput and regular inputs as input', () => {
  const directSink = {
    tagName: 'TEXTAREA',
    classList: { contains: cls => cls === 'term-direct-sink' },
  };
  assert.equal(detectShortcutContext(directSink), 'directInput');
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
    assert.equal(detectShortcutContext({ tagName }), 'input');
  }
  assert.equal(detectShortcutContext({ tagName: 'DIV', isContentEditable: true }), 'input');
  for (const tagName of ['BODY', 'DIV', 'BUTTON']) {
    const context = detectShortcutContext({ tagName });
    assert.equal(context, 'browse');
    assert.equal(resolveShortcut(key('v', { ctrlKey: true, shiftKey: true }), { context, senderOpen: true }), 'paste_draft');
    assert.equal(resolveShortcut(key('v', { ctrlKey: true }), { context, senderOpen: false }), null);
  }

  // v2.3: xterm helper textarea maps to directInput so TUI shortcuts never leak
  const xtermSink = {
    tagName: 'TEXTAREA',
    classList: { contains: cls => cls === 'xterm-helper-textarea' },
  };
  assert.equal(detectShortcutContext(xtermSink), 'directInput');
  assert.equal(resolveShortcut({ key: 'f', ctrlKey: true }, { context: 'directInput' }), null);
  assert.equal(resolveShortcut({ key: 'L', ctrlKey: true, shiftKey: true }, { context: 'directInput' }), 'clear');
  assert.equal(resolveShortcut({ key: 'X', ctrlKey: true, shiftKey: true }, { context: 'directInput' }), 'toggle_hex');
  assert.equal(resolveShortcut({ key: 'T', ctrlKey: true, shiftKey: true }, { context: 'browse' }), 'toggle_timestamps');
  assert.equal(resolveShortcut({ key: 'W', ctrlKey: true, shiftKey: true }, { context: 'browse' }), 'toggle_wrap');
  assert.equal(resolveShortcut({ key: 'G', ctrlKey: true, shiftKey: true }, { context: 'browse' }), 'toggle_plot');
  assert.equal(resolveShortcut({ key: 'O', ctrlKey: true, shiftKey: true }, { context: 'browse' }), 'open_diagnostics');
  assert.equal(resolveShortcut({ key: 'P', ctrlKey: true, shiftKey: true }, { context: 'browse' }), 'open_profiles');
  assert.equal(resolveShortcut({ key: '1', ctrlKey: true, altKey: true }, { context: 'directInput' }), 'focus_pane_1');
  assert.equal(resolveShortcut({ key: '2', ctrlKey: true, altKey: true }, { context: 'browse' }), 'focus_pane_2');
});
