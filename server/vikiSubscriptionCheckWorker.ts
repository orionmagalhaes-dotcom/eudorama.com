import { acquireTvSession, type TvSessionLease } from './tvSessionPool.ts';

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
      console.log('[VikiCheck] Sessão expirada, fazendo login para:', email);
      if (!page.url().includes('sign_in') && !page.url().includes('sign-in')) {
        await page.goto('https://www.viki.com/sign_in', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(1200);
      }

      const emailBtn = page.locator('button[aria-label="Email Sign In Button" i], button:has-text("Continue with Email"), button:has-text("Continuar com")');
      if (await emailBtn.count()) {
        await emailBtn.first().click();
        await page.waitForTimeout(800);
      }

      const switchToLogin = page.getByRole('button', { name: /^log in with email$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$/i })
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
        const submitBtn = passInput.first().locator('xpath=ancestor::form[1]').locator('button[type="submit"], button:has-text("Continue"), button:has-text("Continuar")')
          .or(page.locator('button:has-text("Continue"), button:has-text("Continuar"), button[type="submit"]'));
        if (await submitBtn.count()) {
          await submitBtn.first().click();
          await page.waitForTimeout(4500);
        }
      }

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
