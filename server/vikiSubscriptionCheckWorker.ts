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
    await page.goto('https://www.viki.com/sign_in', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1200);
  }

  const emailBtn = page.locator('button[aria-label="Email Sign In Button" i], button:has-text("Continue with Email"), button:has-text("Continuar com")');
  if (await emailBtn.count()) {
    await emailBtn.first().click();
    await page.waitForTimeout(800);
  }

  const switchToLogin = page
    .getByRole('button', { name: /^log in with email$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$/i })
    .or(page.getByText(/^log in with email$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$/i));
  if (await switchToLogin.count()) {
    await switchToLogin.first().click().catch(() => {});
    await page.waitForTimeout(600);
  }

  const emailInput = page.locator('input[placeholder="Email"], input[type="email"]');
  const passInput = page.locator('input[type="password"]');
  if ((await emailInput.count()) && (await passInput.count())) {
    await emailInput.first().fill(email);
    await passInput.first().fill(password);
    const submitBtn = passInput
      .first()
      .locator('xpath=ancestor::form[1]')
      .locator('button[type="submit"], button:has-text("Continue"), button:has-text("Continuar")')
      .or(page.locator('button:has-text("Continue"), button:has-text("Continuar"), button[type="submit"]'));
    if (await submitBtn.count()) {
      await submitBtn.first().click();
      await page.waitForTimeout(4500);
    }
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

async function renewVikiCredentialInSupabase(credentialId: string | undefined, email: string): Promise<string> {
  const renewedAt = new Date().toISOString();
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
      console.error('[VikiPayment] Erro ao renovar published_at no Supabase:', emailErr.message);
    }
  } catch (err: any) {
    console.error('[VikiPayment] Excecao ao renovar credencial no Supabase:', err?.message || err);
  }
  return renewedAt;
}

const finalizeVikiRenewal = async (session: VikiPaymentUpdateSession, planText: string) => {
  if (session.renewed) return;
  const renewedAt = await renewVikiCredentialInSupabase(session.credentialId, session.email);
  session.renewed = true;
  session.renewedAt = renewedAt;
  session.hasPaymentErrorBanner = false;
  session.planText = planText || 'Pagamento atualizado e assinatura ativa';
  session.status = 'updated_and_renewed';
  session.message = 'Forma de pagamento atualizada! Conta Viki renovada automaticamente no Painel Admin.';
  if (session.watchTimer) clearInterval(session.watchTimer);
  setTimeout(() => {
    void closeVikiPaymentInternal(session.sessionId);
  }, 4000).unref?.();
};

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
          let text = String((await session.page.locator('body').innerText().catch(() => '')) || '');
          let analyzed = analyzeVikiSubscriptionText(text);
          if (!analyzed.active && !analyzed.hasPaymentError) {
            const subTab = session.page
              .locator('button, [role="tab"], a')
              .filter({ hasText: /^(subscription|assinatura)$/i })
              .first();
            if (await subTab.isVisible({ timeout: 1500 }).catch(() => false)) {
              await subTab.click({ timeout: 3000 }).catch(() => {});
              await session.page.waitForTimeout(3000);
              text = String((await session.page.locator('body').innerText().catch(() => '')) || '');
              analyzed = analyzeVikiSubscriptionText(text);
            }
          }
          if (analyzed.active && !analyzed.hasPaymentError) {
            await finalizeVikiRenewal(session, analyzed.planText);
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
    // Verifica em uma nova aba na sessao ja logada para nao interromper se o portal ainda estiver aberto,
    // ou recarrega #subscription caso ja tenha saido do portal.
    const checkPage = await session.context.newPage();
    try {
      await checkPage.goto('https://www.viki.com/user-account-settings#subscription', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      await checkPage.waitForTimeout(4500);
      const bodyText = String((await checkPage.locator('body').innerText().catch(() => '')) || '');
      const analyzed = analyzeVikiSubscriptionText(bodyText);

      if (analyzed.active && !analyzed.hasPaymentError) {
        await checkPage.close().catch(() => {});
        await finalizeVikiRenewal(session, analyzed.planText);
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

      session.hasPaymentErrorBanner = analyzed.hasPaymentError;
      session.status = 'awaiting_user_update';
      session.message = analyzed.hasPaymentError
        ? 'A Viki ainda exibe alerta de falha no pagamento. Conclua a atualização da forma de pagamento e tente novamente.'
        : 'Assinatura ainda não confirmada após atualização. Aguarde alguns segundos e clique em verificar novamente.';

      return {
        success: false,
        sessionId,
        status: session.status,
        portalUrl: session.portalUrl,
        hasPaymentErrorBanner: analyzed.hasPaymentError,
        renewed: false,
        planText: analyzed.planText,
        message: session.message,
      };
    } finally {
      await checkPage.close().catch(() => {});
    }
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
