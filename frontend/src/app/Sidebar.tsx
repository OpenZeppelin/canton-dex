import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@openzeppelin/ui-components';
import {
  ArrowLeftRight,
  BookOpen,
  CirclePlus,
  ClipboardList,
  Droplets,
  KeyRound,
  Layers3,
  ListChecks,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelsTopLeft,
  ShieldCheck,
  Sun,
  UserRound,
  WalletCards,
  type LucideIcon,
} from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { FAUCET_SECTION } from '../features/tokens/navigation';
import { Mark } from './Mark';
import { useIsCompact } from './useMediaQuery';

interface SidebarProps<Id extends string> {
  /** A `parent` nests the item under that item's row. */
  items: readonly { id: Id; label: string; group?: string; parent?: Id }[];
  activeId: Id | undefined;
  onSelect: (id: Id) => void;
  docs: { active: boolean; onSelect: () => void };
  account: (close: () => void) => ReactNode;
  toolbar?: ReactNode;
  dark: boolean;
  onToggleTheme: () => void;
}

const COLLAPSED_KEY = 'canton-dex.sidebar';
const ICONS: Record<string, LucideIcon> = {
  'trader-swap': ArrowLeftRight,
  'trader-pools': Layers3,
  'trader-liquidity': WalletCards,
  'trader-dashboard': PanelsTopLeft,
  'trader-key-index': KeyRound,
  [FAUCET_SECTION]: Droplets,
  'operator-pools': Layers3,
  'operator-access': ShieldCheck,
  'operator-settlement': ListChecks,
  'active-pools': Layers3,
  'new-pool-proposals': CirclePlus,
  docs: BookOpen,
};

function storedCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === 'collapsed';
  } catch {
    return false;
  }
}

function NavRow({
  id,
  label,
  current,
  rail,
  nested = false,
  onSelect,
}: {
  id: string;
  label: string;
  current: boolean;
  rail: boolean;
  nested?: boolean;
  onSelect: () => void;
}) {
  const Icon = ICONS[id] ?? ClipboardList;
  const button = (
    <Button
      variant="ghost"
      className={nested ? 'dx-sidebar-row dx-sidebar-subrow' : 'dx-sidebar-row'}
      aria-current={current ? 'page' : undefined}
      onClick={onSelect}
    >
      <Icon size={18} aria-hidden="true" />
      <span className={rail ? 'sr-only' : undefined}>{label}</span>
    </Button>
  );
  return rail ? (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  ) : (
    button
  );
}

export function Sidebar<Id extends string>({
  items,
  activeId,
  onSelect,
  docs,
  account,
  toolbar,
  dark,
  onToggleTheme,
}: SidebarProps<Id>) {
  const compact = useIsCompact();
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(storedCollapsed);
  const [accountOpen, setAccountOpen] = useState(false);
  const column = useRef<HTMLElement>(null);
  const compactRef = useRef(compact);
  compactRef.current = compact;
  const rail = !compact && collapsed;
  const primary = items.filter((item) => !item.group && !item.parent);
  const groups = [...new Set(items.flatMap((item) => (item.group ? [item.group] : [])))];

  useEffect(() => {
    if (!compact && open) setOpen(false);
  }, [compact, open]);

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      window.localStorage.setItem(COLLAPSED_KEY, next ? 'collapsed' : 'expanded');
    } catch {
      // The preference still applies for this visit when storage is unavailable.
    }
  };
  const select = (action: () => void) => {
    action();
    setOpen(false);
  };
  const navRow = (item: SidebarProps<Id>['items'][number], nested = false) => (
    <NavRow
      key={item.id}
      id={item.id}
      label={item.label}
      current={!docs.active && activeId === item.id}
      rail={rail}
      nested={nested}
      onSelect={() => select(() => onSelect(item.id))}
    />
  );
  const row = (item: SidebarProps<Id>['items'][number]) => (
    <Fragment key={item.id}>
      {navRow(item)}
      {items.filter((child) => child.parent === item.id).map((child) => navRow(child, true))}
    </Fragment>
  );
  const brand = (
    <div className="dx-brand">
      <Mark />
      <span className={rail ? 'sr-only' : undefined}>
        Canton<span className="dx-brand-suffix">DEX</span>
      </span>
    </div>
  );
  const navigation = (
    <TooltipProvider delayDuration={150}>
      <div className="dx-sidebar-header">
        {brand}
        {compact ? null : (
          <Button
            variant="ghost"
            size="icon"
            className="dx-sidebar-toggle"
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={toggleCollapsed}
          >
            {collapsed ? (
              <PanelLeftOpen size={18} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={18} aria-hidden="true" />
            )}
          </Button>
        )}
      </div>
      <div className="dx-sidebar-navigation">
        {primary.length ? <nav aria-label="Sections">{primary.map(row)}</nav> : null}
        {groups.map((group) => (
          <nav key={group} aria-label={group}>
            <span className={rail ? 'dx-sidebar-divider' : 'dx-sidebar-group'} aria-hidden={rail || undefined}>
              {rail ? null : group}
            </span>
            {items.filter((item) => item.group === group && !item.parent).map(row)}
          </nav>
        ))}
        <nav aria-label="Developer">
          <span className={rail ? 'dx-sidebar-divider' : 'dx-sidebar-group'} aria-hidden={rail || undefined}>
            {rail ? null : 'Developer'}
          </span>
          <NavRow id="docs" label="Docs" current={docs.active} rail={rail} onSelect={() => select(docs.onSelect)} />
        </nav>
      </div>
    </TooltipProvider>
  );
  const controls = (
    <div className="dx-header-controls">
      {toolbar}
      <Button
        variant="ghost"
        size="icon"
        className="dx-header-icon"
        aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}
        onClick={onToggleTheme}
      >
        {dark ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
      </Button>
      <Popover open={accountOpen} onOpenChange={setAccountOpen}>
        <PopoverTrigger asChild>
          <Button variant="outline" size="icon" className="dx-account-trigger" aria-label="Account and settings">
            <UserRound size={17} aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          side={compact ? 'bottom' : rail ? 'right' : 'top'}
          align="end"
          role="dialog"
          aria-label="Account and settings"
          className="dx-account-menu"
        >
          {account(() => setAccountOpen(false))}
        </PopoverContent>
      </Popover>
    </div>
  );

  if (!compact) {
    return (
      <aside ref={column} className="dx-sidebar" data-collapsed={rail || undefined} aria-label="Workspace navigation">
        {navigation}
        <div className="dx-sidebar-footer">{controls}</div>
      </aside>
    );
  }
  return (
    <header className="dx-mobile-bar">
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <Button variant="ghost" size="icon" className="dx-header-icon" aria-label="Menu">
            <Menu size={20} aria-hidden="true" />
          </Button>
        </DialogTrigger>
        <DialogContent
          className="dx-sidebar-drawer"
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (compactRef.current) return;
            event.preventDefault();
            column.current?.querySelector<HTMLElement>('nav button')?.focus({ preventScroll: true });
          }}
        >
          <DialogTitle className="sr-only">Navigation</DialogTitle>
          {navigation}
        </DialogContent>
      </Dialog>
      {brand}
      {controls}
    </header>
  );
}
