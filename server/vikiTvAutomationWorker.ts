import { acquireTvSession, type TvSessionLease } from './tvSessionPool.ts';

export type VikiTvModel = 'samsung' | 'lg' | 'android';
export type VikiTvAutomationExecutionStatus = 'queued' | 'running' | 'success' | 'failed';
export type VikiTvAutomationStepStatus = 'pending' | 'running' | 'success' | 'failed';

export interface VikiTvAutomationStep {
  key: string;
  label: string;
  status: VikiTvAutomationStepStatus;
  details?: string;
  updatedAt?: string;
}

export interface VikiTvAutomationJobStatus {
  requestId: string;
  status: VikiTvAutomationExecutionStatus;
  message: string;
  steps: VikiTvAutomationStep[];
  createdAt: string;
  updatedAt: string;
}

export interface VikiTvAutomationPayload {
  requestId: string;
  tvModel: VikiTvModel;
  tvUrl: string;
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

const nowIso = () => new Date().toISOString();

const baseSteps = (): VikiTvAutomationStep[] => [
  { key: STEP_KEYS.request, label: 'Solicitacao recebida', status: 'success', updatedAt: nowIso() },
  { key: STEP_KEYS.dispatch, label: 'Automacao em background iniciada', status: 'pending' },
  { key: STEP_KEYS.login, label: 'Login automatico na Viki', status: 'pending' },
  { key: STEP_KEYS.code, label: 'Insercao do codigo informado', status: 'pending' },
  { key: STEP_KEYS.logout, label: 'Logout e finalizacao', status: 'pending' }
];

export const createInitialJobStatus = (requestId: string): VikiTvAutomationJobStatus => {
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
  job: VikiTvAutomationJobStatus,
  stepKey: string,
  status: VikiTvAutomationStepStatus,
  details?: string
): VikiTvAutomationJobStatus => {
  const updatedAt = nowIso();
  const steps = job.steps.map((step) =>
    step.key === stepKey ? { ...step, status, details, updatedAt } : step
  );
  return { ...job, steps, updatedAt };
};

const updateJob = (
  job: VikiTvAutomationJobStatus,
  status: VikiTvAutomationExecutionStatus,
  message: string
): VikiTvAutomationJobStatus => ({
  ...job,
  status,
  message,
  updatedAt: nowIso()
});

const clickFirstText = async (page: any, texts: string[]): Promise<boolean> => {
  for (const text of texts) {
    const loc = page.getByText(text, { exact: false });
    const count = await loc.count();
    for (let i = 0; i < count; i += 1) {
      try {
        await loc.nth(i).click({ timeout: 1500 });
        return true;
      } catch {
        // try next match
      }
    }
  }
  return false;
};

const clickExactText = async (page: any, texts: string[]): Promise<boolean> => {
  for (const text of texts) {
    const loc = page.getByRole('button', { name: text, exact: true })
      .or(page.getByRole('link', { name: text, exact: true }));
    const count = await loc.count();
    for (let i = 0; i < count; i += 1) {
      try {
        await loc.nth(i).click({ timeout: 1500 });
        return true;
      } catch {
        // next
      }
    }
  }
  return false;
};

const clickLoginCta = async (page: any): Promise<boolean> => {
  const locators = [
    page.locator('button[aria-label="Log in" i], button[aria-label="Sign in" i], button[aria-label="Fazer login" i], button[aria-label="Iniciar sessão" i], button[aria-label="Iniciar sessao" i]'),
    page.getByRole('button', { name: /^(log\s*in|sign\s*in|fazer\s+login|iniciar\s+sess[aã]o|entrar)$/i }),
    page.getByRole('link', { name: /^(log\s*in|sign\s*in|fazer\s+login|iniciar\s+sess[aã]o|entrar)$/i }),
    page.locator('a[href*="/sign-in"]:not([href*="/legal"]), a[href*="/web-sign-in"]:not([href*="/legal"])')
  ];
  for (const locator of locators) {
    const count = await locator.count();
    for (let index = 0; index < count; index++) {
      const element = locator.nth(index);
      try {
        if (!(await element.isVisible())) continue;
        await element.click({ timeout: 3000 });
        return true;
      } catch {}
    }
  }
  return false;
};

const clickEmailLoginCta = async (page: any): Promise<boolean> => {
  const locators = [
    page.locator('button[aria-label="Email Sign In Button" i]'),
    page.getByRole('button', { name: /^continue with e-?mail$|^continuar com e-?mail$/i })
  ];
  for (const locator of locators) {
    const count = await locator.count();
    for (let index = 0; index < count; index++) {
      const element = locator.nth(index);
      try {
        if (!(await element.isVisible())) continue;
        await element.click({ timeout: 3000 });
        return true;
      } catch {}
    }
  }
  return false;
};

const submitVikiEmailLogin = async (page: any, passwordInput: any): Promise<boolean> => {
  const passwordForm = passwordInput.first().locator('xpath=ancestor::form[1]');
  const formSubmit = passwordForm.getByRole('button', { name: /^(continue|continuar|prosseguir|entrar|log in|fazer login|sign in)$/i });
  try {
    if (await formSubmit.isVisible()) {
      await formSubmit.click({ timeout: 3000 });
      return true;
    }
  } catch {}

  return clickExactText(page, [
    'Continue',
    'Continuar',
    'Prosseguir',
    'Entrar',
    'Log in',
    'Log in with email',
    'Fazer login',
    'Fazer login com e-mail',
    'Iniciar sessão com e-mail',
    'Sign in'
  ]);
};

const openVikiEmailLoginForm = async (page: any): Promise<boolean> => {
  const loginFormAlreadyVisible = (await page.getByText(/forgot password|esqueceu a senha/i, { exact: false }).count().catch(() => 0)) > 0;
  if (loginFormAlreadyVisible) return true;

  const switchToLogin = page.getByRole('button', { name: /^log in with email$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$|^entrar com (o )?e-?mail$/i })
    .or(page.getByText(/^log in with email$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$|^entrar com (o )?e-?mail$/i));
  const count = await switchToLogin.count();
  for (let index = 0; index < count; index++) {
    const element = switchToLogin.nth(index);
    try {
      if (!(await element.isVisible())) continue;
      await element.click({ timeout: 3000 });
      await page.waitForTimeout(400);
      return true;
    } catch {}
  }
  return false;
};

const getVisibleVikiControls = async (page: any): Promise<string> => {
  const controls = await page.locator('a, button, [role="button"]').evaluateAll((elements: any[]) =>
    elements
      .filter((element) => {
        const style = globalThis.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
      })
      .map((element) => String(element.innerText || element.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 20)
  ).catch(() => []);
  return controls.join(' | ');
};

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


const performLogout = async (page: any): Promise<{ ok: boolean; details: string }> => {
  const controls = page.locator(
    'button[aria-label*="Account" i], button[aria-label*="Profile" i], a[aria-label*="Account" i], a[aria-label*="Profile" i], button[aria-label*="Menu" i]'
  );

  if (await controls.count()) {
    try {
      await controls.first().click({ timeout: 1000 });
      await page.waitForTimeout(300);
    } catch {
      // fallback below
    }
  } else {
    const genericControls = page.locator('button,a,[role="button"]');
    const total = await genericControls.count();
    const topRight: Array<{ index: number; x: number }> = [];
    for (let i = 0; i < total; i += 1) {
      const item = genericControls.nth(i);
      let box: { x: number; y: number } | null = null;
      try {
        box = await item.boundingBox();
      } catch {
        box = null;
      }
      if (!box) continue;
      if (box.y <= 110 && box.x >= 140) topRight.push({ index: i, x: box.x });
    }

    topRight.sort((a, b) => b.x - a.x);
    for (const candidate of topRight.slice(0, 3)) {
      try {
        await genericControls.nth(candidate.index).click({ timeout: 800 });
        await page.waitForTimeout(300);
        break;
      } catch {
        // keep trying
      }
    }
  }

  const clickedLogout = await clickFirstText(page, ['Log Out', 'Logout']);
  if (!clickedLogout) {
    return { ok: false, details: 'Botao Log Out nao encontrado' };
  }

  // Polling dinâmico rápido para confirmar logout
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(200);
    const bodyText = String(await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    if (/Log in|Create Account|Install the app|Watchlist/i.test(bodyText)) {
      return { ok: true, details: 'Logout confirmado' };
    }
  }

  return { ok: true, details: 'Log Out clicado' };
};

const extractVisibleVikiTvError = async (page: any): Promise<string> => {
  return page.evaluate(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const isGlobalNotice = (text) => {
      const lower = normalize(text).toLowerCase();
      return lower.includes('termos de uso') || lower.includes('política de privacidade') || lower.includes('politica de privacidade') || lower.includes('rastreamento');
    };
    const looksLikeTvCodeError = (value) => {
      const lower = normalize(value).toLowerCase();
      if (!lower || isGlobalNotice(lower)) return false;
      return (/code|tv|c[oó]digo|codigo|televis/i.test(lower) && /invalid|valid|expired|expir|inv[aá]lid|v[aá]lid|n[aã]o|nao/i.test(lower));
    };

    // 1. Prioriza erro renderizado diretamente no container do form / componente de linking da Viki
    const formErrorEl = document.querySelector('main [class*="sc-c46d3ac9-8"], main form ~ div, main form + div');
    if (formErrorEl) {
      const text = normalize(formErrorEl.innerText || formErrorEl.textContent || '');
      // O seletor também encontra contêineres normais do formulário. Só considere
      // o conteúdo um erro se ele realmente tiver o padrão de erro do código.
      if (text && !isGlobalNotice(text) && looksLikeTvCodeError(text)) return text;
    }

    const selectors = ['main [role="alert"]:not(#__next-route-announcer__)', 'main .alert', 'main .error', 'main [class*="error" i]'];
    const candidates = selectors.flatMap((selector) =>
      Array.from(document.querySelectorAll(selector))
        .map((element) => normalize(element.innerText || element.textContent || ''))
        .filter((text) => text && !isGlobalNotice(text))
    );

    const patterns = [
      /Please enter a valid (?:Samsung|LG|Android)?\\s*TV code\\.?/i,
      /Code is not valid\\.?/i,
      /O c[oó]digo[^.!?]*(?:inv[aá]lido|v[aá]lido)[^.!?]*[.!?]?/i,
      /Por favor, insira um c[oó]digo v[aá]lido/i
    ];

    for (const cand of candidates) {
      for (const pattern of patterns) {
        const match = cand.match(pattern);
        if (match) return match[0];
      }
      if (looksLikeTvCodeError(cand)) return cand;
    }

    // Busca no texto principal (excluindo avisos do topo)
    const mainEl = document.querySelector('main');
    const mainText = normalize(mainEl ? mainEl.innerText : '');
    for (const pattern of patterns) {
      const match = mainText.match(pattern);
      if (match) return match[0];
    }

    return candidates.find(looksLikeTvCodeError) || '';
  })()`);
};

const extractVisibleVikiLoginError = async (page: any): Promise<string> => {
  return page.evaluate(`(() => {
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const looksLikeLoginError = (value) => {
      const lower = normalize(value).toLowerCase();
      if (!lower) return false;
      return /unexpected issue|try again|wrong password|incorrect|invalid|recaptcha|something went wrong|email or password|senha|incorret|inval/i.test(lower);
    };
    const selectors = ['[role="alert"]', '[aria-live]', '.alert', '.error', '[class*="error" i]', '[class*="alert" i]'];
    const candidates = selectors.flatMap((selector) => Array.from(document.querySelectorAll(selector)).map((element) => normalize(element.innerText || element.textContent || '')).filter(Boolean));
    const allText = normalize(candidates.join(' ') + ' ' + (document.body.innerText || ''));
    const patterns = [
      /Oh no, something went wrong!/i,
      /There has been an unexpected issue\. Please try again in a few minutes\./i,
      /The email or password you entered did not match our records\. Please double-check and try again\./i,
      /Your password is incorrect\./i
    ];
    for (const pattern of patterns) {
      const match = allText.match(pattern);
      if (match) return match[0];
    }
    const specific = candidates.find(looksLikeLoginError);
    if (specific) return specific;
    const bodySentences = normalize(document.body.innerText || '').split(/(?<=[.!?])\\s+/).map(normalize).filter(Boolean);
    return bodySentences.find(looksLikeLoginError) || '';
  })()`);
};

export const runVikiTvAutomationJob = async (
  payload: VikiTvAutomationPayload,
  onUpdate: (nextStatus: VikiTvAutomationJobStatus) => void
): Promise<void> => {
  let status = createInitialJobStatus(payload.requestId);

  const push = (next: VikiTvAutomationJobStatus) => {
    status = next;
    onUpdate(status);
  };

  push(updateJob(status, 'running', 'Automacao iniciada.'));
  push(updateStep(status, STEP_KEYS.dispatch, 'running', 'Inicializando navegador em modo smartphone.'));

  let sessionLease: TvSessionLease | null = null;
  let page: any = null;
  try {
    const patchrightModule = await import('patchright');
    const { chromium, devices } = patchrightModule as any;

    const proxy = getPatchrightProxyConfig();
    sessionLease = await acquireTvSession('viki', payload.credentialEmail, chromium, devices, proxy);
    const context = sessionLease.context;
    page = await context.newPage();

    push(updateStep(status, STEP_KEYS.dispatch, 'success', `${proxy ? 'Navegador iniciado com proxy configurado' : 'Navegador iniciado'} usando perfil isolado da credencial.`));
    push(updateStep(status, STEP_KEYS.login, 'running', 'Abrindo pagina de conexao.'));

    await page.goto(payload.tvUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });

    const tvCodeInputSelector = 'input[aria-label^="Character" i], input[autocomplete="one-time-code"], input[placeholder*="Enter code" i], input[name="code"], input[name="linkingCode"], input[id="linkingCode"], input[placeholder*="código" i], input[placeholder*="codigo" i]';
    const emailInputSelector = 'input[placeholder="Email"], input[type="email"]';
    const authCtaSelector = 'button:has-text("Log in"), button:has-text("Sign in"), button:has-text("Entrar"), a:has-text("Log in"), a:has-text("Sign in"), a:has-text("Entrar"), button:has-text("Continue with Email"), button:has-text("Continuar com")';

    let emailAlreadyVisible = false;
    let codeAlreadyVisible = false;
    for (let waitAttempt = 0; waitAttempt < 30; waitAttempt++) {
      emailAlreadyVisible = (await page.locator(emailInputSelector).count().catch(() => 0)) > 0;
      codeAlreadyVisible = (await page.locator(tvCodeInputSelector).count().catch(() => 0)) > 0;
      const ctaVisible = (await page.locator(authCtaSelector).count().catch(() => 0)) > 0;
      if (emailAlreadyVisible || codeAlreadyVisible || ctaVisible) break;
      await page.waitForTimeout(500);
    }

    let codeInput = page.locator(tvCodeInputSelector);
    if (!emailAlreadyVisible && !codeAlreadyVisible) {
      let emailLoginCtaClicked = await clickEmailLoginCta(page);
      if (!emailLoginCtaClicked) {
        const loginCtaClicked = await clickLoginCta(page);
        if (loginCtaClicked) {
          await page.waitForTimeout(500);
          emailLoginCtaClicked = await clickEmailLoginCta(page);
        }
      }
      if (!emailLoginCtaClicked) {
        const visibleControls = await getVisibleVikiControls(page);
        await page.screenshot({ path: 'artifacts/viki_tv_login_cta_missing.png', fullPage: true }).catch(() => undefined);
        throw new Error(`Botao de login por e-mail nao encontrado. Controles visiveis: ${visibleControls || 'nenhum'}`);
      }
      await page.waitForTimeout(500);
      if (!(await openVikiEmailLoginForm(page))) {
        const visibleControls = await getVisibleVikiControls(page);
        await page.screenshot({ path: 'artifacts/viki_tv_login_form_missing.png', fullPage: true }).catch(() => undefined);
        throw new Error(`Formulario de login por e-mail nao encontrado. Controles visiveis: ${visibleControls || 'nenhum'}`);
      }
    }

    if (!codeAlreadyVisible) {
      const emailInput = page.locator('input[placeholder="Email"], input[type="email"], input[name*="email" i]');
      const passwordInput = page.locator('input[placeholder="Password"], input[placeholder="Senha"], input[type="password"], input[name*="password" i], input[name*="senha" i]');

      if (!(await emailInput.count()) || !(await passwordInput.count())) {
        throw new Error('Formulario de login nao encontrado');
      }

      await emailInput.first().fill(payload.credentialEmail);
      await passwordInput.first().fill(payload.credentialPassword);

      const continueClicked = await submitVikiEmailLogin(page, passwordInput);
      if (!continueClicked) throw new Error('Botao Continue nao encontrado');

      for (let i = 0; i < 40; i++) {
        await page.waitForTimeout(300);
        const codeVisibleNow = (await page.locator(tvCodeInputSelector).count().catch(() => 0)) > 0;
        const loginVisibleNow = (await page.locator('input[placeholder="Email"], input[type="email"]').count().catch(() => 0)) > 0;
        if (codeVisibleNow || !loginVisibleNow) break;
      }

      const stillOnLoginForm = (await page.locator('input[placeholder="Email"], input[type="email"]').count()) > 0;
      if (stillOnLoginForm) {
        const bodyText = await page.locator('body').innerText();
        const vikiLoginErrorText = await extractVisibleVikiLoginError(page);
        const fs = await import('fs');
        const safeRequestId = String(payload.requestId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
        const artifactDir = `artifacts/viki-tv-${safeRequestId}`;
        if (!fs.existsSync(artifactDir)) fs.mkdirSync(artifactDir, { recursive: true });
        fs.writeFileSync(`${artifactDir}/login_error_body.txt`, bodyText);
        fs.writeFileSync(`${artifactDir}/login_error_url.txt`, page.url());
        await page.screenshot({ path: `${artifactDir}/login_error_page.png`, fullPage: true }).catch(() => undefined);
        console.error(`[Viki TV] Login não concluído. requestId=${payload.requestId} url=${page.url()} erro=${vikiLoginErrorText || 'nenhum erro textual detectado'}`);
        throw new Error(vikiLoginErrorText || 'Login nao concluido na Viki');
      }
    }

    push(updateStep(status, STEP_KEYS.login, 'success', 'Login executado.'));
    push(updateStep(status, STEP_KEYS.code, 'running', 'Preenchendo codigo da TV.'));

    codeInput = page.locator(tvCodeInputSelector);
    if (!(await codeInput.count())) {
      await page.goto(payload.tvUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await page.waitForTimeout(1200);
      codeInput = page.locator(tvCodeInputSelector);
    }
    const cleanTvCode = String(payload.tvCode || '').toLowerCase().trim();
    if (!(await codeInput.count()) || !(await codeInput.first().isVisible().catch(() => false))) {
      const visibleControls = await getVisibleVikiControls(page);
      const bodyText = String(await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      await page.screenshot({ path: 'artifacts/viki_tv_code_input_missing.png', fullPage: true }).catch(() => undefined);
      throw new Error(`Campo do codigo da TV nao encontrado na Viki. Tela: ${bodyText || visibleControls || 'sem conteudo'}`);
    }

    const characterInputs = page.locator('input[aria-label^="Character" i]');
    if ((await characterInputs.count()) >= cleanTvCode.length) {
      for (let index = 0; index < cleanTvCode.length; index++) {
        await characterInputs.nth(index).fill(cleanTvCode[index]);
      }
    } else {
      await codeInput.first().focus().catch(() => {});
      await codeInput.first().click({ clickCount: 3 }).catch(() => {});
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await codeInput.first().fill(cleanTvCode);
      await page.evaluate(`(() => {
        const input = document.querySelector('input[autocomplete="one-time-code"], input[name="linkingCode"], input[id="linkingCode"], input[placeholder*="código" i], input[placeholder*="codigo" i], input[placeholder*="code" i]');
        if (input) {
          input.value = "${cleanTvCode}";
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`);
    }
    await page.waitForTimeout(300);

    let linkClicked = false;
    const formSubmitBtn = page.locator('form button[type="submit"], form button, button[class*="submit" i], button[class*="link" i], [data-testid*="link" i]');
    if (await formSubmitBtn.count()) {
      try {
        await formSubmitBtn.first().click({ timeout: 2000 });
        linkClicked = true;
      } catch {
        linkClicked = false;
      }
    }

    if (!linkClicked) {
      linkClicked = await clickFirstText(page, [
        'Link Now', 'Conectar agora', 'Vincular Agora', 'Vincular TV', 'Vincular agora',
        'Link TV', 'Link Device', 'Conectar', 'Vincular', 'Submit', 'Continue', 'Continuar'
      ]);
    }

    if (!linkClicked) {
      try {
        await codeInput.first().press('Enter', { timeout: 2000 });
      } catch {
        // Ignora caso o elemento tenha sido desativado ou sumido
      }
    }

    // Polling dinâmico aguardando resposta da vinculação do código da TV
    let bodyAfterCode = '';
    let invalidCode = false;
    let isTvLoginConfirmed = false;
    let isCodeAcceptedAwaitingTvConfirmation = false;
    let realTvErrorText = '';

    for (let i = 0; i < 30; i++) {
      await page.waitForTimeout(300);
      bodyAfterCode = String(await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();

      // Extrai erro real específico da vinculação (ignora termos de uso / anúncios)
      realTvErrorText = await extractVisibleVikiTvError(page).catch(() => '');
      invalidCode = Boolean(realTvErrorText) || /Code is not valid|valid (?:Samsung|LG|Android)?\s*TV Code|código.*não é válido|código inválido/i.test(bodyAfterCode);

      isTvLoginConfirmed = /tv log ?in successful|in[ií]cio de sess[aã]o na televis[aã]o bem sucedido|sua tv est[aá] vinculada|your tv is linked|tv vinculada|associei o meu dispositivo|i'?ve linked my device/i.test(bodyAfterCode);
      isCodeAcceptedAwaitingTvConfirmation = /linking to your .+ device is successful|a conex[aã]o ao seu dispositivo .+ foi bem-sucedida|correct code entered|c[oó]digo correto digitado/i.test(bodyAfterCode);

      // O Viki distingue o aceite do código da confirmação final na TV. Só a
      // mensagem explícita de login na televisão confirma a conexão.
      if (invalidCode || isTvLoginConfirmed) {
        break;
      }
    }

    if (invalidCode) {
      throw new Error(realTvErrorText || 'O codigo inserido e invalido ou ja expirou. Verifique o codigo exibido na TV e tente novamente.');
    }

    if (!isTvLoginConfirmed) {
      const fs = await import('fs');
      if (!fs.existsSync('artifacts')) fs.mkdirSync('artifacts', { recursive: true });
      fs.writeFileSync('artifacts/viki_tv_unconfirmed_body.txt', bodyAfterCode);
      await page.screenshot({ path: 'artifacts/viki_tv_unconfirmed.png', fullPage: true }).catch(() => undefined);
      throw new Error(
        isCodeAcceptedAwaitingTvConfirmation
          ? 'O codigo foi aceito, mas a TV ainda nao confirmou o login. Conclua a confirmacao exibida na TV e tente novamente com um novo codigo.'
          : 'A Viki nao confirmou o login bem-sucedido na TV.'
      );
    }

    push(
      updateStep(
        status,
        STEP_KEYS.code,
        'success',
        'Codigo enviado para vinculacao.'
      )
    );

    push(updateStep(status, STEP_KEYS.logout, 'running', 'Preservando sessao isolada da credencial.'));
    push(updateStep(status, STEP_KEYS.logout, 'success', 'Sessao mantida ativa para conexoes instantaneas.'));

    push(updateJob(status, 'success', 'Ciclo concluido com sucesso.'));
  } catch (error: any) {
    const message = error?.message || 'Erro inesperado';

    const stepToFail =
      status.steps.find((step) => step.status === 'running')?.key ||
      status.steps.find((step) => step.status === 'pending')?.key ||
      STEP_KEYS.dispatch;

    push(updateStep(status, stepToFail, 'failed', message));
    push(updateJob(status, 'failed', `Falha na automacao: ${message}`));
  } finally {
    await page?.close().catch(() => undefined);
    sessionLease?.release();
  }
};
