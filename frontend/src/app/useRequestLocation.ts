import { useEffect, useRef } from 'react';
import type { AsyncResult } from './useAsync';

/** Return to request history once its asynchronous content is ready. */
export function useRequestLocation(
  restore: boolean,
  reads: readonly Pick<AsyncResult<unknown>, 'data' | 'error'>[],
  onChange?: (requests: boolean) => void,
) {
  const history = useRef<HTMLDivElement>(null);
  const restorePending = useRef(restore);
  const ready = reads.every((read) => read.data !== undefined || read.error !== undefined);
  // A retry can mount the history without changing readiness.
  useEffect(() => {
    if (!restorePending.current || !ready || !history.current) return;
    restorePending.current = false;
    history.current.scrollIntoView({ block: 'start' });
  });

  useEffect(() => {
    if (!onChange) return;
    const remember = (event: Event) => {
      const element = history.current;
      if (!element || restorePending.current) return;
      const target = event.target;
      if (target instanceof Element && !target.contains(element)) return;
      const documentScroll = target === document || target === document.documentElement || target === document.body;
      const scroller = documentScroll ? document.scrollingElement ?? document.documentElement : target instanceof Element ? target : null;
      const height = documentScroll ? window.innerHeight : scroller?.clientHeight || window.innerHeight;
      const top = documentScroll ? 0 : scroller?.getBoundingClientRect().top ?? 0;
      const bounds = element.getBoundingClientRect();
      const atBottom = scroller && scroller.scrollTop > 0 &&
        scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
      const visible = bounds.bottom > top && bounds.top < top + height;
      const requests = bounds.top <= top + height / 2 || !!(atBottom && visible);
      if (requests !== restore) onChange(requests);
    };
    document.addEventListener('scroll', remember, true);
    return () => document.removeEventListener('scroll', remember, true);
  }, [onChange, restore]);
  return history;
}
