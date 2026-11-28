import { createVikiPatchrightContext } from './vikiPatchrightBrowser.ts';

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

  let browser: any = null;
  try {
    const patchrightModule = await import('patchright');
    const { chromium, devices } = patchrightModule as any;
    const proxy = getProxyConfig();

    // createVikiPatchrightContext resolve automaticamente o executável correto:
    // bundled Patchright → binários do sistema → erro claro
    const session = await createVikiPatchrightContext(chromium, devices, proxy, email);
    browser = session.browser;
    const page = await session.context.newPage();

    // Navega direto para a página de assinatura
    await page.goto('https://www.viki.com/user-account-settings#subscription', {
      waitUntil: 'domcontentloaded',
      timeout: 30000
    });
    await page.waitForTimeout(1800);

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

      const emailBtn = page.locator('button:has-text("Continue with Email"), button:has-text("Continuar com")');
      if (await emailBtn.count()) {
        await emailBtn.first().click();
        await page.waitForTimeout(800);
      }

      const emailInput = page.locator('input[placeholder="Email"], input[type="email"]');
      const passInput = page.locator('input[type="password"]');
      if ((await emailInput.count()) && (await passInput.count())) {
        await emailInput.first().fill(email);
        await passInput.first().fill(password);
        const submitBtn = page.locator('button:has-text("Continue"), button:has-text("Continuar"), button[type="submit"]');
        if (await submitBtn.count()) {
          await submitBtn.first().click();
          await page.waitForTimeout(4500);
        }
      }

      await page.goto('https://www.viki.com/user-account-settings#subscription', {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });
      await page.waitForTimeout(2500);
    }

    const bodyText = String((await page.locator('body').innerText().catch(() => '')) || '');
    const lines = bodyText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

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

    // Fallback: busca no texto completo
    if (/\b(plano atual|current plan)\b/i.test(bodyText)) {
      return {
        success: true,
        email,
        active: true,
        planText: 'Plano atual ativo',
        checkedAt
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
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
  }
}
