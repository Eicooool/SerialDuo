import { useState } from 'react';
import { Cpu, Pause, Play, RotateCcw, Zap } from 'lucide-react';
import { canWrite, type DeviceProfile, type PortSnapshot, type ResetPreset } from '../bridge';
import { hubStore } from '../store/hubStore';
import { noticeStore } from '../store/noticeStore';
import { Popup } from './Popup';
import { SelectMenu } from './SelectMenu';
import { useText } from './i18n';

export interface HardwareMenuProps {
  anchor: HTMLElement;
  snapshot: PortSnapshot;
  profile?: DeviceProfile | null;
  busy?: boolean;
  onClose: () => void;
}

const QUICK_BAUDS = [115200, 460800, 921600, 1500000, 3000000];
export const BREAK_OPTIONS = [100, 250, 500, 1000].map(value => ({ value, label: `${value}ms` }));
const SUSPEND_TIMEOUTS = [60, 300, 600, 1800];

export const RESET_PRESETS: Array<{ id: Exclude<ResetPreset, 'none'>; zh: string; en: string }> = [
  { id: 'esp32_reset', zh: 'ESP32 硬件复位', en: 'ESP32 Reset' },
  { id: 'esp32_bootloader', zh: 'ESP32 下载模式 (Bootloader)', en: 'ESP32 Bootloader' },
  { id: 'stm32_reset', zh: 'STM32 复位脉冲', en: 'STM32 Reset' },
  { id: 'dtr_reset', zh: 'DTR 复位脉冲', en: 'DTR Reset Pulse' },
  { id: 'rts_reset', zh: 'RTS 复位脉冲', en: 'RTS Reset Pulse' },
];

export function HardwareMenu({ anchor, snapshot, profile, busy, onClose }: HardwareMenuProps) {
  const t = useText();
  const [suspendReason, setSuspendReason] = useState('flashing');
  const [breakMs, setBreakMs] = useState(250);
  const [suspendTimeoutSec, setSuspendTimeoutSec] = useState(300);

  const lineDisabled = Boolean(busy) || !canWrite(snapshot);
  const rtsControlledByHw = snapshot.config.flow_control === 'rtscts';
  const recommendedReset = profile?.reset_preset && profile.reset_preset !== 'none' ? profile.reset_preset : null;

  const sortedPresets = recommendedReset
    ? [
        ...RESET_PRESETS.filter(p => p.id === recommendedReset),
        ...RESET_PRESETS.filter(p => p.id !== recommendedReset),
      ]
    : RESET_PRESETS;

  const quickBauds = [...new Set([...QUICK_BAUDS, snapshot.config.baudrate])].sort((a, b) => a - b);

  async function runReset(preset: Exclude<ResetPreset, 'none'>, label: string) {
    try {
      await hubStore.controlLines(snapshot.port, { preset });
      noticeStore.push({
        level: 'info',
        port: snapshot.port,
        title: t(`${snapshot.port} 已触发：${label}`, `${snapshot.port} triggered: ${label}`),
      });
      onClose();
    } catch {
      // hubStore reports error
    }
  }

  async function runBreak() {
    try {
      await hubStore.sendBreak(snapshot.port, breakMs);
      noticeStore.push({
        level: 'info',
        port: snapshot.port,
        title: t(`${snapshot.port} 已发送 Break (${breakMs}ms)`, `${snapshot.port} sent Break (${breakMs}ms)`),
      });
      onClose();
    } catch {
      // hubStore reports error
    }
  }

  async function runSuspend() {
    const reason = suspendReason.trim() || 'flashing';
    try {
      await hubStore.suspendPort(snapshot.port, reason, { timeout_seconds: suspendTimeoutSec });
      noticeStore.push({
        level: 'info',
        port: snapshot.port,
        title: t(`${snapshot.port} 已暂放句柄 (${reason})`, `${snapshot.port} suspended (${reason})`),
        detail: t('物理 COM 口已释放供烧录器使用，会话与历史已保留。', 'Physical handle released for flashing; session & logs remain intact.'),
      });
      onClose();
    } catch {
      // hubStore reports error
    }
  }

  async function runResume() {
    try {
      await hubStore.resumePort(snapshot.port, { verify_hwid: true });
      noticeStore.push({
        level: 'success',
        port: snapshot.port,
        title: t(`${snapshot.port} 已恢复串口连接`, `${snapshot.port} resumed`),
      });
      onClose();
    } catch {
      // hubStore reports error
    }
  }

  return (
    <Popup
      anchor={anchor}
      width={300}
      role="dialog"
      className="hw-popover"
      ariaLabel={t('硬件线控与烧录让口', 'Hardware Control & Suspend')}
      onClose={onClose}
    >
      <div className="pop-section">
        <div className="pop-title">
          <span>{t('实时控制线 (DTR / RTS)', 'Live Control Lines')}</span>
        </div>
        <div className="hw-lines">
          <label className="hw-check" data-disabled={lineDisabled || undefined}>
            <input
              type="checkbox"
              checked={snapshot.config.dtr}
              disabled={lineDisabled}
              onChange={e =>
                void hubStore.controlLines(snapshot.port, { dtr: e.currentTarget.checked })
              }
            />
            <span>DTR {snapshot.config.dtr ? t('高', 'High') : t('低', 'Low')}</span>
          </label>
          <label
            className="hw-check"
            data-disabled={lineDisabled || rtsControlledByHw || undefined}
            title={
              rtsControlledByHw
                ? t('RTS/CTS 硬件流控启用时不可手动切 RTS', 'RTS is managed automatically under RTS/CTS flow control')
                : undefined
            }
          >
            <input
              type="checkbox"
              checked={!rtsControlledByHw && snapshot.config.rts}
              disabled={lineDisabled || rtsControlledByHw}
              onChange={e =>
                void hubStore.controlLines(snapshot.port, { rts: e.currentTarget.checked })
              }
            />
            <span>
              RTS{' '}
              {rtsControlledByHw
                ? t('自动', 'Auto')
                : snapshot.config.rts
                  ? t('高', 'High')
                  : t('低', 'Low')}
            </span>
          </label>
        </div>
      </div>

      <hr />

      <div className="pop-section">
        <div className="pop-title">
          <span>{t('硬件复位脉冲与 Break', 'Reset Pulses & Break')}</span>
        </div>
        <div className="hw-preset-list">
          {sortedPresets.map(preset => {
            const label = t(preset.zh, preset.en);
            const isRec = preset.id === recommendedReset;
            return (
              <button
                key={preset.id}
                type="button"
                className={`hw-menu-btn${isRec ? ' is-recommended' : ''}`}
                disabled={lineDisabled || rtsControlledByHw}
                onClick={() => void runReset(preset.id, label)}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>{label}</span>
                {isRec && <small className="hw-rec-badge">{t('画像', 'Profile')}</small>}
              </button>
            );
          })}
          <div className="hw-break-row">
            <button
              type="button"
              className="hw-menu-btn"
              disabled={lineDisabled}
              onClick={() => void runBreak()}
            >
              <Zap size={14} aria-hidden="true" />
              <span>{t(`发送 Break (${breakMs}ms)`, `Send Break (${breakMs}ms)`)}</span>
            </button>
            <SelectMenu
              aria-label={t('Break 时长', 'Break duration')}
              value={breakMs}
              disabled={lineDisabled}
              options={BREAK_OPTIONS}
              onChange={setBreakMs}
              menuWidth={150}
            />
          </div>
        </div>
      </div>

      <hr />

      <div className="pop-section">
        <div className="pop-title">
          <span>{t('快速在线切换波特率', 'Quick Live Baud Switch')}</span>
        </div>
        <div className="hw-baud-grid">
          {quickBauds.map(baud => (
            <button
              key={baud}
              type="button"
              className="hw-baud-pill"
              aria-pressed={snapshot.config.baudrate === baud}
              disabled={lineDisabled}
              onClick={() => {
                if (baud !== snapshot.config.baudrate) {
                  void hubStore.reconfigurePort(snapshot.port, { baudrate: baud });
                }
                onClose();
              }}
            >
              {baud}
            </button>
          ))}
        </div>
      </div>

      <hr />

      <div className="pop-section">
        <div className="pop-title">
          <span>
            <Cpu size={13} aria-hidden="true" />{' '}
            {t('无感烧录让口 (Suspend COM)', 'Flashing Handoff (Suspend COM)')}
          </span>
        </div>
        {snapshot.suspended ? (
          <div className="hw-suspend-box">
            <p className="pop-hint">
              {t(
                `当前已暂放（原因：${snapshot.suspend_reason || 'flashing'}），会话与客户端已保留。`,
                `Currently suspended (${snapshot.suspend_reason || 'flashing'}). Session and clients remain alive.`,
              )}
            </p>
            <button
              type="button"
              className="pop-btn accent full"
              disabled={busy}
              onClick={() => void runResume()}
            >
              <Play size={14} aria-hidden="true" />
              {t('恢复串口连接 (Resume COM)', 'Resume COM')}
            </button>
          </div>
        ) : (
          <div className="hw-suspend-box">
            <div className="hw-suspend-inputs">
              <input
                type="text"
                className="hw-reason-input"
                value={suspendReason}
                maxLength={64}
                disabled={lineDisabled}
                aria-label={t('暂放原因', 'Suspend reason')}
                placeholder={t('暂放原因，如 flashing / esptool', 'Reason, e.g. flashing / esptool')}
                onChange={e => setSuspendReason(e.currentTarget.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && !lineDisabled) {
                    e.preventDefault();
                    void runSuspend();
                  }
                }}
              />
              <SelectMenu
                aria-label={t('暂放超时提醒', 'Suspend timeout')}
                value={suspendTimeoutSec}
                disabled={lineDisabled}
                options={SUSPEND_TIMEOUTS.map(value => ({ value, label: value >= 60 ? `${value / 60}m` : `${value}s` }))}
                onChange={setSuspendTimeoutSec}
                menuWidth={150}
              />
            </div>
            <button
              type="button"
              className="pop-btn full"
              disabled={lineDisabled}
              onClick={() => void runSuspend()}
            >
              <Pause size={14} aria-hidden="true" />
              {t('暂放 COM 口以烧录', 'Suspend COM for Flashing')}
            </button>
          </div>
        )}
      </div>
    </Popup>
  );
}
