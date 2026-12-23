import { useState, type FormEvent } from 'react';
import { Check, Copy, FileText, Flag, Link2 } from 'lucide-react';
import { copyText, type IncidentBundle } from '../bridge';
import { hubStore, useHubSelector } from '../store/hubStore';
import { noticeStore } from '../store/noticeStore';
import { useText } from '../ui/i18n';
import { Dialog } from '../ui/Popup';

export interface IncidentModalProps {
  port: string;
  initialLabel?: string;
  initialNote?: string;
  onOpenDiagnostics?: () => void;
  onClose: () => void;
}

type Severity = 'info' | 'warn' | 'error';

export function IncidentModal({
  port,
  initialLabel = '',
  initialNote = '',
  onOpenDiagnostics,
  onClose,
}: IncidentModalProps) {
  const t = useText();
  const isPortOpen = useHubSelector(s => s.openPorts.has(port));
  const [label, setLabel] = useState(
    initialLabel.trim() || t('异常现场快照', 'Incident snapshot'),
  );
  const [note, setNote] = useState(initialNote);
  const [severity, setSeverity] = useState<Severity>('error');
  const [alsoMarker, setAlsoMarker] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [bundle, setBundle] = useState<IncidentBundle | null>(null);
  const [copiedKey, setCopiedKey] = useState<'uri' | 'md' | null>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setErrorText(t('请填写现场标签。', 'Please enter an incident label.'));
      return;
    }
    setSubmitting(true);
    setErrorText('');
    try {
      if (alsoMarker && isPortOpen) {
        await hubStore
          .addMarker(port, trimmedLabel, {
            note: note.trim(),
            severity,
            create_incident: false,
          })
          .catch(() => {
            // Non-fatal if marker write races with disconnect; continue creating bundle.
          });
      }
      const created = await hubStore.createIncident(port, {
        label: trimmedLabel,
        note: note.trim(),
        severity,
      });
      setBundle(created);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCopy(kind: 'uri' | 'md', value: string) {
    try {
      await copyText(value);
      setCopiedKey(kind);
      noticeStore.push({
        level: 'success',
        port,
        title:
          kind === 'uri'
            ? t('已复制 MCP Resource URI', 'Copied MCP Resource URI')
            : t('已复制故障现场 Markdown', 'Copied incident Markdown'),
        detail: kind === 'uri' ? value : undefined,
      });
      window.setTimeout(() => {
        setCopiedKey(prev => (prev === kind ? null : prev));
      }, 1800);
    } catch (err) {
      setErrorText(String(err));
    }
  }

  return (
    <Dialog
      title={t(`打包故障现场 · ${port}`, `Bundle Incident · ${port}`)}
      onClose={onClose}
    >
      {!bundle ? (
        <form className="incident-form" onSubmit={handleSubmit}>
          <section>
            <p className="incident-desc">
              {t(
                '聚合设备画像、串口参数、最近 200 条混合时间线与 Boot 对比（支持已关闭/离线有日志端口），生成可供 AI 直接读取的 MCP Resource 与 Markdown 报告。',
                'Aggregates device profile, serial config, recent 200 timeline rows, and boot diff (including offline logged ports) into an AI-ready MCP Resource & Markdown report.',
              )}
            </p>

            <label className="incident-field">
              <span>{t('事件标签', 'Label')}</span>
              <input
                data-focus
                maxLength={64}
                value={label}
                onChange={e => setLabel(e.target.value)}
                placeholder={t('例如：i2c_timeout_repro', 'e.g. i2c_timeout_repro')}
              />
            </label>

            <div className="incident-field">
              <span>{t('严重级别', 'Severity')}</span>
              <div className="format-row" role="group" aria-label={t('严重级别', 'Severity')}>
                {(['info', 'warn', 'error'] as const).map(level => (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={severity === level}
                    onClick={() => setSeverity(level)}
                  >
                    {level === 'info'
                      ? t('信息', 'Info')
                      : level === 'warn'
                        ? t('警告', 'Warning')
                        : t('错误', 'Error')}
                  </button>
                ))}
              </div>
            </div>

            <label className="incident-field">
              <span>{t('补充说明 / 复现上下文', 'Note / Context')}</span>
              <textarea
                rows={4}
                maxLength={512}
                value={note}
                onChange={e => setNote(e.target.value)}
                placeholder={t(
                  '可选：描述操作步骤或粘贴关键日志片段',
                  'Optional: describe reproduction steps or paste key log lines',
                )}
              />
            </label>

            <label className="incident-check">
              <input
                type="checkbox"
                checked={alsoMarker && isPortOpen}
                disabled={!isPortOpen}
                onChange={e => setAlsoMarker(e.currentTarget.checked)}
              />
              <Flag size={14} />
              <span>
                {isPortOpen
                  ? t('同时在终端时间线写入书签标记', 'Also insert a timeline bookmark marker')
                  : t('同时在终端时间线写入书签标记（当前离线，仅生成故障报告）', 'Also insert a timeline bookmark marker (offline — bundle only)')}
              </span>
            </label>

            {errorText && (
              <p className="incident-error" role="alert">
                {errorText}
              </p>
            )}
          </section>

          <footer>
            <button type="button" onClick={onClose}>
              {t('取消', 'Cancel')}
            </button>
            <button type="submit" className="accent" disabled={submitting}>
              {submitting ? t('生成中…', 'Creating…') : t('打包故障现场', 'Create Bundle')}
            </button>
          </footer>
        </form>
      ) : (
        <div className="incident-result">
          <section>
            <div className="incident-uri-row">
              <div className="incident-uri-label">
                <Link2 size={14} />
                <span>MCP Resource URI</span>
              </div>
              <div className="incident-uri-box">
                <code>{bundle.uri}</code>
                <button
                  type="button"
                  onClick={() => void handleCopy('uri', bundle.uri)}
                  aria-label={t('复制 MCP URI', 'Copy MCP URI')}
                >
                  {copiedKey === 'uri' ? <Check size={14} /> : <Copy size={14} />}
                  <span>{copiedKey === 'uri' ? t('已复制', 'Copied') : t('复制 URI', 'Copy URI')}</span>
                </button>
              </div>
            </div>

            <div className="incident-md-header">
              <span className="incident-uri-label">
                <FileText size={14} />
                <span>{t('Markdown 故障报告预览', 'Markdown Report Preview')}</span>
              </span>
              {bundle.related_captures.length > 0 && (
                <small>
                  {t(
                    `关联采集：${bundle.related_captures.length} 个`,
                    `Captures: ${bundle.related_captures.length}`,
                  )}
                </small>
              )}
            </div>

            <pre className="incident-markdown">{bundle.markdown}</pre>
          </section>

          <footer>
            {onOpenDiagnostics && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenDiagnostics();
                }}
              >
                {t('在诊断中心查看', 'Open in Diagnostics')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCopy('md', bundle.markdown)}
            >
              {copiedKey === 'md' ? <Check size={14} /> : <Copy size={14} />}
              <span>
                {copiedKey === 'md' ? t('已复制 Markdown', 'Copied Markdown') : t('复制 Markdown', 'Copy Markdown')}
              </span>
            </button>
            <button type="button" className="accent" onClick={onClose}>
              {t('完成', 'Done')}
            </button>
          </footer>
        </div>
      )}
    </Dialog>
  );
}

export default IncidentModal;
