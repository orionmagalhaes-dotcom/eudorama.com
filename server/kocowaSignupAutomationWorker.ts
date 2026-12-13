import fs from 'fs';
import path from 'path';
import {
  createTempMailInbox,
  waitForKocowaEmail,
  type TempMailInbox,
  type TempMailProvider,
} from './tempMailClient.ts';
import { getServerSupabase } from './supabaseServer.ts';
import { rebalanceOverloadedCredentialsWithClient } from '../services/credentialRebalance.ts';
import { getWhatsAppStatus, getPhoneDigitsVariants, sendWhatsAppTextMessage } from './whatsappService.ts';
import { ORION_NOTIFY_PHONE } from './adminAccess.ts';

export type KocowaSignupStepStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped';

export interface KocowaSignupStep {
  key: string;
  label: string;
  status: KocowaSignupStepStatus;
  details?: string;
  updatedAt?: string;
}

export interface KocowaSignupAccountResult {
  index: number;
  status: 'queued' | 'running' | 'success' | 'failed';
  name: string;
  email: string;
  password: string;
  provider?: TempMailProvider;
  emailVerified: boolean;
  verificationNote?: string;
  savedToCredentials: boolean;
  credentialId?: string | null;
  message: string;
  steps: KocowaSignupStep[];
  createdAt: string;
  finishedAt?: string;
  screenshotPath?: string;
}

export interface KocowaSignupBatchJob {
  jobId: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed';
  password: string;
  quantity: number;
  saveToCredentials: boolean;
  name: string;
  completedCount: number;
  successCount: number;
  failedCount: number;
  message: string;
  accounts: KocowaSignupAccountResult[];
  autoCheckoutSession?: AssistedCheckoutSessionResult;
  createdAt: string;
  updatedAt: string;
}

export interface KocowaSignupHistoryRecord {
  id: string;
  jobId: string;
  email: string;
  password: string;
  name: string;
  provider?: TempMailProvider;
  emailVerified: boolean;
  verificationNote?: string;
  savedToCredentials: boolean;
  credentialId?: string | null;
  createdAt: string;
}

const KOCOWA_SIGNUP_URL = 'https://www.kocowa.com/pt_br/signup';
const HISTORY_FILE_PATH = path.resolve(path.join('artifacts', 'kocowa-signup-history.json'));
const SCREENSHOTS_DIR = path.resolve(path.join('artifacts', 'kocowa-signup'));

const nowIso = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const envFlag = (value: string | undefined): boolean => /^(1|true|yes|sim)$/i.test(String(value || '').trim());

const buildInitialAccountSteps = (): KocowaSignupStep[] => [
  { key: 'temp_email', label: 'Gerar e-mail temporário (TempMail)', status: 'pending' },
  { key: 'open_page', label: 'Acessar página de cadastro Kocowa+', status: 'pending' },
  { key: 'fill_step1', label: 'Preencher Nome, E-mail, Senha e clicar Próximo', status: 'pending' },
  { key: 'fill_step2', label: 'Preencher Nascimento (14/02/1996), Gênero e Confirmar', status: 'pending' },
  { key: 'verify_email', label: 'Validar e-mail / confirmar criação da conta', status: 'pending' },
];

const ensureDir = (dirPath: string) => {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
};

export const getKocowaSignupHistory = (): KocowaSignupHistoryRecord[] => {
  try {
    if (!fs.existsSync(HISTORY_FILE_PATH)) return [];
    const raw = fs.readFileSync(HISTORY_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const appendKocowaSignupHistory = (record: KocowaSignupHistoryRecord) => {
  try {
    ensureDir(path.dirname(HISTORY_FILE_PATH));
    const current = getKocowaSignupHistory();
    const updated = [record, ...current].slice(0, 200);
    fs.writeFileSync(HISTORY_FILE_PATH, JSON.stringify(updated, null, 2), 'utf8');
  } catch (err: any) {
    console.warn('[KocowaSignup] Erro ao salvar historico local:', err?.message || err);
  }
};

const markHistoryCredentialSaved = (email: string, credentialId: string | null) => {
  try {
    if (!fs.existsSync(HISTORY_FILE_PATH)) return;
    const current = getKocowaSignupHistory();
    let changed = false;
    const updated = current.map((item) => {
      if (String(item.email || '').trim().toLowerCase() === email.trim().toLowerCase()) {
        changed = true;
        return { ...item, savedToCredentials: true, credentialId };
      }
      return item;
    });
    if (changed) {
      fs.writeFileSync(HISTORY_FILE_PATH, JSON.stringify(updated, null, 2), 'utf8');
    }
  } catch {
    // ignore
  }
};

const notifyKocowaWhatsapp = async (message: string): Promise<void> => {
  try {
    const status = getWhatsAppStatus();
    if (status.state !== 'connected') return;
    const targets: string[] = [];
    const myPhone = String(status.userPhone || '').replace(/\D/g, '');
    if (myPhone) targets.push(myPhone);
    if (ORION_NOTIFY_PHONE) {
      const myVars = new Set(myPhone ? getPhoneDigitsVariants(myPhone) : []);
      const same = getPhoneDigitsVariants(ORION_NOTIFY_PHONE).some((v) => myVars.has(v));
      if (!same) targets.push(ORION_NOTIFY_PHONE);
    }
    for (const phone of targets) {
      await sendWhatsAppTextMessage(phone, message).catch(() => {});
    }
  } catch {
    // ignore
  }
};

const ensureKocowaCredentialSaved = async (
  email: string,
  password: string
): Promise<{ savedToCredentials: boolean; credentialId: string | null }> => {
  try {
    const supabase = getServerSupabase();
    const cleanEmail = email.trim();
    const { data: existing } = await supabase
      .from('credentials')
      .select('id')
      .eq('service', 'Kocowa+')
      .ilike('email', cleanEmail)
      .limit(1);

    let credentialId: string | null = null;
    if (Array.isArray(existing) && existing.length > 0 && existing[0]?.id) {
      credentialId = String(existing[0].id);
      await supabase
        .from('credentials')
        .update({
          password,
          published_at: new Date().toISOString(),
          is_visible: true,
        })
        .eq('id', credentialId);
    } else {
      const { data: inserted, error } = await supabase
        .from('credentials')
        .insert([
          {
            service: 'Kocowa+',
            email: cleanEmail,
            password,
            published_at: new Date().toISOString(),
            is_visible: true,
          },
        ])
        .select('id')
        .single();
      if (!error && inserted?.id) {
        credentialId = String(inserted.id);
      }
    }

    if (credentialId) {
      markHistoryCredentialSaved(cleanEmail, credentialId);
      await rebalanceOverloadedCredentialsWithClient(supabase, 'Kocowa+', {
        preferredCredId: credentialId,
      }).catch(() => {});
      return { savedToCredentials: true, credentialId };
    }
    return { savedToCredentials: false, credentialId: null };
  } catch (err: any) {
    console.warn('[KocowaCheckout] Erro ao salvar credencial Kocowa+:', err?.message || err);
    return { savedToCredentials: false, credentialId: null };
  }
};

function resolveChromiumExecutable(chromium: any): string | undefined {
  const envPath = process.env.VIKI_CHROMIUM_EXECUTABLE_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '';
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }

  try {
    const bundledPath = chromium.executablePath();
    if (bundledPath && fs.existsSync(bundledPath)) {
      return bundledPath;
    }
  } catch {
    // ignore
  }

  if (process.platform !== 'win32') {
    const systemBins = [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/snap/bin/chromium',
      '/usr/local/bin/chromium',
    ];
    for (const bin of systemBins) {
      if (fs.existsSync(bin)) return bin;
    }
  }

  return undefined;
}

const detectCaptchaChallenge = async (page: any): Promise<string | null> => {
  try {
    return await page.evaluate(() => {
      const selectors = [
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
        'iframe[src*="turnstile"]',
        'iframe[src*="arkose"]',
        '.g-recaptcha',
        '.cf-turnstile',
        '#challenge-running',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (el && (el.offsetWidth > 0 || el.offsetHeight > 0 || sel === '#challenge-running')) {
          return `Widget anti-bot detectado (${sel})`;
        }
      }

      const bodyText = (document.body?.innerText || '').toLowerCase();
      if (
        bodyText.includes('verify you are human') ||
        bodyText.includes('checking your browser') ||
        bodyText.includes('just a moment') ||
        (bodyText.includes('access denied') && bodyText.length < 1500)
      ) {
        return 'Página exibiu verificação anti-bot / bloqueio';
      }
      return null;
    });
  } catch {
    return null;
  }
};

const dismissCookiesBanner = async (page: any) => {
  const selectors = [
    '#onetrust-accept-btn-handler',
    'button:has-text("Aceitar Cookies")',
    'button:has-text("Rejeitar Cookies Não Necessários")',
    'button:has-text("Accept All Cookies")',
    'button:has-text("Accept All")',
  ];
  for (const sel of selectors) {
    try {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 800 })) {
        await btn.click({ timeout: 2000 }).catch(() => {});
        await page.waitForTimeout(400);
        return;
      }
    } catch {
      // ignore
    }
  }
};

const collectVisibleErrors = async (page: any): Promise<string[]> => {
  try {
    return await page.evaluate(() => {
      const nodes = Array.from(
        document.querySelectorAll('label.error, .error-message, .invalid-feedback, .alert, .toast, [role="alert"]')
      );
      const msgs: string[] = [];
      for (const node of nodes) {
        const el = node as HTMLElement;
        const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const text = (el.innerText || el.textContent || '').trim();
        if (visible && text && text.length >= 2) {
          msgs.push(text);
        }
      }
      return Array.from(new Set(msgs));
    });
  } catch {
    return [];
  }
};

const captureDebugScreenshot = async (page: any, prefix: string): Promise<string | undefined> => {
  try {
    ensureDir(SCREENSHOTS_DIR);
    const filename = `${prefix}-${Date.now()}.png`;
    const fullPath = path.join(SCREENSHOTS_DIR, filename);
    await page.screenshot({ path: fullPath, fullPage: true });
    return fullPath;
  } catch {
    return undefined;
  }
};

const selectKocowaDropdown = async (
  page: any,
  controlsId: string,
  inputName: string,
  targetText: string
): Promise<void> => {
  const labelLoc = page.locator(`label[aria-controls="${controlsId}"]`).first();
  await labelLoc.scrollIntoViewIfNeeded().catch(() => {});
  await labelLoc.click({ timeout: 5000 });

  const optionsLoc = page.locator(`#${controlsId} [role="option"]`);
  await optionsLoc.first().waitFor({ state: 'visible', timeout: 5000 });

  const exactOption = page
    .locator(`#${controlsId} [role="option"]`)
    .filter({ hasText: new RegExp(`^\\s*${targetText}\\s*$`) })
    .first();

  await exactOption.scrollIntoViewIfNeeded().catch(() => {});
  await exactOption.click({ timeout: 5000 });
  await page.waitForTimeout(250);

  const currentVal = await page.locator(`input[name="${inputName}"]`).first().inputValue().catch(() => '');
  const normalizedTarget = String(parseInt(targetText, 10));
  const normalizedCurrent = currentVal ? String(parseInt(currentVal, 10)) : '';

  if (!currentVal || (currentVal.trim() !== targetText && normalizedCurrent !== normalizedTarget)) {
    await page.evaluate(
      ({ name, val }) => {
        const input = document.querySelector(`input[name="${name}"]`) as HTMLInputElement | null;
        if (!input) return;
        input.value = val;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      },
      { name: inputName, val: targetText }
    );
  }
};

const saveKocowaCredentialToSupabase = async (email: string, password: string): Promise<string | null> => {
  try {
    const supabase = getServerSupabase();
    const { data: existing } = await supabase
      .from('credentials')
      .select('id,is_visible')
      .ilike('email', email.trim())
      .maybeSingle();

    const { data, error } = await supabase
      .from('credentials')
      .upsert({
        service: 'Kocowa+',
        email,
        password,
        published_at: nowIso(),
        is_visible: true,
      })
      .select('id')
      .single();

    if (error) {
      console.error('[KocowaSignup] Erro ao salvar no Supabase credentials:', error.message);
      return null;
    }
    const savedId = data?.id ? String(data.id) : null;
    if (savedId && (!existing?.id || !existing.is_visible)) {
      const rebalance = await rebalanceOverloadedCredentialsWithClient(supabase, 'Kocowa+', {
        preferredCredId: savedId,
      }).catch(() => null);
      if (rebalance && (rebalance.movedCount > 0 || rebalance.assignedUnassignedCount > 0)) {
        console.log(
          `[KocowaSignup] Remanejamento automático: ${rebalance.movedCount} movido(s), ${rebalance.assignedUnassignedCount} alocado(s) (média: ${rebalance.averageTarget})`
        );
      }
    }
    return savedId;
  } catch (err: any) {
    console.error('[KocowaSignup] Excecao ao salvar no Supabase credentials:', err?.message || err);
    return null;
  }
};

const isDisposableEmailError = (msg: string): boolean =>
  /disposable|tempor[aá]r|domain|dom[ií]nio|invalid email|e-?mail inv[aá]lido|blocked|blacklist|not allowed|n[aã]o permitido/i.test(msg);

const runSingleAttemptWithProvider = async (
  params: {
    name: string;
    password: string;
    preferredProvider?: TempMailProvider;
    saveToCredentials: boolean;
    accountState: KocowaSignupAccountResult;
    setStep: (key: string, status: KocowaSignupStepStatus, details?: string) => void;
    emitUpdate: () => void;
  }
): Promise<{ ok: boolean; disposableRejected?: boolean; error?: string; captchaBlocked?: boolean }> => {
  const { name, password, preferredProvider, saveToCredentials, accountState, setStep, emitUpdate } = params;
  let browser: any = null;
  let context: any = null;
  let inbox: TempMailInbox | null = null;
  let page: any = null;

  try {
    // 1. Criar email temporario
    setStep('temp_email', 'running', preferredProvider ? `Criando via ${preferredProvider}...` : 'Gerando e-mail temporário...');
    emitUpdate();

    inbox = await createTempMailInbox(preferredProvider);
    accountState.email = inbox.address;
    accountState.provider = inbox.provider;
    setStep('temp_email', 'success', `${inbox.address} (${inbox.provider})`);
    emitUpdate();

    // 2. Abrir Kocowa Signup
    setStep('open_page', 'running', 'Abrindo https://www.kocowa.com/pt_br/signup...');
    emitUpdate();

    const { chromium } = await import('patchright');
    const executablePath = resolveChromiumExecutable(chromium);
    const headless = !envFlag(process.env.KOCOWA_HEADFUL);
    browser = await chromium.launch({
      headless,
      ...(executablePath ? { executablePath } : {}),
    });
    context = await browser.newContext({
      locale: 'pt-BR',
      viewport: { width: 1280, height: 900 },
    });
    page = await context.newPage();

    await page.goto(KOCOWA_SIGNUP_URL, { waitUntil: 'domcontentloaded', timeout: 35_000 });
    await page.locator('input[name="name"]').first().waitFor({ state: 'visible', timeout: 20_000 });
    await dismissCookiesBanner(page);

    const captchaOnLoad = await detectCaptchaChallenge(page);
    if (captchaOnLoad) {
      setStep('open_page', 'failed', captchaOnLoad);
      emitUpdate();
      return { ok: false, captchaBlocked: true, error: `CAPTCHA_BLOCKED: ${captchaOnLoad}` };
    }

    setStep('open_page', 'success', 'Página carregada');
    emitUpdate();

    // 3. Preencher etapa 1 (Nome, Email, Senha) e clicar Proximo
    setStep('fill_step1', 'running', `Preenchendo ${name} / ${inbox.address}...`);
    emitUpdate();

    const nameInput = page.locator('input[name="name"]').first();
    const emailInput = page.locator('input[name="user_id"]').first();
    const passwordInput = page.locator('input[name="password"]').first();

    await nameInput.fill(name);
    await emailInput.fill(inbox.address);
    await passwordInput.fill(password);
    await page.waitForTimeout(300);

    const nextBtn = page
      .locator('button#qc_auto_signUp_next, button.proceed-btn.next')
      .or(page.getByRole('button', { name: /^(pr[oó]ximo|next)$/i }))
      .first();
    await nextBtn.scrollIntoViewIfNeeded().catch(() => {});
    await nextBtn.click({ timeout: 5000 });

    const step2Locator = page
      .locator('.birthday-box, label[aria-controls="date-dropdown"], #male')
      .first();

    let step2Visible = false;
    try {
      await step2Locator.waitFor({ state: 'visible', timeout: 9000 });
      step2Visible = true;
    } catch {
      step2Visible = false;
    }

    if (!step2Visible) {
      const captchaAfterNext = await detectCaptchaChallenge(page);
      if (captchaAfterNext) {
        setStep('fill_step1', 'failed', captchaAfterNext);
        emitUpdate();
        return { ok: false, captchaBlocked: true, error: `CAPTCHA_BLOCKED: ${captchaAfterNext}` };
      }

      const errors = await collectVisibleErrors(page);
      const errMsg = errors.join(' | ') || 'Kocowa não avançou para a etapa 2 (data de nascimento / gênero).';
      accountState.screenshotPath = await captureDebugScreenshot(page, 'fail-step1');
      setStep('fill_step1', 'failed', errMsg);
      emitUpdate();
      return {
        ok: false,
        disposableRejected: isDisposableEmailError(errMsg),
        error: errMsg,
      };
    }

    setStep('fill_step1', 'success', 'Avançou para data de nascimento e gênero');
    emitUpdate();

    // 4. Etapa 2: Dia 14, Mes 02, Ano 1996, Genero Masculino e Confirmar
    setStep('fill_step2', 'running', 'Selecionando 14/02/1996 e gênero Masculino...');
    emitUpdate();

    await selectKocowaDropdown(page, 'date-dropdown', 'birth_date', '14');
    await selectKocowaDropdown(page, 'month-dropdown', 'birth_month', '02');
    await selectKocowaDropdown(page, 'year-dropdown', 'birth_year', '1996');

    const maleLabel = page.locator('label[for="male"]').first();
    try {
      await maleLabel.scrollIntoViewIfNeeded().catch(() => {});
      await maleLabel.click({ timeout: 4000 });
    } catch {
      await page.locator('input#male').first().check({ force: true });
    }

    const isMaleChecked = await page.locator('input#male').first().isChecked().catch(() => false);
    if (!isMaleChecked) {
      await page.locator('input#male').first().check({ force: true });
    }

    const apiResponses: Array<{ url: string; status: number; body: string }> = [];
    const onResponse = async (res: any) => {
      try {
        const resUrl = String(res.url() || '');
        if (!/kocowa|wavve/i.test(resUrl)) return;
        if (!/sign|user|account|register|auth|mail|verify|api/i.test(resUrl)) return;
        const status = res.status();
        const ct = String(res.headers()['content-type'] || '');
        if (!ct.includes('json') && !ct.includes('text')) return;
        const txt = await res.text().catch(() => '');
        apiResponses.push({ url: resUrl, status, body: txt.slice(0, 350) });
      } catch {
        // ignore
      }
    };
    page.on('response', onResponse);

    const confirmBtn = page
      .locator('button#qc_auto_signUp_confirm, button.proceed-btn.confirm')
      .or(page.getByRole('button', { name: /^(confirmar|confirm|sign up|registrar)$/i }))
      .first();
    await confirmBtn.scrollIntoViewIfNeeded().catch(() => {});
    await confirmBtn.click({ timeout: 5000 });

    // Aguardar mudanca de pagina, resposta da API ou erro visivel
    const waitDeadline = Date.now() + 15_000;
    let leftSignupUrl = false;
    let confirmErrorMsg = '';
    while (Date.now() < waitDeadline) {
      await page.waitForTimeout(700);
      const currentUrl = page.url();
      if (!currentUrl.includes('/signup')) {
        leftSignupUrl = true;
        break;
      }

      const captchaAfterConfirm = await detectCaptchaChallenge(page);
      if (captchaAfterConfirm) {
        setStep('fill_step2', 'failed', captchaAfterConfirm);
        emitUpdate();
        page.off('response', onResponse);
        return { ok: false, captchaBlocked: true, error: `CAPTCHA_BLOCKED: ${captchaAfterConfirm}` };
      }

      const apiFail = apiResponses.find((r) => r.status >= 400 && /user|sign|register|account/i.test(r.url));
      const visErrors = await collectVisibleErrors(page);
      if (visErrors.length > 0) {
        confirmErrorMsg = visErrors.join(' | ');
        break;
      }
      if (apiFail) {
        confirmErrorMsg = `Erro API Kocowa (${apiFail.status}): ${apiFail.body}`;
        break;
      }

      const successTextOnPage = await page
        .evaluate(() => /verifica|verify|confirm.*e-?mail|bem-vindo|welcome/i.test(document.body?.innerText || ''))
        .catch(() => false);
      if (successTextOnPage && apiResponses.some((r) => r.status >= 200 && r.status < 300)) {
        break;
      }
    }

    page.off('response', onResponse);

    if (confirmErrorMsg) {
      accountState.screenshotPath = await captureDebugScreenshot(page, 'fail-step2');
      setStep('fill_step2', 'failed', confirmErrorMsg);
      emitUpdate();
      return {
        ok: false,
        disposableRejected: isDisposableEmailError(confirmErrorMsg),
        error: confirmErrorMsg,
      };
    }

    const postConfirmUrl = page.url();
    const apiSuccess = apiResponses.find((r) => r.status >= 200 && r.status < 300);
    setStep(
      'fill_step2',
      'success',
      leftSignupUrl
        ? `Confirmado! Redirecionado para ${postConfirmUrl}`
        : apiSuccess
          ? `Confirmado via API (${apiSuccess.status})`
          : 'Confirmar clicado sem erros'
    );
    emitUpdate();

    // 5. Verificar email de confirmacao / boas-vindas no TempMail
    setStep('verify_email', 'running', 'Aguardando e-mail do Kocowa no TempMail (até 35s)...');
    emitUpdate();

    const emailRes = await waitForKocowaEmail(inbox, { timeoutMs: 35_000, pollIntervalMs: 3_000 });
    let emailVerified = false;
    let verificationNote = '';

    if (emailRes.found) {
      if (emailRes.verificationUrl) {
        try {
          await page.goto(emailRes.verificationUrl, { waitUntil: 'load', timeout: 30_000 });
          await page.waitForTimeout(4000);
          emailVerified = true;
          verificationNote = `E-mail validado via link (${emailRes.subject || 'Kocowa'})`;
          setStep('verify_email', 'success', verificationNote);
        } catch (navErr: any) {
          emailVerified = false;
          verificationNote = `Link encontrado, falha ao abrir: ${navErr?.message || navErr}`;
          setStep('verify_email', 'failed', verificationNote);
        }
      } else if (emailRes.verificationCode) {
        const codeInput = page.locator('input[name*="code" i], input[placeholder*="código" i], input[placeholder*="code" i]').first();
        if (await codeInput.isVisible({ timeout: 2000 }).catch(() => false)) {
          await codeInput.fill(emailRes.verificationCode);
          await page
            .locator('button[type="submit"], button:has-text("Confirmar"), button:has-text("Verificar"), button:has-text("Verify")')
            .first()
            .click({ timeout: 3000 })
            .catch(() => {});
          await page.waitForTimeout(3000);
          emailVerified = true;
          verificationNote = `Código ${emailRes.verificationCode} submetido na tela`;
          setStep('verify_email', 'success', verificationNote);
        } else {
          emailVerified = true;
          verificationNote = `E-mail recebido (${emailRes.subject}) com código ${emailRes.verificationCode}`;
          setStep('verify_email', 'success', verificationNote);
        }
      } else {
        emailVerified = true;
        verificationNote = `E-mail recebido do Kocowa (${emailRes.subject || 'boas-vindas'}, sem link obrigatório)`;
        setStep('verify_email', 'success', verificationNote);
      }
    } else {
      const authIndicators = await page
        .evaluate(() => {
          const text = document.body?.innerText || '';
          const hasLogout = /sair|sign out|log out|editar perfil/i.test(text);
          const hasProfileCookie = /kocowa|token|user|session/i.test(document.cookie || '');
          return { url: location.href, hasLogout, hasProfileCookie };
        })
        .catch(() => ({ url: postConfirmUrl, hasLogout: false, hasProfileCookie: false }));

      if (leftSignupUrl || authIndicators.hasLogout || authIndicators.hasProfileCookie) {
        verificationNote = `Conta criada e autenticada em ${authIndicators.url} (nenhum e-mail de verificação exigido/recebido em 35s)`;
        setStep('verify_email', 'success', verificationNote);
      } else {
        accountState.screenshotPath = await captureDebugScreenshot(page, 'post-confirm');
        verificationNote = 'Confirmar enviado, mas não houve redirecionamento nem e-mail em 35s.';
        setStep('verify_email', 'failed', verificationNote);
        emitUpdate();
        return { ok: false, error: verificationNote };
      }
    }

    accountState.emailVerified = emailVerified;
    accountState.verificationNote = verificationNote;
    emitUpdate();

    // 6. Salvar no Supabase credentials se solicitado
    if (saveToCredentials) {
      const credId = await saveKocowaCredentialToSupabase(inbox.address, password);
      accountState.savedToCredentials = Boolean(credId);
      accountState.credentialId = credId;
    }

    appendKocowaSignupHistory({
      id: `kocowa_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      jobId: accountState.index ? `batch_${accountState.index}` : `kocowa_${Date.now()}`,
      email: inbox.address,
      password,
      name,
      provider: inbox.provider,
      emailVerified,
      verificationNote,
      savedToCredentials: accountState.savedToCredentials,
      credentialId: accountState.credentialId,
      createdAt: nowIso(),
    });

    return { ok: true };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    if (page) {
      accountState.screenshotPath = await captureDebugScreenshot(page, 'error');
    }
    return {
      ok: false,
      error: errMsg,
      captchaBlocked: errMsg.includes('CAPTCHA_BLOCKED'),
    };
  } finally {
    await context?.close?.().catch(() => {});
    await browser?.close?.().catch(() => {});
  }
};

export const createKocowaSignupBatchJob = (params: {
  password: string;
  quantity: number;
  saveToCredentials?: boolean;
  name?: string;
}): KocowaSignupBatchJob => {
  const jobId = `kocowa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const quantity = Math.max(1, Math.min(20, Math.floor(Number(params.quantity) || 1)));
  const name = String(params.name || 'eudorama').trim() || 'eudorama';
  const saveToCredentials = Boolean(params.saveToCredentials);
  const createdAt = nowIso();

  const accounts: KocowaSignupAccountResult[] = Array.from({ length: quantity }, (_, idx) => ({
    index: idx + 1,
    status: 'queued',
    name,
    email: '',
    password: params.password,
    emailVerified: false,
    savedToCredentials: false,
    message: 'Na fila...',
    steps: buildInitialAccountSteps(),
    createdAt,
  }));

  return {
    jobId,
    status: 'queued',
    password: params.password,
    quantity,
    saveToCredentials,
    name,
    completedCount: 0,
    successCount: 0,
    failedCount: 0,
    message: `Preparando criação de ${quantity} conta(s) Kocowa+...`,
    accounts,
    createdAt,
    updatedAt: createdAt,
  };
};

export const runKocowaSignupBatchJob = async (
  job: KocowaSignupBatchJob,
  onUpdate: (updated: KocowaSignupBatchJob) => void
): Promise<KocowaSignupBatchJob> => {
  const cloneAndEmit = () => {
    job.updatedAt = nowIso();
    onUpdate({
      ...job,
      accounts: job.accounts.map((a) => ({
        ...a,
        steps: a.steps.map((s) => ({ ...s })),
      })),
    });
  };

  job.status = 'running';
  job.message = `Criando ${job.quantity} conta(s) Kocowa+...`;
  cloneAndEmit();

  for (let i = 0; i < job.accounts.length; i += 1) {
    const acc = job.accounts[i];
    acc.status = 'running';
    acc.message = `Iniciando conta ${acc.index} de ${job.quantity}...`;
    cloneAndEmit();

    const setStep = (key: string, status: KocowaSignupStepStatus, details?: string) => {
      acc.steps = acc.steps.map((s) =>
        s.key === key ? { ...s, status, ...(details ? { details } : {}), updatedAt: nowIso() } : s
      );
    };

    let attempt = await runSingleAttemptWithProvider({
      name: job.name,
      password: job.password,
      saveToCredentials: job.saveToCredentials,
      accountState: acc,
      setStep,
      emitUpdate: cloneAndEmit,
    });

    if (!attempt.ok && !attempt.captchaBlocked && attempt.disposableRejected && acc.provider === 'mail.tm') {
      acc.steps = buildInitialAccountSteps();
      acc.message = 'Domínio mail.tm rejeitado, tentando fallback GuerrillaMail...';
      cloneAndEmit();
      attempt = await runSingleAttemptWithProvider({
        name: job.name,
        password: job.password,
        preferredProvider: 'guerrillamail',
        saveToCredentials: job.saveToCredentials,
        accountState: acc,
        setStep,
        emitUpdate: cloneAndEmit,
      });
    }

    if (attempt.ok) {
      acc.status = 'success';
      acc.message = acc.verificationNote || 'Conta Kocowa+ criada com sucesso!';
      acc.finishedAt = nowIso();
      job.successCount += 1;
    } else {
      acc.status = 'failed';
      acc.message = attempt.error || 'Falha ao criar conta Kocowa+';
      acc.finishedAt = nowIso();
      job.failedCount += 1;
    }

    job.completedCount += 1;
    job.message = `Progresso: ${job.completedCount}/${job.quantity} (${job.successCount} sucesso, ${job.failedCount} falha)`;
    cloneAndEmit();

    if (attempt.captchaBlocked) {
      // Interrompe restante do lote se CAPTCHA bloqueou
      for (let j = i + 1; j < job.accounts.length; j += 1) {
        job.accounts[j].status = 'failed';
        job.accounts[j].message = 'Lote interrompido por desafio CAPTCHA/anti-bot.';
        job.accounts[j].finishedAt = nowIso();
        job.failedCount += 1;
        job.completedCount += 1;
      }
      break;
    }

    if (i < job.accounts.length - 1) {
      await sleep(2000);
    }
  }

  if (job.successCount === job.quantity) {
    job.status = 'completed';
    job.message = `${job.successCount} conta(s) Kocowa+ criada(s) com sucesso!`;
  } else if (job.successCount > 0) {
    job.status = 'partial';
    job.message = `${job.successCount} criada(s), ${job.failedCount} falha(s).`;
  } else {
    job.status = 'failed';
    job.message = job.accounts[0]?.message || 'Falha ao criar contas Kocowa+.';
  }

  const lastSuccessAcc = [...job.accounts].reverse().find((a) => a.status === 'success' && a.email);
  if (lastSuccessAcc) {
    job.message = `${job.message} Abrindo checkout assistido e enviando link no WhatsApp...`;
    cloneAndEmit();
    const autoCheckout = await openAssistedKocowaCheckout({
      email: lastSuccessAcc.email,
      password: lastSuccessAcc.password,
      notifyWhatsapp: true,
    }).catch((err: any) => ({
      success: false,
      stage: 'error' as const,
      message: err?.message || 'Erro ao abrir checkout automático.',
    }));
    job.autoCheckoutSession = autoCheckout;
    if (autoCheckout.success) {
      job.message = `${job.successCount} conta(s) criada(s)! Checkout aberto com nome/endereço/ZIP preenchidos e alerta enviado no WhatsApp.`;
    }
  }

  cloneAndEmit();
  return job;
};

// --- ASSISTED CHECKOUT (HUMAN-IN-THE-LOOP: NEVER READS OR FILLS CARD/CPF DATA, NO CHECKOUT SCREENSHOTS) ---

export interface AssistedCheckoutSummary {
  planName: string;
  immediateCharge: string;
  renewalPrice: string;
  billingFrequency: string;
  nextBillingDate: string;
  payButtonText: string;
  hasAddCardButton: boolean;
  hasAgreeCheckbox: boolean;
  agreeChecked: boolean;
  cardDetected: boolean;
  rawSnippet: string;
}

export interface AssistedCheckoutBillingProfile {
  firstName?: string;
  lastName?: string;
  address1?: string;
  city?: string;
  state?: string;
  country?: string;
  cep?: string;
}

export interface AssistedCheckoutSessionResult {
  success: boolean;
  sessionId?: string;
  stage?: 'awaiting_user_card' | 'awaiting_pay_authorization' | 'completed' | 'blocked' | 'closed' | 'error';
  url?: string;
  addCardClicked?: boolean;
  prefilledFields?: string[];
  summary?: AssistedCheckoutSummary;
  activated?: boolean;
  savedToCredentials?: boolean;
  credentialId?: string | null;
  planText?: string;
  message: string;
}

const DEFAULT_NON_FINANCIAL_BILLING: Required<AssistedCheckoutBillingProfile> = {
  firstName: 'ORION SAIMON',
  lastName: 'MAGALHÃES COSTA',
  address1: 'Rua Antunino Cunha',
  city: 'Alcântaras',
  state: 'Ceará',
  country: 'Brazil',
  cep: '62120-000',
};

// Reads ONLY non-financial address/name fields from .env (NEVER touches KOCOWA_CARD_* or KOCOWA_CPF).
const getEnvNonFinancialBillingProfile = (): Required<AssistedCheckoutBillingProfile> => ({
  firstName: String(process.env.KOCOWA_FIRST_NAME || DEFAULT_NON_FINANCIAL_BILLING.firstName).trim(),
  lastName: String(process.env.KOCOWA_LAST_NAME || DEFAULT_NON_FINANCIAL_BILLING.lastName).trim(),
  address1: String(process.env.KOCOWA_ADDRESS || DEFAULT_NON_FINANCIAL_BILLING.address1).trim(),
  city: String(process.env.KOCOWA_CITY || DEFAULT_NON_FINANCIAL_BILLING.city).trim(),
  state: String(process.env.KOCOWA_STATE || DEFAULT_NON_FINANCIAL_BILLING.state).trim(),
  country: String(process.env.KOCOWA_COUNTRY || DEFAULT_NON_FINANCIAL_BILLING.country).trim(),
  cep: String(process.env.KOCOWA_ZIP || process.env.KOCOWA_CEP || DEFAULT_NON_FINANCIAL_BILLING.cep).trim(),
});

const CHECKOUT_PERSISTENT_PROFILE_DIR = path.resolve(path.join('artifacts', 'kocowa-checkout-profile'));

interface AssistedCheckoutSession {
  sessionId: string;
  email: string;
  password: string;
  browser: any;
  context: any;
  page: any;
  monitorPage?: any;
  createdAt: string;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  monitorTimer?: NodeJS.Timeout;
  monitorBusy?: boolean;
}

const assistedCheckoutSessions = new Map<string, AssistedCheckoutSession>();
const completedAssistedSessions = new Map<string, { result: AssistedCheckoutSessionResult; expiresAt: number }>();
const ASSISTED_IDLE_TTL_MS = 10 * 60 * 1000;

const recordCompletedAssistedSession = (sessionId: string, result: AssistedCheckoutSessionResult) => {
  const now = Date.now();
  for (const [k, v] of completedAssistedSessions.entries()) {
    if (v.expiresAt <= now) completedAssistedSessions.delete(k);
  }
  completedAssistedSessions.set(sessionId, {
    result,
    expiresAt: now + ASSISTED_IDLE_TTL_MS,
  });
};

const closeSessionInternal = async (sessionId: string) => {
  const session = assistedCheckoutSessions.get(sessionId);
  if (!session) return;
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  if (session.monitorTimer) {
    clearInterval(session.monitorTimer);
  }
  assistedCheckoutSessions.delete(sessionId);
  await session.monitorPage?.close?.().catch(() => {});
  await session.context?.close?.().catch(() => {});
  await session.browser?.close?.().catch(() => {});
};

const finalizeActivatedCheckoutSession = async (
  session: AssistedCheckoutSession,
  planText: string,
  finalUrl: string
): Promise<AssistedCheckoutSessionResult> => {
  const saved = await ensureKocowaCredentialSaved(session.email, session.password);
  const result: AssistedCheckoutSessionResult = {
    success: true,
    sessionId: session.sessionId,
    stage: 'completed',
    url: finalUrl,
    activated: true,
    savedToCredentials: saved.savedToCredentials,
    credentialId: saved.credentialId,
    planText,
    message: saved.savedToCredentials
      ? 'Plano Premium Mensal ativado, salvo nas credenciais Kocowa+ e rebalanceado automaticamente!'
      : 'Assinatura Premium Mensal confirmada como ativa!',
  };

  recordCompletedAssistedSession(session.sessionId, result);
  await notifyKocowaWhatsapp(
    [
      '✅ *Kocowa+ Ativado Automaticamente!*',
      `📧 *E-mail:* ${session.email}`,
      saved.savedToCredentials
        ? '💾 *Credenciais:* Salva no painel e clientes rebalanceados automaticamente.'
        : '⚠️ Plano ativo detectado (verifique salvamento em credenciais no painel).',
      planText ? `\n📋 *Resumo:* ${planText.slice(0, 260)}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  );

  await closeSessionInternal(session.sessionId);
  return result;
};

const startAssistedActivationWatcher = (session: AssistedCheckoutSession) => {
  if (session.monitorTimer) clearInterval(session.monitorTimer);
  session.monitorTimer = setInterval(async () => {
    if (!assistedCheckoutSessions.has(session.sessionId) || session.monitorBusy) return;
    session.monitorBusy = true;
    try {
      // 1) Verifica passivamente a aba principal (sem recarregar nem interromper o preenchimento)
      let planStatus = await extractSafeAccountPlanSummary(session.page).catch(() => ({
        activated: false,
        planText: '',
      }));

      // 2) Verifica na 2a aba silenciosa (/pt_br/account) caso a conclusao tenha sido feita pelo celular ou em outra tela
      if (!planStatus.activated && session.monitorPage) {
        await session.monitorPage
          .goto('https://www.kocowa.com/pt_br/account', { waitUntil: 'domcontentloaded', timeout: 20_000 })
          .catch(() => {});
        await session.monitorPage.waitForTimeout(1500).catch(() => {});
        planStatus = await extractSafeAccountPlanSummary(session.monitorPage).catch(() => ({
          activated: false,
          planText: '',
        }));
      }

      if (planStatus.activated && assistedCheckoutSessions.has(session.sessionId)) {
        await finalizeActivatedCheckoutSession(
          session,
          planStatus.planText,
          session.monitorPage?.url?.() || session.page?.url?.() || 'https://www.kocowa.com/pt_br/account'
        );
      }
    } catch {
      // ignore transient polling errors
    } finally {
      session.monitorBusy = false;
    }
  }, 10_000);
  session.monitorTimer.unref?.();
};

const touchAssistedSession = (session: AssistedCheckoutSession) => {
  session.lastUsedAt = Date.now();
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  session.idleTimer = setTimeout(() => {
    void closeSessionInternal(session.sessionId);
  }, ASSISTED_IDLE_TTL_MS);
  session.idleTimer.unref?.();
};

const signInAndSelectProfileOnPage = async (page: any, email: string, password: string): Promise<void> => {
  await page.goto('https://www.kocowa.com/pt_br/signin', { waitUntil: 'domcontentloaded', timeout: 35_000 });
  await page.locator('input[name="user_id"]').first().waitFor({ state: 'visible', timeout: 20_000 });
  await dismissCookiesBanner(page);

  await page.locator('input[name="user_id"]').first().fill(email);
  await page.locator('input[name="password"]').first().fill(password);
  await page.locator('button#qc_auto_signIn_signIn, button.proceed-btn.sign-in').first().click({ timeout: 5000 });

  await page.waitForTimeout(4500);

  if (page.url().includes('/profile')) {
    const profileTile = page.locator('div.profile-img[aria-label*="Entrar como" i], .profile-item .profile-img').first();
    if (await profileTile.isVisible({ timeout: 4000 }).catch(() => false)) {
      await profileTile.click({ timeout: 5000 }).catch(() => {});
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        await page.waitForTimeout(400);
        if (!page.url().includes('/profile')) break;
      }
    }
  }
};

// Reads ONLY visible non-sensitive summary text, buttons and checkbox state (never <input> values).
const extractSafeCheckoutSummary = async (page: any): Promise<AssistedCheckoutSummary> => {
  const raw = await page.evaluate(() => {
    const cleanText = (document.body?.innerText || '').trim().replace(/\r/g, '');
    const visibleButtons = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => {
      const h = el as HTMLElement;
      return !!(h.offsetWidth || h.offsetHeight || h.getClientRects().length);
    });
    const addCardBtn = visibleButtons.find((b) =>
      /adicionar.*cart[aã]o|add.*card|novo cart[aã]o/i.test(b.textContent || '')
    );
    const payBtn = visibleButtons.find((b) =>
      /\bpagar\b|\bpay\b|checkout-button/i.test(`${b.textContent || ''} ${b.className || ''}`)
    );
    const agreeCb = document.querySelector('input#agreeterm, input[name="agreeterm"]') as HTMLInputElement | null;
    return {
      cleanText,
      addCardFound: Boolean(addCardBtn),
      payButtonText: (payBtn?.textContent || '').trim(),
      payBtnFound: Boolean(payBtn),
      hasAgreeCheckbox: Boolean(agreeCb),
      agreeChecked: Boolean(agreeCb?.checked),
    };
  });

  const matchAfter = (regex: RegExp): string => {
    const m = raw.cleanText.match(regex);
    return m?.[1]?.trim() || '';
  };

  const planName =
    matchAfter(/Assinatura\s+([^\n]+)/i) ||
    (raw.cleanText.match(/Plano\s+Premium\s+Mensal|Premium\s+Mensal/i)?.[0] || 'Plano Premium Mensal');

  const immediateCharge =
    matchAfter(/Total\s*\(Hoje\)\s+([^\n]+)/i) ||
    (raw.cleanText.match(/R\$\s*0[.,]00\s*BRL/i)?.[0] || '');

  const renewalMatch = raw.cleanText.match(/R\$\s*\d+[.,]\d{2}\s*(?:BRL)?\/m[eê]s/i);
  const renewalPrice =
    renewalMatch?.[0]?.trim() ||
    matchAfter(/Pre[cç]o de Venda\s+([^\n]+)/i) ||
    '';

  const nextBillingDate =
    matchAfter(/Come[cç]a em\s+([^\n]+)/i) ||
    matchAfter(/Data de cobran[cç]a\s+([^\n]+)/i) ||
    matchAfter(/Renova em\s+([^\n]+)/i) ||
    '';

  const billingFrequency = /\/ano|anual/i.test(raw.cleanText)
    ? 'Anual'
    : /\/m[eê]s|mensal/i.test(raw.cleanText)
      ? 'Mensal'
      : '';

  const isInlineCardFormOpen = /detalhes do cart[aã]o/i.test(raw.cleanText) && /\bcancelar\b/i.test(raw.cleanText);
  const maskedCardDetected =
    /\*{4}\s*\d{4}|termina em\s*\d{4}|ending in\s*\d{4}|mastercard|visa|elo|amex/i.test(raw.cleanText) &&
    !isInlineCardFormOpen;

  return {
    planName,
    immediateCharge,
    renewalPrice,
    billingFrequency,
    nextBillingDate,
    payButtonText: raw.payButtonText,
    hasAddCardButton: raw.addCardFound,
    hasAgreeCheckbox: raw.hasAgreeCheckbox,
    agreeChecked: raw.agreeChecked,
    cardDetected: !isInlineCardFormOpen && (maskedCardDetected || (!raw.addCardFound && raw.payBtnFound)),
    rawSnippet: raw.cleanText.slice(0, 1200),
  };
};

// Pre-fills ONLY non-financial personal & address fields (never touches card, expiry, CVV, or CPF).
const prefillNonFinancialCheckoutFields = async (
  page: any,
  profile: Required<AssistedCheckoutBillingProfile>
): Promise<string[]> => {
  const filled: string[] = [];

  const fillTextInput = async (key: string, selector: string, value: string) => {
    const clean = String(value || '').trim();
    if (!clean) return;
    const loc = page.locator(selector).first();
    if (await loc.isVisible({ timeout: 1500 }).catch(() => false)) {
      await loc.fill(clean).catch(() => {});
      filled.push(key);
    }
  };

  await fillTextInput('checkout_first_name', 'input[name="checkout_first_name"]', profile.firstName);
  await fillTextInput('checkout_last_name', 'input[name="checkout_last_name"]', profile.lastName);
  await fillTextInput('checkout_address1', 'input[name="checkout_address1"]', profile.address1);
  await fillTextInput('checkout_city', 'input[name="checkout_city"]', profile.city);

  const stateSelect = page.locator('select#state[name="state"], select[name="state"]').first();
  if (profile.state.trim() && (await stateSelect.isVisible({ timeout: 1500 }).catch(() => false))) {
    const picked = await stateSelect
      .selectOption({ label: profile.state.trim() })
      .then(() => true)
      .catch(async () => {
        return await stateSelect
          .selectOption({ value: profile.state.trim() })
          .then(() => true)
          .catch(() => false);
      });
    if (picked) filled.push('state');
  }

  await fillTextInput('checkout_cep_code', 'input[name="checkout_cep_code"]', profile.cep);

  const countrySelect = page.locator('select#country[name="country"], select[name="country"]').first();
  if (profile.country.trim() && (await countrySelect.isVisible({ timeout: 1500 }).catch(() => false))) {
    const pickedCountry = await countrySelect
      .selectOption({ label: profile.country.trim() })
      .then(() => true)
      .catch(async () => {
        return await countrySelect
          .selectOption({ value: profile.country.trim() })
          .then(() => true)
          .catch(() => false);
      });
    if (pickedCountry) filled.push('country');
  }

  return filled;
};

const extractSafeAccountPlanSummary = async (page: any): Promise<{ activated: boolean; planText: string }> => {
  return await page.evaluate(() => {
    const text = (document.body?.innerText || '').trim();
    const activated =
      /seu plano atual/i.test(text) &&
      /plano premium|premium mensal|renova em/i.test(text);
    const idx = text.search(/seu plano atual|assinatura|plano premium/i);
    const planText = idx >= 0 ? text.slice(Math.max(0, idx - 20), idx + 450).trim() : text.slice(0, 500);
    return { activated, planText };
  });
};

export const openAssistedKocowaCheckout = async (params: {
  email: string;
  password: string;
  billingProfile?: AssistedCheckoutBillingProfile;
  notifyWhatsapp?: boolean;
}): Promise<AssistedCheckoutSessionResult> => {
  const email = String(params.email || '').trim();
  const password = String(params.password || '');
  if (!email || !password) {
    return { success: false, stage: 'error', message: 'E-mail e senha são obrigatórios.' };
  }

  const envProfile = getEnvNonFinancialBillingProfile();
  const custom = params.billingProfile || {};
  const pickNonDefault = (val: string | undefined, def: string, envVal: string) => {
    const clean = String(val || '').trim();
    if (!clean || clean === def) return envVal;
    return clean;
  };
  const mergedProfile: Required<AssistedCheckoutBillingProfile> = {
    firstName: pickNonDefault(custom.firstName, DEFAULT_NON_FINANCIAL_BILLING.firstName, envProfile.firstName),
    lastName: pickNonDefault(custom.lastName, DEFAULT_NON_FINANCIAL_BILLING.lastName, envProfile.lastName),
    address1: pickNonDefault(custom.address1, DEFAULT_NON_FINANCIAL_BILLING.address1, envProfile.address1),
    city: pickNonDefault(custom.city, DEFAULT_NON_FINANCIAL_BILLING.city, envProfile.city),
    state: pickNonDefault(custom.state, DEFAULT_NON_FINANCIAL_BILLING.state, envProfile.state),
    country: pickNonDefault(custom.country, DEFAULT_NON_FINANCIAL_BILLING.country, envProfile.country),
    cep: pickNonDefault(custom.cep, DEFAULT_NON_FINANCIAL_BILLING.cep, envProfile.cep),
  };

  for (const oldId of Array.from(assistedCheckoutSessions.keys())) {
    await closeSessionInternal(oldId);
  }

  let browser: any = null;
  let context: any = null;

  try {
    const { chromium } = await import('patchright');
    const executablePath = resolveChromiumExecutable(chromium);
    ensureDir(CHECKOUT_PERSISTENT_PROFILE_DIR);

    try {
      context = await chromium.launchPersistentContext(CHECKOUT_PERSISTENT_PROFILE_DIR, {
        headless: false,
        locale: 'pt-BR',
        viewport: { width: 1280, height: 900 },
        ...(executablePath ? { executablePath } : {}),
      });
      browser = { close: () => context.close() };
    } catch (persistErr: any) {
      console.warn('[KocowaCheckout] Perfil persistente indisponivel, usando contexto efemero:', persistErr?.message || persistErr);
      browser = await chromium.launch({
        headless: false,
        ...(executablePath ? { executablePath } : {}),
      });
      context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 900 } });
    }

    await context.clearCookies().catch(() => {});
    const page = context.pages?.()[0] || (await context.newPage());

    await page.goto('https://www.kocowa.com/pt_br/', { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
    await page
      .evaluate(() => {
        try { localStorage.clear(); } catch {}
        try { sessionStorage.clear(); } catch {}
      })
      .catch(() => {});

    await signInAndSelectProfileOnPage(page, email, password);

    const captchaLogin = await detectCaptchaChallenge(page);
    if (captchaLogin) {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      return { success: false, stage: 'blocked', message: `CAPTCHA_BLOCKED: ${captchaLogin}` };
    }

    await page.goto('https://www.kocowa.com/pt_br/plan', { waitUntil: 'domcontentloaded', timeout: 35_000 });
    await page.waitForTimeout(3500);
    await dismissCookiesBanner(page);

    const planBtn = page
      .locator('button.plan-card-action, .plan-card-action')
      .filter({ hasText: /iniciar teste|teste gr[aá]tis|assinar/i })
      .first();
    if (await planBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
      await planBtn.click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(5000);
    }

    if (!page.url().includes('/checkout')) {
      await page.goto('https://www.kocowa.com/pt_br/checkout', { waitUntil: 'domcontentloaded', timeout: 35_000 });
      await page.waitForTimeout(4500);
    }

    const captchaCheckout = await detectCaptchaChallenge(page);
    if (captchaCheckout) {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      return { success: false, stage: 'blocked', message: `CAPTCHA_BLOCKED: ${captchaCheckout}` };
    }

    let addCardClicked = false;
    const addCardBtn = page
      .locator('button.add-card, button, [role="button"]')
      .filter({ hasText: /adicionar.*cart[aã]o|add.*card/i })
      .first();
    if (await addCardBtn.isVisible({ timeout: 3500 }).catch(() => false)) {
      await addCardBtn.scrollIntoViewIfNeeded().catch(() => {});
      await addCardBtn.click({ timeout: 4000 }).catch(() => {});
      addCardClicked = true;
      await page.waitForTimeout(3000);
    }

    let prefilledFields: string[] = [];
    if (addCardClicked) {
      prefilledFields = await prefillNonFinancialCheckoutFields(page, mergedProfile);
      await page.locator('input[name="checkout_tax_identifier"]').first().scrollIntoViewIfNeeded().catch(() => {});
    }

    const summary = await extractSafeCheckoutSummary(page);
    const monitorPage = await context.newPage().catch(() => undefined);
    await page.bringToFront().catch(() => {});

    const sessionId = `kocowa_chk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const session: AssistedCheckoutSession = {
      sessionId,
      email,
      password,
      browser,
      context,
      page,
      monitorPage,
      createdAt: nowIso(),
      lastUsedAt: Date.now(),
    };
    assistedCheckoutSessions.set(sessionId, session);
    touchAssistedSession(session);
    startAssistedActivationWatcher(session);

    if (params.notifyWhatsapp !== false) {
      await notifyKocowaWhatsapp(
        [
          '🟣 *Checkout Kocowa+ Pronto para Cartão*',
          `📧 *E-mail:* ${email}`,
          `🔑 *Senha:* ${password}`,
          `📝 *Pré-preenchidos:* Nome, Endereço e ZIP/CEP (${mergedProfile.cep})`,
          '📱 *Para concluir no celular:* https://www.kocowa.com/pt_br/checkout',
          '🔄 Assim que o pagamento for concluído (no PC ou celular), o sistema salvará nas credenciais automaticamente!',
        ].join('\n')
      );
    }

    return {
      success: true,
      sessionId,
      stage: 'awaiting_user_card',
      url: page.url(),
      addCardClicked,
      prefilledFields,
      summary,
      message: addCardClicked
        ? 'Formulário aberto com nome, endereço e ZIP/CEP preenchidos (.env). Preencha o cartão e CPF na página; detectaremos a ativação automaticamente.'
        : 'Checkout aberto no navegador. Preencha diretamente; detectaremos a ativação automaticamente.',
    };
  } catch (err: any) {
    await context?.close?.().catch(() => {});
    await browser?.close?.().catch(() => {});
    return {
      success: false,
      stage: 'error',
      message: err?.message || 'Erro ao abrir checkout assistido do Kocowa+.',
    };
  }
};

export const inspectAssistedKocowaCheckout = async (sessionId: string): Promise<AssistedCheckoutSessionResult> => {
  const completed = completedAssistedSessions.get(sessionId);
  if (completed) {
    return completed.result;
  }
  const session = assistedCheckoutSessions.get(sessionId);
  if (!session) {
    return { success: false, stage: 'closed', message: 'Sessão de checkout não encontrada ou já encerrada.' };
  }

  touchAssistedSession(session);
  try {
    const captcha = await detectCaptchaChallenge(session.page);
    if (captcha) {
      return { success: false, sessionId, stage: 'blocked', url: session.page.url(), message: `CAPTCHA_BLOCKED: ${captcha}` };
    }
    const summary = await extractSafeCheckoutSummary(session.page);
    return {
      success: true,
      sessionId,
      stage: 'awaiting_pay_authorization',
      url: session.page.url(),
      summary,
      message: summary.cardDetected
        ? 'Cartão identificado no checkout. Confira os valores e autorize a confirmação.'
        : 'Resumo do checkout atualizado.',
    };
  } catch (err: any) {
    return {
      success: false,
      sessionId,
      stage: 'error',
      message: err?.message || 'Erro ao inspecionar sessão de checkout.',
    };
  }
};

export const confirmAssistedKocowaCheckout = async (
  sessionId: string,
  authorized: boolean
): Promise<AssistedCheckoutSessionResult> => {
  const session = assistedCheckoutSessions.get(sessionId);
  if (!session) {
    return { success: false, stage: 'closed', message: 'Sessão de checkout não encontrada ou já encerrada.' };
  }
  if (!authorized) {
    return {
      success: false,
      sessionId,
      stage: 'awaiting_pay_authorization',
      message: 'Autorização explícita necessária antes de confirmar o pagamento.',
    };
  }

  touchAssistedSession(session);
  const { page } = session;

  try {
    const captchaBefore = await detectCaptchaChallenge(page);
    if (captchaBefore) {
      return { success: false, sessionId, stage: 'blocked', url: page.url(), message: `CAPTCHA_BLOCKED: ${captchaBefore}` };
    }

    const agreeCb = page.locator('input#agreeterm, input[name="agreeterm"]').first();
    if (await agreeCb.isVisible({ timeout: 2000 }).catch(() => false)) {
      const checked = await agreeCb.isChecked().catch(() => false);
      if (!checked) {
        await agreeCb.check({ force: true }).catch(async () => {
          await agreeCb.click({ force: true }).catch(() => {});
        });
        await page.waitForTimeout(400);
      }
    }

    const payBtn = page
      .locator('button.checkout-button, button:not([disabled])')
      .filter({ hasText: /\bpagar\b|\bpay\b|assinar|subscribe/i })
      .last();

    if (!(await payBtn.isVisible({ timeout: 3000 }).catch(() => false))) {
      const summary = await extractSafeCheckoutSummary(page);
      return {
        success: false,
        sessionId,
        stage: 'error',
        url: page.url(),
        summary,
        message: 'Botão de pagamento não está visível ou habilitado no momento.',
      };
    }

    // Executa o clique final UMA ÚNICA VEZ (sem retentativas automáticas)
    await payBtn.scrollIntoViewIfNeeded().catch(() => {});
    await payBtn.click({ timeout: 5000 });
    await page.waitForTimeout(8000);

    const captchaAfter = await detectCaptchaChallenge(page);
    if (captchaAfter) {
      return {
        success: false,
        sessionId,
        stage: 'blocked',
        url: page.url(),
        message: `Verificação adicional / desafio detectado após envio: ${captchaAfter}`,
      };
    }

    const visibleErrors = await collectVisibleErrors(page);
    if (visibleErrors.length > 0) {
      const errorText = visibleErrors.join(' | ');
      return {
        success: false,
        sessionId,
        stage: 'error',
        url: page.url(),
        activated: false,
        message: `Pagamento não concluído (${errorText}). Nenhuma nova tentativa foi executada.`,
      };
    }

    let planStatus = await extractSafeAccountPlanSummary(page);
    if (!planStatus.activated) {
      await page.goto('https://www.kocowa.com/pt_br/account', { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
      await page.waitForTimeout(4000);
      planStatus = await extractSafeAccountPlanSummary(page);
    }

    const finalUrl = page.url();
    if (planStatus.activated) {
      return await finalizeActivatedCheckoutSession(session, planStatus.planText, finalUrl);
    }

    await closeSessionInternal(sessionId);

    return {
      success: true,
      sessionId,
      stage: 'completed',
      url: finalUrl,
      activated: false,
      planText: planStatus.planText,
      message: 'Operação concluída; verifique o texto do plano retornado abaixo.',
    };
  } catch (err: any) {
    return {
      success: false,
      sessionId,
      stage: 'error',
      message: err?.message || 'Erro ao confirmar pagamento no Kocowa+.',
    };
  }
};

export const closeAssistedKocowaCheckout = async (sessionId: string): Promise<{ success: boolean }> => {
  await closeSessionInternal(sessionId);
  return { success: true };
};

export const verifyKocowaAccountPlan = async (params: {
  email: string;
  password: string;
}): Promise<{ success: boolean; activated: boolean; planText: string; url?: string; message: string }> => {
  const email = String(params.email || '').trim();
  const password = String(params.password || '');
  if (!email || !password) {
    return { success: false, activated: false, planText: '', message: 'E-mail e senha são obrigatórios.' };
  }

  let browser: any = null;
  let context: any = null;
  try {
    const { chromium } = await import('patchright');
    const executablePath = resolveChromiumExecutable(chromium);
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    await signInAndSelectProfileOnPage(page, email, password);
    const captcha = await detectCaptchaChallenge(page);
    if (captcha) {
      return { success: false, activated: false, planText: '', url: page.url(), message: `CAPTCHA_BLOCKED: ${captcha}` };
    }

    await page.goto('https://www.kocowa.com/pt_br/account', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(4000);

    const planStatus = await extractSafeAccountPlanSummary(page);
    return {
      success: true,
      activated: planStatus.activated,
      planText: planStatus.planText,
      url: page.url(),
      message: planStatus.activated
        ? 'Plano Premium Mensal ativo na conta!'
        : 'Plano pago ainda não aparece como ativo nesta conta.',
    };
  } catch (err: any) {
    return {
      success: false,
      activated: false,
      planText: '',
      message: err?.message || 'Erro ao consultar plano da conta Kocowa+.',
    };
  } finally {
    await context?.close?.().catch(() => {});
    await browser?.close?.().catch(() => {});
  }
};
