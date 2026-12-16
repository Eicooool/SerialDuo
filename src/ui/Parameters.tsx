import { useState, type MouseEvent } from 'react';
import { ChevronDown, Gauge, Search, SlidersHorizontal, ToggleRight } from 'lucide-react';
import type { PortConfig } from '../bridge';
import { Dialog, MenuItem, Popup } from './Popup';
import { useText } from './i18n';

const rates = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1500000, 3000000];

interface ParametersProps {
  config: PortConfig;
  onChange: (value: PortConfig) => void;
  disabled?: boolean;
}

export function Parameters({ config, onChange, disabled }: ParametersProps) {
  const t = useText();
  const flows = {
    none: [t('无', 'None'), t('无 (None)', 'None')],
    rtscts: [t('硬件', 'Hardware'), t('硬件流控 (RTS/CTS)', 'Hardware (RTS/CTS)')],
    xonxoff: [t('软件', 'Software'), t('软件流控 (XON/XOFF)', 'Software (XON/XOFF)')],
  };
  const parity: Record<string, string> = {
    N: t('无', 'None'), E: t('偶', 'Even'), O: t('奇', 'Odd'), M: t('标记', 'Mark'), S: t('空格', 'Space'),
  };
  const high = t('高', 'High'), low = t('低', 'Low');
  const [menu, setMenu] = useState<{ name: string; anchor: HTMLButtonElement }>();
  const [custom, setCustom] = useState<PortConfig>();
  const [rate, setRate] = useState('');
  const valid = /^\d+$/.test(rate) && +rate >= 50 && +rate <= 4000000;
  const format = config.bytesize + config.parity + config.stopbits;
  const hardware = config.flow_control === 'rtscts';

  function trigger(name: string) {
    return {
      'aria-expanded': menu?.name === name,
      disabled, type: 'button' as const,
      onClick(e: MouseEvent<HTMLButtonElement>) {
        setMenu(menu?.name === name ? undefined : { name, anchor: e.currentTarget });
        setRate('');
      },
    };
  }
  function apply(values: Partial<PortConfig>) {
    if (!disabled) onChange({ ...config, ...values });
    setMenu(undefined);
  }

  function choices(name: string, field: 'parity' | 'bytesize' | 'stopbits', values: (number|string)[]) {
    if (!custom) return;
    return <div className="format-row"><span>{name}</span>
      {values.map(value => <button type="button" key={value} aria-pressed={custom[field] === value}
        onClick={() => setCustom({ ...custom, [field]: value })}>{typeof value === 'string' ? parity[value] : value}</button>)}
    </div>;
  }

  return <div className="param-bar">
    <button {...trigger('speed')}><Gauge size={17} />{t('波特率', 'Baud')} <b>{config.baudrate}</b><ChevronDown size={16} /></button>
    <button {...trigger('format')}><SlidersHorizontal size={17} />{t('数据格式', 'Format')} <b>{format}</b><ChevronDown size={16} /></button>
    <button {...trigger('flow')} title={'DTR ' + (config.dtr ? high : low) + ' · RTS ' + (hardware ? t('自动', 'Auto') : config.rts ? high : low)}>
      <ToggleRight size={17} />{t('流控', 'Flow')} <b>{flows[config.flow_control][0]}</b><ChevronDown size={16} />
    </button>
    {menu && !disabled && <Popup anchor={menu.anchor} width={menu.name === 'format' ? 180 : 230} onClose={() => setMenu(undefined)}>
      {menu.name === 'speed' && <>
        <div className="baud-entry">
          <label className="search-box"><Search size={16} />
            <input placeholder={t('自定义波特率...', 'Custom baud rate...')} inputMode="numeric" maxLength={7} value={rate}
              title={t('输入 50 到 4000000，按 Enter 应用', 'Enter 50 to 4000000 and press Enter to apply')} aria-invalid={!!rate && !valid}
              onChange={e => setRate(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (valid) apply({ baudrate: +rate });
                }
              }} />
          </label>
          {rate && !valid && <small>{t('请输入 50 到 4000000 之间的整数', 'Enter an integer from 50 to 4000000')}</small>}
        </div>
        <hr />
        {[...new Set([...rates, config.baudrate])].sort((a, b) => a - b).map(n =>
          <MenuItem key={n} checked={n === config.baudrate} onClick={() => apply({ baudrate: n })}>{n}</MenuItem>)}
      </>}
      {menu.name === 'format' && <>
        {['8N1', '8E1', '8O1', '7E1'].map(value =>
          <MenuItem key={value} checked={format === value}
            onClick={() => apply({ bytesize: +value[0], parity: value[1], stopbits: 1 })}>{value}</MenuItem>)}
        <hr />
        <MenuItem icon={SlidersHorizontal} onClick={() => { setMenu(undefined); setCustom(config); }}>{t('自定义...', 'Custom...')}</MenuItem>
      </>}
      {menu.name === 'flow' && <>
        {(Object.keys(flows) as PortConfig['flow_control'][]).map(key =>
          <MenuItem key={key} checked={config.flow_control === key}
            onClick={() => apply({ flow_control: key })}>{flows[key][1]}</MenuItem>)}
        <hr />
        <MenuItem checked={config.dtr} onClick={() => apply({ dtr: !config.dtr })}>{t('DTR 高电平', 'DTR high')}</MenuItem>
        <MenuItem checked={!hardware && config.rts} disabled={hardware}
          title={hardware ? t('硬件流控自动控制 RTS', 'Hardware flow control manages RTS automatically') : ''}
          onClick={() => apply({ rts: !config.rts })}>{t('RTS 高电平', 'RTS high')}</MenuItem>
      </>}
    </Popup>}
    {custom && !disabled && <Dialog title={t('自定义数据格式', 'Custom data format')} onClose={() => setCustom(undefined)}>
      <section>
        {choices(t('数据位', 'Data bits'), 'bytesize', [5, 6, 7, 8])}
        {choices(t('校验位', 'Parity'), 'parity', Object.keys(parity))}
        {choices(t('停止位', 'Stop bits'), 'stopbits', [1, 1.5, 2])}
      </section>
      <footer>
        <button type="button" onClick={() => setCustom(undefined)}>{t('取消', 'Cancel')}</button>
        <button type="button" className="accent" onClick={() => { apply(custom); setCustom(undefined); }}>{t('应用', 'Apply')}</button>
      </footer>
    </Dialog>}
  </div>;
}
