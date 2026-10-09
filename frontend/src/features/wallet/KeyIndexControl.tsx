import { useKeyIndex } from '../../app/runtime';
import { TextControl } from '../../ui/Field';
import { isKeyIndex, MAX_KEY_INDEX } from '../../wallet/types';

/** Which Canton key index the wallet signs with for the rest of the session. */
export function KeyIndexControl() {
  const [keyIndex, setKeyIndex] = useKeyIndex();
  return (
    <TextControl
      label="Canton key index"
      type="number"
      min={0}
      max={MAX_KEY_INDEX}
      controlClassName="h-8 text-xs"
      value={String(keyIndex)}
      onChange={(event) => {
        const next = Number(event.target.value);
        if (isKeyIndex(next)) setKeyIndex(next);
      }}
    />
  );
}
