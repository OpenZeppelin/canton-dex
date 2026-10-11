import {
  Banner,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  LoadingButton,
} from '@openzeppelin/ui-components';
import { useState, type ComponentProps } from 'react';
import { useDexClient } from '../../app/runtime';
import { useAction, useLive } from '../../app/useAsync';
import type { PoolSummary } from '../../lib/api/types';

type RequestPoolAccessButtonProps = Pick<
  ComponentProps<typeof LoadingButton>,
  'variant' | 'className' | 'aria-label'
> & {
  pool: Pick<PoolSummary, 'poolId' | 'name'>;
  disabled?: boolean;
  requested?: boolean;
  onRequested: () => void;
};

export function RequestPoolAccessButton({
  pool,
  disabled = false,
  requested = false,
  onRequested,
  ...buttonProps
}: RequestPoolAccessButtonProps) {
  const client = useDexClient();
  const live = useLive();
  const request = useAction(() => client.pools.requestAccess(pool.poolId));
  const [open, setOpen] = useState(false);

  async function confirm() {
    if (disabled || requested) return;
    if ((await request.perform()) && live()) {
      setOpen(false);
      onRequested();
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (request.pending) return;
        if (nextOpen) request.clearError();
        setOpen(nextOpen);
      }}
    >
      <DialogTrigger asChild>
        <LoadingButton {...buttonProps} loading={request.pending} disabled={disabled || requested || request.pending}>
          {requested ? 'Access requested' : 'Request access'} <span aria-hidden="true">→</span>
        </LoadingButton>
      </DialogTrigger>
      <DialogContent className="dx-flow-dialog sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Request pool access?</DialogTitle>
          <DialogDescription>Send an access request for {pool.name} to its operator.</DialogDescription>
        </DialogHeader>
        {request.error ? (
          <Banner variant="error" size="compact" dismissible={false}>
            {request.error.message}
          </Banner>
        ) : null}
        <DialogFooter>
          <Button variant="ghost" disabled={request.pending} onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <LoadingButton
            loading={request.pending}
            disabled={disabled || requested || request.pending}
            onClick={confirm}
          >
            Request access
          </LoadingButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
