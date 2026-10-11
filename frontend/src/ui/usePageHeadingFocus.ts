import { useEffect, useRef } from 'react';

/** Focus a visible page title on entry, or when its navigation key changes. */
export function usePageHeadingFocus(autoFocus = true, focusKey?: string | number) {
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (autoFocus && !heading.current?.closest('[hidden], [inert], [aria-hidden="true"]')) {
      heading.current?.focus();
    }
  }, [autoFocus, focusKey]);

  return heading;
}
