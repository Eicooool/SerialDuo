import type { ParseChunkResult } from './parser';

/** The unified terminal and VT share one ordered queue. Pausing invalidates pending clipboard reads too. */
export function createDirectInputQueue(write: (text: string) => Promise<void>) {
  let queue = '';
  let sending = false;
  const input = {
    writable: false,
    generation: 0,
    cancel() {
      input.writable = false;
      input.generation++;
      const discarded = queue.length > 0;
      queue = '';
      return discarded;
    },
    async enqueue(text: string) {
      if (!text || !input.writable) return;
      queue += text;
      if (sending) return;
      sending = true;
      try {
        while (queue && input.writable) {
          const chunk = queue;
          queue = '';
          await write(chunk);
        }
      } finally {
        queue = '';
        sending = false;
      }
    },
  };
  return input;
}

/** Applies terminal editing controls to input the device hasn't echoed yet. */
export function nextDirectLine(previous: string, text: string): string {
  if (text === '\t' || text.includes('\x1b')) return previous;
  let line = previous;
  for (const ch of text) {
    if (ch === '\r' || ch === '\n') {
      line = '';
    } else if (ch === '\b' || ch === '\x7f') {
      line = Array.from(line).slice(0, -1).join('');
    } else if (ch === '\x03') {
      line = '';
    } else if (ch >= ' ' || ch === '\t') {
      line += ch;
    }
  }
  return line;
}

/** Only consume new output at the old cursor, never a matching suffix of the prompt. */
export function afterDirectEcho(pending: string, rx: ParseChunkResult, start: number, end: number): string {
  const line = rx.committed[0] ?? rx.active;
  if (!line) return pending;
  const printed = Array.from(line.rawText).slice(start, rx.committed.length ? undefined : end).join('');
  if (printed.startsWith(pending)) return '';
  return pending.startsWith(printed) ? pending.slice(printed.length) : pending;
}

/** The parser counts code points, but highlight spans use UTF-16 offsets. */
export function directCursor(text: string, column: number) {
  const cells = Array.from(text);
  return {
    offset: cells.slice(0, column).join('').length,
    cell: cells[column] ?? '',
    gap: Math.max(0, column - cells.length),
  };
}
