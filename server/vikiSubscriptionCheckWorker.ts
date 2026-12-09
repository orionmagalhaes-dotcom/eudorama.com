import fs from 'fs';
import path from 'path';
import { acquireTvSession, type TvSessionLease } from './tvSessionPool.ts';
import { getServerSupabase } from './supabaseServer.ts';

export type VikiSubscriptionCheckResult = {
  success: boolean;
  email: string;
  active: boolean;
  planText?: string;
  checkedAt: string;
  error?: string;
};

const getProxyConfig = () => {
  const raw =
    process.env.PATCHRIGHT_PROXY_URL ||
    process.env.VIKI_PROXY_URL ||
    process.env.DECODO_PROXY_URL ||
    '';
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    const server = `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
    const username = u.username ? decodeURIComponent(u.username) : undefined;
    const password = u.password ? decodeURIComponent(u.password) : undefined;
    return { server, ...(username ? { username } : {}), ...(password ? { password } : {}) };
  } catch {
    return { server: trimmed };
  }
};

export async function checkVikiSubscriptionStatus(params: {
  email: string;
  password: string;
}): Promise<VikiSubscriptionCheckResult> {
  const email = String(params.email || '').trim();
  const password = String(params.password || '');
  const checkedAt = new Date().toISOString();

  if (!email || !password) {
    return { success: false, email, active: false, checkedAt, error: 'Email ou senha ausentes.' };
  }

  let sessionLease: TvSessionLease | null = null;
  let page: any = null;
  try {
    const patchrightModule = await import('patchright');
    const { chromium, devices } = patchrightModule as any;
    const proxy = getProxyConfig();

    sessionLease = await acquireTvSession('viki', email, chromium, devices, proxy);
    page = await sessionLease.context.newPage();

    // Navega direto para a página de assinatura
    await page.goto('https://www.viki.com/user-account-settings#subscription', {
      waitUntil: 'domcontentloaded',
      timeout: 30000
    });
    // Aguarda JS renderizar o conteúdo da assinatura (React SPA)
    await page.waitForTimeout(3500);

    // Verifica se precisa de login
    const needsLogin =
      page.url().includes('sign_in') ||
      page.url().includes('sign-in') ||
      page.url().includes('login') ||
      (await page.locator('input[placeholder="Email"], input[type="email"]').count()) > 0;

    if (needsLogin) {
      await signInVikiOnPage(page, email, password);

      await page.goto('https://www.viki.com/user-account-settings#subscription', {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });
      // Aguarda JS renderizar após login
      await page.waitForTimeout(5000);
    }

    // Aguarda elemento de assinatura aparecer (React SPA pode demorar)
    try {
      await page.waitForSelector(
        '[data-testid*="subscription"], [class*="subscription"], [class*="plan"], [class*="Subscription"], [class*="Plan"]',
        { timeout: 8000 }
      );
    } catch {
      // Ignora se não encontrar o seletor — continua com o texto disponível
    }

    const bodyText = String((await page.locator('body').innerText().catch(() => '')) || '');

    // Salva log de debug para análise (apenas primeiros 4000 chars)
    try {
      const { mkdirSync, writeFileSync } = await import('fs');
      mkdirSync('artifacts/viki-debug', { recursive: true });
      const sanitizedEmail = email.replace(/[^a-z0-9]/gi, '_');
      writeFileSync(
        `artifacts/viki-debug/page-text-${sanitizedEmail}-${Date.now()}.txt`,
        `URL: ${page.url()}\nTimestamp: ${new Date().toISOString()}\n\n--- BODY TEXT ---\n${bodyText.slice(0, 4000)}`
      );
    } catch { /* debug opcional */ }

    const lines = bodyText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    // Detecção primária: linha exata "Plano atual" ou "Current Plan"
    const planHeaderIdx = lines.findIndex((l) => /^(plano atual|current plan)$/i.test(l));
    if (planHeaderIdx !== -1) {
      const nextLines = lines.slice(planHeaderIdx + 1, planHeaderIdx + 3).join(' ');
      return {
        success: true,
        email,
        active: true,
        planText: nextLines || 'Plano atual encontrado',
        checkedAt
      };
    }

    // Detecção ampliada: qualquer indicador de plano ativo na página
    const activePlanPatterns = [
      /\b(plano atual|current plan)\b/i,
      /\bviki pass\b/i,
      /\bviki\s+pass\s+(standard|plus|lite)\b/i,
      /\bactive\s+(subscription|plan|pass)\b/i,
      /\b(subscription|assinatura)\s+ativ/i,
      /\brenew(al|s)?\b.*\b(viki|pass)\b/i,
      /\bmanage\s+(subscription|plan)\b/i,
      /\bcancel\s+(subscription|plan|anytime)\b/i,  // botão "cancelar assinatura" = ativo
      /\bnext\s+(billing|charge|renewal)\b/i,        // "próxima cobrança" = ativo
      /\bpróxim[ao]\s+(cobran|renova|vencimento)\b/i
    ];

    for (const pattern of activePlanPatterns) {
      if (pattern.test(bodyText)) {
        // Extrai trecho relevante próximo ao match para mostrar ao usuário
        const match = bodyText.match(pattern);
        const idx = match?.index ?? 0;
        const snippet = bodyText.slice(Math.max(0, idx - 30), idx + 80).replace(/\s+/g, ' ').trim();
        return {
          success: true,
          email,
          active: true,
          planText: snippet || 'Plano ativo detectado',
          checkedAt
        };
      }
    }

    // Se a página não carregou nada significativo, retorna inconclusivo em vez de "inativo"
    if (bodyText.length < 200) {
      return {
        success: false,
        email,
        active: false,
        checkedAt,
        error: 'Página carregou com conteúdo insuficiente. O JS pode não ter terminado de renderizar. Tente novamente.'
      };
    }

    return {
      success: true,
      email,
      active: false,
      checkedAt
    };
  } catch (err: any) {
    const msg = String(err?.message || 'Erro ao verificar assinatura na Viki');
    // Dependências do sistema faltando (libatk, libgtk etc.)
    const missingLibs =
      msg.includes('error while loading shared libraries') ||
      msg.includes('cannot open shared object file') ||
      msg.includes('libatk') ||
      msg.includes('libgtk') ||
      msg.includes('No such file or directory') && msg.includes('.so');
    // Chromium não instalado
    const chromiumMissing =
      !missingLibs && (
        msg.includes('is not found') ||
        msg.includes("Executable doesn't exist") ||
        msg.includes('distribution')
      );
    return {
      success: false,
      email,
      active: false,
      checkedAt,
      error: missingLibs
        ? `Dependências do sistema faltando no EC2. Execute: npx patchright install --with-deps chromium\n\nDetalhe: ${msg}`
        : chromiumMissing
        ? `Chromium não instalado no EC2. Execute: npx patchright install --with-deps chromium\n\nDetalhe: ${msg}`
        : msg
    };
  } finally {
    if (page) {
      try {
        await page.close();
      } catch {}
    }
    if (sessionLease) {
      sessionLease.release();
    }
  }
}

async function signInVikiOnPage(page: any, email: string, password: string): Promise<void> {
  console.log('[Viki] Efetuando login para:', email);
  if (!page.url().includes('sign_in') && !page.url().includes('sign-in')) {
    await page.goto('https://www.viki.com/sign-in', { waitUntil: 'networkidle', timeout: 25_000 }).catch(() => {});
    await page.waitForTimeout(1200);
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const emailInputCheck = page.locator('input[placeholder="Email"], input[type="email"]');
    const passInputCheck = page.locator('input[type="password"]');
    if ((await emailInputCheck.count()) > 0 && (await passInputCheck.count()) > 0) {
      if (await emailInputCheck.first().isVisible().catch(() => false)) break;
    }

    const emailBtn = page.locator(
      'button[aria-label="Email Sign In Button" i], button:has-text("Continue with email"), button:has-text("Continue with Email"), button:has-text("Continuar com")'
    );
    if (await emailBtn.count()) {
      await emailBtn.first().click().catch(() => {});
      await page.waitForTimeout(900);
    }

    const switchToLogin = page
      .getByRole('button', { name: /^log in with email$|^log in$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$/i })
      .or(page.getByText(/^log in with email$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$/i));
    if (await switchToLogin.count()) {
      await switchToLogin.first().click().catch(() => {});
      await page.waitForTimeout(700);
    }
    await page.waitForTimeout(800);
  }

  const emailInput = page.locator('input[placeholder="Email"], input[type="email"]');
  const passInput = page.locator('input[type="password"]');
  await emailInput.first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
  if ((await emailInput.count()) && (await passInput.count())) {
    await emailInput.first().fill(email);
    await passInput.first().fill(password);
    await page.waitForTimeout(400);

    const formSubmit = passInput
      .first()
      .locator('xpath=ancestor::form[1]')
      .locator('button[type="submit"], button:has-text("Continue"), button:has-text("Continuar")');

    if (await formSubmit.count()) {
      await Promise.allSettled([
        page.waitForURL((u: URL) => !u.href.includes('sign-in') && !u.href.includes('sign_in'), { timeout: 15_000 }),
        formSubmit.first().click(),
      ]);
    }
    if (page.url().includes('sign-in') || page.url().includes('sign_in')) {
      await Promise.allSettled([
        page.waitForURL((u: URL) => !u.href.includes('sign-in') && !u.href.includes('sign_in'), { timeout: 12_000 }),
        passInput.first().press('Enter'),
      ]);
    }
    await page.waitForTimeout(1500);
  }
}

// --- ASSISTED VIKI PAYMENT UPDATE + PANEL RENEWAL (NEVER READS/FILLS/SCREENSHOTS CARD DATA) ---

export type VikiPaymentUpdateStatusState =
  | 'awaiting_user_update'
  | 'checking'
  | 'updated_and_renewed'
  | 'closed'
  | 'error';

export interface VikiPaymentUpdateResult {
  success: boolean;
  sessionId?: string;
  status: VikiPaymentUpdateStatusState;
  portalUrl?: string;
  currentUrl?: string;
  hasPaymentErrorBanner?: boolean;
  renewed?: boolean;
  renewedAt?: string;
  planText?: string;
  message: string;
}

interface VikiPaymentUpdateSession {
  sessionId: string;
  credentialId?: string;
  email: string;
  password: string;
  browser: any;
  context: any;
  page: any;
  portalUrl?: string;
  status: VikiPaymentUpdateStatusState;
  hasPaymentErrorBanner: boolean;
  renewed: boolean;
  renewedAt?: string;
  planText?: string;
  message: string;
  createdAt: string;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  watchTimer?: NodeJS.Timeout;
  checkingLock: boolean;
}

const vikiPaymentSessions = new Map<string, VikiPaymentUpdateSession>();
const VIKI_PAYMENT_IDLE_TTL_MS = 10 * 60 * 1000;
const VIKI_PAYMENT_PROFILE_DIR = path.resolve(path.join('artifacts', 'viki-payment-profile'));

function resolveChromiumExe(chromium: any): string | undefined {
  const envPath = process.env.VIKI_CHROMIUM_EXECUTABLE_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '';
  if (envPath && fs.existsSync(envPath)) return envPath;
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch {}
  if (process.platform !== 'win32') {
    for (const bin of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/snap/bin/chromium']) {
      if (fs.existsSync(bin)) return bin;
    }
  }
  return undefined;
}

const closeVikiPaymentInternal = async (sessionId: string) => {
  const session = vikiPaymentSessions.get(sessionId);
  if (!session) return;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (session.watchTimer) clearInterval(session.watchTimer);
  vikiPaymentSessions.delete(sessionId);
  await session.context?.close?.().catch(() => {});
  await session.browser?.close?.().catch(() => {});
};

const touchVikiPaymentSession = (session: VikiPaymentUpdateSession) => {
  session.lastUsedAt = Date.now();
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    void closeVikiPaymentInternal(session.sessionId);
  }, VIKI_PAYMENT_IDLE_TTL_MS);
  session.idleTimer.unref?.();
};

const analyzeVikiSubscriptionText = (bodyText: string): { hasPaymentError: boolean; active: boolean; planText: string } => {
  const hasPaymentError =
    /couldn'?t process your payment|update your payment method|n[aã]o foi poss[ií]vel processar (o seu |seu )?pagamento|atualiz(?:e|ar) (?:sua )?forma de pagamento|payment failed/i.test(bodyText);

  const lines = bodyText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const planIdx = lines.findIndex((l) => /^(plano atual|current plan)$/i.test(l));
  const renewalIdx = lines.findIndex((l) => /^(renewal date|data de renova[cç][aã]o|next billing)/i.test(l));

  let planSnippet = '';
  if (planIdx !== -1) {
    planSnippet = lines.slice(planIdx + 1, planIdx + 3).join(' ');
  }
  if (renewalIdx !== -1) {
    const ren = lines.slice(renewalIdx, renewalIdx + 2).join(': ');
    planSnippet = planSnippet ? `${planSnippet} | ${ren}` : ren;
  }

  const active =
    !hasPaymentError &&
    (/\b(current plan|plano atual)\b/i.test(bodyText) || /\bviki pass\b/i.test(bodyText)) &&
    /\b(renewal date|cancel plan|renews?|pr[oó]xima cobran)/i.test(bodyText);

  return {
    hasPaymentError,
    active,
    planText: planSnippet || (active ? 'Assinatura ativa' : ''),
  };
};

async function renewVikiCredentialInSupabase(
  credentialId: string | undefined,
  email: string,
  customPublishedAtIso?: string
): Promise<string> {
  const renewedAt = customPublishedAtIso || new Date().toISOString();
  try {
    const supabase = getServerSupabase();
    if (credentialId && credentialId.trim()) {
      const { error } = await supabase
        .from('credentials')
        .update({ published_at: renewedAt })
        .eq('id', credentialId.trim());
      if (!error) return renewedAt;
    }
    const { error: emailErr } = await supabase
      .from('credentials')
      .update({ published_at: renewedAt })
      .ilike('email', email.trim());
    if (emailErr) {
      console.error('[VikiPayment] Erro ao atualizar published_at no Supabase:', emailErr.message);
    }
  } catch (err: any) {
    console.error('[VikiPayment] Excecao ao atualizar credencial no Supabase:', err?.message || err);
  }
  return renewedAt;
}

const finalizeVikiRenewal = async (
  session: VikiPaymentUpdateSession,
  planText: string,
  confirmedPaidIso?: string
) => {
  if (session.renewed) return;
  const renewedAt = await renewVikiCredentialInSupabase(session.credentialId, session.email, confirmedPaidIso);
  session.renewed = true;
  session.renewedAt = renewedAt;
  session.hasPaymentErrorBanner = false;
  session.planText = planText || 'Pagamento confirmado e assinatura ativa';
  session.status = 'updated_and_renewed';
  session.message = 'Pagamento reconhecido no histórico! Conta Viki atualizada automaticamente no Painel Admin.';
  if (session.watchTimer) clearInterval(session.watchTimer);
  setTimeout(() => {
    void closeVikiPaymentInternal(session.sessionId);
  }, 4000).unref?.();
};

export interface VikiBillingTransaction {
  rawDate: string;
  dateIso: string;
  dateBr: string;
  dateMs: number;
  plan: string;
  status: string;
  isPaid: boolean;
  paymentMethod: string;
  total: string;
}

export interface VikiBillingSyncResult {
  success: boolean;
  credentialId?: string;
  email: string;
  lastPaymentDateIso?: string;
  lastPaymentDateBr?: string;
  expiryDateIso?: string;
  expiryDateBr?: string;
  updateOnDateBr?: string;
  planText?: string;
  paymentMethod?: string;
  total?: string;
  hasPaymentErrorBanner: boolean;
  updatedInDb: boolean;
  rowsCount: number;
  message: string;
  error?: string;
}

const VIKI_MONTH_MAP: Record<string, number> = {
  jan: 0, janeiro: 0, january: 0,
  fev: 1, fevereiro: 1, feb: 1, february: 1,
  mar: 2, marco: 2, march: 2,
  abr: 3, abril: 3, apr: 3, april: 3,
  mai: 4, maio: 4, may: 4,
  jun: 5, junho: 5, june: 5,
  jul: 6, julho: 6, july: 6,
  ago: 7, agosto: 7, aug: 7, august: 7,
  set: 8, setembro: 8, sep: 8, sept: 8, september: 8,
  out: 9, outubro: 9, oct: 9, october: 9,
  nov: 10, novembro: 10, november: 10,
  dez: 11, dezembro: 11, dec: 11, december: 11,
};

function parseVikiBillingDate(raw: string): { dateIso: string; dateBr: string; dateMs: number } | null {
  const cleaned = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\./g, '')
    .trim();
  if (!cleaned) return null;

  let day = 0;
  let monthIdx = -1;
  let year = 0;

  // Ex: "29 de nov de 2026" ou "4 de nov de 2026"
  const ptMatch = cleaned.match(/(\d{1,2})\s+de\s+([a-z]+)\s+de\s+(\d{4})/);
  if (ptMatch) {
    day = parseInt(ptMatch[1], 10);
    monthIdx = VIKI_MONTH_MAP[ptMatch[2]] ?? -1;
    year = parseInt(ptMatch[3], 10);
  }

  // Ex: "nov 29, 2026" ou "november 29, 2026"
  if (monthIdx === -1) {
    const enMatch = cleaned.match(/([a-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
    if (enMatch) {
      monthIdx = VIKI_MONTH_MAP[enMatch[1]] ?? -1;
      day = parseInt(enMatch[2], 10);
      year = parseInt(enMatch[3], 10);
    }
  }

  // Ex: "2026-11-29"
  if (monthIdx === -1) {
    const isoMatch = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
      year = parseInt(isoMatch[1], 10);
      monthIdx = parseInt(isoMatch[2], 10) - 1;
      day = parseInt(isoMatch[3], 10);
    }
  }

  // Ex: "29/11/2026"
  if (monthIdx === -1) {
    const brMatch = cleaned.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (brMatch) {
      day = parseInt(brMatch[1], 10);
      monthIdx = parseInt(brMatch[2], 10) - 1;
      year = parseInt(brMatch[3], 10);
    }
  }

  if (year < 2020 || monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31) return null;
  const utcMs = Date.UTC(year, monthIdx, day, 12, 0, 0, 0);
  const d = new Date(utcMs);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== monthIdx || d.getUTCDate() !== day) return null;

  const dd = String(day).padStart(2, '0');
  const mm = String(monthIdx + 1).padStart(2, '0');
  return {
    dateIso: d.toISOString(),
    dateBr: `${dd}/${mm}/${year}`,
    dateMs: utcMs,
  };
}

function addDaysUtcNoon(baseMs: number, days: number): { iso: string; br: string } {
  const d = new Date(baseMs + days * 24 * 60 * 60 * 1000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return { iso: d.toISOString(), br: `${dd}/${mm}/${yyyy}` };
}

function isVikiTransactionPaid(statusText: string): boolean {
  const s = String(statusText || '').trim();
  if (!s) return false;
  if (/\b(failed|falh(?:ou|a)|declined|recusado|pending|pendente|refunded|reembolsado|canceled|cancelled|cancelado|unpaid|past[_\s-]*due|error|erro)\b/i.test(s)) {
    return false;
  }
  return /\b(paid|pago|succeeded|completed|conclu[ií]do|aprovado|approved)\b/i.test(s);
}

async function extractVikiBillingHistoryFromPage(page: any): Promise<{
  transactions: VikiBillingTransaction[];
  latestPaid: VikiBillingTransaction | null;
  hasPaymentError: boolean;
  planText: string;
  fetchFailed: boolean;
  notLoggedIn?: boolean;
}> {
  let subAnalyzed = { hasPaymentError: false, active: false, planText: '' };
  let subBody = '';
  try {
    await page.goto('https://www.viki.com/user-account-settings#subscription', {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    }).catch(() => {});
    await page.waitForTimeout(2800);
    subBody = String((await page.locator('body').innerText().catch(() => '')) || '');
    subAnalyzed = analyzeVikiSubscriptionText(subBody);
  } catch {}

  const looksLoggedOut =
    page.url().includes('sign-in') ||
    page.url().includes('sign_in') ||
    (/create a viki account for free|continue with google|continue with email|iniciar sess[aã]o|fazer login/i.test(subBody) &&
      !/current plan|plano atual|billing history|hist[oó]rico de fatura[cç][aã]o/i.test(subBody));
  if (looksLoggedOut) {
    return {
      transactions: [],
      latestPaid: null,
      hasPaymentError: false,
      planText: '',
      fetchFailed: false,
      notLoggedIn: true,
    };
  }

  let rawRows: string[][] = [];
  let hasPaymentError = subAnalyzed.hasPaymentError;
  let fetchFailed = false;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const billingTab = page
      .locator('button, [role="tab"], a')
      .filter({ hasText: /^(billing history|hist[oó]rico de fatura[cç][aã]o|hist[oó]rico de cobran[cç]a)$/i })
      .first();
    if (await billingTab.isVisible({ timeout: 2500 }).catch(() => false)) {
      await billingTab.click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(3000);
    } else {
      await page.goto('https://www.viki.com/user-account-settings#billing-history', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      }).catch(() => {});
      await page.waitForTimeout(3500);
    }

    await page
      .waitForSelector('table tbody tr, [data-testid^="history-row"]', { timeout: 6000 })
      .catch(() => {});

    const pageDump = await page.evaluate(() => {
      const trs = Array.from(document.querySelectorAll('table tbody tr')).map((tr) =>
        Array.from(tr.querySelectorAll('td')).map((td) =>
          (td.innerText || '')
            .replace(/^(DATA DE FATURA[ÇC][ÃA]O|PLANO|ESTADO|M[ÉE]TODO DE PAGAMENTO|TOTAL|BILLING DATE|PLAN|STATUS|PAYMENT METHOD)\s*/i, '')
            .trim()
        )
      );
      const bodyText = String(document.body?.innerText || '');
      return { trs, bodyText };
    });

    if (
      /couldn'?t process your payment|update your payment method|n[aã]o foi poss[ií]vel processar (o seu |seu )?pagamento|atualiz(?:e|ar) (?:sua )?forma de pagamento|payment failed/i.test(
        pageDump.bodyText
      )
    ) {
      hasPaymentError = true;
    }

    fetchFailed = /n[aã]o nos foi poss[ií]vel obter a informa[cç][aã]o do seu hist[oó]rico|couldn'?t retrieve your billing history|unable to retrieve.*billing/i.test(
      pageDump.bodyText
    );

    const validDataRows = (pageDump.trs || []).filter((cols: string[]) => cols.length >= 3 && Boolean(parseVikiBillingDate(cols[0])));
    if (validDataRows.length > 0) {
      rawRows = validDataRows;
      fetchFailed = false;
      break;
    }

    // Sem erro de API e texto explícito de zero transações -> encerra sem esperar à toa
    if (!fetchFailed && /fim de transa[cç][õo]es|end of transactions|no transactions|sem transa[cç][õo]es/i.test(pageDump.bodyText)) {
      break;
    }

    if (attempt < 3) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
      await page.waitForTimeout(3000);
    }
  }

  const transactions: VikiBillingTransaction[] = [];
  for (const cols of rawRows) {
    const parsed = parseVikiBillingDate(cols[0] || '');
    if (!parsed) continue;
    const plan = String(cols[1] || '').trim();
    const status = String(cols[2] || '').trim();
    const paymentMethod = String(cols[3] || '').trim();
    const total = String(cols[4] || '').trim();
    transactions.push({
      rawDate: cols[0] || '',
      dateIso: parsed.dateIso,
      dateBr: parsed.dateBr,
      dateMs: parsed.dateMs,
      plan,
      status,
      isPaid: isVikiTransactionPaid(status),
      paymentMethod,
      total,
    });
  }

  const paidList = transactions.filter((t) => t.isPaid).sort((a, b) => b.dateMs - a.dateMs);
  const latestPaid = paidList[0] || null;

  return {
    transactions,
    latestPaid,
    hasPaymentError,
    planText: subAnalyzed.planText || latestPaid?.plan || '',
    fetchFailed,
  };
}

async function verifyVikiSessionPaymentAndMaybeRenew(session: VikiPaymentUpdateSession): Promise<{
  renewed: boolean;
  hasPaymentError: boolean;
  planText: string;
  message: string;
}> {
  const checkPage = await session.context.newPage();
  try {
    const info = await extractVikiBillingHistoryFromPage(checkPage);
    if (info.hasPaymentError) {
      return {
        renewed: false,
        hasPaymentError: true,
        planText: info.planText,
        message: 'A Viki ainda exibe alerta de falha no pagamento. Conclua a atualização e aguarde a cobrança ser aprovada.',
      };
    }

    if (!info.latestPaid) {
      return {
        renewed: false,
        hasPaymentError: false,
        planText: info.planText,
        message: info.fetchFailed
          ? 'Não foi possível ler o Histórico de Faturação da Viki agora. Tente clicar em Verificar novamente ou use Sincronizar Histórico.'
          : 'Nenhum pagamento confirmado (Pago/Paid) encontrado no Histórico de Faturação. A data do ciclo não foi alterada.',
      };
    }

    const ageDays = Math.floor((Date.now() - info.latestPaid.dateMs) / (1000 * 60 * 60 * 24));
    if (ageDays > 5) {
      // Não falsifica ciclo para "hoje" quando não houve cobrança recente no #billing-history
      await renewVikiCredentialInSupabase(session.credentialId, session.email, info.latestPaid.dateIso);
      const exp = addDaysUtcNoon(info.latestPaid.dateMs, 37);
      const upd = addDaysUtcNoon(info.latestPaid.dateMs, 38);
      return {
        renewed: false,
        hasPaymentError: false,
        planText: info.planText,
        message: `Cartão atualizado, mas ainda não consta cobrança recente 'Pago/Paid'. Último pago real: ${info.latestPaid.dateBr} (vence +37d em ${exp.br}, atualizar em ${upd.br}).`,
      };
    }

    await finalizeVikiRenewal(session, info.planText, info.latestPaid.dateIso);
    return {
      renewed: true,
      hasPaymentError: false,
      planText: session.planText || info.planText,
      message: session.message,
    };
  } finally {
    await checkPage.close().catch(() => {});
  }
}

export async function openVikiPaymentUpdateSession(params: {
  credentialId?: string;
  email: string;
  password: string;
}): Promise<VikiPaymentUpdateResult> {
  const email = String(params.email || '').trim();
  const password = String(params.password || '');
  const credentialId = params.credentialId ? String(params.credentialId).trim() : undefined;

  if (!email || !password) {
    return { success: false, status: 'error', message: 'E-mail e senha são obrigatórios.' };
  }

  for (const oldId of Array.from(vikiPaymentSessions.keys())) {
    await closeVikiPaymentInternal(oldId);
  }

  let browser: any = null;
  let context: any = null;

  try {
    const { chromium } = await import('patchright');
    const executablePath = resolveChromiumExe(chromium);
    if (!fs.existsSync(VIKI_PAYMENT_PROFILE_DIR)) {
      fs.mkdirSync(VIKI_PAYMENT_PROFILE_DIR, { recursive: true });
    }

    try {
      context = await chromium.launchPersistentContext(VIKI_PAYMENT_PROFILE_DIR, {
        headless: false,
        locale: 'pt-BR',
        viewport: { width: 1280, height: 900 },
        ...(executablePath ? { executablePath } : {}),
      });
      browser = { close: () => context.close() };
    } catch {
      browser = await chromium.launch({ headless: false, ...(executablePath ? { executablePath } : {}) });
      context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 900 } });
    }

    await context.clearCookies().catch(() => {});
    let page = context.pages?.().find((p: any) => !p.isClosed?.()) || (await context.newPage());

    await page.goto('https://www.viki.com/', { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
    if (page.isClosed?.()) {
      page = await context.newPage();
    }
    await page.evaluate(() => {
      try { localStorage.clear(); } catch {}
      try { sessionStorage.clear(); } catch {}
    }).catch(() => {});

    // 1. Faz login direto com a conta Viki e acessa https://www.viki.com/user-account-settings#account
    await signInVikiOnPage(page, email, password);
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1000);

    try {
      await page.goto('https://www.viki.com/user-account-settings#account', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
    } catch {
      await page.waitForTimeout(2000);
      await page.goto('https://www.viki.com/user-account-settings#account', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
    }
    await page.waitForTimeout(4000);

    // 2. Procura o link de atualizar pagamento na aba #account ou muda para a aba Subscription
    let updateLink = page
      .locator('a[href*="updatepayment"]')
      .or(page.locator('a, button').filter({ hasText: /atualizar.*pagamento|update.*payment|forma de pagamento/i }))
      .first();

    if (!(await updateLink.isVisible({ timeout: 2500 }).catch(() => false))) {
      const subTabBtn = page
        .locator('button, [role="tab"], a')
        .filter({ hasText: /^(subscription|assinatura)$/i })
        .first();
      if (await subTabBtn.isVisible({ timeout: 3500 }).catch(() => false)) {
        await subTabBtn.click({ timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(4000);
      } else {
        await page.goto('https://www.viki.com/', { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
        await page.goto('https://www.viki.com/user-account-settings#subscription', {
          waitUntil: 'domcontentloaded',
          timeout: 30_000,
        });
        await page.waitForTimeout(4500);
      }
      updateLink = page
        .locator('a[href*="updatepayment"]')
        .or(page.locator('a, button').filter({ hasText: /atualizar.*pagamento|update.*payment|forma de pagamento|\bupdate\b/i }))
        .first();
    }

    const beforeBodyText = String((await page.locator('body').innerText().catch(() => '')) || '');
    const initialSubState = analyzeVikiSubscriptionText(beforeBodyText);

    if (!(await updateLink.isVisible({ timeout: 4000 }).catch(() => false))) {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      return {
        success: false,
        status: 'error',
        currentUrl: page.url(),
        hasPaymentErrorBanner: initialSubState.hasPaymentError,
        message: 'Link de atualização de pagamento não encontrado nesta conta Viki (conta sem assinatura via web/cartão).',
      };
    }

    // 3. Clica no link e aguarda abrir o portal seguro de pagamento (ex: viki-web.evergent.com/updatepaymentv2)
    let activePage = page;
    const [popup] = await Promise.all([
      page.waitForEvent('popup', { timeout: 6000 }).catch(() => null),
      updateLink.click({ timeout: 5000 }),
    ]);
    if (popup) {
      activePage = popup;
      await activePage.waitForLoadState('domcontentloaded', { timeout: 20_000 }).catch(() => {});
    }
    await activePage.waitForTimeout(5000);

    const portalUrl = activePage.url();
    const sessionId = `viki_pay_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const session: VikiPaymentUpdateSession = {
      sessionId,
      credentialId,
      email,
      password,
      browser,
      context,
      page: activePage,
      portalUrl,
      status: 'awaiting_user_update',
      hasPaymentErrorBanner: initialSubState.hasPaymentError,
      renewed: false,
      planText: initialSubState.planText,
      message: 'Página de atualização de pagamento pronta! Digite a nova forma de pagamento no navegador ou pelo celular.',
      createdAt: new Date().toISOString(),
      lastUsedAt: Date.now(),
      checkingLock: false,
    };

    // Watcher seguro em background: observa quando o usuario conclui e volta para viki.com/user-account-settings
    session.watchTimer = setInterval(async () => {
      if (session.renewed || session.checkingLock) return;
      session.checkingLock = true;
      try {
        const curUrl = String(session.page?.url?.() || '');
        if (curUrl.includes('viki.com/user-account-settings')) {
          await session.page.waitForTimeout(2500);
          const checkOutcome = await verifyVikiSessionPaymentAndMaybeRenew(session);
          session.hasPaymentErrorBanner = checkOutcome.hasPaymentError;
          if (!checkOutcome.renewed && checkOutcome.message) {
            session.message = checkOutcome.message;
          }
        }
      } catch {
        // sessao pode ter sido fechada
      } finally {
        session.checkingLock = false;
      }
    }, 4000);
    session.watchTimer.unref?.();

    vikiPaymentSessions.set(sessionId, session);
    touchVikiPaymentSession(session);

    return {
      success: true,
      sessionId,
      status: session.status,
      portalUrl,
      currentUrl: portalUrl,
      hasPaymentErrorBanner: initialSubState.hasPaymentError,
      renewed: false,
      planText: initialSubState.planText,
      message: session.message,
    };
  } catch (err: any) {
    await context?.close?.().catch(() => {});
    await browser?.close?.().catch(() => {});
    return {
      success: false,
      status: 'error',
      message: err?.message || 'Erro ao abrir atualização de pagamento na Viki.',
    };
  }
}

export async function getVikiPaymentUpdateSessionStatus(sessionId: string): Promise<VikiPaymentUpdateResult> {
  const session = vikiPaymentSessions.get(sessionId);
  if (!session) {
    return {
      success: false,
      sessionId,
      status: 'closed',
      message: 'Sessão encerrada.',
    };
  }
  return {
    success: true,
    sessionId: session.sessionId,
    status: session.status,
    portalUrl: session.portalUrl,
    currentUrl: String(session.page?.url?.() || session.portalUrl || ''),
    hasPaymentErrorBanner: session.hasPaymentErrorBanner,
    renewed: session.renewed,
    renewedAt: session.renewedAt,
    planText: session.planText,
    message: session.message,
  };
}

export async function verifyAndRenewVikiPaymentSession(sessionId: string): Promise<VikiPaymentUpdateResult> {
  const session = vikiPaymentSessions.get(sessionId);
  if (!session) {
    return {
      success: false,
      sessionId,
      status: 'closed',
      message: 'Sessão não encontrada ou já encerrada.',
    };
  }

  touchVikiPaymentSession(session);
  session.status = 'checking';

  try {
    const checkOutcome = await verifyVikiSessionPaymentAndMaybeRenew(session);
    if (checkOutcome.renewed) {
      return {
        success: true,
        sessionId,
        status: 'updated_and_renewed',
        portalUrl: session.portalUrl,
        hasPaymentErrorBanner: false,
        renewed: true,
        renewedAt: session.renewedAt,
        planText: session.planText,
        message: session.message,
      };
    }

    session.hasPaymentErrorBanner = checkOutcome.hasPaymentError;
    session.status = 'awaiting_user_update';
    session.message = checkOutcome.message;

    return {
      success: false,
      sessionId,
      status: session.status,
      portalUrl: session.portalUrl,
      hasPaymentErrorBanner: checkOutcome.hasPaymentError,
      renewed: false,
      planText: checkOutcome.planText,
      message: session.message,
    };
  } catch (err: any) {
    session.status = 'awaiting_user_update';
    return {
      success: false,
      sessionId,
      status: 'error',
      portalUrl: session.portalUrl,
      renewed: false,
      message: err?.message || 'Erro ao verificar atualização de pagamento na Viki.',
    };
  }
}

export async function closeVikiPaymentUpdateSession(sessionId: string): Promise<{ success: boolean }> {
  await closeVikiPaymentInternal(sessionId);
  return { success: true };
}

async function syncSingleVikiAccountWithBrowser(
  browser: any,
  acc: { credentialId?: string; email: string; password: string }
): Promise<VikiBillingSyncResult> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'pt-BR' });
  const page = await ctx.newPage();
  try {
    await signInVikiOnPage(page, acc.email, acc.password);
    let info = await extractVikiBillingHistoryFromPage(page);

    if (info.notLoggedIn) {
      await signInVikiOnPage(page, acc.email, acc.password);
      info = await extractVikiBillingHistoryFromPage(page);
    }

    if (info.notLoggedIn) {
      return {
        success: false,
        credentialId: acc.credentialId,
        email: acc.email,
        hasPaymentErrorBanner: false,
        updatedInDb: false,
        rowsCount: 0,
        planText: '',
        message: 'Não foi possível autenticar nesta conta Viki (tela de login não avançou).',
        error: 'LOGIN_FAILED',
      };
    }

    if (!info.latestPaid) {
      return {
        success: false,
        credentialId: acc.credentialId,
        email: acc.email,
        hasPaymentErrorBanner: info.hasPaymentError,
        updatedInDb: false,
        rowsCount: info.transactions.length,
        planText: info.planText,
        message: info.fetchFailed
          ? 'A Viki retornou erro temporário ao carregar Histórico de Faturação.'
          : 'Nenhum pagamento confirmado (Pago/Paid) encontrado no histórico desta conta.',
        error: info.fetchFailed ? 'BILLING_HISTORY_UNAVAILABLE' : 'NO_PAID_TRANSACTIONS',
      };
    }

    await renewVikiCredentialInSupabase(acc.credentialId, acc.email, info.latestPaid.dateIso);
    const exp = addDaysUtcNoon(info.latestPaid.dateMs, 37);
    const upd = addDaysUtcNoon(info.latestPaid.dateMs, 38);

    return {
      success: true,
      credentialId: acc.credentialId,
      email: acc.email,
      lastPaymentDateIso: info.latestPaid.dateIso,
      lastPaymentDateBr: info.latestPaid.dateBr,
      expiryDateIso: exp.iso,
      expiryDateBr: exp.br,
      updateOnDateBr: upd.br,
      planText: info.latestPaid.plan || info.planText,
      paymentMethod: info.latestPaid.paymentMethod,
      total: info.latestPaid.total,
      hasPaymentErrorBanner: info.hasPaymentError,
      updatedInDb: true,
      rowsCount: info.transactions.length,
      message: `Último pagamento: ${info.latestPaid.dateBr} • +37d: ${exp.br} • Atualizar no 38º dia (${upd.br})${info.hasPaymentError ? ' [Atenção: pagamento pendente/falho na conta]' : ''}`,
    };
  } catch (err: any) {
    return {
      success: false,
      credentialId: acc.credentialId,
      email: acc.email,
      hasPaymentErrorBanner: false,
      updatedInDb: false,
      rowsCount: 0,
      message: err?.message || 'Erro ao sincronizar histórico de faturamento Viki.',
      error: err?.message || 'SYNC_ERROR',
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function syncVikiCredentialFromBillingHistory(params: {
  credentialId?: string;
  email: string;
  password: string;
}): Promise<VikiBillingSyncResult> {
  const email = String(params.email || '').trim();
  const password = String(params.password || '');
  const credentialId = params.credentialId ? String(params.credentialId).trim() : undefined;

  if (!email || !password) {
    return {
      success: false,
      credentialId,
      email,
      hasPaymentErrorBanner: false,
      updatedInDb: false,
      rowsCount: 0,
      message: 'E-mail e senha são obrigatórios para sincronizar o histórico.',
      error: 'MISSING_CREDENTIALS',
    };
  }

  const { chromium } = await import('patchright');
  const executablePath = resolveChromiumExe(chromium);
  const proxy = getProxyConfig();
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    ...(executablePath ? { executablePath } : {}),
    ...(proxy ? { proxy } : {}),
  });

  try {
    return await syncSingleVikiAccountWithBrowser(browser, { credentialId, email, password });
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function syncAllVikiCredentialsFromBillingHistory(credentialIds?: string[]): Promise<{
  success: boolean;
  total: number;
  syncedCount: number;
  failedCount: number;
  results: VikiBillingSyncResult[];
}> {
  const supabase = getServerSupabase();
  let query = supabase
    .from('credentials')
    .select('id, service, email, password, is_visible')
    .ilike('service', '%viki%')
    .eq('is_visible', true)
    .order('email');

  if (Array.isArray(credentialIds) && credentialIds.length > 0) {
    query = query.in('id', credentialIds);
  }

  const { data: creds, error } = await query;
  if (error || !Array.isArray(creds)) {
    return { success: false, total: 0, syncedCount: 0, failedCount: 0, results: [] };
  }

  const validCreds = creds.filter((c: any) => c.email && c.password && !String(c.email).toLowerCase().includes('demo'));
  if (validCreds.length === 0) {
    return { success: true, total: 0, syncedCount: 0, failedCount: 0, results: [] };
  }

  const { chromium } = await import('patchright');
  const executablePath = resolveChromiumExe(chromium);
  const proxy = getProxyConfig();
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    ...(executablePath ? { executablePath } : {}),
    ...(proxy ? { proxy } : {}),
  });

  const results: VikiBillingSyncResult[] = [];
  try {
    for (const c of validCreds) {
      const r = await syncSingleVikiAccountWithBrowser(browser, {
        credentialId: String(c.id),
        email: String(c.email).trim(),
        password: String(c.password),
      });
      results.push(r);
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const syncedCount = results.filter((r) => r.success && r.updatedInDb).length;
  return {
    success: syncedCount > 0 || results.length === 0,
    total: results.length,
    syncedCount,
    failedCount: results.length - syncedCount,
    results,
  };
}
