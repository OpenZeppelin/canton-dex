import { Banner, Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@openzeppelin/ui-components';
import { useAsync } from '../../app/useAsync';
import { useWalletConnection } from '../../app/walletConnection';
import { discoverCipWallets } from '../../wallet/cip';

export function WalletPicker() {
  const connection = useWalletConnection();
  const { pickerOpen, pendingAccounts, connecting } = connection;
  const candidates = useAsync(() => discoverCipWallets(), [pickerOpen], { enabled: pickerOpen });

  return (
    <Dialog open={pickerOpen} onOpenChange={(open) => { if (!open) connection.cancel(); }}>
      <DialogContent aria-describedby={undefined} onCloseAutoFocus={(event) => { event.preventDefault(); connection.returnFocus(); }}>
        <DialogHeader><DialogTitle>{pendingAccounts ? 'Choose an account' : 'Connect wallet'}</DialogTitle></DialogHeader>
        {connection.error && <Banner variant="error" dismissible={false}>{connection.error.message}</Banner>}
        {connecting && <p role="status">Waiting for your wallet…</p>}
        <div className="grid gap-3">
          {pendingAccounts ? (
            <>
              <p className="break-all text-sm">Network: {pendingAccounts.networkId}</p>
              {pendingAccounts.accounts.map((account) => (
                <Button key={account.partyId} variant="secondary" className="h-auto flex-col items-start whitespace-normal py-3 text-left" disabled={connecting} onClick={() => { connection.selectAccount(account.partyId); }}>
                  <span>{account.hint || 'Account'}</span>
                  <span className="break-all text-xs font-normal">{account.partyId}</span>
                </Button>
              ))}
            </>
          ) : (
            <>
              <Button variant="secondary" disabled={connecting} onClick={() => { void connection.connectSnap(); }}>MetaMask + Canton Snap</Button>
              {candidates.data?.map((candidate) => (
                <Button key={candidate.id} variant="secondary" disabled={connecting} onClick={() => { void connection.connectCip(candidate); }}>{candidate.name}</Button>
              ))}
              {candidates.error && <p role="alert">Could not discover browser wallets. Try reopening this dialog.</p>}
            </>
          )}
        </div>
        <DialogFooter><Button variant="ghost" onClick={() => { connection.cancel(); }}>Cancel</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function WalletConnection() {
  const connection = useWalletConnection();
  const session = connection.session;
  return (
    <div className="grid gap-3">
      {connection.error && !connection.pickerOpen && <Banner variant="error" dismissible={false}>{connection.error.message}</Banner>}
      {session && <p>{session.kind === 'snap' ? 'MetaMask + Canton Snap' : session.connection.name} connected.</p>}
      {session?.kind === 'cip103' && (
        <dl className="grid gap-1 break-all text-sm"><dt>Party</dt><dd>{session.account.partyId}</dd><dt>Network</dt><dd>{session.networkId}</dd></dl>
      )}
      <Button variant={session ? 'secondary' : 'default'} aria-disabled={connection.connecting} onClick={(event) => {
        if (session) connection.disconnect();
        else connection.openPicker(event.currentTarget);
      }}>{session ? 'Disconnect wallet' : 'Connect wallet'}</Button>
      {!session && connection.connecting && !connection.pickerOpen && <p role="status">Finish or dismiss the open wallet prompt before reconnecting.</p>}
    </div>
  );
}
