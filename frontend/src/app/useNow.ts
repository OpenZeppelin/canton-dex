import { useEffect, useState } from 'react';

/** Reads the current clock on every render, with a timer while a countdown is active. */
export function useNow(active: boolean): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return Date.now();
}
