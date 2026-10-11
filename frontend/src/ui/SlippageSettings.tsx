import { Button, Popover, PopoverContent, PopoverTrigger } from '@openzeppelin/ui-components';
import { TextControl } from './Field';

const PRESETS = [10, 50, 100] as const;
export const DEFAULT_SLIPPAGE_BPS = '50';

/** The UI uses percentages; the API and custom input keep whole basis points. */
export function SlippageSettings({
  value,
  onChange,
  disabled = false,
  error,
  label = 'Maximum slippage (bps)',
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  error?: string;
  label?: string;
}) {
  const percent = /^\d{1,4}$/.test(value.trim()) ? `${Number(value.trim()) / 100}%` : 'Custom';
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          disabled={disabled}
          aria-label={`Request settings, slippage ${percent}`}
          className="dx-slippage-trigger"
        >
          Slippage {percent}
          <svg viewBox="0 0 20 20" fill="none" width="16" height="16" aria-hidden="true">
            <path
              d="M3 5h14M3 10h14M3 15h14M7 3v4m6 1v4m-6 1v4"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="dx-slippage-popover">
        <h3 className="font-semibold text-sm">Slippage tolerance</h3>
        <p className="text-muted-foreground text-xs mt-1">Sets the minimum you agree to receive.</p>
        <div className="flex gap-2 my-4">
          {PRESETS.map((bps) => (
            <Button
              key={bps}
              type="button"
              variant={value.trim() === String(bps) ? 'default' : 'outline'}
              size="sm"
              disabled={disabled}
              className="flex-1"
              aria-pressed={value.trim() === String(bps)}
              onClick={() => onChange(String(bps))}
            >
              {bps / 100}%
            </Button>
          ))}
        </div>
        <TextControl
          label={label}
          value={value}
          inputMode="numeric"
          disabled={disabled}
          error={error}
          onChange={(event) => onChange(event.target.value)}
        />
      </PopoverContent>
    </Popover>
  );
}
