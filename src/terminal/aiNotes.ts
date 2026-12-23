import type { GlobalSettings, StreamEvent } from '../bridge';
import type { TerminalRow } from './ringBuffer';

type Row = TerminalRow | StreamEvent;

export interface AiNote {
  kind: 'annotation' | 'finding' | 'intent';
  client: string;
  label: string;
  note: string;
  expected?: string;
  severity?: 'info' | 'warn' | 'error';
  target?: { firstSeq: number; seq: number; boot: number; quote: string };
}

export function aiNote(row: Row, showIntent = true): AiNote | undefined {
  const { meta, source, kind } = row;
  if (!source?.startsWith('mcp:') || !meta) return;
  const client = ('rawText' in row ? row.clientName : row.client_name) || source;
  if (kind === 'tx' || kind === 'tx_error') {
    if (!showIntent) return;
    const purpose = typeof meta.purpose === 'string' ? meta.purpose : '';
    const expected = typeof meta.expected_result === 'string' ? meta.expected_result : '';
    if (purpose || expected) {
      return { kind: 'intent', client, label: 'rawText' in row ? row.rawText : row.text ?? '', note: purpose, expected };
    }
    return;
  }
  if (kind !== 'marker' || typeof meta.label !== 'string') return;
  const { ai_kind, label, target_seq, target_boot_id, quote } = meta;
  const note = typeof meta.note === 'string' ? meta.note : '';
  const severity = meta.severity === 'warn' || meta.severity === 'error' ? meta.severity : 'info';
  if (ai_kind === 'finding') return { kind: ai_kind, label, client, note, severity };
  if (ai_kind === 'annotation' && typeof quote === 'string' && quote &&
      typeof target_seq === 'number' && typeof target_boot_id === 'number') {
    const firstSeq = typeof meta.target_first_seq === 'number' ? meta.target_first_seq : target_seq;
    return { kind: ai_kind, label, client, note, severity, target: { firstSeq, seq: target_seq, boot: target_boot_id, quote } };
  }
}

export function hiddenAiMarker(row: Row, settings: Pick<GlobalSettings, 'ai_annotations' | 'ai_findings'>): boolean {
  if (row.kind !== 'marker' || (settings.ai_annotations && settings.ai_findings)) return false;
  const kind = aiNote(row)?.kind;
  return (kind === 'annotation' && !settings.ai_annotations) || (kind === 'finding' && !settings.ai_findings);
}

// A journal record may combine several live reads, each containing multiple lines.
export function matchesEvidence(row: Row, entry: AiNote): boolean {
  const target = entry.target;
  return !!target && row.kind === 'rx' && row.boot_id === target.boot &&
    row.seq >= target.firstSeq && row.seq <= target.seq &&
    ('rawText' in row ? row.rawText : row.text ?? '').includes(target.quote);
}

export function indexAnnotations(markers: Iterable<Row>) {
  const byBoot = new Map<number, AiNote[]>();
  for (const marker of markers) {
    if (marker.meta?.ai_kind !== 'annotation') continue;
    const entry = aiNote(marker);
    if (!entry?.target) continue;
    const boot = entry.target.boot;
    const notes = byBoot.get(boot);
    if (notes) notes.push(entry);
    else byBoot.set(boot, [entry]);
  }
  return (row: Row) => byBoot.get(row.boot_id)?.filter(note => matchesEvidence(row, note));
}
