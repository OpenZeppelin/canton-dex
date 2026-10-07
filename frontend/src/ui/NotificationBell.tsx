import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@openzeppelin/ui-components';
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  HISTORY_LIMIT,
  useNotifications,
  type AppNotification,
  type NotificationDestination,
} from '../app/notifications';
import { CopyField } from './CopyField';
import { Disclosure } from './Disclosure';

interface NotificationNavigation {
  onNavigate: (destination: NotificationDestination) => void;
  canNavigate?: (destination: NotificationDestination) => boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

function BellIcon() {
  return (
    <svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
      <path d="M10 21h4" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg className="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

const TONE_CLASS: Record<AppNotification['tone'], string> = {
  info: 'text-[var(--info)] bg-info-soft',
  success: 'text-[var(--success)] bg-[color-mix(in_oklab,var(--success)_10%,transparent)]',
  warning: 'text-[var(--warning)] bg-[color-mix(in_oklab,var(--warning)_10%,transparent)]',
  error: 'text-destructive bg-destructive/10',
};

function SeverityIcon({ tone }: { tone: AppNotification['tone'] }) {
  return (
    <span className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full ${TONE_CLASS[tone]}`}>
      <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {tone === 'success' ? (
          <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>
        ) : tone === 'warning' ? (
          <><path d="m12 3 10 18H2L12 3Z" /><path d="M12 9v4m0 4h.01" /></>
        ) : tone === 'error' ? (
          <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6m0-6-6 6" /></>
        ) : (
          <><circle cx="12" cy="12" r="9" /><path d="M12 11v6m0-10h.01" /></>
        )}
      </svg>
      <span className="sr-only">{tone}:</span>
    </span>
  );
}

function timestamp(createdAt: number): string {
  const date = new Date(createdAt);
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/** Session history belongs to the shell; opening it never clears unread news. */
export function NotificationBell({ onNavigate, canNavigate, triggerRef }: NotificationNavigation) {
  const { notifications, unread, markRead, markAllRead, dismiss, clear, dismissToast } = useNotifications();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const focusedControl = useRef<HTMLElement | null>(null);
  const dismissButtons = useRef(new Map<string, HTMLButtonElement>());
  const nextFocus = useRef<string | null | undefined>(undefined);
  const visible = notifications.filter((notice) => filter === 'all' || !notice.read);

  useLayoutEffect(() => {
    if (open && nextFocus.current !== undefined) {
      const button = nextFocus.current === null ? undefined : dismissButtons.current.get(nextFocus.current);
      (button ?? heading.current)?.focus();
    } else if (open && focusedControl.current && !focusedControl.current.isConnected) {
      heading.current?.focus();
    }
    nextFocus.current = undefined;
  });

  function adjacentNotice(id: string): string | null {
    const index = visible.findIndex((notice) => notice.id === id);
    return visible[index + 1]?.id ?? visible[index - 1]?.id ?? null;
  }

  function dismissNotice(id: string) {
    nextFocus.current = adjacentNotice(id);
    dismiss(id);
  }

  function readNotice(id: string) {
    nextFocus.current = null;
    markRead(id);
  }

  function readAll() {
    nextFocus.current = null;
    markAllRead();
  }

  function clearHistory() {
    nextFocus.current = null;
    setFilter('all');
    clear();
  }

  function view(notice: AppNotification) {
    if (!notice.destination || canNavigate?.(notice.destination) === false) return;
    markRead(notice.id);
    dismissToast();
    setOpen(false);
    onNavigate(notice.destination);
  }

  const trigger = (
    <Button ref={triggerRef} type="button" size="icon" variant="ghost" className="relative size-9 rounded-lg" aria-label={`Notifications${unread > 0 ? `, ${unread} unread` : ''}`}>
      <BellIcon />
      {unread > 0 ? (
        <span aria-hidden="true" className="bg-primary text-primary-foreground absolute -top-0.5 -right-0.5 flex min-w-4.5 items-center justify-center rounded-full border-2 border-background px-1 text-[10px] leading-4 font-semibold">
          {unread}
        </span>
      ) : null}
    </Button>
  );

  const panel = (
    <>
      <div className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3">
        <h2 id={headingId} ref={heading} tabIndex={-1} className="text-sm font-semibold">Notifications</h2>
        {notifications.length > 0 ? <span className="text-muted-foreground text-xs">{unread} unread</span> : null}
      </div>
      {notifications.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
          <div role="group" aria-label="Notification filter" className="bg-surface flex items-center gap-0.5 rounded-md p-0.5">
            {(['all', 'unread'] as const).map((value) => (
              <Button key={value} type="button" size="sm" variant={filter === value ? 'secondary' : 'ghost'} aria-pressed={filter === value} className="h-7 px-2.5 text-xs" onClick={() => setFilter(value)}>
                {value === 'all' ? 'All' : 'Unread'}
              </Button>
            ))}
          </div>
          <div className="flex gap-0.5">
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={unread === 0} onClick={readAll}>Mark all read</Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={notifications.every((notice) => notice.retained)} onClick={clearHistory}>Clear</Button>
          </div>
        </div>
      ) : null}
      <div className="min-h-0 max-h-[min(28rem,60vh)] overflow-y-auto overscroll-contain">
        {visible.length === 0 ? (
          <div className="text-muted-foreground flex flex-col items-center gap-2 px-4 py-10 text-xs">
            <BellIcon />
            <p>{filter === 'unread' ? 'No unread notifications' : 'No notifications yet'}</p>
          </div>
        ) : (
          <ul aria-label="Notifications" className="divide-y">
            {visible.map((notice) => (
              <li key={notice.id} className={`flex items-start gap-2.5 px-3.5 py-3 ${notice.read ? '' : 'bg-primary-soft/40'}`}>
                <SeverityIcon tone={notice.tone} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <p className={`text-sm leading-normal ${notice.read ? 'font-medium' : 'font-semibold'}`}>
                      {notice.title}
                      {!notice.read ? <span className="sr-only"> (unread)</span> : null}
                    </p>
                    {!notice.retained ? <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          ref={(button) => {
                            if (button) dismissButtons.current.set(notice.id, button);
                            else dismissButtons.current.delete(notice.id);
                          }}
                          type="button" size="icon" variant="ghost" className="text-muted-foreground -mt-1 -mr-1 size-7 shrink-0" aria-label={`Dismiss: ${notice.title}`} onClick={() => dismissNotice(notice.id)}
                        >
                          <CloseIcon />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="left" sideOffset={6}>Dismiss notification</TooltipContent>
                    </Tooltip> : null}
                  </div>
                  {notice.detail ? <p className="text-muted-foreground mt-0.5 text-xs leading-normal wrap-anywhere">{notice.detail}</p> : null}
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <time dateTime={new Date(notice.createdAt).toISOString()} title={new Date(notice.createdAt).toLocaleString()} className="text-muted-foreground mr-auto text-[11px]">
                      {timestamp(notice.createdAt)}
                    </time>
                    {!notice.read ? <Button type="button" size="sm" variant="ghost" className="h-6 px-1.5 text-xs" aria-label={`Mark read: ${notice.title}`} onClick={() => readNotice(notice.id)}>Mark read</Button> : null}
                    {notice.destination && canNavigate?.(notice.destination) !== false ? <Button type="button" size="sm" variant="ghost" className="text-primary h-6 px-1.5 text-xs" aria-label={`View: ${notice.title}`} onClick={() => view(notice)}>View</Button> : null}
                  </div>
                  {notice.contract ? (
                    <div className="mt-2">
                      <Disclosure summary="Details">
                        <CopyField label={notice.contract.label} value={notice.contract.value} />
                      </Disclosure>
                    </div>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="text-muted-foreground shrink-0 border-t px-4 py-2 text-center text-[11px]">
        {notifications.some((notice) => notice.retained) ? 'Current session · Ongoing successions and recent updates' : `Current session · Last ${HISTORY_LIMIT} notifications`}
      </p>
    </>
  );

  return (
    <TooltipProvider delayDuration={150} disableHoverableContent>
      <Popover modal={false} open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          align="end" sideOffset={8} aria-labelledby={headingId} className="notification-popover shadow-float flex max-h-[var(--radix-popover-content-available-height)] w-[min(26rem,calc(100vw-2rem))] flex-col overflow-hidden p-0"
          onFocusCapture={(event) => { focusedControl.current = event.target as HTMLElement; }}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) focusedControl.current = null;
          }}
        >
          {panel}
        </PopoverContent>
      </Popover>
    </TooltipProvider>
  );
}

/** One short announcement; the full detail remains available in the bell. */
export function NotificationToast({ onNavigate, canNavigate, triggerRef }: NotificationNavigation) {
  const { notifications, latest, markRead, dismissToast, setToastPaused } = useNotifications();
  // Keep the same control under keyboard focus, even if its notice leaves the bounded history.
  const [held, setHeld] = useState<AppNotification | null>(null);
  const focusedControl = useRef<HTMLElement | null>(null);
  const notice = held ?? latest;
  const more = notifications.filter((item) => !item.read && item.id !== notice?.id).length;

  useEffect(() => () => setToastPaused(false), [setToastPaused]);

  useLayoutEffect(() => {
    // Removing a focused control (for example after access changes) does not emit blur.
    if (!focusedControl.current || focusedControl.current.isConnected) return;
    focusedControl.current = null;
    triggerRef?.current?.focus();
    setHeld(null);
    setToastPaused(false);
  });

  function dismiss() {
    triggerRef?.current?.focus();
    dismissToast(notice?.id);
    setHeld(null);
    setToastPaused(false);
  }

  function view() {
    if (!notice?.destination || canNavigate?.(notice.destination) === false) return;
    markRead(notice.id);
    dismiss();
    onNavigate(notice.destination);
  }

  return (
    <div
      role="status" aria-live="polite" aria-atomic="true" aria-label="Updates" className="pointer-events-none fixed right-4 bottom-4 left-4 z-[1200] sm:left-auto sm:w-80"
      onFocusCapture={(event) => {
        focusedControl.current = event.target as HTMLElement;
        setHeld(notice);
        setToastPaused(true);
      }}
      onBlurCapture={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        focusedControl.current = null;
        setHeld(null);
        setToastPaused(false);
      }}
    >
      {notice ? (
        <div key={notice.id} className="bg-card shadow-float pointer-events-auto flex items-start gap-2.5 rounded-lg border p-3.5">
          <SeverityIcon tone={notice.tone} />
          <div className="min-w-0 flex-1">
            <p className="text-xs leading-normal font-semibold">{notice.title}</p>
            {more > 0 ? <p className="text-muted-foreground mt-0.5 text-xs">{more} more in Notifications</p> : null}
            {notice.destination && canNavigate?.(notice.destination) !== false ? <Button type="button" size="sm" variant="ghost" className="text-primary mt-1 h-6 px-0 text-xs" aria-label={`View: ${notice.title}`} onClick={view}>View</Button> : null}
          </div>
          <Button type="button" size="icon" variant="ghost" className="text-muted-foreground -mt-1 -mr-1 size-6 shrink-0" aria-label={`Dismiss notification: ${notice.title}`} onClick={dismiss}>
            <CloseIcon />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
