import { createVikiPatchrightContext } from './vikiPatchrightBrowser.ts';

type ProxyConfig = { server: string; username?: string; password?: string } | null;

type SessionEntry = {
  browser: any;
  context: any;
  profileDir: string;
};

export type TvSessionLease = SessionEntry & {
  reused: boolean;
  release: () => void;
};

const sessions = new Map<string, SessionEntry>();
const sessionTails = new Map<string, Promise<void>>();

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
    const reused = Boolean(entry);

    if (!entry) {
      entry = await createVikiPatchrightContext(
        chromium,
        devices,
        proxy,
        profileKey(service, credentialEmail),
        { forcePersistentProfile: true }
      );
      sessions.set(key, entry);
      entry.context.once?.('close', () => sessions.delete(key));
    }

    return {
      ...entry,
      reused,
      release: () => {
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
