import { createDexClient } from '@canton-dex/client';
import { Mark } from './app/Mark';
import { LedgerVersion } from './features/ledger/LedgerVersion';

const client = createDexClient({ baseUrl: '/api' });

export function App() {
  return (
    <>
      <Mark />
      <LedgerVersion client={client} />
      {/* TODO: Show pools when the client exposes them. */}
    </>
  );
}
