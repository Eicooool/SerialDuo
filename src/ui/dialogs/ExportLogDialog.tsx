import { type FormEvent } from 'react';
import { Download } from 'lucide-react';
import type { Encoding, ExportLogArgs } from '../../bridge';
import { Dialog } from '../Popup';
import { ENCODING_OPTIONS, SelectMenu } from '../SelectMenu';
import { useText } from '../i18n';

export interface ExportDraft {
  port: string;
  format: NonNullable<ExportLogArgs['format']>;
  encoding: Encoding;
  include_timestamps: boolean;
  include_tx: boolean;
  include_lifecycle: boolean;
  strip_ansi: boolean;
  boot_id: number | null;
  after: string;
  before_time: string;
}

export interface ExportLogDialogProps {
  draft: ExportDraft;
  exporting: boolean;
  onChange: (next: ExportDraft) => void;
  onSubmit: (e: FormEvent) => void;
  onClose: () => void;
}

export default function ExportLogDialog({
  draft,
  exporting,
  onChange,
  onSubmit,
  onClose,
}: ExportLogDialogProps) {
  const t = useText();
  return (
    <Dialog
      title={t(`导出 ${draft.port} 日志`, `Export ${draft.port} Log`)}
      onClose={() => !exporting && onClose()}
    >
      <form onSubmit={onSubmit}>
        <section className="export-form">
          <div className="form-grid-2">
            <label className="form-field">
              <span>{t('导出格式', 'Format')}</span>
              <SelectMenu<ExportDraft['format']>
                aria-label={t('导出格式', 'Format')}
                value={draft.format}
                options={[
                  { value: 'log', label: `.log (${t('可读日志', 'Readable log')})` },
                  { value: 'txt', label: `.txt (${t('纯文本', 'Plain text')})` },
                  { value: 'jsonl', label: `.jsonl (${t('结构化事件流', 'Structured JSONL')})` },
                  { value: 'md', label: '.md (Markdown)' },
                ]}
                onChange={format => onChange({ ...draft, format })}
              />
            </label>

            <label className="form-field">
              <span>{t('文本编码', 'Encoding')}</span>
              <SelectMenu<Encoding>
                aria-label={t('文本编码', 'Encoding')}
                value={draft.encoding}
                options={ENCODING_OPTIONS}
                onChange={encoding => onChange({ ...draft, encoding })}
              />
            </label>
          </div>

          <div className="form-grid-3">
            <label className="form-field">
              <span>{t('仅导出指定 Boot（可选）', 'Boot # (optional)')}</span>
              <input
                type="number"
                min={0}
                placeholder={t('全部', 'All')}
                value={draft.boot_id ?? ''}
                onChange={e =>
                  onChange({ ...draft, boot_id: e.currentTarget.value ? Number(e.currentTarget.value) : null })
                }
              />
            </label>
            <label className="form-field">
              <span>{t('起始时间（可选）', 'After (optional)')}</span>
              <input
                type="datetime-local"
                value={draft.after}
                onChange={e => onChange({ ...draft, after: e.currentTarget.value })}
              />
            </label>
            <label className="form-field">
              <span>{t('结束时间（可选）', 'Before (optional)')}</span>
              <input
                type="datetime-local"
                value={draft.before_time}
                onChange={e => onChange({ ...draft, before_time: e.currentTarget.value })}
              />
            </label>
          </div>

          <label className="toggle-row">
            <span>{t('包含时间戳 (ts_ms)', 'Include timestamps')}</span>
            <input
              type="checkbox"
              role="switch"
              checked={draft.include_timestamps}
              onChange={e => onChange({ ...draft, include_timestamps: e.target.checked })}
            />
          </label>

          <label className="toggle-row">
            <span>{t('包含 TX 发送记录（含 AI 与 GUI 命令）', 'Include TX records (AI & GUI commands)')}</span>
            <input
              type="checkbox"
              role="switch"
              checked={draft.include_tx}
              onChange={e => onChange({ ...draft, include_tx: e.target.checked })}
            />
          </label>

          <label className="toggle-row">
            <span>{t('包含生命周期事件（Boot / Marker / Suspend）', 'Include lifecycle events (Boot / Marker / Suspend)')}</span>
            <input
              type="checkbox"
              role="switch"
              checked={draft.include_lifecycle}
              onChange={e => onChange({ ...draft, include_lifecycle: e.target.checked })}
            />
          </label>

          <label className="toggle-row">
            <span>{t('剥离 ANSI 颜色转义序列', 'Strip ANSI escape sequences')}</span>
            <input
              type="checkbox"
              role="switch"
              checked={draft.strip_ansi}
              onChange={e => onChange({ ...draft, strip_ansi: e.target.checked })}
            />
          </label>
        </section>
        <footer>
          <button type="button" disabled={exporting} onClick={onClose}>
            {t('取消', 'Cancel')}
          </button>
          <button type="submit" className="accent" disabled={exporting}>
            <Download size={15} aria-hidden="true" />
            {exporting ? t('导出中...', 'Exporting...') : t('选择路径并导出', 'Export...')}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
