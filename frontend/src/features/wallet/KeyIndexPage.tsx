import { useKeyIndex } from '../../app/runtime';
import { Card } from '../../ui/Card';
import { TextControl } from '../../ui/Field';
import { PageHeader } from '../../ui/PageHeader';
import { isKeyIndex, MAX_KEY_INDEX } from '../../wallet/types';

/** Which Canton key index the wallet signs with for the rest of the session. */
export function KeyIndexPage() {
  const [keyIndex, setKeyIndex] = useKeyIndex();
  return (
    <div className="flex flex-col gap-6 fade-in">
      <PageHeader
        eyebrow="Account overview"
        title="Canton key index"
        description="MetaMask signs with the key at this index. Use the index you registered your party with."
      />
      <Card padded className="max-w-md">
        <TextControl
          label="Canton key index"
          type="number"
          min={0}
          max={MAX_KEY_INDEX}
          value={String(keyIndex)}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (isKeyIndex(next)) setKeyIndex(next);
          }}
        />
      </Card>
    </div>
  );
}
