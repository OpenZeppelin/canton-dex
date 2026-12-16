import { useEffect, useReducer } from 'react';

// Browser timers take a signed 32-bit delay in milliseconds.
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Tells whether the clock has reached `timeMs`. Each render reads the clock, so a new time never keeps the result of an
 * earlier time. A timer renders the caller again when the time comes, also without other updates. A time later than
 * the longest browser timer takes more than one timer.
 */
export function useTimeReached(timeMs: number | undefined, getTimeMs = Date.now) {
  const reached = timeMs !== undefined && getTimeMs() >= timeMs;
  const [checks, checkAgain] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (timeMs === undefined || reached) return;
    const timer = setTimeout(checkAgain, Math.min(timeMs - getTimeMs(), MAX_TIMER_MS));
    return () => {
      clearTimeout(timer);
    };
  }, [timeMs, reached, checks, getTimeMs]);
  return reached;
}
