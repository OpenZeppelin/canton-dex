import { useEffect, useState } from 'react';

/** Must agree with the wide breakpoint (901px) in styles/tokens.css. */
export const COMPACT_MAX_PX = 900;

export function useIsCompact(): boolean {
  const query = `(max-width: ${COMPACT_MAX_PX}px)`;
  const [compact, setCompact] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return compact;
}
