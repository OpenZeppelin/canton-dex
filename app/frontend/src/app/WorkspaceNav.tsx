import { Button } from '@openzeppelin/ui-components';
import type { LucideIcon } from 'lucide-react';
import { createPortal } from 'react-dom';

/** One tab of a workspace: the section it opens, its icon and its text. */
export interface WorkspaceTab<T extends string> {
  section: T;
  Icon: LucideIcon;
  text: string;
}

/**
 * The tabs of a signed-in workspace in the header bar at `slot`, which the workspace renders so that it keeps its
 * state. Each tab is a button with an icon, and the open one is the current page.
 */
export function WorkspaceNav<T extends string>({
  slot,
  label,
  tabs,
  current,
  onSelect,
}: {
  slot: HTMLElement | null;
  label: string;
  tabs: readonly WorkspaceTab<T>[];
  current: T;
  onSelect: (section: T) => void;
}) {
  if (!slot) return null;
  return createPortal(
    <nav aria-label={label}>
      {tabs.map(({ section, Icon, text }) => (
        <Button
          key={section}
          type="button"
          variant="ghost"
          className="operator-tab"
          aria-current={current === section ? 'page' : undefined}
          onClick={() => {
            onSelect(section);
          }}
        >
          <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
          {text}
        </Button>
      ))}
    </nav>,
    slot,
  );
}
