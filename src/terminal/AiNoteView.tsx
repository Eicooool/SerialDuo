import { ChevronRight, MessageSquareText, ScanSearch, Target } from 'lucide-react';
import { useText, type Text } from '../ui/i18n';
import { Dialog } from '../ui/Popup';
import type { AiNote } from './aiNotes';

function caption(t: Text, kind: AiNote['kind']) {
  if (kind === 'intent') return t('命令目的', 'Command intent');
  if (kind === 'annotation') return t('AI 批注', 'AI annotation');
  return t('AI 发现', 'AI finding');
}

interface NoteButtonProps {
  notes: AiNote[];
  onOpen: (notes: AiNote[]) => void;
  inline?: boolean;
}

export function AiNoteButton({ notes, onOpen, inline }: NoteButtonProps) {
  const t = useText();
  const first = notes[0];
  const intent = first.kind === 'intent';
  const Icon = intent ? Target : first.kind === 'finding' ? ScanSearch : MessageSquareText;
  const label = caption(t, first.kind);
  const summary = intent ? first.note || first.expected : first.label;
  return (
    <button
      className={inline ? 'term-ai-badge' : 'term-ai-note'}
      data-kind={first.kind}
      data-severity={first.severity}
      type="button"
      aria-haspopup="dialog"
      aria-label={`${label} · ${first.client} · ${summary}`}
      title={`${first.client} · ${label}\n${summary}`}
      onMouseUp={e => e.stopPropagation()}
      onClick={e => {
        e.stopPropagation();
        onOpen(notes);
      }}
    >
      <Icon size={13} aria-hidden="true" />
      {inline ? (notes.length > 1 ? notes.length : null) : (
        <>
          <b>{label}</b>
          <span>{first.client} · {first.label}</span>
          <ChevronRight size={13} aria-hidden="true" />
        </>
      )}
    </button>
  );
}

interface DetailProps {
  port: string;
  notes: AiNote[];
  onClose: () => void;
  onLocate: (entry: AiNote) => void;
}

export function AiNoteDetails({ port, notes, onClose, onLocate }: DetailProps) {
  const t = useText();
  return (
    <Dialog title={`${caption(t, notes[0].kind)} · ${port}`} onClose={onClose} className="term-ai-dialog">
      <section>
        {notes.map(({ client, label, note, target, expected, kind }, i) => (
          <article key={i}>
            <small>{client} · {t('由 MCP 客户端提供', 'Provided by the MCP client')}</small>
            <strong>{label}</strong>
            {target && <blockquote>Boot #{target.boot} · {t('接收序号', 'RX sequence')} {target.seq}{'\n'}{target.quote}</blockquote>}
            {note && <p>{kind === 'intent' && <b>{t('目的', 'Purpose')} · </b>}{note}</p>}
            {expected && <p><b>{t('预期结果', 'Expected result')} · </b>{expected}</p>}
            {target && <button type="button" onClick={() => onLocate(notes[i])}>
              <ScanSearch size={14} />{t('定位原文', 'Locate source')}
            </button>}
          </article>
        ))}
      </section>
    </Dialog>
  );
}
