import { createVikiPatchrightContext } from './vikiPatchrightBrowser.ts';

type ProxyConfig = { server: string; username?: string; password?: string } | null;

type SessionEntry = {
  browser: any;
  context: any;
  profileDir: string;
  lastUsedAt: number;
  inUse: boolean;
  idleTimer?: NodeJS.Timeout;
};

export type TvSessionLease = SessionEntry & {
  reused: boolean;
  release: () => void;
};

const sessions = new Map<string, SessionEntry>();
const sessionTails = new Map<string, Promise<void>>();
const SESSION_IDLE_TTL_MS = 15 * 60 * 1000; // Mantém sessão quente por 15 min para respostas rápidas, fechando depois para liberar RAM
const MAX_CACHED_SESSIONS = 2;

const isSessionAlive = (entry: SessionEntry | undefined): boolean => {
  if (!entry) return false;
  try {
    if (entry.browser?.isConnected && !entry.browser.isConnected()) return false;
    const pages = entry.context?.pages?.();
    return Array.isArray(pages);
  } catch {
    return false;
  }
};

const closeSessionEntry = async (key: string, entry: SessionEntry) => {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  sessions.delete(key);
  try {
    await entry.context?.close?.();
  } catch { }
  try {
    await entry.browser?.close?.();
  } catch { }
};

const scheduleIdleClose = (key: string, entry: SessionEntry) => {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
  }
  entry.idleTimer = setTimeout(() => {
    const current = sessions.get(key);
    if (current === entry && !entry.inUse) {
      void closeSessionEntry(key, entry);
    }
  }, SESSION_IDLE_TTL_MS);
  entry.idleTimer.unref?.();
};

const evictOldestIdleIfNeeded = async () => {
  while (sessions.size >= MAX_CACHED_SESSIONS) {
    let oldestKey: string | null = null;
    let oldestEntry: SessionEntry | null = null;
    for (const [k, v] of sessions.entries()) {
      if (v.inUse) continue;
      if (!oldestEntry || v.lastUsedAt < oldestEntry.lastUsedAt) {
        oldestKey = k;
        oldestEntry = v;
      }
    }
    if (!oldestKey || !oldestEntry) break;
    await closeSessionEntry(oldestKey, oldestEntry);
  }
};

const profileKey = (service: 'iqiyi' | 'viki', credentialEmail: string): string => {
  const normalizedEmail = String(credentialEmail || '').trim().toLowerCase();
  return service === 'iqiyi' ? `iqiyi_${normalizedEmail}` : normalizedEmail;
};

const sessionKey = (service: 'iqiyi' | 'viki', credentialEmail: string): string =>
  `${service}:${String(credentialEmail || '').trim().toLowerCase()}`;

export const acquireTvSession = async (
  service: 'iqiyi' | 'viki',
  credentialEmail: string,
  chromium: any,
  devices: any,
  proxy: ProxyConfig
): Promise<TvSessionLease> => {
  const key = sessionKey(service, credentialEmail);
  const previousTail = sessionTails.get(key) || Promise.resolve();
  await previousTail.catch(() => undefined);

  let releaseLock: (() => void) | undefined;
  const currentTail = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  sessionTails.set(key, currentTail);

  try {
    let entry = sessions.get(key);
    if (entry && !isSessionAlive(entry)) {
      await closeSessionEntry(key, entry);
      entry = undefined;
    }
    const reused = Boolean(entry);

    if (!entry) {
      await evictOldestIdleIfNeeded();
      const created = await createVikiPatchrightContext(
        chromium,
        devices,
        proxy,
        profileKey(service, credentialEmail),
        { forcePersistentProfile: true }
      );
      entry = {
        ...created,
        lastUsedAt: Date.now(),
        inUse: true
      };
      sessions.set(key, entry);
      entry.context.once?.('close', () => {
        if (entry?.idleTimer) clearTimeout(entry.idleTimer);
        if (sessions.get(key) === entry) sessions.delete(key);
      });
    } else {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      entry.inUse = true;
      entry.lastUsedAt = Date.now();
    }

    const activeEntry = entry;
    return {
      ...activeEntry,
      reused,
      release: () => {
        activeEntry.inUse = false;
        activeEntry.lastUsedAt = Date.now();
        scheduleIdleClose(key, activeEntry);
        releaseLock?.();
        if (sessionTails.get(key) === currentTail) sessionTails.delete(key);
      }
    };
  } catch (error) {
    releaseLock?.();
    if (sessionTails.get(key) === currentTail) sessionTails.delete(key);
    throw error;
  }
};
