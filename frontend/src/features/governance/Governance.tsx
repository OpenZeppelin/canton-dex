import { useSignedInClient } from '../../app/runtime';
import { useAction, useAsync, type AsyncResult } from '../../app/useAsync';
import type { GovernanceStatus } from '../../lib/api/types';
import { shortParty } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Mono } from '../../ui/Mono';

export type Names = ReadonlyMap<string, string>;

export function namesOf(venue: GovernanceStatus): Names {
  return new Map(
    [...venue.candidates, ...venue.traders].map((party) => [party.partyId, party.displayName]),
  );
}

export function PendingBadge() {
  return <StatusBadge tone="progress" dot label="Pending" />;
}

export function PartyName({ id, names }: { id: string; names: Names }) {
  return names.get(id) ?? <Mono>{shortParty(id)}</Mono>;
}

/** A party by the name the venue gives it, with the identifier a reader can compare. */
export function Party({ id, names }: { id: string; names: Names }) {
  const name = names.get(id);
  if (!name) return <Mono>{id}</Mono>;
  return (
    <span className="flex flex-col wrap-anywhere">
      {name}
      <Mono>{id}</Mono>
    </span>
  );
}

/**
 * Pool assignments and invitations stay current while a DVV or operator is signed in.
 */
export function useGovernance(
  enabled: boolean,
  accountId: string | undefined,
): AsyncResult<GovernanceStatus> {
  const client = useSignedInClient();
  return useAsync((signal) => client!.governance.status({ signal }), [client, accountId], {
    pollWhile: () => true,
    enabled: enabled && client !== null,
    retryInitialError: true,
  });
}

/** Refresh even after a failed response: the venue may have recorded the action. */
export function useGovernanceAction(status: AsyncResult<GovernanceStatus>) {
  const change = useAction(async (work: () => Promise<void>) => {
    await work();
    return true;
  });

  async function act(work: () => Promise<void>): Promise<boolean> {
    const done = await change.perform(work);
    status.reload();
    return done === true;
  }

  return { ...change, act };
}
