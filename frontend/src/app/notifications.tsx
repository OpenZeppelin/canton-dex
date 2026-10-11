import type { RequestType } from '@canton-dex/client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

export type NotificationDestination =
  | 'new-pool-proposals'
  | 'operator-pools'
  | 'operator-onboardings'
  | 'trader-onboarding'
  | 'trader-swap'
  | 'swap-activity'
  | 'trader-liquidity'
  | 'trader-faucet'
  | 'trader-pools'
  | 'operator-settlement'
  | 'operator-access'
  | 'succession-invitation'
  | 'active-pools'
  | { kind: 'settlement'; poolId: string }
  | { kind: 'request'; type: RequestType; requestId: string; poolId: string };

export type NotificationTone = 'info' | 'success' | 'warning' | 'error';

/** A domain transition, before it receives a session-wide identity. */
export interface EventNotice {
  kind: string;
  title: string;
  detail?: string;
  tone?: NotificationTone;
  contract?: { label: string; value: string };
}

export interface NotificationInput {
  id: string;
  title: string;
  detail?: string;
  tone?: NotificationTone;
  contract?: { label: string; value: string };
  destination?: NotificationDestination;
}

export interface AppNotification extends Omit<NotificationInput, 'tone'> {
  tone: NotificationTone;
  createdAt: number;
  read: boolean;
  retained: boolean;
}

interface NotificationCommands {
  publish: (inputs: readonly NotificationInput[]) => void;
  retain: (ids: readonly string[]) => void;
  refresh: () => void;
}

interface Notifications extends NotificationCommands {
  notifications: readonly AppNotification[];
  unread: number;
  latest: AppNotification | null;
  markRead: (id: string) => void;
  markAllRead: () => void;
  dismiss: (id: string) => void;
  clear: () => void;
  dismissToast: (id?: string) => void;
  setToastPaused: (paused: boolean) => void;
  revision: number;
}

const NotificationContext = createContext<Notifications | null>(null);
const NotificationCommandsContext = createContext<NotificationCommands | null>(null);
const HISTORY_LIMIT = 50;
const RECENT_EVENT_LIMIT = 5_000;
const TOAST_DURATION_MS = 7_000;

function boundedHistory(notices: AppNotification[]): AppNotification[] {
  const remaining = Math.max(0, HISTORY_LIMIT - notices.filter((notice) => notice.retained).length);
  let historical = 0;
  return notices.filter((notice) => notice.retained || historical++ < remaining);
}

/** Session memory only. The runtime remounts it when the identity or client changes. */
export function NotificationProvider({ children }: { children: ReactNode }) {
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [latestId, setLatestId] = useState<string | null>(null);
  const [toastPaused, setToastPaused] = useState(false);
  const [revision, setRevision] = useState(0);
  const seen = useRef(new Set<string>());
  const retainedIds = useRef(new Set<string>());
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  // Inputs arrive oldest first; the newest becomes the toast and heads the history.
  const publish = useCallback((inputs: readonly NotificationInput[]) => {
    if (!active.current) return;
    const fresh: AppNotification[] = [];
    for (const input of inputs) {
      if (seen.current.has(input.id)) continue;
      seen.current.add(input.id);
      fresh.push({
        ...input,
        tone: input.tone ?? 'info',
        createdAt: Date.now(),
        read: false,
        retained: retainedIds.current.has(input.id),
      });
    }
    if (fresh.length === 0) return;
    for (const id of seen.current) {
      if (seen.current.size <= RECENT_EVENT_LIMIT) break;
      if (!retainedIds.current.has(id)) seen.current.delete(id);
    }
    const newestFirst = fresh.reverse();
    setNotifications((current) => boundedHistory([...newestFirst, ...current]));
    setLatestId(newestFirst[0]!.id);
  }, []);

  // The owning source replaces this set from each authoritative snapshot.
  const retain = useCallback((ids: readonly string[]) => {
    if (!active.current) return;
    retainedIds.current = new Set(ids);
    setNotifications((current) =>
      boundedHistory(
        current.map((notice) => {
          const retained = retainedIds.current.has(notice.id);
          return notice.retained === retained ? notice : { ...notice, retained };
        }),
      ),
    );
  }, []);

  const markRead = useCallback((id: string) => {
    setNotifications((current) => current.map((notice) => (notice.id === id ? { ...notice, read: true } : notice)));
  }, []);
  const markAllRead = useCallback(() => {
    setNotifications((current) => current.map((notice) => ({ ...notice, read: true })));
  }, []);
  const dismiss = useCallback((id: string) => {
    if (retainedIds.current.has(id)) return;
    setNotifications((current) => current.filter((notice) => notice.id !== id));
    setLatestId((current) => (current === id ? null : current));
  }, []);
  const clear = useCallback(() => {
    setNotifications((current) => current.filter((notice) => retainedIds.current.has(notice.id)));
    setLatestId(null);
  }, []);
  const dismissToast = useCallback((id?: string) => {
    setLatestId((current) => (id === undefined || current === id ? null : current));
  }, []);
  const refresh = useCallback(() => {
    if (active.current) setRevision((current) => current + 1);
  }, []);

  useEffect(() => {
    if (latestId === null || toastPaused) return;
    const timer = setTimeout(dismissToast, TOAST_DURATION_MS);
    return () => clearTimeout(timer);
  }, [latestId, toastPaused, dismissToast]);

  const value = useMemo<Notifications>(
    () => ({
      notifications,
      unread: notifications.filter((notice) => !notice.read).length,
      latest: notifications.find((notice) => notice.id === latestId) ?? null,
      publish,
      retain,
      markRead,
      markAllRead,
      dismiss,
      clear,
      dismissToast,
      setToastPaused,
      revision,
      refresh,
    }),
    [notifications, latestId, publish, retain, markRead, markAllRead, dismiss, clear, dismissToast, revision, refresh],
  );
  const commands = useMemo<NotificationCommands>(() => ({ publish, retain, refresh }), [publish, retain, refresh]);

  return (
    <NotificationCommandsContext.Provider value={commands}>
      <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>
    </NotificationCommandsContext.Provider>
  );
}

export function useNotifications(): Notifications {
  const notifications = useContext(NotificationContext);
  if (!notifications) throw new Error('useNotifications requires a NotificationProvider');
  return notifications;
}

const idleRefresh = () => {};

/** Producers publish without subscribing to changes in notification history. */
export function useNotificationPublish(): NotificationCommands['publish'] {
  const commands = useContext(NotificationCommandsContext);
  if (!commands) throw new Error('useNotificationPublish requires a NotificationProvider');
  return commands.publish;
}

/** Keep current invitations reachable until their source confirms resolution. */
export function useNotificationRetention(): NotificationCommands['retain'] {
  const commands = useContext(NotificationCommandsContext);
  if (!commands) throw new Error('useNotificationRetention requires a NotificationProvider');
  return commands.retain;
}

/** Actions also run outside the app shell, so a notification store is optional here. */
export function useNotificationRefresh(): () => void {
  return useContext(NotificationCommandsContext)?.refresh ?? idleRefresh;
}
