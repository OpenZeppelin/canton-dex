import { Button } from '@openzeppelin/ui-components';
import { formatBasisPoints, TOLERANCE_PRESETS_BPS } from './helpers';

/** The tolerance presets a trader picks from, with the chosen one pressed. Picking the chosen one again changes nothing. */
export function TolerancePicker({
  toleranceBps,
  disabled,
  onChange,
  label = 'Tolerance',
  className = 'grid gap-2',
}: {
  toleranceBps: number;
  disabled: boolean;
  onChange: (toleranceBps: number) => void;
  label?: string;
  /** Replaces the layout of the legend above the presets. */
  className?: string;
}) {
  return (
    <fieldset className={className}>
      <legend className="pool-caption">{label}</legend>
      <div className="flex gap-2">
        {TOLERANCE_PRESETS_BPS.map((preset) => (
          <Button
            key={preset}
            type="button"
            size="sm"
            variant={preset === toleranceBps ? 'secondary' : 'ghost'}
            aria-pressed={preset === toleranceBps}
            disabled={disabled}
            onClick={() => {
              if (preset !== toleranceBps) onChange(preset);
            }}
          >
            {formatBasisPoints(preset)}
          </Button>
        ))}
      </div>
    </fieldset>
  );
}
