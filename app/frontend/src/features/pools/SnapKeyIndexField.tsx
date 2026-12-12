import { MAX_KEY_INDEX } from '@canton-dex/client/wallets';
import { Input, Label } from '@openzeppelin/ui-components';
import { useId } from 'react';

/** The index of the Snap key that signs for the trader's registered party. */
export function SnapKeyIndexField({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>Wallet key index</Label>
      <Input
        id={id}
        type="number"
        min={0}
        max={MAX_KEY_INDEX}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
    </div>
  );
}
