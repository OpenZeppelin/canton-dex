import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import type { DexClient } from '../lib/api/port';
import {
  venueErrorCode,
  type DepositRequest,
  type SubmitSignatureInput,
  type Swap,
  type WithdrawalRequest,
} from '../lib/api/types';
import { useLive } from './useAsync';

interface Submission {
  poolId: string;
  input: SubmitSignatureInput;
  pending: boolean;
}

interface SignedSubmissions<R> {
  entries: Readonly<Record<string, Submission>>;
  refusals: Readonly<Record<string, Error>>;
  send: (requestId: string, poolId: string, input: SubmitSignatureInput) => Promise<R | undefined>;
  retry: (requestId: string) => Promise<R | undefined>;
  forget: (requestId: string) => void;
  refuse: (requestId: string, error: unknown) => void;
}

interface Submissions {
  swaps: SignedSubmissions<Swap>;
  deposits: SignedSubmissions<DepositRequest>;
  withdrawals: SignedSubmissions<WithdrawalRequest>;
}

const Context = createContext<Submissions | null>(null);

/** Signed inputs stay in this account's memory until the venue admits or definitively refuses them. */
function useSubmissions<R extends { status: string }>(
  submit: (input: SubmitSignatureInput) => Promise<R>,
): SignedSubmissions<R> {
  const live = useLive();
  const [entries, setEntries] = useState<Readonly<Record<string, Submission>>>({});
  const [refusals, setRefusals] = useState<Readonly<Record<string, Error>>>({});
  const current = useRef(entries);
  const run = useRef(submit);
  run.current = submit;
  const remember = useCallback(
    (next: Readonly<Record<string, Submission>>) => {
      current.current = next;
      if (live()) setEntries(next);
    },
    [live],
  );
  const forget = useCallback(
    (requestId: string) => {
      if (!current.current[requestId]) return;
      const next = { ...current.current };
      delete next[requestId];
      remember(next);
    },
    [remember],
  );
  const refuse = useCallback(
    (requestId: string, cause: unknown) => {
      if (live())
        setRefusals((known) => ({ ...known, [requestId]: cause instanceof Error ? cause : new Error(String(cause)) }));
      forget(requestId);
    },
    [forget, live],
  );
  const send = useCallback(
    async (requestId: string, poolId: string, input: SubmitSignatureInput) => {
      const previous = current.current[requestId];
      if (previous?.pending || !live()) return;
      const sent = { poolId, input: previous?.input ?? input, pending: true };
      setRefusals((known) => {
        if (!known[requestId]) return known;
        const next = { ...known };
        delete next[requestId];
        return next;
      });
      remember({ ...current.current, [requestId]: sent });
      try {
        const result = await run.current(sent.input);
        if (result.status !== 'PREPARED') forget(requestId);
        return result;
      } catch (cause) {
        const code = venueErrorCode(cause);
        // Expiry is decided under the venue's admission lock; pause or access refusals cannot rule out an earlier send.
        if (code === 'PREPARATION_EXPIRED' || code === 'DEADLINE_ELAPSED') refuse(requestId, cause);
        throw cause;
      } finally {
        if (current.current[requestId] === sent)
          remember({ ...current.current, [requestId]: { ...sent, pending: false } });
      }
    },
    [forget, live, refuse, remember],
  );
  const retry = useCallback(
    async (requestId: string) => {
      const previous = current.current[requestId];
      if (previous) return send(requestId, previous.poolId, previous.input);
    },
    [send],
  );
  return { entries, refusals, send, retry, forget, refuse };
}

/** The surrounding account provider remounts this cache on identity or client changes. */
export function SignedSubmissionsProvider({ client, children }: { client: DexClient | null; children: ReactNode }) {
  const swaps = useSubmissions((input) => client!.swaps.submit(input));
  const deposits = useSubmissions((input) => client!.lp.submitDeposit(input));
  const withdrawals = useSubmissions((input) => client!.lp.submitWithdrawal(input));
  return <Context.Provider value={{ swaps, deposits, withdrawals }}>{children}</Context.Provider>;
}

export function useSignedSubmissions(): Submissions {
  const value = useContext(Context);
  if (!value) throw new Error('Signed submissions require a DexProvider');
  return value;
}
