import { Button } from '@openzeppelin/ui-components';
import { formatBasisPoints, TOLERANCE_PRESETS_BPS } from './helpers';

/**
 * The slippage tolerance presets as one segmented control, with the chosen one pressed. Every ticket shows the same
 * control. Picking the chosen one again changes nothing.
 */
export function TolerancePicker({
  toleranceBps,
  disabled,
  onChange,
  className,
}: {
  toleranceBps: number;
  disabled: boolean;
  onChange: (toleranceBps: number) => void;
  /** Adds the layout of the place it sits in, such as a row of the swap options. */
  className?: string;
}) {
  return (
    <fieldset className={className ? `tolerance-picker ${className}` : 'tolerance-picker'}>
      <legend>Slippage tolerance</legend>
      <div>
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
