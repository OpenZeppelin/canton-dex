import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

export type NotificationDestination =
  | 'new-pool-proposals'
  | 'operator-pools'
  | 'operator-onboardings'
  | 'trader-onboarding'
  | 'trader-swap'
  | 'trader-liquidity'
  | 'trader-faucet'
  | 'operator-settlement'
  | 'active-successions'
  | 'operator-succession';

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
}

interface NotificationCommands {
  publish: (inputs: readonly NotificationInput[]) => void;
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
export const HISTORY_LIMIT = 50;
const RECENT_EVENT_LIMIT = 5_000;
const TOAST_DURATION_MS = 7_000;

/** Session memory only. The runtime remounts it when the identity or client changes. */
export function NotificationProvider({ children }: { children: ReactNode }) {
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [latestId, setLatestId] = useState<string | null>(null);
  const [toastPaused, setToastPaused] = useState(false);
  const [revision, setRevision] = useState(0);
  const seen = useRef(new Set<string>());
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  // Inputs arrive oldest first; the newest becomes the toast and heads the history.
  const publish = useCallback((inputs: readonly NotificationInput[]) => {
    if (!active.current) return;
    const fresh: AppNotification[] = [];
    for (const input of inputs) {
      if (seen.current.has(input.id)) continue;
      seen.current.add(input.id);
      fresh.push({ ...input, tone: input.tone ?? 'info', createdAt: Date.now(), read: false });
    }
    if (fresh.length === 0) return;
    while (seen.current.size > RECENT_EVENT_LIMIT) seen.current.delete(seen.current.values().next().value!);
    const newestFirst = fresh.reverse();
    setNotifications((current) => [...newestFirst, ...current].slice(0, HISTORY_LIMIT));
    setLatestId(newestFirst[0]!.id);
  }, []);

  const markRead = useCallback((id: string) => {
    setNotifications((current) => current.map((notice) => notice.id === id ? { ...notice, read: true } : notice));
  }, []);
  const markAllRead = useCallback(() => {
    setNotifications((current) => current.map((notice) => ({ ...notice, read: true })));
  }, []);
  const dismiss = useCallback((id: string) => {
    setNotifications((current) => current.filter((notice) => notice.id !== id));
    setLatestId((current) => current === id ? null : current);
  }, []);
  const clear = useCallback(() => {
    setNotifications([]);
    setLatestId(null);
  }, []);
  const dismissToast = useCallback((id?: string) => {
    setLatestId((current) => id === undefined || current === id ? null : current);
  }, []);
  const refresh = useCallback(() => {
    if (active.current) setRevision((current) => current + 1);
  }, []);

  useEffect(() => {
    if (latestId === null || toastPaused) return;
    const timer = setTimeout(dismissToast, TOAST_DURATION_MS);
    return () => clearTimeout(timer);
  }, [latestId, toastPaused, dismissToast]);

  const value = useMemo<Notifications>(() => ({
    notifications,
    unread: notifications.filter((notice) => !notice.read).length,
    latest: notifications.find((notice) => notice.id === latestId) ?? null,
    publish, markRead, markAllRead, dismiss, clear, dismissToast, setToastPaused, revision, refresh,
  }), [notifications, latestId, publish, markRead, markAllRead, dismiss, clear, dismissToast, revision, refresh]);
  const commands = useMemo<NotificationCommands>(() => ({ publish, refresh }), [publish, refresh]);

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

/** Actions also run outside the app shell, so a notification store is optional here. */
export function useNotificationRefresh(): () => void {
  return useContext(NotificationCommandsContext)?.refresh ?? idleRefresh;
}
