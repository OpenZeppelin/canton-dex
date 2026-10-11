import { Button, Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@openzeppelin/ui-components';
import type { ReactNode } from 'react';

/**
 * A table row's full detail, opened from a button in the row.
 *
 * The detail gets the dialog's width rather than one cell's, so results and
 * identifiers stay readable and the row stays one line tall. The trigger is
 * what the kit returns focus to on close.
 */
export function DetailDialog({
  title,
  label,
  children,
  defaultOpen = false,
}: {
  title: string;
  /** The button's accessible name, which says whose detail it opens. */
  label: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <Dialog defaultOpen={defaultOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={label}>
          Details
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="detail-dialog dx-flow-dialog sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}
