import { CardContent } from '@openzeppelin/ui-components';
import { useKeyIndex } from '../../app/runtime';
import type { PartyPreparation } from '../../lib/api/types';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { Disclosure } from '../../ui/Disclosure';
import { TextControl } from '../../ui/Field';
import { Mono } from '../../ui/Mono';
import { isKeyIndex, MAX_KEY_INDEX } from '../../wallet/types';
import { SNAP_ID, SNAP_VERSION_RANGE } from '../../wallet/snap';
import '../tokens/account-tokens.css';

/** Which Canton key index the wallet signs with, beside the key the party is registered to. */
export function SigningKey({ party }: { party: PartyPreparation | null }) {
  const [keyIndex, setKeyIndex] = useKeyIndex();
  return (
    <Card>
      <CardHeader title="Signing key" actions={<StatusBadge label={`Index ${keyIndex}`} />} />
      <CardContent className="account-key-content">
        <Disclosure summary="Key details">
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
          <DataList
            items={[
              { label: 'Registered party', value: <Mono>{party?.partyId ?? 'Not registered'}</Mono> },
              {
                label: 'Registered key',
                value: <Mono>{party?.publicKeyFingerprint ?? 'Not registered'}</Mono>,
              },
              {
                label: 'Snap',
                value: (
                  <Mono>
                    {SNAP_ID}@{SNAP_VERSION_RANGE}
                  </Mono>
                ),
              },
            ]}
          />
        </Disclosure>
      </CardContent>
    </Card>
  );
}
