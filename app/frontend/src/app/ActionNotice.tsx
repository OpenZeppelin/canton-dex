import type { ReactNode } from 'react';

/**
 * A step the user has to take before they can go on, such as connecting the wallet of their party. It looks like the
 * compact warning `Banner`, but stays a paragraph: the `Banner` is always an alert, which a lasting hint is not.
 */
export function ActionNotice({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-800">
      {children}
    </p>
  );
}
