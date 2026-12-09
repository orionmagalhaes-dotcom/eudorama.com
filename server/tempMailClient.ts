export type TempMailProvider = 'mail.tm' | 'guerrillamail';

export interface TempMailInbox {
  provider: TempMailProvider;
  address: string;
  token: string;
  password?: string;
  createdAt: string;
}

export interface TempMailMessageSummary {
  id: string;
  from: string;
  subject: string;
  intro?: string;
  createdAt?: string;
}

export interface TempMailMessageDetail {
  id: string;
  from: string;
  subject: string;
  text: string;
  html: string;
}

export interface VerificationEmailResult {
  found: boolean;
  subject?: string;
  from?: string;
  verificationUrl?: string;
  verificationCode?: string;
  snippet?: string;
  rawMessageCount?: number;
}

const MAIL_TM_BASE = 'https://api.mail.tm';
const GUERRILLA_BASE = 'https://api.guerrillamail.com/ajax.php';
const REQUEST_TIMEOUT_MS = 12_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const randomAlphaNum = (len: number): string => {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
};

const fetchJson = async (url: string, init: RequestInit = {}): Promise<any> => {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Accept: 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const detail = parsed?.detail || parsed?.message || parsed?.['hydra:description'] || text.slice(0, 200);
    throw new Error(`HTTP ${res.status} (${url}): ${detail}`);
  }
  return parsed;
};

const createMailTmInbox = async (): Promise<TempMailInbox> => {
  const domainsData = await fetchJson(`${MAIL_TM_BASE}/domains`);
  const members: any[] = Array.isArray(domainsData)
    ? domainsData
    : Array.isArray(domainsData?.['hydra:member'])
      ? domainsData['hydra:member']
      : [];
  const activeDomains = members.filter((d) => d && typeof d.domain === 'string' && d.isActive !== false);
  if (activeDomains.length === 0) {
    throw new Error('Nenhum dominio ativo disponivel na API mail.tm');
  }

  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const domainObj = activeDomains[Math.floor(Math.random() * activeDomains.length)];
    const address = `eudorama${randomAlphaNum(6)}@${domainObj.domain}`;
    const password = `Eu@${randomAlphaNum(10)}9`;

    try {
      await fetchJson(`${MAIL_TM_BASE}/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, password }),
      });

      const tokenData = await fetchJson(`${MAIL_TM_BASE}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, password }),
      });

      const token = String(tokenData?.token || '').trim();
      if (!token) {
        throw new Error('Token JWT vazio retornado por mail.tm');
      }

      return {
        provider: 'mail.tm',
        address,
        token,
        password,
        createdAt: new Date().toISOString(),
      };
    } catch (err) {
      lastError = err;
      await sleep(500);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Falha ao criar conta no mail.tm');
};

const createGuerrillaInbox = async (): Promise<TempMailInbox> => {
  const data = await fetchJson(`${GUERRILLA_BASE}?f=get_email_address&lang=pt`);
  const address = String(data?.email_addr || '').trim();
  const token = String(data?.sid_token || '').trim();
  if (!address || !token) {
    throw new Error('Resposta invalida ao criar email temporario no GuerrillaMail');
  }
  return {
    provider: 'guerrillamail',
    address,
    token,
    createdAt: new Date().toISOString(),
  };
};

export const createTempMailInbox = async (preferredProvider?: TempMailProvider): Promise<TempMailInbox> => {
  if (preferredProvider === 'guerrillamail') {
    return createGuerrillaInbox();
  }
  if (preferredProvider === 'mail.tm') {
    return createMailTmInbox();
  }

  try {
    return await createMailTmInbox();
  } catch (mailTmErr: any) {
    console.warn('[TempMail] Falha no mail.tm, usando guerrillamail fallback:', mailTmErr?.message || mailTmErr);
    return createGuerrillaInbox();
  }
};

export const listTempMailMessages = async (inbox: TempMailInbox): Promise<TempMailMessageSummary[]> => {
  if (inbox.provider === 'mail.tm') {
    const data = await fetchJson(`${MAIL_TM_BASE}/messages`, {
      headers: { Authorization: `Bearer ${inbox.token}` },
    });
    const list: any[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.['hydra:member'])
        ? data['hydra:member']
        : [];
    return list.map((m) => ({
      id: String(m.id || ''),
      from: String(m.from?.address || m.from?.name || ''),
      subject: String(m.subject || ''),
      intro: String(m.intro || ''),
      createdAt: String(m.createdAt || ''),
    }));
  }

  const data = await fetchJson(
    `${GUERRILLA_BASE}?f=get_email_list&offset=0&sid_token=${encodeURIComponent(inbox.token)}`
  );
  const list: any[] = Array.isArray(data?.list) ? data.list : [];
  return list
    .filter((m) => {
      const id = String(m.mail_id || '');
      const from = String(m.mail_from || '').toLowerCase();
      return id !== '1' && !from.includes('guerrillamail');
    })
    .map((m) => ({
      id: String(m.mail_id || ''),
      from: String(m.mail_from || ''),
      subject: String(m.mail_subject || ''),
      intro: String(m.mail_excerpt || ''),
      createdAt: String(m.mail_date || ''),
    }));
};

export const readTempMailMessage = async (
  inbox: TempMailInbox,
  messageId: string
): Promise<TempMailMessageDetail> => {
  if (inbox.provider === 'mail.tm') {
    const m = await fetchJson(`${MAIL_TM_BASE}/messages/${encodeURIComponent(messageId)}`, {
      headers: { Authorization: `Bearer ${inbox.token}` },
    });
    const html = Array.isArray(m?.html) ? m.html.join('\n') : String(m?.html || '');
    const text = String(m?.text || m?.intro || '');
    return {
      id: String(m?.id || messageId),
      from: String(m?.from?.address || m?.from?.name || ''),
      subject: String(m?.subject || ''),
      text,
      html,
    };
  }

  const m = await fetchJson(
    `${GUERRILLA_BASE}?f=fetch_email&email_id=${encodeURIComponent(messageId)}&sid_token=${encodeURIComponent(inbox.token)}`
  );
  const body = String(m?.mail_body || '');
  return {
    id: String(m?.mail_id || messageId),
    from: String(m?.mail_from || ''),
    subject: String(m?.mail_subject || ''),
    text: body.replace(/<[^>]+>/g, ' '),
    html: body,
  };
};

const extractVerificationFromContent = (html: string, text: string): {
  verificationUrl?: string;
  verificationCode?: string;
  snippet: string;
} => {
  const combined = `${html}\n${text}`.replace(/&amp;/g, '&');
  const urlMatches = combined.match(/https?:\/\/[^\s"'<>\]]+/gi) || [];
  const cleanedUrls = Array.from(
    new Set(
      urlMatches
        .map((u) => u.replace(/[),.;\]]+$/, ''))
        .filter((u) => {
          if (/\.(png|jpe?g|gif|webp|svg|css|js|ico)(?:$|[?#])/i.test(u)) return false;
          if (/amazonaws\.com\/email\/|zdassets\.com|unsubscribe|privacy|terms|facebook\.com|instagram\.com|twitter\.com|x\.com|youtube\.com|apple\.com|play\.google\.com|w3\.org|bitly\.com|bit\.ly/i.test(u)) {
            return false;
          }
          return true;
        })
    )
  );

  const prioritizedUrl =
    cleanedUrls.find((u) => /kocowa\.com\/process\/email-verify/i.test(u)) ||
    cleanedUrls.find((u) => /kocowa|wavve|iqiyi|iq\.com/i.test(u) && /verify|confirm|activate|auth|token|valid/i.test(u)) ||
    cleanedUrls.find((u) => /verify|confirm|activate|token/i.test(u)) ||
    cleanedUrls.find((u) => /kocowa|wavve|iqiyi|iq\.com/i.test(u) && !/^https?:\/\/[^/]+\/?$/i.test(u));

  const plain = `${text} ${html.replace(/<[^>]+>/g, ' ')}`.replace(/\s+/g, ' ').trim();
  const codeMatch =
    plain.match(/(?:verification\s*code|c[oó]digo\s*de\s*verifica[cç][aã]o|code\s*(?:is|:)|c[oó]digo\s*(?:é|:)|otp|pin|verif(?:y|icar))[^\d]{0,35}(\d{4,8})\b/i) ||
    plain.match(/\b(\d{6})\b/);

  return {
    verificationUrl: prioritizedUrl,
    verificationCode: codeMatch?.[1],
    snippet: plain.slice(0, 280),
  };
};

export const waitForVerificationEmail = async (
  inbox: TempMailInbox,
  options: { matchRegex?: RegExp; timeoutMs?: number; pollIntervalMs?: number } = {}
): Promise<VerificationEmailResult> => {
  const timeoutMs = options.timeoutMs ?? 35_000;
  const pollIntervalMs = options.pollIntervalMs ?? 3_000;
  const matchRegex =
    options.matchRegex ??
    /kocowa|wavve|iqiyi|iq\.com|verify|confirm|welcome|bem-vindo|conta|account|c[oó]digo|code|registo|register/i;
  const deadline = Date.now() + timeoutMs;
  let lastCount = 0;

  while (Date.now() < deadline) {
    try {
      const messages = await listTempMailMessages(inbox);
      lastCount = messages.length;
      const target =
        messages.find((m) => matchRegex.test(`${m.from} ${m.subject} ${m.intro || ''}`)) ||
        messages[0];

      if (target && target.id) {
        const detail = await readTempMailMessage(inbox, target.id);
        const extracted = extractVerificationFromContent(detail.html, detail.text);
        return {
          found: true,
          subject: detail.subject,
          from: detail.from,
          verificationUrl: extracted.verificationUrl,
          verificationCode: extracted.verificationCode,
          snippet: extracted.snippet,
          rawMessageCount: lastCount,
        };
      }
    } catch (err) {
      console.warn('[TempMail] Erro ao consultar caixa:', err);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollIntervalMs, remaining));
  }

  return {
    found: false,
    rawMessageCount: lastCount,
  };
};

export const waitForKocowaEmail = async (
  inbox: TempMailInbox,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {}
): Promise<VerificationEmailResult> =>
  waitForVerificationEmail(inbox, {
    ...options,
    matchRegex: /kocowa|wavve|verify|confirm|welcome|bem-vindo|conta|account/i,
  });
