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
  ChevronDown,
  ChevronRight,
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
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { FAUCET_SECTION } from '../features/tokens/navigation';
import { Mark } from './Mark';
import { useIsCompact } from './useMediaQuery';

interface NavItem<Id extends string> {
  id: Id;
  label: string;
  group?: string;
  parent?: Id;
}

interface SidebarProps<Id extends string> {
  /** A `parent` nests the item in that row's collapsible group. */
  items: readonly NavItem<Id>[];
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

function NavBranch<Id extends string>({
  item,
  childItems,
  activeId,
  rail,
  onSelect,
}: {
  item: NavItem<Id>;
  childItems: readonly NavItem<Id>[];
  activeId: Id | undefined;
  rail: boolean;
  onSelect: (id: Id) => void;
}) {
  const childId = childItems.find((child) => child.id === activeId)?.id;
  const [expanded, setExpanded] = useState(childId !== undefined);
  const childrenId = useId();

  useEffect(() => {
    if (childId !== undefined) setExpanded(true);
  }, [childId]);

  const toggleLabel = `${expanded ? 'Collapse' : 'Expand'} ${item.label}`;
  return (
    <div className="dx-sidebar-branch">
      <div className="dx-sidebar-parent">
        <NavRow
          id={item.id}
          label={item.label}
          current={activeId === item.id}
          rail={rail}
          onSelect={() => onSelect(item.id)}
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="dx-sidebar-disclosure"
              aria-label={toggleLabel}
              aria-expanded={expanded}
              aria-controls={childrenId}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">{toggleLabel}</TooltipContent>
        </Tooltip>
      </div>
      <div id={childrenId} className="dx-sidebar-children" hidden={!expanded}>
        {childItems.map((child) => (
          <NavRow
            key={child.id}
            id={child.id}
            label={child.label}
            current={activeId === child.id}
            rail={rail}
            nested
            onSelect={() => onSelect(child.id)}
          />
        ))}
      </div>
    </div>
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
  const navRow = (item: SidebarProps<Id>['items'][number]) => (
    <NavRow
      key={item.id}
      id={item.id}
      label={item.label}
      current={!docs.active && activeId === item.id}
      rail={rail}
      onSelect={() => select(() => onSelect(item.id))}
    />
  );
  const row = (item: SidebarProps<Id>['items'][number]) => {
    const children = items.filter((child) => child.parent === item.id);
    return children.length ? (
      <NavBranch
        key={item.id}
        item={item}
        childItems={children}
        activeId={docs.active ? undefined : activeId}
        rail={rail}
        onSelect={(id) => select(() => onSelect(id))}
      />
    ) : (
      navRow(item)
    );
  };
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
