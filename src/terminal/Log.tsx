import { memo, useMemo, type ReactNode } from 'react';
import type { Preferences } from '../bridge';
import { renderLog, type History } from './stream';

function colors(errors: string[], warnings: string[]) {
  const words = (values: string[]) => values.filter(Boolean)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') || '(?!)';
  return new RegExp([
    String.raw`^(\[(?:实时缓冲区已覆盖|Live buffer overrun:).*\]$)`,
    String.raw`^(\[(?:\d\d-\d\d )?\d\d:\d\d:\d\d\.\d{3}\] )`,
    '(' + words(errors) + ')', '(' + words(warnings) + ')',
    String.raw`(\bOK\b)`,
    String.raw`(?<=^|^\[(?:\d\d-\d\d )?\d\d:\d\d:\d\d\.\d{3}\] )(\[?[A-Z][A-Z0-9_+-]{1,14}\]?)(?=[ :\t])`,
  ].join('|'), 'gmi');
}

const Page = memo(function Page({ value, pattern }: {value: string; pattern: RegExp}) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const hit of value.matchAll(pattern)) {
    const [text, gap, time, error, warning, ok] = hit;
    const color = gap || warning ? 'warning' : time ? 'time' : error ? 'error' : ok ? 'ok' : 'module';
    if ((color === 'module' || color === 'ok') && text !== text.toUpperCase()) continue;
    if (last < hit.index) parts.push(value.slice(last, hit.index));
    parts.push(<span className={color} key={hit.index}>{text}</span>);
    last = hit.index + text.length;
  }
  parts.push(value.slice(last));
  return <>{parts}</>;
});

export const Log = memo(function Log({ value, prefs }: { value: string; prefs: Preferences }) {
  const key = JSON.stringify([prefs.error_words, prefs.warning_words]);
  const pattern = useMemo(() => colors(prefs.error_words, prefs.warning_words), [key]);
  const pages = [];
  for (let start = 0; start < value.length;) {
    const newline = value.indexOf('\n', start + 8192);
    const end = newline < 0 ? value.length : newline + 1;
    pages.push(<Page key={start} value={value.slice(start, end)} pattern={pattern} />);
    start = end;
  }
  return <>{pages}</>;
});

export const HistoryPage = memo(function HistoryPage({ page, prefs, hex, timestamps, filter }: {
  page: History; prefs: Preferences; hex: boolean; timestamps: boolean; filter: string;
}) {
  const value = renderLog([], page, prefs.encoding, hex, timestamps, filter);
  return hex ? value : <Log value={value} prefs={prefs} />;
});

export function selectHit(pre: HTMLElement, start: number, length: number) {
  const it = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  for (let node = it.nextNode(); node; node = it.nextNode()) {
    const end = offset + (node.textContent?.length ?? 0);
    if (start >= offset && start < end) range.setStart(node, start - offset);
    if (start + length <= end) {
      range.setEnd(node, start + length - offset);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const top = range.getBoundingClientRect().top - pre.getBoundingClientRect().top;
      if (top < 0 || top > pre.clientHeight - 22) pre.scrollTop += top - pre.clientHeight / 2;
      return;
    }
    offset = end;
  }
}
