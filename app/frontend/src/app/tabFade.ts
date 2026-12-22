import { useCallback, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';

/** Mark the document and the changing panel while a tab change fades. `global.css` styles only these. */
const fadingDocumentClass = 'tab-panel-fade';
const fadingPanelClass = 'tab-panel-fading';

let activeFade: ViewTransition | undefined;

const canFade = () =>
  'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Shows another tab: the panel fades out, then the panel of the new tab fades in. Only the panel takes part, so the
 * tabs and headers change at once and stay in place. A change during a fade ends that fade and shows the latest tab at
 * once. Without view transitions or with reduced motion, the panel changes at once. Returns the fade, if one starts.
 */
function fadePanel(panel: HTMLElement | null, show: () => void) {
  if (activeFade || !panel || !canFade()) {
    activeFade?.skipTransition();
    show();
    return undefined;
  }
  const root = document.documentElement;
  root.classList.add(fadingDocumentClass);
  panel.classList.add(fadingPanelClass);
  const transition = document.startViewTransition(() => {
    flushSync(show);
  });
  activeFade = transition;
  const end = () => {
    activeFade = undefined;
    root.classList.remove(fadingDocumentClass);
    panel.classList.remove(fadingPanelClass);
  };
  // A skipped fade rejects `ready`, but the tab still changes.
  void transition.ready.catch(() => undefined);
  void transition.finished.then(end, end);
  return transition;
}

/**
 * Tab selection with a fade of the tab panel. Put `panel` on the element that holds the tab panels and not the tabs, so
 * the element stays across tab changes. `selectTab` ignores the tab that is selected or about to show, so a repeated
 * choice does not fade the panel again, and the latest choice wins.
 */
export function useTabFade<T>(tab: T, setTab: (tab: T) => void) {
  const panel = useRef<HTMLDivElement>(null);
  const fade = useRef<ViewTransition>(undefined);
  const mounted = useRef(false);
  // The tab chosen last, and the tab last given to `setTab` or received from it.
  const requested = useRef(tab);
  const shown = useRef(tab);

  useEffect(() => {
    requested.current = tab;
    shown.current = tab;
  }, [tab]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const attachPanel = useCallback((element: HTMLDivElement | null) => {
    panel.current = element;
    return () => {
      panel.current = null;
      // A panel that leaves ends its fade, so no capture of it stays on the screen.
      fade.current?.skipTransition();
    };
  }, []);

  const selectTab = useCallback(
    (next: T) => {
      if (next === requested.current) return;
      requested.current = next;
      fade.current = fadePanel(panel.current, () => {
        // A skipped fade still calls this. After an interruption or once the component has left, it changes nothing.
        if (!mounted.current || shown.current === requested.current) return;
        shown.current = requested.current;
        setTab(requested.current);
      });
    },
    [setTab],
  );

  return { panel: attachPanel, selectTab };
}
