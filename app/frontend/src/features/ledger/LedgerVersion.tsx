import type { DexClient } from '@canton-dex/client';
import { Button } from '@openzeppelin/ui-components';
import { useState, useTransition } from 'react';

export function LedgerVersion({ client }: { client: DexClient }) {
  const [message, setMessage] = useState('');
  const [loading, startTransition] = useTransition();

  function loadVersion() {
    startTransition(async () => {
      try {
        const { version } = await client.getLedgerVersion();
        setMessage(`Canton Ledger API ${version}`);
      } catch {
        setMessage('Could not get the ledger version. Please try again.');
      }
    });
  }

  return (
    <>
      <Button type="button" disabled={loading} onClick={loadVersion}>
        Get ledger version
      </Button>
      <output>{loading ? 'Checking ledger version…' : message}</output>
    </>
  );
}
