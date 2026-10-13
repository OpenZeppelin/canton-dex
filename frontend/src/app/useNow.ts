import { useEffect, useState } from 'react';

/** Reads the current clock on every render, ticking while a visible countdown is active. */
export function useNow(active: boolean): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = () => tick((value) => value + 1);
    const stop = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = () => {
      stop();
      if (document.visibilityState === 'hidden') return;
      update();
      timer = setInterval(update, 1000);
    };
    if (document.visibilityState !== 'hidden') timer = setInterval(update, 1000);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active]);
  return Date.now();
}
