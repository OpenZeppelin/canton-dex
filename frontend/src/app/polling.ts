/** Passive screens discover external changes once a minute; actions refresh immediately. */
export const BACKGROUND_POLL_MS = 60_000;
export const MAX_POLL_BACKOFF_MS = BACKGROUND_POLL_MS;
/** Signed submissions and work already executing are observed until their outcome is known. */
export const PENDING_OPERATION_POLL_MS = 3_000;
/** Only a visible queue with runnable work keeps its execution preview fresh. */
export const ACTIVE_PREVIEW_POLL_MS = 10_000;

export function pollingInterval(pending: boolean): number {
  return pending ? PENDING_OPERATION_POLL_MS : BACKGROUND_POLL_MS;
}
