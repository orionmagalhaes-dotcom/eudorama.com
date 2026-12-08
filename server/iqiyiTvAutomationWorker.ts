import fs from 'fs';
import path from 'path';
import { acquireTvSession, type TvSessionLease } from './tvSessionPool.ts';
import { callGeminiWithFallback } from './geminiClient.ts';

export type IqiyiTvAutomationExecutionStatus = 'queued' | 'running' | 'success' | 'failed';
export type IqiyiTvAutomationStepStatus = 'pending' | 'running' | 'success' | 'failed';

export interface IqiyiTvAutomationStep {
  key: string;
  label: string;
  status: IqiyiTvAutomationStepStatus;
  details?: string;
  updatedAt?: string;
}

export interface IqiyiTvAutomationJobStatus {
  requestId: string;
  status: IqiyiTvAutomationExecutionStatus;
  message: string;
  steps: IqiyiTvAutomationStep[];
  createdAt: string;
  updatedAt: string;
}

export interface IqiyiTvAutomationPayload {
  requestId: string;
  tvCode: string;
  credentialEmail: string;
  credentialPassword: string;
}

const STEP_KEYS = {
  request: 'request',
  dispatch: 'dispatch',
  login: 'login',
  code: 'code',
  logout: 'logout'
} as const;

const getSessionMarkerPath = (profileDir: string): string => path.join(profileDir, 'iqiyi-tv-session.json');

const hasConfirmedSession = (profileDir: string): boolean => fs.existsSync(getSessionMarkerPath(profileDir));

const saveConfirmedSession = (profileDir: string, credentialEmail: string): void => {
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    getSessionMarkerPath(profileDir),
    JSON.stringify({ credentialEmail: String(credentialEmail || '').trim().toLowerCase(), confirmedAt: nowIso() })
  );
};

const clearConfirmedSession = (profileDir: string): void => {
  fs.rmSync(getSessionMarkerPath(profileDir), { force: true });
};

const nowIso = () => new Date().toISOString();

const baseSteps = (): IqiyiTvAutomationStep[] => [
  { key: STEP_KEYS.request, label: 'Solicitacao recebida', status: 'success', updatedAt: nowIso() },
  { key: STEP_KEYS.dispatch, label: 'Automacao em background iniciada', status: 'pending' },
  { key: STEP_KEYS.login, label: 'Login automatico na IQIYI', status: 'pending' },
  { key: STEP_KEYS.code, label: 'Insercao do codigo informado', status: 'pending' },
  { key: STEP_KEYS.logout, label: 'Finalizacao', status: 'pending' }
];

export const createInitialIqiyiJobStatus = (requestId: string): IqiyiTvAutomationJobStatus => {
  const now = nowIso();
  return {
    requestId,
    status: 'queued',
    message: 'Solicitacao recebida e aguardando execucao.',
    steps: baseSteps(),
    createdAt: now,
    updatedAt: now
  };
};

const updateStep = (
  job: IqiyiTvAutomationJobStatus,
  stepKey: string,
  status: IqiyiTvAutomationStepStatus,
  details?: string
): IqiyiTvAutomationJobStatus => {
  const updatedAt = nowIso();
  const steps = job.steps.map((step) =>
    step.key === stepKey ? { ...step, status, details, updatedAt } : step
  );
  return { ...job, steps, updatedAt };
};

const updateJob = (
  job: IqiyiTvAutomationJobStatus,
  status: IqiyiTvAutomationExecutionStatus,
  message: string
): IqiyiTvAutomationJobStatus => ({
  ...job,
  status,
  message,
  updatedAt: nowIso()
});

const parseProxyConfig = (rawValue: string): { server: string; username?: string; password?: string } | null => {
  const raw = rawValue.trim();
  if (!raw) return null;

  try {
    const parsed = new URL(raw);
    if (!parsed.hostname || !parsed.port) return null;
    return {
      server: `${parsed.protocol || 'http:'}//${parsed.hostname}:${parsed.port}`,
      username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined
    };
  } catch {
    const parts = raw.split(':');
    if (parts.length < 4) return null;
    const [host, port, username, ...passwordParts] = parts;
    if (!host || !port || !username || passwordParts.length === 0) return null;
    return {
      server: `http://${host}:${port}`,
      username,
      password: passwordParts.join(':')
    };
  }
};

const getPatchrightProxyConfig = (): { server: string; username?: string; password?: string } | null => {
  const rawProxy =
    process.env.PATCHRIGHT_PROXY_URL ||
    process.env.VIKI_PROXY_URL ||
    process.env.DECODO_PROXY_URL ||
    '';
  return parseProxyConfig(String(rawProxy || ''));
};

const dismissCookieBanner = async (page: any): Promise<void> => {
  try {
    const targets = [page, ...(typeof page.frames === 'function' ? page.frames() : [])];
    for (const ctx of targets) {
      try {
        const acceptCookies = ctx
          .locator('.accept-all, button:has-text("Aceitar todos os cookies"), button:has-text("Accept all")')
          .or(ctx.getByText(/^\s*(Aceitar todos os cookies|Accept all( cookies)?)\s*$/i));
        if (await acceptCookies.count()) {
          await acceptCookies.first().click({ force: true, timeout: 2500 }).catch(() => {});
          await page.waitForTimeout(500);
        }
      } catch {
        // ignore frame error
      }
    }
    // Fallback direto via DOM caso o botão seja div/span
    await page.evaluate(`(() => {
      const els = Array.from(document.querySelectorAll('button, a, div, span'));
      for (const el of els) {
        const txt = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (/^(aceitar todos os cookies|accept all( cookies)?)$/i.test(txt)) {
          const rect = el.getBoundingClientRect();
          if (rect.width > 40 && rect.height > 20) {
            el.click();
            return true;
          }
        }
      }
      return false;
    })()`).catch(() => false);
  } catch {
    // ignore
  }
};

const tryAiVisionRecovery = async (page: any, goal: string): Promise<boolean> => {
  try {
    const vp = page.viewportSize?.() || { width: 390, height: 844 };
    const buf = await page.screenshot({ type: 'jpeg', quality: 75, fullPage: false }).catch(() => null);
    if (!buf) return false;
    const base64 = Buffer.from(buf).toString('base64');

    const prompt = `Você está ajudando uma automação Playwright a conectar uma conta IQIYI na TV (viewport ${vp.width}x${vp.height}).
Objetivo atual: ${goal}

Analise a captura de tela e identifique o próximo clique necessário (ex: fechar banner de cookies "Aceitar todos os cookies", clicar em "Iniciar sessão agora", clicar em login por palavra-passe/senha).
Responda APENAS JSON válido:
{
  "action": "click_text" | "click_coords" | "none",
  "text": string | null,
  "x": number | null,
  "y": number | null,
  "reason": string
}`;

    const res = await callGeminiWithFallback({
      feature: 'privado_credenciais',
      parts: [
        { text: prompt },
        { inlineData: { mimeType: 'image/jpeg', data: base64 } }
      ],
      temperature: 0.1,
      maxOutputTokens: 250,
      jsonMode: true
    });

    const parsed = res.ok ? res.json : null;
    if (!parsed || parsed.action === 'none') return false;
    console.log(`[IQIYI IA] 🤖 Ação sugerida: ${parsed.action} | text="${parsed.text || ''}" | coords=(${parsed.x},${parsed.y}) | ${parsed.reason || ''}`);

    if (parsed.action === 'click_text' && parsed.text) {
      const cleanTxt = String(parsed.text).trim();
      const targets = [page, ...(typeof page.frames === 'function' ? page.frames() : [])];
      for (const ctx of targets) {
        try {
          const loc = ctx.getByText(cleanTxt, { exact: false });
          if (await loc.count()) {
            await loc.first().click({ force: true, timeout: 3000 });
            await page.waitForTimeout(1000);
            return true;
          }
        } catch { }
      }
    }

    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      await page.mouse.click(parsed.x, parsed.y);
      await page.waitForTimeout(1000);
      return true;
    }
    return false;
  } catch (err: any) {
    console.warn('[IQIYI IA] Falha na recuperação por visão:', err?.message || err);
    return false;
  }
};

const extractVisibleIqiyiLoginError = async (page: any): Promise<string> => {
  return page.evaluate(`(() => {
    const normalize = (v) => String(v || '').replace(/\\s+/g, ' ').trim();
    const selectors = ['.passport-error', '.passport-tip', '[role="alert"]', '[class*="error" i]', '[class*="toast" i]'];
    for (const sel of selectors) {
      const els = Array.from(document.querySelectorAll(sel));
      for (const el of els) {
        const text = normalize(el.innerText || el.textContent || '');
        if (text && text.length > 3 && text.length < 220) {
          if (/incorret|inv[aá]lid|wrong|password|palavra-passe|erro|falha|conta|account|expir/i.test(text)) {
            return text;
          }
        }
      }
    }
    return '';
  })()`);
};

const extractVisibleIqiyiTvError = async (page: any): Promise<string> => {
  return page.evaluate(`(() => {
    const normalize = (v) => String(v || '').replace(/\\s+/g, ' ').trim();
    const selectors = ['[role="alert"]', '[class*="error" i]', '[class*="toast" i]', '[class*="tip" i]', '[class*="msg" i]'];
    for (const sel of selectors) {
      const els = Array.from(document.querySelectorAll(sel));
      for (const el of els) {
        const text = normalize(el.innerText || el.textContent || '');
        if (!text || text.length < 4 || text.length > 250) continue;
        if (/inv[aá]lid|invalid|expirad|expired|incorret|erro|falha|tente novamente|try again|n[aã]o encontrado/i.test(text)) {
          return text;
        }
      }
    }
    return '';
  })()`);
};

export const runIqiyiTvAutomationJob = async (
  payload: IqiyiTvAutomationPayload,
  onUpdate: (nextStatus: IqiyiTvAutomationJobStatus) => void
): Promise<void> => {
  let status = createInitialIqiyiJobStatus(payload.requestId);

  const push = (next: IqiyiTvAutomationJobStatus) => {
    status = next;
    onUpdate(status);
  };

  push(updateJob(status, 'running', 'Automacao IQIYI iniciada.'));
  push(updateStep(status, STEP_KEYS.dispatch, 'running', 'Inicializando navegador em modo smartphone.'));

  let sessionLease: TvSessionLease | null = null;
  let page: any = null;
  try {
    const patchrightModule = await import('patchright');
    const { chromium, devices } = patchrightModule as any;

    const proxy = getPatchrightProxyConfig();
    sessionLease = await acquireTvSession(
      'iqiyi',
      payload.credentialEmail,
      chromium,
      devices,
      proxy
    );
    const context = sessionLease.context;
    page = await context.newPage();

    push(
      updateStep(
        status,
        STEP_KEYS.dispatch,
        'success',
        `${proxy ? 'Navegador iniciado com proxy configurado' : 'Navegador iniciado'} usando perfil isolado da credencial.`
      )
    );
    let sessionWasConfirmed = hasConfirmedSession(sessionLease.profileDir);
    if (!sessionWasConfirmed) {
      const iqCookies = await context.cookies('https://www.iq.com').catch(() => []);
      const hasAuthCookie = iqCookies.some(
        (c: any) =>
          (c.name === 'I00001' || c.name === 'I00002' || c.name === 'P00001' || c.name === 'P00003') &&
          String(c.value || '').length > 5
      );
      if (hasAuthCookie) {
        saveConfirmedSession(sessionLease.profileDir, payload.credentialEmail);
        sessionWasConfirmed = true;
      }
    }
    let hasLoginLanding = false;

    if (!sessionWasConfirmed) {
      push(updateStep(status, STEP_KEYS.login, 'running', 'Autenticando a credencial IQIYI...'));
      await page.goto('https://www.iq.com/brLogin', { waitUntil: 'load', timeout: 120000 }).catch(() =>
        page.goto('https://www.iq.com/brLogin', { waitUntil: 'domcontentloaded', timeout: 120000 })
      );
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(1500);
      await dismissCookieBanner(page);

      const loginLandingBtn = page
        .locator('button.button')
        .or(page.getByRole('button', { name: /^(sign in|log in|iniciar sess[aã]o(\s+agora)?)$/i }))
        .or(page.getByText(/^(sign in|log in|iniciar sess[aã]o(\s+agora)?)$/i));
      hasLoginLanding =
        page.url().includes('brLogin') &&
        (await loginLandingBtn.count()) > 0 &&
        (await loginLandingBtn.first().isVisible().catch(() => false));

      if (hasLoginLanding) {
        const loginModal = page.locator('#login-sdk-container');
        const passOptionBtn = loginModal
          .locator('.passport-btn-login:has(.passport-icon_password), .passport-btn:has(.passport-icon_password)')
          .or(loginModal.locator('.passport-btn', { hasText: /password|palavra-passe|palavra passe|senha/i }))
          .or(loginModal.getByText(/log in with password|sign in with password|iniciar sess[aã]o com palavra-passe|entrar com senha/i));

        // O SDK de login da IQIYI pode hidratar após o load inicial; tenta clicar até 5x com espera
        let foundPass = false;
        for (let attempt = 0; attempt < 5 && !foundPass; attempt++) {
          await dismissCookieBanner(page);
          if (await loginLandingBtn.first().isVisible().catch(() => false)) {
            await loginLandingBtn.first().scrollIntoViewIfNeeded().catch(() => {});
            await loginLandingBtn.first().click({ timeout: 4000 }).catch(() =>
              loginLandingBtn.first().click({ force: true, timeout: 4000 }).catch(() => {})
            );
          }
          foundPass = await passOptionBtn.first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
          if (!foundPass && attempt >= 2) {
            await tryAiVisionRecovery(
              page,
              'Fechar qualquer banner de cookies, clicar no botão verde Iniciar sessão agora (ou Sign in) e abrir as opções de login por palavra-passe.'
            );
            foundPass = await passOptionBtn.first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
          }
        }

        if (!foundPass) {
          const visibleLoginText = String(await loginModal.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
          const fs = await import('fs');
          if (!fs.existsSync('artifacts')) fs.mkdirSync('artifacts', { recursive: true });
          await page.screenshot({ path: 'artifacts/iqiyi_tv_password_option_missing.png', fullPage: true }).catch(() => undefined);
          throw new Error(`Opcao de login por palavra-passe nao encontrada na IQIYI. Tela: ${visibleLoginText || 'sem conteudo'}`);
        }

      await passOptionBtn.first().click({ force: true });
      await page.waitForTimeout(1800);

      const inputs = loginModal.locator('input.passport-input__input');
      if ((await inputs.count()) < 2) {
        throw new Error('Campos de e-mail e palavra-passe nao encontrados na IQIYI.');
      }

      await inputs.nth(0).fill(payload.credentialEmail);
      await inputs.nth(1).fill(payload.credentialPassword);
      await page.waitForTimeout(300);

      const submitBtn = loginModal
        .locator('.passport-btn.passport-btn-primary')
        .or(loginModal.locator('input[type="submit"], input[type="button"][value*="login" i], input[type="button"][value*="sign in" i]'));

      if (!(await submitBtn.count())) {
        throw new Error('Botao "Iniciar sessao" do formulario nao encontrado na IQIYI.');
      }

      await submitBtn.last().click({ force: true });

      // Polling para aguardar conclusao do login
      let loggedIn = false;
      for (let i = 0; i < 25; i++) {
        await page.waitForTimeout(400);
        const stillHasVisibleInputs = (await inputs.count().catch(() => 0)) > 0 && await inputs.first().isVisible().catch(() => false);
        const leftBrLogin = !page.url().includes('brLogin');
        if (leftBrLogin || !stillHasVisibleInputs) {
          loggedIn = true;
          break;
        }
        const loginErr = await extractVisibleIqiyiLoginError(page).catch(() => '');
        if (loginErr) {
          throw new Error(loginErr);
        }
      }

      if (!loggedIn) {
        const loginErr = await extractVisibleIqiyiLoginError(page).catch(() => '');
        const fs = await import('fs');
        if (!fs.existsSync('artifacts')) fs.mkdirSync('artifacts', { recursive: true });
        await page.screenshot({ path: 'artifacts/iqiyi_tv_error_login.png', fullPage: true }).catch(() => undefined);
        throw new Error(loginErr || 'Login nao concluido na IQIYI.');
      }

      saveConfirmedSession(sessionLease.profileDir, payload.credentialEmail);
      }
    }
    push(updateStep(
      status,
      STEP_KEYS.login,
      'success',
      sessionWasConfirmed || !hasLoginLanding ? 'Sessao persistente da credencial reutilizada.' : 'Login na IQIYI concluido.'
    ));
    push(updateStep(status, STEP_KEYS.code, 'running', 'Acessando iq.com/tv e enviando o codigo da TV...'));

    await page.goto('https://www.iq.com/tv', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2500);
    await dismissCookieBanner(page);

    const tvCodeInput = page.locator(
      'input.input, input[maxlength="6"], input[placeholder*="código" i], input[placeholder*="codigo" i], input[placeholder*="code" i]'
    );

    if (!(await tvCodeInput.count())) {
      await page.waitForTimeout(2500);
    }

    if (!(await tvCodeInput.count())) {
      const fs = await import('fs');
      if (!fs.existsSync('artifacts')) fs.mkdirSync('artifacts', { recursive: true });
      await page.screenshot({ path: 'artifacts/iqiyi_tv_error_page.png', fullPage: true }).catch(() => undefined);
      throw new Error('Campo para inserir o codigo nao encontrado em iq.com/tv.');
    }

    await tvCodeInput.first().fill(payload.tvCode.trim());
    await page.waitForTimeout(300);

    const continueBtn = page
      .locator('.button', { hasText: /Continuar|Continue/i })
      .or(page.getByRole('button', { name: /Continuar|Continue/i }))
      .or(page.getByText(/^Continuar$/i));

    if (!(await continueBtn.count())) {
      throw new Error('Botao Continuar nao encontrado em iq.com/tv.');
    }

    await continueBtn.first().click({ force: true });
    await page.waitForTimeout(3500);

    const pageTextAfterCode = String(await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    const requiresSignInAfterCode =
      /successfully connected to tv,? sign in to watch on your tv/i.test(pageTextAfterCode) ||
      /\/login\?/i.test(page.url());
    if (requiresSignInAfterCode) {
      clearConfirmedSession(sessionLease.profileDir);
      await context.clearCookies().catch(() => {});
      throw new Error('O codigo da TV foi aceito, mas a conta IQIYI nao ficou autenticada para concluir o login na TV.');
    }

    const tvError = await extractVisibleIqiyiTvError(page).catch(() => '');
    if (tvError) {
      throw new Error(tvError);
    }

    const tvSuccess =
      /login successfully,? now you can watch on your tv|login successful,? you can watch on your tv now|login bem-sucedido,? agora voc[eê] pode assistir na sua tv/i.test(pageTextAfterCode);
    if (!tvSuccess) {
      throw new Error('O iQIYI nao confirmou o login bem-sucedido na TV.');
    }

    saveConfirmedSession(sessionLease.profileDir, payload.credentialEmail);
    push(updateStep(status, STEP_KEYS.code, 'success', 'Login na TV confirmado pela IQIYI.'));
    push(updateStep(status, STEP_KEYS.logout, 'success', 'Conexao concluida com sucesso.'));
    push(updateJob(status, 'success', 'Conexao da TV na IQIYI concluida com sucesso!'));
  } catch (err: any) {
    const errorMessage = err?.message || 'Erro inesperado durante a automacao IQIYI TV.';
    const runningStep = status.steps.find((s) => s.status === 'running');
    if (runningStep) {
      push(updateStep(status, runningStep.key, 'failed', errorMessage));
    } else {
      push(updateStep(status, STEP_KEYS.code, 'failed', errorMessage));
    }
    push(updateJob(status, 'failed', errorMessage));
  } finally {
    await page?.close().catch(() => undefined);
    sessionLease?.release();
  }
};
