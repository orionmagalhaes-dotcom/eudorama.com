import fs from 'fs';
import path from 'path';
import { createVikiPatchrightContext } from './vikiPatchrightBrowser.ts';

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

const activeCredentialJobs = new Map<string, Promise<void>>();

const getIqiyiProfileKey = (credentialEmail: string): string =>
  `iqiyi_${String(credentialEmail || '').trim().toLowerCase()}`;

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

const runExclusivelyForCredential = async (credentialEmail: string, job: () => Promise<void>): Promise<void> => {
  const profileKey = getIqiyiProfileKey(credentialEmail);
  const previousJob = activeCredentialJobs.get(profileKey);
  const currentJob = (previousJob || Promise.resolve()).catch(() => undefined).then(job);
  activeCredentialJobs.set(profileKey, currentJob);

  try {
    await currentJob;
  } finally {
    if (activeCredentialJobs.get(profileKey) === currentJob) {
      activeCredentialJobs.delete(profileKey);
    }
  }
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
    const acceptCookies = page.locator('.accept-all').or(page.getByText(/Aceitar todos os cookies|Accept all/i));
    if (await acceptCookies.count()) {
      await acceptCookies.first().click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(400);
    }
  } catch {
    // ignore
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
  await runExclusivelyForCredential(payload.credentialEmail, async () => {
  let status = createInitialIqiyiJobStatus(payload.requestId);

  const push = (next: IqiyiTvAutomationJobStatus) => {
    status = next;
    onUpdate(status);
  };

  push(updateJob(status, 'running', 'Automacao IQIYI iniciada.'));
  push(updateStep(status, STEP_KEYS.dispatch, 'running', 'Inicializando navegador em modo smartphone.'));

  let browser: any = null;
  try {
    const patchrightModule = await import('patchright');
    const { chromium, devices } = patchrightModule as any;

    const proxy = getPatchrightProxyConfig();
    const browserSession = await createVikiPatchrightContext(
      chromium,
      devices,
      proxy,
      getIqiyiProfileKey(payload.credentialEmail),
      { forcePersistentProfile: true }
    );
    browser = browserSession.browser;
    const context = browserSession.context;
    const page = await context.newPage();

    push(
      updateStep(
        status,
        STEP_KEYS.dispatch,
        'success',
        `${proxy ? 'Navegador iniciado com proxy configurado' : 'Navegador iniciado'} usando perfil isolado da credencial.`
      )
    );
    const sessionWasConfirmed = hasConfirmedSession(browserSession.profileDir);
    if (sessionWasConfirmed) {
      push(updateStep(status, STEP_KEYS.login, 'success', 'Sessao persistente da credencial reutilizada.'));
    } else {
      push(updateStep(status, STEP_KEYS.login, 'running', 'Autenticando a credencial IQIYI e salvando a sessao persistente...'));
      await page.goto('https://www.iq.com/brLogin', { waitUntil: 'domcontentloaded', timeout: 120000 });
      await page.waitForTimeout(2500);
      await dismissCookieBanner(page);

      const loginLandingBtn = page
        .getByRole('button', { name: /^(sign in|log in|iniciar sess[aã]o)$/i })
        .or(page.getByText(/^(sign in|log in|iniciar sess[aã]o)$/i));
      const hasLoginLanding =
        page.url().includes('brLogin') &&
        (await loginLandingBtn.count()) > 0 &&
        (await loginLandingBtn.first().isVisible().catch(() => false));

      if (!hasLoginLanding) {
        throw new Error('Tela inicial de login da IQIYI nao encontrada para criar a sessao da credencial.');
      }

      await loginLandingBtn.first().click({ force: true, timeout: 5000 });
      await page.waitForTimeout(500);

      const loginModal = page.locator('#login-sdk-container');

      const passOptionBtn = loginModal
        .locator('.passport-btn-login:has(.passport-icon_password), .passport-btn:has(.passport-icon_password)')
        .or(loginModal.locator('.passport-btn', { hasText: /password|palavra-passe|palavra passe|senha/i }))
        .or(loginModal.getByText(/log in with password|sign in with password|iniciar sess[aã]o com palavra-passe|entrar com senha/i));

      try {
        await passOptionBtn.first().waitFor({ state: 'visible', timeout: 10000 });
      } catch {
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

      push(updateStep(status, STEP_KEYS.login, 'success', 'Login na IQIYI concluido; sessao persistente sera confirmada na TV.'));
    }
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
      clearConfirmedSession(browserSession.profileDir);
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

    saveConfirmedSession(browserSession.profileDir, payload.credentialEmail);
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
    if (browser) {
      try {
        await browser.close();
      } catch {
        // ignore close errors
      }
    }
  }
  });
};
