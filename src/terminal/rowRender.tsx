import type { CSSProperties } from 'react';
import { directCursor } from './directInput';
import {
  splitHighlightsAndMatches,
  type CompiledHighlighter,
  type MatchRange,
} from './highlight';
import type { StyledSpan } from './parser';

export function renderDirectInput(pending: string, cell: string, gap: number) {
  return (
    <>
      {(pending || gap > 0) && (
        <span className="term-direct-text" style={{ marginLeft: `${gap}ch` }}>{pending}</span>
      )}
      <span className="term-direct-caret">{cell}</span>
    </>
  );
}

/**
 * Renders ANSI SGR + semantic highlight + search match segments for one row.
 * Implements SGR inverse (7) by swapping real foreground/background colors
 * instead of CSS `filter: invert(1)` so ANSI colors remain accurate in both themes.
 */
export function renderStyledRow(
  spans: readonly StyledSpan[],
  rawText: string,
  highlighter: CompiledHighlighter,
  matches: readonly MatchRange[] | null,
  activeMatch: MatchRange | null,
  input: { column: number; pending: string } | null,
) {
  if (!rawText) return '\u00A0';
  const cursor = input && directCursor(rawText, input.column);
  const segments = splitHighlightsAndMatches(spans, rawText, highlighter, matches, activeMatch);
  const parts = segments.map((seg, i) => {
    const index = cursor ? cursor.offset - seg.start : -1;
    const text = input && cursor && index >= 0 && index < seg.text.length ? (
      <>
        {seg.text.slice(0, index)}
        {renderDirectInput(input.pending, cursor.cell, 0)}
        {seg.text.slice(index + cursor.cell.length)}
      </>
    ) : seg.text;
    const classNames: string[] = [];
    if (seg.highlight) classNames.push(`hl-${seg.highlight}`);
    if (seg.bold) classNames.push('ansi-bold');
    if (seg.italic) classNames.push('ansi-italic');
    if (seg.underline) classNames.push('ansi-underline');
    if (seg.inverse) classNames.push('ansi-inverse');

    const style: CSSProperties = {};
    if (seg.inverse) {
      // Swap fg/bg directly instead of filter: invert(1)
      style.color = seg.bg || 'var(--term-bg, #0d1117)';
      style.backgroundColor = seg.fg || 'var(--term-fg, #e6edf3)';
    } else {
      if (seg.fg) style.color = seg.fg;
      if (seg.bg) style.backgroundColor = seg.bg;
    }
    const hasStyle = Boolean(style.color || style.backgroundColor);

    if (seg.isMatch) {
      return (
        <mark
          key={i}
          className={`term-mark${seg.isActiveMatch ? ' term-mark-active' : ''}${classNames.length ? ' ' + classNames.join(' ') : ''}`}
          style={hasStyle ? style : undefined}
        >
          {text}
        </mark>
      );
    }

    if (typeof text === 'string' && !hasStyle && classNames.length === 0) {
      return text;
    }

    return (
      <span
        key={i}
        className={classNames.length ? classNames.join(' ') : undefined}
        style={hasStyle ? style : undefined}
      >
        {text}
      </span>
    );
  });
  if (input && cursor && !cursor.cell) {
    return <>{parts}{renderDirectInput(input.pending, '', cursor.gap)}</>;
  }
  return parts;
}
