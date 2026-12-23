import { useState, type MouseEvent } from 'react';
import { ChevronDown, Gauge, Pencil, Search, SlidersHorizontal, ToggleRight, Wrench } from 'lucide-react';
import type { DeviceProfile, PortConfig, PortSnapshot } from '../bridge';
import { HardwareMenu } from './HardwareMenu';
import { Dialog, MenuItem, Popup } from './Popup';
import { useText } from './i18n';

const RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1500000, 3000000];
const BYTESIZES: PortConfig['bytesize'][] = [5, 6, 7, 8];
const PARITIES: PortConfig['parity'][] = ['N', 'E', 'O', 'M', 'S'];
const STOPBITS: PortConfig['stopbits'][] = [1, 1.5, 2];
type ParameterMenu = 'speed' | 'format' | 'flow' | 'settings' | 'hardware';

const FORMAT_PRESETS: Array<{ label: string; bytesize: PortConfig['bytesize']; parity: PortConfig['parity']; stopbits: PortConfig['stopbits'] }> = [
  { label: '8N1', bytesize: 8, parity: 'N', stopbits: 1 },
  { label: '8E1', bytesize: 8, parity: 'E', stopbits: 1 },
  { label: '8O1', bytesize: 8, parity: 'O', stopbits: 1 },
  { label: '7E1', bytesize: 7, parity: 'E', stopbits: 1 },
];

export interface ParametersProps {
  config: PortConfig;
  onChange: (value: PortConfig) => void;
  disabled?: boolean;
  /** Enables live online baudrate reconfiguration when the port is connected [F15]. */
  onReconfigureBaud?: (baud: number) => void;
  /** Enables live online reconfiguration for baudrate, format, and flow control. */
  onReconfigure?: (patch: Partial<PortConfig>) => void;
  busy?: boolean;
  /** Render only the compact baudrate capsule for the single-row Studio topbar. */
  compactBaudOnly?: boolean;
  portSettings?: { hardware?: PortSnapshot; profile?: DeviceProfile | null; onEdit: () => void };
}

export function Parameters({
  config,
  onChange,
  disabled,
  onReconfigureBaud,
  onReconfigure,
  busy,
  compactBaudOnly,
  portSettings,
}: ParametersProps) {
  const t = useText();
  const flows: Record<PortConfig['flow_control'], [string, string]> = {
    none: [t('无', 'None'), t('无 (None)', 'None')],
    rtscts: [t('硬件', 'Hardware'), t('硬件流控 (RTS/CTS)', 'Hardware (RTS/CTS)')],
    xonxoff: [t('软件', 'Software'), t('软件流控 (XON/XOFF)', 'Software (XON/XOFF)')],
  };
  const parityLabels: Record<PortConfig['parity'], string> = {
    N: t('无', 'None'),
    E: t('偶', 'Even'),
    O: t('奇', 'Odd'),
    M: t('标记', 'Mark'),
    S: t('空格', 'Space'),
  };
  const high = t('高', 'High');
  const low = t('低', 'Low');

  const [menu, setMenu] = useState<{ name: ParameterMenu; anchor: HTMLButtonElement }>();
  const [custom, setCustom] = useState<PortConfig>();
  const [rate, setRate] = useState('');

  const valid = /^\d+$/.test(rate) && Number(rate) >= 50 && Number(rate) <= 4_000_000;
  const format = `${config.bytesize}${config.parity}${config.stopbits}`;
  const hardware = config.flow_control === 'rtscts';

  const onlineAll = Boolean(disabled && onReconfigure);
  const onlineBaudOnly = Boolean(disabled && (onReconfigure || onReconfigureBaud));
  const baudDisabled = Boolean(busy) || (Boolean(disabled) && !onlineBaudOnly);
  const otherDisabled = Boolean(busy) || (Boolean(disabled) && !onlineAll);

  function trigger(name: ParameterMenu, isDisabled: boolean, label: string) {
    return {
      'aria-expanded': compactBaudOnly ? Boolean(menu) : name === 'settings' ? !!menu && menu.name !== 'speed' : menu?.name === name,
      'aria-haspopup': 'menu' as const,
      'aria-label': label,
      disabled: isDisabled,
      type: 'button' as const,
      onClick(e: MouseEvent<HTMLButtonElement>) {
        setMenu(menu?.anchor === e.currentTarget ? undefined : { name, anchor: e.currentTarget });
        setRate('');
      },
    };
  }

  function apply(values: Partial<PortConfig>) {
    if (onlineAll && onReconfigure) {
      onReconfigure(values);
      setMenu(undefined);
      return;
    }
    if (onlineBaudOnly && typeof values.baudrate === 'number' && onReconfigureBaud) {
      if (values.baudrate !== config.baudrate) {
        onReconfigureBaud(values.baudrate);
      }
      setMenu(undefined);
      return;
    }
    if (!otherDisabled) {
      onChange({ ...config, ...values });
    }
    setMenu(undefined);
  }

  const formatLabel = t(`数据格式：${format}`, `Data format: ${format}`);
  const flowLabel = t(`流控：${flows[config.flow_control][0]}`, `Flow control: ${flows[config.flow_control][0]}`);
  const lines = `DTR ${config.dtr ? high : low} · RTS ${hardware ? t('自动', 'Auto') : config.rts ? high : low}`;
  const settingsLabel = t('串口设置', 'Port settings');

  return (
    <div className="param-bar">
      <button
        {...trigger(
          'speed',
          baudDisabled,
          onlineBaudOnly
            ? t(`在线修改波特率：当前 ${config.baudrate}`, `Reconfigure baud rate live: ${config.baudrate}`)
            : t(`波特率：${config.baudrate}`, `Baud rate: ${config.baudrate}`),
        )}
        title={
          onlineBaudOnly
            ? t('点击在线切换波特率（不断开串口连接）', 'Switch baud rate online without disconnecting')
            : t('波特率', 'Baud rate')
        }
        data-live={onlineBaudOnly || undefined}
      >
        {!portSettings && <Gauge size={compactBaudOnly ? 14 : 16} aria-hidden="true" />}
        {!portSettings && !compactBaudOnly && t('波特率', 'Baud')}
        <b>{config.baudrate}</b>
        <ChevronDown size={13} aria-hidden="true" />
      </button>

      {compactBaudOnly ? null : portSettings ? (
        <button className="hub-port-settings" {...trigger('settings', false, settingsLabel)} title={settingsLabel}>
          <SlidersHorizontal size={16} aria-hidden="true" />
          <span>{settingsLabel}</span>
        </button>
      ) : (
        <>
          <button {...trigger('format', otherDisabled, formatLabel)}>
            <SlidersHorizontal size={16} aria-hidden="true" />
            {t('数据格式', 'Format')} <b>{format}</b>
            <ChevronDown size={15} aria-hidden="true" />
          </button>
          <button {...trigger('flow', otherDisabled, flowLabel)} title={lines}>
            <ToggleRight size={16} aria-hidden="true" />
            {t('流控', 'Flow')} <b>{flows[config.flow_control][0]}</b>
            <ChevronDown size={15} aria-hidden="true" />
          </button>
        </>
      )}

      {menu?.name === 'hardware' && portSettings?.hardware && (
        <HardwareMenu
          anchor={menu.anchor}
          snapshot={portSettings.hardware}
          profile={portSettings.profile}
          busy={busy}
          onClose={() => setMenu(undefined)}
        />
      )}

      {menu && menu.name !== 'hardware' && (menu.name === 'settings' || !(menu.name === 'speed' ? baudDisabled : otherDisabled)) && (
        <Popup
          key={menu.name}
          anchor={menu.anchor}
          width={menu.name === 'format' ? 186 : 236}
          onClose={() => setMenu(undefined)}
        >
          {(menu.name === 'settings' || (compactBaudOnly && menu.name === 'speed')) && (
            <>
              <MenuItem icon={SlidersHorizontal} disabled={otherDisabled} onClick={() => setMenu({ ...menu, name: 'format' })}>
                {formatLabel}
              </MenuItem>
              <MenuItem icon={ToggleRight} disabled={otherDisabled} title={lines} onClick={() => setMenu({ ...menu, name: 'flow' })}>
                {flowLabel}
              </MenuItem>
              {compactBaudOnly && <hr />}
            </>
          )}
          {menu.name === 'settings' && portSettings && (
            <>
              <MenuItem
                icon={Wrench}
                className="hub-hw-trigger"
                disabled={!portSettings.hardware || busy}
                aria-haspopup="dialog"
                title={portSettings.hardware
                  ? t('DTR/RTS、硬件复位、Break、热切波特率与烧录让口', 'DTR/RTS, reset, Break, live baud & suspend')
                  : t('连接串口后可用硬件控制', 'Connect port to use hardware controls')}
                onClick={() => setMenu({ ...menu, name: 'hardware' })}
              >
                {t('硬件控制', 'Hardware controls')}
              </MenuItem>
              <hr />
              <MenuItem icon={Pencil} onClick={() => { setMenu(undefined); portSettings.onEdit(); }}>
                {t('编辑设备画像 / 重命名', 'Edit profile / rename')}
              </MenuItem>
            </>
          )}
          {menu.name === 'speed' && (
            <>
              <div className="baud-entry">
                {onlineBaudOnly && (
                  <div className="baud-live-hint">
                    {t('在线切换波特率（不断链）', 'Live baud switch (stays connected)')}
                  </div>
                )}
                <label className="search-box">
                  <Search size={15} aria-hidden="true" />
                  <input
                    placeholder={t('自定义波特率...', 'Custom baud rate...')}
                    aria-label={t('自定义波特率', 'Custom baud rate')}
                    inputMode="numeric"
                    maxLength={7}
                    value={rate}
                    title={t('输入 50 到 4000000，按 Enter 应用', 'Enter 50 to 4000000 and press Enter to apply')}
                    aria-invalid={Boolean(rate) && !valid}
                    onChange={e => setRate(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        if (valid) apply({ baudrate: Number(rate) });
                      }
                    }}
                  />
                </label>
                {rate && !valid && (
                  <small>{t('请输入 50 到 4000000 之间的整数', 'Enter an integer from 50 to 4000000')}</small>
                )}
              </div>
              <hr />
              {[...new Set([...RATES, config.baudrate])]
                .sort((a, b) => a - b)
                .map(n => (
                  <MenuItem
                    key={n}
                    checked={n === config.baudrate}
                    onClick={() => apply({ baudrate: n })}
                  >
                    {n}
                  </MenuItem>
                ))}
            </>
          )}

          {menu.name === 'format' && (
            <>
              {FORMAT_PRESETS.map(preset => (
                <MenuItem
                  key={preset.label}
                  checked={format === preset.label}
                  onClick={() =>
                    apply({
                      bytesize: preset.bytesize,
                      parity: preset.parity,
                      stopbits: preset.stopbits,
                    })
                  }
                >
                  {preset.label}
                </MenuItem>
              ))}
              <hr />
              <MenuItem
                icon={SlidersHorizontal}
                onClick={() => {
                  setMenu(undefined);
                  setCustom({ ...config });
                }}
              >
                {t('自定义...', 'Custom...')}
              </MenuItem>
            </>
          )}

          {menu.name === 'flow' && (
            <>
              {(Object.keys(flows) as PortConfig['flow_control'][]).map(key => (
                <MenuItem
                  key={key}
                  checked={config.flow_control === key}
                  onClick={() => apply({ flow_control: key })}
                >
                  {flows[key][1]}
                </MenuItem>
              ))}
              <hr />
              <MenuItem checked={config.dtr} onClick={() => apply({ dtr: !config.dtr })}>
                {t('DTR 高电平', 'DTR high')}
              </MenuItem>
              <MenuItem
                checked={!hardware && config.rts}
                disabled={hardware}
                title={hardware ? t('硬件流控自动控制 RTS', 'Hardware flow control manages RTS automatically') : ''}
                onClick={() => apply({ rts: !config.rts })}
              >
                {t('RTS 高电平', 'RTS high')}
              </MenuItem>
            </>
          )}
        </Popup>
      )}

      {custom && !otherDisabled && (
        <Dialog title={t('自定义数据格式', 'Custom data format')} onClose={() => setCustom(undefined)}>
          <section>
            <div className="format-row">
              <span>{t('数据位', 'Data bits')}</span>
              {BYTESIZES.map(value => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={custom.bytesize === value}
                  onClick={() => setCustom({ ...custom, bytesize: value })}
                >
                  {value}
                </button>
              ))}
            </div>
            <div className="format-row">
              <span>{t('校验位', 'Parity')}</span>
              {PARITIES.map(value => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={custom.parity === value}
                  onClick={() => setCustom({ ...custom, parity: value })}
                >
                  {parityLabels[value]}
                </button>
              ))}
            </div>
            <div className="format-row">
              <span>{t('停止位', 'Stop bits')}</span>
              {STOPBITS.map(value => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={custom.stopbits === value}
                  onClick={() => setCustom({ ...custom, stopbits: value })}
                >
                  {value}
                </button>
              ))}
            </div>
          </section>
          <footer>
            <button type="button" onClick={() => setCustom(undefined)}>
              {t('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="accent"
              onClick={() => {
                apply({
                  bytesize: custom.bytesize,
                  parity: custom.parity,
                  stopbits: custom.stopbits,
                });
                setCustom(undefined);
              }}
            >
              {t('应用', 'Apply')}
            </button>
          </footer>
        </Dialog>
      )}
    </div>
  );
}
