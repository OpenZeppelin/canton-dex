import { Button } from '@openzeppelin/ui-components';
import { formatBasisPoints, TOLERANCE_PRESETS_BPS } from './helpers';

/** The tolerance presets a trader picks from, with the chosen one pressed. Picking the chosen one again changes nothing. */
export function TolerancePicker({
  toleranceBps,
  disabled,
  onChange,
}: {
  toleranceBps: number;
  disabled: boolean;
  onChange: (toleranceBps: number) => void;
}) {
  return (
    <fieldset className="grid gap-2">
      <legend className="pool-caption">Tolerance</legend>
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
