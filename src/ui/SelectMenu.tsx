import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { MenuItem, Popup } from './Popup';

export const ENCODING_OPTIONS = [
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'gb18030', label: 'GB18030' },
  { value: 'latin-1', label: 'LATIN-1' },
] as const;

interface SelectMenuProps<V extends string | number> {
  'aria-label': string;
  value: V;
  options: readonly { value: V; label: string; lang?: string }[];
  onChange: (value: V) => void;
  disabled?: boolean;
  title?: string;
  className?: string;
  displayValue?: string;
  menuWidth?: number;
}

export function SelectMenu<V extends string | number>({
  'aria-label': label, value, options, onChange, disabled, title, className = '', displayValue, menuWidth = 218,
}: SelectMenuProps<V>) {
  const [anchor, setAnchor] = useState<HTMLButtonElement>();
  const selected = options.find(option => option.value === value);
  const text = selected?.label ?? (String(value) || label);
  const inactive = disabled || options.length === 0;
  return (
    <>
      <button
        type="button"
        className={`sd-select sd-soft-pill ${className}`}
        value={value}
        title={title ?? text}
        aria-label={label}
        aria-description={text}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        disabled={inactive}
        onClick={e => setAnchor(anchor ? undefined : e.currentTarget)}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setAnchor(e.currentTarget);
          }
        }}
      >
        <span>{displayValue ?? text}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {anchor && (
        <Popup className="sd-select-menu" anchor={anchor} ariaLabel={label} width={menuWidth} onClose={() => setAnchor(undefined)}>
          {options.map(option => (
            <MenuItem
              key={option.value}
              value={option.value}
              title={option.label}
              lang={option.lang}
              role="menuitemradio"
              checked={option.value === value}
              disabled={inactive}
              data-focus={option === (selected ?? options[0]) || undefined}
              onFocus={e => e.currentTarget.scrollIntoView({ block: 'nearest' })}
              onClick={() => {
                // Return focus before a selection can switch the active terminal pane.
                anchor.focus({ preventScroll: true });
                setAnchor(undefined);
                if (option.value !== value) onChange(option.value);
              }}
            >
              {option.label}
            </MenuItem>
          ))}
        </Popup>
      )}
    </>
  );
}
